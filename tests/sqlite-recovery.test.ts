import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RESTART_EXIT_CODE } from "../src/ops/supervisor.ts";
import {
  BACKUPS_DIRNAME,
  BackupRestoreError,
  cleanupOrphanBackupStagingDirs,
  createVerifiedBackup,
  executeConfigBackupRecovery,
  executeFactoryReset,
  executeRestore,
  inspectStartupJournals,
  listVerifiedBackups,
  MaintenanceController,
  MIGRATION_JOURNAL_FILENAME,
  recoverPendingMaintenanceJournals,
  recoverResetJournal,
  recoverRestoreJournal,
  RESET_JOURNAL_FILENAME,
  RESTORE_JOURNAL_FILENAME,
  streamFileSha256,
  verifyBackupGeneration,
} from "../src/store/backup.ts";
import { DEFAULT_BOOTSTRAP_CONFIG, loadBootstrapConfig, saveBootstrapConfig } from "../src/store/bootstrap-config.ts";
import { acquireDataDirLock, GmcpDatabase, inspectDataDirArtifacts } from "../src/store/database.ts";
import { migrateLegacyDataDir, recoverMigrationJournal } from "../src/store/migrate-legacy.ts";
import { startRecoveryServer } from "../src/store/recovery-server.ts";
import { GMCP_DB_FILENAME } from "../src/store/schema.ts";
import { SqliteGoalsStore, SqliteOAuthStore, SqliteRepoRegistryStore, SqliteTokenStore } from "../src/store/sqlite/index.ts";
import { TunnelWatchdog } from "../src/tunnel/watchdog.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "gmcp-34d-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }).catch(() => {});
  }
});

interface SeededFixture {
  dataDir: string;
  accessToken: string;
  refreshToken: string;
  goalTitle: string;
  port: number;
}

async function seedSqliteFixture(
  dataDir: string,
  opts?: { port?: number; goalTitle?: string; withTokens?: boolean },
): Promise<SeededFixture> {
  const port = opts?.port ?? 18788;
  const goalTitle = opts?.goalTitle ?? "Original Goal Alpha";

  const lock = acquireDataDirLock(dataDir);
  const db = GmcpDatabase.open({ dataDir, mode: "create_fresh", lock });
  let accessToken = "";
  let refreshToken = "";
  try {
    const repos = new SqliteRepoRegistryStore(db);
    await repos.upsertRepo({
      id: "alpha",
      name: "Alpha Repo",
      path: dataDir,
      enabled: true,
      allowShell: false,
      allowWrite: false,
      profile: "standard",
    });

    const goals = new SqliteGoalsStore(db);
    await goals.add("alpha", { title: goalTitle, note: "Seeded for 34-D tests" });

    if (opts?.withTokens !== false) {
      const oauth = new SqliteOAuthStore(db);
      const client = await oauth.createClient(["http://127.0.0.1:9999/cb"], {
        clientName: "Test Client",
        tokenEndpointAuthMethod: "none",
      });

      const tokens = new SqliteTokenStore(db);
      const issued = await tokens.issueToken({
        clientId: client.clientId,
        repoId: "alpha",
        readOnly: false,
        resource: null,
        scope: "mcp",
      });
      accessToken = issued.accessToken;
      refreshToken = issued.refreshToken;
    }
  } finally {
    db.close();
    lock.release();
  }

  await saveBootstrapConfig(dataDir, { ...DEFAULT_BOOTSTRAP_CONFIG, port });
  // Second save ensures config.json.bak is populated alongside config.json
  await saveBootstrapConfig(dataDir, { ...DEFAULT_BOOTSTRAP_CONFIG, port });

  return { dataDir, accessToken, refreshToken, goalTitle, port };
}

async function readGoalTitles(dataDir: string): Promise<string[]> {
  const lock = acquireDataDirLock(dataDir);
  const db = GmcpDatabase.open({ dataDir, mode: "existing", lock });
  try {
    const goals = new SqliteGoalsStore(db);
    const list = await goals.list("alpha");
    return list.goals.map((g) => g.title);
  } finally {
    db.close();
    lock.release();
  }
}

async function countActiveTokens(dataDir: string): Promise<{ access: number; refresh: number }> {
  const lock = acquireDataDirLock(dataDir);
  const db = GmcpDatabase.open({ dataDir, mode: "existing", lock });
  try {
    const access = (
      db.raw.query("SELECT COUNT(*) AS c FROM oauth_access_tokens").get() as { c: number }
    ).c;
    const refresh = (
      db.raw.query("SELECT COUNT(*) AS c FROM oauth_refresh_tokens").get() as { c: number }
    ).c;
    return { access, refresh };
  } finally {
    db.close();
    lock.release();
  }
}

async function spawnInlineBun(
  script: string,
  env?: Record<string, string>,
  timeoutMs = 15_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, "-e", script], {
    cwd: process.cwd(),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // already exited
    }
  }, timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      throw new Error(
        `spawnInlineBun timed out after ${timeoutMs}ms (stdout=${stdout.slice(0, 200)}, stderr=${stderr.slice(0, 200)})`,
      );
    }
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
    try {
      if (proc.exitCode === null) proc.kill();
    } catch {
      // already exited
    }
  }
}

describe("Package 34-D §9.5.1 — Concurrency, DB gating, SSE termination, watchdog suspension & lock ownership", () => {
  test("serializes backup + bootstrap config save, excludes initiating request, terminates SSE, gates DB reads/writes, suspends watchdog, rebuilds stores, and holds one continuous DataDirLock", async () => {
    const dataDir = await makeTempDir();
    await seedSqliteFixture(dataDir, { goalTitle: "Before Mutation", port: 18788 });

    const lock = acquireDataDirLock(dataDir);
    const db = GmcpDatabase.open({ dataDir, mode: "existing", lock });

    let restartCalled = 0;
    let resolveInFlightProbe!: () => void;
    let probeStarted!: () => void;
    const probeStartedPromise = new Promise<void>((r) => {
      probeStarted = r;
    });
    const probeGate = new Promise<void>((r) => {
      resolveInFlightProbe = r;
    });

    const watchdog = new TunnelWatchdog({
      port: 18788,
      instanceId: "test-inst",
      getPublicBaseUrl: () => "https://example.ts.net",
      allowAutoHeal: true,
      isManagedTailscaleActive: () => true,
      getManagedTailscaleUrl: () => "https://example.ts.net",
      probeFn: async () => {
        probeStarted();
        await probeGate;
        // Return unhealthy to verify suspend() blocks restartManagedTailscaleFn even after in-flight probe completes
        return {
          configured: true,
          ok: false,
          url: "https://example.ts.net/health",
          checkedAt: new Date().toISOString(),
          error: "simulated outage",
        };
      },
      restartManagedTailscaleFn: async () => {
        restartCalled += 1;
        return { ok: true };
      },
      intervalMs: 60_000,
    });

    let reopenedStoreGoalCount = -1;
    let sessionsInvalidated = 0;
    let sseClosed = 0;
    let secondProcessBlocked = false;

    const controller = new MaintenanceController({
      dataDir,
      lock,
      db,
      watchdog,
      invalidateSessions: () => {
        sessionsInvalidated += 1;
      },
      onDatabaseReopened: async (newDb) => {
        const goals = new SqliteGoalsStore(newDb);
        const list = await goals.list("alpha");
        reopenedStoreGoalCount = list.goals.length;
      },
      drainTimeoutMs: 2_000,
    });

    try {
      // 1. Create baseline backup concurrently with saveBootstrapConfig (serialized via mutex)
      const [backupRes, savedCfg] = await Promise.all([
        controller.createBackup("manual"),
        controller.saveBootstrapConfig({ ...DEFAULT_BOOTSTRAP_CONFIG, port: 19999 }),
      ]);
      expect(backupRes.manifest.reason).toBe("manual");
      expect(backupRes.manifest.vacuumDurationMs).toBeGreaterThanOrEqual(0);
      expect(savedCfg.port).toBe(19999);

      // Mutate live DB after backup so restore has a visible diff
      await controller.runDbOperation(async (liveDb) => {
        const goals = new SqliteGoalsStore(liveDb);
        await goals.add("alpha", { title: "Post-Backup Mutation" });
      });

      // 2. Register passive SSE stream and start an in-flight genuine DB op + in-flight watchdog probe
      controller.registerSseStream(() => {
        sseClosed += 1;
      });

      let releaseInFlightDbOp!: () => void;
      const dbOpEntered = new Promise<void>((r) => {
        void controller.runDbOperation(async () => {
          r();
          await new Promise<void>((done) => {
            releaseInFlightDbOp = done;
          });
        });
      });
      await dbOpEntered;

      // Idle daily backup MUST defer while activeDbOps > 0
      const deferredDaily = await controller.triggerIdleDailyBackupIfEligible();
      expect(deferredDaily.ran).toBe(false);
      expect(deferredDaily.skippedReason).toBe("active_db_ops");

      // Start an in-flight watchdog probe
      const inFlightProbePromise = watchdog.probeNow();
      await probeStartedPromise;

      // 3. Initiate restore from inside a maintenance-flagged call (verifies zero self-deadlock)
      const restorePromise = controller.runDbOperation(
        async () => {
          return controller.restoreFromBackup({
            generationId: backupRes.manifest.generationId,
            revokeTokens: false,
            testHooks: {
              onAfterJournalState: async (state) => {
                if (state === "originals_quarantined") {
                  // Verify a second process CANNOT acquire DataDirLock while live DB is closed!
                  const child = await spawnInlineBun(
                    `import { acquireDataDirLock } from "./src/store/database.ts";
                     try {
                       const l = acquireDataDirLock(${JSON.stringify(dataDir)});
                       l.release();
                       process.exit(0);
                     } catch (e) {
                       console.error(e?.code || e?.message || String(e));
                       process.exit(42);
                     }`,
                  );
                  secondProcessBlocked = child.exitCode === 42 && child.stderr.includes("LOCK_HELD");
                }
              },
            },
          });
        },
        { isMaintenanceRequest: true },
      );

      // Give enterExclusiveMaintenance a tick to transition into maintenance_draining
      await Bun.sleep(20);
      expect(sseClosed).toBe(1);
      expect(controller.getState()).toBe("maintenance_draining");

      // New DB reads/writes MUST be rejected while draining
      await expect(controller.runDbOperation(() => "should-fail")).rejects.toMatchObject({
        code: "MAINTENANCE_ACTIVE",
      });

      // Unblock watchdog probe & in-flight DB op so maintenance proceeds
      resolveInFlightProbe();
      releaseInFlightDbOp();

      const restoreResult = await restorePromise;
      await inFlightProbePromise;

      expect(restoreResult.outcome).toBe("committed");
      expect(secondProcessBlocked).toBe(true);
      expect(restartCalled).toBe(0); // Watchdog suspend suppressed restart!
      expect(sessionsInvalidated).toBe(1);
      expect(reopenedStoreGoalCount).toBe(1); // Rebuilt store sees original 1 goal
      expect(controller.getState()).toBe("idle");

      // Subsequent DB read through rebuilt handle succeeds (zero closed-handle errors)
      const titles = await controller.runDbOperation(async (liveDb) => {
        const goals = new SqliteGoalsStore(liveDb);
        return (await goals.list("alpha")).goals.map((g) => g.title);
      });
      expect(titles).toEqual(["Before Mutation"]);

      // Now that activeDbOps === 0, idle daily backup runs cleanly
      const dailyRes = await controller.triggerIdleDailyBackupIfEligible();
      expect(dailyRes.ran).toBe(true);
      expect(dailyRes.result?.manifest.reason).toBe("daily");
    } finally {
      controller.close();
      if (lock.held) lock.release();
    }
  });

  test("daily backup retention keeps last 3 verified generations and never deletes last known good", async () => {
    const dataDir = await makeTempDir();
    await seedSqliteFixture(dataDir);
    const lock = acquireDataDirLock(dataDir);
    const db = GmcpDatabase.open({ dataDir, mode: "existing", lock });
    try {
      const baseMs = Date.UTC(2026, 5, 1, 12, 0, 0);
      for (let i = 0; i < 5; i++) {
        await createVerifiedBackup({
          dataDir,
          db,
          lock,
          reason: "daily",
          dailyRetentionCount: 3,
          nowMs: baseMs + i * 60_000,
        });
      }
      const list = await listVerifiedBackups(dataDir, lock);
      const dailyOnly = list.filter((b) => b.reason === "daily" && b.verified);
      expect(dailyOnly.length).toBe(3);

      // Failed 6th backup must NOT delete any of the 3 verified backups
      await expect(
        createVerifiedBackup({
          dataDir,
          db,
          lock,
          reason: "daily",
          dailyRetentionCount: 3,
          nowMs: baseMs + 6 * 60_000,
          testHooks: {
            injectIoError: (op) => {
              if (op === "backup_vacuum") {
                const err = new Error("ENOSPC: no space left") as NodeJS.ErrnoException;
                err.code = "ENOSPC";
                throw err;
              }
            },
          },
        }),
      ).rejects.toThrow(/ENOSPC/);

      const listAfterFail = await listVerifiedBackups(dataDir, lock);
      expect(listAfterFail.filter((b) => b.reason === "daily" && b.verified).length).toBe(3);
    } finally {
      db.close();
      lock.release();
    }
  });
});

describe("Package 34-D §9.5.2 — Corrupted backups & immutable scratch-copy verification", () => {
  test("rejects tampered DB, truncated DB, bad manifest SHA-256, FK/consistency violation, unsupported user_version, and stray sidecar without creating sidecars in backup dir", async () => {
    const dataDir = await makeTempDir();
    await seedSqliteFixture(dataDir);
    const lock = acquireDataDirLock(dataDir);
    const db = GmcpDatabase.open({ dataDir, mode: "existing", lock });
    try {
      const base = await createVerifiedBackup({ dataDir, db, lock, reason: "manual" });
      const genId = base.manifest.generationId;
      const genDir = base.backupDir;

      // Clean verification must leave ZERO sidecars in data/backups/<genId>/
      const verified = await verifyBackupGeneration(dataDir, genId, lock);
      expect(verified.verified).toBe(true);
      const filesInBackup = readdirSync(genDir).sort();
      expect(filesInBackup).toEqual(["config.json", "gmcp.sqlite", "manifest.json"]);

      // Helper to clone a valid backup into a new generation dir for isolated corruption tests
      const cloneGen = async (newId: string): Promise<string> => {
        const dest = path.join(dataDir, BACKUPS_DIRNAME, newId);
        await mkdir(dest, { recursive: true });
        for (const f of ["gmcp.sqlite", "config.json", "manifest.json"]) {
          await writeFile(path.join(dest, f), await readFile(path.join(genDir, f)));
        }
        const manifest = JSON.parse(await readFile(path.join(dest, "manifest.json"), "utf8"));
        manifest.generationId = newId;
        await writeFile(path.join(dest, "manifest.json"), JSON.stringify(manifest, null, 2));
        return dest;
      };

      // (a) Tampered DB bytes (SHA-256 mismatch)
      const tamperedDir = await cloneGen("20260601T000001Z-manual-aaaa1111");
      const rawDb = await readFile(path.join(tamperedDir, GMCP_DB_FILENAME));
      rawDb[rawDb.length - 1] = (rawDb[rawDb.length - 1]! ^ 0xff) & 0xff;
      await writeFile(path.join(tamperedDir, GMCP_DB_FILENAME), rawDb);
      await expect(verifyBackupGeneration(dataDir, "20260601T000001Z-manual-aaaa1111", lock)).rejects.toBeInstanceOf(
        BackupRestoreError,
      );

      // (b) Truncated DB
      const truncDir = await cloneGen("20260601T000002Z-manual-aaaa2222");
      await writeFile(path.join(truncDir, GMCP_DB_FILENAME), rawDb.subarray(0, 128));
      await expect(verifyBackupGeneration(dataDir, "20260601T000002Z-manual-aaaa2222", lock)).rejects.toBeInstanceOf(
        BackupRestoreError,
      );

      // (c) Mismatched manifest SHA-256
      const badManifestDir = await cloneGen("20260601T000003Z-manual-aaaa3333");
      const mBad = JSON.parse(await readFile(path.join(badManifestDir, "manifest.json"), "utf8"));
      mBad.dbSha256 = "0".repeat(64);
      await writeFile(path.join(badManifestDir, "manifest.json"), JSON.stringify(mBad, null, 2));
      await expect(verifyBackupGeneration(dataDir, "20260601T000003Z-manual-aaaa3333", lock)).rejects.toBeInstanceOf(
        BackupRestoreError,
      );

      // (d) Unsupported user_version (updated manifest hash so only user_version check catches it)
      const uvDir = await cloneGen("20260601T000004Z-manual-aaaa4444");
      const uvDb = new Database(path.join(uvDir, GMCP_DB_FILENAME));
      uvDb.exec("PRAGMA user_version = 99;");
      uvDb.close();
      // Remove any sidecars created by opening with bun:sqlite
      for (const s of ["-wal", "-shm", "-journal"]) {
        await rm(path.join(uvDir, `${GMCP_DB_FILENAME}${s}`), { force: true });
      }
      const uvHash = await streamFileSha256(path.join(uvDir, GMCP_DB_FILENAME));
      const mUv = JSON.parse(await readFile(path.join(uvDir, "manifest.json"), "utf8"));
      mUv.dbSha256 = uvHash.sha256;
      mUv.dbBytes = uvHash.bytes;
      await writeFile(path.join(uvDir, "manifest.json"), JSON.stringify(mUv, null, 2));
      await expect(verifyBackupGeneration(dataDir, "20260601T000004Z-manual-aaaa4444", lock)).rejects.toThrow(
        /user_version 99/i,
      );

      // (e) Stray sidecar inside backup directory
      const sidecarDir = await cloneGen("20260601T000005Z-manual-aaaa5555");
      await writeFile(path.join(sidecarDir, `${GMCP_DB_FILENAME}-wal`), "stray");
      await expect(verifyBackupGeneration(dataDir, "20260601T000005Z-manual-aaaa5555", lock)).rejects.toBeInstanceOf(
        BackupRestoreError,
      );

      // (f) Record consistency violation (repositories record_json.id mismatch)
      const consistDir = await cloneGen("20260601T000006Z-manual-aaaa6666");
      const cDb = new Database(path.join(consistDir, GMCP_DB_FILENAME));
      cDb.exec(`UPDATE repositories SET record_json = '{"id":"wrong-id"}' WHERE id = 'alpha';`);
      cDb.close();
      for (const s of ["-wal", "-shm", "-journal"]) {
        await rm(path.join(consistDir, `${GMCP_DB_FILENAME}${s}`), { force: true });
      }
      const cHash = await streamFileSha256(path.join(consistDir, GMCP_DB_FILENAME));
      const mC = JSON.parse(await readFile(path.join(consistDir, "manifest.json"), "utf8"));
      mC.dbSha256 = cHash.sha256;
      mC.dbBytes = cHash.bytes;
      await writeFile(path.join(consistDir, "manifest.json"), JSON.stringify(mC, null, 2));
      await expect(verifyBackupGeneration(dataDir, "20260601T000006Z-manual-aaaa6666", lock)).rejects.toThrow(
        /consistency check failed/i,
      );

      // Attempting to restore any corrupted backup fails without modifying live DB or deleting last good
      await expect(
        executeRestore({
          dataDir,
          lock,
          generationId: "20260601T000001Z-manual-aaaa1111",
          revokeTokens: false,
          liveDb: db,
        }),
      ).rejects.toBeInstanceOf(BackupRestoreError);

      // Original valid generation is still verified and sidecar-free
      expect((await verifyBackupGeneration(dataDir, genId, lock)).verified).toBe(true);
      expect(readdirSync(genDir).sort()).toEqual(["config.json", "gmcp.sqlite", "manifest.json"]);
    } finally {
      db.close();
      lock.release();
    }
  });
});

describe("Package 34-D §9.5.3 — Config-only recovery & corrupt-config safety backup", () => {
  test("config-only recovery restores corrupt config.json from config.json.bak without touching gmcp.sqlite", async () => {
    const dataDir = await makeTempDir();
    await seedSqliteFixture(dataDir, { port: 19001 });
    const dbHashBefore = (await streamFileSha256(path.join(dataDir, GMCP_DB_FILENAME))).sha256;
    const bakHashBefore = (await streamFileSha256(path.join(dataDir, "config.json.bak"))).sha256;

    // Corrupt primary config.json
    await writeFile(path.join(dataDir, "config.json"), "{corrupt json!!!");

    const lock = acquireDataDirLock(dataDir);
    try {
      const res = await executeConfigBackupRecovery({ dataDir, lock });
      expect(res.config.port).toBe(19001);
      expect(res.quarantineDir).not.toBeNull();
      expect(existsSync(path.join(res.quarantineDir!, "config.json"))).toBe(true);
    } finally {
      lock.release();
    }

    const dbHashAfter = (await streamFileSha256(path.join(dataDir, GMCP_DB_FILENAME))).sha256;
    const bakHashAfter = (await streamFileSha256(path.join(dataDir, "config.json.bak"))).sha256;
    expect(dbHashAfter).toBe(dbHashBefore);
    expect(bakHashAfter).toBe(bakHashBefore);
    expect((await loadBootstrapConfig(dataDir)).fileConfig.port).toBe(19001);
  });

  test("safety backup falls back to config.json.bak when config.json is corrupt, and skips cleanly when both are corrupt", async () => {
    const dataDir = await makeTempDir();
    await seedSqliteFixture(dataDir, { port: 19111 });

    // Create a clean backup first
    const lock1 = acquireDataDirLock(dataDir);
    let genId: string;
    const db1 = GmcpDatabase.open({ dataDir, mode: "existing", lock: lock1 });
    try {
      genId = (await createVerifiedBackup({ dataDir, db: db1, lock: lock1, reason: "manual" })).manifest.generationId;
    } finally {
      db1.close();
      lock1.release();
    }

    // Case A: config.json corrupt, config.json.bak valid -> safety backup succeeds using .bak
    await writeFile(path.join(dataDir, "config.json"), "NOT_JSON");
    const lock2 = acquireDataDirLock(dataDir);
    const db2 = GmcpDatabase.open({ dataDir, mode: "existing", lock: lock2 });
    try {
      const resA = await executeRestore({
        dataDir,
        lock: lock2,
        generationId: genId,
        revokeTokens: false,
        liveDb: db2,
      });
      expect(resA.outcome).toBe("committed");
      expect(resA.safetyBackupGenerationId).not.toBeNull();
      expect(resA.safetyBackupSkippedReason).toBeNull();
    } finally {
      if (!db2.isClosed) db2.close();
      lock2.release();
    }

    // Case B: BOTH config.json AND config.json.bak corrupt -> safety backup skipped cleanly
    await writeFile(path.join(dataDir, "config.json"), "CORRUPT_1");
    await writeFile(path.join(dataDir, "config.json.bak"), "CORRUPT_2");
    const lock3 = acquireDataDirLock(dataDir);
    const db3 = GmcpDatabase.open({ dataDir, mode: "existing", lock: lock3 });
    try {
      const resB = await executeRestore({
        dataDir,
        lock: lock3,
        generationId: genId,
        revokeTokens: false,
        liveDb: db3,
      });
      expect(resB.outcome).toBe("committed");
      expect(resB.safetyBackupGenerationId).toBeNull();
      expect(resB.safetyBackupSkippedReason).toBe("corrupt_bootstrap_config");
      expect(existsSync(path.join(resB.quarantineDir, "config.json"))).toBe(true);
      expect(existsSync(path.join(resB.quarantineDir, "config.json.bak"))).toBe(true);
    } finally {
      if (!db3.isClosed) db3.close();
      lock3.release();
    }

    expect((await loadBootstrapConfig(dataDir)).fileConfig.port).toBe(19111);
  });
});

describe("Package 34-D §9.5.4 — Disk & Windows I/O fault injection (ENOSPC, EACCES, EBUSY)", () => {
  test("recovers cleanly from EACCES on restore staging, EBUSY during quarantine, and ENOSPC during config publish", async () => {
    const dataDir = await makeTempDir();
    await seedSqliteFixture(dataDir, { goalTitle: "Stable Baseline", port: 19222 });

    const lock = acquireDataDirLock(dataDir);
    let genId: string;
    const db = GmcpDatabase.open({ dataDir, mode: "existing", lock });
    try {
      genId = (await createVerifiedBackup({ dataDir, db, lock, reason: "manual" })).manifest.generationId;
      // Add a post-backup goal
      await new SqliteGoalsStore(db).add("alpha", { title: "Live Change" });

      // 1. EACCES during restore_stage_copy -> fails before touching live DB
      await expect(
        executeRestore({
          dataDir,
          lock,
          generationId: genId,
          revokeTokens: false,
          liveDb: db,
          testHooks: {
            injectIoError: (op) => {
              if (op === "restore_stage_copy") {
                const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
                err.code = "EACCES";
                throw err;
              }
            },
          },
        }),
      ).rejects.toThrow(/EACCES/);
      expect(existsSync(path.join(dataDir, RESTORE_JOURNAL_FILENAME))).toBe(false);

      // 2. EBUSY during quarantine_move -> journal remains, recovery rolls forward cleanly
      let ebusyThrown = false;
      await expect(
        executeRestore({
          dataDir,
          lock,
          generationId: genId,
          revokeTokens: false,
          liveDb: db,
          testHooks: {
            injectIoError: (op) => {
              if (op === "quarantine_move" && !ebusyThrown) {
                ebusyThrown = true;
                const err = new Error("EBUSY: resource busy") as NodeJS.ErrnoException;
                err.code = "EBUSY";
                throw err;
              }
            },
          },
        }),
      ).rejects.toThrow(/EBUSY/);

      expect(existsSync(path.join(dataDir, RESTORE_JOURNAL_FILENAME))).toBe(true);

      // 3. ENOSPC during config_publish on recovery attempt -> still recoverable on next attempt!
      let enospcThrown = false;
      await expect(
        recoverRestoreJournal({
          dataDir,
          lock,
          testHooks: {
            injectIoError: (op) => {
              if (op === "config_publish" && !enospcThrown) {
                enospcThrown = true;
                const err = new Error("ENOSPC: no space left") as NodeJS.ErrnoException;
                err.code = "ENOSPC";
                throw err;
              }
            },
          },
        }),
      ).rejects.toThrow(/ENOSPC/);

      // Final recovery succeeds cleanly
      const recovered = await recoverRestoreJournal({ dataDir, lock });
      expect(recovered.outcome).toBe("committed");
      expect(existsSync(path.join(dataDir, RESTORE_JOURNAL_FILENAME))).toBe(false);
    } finally {
      if (!db.isClosed) db.close();
      lock.release();
    }

    expect(await readGoalTitles(dataDir)).toEqual(["Stable Baseline"]);
  });
});

describe("Package 34-D §9.5.5 — Unexpected artifacts, journal conflicts & mandatory Safeguards #1 and #2", () => {
  test("Safeguard #1 & #2: reset.journal takes strict precedence over migration & restore; new restore/config-recovery rejected on any unresolved journal", async () => {
    const dataDir = await makeTempDir();
    await seedSqliteFixture(dataDir);

    const lock = acquireDataDirLock(dataDir);
    let genId: string;
    const db = GmcpDatabase.open({ dataDir, mode: "existing", lock });
    try {
      genId = (await createVerifiedBackup({ dataDir, db, lock, reason: "manual" })).manifest.generationId;
    } finally {
      db.close();
      lock.release();
    }

    // Create a dummy migration.journal
    await writeFile(path.join(dataDir, MIGRATION_JOURNAL_FILENAME), JSON.stringify({ state: "staged" }));

    const lock2 = acquireDataDirLock(dataDir);
    try {
      // Safeguard #2: executeRestore and executeConfigBackupRecovery MUST reject with CONFLICT_JOURNAL
      await expect(
        executeRestore({ dataDir, lock: lock2, generationId: genId, revokeTokens: false, liveDb: null }),
      ).rejects.toMatchObject({ code: "CONFLICT_JOURNAL" });

      await expect(executeConfigBackupRecovery({ dataDir, lock: lock2 })).rejects.toMatchObject({
        code: "CONFLICT_JOURNAL",
      });
    } finally {
      lock2.release();
    }

    // Now write a corrupt/pending reset.journal alongside migration.journal
    await writeFile(path.join(dataDir, RESET_JOURNAL_FILENAME), JSON.stringify({ version: 1, operation: "factory_reset" }));

    // Safeguard #1: migrate-legacy.ts entry points MUST refuse when reset.journal exists
    await expect(recoverMigrationJournal({ dataDir, quiesceConfirmed: true })).rejects.toMatchObject({
      code: "PREEXISTING_ARTIFACT",
    });
    await expect(migrateLegacyDataDir({ dataDir, quiesceConfirmed: true })).rejects.toMatchObject({
      code: "PREEXISTING_ARTIFACT",
    });

    // Safeguard #1: recoverRestoreJournal MUST refuse when reset.journal exists
    const lock3 = acquireDataDirLock(dataDir);
    try {
      await expect(recoverRestoreJournal({ dataDir, lock: lock3 })).rejects.toMatchObject({
        code: "CONFLICT_JOURNAL",
      });
    } finally {
      lock3.release();
    }

    // Clean up fake journals
    await rm(path.join(dataDir, MIGRATION_JOURNAL_FILENAME), { force: true });
    await rm(path.join(dataDir, RESET_JOURNAL_FILENAME), { force: true });

    // Corrupt/truncated restore.journal fails with JOURNAL_INVALID
    await writeFile(path.join(dataDir, RESTORE_JOURNAL_FILENAME), "{truncated");
    const lock4 = acquireDataDirLock(dataDir);
    try {
      const status = await inspectStartupJournals(dataDir);
      expect(status.restoreJournalPresent).toBe(true);
      expect(status.restoreJournalState).toBe("corrupt");
      await expect(recoverRestoreJournal({ dataDir, lock: lock4 })).rejects.toMatchObject({
        code: "JOURNAL_INVALID",
      });
    } finally {
      lock4.release();
    }
  });

  test("factory reset preserves pre-existing unresolved restore.journal and restores it byte-identically on reset_rolling_back", async () => {
    const dataDir = await makeTempDir();
    await seedSqliteFixture(dataDir, { goalTitle: "Pre-Reset Goal" });

    const preExistingRestoreJournalBytes = JSON.stringify({
      version: 1,
      restoreId: "prior-unresolved-restore",
      state: "originals_quarantined",
      note: "must survive reset rollback byte-identically",
    });
    const restoreJournalPath = path.join(dataDir, RESTORE_JOURNAL_FILENAME);
    await writeFile(restoreJournalPath, preExistingRestoreJournalBytes, "utf8");
    const expectedRestoreJournalSha = (await streamFileSha256(restoreJournalPath)).sha256;

    const lock = acquireDataDirLock(dataDir);
    try {
      // Interrupt factory reset right after reset_quarantining (mid-move)
      let stopped = false;
      await expect(
        executeFactoryReset({
          dataDir,
          lock,
          liveDb: null,
          testHooks: {
            onAfterQuarantineFileMove: async () => {
              if (!stopped) {
                stopped = true;
                throw new Error("SIMULATED_CRASH_MID_RESET_QUARANTINE");
              }
            },
          },
        }),
      ).rejects.toThrow("SIMULATED_CRASH_MID_RESET_QUARANTINE");

      // Corrupt the reset staging dir so recovery MUST enter reset_rolling_back!
      const resetJournal = JSON.parse(await readFile(path.join(dataDir, RESET_JOURNAL_FILENAME), "utf8"));
      await rm(resetJournal.stagingDir, { recursive: true, force: true });

      const rolledBack = await recoverPendingMaintenanceJournals({ dataDir, lock });
      expect(rolledBack.kind).toBe("reset");
      if (rolledBack.kind === "reset") {
        expect(rolledBack.result.outcome).toBe("rolled_back");
      }

      // reset.journal removed, pre-existing restore.journal restored byte-identically!
      expect(existsSync(path.join(dataDir, RESET_JOURNAL_FILENAME))).toBe(false);
      expect(existsSync(restoreJournalPath)).toBe(true);
      const actualSha = (await streamFileSha256(restoreJournalPath)).sha256;
      expect(actualSha).toBe(expectedRestoreJournalSha);
    } finally {
      lock.release();
    }
  });

  test("rejects dangling symlinks via lstat", async () => {
    const dataDir = await makeTempDir();
    await seedSqliteFixture(dataDir);
    await rm(path.join(dataDir, "config.json"), { force: true });
    let symlinkCreated = false;
    try {
      await symlink(path.join(dataDir, "nonexistent-target.json"), path.join(dataDir, "config.json"), "file");
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode may forbid file symlinks; skip gracefully if EPERM
    }
    if (!symlinkCreated) return;

    const lock = acquireDataDirLock(dataDir);
    try {
      await expect(executeConfigBackupRecovery({ dataDir, lock })).rejects.toMatchObject({
        code: "UNSAFE_ARTIFACT",
      });
    } finally {
      lock.release();
    }
  });
});

const SINGLE_CRASH_TEST_TIMEOUT_MS = 20_000;
const MULTI_CRASH_TEST_TIMEOUT_MS = 45_000;

describe("Package 34-D §9.5.6 — Repeated child-process termination matrix (roll-forward & durable rollback)", () => {
  const restoreBoundaries = [
    "candidate_verified",
    "safety_backup_created",
    "quarantining_originals_mid_move",
    "originals_quarantined",
    "post_rename_pre_db_published",
    "db_published",
    "config_bak_published",
    "config_published",
    "committed",
  ] as const;

  for (const boundary of restoreBoundaries) {
    test(`restore child crash at boundary "${boundary}" recovers deterministically`, async () => {
      const dataDir = await makeTempDir(`gmcp-34d-r-${boundary.slice(0, 8)}-`);
      await seedSqliteFixture(dataDir, { goalTitle: "Backup Target Goal", port: 19333 });

      const lock1 = acquireDataDirLock(dataDir);
      let genId: string;
      const db1 = GmcpDatabase.open({ dataDir, mode: "existing", lock: lock1 });
      try {
        genId = (await createVerifiedBackup({ dataDir, db: db1, lock: lock1, reason: "manual" })).manifest.generationId;
        await new SqliteGoalsStore(db1).add("alpha", { title: "Live Mutated Goal" });
      } finally {
        db1.close();
        lock1.release();
      }

      const workerScript = `
        import { acquireDataDirLock, GmcpDatabase } from "./src/store/database.ts";
        import { executeRestore } from "./src/store/backup.ts";
        const dataDir = ${JSON.stringify(dataDir)};
        const genId = ${JSON.stringify(genId)};
        const boundary = ${JSON.stringify(boundary)};
        const lock = acquireDataDirLock(dataDir);
        const db = GmcpDatabase.open({ dataDir, mode: "existing", lock });
        await executeRestore({
          dataDir,
          lock,
          generationId: genId,
          revokeTokens: false,
          liveDb: db,
          testHooks: {
            onAfterJournalState: (state) => {
              if (state === boundary) process.exit(137);
            },
            onAfterQuarantineFileMove: () => {
              if (boundary === "quarantining_originals_mid_move") process.exit(137);
            },
            onAfterDbRenameBeforeJournal: () => {
              if (boundary === "post_rename_pre_db_published") process.exit(137);
            },
          },
        });
      `;

      const child = await spawnInlineBun(workerScript);
      expect(child.exitCode).toBe(137);

      // Run recovery
      const lock2 = acquireDataDirLock(dataDir);
      try {
        const rec = await recoverPendingMaintenanceJournals({ dataDir, lock: lock2 });
        expect(rec.kind).toBe("restore");
        if (rec.kind === "restore") {
          if (boundary === "candidate_verified" || boundary === "safety_backup_created") {
            // Pre-quarantine crashes roll back cleanly leaving live DB intact
            expect(rec.result.outcome).toBe("rolled_back");
          } else {
            // Quarantine onward rolls forward cleanly to restored backup
            expect(rec.result.outcome).toBe("committed");
          }
        }
        expect(existsSync(path.join(dataDir, RESTORE_JOURNAL_FILENAME))).toBe(false);
      } finally {
        lock2.release();
      }

      const titles = await readGoalTitles(dataDir);
      if (boundary === "candidate_verified" || boundary === "safety_backup_created") {
        expect(titles).toContain("Live Mutated Goal");
      } else {
        expect(titles).toEqual(["Backup Target Goal"]);
      }
    }, SINGLE_CRASH_TEST_TIMEOUT_MS);
  }

  test("repeated child-process crashes during restore rolling_back converge deterministically without sidecar mixing", async () => {
    const dataDir = await makeTempDir("gmcp-34d-rb-");
    await seedSqliteFixture(dataDir, { goalTitle: "Original Live Goal", port: 19444 });

    const lock1 = acquireDataDirLock(dataDir);
    let genId: string;
    const db1 = GmcpDatabase.open({ dataDir, mode: "existing", lock: lock1 });
    try {
      genId = (await createVerifiedBackup({ dataDir, db: db1, lock: lock1, reason: "manual" })).manifest.generationId;
      await new SqliteGoalsStore(db1).add("alpha", { title: "Must Survive Rollback" });
    } finally {
      db1.close();
      lock1.release();
    }

    // Crash at originals_quarantined
    const crash1 = await spawnInlineBun(`
      import { acquireDataDirLock, GmcpDatabase } from "./src/store/database.ts";
      import { executeRestore } from "./src/store/backup.ts";
      const lock = acquireDataDirLock(${JSON.stringify(dataDir)});
      const db = GmcpDatabase.open({ dataDir: ${JSON.stringify(dataDir)}, mode: "existing", lock });
      await executeRestore({
        dataDir: ${JSON.stringify(dataDir)},
        lock,
        generationId: ${JSON.stringify(genId)},
        revokeTokens: false,
        liveDb: db,
        testHooks: { onAfterJournalState: (s) => { if (s === "originals_quarantined") process.exit(137); } },
      });
    `);
    expect(crash1.exitCode).toBe(137);

    // Delete staging dir so recovery MUST enter rolling_back
    const j = JSON.parse(await readFile(path.join(dataDir, RESTORE_JOURNAL_FILENAME), "utf8"));
    await rm(j.stagingDir, { recursive: true, force: true });

    // Crash mid-rollback right after persisting state: "rolling_back"
    const crash2 = await spawnInlineBun(`
      import { acquireDataDirLock } from "./src/store/database.ts";
      import { recoverRestoreJournal } from "./src/store/backup.ts";
      const lock = acquireDataDirLock(${JSON.stringify(dataDir)});
      await recoverRestoreJournal({
        dataDir: ${JSON.stringify(dataDir)},
        lock,
        testHooks: { onAfterJournalState: (s) => { if (s === "rolling_back") process.exit(137); } },
      });
    `);
    expect(crash2.exitCode).toBe(137);

    // Crash AGAIN mid-rollback after moving 1st file back
    const crash3 = await spawnInlineBun(`
      import { acquireDataDirLock } from "./src/store/database.ts";
      import { recoverRestoreJournal } from "./src/store/backup.ts";
      const lock = acquireDataDirLock(${JSON.stringify(dataDir)});
      await recoverRestoreJournal({
        dataDir: ${JSON.stringify(dataDir)},
        lock,
        testHooks: { onAfterRollbackFileMove: () => { process.exit(137); } },
      });
    `);
    expect(crash3.exitCode).toBe(137);

    // Final recovery converges cleanly in rolling_back
    const lockFinal = acquireDataDirLock(dataDir);
    try {
      const res = await recoverRestoreJournal({ dataDir, lock: lockFinal });
      expect(res.outcome).toBe("rolled_back");
      expect(existsSync(path.join(dataDir, RESTORE_JOURNAL_FILENAME))).toBe(false);
    } finally {
      lockFinal.release();
    }

    const titles = await readGoalTitles(dataDir);
    expect(titles).toContain("Original Live Goal");
    expect(titles).toContain("Must Survive Rollback");
  }, MULTI_CRASH_TEST_TIMEOUT_MS);

  const resetBoundaries = [
    "reset_staged",
    "reset_quarantining_mid_move",
    "reset_quarantined",
    "post_rename_pre_db_published",
    "db_published",
    "config_bak_published",
    "config_published",
    "committed",
  ] as const;

  for (const boundary of resetBoundaries) {
    test(`factory-reset child crash at boundary "${boundary}" recovers deterministically`, async () => {
      const dataDir = await makeTempDir(`gmcp-34d-fr-${boundary.slice(0, 8)}-`);
      await seedSqliteFixture(dataDir, { goalTitle: "Pre-Reset Goal", port: 19555 });

      const child = await spawnInlineBun(`
        import { acquireDataDirLock, GmcpDatabase } from "./src/store/database.ts";
        import { executeFactoryReset } from "./src/store/backup.ts";
        const dataDir = ${JSON.stringify(dataDir)};
        const boundary = ${JSON.stringify(boundary)};
        const lock = acquireDataDirLock(dataDir);
        const db = GmcpDatabase.open({ dataDir, mode: "existing", lock });
        await executeFactoryReset({
          dataDir,
          lock,
          liveDb: db,
          testHooks: {
            onAfterJournalState: (state) => {
              if (state === boundary) process.exit(137);
            },
            onAfterQuarantineFileMove: () => {
              if (boundary === "reset_quarantining_mid_move") process.exit(137);
            },
            onAfterDbRenameBeforeJournal: () => {
              if (boundary === "post_rename_pre_db_published") process.exit(137);
            },
          },
        });
      `);
      expect(child.exitCode).toBe(137);

      const lock2 = acquireDataDirLock(dataDir);
      try {
        const rec = await recoverResetJournal({ dataDir, lock: lock2 });
        if (boundary === "reset_staged") {
          expect(rec.outcome).toBe("rolled_back");
        } else {
          expect(rec.outcome).toBe("committed");
        }
        expect(existsSync(path.join(dataDir, RESET_JOURNAL_FILENAME))).toBe(false);
      } finally {
        lock2.release();
      }

      const lockCheck = acquireDataDirLock(dataDir);
      const dbCheck = GmcpDatabase.open({ dataDir, mode: "existing", lock: lockCheck });
      try {
        const repos = (await new SqliteRepoRegistryStore(dbCheck).get()).repos;
        if (boundary === "reset_staged") {
          expect(repos.length).toBe(1);
        } else {
          // Fresh empty Schema v1 DB!
          expect(repos.length).toBe(0);
        }
      } finally {
        dbCheck.close();
        lockCheck.release();
      }
    }, SINGLE_CRASH_TEST_TIMEOUT_MS);
  }

  test("repeated child-process crashes during reset_rolling_back converge deterministically", async () => {
    const dataDir = await makeTempDir("gmcp-34d-fr-rb-");
    await seedSqliteFixture(dataDir, { goalTitle: "Survive Reset Rollback" });

    const crash1 = await spawnInlineBun(`
      import { acquireDataDirLock } from "./src/store/database.ts";
      import { executeFactoryReset } from "./src/store/backup.ts";
      const lock = acquireDataDirLock(${JSON.stringify(dataDir)});
      await executeFactoryReset({
        dataDir: ${JSON.stringify(dataDir)},
        lock,
        liveDb: null,
        testHooks: { onAfterJournalState: (s) => { if (s === "reset_quarantined") process.exit(137); } },
      });
    `);
    expect(crash1.exitCode).toBe(137);

    // Delete reset staging so recovery must enter reset_rolling_back
    const j = JSON.parse(await readFile(path.join(dataDir, RESET_JOURNAL_FILENAME), "utf8"));
    await rm(j.stagingDir, { recursive: true, force: true });

    // Crash repeatedly during reset_rolling_back
    const crash2 = await spawnInlineBun(`
      import { acquireDataDirLock } from "./src/store/database.ts";
      import { recoverResetJournal } from "./src/store/backup.ts";
      const lock = acquireDataDirLock(${JSON.stringify(dataDir)});
      await recoverResetJournal({
        dataDir: ${JSON.stringify(dataDir)},
        lock,
        testHooks: { onAfterRollbackFileMove: () => { process.exit(137); } },
      });
    `);
    expect(crash2.exitCode).toBe(137);

    const lockFinal = acquireDataDirLock(dataDir);
    try {
      const res = await recoverResetJournal({ dataDir, lock: lockFinal });
      expect(res.outcome).toBe("rolled_back");
      expect(existsSync(path.join(dataDir, RESET_JOURNAL_FILENAME))).toBe(false);
    } finally {
      lockFinal.release();
    }

    expect(await readGoalTitles(dataDir)).toEqual(["Survive Reset Rollback"]);
  }, MULTI_CRASH_TEST_TIMEOUT_MS);
});

describe("Package 34-D §9.5.7 — Token restoration vs. revocation", () => {
  test("revokeTokens: true revokes access & refresh tokens in staged DB while source backup stays byte-identical & sidecar-free; revokeTokens: false preserves tokens", async () => {
    const dataDir = await makeTempDir();
    await seedSqliteFixture(dataDir, { withTokens: true });

    const lock1 = acquireDataDirLock(dataDir);
    let genId: string;
    let backupDir: string;
    const db1 = GmcpDatabase.open({ dataDir, mode: "existing", lock: lock1 });
    try {
      const created = await createVerifiedBackup({ dataDir, db: db1, lock: lock1, reason: "manual" });
      genId = created.manifest.generationId;
      backupDir = created.backupDir;
    } finally {
      db1.close();
      lock1.release();
    }

    const sourceDbHashBefore = (await streamFileSha256(path.join(backupDir, GMCP_DB_FILENAME))).sha256;

    // 1. Restore with revokeTokens: true
    const lock2 = acquireDataDirLock(dataDir);
    const db2 = GmcpDatabase.open({ dataDir, mode: "existing", lock: lock2 });
    try {
      const resRevoke = await executeRestore({
        dataDir,
        lock: lock2,
        generationId: genId,
        revokeTokens: true,
        liveDb: db2,
      });
      expect(resRevoke.outcome).toBe("committed");
      expect(resRevoke.revokedTokenCount).toBeGreaterThanOrEqual(2);
    } finally {
      if (!db2.isClosed) db2.close();
      lock2.release();
    }

    expect(await countActiveTokens(dataDir)).toEqual({ access: 0, refresh: 0 });
    // Source backup MUST remain byte-identical and sidecar-free!
    const sourceDbHashAfter = (await streamFileSha256(path.join(backupDir, GMCP_DB_FILENAME))).sha256;
    expect(sourceDbHashAfter).toBe(sourceDbHashBefore);
    expect(readdirSync(backupDir).sort()).toEqual(["config.json", "gmcp.sqlite", "manifest.json"]);

    // 2. Restore same backup with revokeTokens: false -> tokens preserved!
    const lock3 = acquireDataDirLock(dataDir);
    const db3 = GmcpDatabase.open({ dataDir, mode: "existing", lock: lock3 });
    try {
      const resKeep = await executeRestore({
        dataDir,
        lock: lock3,
        generationId: genId,
        revokeTokens: false,
        liveDb: db3,
      });
      expect(resKeep.outcome).toBe("committed");
      expect(resKeep.revokedTokenCount).toBe(0);
    } finally {
      if (!db3.isClosed) db3.close();
      lock3.release();
    }

    expect(await countActiveTokens(dataDir)).toEqual({ access: 1, refresh: 1 });
  });
});

describe("Package 34-D §9.5.8 — Safe Recovery Mode isolation, reset, restart & VACUUM INTO pause", () => {
  test("enforces requestIP loopback & fail-closed null, Host allowlist, proxy/Tailscale 404, no token in /admin HTML, 401 auth, 503 /health, 409 conflict, and FACTORY_RESET", async () => {
    const dataDir = await makeTempDir();
    await seedSqliteFixture(dataDir, { goalTitle: "Before Recovery Reset" });

    // Create a verified backup so status lists it
    const lockInit = acquireDataDirLock(dataDir);
    const dbInit = GmcpDatabase.open({ dataDir, mode: "existing", lock: lockInit });
    try {
      const b = await createVerifiedBackup({ dataDir, db: dbInit, lock: lockInit, reason: "manual" });
      expect(b.manifest.vacuumDurationMs).toBeGreaterThanOrEqual(0);
    } finally {
      dbInit.close();
      lockInit.release();
    }

    let forcedIpMode: "real" | "null" | "remote" = "real";
    const logs: string[] = [];
    const controller = new MaintenanceController({ dataDir });
    const handle = startRecoveryServer({
      dataDir,
      controller,
      reason: "Simulated startup integrity failure",
      failureCode: "INTEGRITY_FAILED",
      port: 0,
      logger: (m) => logs.push(m),
      onExit: () => {},
      getRequestIp: (req, srv) => {
        if (forcedIpMode === "null") return null;
        if (forcedIpMode === "remote") return { address: "100.64.0.42" };
        return srv.requestIP(req);
      },
    });

    try {
      // Recovery token printed to owner console (local only)
      expect(logs.some((l) => l.includes(handle.recoveryToken))).toBe(true);

      // 1. /health returns 503 with Cache-Control: no-store
      const healthRes = await fetch(`${handle.url}/health`);
      expect(healthRes.status).toBe(503);
      expect(healthRes.headers.get("cache-control")).toBe("no-store");
      const healthJson = (await healthRes.json()) as { ok: boolean; mode: string; failureCode: string };
      expect(healthJson.ok).toBe(false);
      expect(healthJson.mode).toBe("recovery");
      expect(healthJson.failureCode).toBe("INTEGRITY_FAILED");

      // 2. /admin HTML MUST NEVER embed the recovery token
      const adminRes = await fetch(`${handle.url}/admin`);
      expect(adminRes.status).toBe(200);
      const adminHtml = await adminRes.text();
      expect(adminHtml).toContain("GMcp Safe Recovery Mode");
      expect(adminHtml).not.toContain(handle.recoveryToken);

      // 3. Fail-closed 404 when requestIP returns null or non-loopback
      forcedIpMode = "null";
      expect((await fetch(`${handle.url}/health`)).status).toBe(404);
      forcedIpMode = "remote";
      expect((await fetch(`${handle.url}/health`)).status).toBe(404);
      forcedIpMode = "real";

      // 4. Reject DNS-rebinding Host header and all proxy / Tailscale headers with 404
      const dnsRebind = await fetch(`${handle.url}/health`, {
        headers: { Host: `evil.attacker.test:${handle.port}` },
      });
      expect(dnsRebind.status).toBe(404);

      for (const h of [
        "x-forwarded-for",
        "x-forwarded-host",
        "x-forwarded-proto",
        "forwarded",
        "tailscale-user-login",
        "tailscale-user-name",
      ]) {
        const res = await fetch(`${handle.url}/health`, { headers: { [h]: "spoofed" } });
        expect(res.status).toBe(404);
      }

      // 5. Public routes remain completely unmounted (404)
      expect((await fetch(`${handle.url}/mcp`, { method: "POST" })).status).toBe(404);
      expect((await fetch(`${handle.url}/oauth/authorize`)).status).toBe(404);

      // 6. /api/recovery/* requires recovery token (401 without or with wrong token)
      expect((await fetch(`${handle.url}/api/recovery/status`)).status).toBe(401);
      expect(
        (
          await fetch(`${handle.url}/api/recovery/status`, {
            headers: { "X-GMCP-Recovery-Token": "wrong-token" },
          })
        ).status,
      ).toBe(401);

      // 7. Authenticated status (both X-GMCP-Recovery-Token and Authorization: Bearer)
      const statusRes = await fetch(`${handle.url}/api/recovery/status`, {
        headers: { Authorization: `Bearer ${handle.recoveryToken}` },
      });
      expect(statusRes.status).toBe(200);
      expect(statusRes.headers.get("cache-control")).toBe("no-store");
      const statusJson = (await statusRes.json()) as {
        ok: boolean;
        backups: Array<{ generationId: string; verified: boolean }>;
        bootstrapConfig: { primaryValid: boolean; backupValid: boolean };
      };
      expect(statusJson.ok).toBe(true);
      expect(statusJson.bootstrapConfig.primaryValid).toBe(true);
      expect(statusJson.backups.length).toBe(1);
      expect(statusJson.backups[0]!.verified).toBe(true);

      // 8. POST /api/recovery/restore returns 409 when migration.journal exists
      await writeFile(path.join(dataDir, MIGRATION_JOURNAL_FILENAME), "{}");
      const conflictRes = await fetch(`${handle.url}/api/recovery/restore`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GMCP-Recovery-Token": handle.recoveryToken,
        },
        body: JSON.stringify({
          kind: "backup",
          generationId: statusJson.backups[0]!.generationId,
          revokeTokens: false,
          confirm: "RESTORE",
        }),
      });
      expect(conflictRes.status).toBe(409);
      await rm(path.join(dataDir, MIGRATION_JOURNAL_FILENAME), { force: true });

      // 9. POST /api/recovery/reset executes crash-safe FACTORY_RESET via reset.journal
      const resetRes = await fetch(`${handle.url}/api/recovery/reset`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GMCP-Recovery-Token": handle.recoveryToken,
        },
        body: JSON.stringify({ confirm: "FACTORY_RESET" }),
      });
      expect(resetRes.status).toBe(200);
      const resetJson = (await resetRes.json()) as { ok: boolean; result: { outcome: string } };
      expect(resetJson.ok).toBe(true);
      expect(resetJson.result.outcome).toBe("committed");

      // After reset, inspectDataDirArtifacts sees only clean DB + config (no journals)
      const artifactsAfter = inspectDataDirArtifacts(dataDir);
      expect(artifactsAfter.hasJournals).toBe(false);
      expect(artifactsAfter.hasSqliteDb).toBe(true);
    } finally {
      await handle.stop(true);
      controller.close();
    }
  });

  test("POST /api/recovery/restart returns 200 without deadlocking and exits with RESTART_EXIT_CODE=75 under GMCP_SUPERVISED=1", async () => {
    const dataDir = await makeTempDir("gmcp-34d-restart-");
    await seedSqliteFixture(dataDir);

    const token = "fixed-recovery-token-for-restart-test";
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
        import { MaintenanceController } from "./src/store/backup.ts";
        import { startRecoveryServer } from "./src/store/recovery-server.ts";
        const controller = new MaintenanceController({ dataDir: ${JSON.stringify(dataDir)} });
        const handle = startRecoveryServer({
          dataDir: ${JSON.stringify(dataDir)},
          controller,
          reason: "restart test",
          failureCode: "TEST",
          port: 0,
          logger: () => {},
        });
        console.log("READY:" + handle.url);
      `,
      ],
      {
        cwd: process.cwd(),
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          GMCP_SUPERVISED: "1",
          GMCP_RECOVERY_TOKEN: token,
        },
      },
    );

    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let serverUrl = "";
    while (!serverUrl) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const match = /READY:(http:\/\/127\.0\.0\.1:\d+)/.exec(buf);
      if (match) serverUrl = match[1]!;
    }
    reader.releaseLock();
    expect(serverUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const res = await fetch(`${serverUrl}/api/recovery/restart`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GMCP-Recovery-Token": token,
      },
      body: JSON.stringify({ confirm: "RESTART" }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; supervised: boolean; exitCode: number };
    expect(json).toEqual({ ok: true, supervised: true, exitCode: RESTART_EXIT_CODE });

    const exitCode = await child.exited;
    expect(exitCode).toBe(RESTART_EXIT_CODE);

    // DataDirLock MUST be released after child exits cleanly
    const lockAfter = acquireDataDirLock(dataDir);
    lockAfter.release();
  });
});

// ---------------------------------------------------------------------------
// 9. Self Re-Audit Hardening Regressions
// ---------------------------------------------------------------------------

describe("Package 34-D §9 hardening regressions", () => {
  test("pre-restore safety backup rejects non-regular/symlink config.json as UNSAFE_ARTIFACT instead of falling back to .bak", async () => {
    const dataDir = await makeTempDir("gmcp-34d-cfg-unsafe-");
    await seedSqliteFixture(dataDir);

    // Replace config.json with a directory (non-regular file) while config.json.bak remains valid
    const cfgPath = path.join(dataDir, "config.json");
    await rm(cfgPath, { force: true });
    await mkdir(cfgPath);

    const lock = acquireDataDirLock(dataDir);
    const db = GmcpDatabase.open({ dataDir, mode: "existing", lock });
    try {
      await expect(
        createVerifiedBackup({ dataDir, db, lock, reason: "pre-restore" }),
      ).rejects.toMatchObject({ code: "UNSAFE_ARTIFACT" });
    } finally {
      db.close();
      lock.release();
    }
  });

  test("saveBootstrapConfig rejects in recovery mode and when unresolved journals exist", async () => {
    const dataDir = await makeTempDir("gmcp-34d-savecfg-guard-");
    await seedSqliteFixture(dataDir);

    const controller = new MaintenanceController({ dataDir });
    try {
      await controller.openExistingDatabase();

      // Unresolved restore.journal must block saveBootstrapConfig (Safeguard #2)
      const restoreJournalPath = path.join(dataDir, RESTORE_JOURNAL_FILENAME);
      await writeFile(restoreJournalPath, "{}", "utf8");
      await expect(
        controller.saveBootstrapConfig({ ...DEFAULT_BOOTSTRAP_CONFIG, port: 9101 }),
      ).rejects.toMatchObject({ code: "CONFLICT_JOURNAL" });
      await rm(restoreJournalPath, { force: true });

      // Recovery mode must block saveBootstrapConfig
      controller.setRecoveryMode();
      await expect(
        controller.saveBootstrapConfig({ ...DEFAULT_BOOTSTRAP_CONFIG, port: 9102 }),
      ).rejects.toMatchObject({ code: "MAINTENANCE_ACTIVE" });
    } finally {
      controller.close();
    }
  });

  test("enterExclusiveMaintenance restores state and resumes watchdog if stopTunnel throws; reopenAfterCommit:false enters recovery instead of idle with null DB", async () => {
    const dataDir = await makeTempDir("gmcp-34d-maint-recover-");
    await seedSqliteFixture(dataDir);

    let failTunnelStop = true;
    const watchdog = new TunnelWatchdog({
      port: 8788,
      instanceId: "test-inst",
      getPublicBaseUrl: () => "",
      intervalMs: 60_000,
      initialDelayMs: 60_000,
    });
    watchdog.start();

    const controller = new MaintenanceController({
      dataDir,
      watchdog,
      stopTunnel: async () => {
        if (failTunnelStop) throw new Error("tunnel stop failed");
      },
    });

    try {
      await controller.openExistingDatabase();
      const backup = await controller.createBackup("manual");

      // 1. stopTunnel() failure must NOT wedge state in maintenance_draining or leave watchdog suspended
      await expect(
        controller.restoreFromBackup({ generationId: backup.manifest.generationId, revokeTokens: false }),
      ).rejects.toThrow("tunnel stop failed");
      expect(controller.getState()).toBe("idle");
      expect(watchdog.isSuspended()).toBe(false);

      // 2. reopenAfterCommit: false must leave controller in "recovery", never "idle" with null DB
      failTunnelStop = false;
      const res = await controller.restoreFromBackup({
        generationId: backup.manifest.generationId,
        revokeTokens: false,
        reopenAfterCommit: false,
      });
      expect(res.outcome).toBe("committed");
      expect(controller.getDatabase()).toBeNull();
      expect(controller.getState()).toBe("recovery");
    } finally {
      watchdog.stop();
      controller.close();
    }
  });

  test("intra-dataDir symlink/junction at data/quarantine is rejected as UNSAFE_ARTIFACT", async () => {
    const dataDir = await makeTempDir("gmcp-34d-quarantine-link-");
    await seedSqliteFixture(dataDir);

    const controller = new MaintenanceController({ dataDir });
    try {
      await controller.openExistingDatabase();
      const backup = await controller.createBackup("manual");

      // Point data/quarantine at data/backups (an intra-dataDir target!)
      const quarantineRoot = path.join(dataDir, "quarantine");
      const backupsRoot = path.join(dataDir, BACKUPS_DIRNAME);
      const linkType = process.platform === "win32" ? "junction" : "dir";
      await symlink(backupsRoot, quarantineRoot, linkType);

      await expect(
        controller.restoreFromBackup({ generationId: backup.manifest.generationId, revokeTokens: false }),
      ).rejects.toMatchObject({ code: "UNSAFE_ARTIFACT" });

      await expect(controller.factoryReset()).rejects.toMatchObject({ code: "UNSAFE_ARTIFACT" });
    } finally {
      controller.close();
    }
  });

  test("recoverMigrationJournal rejects when restore.journal coexists, and /api/recovery/status degrades gracefully on unsafe backups dir", async () => {
    const dataDir = await makeTempDir("gmcp-34d-status-degrade-");
    await seedSqliteFixture(dataDir);

    // 1. recoverMigrationJournal enforces restore.journal > migration.journal precedence
    await writeFile(path.join(dataDir, MIGRATION_JOURNAL_FILENAME), "{}", "utf8");
    await writeFile(path.join(dataDir, RESTORE_JOURNAL_FILENAME), "{}", "utf8");
    await expect(recoverMigrationJournal({ dataDir, quiesceConfirmed: true })).rejects.toThrow(/restore\.journal/i);
    await rm(path.join(dataDir, MIGRATION_JOURNAL_FILENAME), { force: true });
    await rm(path.join(dataDir, RESTORE_JOURNAL_FILENAME), { force: true });

    // 2. Replace data/backups with a regular file (unsafe) and verify GET /api/recovery/status returns 200 JSON with backupsError
    const backupsRoot = path.join(dataDir, BACKUPS_DIRNAME);
    await rm(backupsRoot, { recursive: true, force: true });
    await writeFile(backupsRoot, "not-a-dir", "utf8");

    const controller = new MaintenanceController({ dataDir });
    const handle = startRecoveryServer({
      dataDir,
      controller,
      reason: "unsafe backups test",
      failureCode: "UNSAFE_ARTIFACT",
      port: 0,
      logger: () => {},
    });
    try {
      const res = await fetch(`${handle.url}/api/recovery/status`, {
        headers: { "X-GMCP-Recovery-Token": handle.recoveryToken },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; backups: unknown[]; backupsError?: string };
      expect(body.ok).toBe(true);
      expect(body.backups).toEqual([]);
      expect(typeof body.backupsError).toBe("string");
      expect(body.backupsError!.length).toBeGreaterThan(0);
    } finally {
      await handle.stop(true);
      controller.close();
    }
  });

  test("reset.journal rejects path-traversal, nested, and reserved artifact names without touching outside files", async () => {
    const parentDir = await makeTempDir("gmcp-34d-reset-traversal-");
    const dataDir = path.join(parentDir, "data");
    await mkdir(dataDir, { recursive: true });
    await seedSqliteFixture(dataDir);

    const outsidePath = path.join(parentDir, "outside-secret.txt");
    await writeFile(outsidePath, "do-not-move", "utf8");
    const { sha256: outsideSha } = await streamFileSha256(outsidePath);

    const resetId = "01900000-0000-7000-8000-000000000001";
    const stagingDir = path.join(dataDir, `.reset-staging-${resetId}`);
    const quarantineDir = path.join(dataDir, "quarantine", `factory-reset-${resetId}`);
    await mkdir(stagingDir, { recursive: true });
    await writeFile(path.join(stagingDir, GMCP_DB_FILENAME), "dummy", "utf8");
    await writeFile(path.join(stagingDir, "config.json"), "{}", "utf8");
    const { sha256: stagedDbSha } = await streamFileSha256(path.join(stagingDir, GMCP_DB_FILENAME));
    const { sha256: stagedCfgSha } = await streamFileSha256(path.join(stagingDir, "config.json"));

    const lock = acquireDataDirLock(dataDir);
    try {
      for (const badName of [
        "../outside-secret.txt",
        "..\\outside-secret.txt",
        "sub/nested.txt",
        "..",
        "reset.journal",
        "quarantine",
        ".gmcp.lock",
        `.reset-staging-${resetId}`,
      ]) {
        const forged = {
          version: 1,
          operation: "factory_reset",
          resetId,
          state: "reset_quarantining",
          stagingDir,
          quarantineDir,
          stagedDbSha256: stagedDbSha,
          stagedConfigSha256: stagedCfgSha,
          artifactsToQuarantine: [{ name: badName, kind: "file", sha256: outsideSha }],
        };
        await writeFile(path.join(dataDir, RESET_JOURNAL_FILENAME), JSON.stringify(forged, null, 2), "utf8");
        await expect(recoverResetJournal({ dataDir, lock })).rejects.toMatchObject({ code: "JOURNAL_INVALID" });
      }
      // Outside file MUST remain completely untouched
      expect(await readFile(outsidePath, "utf8")).toBe("do-not-move");
    } finally {
      lock.release();
    }
  });

  test("openExistingDatabase and failed restore never reopen or resume idle while an unresolved maintenance journal exists", async () => {
    const dataDir = await makeTempDir("gmcp-34d-journal-gate-");
    await seedSqliteFixture(dataDir);

    // 1. openExistingDatabase rejects when any unresolved journal exists
    const restoreJournalPath = path.join(dataDir, RESTORE_JOURNAL_FILENAME);
    await writeFile(restoreJournalPath, "{}", "utf8");
    const gatedController = new MaintenanceController({ dataDir });
    try {
      await expect(gatedController.openExistingDatabase()).rejects.toMatchObject({ code: "CONFLICT_JOURNAL" });
      expect(gatedController.getDatabase()).toBeNull();
    } finally {
      gatedController.close();
    }
    await rm(restoreJournalPath, { force: true });

    // 2. If restore fails AFTER candidate_verified journal is written (before liveDb closes),
    // controller must close liveDb, enter "recovery", and NOT resume watchdog
    const watchdog = new TunnelWatchdog({
      port: 8788,
      instanceId: "test-inst-gate",
      getPublicBaseUrl: () => "",
      intervalMs: 60_000,
      initialDelayMs: 60_000,
    });
    watchdog.start();
    const controller = new MaintenanceController({ dataDir, watchdog });
    try {
      await controller.openExistingDatabase();
      const backup = await controller.createBackup("manual");

      await expect(
        controller.restoreFromBackup({
          generationId: backup.manifest.generationId,
          revokeTokens: false,
          testHooks: {
            injectIoError: (op) => {
              if (op === "backup_vacuum") {
                throw new BackupRestoreError("IO_ERROR", "Simulated safety-backup vacuum failure");
              }
            },
          },
        }),
      ).rejects.toMatchObject({ code: "IO_ERROR" });

      expect(existsSync(restoreJournalPath)).toBe(true);
      expect(controller.getDatabase()).toBeNull();
      expect(controller.getState()).toBe("recovery");
      expect(watchdog.isSuspended()).toBe(true);
    } finally {
      watchdog.stop();
      controller.close();
    }
  });

  test("migrateLegacyDataDir enforces restore.journal precedence even when migration.journal is present", async () => {
    const dataDir = await makeTempDir("gmcp-34d-migrate-precedence-");
    await seedSqliteFixture(dataDir);

    await writeFile(path.join(dataDir, MIGRATION_JOURNAL_FILENAME), "{}", "utf8");
    await writeFile(path.join(dataDir, RESTORE_JOURNAL_FILENAME), "{}", "utf8");

    await expect(
      migrateLegacyDataDir({ dataDir, quiesceConfirmed: true }),
    ).rejects.toThrow(/restore\.journal/i);
  });

  test("triggerIdleDailyBackupIfEligible checks eligibility atomically inside the mutex (no duplicate daily backups or runs during active DB ops)", async () => {
    const dataDir = await makeTempDir("gmcp-34d-daily-atomic-");
    await seedSqliteFixture(dataDir);

    let fakeNow = Date.UTC(2026, 11, 30, 10, 0, 0);
    const controller = new MaintenanceController({
      dataDir,
      dailyIntervalMs: 60_000,
      now: () => fakeNow,
    });
    try {
      await controller.openExistingDatabase();

      // 1. Three concurrent calls at the exact same instant -> ONLY ONE runs
      const results = await Promise.all([
        controller.triggerIdleDailyBackupIfEligible(),
        controller.triggerIdleDailyBackupIfEligible(),
        controller.triggerIdleDailyBackupIfEligible(),
      ]);
      const ranCount = results.filter((r) => r.ran).length;
      const skippedCount = results.filter((r) => !r.ran && r.skippedReason === "interval_not_elapsed").length;
      expect(ranCount).toBe(1);
      expect(skippedCount).toBe(2);

      // 2. Advance past interval, hold an active DB op, and verify daily backup skips atomically
      fakeNow += 120_000;
      let releaseDbOp!: () => void;
      const dbOpStarted = new Promise<void>((resolve) => {
        void controller.runDbOperation(async () => {
          resolve();
          await new Promise<void>((r) => {
            releaseDbOp = r;
          });
        });
      });
      await dbOpStarted;
      try {
        const skipped = await controller.triggerIdleDailyBackupIfEligible();
        expect(skipped).toEqual({ ran: false, skippedReason: "active_db_ops" });
      } finally {
        releaseDbOp();
      }
    } finally {
      controller.close();
    }
  });

  test("openExistingDatabase only enters idle after onDatabaseReopened succeeds; on failure it closes the handle, clears db, and enters recovery", async () => {
    const dataDir = await makeTempDir("gmcp-34d-open-failsafe-");
    await seedSqliteFixture(dataDir);

    let capturedHandle: GmcpDatabase | null = null;
    let shouldFailRebuild = true;
    const controller = new MaintenanceController({
      dataDir,
      onDatabaseReopened: async (db) => {
        capturedHandle = db;
        if (shouldFailRebuild) {
          throw new Error("store rebuild failed");
        }
      },
    });
    try {
      await expect(controller.openExistingDatabase()).rejects.toThrow("store rebuild failed");
      expect(capturedHandle).not.toBeNull();
      expect(capturedHandle!.isClosed).toBe(true);
      expect(controller.getDatabase()).toBeNull();
      expect(controller.getState()).toBe("recovery");
      await expect(controller.runDbOperation(() => "nope")).rejects.toMatchObject({ code: "MAINTENANCE_ACTIVE" });

      // Once store rebuild succeeds, openExistingDatabase transitions cleanly to idle
      shouldFailRebuild = false;
      const reopened = await controller.openExistingDatabase();
      expect(reopened.isClosed).toBe(false);
      expect(controller.getDatabase()).toBe(reopened);
      expect(controller.getState()).toBe("idle");
    } finally {
      controller.close();
    }
  });

  test("openExistingDatabase blocks DB operations and hides handle during delayed first-startup store initialization", async () => {
    const dataDir = await makeTempDir("gmcp-34d-startup-race-");
    await seedSqliteFixture(dataDir);

    let initStarted!: () => void;
    const initStartedPromise = new Promise<void>((resolve) => {
      initStarted = resolve;
    });
    let releaseInit!: () => void;
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });

    const controller = new MaintenanceController({
      dataDir,
      onDatabaseReopened: async () => {
        initStarted();
        await initGate;
      },
    });
    try {
      const openPromise = controller.openExistingDatabase();
      await initStartedPromise;

      // While async store initialization is still running, DB must NOT be exposed
      expect(controller.getDatabase()).toBeNull();
      expect(controller.getState()).toBe("restoring");
      await expect(controller.runDbOperation(() => "too-early")).rejects.toMatchObject({
        code: "MAINTENANCE_ACTIVE",
      });
      await expect(
        controller.runDbOperation(() => "too-early-maint", { isMaintenanceRequest: true }),
      ).rejects.toMatchObject({
        code: "MAINTENANCE_ACTIVE",
      });

      // Release store initialization -> DB handle becomes live and idle
      releaseInit();
      const db = await openPromise;
      expect(db.isClosed).toBe(false);
      expect(controller.getDatabase()).toBe(db);
      expect(controller.getState()).toBe("idle");
      const ok = await controller.runDbOperation((liveDb) => liveDb.isClosed);
      expect(ok).toBe(false);
    } finally {
      releaseInit?.();
      controller.close();
    }
  });

  test("createBackup rejects in recovery mode and when unresolved journals exist", async () => {
    const dataDir = await makeTempDir("gmcp-34d-backup-guards-");
    await seedSqliteFixture(dataDir);

    const controller = new MaintenanceController({ dataDir });
    try {
      await controller.openExistingDatabase();

      // 1. Recovery mode guard (even with an open DB handle)
      controller.setRecoveryMode();
      await expect(controller.createBackup("manual")).rejects.toMatchObject({
        code: "MAINTENANCE_ACTIVE",
      });

      // Re-open cleanly to return to idle
      controller.close();
    } finally {
      controller.close();
    }

    // 2. Unresolved journal guards (reset, restore, migration)
    for (const journalName of [RESET_JOURNAL_FILENAME, RESTORE_JOURNAL_FILENAME, MIGRATION_JOURNAL_FILENAME]) {
      const c = new MaintenanceController({ dataDir });
      try {
        await c.openExistingDatabase();
        const journalPath = path.join(dataDir, journalName);
        await writeFile(journalPath, "{}", "utf8");
        try {
          await expect(c.createBackup("manual")).rejects.toMatchObject({
            code: "CONFLICT_JOURNAL",
          });
          const skipped = await c.triggerIdleDailyBackupIfEligible();
          expect(skipped).toEqual({ ran: false, skippedReason: "unresolved_journal" });
        } finally {
          await rm(journalPath, { force: true });
        }
      } finally {
        c.close();
      }
    }
  });

  test("cleanupOrphanBackupStagingDirs requires exclusive lock and prunes only .staging-* dirs on open", async () => {
    const dataDir = await makeTempDir("gmcp-34d-staging-cleanup-");
    await seedSqliteFixture(dataDir);

    // Create a valid verified backup first
    const seedController = new MaintenanceController({ dataDir });
    let validGenId = "";
    try {
      await seedController.openExistingDatabase();
      const backup = await seedController.createBackup("manual");
      validGenId = backup.manifest.generationId;
    } finally {
      seedController.close();
    }

    const backupsRoot = path.join(dataDir, BACKUPS_DIRNAME);
    const orphanStagingDir = path.join(backupsRoot, ".staging-crashed-generation");
    await mkdir(orphanStagingDir, { recursive: true });
    await writeFile(path.join(orphanStagingDir, "partial.tmp"), "partial", "utf8");

    // 1. Released lock must be rejected without deleting the staging dir
    const releasedLock = acquireDataDirLock(dataDir);
    releasedLock.release();
    await expect(cleanupOrphanBackupStagingDirs(dataDir, releasedLock)).rejects.toMatchObject({
      code: "LOCK_ERROR",
    });
    expect(existsSync(orphanStagingDir)).toBe(true);

    // 2. Opening live DB under exclusive lock cleans .staging-* while preserving verified backup
    const controller = new MaintenanceController({ dataDir });
    try {
      await controller.openExistingDatabase();
      expect(existsSync(orphanStagingDir)).toBe(false);
      expect(existsSync(path.join(backupsRoot, validGenId))).toBe(true);
      const backups = await listVerifiedBackups(dataDir, controller.getLock());
      expect(backups.some((b) => b.generationId === validGenId && b.verified)).toBe(true);
    } finally {
      controller.close();
    }
  });
});
