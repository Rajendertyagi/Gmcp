import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
import { probeFts5Capability, validateMemoryFtsIntegrity } from "./memory-schema.ts";
import { verifyDatabaseIntegrity } from "./schema.ts";
import { startGmcpServer } from "../server.ts";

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
  fts5Verified: boolean;
  serverLifecycleVerified: boolean;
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
          .query("INSERT INTO memory_repo_scopes (repo_id, generation) VALUES (?, ?)")
          .run("smoke", Bun.randomUUIDv7());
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

      // 2b. Verify FTS5 capability probe + live external-content FTS5 integrity
      const ftsProbe = probeFts5Capability();
      if (!ftsProbe.ok) {
        throw new Error(`FTS5 capability probe failed: ${ftsProbe.error ?? "unknown"}`);
      }
      validateMemoryFtsIntegrity(db.raw);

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

    // 6. Full production server lifecycle verification in an isolated directory
    const serverDataDir = path.join(smokeRoot, "server-data");
    const serverHandle = await startGmcpServer({
      dataDir: serverDataDir,
      env: { GMCP_BIND_HOST: "127.0.0.1" },
      portOverride: 0,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      disableBackgroundServices: true,
      logger: () => {},
    });

    let serverLifecycleVerified = false;
    try {
      if (!serverHandle || serverHandle.mode !== "normal" || !serverHandle.runtime || serverHandle.port <= 0) {
        throw new Error(
          `Expected normal server mode on ephemeral port, got mode=${serverHandle?.mode ?? "null"} port=${serverHandle?.port ?? 0}`,
        );
      }

      const baseUrl = serverHandle.url.replace(/\/+$/, "");
      const adminToken = await serverHandle.runtime.stores.tokens.getAdminToken();
      const authHeaders = {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      };

      const healthRes = await fetch(`${baseUrl}/health`);
      if (!healthRes.ok) {
        throw new Error(`Smoke /health failed with HTTP ${healthRes.status}`);
      }
      const healthBody = (await healthRes.json()) as { ok?: boolean; name?: string };
      if (!healthBody.ok || healthBody.name !== "gmcp") {
        throw new Error(`Unexpected /health payload: ${JSON.stringify(healthBody)}`);
      }

      const adminPageRes = await fetch(`${baseUrl}/admin`);
      if (!adminPageRes.ok) {
        throw new Error(`Smoke /admin failed with HTTP ${adminPageRes.status}`);
      }

      const statusRes = await fetch(`${baseUrl}/api/admin/storage/status`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      if (!statusRes.ok) {
        throw new Error(`Smoke /api/admin/storage/status failed with HTTP ${statusRes.status}`);
      }
      const statusBody = (await statusRes.json()) as {
        ok?: boolean;
        backend?: string;
        maintenance?: { dbOpen?: boolean };
      };
      if (!statusBody.ok || statusBody.backend !== "sqlite" || statusBody.maintenance?.dbOpen !== true) {
        throw new Error(`Unexpected storage status payload: ${JSON.stringify(statusBody)}`);
      }

      const backupRes = await fetch(`${baseUrl}/api/admin/storage/backups/create`, {
        method: "POST",
        headers: authHeaders,
      });
      if (!backupRes.ok) {
        throw new Error(`Smoke /api/admin/storage/backups/create failed with HTTP ${backupRes.status}`);
      }
      const backupBody = (await backupRes.json()) as { ok?: boolean; backup?: { generationId?: string } };
      const generationId = backupBody.backup?.generationId;
      if (!backupBody.ok || !generationId) {
        throw new Error(`Unexpected backup response: ${JSON.stringify(backupBody)}`);
      }

      const vacuumRes = await fetch(`${baseUrl}/api/admin/storage/vacuum`, {
        method: "POST",
        headers: authHeaders,
      });
      if (!vacuumRes.ok) {
        throw new Error(`Smoke /api/admin/storage/vacuum failed with HTTP ${vacuumRes.status}`);
      }

      const restoreRes = await fetch(`${baseUrl}/api/admin/storage/restore`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          kind: "backup",
          generationId,
          confirm: "RESTORE",
          revokeTokens: false,
        }),
      });
      if (!restoreRes.ok) {
        throw new Error(`Smoke /api/admin/storage/restore failed with HTTP ${restoreRes.status}`);
      }

      // Verify rebuilt runtime references serve authenticated requests after live restore
      const postRestoreStatus = await fetch(`${baseUrl}/api/admin/storage/status`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      if (!postRestoreStatus.ok) {
        throw new Error(`Post-restore storage status failed with HTTP ${postRestoreStatus.status}`);
      }
      const postRestoreBody = (await postRestoreStatus.json()) as {
        ok?: boolean;
        maintenance?: { dbOpen?: boolean };
      };
      if (!postRestoreBody.ok || postRestoreBody.maintenance?.dbOpen !== true) {
        throw new Error(`Unexpected post-restore status: ${JSON.stringify(postRestoreBody)}`);
      }

      // Verify zero legacy JSON runtime files were created
      for (const legacyFile of ["repos.json", "tokens.json", "oauth.json", "auth.json", "theme.json", "audit.jsonl"]) {
        if (existsSync(path.join(serverDataDir, legacyFile))) {
          throw new Error(`Unexpected legacy runtime file written during smoke test: ${legacyFile}`);
        }
      }

      serverLifecycleVerified = true;
    } finally {
      if (serverHandle) {
        await serverHandle.stop("sqlite-smoke");
      }
    }

    // Verify shutdown cleanly released the exclusive data-directory lock
    const postStopLock = acquireDataDirLock(serverDataDir);
    postStopLock.release();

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
      fts5Verified: true,
      serverLifecycleVerified,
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
