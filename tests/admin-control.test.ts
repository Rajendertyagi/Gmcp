import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { OAuthStore, loadOrCreateAuthPin } from "../src/auth/oauth.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { AuditLog } from "../src/security/audit.ts";
import { handleHealth } from "../src/http/routes-health.ts";
import { createAdminRoutes, guardAdminPageRequest } from "../src/http/routes-admin.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import adminHtml from "../web/dist/index.html" with { type: "text" };

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-admin-control-"));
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

async function startControlServer() {
  const dir = await makeTempDir();
  const dataDir = path.join(dir, "data");
  await mkdir(dataDir, { recursive: true });

  const { config, store: configStore } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
  const tokenStore = new TokenStore(dataDir);
  await tokenStore.load();
  const oauthStore = new OAuthStore(dataDir);
  await oauthStore.load();
  await loadOrCreateAuthPin(dataDir);
  const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
  const registry = new RepoRegistryStore(dataDir, tokenStore);
  await registry.load();
  const instanceId = Bun.randomUUIDv7();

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
      ...createAdminRoutes({
        config,
        configStore,
        oauth: oauthStore,
        tokens: tokenStore,
        repos: registry,
        audit,
        version: "test",
        instanceId,
        dataDir,
        getPublicBaseUrl: () => config.publicBaseUrl,
      }),
    },
    fetch() {
      return Response.json({ ok: false, error: "Not found" }, { status: 404 });
    },
  });
  servers.push(server);
  const base = server.url.toString().replace(/\/$/, "");
  const adminToken = await tokenStore.getAdminToken();
  return { base, dataDir, config, tokenStore, oauthStore, audit, adminToken };
}

describe("Phase 6 full Web UI control panel", () => {
  test("POST /api/admin/config applies live settings and sets restartRequired on port change", async () => {
    const { base, adminToken, config, dataDir } = await startControlServer();
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    const liveRes = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        publicBaseUrl: "https://example.test/",
        mcpTransportMode: "stateful",
        limits: { maxConcurrentCmdPerRepo: 5 },
      }),
    });
    expect(liveRes.status).toBe(200);
    const liveJson = (await liveRes.json()) as {
      ok: boolean;
      restartRequired: boolean;
      config: { publicBaseUrl: string; mcpTransportMode: string; limits: { maxConcurrentCmdPerRepo: number } };
    };
    expect(liveJson.ok).toBe(true);
    expect(liveJson.restartRequired).toBe(false);
    expect(liveJson.config.publicBaseUrl).toBe("https://example.test");
    expect(config.publicBaseUrl).toBe("https://example.test");
    expect(config.mcpTransportMode).toBe("stateful");
    expect(config.limits.maxConcurrentCmdPerRepo).toBe(5);

    const restartRes = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ port: 9999 }),
    });
    expect(restartRes.status).toBe(200);
    const restartJson = (await restartRes.json()) as { restartRequired: boolean; config: { port: number } };
    expect(restartJson.restartRequired).toBe(true);
    expect(restartJson.config.port).toBe(9999);

    const persisted = (await Bun.file(path.join(dataDir, "config.json")).json()) as {
      port: number;
      publicBaseUrl: string;
    };
    expect(persisted.port).toBe(9999);
    expect(persisted.publicBaseUrl).toBe("https://example.test");

    const badUrl = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ publicBaseUrl: "ftp://invalid" }),
    });
    expect(badUrl.status).toBe(400);
  });

  test("GET /api/admin/oauth never leaks secrets or raw tokens; revoke & remove work", async () => {
    const { base, adminToken, oauthStore, tokenStore } = await startControlServer();
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    const client = await oauthStore.createClient(["https://gemini.google.com/callback"]);
    const issued = await tokenStore.issueToken({
      clientId: client.clientId,
      repoId: "repo-1",
      readOnly: false,
      resource: "https://example.test/mcp/repo-1",
    });

    const res = await fetch(`${base}/api/admin/oauth`, { headers });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(client.clientSecret);
    expect(text).not.toContain(issued.accessToken);
    expect(text).not.toContain(issued.refreshToken);

    const data = JSON.parse(text) as {
      clients: Array<{ clientId: string }>;
      tokens: Array<{ id: string; repoId: string }>;
    };
    expect(data.clients.some((c) => c.clientId === client.clientId)).toBe(true);
    expect(data.tokens.some((t) => t.repoId === "repo-1")).toBe(true);

    const revoke = await fetch(`${base}/api/admin/tokens/revoke`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "repo", repoId: "repo-1" }),
    });
    expect(revoke.status).toBe(200);
    const revokeJson = (await revoke.json()) as { revoked: number };
    expect(revokeJson.revoked).toBe(2);
    expect(await tokenStore.validateAdminToken(adminToken)).toBe(true);

    const rmClient = await fetch(`${base}/api/admin/oauth/clients/remove`, {
      method: "POST",
      headers,
      body: JSON.stringify({ clientId: client.clientId }),
    });
    expect(rmClient.status).toBe(200);
    expect(await oauthStore.getClient(client.clientId)).toBeNull();
  });

  test("PIN reveal/rotate, admin-token rotate, and logs clear work cleanly", async () => {
    const { base, adminToken, audit } = await startControlServer();
    const headers = { authorization: `Bearer ${adminToken}` };

    const reveal = await fetch(`${base}/api/admin/pin/reveal`, { method: "POST", headers });
    expect(reveal.status).toBe(200);
    const firstPin = ((await reveal.json()) as { pin: string }).pin;
    expect(firstPin.startsWith("gmcp-pin-")).toBe(true);

    const rotatedPinRes = await fetch(`${base}/api/admin/pin/rotate`, { method: "POST", headers });
    expect(rotatedPinRes.status).toBe(200);
    const secondPin = ((await rotatedPinRes.json()) as { pin: string }).pin;
    expect(secondPin).not.toBe(firstPin);

    await audit.append({ ts: new Date().toISOString(), requestId: "r1", event: "test", ok: true });
    const cleared = await fetch(`${base}/api/admin/logs/clear`, { method: "POST", headers });
    expect(cleared.status).toBe(200);
    expect(await audit.tail(4096)).toBe("");

    const rotatedAdminRes = await fetch(`${base}/api/admin/admin-token/rotate`, { method: "POST", headers });
    expect(rotatedAdminRes.status).toBe(200);
    const newAdmin = ((await rotatedAdminRes.json()) as { adminToken: string }).adminToken;
    expect(newAdmin).not.toBe(adminToken);

    const oldRes = await fetch(`${base}/api/admin/state`, { headers });
    expect(oldRes.status).toBe(401);
    const newRes = await fetch(`${base}/api/admin/state`, { headers: { authorization: `Bearer ${newAdmin}` } });
    expect(newRes.status).toBe(200);
  });

  test("first run persists tokens.json and oauth.json to disk", async () => {
    const { dataDir } = await startControlServer();
    expect(await Bun.file(path.join(dataDir, "tokens.json")).exists()).toBe(true);
    expect(await Bun.file(path.join(dataDir, "oauth.json")).exists()).toBe(true);
    expect(await Bun.file(path.join(dataDir, "config.json")).exists()).toBe(true);
    expect(await Bun.file(path.join(dataDir, "repos.json")).exists()).toBe(true);
    expect(await Bun.file(path.join(dataDir, "auth_pin.txt")).exists()).toBe(true);
  });

  test("GET /admin serves bundled shadcn SPA shell", async () => {
    const { base } = await startControlServer();
    const res = await fetch(`${base}/admin`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("GMcp Admin");
    expect(html).toContain('<div id="root"></div>');
    expect(html).toContain('class="dark"');
  });
});
