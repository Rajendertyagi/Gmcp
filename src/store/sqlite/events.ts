import { DEFAULT_LIMITS } from "../../config.ts";
import {
  type ActiveCall,
  type DiffEvent,
  type DiffEventSummary,
  type EventHistoryPolicy,
  type EventPageResult,
  type GlobalEventsSnapshot,
  type GlobalLiveMessage,
  type LiveRepoMessage,
  type OutputEvent,
  type OutputEventSummary,
  type PanelState,
  type PrunedCounts,
  type RepoEventsSnapshot,
  type RepoEventsSummarySnapshot,
  type RepoLiveSummaryMessage,
  summarizeDiffEvent,
  summarizeOutputEvent,
  type ToolEvent,
} from "../../mcp/events.ts";
import type { AuditEntry } from "../../security/audit.ts";
import { redactString } from "../../security/redact.ts";
import type { AppLimits } from "../../types.ts";
import type { GmcpDatabase } from "../database.ts";

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const EVICTION_BATCH_SIZE = 128;
const HOT_PATH_EXPIRED_LIMIT = 64;
const HOT_PATH_KIND_CAP_LIMIT = 64;
const HOT_PATH_EVICTION_LIMIT = 64;

type EventKind = "tool" | "output" | "diff";

export interface SqliteEventBusOptions {
  onPersistenceError?: (err: unknown, context: string) => void;
}

export interface HydrateFromAuditOptions {
  /** Mandatory stable source identifier (e.g. "audit.jsonl" or "audit.1.jsonl"). */
  sourceId: string;
  /** Zero-based starting line/record offset for multi-batch migration without ID collisions. */
  startOffset?: number;
}

function clip(text: string, max: number): string {
  const safe = redactString(text);
  if (safe.length <= max) return safe;
  return `${safe.slice(0, max)}\n...[truncated]`;
}

function parseTsMs(ts: string): number {
  const parsed = Date.parse(ts);
  if (Number.isFinite(parsed) && parsed >= 0) return Math.trunc(parsed);
  return Date.now();
}

function parseStrictTsMs(ts: unknown, index: number): number {
  if (typeof ts !== "string" || ts.trim().length === 0) {
    throw new Error(`Migration audit entry #${index} is missing a valid ISO timestamp.`);
  }
  const parsed = Date.parse(ts);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Migration audit entry #${index} has an invalid timestamp "${ts}".`);
  }
  return Math.trunc(parsed);
}

function buildPolicy(limits?: Partial<AppLimits>): EventHistoryPolicy {
  return {
    retentionDays: Math.max(1, Math.trunc(limits?.eventRetentionDays ?? DEFAULT_LIMITS.eventRetentionDays)),
    maxItemsPerRepo: Math.max(1, Math.trunc(limits?.eventMaxItemsPerRepo ?? DEFAULT_LIMITS.eventMaxItemsPerRepo)),
    initialPageSize: Math.max(1, Math.trunc(limits?.eventInitialPageSize ?? DEFAULT_LIMITS.eventInitialPageSize)),
    totalByteBudgetMb: Math.max(1, Math.trunc(limits?.eventTotalByteBudgetMb ?? DEFAULT_LIMITS.eventTotalByteBudgetMb)),
    maxOutputChars: Math.max(1, Math.trunc(limits?.eventMaxOutputChars ?? DEFAULT_LIMITS.eventMaxOutputChars)),
    maxDiffChars: Math.max(1, Math.trunc(limits?.eventMaxDiffChars ?? DEFAULT_LIMITS.eventMaxDiffChars)),
  };
}

export class SqliteEventBus {
  private readonly db: GmcpDatabase;
  private readonly onPersistenceError: ((err: unknown, context: string) => void) | undefined;
  // Ephemeral runtime state stays strictly in memory.
  private readonly activeCalls = new Map<string, ActiveCall>();
  private readonly panelByRepo = new Map<string, PanelState>();
  private readonly listeners = new Map<string, Set<(msg: LiveRepoMessage) => void>>();
  private readonly globalListeners = new Set<(msg: GlobalLiveMessage) => void>();

  private policy: EventHistoryPolicy;
  private evictedBySize = false;
  private cachedTotalBytes: number | null = null;
  private persistenceErrorCount = 0;

  constructor(db: GmcpDatabase, limits?: Partial<AppLimits>, options?: SqliteEventBusOptions) {
    this.db = db;
    this.policy = buildPolicy(limits);
    this.onPersistenceError = options?.onPersistenceError;
  }

  getPolicy(): EventHistoryPolicy {
    return { ...this.policy };
  }

  getPersistenceErrorCount(): number {
    return this.persistenceErrorCount;
  }

  private reportPersistenceError(err: unknown, context: string): void {
    this.persistenceErrorCount++;
    this.cachedTotalBytes = null;
    if (this.onPersistenceError) {
      try {
        this.onPersistenceError(err, context);
      } catch {
        // Error observer failures must never affect MCP calls.
      }
    }
  }

  private queryTotalBytesFromDb(): number {
    return (
      this.db.raw
        .query<{ total: number }, []>("SELECT COALESCE(SUM(byte_size), 0) AS total FROM events")
        .get()?.total ?? 0
    );
  }

  private readTotalBytesInTx(): number {
    if (this.cachedTotalBytes !== null) {
      return this.cachedTotalBytes;
    }
    return this.queryTotalBytesFromDb();
  }

  getTotalBytes(): number {
    if (this.cachedTotalBytes !== null) {
      return this.cachedTotalBytes;
    }
    const total = this.queryTotalBytesFromDb();
    this.cachedTotalBytes = total;
    return total;
  }

  private applyEvictionStateAfterCommit(
    sizeEvicted: number,
    remainingBytes: number,
    budgetBytes?: number,
  ): void {
    this.cachedTotalBytes = Math.max(0, remainingBytes);
    if (sizeEvicted > 0) {
      this.evictedBySize = true;
    } else if (remainingBytes === 0 || (budgetBytes !== undefined && remainingBytes <= budgetBytes)) {
      this.evictedBySize = false;
    }
  }

  applyPolicy(limits: Partial<AppLimits>): { pruned: PrunedCounts } {
    const nextPolicy = buildPolicy({
      eventRetentionDays: limits.eventRetentionDays ?? this.policy.retentionDays,
      eventMaxItemsPerRepo: limits.eventMaxItemsPerRepo ?? this.policy.maxItemsPerRepo,
      eventInitialPageSize: limits.eventInitialPageSize ?? this.policy.initialPageSize,
      eventTotalByteBudgetMb: limits.eventTotalByteBudgetMb ?? this.policy.totalByteBudgetMb,
      eventMaxOutputChars: limits.eventMaxOutputChars ?? this.policy.maxOutputChars,
      eventMaxDiffChars: limits.eventMaxDiffChars ?? this.policy.maxDiffChars,
    });
    const budgetBytes = nextPolicy.totalByteBudgetMb * 1024 * 1024;
    try {
      const { pruned, sizeEvicted, remainingBytes } = this.db.immediate(() =>
        this.pruneAllInTx(Date.now(), nextPolicy),
      );
      // Update in-memory policy & eviction flag strictly AFTER commit.
      this.policy = nextPolicy;
      this.applyEvictionStateAfterCommit(sizeEvicted, remainingBytes, budgetBytes);
      return { pruned };
    } catch (err) {
      this.cachedTotalBytes = null;
      throw err;
    }
  }

  private pruneRepoKindCapInTx(
    repoId: string,
    kind: EventKind,
    maxItems: number,
    maxDeletions?: number,
  ): { removed: number; freedBytes: number } {
    const cnt =
      this.db.raw
        .query<{ cnt: number }, [string, string]>(
          "SELECT COUNT(*) AS cnt FROM events WHERE repo_id = ? AND kind = ?",
        )
        .get(repoId, kind)?.cnt ?? 0;
    if (cnt <= maxItems) return { removed: 0, freedBytes: 0 };
    const excess = maxDeletions !== undefined ? Math.min(cnt - maxItems, maxDeletions) : cnt - maxItems;
    const rows = this.db.raw
      .query<{ id: string; byte_size: number }, [string, string, number]>(
        "SELECT id, byte_size FROM events WHERE repo_id = ? AND kind = ? ORDER BY ts_ms ASC, id ASC LIMIT ?",
      )
      .all(repoId, kind, excess);
    if (rows.length === 0) return { removed: 0, freedBytes: 0 };

    const delByPk = this.db.raw.query("DELETE FROM events WHERE kind = ? AND id = ?");
    let removed = 0;
    let freedBytes = 0;
    for (const row of rows) {
      if (delByPk.run(kind, row.id).changes > 0) {
        removed++;
        freedBytes += row.byte_size;
      }
    }
    return { removed, freedBytes };
  }

  private evictOverBudgetInTx(
    policy: EventHistoryPolicy,
    initialTotalBytes: number,
    maxDeletions?: number,
  ): { pruned: PrunedCounts; remainingBytes: number; sizeEvicted: number } {
    const budgetBytes = policy.totalByteBudgetMb * 1024 * 1024;
    const pruned: PrunedCounts = { tools: 0, outputs: 0, diffs: 0 };
    let totalBytes = initialTotalBytes;
    let sizeEvicted = 0;

    if (totalBytes > budgetBytes) {
      const oldestStmt = this.db.raw.query<{ kind: EventKind; id: string; byte_size: number }, [number]>(
        "SELECT kind, id, byte_size FROM events ORDER BY ts_ms ASC, id ASC, kind ASC LIMIT ?",
      );
      const delByPk = this.db.raw.query("DELETE FROM events WHERE kind = ? AND id = ?");

      while (totalBytes > budgetBytes) {
        const remainingCap =
          maxDeletions !== undefined ? maxDeletions - sizeEvicted : EVICTION_BATCH_SIZE;
        if (remainingCap <= 0) break;
        const batchSize = Math.min(EVICTION_BATCH_SIZE, remainingCap);
        const batch = oldestStmt.all(batchSize);
        if (batch.length === 0) break;
        for (const row of batch) {
          if (totalBytes <= budgetBytes) break;
          if (maxDeletions !== undefined && sizeEvicted >= maxDeletions) break;
          if (delByPk.run(row.kind, row.id).changes > 0) {
            totalBytes = Math.max(0, totalBytes - row.byte_size);
            sizeEvicted++;
            if (row.kind === "tool") pruned.tools++;
            else if (row.kind === "output") pruned.outputs++;
            else pruned.diffs++;
          }
        }
      }
    }

    return { pruned, remainingBytes: totalBytes, sizeEvicted };
  }

  private pruneAllInTx(
    nowMs: number,
    policy: EventHistoryPolicy = this.policy,
  ): { pruned: PrunedCounts; sizeEvicted: number; remainingBytes: number } {
    const cutoffMs = nowMs - policy.retentionDays * MS_PER_DAY;
    const maxItems = policy.maxItemsPerRepo;
    const pruned: PrunedCounts = { tools: 0, outputs: 0, diffs: 0 };

    // 1. Prune expired rows using events_retention index (ts_ms, id, kind).
    const expiredRows = this.db.raw
      .query<{ kind: EventKind; cnt: number }, [number]>(
        "SELECT kind, COUNT(*) AS cnt FROM events WHERE ts_ms < ? GROUP BY kind",
      )
      .all(cutoffMs);
    if (expiredRows.length > 0) {
      for (const r of expiredRows) {
        if (r.kind === "tool") pruned.tools += r.cnt;
        else if (r.kind === "output") pruned.outputs += r.cnt;
        else pruned.diffs += r.cnt;
      }
      this.db.raw.query("DELETE FROM events WHERE ts_ms < ?").run(cutoffMs);
    }

    // 2. Enforce per-repo-per-kind cap for any group exceeding maxItems.
    const overCapGroups = this.db.raw
      .query<{ repo_id: string; kind: EventKind }, [number]>(
        "SELECT repo_id, kind FROM events GROUP BY repo_id, kind HAVING COUNT(*) > ?",
      )
      .all(maxItems);
    for (const grp of overCapGroups) {
      const { removed } = this.pruneRepoKindCapInTx(grp.repo_id, grp.kind, maxItems);
      if (grp.kind === "tool") pruned.tools += removed;
      else if (grp.kind === "output") pruned.outputs += removed;
      else pruned.diffs += removed;
    }

    // 3. Enforce global UTF-8 byte budget (explicit policy convergence recomputes exact DB total).
    const currentTotal = this.queryTotalBytesFromDb();
    const evicted = this.evictOverBudgetInTx(policy, currentTotal);
    pruned.tools += evicted.pruned.tools;
    pruned.outputs += evicted.pruned.outputs;
    pruned.diffs += evicted.pruned.diffs;

    return {
      pruned,
      sizeEvicted: evicted.sizeEvicted,
      remainingBytes: evicted.remainingBytes,
    };
  }

  /**
   * Separates logical expiry (`ts_ms >= cutoffMs` enforced on every read) from bounded
   * physical cleanup (`HOT_PATH_EXPIRED_LIMIT` rows per read via `events_retention` index).
   * Returns `{ cutoffMs, hasRemainingExpired }` so callers filter logically expired rows
   * immediately even when >64 expired rows exist or a transient write error occurs.
   */
  private pruneExpiredIfNeeded(nowMs = Date.now()): { cutoffMs: number; hasRemainingExpired: boolean } {
    const cutoffMs = nowMs - this.policy.retentionDays * MS_PER_DAY;
    const hit = this.db.raw
      .query<{ hit: number }, [number]>("SELECT 1 AS hit FROM events WHERE ts_ms < ? LIMIT 1")
      .get(cutoffMs);
    if (!hit) {
      return { cutoffMs, hasRemainingExpired: false };
    }

    try {
      const res = this.db.immediate(() => {
        let totalBytes = this.readTotalBytesInTx();
        const expiredBatch = this.db.raw
          .query<{ kind: EventKind; id: string; byte_size: number }, [number, number]>(
            "SELECT kind, id, byte_size FROM events WHERE ts_ms < ? ORDER BY ts_ms ASC, id ASC, kind ASC LIMIT ?",
          )
          .all(cutoffMs, HOT_PATH_EXPIRED_LIMIT);
        if (expiredBatch.length > 0) {
          const delByPk = this.db.raw.query("DELETE FROM events WHERE kind = ? AND id = ?");
          for (const row of expiredBatch) {
            if (delByPk.run(row.kind, row.id).changes > 0) {
              totalBytes = Math.max(0, totalBytes - row.byte_size);
            }
          }
        }
        const stillExpired =
          expiredBatch.length >= HOT_PATH_EXPIRED_LIMIT &&
          this.db.raw
            .query<{ hit: number }, [number]>("SELECT 1 AS hit FROM events WHERE ts_ms < ? LIMIT 1")
            .get(cutoffMs) !== null;
        return { totalBytes, stillExpired };
      });
      this.applyEvictionStateAfterCommit(0, res.totalBytes, this.policy.totalByteBudgetMb * 1024 * 1024);
      return { cutoffMs, hasRemainingExpired: res.stillExpired };
    } catch (err) {
      this.reportPersistenceError(err, "pruneExpiredIfNeeded");
      return { cutoffMs, hasRemainingExpired: true };
    }
  }

  private getActiveTotalBytes(cutoffMs: number, hasRemainingExpired: boolean): number {
    if (!hasRemainingExpired) {
      return this.getTotalBytes();
    }
    return (
      this.db.raw
        .query<{ total: number }, [number]>(
          "SELECT COALESCE(SUM(byte_size), 0) AS total FROM events WHERE ts_ms >= ?",
        )
        .get(cutoffMs)?.total ?? 0
    );
  }

  private emit(repoId: string, msg: LiveRepoMessage): void {
    const subs = this.listeners.get(repoId);
    if (!subs) return;
    for (const fn of subs) {
      try {
        fn(msg);
      } catch {
        // listener failure must not affect MCP calls
      }
    }
  }

  private emitGlobal(msg: GlobalLiveMessage): void {
    if (this.globalListeners.size === 0) return;
    for (const fn of this.globalListeners) {
      try {
        fn(msg);
      } catch {
        // listener failure must not affect MCP calls
      }
    }
  }

  notifyConfigChanged(params: {
    scope: "global" | "repo_git_policy";
    configRevision: string;
    repoId?: string;
    updatedAt?: string;
  }): void {
    this.emitGlobal({
      type: "config",
      scope: params.scope,
      configRevision: params.configRevision,
      ...(params.repoId ? { repoId: params.repoId } : {}),
      updatedAt: params.updatedAt ?? new Date().toISOString(),
    });
  }

  subscribeAll(fn: (msg: GlobalLiveMessage) => void): () => void {
    this.globalListeners.add(fn);
    return () => {
      this.globalListeners.delete(fn);
    };
  }

  getGlobalListenerCount(): number {
    return this.globalListeners.size;
  }

  getAllActive(): ActiveCall[] {
    const out: ActiveCall[] = [];
    for (const c of this.activeCalls.values()) {
      out.push({ ...c });
    }
    return out.sort((a, b) => b.startedAt - a.startedAt);
  }

  subscribe(repoId: string, fn: (msg: LiveRepoMessage) => void): () => void {
    let subs = this.listeners.get(repoId);
    if (!subs) {
      subs = new Set();
      this.listeners.set(repoId, subs);
    }
    subs.add(fn);
    return () => {
      subs?.delete(fn);
      if (subs && subs.size === 0) this.listeners.delete(repoId);
    };
  }

  subscribeSummary(repoId: string, fn: (msg: RepoLiveSummaryMessage) => void): () => void {
    return this.subscribe(repoId, (msg) => {
      if (msg.type === "output") {
        fn({ type: "output", item: summarizeOutputEvent(msg.item) });
      } else if (msg.type === "diff") {
        fn({ type: "diff", item: summarizeDiffEvent(msg.item) });
      } else {
        fn(msg);
      }
    });
  }

  getActiveForRepo(repoId: string): ActiveCall[] {
    const out: ActiveCall[] = [];
    for (const c of this.activeCalls.values()) {
      if (c.repoId === repoId) out.push({ ...c });
    }
    return out.sort((a, b) => b.startedAt - a.startedAt);
  }

  startCall(params: { repoId: string; tool: string; summary: string }): string {
    const id = Bun.randomUUIDv7();
    this.activeCalls.set(id, {
      id,
      repoId: params.repoId,
      tool: params.tool,
      summary: clip(params.summary, 240),
      startedAt: Date.now(),
    });
    this.emit(params.repoId, { type: "active", active: this.getActiveForRepo(params.repoId) });
    this.emitGlobal({ type: "active", active: this.getAllActive() });
    return id;
  }

  attachPid(callId: string, pid: number): void {
    const c = this.activeCalls.get(callId);
    if (!c) return;
    c.pid = pid;
    this.emit(c.repoId, { type: "active", active: this.getActiveForRepo(c.repoId) });
    this.emitGlobal({ type: "active", active: this.getAllActive() });
  }

  endCall(callId: string): void {
    const c = this.activeCalls.get(callId);
    if (!c) return;
    this.activeCalls.delete(callId);
    this.emit(c.repoId, { type: "active", active: this.getActiveForRepo(c.repoId) });
    this.emitGlobal({ type: "active", active: this.getAllActive() });
  }

  private insertAndRetainSync(
    kind: EventKind,
    id: string,
    repoId: string,
    tsMs: number,
    summaryJson: string,
    payloadJson: string,
    byteSize: number,
  ): boolean {
    try {
      const committed = this.db.immediate(() => {
        const cutoffMs = Date.now() - this.policy.retentionDays * MS_PER_DAY;
        let totalBytes = this.readTotalBytesInTx();
        let inserted = false;

        if (tsMs >= cutoffMs) {
          this.db.raw
            .query(
              "INSERT INTO events (kind, id, repo_id, ts_ms, summary_json, payload_json, byte_size) VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .run(kind, id, repoId, tsMs, summaryJson, payloadJson, byteSize);
          totalBytes += byteSize;
          inserted = true;
        }

        // Bounded hot-path expiry sweep via events_retention index (never unbounded).
        const expiredBatch = this.db.raw
          .query<{ kind: EventKind; id: string; byte_size: number }, [number, number]>(
            "SELECT kind, id, byte_size FROM events WHERE ts_ms < ? ORDER BY ts_ms ASC, id ASC, kind ASC LIMIT ?",
          )
          .all(cutoffMs, HOT_PATH_EXPIRED_LIMIT);
        if (expiredBatch.length > 0) {
          const delByPk = this.db.raw.query("DELETE FROM events WHERE kind = ? AND id = ?");
          for (const row of expiredBatch) {
            if (delByPk.run(row.kind, row.id).changes > 0) {
              totalBytes = Math.max(0, totalBytes - row.byte_size);
            }
          }
        }

        // Bounded per-repo-per-kind cap enforcement.
        const capRes = this.pruneRepoKindCapInTx(
          repoId,
          kind,
          this.policy.maxItemsPerRepo,
          HOT_PATH_KIND_CAP_LIMIT,
        );
        totalBytes = Math.max(0, totalBytes - capRes.freedBytes);

        // Bounded global UTF-8 byte budget eviction (O(1) skip when under budget; zero SUM scan).
        const evicted = this.evictOverBudgetInTx(this.policy, totalBytes, HOT_PATH_EVICTION_LIMIT);
        return {
          inserted,
          sizeEvicted: evicted.sizeEvicted,
          remainingBytes: evicted.remainingBytes,
        };
      });

      // Update in-memory byte total and eviction flag strictly AFTER commit.
      this.applyEvictionStateAfterCommit(
        committed.sizeEvicted,
        committed.remainingBytes,
        this.policy.totalByteBudgetMb * 1024 * 1024,
      );
      return committed.inserted;
    } catch (err) {
      this.reportPersistenceError(err, `record:${kind}`);
      return false;
    }
  }

  recordTool(event: Omit<ToolEvent, "id" | "ts"> & { ts?: string }): ToolEvent {
    const item: ToolEvent = {
      ...event,
      id: Bun.randomUUIDv7(),
      summary: clip(event.summary, 240),
      ...(event.error ? { error: clip(event.error, 500) } : {}),
      ts: event.ts ?? new Date().toISOString(),
    };
    const payloadJson = JSON.stringify(item);
    const byteSize = Buffer.byteLength(payloadJson, "utf8");
    const tsMs = parseTsMs(item.ts);

    const committed = this.insertAndRetainSync(
      "tool",
      item.id,
      item.repoId,
      tsMs,
      payloadJson,
      payloadJson,
      byteSize,
    );

    // Emit SSE strictly AFTER commit; never emit for rolled-back writes.
    if (committed) {
      this.emit(event.repoId, { type: "tool", item });
      this.emitGlobal({ type: "tool", item });
    }
    return item;
  }

  recordOutput(event: Omit<OutputEvent, "id" | "ts"> & { ts?: string }): OutputEvent {
    const item: OutputEvent = {
      ...event,
      id: Bun.randomUUIDv7(),
      command: clip(event.command, 300),
      stdout: clip(event.stdout, this.policy.maxOutputChars),
      stderr: clip(event.stderr, this.policy.maxOutputChars),
      ts: event.ts ?? new Date().toISOString(),
    };
    const summary = summarizeOutputEvent(item);
    const summaryJson = JSON.stringify(summary);
    const payloadJson = JSON.stringify(item);
    const byteSize = Buffer.byteLength(payloadJson, "utf8");
    const tsMs = parseTsMs(item.ts);

    const committed = this.insertAndRetainSync(
      "output",
      item.id,
      item.repoId,
      tsMs,
      summaryJson,
      payloadJson,
      byteSize,
    );

    // Emit SSE strictly AFTER commit; never emit for rolled-back writes.
    if (committed) {
      this.emit(event.repoId, { type: "output", item });
      this.emitGlobal({ type: "output", item: summary });
    }
    return item;
  }

  recordDiff(event: Omit<DiffEvent, "id" | "ts"> & { ts?: string }): DiffEvent {
    const item: DiffEvent = {
      ...event,
      id: Bun.randomUUIDv7(),
      diff: clip(event.diff, this.policy.maxDiffChars),
      ts: event.ts ?? new Date().toISOString(),
    };
    const summary = summarizeDiffEvent(item);
    const summaryJson = JSON.stringify(summary);
    const payloadJson = JSON.stringify(item);
    const byteSize = Buffer.byteLength(payloadJson, "utf8");
    const tsMs = parseTsMs(item.ts);

    const committed = this.insertAndRetainSync(
      "diff",
      item.id,
      item.repoId,
      tsMs,
      summaryJson,
      payloadJson,
      byteSize,
    );

    // Emit SSE strictly AFTER commit; never emit for rolled-back writes.
    if (committed) {
      this.emit(event.repoId, { type: "diff", item });
      this.emitGlobal({ type: "diff", item: summary });
    }
    return item;
  }

  getRepoSnapshot(repoId: string): RepoEventsSnapshot {
    const { cutoffMs } = this.pruneExpiredIfNeeded();
    const stmt = this.db.raw.query<{ payload_json: string }, [string, string, number]>(
      "SELECT payload_json FROM events WHERE repo_id = ? AND kind = ? AND ts_ms >= ? ORDER BY ts_ms DESC, id DESC",
    );
    const tools = stmt.all(repoId, "tool", cutoffMs).map((r) => JSON.parse(r.payload_json) as ToolEvent);
    const outputs = stmt.all(repoId, "output", cutoffMs).map((r) => JSON.parse(r.payload_json) as OutputEvent);
    const diffs = stmt.all(repoId, "diff", cutoffMs).map((r) => JSON.parse(r.payload_json) as DiffEvent);
    return {
      active: this.getActiveForRepo(repoId),
      tools,
      outputs,
      diffs,
      panel: this.panelByRepo.get(repoId) ?? null,
    };
  }

  private getKindTotals(cutoffMs: number, repoId?: string): { tools: number; outputs: number; diffs: number } {
    const totals = { tools: 0, outputs: 0, diffs: 0 };
    if (repoId) {
      const rows = this.db.raw
        .query<{ kind: EventKind; cnt: number }, [string, number]>(
          "SELECT kind, COUNT(*) AS cnt FROM events WHERE repo_id = ? AND ts_ms >= ? GROUP BY kind",
        )
        .all(repoId, cutoffMs);
      for (const row of rows) {
        if (row.kind === "tool") totals.tools = row.cnt;
        else if (row.kind === "output") totals.outputs = row.cnt;
        else totals.diffs = row.cnt;
      }
      return totals;
    }

    const rows = this.db.raw
      .query<{ kind: EventKind; cnt: number }, [number]>(
        "SELECT kind, COUNT(*) AS cnt FROM events WHERE ts_ms >= ? GROUP BY kind",
      )
      .all(cutoffMs);
    for (const row of rows) {
      if (row.kind === "tool") totals.tools = row.cnt;
      else if (row.kind === "output") totals.outputs = row.cnt;
      else totals.diffs = row.cnt;
    }
    return totals;
  }

  getRepoSummarySnapshot(
    repoId: string,
    limits?: { tools?: number; outputs?: number; diffs?: number },
  ): RepoEventsSummarySnapshot {
    const { cutoffMs, hasRemainingExpired } = this.pruneExpiredIfNeeded();
    const defaultToolCap = Math.min(200, this.policy.initialPageSize * 2);
    const toolCap = Math.max(1, Math.min(200, limits?.tools ?? defaultToolCap));
    const outputCap = Math.max(1, Math.min(200, limits?.outputs ?? this.policy.initialPageSize));
    const diffCap = Math.max(1, Math.min(200, limits?.diffs ?? this.policy.initialPageSize));

    // Summary-only queries: NEVER select payload_json.
    const summaryStmt = this.db.raw.query<{ summary_json: string }, [string, string, number, number]>(
      "SELECT summary_json FROM events WHERE repo_id = ? AND kind = ? AND ts_ms >= ? ORDER BY ts_ms DESC, id DESC LIMIT ?",
    );
    const tools = summaryStmt.all(repoId, "tool", cutoffMs, toolCap).map((r) => JSON.parse(r.summary_json) as ToolEvent);
    const outputs = summaryStmt
      .all(repoId, "output", cutoffMs, outputCap)
      .map((r) => JSON.parse(r.summary_json) as OutputEventSummary);
    const diffs = summaryStmt
      .all(repoId, "diff", cutoffMs, diffCap)
      .map((r) => JSON.parse(r.summary_json) as DiffEventSummary);
    const totals = this.getKindTotals(cutoffMs, repoId);
    const totalBytes = this.getActiveTotalBytes(cutoffMs, hasRemainingExpired);

    return {
      active: this.getActiveForRepo(repoId),
      tools,
      outputs,
      diffs,
      panel: this.panelByRepo.get(repoId) ?? null,
      meta: {
        retentionDays: this.policy.retentionDays,
        maxItemsPerRepo: this.policy.maxItemsPerRepo,
        initialPageSize: this.policy.initialPageSize,
        totalByteBudgetMb: this.policy.totalByteBudgetMb,
        totalBytes,
        evictedBySize: this.evictedBySize,
        totals,
        hasMore: {
          tools: totals.tools > toolCap,
          outputs: totals.outputs > outputCap,
          diffs: totals.diffs > diffCap,
        },
      },
    };
  }

  getGlobalSnapshot(limits?: { tools?: number; outputs?: number; diffs?: number }): GlobalEventsSnapshot {
    const { cutoffMs, hasRemainingExpired } = this.pruneExpiredIfNeeded();
    const defaultToolCap = Math.min(200, this.policy.initialPageSize * 2);
    const toolCap = Math.max(1, Math.min(200, limits?.tools ?? defaultToolCap));
    const outputCap = Math.max(1, Math.min(200, limits?.outputs ?? this.policy.initialPageSize));
    const diffCap = Math.max(1, Math.min(200, limits?.diffs ?? this.policy.initialPageSize));

    // Summary-only queries: NEVER select payload_json.
    const summaryStmt = this.db.raw.query<{ summary_json: string }, [string, number, number]>(
      "SELECT summary_json FROM events WHERE kind = ? AND ts_ms >= ? ORDER BY ts_ms DESC, id DESC LIMIT ?",
    );

    const tools = summaryStmt.all("tool", cutoffMs, toolCap).map((r) => JSON.parse(r.summary_json) as ToolEvent);
    const outputs = summaryStmt
      .all("output", cutoffMs, outputCap)
      .map((r) => JSON.parse(r.summary_json) as OutputEventSummary);
    const diffs = summaryStmt
      .all("diff", cutoffMs, diffCap)
      .map((r) => JSON.parse(r.summary_json) as DiffEventSummary);
    const totals = this.getKindTotals(cutoffMs);
    const totalBytes = this.getActiveTotalBytes(cutoffMs, hasRemainingExpired);

    return {
      active: this.getAllActive(),
      tools,
      outputs,
      diffs,
      meta: {
        retentionDays: this.policy.retentionDays,
        maxItemsPerRepo: this.policy.maxItemsPerRepo,
        initialPageSize: this.policy.initialPageSize,
        totalByteBudgetMb: this.policy.totalByteBudgetMb,
        totalBytes,
        evictedBySize: this.evictedBySize,
        totals,
        hasMore: {
          tools: totals.tools > toolCap,
          outputs: totals.outputs > outputCap,
          diffs: totals.diffs > diffCap,
        },
      },
    };
  }

  /**
   * Indexed keyset pagination using `(ts_ms, id) < (?, ?)` DESC with `LIMIT pageSize + 1`
   * and logical expiry filter `ts_ms >= cutoffMs`.
   * Selects ONLY `summary_json` and uses `events_repo_kind_time` or `events_kind_time`.
   */
  getPage(params: {
    kind: EventKind;
    repoId?: string;
    beforeTs?: string;
    beforeId?: string;
    limit?: number;
  }): EventPageResult<ToolEvent | OutputEventSummary | DiffEventSummary> {
    const { cutoffMs } = this.pruneExpiredIfNeeded();
    const defaultCap =
      params.kind === "tool"
        ? Math.min(200, this.policy.initialPageSize * 2)
        : this.policy.initialPageSize;
    const cap = Math.max(1, Math.min(200, params.limit ?? defaultCap));
    const fetchLimit = cap + 1;

    let total: number;
    if (params.repoId) {
      total =
        this.db.raw
          .query<{ cnt: number }, [string, string, number]>(
            "SELECT COUNT(*) AS cnt FROM events WHERE repo_id = ? AND kind = ? AND ts_ms >= ?",
          )
          .get(params.repoId, params.kind, cutoffMs)?.cnt ?? 0;
    } else {
      total =
        this.db.raw
          .query<{ cnt: number }, [string, number]>(
            "SELECT COUNT(*) AS cnt FROM events WHERE kind = ? AND ts_ms >= ?",
          )
          .get(params.kind, cutoffMs)?.cnt ?? 0;
    }

    let rows: Array<{ summary_json: string }>;
    const beforeMs = params.beforeTs ? Date.parse(params.beforeTs) : Number.NaN;
    const hasCursor = Boolean(params.beforeTs && Number.isFinite(beforeMs));

    if (params.repoId) {
      if (hasCursor && params.beforeId) {
        rows = this.db.raw
          .query<{ summary_json: string }, [string, string, number, number, string, number]>(
            "SELECT summary_json FROM events WHERE repo_id = ? AND kind = ? AND ts_ms >= ? AND (ts_ms, id) < (?, ?) ORDER BY ts_ms DESC, id DESC LIMIT ?",
          )
          .all(params.repoId, params.kind, cutoffMs, Math.trunc(beforeMs), params.beforeId, fetchLimit);
      } else if (hasCursor) {
        rows = this.db.raw
          .query<{ summary_json: string }, [string, string, number, number, number]>(
            "SELECT summary_json FROM events WHERE repo_id = ? AND kind = ? AND ts_ms >= ? AND ts_ms < ? ORDER BY ts_ms DESC, id DESC LIMIT ?",
          )
          .all(params.repoId, params.kind, cutoffMs, Math.trunc(beforeMs), fetchLimit);
      } else {
        rows = this.db.raw
          .query<{ summary_json: string }, [string, string, number, number]>(
            "SELECT summary_json FROM events WHERE repo_id = ? AND kind = ? AND ts_ms >= ? ORDER BY ts_ms DESC, id DESC LIMIT ?",
          )
          .all(params.repoId, params.kind, cutoffMs, fetchLimit);
      }
    } else if (hasCursor && params.beforeId) {
      rows = this.db.raw
        .query<{ summary_json: string }, [string, number, number, string, number]>(
          "SELECT summary_json FROM events WHERE kind = ? AND ts_ms >= ? AND (ts_ms, id) < (?, ?) ORDER BY ts_ms DESC, id DESC LIMIT ?",
        )
        .all(params.kind, cutoffMs, Math.trunc(beforeMs), params.beforeId, fetchLimit);
    } else if (hasCursor) {
      rows = this.db.raw
        .query<{ summary_json: string }, [string, number, number, number]>(
          "SELECT summary_json FROM events WHERE kind = ? AND ts_ms >= ? AND ts_ms < ? ORDER BY ts_ms DESC, id DESC LIMIT ?",
        )
        .all(params.kind, cutoffMs, Math.trunc(beforeMs), fetchLimit);
    } else {
      rows = this.db.raw
        .query<{ summary_json: string }, [string, number, number]>(
          "SELECT summary_json FROM events WHERE kind = ? AND ts_ms >= ? ORDER BY ts_ms DESC, id DESC LIMIT ?",
        )
        .all(params.kind, cutoffMs, fetchLimit);
    }

    const hasMore = rows.length > cap;
    const pageRows = hasMore ? rows.slice(0, cap) : rows;
    const items = pageRows.map(
      (r) => JSON.parse(r.summary_json) as ToolEvent | OutputEventSummary | DiffEventSummary,
    );
    const last = items[items.length - 1];

    return {
      items,
      hasMore,
      nextCursor: hasMore && last ? { beforeTs: last.ts, beforeId: last.id } : null,
      total,
    };
  }

  getOutputById(id: string): OutputEvent | null {
    const { cutoffMs } = this.pruneExpiredIfNeeded();
    const row = this.db.raw
      .query<{ payload_json: string }, [string, number]>(
        "SELECT payload_json FROM events WHERE kind = 'output' AND id = ? AND ts_ms >= ?",
      )
      .get(id, cutoffMs);
    if (!row) return null;
    return JSON.parse(row.payload_json) as OutputEvent;
  }

  getDiffById(id: string): DiffEvent | null {
    const { cutoffMs } = this.pruneExpiredIfNeeded();
    const row = this.db.raw
      .query<{ payload_json: string }, [string, number]>(
        "SELECT payload_json FROM events WHERE kind = 'diff' AND id = ? AND ts_ms >= ?",
      )
      .get(id, cutoffMs);
    if (!row) return null;
    return JSON.parse(row.payload_json) as DiffEvent;
  }

  getGlobalRecentTools(limit = 10): ToolEvent[] {
    const { cutoffMs } = this.pruneExpiredIfNeeded();
    const cap = Math.max(1, limit);
    return this.db.raw
      .query<{ summary_json: string }, [number, number]>(
        "SELECT summary_json FROM events WHERE kind = 'tool' AND ts_ms >= ? ORDER BY ts_ms DESC, id DESC LIMIT ?",
      )
      .all(cutoffMs, cap)
      .map((r) => JSON.parse(r.summary_json) as ToolEvent);
  }

  setPanelState(repoId: string, panel: PanelState | null): void {
    if (panel) this.panelByRepo.set(repoId, panel);
    else this.panelByRepo.delete(repoId);
    this.emit(repoId, { type: "panel", panel });
  }

  getPanelState(repoId: string): PanelState | null {
    return this.panelByRepo.get(repoId) ?? null;
  }

  notifyGoalsChanged(repoId: string): void {
    this.emit(repoId, { type: "goals" });
  }

  notifySteerChanged(repoId: string): void {
    this.emit(repoId, { type: "steer" });
  }

  notifyMemoryChanged(repoId: string): void {
    this.emit(repoId, { type: "memory" });
  }

  async enablePersistence(_dataDir: string, _options?: { minIntervalMs?: number }): Promise<void> {
    // SQLite writes are committed synchronously on every record* call.
  }

  async flushPersistence(): Promise<void> {
    // No debounced JSON write queue exists in SQLite mode.
  }

  getPersistWriteCount(): number {
    return 0;
  }

  /**
   * Strict, deterministic audit-to-tool-event migration hydration helper.
   * - Requires an explicit stable `sourceId` (and optional `startOffset` for multi-batch imports);
   *   never generates random IDs.
   * - Strictly validates every entry (tool, repoId, ts); zero silent drops.
   * - Rejects payload collisions on identical IDs instead of silently ignoring via INSERT OR IGNORE;
   *   exact duplicate replays are idempotent.
   * - Never runs retention, per-repo cap pruning, or byte-budget eviction during hydration so
   *   migration parity verification sees 100% of historical entries.
   * - Never emits SSE events.
   */
  hydrateFromAudit(entries: AuditEntry[], options: HydrateFromAuditOptions): number {
    const sourceId = typeof options?.sourceId === "string" ? options.sourceId.trim() : "";
    if (!sourceId) {
      throw new Error("hydrateFromAudit requires a non-empty stable sourceId.");
    }
    const startOffset = options.startOffset ?? 0;
    if (!Number.isInteger(startOffset) || startOffset < 0) {
      throw new Error("hydrateFromAudit startOffset must be a non-negative integer.");
    }

    // Pre-validate all entries before opening the transaction so invalid inputs fail atomically.
    const prepared: Array<{
      id: string;
      repoId: string;
      tsMs: number;
      json: string;
      bytes: number;
    }> = [];
    const seenIds = new Set<string>();

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry || typeof entry !== "object") {
        throw new Error(`Migration audit entry #${startOffset + i} is not an object.`);
      }
      if (typeof entry.tool !== "string" || entry.tool.trim().length === 0) {
        throw new Error(`Migration audit entry #${startOffset + i} is missing a valid tool name.`);
      }
      if (typeof entry.repoId !== "string" || entry.repoId.trim().length === 0) {
        throw new Error(`Migration audit entry #${startOffset + i} is missing a valid repoId.`);
      }
      const tsMs = parseStrictTsMs(entry.ts, startOffset + i);
      const rawId = (entry as unknown as { id?: unknown }).id;
      const explicitId = typeof rawId === "string" && rawId.trim().length > 0 ? rawId.trim() : null;
      const id = explicitId ?? `${sourceId}:${startOffset + i}`;
      if (seenIds.has(id)) {
        throw new Error(`Duplicate migration event ID "${id}" within batch.`);
      }
      seenIds.add(id);

      const item: ToolEvent = {
        id,
        requestId: typeof entry.requestId === "string" ? entry.requestId : "",
        repoId: entry.repoId,
        tool: entry.tool,
        summary: clip(typeof entry.summary === "string" ? entry.summary : "", 240),
        ok: Boolean(entry.ok),
        durationMs: typeof entry.durationMs === "number" ? entry.durationMs : 0,
        ts: entry.ts,
        ...(typeof entry.error === "string" && entry.error ? { error: clip(entry.error, 500) } : {}),
      };
      const json = JSON.stringify(item);
      const bytes = Buffer.byteLength(json, "utf8");
      prepared.push({ id, repoId: item.repoId, tsMs, json, bytes });
    }

    try {
      const committed = this.db.immediate(() => {
        // Read pre-batch byte total BEFORE inserting so a cold cache never double-counts addedBytes.
        const baseBytes = this.readTotalBytesInTx();
        let count = 0;
        let addedBytes = 0;
        const existingStmt = this.db.raw.query<{ payload_json: string }, [string]>(
          "SELECT payload_json FROM events WHERE kind = 'tool' AND id = ?",
        );
        const insertStmt = this.db.raw.query(
          "INSERT INTO events (kind, id, repo_id, ts_ms, summary_json, payload_json, byte_size) VALUES ('tool', ?, ?, ?, ?, ?, ?)",
        );

        for (const rec of prepared) {
          const existing = existingStmt.get(rec.id);
          if (existing) {
            if (existing.payload_json === rec.json) {
              continue; // Exact idempotent replay
            }
            throw new Error(
              `Migration event ID collision for "tool:${rec.id}": existing payload differs from incoming record.`,
            );
          }
          insertStmt.run(rec.id, rec.repoId, rec.tsMs, rec.json, rec.json, rec.bytes);
          count++;
          addedBytes += rec.bytes;
        }

        return { count, totalBytes: baseBytes + addedBytes };
      });

      this.cachedTotalBytes = committed.totalBytes;
      return committed.count;
    } catch (err) {
      this.cachedTotalBytes = null;
      throw err;
    }
  }
}