import {
  computeMemoryByteSize,
  computeMemoryContentHash,
  DEFAULT_MEMORY_POLICY,
  detectSecretInMemoryCandidate,
  MEMORY_MAX_CONTENT_BYTES,
  MEMORY_MAX_TITLE_CHARS,
  MemoryError,
  memoryRememberInputSchema,
  memoryUpdatePatchSchema,
  normalizeMemoryText,
  normalizeTags,
  repoScopeKey,
  type MemoryContextPack,
  type MemoryLayer,
  type MemoryKind,
  type MemoryPolicyConfig,
  type MemoryRecord,
  type MemoryRememberInput,
  type MemorySearchHit,
  type MemoryStats,
  type MemoryStatus,
  type MemoryUpdatePatch,
} from "../memory.ts";
import {
  buildFtsAndQuery,
  buildFtsOrQuery,
  extractSanitizedTokens,
  packMemoryContext,
  rankMemoryCandidates,
  type RawMemoryCandidate,
} from "../memory-ranking.ts";
import type { GmcpDatabase } from "../database.ts";

interface MemoryEntryRow {
  row_id: number;
  id: string;
  scope_key: string;
  repo_id: string | null;
  layer: MemoryLayer;
  kind: MemoryKind;
  title: string;
  content: string;
  tags_json: string;
  tags_text: string;
  entity: string | null;
  source_ref: string | null;
  importance: number;
  confidence: number;
  created_ms: number;
  updated_ms: number;
  event_ms: number | null;
  expires_ms: number | null;
  status: MemoryStatus;
  supersedes_id: string | null;
  content_hash: string;
  byte_size: number;
}

interface MemoryFtsRow extends MemoryEntryRow {
  bm25_rank: number;
}

export type MemoryScopeTarget =
  | {
      scopeKey: "global";
      repoId: null;
      expectedGeneration?: undefined;
    }
  | {
      scopeKey: `repo:${string}`;
      repoId: string;
      /** Required captured repo incarnation generation; validated inside every scoped mutation/read. */
      expectedGeneration: string;
    };

export interface MemoryRememberResult {
  entry: MemoryRecord;
  deduplicated: boolean;
}

export interface MemoryUpdateResult {
  entry: MemoryRecord;
  unchanged: boolean;
  supersededId: string | null;
}

export interface MemoryForgetResult {
  entry: MemoryRecord;
  alreadyForgotten: boolean;
}

export interface MemoryInspectResult {
  entry: MemoryRecord;
  history: MemoryRecord[];
  historyTruncated: boolean;
}

export interface MemoryListOptions {
  status?: MemoryStatus | "all";
  layer?: MemoryLayer;
  kind?: MemoryKind;
  entity?: string;
  tags?: readonly string[];
  includeExpired?: boolean;
  limit?: number;
  offset?: number;
}

export interface MemorySearchOptions {
  query?: string | undefined;
  layer?: MemoryLayer | undefined;
  kind?: MemoryKind | undefined;
  entity?: string | undefined;
  tags?: readonly string[] | undefined;
  fromMs?: number | undefined;
  toMs?: number | undefined;
  includeGlobal?: boolean | undefined;
  limit?: number | undefined;
}

export interface MemoryContextOptions {
  query?: string;
  includeGlobal?: boolean;
  maxChars?: number;
  limit?: number;
}

const MAX_CANDIDATES_PER_PASS = 100;
const MAX_HISTORY_CHAIN = 50;

function rowToRecord(row: MemoryEntryRow): MemoryRecord {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(row.tags_json) as unknown;
    if (Array.isArray(parsed)) {
      tags = parsed.filter((t): t is string => typeof t === "string");
    }
  } catch {
    tags = [];
  }
  return {
    id: row.id,
    scopeKey: row.scope_key,
    repoId: row.repo_id,
    layer: row.layer,
    kind: row.kind,
    title: row.title,
    content: row.content,
    tags,
    entity: row.entity,
    sourceRef: row.source_ref,
    importance: row.importance,
    confidence: row.confidence,
    createdMs: row.created_ms,
    updatedMs: row.updated_ms,
    eventMs: row.event_ms,
    expiresMs: row.expires_ms,
    status: row.status,
    supersedesId: row.supersedes_id,
    contentHash: row.content_hash,
    byteSize: row.byte_size,
  };
}

function parseOrValidationError<T>(schema: { safeParse(input: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ path: readonly PropertyKey[]; message: string }> } } }, raw: unknown): T {
  const res = schema.safeParse(raw);
  if (!res.success) {
    const detail = res.error.issues
      .map((issue) => (issue.path.length > 0 ? `${issue.path.map(String).join(".")}: ${issue.message}` : issue.message))
      .join("; ");
    throw new MemoryError("MEMORY_VALIDATION", detail || "Invalid memory input.");
  }
  return res.data;
}

function appendSqlTagFilters(
  requiredTags: readonly string[] | undefined,
  where: string[],
  params: Array<string | number>,
  tablePrefix = "",
): void {
  if (!requiredTags || requiredTags.length === 0) return;
  const seen = new Set<string>();
  for (const raw of requiredTags) {
    const norm = raw.normalize("NFC").trim().toLowerCase();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    where.push(`EXISTS (SELECT 1 FROM json_each(${tablePrefix}tags_json) je WHERE lower(je.value) = ?)`);
    params.push(norm);
  }
}

export class SqliteMemoryStore {
  private readonly db: GmcpDatabase;
  private readonly getPolicy: () => MemoryPolicyConfig;

  constructor(db: GmcpDatabase, getPolicy?: () => MemoryPolicyConfig) {
    this.db = db;
    this.getPolicy = getPolicy ?? (() => DEFAULT_MEMORY_POLICY);
  }

  private policy(): MemoryPolicyConfig {
    return this.getPolicy() ?? DEFAULT_MEMORY_POLICY;
  }

  /**
   * Returns the current UUIDv7 incarnation generation for a repository scope,
   * or null if the repo does not exist.
   */
  getRepoGeneration(repoId: string): string | null {
    const row = this.db.raw
      .query<{ generation: string }, [string]>(
        "SELECT generation FROM memory_repo_scopes WHERE repo_id = ?",
      )
      .get(repoId);
    return row?.generation ?? null;
  }

  private assertScopeValidInTx(target: MemoryScopeTarget): void {
    const rawScopeKey = String(target.scopeKey);
    if (target.repoId === null) {
      if (rawScopeKey !== "global") {
        throw new MemoryError("MEMORY_VALIDATION", `Invalid global scopeKey "${rawScopeKey}".`);
      }
      return;
    }
    const expectedKey = repoScopeKey(target.repoId);
    if (rawScopeKey !== expectedKey) {
      throw new MemoryError("MEMORY_VALIDATION", `Scope mismatch for repo "${target.repoId}".`);
    }
    const row = this.db.raw
      .query<{ generation: string }, [string]>(
        "SELECT generation FROM memory_repo_scopes WHERE repo_id = ?",
      )
      .get(target.repoId);
    if (!row) {
      throw new MemoryError("MEMORY_NOT_FOUND", `Repository scope "${target.repoId}" does not exist.`);
    }
    if (!target.expectedGeneration || target.expectedGeneration.trim().length === 0) {
      throw new MemoryError(
        "MEMORY_VALIDATION",
        `Repository "${target.repoId}" memory operation requires a captured expectedGeneration.`,
      );
    }
    if (row.generation !== target.expectedGeneration) {
      throw new MemoryError(
        "MEMORY_SCOPE_REBIND",
        `Repository "${target.repoId}" memory scope generation changed; retry with fresh repo context.`,
      );
    }
  }

  private assertQuotasInTx(
    scopeKey: string,
    addedBytes: number,
    nowMs: number,
    checkActiveScope: boolean,
  ): void {
    const pol = this.policy();
    if (checkActiveScope) {
      const activeRow = this.db.raw
        .query<{ c: number }, [string, number]>(
          `SELECT COUNT(*) AS c FROM memory_entries
           WHERE scope_key = ? AND status = 'active' AND (expires_ms IS NULL OR expires_ms > ?)`,
        )
        .get(scopeKey, nowMs);
      if ((activeRow?.c ?? 0) >= pol.maxActivePerScope) {
        throw new MemoryError(
          "MEMORY_QUOTA",
          `Scope "${scopeKey}" reached its active memory limit (${pol.maxActivePerScope}).`,
          { limit: pol.maxActivePerScope, kind: "active_per_scope" },
        );
      }
    }

    const totalRow = this.db.raw
      .query<{ versions: number; bytes: number }, []>(
        "SELECT COUNT(*) AS versions, COALESCE(SUM(byte_size), 0) AS bytes FROM memory_entries",
      )
      .get();
    if ((totalRow?.versions ?? 0) >= pol.maxTotalVersions) {
      throw new MemoryError(
        "MEMORY_QUOTA",
        `System memory version limit reached (${pol.maxTotalVersions}).`,
        { limit: pol.maxTotalVersions, kind: "total_versions" },
      );
    }
    if ((totalRow?.bytes ?? 0) + addedBytes > pol.maxTotalBytes) {
      throw new MemoryError(
        "MEMORY_QUOTA",
        `System memory byte budget reached (${pol.maxTotalBytes} bytes).`,
        { limit: pol.maxTotalBytes, kind: "total_bytes" },
      );
    }
  }

  private normalizeAndValidatePayload(input: {
    layer: MemoryLayer;
    kind: MemoryKind;
    title: string;
    content: string;
    tags?: readonly string[] | undefined;
    entity?: string | null | undefined;
    sourceRef?: string | null | undefined;
    createdMs: number;
    expiresMs?: number | null | undefined;
  }) {
    const title = normalizeMemoryText(input.title);
    const content = normalizeMemoryText(input.content);
    if (!title || title.length > MEMORY_MAX_TITLE_CHARS) {
      throw new MemoryError(
        "MEMORY_VALIDATION",
        `Title must be 1..${MEMORY_MAX_TITLE_CHARS} characters after trimming.`,
      );
    }
    const contentBytes = Buffer.byteLength(content, "utf8");
    if (!content || contentBytes > MEMORY_MAX_CONTENT_BYTES) {
      throw new MemoryError(
        "MEMORY_VALIDATION",
        `Content must be 1..${MEMORY_MAX_CONTENT_BYTES} UTF-8 bytes after trimming.`,
      );
    }
    if (input.kind === "handoff" && input.layer !== "episodic") {
      throw new MemoryError("MEMORY_VALIDATION", 'kind "handoff" requires layer "episodic".');
    }
    if (input.expiresMs !== null && input.expiresMs !== undefined && input.expiresMs < input.createdMs) {
      throw new MemoryError("MEMORY_VALIDATION", "expiresMs cannot be earlier than createdMs.");
    }

    const { tags, tagsJson, tagsText } = normalizeTags(input.tags);
    const entity = input.entity ? normalizeMemoryText(input.entity) || null : null;
    const sourceRef = input.sourceRef ? normalizeMemoryText(input.sourceRef) || null : null;

    // Write-time secret guard runs BEFORE persistence or dedup
    const secretHit = detectSecretInMemoryCandidate({ title, content, tags, entity, sourceRef });
    if (secretHit) {
      throw new MemoryError(
        "MEMORY_SECRET_DETECTED",
        `Rejected memory write: potential secret (${secretHit.category}) detected in field "${secretHit.field}".`,
        { field: secretHit.field, category: secretHit.category },
      );
    }

    const contentHash = computeMemoryContentHash({
      layer: input.layer,
      kind: input.kind,
      title,
      content,
    });
    const byteSize = computeMemoryByteSize({ title, content, tagsJson, entity, sourceRef });

    return { title, content, tags, tagsJson, tagsText, entity, sourceRef, contentHash, byteSize };
  }

  /**
   * Saves a new memory entry (or returns existing active duplicate idempotently).
   */
  async remember(
    target: MemoryScopeTarget,
    rawInput: MemoryRememberInput,
    nowMs = Date.now(),
    options?: { beforeWrite?: () => void },
  ): Promise<MemoryRememberResult> {
    const parsed = parseOrValidationError(memoryRememberInputSchema, rawInput);
    const ts = Math.trunc(nowMs);
    const normalized = this.normalizeAndValidatePayload({
      layer: parsed.layer,
      kind: parsed.kind,
      title: parsed.title,
      content: parsed.content,
      tags: parsed.tags,
      entity: parsed.entity ?? null,
      sourceRef: parsed.sourceRef ?? null,
      createdMs: ts,
      expiresMs: parsed.expiresMs ?? null,
    });

    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        options?.beforeWrite?.();
        this.assertScopeValidInTx(target);

        // Atomic dedup within same scope, layer, kind, active & non-expired only
        const dup = this.db.raw
          .query<MemoryEntryRow, [string, string, string, string, number]>(
            `SELECT * FROM memory_entries
             WHERE scope_key = ? AND layer = ? AND kind = ? AND content_hash = ?
               AND status = 'active' AND (expires_ms IS NULL OR expires_ms > ?)
             LIMIT 1`,
          )
          .get(target.scopeKey, parsed.layer, parsed.kind, normalized.contentHash, ts);
        if (dup) {
          return { entry: rowToRecord(dup), deduplicated: true };
        }

        const willBeActiveNonExpired = (parsed.expiresMs ?? null) === null || (parsed.expiresMs as number) > ts;
        this.assertQuotasInTx(target.scopeKey, normalized.byteSize, ts, willBeActiveNonExpired);

        const id = Bun.randomUUIDv7("hex", ts);
        this.db.raw
          .query(
            `INSERT INTO memory_entries (
               id, scope_key, repo_id, layer, kind, title, content,
               tags_json, tags_text, entity, source_ref,
               importance, confidence, created_ms, updated_ms, event_ms, expires_ms,
               status, supersedes_id, content_hash, byte_size
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)`,
          )
          .run(
            id,
            target.scopeKey,
            target.repoId,
            parsed.layer,
            parsed.kind,
            normalized.title,
            normalized.content,
            normalized.tagsJson,
            normalized.tagsText,
            normalized.entity,
            normalized.sourceRef,
            parsed.importance,
            parsed.confidence,
            ts,
            ts,
            parsed.eventMs ?? null,
            parsed.expiresMs ?? null,
            normalized.contentHash,
            normalized.byteSize,
          );

        const inserted = this.db.raw
          .query<MemoryEntryRow, [string, string]>(
            "SELECT * FROM memory_entries WHERE scope_key = ? AND id = ?",
          )
          .get(target.scopeKey, id);
        if (!inserted) {
          throw new MemoryError("MEMORY_VALIDATION", "Failed to read back inserted memory entry.");
        }
        return { entry: rowToRecord(inserted), deduplicated: false };
      }),
    );
  }

  /**
   * Supersedes an existing active entry (`expectedCurrentId`) atomically with a new version.
   * Returns `MEMORY_CONFLICT` if stale or if the updated content duplicates another active entry.
   */
  async update(
    target: MemoryScopeTarget,
    expectedCurrentId: string,
    rawPatch: MemoryUpdatePatch,
    nowMs = Date.now(),
    options?: { beforeWrite?: () => void },
  ): Promise<MemoryUpdateResult> {
    const patch = parseOrValidationError(memoryUpdatePatchSchema, rawPatch);
    const ts = Math.trunc(nowMs);

    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        options?.beforeWrite?.();
        this.assertScopeValidInTx(target);

        const currentRow = this.db.raw
          .query<MemoryEntryRow, [string, string]>(
            "SELECT * FROM memory_entries WHERE scope_key = ? AND id = ?",
          )
          .get(target.scopeKey, expectedCurrentId);
        if (!currentRow) {
          throw new MemoryError("MEMORY_NOT_FOUND", `Memory "${expectedCurrentId}" not found in scope.`);
        }
        if (currentRow.status !== "active") {
          throw new MemoryError(
            "MEMORY_CONFLICT",
            `Memory "${expectedCurrentId}" is "${currentRow.status}" and cannot be updated.`,
            { status: currentRow.status },
          );
        }

        const current = rowToRecord(currentRow);
        const nextLayer = patch.layer ?? current.layer;
        const nextKind = patch.kind ?? current.kind;
        const nextImportance = patch.importance ?? current.importance;
        const nextConfidence = patch.confidence ?? current.confidence;
        const nextEventMs = patch.eventMs !== undefined ? patch.eventMs : current.eventMs;
        const nextExpiresMs = patch.expiresMs !== undefined ? patch.expiresMs : current.expiresMs;

        const normalized = this.normalizeAndValidatePayload({
          layer: nextLayer,
          kind: nextKind,
          title: patch.title ?? current.title,
          content: patch.content ?? current.content,
          tags: patch.tags !== undefined ? patch.tags : current.tags,
          entity: patch.entity !== undefined ? patch.entity : current.entity,
          sourceRef: patch.sourceRef !== undefined ? patch.sourceRef : current.sourceRef,
          createdMs: ts,
          expiresMs: nextExpiresMs,
        });

        // Genuine unchanged update is a no-op returning the same ID
        const isUnchanged =
          nextLayer === current.layer &&
          nextKind === current.kind &&
          normalized.title === current.title &&
          normalized.content === current.content &&
          normalized.tagsJson === currentRow.tags_json &&
          normalized.entity === current.entity &&
          normalized.sourceRef === current.sourceRef &&
          nextImportance === current.importance &&
          nextConfidence === current.confidence &&
          nextEventMs === current.eventMs &&
          nextExpiresMs === current.expiresMs;
        if (isUnchanged) {
          return { entry: current, unchanged: true, supersededId: null };
        }

        // Prevent updating into a duplicate of ANOTHER active non-expired entry
        const dupOther = this.db.raw
          .query<{ id: string }, [string, string, string, string, string, number]>(
            `SELECT id FROM memory_entries
             WHERE scope_key = ? AND layer = ? AND kind = ? AND content_hash = ?
               AND status = 'active' AND id != ? AND (expires_ms IS NULL OR expires_ms > ?)
             LIMIT 1`,
          )
          .get(target.scopeKey, nextLayer, nextKind, normalized.contentHash, current.id, ts);
        if (dupOther) {
          throw new MemoryError(
            "MEMORY_CONFLICT",
            `Updated memory duplicates existing active entry "${dupOther.id}".`,
            { duplicateId: dupOther.id },
          );
        }

        // Enforce scope active quota if un-expiring an expired entry, plus system version & byte quotas
        const wasActiveNonExpired = currentRow.expires_ms === null || currentRow.expires_ms > ts;
        const willBeActiveNonExpired = nextExpiresMs === null || nextExpiresMs > ts;
        this.assertQuotasInTx(
          target.scopeKey,
          normalized.byteSize,
          ts,
          !wasActiveNonExpired && willBeActiveNonExpired,
        );

        const newId = Bun.randomUUIDv7("hex", ts);

        // Status-only update on predecessor (zero FTS5 write cost)
        const supRes = this.db.raw
          .query(
            `UPDATE memory_entries SET status = 'superseded', updated_ms = ?
             WHERE scope_key = ? AND id = ? AND status = 'active'`,
          )
          .run(ts, target.scopeKey, current.id);
        if (supRes.changes !== 1) {
          throw new MemoryError("MEMORY_CONFLICT", `Concurrent update conflict on "${current.id}".`);
        }

        this.db.raw
          .query(
            `INSERT INTO memory_entries (
               id, scope_key, repo_id, layer, kind, title, content,
               tags_json, tags_text, entity, source_ref,
               importance, confidence, created_ms, updated_ms, event_ms, expires_ms,
               status, supersedes_id, content_hash, byte_size
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
          )
          .run(
            newId,
            target.scopeKey,
            target.repoId,
            nextLayer,
            nextKind,
            normalized.title,
            normalized.content,
            normalized.tagsJson,
            normalized.tagsText,
            normalized.entity,
            normalized.sourceRef,
            nextImportance,
            nextConfidence,
            ts,
            ts,
            nextEventMs,
            nextExpiresMs,
            current.id,
            normalized.contentHash,
            normalized.byteSize,
          );

        const inserted = this.db.raw
          .query<MemoryEntryRow, [string, string]>(
            "SELECT * FROM memory_entries WHERE scope_key = ? AND id = ?",
          )
          .get(target.scopeKey, newId);
        if (!inserted) {
          throw new MemoryError("MEMORY_VALIDATION", "Failed to read back superseded memory entry.");
        }
        return { entry: rowToRecord(inserted), unchanged: false, supersededId: current.id };
      }),
    );
  }

  /**
   * Soft-forgets an active memory entry. Retrying on an already-forgotten ID is idempotent.
   * Never reactivates superseded ancestors.
   */
  async forget(
    target: MemoryScopeTarget,
    expectedCurrentId: string,
    nowMs = Date.now(),
    options?: { beforeWrite?: () => void },
  ): Promise<MemoryForgetResult> {
    const ts = Math.trunc(nowMs);
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        options?.beforeWrite?.();
        this.assertScopeValidInTx(target);
        const row = this.db.raw
          .query<MemoryEntryRow, [string, string]>(
            "SELECT * FROM memory_entries WHERE scope_key = ? AND id = ?",
          )
          .get(target.scopeKey, expectedCurrentId);
        if (!row) {
          throw new MemoryError("MEMORY_NOT_FOUND", `Memory "${expectedCurrentId}" not found in scope.`);
        }
        if (row.status === "forgotten") {
          return { entry: rowToRecord(row), alreadyForgotten: true };
        }
        if (row.status === "superseded") {
          throw new MemoryError(
            "MEMORY_CONFLICT",
            `Memory "${expectedCurrentId}" is already superseded; forget the current active version instead.`,
          );
        }

        this.db.raw
          .query("UPDATE memory_entries SET status = 'forgotten', updated_ms = ? WHERE scope_key = ? AND id = ?")
          .run(ts, target.scopeKey, expectedCurrentId);

        const updated = this.db.raw
          .query<MemoryEntryRow, [string, string]>(
            "SELECT * FROM memory_entries WHERE scope_key = ? AND id = ?",
          )
          .get(target.scopeKey, expectedCurrentId)!;
        return { entry: rowToRecord(updated), alreadyForgotten: false };
      }),
    );
  }

  /**
   * Inspects a single scoped memory entry and optionally walks its bounded predecessor chain.
   */
  inspect(
    target: MemoryScopeTarget,
    id: string,
    options?: {
      includeHistory?: boolean;
      historyLimit?: number;
      includeGlobal?: boolean;
      includeInactive?: boolean;
    },
    nowMs = Date.now(),
  ): MemoryInspectResult {
    this.assertScopeValidInTx(target);
    const ts = Math.trunc(nowMs);
    const scopes =
      options?.includeGlobal && this.policy().allowSharedGlobal && target.scopeKey !== "global"
        ? [target.scopeKey, "global"]
        : [target.scopeKey];

    let found: MemoryEntryRow | null = null;
    for (const sk of scopes) {
      const row = this.db.raw
        .query<MemoryEntryRow, [string, string]>(
          "SELECT * FROM memory_entries WHERE scope_key = ? AND id = ?",
        )
        .get(sk, id);
      if (row) {
        found = row;
        break;
      }
    }
    if (!found) {
      throw new MemoryError("MEMORY_NOT_FOUND", `Memory "${id}" not found.`);
    }

    const allowInactive = Boolean(options?.includeHistory || options?.includeInactive);
    const isExpired = found.expires_ms !== null && found.expires_ms <= ts;
    if (!allowInactive && (found.status !== "active" || isExpired)) {
      throw new MemoryError("MEMORY_NOT_FOUND", `Memory "${id}" not found.`);
    }

    const history: MemoryRecord[] = [];
    let historyTruncated = false;
    if (options?.includeHistory) {
      const maxHistory = Math.max(
        1,
        Math.min(Math.trunc(options.historyLimit ?? MAX_HISTORY_CHAIN), MAX_HISTORY_CHAIN),
      );
      const visited = new Set<string>([found.id]);
      let prevId = found.supersedes_id;
      while (prevId && !visited.has(prevId)) {
        if (history.length >= maxHistory) {
          const nextPrev = this.db.raw
            .query<{ id: string }, [string, string]>(
              "SELECT id FROM memory_entries WHERE scope_key = ? AND id = ?",
            )
            .get(found.scope_key, prevId);
          if (nextPrev) {
            historyTruncated = true;
          }
          break;
        }
        visited.add(prevId);
        const prev = this.db.raw
          .query<MemoryEntryRow, [string, string]>(
            "SELECT * FROM memory_entries WHERE scope_key = ? AND id = ?",
          )
          .get(found.scope_key, prevId);
        if (!prev) break;
        history.push(rowToRecord(prev));
        prevId = prev.supersedes_id;
      }
    }

    return { entry: rowToRecord(found), history, historyTruncated };
  }

  /**
   * Paginated scoped listing (used by Admin UI & API).
   */
  list(
    target: MemoryScopeTarget,
    options: MemoryListOptions = {},
    nowMs = Date.now(),
  ): { items: MemoryRecord[]; total: number } {
    this.assertScopeValidInTx(target);
    const limit = Math.max(1, Math.min(options.limit ?? 25, 100));
    const offset = Math.max(0, options.offset ?? 0);

    const status = options.status ?? "active";
    const where: string[] = ["scope_key = ?"];
    const params: Array<string | number> = [target.scopeKey];

    if (status !== "all") {
      where.push("status = ?");
      params.push(status);
    }
    if (!options.includeExpired && status === "active") {
      where.push("(expires_ms IS NULL OR expires_ms > ?)");
      params.push(Math.trunc(nowMs));
    }
    if (options.layer) {
      where.push("layer = ?");
      params.push(options.layer);
    }
    if (options.kind) {
      where.push("kind = ?");
      params.push(options.kind);
    }
    if (options.entity) {
      where.push("lower(entity) = lower(?)");
      params.push(options.entity.trim());
    }
    appendSqlTagFilters(options.tags, where, params);

    const whereSql = where.join(" AND ");
    const total =
      this.db.raw
        .query<{ c: number }, Array<string | number>>(
          `SELECT COUNT(*) AS c FROM memory_entries WHERE ${whereSql}`,
        )
        .get(...params)?.c ?? 0;
    const rows = this.db.raw
      .query<MemoryEntryRow, Array<string | number>>(
        `SELECT * FROM memory_entries WHERE ${whereSql} ORDER BY updated_ms DESC, id ASC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset);

    return {
      items: rows.map(rowToRecord),
      total,
    };
  }

  /**
   * Read-only scoped full-text search using external-content FTS5 + weighted BM25 +
   * Mnemon-derived lexical/decay reranking. Scope and expiry are applied in SQL BEFORE LIMIT.
   */
  search(
    target: MemoryScopeTarget,
    options: MemorySearchOptions = {},
    nowMs = Date.now(),
  ): MemorySearchHit[] {
    this.assertScopeValidInTx(target);
    return this.searchValidated(target, options, nowMs);
  }

  private searchValidated(
    target: MemoryScopeTarget,
    options: MemorySearchOptions,
    nowMs: number,
  ): MemorySearchHit[] {
    const ts = Math.trunc(nowMs);
    const limit = Math.max(1, Math.min(options.limit ?? 8, 20));
    const includeGlobal = Boolean(options.includeGlobal && this.policy().allowSharedGlobal);
    const scopes =
      includeGlobal && target.scopeKey !== "global" ? [target.scopeKey, "global"] : [target.scopeKey];

    const scopeClause = scopes.length === 2 ? "m.scope_key IN (?, ?)" : "m.scope_key = ?";
    const baseWhere: string[] = [scopeClause, "m.status = 'active'", "(m.expires_ms IS NULL OR m.expires_ms > ?)"];
    const baseParams: Array<string | number> = [...scopes, ts];

    if (options.layer) {
      baseWhere.push("m.layer = ?");
      baseParams.push(options.layer);
    }
    if (options.kind) {
      baseWhere.push("m.kind = ?");
      baseParams.push(options.kind);
    }
    if (options.entity) {
      baseWhere.push("lower(m.entity) = lower(?)");
      baseParams.push(options.entity.trim());
    }
    if (options.fromMs !== undefined) {
      baseWhere.push("COALESCE(m.event_ms, m.updated_ms) >= ?");
      baseParams.push(Math.trunc(options.fromMs));
    }
    if (options.toMs !== undefined) {
      baseWhere.push("COALESCE(m.event_ms, m.updated_ms) <= ?");
      baseParams.push(Math.trunc(options.toMs));
    }
    appendSqlTagFilters(options.tags, baseWhere, baseParams, "m.");

    const tokens = options.query ? extractSanitizedTokens(options.query) : [];
    const whereSql = baseWhere.join(" AND ");

    // Empty query -> bounded recent list (tags filtered in SQL BEFORE LIMIT)
    if (tokens.length === 0) {
      const rows = this.db.raw
        .query<MemoryEntryRow, Array<string | number>>(
          `SELECT m.* FROM memory_entries m
           WHERE ${whereSql}
           ORDER BY m.updated_ms DESC, m.id ASC
           LIMIT ?`,
        )
        .all(...baseParams, MAX_CANDIDATES_PER_PASS);
      const cands: RawMemoryCandidate[] = rows.map((row) => ({
        entry: rowToRecord(row),
        bm25Rank: null,
      }));
      return rankMemoryCandidates(cands, [], ts, limit);
    }

    const runFtsPass = (ftsExpr: string): RawMemoryCandidate[] => {
      const rows = this.db.raw
        .query<MemoryFtsRow, Array<string | number>>(
          `SELECT m.*, bm25(memory_fts, 10.0, 1.0, 6.0, 4.0) AS bm25_rank
           FROM memory_fts
           JOIN memory_entries m ON m.row_id = memory_fts.rowid
           WHERE memory_fts MATCH ? AND ${whereSql}
           ORDER BY bm25_rank ASC, m.updated_ms DESC, m.id ASC
           LIMIT ?`,
        )
        .all(ftsExpr, ...baseParams, MAX_CANDIDATES_PER_PASS);
      return rows.map((r) => ({ entry: rowToRecord(r), bm25Rank: r.bm25_rank }));
    };

    const byId = new Map<string, RawMemoryCandidate>();
    const andExpr = buildFtsAndQuery(tokens, true);
    if (andExpr) {
      for (const hit of runFtsPass(andExpr)) {
        byId.set(hit.entry.id, hit);
      }
    }

    // Bounded OR fallback if AND pass returned fewer than requested limit
    if (byId.size < limit && tokens.length > 1) {
      const orExpr = buildFtsOrQuery(tokens, true);
      if (orExpr) {
        for (const hit of runFtsPass(orExpr)) {
          if (!byId.has(hit.entry.id)) {
            byId.set(hit.entry.id, hit);
          }
        }
      }
    }

    return rankMemoryCandidates([...byId.values()], tokens, ts, limit);
  }

  /**
   * Builds a bounded bootstrap/resume context pack for a chat targeting a repo.
   */
  context(
    target: MemoryScopeTarget,
    options: MemoryContextOptions = {},
    nowMs = Date.now(),
  ): MemoryContextPack {
    this.assertScopeValidInTx(target);
    const ts = Math.trunc(nowMs);
    const pol = this.policy();
    const includeGlobal = Boolean(options.includeGlobal && pol.allowSharedGlobal && target.scopeKey !== "global");
    const tokens = options.query ? extractSanitizedTokens(options.query) : [];

    // Always include latest repo handoffs and top procedural rules regardless of query
    const handoffs = this.searchValidated(
      target,
      { layer: "episodic", kind: "handoff", includeGlobal: false, limit: 3 },
      ts,
    ).map((h) => h.entry);

    const procedural = this.searchValidated(
      target,
      { layer: "procedural", includeGlobal: false, limit: 6 },
      ts,
    ).map((h) => h.entry);

    const relevant = this.searchValidated(
      target,
      { query: options.query, includeGlobal: false, limit: 12 },
      ts,
    ).map((h) => h.entry);

    const globalEntries = includeGlobal
      ? this.searchValidated(
          { scopeKey: "global", repoId: null },
          { query: options.query, includeGlobal: false, limit: 5 },
          ts,
        ).map((h) => h.entry)
      : [];

    return packMemoryContext({
      scopeKey: target.scopeKey,
      includeGlobal,
      handoffs,
      procedural,
      relevant,
      globalEntries,
      tokens,
      nowMs: ts,
      maxChars: options.maxChars ?? pol.defaultMaxChars,
      limit: options.limit ?? 16,
    });
  }

  /**
   * Permanently purges either all memories in a scope (`mode: "reset_scope"`, rotating
   * repo generation) or only complete forgotten/expired chains (`mode: "forgotten_expired"`).
   * Uses the deferred self-FK so complete chains delete atomically without disabling FKs.
   */
  async purge(
    target: MemoryScopeTarget,
    mode: "reset_scope" | "forgotten_expired",
    nowMs = Date.now(),
  ): Promise<{ deletedCount: number; newGeneration: string | null }> {
    const ts = Math.trunc(nowMs);
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        this.assertScopeValidInTx(target);

        if (mode === "reset_scope") {
          const deletedCount = this.db.raw
            .query("DELETE FROM memory_entries WHERE scope_key = ?")
            .run(target.scopeKey).changes;
          let newGeneration: string | null = null;
          if (target.repoId !== null) {
            newGeneration = Bun.randomUUIDv7("hex", ts);
            this.db.raw
              .query("UPDATE memory_repo_scopes SET generation = ? WHERE repo_id = ?")
              .run(newGeneration, target.repoId);
          }
          return { deletedCount, newGeneration };
        }

        // Delete only complete chains whose head is forgotten or expired (never remove an
        // ancestor still needed by an active non-expired head).
        const rows = this.db.raw
          .query<{ id: string; status: MemoryStatus; expires_ms: number | null; supersedes_id: string | null }, [string]>(
            "SELECT id, status, expires_ms, supersedes_id FROM memory_entries WHERE scope_key = ?",
          )
          .all(target.scopeKey);

        const byId = new Map(rows.map((r) => [r.id, r]));
        const retainedIds = new Set<string>();
        for (const r of rows) {
          const isActiveNonExpired = r.status === "active" && (r.expires_ms === null || r.expires_ms > ts);
          if (!isActiveNonExpired) continue;
          let cur: typeof r | undefined = r;
          while (cur && !retainedIds.has(cur.id)) {
            retainedIds.add(cur.id);
            cur = cur.supersedes_id ? byId.get(cur.supersedes_id) : undefined;
          }
        }

        const deletableIds = rows.filter((r) => !retainedIds.has(r.id)).map((r) => r.id);
        if (deletableIds.length === 0) {
          return { deletedCount: 0, newGeneration: null };
        }

        using delStmt = this.db.raw.prepare("DELETE FROM memory_entries WHERE scope_key = ? AND id = ?");
        let deletedCount = 0;
        for (const id of deletableIds) {
          deletedCount += delStmt.run(target.scopeKey, id).changes;
        }
        return { deletedCount, newGeneration: null };
      }),
    );
  }

  getStats(target: MemoryScopeTarget | null, nowMs = Date.now()): MemoryStats {
    if (target !== null) {
      this.assertScopeValidInTx(target);
    }
    const scopeKey = target ? target.scopeKey : null;
    const ts = Math.trunc(nowMs);
    const scopeWhere = scopeKey ? "WHERE scope_key = ?" : "";
    const scopeArgs = scopeKey ? [scopeKey] : [];

    const scopeRow = this.db.raw
      .query<
        {
          active_count: number;
          expired_count: number;
          superseded_count: number;
          forgotten_count: number;
          total_versions: number;
          total_bytes: number;
        },
        Array<string | number>
      >(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'active' AND (expires_ms IS NULL OR expires_ms > ?) THEN 1 ELSE 0 END), 0) AS active_count,
           COALESCE(SUM(CASE WHEN status = 'active' AND expires_ms IS NOT NULL AND expires_ms <= ? THEN 1 ELSE 0 END), 0) AS expired_count,
           COALESCE(SUM(CASE WHEN status = 'superseded' THEN 1 ELSE 0 END), 0) AS superseded_count,
           COALESCE(SUM(CASE WHEN status = 'forgotten' THEN 1 ELSE 0 END), 0) AS forgotten_count,
           COUNT(*) AS total_versions,
           COALESCE(SUM(byte_size), 0) AS total_bytes
         FROM memory_entries ${scopeWhere}`,
      )
      .get(ts, ts, ...scopeArgs);

    const sysRow = this.db.raw
      .query<{ versions: number; bytes: number }, []>(
        "SELECT COUNT(*) AS versions, COALESCE(SUM(byte_size), 0) AS bytes FROM memory_entries",
      )
      .get();

    return {
      scopeKey,
      activeCount: scopeRow?.active_count ?? 0,
      expiredCount: scopeRow?.expired_count ?? 0,
      supersededCount: scopeRow?.superseded_count ?? 0,
      forgottenCount: scopeRow?.forgotten_count ?? 0,
      totalVersions: scopeRow?.total_versions ?? 0,
      totalBytes: scopeRow?.total_bytes ?? 0,
      systemTotalVersions: sysRow?.versions ?? 0,
      systemTotalBytes: sysRow?.bytes ?? 0,
    };
  }
}
