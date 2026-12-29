import { constants, Database } from "bun:sqlite";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  assertSupportedSqliteVersion,
  type DatabaseIdentity,
  DatabaseValidationError,
  GMCP_DB_FILENAME,
  initializeSchemaV1,
  validateExistingDatabaseReadonly,
} from "./schema.ts";

export const GMCP_LOCK_FILENAME = ".gmcp.lock";
export const DEFAULT_BUSY_TIMEOUT_MS = 500;
export const DEFAULT_WAL_AUTOCHECKPOINT = 1000;
export const DEFAULT_CACHE_SIZE_KIB = -8192;
export const DEFAULT_JOURNAL_SIZE_LIMIT_BYTES = 67_108_864;

const LEGACY_STORE_FILES = [
  "repos.json",
  "repos.json.bak",
  "tokens.json",
  "tokens.json.bak",
  "oauth.json",
  "oauth.json.bak",
  "auth_pin.txt",
  "goals.json",
  "goals.json.bak",
  "steer.json",
  "steer.json.bak",
  "theme.json",
  "theme.json.bak",
  "audit.jsonl",
  "audit.1.jsonl",
  "events_history.json",
  "events_history.json.bak",
  "snapshots",
] as const;

const INSTALL_ONLY_ARTIFACTS = [
  GMCP_DB_FILENAME,
  `${GMCP_DB_FILENAME}-wal`,
  `${GMCP_DB_FILENAME}-shm`,
  "config.json",
  "config.json.bak",
  "backups",
  "migration-archive",
  "crash.log",
  "crash.log.1",
] as const;

export interface DataDirInspection {
  isFreshInstall: boolean;
  hasSqliteDb: boolean;
  hasLegacyStores: boolean;
  hasJournals: boolean;
  foundArtifacts: string[];
}

/**
 * Inspects a data directory for any installation artifact (Section 3).
 * Fresh installation is true ONLY when zero artifacts exist.
 */
export function inspectDataDirArtifacts(dataDir: string): DataDirInspection {
  if (!existsSync(dataDir)) {
    return {
      isFreshInstall: true,
      hasSqliteDb: false,
      hasLegacyStores: false,
      hasJournals: false,
      foundArtifacts: [],
    };
  }

  let entries: string[];
  try {
    entries = readdirSync(dataDir);
  } catch {
    entries = [];
  }
  const entrySet = new Set(entries);
  const foundArtifacts: string[] = [];

  for (const name of INSTALL_ONLY_ARTIFACTS) {
    if (entrySet.has(name)) foundArtifacts.push(name);
  }

  let hasLegacyStores = false;
  for (const name of LEGACY_STORE_FILES) {
    if (entrySet.has(name)) {
      foundArtifacts.push(name);
      hasLegacyStores = true;
    }
  }

  let hasJournals = false;
  for (const name of entries) {
    if (name.endsWith(".journal") || name === "migration.journal" || name === "restore.journal") {
      if (!foundArtifacts.includes(name)) foundArtifacts.push(name);
      hasJournals = true;
    }
  }

  const hasSqliteDb = entrySet.has(GMCP_DB_FILENAME);
  return {
    isFreshInstall: foundArtifacts.length === 0,
    hasSqliteDb,
    hasLegacyStores,
    hasJournals,
    foundArtifacts,
  };
}

export class DataDirLockError extends Error {
  readonly code: "LOCK_HELD" | "LOCK_FAILED";
  readonly lockPath: string;
  readonly osErrorCode?: number;

  constructor(code: "LOCK_HELD" | "LOCK_FAILED", lockPath: string, message: string, osErrorCode?: number) {
    super(message);
    this.name = "DataDirLockError";
    this.code = code;
    this.lockPath = lockPath;
    if (osErrorCode !== undefined) this.osErrorCode = osErrorCode;
  }
}

export interface DataDirLock extends Disposable {
  readonly lockPath: string;
  readonly held: boolean;
  release(): void;
}

// Windows kernel32.dll constants (live-verified on Windows 11 Bun 1.5.0)
const WIN_GENERIC_READ = 0x80000000;
const WIN_GENERIC_WRITE = 0x40000000;
const WIN_OPEN_ALWAYS = 4;
const WIN_FILE_ATTRIBUTE_NORMAL = 0x80;
const WIN_ERROR_SHARING_VIOLATION = 32;
const WIN_INVALID_HANDLE = 0xffffffffffffffffn;

let winKernel32:
  | ReturnType<
      typeof dlopen<{
        CreateFileW: {
          args: [
            FFIType.ptr,
            FFIType.u32,
            FFIType.u32,
            FFIType.ptr,
            FFIType.u32,
            FFIType.u32,
            FFIType.ptr,
          ];
          returns: FFIType.u64;
        };
        CloseHandle: { args: [FFIType.u64]; returns: FFIType.i32 };
        GetLastError: { args: []; returns: FFIType.u32 };
      }>
    >
  | null = null;

function getWinKernel32() {
  if (!winKernel32) {
    winKernel32 = dlopen("kernel32.dll", {
      CreateFileW: {
        args: [
          FFIType.ptr,
          FFIType.u32,
          FFIType.u32,
          FFIType.ptr,
          FFIType.u32,
          FFIType.u32,
          FFIType.ptr,
        ],
        returns: FFIType.u64,
      },
      CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
      GetLastError: { args: [], returns: FFIType.u32 },
    });
  }
  return winKernel32;
}

let posixLibc:
  | ReturnType<
      typeof dlopen<{
        open: { args: [FFIType.ptr, FFIType.i32, FFIType.i32]; returns: FFIType.i32 };
        flock: { args: [FFIType.i32, FFIType.i32]; returns: FFIType.i32 };
        close: { args: [FFIType.i32]; returns: FFIType.i32 };
      }>
    >
  | null = null;

function getPosixLibc() {
  if (!posixLibc) {
    const libName = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
    posixLibc = dlopen(libName, {
      open: { args: [FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      close: { args: [FFIType.i32], returns: FFIType.i32 },
    });
  }
  return posixLibc;
}

/**
 * Acquires a race-safe, OS-released exclusive lock on `<dataDir>/.gmcp.lock`.
 * - Windows: `kernel32.dll` `CreateFileW` with `dwShareMode = 0` (exclusive);
 *   released automatically by the Windows kernel on `CloseHandle` or process crash.
 * - POSIX: `flock(LOCK_EX | LOCK_NB)`; released automatically by OS on `close` or crash.
 * Never deletes lock files to detect staleness.
 */
export function acquireDataDirLock(dataDir: string): DataDirLock {
  mkdirSync(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, GMCP_LOCK_FILENAME);

  if (process.platform === "win32") {
    const k32 = getWinKernel32();
    const wideBuf = Buffer.from(`${lockPath}\0`, "utf16le");
    const handle = BigInt(
      k32.symbols.CreateFileW(
        ptr(wideBuf),
        WIN_GENERIC_READ | WIN_GENERIC_WRITE,
        0,
        null,
        WIN_OPEN_ALWAYS,
        WIN_FILE_ATTRIBUTE_NORMAL,
        null,
      ),
    );
    if (handle === WIN_INVALID_HANDLE || handle === 0n) {
      const errCode = k32.symbols.GetLastError();
      if (errCode === WIN_ERROR_SHARING_VIOLATION) {
        throw new DataDirLockError(
          "LOCK_HELD",
          lockPath,
          `Another GMcp process already holds the exclusive lock on ${lockPath} (Win32 error ${errCode}).`,
          errCode,
        );
      }
      throw new DataDirLockError(
        "LOCK_FAILED",
        lockPath,
        `Failed to acquire exclusive lock on ${lockPath} (Win32 error ${errCode}).`,
        errCode,
      );
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      k32.symbols.CloseHandle(handle);
    };
    return {
      lockPath,
      get held() {
        return !released;
      },
      release,
      [Symbol.dispose]: release,
    };
  }

  // POSIX fallback (Linux / macOS)
  const libc = getPosixLibc();
  const cPath = Buffer.from(`${lockPath}\0`, "utf8");
  const O_CREAT_RDWR = process.platform === "darwin" ? 0x0202 : 0x0042;
  const LOCK_EX_NB = 6; // LOCK_EX (2) | LOCK_NB (4)
  const fd = libc.symbols.open(ptr(cPath), O_CREAT_RDWR, 0o600);
  if (fd < 0) {
    throw new DataDirLockError("LOCK_FAILED", lockPath, `Failed to open lock file ${lockPath}`);
  }
  const flockRes = libc.symbols.flock(fd, LOCK_EX_NB);
  if (flockRes !== 0) {
    libc.symbols.close(fd);
    throw new DataDirLockError(
      "LOCK_HELD",
      lockPath,
      `Another GMcp process already holds the exclusive lock on ${lockPath}.`,
    );
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    libc.symbols.close(fd);
  };
  return {
    lockPath,
    get held() {
      return !released;
    },
    release,
    [Symbol.dispose]: release,
  };
}

export interface OpenDatabaseOptions {
  dataDir: string;
  mode: "existing" | "create_fresh" | "create_staging";
  dbPath?: string;
  busyTimeoutMs?: number;
  registerMemoryPressure?: boolean;
}

export interface EffectivePragmas {
  sqliteVersion: string;
  foreignKeys: number;
  journalMode: string;
  synchronous: number;
  busyTimeout: number;
  walAutocheckpoint: number;
  cacheSize: number;
  tempStore: number;
  journalSizeLimit: number;
  mmapSize: number;
}

export interface CheckpointResult {
  busy: number;
  log: number;
  checkpointed: number;
}

export function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
  const msg = err instanceof Error ? err.message : String(err);
  return code.startsWith("SQLITE_BUSY") || msg.includes("SQLITE_BUSY") || msg.includes("database is locked");
}

/**
 * Single authoritative SQLite database owner for GMcp.
 * Enforces Section 5 validation precedence (readonly identity check BEFORE
 * applying persistent PRAGMAs), WAL + synchronous=FULL, bounded busy_timeout,
 * memoryPressure cache shedding, and clean db.close(true) shutdown.
 */
export class GmcpDatabase implements Disposable {
  readonly dbPath: string;
  readonly raw: Database;
  readonly identity: DatabaseIdentity;
  readonly pragmas: EffectivePragmas;

  private closed = false;
  private memoryPressureHandler: (() => void) | null = null;

  private constructor(
    dbPath: string,
    raw: Database,
    identity: DatabaseIdentity,
    pragmas: EffectivePragmas,
    registerMemoryPressure: boolean,
  ) {
    this.dbPath = dbPath;
    this.raw = raw;
    this.identity = identity;
    this.pragmas = pragmas;

    if (registerMemoryPressure) {
      this.memoryPressureHandler = () => {
        if (this.closed) return;
        try {
          this.raw.exec("PRAGMA shrink_memory;");
        } catch {
          // Best-effort cache shedding under memory pressure
        }
      };
      (process as unknown as { on(event: string, fn: () => void): void }).on(
        "memoryPressure",
        this.memoryPressureHandler,
      );
    }
  }

  static open(options: OpenDatabaseOptions): GmcpDatabase {
    const dbPath = options.dbPath ?? path.join(options.dataDir, GMCP_DB_FILENAME);
    const busyTimeoutMs = Math.max(50, Math.trunc(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS));
    const registerMemoryPressure = options.registerMemoryPressure ?? true;

    let identity: DatabaseIdentity;
    let raw: Database;

    if (options.mode === "existing") {
      // Section 5 precedence: validate identity, version, and tables readonly
      // BEFORE opening read-write or applying any persistent PRAGMA.
      identity = validateExistingDatabaseReadonly(dbPath);
      raw = new Database(dbPath, { create: false, strict: true });
    } else if (options.mode === "create_fresh") {
      const inspection = inspectDataDirArtifacts(options.dataDir);
      if (!inspection.isFreshInstall) {
        throw new DatabaseValidationError(
          "IDENTITY_MISMATCH",
          `Refusing fresh database initialization in non-empty dataDir (${inspection.foundArtifacts.join(", ")}).`,
        );
      }
      mkdirSync(path.dirname(dbPath), { recursive: true });
      raw = new Database(dbPath, { create: true, strict: true });
      try {
        identity = initializeSchemaV1(raw);
      } catch (err) {
        raw.close(true);
        throw err;
      }
    } else {
      // create_staging: build a brand-new staging database at a unique path
      if (existsSync(dbPath)) {
        throw new DatabaseValidationError(
          "IDENTITY_MISMATCH",
          `Refusing to overwrite existing staging database at ${dbPath}.`,
        );
      }
      mkdirSync(path.dirname(dbPath), { recursive: true });
      raw = new Database(dbPath, { create: true, strict: true });
      try {
        identity = initializeSchemaV1(raw);
      } catch (err) {
        raw.close(true);
        throw err;
      }
    }

    try {
      const sqliteVersion = assertSupportedSqliteVersion(raw);
      raw.exec(`
        PRAGMA foreign_keys = ON;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        PRAGMA busy_timeout = ${busyTimeoutMs};
        PRAGMA wal_autocheckpoint = ${DEFAULT_WAL_AUTOCHECKPOINT};
        PRAGMA cache_size = ${DEFAULT_CACHE_SIZE_KIB};
        PRAGMA temp_store = MEMORY;
        PRAGMA journal_size_limit = ${DEFAULT_JOURNAL_SIZE_LIMIT_BYTES};
        PRAGMA mmap_size = 0;
        PRAGMA optimize = 0x10002;
      `);

      // Ensure -wal/-shm sidecars are removed cleanly on db.close(true).
      raw.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0);

      const foreignKeys = raw.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys ?? 0;
      const journalMode = (
        raw.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode ?? ""
      ).toLowerCase();
      const synchronous = raw.query<{ synchronous: number }, []>("PRAGMA synchronous").get()?.synchronous ?? -1;
      const busyTimeout = raw.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout ?? -1;
      const walAutocheckpoint =
        raw.query<{ wal_autocheckpoint: number }, []>("PRAGMA wal_autocheckpoint").get()?.wal_autocheckpoint ?? -1;
      const cacheSize = raw.query<{ cache_size: number }, []>("PRAGMA cache_size").get()?.cache_size ?? 0;
      const tempStore = raw.query<{ temp_store: number }, []>("PRAGMA temp_store").get()?.temp_store ?? -1;
      const journalSizeLimit =
        raw.query<{ journal_size_limit: number }, []>("PRAGMA journal_size_limit").get()?.journal_size_limit ?? -1;
      const mmapSize = raw.query<{ mmap_size: number }, []>("PRAGMA mmap_size").get()?.mmap_size ?? -1;

      if (journalMode !== "wal" || synchronous !== 2 || foreignKeys !== 1) {
        throw new DatabaseValidationError(
          "CORRUPT",
          `Required SQLite pragmas not active (journal_mode=${journalMode}, synchronous=${synchronous}, foreign_keys=${foreignKeys}).`,
        );
      }

      return new GmcpDatabase(
        dbPath,
        raw,
        identity,
        {
          sqliteVersion,
          foreignKeys,
          journalMode,
          synchronous,
          busyTimeout,
          walAutocheckpoint,
          cacheSize,
          tempStore,
          journalSizeLimit,
          mmapSize,
        },
        registerMemoryPressure,
      );
    } catch (err) {
      try {
        raw.close(true);
      } catch {
        // ignore close error on failed open
      }
      throw err;
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Runs a strictly synchronous callback inside `BEGIN IMMEDIATE ... COMMIT`.
   * Rejects Promise-returning callbacks to prevent async interleaving.
   */
  immediate<T>(fn: () => T): T {
    this.assertOpen();
    const tx = this.raw.transaction(() => {
      const result = fn();
      if (result && typeof (result as { then?: unknown }).then === "function") {
        throw new TypeError("SQLite IMMEDIATE transaction callbacks must be strictly synchronous.");
      }
      return result;
    });
    return tx.immediate();
  }

  /**
   * Bounded async retry outside a transaction for safely retryable SQLITE_BUSY errors.
   */
  async withBusyRetry<T>(
    fn: () => T,
    opts?: { maxAttempts?: number; baseDelayMs?: number },
  ): Promise<T> {
    this.assertOpen();
    const maxAttempts = Math.max(1, opts?.maxAttempts ?? 4);
    const baseDelayMs = Math.max(5, opts?.baseDelayMs ?? 25);
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return fn();
      } catch (err) {
        lastErr = err;
        if (!isSqliteBusyError(err) || attempt >= maxAttempts) {
          throw err;
        }
        await Bun.sleep(baseDelayMs * attempt);
      }
    }
    throw lastErr;
  }

  checkpoint(mode: "PASSIVE" | "TRUNCATE" = "PASSIVE"): CheckpointResult {
    this.assertOpen();
    const row = this.raw
      .query<CheckpointResult, []>(`PRAGMA wal_checkpoint(${mode})`)
      .get();
    return {
      busy: row?.busy ?? 0,
      log: row?.log ?? 0,
      checkpointed: row?.checkpointed ?? 0,
    };
  }

  vacuumInto(targetPath: string): void {
    this.assertOpen();
    if (this.raw.inTransaction) {
      throw new Error("Cannot execute VACUUM INTO inside an active transaction.");
    }
    if (existsSync(targetPath)) {
      throw new Error(`VACUUM INTO target already exists: ${targetPath}`);
    }
    mkdirSync(path.dirname(targetPath), { recursive: true });
    this.raw.query("VACUUM INTO ?").run(targetPath);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.memoryPressureHandler) {
      (process as unknown as { off(event: string, fn: () => void): void }).off(
        "memoryPressure",
        this.memoryPressureHandler,
      );
      this.memoryPressureHandler = null;
    }
    try {
      this.raw.exec("PRAGMA optimize;");
    } catch {
      // Best-effort query-planner optimize on shutdown
    }
    this.raw.close(true);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("GmcpDatabase is already closed.");
    }
  }
}
