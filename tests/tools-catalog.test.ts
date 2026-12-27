import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { AuditLog } from "../src/security/audit.ts";
import { createAdminRoutes } from "../src/http/routes-admin.ts";
import { createAdminV2Routes } from "../src/http/routes-admin-v2.ts";
import { RepoEventBus } from "../src/mcp/events.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-tools-"));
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

describe("MCP tools catalog API", () => {
  test("GET /api/admin/tools and /api/admin/repos/:repoId/tools return live schema and gating reasons", async () => {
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
      id: "std",
      name: "Standard",
      path: repoDir,
      enabled: true,
      profile: "standard",
      allowWrite: true,
      allowShell: false,
    });
    await repos.upsertRepo({
      id: "pwr",
      name: "Power",
      path: repoDir,
      enabled: true,
      profile: "power",
      allowWrite: true,
      allowShell: true,
    });

    const instanceId = Bun.randomUUIDv7();
    const getPublicBaseUrl = () => config.publicBaseUrl;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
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
    const auth = { authorization: `Bearer ${adminToken}` };

    // Global catalog requires admin auth
    expect((await fetch(`${base}/api/admin/tools`)).status).toBe(401);

    const gRes = await fetch(`${base}/api/admin/tools`, { headers: auth });
    expect(gRes.status).toBe(200);
    const global = (await gRes.json()) as {
      ok: boolean;
      totalCount: number;
      tools: Array<{ name: string; description: string; group: string; availableOnRo: boolean; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown>; enabledRepos: Array<{ id: string }> }>;
      repos: Array<{ id: string; activeCount: number; roCount: number; totalCount: number }>;
    };
    expect(global.ok).toBe(true);
    expect(global.totalCount).toBe(31);
    expect(global.tools.find((t) => t.name === "fs_manage_write")).toBeUndefined();
    for (const tool of global.tools) {
      expect(tool.annotations).toBeObject();
      expect(typeof tool.annotations?.readOnlyHint).toBe("boolean");
      expect(typeof tool.annotations?.destructiveHint).toBe("boolean");
      expect(typeof tool.annotations?.idempotentHint).toBe("boolean");
      expect(typeof tool.annotations?.openWorldHint).toBe("boolean");
      if (
        tool.availableOnRo &&
        tool.name !== "checkpoint_undo" &&
        tool.name !== "harvest_clipboard_image" &&
        tool.name !== "capture_screenshot" &&
        tool.name !== "window_screenshot" &&
        tool.name !== "preview_grid"
      ) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
      }
    }
    const runCmd = global.tools.find((t) => t.name === "run_cmd");
    expect(runCmd?.group).toBe("Shell");
    expect(runCmd?.availableOnRo).toBe(false);
    expect(runCmd?.annotations?.openWorldHint).toBe(true);
    expect(runCmd?.description.length).toBeGreaterThan(10);
    expect(runCmd?.enabledRepos.map((r) => r.id)).toEqual(["pwr"]);

    const stdSum = global.repos.find((r) => r.id === "std");
    const pwrSum = global.repos.find((r) => r.id === "pwr");
    expect(stdSum?.activeCount).toBe(28);
    expect(stdSum?.roCount).toBe(18);
    expect(pwrSum?.activeCount).toBe(31);

    // Per-repo catalog shows exact gating reason for run_cmd on standard repo
    const rRes = await fetch(`${base}/api/admin/repos/std/tools`, { headers: auth });
    expect(rRes.status).toBe(200);
    const stdDetail = (await rRes.json()) as {
      activeCount: number;
      totalCount: number;
      tools: Array<{ name: string; enabled: boolean; reason?: string }>;
    };
    expect(stdDetail.activeCount).toBe(28);
    expect(stdDetail.totalCount).toBe(31);
    const stdRunCmd = stdDetail.tools.find((t) => t.name === "run_cmd");
    expect(stdRunCmd?.enabled).toBe(false);
    expect(stdRunCmd?.reason).toContain("allowShell");

    // Pausing writes clamps write & shell tools with paused reason
    await repos.setPausedWrites("pwr", true);
    const pRes = await fetch(`${base}/api/admin/repos/pwr/tools`, { headers: auth });
    const pwrPaused = (await pRes.json()) as {
      activeCount: number;
      pausedWrites: boolean;
      tools: Array<{ name: string; enabled: boolean; reason?: string }>;
    };
    expect(pwrPaused.pausedWrites).toBe(true);
    expect(pwrPaused.activeCount).toBe(18);
    expect(pwrPaused.tools.find((t) => t.name === "fs_edit_file")?.reason).toContain("paused");
  });
});
