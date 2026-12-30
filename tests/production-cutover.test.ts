import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startGmcpServer, type GmcpServerHandle } from "../src/server.ts";
import { acquireDataDirLock, DataDirLockError, GmcpDatabase } from "../src/store/database.ts";
import { BackupRestoreError, MaintenanceController } from "../src/store/backup.ts";
import { guardAdminRequest } from "../src/http/routes-admin.ts";
import { runSqliteSmoke } from "../src/store/sqlite-smoke.ts";
import type { TokenStore } from "../src/auth/tokens.ts";

const tempDirs: string[] = [];
const handles: GmcpServerHandle[] = [];

async function makeTempDir(prefix = "gmcp-34e-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function stopHandles(): Promise<void> {
  while (handles.length > 0) {
    const h = handles.pop();
    if (h) {
      await h.stop("test_cleanup");
    }
  }
}

afterEach(async () => {
  await stopHandles();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

const LEGACY_RUNTIME_FILES = [
  "repos.json",
  "tokens.json",
  "oauth.json",
  "auth_pin.txt",
  "theme.json",
  "audit.jsonl",
  "events.json",
  "goals.json",
  "steer.json",
] as const;

async function startIsolated(
  dataDir: string,
  extra?: Partial<Parameters<typeof startGmcpServer>[0]>,
): Promise<GmcpServerHandle> {
  const handle = await startGmcpServer({
    dataDir,
    env: { GMCP_BIND_HOST: "127.0.0.1" },
    portOverride: 0,
    disableBackgroundServices: true,
    disableBrowserOpen: true,
    registerSignalHandlers: false,
    logger: () => {},
    ...extra,
  });
  if (!handle) {
    throw new Error("Expected startGmcpServer to return a server handle");
  }
  handles.push(handle);
  return handle;
}

async function seedLegacyDataDir(dataDir: string, repoPath: string): Promise<{ adminToken: string }> {
  const adminToken = "gmcp_admin_legacy_test_token_1234567890";
  await writeFile(
    path.join(dataDir, "config.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        bindHost: "127.0.0.1",
        port: 19879,
        publicBaseUrl: "",
        defaultProfile: "power",
        activeRepoId: "legacy-repo",
      },
      null,
      2,
    ),
    "utf8",
  );
  await writeFile(
    path.join(dataDir, "repos.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        repos: [
          {
            id: "legacy-repo",
            name: "Legacy Repo",
            path: repoPath,
            enabled: true,
            profile: "power",
            allowWrite: true,
            allowShell: false,
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );
  await writeFile(
    path.join(dataDir, "tokens.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        adminToken,
        accessTokens: {},
        refreshTokens: {},
      },
      null,
      2,
    ),
    "utf8",
  );
  await writeFile(
    path.join(dataDir, "oauth.json"),
    JSON.stringify({ schemaVersion: 1, clients: {} }, null, 2),
    "utf8",
  );
  await writeFile(path.join(dataDir, "auth_pin.txt"), "gmcp-pin-legacy-1234\n", "utf8");
  await writeFile(
    path.join(dataDir, "goals.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        repos: {
          "legacy-repo": [
            {
              id: "g-legacy-1",
              repoId: "legacy-repo",
              title: "Migrated goal",
              note: "",
              status: "open",
              revision: 1,
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
          ],
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  await writeFile(
    path.join(dataDir, "steer.json"),
    JSON.stringify(
      {
        schemaVersion: 2,
        repos: {
          "legacy-repo": [
            {
              id: "s-legacy-1",
              repoId: "legacy-repo",
              text: "Migrated steering note",
              status: "pending",
              createdAt: "2026-12-01T00:00:00.000Z",
              shownCount: 0,
            },
          ],
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  return { adminToken };
}

describe("Package 34-E: Production SQLite cutover, maintenance lifecycle & recovery", () => {
  test("fresh install initializes SQLite + minimal bootstrap config with zero legacy runtime writes and survives restart", async () => {
    const dataDir = await makeTempDir("gmcp-34e-fresh-");
    const repoDir = await makeTempDir("gmcp-34e-repo-");
    await writeFile(path.join(repoDir, "hello.txt"), "world\n", "utf8");

    const h1 = await startIsolated(dataDir);
    expect(h1.mode).toBe("normal");
    expect(h1.runtime).toBeDefined();

    // Health + storage status
    const health = await fetch(`${h1.url}/health`);
    expect(health.status).toBe(200);

    const adminToken = await h1.runtime!.stores.tokens.getAdminToken();
    const ah = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    const storageRes = await fetch(`${h1.url}/api/admin/storage/status`, { headers: ah });
    expect(storageRes.status).toBe(200);
    const storageJson = (await storageRes.json()) as {
      ok: boolean;
      backend: string;
      maintenance: { state: string };
    };
    expect(storageJson.ok).toBe(true);
    expect(storageJson.backend).toBe("sqlite");
    expect(storageJson.maintenance.state).toBe("idle");

    // Mutate runtime state across repos, goals, steer, and runtime config
    const addRepo = await fetch(`${h1.url}/api/admin/repos`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({
        action: "upsert",
        repo: {
          id: "demo",
          name: "Demo Repo",
          path: repoDir,
          enabled: true,
          profile: "standard",
          allowWrite: true,
          allowShell: false,
        },
      }),
    });
    expect(addRepo.status).toBe(200);

    const addGoal = await fetch(`${h1.url}/api/admin/repos/demo/goals`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({ action: "add", title: "Ship 34-E" }),
    });
    expect(addGoal.status).toBe(200);

    const addSteer = await fetch(`${h1.url}/api/admin/repos/demo/steer`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({ action: "add", text: "Keep changes minimal" }),
    });
    expect(addSteer.status).toBe(200);

    const saveRuntimeCfg = await fetch(`${h1.url}/api/admin/config`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({ defaultProfile: "power" }),
    });
    expect(saveRuntimeCfg.status).toBe(200);

    // Bootstrap config.json stays minimal and untouched by runtime-only config updates
    const bootCfg = (await Bun.file(path.join(dataDir, "config.json")).json()) as Record<string, unknown>;
    expect(Object.keys(bootCfg).sort()).toEqual(["bindHost", "port", "schemaVersion"]);
    expect(await Bun.file(path.join(dataDir, "config.json.bak")).exists()).toBe(false);
    expect(await Bun.file(path.join(dataDir, "gmcp.sqlite")).exists()).toBe(true);

    // Zero legacy runtime persistence files
    for (const file of LEGACY_RUNTIME_FILES) {
      expect(await Bun.file(path.join(dataDir, file)).exists()).toBe(false);
    }

    // Stop cleanly and restart on same dataDir -> everything persists
    await h1.stop("test_restart");
    handles.pop();

    const h2 = await startIsolated(dataDir);
    expect(h2.mode).toBe("normal");
    const adminToken2 = await h2.runtime!.stores.tokens.getAdminToken();
    expect(adminToken2).toBe(adminToken);

    const stateRes = await fetch(`${h2.url}/api/admin/state`, { headers: ah });
    expect(stateRes.status).toBe(200);
    const stateJson = (await stateRes.json()) as {
      config: { defaultProfile: string };
      repos: Array<{ id: string }>;
    };
    expect(stateJson.config.defaultProfile).toBe("power");
    expect(stateJson.repos.map((r) => r.id)).toEqual(["demo"]);

    const goalsRes = await fetch(`${h2.url}/api/admin/repos/demo/goals`, { headers: ah });
    const goalsJson = (await goalsRes.json()) as { goals: Array<{ title: string }> };
    expect(goalsJson.goals.map((g) => g.title)).toEqual(["Ship 34-E"]);

    const steerRes = await fetch(`${h2.url}/api/admin/repos/demo/steer`, { headers: ah });
    const steerJson = (await steerRes.json()) as { notes: Array<{ text: string }> };
    expect(steerJson.notes.map((n) => n.text)).toEqual(["Keep changes minimal"]);
  });

  test("live backup, mutation, restore, and factory reset rebuild all route store references with zero stale handles", async () => {
    const dataDir = await makeTempDir("gmcp-34e-backup-");
    const repoBefore = await makeTempDir("gmcp-34e-rb-");
    const repoAfter = await makeTempDir("gmcp-34e-ra-");

    const h = await startIsolated(dataDir);
    const adminToken = await h.runtime!.stores.tokens.getAdminToken();
    const ah = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    // Populate initial state
    const addBeforeRes = await fetch(`${h.url}/api/admin/repos`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({
        action: "upsert",
        repo: {
          id: "repo-before",
          name: "Before",
          path: repoBefore,
          enabled: true,
          profile: "standard",
          allowWrite: true,
          allowShell: false,
        },
      }),
    });
    expect(addBeforeRes.status).toBe(200);
    const addSteerRes = await fetch(`${h.url}/api/admin/repos/repo-before/steer`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({ action: "add", text: "Note before backup" }),
    });
    expect(addSteerRes.status).toBe(200);

    // Create manual backup
    const backupRes = await fetch(`${h.url}/api/admin/storage/backups/create`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({ kind: "manual" }),
    });
    expect(backupRes.status).toBe(200);
    const backupJson = (await backupRes.json()) as { ok: boolean; backup: { generationId: string } };
    expect(backupJson.ok).toBe(true);
    const generationId = backupJson.backup.generationId;

    // Mutate after backup
    const addAfterRes = await fetch(`${h.url}/api/admin/repos`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({
        action: "upsert",
        repo: {
          id: "repo-after",
          name: "After",
          path: repoAfter,
          enabled: true,
          profile: "standard",
          allowWrite: true,
          allowShell: false,
        },
      }),
    });
    expect(addAfterRes.status).toBe(200);
    const beforeRestoreState = (await (await fetch(`${h.url}/api/admin/state`, { headers: ah })).json()) as {
      repos: Array<{ id: string }>;
    };
    expect(beforeRestoreState.repos.map((r) => r.id).sort()).toEqual(["repo-after", "repo-before"]);

    // Restore backup over live server
    const restoreRes = await fetch(`${h.url}/api/admin/storage/restore`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({ kind: "backup", generationId, revokeTokens: false, confirm: "RESTORE" }),
    });
    expect(restoreRes.status).toBe(200);
    // Every route must read from the rebuilt stores (no stale handles, no repo-after)
    const afterRestoreState = (await (await fetch(`${h.url}/api/admin/state`, { headers: ah })).json()) as {
      repos: Array<{ id: string }>;
    };
    expect(afterRestoreState.repos.map((r) => r.id)).toEqual(["repo-before"]);

    const steerAfterRestore = (await (
      await fetch(`${h.url}/api/admin/repos/repo-before/steer`, { headers: ah })
    ).json()) as { notes: Array<{ text: string }> };
    expect(steerAfterRestore.notes.map((n) => n.text)).toEqual(["Note before backup"]);

    // Factory reset over live server
    const resetRes = await fetch(`${h.url}/api/admin/storage/reset`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({ confirm: "FACTORY_RESET" }),
    });
    expect(resetRes.status).toBe(200);

    // New admin token is minted in the fresh DB and repos list is empty
    const newAdminToken = await h.runtime!.stores.tokens.getAdminToken();
    const afterResetState = (await (
      await fetch(`${h.url}/api/admin/state`, {
        headers: { authorization: `Bearer ${newAdminToken}` },
      })
    ).json()) as { repos: Array<{ id: string }> };
    expect(afterResetState.repos).toEqual([]);
  });

  test("legacy dataDir requires explicit approval (enters Safe Recovery Mode otherwise), then migrates cleanly when approved", async () => {
    const dataDir = await makeTempDir("gmcp-34e-legacy-");
    const repoDir = await makeTempDir("gmcp-34e-legacy-repo-");
    const { adminToken } = await seedLegacyDataDir(dataDir, repoDir);

    // 1. Without approval -> Safe Recovery Mode; public MCP/OAuth unavailable; legacy files untouched
    const rec = await startIsolated(dataDir, { approveMigration: false });
    expect(rec.mode).toBe("recovery");

    const recHealth = await fetch(`${rec.url}/health`);
    expect(recHealth.status).toBe(503);

    const recMcp = await fetch(`${rec.url}/mcp`, { method: "POST" });
    expect([404, 503]).toContain(recMcp.status);

    const recOauth = await fetch(`${rec.url}/.well-known/oauth-authorization-server`);
    expect([404, 503]).toContain(recOauth.status);

    expect(await Bun.file(path.join(dataDir, "gmcp.sqlite")).exists()).toBe(false);
    expect(await Bun.file(path.join(dataDir, "repos.json")).exists()).toBe(true);

    await rec.stop("switch_to_approved");
    handles.pop();

    // 2. With explicit approval -> migrates via 34-C engine, preserves archive, serves migrated data
    const live = await startIsolated(dataDir, { approveMigration: true });
    expect(live.mode).toBe("normal");
    expect(await Bun.file(path.join(dataDir, "gmcp.sqlite")).exists()).toBe(true);

    const ah = { authorization: `Bearer ${adminToken}` };
    const stateRes = await fetch(`${live.url}/api/admin/state`, { headers: ah });
    expect(stateRes.status).toBe(200);
    const stateJson = (await stateRes.json()) as {
      config: { defaultProfile: string };
      repos: Array<{ id: string }>;
    };
    expect(stateJson.config.defaultProfile).toBe("power");
    expect(stateJson.repos.map((r) => r.id)).toEqual(["legacy-repo"]);

    const goalsJson = (await (await fetch(`${live.url}/api/admin/repos/legacy-repo/goals`, { headers: ah })).json()) as {
      goals: Array<{ title: string }>;
    };
    expect(goalsJson.goals.map((g) => g.title)).toEqual(["Migrated goal"]);

    const steerJson = (await (await fetch(`${live.url}/api/admin/repos/legacy-repo/steer`, { headers: ah })).json()) as {
      notes: Array<{ text: string }>;
    };
    expect(steerJson.notes.map((n) => n.text)).toEqual(["Migrated steering note"]);

    // Immutable legacy archive exists under data/migration-archive
    const archiveEntries = await readdir(path.join(dataDir, "migration-archive"));
    expect(archiveEntries.length).toBeGreaterThan(0);
  });

  test("never silently recreates missing or corrupt gmcp.sqlite and enforces exclusive .gmcp.lock", async () => {
    const dataDir = await makeTempDir("gmcp-34e-corrupt-");

    // Create a valid installation first
    const h1 = await startIsolated(dataDir);
    expect(h1.mode).toBe("normal");

    // Exclusive lock contention while h1 is running
    let lockErr: unknown = null;
    try {
      await startIsolated(dataDir);
    } catch (err) {
      lockErr = err;
    }
    expect(lockErr).toBeInstanceOf(DataDirLockError);
    expect((lockErr as DataDirLockError).code).toBe("LOCK_HELD");

    await h1.stop("release_lock");
    handles.pop();

    // Missing gmcp.sqlite with existing config.json -> Safe Recovery Mode (must NOT recreate gmcp.sqlite)
    await unlink(path.join(dataDir, "gmcp.sqlite"));
    const missingRec = await startIsolated(dataDir);
    expect(missingRec.mode).toBe("recovery");
    expect(await Bun.file(path.join(dataDir, "gmcp.sqlite")).exists()).toBe(false);
    await missingRec.stop("stop_missing");
    handles.pop();

    // Corrupt gmcp.sqlite -> Safe Recovery Mode (must NOT overwrite corrupt bytes)
    await writeFile(path.join(dataDir, "gmcp.sqlite"), "NOT_A_VALID_SQLITE_HEADER_12345", "utf8");
    const corruptRec = await startIsolated(dataDir);
    expect(corruptRec.mode).toBe("recovery");
    expect(await Bun.file(path.join(dataDir, "gmcp.sqlite")).text()).toBe("NOT_A_VALID_SQLITE_HEADER_12345");
    await corruptRec.stop("stop_corrupt");
    handles.pop();
  });

  test("bootstrap config save + vacuum avoid AB-BA deadlock, vacuum drains active DB ops, and SSE returns 503 during maintenance", async () => {
    const dataDir = await makeTempDir("gmcp-34e-hardening-");
    const h = await startIsolated(dataDir);
    expect(h.mode).toBe("normal");
    const adminToken = await h.runtime!.stores.tokens.getAdminToken();
    const ah = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    // 1. Concurrent bootstrap port update + VACUUM completes without AB-BA deadlock
    const [cfgRes, vacRes] = await Promise.all([
      fetch(`${h.url}/api/admin/config`, {
        method: "POST",
        headers: ah,
        body: JSON.stringify({ port: 9123, defaultProfile: "readonly" }),
      }),
      fetch(`${h.url}/api/admin/storage/vacuum`, { method: "POST", headers: ah }),
    ]);
    // Either both succeed or one gets clean 503/409 MAINTENANCE_ACTIVE — never 500 or hang
    expect([200, 409, 503]).toContain(cfgRes.status);
    expect([200, 409, 503]).toContain(vacRes.status);
    if (cfgRes.status !== 200) {
      const retryCfg = await fetch(`${h.url}/api/admin/config`, {
        method: "POST",
        headers: ah,
        body: JSON.stringify({ port: 9123, defaultProfile: "readonly" }),
      });
      expect(retryCfg.status).toBe(200);
    }
    const bootCfg = (await Bun.file(path.join(dataDir, "config.json")).json()) as { port: number };
    expect(bootCfg.port).toBe(9123);
    expect(await Bun.file(path.join(dataDir, "config.json.bak")).exists()).toBe(true);

    // 2. runVacuum() waits for an active DB op to drain and gates SSE with 503 (never 500)
    let releaseOp!: () => void;
    const opStarted = new Promise<void>((resolve) => {
      void h.maintenance.runDbOperation(async () => {
        resolve();
        await new Promise<void>((r) => {
          releaseOp = r;
        });
      });
    });
    await opStarted;

    let vacuumDone = false;
    const vacPromise = h.maintenance.runVacuum().then((res) => {
      vacuumDone = true;
      return res;
    });

    // Wait a tick for runVacuum to enter maintenance_draining while op is still active
    await Bun.sleep(25);
    expect(vacuumDone).toBe(false);
    expect(h.maintenance.getState()).toBe("maintenance_draining");

    // Ungated SSE must return 503 (not 500) while draining
    const sseRes = await fetch(`${h.url}/api/admin/events`, { headers: ah });
    expect(sseRes.status).toBe(503);

    // Storage status remains readable with valid admin token during maintenance
    const statusRes = await fetch(`${h.url}/api/admin/storage/status`, { headers: ah });
    expect(statusRes.status).toBe(200);

    // Release active DB op -> vacuum finishes and maintenance returns to idle
    releaseOp();
    const vacOut = await vacPromise;
    expect(vacOut.durationMs).toBeGreaterThanOrEqual(0);
    expect(h.maintenance.getState()).toBe("idle");
  });

  test("shutdown drainAndClose keeps SQLite open and directory lock held if DB ops do not drain", async () => {
    const dataDir = await makeTempDir("gmcp-34e-shutdown-lock-");
    const lock = acquireDataDirLock(dataDir);
    const db = GmcpDatabase.open({ dataDir, mode: "create_fresh", lock });
    const controller = new MaintenanceController({
      dataDir,
      lock,
      db,
      drainTimeoutMs: 60,
    });

    let releaseOp!: () => void;
    let opFinished = false;
    let opPromise!: Promise<void>;
    const opStarted = new Promise<void>((resolve) => {
      opPromise = controller.runDbOperation(async () => {
        resolve();
        await new Promise<void>((r) => {
          releaseOp = r;
        });
        opFinished = true;
      });
    });
    await opStarted;

    // Attempting drainAndClose while an op is still active past drainTimeoutMs must NOT close DB or release lock
    const firstDrain = await controller.drainAndClose();
    expect(firstDrain.drained).toBe(false);
    expect(firstDrain.dbClosed).toBe(false);
    expect(controller.getActiveDbOps()).toBe(1);
    expect(controller.getMaintenanceStatus().dbOpen).toBe(true);

    let competingErr: unknown = null;
    try {
      const competing = acquireDataDirLock(dataDir);
      competing.release();
    } catch (err) {
      competingErr = err;
    }
    expect(competingErr).toBeInstanceOf(DataDirLockError);
    expect((competingErr as DataDirLockError).code).toBe("LOCK_HELD");

    // Once active op completes, drainAndClose cleanly closes SQLite and allows lock release
    releaseOp();
    await opPromise;
    expect(opFinished).toBe(true);

    const secondDrain = await controller.drainAndClose();
    expect(secondDrain.drained).toBe(true);
    expect(secondDrain.dbClosed).toBe(true);
    expect(controller.getMaintenanceStatus().dbOpen).toBe(false);

    lock.release();
    const reacquired = acquireDataDirLock(dataDir);
    reacquired.release();
  });

  test("concurrent configuration updates serialize without losing in-memory or persisted fields", async () => {
    const dataDir = await makeTempDir("gmcp-34e-config-concurrency-");
    const h = await startIsolated(dataDir);
    expect(h.mode).toBe("normal");
    const adminToken = await h.runtime!.stores.tokens.getAdminToken();
    const ah = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    // Fire 4 concurrent updates touching disjoint bootstrap and SQLite runtime fields
    const responses = await Promise.all([
      fetch(`${h.url}/api/admin/config`, {
        method: "POST",
        headers: ah,
        body: JSON.stringify({ defaultProfile: "readonly" }),
      }),
      fetch(`${h.url}/api/admin/config`, {
        method: "POST",
        headers: ah,
        body: JSON.stringify({ tailscaleHttpsPort: 8443 }),
      }),
      fetch(`${h.url}/api/admin/config`, {
        method: "POST",
        headers: ah,
        body: JSON.stringify({ port: 9222 }),
      }),
      fetch(`${h.url}/api/admin/config`, {
        method: "POST",
        headers: ah,
        body: JSON.stringify({ publicBaseUrl: "https://concurrent.example.ts.net" }),
      }),
    ]);

    for (const res of responses) {
      expect(res.status).toBe(200);
    }

    const cfgRes = await fetch(`${h.url}/api/admin/state`, { headers: ah });
    expect(cfgRes.status).toBe(200);
    const cfgBody = (await cfgRes.json()) as {
      config: {
        defaultProfile: string;
        tailscaleHttpsPort: number;
        port: number;
        publicBaseUrl: string;
      };
    };

    expect(cfgBody.config.defaultProfile).toBe("readonly");
    expect(cfgBody.config.tailscaleHttpsPort).toBe(8443);
    expect(cfgBody.config.port).toBe(9222);
    expect(cfgBody.config.publicBaseUrl).toBe("https://concurrent.example.ts.net");
  });

  test("mixed bootstrap and SQLite settings update rolls back SQLite and in-memory state on bootstrap write failure", async () => {
    const dataDir = await makeTempDir("gmcp-34e-config-atomicity-");
    const h = await startIsolated(dataDir);
    expect(h.mode).toBe("normal");
    const configStore = h.runtime!.configStore;
    const before = configStore.get();
    expect(before.defaultProfile).toBe("standard");

    // Force bootstrap config write failure deterministically by replacing config.json with a directory
    const configPath = path.join(dataDir, "config.json");
    await unlink(configPath);
    await mkdir(configPath);

    let updateErr: unknown = null;
    try {
      await configStore.update((current) => ({
        ...current,
        port: 9444,
        defaultProfile: "readonly",
      }));
    } catch (err) {
      updateErr = err;
    } finally {
      await rm(configPath, { recursive: true, force: true });
    }

    expect(updateErr).not.toBeNull();

    // In-memory state must remain untouched
    const afterMem = configStore.get();
    expect(afterMem.port).toBe(before.port);
    expect(afterMem.defaultProfile).toBe("standard");

    // SQLite settings row must also have been rolled back
    const row = h.runtime!.stores.db.raw
      .query<{ value_json: string }, [string]>("SELECT value_json FROM settings WHERE key = ?")
      .get("defaultProfile");
    if (row) {
      expect(JSON.parse(row.value_json)).toBe("standard");
    }
  });

  test("recovery fallback auth handles getter MAINTENANCE_ACTIVE cleanly and config_backup restore reloads live config", async () => {
    // 1. guardAdminRequest catches MAINTENANCE_ACTIVE thrown by lazy tokens getter
    const throwingTokens = (): TokenStore => {
      throw new BackupRestoreError("MAINTENANCE_ACTIVE", "Database closed for recovery");
    };
    const mkReq = (token?: string) =>
      new Request("http://127.0.0.1:8788/api/admin/storage/restore", {
        headers: {
          host: "127.0.0.1:8788",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      });

    const noFallbackRes = await guardAdminRequest(mkReq("any"), throwingTokens);
    expect(noFallbackRes?.status).toBe(503);

    const wrongFallbackRes = await guardAdminRequest(mkReq("wrong-token"), throwingTokens, {
      fallbackAdminToken: () => "expected-recovery-token",
    });
    expect(wrongFallbackRes?.status).toBe(401);

    const validFallbackRes = await guardAdminRequest(mkReq("expected-recovery-token"), throwingTokens, {
      fallbackAdminToken: () => "expected-recovery-token",
    });
    expect(validFallbackRes).toBeNull();

    // 2. config_backup restore reloads SqliteAppConfigStore immediately
    const dataDir = await makeTempDir("gmcp-34e-config-reload-");
    const h = await startIsolated(dataDir);
    expect(h.mode).toBe("normal");
    const adminToken = await h.runtime!.stores.tokens.getAdminToken();
    const ah = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    // First save creates config.json (port 9111), second save rotates 9111 into config.json.bak and writes 9222
    const save1 = await fetch(`${h.url}/api/admin/config`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({ port: 9111 }),
    });
    expect(save1.status).toBe(200);
    const save2 = await fetch(`${h.url}/api/admin/config`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({ port: 9222 }),
    });
    expect(save2.status).toBe(200);

    const restoreCfgRes = await fetch(`${h.url}/api/admin/storage/restore`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({ kind: "config_backup", confirm: "RESTORE_CONFIG" }),
    });
    expect(restoreCfgRes.status).toBe(200);

    // Live GET /api/admin/state must immediately reflect restored port 9111
    const reloadedCfgRes = await fetch(`${h.url}/api/admin/state`, { headers: ah });
    expect(reloadedCfgRes.status).toBe(200);
    const reloadedBody = (await reloadedCfgRes.json()) as { config: { port: number } };
    expect(reloadedBody.config.port).toBe(9111);
  });

  test("runSqliteSmoke verifies complete production server lifecycle in isolation", async () => {
    const smokeDir = await makeTempDir("gmcp-34e-smoke-lifecycle-");
    const report = await runSqliteSmoke(smokeDir);
    expect(report.ok).toBe(true);
    expect(report.lockContentionRejected).toBe(true);
    expect(report.snapshotCheckEnforced).toBe(true);
    expect(report.vacuumBackupVerified).toBe(true);
    expect(report.reopenIdentityVerified).toBe(true);
    expect(report.serverLifecycleVerified).toBe(true);
  });

  test("MaintenanceController.close() refuses to close SQLite or release lock while a maintenance op is busy", async () => {
    const dataDir = await makeTempDir("gmcp-34e-maint-busy-close-");
    const lock = acquireDataDirLock(dataDir);
    const db = GmcpDatabase.open({ dataDir, mode: "create_fresh", lock });
    const controller = new MaintenanceController({
      dataDir,
      lock,
      db,
    });

    let releaseMaint!: () => void;
    let maintStartedResolve!: () => void;
    const maintStarted = new Promise<void>((resolve) => {
      maintStartedResolve = resolve;
    });

    const maintPromise = controller.updateSettingsAndBootstrap({
      applyRuntimeSettings: async () => {
        maintStartedResolve();
        await new Promise<void>((resolve) => {
          releaseMaint = resolve;
        });
      },
      nextBootstrap: { schemaVersion: 1, bindHost: "127.0.0.1", port: 8788 },
    });

    await maintStarted;
    expect(controller.getActiveDbOps()).toBe(0);
    expect(controller.isMaintenanceBusy()).toBe(true);

    // Calling close() while maintenance mutex is held must NOT close SQLite or release .gmcp.lock
    controller.close();
    expect(controller.getMaintenanceStatus().dbOpen).toBe(true);
    expect(lock.held).toBe(true);

    releaseMaint();
    await maintPromise;
    expect(controller.isMaintenanceBusy()).toBe(false);

    // Now close() cleanly closes SQLite and allows lock release
    controller.close();
    expect(controller.getMaintenanceStatus().dbOpen).toBe(false);
    lock.release();
  });

  test("POST /api/admin/config maps activeRepoId maintenance and UNSAFE_ARTIFACT errors cleanly, and stop/restart work in live recovery", async () => {
    const dataDir = await makeTempDir("gmcp-34e-config-errors-recovery-");
    const h = await startIsolated(dataDir);
    expect(h.mode).toBe("normal");
    const adminToken = await h.runtime!.stores.tokens.getAdminToken();
    const ah = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    // 1. UNSAFE_ARTIFACT on config.json returns 422 (not 500)
    const configPath = path.join(dataDir, "config.json");
    await unlink(configPath);
    await mkdir(configPath);
    try {
      const unsafeRes = await fetch(`${h.url}/api/admin/config`, {
        method: "POST",
        headers: ah,
        body: JSON.stringify({ port: 9333 }),
      });
      expect(unsafeRes.status).toBe(422);
      const unsafeBody = (await unsafeRes.json()) as { code?: string };
      expect(unsafeBody.code).toBe("UNSAFE_ARTIFACT");
    } finally {
      await rm(configPath, { recursive: true, force: true });
    }

    // 2. When server drops into live recovery mode (DB closed), configPost with activeRepoId returns 503
    //    and recovery-auth fallback still authorizes storage status (and rejects wrong token with 401)
    h.maintenance.setRecoveryMode();
    h.runtime!.stores.db.close();

    const maintCfgRes = await fetch(`${h.url}/api/admin/config`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({ activeRepoId: "nonexistent" }),
    });
    expect(maintCfgRes.status).toBe(503);

    const wrongRecoveryStatus = await fetch(`${h.url}/api/admin/storage/status`, {
      headers: { authorization: "Bearer wrong-token" },
    });
    expect(wrongRecoveryStatus.status).toBe(401);

    const validRecoveryStatus = await fetch(`${h.url}/api/admin/storage/status`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(validRecoveryStatus.status).toBe(200);
  });

  test("server stop() during delayed maintenance either completes safely within budget or exits with .gmcp.lock still held on timeout", async () => {
    // Case A: Maintenance exceeds shutdownDrainTimeoutMs -> stop() returns on timeout while keeping SQLite open and .gmcp.lock held
    const timeoutDir = await makeTempDir("gmcp-34e-shutdown-maint-timeout-");
    const hTimeout = await startGmcpServer({
      dataDir: timeoutDir,
      env: { GMCP_BIND_HOST: "127.0.0.1" },
      portOverride: 0,
      shutdownDrainTimeoutMs: 80,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      disableBackgroundServices: true,
      logger: () => {},
    });
    expect(hTimeout).not.toBeNull();
    expect(hTimeout!.mode).toBe("normal");

    let releaseDelayedMaint!: () => void;
    let maintStartedResolve!: () => void;
    const maintStarted = new Promise<void>((resolve) => {
      maintStartedResolve = resolve;
    });
    const delayedMaint = hTimeout!.maintenance.updateSettingsAndBootstrap({
      applyRuntimeSettings: async () => {
        maintStartedResolve();
        await new Promise<void>((resolve) => {
          releaseDelayedMaint = resolve;
        });
      },
      nextBootstrap: { schemaVersion: 1, bindHost: "127.0.0.1", port: 8788 },
    });

    try {
      await maintStarted;
      expect(hTimeout!.maintenance.isMaintenanceBusy()).toBe(true);

      // Trigger server stop() while maintenance holds the mutex past shutdownDrainTimeoutMs
      await hTimeout!.stop("delayed_maint_timeout");

      // Shutdown timed out before drainAndClose finished -> SQLite must still be open and .gmcp.lock MUST remain held
      expect(hTimeout!.maintenance.isMaintenanceBusy()).toBe(true);
      expect(hTimeout!.maintenance.getMaintenanceStatus().dbOpen).toBe(true);
      let competingErr: unknown = null;
      try {
        const competing = acquireDataDirLock(timeoutDir);
        competing.release();
      } catch (err) {
        competingErr = err;
      }
      expect(competingErr).toBeInstanceOf(DataDirLockError);
      expect((competingErr as DataDirLockError).code).toBe("LOCK_HELD");

      // Release delayed maintenance -> queued drainAndClose completes cleanly without throwing, lock stays held until process termination
      releaseDelayedMaint();
      await delayedMaint;
      const deadline = Date.now() + 1_500;
      while (hTimeout!.maintenance.getMaintenanceStatus().dbOpen && Date.now() < deadline) {
        await Bun.sleep(15);
      }
      expect(hTimeout!.maintenance.getMaintenanceStatus().dbOpen).toBe(false);
      expect(hTimeout!.maintenance.getLock().held).toBe(true);
    } finally {
      releaseDelayedMaint?.();
      await delayedMaint.catch(() => {});
      if (hTimeout!.maintenance.getLock().held) {
        hTimeout!.maintenance.getLock().release();
      }
    }

    // Case B: Maintenance finishes within shutdownDrainTimeoutMs -> stop() drains cleanly, closes SQLite, and releases .gmcp.lock
    const cleanDir = await makeTempDir("gmcp-34e-shutdown-maint-clean-");
    const hClean = await startGmcpServer({
      dataDir: cleanDir,
      env: { GMCP_BIND_HOST: "127.0.0.1" },
      portOverride: 0,
      shutdownDrainTimeoutMs: 1_500,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      disableBackgroundServices: true,
      logger: () => {},
    });
    expect(hClean).not.toBeNull();
    expect(hClean!.mode).toBe("normal");

    let cleanStartedResolve!: () => void;
    const cleanStarted = new Promise<void>((resolve) => {
      cleanStartedResolve = resolve;
    });
    const shortMaint = hClean!.maintenance.updateSettingsAndBootstrap({
      applyRuntimeSettings: async () => {
        cleanStartedResolve();
        await Bun.sleep(60);
      },
      nextBootstrap: { schemaVersion: 1, bindHost: "127.0.0.1", port: 8788 },
    });

    await cleanStarted;
    await hClean!.stop("delayed_maint_clean");
    await shortMaint;

    expect(hClean!.maintenance.isMaintenanceBusy()).toBe(false);
    expect(hClean!.maintenance.getMaintenanceStatus().dbOpen).toBe(false);
    expect(hClean!.maintenance.getLock().held).toBe(false);
    const reacquired = acquireDataDirLock(cleanDir);
    reacquired.release();
  });
});
