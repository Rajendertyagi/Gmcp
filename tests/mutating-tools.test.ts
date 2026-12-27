import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { OAuthStore, loadOrCreateAuthPin } from "../src/auth/oauth.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { AuditLog } from "../src/security/audit.ts";
import { handleHealth } from "../src/http/routes-health.ts";
import { createAdminRoutes } from "../src/http/routes-admin.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { createOAuthRoutes } from "../src/http/routes-oauth.ts";
import { closeAllSessions } from "../src/mcp/transport.ts";
import { killActiveCommands } from "../src/mcp/tools/cmd.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-mut-"));
  tempDirs.push(dir);
  return dir;
}

async function stopAll() {
  await closeAllSessions();
  await killActiveCommands();
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.stop(true);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}
afterEach(async () => { await stopAll(); });

function parseSseJson(text: string): any[] {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { return [JSON.parse(trimmed)]; } catch {}
  }
  const msgs: any[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n").trim();
    if (!data) continue;
    try { msgs.push(JSON.parse(data)); } catch {}
  }
  return msgs;
}

async function mcpCall(base: string, route: string, token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", "accept": "application/json, text/event-stream", "authorization": `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  const msgs = parseSseJson(text);
  return { status: res.status, msg: msgs[0], text };
}

async function mcpList(base: string, route: string, token: string) {
  const res = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", "accept": "application/json, text/event-stream", "authorization": `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const text = await res.text();
  const msgs = parseSseJson(text);
  return { status: res.status, tools: (msgs[0]?.result?.tools ?? []) as any[], msg: msgs[0] };
}

async function startServer(opts?: { allowShell?: boolean; maxCmdOutputBytes?: number; cmdTimeoutMs?: number; maxAuditFileBytes?: number }) {
  const dir = await makeTempDir();
  const dataDir = path.join(dir, "data");
  const repoRoot = path.join(dir, "repo");
  await mkdir(repoRoot, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(repoRoot, "hello.txt"), "hello world\n");

  await Bun.write(path.join(dataDir, "config.json"), JSON.stringify({
    schemaVersion: 1, port: 8788, bindHost: "127.0.0.1", publicBaseUrl: "", adminLocalOnly: true,
    defaultProfile: "standard", mcpTransportMode: "stateless",
    limits: {
      maxCmdOutputBytes: opts?.maxCmdOutputBytes ?? 262144,
      cmdTimeoutMs: opts?.cmdTimeoutMs ?? 120000,
      maxAuditFileBytes: opts?.maxAuditFileBytes ?? 10485760,
    },
  }, null, 2));
  await Bun.write(path.join(dataDir, "repos.json"), JSON.stringify({
    schemaVersion: 1,
    repos: [{ id: "demo", name: "Demo", path: repoRoot, enabled: true, profile: "standard", allowWrite: true, allowShell: opts?.allowShell ?? true }],
  }, null, 2));

  const { config } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
  const tokenStore = new TokenStore(dataDir); await tokenStore.load();
  const oauthStore = new OAuthStore(dataDir); await oauthStore.load();
  await loadOrCreateAuthPin(dataDir);
  const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
  const registry = new RepoRegistryStore(dataDir, tokenStore); await registry.load();
  const snapshots = new SnapshotStore(dataDir);
  const instanceId = Bun.randomUUIDv7();
  const getPublicBaseUrl = () => config.publicBaseUrl;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: {
      "/health": () => handleHealth({ version: "test", instanceId }),
      ...createOAuthRoutes({ oauth: oauthStore, tokens: tokenStore, repos: registry, dataDir, getPublicBaseUrl, maxBodyBytes: 2_097_152 }),
      ...createMcpRoutes({ config, registry, tokens: tokenStore, version: "test", serverName: "gmcp-test", getPublicBaseUrl, audit, snapshots }),
      ...createAdminRoutes({ config, tokens: tokenStore, repos: registry, audit, version: "test", instanceId, dataDir, getPublicBaseUrl }),
    },
    fetch() { return Response.json({ ok: false, error: "Not found" }, { status: 404 }); },
  });
  servers.push(server);
  const base = server.url.toString().replace(/\/$/, "");
  const token = await tokenStore.issueToken({ clientId: "test", repoId: "demo", readOnly: false, resource: `${base}/mcp/demo` });
  const roToken = await tokenStore.issueToken({ clientId: "test", repoId: "demo", readOnly: true, resource: `${base}/mcp/demo/ro` });
  return { server, base, dataDir, repoRoot, tokenStore, audit, token: token.accessToken, roToken: roToken.accessToken };
}

describe("Phase 4 mutating tools", () => {
  test("fs_write_batch + fs_edit_file succeed on RW repo and reject path traversal", async () => {
    const { base, token, repoRoot } = await startServer();

    const write = await mcpCall(base, "/mcp/demo", token, "fs_write_batch", { files: [{ path: "new.txt", content: "hello\n" }] });
    expect(write.status).toBe(200);
    const writeJson = JSON.parse(write.msg.result.content[0].text);
    expect(writeJson.results[0].ok).toBe(true);
    expect(await Bun.file(path.join(repoRoot, "new.txt")).text()).toBe("hello\n");

    const edit = await mcpCall(base, "/mcp/demo", token, "fs_edit_file", { path: "new.txt", target: "hello", replacement: "bye" });
    expect(edit.status).toBe(200);
    const editJson = JSON.parse(edit.msg.result.content[0].text);
    expect(editJson.ok).toBe(true);
    expect(editJson.diff).toContain("-hello");
    expect(editJson.diff).toContain("+bye");
    expect(await Bun.file(path.join(repoRoot, "new.txt")).text()).toBe("bye\n");

    const bad = await mcpCall(base, "/mcp/demo", token, "fs_write_batch", { files: [{ path: "../escape.txt", content: "x" }] });
    const badJson = JSON.parse(bad.msg.result.content[0].text);
    expect(badJson.results[0].ok).toBe(false);
    expect(String(badJson.results[0].error)).toContain("Path traversal");
  });

  test("mutating tools are absent from tools/list on /mcp/:repoId/ro", async () => {
    const { base, roToken } = await startServer();
    const listed = await mcpList(base, "/mcp/demo/ro", roToken);
    expect(listed.status).toBe(200);
    const names = listed.tools.map((t: any) => t.name).sort();
    expect(names).toEqual(["capture_screenshot", "check_notes", "checkpoint_undo", "fs_outline", "fs_read_batch", "get_panel_state", "git_diff", "git_log", "git_status", "harvest_clipboard_image", "list_goals", "list_windows", "preview_grid", "read_media_file", "repo_guide", "repo_info", "search_files", "window_screenshot"]);
    expect(names).not.toContain("fs_write_batch");
    expect(names).not.toContain("fs_edit_file");
    expect(names).not.toContain("fs_manage");
    expect(names).not.toContain("fs_manage_write");
    expect(names).not.toContain("run_cmd");
  });

  test("run_cmd succeeds with arg-array and rejects when !allowShell", async () => {
    const okServer = await startServer({ allowShell: true });
    const res = await mcpCall(okServer.base, "/mcp/demo", okServer.token, "run_cmd", { cmd: [process.execPath, "-e", "console.log('ok')"] });
    expect(res.status).toBe(200);
    const json = JSON.parse(res.msg.result.content[0].text);
    expect(json.ok).toBe(true);
    expect(json.exitCode).toBe(0);
    expect(String(json.stdout)).toContain("ok");

    await stopAll();
    const noShell = await startServer({ allowShell: false });
    const listed = await mcpList(noShell.base, "/mcp/demo", noShell.token);
    const names = listed.tools.map((t: any) => t.name);
    expect(names).not.toContain("run_cmd");
  });

  test("run_cmd enforces tail-protected byte cap and kills a long-running child when autoHandoff:false", async () => {
    const { base, token } = await startServer({ maxCmdOutputBytes: 64, cmdTimeoutMs: 200, allowShell: true });

    const capped = await mcpCall(base, "/mcp/demo", token, "run_cmd", { cmd: [process.execPath, "-e", "process.stdout.write('A'.repeat(10000))"] });
    const cappedJson = JSON.parse(capped.msg.result.content[0].text);
    expect(cappedJson.overflow).toBe(true);
    expect(cappedJson.outputTruncated).toBe(true);
    expect(String(cappedJson.stdout)).toContain("omitted");

    const timed = await mcpCall(base, "/mcp/demo", token, "run_cmd", {
      cmd: [process.execPath, "-e", "setTimeout(() => {}, 60000)"],
      timeoutMs: 100,
      autoHandoff: false,
    });
    const timedJson = JSON.parse(timed.msg.result.content[0].text);
    expect(timedJson.ok).toBe(false);
    expect(timedJson.timedOut).toBe(true);
  });

  test("audit.jsonl appends redacted entries and rotates", async () => {
    const { base, token, dataDir, audit } = await startServer({ maxAuditFileBytes: 300, allowShell: true });

    // Trigger a few tool calls to grow audit.
    for (let i = 0; i < 6; i++) {
      await mcpCall(base, "/mcp/demo", token, "fs_read_batch", { paths: ["hello.txt"] });
    }
    // Direct append to prove redaction is applied by AuditLog.
    await audit.append({
      ts: new Date().toISOString(),
      requestId: "req-redact",
      event: "tool_call",
      repoId: "demo",
      tool: "fake",
      ok: false,
      error: "Bearer at_SECRET123 gmcp_admin_ABC sec_DEF gmcp-pin-GHI client_secret=oops",
    });

    const auditPath = path.join(dataDir, "audit.jsonl");
    const rotatedPath = path.join(dataDir, "audit.1.jsonl");
    expect(await Bun.file(auditPath).exists()).toBe(true);
    const auditText = await Bun.file(auditPath).text() + "\n" + (await Bun.file(rotatedPath).exists() ? await Bun.file(rotatedPath).text() : "");
    expect(auditText).toContain("\"requestId\"");
    expect(auditText).toContain("req-redact");
    expect(auditText).not.toContain("at_SECRET123");
    expect(auditText).not.toContain("gmcp_admin_ABC");
    expect(auditText).not.toContain("sec_DEF");
    expect(auditText).not.toContain("gmcp-pin-GHI");
    expect(auditText).toContain("[REDACTED]");

    // Rotation should have happened because maxAuditFileBytes is tiny.
    expect(await Bun.file(rotatedPath).exists()).toBe(true);
  });
});
