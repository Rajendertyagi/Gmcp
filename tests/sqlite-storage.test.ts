import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BootstrapConfigError,
  DEFAULT_BOOTSTRAP_CONFIG,
  hasChangedBootstrapFields,
  loadBootstrapConfig,
  saveBootstrapConfig,
} from "../src/store/bootstrap-config.ts";
import {
  acquireDataDirLock,
  canonicalizePath,
  DataDirLockError,
  type DataDirLock,
  GmcpDatabase,
  inspectDataDirArtifacts,
} from "../src/store/database.ts";
import {
  DatabaseValidationError,
  GMCP_DB_FILENAME,
  isSqliteVersionSupported,
  verifyDatabaseIntegrity,
} from "../src/store/schema.ts";
import { runSqliteSmoke } from "../src/store/sqlite-smoke.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "gmcp-sqlite-test-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

describe("Package 34-A: SQLite foundation & schema contracts", () => {
  test("verifies embedded SQLite >= 3.51.3 and effective pragmas on fresh init", () => {
    const dataDir = makeTempDir();
    const dbPath = path.join(dataDir, GMCP_DB_FILENAME);
    {
      using db = GmcpDatabase.open({ dataDir, mode: "create_fresh" });
      expect(db.dbPath).toBe(dbPath);
      expect(isSqliteVersionSupported(db.pragmas.sqliteVersion)).toBe(true);
      expect(db.pragmas.foreignKeys).toBe(1);
      expect(db.pragmas.journalMode).toBe("wal");
      expect(db.pragmas.synchronous).toBe(2);
      expect(db.pragmas.busyTimeout).toBe(500);
      expect(db.pragmas.walAutocheckpoint).toBe(1000);
      expect(db.pragmas.cacheSize).toBe(-8192);
      expect(db.pragmas.tempStore).toBe(2);
      expect(db.pragmas.journalSizeLimit).toBe(67_108_864);
      expect(db.pragmas.mmapSize).toBe(0);
      expect(db.identity.appId).toBe("gmcp");
      expect(db.identity.userVersion).toBe(1);
      expect(db.identity.dbInstanceId.length).toBeGreaterThan(0);
    }

    // SQLITE_FCNTL_PERSIST_WAL = 0 + db.close(true) removes sidecar WAL/SHM cleanly
    expect(existsSync(dbPath)).toBe(true);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);

    const check = verifyDatabaseIntegrity(dbPath);
    expect(check.ok).toBe(true);
    expect(check.integrityResult).toBe("ok");
    expect(check.foreignKeyViolations).toBe(0);
  });

  test("Section 5 precedence: rejects foreign or future-version DB BEFORE applying persistent PRAGMAs (zero mutation)", () => {
    // Case 1: Foreign SQLite database in default DELETE journal mode (user_version = 0)
    const dirForeign = makeTempDir();
    const foreignPath = path.join(dirForeign, GMCP_DB_FILENAME);
    {
      using raw = new Database(foreignPath, { create: true });
      raw.exec("CREATE TABLE other_app (id INTEGER PRIMARY KEY); INSERT INTO other_app VALUES (1);");
    }
    const foreignHashBefore = sha256File(foreignPath);

    let foreignErr: unknown;
    try {
      GmcpDatabase.open({ dataDir: dirForeign, mode: "existing" });
    } catch (err) {
      foreignErr = err;
    }
    expect(foreignErr).toBeInstanceOf(DatabaseValidationError);
    expect((foreignErr as DatabaseValidationError).code).toBe("IDENTITY_MISMATCH");
    expect(sha256File(foreignPath)).toBe(foreignHashBefore);
    expect(existsSync(`${foreignPath}-wal`)).toBe(false);

    // Case 2: Future schema user_version = 99
    const dirFuture = makeTempDir();
    const futurePath = path.join(dirFuture, GMCP_DB_FILENAME);
    {
      using raw = new Database(futurePath, { create: true });
      raw.exec("PRAGMA user_version = 99; CREATE TABLE future_tbl (id INTEGER PRIMARY KEY);");
    }
    const futureHashBefore = sha256File(futurePath);

    let futureErr: unknown;
    try {
      GmcpDatabase.open({ dataDir: dirFuture, mode: "existing" });
    } catch (err) {
      futureErr = err;
    }
    expect(futureErr).toBeInstanceOf(DatabaseValidationError);
    expect((futureErr as DatabaseValidationError).code).toBe("UNSUPPORTED_VERSION");
    expect(sha256File(futurePath)).toBe(futureHashBefore);
    expect(existsSync(`${futurePath}-wal`)).toBe(false);
  });

  test("enforces STRICT types, json_valid, snapshot existed/content CHECK, and ordering columns", () => {
    const dataDir = makeTempDir();
    using db = GmcpDatabase.open({ dataDir, mode: "create_fresh" });
    const now = Date.now();

    // STRICT rejects wrong column type
    expect(() => {
      db.raw
        .query("INSERT INTO repositories (id, sort_order, record_json) VALUES (?, ?, ?)")
        .run("r1", "not_an_int" as unknown as number, "{}");
    }).toThrow();

    // CHECK(json_valid(...)) rejects invalid JSON
    expect(() => {
      db.raw
        .query("INSERT INTO repositories (id, sort_order, record_json) VALUES (?, ?, ?)")
        .run("r1", 0, "{not-json");
    }).toThrow();

    // Valid repositories with explicit sort_order
    db.immediate(() => {
      db.raw
        .query("INSERT INTO repositories (id, sort_order, record_json) VALUES (?, ?, ?)")
        .run("repo_b", 1, JSON.stringify({ id: "repo_b" }));
      db.raw
        .query("INSERT INTO repositories (id, sort_order, record_json) VALUES (?, ?, ?)")
        .run("repo_a", 0, JSON.stringify({ id: "repo_a" }));
    });
    const orderedRepos = db.raw
      .query<{ id: string }, []>("SELECT id FROM repositories ORDER BY sort_order ASC, id ASC")
      .all()
      .map((r) => r.id);
    expect(orderedRepos).toEqual(["repo_a", "repo_b"]);

    // Steer notes preserve explicit seq ordering even with identical created_ms
    db.immediate(() => {
      const ins = db.raw.query(
        "INSERT INTO steer_notes (repo_id, id, seq, text, status, created_at, created_ms, shown_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );
      ins.run("repo_a", "id_z", 1, "first", "pending", "2026-01-01T00:00:00.000Z", now, 0);
      ins.run("repo_a", "id_a", 2, "second", "pending", "2026-01-01T00:00:00.000Z", now, 0);
    });
    const orderedSteer = db.raw
      .query<{ id: string }, [string]>("SELECT id FROM steer_notes WHERE repo_id = ? ORDER BY seq ASC")
      .all("repo_a")
      .map((r) => r.id);
    expect(orderedSteer).toEqual(["id_z", "id_a"]);

    // Snapshots CHECK: existed=0 requires NULL; existed=1 requires non-null BLOB (empty Uint8Array allowed)
    db.raw
      .query(
        "INSERT INTO snapshots (repo_id, id, rel_path, existed, created_ms, metadata_json, content) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("repo_a", "s_absent", "new.txt", 0, now, "{}", null);
    db.raw
      .query(
        "INSERT INTO snapshots (repo_id, id, rel_path, existed, created_ms, metadata_json, content) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("repo_a", "s_empty", "empty.txt", 1, now, "{}", new Uint8Array(0));

    expect(() => {
      db.raw
        .query(
          "INSERT INTO snapshots (repo_id, id, rel_path, existed, created_ms, metadata_json, content) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("repo_a", "s_bad_absent", "x.txt", 0, now, "{}", new Uint8Array([65]));
    }).toThrow();

    expect(() => {
      db.raw
        .query(
          "INSERT INTO snapshots (repo_id, id, rel_path, existed, created_ms, metadata_json, content) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("repo_a", "s_bad_exists", "y.txt", 1, now, "{}", null);
    }).toThrow();
  });

  test("immediate() rejects async callbacks before execution (including post-await writes) and rolls back thenable returns", async () => {
    const dataDir = makeTempDir();
    using db = GmcpDatabase.open({ dataDir, mode: "create_fresh" });

    let beforeAwaitRan = false;
    let afterAwaitRan = false;
    expect(() => {
      db.immediate((async () => {
        beforeAwaitRan = true;
        db.raw.query("INSERT INTO settings (key, value_json) VALUES (?, ?)").run("before_await", "1");
        await Bun.sleep(10);
        afterAwaitRan = true;
        db.raw.query("INSERT INTO settings (key, value_json) VALUES (?, ?)").run("after_await", "2");
      }) as unknown as () => void);
    }).toThrow(/strictly synchronous/i);

    await Bun.sleep(30);
    expect(beforeAwaitRan).toBe(false);
    expect(afterAwaitRan).toBe(false);
    expect(db.raw.query("SELECT key FROM settings WHERE key IN ('before_await', 'after_await')").all()).toEqual([]);

    // Non-async function manually returning a Promise rolls back synchronous write
    expect(() => {
      db.immediate((() => {
        db.raw.query("INSERT INTO settings (key, value_json) VALUES (?, ?)").run("thenable_sync", "1");
        return Promise.resolve("nope");
      }) as unknown as () => void);
    }).toThrow(/strictly synchronous/i);

    expect(db.raw.query("SELECT key FROM settings WHERE key = 'thenable_sync'").get()).toBeNull();
  });

  test("VACUUM INTO produces an independently verified backup from live WAL", () => {
    const root = makeTempDir();
    const dataDir = path.join(root, "data");
    const backupPath = path.join(root, "backups", "snap.sqlite");

    let sourceInstanceId: string;
    {
      using db = GmcpDatabase.open({ dataDir, mode: "create_fresh" });
      sourceInstanceId = db.identity.dbInstanceId;
      db.immediate(() => {
        db.raw.query("INSERT INTO settings (key, value_json) VALUES (?, ?)").run("activeRepoId", JSON.stringify("gmcp"));
      });

      db.vacuumInto(backupPath);
    }

    const result = verifyDatabaseIntegrity(backupPath);
    expect(result.ok).toBe(true);
    expect(result.identity.dbInstanceId).toBe(sourceInstanceId);

    using restored = GmcpDatabase.open({ dataDir: path.dirname(backupPath), mode: "existing", dbPath: backupPath });
    const row = restored.raw
      .query<{ value_json: string }, [string]>("SELECT value_json FROM settings WHERE key = ?")
      .get("activeRepoId");
    expect(row?.value_json).toBe(JSON.stringify("gmcp"));
  });

  test("Audit Finding 1: create_fresh rejects custom dbPath and never deletes unrelated existing DB", () => {
    const emptyDataDir = makeTempDir();
    const otherDir = makeTempDir();
    const unrelatedDb = path.join(otherDir, "unrelated.sqlite");
    {
      using raw = new Database(unrelatedDb, { create: true });
      raw.exec("CREATE TABLE keep_me (id INTEGER PRIMARY KEY); INSERT INTO keep_me VALUES (42);");
    }
    const hashBefore = sha256File(unrelatedDb);

    expect(() =>
      GmcpDatabase.open({ dataDir: emptyDataDir, mode: "create_fresh", dbPath: unrelatedDb }),
    ).toThrow(DatabaseValidationError);

    expect(existsSync(unrelatedDb)).toBe(true);
    expect(sha256File(unrelatedDb)).toBe(hashBefore);
  });

  test("Audit Finding 2: GmcpDatabase.open enforces data-directory lock ownership including Windows path aliases", () => {
    const root = makeTempDir();
    const dataDir = path.join(root, "DataDir");
    mkdirSync(dataDir, { recursive: true });

    // Opening DB acquires lock automatically; competing open on same dir or path alias fails with LOCK_HELD
    {
      using _db = GmcpDatabase.open({ dataDir, mode: "create_fresh" });
      let sameErr: unknown;
      try {
        GmcpDatabase.open({ dataDir, mode: "existing" });
      } catch (err) {
        sameErr = err;
      }
      expect(sameErr).toBeInstanceOf(DataDirLockError);
      expect((sameErr as DataDirLockError).code).toBe("LOCK_HELD");

      if (process.platform === "win32") {
        // Case-variant alias + trailing slash + junction alias
        const caseAlias = `${dataDir.toLowerCase()}${path.sep}`;
        expect(() => GmcpDatabase.open({ dataDir: caseAlias, mode: "existing" })).toThrow(DataDirLockError);

        const junctionAlias = path.join(root, "DataJunction");
        symlinkSync(dataDir, junctionAlias, "junction");
        expect(() => GmcpDatabase.open({ dataDir: junctionAlias, mode: "existing" })).toThrow(DataDirLockError);
      }
    }

    // Passing a lock for another directory or a released lock is rejected
    const otherDir = makeTempDir();
    using otherLock = acquireDataDirLock(otherDir);
    expect(() => GmcpDatabase.open({ dataDir, mode: "existing", lock: otherLock })).toThrow(DataDirLockError);

    const tempLock = acquireDataDirLock(dataDir);
    tempLock.release();
    expect(() => GmcpDatabase.open({ dataDir, mode: "existing", lock: tempLock })).toThrow(DataDirLockError);

    // Releasing caller-held lock while DB is still open causes immediate() to fail with DataDirLockError
    const liveLock = acquireDataDirLock(dataDir);
    using dbWithLock = GmcpDatabase.open({ dataDir, mode: "existing", lock: liveLock });
    liveLock.release();
    expect(() => dbWithLock.immediate(() => {})).toThrow(DataDirLockError);
  });

  test("Audit Finding 3: schema validation rejects missing columns, indexes, STRICT, or CHECK constraints", () => {
    // 1. Missing required index
    const dirMissingIdx = makeTempDir();
    {
      using db = GmcpDatabase.open({ dataDir: dirMissingIdx, mode: "create_fresh" });
      db.raw.exec("DROP INDEX repositories_sort;");
    }
    let idxErr: unknown;
    try {
      GmcpDatabase.open({ dataDir: dirMissingIdx, mode: "existing" });
    } catch (err) {
      idxErr = err;
    }
    expect(idxErr).toBeInstanceOf(DatabaseValidationError);
    expect((idxErr as DatabaseValidationError).code).toBe("SCHEMA_INCOMPLETE");

    // 2. Missing required column (repositories without sort_order)
    const dirMissingCol = makeTempDir();
    {
      using db = GmcpDatabase.open({ dataDir: dirMissingCol, mode: "create_fresh" });
      db.raw.exec(`
        DROP TABLE repositories;
        CREATE TABLE repositories (id TEXT PRIMARY KEY, record_json TEXT NOT NULL CHECK(json_valid(record_json))) STRICT;
      `);
    }
    let colErr: unknown;
    try {
      GmcpDatabase.open({ dataDir: dirMissingCol, mode: "existing" });
    } catch (err) {
      colErr = err;
    }
    expect(colErr).toBeInstanceOf(DatabaseValidationError);
    expect((colErr as DatabaseValidationError).code).toBe("SCHEMA_INCOMPLETE");

    // 3. Missing STRICT / CHECK constraint on theme
    const dirMissingConstraint = makeTempDir();
    {
      using db = GmcpDatabase.open({ dataDir: dirMissingConstraint, mode: "create_fresh" });
      db.raw.exec(`
        DROP TABLE theme;
        CREATE TABLE theme (singleton INTEGER PRIMARY KEY, record_json TEXT NOT NULL);
      `);
    }
    let constraintErr: unknown;
    try {
      GmcpDatabase.open({ dataDir: dirMissingConstraint, mode: "existing" });
    } catch (err) {
      constraintErr = err;
    }
    expect(constraintErr).toBeInstanceOf(DatabaseValidationError);
    expect((constraintErr as DatabaseValidationError).code).toBe("SCHEMA_INCOMPLETE");
  });

  test("Audit Finding 4: foreign crashed-WAL DB is validated in scratch copy without mutating live files", async () => {
    const dataDir = makeTempDir();
    const dbPath = path.join(dataDir, GMCP_DB_FILENAME);
    const childCode = `
      import { Database } from "bun:sqlite";
      const db = new Database(${JSON.stringify(dbPath)}, { create: true });
      db.exec("PRAGMA journal_mode = WAL; CREATE TABLE foreign_tbl (id INTEGER PRIMARY KEY); INSERT INTO foreign_tbl VALUES (1);");
      console.log("FOREIGN_WAL_READY");
      await Bun.sleep(30000);
    `;
    const child = Bun.spawn([process.execPath, "-e", childCode], { stdout: "pipe", stderr: "pipe" });
    try {
      const reader = child.stdout.getReader();
      let buf = "";
      while (!buf.includes("FOREIGN_WAL_READY")) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
      }
      reader.releaseLock();
      expect(buf).toContain("FOREIGN_WAL_READY");

      child.kill(9);
      await child.exited;
    } finally {
      try {
        child.kill(9);
      } catch {
        // already exited
      }
    }

    // Delete -shm so readonly open hits SQLITE_READONLY_RECOVERY
    rmSync(`${dbPath}-shm`, { force: true });
    expect(existsSync(`${dbPath}-wal`)).toBe(true);
    const dbHashBefore = sha256File(dbPath);
    const walHashBefore = sha256File(`${dbPath}-wal`);

    let err: unknown;
    try {
      GmcpDatabase.open({ dataDir, mode: "existing" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(DatabaseValidationError);
    expect((err as DatabaseValidationError).code).toBe("IDENTITY_MISMATCH");

    // Live foreign DB and its -wal must remain byte-for-byte untouched with no -shm created
    expect(sha256File(dbPath)).toBe(dbHashBefore);
    expect(sha256File(`${dbPath}-wal`)).toBe(walHashBefore);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);

    // verifyDatabaseIntegrity() also shares the zero-mutation readonly opener (no -shm created)
    let verifyErr: unknown;
    try {
      verifyDatabaseIntegrity(dbPath);
    } catch (e) {
      verifyErr = e;
    }
    expect(verifyErr).toBeInstanceOf(DatabaseValidationError);
    expect((verifyErr as DatabaseValidationError).code).toBe("READONLY_RECOVERY_REQUIRED");
    expect(sha256File(dbPath)).toBe(dbHashBefore);
    expect(sha256File(`${dbPath}-wal`)).toBe(walHashBefore);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);
  });

  test("Deep Audit: enforces column types/PKs, index DESC/non-partial, full CHECKs, issued lock brand, and canonical dataDir boundary", async () => {
    // 1. Wrong column STRICT type (snapshots.content TEXT instead of BLOB)
    const dirBadType = makeTempDir();
    {
      using db = GmcpDatabase.open({ dataDir: dirBadType, mode: "create_fresh" });
      db.raw.exec(`
        DROP TABLE snapshots;
        CREATE TABLE snapshots (
          repo_id TEXT NOT NULL,
          id TEXT NOT NULL,
          rel_path TEXT NOT NULL,
          existed INTEGER NOT NULL CHECK(existed IN (0, 1)),
          created_ms INTEGER NOT NULL CHECK(created_ms >= 0),
          metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json)),
          content TEXT,
          PRIMARY KEY (repo_id, id),
          CHECK((existed = 0 AND content IS NULL) OR (existed = 1 AND content IS NOT NULL))
        ) STRICT;
        CREATE INDEX snapshots_repo_time ON snapshots(repo_id, created_ms DESC, id DESC);
        CREATE INDEX snapshots_repo_path_time ON snapshots(repo_id, rel_path, created_ms DESC, id DESC);
      `);
    }
    expect(() => GmcpDatabase.open({ dataDir: dirBadType, mode: "existing" })).toThrow(/has type "TEXT"; expected "BLOB"/);

    // 2. Wrong index DESC direction (events_repo_kind_time ASC instead of DESC)
    const dirBadDir = makeTempDir();
    {
      using db = GmcpDatabase.open({ dataDir: dirBadDir, mode: "create_fresh" });
      db.raw.exec(`
        DROP INDEX events_repo_kind_time;
        CREATE INDEX events_repo_kind_time ON events(repo_id, kind, ts_ms ASC, id ASC);
      `);
    }
    expect(() => GmcpDatabase.open({ dataDir: dirBadDir, mode: "existing" })).toThrow(/Index "events_repo_kind_time"/);

    // 3. Partial index rejected (repositories_sort with WHERE clause)
    const dirPartial = makeTempDir();
    {
      using db = GmcpDatabase.open({ dataDir: dirPartial, mode: "create_fresh" });
      db.raw.exec(`
        DROP INDEX repositories_sort;
        CREATE INDEX repositories_sort ON repositories(sort_order, id) WHERE sort_order >= 0;
      `);
    }
    expect(() => GmcpDatabase.open({ dataDir: dirPartial, mode: "existing" })).toThrow(/must not be a partial index/);

    // 4. Forged/unissued duck-typed lock rejected
    const dirLockTest = makeTempDir();
    {
      using _db = GmcpDatabase.open({ dataDir: dirLockTest, mode: "create_fresh" });
    }
    const forgedLock: DataDirLock = {
      lockPath: path.join(dirLockTest, ".gmcp.lock"),
      canonicalDataDir: canonicalizePath(dirLockTest),
      held: true,
      release() {},
      [Symbol.dispose]() {},
    };
    expect(() => GmcpDatabase.open({ dataDir: dirLockTest, mode: "existing", lock: forgedLock })).toThrow(
      DataDirLockError,
    );

    // 5. dbPath outside locked dataDir rejected (prevents cross-dataDir lock bypass)
    const dirOther = makeTempDir();
    expect(() =>
      GmcpDatabase.open({
        dataDir: dirOther,
        mode: "existing",
        dbPath: path.join(dirLockTest, GMCP_DB_FILENAME),
      }),
    ).toThrow(/resolves outside locked dataDir/);

    // 6. create_staging rejects junction alias to live gmcp.sqlite even before gmcp.sqlite exists
    if (process.platform === "win32") {
      const root = makeTempDir();
      const freshDir = path.join(root, "real-data");
      mkdirSync(freshDir, { recursive: true });
      const junctionDir = path.join(root, "junction-data");
      symlinkSync(freshDir, junctionDir, "junction");
      expect(() =>
        GmcpDatabase.open({
          dataDir: freshDir,
          mode: "create_staging",
          dbPath: path.join(junctionDir, GMCP_DB_FILENAME),
        }),
      ).toThrow(/Refusing to use live database path/);
    }

    // 7. Non-existent directory canonicalization matches before & after mkdir + concurrent saveBootstrapConfig
    const brandNewRoot = makeTempDir();
    const nonExistentDir = path.join(brandNewRoot, "nested", "new-data");
    const canonicalBefore = canonicalizePath(nonExistentDir);
    await Promise.all([
      saveBootstrapConfig(nonExistentDir, { schemaVersion: 1, bindHost: "127.0.0.1", port: 8810 }),
      saveBootstrapConfig(nonExistentDir, { schemaVersion: 1, bindHost: "127.0.0.1", port: 8811 }),
    ]);
    expect(canonicalizePath(nonExistentDir)).toBe(canonicalBefore);
    const loadedNew = await loadBootstrapConfig(nonExistentDir, {});
    expect(loadedNew.fileConfig.port).toBe(8811);
  });
});

describe("Package 34-A: Race-safe OS-released data-directory lock", () => {
  test("rejects competing lock holder in same process and child process, and releases automatically on child crash", async () => {
    const dataDir = makeTempDir();

    // 1. Same-process contention
    {
      using lock = acquireDataDirLock(dataDir);
      expect(lock.held).toBe(true);
      let caught: unknown;
      try {
        acquireDataDirLock(dataDir);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DataDirLockError);
      expect((caught as DataDirLockError).code).toBe("LOCK_HELD");
    }

    // 2. Real child process acquires lock, parent sees LOCK_HELD, then child is killed (SIGKILL/TerminateProcess)
    //    and OS immediately releases the lock without any stale-PID file deletion.
    const lockModulePath = path.resolve("src/store/database.ts");
    const childCode = `
      import { acquireDataDirLock } from ${JSON.stringify(lockModulePath)};
      const lock = acquireDataDirLock(${JSON.stringify(dataDir)});
      console.log("LOCKED");
      await Bun.sleep(30000);
      lock.release();
    `;
    const child = Bun.spawn([process.execPath, "-e", childCode], {
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      // Wait for child to print LOCKED
      const reader = child.stdout.getReader();
      let buf = "";
      while (!buf.includes("LOCKED")) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
      }
      reader.releaseLock();
      expect(buf).toContain("LOCKED");

      // Parent must fail with LOCK_HELD while child is alive
      let contenderErr: unknown;
      try {
        acquireDataDirLock(dataDir);
      } catch (err) {
        contenderErr = err;
      }
      expect(contenderErr).toBeInstanceOf(DataDirLockError);
      expect((contenderErr as DataDirLockError).code).toBe("LOCK_HELD");

      // Hard-kill child process (simulating crash)
      child.kill(9);
      await child.exited;

      // OS must release the lock automatically (no unlink needed)
      using reacquired = acquireDataDirLock(dataDir);
      expect(reacquired.held).toBe(true);
    } finally {
      try {
        child.kill(9);
      } catch {
        // already exited
      }
    }
  });
});

describe("Package 34-A: Bootstrap config & fresh-install artifact detection", () => {
  test("detects fresh install only when zero installation artifacts exist", () => {
    const dataDir = makeTempDir();
    expect(inspectDataDirArtifacts(dataDir).isFreshInstall).toBe(true);

    // A single crash.log or migration-archive or legacy file disqualifies fresh install
    writeFileSync(path.join(dataDir, "crash.log"), "err\n");
    const insp = inspectDataDirArtifacts(dataDir);
    expect(insp.isFreshInstall).toBe(false);
    expect(insp.foundArtifacts).toContain("crash.log");

    // create_fresh refuses non-empty installation
    expect(() => GmcpDatabase.open({ dataDir, mode: "create_fresh" })).toThrow(DatabaseValidationError);
  });

  test("handles fresh defaults, env overrides, .bak recovery, and corrupt-both preservation", async () => {
    const dataDir = makeTempDir();

    // Fresh install returns default port 8788 with env overrides in memory only
    const fresh = await loadBootstrapConfig(dataDir, { GMCP_PORT: "9001", GMCP_BIND_HOST: "0.0.0.0" });
    expect(fresh.freshInstall).toBe(true);
    expect(fresh.fileConfig).toEqual(DEFAULT_BOOTSTRAP_CONFIG);
    expect(fresh.effectiveConfig.port).toBe(9001);
    expect(fresh.effectiveConfig.bindHost).toBe("0.0.0.0");

    // Save initial + updated config -> .bak holds previous valid config
    await saveBootstrapConfig(dataDir, { schemaVersion: 1, bindHost: "127.0.0.1", port: 8788 });
    await saveBootstrapConfig(dataDir, { schemaVersion: 1, bindHost: "127.0.0.1", port: 8799 });
    const loaded = await loadBootstrapConfig(dataDir, {});
    expect(loaded.fileConfig.port).toBe(8799);
    expect(loaded.recoveredFromBackup).toBe(false);

    // Corrupt primary -> recovers from validated .bak
    writeFileSync(path.join(dataDir, "config.json"), "{corrupt");
    const recovered = await loadBootstrapConfig(dataDir, {});
    expect(recovered.recoveredFromBackup).toBe(true);
    expect(recovered.fileConfig.port).toBe(8788);

    // Corrupt both -> throws CORRUPT_BOTH and preserves both files untouched
    writeFileSync(path.join(dataDir, "config.json.bak"), "[]");
    let err: unknown;
    try {
      await loadBootstrapConfig(dataDir, {});
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(BootstrapConfigError);
    expect((err as BootstrapConfigError).code).toBe("CORRUPT_BOTH");
    expect(readFileSync(path.join(dataDir, "config.json"), "utf8")).toBe("{corrupt");
    expect(readFileSync(path.join(dataDir, "config.json.bak"), "utf8")).toBe("[]");

    // Missing config.json in existing install (e.g. migration-archive present) throws MISSING_EXISTING_INSTALL
    const existingDir = makeTempDir();
    mkdirSync(path.join(existingDir, "migration-archive"), { recursive: true });
    let missingErr: unknown;
    try {
      await loadBootstrapConfig(existingDir, {});
    } catch (e) {
      missingErr = e;
    }
    expect(missingErr).toBeInstanceOf(BootstrapConfigError);
    expect((missingErr as BootstrapConfigError).code).toBe("MISSING_EXISTING_INSTALL");
  });

  test("hasChangedBootstrapFields treats unchanged bindHost/port as no-op", () => {
    const cur = { bindHost: "127.0.0.1", port: 8788 };
    expect(hasChangedBootstrapFields(cur, { bindHost: "127.0.0.1", port: 8788 })).toBe(false);
    expect(hasChangedBootstrapFields(cur, { bindHost: " 127.0.0.1 " })).toBe(false);
    expect(hasChangedBootstrapFields(cur, {})).toBe(false);
    expect(hasChangedBootstrapFields(cur, { port: 8789 })).toBe(true);
    expect(hasChangedBootstrapFields(cur, { bindHost: "0.0.0.0" })).toBe(true);
  });

  test("recovers cleanly after hard SIGKILL leaves uncheckpointed WAL without -shm", async () => {
    const dataDir = makeTempDir();
    const dbPath = path.join(dataDir, GMCP_DB_FILENAME);
    const dbModulePath = path.resolve("src/store/database.ts");
    const childCode = `
      import { GmcpDatabase } from ${JSON.stringify(dbModulePath)};
      const db = GmcpDatabase.open({ dataDir: ${JSON.stringify(dataDir)}, mode: "create_fresh" });
      db.immediate(() => {
        db.raw.query("INSERT INTO settings (key, value_json) VALUES (?, ?)").run("beforeCrash", JSON.stringify("ok1"));
        db.raw.query("INSERT INTO settings (key, value_json) VALUES (?, ?)").run("secondRow", JSON.stringify("ok2"));
      });
      console.log("COMMITTED");
      await Bun.sleep(30000);
    `;
    const child = Bun.spawn([process.execPath, "-e", childCode], {
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      const reader = child.stdout.getReader();
      let buf = "";
      while (!buf.includes("COMMITTED")) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
      }
      reader.releaseLock();
      expect(buf).toContain("COMMITTED");

      // Hard-kill child process so WAL is NOT checkpointed on shutdown
      child.kill(9);
      await child.exited;

      // Remove -shm if present to force full SQLite WAL recovery (triggers SQLITE_READONLY_RECOVERY on readonly open)
      rmSync(`${dbPath}-shm`, { force: true });
      expect(existsSync(`${dbPath}-wal`)).toBe(true);

      // Reopen existing DB must recover WAL cleanly and preserve both committed rows
      using recovered = GmcpDatabase.open({ dataDir, mode: "existing" });
      const rows = recovered.raw
        .query<{ key: string; value_json: string }, []>("SELECT key, value_json FROM settings ORDER BY key ASC")
        .all();
      expect(rows).toEqual([
        { key: "beforeCrash", value_json: JSON.stringify("ok1") },
        { key: "secondRow", value_json: JSON.stringify("ok2") },
      ]);
    } finally {
      try {
        child.kill(9);
      } catch {
        // already exited
      }
    }

    const postCheck = verifyDatabaseIntegrity(dbPath);
    expect(postCheck.ok).toBe(true);
  });

  test("rejects empty initialized_ms in app_meta, detects -journal artifacts, and aborts withBusyRetry on close", async () => {
    // 1. Empty initialized_ms must not pass Number("") === 0
    const dirBadMeta = makeTempDir();
    const dbPath = path.join(dirBadMeta, GMCP_DB_FILENAME);
    {
      using db = GmcpDatabase.open({ dataDir: dirBadMeta, mode: "create_fresh" });
      db.raw.query("UPDATE app_meta SET value = '' WHERE key = 'initialized_ms'").run();
    }
    let metaErr: unknown;
    try {
      GmcpDatabase.open({ dataDir: dirBadMeta, mode: "existing" });
    } catch (err) {
      metaErr = err;
    }
    expect(metaErr).toBeInstanceOf(DatabaseValidationError);
    expect((metaErr as DatabaseValidationError).code).toBe("IDENTITY_MISMATCH");

    // 2. -journal artifact and case-variant artifacts (Windows) disqualify fresh install
    const dirJournal = makeTempDir();
    writeFileSync(path.join(dirJournal, `${GMCP_DB_FILENAME}-journal`), "x");
    const journalInsp = inspectDataDirArtifacts(dirJournal);
    expect(journalInsp.isFreshInstall).toBe(false);
    expect(journalInsp.foundArtifacts).toContain(`${GMCP_DB_FILENAME}-journal`);

    if (process.platform === "win32") {
      const dirCase = makeTempDir();
      writeFileSync(path.join(dirCase, "CRASH.LOG"), "err\n");
      const caseInsp = inspectDataDirArtifacts(dirCase);
      expect(caseInsp.isFreshInstall).toBe(false);
      expect(caseInsp.foundArtifacts).toContain("CRASH.LOG");
    }

    // 3. withBusyRetry aborts cleanly if database closes during backoff
    const dirRetry = makeTempDir();
    const dbRetry = GmcpDatabase.open({ dataDir: dirRetry, mode: "create_fresh" });
    let attempts = 0;
    let retryErr: unknown;
    try {
      await dbRetry.withBusyRetry(
        () => {
          attempts++;
          if (attempts === 1) {
            setTimeout(() => dbRetry.close(), 5);
            const busy = new Error("SQLITE_BUSY: database is locked") as Error & { code: string };
            busy.code = "SQLITE_BUSY";
            throw busy;
          }
          return "unreachable";
        },
        { maxAttempts: 3, baseDelayMs: 25 },
      );
    } catch (err) {
      retryErr = err;
    }
    dbRetry.close();
    expect(attempts).toBe(1);
    expect(retryErr).toBeInstanceOf(Error);
    expect((retryErr as Error).message).toContain("already closed");

    // Ensure original bad-meta DB still exists untouched
    expect(existsSync(dbPath)).toBe(true);
  });

  test("create_staging requires explicit non-live dbPath without stale sidecars, and OAuth client_id indexes exist", () => {
    const dir = makeTempDir();
    // Missing dbPath rejected
    expect(() => GmcpDatabase.open({ dataDir: dir, mode: "create_staging" })).toThrow(DatabaseValidationError);
    // Live gmcp.sqlite path rejected
    expect(() =>
      GmcpDatabase.open({ dataDir: dir, mode: "create_staging", dbPath: path.join(dir, GMCP_DB_FILENAME) }),
    ).toThrow(DatabaseValidationError);
    // Stale -wal sidecar at staging path rejected
    const staleStaging = path.join(dir, "stale.sqlite");
    writeFileSync(`${staleStaging}-wal`, "stale");
    expect(() => GmcpDatabase.open({ dataDir: dir, mode: "create_staging", dbPath: staleStaging })).toThrow(
      DatabaseValidationError,
    );

    // Clean distinct staging path succeeds and has OAuth client_id indexes
    const cleanStaging = path.join(dir, "staging.sqlite");
    using db = GmcpDatabase.open({ dataDir: dir, mode: "create_staging", dbPath: cleanStaging });
    const indexNames = db.raw
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all()
      .map((r) => r.name);
    expect(indexNames).toContain("oauth_refresh_client");
    expect(indexNames).toContain("oauth_access_client");
  });

  test("Audit Finding 6: saveBootstrapConfig serializes concurrent saves and propagates .bak write failures without replacing primary", async () => {
    const dataDir = makeTempDir();
    await saveBootstrapConfig(dataDir, { schemaVersion: 1, bindHost: "127.0.0.1", port: 8788 });

    // 1. Concurrent saves serialize cleanly without corrupting primary or .bak
    await Promise.all([
      saveBootstrapConfig(dataDir, { schemaVersion: 1, bindHost: "127.0.0.1", port: 8790 }),
      saveBootstrapConfig(dataDir, { schemaVersion: 1, bindHost: "127.0.0.1", port: 8791 }),
      saveBootstrapConfig(dataDir, { schemaVersion: 1, bindHost: "127.0.0.1", port: 8792 }),
    ]);
    const afterConcurrent = await loadBootstrapConfig(dataDir, {});
    expect(afterConcurrent.fileConfig.port).toBe(8792);
    expect(afterConcurrent.recoveredFromBackup).toBe(false);

    // 2. Replace config.json.bak with a directory so backup write fails; primary must remain untouched (8792)
    const bakPath = path.join(dataDir, "config.json.bak");
    rmSync(bakPath, { force: true });
    mkdirSync(bakPath);

    let bakErr: unknown;
    try {
      await saveBootstrapConfig(dataDir, { schemaVersion: 1, bindHost: "127.0.0.1", port: 8800 });
    } catch (err) {
      bakErr = err;
    }
    expect(bakErr).toBeDefined();
    const stillIntact = await loadBootstrapConfig(dataDir, {});
    expect(stillIntact.fileConfig.port).toBe(8792);
  });

  test("runSqliteSmoke passes end-to-end in an isolated temp directory", async () => {
    const report = await runSqliteSmoke();
    expect(report.ok).toBe(true);
    expect(report.journalMode).toBe("wal");
    expect(report.synchronous).toBe(2);
    expect(report.foreignKeys).toBe(1);
    expect(report.busyTimeout).toBe(500);
    expect(report.lockContentionRejected).toBe(true);
    expect(report.snapshotCheckEnforced).toBe(true);
    expect(report.vacuumBackupVerified).toBe(true);
    expect(report.reopenIdentityVerified).toBe(true);
  });
});
