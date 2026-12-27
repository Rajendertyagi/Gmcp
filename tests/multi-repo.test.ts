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
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { checkPublicHealth } from "../src/tunnel/health-check.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-multi-"));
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

function parseSseJson(text: string): any[] {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { return [JSON.parse(trimmed)]; } catch {}
  }
  const messages: any[] = [];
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

async function mcpCall(base: string, repoId: string, token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}/mcp/${repoId}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "accept": "application/json, text/event-stream",
      "authorization": `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  const msgs = parseSseJson(text);
  return { status: res.status, msg: msgs[0], text };
}

async function startServer() {
  const dir = await makeTempDir();
  const dataDir = path.join(dir, "data");
  const repoA = path.join(dir, "repo-a");
  const repoB = path.join(dir, "repo-b");
  await mkdir(repoA, { recursive: true });
  await mkdir(repoB, { recursive: true });
  await writeFile(path.join(repoA, "a.txt"), "alpha only\n");
  await writeFile(path.join(repoB, "b.txt"), "bravo only\n");

  await mkdir(dataDir, { recursive: true });
  await Bun.write(path.join(dataDir, "config.json"), JSON.stringify({
    schemaVersion: 1, port: 8788, bindHost: "127.0.0.1", publicBaseUrl: "", adminLocalOnly: true,
    defaultProfile: "standard", mcpTransportMode: "stateless", limits: {},
  }, null, 2));
  await Bun.write(path.join(dataDir, "repos.json"), JSON.stringify({
    schemaVersion: 1,
    repos: [
      { id: "repo-a", name: "Repo A", path: repoA, enabled: true, profile: "standard", allowWrite: false, allowShell: false },
      { id: "repo-b", name: "Repo B", path: repoB, enabled: true, profile: "standard", allowWrite: false, allowShell: false },
    ],
  }, null, 2));

  const { config } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
  const tokenStore = new TokenStore(dataDir); await tokenStore.load();
  const oauthStore = new OAuthStore(dataDir); await oauthStore.load();
  await loadOrCreateAuthPin(dataDir);
  const registry = new RepoRegistryStore(dataDir, tokenStore); await registry.load();
  const instanceId = Bun.randomUUIDv7();
  const getPublicBaseUrl = () => config.publicBaseUrl;

  const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: {
      "/health": () => handleHealth({ version: "test", instanceId }),
      ...createOAuthRoutes({ oauth: oauthStore, tokens: tokenStore, repos: registry, dataDir, getPublicBaseUrl, maxBodyBytes: 2_097_152 }),
      ...createMcpRoutes({ config, registry, tokens: tokenStore, version: "test", serverName: "gmcp-test", getPublicBaseUrl, audit }),
      ...createAdminRoutes({ config, tokens: tokenStore, repos: registry, audit, version: "test", instanceId, dataDir, getPublicBaseUrl }),
    },
    fetch() { return Response.json({ ok: false, error: "Not found" }, { status: 404 }); },
  });
  servers.push(server);
  const base = server.url.toString().replace(/\/$/, "");
  return { server, base, dataDir, tokenStore, oauthStore, registry, config, instanceId, repoA, repoB };
}

describe("Phase 3 multi-repo + admin + tunnel", () => {
  test("repo isolation: repo-a and repo-b only see their own files", async () => {
    const { base, tokenStore } = await startServer();
    const tokA = await tokenStore.issueToken({ clientId: "test", repoId: "repo-a", readOnly: false, resource: `${base}/mcp/repo-a` });
    const tokB = await tokenStore.issueToken({ clientId: "test", repoId: "repo-b", readOnly: false, resource: `${base}/mcp/repo-b` });

    const readA = await mcpCall(base, "repo-a", tokA.accessToken, "fs_read_batch", { paths: ["a.txt"] });
    expect(readA.status).toBe(200);
    const readAJson = JSON.parse(readA.msg.result.content[0].text);
    expect(readAJson.results[0].ok).toBe(true);
    expect(readAJson.results[0].content).toContain("alpha only");

    const readAasB = await mcpCall(base, "repo-a", tokA.accessToken, "fs_read_batch", { paths: ["b.txt"] });
    const readAasBJson = JSON.parse(readAasB.msg.result.content[0].text);
    expect(readAasBJson.results[0].ok).toBe(false);

    const readB = await mcpCall(base, "repo-b", tokB.accessToken, "fs_read_batch", { paths: ["b.txt"] });
    const readBJson = JSON.parse(readB.msg.result.content[0].text);
    expect(readBJson.results[0].ok).toBe(true);
    expect(readBJson.results[0].content).toContain("bravo only");

    const searchA = await mcpCall(base, "repo-a", tokA.accessToken, "search_files", { pattern: "*.txt" });
    const searchAJson = JSON.parse(searchA.msg.result.content[0].text);
    expect(searchAJson.matches.map((m: any) => m.path)).toEqual(["a.txt"]);

    const searchB = await mcpCall(base, "repo-b", tokB.accessToken, "search_files", { pattern: "*.txt" });
    const searchBJson = JSON.parse(searchB.msg.result.content[0].text);
    expect(searchBJson.matches.map((m: any) => m.path)).toEqual(["b.txt"]);
  });

  test("disabling repo-a returns 404 and revokes its tokens while repo-b keeps working", async () => {
    const { base, tokenStore, registry } = await startServer();
    const tokA = await tokenStore.issueToken({ clientId: "test", repoId: "repo-a", readOnly: false, resource: `${base}/mcp/repo-a` });
    const tokB = await tokenStore.issueToken({ clientId: "test", repoId: "repo-b", readOnly: false, resource: `${base}/mcp/repo-b` });

    const before = await mcpCall(base, "repo-a", tokA.accessToken, "search_files", { pattern: "*.txt" });
    expect(before.status).toBe(200);

    await registry.setRepoEnabled("repo-a", false);

    const after = await mcpCall(base, "repo-a", tokA.accessToken, "search_files", { pattern: "*.txt" });
    expect(after.status).toBe(401); // token revoked by disable

    // Even a fresh token for disabled repo should be blocked by 404 (repo disabled) once issued? 
    // But we don't issue new token; the requirement states disable revokes tokens and returns 404.
    // Use a fresh token to observe 404 specifically.
    const freshA = await tokenStore.issueToken({ clientId: "test", repoId: "repo-a", readOnly: false, resource: `${base}/mcp/repo-a` });
    const afterFresh = await mcpCall(base, "repo-a", freshA.accessToken, "search_files", { pattern: "*.txt" });
    expect(afterFresh.status).toBe(404);

    const stillB = await mcpCall(base, "repo-b", tokB.accessToken, "search_files", { pattern: "*.txt" });
    expect(stillB.status).toBe(200);
    const stillBJson = JSON.parse(stillB.msg.result.content[0].text);
    expect(stillBJson.matches[0].path).toBe("b.txt");
  });

  test("admin API rejects forwarded/proxy headers and missing/wrong token", async () => {
    const { base, tokenStore } = await startServer();
    const adminToken = await tokenStore.getAdminToken();

    const ok = await fetch(`${base}/api/admin/state`, { headers: { authorization: `Bearer ${adminToken}` } });
    expect(ok.status).toBe(200);
    const okJson = await ok.json() as any;
    expect(okJson.ok).toBe(true);
    expect(okJson.repos.length).toBe(2);

    const forwarded = await fetch(`${base}/api/admin/state`, { headers: { authorization: `Bearer ${adminToken}`, "x-forwarded-for": "1.2.3.4" } });
    expect(forwarded.status).toBe(404);

    const tailscale = await fetch(`${base}/api/admin/state`, { headers: { authorization: `Bearer ${adminToken}`, "tailscale-user-login": "user@example.com" } });
    expect(tailscale.status).toBe(404);

    const missing = await fetch(`${base}/api/admin/state`);
    expect(missing.status).toBe(401);

    const wrong = await fetch(`${base}/api/admin/state`, { headers: { authorization: "Bearer wrong" } });
    expect(wrong.status).toBe(401);
  });

  test("checkPublicHealth reports ok on matching instanceId and mismatch on different id", async () => {
    const { base, instanceId } = await startServer();

    const ok = await checkPublicHealth(base, instanceId, 2000);
    expect(ok.configured).toBe(true);
    expect(ok.ok).toBe(true);
    expect(ok.matchedInstance).toBe(true);
    expect(ok.statusCode).toBe(200);

    const mismatch = await checkPublicHealth(base, "other-instance", 2000);
    expect(mismatch.configured).toBe(true);
    expect(mismatch.ok).toBe(false);
    expect(mismatch.matchedInstance).toBe(false);
    expect(mismatch.reason).toContain("mismatch");

    const unconfigured = await checkPublicHealth("", instanceId, 2000);
    expect(unconfigured.configured).toBe(false);
    expect(unconfigured.ok).toBe(false);
  });
});
