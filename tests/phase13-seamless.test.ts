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
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-p13-"));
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

async function startServer() {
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
    allowWrite: false,
    allowShell: false,
  });

  const instanceId = Bun.randomUUIDv7();
  const getPublicBaseUrl = () => config.publicBaseUrl;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: {
      ...createMcpRoutes({ config, registry: repos, tokens, version: "test", serverName: "gmcp-test", getPublicBaseUrl, audit, events, snapshots }),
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
  return { base, adminToken };
}

describe("Phase 13 seamless always-on & localAuthMode", () => {
  test("loopback_open allows direct localhost without token, blocks proxied/tailscale/invalid-token", async () => {
    const { base, adminToken } = await startServer();
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const h = { "content-type": "application/json", accept: "application/json, text/event-stream" };

    // Direct loopback allowed with zero token.
    const localOk = await fetch(`${base}/mcp/demo`, { method: "POST", headers: h, body });
    expect(localOk.status).toBe(200);

    // Proxied/tunneled headers still strictly require OAuth/Bearer.
    const xff = await fetch(`${base}/mcp/demo`, { method: "POST", headers: { ...h, "x-forwarded-for": "1.2.3.4" }, body });
    expect(xff.status).toBe(401);

    const ts = await fetch(`${base}/mcp/demo`, { method: "POST", headers: { ...h, "tailscale-user-login": "u@example.com" }, body });
    expect(ts.status).toBe(401);

    // Cloudflare / nginx / CDN proxy headers must also be rejected on both MCP loopback_open and Admin routes.
    for (const [hdr, val] of [
      ["cf-connecting-ip", "203.0.113.10"],
      ["x-real-ip", "203.0.113.11"],
      ["x-forwarded-proto", "https"],
      ["true-client-ip", "203.0.113.12"],
    ] as const) {
      const mcpRes = await fetch(`${base}/mcp/demo`, { method: "POST", headers: { ...h, [hdr]: val }, body });
      expect(mcpRes.status).toBe(401);
      const adminRes = await fetch(`${base}/api/admin/state`, {
        headers: { authorization: `Bearer ${adminToken}`, [hdr]: val },
      });
      expect(adminRes.status).toBe(404);
    }

    // Explicit wrong token is still rejected.
    const badTok = await fetch(`${base}/mcp/demo`, { method: "POST", headers: { ...h, authorization: "Bearer wrong" }, body });
    expect(badTok.status).toBe(401);

    // Switching live to require_token immediately blocks unauthenticated loopback.
    await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ localAuthMode: "require_token" }),
    });
    const strict = await fetch(`${base}/mcp/demo`, { method: "POST", headers: h, body });
    expect(strict.status).toBe(401);
  });

  test("stateless MCP returns 405 immediately for GET and DELETE", async () => {
    const { base } = await startServer();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 2000);
    try {
      const getRes = await fetch(`${base}/mcp/demo`, {
        method: "GET",
        headers: { accept: "text/event-stream" },
        signal: ac.signal,
      });
      expect(getRes.status).toBe(405);
      expect(getRes.headers.get("allow")).toBe("POST");

      const delRes = await fetch(`${base}/mcp/demo`, {
        method: "DELETE",
        signal: ac.signal,
      });
      expect(delRes.status).toBe(405);
      expect(delRes.headers.get("allow")).toBe("POST");
    } finally {
      clearTimeout(timer);
    }
  });

  test("GET /api/admin/autostart returns structured status", async () => {
    const { base, adminToken } = await startServer();
    const res = await fetch(`${base}/api/admin/autostart`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; autostart: { supported: boolean; taskName: string; targetPath: string } };
    expect(json.ok).toBe(true);
    expect(json.autostart.taskName).toBe("GMcp");
    expect(json.autostart.targetPath.length).toBeGreaterThan(0);
  });
});
