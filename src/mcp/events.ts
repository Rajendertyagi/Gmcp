import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AuditEntry } from "../security/audit.ts";
import { redactString } from "../security/redact.ts";
import { atomicWriteFile } from "../store/fs-durable.ts";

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

export type GlobalLiveMessage =
  | { type: "active"; active: ActiveCall[] }
  | { type: "tool"; item: ToolEvent }
  | { type: "output"; item: OutputEventSummary }
  | { type: "diff"; item: DiffEventSummary };

export interface GlobalEventsSnapshot {
  active: ActiveCall[];
  tools: ToolEvent[];
  outputs: OutputEventSummary[];
  diffs: DiffEventSummary[];
}

export const GLOBAL_SNAPSHOT_DEFAULT_CAPS = {
  tools: 80,
  outputs: 40,
  diffs: 40,
} as const;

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

const MAX_TOOLS = 200;
const MAX_OUTPUTS_HARD = 500;
const MAX_DIFFS_HARD = 500;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const PERSIST_DEBOUNCE_MS = 500;
const MAX_OUTPUT_CHARS = 32_768;
const MAX_DIFF_CHARS = 65_536;

function pruneByAge<T extends { ts: string }>(arr: T[], max: number, cutoffMs = Date.now() - RETENTION_MS): T[] {
  const out: T[] = [];
  for (const item of arr) {
    const t = Date.parse(item.ts);
    if (!Number.isFinite(t) || t >= cutoffMs) {
      out.push(item);
      if (out.length >= max) break;
    }
  }
  return out;
}

function clip(text: string, max: number): string {
  const safe = redactString(text);
  if (safe.length <= max) return safe;
  return `${safe.slice(0, max)}\n...[truncated]`;
}

function pushCapped<T>(arr: T[], item: T, max: number): void {
  arr.unshift(item);
  if (arr.length > max) arr.length = max;
}

export class RepoEventBus {
  private readonly activeCalls = new Map<string, ActiveCall>();
  private readonly toolsByRepo = new Map<string, ToolEvent[]>();
  private readonly outputsByRepo = new Map<string, OutputEvent[]>();
  private readonly diffsByRepo = new Map<string, DiffEvent[]>();
  private readonly panelByRepo = new Map<string, PanelState>();
  private readonly listeners = new Map<string, Set<(msg: LiveRepoMessage) => void>>();
  private readonly globalListeners = new Set<(msg: GlobalLiveMessage) => void>();
  private persistPath: string | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private persistDirty = false;
  private persistQueue: Promise<void> = Promise.resolve();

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

  recordTool(event: Omit<ToolEvent, "id" | "ts">): ToolEvent {
    const item: ToolEvent = {
      ...event,
      id: Bun.randomUUIDv7(),
      summary: clip(event.summary, 240),
      ...(event.error ? { error: clip(event.error, 500) } : {}),
      ts: new Date().toISOString(),
    };
    let list = this.toolsByRepo.get(event.repoId);
    if (!list) {
      list = [];
      this.toolsByRepo.set(event.repoId, list);
    }
    pushCapped(list, item, MAX_TOOLS);
    this.emit(event.repoId, { type: "tool", item });
    this.emitGlobal({ type: "tool", item });
    return item;
  }

  recordOutput(event: Omit<OutputEvent, "id" | "ts">): OutputEvent {
    const item: OutputEvent = {
      ...event,
      id: Bun.randomUUIDv7(),
      command: clip(event.command, 300),
      stdout: clip(event.stdout, MAX_OUTPUT_CHARS),
      stderr: clip(event.stderr, MAX_OUTPUT_CHARS),
      ts: new Date().toISOString(),
    };
    let list = this.outputsByRepo.get(event.repoId);
    if (!list) {
      list = [];
      this.outputsByRepo.set(event.repoId, list);
    }
    pushCapped(list, item, MAX_OUTPUTS_HARD);
    this.outputsByRepo.set(event.repoId, pruneByAge(list, MAX_OUTPUTS_HARD));
    this.schedulePersist();
    this.emit(event.repoId, { type: "output", item });
    this.emitGlobal({ type: "output", item: summarizeOutputEvent(item) });
    return item;
  }

  recordDiff(event: Omit<DiffEvent, "id" | "ts">): DiffEvent {
    const item: DiffEvent = {
      ...event,
      id: Bun.randomUUIDv7(),
      diff: clip(event.diff, MAX_DIFF_CHARS),
      ts: new Date().toISOString(),
    };
    let list = this.diffsByRepo.get(event.repoId);
    if (!list) {
      list = [];
      this.diffsByRepo.set(event.repoId, list);
    }
    pushCapped(list, item, MAX_DIFFS_HARD);
    this.diffsByRepo.set(event.repoId, pruneByAge(list, MAX_DIFFS_HARD));
    this.schedulePersist();
    this.emit(event.repoId, { type: "diff", item });
    this.emitGlobal({ type: "diff", item: summarizeDiffEvent(item) });
    return item;
  }

  getRepoSnapshot(repoId: string): RepoEventsSnapshot {
    return {
      active: this.getActiveForRepo(repoId),
      tools: [...(this.toolsByRepo.get(repoId) ?? [])],
      outputs: [...(this.outputsByRepo.get(repoId) ?? [])],
      diffs: [...(this.diffsByRepo.get(repoId) ?? [])],
      panel: this.panelByRepo.get(repoId) ?? null,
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
    const toolCap = Math.max(1, Math.min(200, limits?.tools ?? GLOBAL_SNAPSHOT_DEFAULT_CAPS.tools));
    const outputCap = Math.max(1, Math.min(200, limits?.outputs ?? GLOBAL_SNAPSHOT_DEFAULT_CAPS.outputs));
    const diffCap = Math.max(1, Math.min(200, limits?.diffs ?? GLOBAL_SNAPSHOT_DEFAULT_CAPS.diffs));

    const tools: ToolEvent[] = [];
    for (const list of this.toolsByRepo.values()) tools.push(...list);
    tools.sort((a, b) => b.ts.localeCompare(a.ts));

    const outputs: OutputEvent[] = [];
    for (const list of this.outputsByRepo.values()) outputs.push(...list);
    outputs.sort((a, b) => b.ts.localeCompare(a.ts));

    const diffs: DiffEvent[] = [];
    for (const list of this.diffsByRepo.values()) diffs.push(...list);
    diffs.sort((a, b) => b.ts.localeCompare(a.ts));

    return {
      active: this.getAllActive(),
      tools: tools.slice(0, toolCap),
      outputs: outputs.slice(0, outputCap).map(summarizeOutputEvent),
      diffs: diffs.slice(0, diffCap).map(summarizeDiffEvent),
    };
  }

  getOutputById(id: string): OutputEvent | null {
    for (const list of this.outputsByRepo.values()) {
      for (const item of list) {
        if (item.id === id) return item;
      }
    }
    return null;
  }

  getDiffById(id: string): DiffEvent | null {
    for (const list of this.diffsByRepo.values()) {
      for (const item of list) {
        if (item.id === id) return item;
      }
    }
    return null;
  }

  getGlobalRecentTools(limit = 10): ToolEvent[] {
    const all: ToolEvent[] = [];
    for (const list of this.toolsByRepo.values()) {
      all.push(...list);
    }
    all.sort((a, b) => b.ts.localeCompare(a.ts));
    return all.slice(0, Math.max(1, limit));
  }

  /**
   * Populate recent tool history from newest-first persisted AuditLog entries on startup.
   * Does not emit SSE events.
   */
  hydrateFromAudit(entries: AuditEntry[]): number {
    let count = 0;
    for (const entry of entries) {
      if (typeof entry.tool !== "string" || !entry.tool) continue;
      if (typeof entry.repoId !== "string" || !entry.repoId) continue;
      let list = this.toolsByRepo.get(entry.repoId);
      if (!list) {
        list = [];
        this.toolsByRepo.set(entry.repoId, list);
      }
      if (list.length >= MAX_TOOLS) continue;
      const item: ToolEvent = {
        id: Bun.randomUUIDv7(),
        requestId: typeof entry.requestId === "string" ? entry.requestId : "",
        repoId: entry.repoId,
        tool: entry.tool,
        summary: clip(typeof entry.summary === "string" ? entry.summary : "", 240),
        ok: Boolean(entry.ok),
        durationMs: typeof entry.durationMs === "number" ? entry.durationMs : 0,
        ts: typeof entry.ts === "string" ? entry.ts : new Date().toISOString(),
        ...(typeof entry.error === "string" && entry.error ? { error: clip(entry.error, 500) } : {}),
      };
      list.push(item);
      count++;
    }
    return count;
  }

  async enablePersistence(dataDir: string): Promise<void> {
    this.persistPath = path.join(dataDir, "events_history.json");
    try {
      const raw = await readFile(this.persistPath, "utf8");
      const parsed = JSON.parse(raw) as {
        outputs?: Record<string, OutputEvent[]>;
        diffs?: Record<string, DiffEvent[]>;
      };
      const cutoff = Date.now() - RETENTION_MS;
      if (parsed.outputs && typeof parsed.outputs === "object") {
        for (const [repoId, list] of Object.entries(parsed.outputs)) {
          if (Array.isArray(list)) {
            const pruned = pruneByAge(list, MAX_OUTPUTS_HARD, cutoff);
            if (pruned.length > 0) this.outputsByRepo.set(repoId, pruned);
          }
        }
      }
      if (parsed.diffs && typeof parsed.diffs === "object") {
        for (const [repoId, list] of Object.entries(parsed.diffs)) {
          if (Array.isArray(list)) {
            const pruned = pruneByAge(list, MAX_DIFFS_HARD, cutoff);
            if (pruned.length > 0) this.diffsByRepo.set(repoId, pruned);
          }
        }
      }
    } catch {
      // Missing or unreadable file on first run is fine.
    }
  }

  private schedulePersist(): void {
    if (!this.persistPath) return;
    this.persistDirty = true;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.writeSnapshot();
    }, PERSIST_DEBOUNCE_MS);
    this.persistTimer.unref?.();
  }

  private writeSnapshot(): Promise<void> {
    if (!this.persistPath || !this.persistDirty) return this.persistQueue;
    this.persistDirty = false;
    const filePath = this.persistPath;
    const cutoff = Date.now() - RETENTION_MS;
    const outputs: Record<string, OutputEvent[]> = {};
    for (const [repoId, list] of this.outputsByRepo.entries()) {
      const pruned = pruneByAge(list, MAX_OUTPUTS_HARD, cutoff);
      if (pruned.length > 0) outputs[repoId] = pruned;
    }
    const diffs: Record<string, DiffEvent[]> = {};
    for (const [repoId, list] of this.diffsByRepo.entries()) {
      const pruned = pruneByAge(list, MAX_DIFFS_HARD, cutoff);
      if (pruned.length > 0) diffs[repoId] = pruned;
    }
    const payload = JSON.stringify({ outputs, diffs });
    this.persistQueue = this.persistQueue.then(
      () => atomicWriteFile(filePath, payload).catch(() => {}),
      () => atomicWriteFile(filePath, payload).catch(() => {}),
    );
    return this.persistQueue;
  }

  async flushPersistence(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    await this.writeSnapshot();
  }
}
