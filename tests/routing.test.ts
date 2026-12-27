import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { OAuthStore } from "../src/auth/oauth.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { handleHealth } from "../src/http/routes-health.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { createOAuthRoutes } from "../src/http/routes-oauth.ts";
import { closeAllSessions } from "../src/mcp/transport.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-routing-"));
  tempDirs.push(dir);
  return dir;
}

async function startTestServer(opts?: { repoPath?: string; repoEnabled?: boolean; createRepo?: boolean }) {
  const dir = await makeTempDir();
  const dataDir = path.join(dir, "data");
  await mkdir(dataDir, { recursive: true });

  const repoRoot = opts?.repoPath ?? path.join(dir, "repo");
  const shouldCreate = opts?.createRepo ?? opts?.repoPath === undefined;
  if (shouldCreate) {
    await mkdir(repoRoot, { recursive: true });
    await writeFile(path.join(repoRoot, "hello.txt"), "hello world\n");
  }

  const repoRegistry = {
    schemaVersion: 1,
    repos: [
      {
        id: "demo",
        name: "Demo",
        path: repoRoot,
        enabled: opts?.repoEnabled ?? true,
        profile: "standard",
        allowWrite: false,
        allowShell: false,
      },
    ],
  };
  await Bun.write(path.join(dataDir, "repos.json"), JSON.stringify(repoRegistry, null, 2));
  await Bun.write(
    path.join(dataDir, "config.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        port: 8788,
        bindHost: "127.0.0.1",
        publicBaseUrl: "",
        adminLocalOnly: true,
        defaultProfile: "standard",
        mcpTransportMode: "stateless",
        localAuthMode: "require_token",
        limits: {},
      },
      null,
      2,
    ),
  );

  const { config } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
  const tokenStore = new TokenStore(dataDir);
  await tokenStore.load();
  const oauthStore = new OAuthStore(dataDir);
  await oauthStore.load();
  const registry = new RepoRegistryStore(dataDir, tokenStore);
  await registry.load();
  const instanceId = Bun.randomUUIDv7();
  const getPublicBaseUrl = () => config.publicBaseUrl;
  const deps = { config, registry, tokens: tokenStore, version: "test", serverName: "gmcp-test", getPublicBaseUrl };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: {
      "/health": () => handleHealth({ version: "test", instanceId }),
      ...createOAuthRoutes({ oauth: oauthStore, tokens: tokenStore, repos: registry, dataDir, getPublicBaseUrl, maxBodyBytes: 2_097_152 }),
      ...createMcpRoutes(deps),
    },
    fetch() {
      return Response.json({ ok: false, error: "Not found" }, { status: 404 });
    },
  });
  servers.push(server);
  return { server, dataDir, repoRoot, registry, tokenStore, oauthStore, config };
}

async function stopAll() {
  await closeAllSessions();
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.stop(true);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

afterEach(async () => {
  await stopAll();
});

function parseSseJson(text: string): unknown[] {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { return [JSON.parse(trimmed)]; } catch {}
  }
  const messages: unknown[] = [];
  const blocks = text.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) continue;
    const data = dataLines.join("\n").trim();
    if (!data) continue;
    try {
      messages.push(JSON.parse(data));
    } catch {
      // ignore non-JSON data
    }
  }
  return messages;
}

async function mcpPost(
  baseUrl: string,
  route: string,
  body: unknown,
  token?: string,
): Promise<{ status: number; headers: Headers; json?: any; messages: unknown[]; text: string }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "accept": "application/json, text/event-stream",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${route}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const messages = parseSseJson(text);
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    // SSE or non-JSON
  }
  return { status: res.status, headers: res.headers, json, messages, text };
}

describe("MCP routing", () => {
  test("returns 404 for unknown/disabled repo (with valid bound token)", async () => {
    const { server, tokenStore } = await startTestServer();
    const base = server.url.toString().replace(/\/$/, "");

    const nope = await tokenStore.issueToken({ clientId: "test", repoId: "nope", readOnly: false, resource: `${base}/mcp/nope` });
    const unknown = await mcpPost(base, "/mcp/nope", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, nope.accessToken);
    expect(unknown.status).toBe(404);
    expect(unknown.json.error).toContain("Unknown");

    // disabled repo
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    await mkdir(dataDir, { recursive: true });
    const repoRoot = path.join(dir, "repo");
    await mkdir(repoRoot, { recursive: true });
    await Bun.write(path.join(dataDir, "config.json"), JSON.stringify({ schemaVersion: 1, port: 8788, bindHost: "127.0.0.1", publicBaseUrl: "", adminLocalOnly: true, defaultProfile: "standard", mcpTransportMode: "stateless", localAuthMode: "require_token", limits: {} }));
    await Bun.write(path.join(dataDir, "repos.json"), JSON.stringify({ schemaVersion: 1, repos: [{ id: "dis", name: "Dis", path: repoRoot, enabled: false, profile: "standard", allowWrite: false, allowShell: false }] }));
    const { config } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    const ts = new TokenStore(dataDir); await ts.load();
    const os = new OAuthStore(dataDir); await os.load();
    const registry = new RepoRegistryStore(dataDir, ts); await registry.load();
    const server2 = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: { ...createOAuthRoutes({ oauth: os, tokens: ts, repos: registry, dataDir, getPublicBaseUrl: () => config.publicBaseUrl, maxBodyBytes: 2_097_152 }), ...createMcpRoutes({ config, registry, tokens: ts, version: "test", serverName: "gmcp-test", getPublicBaseUrl: () => config.publicBaseUrl }) }, fetch() { return new Response("no", { status: 404 }); } });
    servers.push(server2);
    const disToken = await ts.issueToken({ clientId: "test", repoId: "dis", readOnly: false, resource: `${server2.url.toString().replace(/\/$/, "")}/mcp/dis` });
    const dis = await mcpPost(server2.url.toString().replace(/\/$/, ""), "/mcp/dis", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, disToken.accessToken);
    expect(dis.status).toBe(404);
  });

  test("returns 503 for missing repo path (degraded, with valid bound token)", async () => {
    const missing = path.join(os.tmpdir(), `gmcp-missing-${Bun.randomUUIDv7()}`);
    const { server, tokenStore } = await startTestServer({ repoPath: missing, createRepo: false });
    const base = server.url.toString().replace(/\/$/, "");
    const tok = await tokenStore.issueToken({ clientId: "test", repoId: "demo", readOnly: false, resource: `${base}/mcp/demo` });
    const res = await mcpPost(base, "/mcp/demo", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, tok.accessToken);
    expect(res.status).toBe(503);
    expect(res.json.error).toContain("unavailable");
    expect(typeof res.json.requestId).toBe("string");
    expect(res.json.repoId).toBe("demo");
  });

  test("tools/list returns valid JSON schema for read tools (authorized)", async () => {
    const { server, tokenStore } = await startTestServer();
    const base = server.url.toString().replace(/\/$/, "");
    const tok = await tokenStore.issueToken({ clientId: "test", repoId: "demo", readOnly: false, resource: `${base}/mcp/demo` });

    const init = await mcpPost(base, "/mcp/demo", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-05",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    }, tok.accessToken);
    expect(init.status).toBe(200);
    const initMsg = (init.messages[0] ?? init.json) as any;
    expect(initMsg?.result?.serverInfo?.name).toBe("gmcp-test");

    const listed = await mcpPost(base, "/mcp/demo", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    }, tok.accessToken);
    expect(listed.status).toBe(200);
    expect(listed.headers.get("content-type") ?? "").toContain("application/json");
    expect(listed.headers.get("content-type") ?? "").not.toContain("text/event-stream");
    const listMsg = (listed.messages[0] ?? listed.json) as any;
    expect(listMsg?.result?.tools).toBeArray();
    const tools = listMsg.result.tools as Array<any>;
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(["capture_screenshot", "check_notes", "checkpoint_undo", "fs_outline", "fs_read_batch", "get_panel_state", "git_diff", "git_log", "git_status", "harvest_clipboard_image", "list_goals", "list_windows", "preview_grid", "read_media_file", "repo_guide", "repo_info", "search_files", "window_screenshot"]);

    for (const tool of tools) {
      expect(tool.inputSchema).toBeObject();
      expect(tool.inputSchema.type).toBe("object");
      console.log(
        `[test] tool=${tool.name} has$schema=${Object.prototype.hasOwnProperty.call(tool.inputSchema, "$schema")} hasAdditionalProperties=${Object.prototype.hasOwnProperty.call(tool.inputSchema, "additionalProperties")}`,
      );
    }

    const fsRead = tools.find((t) => t.name === "fs_read_batch");
    expect(fsRead.inputSchema.properties.paths.type).toBe("array");
    expect(tools.find((t) => t.name === "fs_manage")).toBeUndefined();
    expect(tools.find((t) => t.name === "fs_manage_write")).toBeUndefined();
  });

  test("returns 401 with WWW-Authenticate when token is missing", async () => {
    const { server } = await startTestServer();
    const base = server.url.toString().replace(/\/$/, "");
    const res = await mcpPost(base, "/mcp/demo", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect(res.status).toBe(401);
    const www = res.headers.get("www-authenticate") ?? "";
    expect(www).toContain("Bearer resource_metadata=");
    expect(www).toContain("/.well-known/oauth-protected-resource/mcp/demo");
  });
});
