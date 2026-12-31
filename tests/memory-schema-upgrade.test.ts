import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acquireDataDirLock,
  GmcpDatabase,
  upgradeLiveDatabaseV1ToV2IfNeeded,
} from "../src/store/database.ts";
import {
  CURRENT_SCHEMA_VERSION,
  GMCP_DB_FILENAME,
  initializeSchemaV1,
  verifyDatabaseIntegrity,
} from "../src/store/schema.ts";
import { assertStoreRecordConsistency } from "../src/store/sqlite/consistency.ts";

describe("M1: Schema v1 -> v2 live startup upgrade & durability", () => {
  test("upgrades real-shaped v1 DB atomically, preserves existing rows, seeds repo generations, and creates safety copy", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "gmcp-v1-to-v2-"));
    try {
      const dbPath = path.join(tmp, GMCP_DB_FILENAME);
      let originalInstanceId = "";

      // Create a genuine Schema v1 database with existing repo, goal, and setting rows
      {
        using raw = new Database(dbPath, { create: true, strict: true });
        raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
        const id1 = initializeSchemaV1(raw);
        originalInstanceId = id1.dbInstanceId;
        expect(id1.schemaVersion).toBe(1);
        expect(id1.userVersion).toBe(1);

        const now = Date.now();
        raw.query("INSERT INTO repositories (id, sort_order, record_json) VALUES (?, ?, ?)").run(
          "alpha",
          0,
          JSON.stringify({
            id: "alpha",
            name: "Alpha",
            path: tmp,
            enabled: true,
            profile: "standard",
            allowWrite: true,
            allowShell: false,
          }),
        );
        raw.query("INSERT INTO goals (repo_id, id, seq, status, updated_ms, record_json) VALUES (?, ?, ?, ?, ?, ?)").run(
          "alpha",
          "g1",
          1,
          "open",
          now,
          JSON.stringify({
            id: "g1",
            repoId: "alpha",
            title: "Keep me intact",
            status: "open",
            revision: 1,
            createdAt: new Date(now).toISOString(),
            updatedAt: new Date(now).toISOString(),
          }),
        );
        raw.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      }

      // Run one-time startup upgrade under DataDirLock
      using lock = acquireDataDirLock(tmp);
      const first = upgradeLiveDatabaseV1ToV2IfNeeded(tmp, lock);
      expect(first.upgraded).toBe(true);
      expect(first.seededRepos).toBe(1);
      expect(first.safetyBackupPath).not.toBeNull();
      expect(existsSync(first.safetyBackupPath!)).toBe(true);

      // Re-running upgrade is an idempotent no-op
      const second = upgradeLiveDatabaseV1ToV2IfNeeded(tmp, lock);
      expect(second.upgraded).toBe(false);

      // Open normally as v2 and verify identity, data preservation, seeded generation, and consistency
      using db = GmcpDatabase.open({ dataDir: tmp, mode: "existing", lock });
      expect(db.identity.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
      expect(db.identity.userVersion).toBe(2);
      expect(db.identity.dbInstanceId).toBe(originalInstanceId);

      const repoCount = db.raw.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM repositories").get()?.c;
      const goalCount = db.raw.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM goals").get()?.c;
      const scopeRow = db.raw
        .query<{ generation: string }, [string]>("SELECT generation FROM memory_repo_scopes WHERE repo_id = ?")
        .get("alpha");
      expect(repoCount).toBe(1);
      expect(goalCount).toBe(1);
      expect(scopeRow?.generation).toMatch(/^[0-9a-f-]{36}$/);

      expect(() => assertStoreRecordConsistency(db)).not.toThrow();

      // Verify full readonly integrity on upgraded file
      db.checkpoint("TRUNCATE");
      const integrity = verifyDatabaseIntegrity(dbPath);
      expect(integrity.ok).toBe(true);
      expect(integrity.identity.userVersion).toBe(2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("rejects incomplete/tampered v1 DB without mutating live file bytes and rejects unsafe backups artifact", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "gmcp-v1-invalid-"));
    try {
      const dbPath = path.join(tmp, GMCP_DB_FILENAME);
      {
        using raw = new Database(dbPath, { create: true, strict: true });
        raw.exec(`
          CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
          INSERT INTO app_meta (key, value) VALUES ('app_id', 'gmcp'), ('schema_version', '1');
          PRAGMA application_id = ${0x474d4350};
          PRAGMA user_version = 1;
        `);
      }

      const beforeBytes = await Bun.file(dbPath).bytes();
      const beforeHash = new Bun.CryptoHasher("sha256").update(beforeBytes).digest("hex");

      using lock = acquireDataDirLock(tmp);
      expect(() => upgradeLiveDatabaseV1ToV2IfNeeded(tmp, lock)).toThrow(/missing required tables/i);

      // Verify zero mutation of live file bytes (Section 5 precedence)
      const afterBytes = await Bun.file(dbPath).bytes();
      const afterHash = new Bun.CryptoHasher("sha256").update(afterBytes).digest("hex");
      expect(afterHash).toBe(beforeHash);

      // Now build a valid v1 DB but put a regular file at data/backups -> must reject before upgrade
      rmSync(dbPath, { force: true });
      {
        using raw = new Database(dbPath, { create: true, strict: true });
        initializeSchemaV1(raw);
      }
      await Bun.write(path.join(tmp, "backups"), "not-a-directory");
      expect(() => upgradeLiveDatabaseV1ToV2IfNeeded(tmp, lock)).toThrow(/symlink or not a real directory/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
