import type { GitApprovalRecord, GitApprovalStatus, GitOperationGroup } from "./types.ts";

interface PendingApprovalEntry<T = unknown> {
  record: GitApprovalRecord;
  execute: () => Promise<{ summary: string; data: T }>;
  resolve: (outcome: ApprovalResolution<T>) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

export interface ApprovalResolution<T = unknown> {
  approved: boolean;
  status: GitApprovalStatus;
  record: GitApprovalRecord;
  data?: T;
  error?: string;
}

export interface RequestApprovalInput<T = unknown> {
  repoId: string;
  repoName: string;
  operation: string;
  group: GitOperationGroup;
  summary: string;
  targetBranch?: string;
  details?: Record<string, unknown>;
  timeoutSec: number;
  expectedPolicyRevision?: string;
  signal?: AbortSignal;
  execute: () => Promise<{ summary: string; data: T }>;
}

const MAX_HISTORY = 100;
const MAX_PENDING = 50;
const DEFAULT_TIMEOUT_MIN_SEC = 15;
const DEFAULT_TIMEOUT_MAX_SEC = 600;

export interface GitApprovalQueueLimits {
  maxPending?: number;
  maxHistory?: number;
  timeoutMinSec?: number;
  timeoutMaxSec?: number;
}

export class GitApprovalQueue {
  private readonly pending = new Map<string, PendingApprovalEntry<unknown>>();
  private readonly inFlight = new Map<string, GitApprovalRecord>();
  private readonly history: GitApprovalRecord[] = [];
  private readonly listeners = new Set<(pending: GitApprovalRecord[]) => void>();
  private maxPending: number;
  private maxHistory: number;
  private timeoutMinSec: number;
  private timeoutMaxSec: number;
  private globalPolicyRevision = 0;
  private readonly repoPolicyRevisions = new Map<string, number>();

  constructor(maxPendingOrLimits: number | GitApprovalQueueLimits = MAX_PENDING) {
    if (typeof maxPendingOrLimits === "number") {
      this.maxPending = Math.max(1, maxPendingOrLimits);
      this.maxHistory = MAX_HISTORY;
      this.timeoutMinSec = DEFAULT_TIMEOUT_MIN_SEC;
      this.timeoutMaxSec = DEFAULT_TIMEOUT_MAX_SEC;
    } else {
      this.maxPending = Math.max(1, maxPendingOrLimits.maxPending ?? MAX_PENDING);
      this.maxHistory = Math.max(1, maxPendingOrLimits.maxHistory ?? MAX_HISTORY);
      this.timeoutMinSec = Math.max(1, maxPendingOrLimits.timeoutMinSec ?? DEFAULT_TIMEOUT_MIN_SEC);
      this.timeoutMaxSec = Math.max(this.timeoutMinSec, maxPendingOrLimits.timeoutMaxSec ?? DEFAULT_TIMEOUT_MAX_SEC);
    }
  }

  updateLimits(limits: GitApprovalQueueLimits): void {
    if (limits.maxPending !== undefined) {
      this.maxPending = Math.max(1, limits.maxPending);
    }
    if (limits.maxHistory !== undefined) {
      this.maxHistory = Math.max(1, limits.maxHistory);
      if (this.history.length > this.maxHistory) {
        this.history.length = this.maxHistory;
      }
    }
    if (limits.timeoutMinSec !== undefined) {
      this.timeoutMinSec = Math.max(1, limits.timeoutMinSec);
    }
    if (limits.timeoutMaxSec !== undefined) {
      this.timeoutMaxSec = Math.max(1, limits.timeoutMaxSec);
    }
    if (this.timeoutMaxSec < this.timeoutMinSec) {
      this.timeoutMaxSec = this.timeoutMinSec;
    }
  }

  getPolicyRevision(repoId: string): string {
    return `${this.globalPolicyRevision}:${this.repoPolicyRevisions.get(repoId) ?? 0}`;
  }

  onChange(listener: (pending: GitApprovalRecord[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snapshot = this.listPending();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // isolate failing SSE listener
      }
    }
  }

  private pushHistory(record: GitApprovalRecord): void {
    this.history.unshift(record);
    if (this.history.length > this.maxHistory) {
      this.history.length = this.maxHistory;
    }
  }

  listPending(repoId?: string): GitApprovalRecord[] {
    const items = [...this.pending.values()].map((e) => ({ ...e.record }));
    const filtered = repoId ? items.filter((r) => r.repoId === repoId) : items;
    return filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  listAll(repoId?: string): GitApprovalRecord[] {
    const executing = [...this.inFlight.values()]
      .filter((r) => !repoId || r.repoId === repoId)
      .map((r) => ({ ...r }));
    const past = this.history.filter((r) => !repoId || r.repoId === repoId);
    const all = [...this.listPending(repoId), ...executing, ...past];
    return all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getById(id: string): GitApprovalRecord | undefined {
    const active = this.pending.get(id);
    if (active) return { ...active.record };
    const running = this.inFlight.get(id);
    if (running) return { ...running };
    const past = this.history.find((r) => r.id === id);
    return past ? { ...past } : undefined;
  }

  requestApproval<T>(input: RequestApprovalInput<T>): Promise<ApprovalResolution<T>> {
    const id = `apr_${Bun.randomUUIDv7().replaceAll("-", "")}`;
    const now = Date.now();
    const minSec = Math.max(1, this.timeoutMinSec);
    const maxSec = Math.max(minSec, this.timeoutMaxSec);
    const timeoutMs = Math.max(minSec, Math.min(maxSec, input.timeoutSec)) * 1000;
    const record: GitApprovalRecord = {
      id,
      repoId: input.repoId,
      repoName: input.repoName,
      operation: input.operation,
      group: input.group,
      summary: input.summary,
      ...(input.targetBranch ? { targetBranch: input.targetBranch } : {}),
      ...(input.details ? { details: input.details } : {}),
      status: "pending",
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + timeoutMs).toISOString(),
    };

    if (input.signal?.aborted) {
      record.status = "expired";
      record.resolvedAt = new Date(now).toISOString();
      record.error = "Approval cancelled: request aborted before queuing.";
      this.pushHistory({ ...record });
      return Promise.resolve({
        approved: false,
        status: "expired",
        record: { ...record },
        error: record.error,
      });
    }

    if (
      input.expectedPolicyRevision !== undefined &&
      input.expectedPolicyRevision !== this.getPolicyRevision(input.repoId)
    ) {
      record.status = "rejected";
      record.resolvedAt = new Date(now).toISOString();
      record.error = "Git policy changed before approval could be queued; request cancelled.";
      this.pushHistory({ ...record });
      return Promise.resolve({
        approved: false,
        status: "rejected",
        record: { ...record },
        error: record.error,
      });
    }

    if (this.pending.size >= this.maxPending) {
      record.status = "rejected";
      record.resolvedAt = new Date(now).toISOString();
      record.error = `Approval queue is full (max ${this.maxPending} pending requests)`;
      this.pushHistory({ ...record });
      return Promise.resolve({
        approved: false,
        status: "rejected",
        record: { ...record },
        error: record.error,
      });
    }

    return new Promise<ApprovalResolution<T>>((resolve) => {
      const onAbort = () => {
        // Guard on pending map membership so an abort cannot race with approve()/reject() already taking ownership.
        const entry = this.pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.cleanupAbort?.();
        entry.record.status = "expired";
        entry.record.resolvedAt = new Date().toISOString();
        entry.record.error = "Approval cancelled: MCP request timed out or disconnected";
        this.pushHistory({ ...entry.record });
        this.emit();
        entry.resolve({
          approved: false,
          status: "expired",
          record: { ...entry.record },
          error: entry.record.error,
        });
      };

      const cleanupAbort = input.signal
        ? () => input.signal!.removeEventListener("abort", onAbort)
        : undefined;

      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanupAbort?.();
        entry.record.status = "expired";
        entry.record.resolvedAt = new Date().toISOString();
        entry.record.error = `Approval timed out after ${Math.round(timeoutMs / 1000)}s`;
        this.pushHistory({ ...entry.record });
        this.emit();
        entry.resolve({
          approved: false,
          status: "expired",
          record: { ...entry.record },
          error: entry.record.error,
        });
      }, timeoutMs);

      this.pending.set(id, {
        record,
        execute: input.execute as () => Promise<{ summary: string; data: unknown }>,
        resolve: resolve as (outcome: ApprovalResolution<unknown>) => void,
        timer,
        ...(cleanupAbort ? { cleanupAbort } : {}),
      });
      if (input.signal) {
        input.signal.addEventListener("abort", onAbort, { once: true });
      }
      this.emit();
    });
  }

  async approve(id: string): Promise<{ ok: boolean; record?: GitApprovalRecord; error?: string }> {
    const entry = this.pending.get(id);
    if (!entry) {
      const existing = this.getById(id);
      return {
        ok: false,
        ...(existing ? { record: existing } : {}),
        error: existing ? `Approval already ${existing.status}` : "Approval request not found",
      };
    }

    clearTimeout(entry.timer);
    this.pending.delete(id);
    entry.cleanupAbort?.();
    entry.record.status = "approved";
    this.inFlight.set(id, { ...entry.record });
    this.emit();

    try {
      const out = await entry.execute();
      entry.record.status = "executed";
      entry.record.resolvedAt = new Date().toISOString();
      entry.record.resultSummary = out.summary;
      const finalRecord = { ...entry.record };
      this.inFlight.delete(id);
      this.pushHistory(finalRecord);
      this.emit();
      entry.resolve({
        approved: true,
        status: "executed",
        record: finalRecord,
        data: out.data,
      });
      return { ok: true, record: finalRecord };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      entry.record.status = "failed";
      entry.record.resolvedAt = new Date().toISOString();
      entry.record.error = message;
      const finalRecord = { ...entry.record };
      this.inFlight.delete(id);
      this.pushHistory(finalRecord);
      this.emit();
      entry.resolve({
        approved: true,
        status: "failed",
        record: finalRecord,
        error: message,
      });
      return { ok: false, record: finalRecord, error: message };
    }
  }

  reject(id: string, reason?: string): { ok: boolean; record?: GitApprovalRecord; error?: string } {
    const entry = this.pending.get(id);
    if (!entry) {
      const existing = this.getById(id);
      return {
        ok: false,
        ...(existing ? { record: existing } : {}),
        error: existing ? `Approval already ${existing.status}` : "Approval request not found",
      };
    }

    clearTimeout(entry.timer);
    this.pending.delete(id);
    entry.cleanupAbort?.();
    entry.record.status = "rejected";
    entry.record.resolvedAt = new Date().toISOString();
    entry.record.error = reason?.trim() || "Rejected by user in GMcp Web UI";
    const finalRecord = { ...entry.record };
    this.pushHistory(finalRecord);
    this.emit();
    entry.resolve({
      approved: false,
      status: "rejected",
      record: finalRecord,
      ...(finalRecord.error ? { error: finalRecord.error } : {}),
    });
    return { ok: true, record: finalRecord };
  }

  invalidatePending(reason: string, repoId?: string): number {
    if (repoId) {
      this.repoPolicyRevisions.set(repoId, (this.repoPolicyRevisions.get(repoId) ?? 0) + 1);
    } else {
      this.globalPolicyRevision++;
    }
    let count = 0;
    for (const [id, entry] of this.pending.entries()) {
      if (repoId && entry.record.repoId !== repoId) continue;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.cleanupAbort?.();
      entry.record.status = "rejected";
      entry.record.resolvedAt = new Date().toISOString();
      entry.record.error = reason;
      const finalRecord = { ...entry.record };
      this.pushHistory(finalRecord);
      entry.resolve({
        approved: false,
        status: "rejected",
        record: finalRecord,
        error: reason,
      });
      count++;
    }
    if (count > 0) {
      this.emit();
    }
    return count;
  }

  dispose(): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.cleanupAbort?.();
      entry.record.status = "expired";
      entry.record.resolvedAt = new Date().toISOString();
      entry.record.error = "Server shutting down";
      entry.resolve({
        approved: false,
        status: "expired",
        record: { ...entry.record },
        error: entry.record.error,
      });
    }
    this.inFlight.clear();
    this.listeners.clear();
  }
}
