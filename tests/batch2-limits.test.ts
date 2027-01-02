import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG, LIMIT_SPECS, parseConfigFile, validateLimitsPatch } from "../src/config.ts";
import { createAdminRoutes } from "../src/http/routes-admin.ts";
import { createAdminGitRoutes } from "../src/http/routes-git.ts";
import { GitApprovalQueue } from "../src/git/approvals.ts";
import { GitService } from "../src/git/service.ts";
import { readSupervisorLimitsFromSqlite, DEFAULT_MAX_CRASH_RESTARTS, DEFAULT_RESTART_DELAY_MS, DEFAULT_STABLE_UPTIME_MS } from "../src/ops/supervisor.ts";
import { GmcpDatabase } from "../src/store/database.ts";
import { GMCP_DB_FILENAME } from "../src/store/schema.ts";
import { startGmcpServer, type GmcpServerHandle } from "../src/server.ts";
import { closeAllTestStores, openTestStoresInDir } from "./helpers/sqlite-test-env.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const startedServers: GmcpServerHandle[] = [];

async function makeTempDir(prefix = "gmcp-batch2-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (startedServers.length > 0) {
    const srv = startedServers.pop()!;
    await srv.stop("test_cleanup");
  }
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await srv.stop(true);
  }
  closeAllTestStores();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }).catch(() => {});
  }
});

describe("Batch 2: Configurable limits schema, warn-don't-block contract, live apply, and supervisor boot read", () => {
  test("LIMIT_SPECS covers all 9 groups with exact default parity and legacy config.json + SQLite settings fill missing keys", async () => {
    const groups = new Set(LIMIT_SPECS.map((s) => s.group));
    expect(groups.size).toBe(9);
    expect(LIMIT_SPECS.every((s) => s.tier === "common" || s.tier === "advanced")).toBe(true);
    expect(LIMIT_SPECS.some((s) => (s.key as string) === "eventPersistMinIntervalMs")).toBe(false);
    expect(LIMIT_SPECS.some((s) => (s.key as string) === "tunnelMaxHealAttempts")).toBe(false);

    // Every LIMIT_SPECS key matches DEFAULT_CONFIG.limits defaultValue
    for (const spec of LIMIT_SPECS) {
      expect(DEFAULT_CONFIG.limits[spec.key]).toBe(spec.defaultValue);
    }

    // Legacy config.json missing all new Batch 2 keys loads cleanly with exact defaults
    const parsedLegacy = parseConfigFile({
      schemaVersion: 1,
      port: 8788,
      limits: {
        maxJsonBodyBytes: 1_048_576,
      },
    });
    expect(parsedLegacy.limits.maxJsonBodyBytes).toBe(1_048_576);
    expect(parsedLegacy.limits.maxSnapshotsPerRepo).toBe(50);
    expect(parsedLegacy.limits.gitMaxDiffBytes).toBe(524_288);
    expect(parsedLegacy.limits.httpIdleTimeoutSec).toBe(120);
    expect(parsedLegacy.limits.supervisorMaxCrashRestarts).toBe(3);

    // SQLite settings row missing new Batch 2 keys loads cleanly with exact defaults
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    await mkdir(dataDir, { recursive: true });
    const initial = await openTestStoresInDir(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    initial.db.raw
      .prepare("INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)")
      .run("limits", JSON.stringify({ eventRetentionDays: 21 }));
    closeAllTestStores();

    const stores = await openTestStoresInDir(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    expect(stores.config.limits.eventRetentionDays).toBe(21);
    expect(stores.config.limits.maxGoalsPerRepo).toBe(500);
    expect(stores.config.limits.tunnelIntervalMs).toBe(60_000);
    expect(stores.config.limits.cdpMaxLogEntries).toBe(100);
  });

  test("POST /api/admin/config enforces warn-don't-block, hardMin/hardMax 400s, 0-allowed keys, and restartRequired", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    await mkdir(dataDir, { recursive: true });

    const { config, configStore, tokens, audit, events, repos } = await openTestStoresInDir(dataDir, {
      GMCP_BIND_HOST: "127.0.0.1",
    });
    const adminToken = await tokens.getAdminToken();

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: createAdminRoutes({
        config,
        configStore,
        tokens,
        repos,
        audit,
        events,
        version: "0.1.0",
        instanceId: "inst-b2",
        dataDir,
        getPublicBaseUrl: () => config.publicBaseUrl,
      }),
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    // 1. Hard rejections -> HTTP 400: <= 0 for hardMin:1, negative, NaN (null/string), non-integer, > hardMax
    const invalidPayloads = [
      { limits: { maxSnapshotsPerRepo: 0 } },
      { limits: { maxSnapshotsPerRepo: -5 } },
      { limits: { supervisorMaxCrashRestarts: -1 } },
      { limits: { tunnelInitialDelayMs: -10 } },
      { limits: { gitMaxDiffBytes: 12.5 } },
      { limits: { gitMaxDiffBytes: "NaN" } },
      { limits: { httpIdleTimeoutSec: 300 } }, // exceeds Bun 255s hardMax
    ];
    for (const payload of invalidPayloads) {
      const res = await fetch(`${base}/api/admin/config`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
    }

    // Direct unit check for NaN
    expect(() => validateLimitsPatch({ maxSnapshotsPerRepo: Number.NaN })).toThrow();

    // 2. Out-of-recommended values save unclamped with warnings[]; applies:"live" -> restartRequired: false
    const liveRes = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        limits: {
          gitMaxDiffBytes: 20_000_000, // above recommended 10_485_760
          maxGoalsPerRepo: 2, // below recommended 20
        },
      }),
    });
    expect(liveRes.status).toBe(200);
    const liveJson = (await liveRes.json()) as {
      ok: boolean;
      restartRequired: boolean;
      config: { limits: typeof config.limits };
      warnings: Array<{ key: string; value: number; bound: string; recommended: number }>;
    };
    expect(liveJson.ok).toBe(true);
    expect(liveJson.restartRequired).toBe(false);
    expect(liveJson.config.limits.gitMaxDiffBytes).toBe(20_000_000);
    expect(liveJson.config.limits.maxGoalsPerRepo).toBe(2);
    expect(liveJson.warnings).toContainEqual({
      key: "gitMaxDiffBytes",
      value: 20_000_000,
      bound: "max",
      recommended: 10_485_760,
    });
    expect(liveJson.warnings).toContainEqual({
      key: "maxGoalsPerRepo",
      value: 2,
      bound: "min",
      recommended: 20,
    });

    // 3. Zero is accepted for supervisorMaxCrashRestarts and tunnelInitialDelayMs;
    //    both are applies:"restart" -> restartRequired: true
    const zeroRes = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        limits: {
          supervisorMaxCrashRestarts: 0,
          tunnelInitialDelayMs: 0,
        },
      }),
    });
    expect(zeroRes.status).toBe(200);
    const zeroJson = (await zeroRes.json()) as {
      ok: boolean;
      restartRequired: boolean;
      config: { limits: typeof config.limits };
      warnings: Array<{ key: string; value: number; bound: string; recommended: number }>;
    };
    expect(zeroJson.ok).toBe(true);
    expect(zeroJson.restartRequired).toBe(true);
    expect(zeroJson.config.limits.supervisorMaxCrashRestarts).toBe(0);
    expect(zeroJson.config.limits.tunnelInitialDelayMs).toBe(0);
    expect(zeroJson.warnings.length).toBe(0);

    // 4. Changing httpIdleTimeoutSec (applies:"restart") within 1..255 sets restartRequired: true
    const idleRes = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ limits: { httpIdleTimeoutSec: 200 } }),
    });
    expect(idleRes.status).toBe(200);
    const idleJson = (await idleRes.json()) as { ok: boolean; restartRequired: boolean };
    expect(idleJson.restartRequired).toBe(true);
  });

  test("live-apply without restart: snapshot pruning, approval caps, and gitMaxDiffBytes", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });

    // Initialize a real git repo with a committed file and a ~2 KB unstaged diff
    const init = Bun.spawnSync(["git", "init"], { cwd: repoDir });
    expect(init.exitCode).toBe(0);
    Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: repoDir });
    Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: repoDir });
    await writeFile(path.join(repoDir, "big.txt"), "line0\n", "utf8");
    Bun.spawnSync(["git", "add", "big.txt"], { cwd: repoDir });
    Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: repoDir });
    await writeFile(path.join(repoDir, "big.txt"), `${"A".repeat(3000)}\n`, "utf8");

    const started = await startGmcpServer({
      dataDir,
      env: { GMCP_BIND_HOST: "127.0.0.1" },
      portOverride: 0,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      disableBackgroundServices: true,
      logger: () => {},
    });
    expect(started).not.toBeNull();
    const srv = started!;
    startedServers.push(srv);
    const rt = srv.runtime!;

    const adminToken = await rt.stores.tokens.getAdminToken();
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    // Register repo
    const regRes = await fetch(`${srv.url}/api/admin/repos`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "upsert", repo: { id: "r1", name: "Repo 1", path: repoDir, profile: "power" } }),
    });
    expect(regRes.status).toBe(200);

    // 1. Seed 5 snapshots (1 pinned + 4 unpinned), then lower maxSnapshotsPerRepo to 2 via POST /api/admin/config
    const s1 = await rt.stores.snapshots.save({ repoId: "r1", relPath: "a.txt", existed: true, originalContent: "1" });
    expect(s1).not.toBeNull();
    const releasePin = rt.stores.snapshots.pin("r1", s1!.id);
    await rt.stores.snapshots.save({ repoId: "r1", relPath: "a.txt", existed: true, originalContent: "2" });
    await rt.stores.snapshots.save({ repoId: "r1", relPath: "a.txt", existed: true, originalContent: "3" });
    await rt.stores.snapshots.save({ repoId: "r1", relPath: "a.txt", existed: true, originalContent: "4" });
    await rt.stores.snapshots.save({ repoId: "r1", relPath: "a.txt", existed: true, originalContent: "5" });
    expect((await rt.stores.snapshots.list("r1")).length).toBe(5);

    const lowerSnapRes = await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ limits: { maxSnapshotsPerRepo: 2 } }),
    });
    expect(lowerSnapRes.status).toBe(200);
    const remainingSnaps = await rt.stores.snapshots.list("r1");
    // Capped at maxSnapshotsPerRepo = 2 while preserving the pinned snapshot s1
    expect(remainingSnaps.length).toBe(2);
    expect(remainingSnaps.some((s) => s.id === s1!.id)).toBe(true);
    expect(rt.stores.snapshots.isPinned("r1", s1!.id)).toBe(true);
    releasePin();

    // 2. Live-apply gitMaxDiffBytes without restart: lower to 1024 and verify /git/diff truncates
    const lowerDiffRes = await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ limits: { gitMaxDiffBytes: 1024 } }),
    });
    expect(lowerDiffRes.status).toBe(200);

    const diffRes = await fetch(`${srv.url}/api/admin/repos/r1/git/diff?scope=unstaged&path=big.txt`, {
      headers,
    });
    expect(diffRes.status).toBe(200);
    const diffJson = (await diffRes.json()) as { ok: boolean; truncated: boolean; diff: string };
    expect(diffJson.ok).toBe(true);
    expect(diffJson.truncated).toBe(true);

    // Raise gitMaxDiffBytes back to 65536 without restart -> diff is no longer truncated
    await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ limits: { gitMaxDiffBytes: 65_536 } }),
    });
    const diffRes2 = await fetch(`${srv.url}/api/admin/repos/r1/git/diff?scope=unstaged&path=big.txt`, {
      headers,
    });
    const diffJson2 = (await diffRes2.json()) as { ok: boolean; truncated: boolean };
    expect(diffJson2.truncated).toBe(false);

    // 3. Live-apply GitApprovalQueue caps via updateLimits()
    const queue = new GitApprovalQueue({ maxPending: 5, maxHistory: 5, timeoutMinSec: 15, timeoutMaxSec: 600 });
    queue.updateLimits({ maxPending: 1, maxHistory: 2, timeoutMinSec: 5, timeoutMaxSec: 10 });
    const p1 = queue.requestApproval({
      repoId: "r1",
      repoName: "Repo 1",
      operation: "push",
      group: "push",
      summary: "push 1",
      timeoutSec: 30, // clamped to updated timeoutMaxSec=10
      execute: async () => ({ summary: "ok", data: {} }),
    });
    const pending1 = queue.listPending("r1");
    expect(pending1.length).toBe(1);
    const ttlMs = new Date(pending1[0]!.expiresAt).getTime() - new Date(pending1[0]!.createdAt).getTime();
    expect(ttlMs).toBe(10_000);

    // Second concurrent pending request rejected because maxPending was lowered to 1
    const p2 = await queue.requestApproval({
      repoId: "r1",
      repoName: "Repo 1",
      operation: "push",
      group: "push",
      summary: "push 2",
      timeoutSec: 30,
      execute: async () => ({ summary: "ok", data: {} }),
    });
    expect(p2.approved).toBe(false);
    expect(p2.error).toContain("max 1 pending");

    await queue.reject(pending1[0]!.id);
    await p1;

    // Also verify GitService accepts dynamic limits provider without throwing
    const gitSvc = new GitService(() => rt.config.limits);
    const st = await gitSvc.getStatus(repoDir);
    expect(st.isGit).toBe(true);
    // Keep createAdminGitRoutes imported/referenced cleanly
    expect(typeof createAdminGitRoutes).toBe("function");
  });

  test("supervisor readSupervisorLimitsFromSqlite reads settings.limits, closes DB cleanly, and falls back when missing", async () => {
    // 1. Missing DB falls back to defaults
    const emptyDir = await makeTempDir();
    const fallback = readSupervisorLimitsFromSqlite(emptyDir);
    expect(fallback.maxRestarts).toBe(DEFAULT_MAX_CRASH_RESTARTS);
    expect(fallback.restartDelayMs).toBe(DEFAULT_RESTART_DELAY_MS);
    expect(fallback.stableUptimeMs).toBe(DEFAULT_STABLE_UPTIME_MS);
    expect(fallback.maxCrashLogBytes).toBe(1_048_576);

    // 2. Existing SQLite DB with custom supervisor limits reads them and closes DB cleanly
    const dbDir = await makeTempDir();
    const db = GmcpDatabase.open({ dataDir: dbDir, mode: "create_fresh" });
    db.raw.prepare("INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)").run(
      "limits",
      JSON.stringify({
        supervisorMaxCrashRestarts: 0,
        supervisorRestartDelayMs: 2_500,
        supervisorStableUptimeMs: 120_000,
        supervisorMaxCrashLogBytes: 2_097_152,
      }),
    );
    db.close();

    const loaded = readSupervisorLimitsFromSqlite(dbDir);
    expect(loaded.maxRestarts).toBe(0);
    expect(loaded.restartDelayMs).toBe(2_500);
    expect(loaded.stableUptimeMs).toBe(120_000);
    expect(loaded.maxCrashLogBytes).toBe(2_097_152);

    // Verify DB handle was closed cleanly by immediately removing gmcp.sqlite (fails on Windows if still open)
    await rm(path.join(dbDir, GMCP_DB_FILENAME));
  });
});
