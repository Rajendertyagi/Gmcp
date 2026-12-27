import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { OAuthStore, isAllowedRedirectUri, loadOrCreateAuthPin } from "../src/auth/oauth.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { AuditLog } from "../src/security/audit.ts";
import { createAdminRoutes } from "../src/http/routes-admin.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { createOAuthRoutes } from "../src/http/routes-oauth.ts";
import { closeAllSessions } from "../src/mcp/transport.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-universal-"));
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

async function startServer() {
  const dir = await makeTempDir();
  const dataDir = path.join(dir, "data");
  const repoDir = path.join(dir, "repo");
  await mkdir(dataDir, { recursive: true });
  await mkdir(repoDir, { recursive: true });

  const { config, store: configStore } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
  const tokens = new TokenStore(dataDir);
  await tokens.load();
  const oauth = new OAuthStore(dataDir);
  await oauth.load();
  await loadOrCreateAuthPin(dataDir);
  const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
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
      ...createOAuthRoutes({
        oauth,
        tokens,
        repos,
        dataDir,
        getPublicBaseUrl,
        getAllowedRedirectHosts: () => config.allowedRedirectHosts,
        maxBodyBytes: config.limits.maxJsonBodyBytes,
      }),
      ...createMcpRoutes({
        config,
        registry: repos,
        tokens,
        version: "test",
        serverName: "gmcp-test",
        getPublicBaseUrl,
        audit,
      }),
      ...createAdminRoutes({
        config,
        configStore,
        oauth,
        tokens,
        repos,
        audit,
        version: "test",
        instanceId,
        dataDir,
        getPublicBaseUrl,
      }),
    },
    fetch() {
      return Response.json({ ok: false, error: "Not found" }, { status: 404 });
    },
  });
  servers.push(server);
  const base = server.url.toString().replace(/\/$/, "");
  const adminToken = await tokens.getAdminToken();
  return { base, dataDir, config, adminToken };
}

describe("Phase 7 universal MCP client compatibility", () => {
  test("default redirect allowlist supports Gemini, Claude, ChatGPT, and loopback", () => {
    expect(isAllowedRedirectUri("https://gemini.google.com/callback")).toBe(true);
    expect(isAllowedRedirectUri("https://oauth-redirect.googleusercontent.com/r/abc")).toBe(true);
    expect(isAllowedRedirectUri("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(isAllowedRedirectUri("https://claude.com/api/mcp/auth_callback")).toBe(true);
    expect(isAllowedRedirectUri("https://chatgpt.com/connector_platform_oauth_redirect")).toBe(true);
    expect(isAllowedRedirectUri("http://127.0.0.1:4321/cb")).toBe(true);
    expect(isAllowedRedirectUri("http://localhost:4321/cb")).toBe(true);
    expect(isAllowedRedirectUri("https://evil.example.com/cb")).toBe(false);
    expect(isAllowedRedirectUri("https://evil.google.com/cb")).toBe(false);
    expect(isAllowedRedirectUri("https://custom.example.com/cb", ["custom.example.com"])).toBe(true);
  });

  test("OAuth metadata advertises RFC 9207 iss and authorize callback includes iss", async () => {
    const { base, dataDir, adminToken } = await startServer();

    const meta = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as {
      authorization_response_iss_parameter_supported?: boolean;
    };
    expect(meta.authorization_response_iss_parameter_supported).toBe(true);

    const dcr = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }),
    });
    expect(dcr.status).toBe(201);
    const client = (await dcr.json()) as { client_id: string };

    const pin = ((await (await fetch(`${base}/api/admin/pin/reveal`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}` },
    })).json()) as { pin: string }).pin;

    const challenge = createHash("sha256").update("verifier_0123456789abcdefghijklmnopqrstuvwxyz").digest("base64url");
    const authRes = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        state: "s1",
        scope: "mcp",
        resource: `${base}/mcp/demo`,
        code_challenge: challenge,
        code_challenge_method: "S256",
        auth_pin: pin,
      }),
    });
    expect(authRes.status).toBe(303);
    const loc = new URL(authRes.headers.get("location") ?? "");
    expect(loc.searchParams.get("iss")).toBe(base);
    expect(loc.searchParams.get("state")).toBe("s1");
    expect(dataDir.length).toBeGreaterThan(0);
  });

  test("POST /api/admin/tokens/create mints static bearer token for local MCP clients", async () => {
    const { base, adminToken } = await startServer();

    const createRes = await fetch(`${base}/api/admin/tokens/create`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ repoId: "demo", readOnly: true, ttlDays: 30 }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { accessToken: string; readOnly: boolean; repoId: string };
    expect(created.accessToken.startsWith("at_")).toBe(true);
    expect(created.readOnly).toBe(true);

    // Works on /ro, rejected on write route.
    const roRes = await fetch(`${base}/mcp/demo/ro`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${created.accessToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(roRes.status).toBe(200);

    const rwRes = await fetch(`${base}/mcp/demo`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${created.accessToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(rwRes.status).toBe(401);
  });

  test("MCP CORS OPTIONS preflight and Origin validation", async () => {
    const { base, adminToken } = await startServer();

    // Loopback Origin allowed on OPTIONS.
    const preflightOk = await fetch(`${base}/mcp/demo`, {
      method: "OPTIONS",
      headers: { origin: "http://localhost:6274" },
    });
    expect(preflightOk.status).toBe(204);
    expect(preflightOk.headers.get("access-control-allow-origin")).toBe("http://localhost:6274");

    // Disallowed external Origin rejected with 403.
    const blocked = await fetch(`${base}/mcp/demo`, {
      method: "OPTIONS",
      headers: { origin: "https://evil.example.com" },
    });
    expect(blocked.status).toBe(403);

    // Adding to allowedCorsOrigins permits it live.
    await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ allowedCorsOrigins: ["https://inspector.example.com"] }),
    });
    const allowed = await fetch(`${base}/mcp/demo`, {
      method: "OPTIONS",
      headers: { origin: "https://inspector.example.com" },
    });
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://inspector.example.com");
  });
});
