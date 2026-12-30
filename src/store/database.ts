import { constants, Database } from "bun:sqlite";
import { dlopen, FFIType } from "bun:ffi";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import {
  assertSupportedSqliteVersion,
  type DatabaseIdentity,
  DatabaseValidationError,
  GMCP_DB_FILENAME,
  initializeSchemaV1,
  validateDatabaseConnection,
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
  `${GMCP_DB_FILENAME}-journal`,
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

  // Never swallow readdirSync errors on an existing dataDir — unreadable
  // directories must never be mistaken for a fresh installation.
  const entries = readdirSync(dataDir);
  const isWin = process.platform === "win32";
  const entryLookup = new Map<string, string>();
  for (const name of entries) {
    entryLookup.set(isWin ? name.toLowerCase() : name, name);
  }
  const foundArtifacts: string[] = [];

  for (const name of INSTALL_ONLY_ARTIFACTS) {
    const actual = entryLookup.get(isWin ? name.toLowerCase() : name);
    if (actual) foundArtifacts.push(actual);
  }

  let hasLegacyStores = false;
  for (const name of LEGACY_STORE_FILES) {
    const actual = entryLookup.get(isWin ? name.toLowerCase() : name);
    if (actual) {
      foundArtifacts.push(actual);
      hasLegacyStores = true;
    }
  }

  let hasJournals = false;
  for (const name of entries) {
    const normalized = isWin ? name.toLowerCase() : name;
    if (normalized.endsWith(".journal") || normalized === "migration.journal" || normalized === "restore.journal") {
      if (!foundArtifacts.includes(name)) foundArtifacts.push(name);
      hasJournals = true;
    }
  }

  const hasSqliteDb = entryLookup.has(isWin ? GMCP_DB_FILENAME.toLowerCase() : GMCP_DB_FILENAME);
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
            FFIType.u64,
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
          FFIType.u64,
        ],
        returns: FFIType.u64,
      },
      CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
      GetLastError: { args: [], returns: FFIType.u32 },
    });
  }
  return winKernel32;
}

function toWin32LongPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  if (resolved.length < 248 || resolved.startsWith("\\\\?\\") || resolved.startsWith("\\\\.\\")) {
    return resolved;
  }
  if (resolved.startsWith("\\\\")) {
    return `\\\\?\\UNC\\${resolved.slice(2)}`;
  }
  return `\\\\?\\${resolved}`;
}

let posixFlockLib:
  | ReturnType<
      typeof dlopen<{
        flock: { args: [FFIType.i32, FFIType.i32]; returns: FFIType.i32 };
      }>
    >
  | null = null;

function getPosixFlockLib() {
  if (!posixFlockLib) {
    const libName = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
    posixFlockLib = dlopen(libName, {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
  }
  return posixFlockLib;
}

/**
 * Acquires a race-safe, OS-released exclusive lock on `<dataDir>/.gmcp.lock`.
 * - Windows: `kernel32.dll` `CreateFileW` with `dwShareMode = 0` (exclusive) and
 *   `lpSecurityAttributes = null` (`bInheritHandle = FALSE`); released automatically
 *   by the Windows kernel on `CloseHandle` or process crash.
 * - POSIX: `openSync(..., O_RDWR | O_CREAT | O_CLOEXEC)` + `flock(LOCK_EX | LOCK_NB)`;
 *   released automatically by OS on `closeSync` or crash.
 * Never deletes lock files to detect staleness.
 */
export function acquireDataDirLock(dataDir: string): DataDirLock {
  mkdirSync(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, GMCP_LOCK_FILENAME);

  if (process.platform === "win32") {
    const k32 = getWinKernel32();
    const wideBuf = Buffer.from(`${toWin32LongPath(lockPath)}\0`, "utf16le");
    const handle = BigInt(
      k32.symbols.CreateFileW(
        wideBuf,
        WIN_GENERIC_READ | WIN_GENERIC_WRITE,
        0,
        null,
        WIN_OPEN_ALWAYS,
        WIN_FILE_ATTRIBUTE_NORMAL,
        0n,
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

  // POSIX fallback (Linux / macOS) using Node openSync (avoids variadic open() FFI ABI issues)
  const libc = getPosixFlockLib();
  const O_CLOEXEC = process.platform === "darwin" ? 0x1000000 : 0x80000;
  let fd: number;
  try {
    fd = openSync(lockPath, fsConstants.O_RDWR | fsConstants.O_CREAT | O_CLOEXEC, 0o600);
  } catch (err) {
    throw new DataDirLockError(
      "LOCK_FAILED",
      lockPath,
      `Failed to open lock file ${lockPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const LOCK_EX_NB = 6; // LOCK_EX (2) | LOCK_NB (4)
  const flockRes = libc.symbols.flock(fd, LOCK_EX_NB);
  if (flockRes !== 0) {
    closeSync(fd);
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
    closeSync(fd);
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

function cleanupPartialDbFiles(dbPath: string): void {
  for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]) {
    try {
      rmSync(candidate, { force: true });
    } catch {
      // best-effort cleanup on failed fresh/staging creation
    }
  }
}

function readPragmaValue<T extends Record<string, unknown>>(db: Database, pragmaSql: string): T | null {
  using stmt = db.prepare<T, []>(pragmaSql);
  return stmt.get();
}

function configureConnectionPragmas(raw: Database, busyTimeoutMs: number): EffectivePragmas {
  const sqliteVersion = assertSupportedSqliteVersion(raw);
  raw.exec(`
    PRAGMA busy_timeout = ${busyTimeoutMs};
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA wal_autocheckpoint = ${DEFAULT_WAL_AUTOCHECKPOINT};
    PRAGMA cache_size = ${DEFAULT_CACHE_SIZE_KIB};
    PRAGMA temp_store = MEMORY;
    PRAGMA journal_size_limit = ${DEFAULT_JOURNAL_SIZE_LIMIT_BYTES};
    PRAGMA mmap_size = 0;
    PRAGMA optimize = 0x10002;
  `);

  // Ensure -wal/-shm sidecars are removed cleanly on db.close(true).
  // SQLITE_OK = 0; SQLITE_NOTFOUND = 12 (VFS does not implement opcode).
  const fcRc = raw.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0);
  if (fcRc !== 0 && fcRc !== 12) {
    throw new DatabaseValidationError(
      "CORRUPT",
      `Failed to disable persistent WAL via SQLITE_FCNTL_PERSIST_WAL (rc=${fcRc}).`,
    );
  }

  const foreignKeys = readPragmaValue<{ foreign_keys: number }>(raw, "PRAGMA foreign_keys")?.foreign_keys ?? 0;
  const journalMode = (
    readPragmaValue<{ journal_mode: string }>(raw, "PRAGMA journal_mode")?.journal_mode ?? ""
  ).toLowerCase();
  const synchronous = readPragmaValue<{ synchronous: number }>(raw, "PRAGMA synchronous")?.synchronous ?? -1;
  const busyTimeout = readPragmaValue<{ timeout: number }>(raw, "PRAGMA busy_timeout")?.timeout ?? -1;
  const walAutocheckpoint =
    readPragmaValue<{ wal_autocheckpoint: number }>(raw, "PRAGMA wal_autocheckpoint")?.wal_autocheckpoint ?? -1;
  const cacheSize = readPragmaValue<{ cache_size: number }>(raw, "PRAGMA cache_size")?.cache_size ?? 0;
  const tempStore = readPragmaValue<{ temp_store: number }>(raw, "PRAGMA temp_store")?.temp_store ?? -1;
  const journalSizeLimit =
    readPragmaValue<{ journal_size_limit: number }>(raw, "PRAGMA journal_size_limit")?.journal_size_limit ?? -1;
  const mmapSize = readPragmaValue<{ mmap_size: number }>(raw, "PRAGMA mmap_size")?.mmap_size ?? -1;

  if (journalMode !== "wal" || synchronous !== 2 || foreignKeys !== 1) {
    throw new DatabaseValidationError(
      "CORRUPT",
      `Required SQLite pragmas not active (journal_mode=${journalMode}, synchronous=${synchronous}, foreign_keys=${foreignKeys}).`,
    );
  }

  return {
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
  };
}

/**
 * Single authoritative SQLite database owner for GMcp.
 * Enforces Section 5 validation precedence (readonly identity check BEFORE
 * applying persistent PRAGMAs, with safe WAL crash-recovery fallback when the
 * 100-byte header confirms schema v1), WAL + synchronous=FULL, bounded busy_timeout,
 * memoryPressure cache shedding, and clean db.close(true) shutdown.
 */
export class GmcpDatabase implements Disposable {
  readonly dbPath: string;
  readonly raw: Database;
  readonly identity: DatabaseIdentity;
  readonly pragmas: EffectivePragmas;

  private closed = false;
  private memoryPressureHandler: (() => void) | null = null;
  private readonly runImmediateTx: { immediate: <T>(fn: () => T) => T };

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
    this.runImmediateTx = raw.transaction(<T>(fn: () => T): T => {
      const result = fn();
      if (result && typeof (result as { then?: unknown }).then === "function") {
        throw new TypeError("SQLite IMMEDIATE transaction callbacks must be strictly synchronous.");
      }
      return result;
    }) as unknown as { immediate: <T>(fn: () => T) => T };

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

    if (options.mode === "existing") {
      // Section 5 precedence: validate header + identity, version, and tables readonly
      // BEFORE opening read-write or applying any persistent PRAGMA.
      // If a crashed WAL database triggers SQLITE_READONLY_RECOVERY (264) after the
      // 100-byte header already confirmed user_version === 1, open read-write solely to
      // allow SQLite WAL crash recovery, then validate identity BEFORE applying PRAGMAs.
      let identity: DatabaseIdentity | null = null;
      try {
        identity = validateExistingDatabaseReadonly(dbPath);
      } catch (err) {
        if (!(err instanceof DatabaseValidationError) || err.code !== "READONLY_RECOVERY_REQUIRED") {
          throw err;
        }
      }

      const raw = new Database(dbPath, { create: false, strict: true });
      try {
        if (!identity) {
          identity = validateDatabaseConnection(raw, { fullIntegrity: false });
        }
        const pragmas = configureConnectionPragmas(raw, busyTimeoutMs);
        return new GmcpDatabase(dbPath, raw, identity, pragmas, registerMemoryPressure);
      } catch (err) {
        try {
          raw.close(true);
        } catch {
          // ignore close error on failed open
        }
        throw err;
      }
    }

    if (options.mode === "create_fresh") {
      const inspection = inspectDataDirArtifacts(options.dataDir);
      if (!inspection.isFreshInstall) {
        throw new DatabaseValidationError(
          "IDENTITY_MISMATCH",
          `Refusing fresh database initialization in non-empty dataDir (${inspection.foundArtifacts.join(", ")}).`,
        );
      }
    } else {
      // create_staging: require an explicit staging path distinct from live gmcp.sqlite
      // and never overwrite an existing staging DB or stale sidecar files.
      if (!options.dbPath) {
        throw new DatabaseValidationError(
          "IDENTITY_MISMATCH",
          "mode 'create_staging' requires an explicit dbPath distinct from the live database.",
        );
      }
      const livePath = path.resolve(options.dataDir, GMCP_DB_FILENAME);
      const stagingPath = path.resolve(dbPath);
      const sameAsLive =
        process.platform === "win32"
          ? livePath.toLowerCase() === stagingPath.toLowerCase()
          : livePath === stagingPath;
      if (sameAsLive) {
        throw new DatabaseValidationError(
          "IDENTITY_MISMATCH",
          `Refusing to use live database path ${livePath} for create_staging.`,
        );
      }
      const existingStagingArtifact = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`].find((p) =>
        existsSync(p),
      );
      if (existingStagingArtifact) {
        throw new DatabaseValidationError(
          "IDENTITY_MISMATCH",
          `Refusing to overwrite existing staging database artifact at ${existingStagingArtifact}.`,
        );
      }
    }

    mkdirSync(path.dirname(dbPath), { recursive: true });
    const raw = new Database(dbPath, { create: true, strict: true });
    try {
      // Configure connection pragmas BEFORE running Schema v1 DDL transaction (Section 4).
      const pragmas = configureConnectionPragmas(raw, busyTimeoutMs);
      const identity = initializeSchemaV1(raw);
      // Checkpoint Schema v1 + user_version=1 into the main DB file immediately so
      // the on-disk 100-byte header reflects schema v1 even if a crash occurs before close.
      {
        using ckpt = raw.prepare("PRAGMA wal_checkpoint(PASSIVE)");
        ckpt.get();
      }
      return new GmcpDatabase(dbPath, raw, identity, pragmas, registerMemoryPressure);
    } catch (err) {
      try {
        raw.close(true);
      } catch {
        // ignore close error on failed create
      }
      cleanupPartialDbFiles(dbPath);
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
    return this.runImmediateTx.immediate(fn);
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
      this.assertOpen();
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
    using stmt = this.raw.prepare<CheckpointResult, []>(`PRAGMA wal_checkpoint(${mode})`);
    const row = stmt.get();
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
    using stmt = this.raw.prepare("VACUUM INTO ?");
    stmt.run(targetPath);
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
