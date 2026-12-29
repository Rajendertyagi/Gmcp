import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { AppConfig } from "../src/types.ts";
import { JsonStore } from "../src/store/json-store.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { AuditLog } from "../src/security/audit.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { createAdminRoutes } from "../src/http/routes-admin.ts";
import { createAdminGitActionRoutes } from "../src/http/routes-git-actions.ts";
import { GitService } from "../src/git/service.ts";
import { GitApprovalQueue } from "../src/git/approvals.ts";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { createRepoMcpServer } from "../src/mcp/server-factory.ts";
import {
  _testGetSessionMeta,
  _testRegisterDummySession,
  closeAllSessions,
  getStatefulSessionCount,
  handleMcpRequest,
  invalidateRepoSessions,
  MAX_STATEFUL_SESSIONS,
} from "../src/mcp/transport.ts";

let cleanupDirs: string[] = [];
let activeServer: ReturnType<typeof Bun.serve> | null = null;

afterEach(async () => {
  await closeAllSessions();
  if (activeServer) {
    activeServer.stop(true);
    activeServer = null;
  }
  for (const dir of cleanupDirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  cleanupDirs = [];
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

async function parseMcpResponse(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  const ct = res.headers.get("content-type")?.toLowerCase() ?? "";
  if (ct.includes("text/event-stream")) {
    const dataLine = text
      .split(/\r?\n/)
      .find((line) => line.startsWith("data: "));
    if (!dataLine) throw new Error(`No SSE data line in response: ${text}`);
    return JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
  }
  return JSON.parse(text) as Record<string, unknown>;
}

function mcpHeaders(opts?: { token?: string; sessionId?: string; accept?: string; contentType?: string }) {
  return {
    "content-type": opts?.contentType ?? "application/json",
    accept: opts?.accept ?? "application/json, text/event-stream",
    ...(opts?.token ? { authorization: `Bearer ${opts.token}` } : {}),
    ...(opts?.sessionId ? { "mcp-session-id": opts.sessionId } : {}),
  };
}

async function setupServer(opts?: {
  mcpTransportMode?: "stateless" | "stateful";
  localAuthMode?: "loopback_open" | "require_token";
  maxJsonBodyBytes?: number;
}) {
  const dataDir = await makeTempDir("gmcp-wp1-data-");
  const r1 = await makeTempDir("gmcp-wp1-r1-");
  const r2 = await makeTempDir("gmcp-wp1-r2-");
  const r3 = await makeTempDir("gmcp-wp1-r3-");
  const rRo = await makeTempDir("gmcp-wp1-ro-");

  await writeFile(path.join(r1, "marker.txt"), "REPO_1_MARKER", "utf8");
  await writeFile(path.join(r2, "marker.txt"), "REPO_2_MARKER", "utf8");
  await writeFile(path.join(r3, "marker.txt"), "REPO_3_MARKER", "utf8");
  await writeFile(path.join(rRo, "marker.txt"), "REPO_RO_MARKER", "utf8");

  const config: AppConfig = {
    ...DEFAULT_CONFIG,
    port: 8788,
    activeRepoId: "repo-1",
    mcpTransportMode: opts?.mcpTransportMode ?? "stateless",
    localAuthMode: opts?.localAuthMode ?? "loopback_open",
    allowEditsWithoutBackup: true,
    limits: {
      ...DEFAULT_CONFIG.limits,
      ...(opts?.maxJsonBodyBytes ? { maxJsonBodyBytes: opts.maxJsonBodyBytes } : {}),
    },
  };
  const configStore = new JsonStore<AppConfig>(path.join(dataDir, "config.json"), config);
  await configStore.replace(config);

  const tokens = new TokenStore(dataDir);
  await tokens.load();
  const registry = new RepoRegistryStore(dataDir, tokens);
  await registry.load();
  await registry.upsertRepo({
    id: "repo-1",
    name: "Repo One",
    path: r1,
    enabled: true,
    profile: "power",
    allowWrite: true,
    allowShell: true,
  });
  await registry.upsertRepo({
    id: "repo-2",
    name: "Repo Two",
    path: r2,
    enabled: true,
    profile: "power",
    allowWrite: true,
    allowShell: true,
  });
  await registry.upsertRepo({
    id: "repo-3",
    name: "Repo Three",
    path: r3,
    enabled: true,
    profile: "power",
    allowWrite: true,
    allowShell: true,
  });
  await registry.upsertRepo({
    id: "repo-ro",
    name: "Repo ReadOnly",
    path: rRo,
    enabled: true,
    profile: "readonly",
    allowWrite: false,
    allowShell: false,
  });
  await registry.upsertRepo({
    id: "repo-disabled",
    name: "Repo Disabled",
    path: r1,
    enabled: false,
    profile: "standard",
    allowWrite: false,
    allowShell: false,
  });
  await registry.upsertRepo({
    id: "repo-missing",
    name: "Repo Missing",
    path: path.join(dataDir, "does-not-exist-dir"),
    enabled: true,
    profile: "standard",
    allowWrite: false,
    allowShell: false,
  });

  const auditPath = path.join(dataDir, "audit.jsonl");
  const audit = new AuditLog(dataDir, () => 1024 * 1024);
  const adminToken = await tokens.getAdminToken();
  const gitService = new GitService();
  const gitApprovals = new GitApprovalQueue();

  let base = "";
  const mcpRoutes = createMcpRoutes({
    config,
    registry,
    tokens,
    version: "1.0.0-test",
    serverName: "gmcp-wp1-test",
    getPublicBaseUrl: () => base,
    audit,
    gitService,
    gitApprovals,
  });
  const adminRoutes = createAdminRoutes({
    config,
    configStore,
    repos: registry,
    tokens,
    audit,
    version: "1.0.0-test",
    instanceId: "inst-wp1",
    dataDir,
    getPublicBaseUrl: () => base,
  });
  const gitActionRoutes = createAdminGitActionRoutes({
    repos: registry,
    config,
    configStore,
    audit,
    gitService,
    gitApprovals,
    guard: async (req: Request) => {
      if (req.headers.get("authorization") === `Bearer ${adminToken}`) return null;
      return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
    },
  });

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    routes: {
      ...mcpRoutes,
      ...adminRoutes,
      ...gitActionRoutes,
    },
    fetch() {
      return new Response("Not Found", { status: 404 });
    },
  });
  activeServer = server;
  base = `http://127.0.0.1:${server.port}`;

  return { base, config, configStore, registry, tokens, audit, auditPath, adminToken, dirs: { r1, r2, r3, rRo } };
}

describe("WP1: Deterministic multi-repo routing, single-pass parsing & stateful session safety", () => {
  test("concurrent operations across 3 repos during repeated WebUI activeRepoId switches have zero cross-repo leaks", async () => {
    const { base, adminToken, dirs } = await setupServer();
    const repoIds = ["repo-1", "repo-2", "repo-3"] as const;
    const expectedMarkers: Record<string, string> = {
      "repo-1": "REPO_1_MARKER",
      "repo-2": "REPO_2_MARKER",
      "repo-3": "REPO_3_MARKER",
    };

    // Rapidly flip WebUI activeRepoId while 30 concurrent reads + 9 concurrent writes execute.
    let keepSwitching = true;
    const switchLoop = (async () => {
      let i = 0;
      while (keepSwitching) {
        const nextActive = repoIds[i % repoIds.length]!;
        i++;
        await fetch(`${base}/api/admin/config`, {
          method: "POST",
          headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
          body: JSON.stringify({ activeRepoId: nextActive }),
        });
      }
    })();

    const readTasks = Array.from({ length: 30 }, (_, idx) => {
      const target = repoIds[idx % repoIds.length]!;
      return (async () => {
        const res = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: mcpHeaders(),
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: `read-${idx}`,
            method: "tools/call",
            params: {
              name: "fs_read_batch",
              arguments: { repo: target, paths: ["marker.txt"], includeLineIds: false },
            },
          }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          id: string;
          result: { isError?: boolean; content: Array<{ text: string }> };
        };
        expect(body.id).toBe(`read-${idx}`);
        expect(body.result.isError).not.toBe(true);
        expect(body.result.content[0]!.text).toContain(expectedMarkers[target]!);
      })();
    });

    const writeTasks = Array.from({ length: 9 }, (_, idx) => {
      const target = repoIds[idx % repoIds.length]!;
      return (async () => {
        const res = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: mcpHeaders(),
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: `write-${idx}`,
            method: "tools/call",
            params: {
              name: "fs_write_batch",
              arguments: {
                repo: target,
                files: [{ path: `out-${idx}.txt`, content: `WRITTEN_TO_${target}_${idx}`, mode: "create" }],
              },
            },
          }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { id: string; result: { isError?: boolean } };
        expect(body.id).toBe(`write-${idx}`);
        expect(body.result.isError).not.toBe(true);
      })();
    });

    await Promise.all([...readTasks, ...writeTasks]);
    keepSwitching = false;
    await switchLoop;

    // Verify every written file landed strictly in its target repository.
    const dirMap = { "repo-1": dirs.r1, "repo-2": dirs.r2, "repo-3": dirs.r3 };
    for (let idx = 0; idx < 9; idx++) {
      const target = repoIds[idx % repoIds.length]!;
      for (const r of repoIds) {
        const f = Bun.file(path.join(dirMap[r], `out-${idx}.txt`));
        if (r === target) {
          expect(await f.exists()).toBe(true);
          expect(await f.text()).toBe(`WRITTEN_TO_${target}_${idx}`);
        } else {
          expect(await f.exists()).toBe(false);
        }
      }
    }
  });

  test("single enabled repo still requires explicit arguments.repo; initialize/tools/list/list_repos stay independent of repo availability", async () => {
    const { base, registry } = await setupServer();
    // Leave ONLY repo-missing enabled so even the sole enabled repo is unavailable on disk.
    await registry.setRepoEnabled("repo-1", false);
    await registry.setRepoEnabled("repo-2", false);
    await registry.setRepoEnabled("repo-3", false);
    await registry.setRepoEnabled("repo-ro", false);

    // 1. initialize (Gemini 2025-11-25) succeeds even when the sole enabled repo is unavailable
    const initRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "init-gemini",
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "gemini-client", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as { id: string; result: { protocolVersion: string } };
    expect(initJson.id).toBe("init-gemini");
    expect(initJson.result.protocolVersion).toBe("2025-11-25");

    // 2. tools/list succeeds and marks `repo` as required on repository-scoped tools
    const listRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({ jsonrpc: "2.0", id: 101, method: "tools/list", params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string; inputSchema: { required?: string[] } }> };
    };
    const tools = listJson.result.tools;
    const listReposTool = tools.find((t) => t.name === "list_repos");
    const readTool = tools.find((t) => t.name === "fs_read_batch");
    const infoTool = tools.find((t) => t.name === "repo_info");
    expect(listReposTool).toBeDefined();
    expect(listReposTool!.inputSchema.required ?? []).not.toContain("repo");
    expect(readTool?.inputSchema.required).toContain("repo");
    expect(infoTool?.inputSchema.required).toContain("repo");

    // 3. list_repos succeeds and omits activeRepoId
    const lrRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 102,
        method: "tools/call",
        params: { name: "list_repos", arguments: {} },
      }),
    });
    expect(lrRes.status).toBe(200);
    const lrJson = (await lrRes.json()) as { result: { content: Array<{ text: string }> } };
    const lrParsed = JSON.parse(lrJson.result.content[0]!.text) as Record<string, unknown>;
    expect("activeRepoId" in lrParsed).toBe(false);
    expect((lrParsed.repos as Array<{ id: string }>).map((r) => r.id)).toEqual(["repo-missing"]);

    // 4. Enable only repo-1 (single healthy repo) and verify omitting repo STILL returns isError: true
    await registry.setRepoEnabled("repo-missing", false);
    await registry.setRepoEnabled("repo-1", true);

    const omittedRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "req-single-omitted",
        method: "tools/call",
        params: { name: "repo_info", arguments: {} },
      }),
    });
    expect(omittedRes.status).toBe(200);
    const omittedJson = (await omittedRes.json()) as {
      jsonrpc: string;
      id: string;
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    expect(omittedJson.jsonrpc).toBe("2.0");
    expect(omittedJson.id).toBe("req-single-omitted");
    expect(omittedJson.result.isError).toBe(true);
    expect(omittedJson.result.content[0]!.text).toContain("Missing required argument 'repo'");
  });

  test("universal routing returns actionable MCP isError:true for invalid/disabled/unavailable repos and enforces execution-time permissions", async () => {
    const { base, config, registry } = await setupServer();

    const callTool = async (id: string | number, name: string, args: Record<string, unknown>, route = "/mcp") => {
      const res = await fetch(`${base}${route}`, {
        method: "POST",
        headers: mcpHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        jsonrpc: string;
        id: string | number;
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
    };

    // Unknown repo
    const unknown = await callTool("e1", "repo_info", { repo: "ghost" });
    expect(unknown.id).toBe("e1");
    expect(unknown.result.isError).toBe(true);
    expect(unknown.result.content[0]!.text).toContain('Unknown repository "ghost"');

    // Disabled repo
    const disabled = await callTool("e2", "repo_info", { repo: "repo-disabled" });
    expect(disabled.id).toBe("e2");
    expect(disabled.result.isError).toBe(true);
    expect(disabled.result.content[0]!.text).toContain("disabled");

    // Unavailable repo
    const unavailable = await callTool("e3", "repo_info", { repo: "repo-missing" });
    expect(unavailable.id).toBe("e3");
    expect(unavailable.result.isError).toBe(true);
    expect(unavailable.result.content[0]!.text).toContain("unavailable");

    // Read-only repo blocks write and shell tools at execution time
    const roWrite = await callTool("e4", "fs_write_batch", {
      repo: "repo-ro",
      files: [{ path: "x.txt", content: "hi", mode: "create" }],
    });
    expect(roWrite.id).toBe("e4");
    expect(roWrite.result.isError).toBe(true);
    expect(roWrite.result.content[0]!.text).toContain("write permissions");

    const roShell = await callTool("e5", "run_cmd", { repo: "repo-ro", cmd: ["echo", "hi"] });
    expect(roShell.id).toBe("e5");
    expect(roShell.result.isError).toBe(true);
    expect(roShell.result.content[0]!.text).toContain("shell permissions");

    // pausedWrites blocks writes at execution time
    await registry.setPausedWrites("repo-1", true);
    const pausedWrite = await callTool("e6", "fs_write_batch", {
      repo: "repo-1",
      files: [{ path: "x.txt", content: "hi", mode: "create" }],
    });
    expect(pausedWrite.id).toBe("e6");
    expect(pausedWrite.result.isError).toBe(true);
    expect(pausedWrite.result.content[0]!.text).toContain("write permissions");
    await registry.setPausedWrites("repo-1", false);

    // /mcp/ro omits write tools from its catalog so SDK returns standard -32602 preserving id
    const routeRoWrite = (await callTool(
      "e7",
      "fs_write_batch",
      { repo: "repo-1", files: [{ path: "x.txt", content: "hi", mode: "create" }] },
      "/mcp/ro",
    )) as unknown as { id: string; error?: { code: number; message: string } };
    expect(routeRoWrite.id).toBe("e7");
    expect(routeRoWrite.error?.code).toBe(-32602);

    // Global disabledTools disables the tool in SDK so SDK returns standard -32602 preserving id
    config.disabledTools = ["search_files"];
    const disTool = (await callTool("e8", "search_files", { repo: "repo-1", pattern: "*.txt" })) as unknown as {
      id: string;
      error?: { code: number; message: string };
    };
    expect(disTool.id).toBe("e8");
    expect(disTool.error?.code).toBe(-32602);
    expect(disTool.error?.message).toContain("disabled");
    config.disabledTools = [];
  });

  test("single-pass body parsing enforces streaming byte limit without Content-Length and preserves SDK protocol errors", async () => {
    const { base } = await setupServer({ maxJsonBodyBytes: 1024 });

    // 1. Oversized chunked stream WITHOUT Content-Length -> 413 -32000 before JSON parsing
    const chunk = new TextEncoder().encode("a".repeat(600));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const oversizedRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: mcpHeaders(),
      body: stream,
    });
    expect(oversizedRes.status).toBe(413);
    const oversizedJson = (await oversizedRes.json()) as { error: { code: number } };
    expect(oversizedJson.error.code).toBe(-32000);

    // 2. Malformed JSON -> 400 -32700
    const badJsonRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: mcpHeaders(),
      body: "{not valid json",
    });
    expect(badJsonRes.status).toBe(400);
    const badJson = (await badJsonRes.json()) as { error: { code: number } };
    expect(badJson.error.code).toBe(-32700);

    // 3. Non-JSON Content-Type -> SDK 415
    const badCtRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: mcpHeaders({ contentType: "text/plain" }),
      body: "hello",
    });
    expect(badCtRes.status).toBe(415);

    // 4. Invalid Accept header -> SDK 406
    const badAcceptRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: mcpHeaders({ accept: "text/plain" }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(badAcceptRes.status).toBe(406);

    // 5. JSON-RPC batch array rejected on universal /mcp -> 400 -32600
    const batchRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      ]),
    });
    expect(batchRes.status).toBe(400);
    const batchJson = (await batchRes.json()) as { error: { code: number } };
    expect(batchJson.error.code).toBe(-32600);
  });

  test("stateful session binds to refreshTokenId across token refresh, rejects cross-grant reuse, and rotates requestId per call", async () => {
    const { base, tokens, audit, auditPath } = await setupServer({
      mcpTransportMode: "stateful",
      localAuthMode: "require_token",
    });

    const grantA = await tokens.issueToken({
      clientId: "client-a",
      repoId: "repo-1",
      readOnly: false,
      resource: `${base}/mcp/repo-1`,
      scope: "mcp",
    });
    const grantB = await tokens.issueToken({
      clientId: "client-b",
      repoId: "repo-1",
      readOnly: false,
      resource: `${base}/mcp/repo-1`,
      scope: "mcp",
    });

    // Initialize stateful session with grantA
    const initRes = await fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders({ token: grantA.accessToken }),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "grant-a", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();
    await parseMcpResponse(initRes);

    // Refresh grantA -> new access token, same refreshTokenId -> session STILL works
    const refreshedA = await tokens.refreshAccessToken(grantA.refreshToken, {
      clientId: "client-a",
      repoId: "repo-1",
      readOnly: false,
      resource: `${base}/mcp/repo-1`,
      scope: "mcp",
    });
    expect(refreshedA).toBeTruthy();
    expect(refreshedA!.accessToken).not.toBe(grantA.accessToken);

    const call1Res = await fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders({ token: refreshedA!.accessToken, sessionId: sessionId! }),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "fs_read_batch", arguments: { paths: ["marker.txt"], includeLineIds: false } },
      }),
    });
    expect(call1Res.status).toBe(200);
    const call1Body = await parseMcpResponse(call1Res);
    expect(JSON.stringify(call1Body)).toContain("REPO_1_MARKER");

    const call2Res = await fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders({ token: refreshedA!.accessToken, sessionId: sessionId! }),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "fs_read_batch", arguments: { paths: ["marker.txt"], includeLineIds: false } },
      }),
    });
    expect(call2Res.status).toBe(200);
    await parseMcpResponse(call2Res);

    // Cross-grant reuse MUST be rejected with HTTP 404
    const crossGrantRes = await fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders({ token: grantB.accessToken, sessionId: sessionId! }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }),
    });
    expect(crossGrantRes.status).toBe(404);

    // Verify dynamic per-request requestId in audit log (call1 != call2)
    await audit.flush();
    const lines = (await Bun.file(auditPath).text())
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { tool: string; requestId: string });
    const readEntries = lines.filter((e) => e.tool === "fs_read_batch");
    expect(readEntries.length).toBeGreaterThanOrEqual(2);
    expect(readEntries[0]!.requestId).not.toBe(readEntries[1]!.requestId);
  });

  test("session invalidation drains in-flight ops safely, rejects new requests with 404, ignores activeRepoId switches, and covers global config mutations", async () => {
    const { base, adminToken, registry } = await setupServer({ mcpTransportMode: "stateful" });

    const openSession = async (repoId: string) => {
      const res = await fetch(`${base}/mcp/${repoId}`, {
        method: "POST",
        headers: mcpHeaders(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "inval-client", version: "1.0.0" },
          },
        }),
      });
      expect(res.status).toBe(200);
      const sid = res.headers.get("mcp-session-id")!;
      await parseMcpResponse(res);
      return sid;
    };

    const sid1 = await openSession("repo-1");
    const sid2 = await openSession("repo-2");
    expect(getStatefulSessionCount()).toBe(2);

    // 1. WebUI activeRepoId switch MUST NOT invalidate any MCP session
    const switchRes = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ activeRepoId: "repo-2" }),
    });
    expect(switchRes.status).toBe(200);
    expect(getStatefulSessionCount()).toBe(2);

    const ping1 = await fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders({ sessionId: sid1 }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(ping1.status).toBe(200);
    await parseMcpResponse(ping1);

    // 2. Start an in-flight operation on repo-1, then mutate repo-1 config while it is running
    const slowPromise = fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders({ sessionId: sid1 }),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "run_cmd",
          arguments: {
            cmd: [process.execPath, "-e", "await Bun.sleep(350); console.log('INFLIGHT_DONE');"],
            waitMs: 5000,
          },
        },
      }),
    });

    // Give the request a moment to enter in-flight state
    await Bun.sleep(60);

    // Mutate repo-1 config (pause writes) -> invalidates repo-1 session only
    await registry.setPausedWrites("repo-1", true);

    // New request to invalidated repo-1 session MUST immediately get 404
    const newReqToInvalidated = await fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders({ sessionId: sid1 }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }),
    });
    expect(newReqToInvalidated.status).toBe(404);

    // Unrelated repo-2 session MUST stay alive
    const ping2 = await fetch(`${base}/mcp/repo-2`, {
      method: "POST",
      headers: mcpHeaders({ sessionId: sid2 }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} }),
    });
    expect(ping2.status).toBe(200);
    await parseMcpResponse(ping2);

    // Already-running repo-1 operation MUST finish safely with its original context
    const slowRes = await slowPromise;
    expect(slowRes.status).toBe(200);
    const slowBody = await parseMcpResponse(slowRes);
    expect(JSON.stringify(slowBody)).toContain("INFLIGHT_DONE");

    // 3. Global Git policy change invalidates remaining sessions (repo-2 -> 404)
    const gitPolicyRes = await fetch(`${base}/api/admin/git/policy`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ commit: "ask" }),
    });
    expect(gitPolicyRes.status).toBe(200);

    const ping2AfterGlobal = await fetch(`${base}/mcp/repo-2`, {
      method: "POST",
      headers: mcpHeaders({ sessionId: sid2 }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/list", params: {} }),
    });
    expect(ping2AfterGlobal.status).toBe(404);
    expect(getStatefulSessionCount()).toBe(0);
  });

  test("aborting a stateful POST SSE request releases inFlight cleanly without leaking session state", async () => {
    const { base } = await setupServer({ mcpTransportMode: "stateful" });
    const initRes = await fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "sse-abort", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const sid = initRes.headers.get("mcp-session-id")!;
    await parseMcpResponse(initRes);

    const ac = new AbortController();
    const callPromise = fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders({ sessionId: sid }),
      signal: ac.signal,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "run_cmd",
          arguments: {
            cmd: [process.execPath, "-e", "await Bun.sleep(400); console.log('done');"],
            waitMs: 5000,
          },
        },
      }),
    }).catch(() => null);

    await Bun.sleep(60);
    ac.abort();
    await callPromise;

    // Wait briefly for server-side request abort & stream release
    await Bun.sleep(450);
    expect(_testGetSessionMeta(sid)?.inFlight).toBe(0);
  });

  test("Audit #1: fresh repo snapshot after async body read, invalidation during init, and fingerprint check on reuse", async () => {
    const { base, config, registry } = await setupServer({ mcpTransportMode: "stateful" });
    const newDir = await makeTempDir("gmcp-wp1-rebound-");
    await writeFile(path.join(newDir, "marker.txt"), "NEW_REBOUND_REPO_MARKER");

    // 1a. Mutate repo-1 path while the initialize request body is streaming asynchronously.
    // Because routes-mcp reads the body BEFORE snapshotting repo config, the session MUST
    // bind to newDir (not the old repo-1 path).
    const initPayload = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "stream-init", version: "1.0.0" },
      },
    });
    const half = Math.floor(initPayload.length / 2);
    let releaseSecondHalf!: () => void;
    const secondHalfGate = new Promise<void>((resolve) => {
      releaseSecondHalf = resolve;
    });
    let firstChunkSent!: () => void;
    const firstChunkReady = new Promise<void>((resolve) => {
      firstChunkSent = resolve;
    });
    const bodyStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode(initPayload.slice(0, half)));
        firstChunkSent();
        await secondHalfGate;
        controller.enqueue(new TextEncoder().encode(initPayload.slice(half)));
        controller.close();
      },
    });

    const initPromise = fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders(),
      body: bodyStream,
    });
    await firstChunkReady;
    const origRepo1 = (await registry.getById("repo-1"))!;
    await registry.upsertRepo({ ...origRepo1, path: newDir });
    releaseSecondHalf();

    const initRes = await initPromise;
    expect(initRes.status).toBe(200);
    const sid = initRes.headers.get("mcp-session-id")!;
    expect(sid).toBeTruthy();
    await parseMcpResponse(initRes);

    // Read marker.txt via the new stateful session -> must see NEW_REBOUND_REPO_MARKER
    const readRes = await fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders({ sessionId: sid }),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "fs_read_batch", arguments: { paths: ["marker.txt"] } },
      }),
    });
    expect(readRes.status).toBe(200);
    const readJson = await parseMcpResponse(readRes);
    expect(JSON.stringify(readJson)).toContain("NEW_REBOUND_REPO_MARKER");
    expect(JSON.stringify(readJson)).not.toContain("REPO_1_MARKER");

    // 1b. Direct config fingerprint drift on reuse (without explicit invalidation call) -> 404
    config.allowEditsWithoutBackup = !config.allowEditsWithoutBackup;
    const reuseAfterDrift = await fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders({ sessionId: sid }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    expect(reuseAfterDrift.status).toBe(404);
    expect(getStatefulSessionCount()).toBe(0);

    // 1c. Invalidation occurring DURING handleMcpRequest initialization (before onsessioninitialized)
    // marks the session invalidated, rejects follow-ups with 404, and cleans up after init drains.
    const initReq = new Request(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders(),
      body: initPayload,
    });
    const staleInitRes = await handleMcpRequest({
      config,
      repo: {
        repoId: "repo-1",
        root: newDir,
        profile: "power",
        readOnly: false,
        allowWrite: true,
        allowShell: true,
        pausedWrites: false,
      },
      request: initReq,
      serverName: "gmcp-test",
      serverVersion: "0.1.0-test",
      requestId: "req-stale-init",
      routePath: "/mcp/repo-1",
      validateFreshInit: async () => {
        await invalidateRepoSessions("repo-1");
        return { valid: false };
      },
    });
    expect(staleInitRes.status).toBe(200);
    const staleSid = staleInitRes.headers.get("mcp-session-id")!;
    expect(staleSid).toBeTruthy();
    // Follow-up request using staleSid MUST immediately receive 404 even while init stream is open
    const staleReuse = await fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders({ sessionId: staleSid }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }),
    });
    expect(staleReuse.status).toBe(404);
    // Drain init response stream -> session is finalized and removed from tracking
    await parseMcpResponse(staleInitRes);
    await Bun.sleep(20);
    expect(getStatefulSessionCount()).toBe(0);
  });

  test("Audit #2: draining invalidated sessions remain tracked for MAX_STATEFUL_SESSIONS and closeAllSessions cleanup", async () => {
    const { base } = await setupServer({ mcpTransportMode: "stateful" });
    const initRes = await fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "drain-track", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const sid = initRes.headers.get("mcp-session-id")!;
    await parseMcpResponse(initRes);

    // Start an in-flight tool call on sid
    const inFlightPromise = fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders({ sessionId: sid }),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "run_cmd",
          arguments: {
            cmd: [process.execPath, "-e", "await Bun.sleep(250); console.log('DRAIN_TRACK_OK');"],
            waitMs: 5000,
          },
        },
      }),
    });
    await Bun.sleep(50);

    // Invalidate while in-flight
    await invalidateRepoSessions("repo-1");

    // Draining session MUST remain tracked in sessions map (not prematurely deleted)
    expect(getStatefulSessionCount()).toBe(1);
    const meta = _testGetSessionMeta(sid);
    expect(meta).not.toBeNull();
    expect(meta?.invalidated).toBe(true);
    expect(meta?.inFlight).toBe(1);

    // New requests to draining session immediately receive HTTP 404
    const rejected = await fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders({ sessionId: sid }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    expect(rejected.status).toBe(404);

    // MAX_STATEFUL_SESSIONS MUST count the draining session: filling the remaining
    // MAX_STATEFUL_SESSIONS - 1 slots with busy sessions causes a new init to return 503.
    for (let i = 0; i < MAX_STATEFUL_SESSIONS - 1; i++) {
      _testRegisterDummySession(`busy-fill-${i}`, { inFlight: 1, repoId: "repo-2" });
    }
    expect(getStatefulSessionCount()).toBe(MAX_STATEFUL_SESSIONS);
    const capRes = await fetch(`${base}/mcp/repo-2`, {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "cap-check", version: "1.0.0" },
        },
      }),
    });
    expect(capRes.status).toBe(503);

    // In-flight op finishes safely with its original context
    const finishedRes = await inFlightPromise;
    expect(finishedRes.status).toBe(200);
    const finishedJson = await parseMcpResponse(finishedRes);
    expect(JSON.stringify(finishedJson)).toContain("DRAIN_TRACK_OK");
    await Bun.sleep(20);
    expect(_testGetSessionMeta(sid)).toBeNull();

    // closeAllSessions() cleans up all tracked sessions (including draining ones)
    await closeAllSessions();
    expect(getStatefulSessionCount()).toBe(0);
  });

  test("Audit #3: exact endpoint isolation on readonly repo (/mcp/:id vs /mcp/:id/ro) and transport-mode toggle", async () => {
    const { base, adminToken } = await setupServer({ mcpTransportMode: "stateful" });

    // repo-ro has profile: "readonly" & allowWrite: false, so both /mcp/repo-ro and /mcp/repo-ro/ro
    // have effective repoCtx.readOnly === true. Sessions MUST still be isolated by exact routePath.
    const initRoRoute = await fetch(`${base}/mcp/repo-ro/ro`, {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "ro-route", version: "1.0.0" },
        },
      }),
    });
    expect(initRoRoute.status).toBe(200);
    const sidRoRoute = initRoRoute.headers.get("mcp-session-id")!;
    expect(sidRoRoute).toBeTruthy();
    await parseMcpResponse(initRoRoute);

    // Reusing /mcp/repo-ro/ro session on /mcp/repo-ro MUST be rejected with 404
    const crossToRwRoute = await fetch(`${base}/mcp/repo-ro`, {
      method: "POST",
      headers: mcpHeaders({ sessionId: sidRoRoute }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(crossToRwRoute.status).toBe(404);

    // And vice versa: /mcp/repo-ro session MUST NOT be reusable on /mcp/repo-ro/ro
    const initRwRoute = await fetch(`${base}/mcp/repo-ro`, {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "rw-route", version: "1.0.0" },
        },
      }),
    });
    expect(initRwRoute.status).toBe(200);
    const sidRwRoute = initRwRoute.headers.get("mcp-session-id")!;
    await parseMcpResponse(initRwRoute);

    const crossToRoRoute = await fetch(`${base}/mcp/repo-ro/ro`, {
      method: "POST",
      headers: mcpHeaders({ sessionId: sidRwRoute }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }),
    });
    expect(crossToRoRoute.status).toBe(404);

    // Transport-mode toggle stateful -> stateless -> stateful MUST NOT allow reusing old sessions
    const toStateless = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ mcpTransportMode: "stateless" }),
    });
    expect(toStateless.status).toBe(200);

    const backToStateful = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ mcpTransportMode: "stateful" }),
    });
    expect(backToStateful.status).toBe(200);

    const reuseAfterModeToggle = await fetch(`${base}/mcp/repo-ro`, {
      method: "POST",
      headers: mcpHeaders({ sessionId: sidRwRoute }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} }),
    });
    expect(reuseAfterModeToggle.status).toBe(404);
  });

  test("Audit #4: SDK protocol validation runs before universal tool errors and synthetic __universal__ context can never execute tools", async () => {
    const { base, config } = await setupServer();

    // 4a. Unsupported MCP-Protocol-Version on universal tools/call with missing repo -> SDK 400 (NOT 200 isError)
    const badProtoRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "1999-01-01",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "p1",
        method: "tools/call",
        params: { name: "repo_info", arguments: {} },
      }),
    });
    expect(badProtoRes.status).toBe(400);
    const badProtoJson = (await badProtoRes.json()) as { error?: { code: number; message: string } };
    expect(badProtoJson.error?.code).toBe(-32000);
    expect(badProtoJson.error?.message).toContain("Unsupported protocol version");

    // 4b. Invalid Accept header on universal tools/call with missing repo -> SDK 406 (NOT 200 isError)
    const badAcceptRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/plain" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "p2",
        method: "tools/call",
        params: { name: "repo_info", arguments: {} },
      }),
    });
    expect(badAcceptRes.status).toBe(406);

    // 4c. Malformed JSON-RPC envelope (missing jsonrpc: "2.0") on tools/call -> SDK 400 -32600
    const malformedRpcRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({
        id: "p3",
        method: "tools/call",
        params: { name: "repo_info", arguments: {} },
      }),
    });
    expect(malformedRpcRes.status).toBe(400);
    const malformedRpcJson = (await malformedRpcRes.json()) as { error?: { code: number } };
    expect([-32600, -32700]).toContain(malformedRpcJson.error?.code ?? 0);

    // 4d. Unknown tool name with missing repo -> SDK -32602 "not found" (NOT "Missing required argument 'repo'")
    const unknownToolRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "p4",
        method: "tools/call",
        params: { name: "nonexistent_tool_xyz", arguments: {} },
      }),
    });
    expect(unknownToolRes.status).toBe(200);
    const unknownToolJson = (await unknownToolRes.json()) as {
      id: string;
      error?: { code: number; message: string };
    };
    expect(unknownToolJson.id).toBe("p4");
    expect(unknownToolJson.error?.code).toBe(-32602);
    expect(unknownToolJson.error?.message).toContain("not found");

    // 4e. Defense-in-depth: synthetic __universal__ context can NEVER execute repository tools even if
    // universalToolError is omitted.
    const synthServer = createRepoMcpServer({
      name: "gmcp-synth-test",
      version: "0.1.0",
      repo: {
        repoId: "__universal__",
        root: "",
        profile: "power",
        readOnly: false,
        allowWrite: true,
        allowShell: true,
        pausedWrites: false,
      },
      limits: config.limits,
      requestId: "req-synth",
      universalMode: true,
      universalRepos: [],
    });
    const synthTransport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await synthServer.connect(synthTransport);
    try {
      const synthRes = await synthTransport.handleRequest(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: mcpHeaders(),
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "synth-1",
            method: "tools/call",
            params: { name: "fs_read_batch", arguments: { repo: "repo-1", paths: ["package.json"] } },
          }),
        }),
      );
      expect(synthRes.status).toBe(200);
      const synthJson = (await synthRes.json()) as {
        id: string;
        result?: { isError?: boolean; content: Array<{ text: string }> };
      };
      expect(synthJson.id).toBe("synth-1");
      expect(synthJson.result?.isError).toBe(true);
      expect(synthJson.result?.content[0]!.text).toContain("Missing required argument 'repo'");
    } finally {
      await synthTransport.close();
      await synthServer.close();
    }
  });

  test("Audit re-fix #1: wrong-repo or wrong-endpoint request returns 404 without invalidating the legitimate session", async () => {
    const { base } = await setupServer({ mcpTransportMode: "stateful" });

    // Initialize a legitimate stateful session on /mcp/repo-1
    const initRes = await fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "repo1-owner", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const sidRepo1 = initRes.headers.get("mcp-session-id")!;
    expect(sidRepo1).toBeTruthy();
    await parseMcpResponse(initRes);

    // A request targeting a DIFFERENT repository (/mcp/repo-2) with repo-1's session ID
    // has a different repo fingerprint, but MUST only be rejected with 404 — NEVER invalidate repo-1's session.
    const wrongRepoRes = await fetch(`${base}/mcp/repo-2`, {
      method: "POST",
      headers: mcpHeaders({ sessionId: sidRepo1 }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(wrongRepoRes.status).toBe(404);

    // A request targeting a DIFFERENT endpoint (/mcp/repo-1/ro) with repo-1's RW session ID
    // MUST also be rejected with 404 without invalidating repo-1's RW session.
    const wrongEndpointRes = await fetch(`${base}/mcp/repo-1/ro`, {
      method: "POST",
      headers: mcpHeaders({ sessionId: sidRepo1 }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    expect(wrongEndpointRes.status).toBe(404);

    // Verify repo-1's legitimate session is still active and NOT invalidated
    const meta = _testGetSessionMeta(sidRepo1);
    expect(meta).not.toBeNull();
    expect(meta?.invalidated).toBe(false);

    const legitRes = await fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders({ sessionId: sidRepo1 }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }),
    });
    expect(legitRes.status).toBe(200);
    const legitJson = (await parseMcpResponse(legitRes)) as { result?: { tools?: unknown[] } };
    expect(Array.isArray(legitJson.result?.tools)).toBe(true);
  });

  test("Audit re-fix #2: stale session IDs are rejected with HTTP 404 while repository endpoint is in stateless mode", async () => {
    const { base, adminToken } = await setupServer({ mcpTransportMode: "stateful" });

    // Initialize a stateful session on /mcp/repo-1
    const initRes = await fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "mode-switch-client", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const staleSid = initRes.headers.get("mcp-session-id")!;
    expect(staleSid).toBeTruthy();
    await parseMcpResponse(initRes);

    // Switch transport mode to stateless
    const toStateless = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ mcpTransportMode: "stateless" }),
    });
    expect(toStateless.status).toBe(200);

    // Reusing the old stateful session ID while in stateless mode MUST return HTTP 404 (cannot bypass validation)
    const staleWhileStateless = await fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders({ sessionId: staleSid }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(staleWhileStateless.status).toBe(404);

    // Fresh stateless requests without mcp-session-id continue to work normally
    const freshStateless = await fetch(`${base}/mcp/repo-1`, {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    expect(freshStateless.status).toBe(200);
  });
});
