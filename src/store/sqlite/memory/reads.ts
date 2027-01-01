import {
  MemoryError,
  type MemoryContextPack,
  type MemoryRecord,
  type MemorySearchHit,
  type MemoryStats,
} from "../../memory.ts";
import {
  buildFtsAndQuery,
  buildFtsOrQuery,
  extractSanitizedTokens,
  packMemoryContext,
  rankMemoryCandidates,
  type RawMemoryCandidate,
} from "../../memory-ranking.ts";
import {
  appendSqlTagFilters,
  MAX_CANDIDATES_PER_PASS,
  MAX_HISTORY_CHAIN,
  rowToRecord,
  type MemoryContextOptions,
  type MemoryEntryRow,
  type MemoryFtsRow,
  type MemoryInspectResult,
  type MemoryListOptions,
  type MemoryScopeTarget,
  type MemorySearchOptions,
  type MemoryStoreContext,
} from "./types.ts";

/**
 * Inspects a single scoped memory entry and optionally walks its bounded predecessor chain.
 */
export function inspectMemory(
  ctx: MemoryStoreContext,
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
  ctx.assertScopeValidInTx(target);
  const ts = Math.trunc(nowMs);
  const scopes =
    options?.includeGlobal && ctx.policy().allowSharedGlobal && target.scopeKey !== "global"
      ? [target.scopeKey, "global"]
      : [target.scopeKey];

  let found: MemoryEntryRow | null = null;
  for (const sk of scopes) {
    const row = ctx.db.raw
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
    throw new MemoryError("MEMORY_NOT_FOUND", "Memory entry not found.");
  }

  const allowInactive = Boolean(options?.includeHistory || options?.includeInactive);
  const isExpired = found.expires_ms !== null && found.expires_ms <= ts;
  if (!allowInactive && (found.status !== "active" || isExpired)) {
    throw new MemoryError("MEMORY_NOT_FOUND", "Memory entry not found.");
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
        const nextPrev = ctx.db.raw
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
      const prev = ctx.db.raw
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
export function listMemories(
  ctx: MemoryStoreContext,
  target: MemoryScopeTarget,
  options: MemoryListOptions = {},
  nowMs = Date.now(),
): { items: MemoryRecord[]; total: number } {
  ctx.assertScopeValidInTx(target);
  const limit = Math.max(1, Math.min(options.limit ?? 25, 100));
  const offset = Math.max(0, options.offset ?? 0);

  const status = options.status ?? "active";
  const where: string[] = ["scope_key = ?"];
  const params: Array<string | number> = [target.scopeKey];

  if (options.expiredOnly) {
    where.push("status = 'active'");
    where.push("expires_ms IS NOT NULL AND expires_ms <= ?");
    params.push(Math.trunc(nowMs));
  } else {
    if (status !== "all") {
      where.push("status = ?");
      params.push(status);
    }
    if (!options.includeExpired && status === "active") {
      where.push("(expires_ms IS NULL OR expires_ms > ?)");
      params.push(Math.trunc(nowMs));
    }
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
    ctx.db.raw
      .query<{ c: number }, Array<string | number>>(
        `SELECT COUNT(*) AS c FROM memory_entries WHERE ${whereSql}`,
      )
      .get(...params)?.c ?? 0;
  const rows = ctx.db.raw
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
 * Internal search operating on an already-validated scope target.
 */
export function searchMemoriesValidated(
  ctx: MemoryStoreContext,
  target: MemoryScopeTarget,
  options: MemorySearchOptions,
  nowMs: number,
): MemorySearchHit[] {
  const ts = Math.trunc(nowMs);
  const limit = Math.max(1, Math.min(options.limit ?? 8, 20));
  const includeGlobal = Boolean(options.includeGlobal && ctx.policy().allowSharedGlobal);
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
    const rows = ctx.db.raw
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
    const rows = ctx.db.raw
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
 * Read-only scoped full-text search using external-content FTS5 + weighted BM25 +
 * Mnemon-derived lexical/decay reranking. Scope and expiry are applied in SQL BEFORE LIMIT.
 */
export function searchMemories(
  ctx: MemoryStoreContext,
  target: MemoryScopeTarget,
  options: MemorySearchOptions = {},
  nowMs = Date.now(),
): MemorySearchHit[] {
  ctx.assertScopeValidInTx(target);
  return searchMemoriesValidated(ctx, target, options, nowMs);
}

/**
 * Builds a bounded bootstrap/resume context pack for a chat targeting a repo.
 */
export function buildMemoryContext(
  ctx: MemoryStoreContext,
  target: MemoryScopeTarget,
  options: MemoryContextOptions = {},
  nowMs = Date.now(),
): MemoryContextPack {
  ctx.assertScopeValidInTx(target);
  const ts = Math.trunc(nowMs);
  const pol = ctx.policy();
  const includeGlobal = Boolean(options.includeGlobal && pol.allowSharedGlobal && target.scopeKey !== "global");
  const tokens = options.query ? extractSanitizedTokens(options.query) : [];

  // Always include latest repo handoffs and top procedural rules regardless of query.
  // Passing kind: "note" on procedural hits idx_memory_scope_layer_kind directly
  // (guaranteed by CHECK (kind != 'handoff' OR layer = 'episodic')).
  const handoffs = searchMemoriesValidated(
    ctx,
    target,
    { layer: "episodic", kind: "handoff", includeGlobal: false, limit: 3 },
    ts,
  ).map((h) => h.entry);

  const procedural = searchMemoriesValidated(
    ctx,
    target,
    { layer: "procedural", kind: "note", includeGlobal: false, limit: 6 },
    ts,
  ).map((h) => h.entry);

  const relevant = searchMemoriesValidated(
    ctx,
    target,
    { query: options.query, includeGlobal: false, limit: 12 },
    ts,
  ).map((h) => h.entry);

  const globalEntries = includeGlobal
    ? searchMemoriesValidated(
        ctx,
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

export function getMemoryStats(
  ctx: MemoryStoreContext,
  target: MemoryScopeTarget | null,
  nowMs = Date.now(),
): MemoryStats {
  if (target !== null) {
    ctx.assertScopeValidInTx(target);
  }
  const scopeKey = target ? target.scopeKey : null;
  const ts = Math.trunc(nowMs);
  const scopeWhere = scopeKey ? "WHERE scope_key = ?" : "";
  const scopeArgs = scopeKey ? [scopeKey] : [];

  const scopeRow = ctx.db.raw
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

  const sysRow = ctx.db.raw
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
