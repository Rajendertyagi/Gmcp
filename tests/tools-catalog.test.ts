import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { AuditLog } from "../src/security/audit.ts";
import { createAdminRoutes } from "../src/http/routes-admin.ts";
import { createAdminV2Routes } from "../src/http/routes-admin-v2.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { RepoEventBus } from "../src/mcp/events.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-tools-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.stop(true);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("MCP tools catalog API", () => {
  test("GET /api/admin/tools and /api/admin/repos/:repoId/tools return live schema and gating reasons", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });

    const { config, store: configStore } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    const tokens = new TokenStore(dataDir);
    await tokens.load();
    const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
    const events = new RepoEventBus();
    const snapshots = new SnapshotStore(dataDir);
    const repos = new RepoRegistryStore(dataDir, tokens);
    await repos.load();
    await repos.upsertRepo({
      id: "std",
      name: "Standard",
      path: repoDir,
      enabled: true,
      profile: "standard",
      allowWrite: true,
      allowShell: false,
    });
    await repos.upsertRepo({
      id: "pwr",
      name: "Power",
      path: repoDir,
      enabled: true,
      profile: "power",
      allowWrite: true,
      allowShell: true,
    });

    const instanceId = Bun.randomUUIDv7();
    const getPublicBaseUrl = () => config.publicBaseUrl;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createAdminRoutes({ config, configStore, tokens, repos, audit, version: "test", instanceId, dataDir, getPublicBaseUrl }),
        ...createAdminV2Routes({ config, configStore, repos, tokens, audit, events, snapshots, version: "test", serverName: "gmcp-test", instanceId, dataDir, getPublicBaseUrl }),
      },
      fetch() {
        return Response.json({ ok: false, error: "Not found" }, { status: 404 });
      },
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");
    const adminToken = await tokens.getAdminToken();
    const auth = { authorization: `Bearer ${adminToken}` };

    // Global catalog requires admin auth
    expect((await fetch(`${base}/api/admin/tools`)).status).toBe(401);

    const gRes = await fetch(`${base}/api/admin/tools`, { headers: auth });
    expect(gRes.status).toBe(200);
    const global = (await gRes.json()) as {
      ok: boolean;
      totalCount: number;
      tools: Array<{ name: string; description: string; group: string; availableOnRo: boolean; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown>; enabledRepos: Array<{ id: string }> }>;
      repos: Array<{ id: string; activeCount: number; roCount: number; totalCount: number }>;
    };
    expect(global.ok).toBe(true);
    expect(global.totalCount).toBe(31);
    expect(global.tools.find((t) => t.name === "fs_manage_write")).toBeUndefined();
    for (const tool of global.tools) {
      expect(tool.annotations).toBeObject();
      expect(typeof tool.annotations?.readOnlyHint).toBe("boolean");
      expect(typeof tool.annotations?.destructiveHint).toBe("boolean");
      expect(typeof tool.annotations?.idempotentHint).toBe("boolean");
      expect(typeof tool.annotations?.openWorldHint).toBe("boolean");
      if (
        tool.availableOnRo &&
        tool.name !== "check_notes" &&
        tool.name !== "checkpoint_undo" &&
        tool.name !== "harvest_clipboard_image" &&
        tool.name !== "capture_screenshot" &&
        tool.name !== "window_screenshot" &&
        tool.name !== "preview_grid"
      ) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
      }
    }
    const runCmd = global.tools.find((t) => t.name === "run_cmd");
    expect(runCmd?.group).toBe("Shell");
    expect(runCmd?.availableOnRo).toBe(false);
    expect(runCmd?.annotations?.openWorldHint).toBe(true);
    expect(runCmd?.description.length).toBeGreaterThan(10);
    expect(runCmd?.enabledRepos.map((r) => r.id)).toEqual(["pwr"]);

    const stdSum = global.repos.find((r) => r.id === "std");
    const pwrSum = global.repos.find((r) => r.id === "pwr");
    expect(stdSum?.activeCount).toBe(28);
    expect(stdSum?.roCount).toBe(18);
    expect(pwrSum?.activeCount).toBe(31);

    // Per-repo catalog shows exact gating reason for run_cmd on standard repo
    const rRes = await fetch(`${base}/api/admin/repos/std/tools`, { headers: auth });
    expect(rRes.status).toBe(200);
    const stdDetail = (await rRes.json()) as {
      activeCount: number;
      totalCount: number;
      tools: Array<{ name: string; enabled: boolean; reason?: string }>;
    };
    expect(stdDetail.activeCount).toBe(28);
    expect(stdDetail.totalCount).toBe(31);
    const stdRunCmd = stdDetail.tools.find((t) => t.name === "run_cmd");
    expect(stdRunCmd?.enabled).toBe(false);
    expect(stdRunCmd?.reason).toContain("allowShell");

    // Pausing writes clamps write & shell tools with paused reason
    await repos.setPausedWrites("pwr", true);
    const pRes = await fetch(`${base}/api/admin/repos/pwr/tools`, { headers: auth });
    const pwrPaused = (await pRes.json()) as {
      activeCount: number;
      pausedWrites: boolean;
      tools: Array<{ name: string; enabled: boolean; reason?: string }>;
    };
    expect(pwrPaused.pausedWrites).toBe(true);
    expect(pwrPaused.activeCount).toBe(18);
    expect(pwrPaused.tools.find((t) => t.name === "fs_edit_file")?.reason).toContain("paused");
  });

  test("POST /api/admin/tools/toggle hides/restores tools without restart, protects list_repos, closes stateful sessions, and logs MCP protocol version", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });

    const { config, store: configStore } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    const tokens = new TokenStore(dataDir);
    await tokens.load();
    const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
    const events = new RepoEventBus();
    const snapshots = new SnapshotStore(dataDir);
    const repos = new RepoRegistryStore(dataDir, tokens);
    await repos.load();
    await repos.upsertRepo({
      id: "demo",
      name: "Demo",
      path: repoDir,
      enabled: true,
      profile: "standard",
      allowWrite: true,
      allowShell: false,
    });

    const instanceId = Bun.randomUUIDv7();
    const getPublicBaseUrl = () => config.publicBaseUrl;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createAdminRoutes({ config, configStore, tokens, repos, audit, version: "test", instanceId, dataDir, getPublicBaseUrl }),
        ...createAdminV2Routes({ config, configStore, repos, tokens, audit, events, snapshots, version: "test", serverName: "gmcp-test", instanceId, dataDir, getPublicBaseUrl }),
        ...createMcpRoutes({ config, registry: repos, tokens, version: "test", serverName: "gmcp-test", getPublicBaseUrl, audit, events, snapshots }),
      },
      fetch() {
        return Response.json({ ok: false, error: "Not found" }, { status: 404 });
      },
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");
    const adminToken = await tokens.getAdminToken();
    const auth = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    // Unauthenticated toggle is rejected
    expect(
      (
        await fetch(`${base}/api/admin/tools/toggle`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ tool: "repo_info", enabled: false }),
        })
      ).status,
    ).toBe(401);

    // list_repos cannot be disabled
    const lockRes = await fetch(`${base}/api/admin/tools/toggle`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ tool: "list_repos", enabled: false }),
    });
    expect(lockRes.status).toBe(400);

    const mcpPost = async (urlPath: string, body: Record<string, unknown>, extraHeaders?: Record<string, string>) => {
      const res = await fetch(`${base}${urlPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(extraHeaders ?? {}),
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let json: Record<string, unknown> | null = null;
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        for (const line of text.split(/\r?\n/)) {
          if (line.startsWith("data:")) {
            try {
              json = JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
            } catch {
              // ignore
            }
          }
        }
      }
      return { res, json };
    };

    // Hide repo_info
    const hideRes = await fetch(`${base}/api/admin/tools/toggle`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ tool: "repo_info", enabled: false }),
    });
    expect(hideRes.status).toBe(200);
    const hideData = (await hideRes.json()) as { ok: boolean; disabledTools: string[] };
    expect(hideData.ok).toBe(true);
    expect(hideData.disabledTools).toEqual(["repo_info"]);

    // Persisted in config.json
    const persisted = await configStore.load();
    expect(persisted.disabledTools).toEqual(["repo_info"]);

    // Hidden tool stays visible in admin catalog with enabled: false
    const catRes = await fetch(`${base}/api/admin/tools`, { headers: { authorization: `Bearer ${adminToken}` } });
    const cat = (await catRes.json()) as {
      disabledTools: string[];
      tools: Array<{ name: string; enabled: boolean }>;
    };
    expect(cat.disabledTools).toEqual(["repo_info"]);
    expect(cat.tools.find((t) => t.name === "repo_info")?.enabled).toBe(false);

    // Universal /mcp stateless mode: repo_info is hidden from tools/list and list_repos stays on
    const listHidden = await mcpPost("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect(listHidden.res.status).toBe(200);
    const listedNamesHidden = ((listHidden.json?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
    expect(listedNamesHidden).toContain("list_repos");
    expect(listedNamesHidden).not.toContain("repo_info");

    // Calling hidden tool fails (with explicit repo argument)
    const callHidden = await mcpPost("/mcp", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "repo_info", arguments: { repo: "demo" } },
    });
    const callHiddenErr = (callHidden.json?.error as { message?: string } | undefined)?.message;
    const callHiddenIsError = (callHidden.json?.result as { isError?: boolean } | undefined)?.isError;
    expect(Boolean(callHiddenErr || callHiddenIsError)).toBe(true);

    // Stateful mode: open a session, verify toggle closes it
    config.mcpTransportMode = "stateful";
    const infoLogs: string[] = [];
    const origInfo = console.info;
    console.info = (...args: unknown[]) => {
      infoLogs.push(args.map(String).join(" "));
    };
    try {
      const initOut = await mcpPost("/mcp/demo", {
        jsonrpc: "2.0",
        id: 10,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      });
      expect(initOut.res.status).toBe(200);
      const sessionId = initOut.res.headers.get("mcp-session-id");
      expect(sessionId).toBeTruthy();

      // Header version & subscriptions/listen are logged even on 200/non-400
      await mcpPost(
        "/mcp",
        { jsonrpc: "2.0", id: 11, method: "subscriptions/listen", params: {} },
        { "MCP-Protocol-Version": "2025-11-25" },
      );

      expect(infoLogs.some((l) => l.includes("method=initialize") && l.includes("protocolVersion=2025-11-25"))).toBe(true);
      expect(infoLogs.some((l) => l.includes("method=subscriptions/listen") && l.includes("subscriptionsListen=true") && l.includes("protocolVersion=2025-11-25"))).toBe(true);

      // Turn repo_info back ON without restart -> closes stateful session
      const showRes = await fetch(`${base}/api/admin/tools/toggle`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ tool: "repo_info", enabled: true }),
      });
      expect(showRes.status).toBe(200);
      expect(((await showRes.json()) as { disabledTools: string[] }).disabledTools).toEqual([]);

      // Old stateful session is closed (404 Session not found)
      const afterToggle = await mcpPost(
        "/mcp/demo",
        { jsonrpc: "2.0", id: 12, method: "tools/list", params: {} },
        { "mcp-session-id": sessionId! },
      );
      expect(afterToggle.res.status).toBe(404);
    } finally {
      console.info = origInfo;
    }

    // repo_info is immediately back in tools/list and callable without restart
    config.mcpTransportMode = "stateless";
    const listRestored = await mcpPost("/mcp", { jsonrpc: "2.0", id: 20, method: "tools/list", params: {} });
    const listedNamesRestored = ((listRestored.json?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
    expect(listedNamesRestored).toContain("repo_info");

    const callRestored = await mcpPost("/mcp", {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "repo_info", arguments: { repo: "demo" } },
    });
    expect(callRestored.json?.error).toBeUndefined();
    expect((callRestored.json?.result as { isError?: boolean } | undefined)?.isError).not.toBe(true);

    // Quick concurrent toggles save one after another so none is lost.
    const toDisable = ["repo_info", "git_status", "git_diff", "search_files"];
    const toggleResponses = await Promise.all(
      toDisable.map((tool) =>
        fetch(`${base}/api/admin/tools/toggle`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ tool, enabled: false }),
        }),
      ),
    );
    for (const r of toggleResponses) {
      expect(r.status).toBe(200);
    }
    const afterBurst = await configStore.load();
    expect(afterBurst.disabledTools).toEqual([...toDisable].sort());
  });
});
