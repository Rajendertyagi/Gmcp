export { SqliteEventBus as RepoEventBus } from "../store/sqlite/events.ts";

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
  | { type: "memory" }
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
  | { type: "memory" }
  | { type: "panel"; panel: PanelState | null };

export type GlobalLiveMessage =
  | { type: "active"; active: ActiveCall[] }
  | { type: "tool"; item: ToolEvent }
  | { type: "output"; item: OutputEventSummary }
  | { type: "diff"; item: DiffEventSummary }
  | {
      type: "config";
      scope: "global" | "repo_git_policy";
      configRevision: string;
      repoId?: string;
      updatedAt: string;
    };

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

export interface RepoEventsSnapshot {
  active: ActiveCall[];
  tools: ToolEvent[];
  outputs: OutputEvent[];
  diffs: DiffEvent[];
  panel: PanelState | null;
}

export const PERSIST_MIN_INTERVAL_MS = 5_000;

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
