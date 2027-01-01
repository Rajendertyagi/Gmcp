import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acquireDataDirLock,
  GmcpDatabase,
  upgradeLiveDatabaseV1ToV2IfNeeded,
} from "../src/store/database.ts";
import { findUnexpectedMemorySchemaArtifacts } from "../src/store/memory-schema.ts";
import {
  CURRENT_SCHEMA_VERSION,
  GMCP_DB_FILENAME,
  initializeSchemaV1,
  upgradeSchemaV1ToV2InTx,
  validateSchemaV1Connection,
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

  test("rejects malformed v1 schema (missing index or non-STRICT table) without mutating live file bytes", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "gmcp-v1-malformed-"));
    try {
      const dbPath = path.join(tmp, GMCP_DB_FILENAME);
      {
        using raw = new Database(dbPath, { create: true, strict: true });
        initializeSchemaV1(raw);
        // Drop a required v1 index while keeping all v1 tables, app_meta, and user_version=1 intact
        raw.exec("DROP INDEX goals_repo_status_seq;");
      }

      const beforeHash = new Bun.CryptoHasher("sha256").update(await Bun.file(dbPath).bytes()).digest("hex");
      using lock = acquireDataDirLock(tmp);
      expect(() => upgradeLiveDatabaseV1ToV2IfNeeded(tmp, lock)).toThrow(/missing required index/i);

      const afterHash = new Bun.CryptoHasher("sha256").update(await Bun.file(dbPath).bytes()).digest("hex");
      expect(afterHash).toBe(beforeHash);

      // Also verify non-STRICT v1 table is rejected without mutating live file bytes
      rmSync(dbPath, { force: true });
      {
        using raw = new Database(dbPath, { create: true, strict: true });
        initializeSchemaV1(raw);
        raw.exec("DROP TABLE theme; CREATE TABLE theme (singleton INTEGER PRIMARY KEY, record_json TEXT NOT NULL);");
      }
      const beforeHash2 = new Bun.CryptoHasher("sha256").update(await Bun.file(dbPath).bytes()).digest("hex");
      expect(() => upgradeLiveDatabaseV1ToV2IfNeeded(tmp, lock)).toThrow(/missing STRICT/i);
      const afterHash2 = new Bun.CryptoHasher("sha256").update(await Bun.file(dbPath).bytes()).digest("hex");
      expect(afterHash2).toBe(beforeHash2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("aborts upgrade before mutating live DB if independent verification of pre-upgrade safety backup fails", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "gmcp-v1-bad-backup-"));
    try {
      const dbPath = path.join(tmp, GMCP_DB_FILENAME);
      {
        using raw = new Database(dbPath, { create: true, strict: true });
        raw.exec("PRAGMA journal_mode = WAL;");
        initializeSchemaV1(raw);
        raw.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      }

      using lock = acquireDataDirLock(tmp);
      let capturedBackupPath = "";
      expect(() =>
        upgradeLiveDatabaseV1ToV2IfNeeded(tmp, lock, undefined, {
          onAfterSafetyBackupCreated(safetyBackupPath) {
            capturedBackupPath = safetyBackupPath;
            // Corrupt the safety backup synchronously before independent verification runs
            writeFileSync(safetyBackupPath, "corrupted-sqlite-bytes");
          },
        }),
      ).toThrow(/not a valid SQLite 3 database|corrupt/i);

      // Unverified/corrupt safety backup artifact must be cleaned up from data/backups
      expect(capturedBackupPath.length).toBeGreaterThan(0);
      expect(existsSync(capturedBackupPath)).toBe(false);

      // Live DB must still be intact Schema v1 (never mutated to v2)
      using checkDb = new Database(dbPath, { readonly: true, create: false, strict: true });
      const uv = checkDb.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
      expect(uv).toBe(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("recovers cleanly when an interrupted migration leaves a v1 file header with committed v2 WAL data", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "gmcp-v1-stale-wal-"));
    try {
      const dbPath = path.join(tmp, GMCP_DB_FILENAME);
      let originalInstanceId = "";
      {
        using raw = new Database(dbPath, { create: true, strict: true });
        raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
        originalInstanceId = initializeSchemaV1(raw).dbInstanceId;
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
        raw.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      }

      // Simulate an interruption right after v1->v2 commit BEFORE wal_checkpoint(TRUNCATE):
      // Hold a readonly reader so SQLite cannot auto-checkpoint page 1 back to gmcp.sqlite,
      // throw inside onAfterUpgradeCommitBeforeCheckpoint, then snapshot the uncheckpointed
      // main DB (user_version=1 in raw header) + WAL (committed v2 frames) without -shm.
      const reader = new Database(dbPath, { readonly: true, create: false, strict: true });
      reader.exec("BEGIN;");
      reader.query("SELECT COUNT(*) FROM repositories").get();

      const recoveredDir = mkdtempSync(path.join(os.tmpdir(), "gmcp-v1-stale-wal-rec-"));
      try {
        using lock = acquireDataDirLock(tmp);
        expect(() =>
          upgradeLiveDatabaseV1ToV2IfNeeded(tmp, lock, undefined, {
            onAfterUpgradeCommitBeforeCheckpoint() {
              // Copy raw gmcp.sqlite (header still v1) + gmcp.sqlite-wal (committed v2) while reader blocks checkpoint
              const recDbPath = path.join(recoveredDir, GMCP_DB_FILENAME);
              if (!existsSync(`${dbPath}-wal`)) {
                throw new Error("Expected uncheckpointed WAL to exist before checkpoint");
              }
              copyFileSync(dbPath, recDbPath);
              copyFileSync(`${dbPath}-wal`, `${recDbPath}-wal`);
              throw new Error("SIMULATED_CRASH_BEFORE_CHECKPOINT");
            },
          }),
        ).toThrow("SIMULATED_CRASH_BEFORE_CHECKPOINT");

        reader.exec("ROLLBACK;");
        reader.close(true);

        // Verify the captured snapshot genuinely has user_version=1 in its raw 100-byte file header + WAL without -shm
        const recDbPath = path.join(recoveredDir, GMCP_DB_FILENAME);
        const rawHeader = new Uint8Array(100);
        const fd = openSync(recDbPath, "r");
        try {
          readSync(fd, rawHeader, 0, 100, 0);
        } finally {
          closeSync(fd);
        }
        const rawUserVersion = new DataView(rawHeader.buffer).getUint32(60, false);
        expect(rawUserVersion).toBe(1);
        expect(existsSync(`${recDbPath}-wal`)).toBe(true);
        expect(existsSync(`${recDbPath}-shm`)).toBe(false);

        // Startup upgrade + normal open must recover cleanly without throwing IDENTITY_MISMATCH
        using recLock = acquireDataDirLock(recoveredDir);
        const res = upgradeLiveDatabaseV1ToV2IfNeeded(recoveredDir, recLock);
        expect(res.upgraded).toBe(false);

        using db = GmcpDatabase.open({ dataDir: recoveredDir, mode: "existing", lock: recLock });
        expect(db.identity.userVersion).toBe(CURRENT_SCHEMA_VERSION);
        expect(db.identity.dbInstanceId).toBe(originalInstanceId);
        const scopeRow = db.raw
          .query<{ generation: string }, [string]>("SELECT generation FROM memory_repo_scopes WHERE repo_id = ?")
          .get("alpha");
        expect(scopeRow?.generation).toMatch(/^[0-9a-f-]{36}$/);
        expect(() => assertStoreRecordConsistency(db)).not.toThrow();
      } finally {
        try {
          reader.close(true);
        } catch {
          // already closed
        }
        rmSync(recoveredDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("rejects unexpected memory-schema artifacts already present in v1 without mutating live file bytes", async () => {
    const cases: Array<{ label: string; tamperSql: string }> = [
      {
        label: "malformed memory_entries table",
        tamperSql: "CREATE TABLE memory_entries (id TEXT PRIMARY KEY);",
      },
      {
        label: "uppercase MEMORY_ENTRIES table",
        tamperSql: "CREATE TABLE MEMORY_ENTRIES (id TEXT PRIMARY KEY);",
      },
      {
        label: "incorrect memory_fts virtual table",
        tamperSql: "CREATE VIRTUAL TABLE memory_fts USING fts5(title, content, tokenize='unicode61');",
      },
      {
        label: "tampered memory trigger",
        tamperSql: "CREATE TRIGGER memory_entries_ai AFTER INSERT ON repositories BEGIN SELECT 1; END;",
      },
    ];

    for (const tc of cases) {
      const tmp = mkdtempSync(path.join(os.tmpdir(), "gmcp-v1-unexpected-mem-"));
      try {
        const dbPath = path.join(tmp, GMCP_DB_FILENAME);
        { 
          using raw = new Database(dbPath, { create: true, strict: true });
          raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
          initializeSchemaV1(raw);
          raw.exec(tc.tamperSql);
          raw.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        }

        const beforeHash = new Bun.CryptoHasher("sha256").update(await Bun.file(dbPath).bytes()).digest("hex");
        using lock = acquireDataDirLock(tmp);
        expect(() => upgradeLiveDatabaseV1ToV2IfNeeded(tmp, lock)).toThrow(/unexpected memory-schema artifacts/i);

        // Zero live file mutation (Section 5 precedence)
        const afterHash = new Bun.CryptoHasher("sha256").update(await Bun.file(dbPath).bytes()).digest("hex");
        expect(afterHash).toBe(beforeHash);

        // Direct in-tx upgrade call must also reject and preserve v1
        using directDb = new Database(dbPath, { create: false, strict: true });
        expect(() => upgradeSchemaV1ToV2InTx(directDb)).toThrow(/unexpected memory-schema artifacts/i);
        expect(directDb.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(1);
        expect(
          directDb.query<{ value: string }, []>("SELECT value FROM app_meta WHERE key = 'schema_version'").get()?.value,
        ).toBe("1");
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  test("validates complete v2 schema before commit and rolls back cleanly to valid v1 on malformed table, FTS, or trigger", () => {
    const cases: Array<{ label: string; expectedErr: RegExp; tamperInTx: (db: Database) => void }> = [
      {
        label: "malformed memory_repo_scopes table (non-STRICT)",
        expectedErr: /missing STRICT/i,
        tamperInTx(db) {
          db.exec("DROP TABLE memory_repo_scopes; CREATE TABLE memory_repo_scopes (repo_id TEXT PRIMARY KEY, generation TEXT NOT NULL);");
        },
      },
      {
        label: "incorrect FTS5 definition (missing tokenizer options & columns)",
        expectedErr: /memory_fts (columns|tokenizer) definition mismatch|memory_fts columns mismatch/i,
        tamperInTx(db) {
          db.exec(`
            DROP TABLE memory_fts;
            CREATE VIRTUAL TABLE memory_fts USING fts5(
              title, content,
              content='memory_entries', content_rowid='row_id',
              tokenize="unicode61"
            );
          `);
        },
      },
      {
        label: "incorrect FTS5 tokenizer wrapper (porter unicode61)",
        expectedErr: /memory_fts tokenizer definition mismatch/i,
        tamperInTx(db) {
          db.exec(`
            DROP TABLE memory_fts;
            CREATE VIRTUAL TABLE memory_fts USING fts5(
              title, content, entity, tags_text,
              content='memory_entries', content_rowid='row_id',
              tokenize="porter unicode61 remove_diacritics 2 tokenchars '-_'"
            );
          `);
        },
      },
      {
        label: "tampered FTS5 sync trigger",
        expectedErr: /trigger memory_entries_au definition mismatch/i,
        tamperInTx(db) {
          db.exec(`
            DROP TRIGGER memory_entries_au;
            CREATE TRIGGER memory_entries_au AFTER UPDATE ON memory_entries BEGIN
              SELECT 1;
            END;
          `);
        },
      },
    ];

    for (const tc of cases) {
      const tmp = mkdtempSync(path.join(os.tmpdir(), "gmcp-v1-tx-rollback-"));
      try {
        const dbPath = path.join(tmp, GMCP_DB_FILENAME);
        using raw = new Database(dbPath, { create: true, strict: true });
        raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
        const id1 = initializeSchemaV1(raw);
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

        expect(() =>
          upgradeSchemaV1ToV2InTx(raw, {
            onBeforeCommitValidate: tc.tamperInTx,
          }),
        ).toThrow(tc.expectedErr);

        // Transaction rollback must completely preserve Schema v1 with zero leftover memory artifacts
        const restoredV1 = validateSchemaV1Connection(raw, { fullIntegrity: true });
        expect(restoredV1.schemaVersion).toBe(1);
        expect(restoredV1.userVersion).toBe(1);
        expect(restoredV1.dbInstanceId).toBe(id1.dbInstanceId);
        expect(findUnexpectedMemorySchemaArtifacts(raw)).toEqual([]);
        expect(raw.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM repositories").get()?.c).toBe(1);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });
});
