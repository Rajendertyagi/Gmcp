import { constants, Database } from "bun:sqlite";
import { dlopen, FFIType } from "bun:ffi";
import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertSupportedSqliteVersion,
  CURRENT_SCHEMA_VERSION,
  type DatabaseIdentity,
  DatabaseValidationError,
  GMCP_DB_FILENAME,
  GMCP_SQLITE_APPLICATION_ID,
  initializeSchemaV2,
  isSqliteReadonlyRecoveryError,
  openValidatedReadonlyConnection,
  readSqliteHeaderInfo,
  upgradeSchemaV1ToV2InTx,
  validateDatabaseConnection,
  validateExistingDatabaseReadonly,
  validateSchemaV1Connection,
} from "./schema.ts";
import { probeFts5Capability } from "./memory-schema.ts";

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
  readonly canonicalDataDir: string;
  readonly held: boolean;
  release(): void;
}

const issuedLocks = new WeakSet<DataDirLock>();

/**
 * Deterministic canonical path resolver across Windows 8.3 short paths, junctions,
 * symlinks, and non-existent targets: walks up to the nearest existing ancestor,
 * resolves `realpathSync.native`, re-appends remaining segments, and normalizes
 * case on Windows.
 */
export function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  let current = resolved;
  const suffixSegments: string[] = [];

  while (true) {
    try {
      const realBase = realpathSync.native(current);
      const joined = suffixSegments.length > 0 ? path.join(realBase, ...suffixSegments.reverse()) : realBase;
      return process.platform === "win32" ? joined.toLowerCase() : joined;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return process.platform === "win32" ? resolved.toLowerCase() : resolved;
      }
      suffixSegments.push(path.basename(current));
      current = parent;
    }
  }
}

function isPathWithinCanonicalDir(canonicalTarget: string, canonicalDir: string): boolean {
  const dirWithSep = canonicalDir.endsWith(path.sep) ? canonicalDir : `${canonicalDir}${path.sep}`;
  return canonicalTarget.startsWith(dirWithSep);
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
  const canonicalDataDir = canonicalizePath(dataDir);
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
    const lockObj: DataDirLock = {
      lockPath,
      canonicalDataDir,
      get held() {
        return !released;
      },
      release,
      [Symbol.dispose]: release,
    };
    issuedLocks.add(lockObj);
    return lockObj;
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
  const lockObj: DataDirLock = {
    lockPath,
    canonicalDataDir,
    get held() {
      return !released;
    },
    release,
    [Symbol.dispose]: release,
  };
  issuedLocks.add(lockObj);
  return lockObj;
}

export interface OpenDatabaseOptions {
  dataDir: string;
  mode: "existing" | "create_fresh" | "create_staging";
  dbPath?: string;
  lock?: DataDirLock;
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

function cleanupCreatedFiles(files: readonly string[]): void {
  for (const candidate of files) {
    try {
      rmSync(candidate, { force: true });
    } catch {
      // best-effort cleanup of files created by the current failed operation
    }
  }
}

/**
 * Verifies a crashed WAL/journal database inside an isolated scratch copy before
 * ever opening the live database in read-write mode. Guarantees zero mutation of
 * unknown, foreign, or unsupported databases.
 */
function validateWalRecoveryInScratchCopy(dbPath: string): DatabaseIdentity {
  const scratchDir = mkdtempSync(path.join(os.tmpdir(), "gmcp-wal-verify-"));
  const scratchDbPath = path.join(scratchDir, GMCP_DB_FILENAME);
  try {
    copyFileSync(dbPath, scratchDbPath);
    for (const suffix of ["-wal", "-shm", "-journal"] as const) {
      const srcSidecar = `${dbPath}${suffix}`;
      if (existsSync(srcSidecar)) {
        copyFileSync(srcSidecar, `${scratchDbPath}${suffix}`);
      }
    }
    using scratchDb = new Database(scratchDbPath, { create: false, strict: true });
    return validateDatabaseConnection(scratchDb, { fullIntegrity: false });
  } catch (err) {
    if (err instanceof DatabaseValidationError) {
      throw err;
    }
    throw new DatabaseValidationError(
      "CORRUPT",
      `WAL/journal scratch-copy recovery failed for ${dbPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    try {
      rmSync(scratchDir, { recursive: true, force: true });
    } catch {
      // best-effort scratch cleanup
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
  private readonly lock: DataDirLock;
  private readonly ownsLock: boolean;
  private readonly runImmediateTx: { immediate: <T>(fn: () => T) => T };

  private constructor(
    dbPath: string,
    raw: Database,
    identity: DatabaseIdentity,
    pragmas: EffectivePragmas,
    lock: DataDirLock,
    ownsLock: boolean,
    registerMemoryPressure: boolean,
  ) {
    this.dbPath = dbPath;
    this.raw = raw;
    this.identity = identity;
    this.pragmas = pragmas;
    this.lock = lock;
    this.ownsLock = ownsLock;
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
    const busyTimeoutMs = Math.max(50, Math.trunc(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS));
    const registerMemoryPressure = options.registerMemoryPressure ?? true;

    // Enforce exclusive OS data-directory lock ownership throughout the DB lifecycle.
    let lock: DataDirLock;
    let ownsLock: boolean;
    if (options.lock) {
      if (!issuedLocks.has(options.lock)) {
        throw new DataDirLockError(
          "LOCK_FAILED",
          options.lock.lockPath ?? "",
          "Provided data-directory lock was not issued by acquireDataDirLock().",
        );
      }
      if (!options.lock.held) {
        throw new DataDirLockError(
          "LOCK_FAILED",
          options.lock.lockPath,
          "Provided data-directory lock is not held.",
        );
      }
      const expectedCanonicalDir = canonicalizePath(options.dataDir);
      if (options.lock.canonicalDataDir !== expectedCanonicalDir) {
        throw new DataDirLockError(
          "LOCK_FAILED",
          options.lock.lockPath,
          `Provided data-directory lock belongs to ${options.lock.canonicalDataDir}, not ${expectedCanonicalDir}.`,
        );
      }
      lock = options.lock;
      ownsLock = false;
    } else {
      lock = acquireDataDirLock(options.dataDir);
      ownsLock = true;
    }

    try {
      const dbPath = options.dbPath ?? path.join(options.dataDir, GMCP_DB_FILENAME);
      const canonicalDbPath = canonicalizePath(dbPath);
      if (!isPathWithinCanonicalDir(canonicalDbPath, lock.canonicalDataDir)) {
        throw new DatabaseValidationError(
          "IDENTITY_MISMATCH",
          `Target database path ${dbPath} resolves outside locked dataDir ${options.dataDir}.`,
        );
      }

      if (options.mode === "existing") {
        // Section 5 precedence: validate header + identity, version, columns, constraints,
        // and indexes readonly BEFORE opening read-write or applying any persistent PRAGMA.
        // If a crashed WAL database triggers SQLITE_READONLY_RECOVERY (264), recover and
        // validate inside an isolated scratch copy FIRST so the live file is never mutated
        // unless identity and schema are verified.
        let identity: DatabaseIdentity;
        try {
          identity = validateExistingDatabaseReadonly(dbPath);
        } catch (err) {
          if (err instanceof DatabaseValidationError && err.code === "READONLY_RECOVERY_REQUIRED") {
            identity = validateWalRecoveryInScratchCopy(dbPath);
          } else {
            throw err;
          }
        }

        const raw = new Database(dbPath, { create: false, strict: true });
        try {
          const pragmas = configureConnectionPragmas(raw, busyTimeoutMs);
          return new GmcpDatabase(dbPath, raw, identity, pragmas, lock, ownsLock, registerMemoryPressure);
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
        if (options.dbPath !== undefined) {
          throw new DatabaseValidationError(
            "IDENTITY_MISMATCH",
            "mode 'create_fresh' cannot target a custom dbPath; use mode 'create_staging' for staging databases.",
          );
        }
        const inspection = inspectDataDirArtifacts(options.dataDir);
        if (!inspection.isFreshInstall) {
          throw new DatabaseValidationError(
            "IDENTITY_MISMATCH",
            `Refusing fresh database initialization in non-empty dataDir (${inspection.foundArtifacts.join(", ")}).`,
          );
        }
      } else {
        // create_staging: require an explicit staging path distinct from live gmcp.sqlite
        if (!options.dbPath) {
          throw new DatabaseValidationError(
            "IDENTITY_MISMATCH",
            "mode 'create_staging' requires an explicit dbPath distinct from the live database.",
          );
        }
        const canonicalLivePath = canonicalizePath(path.join(options.dataDir, GMCP_DB_FILENAME));
        if (canonicalDbPath === canonicalLivePath) {
          throw new DatabaseValidationError(
            "IDENTITY_MISMATCH",
            `Refusing to use live database path ${path.resolve(options.dataDir, GMCP_DB_FILENAME)} for create_staging.`,
          );
        }
      }

      // Guard against any pre-existing target DB or sidecar files before creation
      const candidateFiles = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`] as const;
      const preExisting = candidateFiles.find((p) => existsSync(p));
      if (preExisting) {
        throw new DatabaseValidationError(
          "IDENTITY_MISMATCH",
          `Refusing to overwrite existing database artifact at ${preExisting}.`,
        );
      }

      // Atomically reserve dbPath with O_CREAT | O_EXCL so we only ever own and clean up
      // files created by this exact operation (prevents TOCTOU overwrite/deletion).
      mkdirSync(path.dirname(dbPath), { recursive: true });
      let reservedFd: number;
      try {
        reservedFd = openSync(dbPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR, 0o600);
      } catch (err) {
        throw new DatabaseValidationError(
          "IDENTITY_MISMATCH",
          `Refusing to overwrite existing database at ${dbPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      closeSync(reservedFd);

      const createdByThisOp: string[] = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`];
      let raw: Database | null = null;
      try {
        raw = new Database(dbPath, { create: false, strict: true });
        // Configure connection pragmas BEFORE running Schema v2 DDL transaction.
        const pragmas = configureConnectionPragmas(raw, busyTimeoutMs);
        const identity = initializeSchemaV2(raw);
        // Checkpoint Schema v2 + application_id + user_version=2 into the main DB file
        // immediately so the 100-byte header reflects schema v2 even if a crash occurs before close.
        {
          using ckpt = raw.prepare("PRAGMA wal_checkpoint(PASSIVE)");
          ckpt.get();
        }
        return new GmcpDatabase(dbPath, raw, identity, pragmas, lock, ownsLock, registerMemoryPressure);
      } catch (err) {
        if (raw) {
          try {
            raw.close(true);
          } catch {
            // ignore close error on failed create
          }
        }
        cleanupCreatedFiles(createdByThisOp);
        throw err;
      }
    } catch (err) {
      if (ownsLock) {
        lock.release();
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
    if (typeof fn !== "function") {
      throw new TypeError("SQLite IMMEDIATE transaction callback must be a synchronous function.");
    }
    const fnTag = Object.prototype.toString.call(fn);
    if (
      fnTag === "[object AsyncFunction]" ||
      fnTag === "[object AsyncGeneratorFunction]" ||
      fnTag === "[object GeneratorFunction]"
    ) {
      throw new TypeError(
        "SQLite IMMEDIATE transaction callbacks must be strictly synchronous (async/generator functions are rejected before execution).",
      );
    }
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
      try {
        this.raw.exec("PRAGMA optimize;");
      } catch {
        // Best-effort query-planner optimize on shutdown
      }
      this.raw.close(true);
    } finally {
      if (this.ownsLock) {
        this.lock.release();
      }
    }
  }

  [Symbol.dispose](): void {
    this.close();
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("GmcpDatabase is already closed.");
    }
    if (!this.lock.held) {
      throw new DataDirLockError(
        "LOCK_FAILED",
        this.lock.lockPath,
        "Data-directory lock was released while GmcpDatabase is still open.",
      );
    }
  }
}

export interface LiveUpgradeV1ToV2Result {
  upgraded: boolean;
  seededRepos: number;
  safetyBackupPath: string | null;
}

export interface LiveUpgradeV1ToV2TestHooks {
  onAfterSafetyBackupCreated?: (safetyBackupPath: string) => void;
  onAfterUpgradeCommitBeforeCheckpoint?: () => void;
}

interface LiveUpgradeInspection {
  needsUpgrade: boolean;
  v1Identity: DatabaseIdentity | null;
}

function inspectUpgradeConnection(
  db: Database,
  dbPathForRecoveryCheck?: string,
): LiveUpgradeInspection {
  let applicationId: number;
  let userVersion: number;
  try {
    using appStmt = db.prepare<{ application_id: number }, []>("PRAGMA application_id");
    applicationId = appStmt.get()?.application_id ?? 0;
    using uvStmt = db.prepare<{ user_version: number }, []>("PRAGMA user_version");
    userVersion = uvStmt.get()?.user_version ?? 0;
  } catch (err) {
    if (isSqliteReadonlyRecoveryError(err, dbPathForRecoveryCheck)) {
      throw new DatabaseValidationError(
        "READONLY_RECOVERY_REQUIRED",
        `WAL/journal crash recovery is required before inspecting ${dbPathForRecoveryCheck ?? "database"}.`,
      );
    }
    throw new DatabaseValidationError(
      "CORRUPT",
      `Failed to read logical schema version: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (applicationId !== GMCP_SQLITE_APPLICATION_ID) {
    throw new DatabaseValidationError(
      "IDENTITY_MISMATCH",
      `Database application_id is 0x${applicationId.toString(16)} (expected 0x${GMCP_SQLITE_APPLICATION_ID.toString(16)}).`,
    );
  }

  // An interrupted migration can commit v2 into the WAL before checkpointing page 1,
  // leaving user_version=1 in the raw 100-byte header while logical WAL state is v2.
  if (userVersion === CURRENT_SCHEMA_VERSION) {
    validateDatabaseConnection(db, {
      fullIntegrity: false,
      expectedSchemaVersion: CURRENT_SCHEMA_VERSION,
      ...(dbPathForRecoveryCheck ? { dbPathForRecoveryCheck } : {}),
    });
    return { needsUpgrade: false, v1Identity: null };
  }

  if (userVersion === 1) {
    const v1Identity = validateSchemaV1Connection(db, {
      fullIntegrity: false,
      ...(dbPathForRecoveryCheck ? { dbPathForRecoveryCheck } : {}),
    });
    return { needsUpgrade: true, v1Identity };
  }

  throw new DatabaseValidationError(
    "IDENTITY_MISMATCH",
    `Unexpected logical user_version ${userVersion} while inspecting v1->v2 upgrade state.`,
  );
}

function inspectLiveUpgradeStateInScratchCopy(dbPath: string): LiveUpgradeInspection {
  const scratchDir = mkdtempSync(path.join(os.tmpdir(), "gmcp-v1-verify-"));
  const scratchDbPath = path.join(scratchDir, GMCP_DB_FILENAME);
  try {
    copyFileSync(dbPath, scratchDbPath);
    for (const suffix of ["-wal", "-shm", "-journal"] as const) {
      const srcSidecar = `${dbPath}${suffix}`;
      if (existsSync(srcSidecar)) {
        copyFileSync(srcSidecar, `${scratchDbPath}${suffix}`);
      }
    }
    using scratchDb = new Database(scratchDbPath, { create: false, strict: true });
    return inspectUpgradeConnection(scratchDb);
  } catch (err) {
    if (err instanceof DatabaseValidationError) {
      throw err;
    }
    throw new DatabaseValidationError(
      "CORRUPT",
      `Schema v1/v2 scratch-copy validation failed for ${dbPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    try {
      rmSync(scratchDir, { recursive: true, force: true });
    } catch {
      // best-effort scratch cleanup
    }
  }
}

function inspectLiveUpgradeState(dbPath: string): LiveUpgradeInspection {
  try {
    using db = openValidatedReadonlyConnection(dbPath, "inspecting v1/v2 upgrade state", {
      allowSchemaV1: true,
    });
    return inspectUpgradeConnection(db, dbPath);
  } catch (err) {
    if (err instanceof DatabaseValidationError && err.code === "READONLY_RECOVERY_REQUIRED") {
      return inspectLiveUpgradeStateInScratchCopy(dbPath);
    }
    throw err;
  }
}

/**
 * Independently verifies the `VACUUM INTO` pre-upgrade safety copy on a fresh
 * readonly connection (full PRAGMA integrity_check, strict v1 schema, foreign_key_check,
 * matching dbInstanceId, and zero sidecars) BEFORE the live database is upgraded.
 */
function verifyPreUpgradeSafetyBackup(safetyBackupPath: string, expectedDbInstanceId: string): void {
  if (!existsSync(safetyBackupPath)) {
    throw new DatabaseValidationError(
      "CORRUPT",
      `Pre-upgrade safety backup was not created at ${safetyBackupPath}.`,
    );
  }
  const st = lstatSync(safetyBackupPath);
  if (st.isSymbolicLink() || !st.isFile() || st.size === 0) {
    throw new DatabaseValidationError(
      "CORRUPT",
      `Pre-upgrade safety backup at ${safetyBackupPath} is not a non-empty regular file.`,
    );
  }
  for (const suffix of ["-wal", "-shm", "-journal"] as const) {
    if (existsSync(`${safetyBackupPath}${suffix}`)) {
      throw new DatabaseValidationError(
        "CORRUPT",
        `Pre-upgrade safety backup has unexpected SQLite sidecar ${safetyBackupPath}${suffix}.`,
      );
    }
  }

  using backupDb = openValidatedReadonlyConnection(safetyBackupPath, "verifying pre-upgrade safety backup", {
    allowSchemaV1: true,
  });
  const backupIdentity = validateSchemaV1Connection(backupDb, {
    fullIntegrity: true,
    dbPathForRecoveryCheck: safetyBackupPath,
  });
  if (backupIdentity.dbInstanceId !== expectedDbInstanceId) {
    throw new DatabaseValidationError(
      "IDENTITY_MISMATCH",
      `Pre-upgrade safety backup db_instance_id mismatch (expected ${expectedDbInstanceId}, got ${backupIdentity.dbInstanceId}).`,
    );
  }
  using fkStmt = backupDb.prepare<Record<string, unknown>, []>("PRAGMA foreign_key_check");
  const fkViolations = fkStmt.all();
  if (fkViolations.length > 0) {
    throw new DatabaseValidationError(
      "CORRUPT",
      `Pre-upgrade safety backup failed PRAGMA foreign_key_check (${fkViolations.length} violation(s)).`,
    );
  }
}

function assertSafeUpgradeBackupsDir(resolvedDataDir: string, canonicalDataDir: string): string {
  const backupsDir = path.join(resolvedDataDir, "backups");
  if (existsSync(backupsDir)) {
    const st = lstatSync(backupsDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new DatabaseValidationError(
        "CORRUPT",
        `Refusing v1->v2 safety backup: ${backupsDir} is a symlink or not a real directory.`,
      );
    }
    if (!isPathWithinCanonicalDir(canonicalizePath(backupsDir), canonicalDataDir)) {
      throw new DatabaseValidationError(
        "CORRUPT",
        `Refusing v1->v2 safety backup: ${backupsDir} resolves outside dataDir.`,
      );
    }
  } else {
    mkdirSync(backupsDir, { recursive: true });
  }
  return backupsDir;
}

/**
 * One-time atomic live database upgrade (`v1 -> v2`) run under the exclusive DataDirLock
 * before normal RuntimeStores open. Strictly preserves Section 5 zero-mutation precedence:
 * validates the logical database state readonly (or in an isolated scratch copy on crashed WAL)
 * BEFORE ever opening live `gmcp.sqlite` read-write or applying persistent PRAGMAs, and
 * independently verifies the pre-upgrade safety copy before mutating the live DB.
 */
export function upgradeLiveDatabaseV1ToV2IfNeeded(
  dataDir: string,
  lock: DataDirLock,
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
  testHooks?: LiveUpgradeV1ToV2TestHooks,
): LiveUpgradeV1ToV2Result {
  if (!lock.held) {
    throw new DataDirLockError("LOCK_FAILED", lock.lockPath, "DataDirLock must be held for v1->v2 upgrade.");
  }
  const resolvedDataDir = path.resolve(dataDir);
  const dbPath = path.join(resolvedDataDir, GMCP_DB_FILENAME);
  if (!existsSync(dbPath)) {
    return { upgraded: false, seededRepos: 0, safetyBackupPath: null };
  }

  let header: ReturnType<typeof readSqliteHeaderInfo>;
  try {
    header = readSqliteHeaderInfo(dbPath, { allowSchemaV1: true });
  } catch {
    return { upgraded: false, seededRepos: 0, safetyBackupPath: null };
  }
  if (header.applicationId !== GMCP_SQLITE_APPLICATION_ID || header.userVersion !== 1) {
    return { upgraded: false, seededRepos: 0, safetyBackupPath: null };
  }

  // Inspect logical WAL-replayed state WITHOUT mutating live files:
  // handles both genuine v1 DBs and interrupted v1->v2 migrations with committed v2 WAL.
  const inspection = inspectLiveUpgradeState(dbPath);
  if (!inspection.needsUpgrade || !inspection.v1Identity) {
    return { upgraded: false, seededRepos: 0, safetyBackupPath: null };
  }

  // Probe FTS5 in ephemeral :memory: before touching live data/gmcp.sqlite
  const probe = probeFts5Capability();
  if (!probe.ok) {
    throw new DatabaseValidationError(
      "CORRUPT",
      `Refusing v1->v2 upgrade: SQLite FTS5 capability probe failed (${probe.error ?? "unknown"}).`,
    );
  }

  // Verify backups directory is not a symlink/junction before opening RW or writing safety copy
  const backupsDir = assertSafeUpgradeBackupsDir(resolvedDataDir, lock.canonicalDataDir);
  const tsTag = new Date().toISOString().replace(/[:.]/g, "-");
  const uniqueTag = `${tsTag}-${Bun.randomUUIDv7().slice(0, 8)}`;
  const safetyBackupPath = path.join(backupsDir, `pre-v2-upgrade-${uniqueTag}.sqlite`);

  const raw = new Database(dbPath, { create: false, strict: true });
  let closed = false;
  try {
    configureConnectionPragmas(raw, busyTimeoutMs);

    // Write a timestamped, collision-free pre-upgrade safety copy via VACUUM INTO and verify it
    const safetyConfigBackupPath = path.join(backupsDir, `pre-v2-upgrade-${uniqueTag}.config.json`);
    try {
      {
        using vacStmt = raw.prepare("VACUUM INTO ?");
        vacStmt.run(safetyBackupPath);
      }
      const cfgPath = path.join(resolvedDataDir, "config.json");
      if (existsSync(cfgPath)) {
        const cfgStat = lstatSync(cfgPath);
        if (!cfgStat.isSymbolicLink() && cfgStat.isFile()) {
          copyFileSync(cfgPath, safetyConfigBackupPath);
        }
      }

      testHooks?.onAfterSafetyBackupCreated?.(safetyBackupPath);
      verifyPreUpgradeSafetyBackup(safetyBackupPath, inspection.v1Identity.dbInstanceId);
    } catch (backupErr) {
      // Remove unverified/partial safety backup artifacts so data/backups stays clean
      for (const orphan of [safetyBackupPath, safetyConfigBackupPath]) {
        try {
          rmSync(orphan, { force: true });
        } catch {
          // best-effort cleanup
        }
      }
      throw backupErr;
    }

    const { seededRepos } = upgradeSchemaV1ToV2InTx(raw);
    testHooks?.onAfterUpgradeCommitBeforeCheckpoint?.();
    {
      using ckpt = raw.prepare("PRAGMA wal_checkpoint(TRUNCATE)");
      ckpt.get();
    }
    raw.close(true);
    closed = true;
    return { upgraded: true, seededRepos, safetyBackupPath };
  } finally {
    if (!closed) {
      try {
        raw.close(true);
      } catch {
        // ignore close error on rollback cleanup
      }
    }
  }
}
