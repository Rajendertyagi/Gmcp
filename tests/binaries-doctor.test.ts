import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { OAuthStore } from "../src/auth/oauth.ts";
import { AuditLog } from "../src/security/audit.ts";
import { RepoEventBus } from "../src/mcp/events.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { createAdminV2Routes } from "../src/http/routes-admin-v2.ts";
import { createOAuthRoutes } from "../src/http/routes-oauth.ts";
import {
  buildSearchPath,
  resetBinaryCacheForTest,
  resolveBinary,
  resolveShell,
} from "../src/ops/binaries.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-bin-doc-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  resetBinaryCacheForTest();
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.stop(true);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Subset 5: binary discovery & doctor", () => {
  test("resolveBinary does not permanently cache null and finds newly added executables", async () => {
    resetBinaryCacheForTest();
    const dir = await makeTempDir();
    const binName = process.platform === "win32" ? "gmcp-fake-tool.exe" : "gmcp-fake-tool";
    const env = { PATH: dir, LOCALAPPDATA: "", USERPROFILE: "" };

    // Missing initially -> null
    expect(resolveBinary("gmcp-fake-tool", env)).toBeNull();

    // Install after first probe -> must be found immediately on next call
    await writeFile(path.join(dir, binName), "binary");
    const found = resolveBinary("gmcp-fake-tool", env);
    expect(found).not.toBeNull();
    expect(found!.toLowerCase()).toContain("gmcp-fake-tool");

    // buildSearchPath deduplicates entries
    const sp = buildSearchPath({ PATH: `${dir}${path.delimiter}${dir}`, LOCALAPPDATA: "", USERPROFILE: "" });
    const count = sp.split(path.delimiter).filter((p) => p.toLowerCase() === dir.toLowerCase()).length;
    expect(count).toBe(1);

    // resolveShell finds a real shell on this host
    const shell = resolveShell();
    expect(shell).not.toBeNull();
  });

  test("GET /api/admin/doctor includes Tool binaries and OAuth discovery checks", async () => {
    const dir = await makeTempDir();
    const { config, store: configStore } = await loadConfig(dir, { GMCP_BIND_HOST: "127.0.0.1" });
    const tokens = new TokenStore(dir);
    await tokens.load();
    const adminToken = await tokens.getAdminToken();
    const oauth = new OAuthStore(dir);
    await oauth.load();
    const repos = new RepoRegistryStore(dir, tokens);
    await repos.load();
    const audit = new AuditLog(dir, () => config.limits.maxAuditFileBytes);
    const events = new RepoEventBus();
    const instanceId = Bun.randomUUIDv7();

    let publicBaseUrl = "";
    const oauthRoutes = createOAuthRoutes({
      oauth,
      tokens,
      repos,
      dataDir: dir,
      getPublicBaseUrl: () => publicBaseUrl,
      getAllowedRedirectHosts: () => config.allowedRedirectHosts,
      maxBodyBytes: config.limits.maxJsonBodyBytes,
    });
    const adminV2 = createAdminV2Routes({
      config,
      configStore,
      repos,
      tokens,
      oauth,
      audit,
      events,
      snapshots: new SnapshotStore(dir),
      version: "test",
      serverName: "gmcp",
      instanceId,
      dataDir: dir,
      getPublicBaseUrl: () => publicBaseUrl,
    });

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        "/health": () => Response.json({ ok: true, name: "gmcp", version: "test", instanceId }),
        ...oauthRoutes,
        ...adminV2,
      },
      fetch() {
        return new Response("no", { status: 404 });
      },
    });
    servers.push(server);
    publicBaseUrl = server.url.toString().replace(/\/$/, "");

    const res = await fetch(`${publicBaseUrl}/api/admin/doctor`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      checks: Array<{ name: string; status: string; detail: string }>;
    };
    expect(body.ok).toBe(true);

    const binCheck = body.checks.find((c) => c.name === "Tool binaries");
    expect(binCheck).toBeDefined();
    expect(binCheck!.detail).toContain("git=");
    expect(binCheck!.detail).toContain("rg=");
    expect(binCheck!.detail).toContain("shell=");

    const oauthCheck = body.checks.find((c) => c.name === "OAuth discovery");
    expect(oauthCheck).toBeDefined();
    expect(oauthCheck!.status).toBe("ok");
    expect(oauthCheck!.detail).toContain("/.well-known/oauth-authorization-server");
  });
});
