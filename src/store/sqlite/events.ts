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

type EventKind = "tool" | "output" | "diff";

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
  // Ephemeral runtime state stays strictly in memory.
  private readonly activeCalls = new Map<string, ActiveCall>();
  private readonly panelByRepo = new Map<string, PanelState>();
  private readonly listeners = new Map<string, Set<(msg: LiveRepoMessage) => void>>();
  private readonly globalListeners = new Set<(msg: GlobalLiveMessage) => void>();

  private policy: EventHistoryPolicy;
  private evictedBySize = false;

  constructor(db: GmcpDatabase, limits?: Partial<AppLimits>) {
    this.db = db;
    this.policy = buildPolicy(limits);
  }

  getPolicy(): EventHistoryPolicy {
    return { ...this.policy };
  }

  getTotalBytes(): number {
    return (
      this.db.raw
        .query<{ total: number }, []>("SELECT COALESCE(SUM(byte_size), 0) AS total FROM events")
        .get()?.total ?? 0
    );
  }

  private applyEvictionStateAfterCommit(sizeEvicted: number, remainingBytes: number, budgetBytes?: number): void {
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
    const { pruned, sizeEvicted, remainingBytes } = this.db.immediate(() =>
      this.pruneAllInTx(Date.now(), nextPolicy),
    );
    // Update in-memory policy & eviction flag strictly AFTER commit.
    this.policy = nextPolicy;
    this.applyEvictionStateAfterCommit(sizeEvicted, remainingBytes, budgetBytes);
    return { pruned };
  }

  private pruneRepoKindCapInTx(repoId: string, kind: EventKind, maxItems: number): number {
    const cnt =
      this.db.raw
        .query<{ cnt: number }, [string, string]>(
          "SELECT COUNT(*) AS cnt FROM events WHERE repo_id = ? AND kind = ?",
        )
        .get(repoId, kind)?.cnt ?? 0;
    if (cnt <= maxItems) return 0;
    const excess = cnt - maxItems;
    return this.db.raw
      .query(
        "DELETE FROM events WHERE kind = ? AND id IN (SELECT id FROM events WHERE repo_id = ? AND kind = ? ORDER BY ts_ms ASC, id ASC LIMIT ?)",
      )
      .run(kind, repoId, kind, excess).changes;
  }

  private evictOverBudgetInTx(
    policy: EventHistoryPolicy,
  ): { pruned: PrunedCounts; remainingBytes: number; sizeEvicted: number } {
    const budgetBytes = policy.totalByteBudgetMb * 1024 * 1024;
    const pruned: PrunedCounts = { tools: 0, outputs: 0, diffs: 0 };

    let totalBytes =
      this.db.raw
        .query<{ total: number }, []>("SELECT COALESCE(SUM(byte_size), 0) AS total FROM events")
        .get()?.total ?? 0;
    let sizeEvicted = 0;

    if (totalBytes > budgetBytes) {
      const oldestStmt = this.db.raw.query<{ kind: EventKind; id: string; byte_size: number }, [number]>(
        "SELECT kind, id, byte_size FROM events ORDER BY ts_ms ASC, id ASC, kind ASC LIMIT ?",
      );
      const delByPk = this.db.raw.query("DELETE FROM events WHERE kind = ? AND id = ?");

      while (totalBytes > budgetBytes) {
        const batch = oldestStmt.all(EVICTION_BATCH_SIZE);
        if (batch.length === 0) break;
        for (const row of batch) {
          if (totalBytes <= budgetBytes) break;
          delByPk.run(row.kind, row.id);
          totalBytes = Math.max(0, totalBytes - row.byte_size);
          sizeEvicted++;
          if (row.kind === "tool") pruned.tools++;
          else if (row.kind === "output") pruned.outputs++;
          else pruned.diffs++;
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
      const removed = this.pruneRepoKindCapInTx(grp.repo_id, grp.kind, maxItems);
      if (grp.kind === "tool") pruned.tools += removed;
      else if (grp.kind === "output") pruned.outputs += removed;
      else pruned.diffs += removed;
    }

    // 3. Enforce global UTF-8 byte budget.
    const evicted = this.evictOverBudgetInTx(policy);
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
   * Keeps read paths (`getPage`, `getGlobalSnapshot`, `getOutputById`, etc.) strictly
   * read-only unless expired rows actually exist (checked via `events_retention` index).
   */
  private pruneExpiredIfNeeded(nowMs = Date.now()): void {
    const cutoffMs = nowMs - this.policy.retentionDays * MS_PER_DAY;
    const hit = this.db.raw
      .query<{ hit: number }, [number]>("SELECT 1 AS hit FROM events WHERE ts_ms < ? LIMIT 1")
      .get(cutoffMs);
    if (hit) {
      const { sizeEvicted, remainingBytes } = this.db.immediate(() =>
        this.pruneAllInTx(nowMs, this.policy),
      );
      this.applyEvictionStateAfterCommit(sizeEvicted, remainingBytes);
    }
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
  ): void {
    const { sizeEvicted, remainingBytes } = this.db.immediate(() => {
      const cutoffMs = Date.now() - this.policy.retentionDays * MS_PER_DAY;
      if (tsMs >= cutoffMs) {
        this.db.raw
          .query(
            "INSERT INTO events (kind, id, repo_id, ts_ms, summary_json, payload_json, byte_size) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .run(kind, id, repoId, tsMs, summaryJson, payloadJson, byteSize);
      }

      // Prune expired rows and enforce per-repo-per-kind cap + global UTF-8 byte budget.
      this.db.raw.query("DELETE FROM events WHERE ts_ms < ?").run(cutoffMs);
      this.pruneRepoKindCapInTx(repoId, kind, this.policy.maxItemsPerRepo);
      return this.evictOverBudgetInTx(this.policy);
    });
    // Update in-memory eviction flag strictly AFTER commit.
    this.applyEvictionStateAfterCommit(sizeEvicted, remainingBytes);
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

    this.insertAndRetainSync("tool", item.id, item.repoId, tsMs, payloadJson, payloadJson, byteSize);

    // Emit SSE strictly AFTER commit.
    this.emit(event.repoId, { type: "tool", item });
    this.emitGlobal({ type: "tool", item });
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

    this.insertAndRetainSync("output", item.id, item.repoId, tsMs, summaryJson, payloadJson, byteSize);

    // Emit SSE strictly AFTER commit.
    this.emit(event.repoId, { type: "output", item });
    this.emitGlobal({ type: "output", item: summary });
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

    this.insertAndRetainSync("diff", item.id, item.repoId, tsMs, summaryJson, payloadJson, byteSize);

    // Emit SSE strictly AFTER commit.
    this.emit(event.repoId, { type: "diff", item });
    this.emitGlobal({ type: "diff", item: summary });
    return item;
  }

  getRepoSnapshot(repoId: string): RepoEventsSnapshot {
    this.pruneExpiredIfNeeded();
    const stmt = this.db.raw.query<{ payload_json: string }, [string, string]>(
      "SELECT payload_json FROM events WHERE repo_id = ? AND kind = ? ORDER BY ts_ms DESC, id DESC",
    );
    const tools = stmt.all(repoId, "tool").map((r) => JSON.parse(r.payload_json) as ToolEvent);
    const outputs = stmt.all(repoId, "output").map((r) => JSON.parse(r.payload_json) as OutputEvent);
    const diffs = stmt.all(repoId, "diff").map((r) => JSON.parse(r.payload_json) as DiffEvent);
    return {
      active: this.getActiveForRepo(repoId),
      tools,
      outputs,
      diffs,
      panel: this.panelByRepo.get(repoId) ?? null,
    };
  }

  private getKindTotals(repoId?: string): { tools: number; outputs: number; diffs: number } {
    const totals = { tools: 0, outputs: 0, diffs: 0 };
    if (repoId) {
      const rows = this.db.raw
        .query<{ kind: EventKind; cnt: number }, [string]>(
          "SELECT kind, COUNT(*) AS cnt FROM events WHERE repo_id = ? GROUP BY kind",
        )
        .all(repoId);
      for (const row of rows) {
        if (row.kind === "tool") totals.tools = row.cnt;
        else if (row.kind === "output") totals.outputs = row.cnt;
        else totals.diffs = row.cnt;
      }
      return totals;
    }

    const rows = this.db.raw
      .query<{ kind: EventKind; cnt: number }, []>("SELECT kind, COUNT(*) AS cnt FROM events GROUP BY kind")
      .all();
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
    this.pruneExpiredIfNeeded();
    const defaultToolCap = Math.min(200, this.policy.initialPageSize * 2);
    const toolCap = Math.max(1, Math.min(200, limits?.tools ?? defaultToolCap));
    const outputCap = Math.max(1, Math.min(200, limits?.outputs ?? this.policy.initialPageSize));
    const diffCap = Math.max(1, Math.min(200, limits?.diffs ?? this.policy.initialPageSize));

    // Summary-only queries: NEVER select payload_json.
    const summaryStmt = this.db.raw.query<{ summary_json: string }, [string, string, number]>(
      "SELECT summary_json FROM events WHERE repo_id = ? AND kind = ? ORDER BY ts_ms DESC, id DESC LIMIT ?",
    );
    const tools = summaryStmt.all(repoId, "tool", toolCap).map((r) => JSON.parse(r.summary_json) as ToolEvent);
    const outputs = summaryStmt
      .all(repoId, "output", outputCap)
      .map((r) => JSON.parse(r.summary_json) as OutputEventSummary);
    const diffs = summaryStmt
      .all(repoId, "diff", diffCap)
      .map((r) => JSON.parse(r.summary_json) as DiffEventSummary);
    const totals = this.getKindTotals(repoId);
    const totalBytes = this.getTotalBytes();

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
    this.pruneExpiredIfNeeded();
    const defaultToolCap = Math.min(200, this.policy.initialPageSize * 2);
    const toolCap = Math.max(1, Math.min(200, limits?.tools ?? defaultToolCap));
    const outputCap = Math.max(1, Math.min(200, limits?.outputs ?? this.policy.initialPageSize));
    const diffCap = Math.max(1, Math.min(200, limits?.diffs ?? this.policy.initialPageSize));

    // Summary-only queries: NEVER select payload_json.
    const summaryStmt = this.db.raw.query<{ summary_json: string }, [string, number]>(
      "SELECT summary_json FROM events WHERE kind = ? ORDER BY ts_ms DESC, id DESC LIMIT ?",
    );
    const tools = summaryStmt.all("tool", toolCap).map((r) => JSON.parse(r.summary_json) as ToolEvent);
    const outputs = summaryStmt
      .all("output", outputCap)
      .map((r) => JSON.parse(r.summary_json) as OutputEventSummary);
    const diffs = summaryStmt
      .all("diff", diffCap)
      .map((r) => JSON.parse(r.summary_json) as DiffEventSummary);
    const totals = this.getKindTotals();
    const totalBytes = this.getTotalBytes();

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
   * Indexed keyset pagination using `(ts_ms, id) < (?, ?)` DESC with `LIMIT pageSize + 1`.
   * Selects ONLY `summary_json` and uses `events_repo_kind_time` or `events_kind_time`.
   */
  getPage(params: {
    kind: EventKind;
    repoId?: string;
    beforeTs?: string;
    beforeId?: string;
    limit?: number;
  }): EventPageResult<ToolEvent | OutputEventSummary | DiffEventSummary> {
    this.pruneExpiredIfNeeded();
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
          .query<{ cnt: number }, [string, string]>(
            "SELECT COUNT(*) AS cnt FROM events WHERE repo_id = ? AND kind = ?",
          )
          .get(params.repoId, params.kind)?.cnt ?? 0;
    } else {
      total =
        this.db.raw
          .query<{ cnt: number }, [string]>("SELECT COUNT(*) AS cnt FROM events WHERE kind = ?")
          .get(params.kind)?.cnt ?? 0;
    }

    let rows: Array<{ summary_json: string }>;
    const beforeMs = params.beforeTs ? Date.parse(params.beforeTs) : Number.NaN;
    const hasCursor = Boolean(params.beforeTs && Number.isFinite(beforeMs));

    if (params.repoId) {
      if (hasCursor && params.beforeId) {
        rows = this.db.raw
          .query<{ summary_json: string }, [string, string, number, string, number]>(
            "SELECT summary_json FROM events WHERE repo_id = ? AND kind = ? AND (ts_ms, id) < (?, ?) ORDER BY ts_ms DESC, id DESC LIMIT ?",
          )
          .all(params.repoId, params.kind, Math.trunc(beforeMs), params.beforeId, fetchLimit);
      } else if (hasCursor) {
        rows = this.db.raw
          .query<{ summary_json: string }, [string, string, number, number]>(
            "SELECT summary_json FROM events WHERE repo_id = ? AND kind = ? AND ts_ms < ? ORDER BY ts_ms DESC, id DESC LIMIT ?",
          )
          .all(params.repoId, params.kind, Math.trunc(beforeMs), fetchLimit);
      } else {
        rows = this.db.raw
          .query<{ summary_json: string }, [string, string, number]>(
            "SELECT summary_json FROM events WHERE repo_id = ? AND kind = ? ORDER BY ts_ms DESC, id DESC LIMIT ?",
          )
          .all(params.repoId, params.kind, fetchLimit);
      }
    } else if (hasCursor && params.beforeId) {
      rows = this.db.raw
        .query<{ summary_json: string }, [string, number, string, number]>(
          "SELECT summary_json FROM events WHERE kind = ? AND (ts_ms, id) < (?, ?) ORDER BY ts_ms DESC, id DESC LIMIT ?",
        )
        .all(params.kind, Math.trunc(beforeMs), params.beforeId, fetchLimit);
    } else if (hasCursor) {
      rows = this.db.raw
        .query<{ summary_json: string }, [string, number, number]>(
          "SELECT summary_json FROM events WHERE kind = ? AND ts_ms < ? ORDER BY ts_ms DESC, id DESC LIMIT ?",
        )
        .all(params.kind, Math.trunc(beforeMs), fetchLimit);
    } else {
      rows = this.db.raw
        .query<{ summary_json: string }, [string, number]>(
          "SELECT summary_json FROM events WHERE kind = ? ORDER BY ts_ms DESC, id DESC LIMIT ?",
        )
        .all(params.kind, fetchLimit);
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
    this.pruneExpiredIfNeeded();
    const row = this.db.raw
      .query<{ payload_json: string }, [string]>(
        "SELECT payload_json FROM events WHERE kind = 'output' AND id = ?",
      )
      .get(id);
    if (!row) return null;
    return JSON.parse(row.payload_json) as OutputEvent;
  }

  getDiffById(id: string): DiffEvent | null {
    this.pruneExpiredIfNeeded();
    const row = this.db.raw
      .query<{ payload_json: string }, [string]>(
        "SELECT payload_json FROM events WHERE kind = 'diff' AND id = ?",
      )
      .get(id);
    if (!row) return null;
    return JSON.parse(row.payload_json) as DiffEvent;
  }

  getGlobalRecentTools(limit = 10): ToolEvent[] {
    this.pruneExpiredIfNeeded();
    const cap = Math.max(1, limit);
    return this.db.raw
      .query<{ summary_json: string }, [number]>(
        "SELECT summary_json FROM events WHERE kind = 'tool' ORDER BY ts_ms DESC, id DESC LIMIT ?",
      )
      .all(cap)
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
   * Idempotent audit-to-tool-event hydration helper (used by migration / parity tests).
   * Does not emit SSE events. Uses deterministic IDs when provided.
   */
  hydrateFromAudit(entries: AuditEntry[], stableIdPrefix?: string): number {
    const cutoffMs = Date.now() - this.policy.retentionDays * MS_PER_DAY;
    const maxItems = this.policy.maxItemsPerRepo;

    const committed = this.db.immediate(() => {
      let count = 0;
      const insertedPerRepo = new Map<string, number>();
      const existingCountStmt = this.db.raw.query<{ cnt: number }, [string]>(
        "SELECT COUNT(*) AS cnt FROM events WHERE repo_id = ? AND kind = 'tool'",
      );
      const insertStmt = this.db.raw.query(
        "INSERT OR IGNORE INTO events (kind, id, repo_id, ts_ms, summary_json, payload_json, byte_size) VALUES ('tool', ?, ?, ?, ?, ?, ?)",
      );

      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        if (typeof entry.tool !== "string" || !entry.tool) continue;
        if (typeof entry.repoId !== "string" || !entry.repoId) continue;
        const ts = typeof entry.ts === "string" ? entry.ts : new Date().toISOString();
        const tsMs = parseTsMs(ts);
        if (tsMs < cutoffMs) continue;

        let repoCount = insertedPerRepo.get(entry.repoId);
        if (repoCount === undefined) {
          repoCount = existingCountStmt.get(entry.repoId)?.cnt ?? 0;
          insertedPerRepo.set(entry.repoId, repoCount);
        }
        if (repoCount >= maxItems) continue;

        const id = stableIdPrefix ? `${stableIdPrefix}:${i}` : Bun.randomUUIDv7();
        const item: ToolEvent = {
          id,
          requestId: typeof entry.requestId === "string" ? entry.requestId : "",
          repoId: entry.repoId,
          tool: entry.tool,
          summary: clip(typeof entry.summary === "string" ? entry.summary : "", 240),
          ok: Boolean(entry.ok),
          durationMs: typeof entry.durationMs === "number" ? entry.durationMs : 0,
          ts,
          ...(typeof entry.error === "string" && entry.error ? { error: clip(entry.error, 500) } : {}),
        };
        const json = JSON.stringify(item);
        const bytes = Buffer.byteLength(json, "utf8");
        const changes = insertStmt.run(id, item.repoId, tsMs, json, json, bytes).changes;
        if (changes > 0) {
          insertedPerRepo.set(entry.repoId, repoCount + 1);
          count++;
        }
      }

      const evicted = this.evictOverBudgetInTx(this.policy);
      return {
        count,
        sizeEvicted: evicted.sizeEvicted,
        remainingBytes: evicted.remainingBytes,
      };
    });

    this.applyEvictionStateAfterCommit(committed.sizeEvicted, committed.remainingBytes);
    return committed.count;
  }
}
