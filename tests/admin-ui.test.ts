import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { OAuthStore, loadOrCreateAuthPin } from "../src/auth/oauth.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { AuditLog } from "../src/security/audit.ts";
import { handleHealth } from "../src/http/routes-health.ts";
import { createAdminRoutes, guardAdminPageRequest } from "../src/http/routes-admin.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { createOAuthRoutes } from "../src/http/routes-oauth.ts";
import { closeAllSessions } from "../src/mcp/transport.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";
import adminHtml from "../web/dist/index.html" with { type: "text" };

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-admin-ui-"));
  tempDirs.push(dir);
  return dir;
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

async function startServer() {
  const dir = await makeTempDir();
  const dataDir = path.join(dir, "data");
  const repoRoot = path.join(dir, "repo");
  await mkdir(repoRoot, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(repoRoot, "hello.txt"), "hello PLACEHOLDER world\n");

  await Bun.write(path.join(dataDir, "config.json"), JSON.stringify({
    schemaVersion: 1, port: 8788, bindHost: "127.0.0.1", publicBaseUrl: "", adminLocalOnly: true,
    defaultProfile: "standard", mcpTransportMode: "stateless", limits: { maxLogTailBytes: 131072 },
  }, null, 2));
  await Bun.write(path.join(dataDir, "repos.json"), JSON.stringify({
    schemaVersion: 1,
    repos: [{ id: "demo", name: "Demo", path: repoRoot, enabled: true, profile: "standard", allowWrite: true, allowShell: false }],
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
      "/admin": (req: Request) => {
        const denied = guardAdminPageRequest(req);
        if (denied) return denied;
        return new Response(adminHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
      },
      ...createOAuthRoutes({ oauth: oauthStore, tokens: tokenStore, repos: registry, dataDir, getPublicBaseUrl, maxBodyBytes: config.limits.maxJsonBodyBytes }),
      ...createMcpRoutes({ config, registry, tokens: tokenStore, version: "test", serverName: "gmcp-test", getPublicBaseUrl, audit, snapshots }),
      ...createAdminRoutes({ config, tokens: tokenStore, repos: registry, audit, version: "test", instanceId, dataDir, getPublicBaseUrl }),
    },
    fetch() { return Response.json({ ok: false, error: "Not found" }, { status: 404 }); },
  });
  servers.push(server);
  const base = server.url.toString().replace(/\/$/, "");
  return { server, base, dataDir, repoRoot, tokenStore, audit };
}

describe("Phase 5 admin UI + logs", () => {
  test("GET /admin returns 200 HTML on loopback and 403 for forwarded/proxy headers", async () => {
    const { base } = await startServer();

    const ok = await fetch(`${base}/admin`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type") ?? "").toContain("text/html");
    const html = await ok.text();
    expect(html).toContain("GMcp Admin");
    expect(html).toContain('<div id="root"></div>');

    const forwarded = await fetch(`${base}/admin`, { headers: { "x-forwarded-for": "1.2.3.4" } });
    expect(forwarded.status).toBe(404);

    const tailscale = await fetch(`${base}/admin`, { headers: { "tailscale-user-login": "user@example.com" } });
    expect(tailscale.status).toBe(404);
  });

  test("GET /api/admin/logs rejects unauthorized and returns redacted tailed audit lines when authorized", async () => {
    const { base, tokenStore, audit } = await startServer();

    await audit.append({
      ts: new Date().toISOString(),
      requestId: "req-1",
      event: "tool_call",
      repoId: "demo",
      tool: "fake",
      ok: false,
      error: "Bearer at_SECRET123 gmcp_admin_ABC sec_DEF gmcp-pin-GHI",
    });

    const unauth = await fetch(`${base}/api/admin/logs`);
    expect(unauth.status).toBe(401);

    const wrong = await fetch(`${base}/api/admin/logs`, { headers: { authorization: "Bearer wrong" } });
    expect(wrong.status).toBe(401);

    const adminToken = await tokenStore.getAdminToken();
    const ok = await fetch(`${base}/api/admin/logs`, { headers: { authorization: `Bearer ${adminToken}` } });
    expect(ok.status).toBe(200);
    const json = await ok.json() as any;
    expect(json.ok).toBe(true);
    expect(typeof json.tail).toBe("string");
    expect(json.tail).toContain("req-1");
    expect(json.tail).not.toContain("at_SECRET123");
    expect(json.tail).not.toContain("gmcp_admin_ABC");
    expect(json.tail).not.toContain("sec_DEF");
    expect(json.tail).not.toContain("gmcp-pin-GHI");
    expect(json.tail).toContain("[REDACTED]");
  });

  test("fs_edit_file preserves literal $& / $1 / $$ in replacement text", async () => {
    const { base, repoRoot, tokenStore } = await startServer();
    const token = await tokenStore.issueToken({ clientId: "test", repoId: "demo", readOnly: false, resource: `${base}/mcp/demo` });

    const res = await fetch(`${base}/mcp/demo`, {
      method: "POST",
      headers: { "content-type": "application/json", "accept": "application/json, text/event-stream", "authorization": `Bearer ${token.accessToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "fs_edit_file", arguments: { path: "hello.txt", target: "PLACEHOLDER", replacement: "$& $1 $$" } } }),
    });
    expect(res.status).toBe(200);
    const msg = parseSseJson(await res.text())[0];
    const result = JSON.parse(msg.result.content[0].text);
    expect(result.ok).toBe(true);

    const content = await Bun.file(path.join(repoRoot, "hello.txt")).text();
    expect(content).toBe("hello $& $1 $$ world\n");
  });
});
