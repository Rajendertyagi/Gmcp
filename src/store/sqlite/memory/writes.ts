import {
  computeMemoryByteSize,
  computeMemoryContentHash,
  detectSecretInMemoryCandidate,
  HANDOFF_LAYER_ERROR,
  isValidKindForLayer,
  MEMORY_MAX_CONTENT_BYTES,
  MEMORY_MAX_TITLE_CHARS,
  MemoryError,
  memoryRememberInputSchema,
  memoryUpdatePatchSchema,
  normalizeMemoryText,
  normalizeTags,
  type MemoryKind,
  type MemoryLayer,
  type MemoryRememberInput,
  type MemoryUpdatePatch,
} from "../../memory.ts";
import {
  parseOrValidationError,
  rowToRecord,
  type MemoryEntryRow,
  type MemoryForgetResult,
  type MemoryRememberResult,
  type MemoryScopeTarget,
  type MemoryStoreContext,
  type MemoryUpdateResult,
} from "./types.ts";

function assertQuotasInTx(
  ctx: MemoryStoreContext,
  scopeKey: string,
  addedBytes: number,
  nowMs: number,
  checkActiveScope: boolean,
): void {
  const pol = ctx.policy();
  if (checkActiveScope) {
    const activeRow = ctx.db.raw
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

  const totalRow = ctx.db.raw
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

function normalizeAndValidatePayload(input: {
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
  if (!isValidKindForLayer({ kind: input.kind, layer: input.layer })) {
    throw new MemoryError("MEMORY_VALIDATION", HANDOFF_LAYER_ERROR);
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
export async function rememberMemory(
  ctx: MemoryStoreContext,
  target: MemoryScopeTarget,
  rawInput: MemoryRememberInput,
  nowMs = Date.now(),
  options?: { beforeWrite?: () => void },
): Promise<MemoryRememberResult> {
  const parsed = parseOrValidationError(memoryRememberInputSchema, rawInput);
  const ts = Math.trunc(nowMs);
  const normalized = normalizeAndValidatePayload({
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

  return ctx.db.withBusyRetry(() =>
    ctx.db.immediate(() => {
      options?.beforeWrite?.();
      ctx.assertScopeValidInTx(target);

      // Atomic dedup within same scope, layer, kind, active & non-expired only
      const dup = ctx.db.raw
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
      assertQuotasInTx(ctx, target.scopeKey, normalized.byteSize, ts, willBeActiveNonExpired);

      const id = Bun.randomUUIDv7("hex", ts);
      const inserted = ctx.db.raw
        .query<
          MemoryEntryRow,
          [
            string,
            string,
            string | null,
            MemoryLayer,
            MemoryKind,
            string,
            string,
            string,
            string,
            string | null,
            string | null,
            number,
            number,
            number,
            number,
            number | null,
            number | null,
            string,
            number,
          ]
        >(
          `INSERT INTO memory_entries (
             id, scope_key, repo_id, layer, kind, title, content,
             tags_json, tags_text, entity, source_ref,
             importance, confidence, created_ms, updated_ms, event_ms, expires_ms,
             status, supersedes_id, content_hash, byte_size
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)
           RETURNING *`,
        )
        .get(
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
export async function updateMemory(
  ctx: MemoryStoreContext,
  target: MemoryScopeTarget,
  expectedCurrentId: string,
  rawPatch: MemoryUpdatePatch,
  nowMs = Date.now(),
  options?: { beforeWrite?: () => void },
): Promise<MemoryUpdateResult> {
  const patch = parseOrValidationError(memoryUpdatePatchSchema, rawPatch);
  const ts = Math.trunc(nowMs);

  return ctx.db.withBusyRetry(() =>
    ctx.db.immediate(() => {
      options?.beforeWrite?.();
      ctx.assertScopeValidInTx(target);

      const currentRow = ctx.db.raw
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

      const normalized = normalizeAndValidatePayload({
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
      const dupOther = ctx.db.raw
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
      assertQuotasInTx(
        ctx,
        target.scopeKey,
        normalized.byteSize,
        ts,
        !wasActiveNonExpired && willBeActiveNonExpired,
      );

      const newId = Bun.randomUUIDv7("hex", ts);

      // Status-only update on predecessor (zero FTS5 write cost)
      const supRes = ctx.db.raw
        .query(
          `UPDATE memory_entries SET status = 'superseded', updated_ms = ?
           WHERE scope_key = ? AND id = ? AND status = 'active'`,
        )
        .run(ts, target.scopeKey, current.id);
      if (supRes.changes !== 1) {
        throw new MemoryError("MEMORY_CONFLICT", `Concurrent update conflict on "${current.id}".`);
      }

      const inserted = ctx.db.raw
        .query<
          MemoryEntryRow,
          [
            string,
            string,
            string | null,
            MemoryLayer,
            MemoryKind,
            string,
            string,
            string,
            string,
            string | null,
            string | null,
            number,
            number,
            number,
            number,
            number | null,
            number | null,
            string,
            string,
            number,
          ]
        >(
          `INSERT INTO memory_entries (
             id, scope_key, repo_id, layer, kind, title, content,
             tags_json, tags_text, entity, source_ref,
             importance, confidence, created_ms, updated_ms, event_ms, expires_ms,
             status, supersedes_id, content_hash, byte_size
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
           RETURNING *`,
        )
        .get(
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
export async function forgetMemory(
  ctx: MemoryStoreContext,
  target: MemoryScopeTarget,
  expectedCurrentId: string,
  nowMs = Date.now(),
  options?: { beforeWrite?: () => void },
): Promise<MemoryForgetResult> {
  const ts = Math.trunc(nowMs);
  return ctx.db.withBusyRetry(() =>
    ctx.db.immediate(() => {
      options?.beforeWrite?.();
      ctx.assertScopeValidInTx(target);
      const row = ctx.db.raw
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

      const updated = ctx.db.raw
        .query<MemoryEntryRow, [number, string, string]>(
          "UPDATE memory_entries SET status = 'forgotten', updated_ms = ? WHERE scope_key = ? AND id = ? RETURNING *",
        )
        .get(ts, target.scopeKey, expectedCurrentId);
      if (!updated) {
        throw new MemoryError("MEMORY_NOT_FOUND", `Memory "${expectedCurrentId}" not found in scope.`);
      }
      return { entry: rowToRecord(updated), alreadyForgotten: false };
    }),
  );
}
