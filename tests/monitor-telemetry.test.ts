import { afterEach, describe, expect, test } from "bun:test";
import { GitApprovalQueue } from "../src/git/approvals.ts";
import type { GitService } from "../src/git/service.ts";
import type { GitRepoStatus } from "../src/git/types.ts";
import { createAdminMonitorRoutes } from "../src/http/routes-monitor.ts";
import {
  evaluateHealthTier,
  evaluateMetricTier,
  MonitorTelemetryService,
  type CpuTimesSample,
} from "../src/monitor/telemetry.ts";
import type { RepoRegistryStore } from "../src/repos/registry.ts";
import type { AuditLog } from "../src/security/audit.ts";
import type { ManagedProcess } from "../src/mcp/tools/proc.ts";
import { createSqliteTestEnv, type SqliteTestEnv } from "./helpers/sqlite-test-env.ts";

const envs: SqliteTestEnv[] = [];
afterEach(() => {
  while (envs.length > 0) envs.pop()?.cleanup();
});

function makeFakeRepos(
  list: Array<{
    id: string;
    name: string;
    path: string;
    enabled?: boolean;
    available?: boolean;
    profile?: string;
    pausedWrites?: boolean;
  }>,
): RepoRegistryStore {
  return {
    listRuntime: async () =>
      list.map((r) => ({
        id: r.id,
        name: r.name,
        path: r.path,
        enabled: r.enabled ?? true,
        available: r.available ?? true,
        profile: r.profile ?? "standard",
        allowWrite: true,
        allowShell: true,
        pausedWrites: r.pausedWrites ?? false,
      })),
  } as unknown as RepoRegistryStore;
}

function makeFakeGitStatus(overrides: Partial<GitRepoStatus> = {}): GitRepoStatus {
  return {
    isGit: true,
    branch: "main",
    oid: "abc1234",
    tracking: "origin/main",
    ahead: 1,
    behind: 0,
    isClean: false,
    stuck: { inMerge: false, inRebase: false, inCherryPick: false, detachedHead: false },
    counts: { total: 2, staged: 1, unstaged: 1, untracked: 0, conflicted: 0 },
    files: [],
    conflicted: [],
    ...overrides,
  };
}

describe("Monitor three-tier health thresholds", () => {
  test("evaluates CPU and RAM metric tiers accurately", () => {
    expect(evaluateMetricTier(null, "cpu")).toBe("normal");
    expect(evaluateMetricTier(0, "cpu")).toBe("normal");
    expect(evaluateMetricTier(59.9, "cpu")).toBe("normal");
    expect(evaluateMetricTier(60, "cpu")).toBe("warning");
    expect(evaluateMetricTier(84.9, "cpu")).toBe("warning");
    expect(evaluateMetricTier(85, "cpu")).toBe("critical");

    expect(evaluateMetricTier(69.9, "ram")).toBe("normal");
    expect(evaluateMetricTier(70, "ram")).toBe("warning");
    expect(evaluateMetricTier(84.9, "ram")).toBe("warning");
    expect(evaluateMetricTier(85, "ram")).toBe("critical");
  });

  test("evaluates combined host health tier as worst of CPU and RAM", () => {
    expect(evaluateHealthTier(20, 40)).toBe("normal");
    expect(evaluateHealthTier(65, 40)).toBe("warning");
    expect(evaluateHealthTier(20, 75)).toBe("warning");
    expect(evaluateHealthTier(90, 40)).toBe("critical");
    expect(evaluateHealthTier(20, 88)).toBe("critical");
    expect(evaluateHealthTier(null, 50)).toBe("normal");
    expect(evaluateHealthTier(null, 86)).toBe("critical");
  });
});

describe("MonitorTelemetryService", () => {
  test("computes CPU delta percentage, RAM usage, and operational counts", async () => {
    const cpuSamples: CpuTimesSample[][] = [
      [{ times: { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 } }],
      // Delta: total=1000, idle=250 -> 75.0% busy (warning tier)
      [{ times: { user: 650, nice: 0, sys: 250, idle: 1100, irq: 0 } }],
    ];
    let sampleIdx = 0;

    const env = await createSqliteTestEnv("gmcp-mon-");
    envs.push(env);
    const events = env.events;
    const callId = events.startCall({ repoId: "r1", tool: "fs_read_batch", summary: "reading" });
    const approvals = new GitApprovalQueue();
    const pendingPromise = approvals.requestApproval({
      repoId: "r1",
      repoName: "Repo One",
      operation: "push",
      group: "push",
      summary: "Push to main",
      timeoutSec: 60,
      execute: async () => ({ summary: "ok", data: {} }),
    });

    const monitor = new MonitorTelemetryService({
      repos: makeFakeRepos([
        { id: "r1", name: "Repo One", path: "/tmp/r1", enabled: true },
        { id: "r2", name: "Repo Two", path: "/tmp/r2", enabled: false },
      ]),
      events,
      gitApprovals: approvals,
      preSampleCpu: true,
      readCpus: () => cpuSamples[Math.min(sampleIdx++, cpuSamples.length - 1)]!,
      readMemory: () => ({ total: 10_000, free: 4_000 }), // 60% RAM (normal)
      readHostUptime: () => 3600,
      readProcessMemory: () => ({ rss: 50_000_000, heapUsed: 20_000_000, heapTotal: 30_000_000 }),
      readProcessUptime: () => 120,
      listProcesses: () =>
        [
          { repoId: "r1", status: "running" },
          { repoId: "r1", status: "exited" },
        ] as unknown as ManagedProcess[],
      now: () => 1_700_000_000_000,
    });

    const snap = await monitor.getSystemTelemetry();
    expect(snap.host.cpuCount).toBe(1);
    expect(snap.host.cpuPct).toBe(75);
    expect(snap.cpuTier).toBe("warning");
    expect(snap.host.ramPct).toBe(60);
    expect(snap.ramTier).toBe("normal");
    expect(snap.health).toBe("warning");
    expect(snap.host.uptimeSec).toBe(3600);
    expect(snap.server.uptimeSec).toBe(120);
    expect(snap.counts).toEqual({
      activeCalls: 1,
      runningProcesses: 1,
      pendingApprovals: 1,
      totalRepos: 2,
      enabledRepos: 1,
    });

    events.endCall(callId);
    approvals.dispose();
    await pendingPromise;
  });

  test("deduplicates concurrent per-repo probes (single-flight) and falls back to stale cache on timeout", async () => {
    let statusCalls = 0;
    let shouldHang = false;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const fakeGit = {
      getStatus: async () => {
        statusCalls++;
        if (shouldHang) {
          return await new Promise<GitRepoStatus>(() => {
            // intentionally never resolves to trigger timeout
          });
        }
        await firstGate;
        return makeFakeGitStatus({ branch: "feat/live", ahead: 2, behind: 1 });
      },
      getWorkingTreeDiffSummary: async () => ({ insertions: 14, deletions: 3, changed: 2 }),
      fetch: async () => ({ ok: true, summary: "Fetched origin" }),
    } as unknown as GitService;

    const env = await createSqliteTestEnv("gmcp-mon-");
    envs.push(env);
    const events = env.events;
    const monitor = new MonitorTelemetryService({
      repos: makeFakeRepos([{ id: "gmcp", name: "GMcp", path: "/tmp/gmcp" }]),
      events,
      gitService: fakeGit,
      probeTimeoutMs: 500,
      cacheTtlMs: 60_000,
    });

    // Fire two concurrent forceRefresh probes; single-flight should coalesce them into 1 git call.
    const p1 = monitor.getFleetSnapshot({ forceRefresh: true });
    const p2 = monitor.getFleetSnapshot({ forceRefresh: true });
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(statusCalls).toBe(1);
    expect(r1.items[0]?.git.branch).toBe("feat/live");
    expect(r1.items[0]?.git.insertions).toBe(14);
    expect(r1.items[0]?.git.deletions).toBe(3);
    expect(r1.items[0]?.stale).toBe(false);
    expect(r2.items[0]?.git.branch).toBe("feat/live");

    // Now force a timeout on refresh: should return cached snapshot marked stale: true
    shouldHang = true;
    const staleRes = await monitor.getFleetSnapshot({ forceRefresh: true });
    expect(statusCalls).toBe(2);
    expect(staleRes.items[0]?.stale).toBe(true);
    expect(staleRes.items[0]?.git.branch).toBe("feat/live");
    expect(staleRes.items[0]?.probeError).toContain("timed out");
  });
});

describe("createAdminMonitorRoutes HTTP contracts", () => {
  test("serves telemetry, fleet, and fetch-all behind admin guard", async () => {
    const auditEntries: unknown[] = [];
    const fakeAudit = {
      append: async (entry: unknown) => {
        auditEntries.push(entry);
      },
    } as unknown as AuditLog;

    let fetchCount = 0;
    const fakeGit = {
      getStatus: async () => makeFakeGitStatus({ branch: "dev", isClean: true, counts: { total: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 } }),
      getWorkingTreeDiffSummary: async () => ({ insertions: 0, deletions: 0, changed: 0 }),
      fetch: async () => {
        fetchCount++;
        return { ok: true, summary: "Fetched origin" };
      },
    } as unknown as GitService;

    const env = await createSqliteTestEnv("gmcp-mon-");
    envs.push(env);
    let allow = false;
    const routes = createAdminMonitorRoutes({
      repos: makeFakeRepos([{ id: "gmcp", name: "GMcp", path: "/tmp/gmcp" }]),
      events: env.events,
      audit: fakeAudit,
      gitService: fakeGit,
      guard: async () => (allow ? null : Response.json({ ok: false, error: "Unauthorized" }, { status: 401 })),
    });

    const denied = await routes["/api/admin/monitor/telemetry"].GET(
      new Request("http://127.0.0.1/api/admin/monitor/telemetry"),
    );
    expect(denied.status).toBe(401);

    allow = true;
    const telRes = await routes["/api/admin/monitor/telemetry"].GET(
      new Request("http://127.0.0.1/api/admin/monitor/telemetry"),
    );
    expect(telRes.status).toBe(200);
    const telBody = (await telRes.json()) as { ok: boolean; telemetry: { host: { ramPct: number } } };
    expect(telBody.ok).toBe(true);
    expect(typeof telBody.telemetry.host.ramPct).toBe("number");

    const fleetRes = await routes["/api/admin/monitor/fleet"].GET(
      new Request("http://127.0.0.1/api/admin/monitor/fleet?refresh=1"),
    );
    expect(fleetRes.status).toBe(200);
    const fleetBody = (await fleetRes.json()) as { ok: boolean; items: Array<{ id: string; git: { branch: string } }> };
    expect(fleetBody.ok).toBe(true);
    expect(fleetBody.items[0]?.id).toBe("gmcp");
    expect(fleetBody.items[0]?.git.branch).toBe("dev");

    const fetchRes = await routes["/api/admin/monitor/fetch-all"].POST(
      new Request("http://127.0.0.1/api/admin/monitor/fetch-all", { method: "POST" }),
    );
    expect(fetchRes.status).toBe(200);
    const fetchBody = (await fetchRes.json()) as { ok: boolean; succeeded: number; failed: number };
    expect(fetchBody.ok).toBe(true);
    expect(fetchBody.succeeded).toBe(1);
    expect(fetchBody.failed).toBe(0);
    expect(fetchCount).toBe(1);
    expect(auditEntries.length).toBe(1);
  });
});
