import { readFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_LIMITS } from "../config.ts";
import type { AuditEntry } from "../security/audit.ts";
import { redactString } from "../security/redact.ts";
import { atomicWriteFile } from "../store/fs-durable.ts";
import type { AppLimits } from "../types.ts";

export interface ActiveCall {
  id: string;
  repoId: string;
  tool: string;
  summary: string;
  startedAt: number;
  pid?: number;
}

export interface ToolEvent {
  id: string;
  requestId: string;
  repoId: string;
  tool: string;
  summary: string;
  ok: boolean;
  durationMs: number;
  ts: string;
  error?: string;
}

export interface OutputEvent {
  id: string;
  requestId: string;
  repoId: string;
  command: string;
  cwd: string;
  exitCode: number | null;
  timedOut: boolean;
  overflow: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
  ts: string;
}

export interface DiffEvent {
  id: string;
  requestId: string;
  repoId: string;
  path: string;
  action: "edit" | "write";
  diff: string;
  snapshotId?: string;
  bytes: number;
  ts: string;
}

export interface PanelState {
  repoId: string;
  mode: "file" | "url";
  path?: string;
  url?: string;
  title: string;
  note?: string;
  updatedAt: string;
}

export type LiveRepoMessage =
  | { type: "active"; active: ActiveCall[] }
  | { type: "tool"; item: ToolEvent }
  | { type: "output"; item: OutputEvent }
  | { type: "diff"; item: DiffEvent }
  | { type: "goals" }
  | { type: "steer" }
  | { type: "panel"; panel: PanelState | null };

export interface OutputEventSummary {
  id: string;
  requestId: string;
  repoId: string;
  command: string;
  cwd: string;
  exitCode: number | null;
  timedOut: boolean;
  overflow: boolean;
  durationMs: number;
  ts: string;
  stdoutBytes: number;
  stderrBytes: number;
  hasOutput: boolean;
}

export interface DiffEventSummary {
  id: string;
  requestId: string;
  repoId: string;
  path: string;
  action: "edit" | "write";
  snapshotId?: string;
  bytes: number;
  diffBytes: number;
  ts: string;
}

export type RepoLiveSummaryMessage =
  | { type: "active"; active: ActiveCall[] }
  | { type: "tool"; item: ToolEvent }
  | { type: "output"; item: OutputEventSummary }
  | { type: "diff"; item: DiffEventSummary }
  | { type: "goals" }
  | { type: "steer" }
  | { type: "panel"; panel: PanelState | null };

export type GlobalLiveMessage =
  | { type: "active"; active: ActiveCall[] }
  | { type: "tool"; item: ToolEvent }
  | { type: "output"; item: OutputEventSummary }
  | { type: "diff"; item: DiffEventSummary };

export interface EventHistoryPolicy {
  retentionDays: number;
  maxItemsPerRepo: number;
  initialPageSize: number;
  totalByteBudgetMb: number;
  maxOutputChars: number;
  maxDiffChars: number;
}

export interface EventHistoryMeta {
  retentionDays: number;
  maxItemsPerRepo: number;
  initialPageSize: number;
  totalByteBudgetMb: number;
  totalBytes: number;
  evictedBySize: boolean;
  totals: {
    tools: number;
    outputs: number;
    diffs: number;
  };
  hasMore: {
    tools: boolean;
    outputs: boolean;
    diffs: boolean;
  };
}

export interface GlobalEventsSnapshot {
  active: ActiveCall[];
  tools: ToolEvent[];
  outputs: OutputEventSummary[];
  diffs: DiffEventSummary[];
  meta: EventHistoryMeta;
}

export interface RepoEventsSummarySnapshot {
  active: ActiveCall[];
  tools: ToolEvent[];
  outputs: OutputEventSummary[];
  diffs: DiffEventSummary[];
  panel: PanelState | null;
  meta: EventHistoryMeta;
}

export interface EventPageCursor {
  beforeTs: string;
  beforeId: string;
}

export interface EventPageResult<T> {
  items: T[];
  hasMore: boolean;
  nextCursor: EventPageCursor | null;
  total: number;
}

export interface PrunedCounts {
  tools: number;
  outputs: number;
  diffs: number;
}


/**
 * Deliberate change from 500 ms in Stage 0: enforce a minimum 5-second gap
 * between events_history.json writes to reduce disk churn, skip writes when
 * nothing changed, and flush immediately on shutdown and restart.
 */
export const PERSIST_MIN_INTERVAL_MS = 5_000;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function summarizeOutputEvent(o: OutputEvent): OutputEventSummary {
  const stdoutBytes = Buffer.byteLength(o.stdout, "utf8");
  const stderrBytes = Buffer.byteLength(o.stderr, "utf8");
  return {
    id: o.id,
    requestId: o.requestId,
    repoId: o.repoId,
    command: o.command,
    cwd: o.cwd,
    exitCode: o.exitCode,
    timedOut: o.timedOut,
    overflow: o.overflow,
    durationMs: o.durationMs,
    ts: o.ts,
    stdoutBytes,
    stderrBytes,
    hasOutput: stdoutBytes > 0 || stderrBytes > 0,
  };
}

export function summarizeDiffEvent(d: DiffEvent): DiffEventSummary {
  return {
    id: d.id,
    requestId: d.requestId,
    repoId: d.repoId,
    path: d.path,
    action: d.action,
    ...(d.snapshotId ? { snapshotId: d.snapshotId } : {}),
    bytes: d.bytes,
    diffBytes: Buffer.byteLength(d.diff, "utf8"),
    ts: d.ts,
  };
}

export interface RepoEventsSnapshot {
  active: ActiveCall[];
  tools: ToolEvent[];
  outputs: OutputEvent[];
  diffs: DiffEvent[];
  panel: PanelState | null;
}

function clip(text: string, max: number): string {
  const safe = redactString(text);
  if (safe.length <= max) return safe;
  return `${safe.slice(0, max)}\n...[truncated]`;
}

function compareDesc(a: { ts: string; id: string }, b: { ts: string; id: string }): number {
  const cmp = b.ts.localeCompare(a.ts);
  return cmp !== 0 ? cmp : b.id.localeCompare(a.id);
}

/**
 * Insert into a descending-sorted (newest-first) list. Fast-paths unshift for the
 * common monotonic case while keeping evictOverBudget()'s tail-pop invariant exact
 * even when callers supply an explicit out-of-order timestamp.
 */
function insertSortedDesc<T extends { ts: string; id: string }>(list: T[], item: T): void {
  if (list.length === 0 || compareDesc(item, list[0]!) <= 0) {
    list.unshift(item);
    return;
  }
  let lo = 1;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compareDesc(item, list[mid]!) <= 0) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  list.splice(lo, 0, item);
}

function isOlderThanCursor(item: { ts: string; id: string }, beforeTs: string, beforeId?: string): boolean {
  const cmp = item.ts.localeCompare(beforeTs);
  if (cmp < 0) return true;
  if (cmp > 0) return false;
  if (!beforeId) return false;
  return item.id.localeCompare(beforeId) < 0;
}

function measureItemUtf8Bytes(item: ToolEvent | OutputEvent | DiffEvent): number {
  return Buffer.byteLength(JSON.stringify(item), "utf8");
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

export class RepoEventBus {
  private readonly activeCalls = new Map<string, ActiveCall>();
  private readonly toolsByRepo = new Map<string, ToolEvent[]>();
  private readonly outputsByRepo = new Map<string, OutputEvent[]>();
  private readonly diffsByRepo = new Map<string, DiffEvent[]>();
  private readonly panelByRepo = new Map<string, PanelState>();
  private readonly listeners = new Map<string, Set<(msg: LiveRepoMessage) => void>>();
  private readonly globalListeners = new Set<(msg: GlobalLiveMessage) => void>();

  // O(1) incremental UTF-8 byte accounting: measure each item once on insert,
  // maintain a running total across all repos, and evict oldest items when over budget.
  private readonly itemBytes = new Map<string, number>();
  private totalBytes = 0;
  private evictedBySize = false;

  private policy: EventHistoryPolicy;
  private persistPath: string | null = null;
  private persistMinIntervalMs = PERSIST_MIN_INTERVAL_MS;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private persistDirty = false;
  private lastPersistAt = 0;
  private persistWriteCount = 0;
  private persistQueue: Promise<void> = Promise.resolve();

  constructor(limits?: Partial<AppLimits>) {
    this.policy = buildPolicy(limits);
  }

  getPolicy(): EventHistoryPolicy {
    return { ...this.policy };
  }

  getTotalBytes(): number {
    return this.totalBytes;
  }

  getPersistWriteCount(): number {
    return this.persistWriteCount;
  }

  /**
   * Live-apply updated limits. Lowering maxOutputChars or maxDiffChars applies
   * only to newly inserted items; existing items are only removed by retention,
   * per-repo item caps, or the total UTF-8 byte budget.
   */
  applyPolicy(limits: Partial<AppLimits>): { pruned: PrunedCounts } {
    this.policy = buildPolicy({
      eventRetentionDays: limits.eventRetentionDays ?? this.policy.retentionDays,
      eventMaxItemsPerRepo: limits.eventMaxItemsPerRepo ?? this.policy.maxItemsPerRepo,
      eventInitialPageSize: limits.eventInitialPageSize ?? this.policy.initialPageSize,
      eventTotalByteBudgetMb: limits.eventTotalByteBudgetMb ?? this.policy.totalByteBudgetMb,
      eventMaxOutputChars: limits.eventMaxOutputChars ?? this.policy.maxOutputChars,
      eventMaxDiffChars: limits.eventMaxDiffChars ?? this.policy.maxDiffChars,
    });
    const budgetBytes = this.policy.totalByteBudgetMb * 1024 * 1024;
    const { pruned, sizeEvicted } = this.pruneAllWithStats();
    if (sizeEvicted === 0 && this.totalBytes <= budgetBytes) {
      this.evictedBySize = false;
    }
    if (pruned.outputs > 0 || pruned.diffs > 0) {
      this.schedulePersist();
    }
    return { pruned };
  }

  private trackItemInsert(item: ToolEvent | OutputEvent | DiffEvent): void {
    const bytes = measureItemUtf8Bytes(item);
    const prev = this.itemBytes.get(item.id) ?? 0;
    this.itemBytes.set(item.id, bytes);
    this.totalBytes = Math.max(0, this.totalBytes - prev + bytes);
  }

  private trackItemRemove(id: string): void {
    const bytes = this.itemBytes.get(id);
    if (bytes === undefined) return;
    this.itemBytes.delete(id);
    this.totalBytes = Math.max(0, this.totalBytes - bytes);
  }

  private pruneListByAgeAndCap<T extends { id: string; ts: string }>(
    list: T[],
    cutoffMs: number,
    maxItems: number,
  ): { kept: T[]; removed: number } {
    const kept: T[] = [];
    let removed = 0;
    for (const item of list) {
      const t = Date.parse(item.ts);
      const expired = Number.isFinite(t) && t < cutoffMs;
      if (!expired && kept.length < maxItems) {
        kept.push(item);
      } else {
        this.trackItemRemove(item.id);
        removed++;
      }
    }
    return { kept, removed };
  }

  private evictOverBudget(): PrunedCounts {
    const budgetBytes = this.policy.totalByteBudgetMb * 1024 * 1024;
    const pruned: PrunedCounts = { tools: 0, outputs: 0, diffs: 0 };

    while (this.totalBytes > budgetBytes) {
      let oldestKind: "tool" | "output" | "diff" | null = null;
      let oldestRepoId = "";
      let oldestItem: { id: string; ts: string } | null = null;

      const consider = (
        kind: "tool" | "output" | "diff",
        map: Map<string, Array<{ id: string; ts: string }>>,
      ) => {
        for (const [repoId, list] of map.entries()) {
          if (list.length === 0) continue;
          const tail = list[list.length - 1]!;
          if (
            !oldestItem ||
            tail.ts.localeCompare(oldestItem.ts) < 0 ||
            (tail.ts === oldestItem.ts && tail.id.localeCompare(oldestItem.id) < 0)
          ) {
            oldestItem = tail;
            oldestKind = kind;
            oldestRepoId = repoId;
          }
        }
      };

      consider("tool", this.toolsByRepo);
      consider("output", this.outputsByRepo);
      consider("diff", this.diffsByRepo);

      if (!oldestKind || !oldestItem) break;

      if (oldestKind === "tool") {
        const list = this.toolsByRepo.get(oldestRepoId);
        const popped = list?.pop();
        if (popped) {
          this.trackItemRemove(popped.id);
          pruned.tools++;
        }
        if (list && list.length === 0) this.toolsByRepo.delete(oldestRepoId);
      } else if (oldestKind === "output") {
        const list = this.outputsByRepo.get(oldestRepoId);
        const popped = list?.pop();
        if (popped) {
          this.trackItemRemove(popped.id);
          pruned.outputs++;
        }
        if (list && list.length === 0) this.outputsByRepo.delete(oldestRepoId);
      } else {
        const list = this.diffsByRepo.get(oldestRepoId);
        const popped = list?.pop();
        if (popped) {
          this.trackItemRemove(popped.id);
          pruned.diffs++;
        }
        if (list && list.length === 0) this.diffsByRepo.delete(oldestRepoId);
      }

      this.evictedBySize = true;
    }

    if (this.totalBytes === 0) {
      this.evictedBySize = false;
    }
    return pruned;
  }

  private pruneAllWithStats(nowMs = Date.now()): { pruned: PrunedCounts; sizeEvicted: number } {
    const cutoffMs = nowMs - this.policy.retentionDays * MS_PER_DAY;
    const maxItems = this.policy.maxItemsPerRepo;
    const pruned: PrunedCounts = { tools: 0, outputs: 0, diffs: 0 };

    for (const [repoId, list] of this.toolsByRepo.entries()) {
      const res = this.pruneListByAgeAndCap(list, cutoffMs, maxItems);
      pruned.tools += res.removed;
      if (res.kept.length === 0) this.toolsByRepo.delete(repoId);
      else if (res.removed > 0) this.toolsByRepo.set(repoId, res.kept);
    }

    for (const [repoId, list] of this.outputsByRepo.entries()) {
      const res = this.pruneListByAgeAndCap(list, cutoffMs, maxItems);
      pruned.outputs += res.removed;
      if (res.kept.length === 0) this.outputsByRepo.delete(repoId);
      else if (res.removed > 0) this.outputsByRepo.set(repoId, res.kept);
    }

    for (const [repoId, list] of this.diffsByRepo.entries()) {
      const res = this.pruneListByAgeAndCap(list, cutoffMs, maxItems);
      pruned.diffs += res.removed;
      if (res.kept.length === 0) this.diffsByRepo.delete(repoId);
      else if (res.removed > 0) this.diffsByRepo.set(repoId, res.kept);
    }

    const evicted = this.evictOverBudget();
    const sizeEvicted = evicted.tools + evicted.outputs + evicted.diffs;
    pruned.tools += evicted.tools;
    pruned.outputs += evicted.outputs;
    pruned.diffs += evicted.diffs;
    return { pruned, sizeEvicted };
  }

  private pruneAll(nowMs = Date.now()): PrunedCounts {
    return this.pruneAllWithStats(nowMs).pruned;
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

  recordTool(event: Omit<ToolEvent, "id" | "ts"> & { ts?: string }): ToolEvent {
    const item: ToolEvent = {
      ...event,
      id: Bun.randomUUIDv7(),
      summary: clip(event.summary, 240),
      ...(event.error ? { error: clip(event.error, 500) } : {}),
      ts: event.ts ?? new Date().toISOString(),
    };
    let list = this.toolsByRepo.get(event.repoId);
    if (!list) {
      list = [];
      this.toolsByRepo.set(event.repoId, list);
    }
    insertSortedDesc(list, item);
    this.trackItemInsert(item);
    const cutoffMs = Date.now() - this.policy.retentionDays * MS_PER_DAY;
    const pruned = this.pruneListByAgeAndCap(list, cutoffMs, this.policy.maxItemsPerRepo);
    if (pruned.kept.length === 0) this.toolsByRepo.delete(event.repoId);
    else this.toolsByRepo.set(event.repoId, pruned.kept);
    this.evictOverBudget();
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
    let list = this.outputsByRepo.get(event.repoId);
    if (!list) {
      list = [];
      this.outputsByRepo.set(event.repoId, list);
    }
    insertSortedDesc(list, item);
    this.trackItemInsert(item);
    const cutoffMs = Date.now() - this.policy.retentionDays * MS_PER_DAY;
    const pruned = this.pruneListByAgeAndCap(list, cutoffMs, this.policy.maxItemsPerRepo);
    if (pruned.kept.length === 0) this.outputsByRepo.delete(event.repoId);
    else this.outputsByRepo.set(event.repoId, pruned.kept);
    this.evictOverBudget();
    this.schedulePersist();
    this.emit(event.repoId, { type: "output", item });
    this.emitGlobal({ type: "output", item: summarizeOutputEvent(item) });
    return item;
  }

  recordDiff(event: Omit<DiffEvent, "id" | "ts"> & { ts?: string }): DiffEvent {
    const item: DiffEvent = {
      ...event,
      id: Bun.randomUUIDv7(),
      diff: clip(event.diff, this.policy.maxDiffChars),
      ts: event.ts ?? new Date().toISOString(),
    };
    let list = this.diffsByRepo.get(event.repoId);
    if (!list) {
      list = [];
      this.diffsByRepo.set(event.repoId, list);
    }
    insertSortedDesc(list, item);
    this.trackItemInsert(item);
    const cutoffMs = Date.now() - this.policy.retentionDays * MS_PER_DAY;
    const pruned = this.pruneListByAgeAndCap(list, cutoffMs, this.policy.maxItemsPerRepo);
    if (pruned.kept.length === 0) this.diffsByRepo.delete(event.repoId);
    else this.diffsByRepo.set(event.repoId, pruned.kept);
    this.evictOverBudget();
    this.schedulePersist();
    this.emit(event.repoId, { type: "diff", item });
    this.emitGlobal({ type: "diff", item: summarizeDiffEvent(item) });
    return item;
  }

  /**
   * Internal full snapshot kept intact for backend tests and in-process callers.
   * SSE routes use getRepoSummarySnapshot() + on-demand detail lookup.
   */
  getRepoSnapshot(repoId: string): RepoEventsSnapshot {
    this.pruneAll();
    return {
      active: this.getActiveForRepo(repoId),
      tools: [...(this.toolsByRepo.get(repoId) ?? [])],
      outputs: [...(this.outputsByRepo.get(repoId) ?? [])],
      diffs: [...(this.diffsByRepo.get(repoId) ?? [])],
      panel: this.panelByRepo.get(repoId) ?? null,
    };
  }

  getRepoSummarySnapshot(
    repoId: string,
    limits?: { tools?: number; outputs?: number; diffs?: number },
  ): RepoEventsSummarySnapshot {
    this.pruneAll();
    const defaultToolCap = Math.min(200, this.policy.initialPageSize * 2);
    const toolCap = Math.max(1, Math.min(200, limits?.tools ?? defaultToolCap));
    const outputCap = Math.max(1, Math.min(200, limits?.outputs ?? this.policy.initialPageSize));
    const diffCap = Math.max(1, Math.min(200, limits?.diffs ?? this.policy.initialPageSize));

    const tools = [...(this.toolsByRepo.get(repoId) ?? [])].sort(compareDesc);
    const outputs = [...(this.outputsByRepo.get(repoId) ?? [])].sort(compareDesc);
    const diffs = [...(this.diffsByRepo.get(repoId) ?? [])].sort(compareDesc);

    return {
      active: this.getActiveForRepo(repoId),
      tools: tools.slice(0, toolCap),
      outputs: outputs.slice(0, outputCap).map(summarizeOutputEvent),
      diffs: diffs.slice(0, diffCap).map(summarizeDiffEvent),
      panel: this.panelByRepo.get(repoId) ?? null,
      meta: {
        retentionDays: this.policy.retentionDays,
        maxItemsPerRepo: this.policy.maxItemsPerRepo,
        initialPageSize: this.policy.initialPageSize,
        totalByteBudgetMb: this.policy.totalByteBudgetMb,
        totalBytes: this.totalBytes,
        evictedBySize: this.evictedBySize,
        totals: {
          tools: tools.length,
          outputs: outputs.length,
          diffs: diffs.length,
        },
        hasMore: {
          tools: tools.length > toolCap,
          outputs: outputs.length > outputCap,
          diffs: diffs.length > diffCap,
        },
      },
    };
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

  getGlobalSnapshot(limits?: { tools?: number; outputs?: number; diffs?: number }): GlobalEventsSnapshot {
    this.pruneAll();
    const defaultToolCap = Math.min(200, this.policy.initialPageSize * 2);
    const toolCap = Math.max(1, Math.min(200, limits?.tools ?? defaultToolCap));
    const outputCap = Math.max(1, Math.min(200, limits?.outputs ?? this.policy.initialPageSize));
    const diffCap = Math.max(1, Math.min(200, limits?.diffs ?? this.policy.initialPageSize));

    const tools: ToolEvent[] = [];
    for (const list of this.toolsByRepo.values()) tools.push(...list);
    tools.sort(compareDesc);

    const outputs: OutputEvent[] = [];
    for (const list of this.outputsByRepo.values()) outputs.push(...list);
    outputs.sort(compareDesc);

    const diffs: DiffEvent[] = [];
    for (const list of this.diffsByRepo.values()) diffs.push(...list);
    diffs.sort(compareDesc);

    return {
      active: this.getAllActive(),
      tools: tools.slice(0, toolCap),
      outputs: outputs.slice(0, outputCap).map(summarizeOutputEvent),
      diffs: diffs.slice(0, diffCap).map(summarizeDiffEvent),
      meta: {
        retentionDays: this.policy.retentionDays,
        maxItemsPerRepo: this.policy.maxItemsPerRepo,
        initialPageSize: this.policy.initialPageSize,
        totalByteBudgetMb: this.policy.totalByteBudgetMb,
        totalBytes: this.totalBytes,
        evictedBySize: this.evictedBySize,
        totals: {
          tools: tools.length,
          outputs: outputs.length,
          diffs: diffs.length,
        },
        hasMore: {
          tools: tools.length > toolCap,
          outputs: outputs.length > outputCap,
          diffs: diffs.length > diffCap,
        },
      },
    };
  }

  getPage(params: {
    kind: "tool" | "output" | "diff";
    repoId?: string;
    beforeTs?: string;
    beforeId?: string;
    limit?: number;
  }): EventPageResult<ToolEvent | OutputEventSummary | DiffEventSummary> {
    this.pruneAll();
    const defaultCap =
      params.kind === "tool"
        ? Math.min(200, this.policy.initialPageSize * 2)
        : this.policy.initialPageSize;
    const cap = Math.max(1, Math.min(200, params.limit ?? defaultCap));

    if (params.kind === "tool") {
      const all: ToolEvent[] = [];
      if (params.repoId) {
        all.push(...(this.toolsByRepo.get(params.repoId) ?? []));
      } else {
        for (const list of this.toolsByRepo.values()) all.push(...list);
      }
      all.sort(compareDesc);
      const filtered = params.beforeTs
        ? all.filter((item) => isOlderThanCursor(item, params.beforeTs!, params.beforeId))
        : all;
      const items = filtered.slice(0, cap);
      const hasMore = filtered.length > items.length;
      const last = items[items.length - 1];
      return {
        items,
        hasMore,
        nextCursor: hasMore && last ? { beforeTs: last.ts, beforeId: last.id } : null,
        total: all.length,
      };
    }

    if (params.kind === "output") {
      const all: OutputEvent[] = [];
      if (params.repoId) {
        all.push(...(this.outputsByRepo.get(params.repoId) ?? []));
      } else {
        for (const list of this.outputsByRepo.values()) all.push(...list);
      }
      all.sort(compareDesc);
      const filtered = params.beforeTs
        ? all.filter((item) => isOlderThanCursor(item, params.beforeTs!, params.beforeId))
        : all;
      const slice = filtered.slice(0, cap);
      const hasMore = filtered.length > slice.length;
      const last = slice[slice.length - 1];
      return {
        items: slice.map(summarizeOutputEvent),
        hasMore,
        nextCursor: hasMore && last ? { beforeTs: last.ts, beforeId: last.id } : null,
        total: all.length,
      };
    }

    const all: DiffEvent[] = [];
    if (params.repoId) {
      all.push(...(this.diffsByRepo.get(params.repoId) ?? []));
    } else {
      for (const list of this.diffsByRepo.values()) all.push(...list);
    }
    all.sort(compareDesc);
    const filtered = params.beforeTs
      ? all.filter((item) => isOlderThanCursor(item, params.beforeTs!, params.beforeId))
      : all;
    const slice = filtered.slice(0, cap);
    const hasMore = filtered.length > slice.length;
    const last = slice[slice.length - 1];
    return {
      items: slice.map(summarizeDiffEvent),
      hasMore,
      nextCursor: hasMore && last ? { beforeTs: last.ts, beforeId: last.id } : null,
      total: all.length,
    };
  }

  getOutputById(id: string): OutputEvent | null {
    this.pruneAll();
    for (const list of this.outputsByRepo.values()) {
      for (const item of list) {
        if (item.id === id) return item;
      }
    }
    return null;
  }

  getDiffById(id: string): DiffEvent | null {
    this.pruneAll();
    for (const list of this.diffsByRepo.values()) {
      for (const item of list) {
        if (item.id === id) return item;
      }
    }
    return null;
  }

  getGlobalRecentTools(limit = 10): ToolEvent[] {
    this.pruneAll();
    const all: ToolEvent[] = [];
    for (const list of this.toolsByRepo.values()) {
      all.push(...list);
    }
    all.sort(compareDesc);
    return all.slice(0, Math.max(1, limit));
  }

  /**
   * Populate recent tool history from newest-first persisted AuditLog entries on startup.
   * Respects configured eventMaxItemsPerRepo, retentionDays, and total UTF-8 byte budget.
   * Does not emit SSE events.
   */
  hydrateFromAudit(entries: AuditEntry[]): number {
    const cutoffMs = Date.now() - this.policy.retentionDays * MS_PER_DAY;
    const maxItems = this.policy.maxItemsPerRepo;
    let count = 0;
    for (const entry of entries) {
      if (typeof entry.tool !== "string" || !entry.tool) continue;
      if (typeof entry.repoId !== "string" || !entry.repoId) continue;
      const ts = typeof entry.ts === "string" ? entry.ts : new Date().toISOString();
      const parsedTs = Date.parse(ts);
      if (Number.isFinite(parsedTs) && parsedTs < cutoffMs) continue;

      let list = this.toolsByRepo.get(entry.repoId);
      if (!list) {
        list = [];
        this.toolsByRepo.set(entry.repoId, list);
      }
      if (list.length >= maxItems) continue;
      const item: ToolEvent = {
        id: Bun.randomUUIDv7(),
        requestId: typeof entry.requestId === "string" ? entry.requestId : "",
        repoId: entry.repoId,
        tool: entry.tool,
        summary: clip(typeof entry.summary === "string" ? entry.summary : "", 240),
        ok: Boolean(entry.ok),
        durationMs: typeof entry.durationMs === "number" ? entry.durationMs : 0,
        ts,
        ...(typeof entry.error === "string" && entry.error ? { error: clip(entry.error, 500) } : {}),
      };
      list.push(item);
      this.trackItemInsert(item);
      count++;
    }
    for (const list of this.toolsByRepo.values()) {
      list.sort(compareDesc);
    }
    this.evictOverBudget();
    return count;
  }

  async enablePersistence(dataDir: string, options?: { minIntervalMs?: number }): Promise<void> {
    this.persistPath = path.join(dataDir, "events_history.json");
    if (options?.minIntervalMs !== undefined && Number.isFinite(options.minIntervalMs) && options.minIntervalMs >= 0) {
      this.persistMinIntervalMs = options.minIntervalMs;
    }
    try {
      const raw = await readFile(this.persistPath, "utf8");
      const parsed = JSON.parse(raw) as {
        outputs?: Record<string, OutputEvent[]>;
        diffs?: Record<string, DiffEvent[]>;
      };
      const cutoff = Date.now() - this.policy.retentionDays * MS_PER_DAY;
      const maxItems = this.policy.maxItemsPerRepo;
      if (parsed.outputs && typeof parsed.outputs === "object") {
        for (const [repoId, list] of Object.entries(parsed.outputs)) {
          if (Array.isArray(list)) {
            const sorted = list
              .filter((item): item is OutputEvent => Boolean(item && typeof item.id === "string" && typeof item.ts === "string"))
              .sort(compareDesc);
            const kept: OutputEvent[] = [];
            for (const item of sorted) {
              const t = Date.parse(item.ts);
              if (Number.isFinite(t) && t < cutoff) continue;
              if (kept.length >= maxItems) break;
              kept.push(item);
              this.trackItemInsert(item);
            }
            if (kept.length > 0) this.outputsByRepo.set(repoId, kept);
          }
        }
      }
      if (parsed.diffs && typeof parsed.diffs === "object") {
        for (const [repoId, list] of Object.entries(parsed.diffs)) {
          if (Array.isArray(list)) {
            const sorted = list
              .filter((item): item is DiffEvent => Boolean(item && typeof item.id === "string" && typeof item.ts === "string"))
              .sort(compareDesc);
            const kept: DiffEvent[] = [];
            for (const item of sorted) {
              const t = Date.parse(item.ts);
              if (Number.isFinite(t) && t < cutoff) continue;
              if (kept.length >= maxItems) break;
              kept.push(item);
              this.trackItemInsert(item);
            }
            if (kept.length > 0) this.diffsByRepo.set(repoId, kept);
          }
        }
      }
      this.evictOverBudget();
    } catch {
      // Missing or unreadable file on first run is fine.
    }
  }

  private schedulePersist(): void {
    if (!this.persistPath) return;
    this.persistDirty = true;
    if (this.persistTimer) return;
    const elapsed = this.lastPersistAt === 0 ? 0 : Date.now() - this.lastPersistAt;
    const delay =
      this.lastPersistAt === 0
        ? this.persistMinIntervalMs
        : Math.max(0, this.persistMinIntervalMs - elapsed);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.writeSnapshot();
    }, delay);
    this.persistTimer.unref?.();
  }

  private writeSnapshot(): Promise<void> {
    if (!this.persistPath || !this.persistDirty) return this.persistQueue;
    this.persistDirty = false;
    this.lastPersistAt = Date.now();
    this.persistAllAndWrite();
    return this.persistQueue;
  }

  private persistAllAndWrite(): void {
    if (!this.persistPath) return;
    const filePath = this.persistPath;
    this.pruneAll();
    const outputs: Record<string, OutputEvent[]> = {};
    for (const [repoId, list] of this.outputsByRepo.entries()) {
      if (list.length > 0) outputs[repoId] = list;
    }
    const diffs: Record<string, DiffEvent[]> = {};
    for (const [repoId, list] of this.diffsByRepo.entries()) {
      if (list.length > 0) diffs[repoId] = list;
    }
    const payload = JSON.stringify({ outputs, diffs });
    this.persistWriteCount++;
    this.persistQueue = this.persistQueue.then(
      () => atomicWriteFile(filePath, payload).catch(() => {}),
      () => atomicWriteFile(filePath, payload).catch(() => {}),
    );
  }

  async flushPersistence(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    await this.writeSnapshot();
  }
}
