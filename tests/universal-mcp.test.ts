import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { loadOrCreateAuthPin, OAuthStore, parseResourceBinding } from "../src/auth/oauth.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { AuditLog } from "../src/security/audit.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { createOAuthRoutes } from "../src/http/routes-oauth.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { createAdminRoutes } from "../src/http/routes-admin.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-umcp-"));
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

function makePkce() {
  const verifier = "verifier-universal-mcp-test-0123456789abcdef";
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function setupEnv() {
  const dir = await makeTempDir();
  const dataDir = path.join(dir, "data");
  const alphaDir = path.join(dir, "alpha");
  const betaDir = path.join(dir, "beta");
  await mkdir(dataDir, { recursive: true });
  await mkdir(alphaDir, { recursive: true });
  await mkdir(betaDir, { recursive: true });
  await writeFile(path.join(alphaDir, "id.txt"), "ALPHA_CONTENT\n");
  await writeFile(path.join(betaDir, "id.txt"), "BETA_CONTENT\n");

  const { config, store: configStore } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
  config.localAuthMode = "require_token";
  const tokens = new TokenStore(dataDir);
  await tokens.load();
  const oauth = new OAuthStore(dataDir);
  await oauth.load();
  const pin = await loadOrCreateAuthPin(dataDir);
  const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
  const registry = new RepoRegistryStore(dataDir, tokens);
  await registry.load();
  await registry.upsertRepo({
    id: "alpha",
    name: "Alpha",
    path: alphaDir,
    enabled: true,
    profile: "power",
    allowWrite: true,
    allowShell: false,
  });
  await registry.upsertRepo({
    id: "beta",
    name: "Beta",
    path: betaDir,
    enabled: true,
    profile: "standard",
    allowWrite: true,
    allowShell: false,
  });

  const instanceId = Bun.randomUUIDv7();
  let baseUrl = "";
  const getPublicBaseUrl = () => baseUrl;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: {
      ...createOAuthRoutes({
        oauth,
        tokens,
        repos: registry,
        dataDir,
        getPublicBaseUrl,
        getAllowedRedirectHosts: () => config.allowedRedirectHosts,
        maxBodyBytes: config.limits.maxJsonBodyBytes,
      }),
      ...createMcpRoutes({
        config,
        registry,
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
        repos: registry,
        audit,
        version: "test",
        instanceId,
        dataDir,
        getPublicBaseUrl,
      }),
    },
    fetch() {
      return new Response("no", { status: 404 });
    },
  });
  servers.push(server);
  baseUrl = server.url.toString().replace(/\/$/, "");
  const adminToken = await tokens.getAdminToken();
  return { base: baseUrl, dataDir, pin, tokens, oauth, registry, config, adminToken };
}

async function mcpPost(base: string, route: string, token: string, body: Record<string, unknown>) {
  return fetch(`${base}${route}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
}

describe("Universal single-connector /mcp & /mcp/ro", () => {
  test("parseResourceBinding handles /mcp, /mcp/ro, /mcp/:repoId, and /mcp/:repoId/ro", () => {
    expect(parseResourceBinding("https://ex.ts.net/mcp", "https://ex.ts.net")).toEqual({
      repoId: null,
      readOnly: false,
      resource: "https://ex.ts.net/mcp",
    });
    expect(parseResourceBinding("https://ex.ts.net/mcp/ro", "https://ex.ts.net")).toEqual({
      repoId: null,
      readOnly: true,
      resource: "https://ex.ts.net/mcp/ro",
    });
    expect(parseResourceBinding("https://ex.ts.net/mcp/alpha", "https://ex.ts.net")).toEqual({
      repoId: "alpha",
      readOnly: false,
      resource: "https://ex.ts.net/mcp/alpha",
    });
    expect(parseResourceBinding("https://ex.ts.net/mcp/alpha/ro", "https://ex.ts.net")).toEqual({
      repoId: "alpha",
      readOnly: true,
      resource: "https://ex.ts.net/mcp/alpha/ro",
    });
  });

  test("OAuth /mcp flow issues universal token, rejects pinned token on /mcp, routes activeRepoId + repo override + /ro", async () => {
    const { base, pin, tokens, adminToken } = await setupEnv();

    // Protected resource metadata for /mcp and /mcp/ro
    const prmRw = (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()) as { resource: string };
    const prmRo = (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp/ro`)).json()) as { resource: string };
    expect(prmRw.resource).toBe(`${base}/mcp`);
    expect(prmRo.resource).toBe(`${base}/mcp/ro`);

    // Register public PKCE client & run full OAuth flow for universal /mcp
    const reg = (await (
      await fetch(`${base}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Universal Client",
          token_endpoint_auth_method: "none",
          redirect_uris: ["https://gemini.google.com/oauth/callback"],
        }),
      })
    ).json()) as { client_id: string };

    const pkce = makePkce();
    const consent = await fetch(
      `${base}/oauth/authorize?client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent("https://gemini.google.com/oauth/callback")}&state=u1&scope=mcp&resource=${encodeURIComponent(`${base}/mcp`)}&code_challenge=${encodeURIComponent(pkce.challenge)}&code_challenge_method=S256`,
    );
    expect(consent.status).toBe(200);
    expect(await consent.text()).toContain("All enabled repos (explicit repo required per call)");

    const approve = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: reg.client_id,
        redirect_uri: "https://gemini.google.com/oauth/callback",
        state: "u1",
        scope: "mcp",
        resource: `${base}/mcp`,
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        auth_pin: pin,
      }).toString(),
      redirect: "manual",
    });
    expect(approve.status).toBe(303);
    const code = new URL(approve.headers.get("location")!).searchParams.get("code")!;

    const tokJson = (await (
      await fetch(`${base}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: "https://gemini.google.com/oauth/callback",
          client_id: reg.client_id,
          code_verifier: pkce.verifier,
        }).toString(),
      })
    ).json()) as { access_token: string; resource: string };
    expect(tokJson.resource).toBe(`${base}/mcp`);

    // Repo-pinned token MUST be rejected on /mcp (401)
    const pinned = await tokens.issueToken({
      clientId: reg.client_id,
      repoId: "alpha",
      readOnly: false,
      resource: `${base}/mcp/alpha`,
      scope: "mcp",
    });
    const pinnedOnUniversal = await mcpPost(base, "/mcp", pinned.accessToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    expect(pinnedOnUniversal.status).toBe(401);
    expect(pinnedOnUniversal.headers.get("www-authenticate") ?? "").toContain("/.well-known/oauth-protected-resource/mcp");

    // list_repos works on /mcp
    const listRes = await mcpPost(base, "/mcp", tokJson.access_token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_repos", arguments: {} },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { result: { content: Array<{ text: string }> } };
    const parsedList = JSON.parse(listBody.result.content[0]!.text) as {
      routeReadOnly: boolean;
      repos: Array<{ id: string; pausedWrites: boolean; allowWrite: boolean; allowShell: boolean }>;
    };
    expect(parsedList.routeReadOnly).toBe(false);
    expect(parsedList.repos.map((r) => r.id)).toEqual(["alpha", "beta"]);
    expect(typeof parsedList.repos[0]!.pausedWrites).toBe("boolean");

    // Omitting repo returns an actionable MCP tool error (isError: true, HTTP 200, preserved id)
    const missingRepoRes = await mcpPost(base, "/mcp", tokJson.access_token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "fs_read_batch", arguments: { paths: ["id.txt"], includeLineIds: false } },
    });
    expect(missingRepoRes.status).toBe(200);
    const missingRepoJson = (await missingRepoRes.json()) as {
      id: number;
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    expect(missingRepoJson.id).toBe(3);
    expect(missingRepoJson.result.isError).toBe(true);
    expect(missingRepoJson.result.content[0]!.text).toContain("Missing required argument 'repo'");

    // Passing repo:"alpha" targets alpha explicitly
    const readAlpha = (await (
      await mcpPost(base, "/mcp", tokJson.access_token, {
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: { name: "fs_read_batch", arguments: { paths: ["id.txt"], includeLineIds: false, repo: "alpha" } },
      })
    ).json()) as { result: { content: Array<{ text: string }> } };
    expect(readAlpha.result.content[0]!.text).toContain("ALPHA_CONTENT");

    // Passing repo:"beta" targets beta explicitly
    const readBeta = (await (
      await mcpPost(base, "/mcp", tokJson.access_token, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "fs_read_batch", arguments: { paths: ["id.txt"], includeLineIds: false, repo: "beta" } },
      })
    ).json()) as { result: { content: Array<{ text: string }> } };
    expect(readBeta.result.content[0]!.text).toContain("BETA_CONTENT");

    // Unknown repo argument returns actionable MCP tool error (HTTP 200, isError: true, preserved id)
    const readMissing = await mcpPost(base, "/mcp", tokJson.access_token, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "fs_read_batch", arguments: { paths: ["id.txt"], repo: "nope" } },
    });
    expect(readMissing.status).toBe(200);
    const readMissingJson = (await readMissing.json()) as {
      id: number;
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    expect(readMissingJson.id).toBe(5);
    expect(readMissingJson.result.isError).toBe(true);
    expect(readMissingJson.result.content[0]!.text).toContain('Unknown repository "nope"');

    // /api/admin/config rejects unknown activeRepoId (400)
    const badCfg = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ activeRepoId: "does-not-exist" }),
    });
    expect(badCfg.status).toBe(400);

    // Switch activeRepoId to beta -> MCP still ignores activeRepoId and routes strictly by explicit repo
    const okCfg = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ activeRepoId: "beta" }),
    });
    expect(okCfg.status).toBe(200);

    const readAfterSwitch = (await (
      await mcpPost(base, "/mcp", tokJson.access_token, {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "fs_read_batch", arguments: { paths: ["id.txt"], includeLineIds: false, repo: "alpha" } },
      })
    ).json()) as { result: { content: Array<{ text: string }> } };
    expect(readAfterSwitch.result.content[0]!.text).toContain("ALPHA_CONTENT");

    // /mcp/ro hides write tools
    const roList = (await (
      await mcpPost(base, "/mcp/ro", tokJson.access_token, {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/list",
        params: {},
      })
    ).json()) as { result: { tools: Array<{ name: string }> } };
    const roNames = roList.result.tools.map((t) => t.name);
    expect(roNames).toContain("list_repos");
    expect(roNames).toContain("fs_read_batch");
    expect(roNames).not.toContain("fs_write_batch");
    expect(roNames).not.toContain("fs_edit_file");
  });
});
