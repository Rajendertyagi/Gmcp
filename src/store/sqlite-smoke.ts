import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_BOOTSTRAP_CONFIG,
  loadBootstrapConfig,
  saveBootstrapConfig,
} from "./bootstrap-config.ts";
import {
  acquireDataDirLock,
  DataDirLockError,
  GmcpDatabase,
} from "./database.ts";
import { verifyDatabaseIntegrity } from "./schema.ts";

export interface SqliteSmokeReport {
  ok: true;
  bunVersion: string;
  platform: string;
  sqliteVersion: string;
  journalMode: string;
  synchronous: number;
  foreignKeys: number;
  busyTimeout: number;
  lockContentionRejected: boolean;
  snapshotCheckEnforced: boolean;
  vacuumBackupVerified: boolean;
  reopenIdentityVerified: boolean;
}

/**
 * Isolated Package 34-A smoke test for the compiled Windows executable (`gmcp.exe --sqlite-smoke`).
 * Operates exclusively in an isolated temporary directory — never touches production `data/`
 * and never activates production SQLite storage before Package 34-E cutover.
 */
export async function runSqliteSmoke(explicitTempDir?: string): Promise<SqliteSmokeReport> {
  const ownsTempDir = !explicitTempDir;
  const smokeRoot = explicitTempDir
    ? path.resolve(explicitTempDir)
    : mkdtempSync(path.join(os.tmpdir(), "gmcp-sqlite-smoke-"));
  const dataDir = path.join(smokeRoot, "data");
  const backupPath = path.join(smokeRoot, "smoke-backup.sqlite");

  try {
    // 1. Acquire race-safe OS-released exclusive lock & verify competing acquire fails
    using lock = acquireDataDirLock(dataDir);
    let lockContentionRejected = false;
    try {
      const second = acquireDataDirLock(dataDir);
      second.release();
    } catch (err) {
      if (err instanceof DataDirLockError && err.code === "LOCK_HELD") {
        lockContentionRejected = true;
      } else {
        throw err;
      }
    }
    if (!lockContentionRejected) {
      throw new Error("Expected competing acquireDataDirLock() to fail with LOCK_HELD.");
    }

    // 2. Fresh DB creation + pragma verification + bootstrap config round-trip
    let sqliteVersion = "";
    let journalMode = "";
    let synchronous = -1;
    let foreignKeys = -1;
    let busyTimeout = -1;
    let snapshotCheckEnforced = false;
    let dbInstanceId = "";

    {
      using db = GmcpDatabase.open({ dataDir, mode: "create_fresh", lock });
      sqliteVersion = db.pragmas.sqliteVersion;
      journalMode = db.pragmas.journalMode;
      synchronous = db.pragmas.synchronous;
      foreignKeys = db.pragmas.foreignKeys;
      busyTimeout = db.pragmas.busyTimeout;
      dbInstanceId = db.identity.dbInstanceId;

      const now = Date.now();
      db.immediate(() => {
        db.raw
          .query("INSERT INTO repositories (id, sort_order, record_json) VALUES (?, ?, ?)")
          .run("smoke", 0, JSON.stringify({ id: "smoke", name: "Smoke" }));
        db.raw
          .query(
            "INSERT INTO steer_notes (repo_id, id, seq, text, status, created_at, created_ms, shown_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run("smoke", "n1", 1, "check", "pending", new Date(now).toISOString(), now, 0);
        db.raw
          .query(
            "INSERT INTO snapshots (repo_id, id, rel_path, existed, created_ms, metadata_json, content) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .run("smoke", "s1", "a.txt", 1, now, JSON.stringify({}), new Uint8Array(0));
        db.raw
          .query(
            "INSERT INTO snapshots (repo_id, id, rel_path, existed, created_ms, metadata_json, content) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .run("smoke", "s2", "b.txt", 0, now, JSON.stringify({}), null);
      });

      // Verify snapshot consistency CHECK constraint rejects existed=0 with non-null content
      try {
        db.raw
          .query(
            "INSERT INTO snapshots (repo_id, id, rel_path, existed, created_ms, metadata_json, content) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .run("smoke", "s3", "c.txt", 0, now, JSON.stringify({}), new Uint8Array([1]));
      } catch {
        snapshotCheckEnforced = true;
      }
      if (!snapshotCheckEnforced) {
        throw new Error("Expected snapshots CHECK constraint to reject existed=0 with non-null content.");
      }

      // 3. Verified VACUUM INTO backup from live WAL
      db.vacuumInto(backupPath);
      db.checkpoint("TRUNCATE");
    }

    const integrity = verifyDatabaseIntegrity(backupPath);
    if (!integrity.ok || integrity.identity.dbInstanceId !== dbInstanceId) {
      throw new Error(`Backup integrity check failed: ${integrity.integrityResult}`);
    }

    // 4. Bootstrap config save & load
    await saveBootstrapConfig(dataDir, DEFAULT_BOOTSTRAP_CONFIG);
    const loadedCfg = await loadBootstrapConfig(dataDir, {});
    if (loadedCfg.effectiveConfig.port !== 8788 || loadedCfg.recoveredFromBackup) {
      throw new Error("Bootstrap config round-trip mismatch.");
    }

    // 5. Reopen existing DB (validating identity readonly before persistent PRAGMAs)
    let reopenIdentityVerified = false;
    {
      using db2 = GmcpDatabase.open({ dataDir, mode: "existing", lock });
      const countRow = db2.raw.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM snapshots").get();
      reopenIdentityVerified =
        db2.identity.dbInstanceId === dbInstanceId && (countRow?.c ?? 0) === 2;
    }
    if (!reopenIdentityVerified) {
      throw new Error("Reopened database identity or row count verification failed.");
    }

    lock.release();

    return {
      ok: true,
      bunVersion: Bun.version,
      platform: process.platform,
      sqliteVersion,
      journalMode,
      synchronous,
      foreignKeys,
      busyTimeout,
      lockContentionRejected,
      snapshotCheckEnforced,
      vacuumBackupVerified: true,
      reopenIdentityVerified,
    };
  } finally {
    if (ownsTempDir) {
      try {
        rmSync(smokeRoot, { recursive: true, force: true });
      } catch {
        // best-effort temp cleanup
      }
    }
  }
}
