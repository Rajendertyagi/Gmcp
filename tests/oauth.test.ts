import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { loadConfig } from "../src/config.ts";
import { OAuthStore, isAllowedRedirectUri, loadOrCreateAuthPin } from "../src/auth/oauth.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { handleHealth } from "../src/http/routes-health.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { createOAuthRoutes } from "../src/http/routes-oauth.ts";
import { closeAllSessions } from "../src/mcp/transport.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-oauth-"));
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

afterEach(async () => {
  await stopAll();
});

function parseSseJson(text: string): unknown[] {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { return [JSON.parse(trimmed)]; } catch {}
  }
  const messages: unknown[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n")
      .trim();
    if (!data) continue;
    try { messages.push(JSON.parse(data)); } catch {}
  }
  return messages;
}

function makePkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function startServer() {
  const dir = await makeTempDir();
  const dataDir = path.join(dir, "data");
  const repoRoot = path.join(dir, "repo");
  const otherRoot = path.join(dir, "other");
  await mkdir(repoRoot, { recursive: true });
  await mkdir(otherRoot, { recursive: true });
  await writeFile(path.join(repoRoot, "hello.txt"), "hello from demo\n");
  await writeFile(path.join(otherRoot, "other.txt"), "hello from other\n");

  await mkdir(dataDir, { recursive: true });
  await Bun.write(path.join(dataDir, "config.json"), JSON.stringify({
    schemaVersion: 1, port: 8788, bindHost: "127.0.0.1", publicBaseUrl: "", adminLocalOnly: true,
    defaultProfile: "standard", mcpTransportMode: "stateless", localAuthMode: "require_token", limits: {},
  }, null, 2));
  await Bun.write(path.join(dataDir, "repos.json"), JSON.stringify({
    schemaVersion: 1,
    repos: [
      { id: "demo", name: "Demo", path: repoRoot, enabled: true, profile: "standard", allowWrite: false, allowShell: false },
      { id: "other", name: "Other", path: otherRoot, enabled: true, profile: "standard", allowWrite: false, allowShell: false },
    ],
  }, null, 2));

  const { config } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
  const tokenStore = new TokenStore(dataDir); await tokenStore.load();
  const oauthStore = new OAuthStore(dataDir); await oauthStore.load();
  await loadOrCreateAuthPin(dataDir);
  const registry = new RepoRegistryStore(dataDir, tokenStore); await registry.load();
  const instanceId = Bun.randomUUIDv7();
  const getPublicBaseUrl = () => config.publicBaseUrl;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: {
      "/health": () => handleHealth({ version: "test", instanceId }),
      ...createOAuthRoutes({ oauth: oauthStore, tokens: tokenStore, repos: registry, dataDir, getPublicBaseUrl, maxBodyBytes: 2_097_152 }),
      ...createMcpRoutes({ config, registry, tokens: tokenStore, version: "test", serverName: "gmcp-test", getPublicBaseUrl }),
    },
    fetch() { return Response.json({ ok: false, error: "Not found" }, { status: 404 }); },
  });
  servers.push(server);
  const base = server.url.toString().replace(/\/$/, "");
  return { server, base, dataDir, tokenStore, oauthStore, registry, config };
}

describe("OAuth", () => {
  test("redirect URI allowlist", () => {
    expect(isAllowedRedirectUri("https://gemini.google.com/oauth/callback")).toBe(true);
    expect(isAllowedRedirectUri("https://oauth-redirect.googleusercontent.com/r/abc")).toBe(true);
    expect(isAllowedRedirectUri("http://127.0.0.1:3000/callback")).toBe(true);
    expect(isAllowedRedirectUri("http://localhost:8080/cb")).toBe(true);

    expect(isAllowedRedirectUri("https://evil.google.com/callback")).toBe(false);
    expect(isAllowedRedirectUri("https://gemini.google.com.evil.com/cb")).toBe(false);
    expect(isAllowedRedirectUri("https://example.com/cb")).toBe(false);
    expect(isAllowedRedirectUri("http://evil.com/cb")).toBe(false);
  });

  test("path-aware protected resource metadata", async () => {
    const { base } = await startServer();

    const root = await fetch(`${base}/.well-known/oauth-protected-resource`);
    expect(root.status).toBe(200);
    const rootJson = await root.json() as any;
    expect(rootJson.authorization_servers[0]).toBe(base);
    expect(rootJson.resource).toBe(`${base}/mcp`);

    const demo = await fetch(`${base}/.well-known/oauth-protected-resource/mcp/demo`);
    expect(demo.status).toBe(200);
    const demoJson = await demo.json() as any;
    expect(demoJson.resource).toBe(`${base}/mcp/demo`);
    expect(demoJson.authorization_servers[0]).toBe(base);

    const demoRo = await fetch(`${base}/.well-known/oauth-protected-resource/mcp/demo/ro`);
    expect(demoRo.status).toBe(200);
    const demoRoJson = await demoRo.json() as any;
    expect(demoRoJson.resource).toBe(`${base}/mcp/demo/ro`);
    expect(demoRoJson.authorization_servers[0]).toBe(base);
  });

  test("full DCR -> authorize (PIN) -> token (PKCE S256) -> MCP bearer access; rejects wrong repo/missing/expired", async () => {
    const { base, dataDir, oauthStore, tokenStore } = await startServer();
    const pin = (await Bun.file(path.join(dataDir, "auth_pin.txt")).text()).trim();
    expect(pin.startsWith("gmcp-pin-")).toBe(true);

    // DCR
    const regRes = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["https://gemini.google.com/oauth/callback"],
        client_name: "test",
      }),
    });
    expect(regRes.status).toBe(201);
    const reg = await regRes.json() as any;
    expect(reg.client_id).toBeString();
    expect(reg.client_secret).toBeString();
    expect(reg.grant_types).toEqual(["authorization_code", "refresh_token"]);

    // Bad redirect rejected
    const badReg = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://evil.google.com/cb"] }),
    });
    expect(badReg.status).toBe(400);

    // Authorize (GET form)
    const pkce = makePkce();
    const authUrl = new URL(`${base}/oauth/authorize`);
    authUrl.searchParams.set("client_id", reg.client_id);
    authUrl.searchParams.set("redirect_uri", "https://gemini.google.com/oauth/callback");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("state", "state123");
    authUrl.searchParams.set("scope", "mcp");
    authUrl.searchParams.set("code_challenge", pkce.challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", `${base}/mcp/demo`);
    const authPage = await fetch(authUrl);
    expect(authPage.status).toBe(200);
    const html = await authPage.text();
    expect(html).toContain("Authorize GMcp");
    expect(html).toContain("demo");

    // Approve with PIN
    const approveRes = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: reg.client_id,
        redirect_uri: "https://gemini.google.com/oauth/callback",
        state: "state123",
        scope: "mcp",
        resource: `${base}/mcp/demo`,
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        auth_pin: pin,
      }).toString(),
      redirect: "manual",
    });
    expect(approveRes.status).toBe(303);
    const location = approveRes.headers.get("location") ?? "";
    expect(location).toContain("https://gemini.google.com/oauth/callback");
    const cb = new URL(location);
    const code = cb.searchParams.get("code");
    expect(typeof code).toBe("string");
    expect(cb.searchParams.get("state")).toBe("state123");

    // Token exchange (PKCE S256)
    const tokenRes = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code!,
        redirect_uri: "https://gemini.google.com/oauth/callback",
        client_id: reg.client_id,
        client_secret: reg.client_secret,
        code_verifier: pkce.verifier,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const tokenJson = await tokenRes.json() as any;
    expect(tokenJson.access_token).toStartWith("at_");
    expect(tokenJson.refresh_token).toStartWith("rt_");
    expect(tokenJson.token_type).toBe("Bearer");
    expect(tokenJson.resource).toBe(`${base}/mcp/demo`);

    // Bearer access to /mcp/demo works
    const mcpRes = await fetch(`${base}/mcp/demo`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "accept": "application/json, text/event-stream",
        "authorization": `Bearer ${tokenJson.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(mcpRes.status).toBe(200);
    const mcpMsgs = parseSseJson(await mcpRes.text());
    const tools = (mcpMsgs[0] as any)?.result?.tools;
    expect(Array.isArray(tools)).toBe(true);

    // Wrong repo rejected (cross-repo reuse)
    const wrongRepo = await fetch(`${base}/mcp/other`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "accept": "application/json, text/event-stream",
        "authorization": `Bearer ${tokenJson.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(wrongRepo.status).toBe(401);

    // Missing token rejected
    const missing = await fetch(`${base}/mcp/demo`, {
      method: "POST",
      headers: { "content-type": "application/json", "accept": "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate") ?? "").toContain("resource_metadata=");

    // Verify tokens.json on disk never stores raw at_ or rt_ token strings!
    const rawTokensFile = await Bun.file(path.join(dataDir, "tokens.json")).text();
    expect(rawTokensFile).not.toContain(tokenJson.access_token);
    expect(rawTokensFile).not.toContain(tokenJson.refresh_token);
    expect(rawTokensFile).not.toContain("\"at_");
    expect(rawTokensFile).not.toContain("\"rt_");

    // Non-rotating refresh token (Google Gemini Persistent Linking):
    // consecutive refreshes return the exact same refresh_token and stay valid.
    const refresh1Res = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokenJson.refresh_token,
        client_id: reg.client_id,
        client_secret: reg.client_secret,
      }).toString(),
    });
    expect(refresh1Res.status).toBe(200);
    const r1 = (await refresh1Res.json()) as { access_token: string; refresh_token: string };
    expect(r1.refresh_token).toBe(tokenJson.refresh_token);
    expect(r1.access_token).not.toBe(tokenJson.access_token);

    const refresh2Res = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokenJson.refresh_token,
        client_id: reg.client_id,
        client_secret: reg.client_secret,
      }).toString(),
    });
    expect(refresh2Res.status).toBe(200);
    const r2 = (await refresh2Res.json()) as { access_token: string; refresh_token: string };
    expect(r2.refresh_token).toBe(tokenJson.refresh_token);
    expect(r2.access_token).not.toBe(r1.access_token);

    // Explicit revocation invalidates both refresh token and linked access tokens.
    await tokenStore.revokeRefreshToken(tokenJson.refresh_token);
    const afterRevoke = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokenJson.refresh_token,
        client_id: reg.client_id,
        client_secret: reg.client_secret,
      }).toString(),
    });
    expect(afterRevoke.status).toBe(400);
    const revokedAccess = await fetch(`${base}/mcp/demo`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${r2.access_token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} }),
    });
    expect(revokedAccess.status).toBe(401);

    // Legacy plaintext migration on load(): raw at_/rt_ keys get hashed in place.
    const legacyAccess = "at_legacy_plain_123";
    const legacyRefresh = "rt_legacy_plain_456";
    const migDir = await makeTempDir();
    await Bun.write(path.join(migDir, "tokens.json"), JSON.stringify({
      schemaVersion: 1,
      adminToken: "gmcp_admin_mig",
      accessTokens: {
        [legacyAccess]: { clientId: "c1", repoId: "demo", readOnly: false, resource: null, expiresAt: Date.now() + 60_000, refreshTokenId: legacyRefresh },
      },
      refreshTokens: {
        [legacyRefresh]: { clientId: "c1", repoId: "demo", readOnly: false, resource: null, expiresAt: Date.now() + 60_000 },
      },
    }));
    const migStore = new TokenStore(migDir);
    await migStore.load();
    const migratedText = await Bun.file(path.join(migDir, "tokens.json")).text();
    expect(migratedText).not.toContain(legacyAccess);
    expect(migratedText).not.toContain(legacyRefresh);
    expect((await migStore.validateAccessToken(legacyAccess, { repoId: "demo", readOnlyRoute: false })).ok).toBe(true);
    expect(await migStore.getRefreshToken(legacyRefresh)).not.toBeNull();

    // Expired code rejected
    const pkce2 = makePkce();
    const authUrl2 = new URL(`${base}/oauth/authorize`);
    authUrl2.searchParams.set("client_id", reg.client_id);
    authUrl2.searchParams.set("redirect_uri", "https://gemini.google.com/oauth/callback");
    authUrl2.searchParams.set("response_type", "code");
    authUrl2.searchParams.set("state", "s2");
    authUrl2.searchParams.set("code_challenge", pkce2.challenge);
    authUrl2.searchParams.set("code_challenge_method", "S256");
    authUrl2.searchParams.set("resource", `${base}/mcp/demo`);
    await fetch(authUrl2); // just to ensure endpoint works
    const approve2 = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: reg.client_id,
        redirect_uri: "https://gemini.google.com/oauth/callback",
        state: "s2",
        scope: "mcp",
        resource: `${base}/mcp/demo`,
        code_challenge: pkce2.challenge,
        code_challenge_method: "S256",
        auth_pin: pin,
      }).toString(),
      redirect: "manual",
    });
    const code2 = new URL(approve2.headers.get("location") ?? "https://x.test/cb").searchParams.get("code")!;
    // Force-expire the code (test-only; in-memory TTL is 10 min in prod)
    const codes = (oauthStore as any).codes as Map<string, any>;
    const rec = codes.get(code2);
    expect(rec).toBeTruthy();
    rec.expiresAt = Date.now() - 1000;
    codes.set(code2, rec);

    const expired = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code2,
        redirect_uri: "https://gemini.google.com/oauth/callback",
        client_id: reg.client_id,
        client_secret: reg.client_secret,
        code_verifier: pkce2.verifier,
      }).toString(),
    });
    expect(expired.status).toBe(400);
    const expiredJson = await expired.json() as any;
    expect(expiredJson.error).toBe("invalid_grant");
  });

  test("public PKCE client (token_endpoint_auth_method: none) works without client_secret and invalid PIN re-renders + rate-limits", async () => {
    const { base, dataDir } = await startServer();
    const pin = await loadOrCreateAuthPin(dataDir);

    // Register public PKCE client with client_name
    const regRes = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "My Public MCP App",
        token_endpoint_auth_method: "none",
        redirect_uris: ["https://gemini.google.com/oauth/callback"],
      }),
    });
    expect(regRes.status).toBe(201);
    const reg = (await regRes.json()) as {
      client_id: string;
      client_secret?: string;
      client_secret_expires_at?: number;
      client_name?: string;
      token_endpoint_auth_method: string;
    };
    expect(reg.token_endpoint_auth_method).toBe("none");
    expect(reg.client_name).toBe("My Public MCP App");
    expect(reg.client_secret).toBeUndefined();
    expect(reg.client_secret_expires_at).toBeUndefined();

    // Metadata advertises "none"
    const meta = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as {
      token_endpoint_auth_methods_supported: string[];
    };
    expect(meta.token_endpoint_auth_methods_supported).toContain("none");

    const pkce = makePkce();
    const formBase = {
      client_id: reg.client_id,
      redirect_uri: "https://gemini.google.com/oauth/callback",
      state: "pub1",
      scope: "mcp",
      resource: `${base}/mcp/demo`,
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
    };

    // Invalid PIN returns 403 with re-rendered consent form preserving hidden fields
    const bad1 = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...formBase, auth_pin: "wrong-pin" }).toString(),
    });
    expect(bad1.status).toBe(403);
    const badHtml = await bad1.text();
    expect(badHtml).toContain("Invalid PIN or expired pairing code. Try again.");
    expect(badHtml).toContain(`name="client_id" value="${reg.client_id}"`);
    expect(badHtml).toContain(`name="code_challenge" value="${pkce.challenge}"`);

    // 4 more invalid attempts (total 5) -> 6th attempt returns 429
    for (let i = 0; i < 4; i++) {
      const r = await fetch(`${base}/oauth/authorize`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...formBase, auth_pin: "wrong-pin" }).toString(),
      });
      expect(r.status).toBe(403);
    }
    const limited = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-forwarded-for": "203.0.113.10", // spoofing X-Forwarded-For must NOT bypass per-clientId limit
      },
      body: new URLSearchParams({ ...formBase, auth_pin: pin }).toString(),
    });
    expect(limited.status).toBe(429);
    expect(await limited.text()).toContain("Too many invalid PIN attempts");

    // A second registered public PKCE client proceeds normally through register -> authorize -> token -> refresh
    const reg2 = (await (
      await fetch(`${base}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Public Client 2",
          token_endpoint_auth_method: "none",
          redirect_uris: ["https://gemini.google.com/oauth/callback"],
        }),
      })
    ).json()) as { client_id: string };
    const approve = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...formBase, client_id: reg2.client_id, auth_pin: pin }).toString(),
      redirect: "manual",
    });
    expect(approve.status).toBe(303);
    const code = new URL(approve.headers.get("location")!).searchParams.get("code")!;

    // Exchange authorization_code WITHOUT client_secret
    const tokRes = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://gemini.google.com/oauth/callback",
        client_id: reg2.client_id,
        code_verifier: pkce.verifier,
      }).toString(),
    });
    expect(tokRes.status).toBe(200);
    const tok = (await tokRes.json()) as { access_token: string; refresh_token: string };
    expect(tok.access_token).toStartWith("at_");

    // Refresh WITHOUT client_secret
    const refRes = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tok.refresh_token,
        client_id: reg2.client_id,
      }).toString(),
    });
    expect(refRes.status).toBe(200);
    const ref = (await refRes.json()) as { access_token: string; refresh_token: string };
    expect(ref.refresh_token).toBe(tok.refresh_token);
    expect(ref.access_token).not.toBe(tok.access_token);
  });
});
