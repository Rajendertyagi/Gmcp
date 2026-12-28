import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LIMIT_SPECS, loadConfig } from "../src/config.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { OAuthStore } from "../src/auth/oauth.ts";
import { AuditLog } from "../src/security/audit.ts";
import { PERSIST_MIN_INTERVAL_MS, RepoEventBus } from "../src/mcp/events.ts";
import {
  _testGetSessionMeta,
  _testRegisterDummySession,
  _testSetSessionInFlight,
  _testSetSessionLastSeen,
  closeAllSessions,
  getStatefulSessionCount,
  handleMcpRequest,
  MAX_STATEFUL_SESSIONS,
  sweepIdleSessions,
} from "../src/mcp/transport.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { createAdminRoutes } from "../src/http/routes-admin.ts";
import { createAdminV2Routes } from "../src/http/routes-admin-v2.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(prefix = "gmcp-stage1-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await closeAllSessions();
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.stop(true);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Stage 1: Config compatibility, clamping & local-only data-dir", () => {
  test("legacy config.json without new keys and with large existing values loads unchanged", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    await mkdir(dataDir, { recursive: true });

    const legacyConfig = {
      schemaVersion: 1,
      port: 8788,
      bindHost: "127.0.0.1",
      publicBaseUrl: "",
      adminLocalOnly: true,
      defaultProfile: "standard",
      mcpTransportMode: "stateless",
      localAuthMode: "loopback_open",
      limits: {
        maxJsonBodyBytes: 999_999_999,
        maxToolArgBytes: 888_888_888,
        maxAuditFileBytes: 999_000_000,
        cmdTimeoutMs: 99_000_000,
      },
    };
    await writeFile(path.join(dataDir, "config.json"), JSON.stringify(legacyConfig, null, 2));

    const { config } = await loadConfig(dataDir, {});
    // Existing large values must NOT be clamped on load
    expect(config.limits.maxJsonBodyBytes).toBe(999_999_999);
    expect(config.limits.maxToolArgBytes).toBe(888_888_888);
    expect(config.limits.maxAuditFileBytes).toBe(999_000_000);
    expect(config.limits.cmdTimeoutMs).toBe(99_000_000);
    // Missing new Stage 1 keys get defaults from LIMIT_SPECS
    expect(config.limits.eventRetentionDays).toBe(7);
    expect(config.limits.eventMaxItemsPerRepo).toBe(500);
    expect(config.limits.eventInitialPageSize).toBe(40);
    expect(config.limits.eventTotalByteBudgetMb).toBe(16);
    expect(config.limits.eventMaxOutputChars).toBe(32_768);
    expect(config.limits.eventMaxDiffChars).toBe(65_536);
    expect(config.limits.statefulSessionIdleMinutes).toBe(30);
  });

  test("POST /api/admin/config clamps out-of-range Settings edits, reports clamped[] + pruned, and rejects non-local data-dir/open with 403", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    await mkdir(dataDir, { recursive: true });

    const { config, store: configStore } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    const tokens = new TokenStore(dataDir);
    await tokens.load();
    const adminToken = await tokens.getAdminToken();
    const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
    const events = new RepoEventBus(config.limits);
    const repos = new RepoRegistryStore(dataDir, tokens);
    await repos.load();

    // Seed 60 tools so lowering eventMaxItemsPerRepo to 50 prunes 10
    for (let i = 0; i < 60; i++) {
      events.recordTool({
        requestId: `req-${i}`,
        repoId: "repo-a",
        tool: "fs_read_batch",
        summary: `read ${i}`,
        ok: true,
        durationMs: 5,
      });
    }

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: createAdminRoutes({
        config,
        configStore,
        tokens,
        repos,
        audit,
        events,
        version: "0.1.0",
        instanceId: "inst-1",
        dataDir,
        getPublicBaseUrl: () => config.publicBaseUrl,
      }),
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    // GET /api/admin/state returns limitSpecs matching LIMIT_SPECS
    const stateRes = await fetch(`${base}/api/admin/state`, { headers });
    expect(stateRes.status).toBe(200);
    const stateJson = (await stateRes.json()) as { limitSpecs: typeof LIMIT_SPECS };
    expect(stateJson.limitSpecs.length).toBe(LIMIT_SPECS.length);

    // Non-integer rejected with 400
    const badRes = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ limits: { eventRetentionDays: 3.5 } }),
    });
    expect(badRes.status).toBe(400);

    // Out-of-range edits clamped & reported, and lowering item cap prunes live events
    const saveRes = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        limits: {
          eventRetentionDays: 999,
          eventInitialPageSize: 1,
          eventMaxItemsPerRepo: 50,
        },
      }),
    });
    expect(saveRes.status).toBe(200);
    const saveJson = (await saveRes.json()) as {
      ok: boolean;
      config: { limits: typeof config.limits };
      clamped: Array<{ key: string; requested: number; saved: number; bound: string }>;
      pruned: { tools: number; outputs: number; diffs: number };
    };
    expect(saveJson.ok).toBe(true);
    expect(saveJson.config.limits.eventRetentionDays).toBe(90);
    expect(saveJson.config.limits.eventInitialPageSize).toBe(10);
    expect(saveJson.config.limits.eventMaxItemsPerRepo).toBe(50);
    expect(saveJson.clamped.length).toBe(2);
    expect(saveJson.clamped.find((c) => c.key === "eventRetentionDays")?.bound).toBe("max");
    expect(saveJson.clamped.find((c) => c.key === "eventInitialPageSize")?.bound).toBe("min");
    expect(saveJson.pruned.tools).toBe(10);

    // Non-local POST /api/admin/data-dir/open returns 403
    const remoteOpenRes = await fetch(`${base}/api/admin/data-dir/open`, {
      method: "POST",
      headers: {
        ...headers,
        "x-forwarded-for": "203.0.113.5",
      },
    });
    expect(remoteOpenRes.status).toBe(403);
  });
});

describe("Stage 1: Overview 7-day local-day bucketing & coverage", () => {
  test("buckets audit entries by user-local day across UTC boundary, caches for 60s, and invalidates on clear()", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    await mkdir(dataDir, { recursive: true });

    const audit = new AuditLog(dataDir, () => 10_485_760);
    // 2026-12-27T20:00:00.000Z is:
    // - 2026-12-28 01:30 in IST (UTC+05:30 -> getTimezoneOffset = -330)
    // - 2026-12-27 15:00 in EST (UTC-05:00 -> getTimezoneOffset = +300)
    await audit.append({
      ts: "2026-12-27T20:00:00.000Z",
      requestId: "r-boundary",
      event: "tool_call",
      repoId: "demo",
      tool: "fs_read_batch",
      ok: true,
      durationMs: 10,
    });
    await audit.append({
      ts: "2026-12-27T20:05:00.000Z",
      requestId: "r-boundary-fail",
      event: "tool_call",
      repoId: "demo",
      tool: "run_cmd",
      ok: false,
      durationMs: 25,
    });
    await audit.flush();

    const fixedNow = Date.parse("2026-12-28T10:00:00.000Z");

    const ist = await audit.dailyCounts(7, -330, fixedNow);
    expect(ist.days.length).toBe(7);
    const istDec28 = ist.days.find((d) => d.date === "2026-12-28");
    const istDec27 = ist.days.find((d) => d.date === "2026-12-27");
    expect(istDec28?.ok).toBe(1);
    expect(istDec28?.fail).toBe(1);
    expect(istDec27?.ok).toBe(0);
    expect(ist.hasFullCoverage).toBe(false);
    expect(ist.coverageDays).toBe(1);

    const est = await audit.dailyCounts(7, 300, fixedNow);
    const estDec27 = est.days.find((d) => d.date === "2026-12-27");
    const estDec28 = est.days.find((d) => d.date === "2026-12-28");
    expect(estDec27?.ok).toBe(1);
    expect(estDec27?.fail).toBe(1);
    expect(estDec28?.ok).toBe(0);
    expect(est.hasFullCoverage).toBe(false);
    expect(est.coverageDays).toBe(2);

    // Caching + clear() invalidation (without explicit nowMs)
    const liveAudit = new AuditLog(dataDir, () => 10_485_760);
    await liveAudit.append({
      ts: new Date().toISOString(),
      requestId: "r-now",
      event: "tool_call",
      repoId: "demo",
      tool: "repo_info",
      ok: true,
      durationMs: 3,
    });
    await liveAudit.flush();
    const cached1 = await liveAudit.dailyCounts(7, 0);
    const todayTotal1 = cached1.days.reduce((a, b) => a + b.ok + b.fail, 0);
    expect(todayTotal1).toBeGreaterThanOrEqual(1);

    // Clear rotates audit.jsonl -> audit.1.jsonl and invalidates cache
    await liveAudit.clear();
    const afterClear = await liveAudit.dailyCounts(7, 0);
    // Still reads rotated audit.1.jsonl, so returns fresh object (not same cached reference)
    expect(afterClear).not.toBe(cached1);
  });
});

describe("Stage 1: Events retention, O(1) UTF-8 byte budget, char caps, cursor paging, hydrate & persistence", () => {
  test("enforces UTF-8 byte budget across repos, new-items-only char limits, cursor paging, 404 on aged-out detail, and configured hydrateFromAudit limit", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    await mkdir(dataDir, { recursive: true });

    // 1. New-items-only char limits
    const bus = new RepoEventBus({
      eventRetentionDays: 7,
      eventMaxItemsPerRepo: 500,
      eventInitialPageSize: 10,
      eventTotalByteBudgetMb: 2,
      eventMaxOutputChars: 10_000,
      eventMaxDiffChars: 10_000,
    });
    const oldOut = bus.recordOutput({
      requestId: "o1",
      repoId: "repo-a",
      command: "echo long",
      cwd: ".",
      exitCode: 0,
      timedOut: false,
      overflow: false,
      stdout: "A".repeat(8000),
      stderr: "",
      durationMs: 5,
    });
    expect(bus.getOutputById(oldOut.id)?.stdout.length).toBe(8000);

    // Lower maxOutputChars to 4096: existing item must NOT be re-clipped, new item IS clipped
    bus.applyPolicy({ eventMaxOutputChars: 4096 });
    expect(bus.getOutputById(oldOut.id)?.stdout.length).toBe(8000);
    const newOut = bus.recordOutput({
      requestId: "o2",
      repoId: "repo-a",
      command: "echo long2",
      cwd: ".",
      exitCode: 0,
      timedOut: false,
      overflow: false,
      stdout: "B".repeat(8000),
      stderr: "",
      durationMs: 5,
    });
    expect(bus.getOutputById(newOut.id)?.stdout.length).toBeLessThan(4200);

    // 2. O(1) UTF-8 byte budget eviction (2 MB budget -> evict oldest across repos)
    const budgetBus = new RepoEventBus({
      eventRetentionDays: 7,
      eventMaxItemsPerRepo: 500,
      eventInitialPageSize: 10,
      eventTotalByteBudgetMb: 2,
      eventMaxOutputChars: 262_144,
      eventMaxDiffChars: 524_288,
    });
    const payload250k = "X".repeat(250_000);
    const first = budgetBus.recordOutput({
      requestId: "b0",
      repoId: "repo-a",
      command: "cmd-0",
      cwd: ".",
      exitCode: 0,
      timedOut: false,
      overflow: false,
      stdout: payload250k,
      stderr: "",
      durationMs: 1,
      ts: "2026-12-28T00:00:00.000Z",
    });
    // Insert 10 more 250 KB items (> 2.5 MB total) across repo-a and repo-b
    for (let i = 1; i <= 10; i++) {
      budgetBus.recordOutput({
        requestId: `b${i}`,
        repoId: i % 2 === 0 ? "repo-a" : "repo-b",
        command: `cmd-${i}`,
        cwd: ".",
        exitCode: 0,
        timedOut: false,
        overflow: false,
        stdout: payload250k,
        stderr: "",
        durationMs: 1,
        ts: new Date(Date.parse("2026-12-28T00:00:00.000Z") + i * 1000).toISOString(),
      });
    }
    expect(budgetBus.getTotalBytes()).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(budgetBus.getOutputById(first.id)).toBeNull(); // oldest evicted
    const snap = budgetBus.getGlobalSnapshot();
    expect(snap.meta.evictedBySize).toBe(true);

    // 3. hydrateFromAudit respects configured eventMaxItemsPerRepo (not fixed 500)
    const hydrateBus = new RepoEventBus({ eventMaxItemsPerRepo: 12, eventRetentionDays: 7 });
    const fakeEntries = Array.from({ length: 30 }, (_, i) => ({
      ts: new Date(Date.now() - i * 1000).toISOString(),
      requestId: `h-${i}`,
      event: "tool_call",
      repoId: "repo-h",
      tool: "repo_info",
      summary: `call ${i}`,
      ok: true,
      durationMs: 1,
    }));
    const hydrated = hydrateBus.hydrateFromAudit(fakeEntries);
    expect(hydrated).toBe(12);
    expect(hydrateBus.getRepoSummarySnapshot("repo-h").meta.totals.tools).toBe(12);

    // 4. Cursor paging (beforeTs / beforeId) & 404 on aged-out detail over HTTP
    const { config } = await loadConfig(dataDir, {});
    const tokens = new TokenStore(dataDir);
    await tokens.load();
    const adminToken = await tokens.getAdminToken();
    const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
    const snapshots = new SnapshotStore(dataDir);
    const repos = new RepoRegistryStore(dataDir, tokens);
    await repos.load();

    const pageBus = new RepoEventBus({ eventRetentionDays: 7, eventInitialPageSize: 2 });
    for (let i = 0; i < 5; i++) {
      pageBus.recordTool({
        requestId: `p-${i}`,
        repoId: "repo-p",
        tool: "repo_info",
        summary: `item ${i}`,
        ok: true,
        durationMs: 1,
        ts: new Date(Date.now() - (5 - i) * 1000).toISOString(),
      });
    }
    // Insert an already-aged-out output (10 days old) -> should return 404 on detail
    const aged = pageBus.recordOutput({
      requestId: "aged",
      repoId: "repo-p",
      command: "old",
      cwd: ".",
      exitCode: 0,
      timedOut: false,
      overflow: false,
      stdout: "old",
      stderr: "",
      durationMs: 1,
      ts: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(),
    });

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: createAdminV2Routes({
        config,
        repos,
        tokens,
        audit,
        events: pageBus,
        snapshots,
        version: "0.1.0",
        serverName: "gmcp-test",
        instanceId: "inst-page",
        dataDir,
        getPublicBaseUrl: () => "",
      }),
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");
    const headers = { authorization: `Bearer ${adminToken}` };

    const detailAged = await fetch(`${base}/api/admin/events/detail?type=output&id=${encodeURIComponent(aged.id)}`, {
      headers,
    });
    expect(detailAged.status).toBe(404);

    const p1Res = await fetch(`${base}/api/admin/events/page?type=tool&limit=2`, { headers });
    expect(p1Res.status).toBe(200);
    const p1 = (await p1Res.json()) as {
      items: Array<{ id: string; ts: string }>;
      hasMore: boolean;
      nextCursor: { beforeTs: string; beforeId: string } | null;
    };
    expect(p1.items.length).toBe(2);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).not.toBeNull();

    const p2Res = await fetch(
      `${base}/api/admin/events/page?type=tool&limit=2&beforeTs=${encodeURIComponent(p1.nextCursor!.beforeTs)}&beforeId=${encodeURIComponent(p1.nextCursor!.beforeId)}`,
      { headers },
    );
    const p2 = (await p2Res.json()) as { items: Array<{ id: string }>; hasMore: boolean };
    expect(p2.items.length).toBe(2);
    expect(p2.hasMore).toBe(true);
    // No overlap between page 1 and page 2
    const p1Ids = new Set(p1.items.map((x) => x.id));
    for (const item of p2.items) expect(p1Ids.has(item.id)).toBe(false);
  });

  test("persistence uses 5-second default min gap, skips unchanged writes, and flushes immediately on shutdown/restart", async () => {
    expect(PERSIST_MIN_INTERVAL_MS).toBe(5_000);

    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    await mkdir(dataDir, { recursive: true });

    const bus = new RepoEventBus();
    await bus.enablePersistence(dataDir, { minIntervalMs: 120 });

    // Flushing when nothing changed skips disk write
    await bus.flushPersistence();
    expect(bus.getPersistWriteCount()).toBe(0);

    // Record 3 rapid outputs -> should coalesce into 1 write after minIntervalMs
    for (let i = 0; i < 3; i++) {
      bus.recordOutput({
        requestId: `w-${i}`,
        repoId: "repo-a",
        command: `echo ${i}`,
        cwd: ".",
        exitCode: 0,
        timedOut: false,
        overflow: false,
        stdout: `out-${i}`,
        stderr: "",
        durationMs: 1,
      });
    }
    expect(bus.getPersistWriteCount()).toBe(0);
    await Bun.sleep(180);
    expect(bus.getPersistWriteCount()).toBe(1);

    // Another flush with no changes skips writing
    await bus.flushPersistence();
    expect(bus.getPersistWriteCount()).toBe(1);

    // Record one more and immediately flush (simulating shutdown/restart)
    bus.recordOutput({
      requestId: "w-final",
      repoId: "repo-a",
      command: "echo final",
      cwd: ".",
      exitCode: 0,
      timedOut: false,
      overflow: false,
      stdout: "final",
      stderr: "",
      durationMs: 1,
    });
    await bus.flushPersistence();
    expect(bus.getPersistWriteCount()).toBe(2);
  });
});

describe("Stage 1: Stateful MCP session idle expiry, GET SSE idle rule, 100-cap eviction & 404", () => {
  async function startStatefulServer() {
    const dir = await makeTempDir("gmcp-stateful-");
    const dataDir = path.join(dir, "data");
    const repoRoot = path.join(dir, "repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoRoot, { recursive: true });
    await writeFile(path.join(repoRoot, "hello.txt"), "hello\n");

    await writeFile(
      path.join(dataDir, "repos.json"),
      JSON.stringify({
        schemaVersion: 1,
        repos: [
          {
            id: "demo",
            name: "Demo",
            path: repoRoot,
            enabled: true,
            profile: "power",
            allowWrite: true,
            allowShell: true,
          },
        ],
      }),
    );
    await writeFile(
      path.join(dataDir, "config.json"),
      JSON.stringify({
        schemaVersion: 1,
        port: 8788,
        bindHost: "127.0.0.1",
        publicBaseUrl: "",
        adminLocalOnly: true,
        defaultProfile: "standard",
        mcpTransportMode: "stateful",
        localAuthMode: "loopback_open",
        limits: { statefulSessionIdleMinutes: 5 },
      }),
    );

    const { config } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    const tokens = new TokenStore(dataDir);
    await tokens.load();
    const oauth = new OAuthStore(dataDir);
    await oauth.load();
    const registry = new RepoRegistryStore(dataDir, tokens);
    await registry.load();

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: createMcpRoutes({
        config,
        registry,
        tokens,
        version: "0.1.0",
        serverName: "gmcp-test",
        getPublicBaseUrl: () => "",
      }),
    });
    servers.push(server);
    const repo = {
      repoId: "demo",
      root: repoRoot,
      profile: "power" as const,
      readOnly: false,
      allowWrite: true,
      allowShell: true,
    };
    return { base: server.url.toString().replace(/\/$/, ""), config, repo };
  }

  function initPayload() {
    return JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });
  }

  test("returns standard 404 for unknown or expired stateful session, and treats long-lived GET SSE as idle", async () => {
    const { base } = await startStatefulServer();
    const mcpUrl = `${base}/mcp/demo`;

    // 1. Unknown session ID -> standard 404
    const unknownRes = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": "non-existent-session-id",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(unknownRes.status).toBe(404);
    const unknownJson = (await unknownRes.json()) as { error?: { code?: number } };
    expect(unknownJson.error?.code).toBe(-32001);

    // 2. Initialize a real stateful session
    const initRes = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: initPayload(),
    });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();
    await initRes.text();

    // 3. Open a long-lived GET SSE stream on that session -> inFlight must remain 0 (counts as idle)
    const sseAc = new AbortController();
    const sseRes = await fetch(mcpUrl, {
      method: "GET",
      headers: {
        accept: "text/event-stream",
        "mcp-session-id": sessionId!,
      },
      signal: sseAc.signal,
    });
    expect(sseRes.status).toBe(200);
    const metaWhileSseOpen = _testGetSessionMeta(sessionId!);
    expect(metaWhileSseOpen?.inFlight).toBe(0);

    // Backdate lastSeenAt past the 5-minute idle timeout and sweep -> session expires even with GET SSE open
    _testSetSessionLastSeen(sessionId!, Date.now() - 10 * 60_000);
    const swept = await sweepIdleSessions();
    expect(swept).toBe(1);
    expect(_testGetSessionMeta(sessionId!)).toBeNull();
    sseAc.abort();

    // Subsequent request with the expired session ID returns standard 404
    const expiredRes = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId!,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    expect(expiredRes.status).toBe(404);
  });

  test("at 100-session cap evicts oldest idle session first, and returns 503 only when all 100 are in-flight", async () => {
    const { base } = await startStatefulServer();
    const mcpUrl = `${base}/mcp/demo`;
    const now = Date.now();

    // Register 100 dummy sessions: oldest idle is "idle-oldest", all others in-flight
    _testRegisterDummySession("idle-oldest", { lastSeenAt: now - 60_000, inFlight: 0 });
    for (let i = 1; i < MAX_STATEFUL_SESSIONS; i++) {
      _testRegisterDummySession(`busy-${i}`, { lastSeenAt: now - 10_000 + i, inFlight: 1 });
    }
    expect(getStatefulSessionCount()).toBe(MAX_STATEFUL_SESSIONS);

    // Initializing a new stateful session should evict "idle-oldest" and succeed
    const res1 = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: initPayload(),
    });
    expect(res1.status).toBe(200);
    const newSid = res1.headers.get("mcp-session-id");
    expect(newSid).toBeTruthy();
    expect(_testGetSessionMeta("idle-oldest")).toBeNull();
    expect(getStatefulSessionCount()).toBe(MAX_STATEFUL_SESSIONS);

    // Now mark the new session as in-flight too -> all 100 are busy -> next init must get 503
    _testSetSessionInFlight(newSid!, 1);
    const res503 = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: initPayload(),
    });
    expect(res503.status).toBe(503);
  });

  test("keeps inFlight > 0 while a stateful POST SSE tool call is streaming and resets it on completion", async () => {
    const { base } = await startStatefulServer();
    const mcpUrl = `${base}/mcp/demo`;

    const initRes = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: initPayload(),
    });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id")!;
    expect(sessionId).toBeTruthy();
    await initRes.text();

    // Start a real stateful POST SSE tool call that sleeps briefly so the stream stays open.
    const postRes = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "run_cmd",
          arguments: {
            cmd: [process.execPath, "-e", "await Bun.sleep(250); console.log('done')"],
            waitMs: 5000,
          },
        },
      }),
    });
    expect(postRes.status).toBe(200);
    expect(postRes.headers.get("content-type")?.toLowerCase()).toContain("text/event-stream");

    // While the POST SSE stream has not completed, inFlight must remain 1 and resist idle sweeping.
    expect(_testGetSessionMeta(sessionId)?.inFlight).toBe(1);
    _testSetSessionLastSeen(sessionId, Date.now() - 10 * 60_000);
    expect(await sweepIdleSessions()).toBe(0);
    expect(_testGetSessionMeta(sessionId)).not.toBeNull();

    // Drain the SSE response to completion -> inFlight must return to 0.
    const bodyText = await postRes.text();
    expect(bodyText).toContain("done");
    expect(_testGetSessionMeta(sessionId)?.inFlight).toBe(0);

    // Once idle, sweeping expires the session cleanly.
    _testSetSessionLastSeen(sessionId, Date.now() - 10 * 60_000);
    expect(await sweepIdleSessions()).toBe(1);
    expect(_testGetSessionMeta(sessionId)).toBeNull();
  });

  test("concurrent stateful initialize requests cannot overshoot MAX_STATEFUL_SESSIONS", async () => {
    const { base, config, repo } = await startStatefulServer();
    const mcpUrl = `${base}/mcp/demo`;
    const now = Date.now();

    // Fill 99 busy slots so exactly 1 slot remains free.
    for (let i = 0; i < MAX_STATEFUL_SESSIONS - 1; i++) {
      _testRegisterDummySession(`busy-${i}`, { lastSeenAt: now, inFlight: 1 });
    }
    expect(getStatefulSessionCount()).toBe(MAX_STATEFUL_SESSIONS - 1);

    // Fire 5 initialize requests in the exact same turn so all 5 race before any await resolves.
    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        handleMcpRequest({
          config,
          repo,
          request: new Request(mcpUrl, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: initPayload(),
          }),
          serverName: "gmcp-test",
          serverVersion: "0.1.0",
          requestId: `concurrent-init-${i}`,
        }),
      ),
    );
    const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
    expect(statuses.filter((s) => s === 200).length).toBe(1);
    expect(statuses.filter((s) => s === 503).length).toBe(4);
    expect(getStatefulSessionCount()).toBe(MAX_STATEFUL_SESSIONS);

    // Drain the admitted initialize SSE response so its inFlight drops back to 0.
    const admitted = responses.find((r) => r.status === 200)!;
    const admittedSid = admitted.headers.get("mcp-session-id")!;
    await admitted.text();
    expect(_testGetSessionMeta(admittedSid)?.inFlight).toBe(0);
  });
});
