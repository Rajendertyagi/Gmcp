import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAdminV2Routes, type AdminV2Deps } from "../src/http/routes-admin-v2.ts";
import { mergeRouteMaps, type BunServer, type RouteMethodMap } from "../src/http/admin-v2-shared.ts";
import { startGmcpServer, type GmcpServerHandle } from "../src/server.ts";
import { BackupRestoreError } from "../src/store/backup.ts";

const EXPECTED_ROUTE_INVENTORY: Array<[string, string[]]> = [
  ["/api/admin/activity", ["GET"]],
  ["/api/admin/autostart", ["GET", "POST"]],
  ["/api/admin/doctor", ["GET"]],
  ["/api/admin/events", ["GET"]],
  ["/api/admin/events/detail", ["GET"]],
  ["/api/admin/events/page", ["GET"]],
  ["/api/admin/events/snapshot", ["GET"]],
  ["/api/admin/export", ["GET"]],
  ["/api/admin/fs/browse", ["GET"]],
  ["/api/admin/fs/pick-native", ["POST"]],
  ["/api/admin/git/approvals", ["GET"]],
  ["/api/admin/git/approvals/:id/approve", ["POST"]],
  ["/api/admin/git/approvals/:id/reject", ["POST"]],
  ["/api/admin/git/policy", ["GET", "POST"]],
  ["/api/admin/memory", ["GET", "POST"]],
  ["/api/admin/memory/:id", ["DELETE", "GET", "PATCH"]],
  ["/api/admin/memory/purge", ["DELETE", "GET", "PATCH", "POST", "PUT"]],
  ["/api/admin/monitor/fetch-all", ["POST"]],
  ["/api/admin/monitor/fleet", ["GET"]],
  ["/api/admin/monitor/telemetry", ["GET"]],
  ["/api/admin/pin/pairing-code", ["POST"]],
  ["/api/admin/repos/:repoId/cmd/kill", ["POST"]],
  ["/api/admin/repos/:repoId/events", ["GET"]],
  ["/api/admin/repos/:repoId/file", ["GET", "POST"]],
  ["/api/admin/repos/:repoId/files", ["GET"]],
  ["/api/admin/repos/:repoId/files/manage", ["POST"]],
  ["/api/admin/repos/:repoId/git/abort", ["POST"]],
  ["/api/admin/repos/:repoId/git/branch", ["POST"]],
  ["/api/admin/repos/:repoId/git/branches", ["GET"]],
  ["/api/admin/repos/:repoId/git/changes", ["GET"]],
  ["/api/admin/repos/:repoId/git/checkout", ["POST"]],
  ["/api/admin/repos/:repoId/git/commit", ["GET"]],
  ["/api/admin/repos/:repoId/git/commit-action", ["POST"]],
  ["/api/admin/repos/:repoId/git/compare", ["GET"]],
  ["/api/admin/repos/:repoId/git/diff", ["GET"]],
  ["/api/admin/repos/:repoId/git/diff-files", ["GET"]],
  ["/api/admin/repos/:repoId/git/discard", ["POST"]],
  ["/api/admin/repos/:repoId/git/fetch", ["POST"]],
  ["/api/admin/repos/:repoId/git/log", ["GET"]],
  ["/api/admin/repos/:repoId/git/merge", ["POST"]],
  ["/api/admin/repos/:repoId/git/policy", ["GET", "POST"]],
  ["/api/admin/repos/:repoId/git/pull", ["POST"]],
  ["/api/admin/repos/:repoId/git/push", ["POST"]],
  ["/api/admin/repos/:repoId/git/range-diff", ["GET"]],
  ["/api/admin/repos/:repoId/git/stage", ["POST"]],
  ["/api/admin/repos/:repoId/git/stash", ["POST"]],
  ["/api/admin/repos/:repoId/git/stashes", ["GET"]],
  ["/api/admin/repos/:repoId/git/status", ["GET"]],
  ["/api/admin/repos/:repoId/git/unstage", ["POST"]],
  ["/api/admin/repos/:repoId/git/worktree", ["POST"]],
  ["/api/admin/repos/:repoId/git/worktrees", ["GET"]],
  ["/api/admin/repos/:repoId/goals", ["GET", "POST"]],
  ["/api/admin/repos/:repoId/memory", ["GET", "POST"]],
  ["/api/admin/repos/:repoId/memory/:id", ["DELETE", "GET", "PATCH"]],
  ["/api/admin/repos/:repoId/memory/purge", ["DELETE", "GET", "PATCH", "POST", "PUT"]],
  ["/api/admin/repos/:repoId/panel/clear", ["POST"]],
  ["/api/admin/repos/:repoId/panel/raw", ["GET"]],
  ["/api/admin/repos/:repoId/panel/set", ["POST"]],
  ["/api/admin/repos/:repoId/pause-writes", ["POST"]],
  ["/api/admin/repos/:repoId/snapshots/:id/revert", ["POST"]],
  ["/api/admin/repos/:repoId/steer", ["GET", "POST"]],
  ["/api/admin/repos/:repoId/test", ["POST"]],
  ["/api/admin/repos/:repoId/tools", ["GET"]],
  ["/api/admin/server/restart", ["POST"]],
  ["/api/admin/server/stop", ["POST"]],
  ["/api/admin/storage/backups/create", ["POST"]],
  ["/api/admin/storage/reset", ["POST"]],
  ["/api/admin/storage/restore", ["POST"]],
  ["/api/admin/storage/status", ["GET"]],
  ["/api/admin/storage/vacuum", ["POST"]],
  ["/api/admin/theme", ["DELETE", "GET", "POST"]],
  ["/api/admin/tools", ["GET"]],
  ["/api/admin/tools/toggle", ["POST"]],
  ["/api/admin/tunnel/tailscale/start", ["POST"]],
  ["/api/admin/tunnel/tailscale/status", ["GET"]],
  ["/api/admin/tunnel/tailscale/stop", ["POST"]],
];

const EXPECTED_UNGATED_ADMIN_V2_PATHS = [
  "/api/admin/storage/status",
  "/api/admin/storage/backups/create",
  "/api/admin/storage/restore",
  "/api/admin/storage/reset",
  "/api/admin/storage/vacuum",
  "/api/admin/events",
  "/api/admin/repos/:repoId/events",
  "/api/admin/server/restart",
  "/api/admin/server/stop",
] as const;

const SCHEME = "http";
const mockServer: BunServer = { timeout: () => {} };

function makeMinimalDeps(overrides: Partial<AdminV2Deps> = {}): AdminV2Deps {
  return {
    config: {
      port: 8788,
      bindHost: "127.0.0.1",
      publicBaseUrl: "",
      mcpTransportMode: "stateless",
      autoStartTailscaleFunnel: false,
      tailscaleHttpsPort: 443,
      openBrowserOnStart: false,
      allowEditsWithoutBackup: false,
      limits: {
        maxFileReadBytes: 524_288,
        maxFileWriteBytes: 524_288,
        maxSearchResults: 100,
        maxCmdOutputBytes: 65_536,
        maxLogTailBytes: 524_288,
        cmdTimeoutMs: 30_000,
      },
    } as unknown as AdminV2Deps["config"],
    repos: {
      get: async () => [],
      getById: async () => undefined,
      listRuntime: async () => [],
      setPausedWrites: async () => ({ found: false }),
    } as unknown as AdminV2Deps["repos"],
    tokens: {
      getAdminToken: async () => "primary-admin-token",
      validateAdminToken: async (token: string | null) => token === "primary-admin-token",
      listSummaries: async () => [],
    } as unknown as AdminV2Deps["tokens"],
    audit: {
      query: async () => [],
      dailyCounts: async () => ({ days: [], earliestTs: null, coverageDays: 0, hasFullCoverage: true }),
      append: async () => {},
    } as unknown as AdminV2Deps["audit"],
    events: {
      getGlobalRecentTools: () => [],
      getGlobalSnapshot: () => ({ active: [], tools: [], outputs: [], diffs: [] }),
      getRepoSummarySnapshot: () => ({ active: [], tools: [], outputs: [], diffs: [], panel: null }),
      subscribeAll: () => () => {},
      subscribeSummary: () => () => {},
      getOutputById: () => undefined,
      getDiffById: () => undefined,
      getPage: () => ({ items: [], hasMore: false }),
      recordDiff: () => {},
      setPanelState: () => {},
      notifyGoalsChanged: () => {},
      notifySteerChanged: () => {},
      notifyMemoryChanged: () => {},
    } as unknown as AdminV2Deps["events"],
    snapshots: {} as AdminV2Deps["snapshots"],
    version: "0.1.0-test",
    serverName: "gmcp-test",
    instanceId: "inst-test",
    dataDir: os.tmpdir(),
    getPublicBaseUrl: () => "",
    ...overrides,
  };
}

function makeAdminReq(
  routePath: string,
  method: "GET" | "POST" | "DELETE" = "GET",
  token = "primary-admin-token",
  body?: unknown,
  params?: Record<string, string>,
): Request {
  const req = new Request(`${SCHEME}://127.0.0.1:8788${routePath}`, {
    method,
    headers: {
      host: "127.0.0.1:8788",
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }) as Request & { params?: Record<string, string> };
  if (params) req.params = params;
  return req;
}

describe("WP7-A route parity, merge guard, live getters & SSE restore", () => {
  const tempDirs: string[] = [];
  const servers: GmcpServerHandle[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      try {
        await s.stop();
      } catch {
        // ignore cleanup error
      }
    }
    for (const dir of tempDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  });

  test("preserves exact 76 composed route paths and 98 HTTP method handlers", () => {
    const routes = createAdminV2Routes(makeMinimalDeps());
    const actual: Array<[string, string[]]> = Object.entries(routes)
      .map(([routePath, entry]): [string, string[]] => [
        routePath,
        typeof entry === "function" ? ["ALL"] : Object.keys(entry).sort(),
      ])
      .sort((a, b) => a[0].localeCompare(b[0]));

    const handlerCount = actual.reduce((sum, [, methods]) => sum + methods.length, 0);
    expect(actual.length).toBe(76);
    expect(handlerCount).toBe(98);
    expect(actual).toEqual(EXPECTED_ROUTE_INVENTORY);

    // Verify exact parity with UNGATED_ADMIN_PATHS in src/server.ts (excluding /api/admin/config in routes-admin.ts)
    const serverSrc = readFileSync(path.join(import.meta.dir, "..", "src", "server.ts"), "utf8");
    const ungatedMatch = serverSrc.match(/const UNGATED_ADMIN_PATHS = new Set<string>\(\[([\s\S]*?)\]\);/);
    expect(ungatedMatch).not.toBeNull();
    const serverUngatedV2 = Array.from(ungatedMatch![1]!.matchAll(/"(\/api\/admin\/[^"]+)"/g))
      .map((m) => m[1]!)
      .filter((p) => p !== "/api/admin/config")
      .sort();
    expect(serverUngatedV2).toEqual([...EXPECTED_UNGATED_ADMIN_V2_PATHS].sort());

    for (const ungatedPath of serverUngatedV2) {
      expect(Object.prototype.hasOwnProperty.call(routes, ungatedPath)).toBe(true);
    }
  });

  test("mergeRouteMaps throws at startup on duplicate route registration", () => {
    const dummy = () => new Response("ok");
    expect(() =>
      mergeRouteMaps(
        { "/api/admin/dup": { GET: dummy } },
        { "/api/admin/dup": { POST: dummy } },
      ),
    ).toThrow("Duplicate admin route registration: /api/admin/dup");
  });

  test("guardWithRecoveryFallback parity on the 5 recovery routes vs standard guard routes", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "gmcp-wp7-auth-"));
    tempDirs.push(tempDir);

    const fallbackToken = "recovery-fallback-token";
    const failingTokens = {
      getAdminToken: async () => {
        throw new BackupRestoreError("MAINTENANCE_ACTIVE", "Maintenance active");
      },
      validateAdminToken: async () => {
        throw new BackupRestoreError("MAINTENANCE_ACTIVE", "Maintenance active");
      },
      listSummaries: async () => [],
    } as unknown as AdminV2Deps["tokens"];

    const routes = createAdminV2Routes(
      makeMinimalDeps({
        dataDir: tempDir,
        tokens: failingTokens,
        getFallbackAdminToken: () => fallbackToken,
        requestShutdown: () => {},
      }),
    );

    const callHandler = async (
      routePath: string,
      method: "GET" | "POST",
      body?: unknown,
    ): Promise<Response> => {
      const entry = routes[routePath] as RouteMethodMap;
      const handler = entry[method];
      if (!handler) throw new Error(`Missing handler ${method} ${routePath}`);
      return handler(makeAdminReq(routePath, method, fallbackToken, body), mockServer);
    };

    // 5 recovery-fallback handlers accept fallback token even when primary DB token store throws
    const statusRes = await callHandler("/api/admin/storage/status", "GET");
    expect(statusRes.status).toBe(200);

    // Without maintenance controller, restore & reset return 501 (proving auth passed)
    const restoreRes = await callHandler("/api/admin/storage/restore", "POST", {});
    expect(restoreRes.status).toBe(501);

    const resetRes = await callHandler("/api/admin/storage/reset", "POST", {});
    expect(resetRes.status).toBe(501);

    // Restart & stop pass auth and return 200 (second call hits shared lifecycleActionInProgress latch)
    const restartRes = await callHandler("/api/admin/server/restart", "POST");
    expect(restartRes.status).toBe(200);
    const stopRes = await callHandler("/api/admin/server/stop", "POST");
    expect(stopRes.status).toBe(200);
    const stopJson = (await stopRes.json()) as { alreadyInProgress?: boolean };
    expect(stopJson.alreadyInProgress).toBe(true);

    // Standard guard routes reject with 503 when primary token store throws (do NOT use fallback token)
    for (const [p, m] of [
      ["/api/admin/theme", "GET"],
      ["/api/admin/activity", "GET"],
      ["/api/admin/storage/vacuum", "POST"],
      ["/api/admin/storage/backups/create", "POST"],
    ] as const) {
      const res = await callHandler(p, m);
      expect(res.status).toBe(503);
    }
  });

  test("preserves live property getters across domain and git modules after store swap", async () => {
    const configStoreUpdates: string[] = [];

    const makeThemeStore = (tag: string) =>
      ({
        load: async () => ({ light: { "--primary": tag }, dark: {}, updatedAt: tag }),
        replace: async () => {},
      }) as unknown as NonNullable<AdminV2Deps["theme"]>;

    const makeGoalsStore = (title: string) =>
      ({
        list: async () => ({ goals: [{ id: "g1", title }], total: 1, truncated: false }),
      }) as unknown as NonNullable<AdminV2Deps["goals"]>;

    const makeSteerStore = (noteText: string) =>
      ({
        list: async () => ({
          notes: [{ id: "s1", text: noteText, status: "pending", createdAt: new Date().toISOString() }],
          pendingCount: 1,
          shownCount: 0,
          unackedCount: 1,
          ackedCount: 0,
        }),
      }) as unknown as NonNullable<AdminV2Deps["steer"]>;

    const makeMemoryStore = (title: string, gen: string) =>
      ({
        getRepoGeneration: (id: string) => (id === "demo" ? gen : null),
        list: () => ({
          items: [
            {
              id: `mem-${gen}`,
              scopeKey: "repo:demo",
              repoId: "demo",
              layer: "semantic",
              kind: "note",
              title,
              content: `Body for ${title}`,
              tags: [],
              entity: null,
              sourceRef: null,
              importance: 50,
              confidence: 80,
              createdMs: 1,
              updatedMs: 1,
              eventMs: null,
              expiresMs: null,
              status: "active",
              supersedesId: null,
              contentHash: "0".repeat(64),
              byteSize: 16,
            },
          ],
          total: 1,
        }),
      }) as unknown as NonNullable<AdminV2Deps["memory"]>;

    const makeAuditStore = (tag: string) =>
      ({
        query: async () => [{ id: tag, ts: new Date().toISOString(), action: tag }],
        dailyCounts: async () => ({ days: [], earliestTs: null, coverageDays: 0, hasFullCoverage: true }),
        append: async () => {},
      }) as unknown as AdminV2Deps["audit"];

    const makeEventsStore = (tag: string) =>
      ({
        ...makeMinimalDeps().events,
        getGlobalSnapshot: () => ({ active: [], tools: [{ id: tag }], outputs: [], diffs: [] }),
      }) as unknown as AdminV2Deps["events"];

    const makeTokensStore = (expected: string) =>
      ({
        getAdminToken: async () => expected,
        validateAdminToken: async (t: string | null) => t === expected,
        listSummaries: async () => [],
      }) as unknown as AdminV2Deps["tokens"];

    const makeReposStore = (branchOverride: string) => {
      const entry = {
        id: "demo",
        name: "Demo",
        path: os.tmpdir(),
        enabled: true,
        profile: "full",
        allowWrite: true,
        allowShell: true,
        allowGit: true,
        gitPolicyOverride: { protectedBranches: [branchOverride] },
      };
      return {
        ...makeMinimalDeps().repos,
        load: async () => ({ version: 1, repos: [entry] }),
        get: async () => [entry],
        getById: async (id: string) => (id === "demo" ? entry : undefined),
        listRuntime: async () => [entry],
      } as unknown as AdminV2Deps["repos"];
    };

    const makeConfigStore = (tag: string) =>
      ({
        update: async (fn: (c: AdminV2Deps["config"]) => AdminV2Deps["config"]) => {
          configStoreUpdates.push(tag);
          return fn(stores.config);
        },
      }) as unknown as NonNullable<AdminV2Deps["configStore"]>;

    const base = makeMinimalDeps();
    const stores = {
      theme: makeThemeStore("v1"),
      goals: makeGoalsStore("Goal V1"),
      steer: makeSteerStore("Steer V1"),
      memory: makeMemoryStore("Mem V1", "gen-v1"),
      audit: makeAuditStore("audit-v1"),
      events: makeEventsStore("ev-v1"),
      tokens: makeTokensStore("token-v1"),
      repos: makeReposStore("Demo V1"),
      config: { ...base.config, gitPolicy: { protectedBranches: ["main-v1"] } } as unknown as AdminV2Deps["config"],
      configStore: makeConfigStore("cfg-v1"),
    };

    const deps: AdminV2Deps = {
      ...base,
      get theme() {
        return stores.theme;
      },
      get goals() {
        return stores.goals;
      },
      get steer() {
        return stores.steer;
      },
      get memory() {
        return stores.memory;
      },
      get audit() {
        return stores.audit;
      },
      get events() {
        return stores.events;
      },
      get tokens() {
        return stores.tokens;
      },
      get repos() {
        return stores.repos;
      },
      get config() {
        return stores.config;
      },
      get configStore() {
        return stores.configStore;
      },
    };

    const routes = createAdminV2Routes(deps);

    const getJson = async (routePath: string, token: string, params?: Record<string, string>) => {
      const entry = routes[routePath] as RouteMethodMap;
      const res = await entry.GET!(makeAdminReq(routePath, "GET", token, undefined, params), mockServer);
      expect(res.status).toBe(200);
      return (await res.json()) as Record<string, unknown>;
    };

    // Before swap: v1 stores across domain and git routes
    const theme1 = await getJson("/api/admin/theme", "token-v1");
    expect((theme1.light as Record<string, string>)["--primary"]).toBe("v1");
    const goals1 = await getJson("/api/admin/repos/:repoId/goals", "token-v1", { repoId: "demo" });
    expect((goals1.goals as Array<{ title: string }>)[0]?.title).toBe("Goal V1");
    const steer1 = await getJson("/api/admin/repos/:repoId/steer", "token-v1", { repoId: "demo" });
    expect((steer1.notes as Array<{ text: string }>)[0]?.text).toBe("Steer V1");
    const mem1 = await getJson("/api/admin/repos/:repoId/memory", "token-v1", { repoId: "demo" });
    expect((mem1.items as Array<{ title: string }>)[0]?.title).toBe("Mem V1");
    expect(mem1.memoryGeneration).toBe("gen-v1");
    const act1 = await getJson("/api/admin/activity", "token-v1");
    expect((act1.items as Array<{ id: string }>)[0]?.id).toBe("audit-v1");
    const snap1 = await getJson("/api/admin/events/snapshot", "token-v1");
    expect((snap1.tools as Array<{ id: string }>)[0]?.id).toBe("ev-v1");
    const repoPol1 = await getJson("/api/admin/repos/:repoId/git/policy", "token-v1", { repoId: "demo" });
    expect((repoPol1.override as { protectedBranches: string[] }).protectedBranches).toContain("Demo V1");
    const gitPol1 = await getJson("/api/admin/git/policy", "token-v1");
    expect((gitPol1.policy as { protectedBranches: string[] }).protectedBranches).toContain("main-v1");

    // Simulate SQLite restore swapping all live store instances
    stores.theme = makeThemeStore("v2");
    stores.goals = makeGoalsStore("Goal V2");
    stores.steer = makeSteerStore("Steer V2");
    stores.memory = makeMemoryStore("Mem V2", "gen-v2");
    stores.audit = makeAuditStore("audit-v2");
    stores.events = makeEventsStore("ev-v2");
    stores.tokens = makeTokensStore("token-v2");
    stores.repos = makeReposStore("Demo V2");
    stores.config = { ...base.config, gitPolicy: { protectedBranches: ["main-v2"] } } as unknown as AdminV2Deps["config"];
    stores.configStore = makeConfigStore("cfg-v2");

    // Old token must fail; new token must hit swapped v2 stores everywhere
    const oldTokenRes = await (routes["/api/admin/theme"] as RouteMethodMap).GET!(
      makeAdminReq("/api/admin/theme", "GET", "token-v1"),
      mockServer,
    );
    expect(oldTokenRes.status).toBe(401);

    const theme2 = await getJson("/api/admin/theme", "token-v2");
    expect((theme2.light as Record<string, string>)["--primary"]).toBe("v2");
    const goals2 = await getJson("/api/admin/repos/:repoId/goals", "token-v2", { repoId: "demo" });
    expect((goals2.goals as Array<{ title: string }>)[0]?.title).toBe("Goal V2");
    const steer2 = await getJson("/api/admin/repos/:repoId/steer", "token-v2", { repoId: "demo" });
    expect((steer2.notes as Array<{ text: string }>)[0]?.text).toBe("Steer V2");
    const mem2 = await getJson("/api/admin/repos/:repoId/memory", "token-v2", { repoId: "demo" });
    expect((mem2.items as Array<{ title: string }>)[0]?.title).toBe("Mem V2");
    expect(mem2.memoryGeneration).toBe("gen-v2");
    const act2 = await getJson("/api/admin/activity", "token-v2");
    expect((act2.items as Array<{ id: string }>)[0]?.id).toBe("audit-v2");
    const snap2 = await getJson("/api/admin/events/snapshot", "token-v2");
    expect((snap2.tools as Array<{ id: string }>)[0]?.id).toBe("ev-v2");
    const repoPol2 = await getJson("/api/admin/repos/:repoId/git/policy", "token-v2", { repoId: "demo" });
    expect((repoPol2.override as { protectedBranches: string[] }).protectedBranches).toContain("Demo V2");
    const gitPol2 = await getJson("/api/admin/git/policy", "token-v2");
    expect((gitPol2.policy as { protectedBranches: string[] }).protectedBranches).toContain("main-v2");

    // Verify live configStore getter on WP7-A domain module AND composed git action routes hit swapped cfg-v2 store
    const toggleRes = await (routes["/api/admin/tools/toggle"] as RouteMethodMap).POST!(
      makeAdminReq("/api/admin/tools/toggle", "POST", "token-v2", { tool: "read_file", enabled: true }),
      mockServer,
    );
    expect(toggleRes.status).toBe(200);
    const savePolRes = await (routes["/api/admin/git/policy"] as RouteMethodMap).POST!(
      makeAdminReq("/api/admin/git/policy", "POST", "token-v2", { protectedBranches: ["main-v2", "release/*"] }),
      mockServer,
    );
    expect(savePolRes.status).toBe(200);
    expect(configStoreUpdates).toEqual(["cfg-v2", "cfg-v2"]);
  });

  test("closes SSE streams during SQLite restore drain and allows clean reconnection post-restore", async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), "gmcp-wp7-sse-restore-"));
    tempDirs.push(dataDir);

    const running = await startGmcpServer({
      dataDir,
      portOverride: 0,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      disableBackgroundServices: true,
    });
    expect(running).not.toBeNull();
    if (!running || !running.runtime) throw new Error("Expected running GMcp server with runtime");
    servers.push(running);

    const baseUrl = `${SCHEME}://127.0.0.1:${running.port}`;
    const adminToken = await running.runtime.stores.tokens.getAdminToken();
    const authHeaders = { authorization: `Bearer ${adminToken}` };

    // 1. Create a verified manual SQLite backup
    const backupRes = await fetch(`${baseUrl}/api/admin/storage/backups/create`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(backupRes.status).toBe(200);
    const backupBody = (await backupRes.json()) as { ok: boolean; backup: { generationId: string } };
    expect(backupBody.ok).toBe(true);
    const generationId = backupBody.backup.generationId;

    // 2. Open an authenticated SSE stream and read initial snapshot chunk
    const ac1 = new AbortController();
    const sse1 = await fetch(`${baseUrl}/api/admin/events`, {
      headers: authHeaders,
      signal: ac1.signal,
    });
    expect(sse1.status).toBe(200);
    expect(sse1.headers.get("content-type")).toContain("text/event-stream");
    const reader1 = sse1.body!.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader1.read();
    expect(firstChunk.done).toBe(false);
    expect(decoder.decode(firstChunk.value)).toContain('"type":"snapshot"');

    // Start awaiting stream EOF in background (drain must close it)
    const waitForSseClose = (async () => {
      while (true) {
        const next = await reader1.read();
        if (next.done) return true;
      }
    })();

    // 3. Trigger SQLite restore (keep tokens so we can reconnect cleanly)
    const restoreRes = await fetch(`${baseUrl}/api/admin/storage/restore`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "backup",
        generationId,
        revokeTokens: false,
        confirm: "RESTORE",
      }),
    });
    expect(restoreRes.status).toBe(200);
    const restoreBody = (await restoreRes.json()) as { ok: boolean };
    expect(restoreBody.ok).toBe(true);

    // 4. Confirm pre-restore SSE stream was cleanly closed by restore drain
    const closedByDrain = await Promise.race([
      waitForSseClose,
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3_000)),
    ]);
    ac1.abort();
    expect(closedByDrain).toBe(true);

    // 5. Reconnect SSE cleanly post-restore and verify snapshot arrives from the reopened store
    const ac2 = new AbortController();
    const sse2 = await fetch(`${baseUrl}/api/admin/events`, {
      headers: authHeaders,
      signal: ac2.signal,
    });
    expect(sse2.status).toBe(200);
    const reader2 = sse2.body!.getReader();
    const reconnectChunk = await reader2.read();
    expect(reconnectChunk.done).toBe(false);
    expect(decoder.decode(reconnectChunk.value)).toContain('"type":"snapshot"');
    ac2.abort();
    await reader2.cancel().catch(() => {});
  });

  test("Bun 1.5.0 route specificity: GET /api/admin/memory/purge returns 405 and never resolves as id=purge", async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), "gmcp-wp7-purge-spec-"));
    tempDirs.push(dataDir);

    const running = await startGmcpServer({
      dataDir,
      portOverride: 0,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      disableBackgroundServices: true,
    });
    expect(running).not.toBeNull();
    if (!running || !running.runtime) throw new Error("Expected running GMcp server with runtime");
    servers.push(running);

    const baseUrl = `${SCHEME}://127.0.0.1:${running.port}`;
    const adminToken = await running.runtime.stores.tokens.getAdminToken();
    const authHeaders = { authorization: `Bearer ${adminToken}` };

    const globalGet = await fetch(`${baseUrl}/api/admin/memory/purge`, { headers: authHeaders });
    expect(globalGet.status).toBe(405);
    expect(globalGet.headers.get("allow")).toBe("POST");
    const globalBody = (await globalGet.json()) as { code?: string };
    expect(globalBody.code).toBe("METHOD_NOT_ALLOWED");

    const repoGet = await fetch(`${baseUrl}/api/admin/repos/demo/memory/purge`, { headers: authHeaders });
    expect(repoGet.status).toBe(405);
    expect(repoGet.headers.get("allow")).toBe("POST");
    const repoBody = (await repoGet.json()) as { code?: string };
    expect(repoBody.code).toBe("METHOD_NOT_ALLOWED");
  });
});
