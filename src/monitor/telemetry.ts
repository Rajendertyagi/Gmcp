import os from "node:os";
import path from "node:path";
import type { GitApprovalQueue } from "../git/approvals.ts";
import { GitService } from "../git/service.ts";
import type { GitStuckState } from "../git/types.ts";
import type { RepoEventBus } from "../mcp/events.ts";
import { listAllManagedProcesses } from "../mcp/tools/proc.ts";
import type { RepoRegistryStore } from "../repos/registry.ts";

export type HealthTier = "normal" | "warning" | "critical";
export type FleetAgentStatus = "waiting_approval" | "running" | "idle";

export interface CpuTimesSample {
  times: {
    user: number;
    nice: number;
    sys: number;
    idle: number;
    irq: number;
  };
}

export interface SystemTelemetrySnapshot {
  ts: string;
  health: HealthTier;
  cpuTier: HealthTier;
  ramTier: HealthTier;
  host: {
    hostname: string;
    platform: string;
    arch: string;
    cpuCount: number;
    cpuPct: number | null;
    ramTotalBytes: number;
    ramUsedBytes: number;
    ramFreeBytes: number;
    ramPct: number;
    uptimeSec: number;
  };
  server: {
    uptimeSec: number;
    rssBytes: number;
    heapUsedBytes: number;
    heapTotalBytes: number;
  };
  counts: {
    activeCalls: number;
    runningProcesses: number;
    pendingApprovals: number;
    totalRepos: number;
    enabledRepos: number;
  };
}

export interface FleetGitSnapshot {
  isGit: boolean;
  branch: string | null;
  oid: string | null;
  tracking: string | null;
  ahead: number;
  behind: number;
  isClean: boolean;
  dirtyCount: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  conflictedCount: number;
  insertions: number;
  deletions: number;
  stuck: GitStuckState;
}

export interface FleetRepoSnapshot {
  id: string;
  name: string;
  path: string;
  enabled: boolean;
  available: boolean;
  profile: string;
  pausedWrites: boolean;
  agentStatus: FleetAgentStatus;
  activeCalls: number;
  activeTool: string | null;
  pendingApprovals: number;
  runningProcesses: number;
  git: FleetGitSnapshot;
  stale: boolean;
  probedAt: string | null;
  probeError?: string;
}

export interface FleetSummary {
  totalRepos: number;
  enabledRepos: number;
  dirtyRepos: number;
  activeCalls: number;
  pendingApprovals: number;
  runningProcesses: number;
}

export interface FleetSnapshotResponse {
  items: FleetRepoSnapshot[];
  summary: FleetSummary;
  probedAt: string;
}

export interface FetchAllRepoResult {
  repoId: string;
  name: string;
  ok: boolean;
  summary: string;
  error?: string;
}

export const DEFAULT_PROBE_TIMEOUT_MS = 4_000;
export const DEFAULT_CACHE_TTL_MS = 10_000;
const MAX_CONCURRENT_PROBES = 4;
const MAX_CONCURRENT_FETCHES = 3;

const EMPTY_STUCK: GitStuckState = {
  inMerge: false,
  inRebase: false,
  inCherryPick: false,
  detachedHead: false,
};

export function emptyFleetGitSnapshot(): FleetGitSnapshot {
  return {
    isGit: false,
    branch: null,
    oid: null,
    tracking: null,
    ahead: 0,
    behind: 0,
    isClean: true,
    dirtyCount: 0,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictedCount: 0,
    insertions: 0,
    deletions: 0,
    stuck: { ...EMPTY_STUCK },
  };
}

/**
 * Three-tier health thresholds (aligned with @xpufx/paseo-top):
 * - CPU: normal < 60%, warning 60-84%, critical >= 85%
 * - RAM: normal < 70%, warning 70-84%, critical >= 85%
 */
export function evaluateMetricTier(pct: number | null, kind: "cpu" | "ram"): HealthTier {
  if (pct === null || !Number.isFinite(pct)) return "normal";
  if (pct >= 85) return "critical";
  const warnAt = kind === "cpu" ? 60 : 70;
  if (pct >= warnAt) return "warning";
  return "normal";
}

export function evaluateHealthTier(cpuPct: number | null, ramPct: number): HealthTier {
  const cpuTier = evaluateMetricTier(cpuPct, "cpu");
  const ramTier = evaluateMetricTier(ramPct, "ram");
  if (cpuTier === "critical" || ramTier === "critical") return "critical";
  if (cpuTier === "warning" || ramTier === "warning") return "warning";
  return "normal";
}

function sumCpuTicks(list: readonly CpuTimesSample[]): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const cpu of list) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
  return results;
}

interface CachedGitProbe {
  git: FleetGitSnapshot;
  probedAt: string;
  fetchedAtMs: number;
}

interface ProbeOutcome {
  git: FleetGitSnapshot;
  stale: boolean;
  probedAt: string | null;
  probeError?: string;
}

export interface MonitorTelemetryDeps {
  repos: RepoRegistryStore;
  events: RepoEventBus;
  gitService?: GitService;
  gitApprovals?: GitApprovalQueue;
  probeTimeoutMs?: number;
  cacheTtlMs?: number;
  maxConcurrentProbes?: number;
  maxConcurrentFetches?: number;
  preSampleCpu?: boolean;
  readCpus?: () => readonly CpuTimesSample[];
  readMemory?: () => { total: number; free: number };
  readHostUptime?: () => number;
  readProcessMemory?: () => { rss: number; heapUsed: number; heapTotal: number };
  readProcessUptime?: () => number;
  listProcesses?: typeof listAllManagedProcesses;
  now?: () => number;
}

export class MonitorTelemetryService {
  private readonly repos: RepoRegistryStore;
  private readonly events: RepoEventBus;
  private readonly gitService: GitService;
  private readonly gitApprovals: GitApprovalQueue | undefined;
  private probeTimeoutMs: number;
  private cacheTtlMs: number;
  private maxConcurrentProbes: number;
  private maxConcurrentFetches: number;
  private readonly readCpus: () => readonly CpuTimesSample[];
  private readonly readMemory: () => { total: number; free: number };
  private readonly readHostUptime: () => number;
  private readonly readProcessMemory: () => { rss: number; heapUsed: number; heapTotal: number };
  private readonly readProcessUptime: () => number;
  private readonly listProcesses: typeof listAllManagedProcesses;
  private readonly now: () => number;

  private prevCpuTicks: { idle: number; total: number } | null = null;
  private lastCpuPct: number | null = null;
  private readonly gitCache = new Map<string, CachedGitProbe>();
  private readonly inFlightProbes = new Map<string, Promise<ProbeOutcome>>();

  constructor(deps: MonitorTelemetryDeps) {
    this.repos = deps.repos;
    this.events = deps.events;
    this.gitService = deps.gitService ?? new GitService();
    this.gitApprovals = deps.gitApprovals;
    this.probeTimeoutMs = Math.max(500, deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
    this.cacheTtlMs = Math.max(0, deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
    this.maxConcurrentProbes = Math.max(1, deps.maxConcurrentProbes ?? MAX_CONCURRENT_PROBES);
    this.maxConcurrentFetches = Math.max(1, deps.maxConcurrentFetches ?? MAX_CONCURRENT_FETCHES);
    this.readCpus = deps.readCpus ?? (() => os.cpus());
    this.readMemory = deps.readMemory ?? (() => ({ total: os.totalmem(), free: os.freemem() }));
    this.readHostUptime = deps.readHostUptime ?? (() => os.uptime());
    this.readProcessMemory = deps.readProcessMemory ?? (() => process.memoryUsage());
    this.readProcessUptime = deps.readProcessUptime ?? (() => process.uptime());
    this.listProcesses = deps.listProcesses ?? listAllManagedProcesses;
    this.now = deps.now ?? (() => Date.now());

    if (deps.preSampleCpu !== false) {
      const initial = this.readCpus();
      if (initial.length > 0) {
        this.prevCpuTicks = sumCpuTicks(initial);
      }
    }
  }

  updateLimits(limits: {
    probeTimeoutMs?: number;
    cacheTtlMs?: number;
    maxConcurrentProbes?: number;
    maxConcurrentFetches?: number;
  }): void {
    if (limits.probeTimeoutMs !== undefined) {
      this.probeTimeoutMs = Math.max(500, limits.probeTimeoutMs);
    }
    if (limits.cacheTtlMs !== undefined) {
      this.cacheTtlMs = Math.max(0, limits.cacheTtlMs);
    }
    if (limits.maxConcurrentProbes !== undefined) {
      this.maxConcurrentProbes = Math.max(1, limits.maxConcurrentProbes);
    }
    if (limits.maxConcurrentFetches !== undefined) {
      this.maxConcurrentFetches = Math.max(1, limits.maxConcurrentFetches);
    }
  }

  private sampleCpuPct(): { cpuCount: number; cpuPct: number | null } {
    const list = this.readCpus();
    const cpuCount = list.length;
    if (cpuCount === 0) return { cpuCount: 0, cpuPct: null };

    const current = sumCpuTicks(list);
    if (!this.prevCpuTicks) {
      this.prevCpuTicks = current;
      return { cpuCount, cpuPct: null };
    }

    const totalDelta = current.total - this.prevCpuTicks.total;
    const idleDelta = current.idle - this.prevCpuTicks.idle;
    this.prevCpuTicks = current;

    if (totalDelta <= 0) {
      return { cpuCount, cpuPct: this.lastCpuPct };
    }

    const busyRatio = Math.max(0, Math.min(1, 1 - idleDelta / totalDelta));
    const pct = Math.round(busyRatio * 1000) / 10;
    this.lastCpuPct = pct;
    return { cpuCount, cpuPct: pct };
  }

  async getSystemTelemetry(): Promise<SystemTelemetrySnapshot> {
    const { cpuCount, cpuPct } = this.sampleCpuPct();
    const mem = this.readMemory();
    const ramTotalBytes = Math.max(0, mem.total);
    const ramFreeBytes = Math.max(0, Math.min(ramTotalBytes, mem.free));
    const ramUsedBytes = Math.max(0, ramTotalBytes - ramFreeBytes);
    const ramPct =
      ramTotalBytes > 0 ? Math.round((ramUsedBytes / ramTotalBytes) * 1000) / 10 : 0;

    const procMem = this.readProcessMemory();
    const repos = await this.repos.listRuntime();
    const activeCalls = this.events.getAllActive().length;
    const pendingApprovals = this.gitApprovals ? this.gitApprovals.listPending().length : 0;
    const runningProcesses = this.listProcesses().filter(
      (p) => p.status === "running" || p.status === "backoff",
    ).length;

    const cpuTier = evaluateMetricTier(cpuPct, "cpu");
    const ramTier = evaluateMetricTier(ramPct, "ram");
    const health = evaluateHealthTier(cpuPct, ramPct);

    return {
      ts: new Date(this.now()).toISOString(),
      health,
      cpuTier,
      ramTier,
      host: {
        hostname: os.hostname(),
        platform: os.platform(),
        arch: os.arch(),
        cpuCount,
        cpuPct,
        ramTotalBytes,
        ramUsedBytes,
        ramFreeBytes,
        ramPct,
        uptimeSec: Math.max(0, Math.floor(this.readHostUptime())),
      },
      server: {
        uptimeSec: Math.max(0, Math.floor(this.readProcessUptime())),
        rssBytes: procMem.rss,
        heapUsedBytes: procMem.heapUsed,
        heapTotalBytes: procMem.heapTotal,
      },
      counts: {
        activeCalls,
        runningProcesses,
        pendingApprovals,
        totalRepos: repos.length,
        enabledRepos: repos.filter((r) => r.enabled).length,
      },
    };
  }

  invalidateRepoCache(repoId?: string): void {
    if (repoId) {
      this.gitCache.delete(repoId);
    } else {
      this.gitCache.clear();
    }
  }

  private async runGitProbeWithTimeout(repoRoot: string): Promise<FleetGitSnapshot> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Git probe timed out after ${this.probeTimeoutMs}ms`));
      }, this.probeTimeoutMs);
    });

    const probePromise = (async (): Promise<FleetGitSnapshot> => {
      const status = await this.gitService.getStatus(repoRoot, this.probeTimeoutMs);
      if (!status.isGit) {
        return emptyFleetGitSnapshot();
      }

      let insertions = 0;
      let deletions = 0;
      if (!status.isClean) {
        const diff = await this.gitService
          .getWorkingTreeDiffSummary(repoRoot, this.probeTimeoutMs)
          .catch(() => ({ insertions: 0, deletions: 0, changed: 0 }));
        insertions = diff.insertions;
        deletions = diff.deletions;
      }

      return {
        isGit: true,
        branch: status.branch,
        oid: status.oid,
        tracking: status.tracking,
        ahead: status.ahead,
        behind: status.behind,
        isClean: status.isClean,
        dirtyCount: status.counts.total,
        stagedCount: status.counts.staged,
        unstagedCount: status.counts.unstaged,
        untrackedCount: status.counts.untracked,
        conflictedCount: status.counts.conflicted,
        insertions,
        deletions,
        stuck: status.stuck,
      };
    })();

    try {
      return await Promise.race([probePromise, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
      // Prevent unhandled rejection if probePromise settles after timeoutPromise rejects.
      void probePromise.catch(() => {});
    }
  }

  private probeRepoGit(repoId: string, repoPath: string, forceRefresh: boolean): Promise<ProbeOutcome> {
    const cached = this.gitCache.get(repoId);
    const nowMs = this.now();
    if (!forceRefresh && cached && nowMs - cached.fetchedAtMs < this.cacheTtlMs) {
      return Promise.resolve({
        git: cached.git,
        stale: false,
        probedAt: cached.probedAt,
      });
    }

    const existing = this.inFlightProbes.get(repoId);
    if (existing) return existing;

    let promise: Promise<ProbeOutcome> | null = null;
    promise = (async (): Promise<ProbeOutcome> => {
      try {
        const git = await this.runGitProbeWithTimeout(path.resolve(repoPath));
        const probedAt = new Date(this.now()).toISOString();
        this.gitCache.set(repoId, {
          git,
          probedAt,
          fetchedAtMs: this.now(),
        });
        return { git, stale: false, probedAt };
      } catch (err) {
        const probeError = err instanceof Error ? err.message : String(err);
        if (cached) {
          return {
            git: cached.git,
            stale: true,
            probedAt: cached.probedAt,
            probeError,
          };
        }
        return {
          git: emptyFleetGitSnapshot(),
          stale: true,
          probedAt: null,
          probeError,
        };
      } finally {
        if (this.inFlightProbes.get(repoId) === promise) {
          this.inFlightProbes.delete(repoId);
        }
      }
    })();

    this.inFlightProbes.set(repoId, promise);
    return promise;
  }

  async getFleetSnapshot(options: { forceRefresh?: boolean } = {}): Promise<FleetSnapshotResponse> {
    const forceRefresh = Boolean(options.forceRefresh);
    const repos = await this.repos.listRuntime();
    const allActive = this.events.getAllActive();
    const allPendingApprovals = this.gitApprovals ? this.gitApprovals.listPending() : [];
    const allProcesses = this.listProcesses().filter(
      (p) => p.status === "running" || p.status === "backoff",
    );

    const activeByRepo = new Map<string, typeof allActive>();
    for (const call of allActive) {
      const list = activeByRepo.get(call.repoId);
      if (list) list.push(call);
      else activeByRepo.set(call.repoId, [call]);
    }

    const approvalsByRepo = new Map<string, number>();
    for (const apr of allPendingApprovals) {
      approvalsByRepo.set(apr.repoId, (approvalsByRepo.get(apr.repoId) ?? 0) + 1);
    }

    const procsByRepo = new Map<string, number>();
    for (const proc of allProcesses) {
      procsByRepo.set(proc.repoId, (procsByRepo.get(proc.repoId) ?? 0) + 1);
    }

    const items = await runWithConcurrency(repos, this.maxConcurrentProbes, async (repo) => {
      const repoActive = activeByRepo.get(repo.id) ?? [];
      const pendingApprovals = approvalsByRepo.get(repo.id) ?? 0;
      const runningProcesses = procsByRepo.get(repo.id) ?? 0;

      const agentStatus: FleetAgentStatus =
        pendingApprovals > 0
          ? "waiting_approval"
          : repoActive.length > 0
            ? "running"
            : "idle";

      let probe: ProbeOutcome;
      if (!repo.enabled || !repo.available) {
        const cached = this.gitCache.get(repo.id);
        probe = {
          git: cached?.git ?? emptyFleetGitSnapshot(),
          stale: Boolean(cached),
          probedAt: cached?.probedAt ?? null,
        };
      } else {
        probe = await this.probeRepoGit(repo.id, repo.path, forceRefresh);
      }

      return {
        id: repo.id,
        name: repo.name,
        path: repo.path,
        enabled: repo.enabled,
        available: repo.available,
        profile: repo.profile,
        pausedWrites: Boolean(repo.pausedWrites),
        agentStatus,
        activeCalls: repoActive.length,
        activeTool: repoActive[0]?.tool ?? null,
        pendingApprovals,
        runningProcesses,
        git: probe.git,
        stale: probe.stale,
        probedAt: probe.probedAt,
        ...(probe.probeError ? { probeError: probe.probeError } : {}),
      } satisfies FleetRepoSnapshot;
    });

    const dirtyRepos = items.filter((r) => r.git.isGit && !r.git.isClean).length;

    return {
      items,
      summary: {
        totalRepos: items.length,
        enabledRepos: items.filter((r) => r.enabled).length,
        dirtyRepos,
        activeCalls: allActive.length,
        pendingApprovals: allPendingApprovals.length,
        runningProcesses: allProcesses.length,
      },
      probedAt: new Date(this.now()).toISOString(),
    };
  }

  /**
   * Explicit user-triggered remote fetch across all enabled, available Git repos.
   * Never invoked automatically or in background polling.
   */
  async fetchAllRepos(): Promise<{
    results: FetchAllRepoResult[];
    succeeded: number;
    failed: number;
  }> {
    const repos = (await this.repos.listRuntime()).filter((r) => r.enabled && r.available);
    const results = await runWithConcurrency(repos, this.maxConcurrentFetches, async (repo) => {
      const root = path.resolve(repo.path);
      const status = await this.gitService.getStatus(root, this.probeTimeoutMs).catch(() => null);
      if (!status?.isGit) {
        return {
          repoId: repo.id,
          name: repo.name,
          ok: true,
          summary: "Skipped (not a Git repository)",
        } satisfies FetchAllRepoResult;
      }
      const res = await this.gitService.fetch(root, undefined, true);
      this.invalidateRepoCache(repo.id);
      return {
        repoId: repo.id,
        name: repo.name,
        ok: res.ok,
        summary: res.summary || (res.ok ? "Fetched remotes" : "Fetch failed"),
        ...(res.error ? { error: res.error } : {}),
      } satisfies FetchAllRepoResult;
    });

    const succeeded = results.filter((r) => r.ok).length;
    const failed = results.length - succeeded;
    return { results, succeeded, failed };
  }
}
