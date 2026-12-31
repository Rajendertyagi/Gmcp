import { AsyncLocalStorage } from "node:async_hooks";
import { type Stats, lstatSync, mkdirSync, rmSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { TunnelWatchdog } from "../tunnel/watchdog.ts";
import {
  type BootstrapConfig,
  bootstrapConfigSchema,
  DEFAULT_BOOTSTRAP_CONFIG,
  loadBootstrapConfig,
  saveBootstrapConfig as rawSaveBootstrapConfig,
} from "./bootstrap-config.ts";
import {
  acquireDataDirLock,
  canonicalizePath,
  type DataDirLock,
  GmcpDatabase,
  inspectDataDirArtifacts,
  upgradeLiveDatabaseV1ToV2IfNeeded,
} from "./database.ts";
import { atomicWriteFile, withWindowsRetry } from "./fs-durable.ts";
import {
  MIGRATION_JOURNAL_FILENAME,
  RESET_JOURNAL_FILENAME,
  RESTORE_JOURNAL_FILENAME,
} from "./migrate-legacy.ts";
import {
  CURRENT_SCHEMA_VERSION,
  type DatabaseIdentity,
  GMCP_DB_FILENAME,
  verifyDatabaseIntegrity,
} from "./schema.ts";
import { SqliteTokenStore } from "./sqlite/auth.ts";
import { assertStoreRecordConsistency } from "./sqlite/consistency.ts";

export { MIGRATION_JOURNAL_FILENAME, RESET_JOURNAL_FILENAME, RESTORE_JOURNAL_FILENAME };

export const BACKUPS_DIRNAME = "backups";
export const QUARANTINE_DIRNAME = "quarantine";
export const BACKUP_MANIFEST_FILENAME = "manifest.json";
export const DEFAULT_DAILY_RETENTION_COUNT = 3;
export const DEFAULT_DAILY_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,120}$/;
const VERIFY_SCRATCH_PREFIX = ".verify-scratch-";
const BACKUP_STAGING_PREFIX = ".staging-";
const RESTORE_STAGING_PREFIX = ".restore-staging-";
const RESET_STAGING_PREFIX = ".reset-staging-";

const SQLITE_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;
const ORIGINAL_DB_FILENAMES = [
  GMCP_DB_FILENAME,
  `${GMCP_DB_FILENAME}-wal`,
  `${GMCP_DB_FILENAME}-shm`,
  `${GMCP_DB_FILENAME}-journal`,
] as const;
const ORIGINAL_CONFIG_FILENAMES = ["config.json", "config.json.bak"] as const;
const ALL_ORIGINAL_FILENAMES = [...ORIGINAL_DB_FILENAMES, ...ORIGINAL_CONFIG_FILENAMES] as const;

export type OriginalTrackedFilename = (typeof ALL_ORIGINAL_FILENAMES)[number];
export type BackupReason = "daily" | "manual" | "pre-migration" | "pre-restore";
export type MaintenanceState =
  | "idle"
  | "backup_running"
  | "maintenance_draining"
  | "restoring"
  | "recovery";

export type BackupRestoreErrorCode =
  | "CONFLICT_JOURNAL"
  | "INVALID_BACKUP"
  | "INTEGRITY_FAILED"
  | "DRAIN_TIMEOUT"
  | "MAINTENANCE_ACTIVE"
  | "UNSAFE_ARTIFACT"
  | "JOURNAL_INVALID"
  | "CONFIG_INVALID"
  | "LOCK_ERROR"
  | "IO_ERROR";

export class BackupRestoreError extends Error {
  readonly code: BackupRestoreErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: BackupRestoreErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "BackupRestoreError";
    this.code = code;
    if (details) this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Zod Schemas
// ---------------------------------------------------------------------------

export const backupManifestSchema = z
  .object({
    version: z.literal(1),
    generationId: z.string().regex(SAFE_ID_RE),
    createdAtIso: z.string().min(1),
    reason: z.enum(["daily", "manual", "pre-migration", "pre-restore"]),
    schemaVersion: z.number().int().min(1),
    dbInstanceId: z.string().min(1),
    dbBytes: z.number().int().nonnegative(),
    dbSha256: z.string().regex(SHA256_HEX_RE),
    configSha256: z.string().regex(SHA256_HEX_RE),
    vacuumDurationMs: z.number().nonnegative(),
  })
  .strict();

export type BackupManifest = z.infer<typeof backupManifestSchema>;

const originalFileRecordSchema = z
  .object({
    present: z.boolean(),
    sha256: z.string().regex(SHA256_HEX_RE).nullable(),
  })
  .strict();

export type OriginalFileRecord = z.infer<typeof originalFileRecordSchema>;

export const restoreJournalStateSchema = z.enum([
  "candidate_verified",
  "safety_backup_created",
  "quarantining_originals",
  "originals_quarantined",
  "rolling_back",
  "db_published",
  "config_bak_published",
  "config_published",
  "committed",
]);

export type RestoreJournalState = z.infer<typeof restoreJournalStateSchema>;

export const restoreJournalSchema = z
  .object({
    version: z.literal(1),
    operation: z.literal("restore"),
    restoreId: z.string().regex(SAFE_ID_RE),
    state: restoreJournalStateSchema,
    sourceGenerationId: z.string().regex(SAFE_ID_RE),
    revokeTokens: z.boolean(),
    revokedTokenCount: z.number().int().nonnegative(),
    stagingDir: z.string().min(1),
    quarantineDir: z.string().min(1),
    safetyBackupGenerationId: z.string().regex(SAFE_ID_RE).nullable(),
    safetyBackupSkippedReason: z.string().nullable(),
    stagedDbSha256: z.string().regex(SHA256_HEX_RE),
    stagedConfigSha256: z.string().regex(SHA256_HEX_RE),
    originalHashes: z
      .object({
        "gmcp.sqlite": originalFileRecordSchema,
        "gmcp.sqlite-wal": originalFileRecordSchema,
        "gmcp.sqlite-shm": originalFileRecordSchema,
        "gmcp.sqlite-journal": originalFileRecordSchema,
        "config.json": originalFileRecordSchema,
        "config.json.bak": originalFileRecordSchema,
      })
      .strict()
      .nullable(),
  })
  .strict();

export type RestoreJournal = z.infer<typeof restoreJournalSchema>;

const SAFE_ARTIFACT_NAME_RE = /^[^/\\:\0]+$/;

function isReservedResetArtifactName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    name === "." ||
    name === ".." ||
    lower === RESET_JOURNAL_FILENAME ||
    lower === QUARANTINE_DIRNAME ||
    lower === ".gmcp.lock" ||
    lower.startsWith(RESET_STAGING_PREFIX) ||
    lower.startsWith(RESTORE_STAGING_PREFIX) ||
    lower.startsWith(VERIFY_SCRATCH_PREFIX)
  );
}

export const resetArtifactEntrySchema = z
  .object({
    name: z
      .string()
      .min(1)
      .regex(SAFE_ARTIFACT_NAME_RE, "Reset artifact name must be a single safe filename without path separators.")
      .refine((n) => !isReservedResetArtifactName(n), {
        message: "Reset artifact name cannot be '.', '..', or a reserved internal maintenance artifact.",
      }),
    kind: z.enum(["file", "dir"]),
    sha256: z.string().regex(SHA256_HEX_RE).optional(),
  })
  .strict();

export type ResetArtifactEntry = z.infer<typeof resetArtifactEntrySchema>;

export const resetJournalStateSchema = z.enum([
  "reset_staged",
  "reset_quarantining",
  "reset_quarantined",
  "reset_rolling_back",
  "db_published",
  "config_bak_published",
  "config_published",
  "committed",
]);

export type ResetJournalState = z.infer<typeof resetJournalStateSchema>;

export const resetJournalSchema = z
  .object({
    version: z.literal(1),
    operation: z.literal("factory_reset"),
    resetId: z.string().regex(SAFE_ID_RE),
    state: resetJournalStateSchema,
    stagingDir: z.string().min(1),
    quarantineDir: z.string().min(1),
    stagedDbSha256: z.string().regex(SHA256_HEX_RE),
    stagedConfigSha256: z.string().regex(SHA256_HEX_RE),
    artifactsToQuarantine: z.array(resetArtifactEntrySchema).nullable(),
  })
  .strict();

export type ResetJournal = z.infer<typeof resetJournalSchema>;

export interface MaintenanceTestHooks {
  onBeforeJournalState?: (state: string, journal: RestoreJournal | ResetJournal) => void | Promise<void>;
  onAfterJournalState?: (state: string, journal: RestoreJournal | ResetJournal) => void | Promise<void>;
  onAfterQuarantineFileMove?: (name: string) => void | Promise<void>;
  onAfterDbRenameBeforeJournal?: () => void | Promise<void>;
  onAfterRollbackFileMove?: (name: string) => void | Promise<void>;
  injectIoError?: (op: string, targetPath: string) => void;
}

export interface VerifiedBackupSummary {
  generationId: string;
  createdAtIso: string;
  reason: BackupReason;
  schemaVersion: number;
  dbInstanceId: string;
  dbBytes: number;
  dbSha256: string;
  configSha256: string;
  vacuumDurationMs: number;
  verified: boolean;
  error?: string;
}

export interface CreateBackupResult {
  manifest: BackupManifest;
  backupDir: string;
  prunedGenerations: string[];
}

export interface RestoreResult {
  restoreId: string;
  sourceGenerationId: string;
  revokeTokens: boolean;
  revokedTokenCount: number;
  safetyBackupGenerationId: string | null;
  safetyBackupSkippedReason: string | null;
  quarantineDir: string;
  outcome: "committed" | "rolled_back";
}

export interface FactoryResetResult {
  resetId: string;
  quarantineDir: string;
  quarantinedArtifacts: string[];
  outcome: "committed" | "rolled_back";
}

export interface ConfigRecoveryResult {
  quarantineDir: string | null;
  configSha256: string;
  config: BootstrapConfig;
}

export interface StartupJournalStatus {
  resetJournalPresent: boolean;
  resetJournalState: ResetJournalState | "corrupt" | null;
  restoreJournalPresent: boolean;
  restoreJournalState: RestoreJournalState | "corrupt" | null;
  migrationJournalPresent: boolean;
  precedenceAction: "recover_reset" | "recover_restore" | "recover_migration" | "none";
}

// ---------------------------------------------------------------------------
// Safe Filesystem & Streaming Hash Helpers
// ---------------------------------------------------------------------------

export function lstatOrNull(targetPath: string): Stats | null {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}

function isPathInsideCanonicalDir(targetPath: string, canonicalDir: string): boolean {
  const canonicalTarget = canonicalizePath(targetPath);
  const prefix = canonicalDir.endsWith(path.sep) ? canonicalDir : `${canonicalDir}${path.sep}`;
  return canonicalTarget.startsWith(prefix);
}

export function assertNoArtifactOrSymlink(targetPath: string, label: string): void {
  const st = lstatOrNull(targetPath);
  if (st !== null) {
    throw new BackupRestoreError(
      "UNSAFE_ARTIFACT",
      `${label} already exists or is a symlink/junction at ${targetPath}.`,
      { targetPath },
    );
  }
}

export function assertRegularFileNoSymlink(
  targetPath: string,
  label: string,
  canonicalParentDir?: string,
): Stats {
  const st = lstatOrNull(targetPath);
  if (!st) {
    throw new BackupRestoreError("UNSAFE_ARTIFACT", `${label} is missing at ${targetPath}.`, {
      targetPath,
    });
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new BackupRestoreError(
      "UNSAFE_ARTIFACT",
      `${label} at ${targetPath} must be a regular file (symlinks/junctions/directories are rejected).`,
      { targetPath },
    );
  }
  if (canonicalParentDir && !isPathInsideCanonicalDir(targetPath, canonicalParentDir)) {
    throw new BackupRestoreError(
      "UNSAFE_ARTIFACT",
      `${label} at ${targetPath} resolves outside ${canonicalParentDir}.`,
      { targetPath },
    );
  }
  return st;
}

export function assertDirectoryNoSymlink(
  targetPath: string,
  label: string,
  canonicalParentDir?: string,
): Stats {
  const st = lstatOrNull(targetPath);
  if (!st) {
    throw new BackupRestoreError("UNSAFE_ARTIFACT", `${label} directory is missing at ${targetPath}.`, {
      targetPath,
    });
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new BackupRestoreError(
      "UNSAFE_ARTIFACT",
      `${label} at ${targetPath} must be a real directory (symlinks/junctions/files are rejected).`,
      { targetPath },
    );
  }
  if (canonicalParentDir && !isPathInsideCanonicalDir(targetPath, canonicalParentDir)) {
    throw new BackupRestoreError(
      "UNSAFE_ARTIFACT",
      `${label} at ${targetPath} resolves outside ${canonicalParentDir}.`,
      { targetPath },
    );
  }
  return st;
}

export function assertNoSqliteSidecars(dbPath: string): void {
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    const sidecarPath = `${dbPath}${suffix}`;
    if (lstatOrNull(sidecarPath) !== null) {
      throw new BackupRestoreError(
        "UNSAFE_ARTIFACT",
        `Unexpected SQLite sidecar detected at ${sidecarPath}.`,
        { sidecarPath },
      );
    }
  }
}

export async function streamFileSha256(filePath: string): Promise<{ sha256: string; bytes: number }> {
  assertRegularFileNoSymlink(filePath, "File to hash");
  const hasher = new Bun.CryptoHasher("sha256");
  let bytes = 0;
  const stream = Bun.file(filePath).stream();
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        hasher.update(value);
        bytes += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return { sha256: hasher.digest("hex"), bytes };
}

function parseValidatedBootstrapConfig(rawText: string, label: string): BootstrapConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new BackupRestoreError(
      "CONFIG_INVALID",
      `${label} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const res = bootstrapConfigSchema.safeParse(parsed);
  if (!res.success) {
    throw new BackupRestoreError(
      "CONFIG_INVALID",
      `${label} failed schema validation: ${res.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  return res.data;
}

async function moveWithRetry(
  src: string,
  dest: string,
  testHooks?: MaintenanceTestHooks,
  opName = "rename",
): Promise<void> {
  testHooks?.injectIoError?.(opName, dest);
  await mkdir(path.dirname(dest), { recursive: true });
  await withWindowsRetry(() => rename(src, dest));
}

async function removeDirSafe(dirPath: string): Promise<void> {
  const st = lstatOrNull(dirPath);
  if (!st) return;
  if (st.isSymbolicLink()) {
    throw new BackupRestoreError("UNSAFE_ARTIFACT", `Refusing to recursively delete symlink at ${dirPath}.`, {
      dirPath,
    });
  }
  await withWindowsRetry(() => rm(dirPath, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
}

async function removeFileSafe(filePath: string): Promise<void> {
  const st = lstatOrNull(filePath);
  if (!st) return;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new BackupRestoreError("UNSAFE_ARTIFACT", `Refusing to delete non-regular file at ${filePath}.`, {
      filePath,
    });
  }
  await withWindowsRetry(() => rm(filePath, { force: true, maxRetries: 4, retryDelay: 50 }));
}

export async function cleanupOrphanVerifyScratchDirs(dataDir: string): Promise<void> {
  const dirStat = lstatOrNull(dataDir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
  const entries = await readdir(dataDir);
  for (const name of entries) {
    if (!name.startsWith(VERIFY_SCRATCH_PREFIX)) continue;
    const full = path.join(dataDir, name);
    const st = lstatOrNull(full);
    if (st && !st.isSymbolicLink() && st.isDirectory()) {
      await removeDirSafe(full);
    }
  }
}

export async function cleanupOrphanBackupStagingDirs(dataDir: string, lock: DataDirLock): Promise<void> {
  if (!lock.held) {
    throw new BackupRestoreError(
      "LOCK_ERROR",
      "Data directory lock must be held before cleaning orphan backup staging directories.",
    );
  }
  const dirStat = lstatOrNull(dataDir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
  const canonicalDataDir = canonicalizePath(dataDir);
  const backupsRoot = path.join(dataDir, BACKUPS_DIRNAME);
  const backupsRootStat = lstatOrNull(backupsRoot);
  if (!backupsRootStat || backupsRootStat.isSymbolicLink() || !backupsRootStat.isDirectory()) return;
  if (!isPathInsideCanonicalDir(backupsRoot, canonicalDataDir)) return;
  const canonicalBackupsRoot = canonicalizePath(backupsRoot);
  const entries = await readdir(backupsRoot);
  for (const name of entries) {
    if (!name.startsWith(BACKUP_STAGING_PREFIX)) continue;
    if (name.includes("..") || name.includes("/") || name.includes("\\")) continue;
    const full = path.join(backupsRoot, name);
    const st = lstatOrNull(full);
    if (st && !st.isSymbolicLink() && st.isDirectory() && isPathInsideCanonicalDir(full, canonicalBackupsRoot)) {
      await removeDirSafe(full);
    }
  }
}

/**
 * Verifies a standalone SQLite database file strictly on an isolated scratch copy
 * under the held DataDirLock so the source file is NEVER opened in-place and
 * never acquires `-wal`/`-shm` sidecars.
 */
export async function verifyDbFileImmutably(
  dataDir: string,
  dbPath: string,
  lock: DataDirLock,
): Promise<{ identity: DatabaseIdentity }> {
  const canonicalDataDir = canonicalizePath(dataDir);
  assertRegularFileNoSymlink(dbPath, "SQLite database", canonicalDataDir);
  assertNoSqliteSidecars(dbPath);

  const scratchDir = path.join(dataDir, `${VERIFY_SCRATCH_PREFIX}${Bun.randomUUIDv7()}`);
  const scratchDbPath = path.join(scratchDir, GMCP_DB_FILENAME);
  mkdirSync(scratchDir, { recursive: true });
  try {
    await copyFile(dbPath, scratchDbPath);
    const integrity = verifyDatabaseIntegrity(scratchDbPath);
    if (!integrity.ok || integrity.foreignKeyViolations !== 0) {
      throw new BackupRestoreError(
        "INTEGRITY_FAILED",
        `SQLite integrity/FK verification failed (${integrity.integrityResult}, FK violations=${integrity.foreignKeyViolations}).`,
      );
    }
    if (integrity.identity.userVersion !== CURRENT_SCHEMA_VERSION) {
      throw new BackupRestoreError(
        "INTEGRITY_FAILED",
        `Unsupported database schema version ${integrity.identity.userVersion} (expected ${CURRENT_SCHEMA_VERSION}).`,
      );
    }
    const scratchDb = GmcpDatabase.open({
      dataDir,
      dbPath: scratchDbPath,
      mode: "existing",
      lock,
      registerMemoryPressure: false,
    });
    try {
      assertStoreRecordConsistency(scratchDb);
    } finally {
      scratchDb.close();
    }
    return { identity: integrity.identity };
  } finally {
    try {
      rmSync(scratchDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    } catch {
      // Best-effort scratch cleanup
    }
  }
}

// ---------------------------------------------------------------------------
// Journal Precedence & Inspection
// ---------------------------------------------------------------------------

export async function inspectStartupJournals(dataDir: string): Promise<StartupJournalStatus> {
  const resetPath = path.join(dataDir, RESET_JOURNAL_FILENAME);
  const restorePath = path.join(dataDir, RESTORE_JOURNAL_FILENAME);
  const migrationPath = path.join(dataDir, MIGRATION_JOURNAL_FILENAME);

  const resetStat = lstatOrNull(resetPath);
  const restoreStat = lstatOrNull(restorePath);
  const migrationStat = lstatOrNull(migrationPath);

  let resetJournalState: ResetJournalState | "corrupt" | null = null;
  if (resetStat !== null) {
    if (resetStat.isSymbolicLink() || !resetStat.isFile()) {
      resetJournalState = "corrupt";
    } else {
      try {
        const parsed = resetJournalSchema.safeParse(JSON.parse(await readFile(resetPath, "utf8")));
        resetJournalState = parsed.success ? parsed.data.state : "corrupt";
      } catch {
        resetJournalState = "corrupt";
      }
    }
  }

  let restoreJournalState: RestoreJournalState | "corrupt" | null = null;
  if (restoreStat !== null) {
    if (restoreStat.isSymbolicLink() || !restoreStat.isFile()) {
      restoreJournalState = "corrupt";
    } else {
      try {
        const parsed = restoreJournalSchema.safeParse(JSON.parse(await readFile(restorePath, "utf8")));
        restoreJournalState = parsed.success ? parsed.data.state : "corrupt";
      } catch {
        restoreJournalState = "corrupt";
      }
    }
  }

  const resetJournalPresent = resetStat !== null;
  const restoreJournalPresent = restoreStat !== null;
  const migrationJournalPresent = migrationStat !== null;

  // Safeguard #1: strict precedence — reset.journal > restore.journal > migration.journal
  let precedenceAction: StartupJournalStatus["precedenceAction"] = "none";
  if (resetJournalPresent) {
    precedenceAction = "recover_reset";
  } else if (restoreJournalPresent) {
    precedenceAction = "recover_restore";
  } else if (migrationJournalPresent) {
    precedenceAction = "recover_migration";
  }

  return {
    resetJournalPresent,
    resetJournalState,
    restoreJournalPresent,
    restoreJournalState,
    migrationJournalPresent,
    precedenceAction,
  };
}

function assertNoBlockingJournals(
  dataDir: string,
  operationLabel: string,
  blockedFiles: readonly string[],
): void {
  for (const name of blockedFiles) {
    const full = path.join(dataDir, name);
    if (lstatOrNull(full) !== null) {
      throw new BackupRestoreError(
        "CONFLICT_JOURNAL",
        `Refusing ${operationLabel} because unresolved "${name}" exists in ${dataDir}.`,
        { blockingJournal: name },
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Verified Backup Generations (VACUUM INTO)
// ---------------------------------------------------------------------------

function makeGenerationId(reason: BackupReason, nowMs = Date.now()): string {
  const iso = new Date(nowMs)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  const suffix = Bun.randomUUIDv7().slice(-8);
  return `${iso}-${reason}-${suffix}`;
}

export async function verifyBackupGeneration(
  dataDir: string,
  generationId: string,
  lock: DataDirLock,
): Promise<VerifiedBackupSummary> {
  if (!SAFE_ID_RE.test(generationId) || generationId.includes("..") || generationId.startsWith(".")) {
    throw new BackupRestoreError("INVALID_BACKUP", `Invalid backup generationId: "${generationId}".`);
  }
  const canonicalDataDir = canonicalizePath(dataDir);
  const backupsRoot = path.join(dataDir, BACKUPS_DIRNAME);
  assertDirectoryNoSymlink(backupsRoot, "Backups directory", canonicalDataDir);
  const genDir = path.join(backupsRoot, generationId);
  assertDirectoryNoSymlink(genDir, `Backup generation ${generationId}`, canonicalizePath(backupsRoot));

  const entries = await readdir(genDir);
  const allowed = new Set<string>([GMCP_DB_FILENAME, "config.json", BACKUP_MANIFEST_FILENAME]);
  for (const entry of entries) {
    if (!allowed.has(entry)) {
      throw new BackupRestoreError(
        "INVALID_BACKUP",
        `Unexpected file or sidecar "${entry}" inside backup generation ${generationId}.`,
        { generationId, entry },
      );
    }
  }

  const canonicalGenDir = canonicalizePath(genDir);
  const manifestPath = path.join(genDir, BACKUP_MANIFEST_FILENAME);
  const dbPath = path.join(genDir, GMCP_DB_FILENAME);
  const configPath = path.join(genDir, "config.json");

  assertRegularFileNoSymlink(manifestPath, "Backup manifest.json", canonicalGenDir);
  assertRegularFileNoSymlink(dbPath, "Backup gmcp.sqlite", canonicalGenDir);
  assertRegularFileNoSymlink(configPath, "Backup config.json", canonicalGenDir);
  assertNoSqliteSidecars(dbPath);

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (err) {
    throw new BackupRestoreError(
      "INVALID_BACKUP",
      `Backup manifest.json in ${generationId} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const manifestParsed = backupManifestSchema.safeParse(rawManifest);
  if (!manifestParsed.success) {
    throw new BackupRestoreError(
      "INVALID_BACKUP",
      `Backup manifest.json in ${generationId} failed schema validation.`,
    );
  }
  const manifest = manifestParsed.data;
  if (manifest.generationId !== generationId) {
    throw new BackupRestoreError(
      "INVALID_BACKUP",
      `Backup manifest generationId "${manifest.generationId}" does not match directory "${generationId}".`,
    );
  }

  const dbHash = await streamFileSha256(dbPath);
  if (dbHash.sha256 !== manifest.dbSha256 || dbHash.bytes !== manifest.dbBytes) {
    throw new BackupRestoreError(
      "INVALID_BACKUP",
      `Backup ${generationId} gmcp.sqlite hash/size mismatch against manifest.json.`,
    );
  }

  const configRaw = await readFile(configPath, "utf8");
  parseValidatedBootstrapConfig(configRaw, `Backup ${generationId} config.json`);
  const configHash = await streamFileSha256(configPath);
  if (configHash.sha256 !== manifest.configSha256) {
    throw new BackupRestoreError(
      "INVALID_BACKUP",
      `Backup ${generationId} config.json hash mismatch against manifest.json.`,
    );
  }

  const { identity } = await verifyDbFileImmutably(dataDir, dbPath, lock);
  if (identity.userVersion !== manifest.schemaVersion || identity.dbInstanceId !== manifest.dbInstanceId) {
    throw new BackupRestoreError(
      "INVALID_BACKUP",
      `Backup ${generationId} database identity mismatch against manifest.json.`,
    );
  }

  return {
    generationId: manifest.generationId,
    createdAtIso: manifest.createdAtIso,
    reason: manifest.reason,
    schemaVersion: manifest.schemaVersion,
    dbInstanceId: manifest.dbInstanceId,
    dbBytes: manifest.dbBytes,
    dbSha256: manifest.dbSha256,
    configSha256: manifest.configSha256,
    vacuumDurationMs: manifest.vacuumDurationMs,
    verified: true,
  };
}

export async function listVerifiedBackups(
  dataDir: string,
  lock: DataDirLock,
): Promise<VerifiedBackupSummary[]> {
  const backupsRoot = path.join(dataDir, BACKUPS_DIRNAME);
  const st = lstatOrNull(backupsRoot);
  if (!st) return [];
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new BackupRestoreError("UNSAFE_ARTIFACT", `Backups path ${backupsRoot} is not a real directory.`);
  }
  const entries = await readdir(backupsRoot);
  const results: VerifiedBackupSummary[] = [];
  for (const name of entries) {
    if (name.startsWith(BACKUP_STAGING_PREFIX) || name.startsWith(".")) continue;
    const full = path.join(backupsRoot, name);
    const entryStat = lstatOrNull(full);
    if (!entryStat || entryStat.isSymbolicLink() || !entryStat.isDirectory()) continue;
    try {
      const verified = await verifyBackupGeneration(dataDir, name, lock);
      results.push(verified);
    } catch (err) {
      results.push({
        generationId: name,
        createdAtIso: "",
        reason: "manual",
        schemaVersion: 0,
        dbInstanceId: "",
        dbBytes: 0,
        dbSha256: "",
        configSha256: "",
        vacuumDurationMs: 0,
        verified: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  results.sort((a, b) => b.generationId.localeCompare(a.generationId));
  return results;
}

async function captureBootstrapConfigBytes(
  dataDir: string,
  allowBackupFallback: boolean,
): Promise<{ bytes: Uint8Array; config: BootstrapConfig }> {
  const canonicalDataDir = canonicalizePath(dataDir);
  const primaryPath = path.join(dataDir, "config.json");
  const backupPath = path.join(dataDir, "config.json.bak");

  let primaryErr: unknown;
  if (lstatOrNull(primaryPath) !== null) {
    try {
      assertRegularFileNoSymlink(primaryPath, "config.json", canonicalDataDir);
      const raw = await readFile(primaryPath);
      const config = parseValidatedBootstrapConfig(new TextDecoder().decode(raw), "config.json");
      return { bytes: new Uint8Array(raw), config };
    } catch (err) {
      if (err instanceof BackupRestoreError && err.code === "UNSAFE_ARTIFACT") {
        throw err;
      }
      primaryErr = err;
    }
  } else {
    primaryErr = new BackupRestoreError("CONFIG_INVALID", "config.json is missing.");
  }

  if (allowBackupFallback && lstatOrNull(backupPath) !== null) {
    assertRegularFileNoSymlink(backupPath, "config.json.bak", canonicalDataDir);
    const rawBak = await readFile(backupPath);
    const config = parseValidatedBootstrapConfig(new TextDecoder().decode(rawBak), "config.json.bak");
    return { bytes: new Uint8Array(rawBak), config };
  }

  throw primaryErr instanceof BackupRestoreError
    ? primaryErr
    : new BackupRestoreError(
        "CONFIG_INVALID",
        `Bootstrap config.json is invalid: ${primaryErr instanceof Error ? primaryErr.message : String(primaryErr)}`,
      );
}

export async function createVerifiedBackup(options: {
  dataDir: string;
  db: GmcpDatabase;
  lock: DataDirLock;
  reason: BackupReason;
  dailyRetentionCount?: number;
  nowMs?: number;
  testHooks?: MaintenanceTestHooks;
}): Promise<CreateBackupResult> {
  const { dataDir, db, lock, reason, testHooks } = options;
  const dailyRetentionCount = Math.max(1, options.dailyRetentionCount ?? DEFAULT_DAILY_RETENTION_COUNT);
  const nowMs = options.nowMs ?? Date.now();
  const canonicalDataDir = canonicalizePath(dataDir);

  const backupsRoot = path.join(dataDir, BACKUPS_DIRNAME);
  const backupsRootStat = lstatOrNull(backupsRoot);
  if (backupsRootStat !== null) {
    assertDirectoryNoSymlink(backupsRoot, "Backups directory", canonicalDataDir);
  } else {
    await mkdir(backupsRoot, { recursive: true });
  }

  const generationId = makeGenerationId(reason, nowMs);
  const stagingDir = path.join(backupsRoot, `${BACKUP_STAGING_PREFIX}${generationId}`);
  const finalDir = path.join(backupsRoot, generationId);
  assertNoArtifactOrSymlink(stagingDir, "Backup staging directory");
  assertNoArtifactOrSymlink(finalDir, "Backup target directory");

  await mkdir(stagingDir, { recursive: true });
  try {
    const stagedDbPath = path.join(stagingDir, GMCP_DB_FILENAME);
    const stagedConfigPath = path.join(stagingDir, "config.json");
    const stagedManifestPath = path.join(stagingDir, BACKUP_MANIFEST_FILENAME);

    assertNoArtifactOrSymlink(stagedDbPath, "Staged VACUUM INTO target");
    testHooks?.injectIoError?.("backup_vacuum", stagedDbPath);

    const t0 = performance.now();
    db.vacuumInto(stagedDbPath);
    const vacuumDurationMs = Math.max(0, Math.round((performance.now() - t0) * 100) / 100);

    // Capture validated bootstrap config under serialized maintenance mutex
    const { bytes: configBytes } = await captureBootstrapConfigBytes(dataDir, reason === "pre-restore");
    testHooks?.injectIoError?.("backup_config_write", stagedConfigPath);
    await atomicWriteFile(stagedConfigPath, configBytes);

    // Verify zero SQLite sidecars or unexpected files in staging dir
    assertNoSqliteSidecars(stagedDbPath);
    const stagingEntries = await readdir(stagingDir);
    for (const entry of stagingEntries) {
      if (entry !== GMCP_DB_FILENAME && entry !== "config.json") {
        throw new BackupRestoreError("UNSAFE_ARTIFACT", `Unexpected file "${entry}" in backup staging.`);
      }
    }

    // Independent immutable verification via isolated scratch copy
    const { identity } = await verifyDbFileImmutably(dataDir, stagedDbPath, lock);
    const dbHash = await streamFileSha256(stagedDbPath);
    const configHash = await streamFileSha256(stagedConfigPath);

    const manifest: BackupManifest = {
      version: 1,
      generationId,
      createdAtIso: new Date(nowMs).toISOString(),
      reason,
      schemaVersion: identity.userVersion,
      dbInstanceId: identity.dbInstanceId,
      dbBytes: dbHash.bytes,
      dbSha256: dbHash.sha256,
      configSha256: configHash.sha256,
      vacuumDurationMs,
    };
    backupManifestSchema.parse(manifest);

    testHooks?.injectIoError?.("backup_manifest_write", stagedManifestPath);
    await atomicWriteFile(stagedManifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    // Re-verify staged hashes against written manifest
    const writtenManifest = backupManifestSchema.parse(JSON.parse(await readFile(stagedManifestPath, "utf8")));
    if (writtenManifest.dbSha256 !== dbHash.sha256 || writtenManifest.configSha256 !== configHash.sha256) {
      throw new BackupRestoreError("INTEGRITY_FAILED", "Manifest re-verification failed before publication.");
    }

    // Atomic directory publication
    await moveWithRetry(stagingDir, finalDir, testHooks, "backup_publish");

    // Prune excess verified daily backups only AFTER new verified publication,
    // NEVER deleting the last known good verified generation.
    const prunedGenerations: string[] = [];
    if (reason === "daily") {
      const allBackups = await listVerifiedBackups(dataDir, lock);
      const verifiedAll = allBackups.filter((b) => b.verified);
      const verifiedDaily = verifiedAll.filter((b) => b.reason === "daily");
      if (verifiedDaily.length > dailyRetentionCount && verifiedAll.length > 1) {
        const toPrune = verifiedDaily.slice(dailyRetentionCount);
        let remainingVerified = verifiedAll.length;
        for (const victim of toPrune) {
          if (remainingVerified <= 1) break;
          if (victim.generationId === generationId) continue;
          const victimDir = path.join(backupsRoot, victim.generationId);
          await removeDirSafe(victimDir);
          prunedGenerations.push(victim.generationId);
          remainingVerified -= 1;
        }
      }
    }

    return { manifest, backupDir: finalDir, prunedGenerations };
  } catch (err) {
    try {
      await removeDirSafe(stagingDir);
    } catch {
      // Best-effort cleanup of failed staging dir; published generations untouched
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Deterministic Restore Journal Engine (`data/restore.journal`)
// ---------------------------------------------------------------------------

function deriveRestoreStagingDir(dataDir: string, restoreId: string): string {
  return path.join(dataDir, `${RESTORE_STAGING_PREFIX}${restoreId}`);
}

function deriveRestoreQuarantineDir(dataDir: string, restoreId: string): string {
  return path.join(dataDir, QUARANTINE_DIRNAME, `pre-restore-${restoreId}`);
}

function assertDirChainNoSymlink(dirPath: string, dataDir: string, label: string): void {
  const canonicalDataDir = canonicalizePath(dataDir);
  const quarantineRoot = path.join(dataDir, QUARANTINE_DIRNAME);
  const relFromQuarantine = path.relative(quarantineRoot, dirPath);
  if (relFromQuarantine === "" || (!relFromQuarantine.startsWith("..") && !path.isAbsolute(relFromQuarantine))) {
    const qRootStat = lstatOrNull(quarantineRoot);
    if (qRootStat !== null) {
      assertDirectoryNoSymlink(quarantineRoot, "Quarantine root directory", canonicalDataDir);
    }
  }
  const dirStat = lstatOrNull(dirPath);
  if (dirStat !== null) {
    assertDirectoryNoSymlink(dirPath, label, canonicalDataDir);
  }
}

function assertDerivedPathsMatch(
  dataDir: string,
  expectedStaging: string,
  actualStaging: string,
  expectedQuarantine: string,
  actualQuarantine: string,
): void {
  assertDirChainNoSymlink(expectedStaging, dataDir, "Journal staging directory");
  assertDirChainNoSymlink(expectedQuarantine, dataDir, "Journal quarantine directory");
  const canonicalDataDir = canonicalizePath(dataDir);
  if (
    canonicalizePath(actualStaging) !== canonicalizePath(expectedStaging) ||
    !isPathInsideCanonicalDir(actualStaging, canonicalDataDir)
  ) {
    throw new BackupRestoreError(
      "JOURNAL_INVALID",
      `Journal stagingDir "${actualStaging}" does not match expected derived path "${expectedStaging}".`,
    );
  }
  if (
    canonicalizePath(actualQuarantine) !== canonicalizePath(expectedQuarantine) ||
    !isPathInsideCanonicalDir(actualQuarantine, canonicalDataDir)
  ) {
    throw new BackupRestoreError(
      "JOURNAL_INVALID",
      `Journal quarantineDir "${actualQuarantine}" does not match expected derived path "${expectedQuarantine}".`,
    );
  }
}

async function writeRestoreJournal(
  dataDir: string,
  journal: RestoreJournal,
  testHooks?: MaintenanceTestHooks,
): Promise<void> {
  const validated = restoreJournalSchema.parse(journal);
  await testHooks?.onBeforeJournalState?.(validated.state, validated);
  const journalPath = path.join(dataDir, RESTORE_JOURNAL_FILENAME);
  const existing = lstatOrNull(journalPath);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new BackupRestoreError("UNSAFE_ARTIFACT", `restore.journal at ${journalPath} is not a regular file.`);
  }
  testHooks?.injectIoError?.("restore_journal_write", journalPath);
  await atomicWriteFile(journalPath, `${JSON.stringify(validated, null, 2)}\n`);
  await testHooks?.onAfterJournalState?.(validated.state, validated);
}

async function snapshotOriginalHashes(dataDir: string): Promise<NonNullable<RestoreJournal["originalHashes"]>> {
  const canonicalDataDir = canonicalizePath(dataDir);
  const result: Record<string, OriginalFileRecord> = {};
  for (const name of ALL_ORIGINAL_FILENAMES) {
    const full = path.join(dataDir, name);
    const st = lstatOrNull(full);
    if (!st) {
      result[name] = { present: false, sha256: null };
    } else {
      assertRegularFileNoSymlink(full, `Original ${name}`, canonicalDataDir);
      const { sha256 } = await streamFileSha256(full);
      result[name] = { present: true, sha256 };
    }
  }
  return result as NonNullable<RestoreJournal["originalHashes"]>;
}

async function verifyFileMatchesHash(filePath: string, expectedSha256: string, label: string): Promise<boolean> {
  const st = lstatOrNull(filePath);
  if (!st || st.isSymbolicLink() || !st.isFile()) return false;
  const { sha256 } = await streamFileSha256(filePath);
  if (sha256 !== expectedSha256) return false;
  void label;
  return true;
}

async function executeRestoreRollback(
  dataDir: string,
  journal: RestoreJournal,
  testHooks?: MaintenanceTestHooks,
): Promise<RestoreResult> {
  if (!journal.originalHashes) {
    throw new BackupRestoreError("JOURNAL_INVALID", "Cannot roll back restore without recorded originalHashes.");
  }
  const originalHashes = journal.originalHashes;
  let current: RestoreJournal = journal;
  if (current.state !== "rolling_back") {
    current = { ...current, state: "rolling_back" };
    await writeRestoreJournal(dataDir, current, testHooks);
  }

  // Reconcile every moved DB/sidecar file across quarantineDir and dataDir
  for (const name of ORIGINAL_DB_FILENAMES) {
    const rec = originalHashes[name];
    const livePath = path.join(dataDir, name);
    const qPath = path.join(current.quarantineDir, name);
    const liveStat = lstatOrNull(livePath);
    const qStat = lstatOrNull(qPath);

    if (!rec.present) {
      if (liveStat !== null || qStat !== null) {
        throw new BackupRestoreError(
          "INTEGRITY_FAILED",
          `Unexpected file "${name}" found during rollback when it was originally absent.`,
        );
      }
      continue;
    }

    const expectedSha = rec.sha256!;
    if (liveStat !== null && qStat !== null) {
      throw new BackupRestoreError(
        "INTEGRITY_FAILED",
        `Ambiguous rollback state: "${name}" exists in both dataDir and quarantineDir.`,
      );
    }
    if (liveStat === null && qStat === null) {
      throw new BackupRestoreError(
        "INTEGRITY_FAILED",
        `Rollback halted: originally present "${name}" is missing from both dataDir and quarantineDir.`,
      );
    }

    if (qStat !== null) {
      const okQ = await verifyFileMatchesHash(qPath, expectedSha, `Quarantined ${name}`);
      if (!okQ) {
        throw new BackupRestoreError("INTEGRITY_FAILED", `Quarantined "${name}" hash mismatch during rollback.`);
      }
      await moveWithRetry(qPath, livePath, testHooks, "rollback_move");
      await testHooks?.onAfterRollbackFileMove?.(name);
    }

    const okLive = await verifyFileMatchesHash(livePath, expectedSha, `Restored original ${name}`);
    if (!okLive) {
      throw new BackupRestoreError("INTEGRITY_FAILED", `Original "${name}" hash verification failed after rollback.`);
    }
  }

  // Verify original config files remain intact in dataDir
  for (const name of ORIGINAL_CONFIG_FILENAMES) {
    const rec = originalHashes[name];
    const livePath = path.join(dataDir, name);
    const liveStat = lstatOrNull(livePath);
    if (!rec.present) {
      if (liveStat !== null) {
        throw new BackupRestoreError("INTEGRITY_FAILED", `Unexpected "${name}" found in dataDir during rollback.`);
      }
      continue;
    }
    const okCfg = await verifyFileMatchesHash(livePath, rec.sha256!, `Original ${name}`);
    if (!okCfg) {
      throw new BackupRestoreError("INTEGRITY_FAILED", `Original "${name}" hash mismatch during rollback.`);
    }
  }

  await removeDirSafe(current.stagingDir);
  await removeFileSafe(path.join(dataDir, RESTORE_JOURNAL_FILENAME));

  return {
    restoreId: current.restoreId,
    sourceGenerationId: current.sourceGenerationId,
    revokeTokens: current.revokeTokens,
    revokedTokenCount: current.revokedTokenCount,
    safetyBackupGenerationId: current.safetyBackupGenerationId,
    safetyBackupSkippedReason: current.safetyBackupSkippedReason,
    quarantineDir: current.quarantineDir,
    outcome: "rolled_back",
  };
}

async function driveRestoreJournalFromState(
  dataDir: string,
  initialJournal: RestoreJournal,
  lock: DataDirLock,
  testHooks?: MaintenanceTestHooks,
): Promise<RestoreResult> {
  const expectedStaging = deriveRestoreStagingDir(dataDir, initialJournal.restoreId);
  const expectedQuarantine = deriveRestoreQuarantineDir(dataDir, initialJournal.restoreId);
  assertDerivedPathsMatch(
    dataDir,
    expectedStaging,
    initialJournal.stagingDir,
    expectedQuarantine,
    initialJournal.quarantineDir,
  );

  let journal = initialJournal;
  const stagedDbPath = path.join(journal.stagingDir, GMCP_DB_FILENAME);
  const stagedConfigPath = path.join(journal.stagingDir, "config.json");
  const liveDbPath = path.join(dataDir, GMCP_DB_FILENAME);
  const liveConfigBakPath = path.join(dataDir, "config.json.bak");
  const liveConfigPath = path.join(dataDir, "config.json");

  if (journal.state === "rolling_back") {
    return executeRestoreRollback(dataDir, journal, testHooks);
  }

  // Before quarantining_originals: live files are untouched -> clean rollback
  if (journal.state === "candidate_verified" || journal.state === "safety_backup_created") {
    await removeDirSafe(journal.stagingDir);
    await removeFileSafe(path.join(dataDir, RESTORE_JOURNAL_FILENAME));
    return {
      restoreId: journal.restoreId,
      sourceGenerationId: journal.sourceGenerationId,
      revokeTokens: journal.revokeTokens,
      revokedTokenCount: journal.revokedTokenCount,
      safetyBackupGenerationId: journal.safetyBackupGenerationId,
      safetyBackupSkippedReason: journal.safetyBackupSkippedReason,
      quarantineDir: journal.quarantineDir,
      outcome: "rolled_back",
    };
  }

  // At quarantining_originals: per-file reconciliation across dataDir & quarantineDir
  if (journal.state === "quarantining_originals") {
    if (!journal.originalHashes) {
      throw new BackupRestoreError("JOURNAL_INVALID", "Missing originalHashes at quarantining_originals.");
    }
    const stagingValid =
      (await verifyFileMatchesHash(stagedDbPath, journal.stagedDbSha256, "staged DB")) &&
      (await verifyFileMatchesHash(stagedConfigPath, journal.stagedConfigSha256, "staged config"));

    if (!stagingValid) {
      return executeRestoreRollback(dataDir, journal, testHooks);
    }

    await mkdir(journal.quarantineDir, { recursive: true });
    for (const name of ORIGINAL_DB_FILENAMES) {
      const rec = journal.originalHashes[name];
      const livePath = path.join(dataDir, name);
      const qPath = path.join(journal.quarantineDir, name);
      const liveStat = lstatOrNull(livePath);
      const qStat = lstatOrNull(qPath);

      if (!rec.present) {
        if (liveStat !== null || qStat !== null) {
          throw new BackupRestoreError("INTEGRITY_FAILED", `Unexpected "${name}" during quarantine reconciliation.`);
        }
        continue;
      }
      if (liveStat !== null && qStat !== null) {
        throw new BackupRestoreError(
          "INTEGRITY_FAILED",
          `Moved DB file "${name}" exists in both dataDir and quarantineDir.`,
        );
      }
      if (liveStat === null && qStat === null) {
        throw new BackupRestoreError(
          "INTEGRITY_FAILED",
          `Originally present "${name}" missing from both dataDir and quarantineDir.`,
        );
      }
      if (liveStat !== null) {
        const okLive = await verifyFileMatchesHash(livePath, rec.sha256!, `Live ${name}`);
        if (!okLive) {
          throw new BackupRestoreError("INTEGRITY_FAILED", `Live "${name}" hash mismatch before quarantine move.`);
        }
        await moveWithRetry(livePath, qPath, testHooks, "quarantine_move");
        await testHooks?.onAfterQuarantineFileMove?.(name);
      }
      const okQ = await verifyFileMatchesHash(qPath, rec.sha256!, `Quarantined ${name}`);
      if (!okQ) {
        throw new BackupRestoreError("INTEGRITY_FAILED", `Quarantined "${name}" hash mismatch.`);
      }
    }

    for (const name of ORIGINAL_CONFIG_FILENAMES) {
      const rec = journal.originalHashes[name];
      const livePath = path.join(dataDir, name);
      const qPath = path.join(journal.quarantineDir, name);
      if (!rec.present) continue;
      const okLive = await verifyFileMatchesHash(livePath, rec.sha256!, `Live ${name}`);
      if (!okLive) {
        throw new BackupRestoreError("INTEGRITY_FAILED", `Live "${name}" hash mismatch before quarantine copy.`);
      }
      if (!(await verifyFileMatchesHash(qPath, rec.sha256!, `Quarantined ${name}`))) {
        testHooks?.injectIoError?.("quarantine_copy", qPath);
        await copyFile(livePath, qPath);
        if (!(await verifyFileMatchesHash(qPath, rec.sha256!, `Quarantined ${name}`))) {
          throw new BackupRestoreError("INTEGRITY_FAILED", `Quarantined copy of "${name}" hash mismatch.`);
        }
      }
    }

    journal = { ...journal, state: "originals_quarantined" };
    await writeRestoreJournal(dataDir, journal, testHooks);
  }

  // At originals_quarantined: check post-rename crash window FIRST!
  if (journal.state === "originals_quarantined") {
    const liveDbAlreadyPublished =
      lstatOrNull(liveDbPath) !== null &&
      (await verifyFileMatchesHash(liveDbPath, journal.stagedDbSha256, "published DB"));

    if (liveDbAlreadyPublished) {
      assertNoSqliteSidecars(liveDbPath);
      journal = { ...journal, state: "db_published" };
      await writeRestoreJournal(dataDir, journal, testHooks);
    } else {
      const stagingValid =
        (await verifyFileMatchesHash(stagedDbPath, journal.stagedDbSha256, "staged DB")) &&
        (await verifyFileMatchesHash(stagedConfigPath, journal.stagedConfigSha256, "staged config"));

      if (!stagingValid) {
        if (lstatOrNull(liveDbPath) === null) {
          return executeRestoreRollback(dataDir, journal, testHooks);
        }
        throw new BackupRestoreError(
          "INTEGRITY_FAILED",
          "Neither staged DB nor live DB matches journal hash; halting into Safe Recovery Mode.",
        );
      }

      // Confirm target DB and all 3 sidecars are absent via lstat
      assertNoArtifactOrSymlink(liveDbPath, "Target gmcp.sqlite");
      assertNoSqliteSidecars(liveDbPath);

      await moveWithRetry(stagedDbPath, liveDbPath, testHooks, "db_publish");
      await testHooks?.onAfterDbRenameBeforeJournal?.();

      const okPublished = await verifyFileMatchesHash(liveDbPath, journal.stagedDbSha256, "published DB");
      if (!okPublished) {
        throw new BackupRestoreError("INTEGRITY_FAILED", "Published gmcp.sqlite hash mismatch.");
      }

      journal = { ...journal, state: "db_published" };
      await writeRestoreJournal(dataDir, journal, testHooks);
    }
  }

  // At db_published: publish config.json.bak
  if (journal.state === "db_published") {
    const stagedConfigOk = await verifyFileMatchesHash(
      stagedConfigPath,
      journal.stagedConfigSha256,
      "staged config",
    );
    if (!stagedConfigOk) {
      throw new BackupRestoreError(
        "INTEGRITY_FAILED",
        "Staged config.json missing or corrupted at db_published; halting into Safe Recovery Mode.",
      );
    }
    const existingBak = lstatOrNull(liveConfigBakPath);
    if (existingBak && (existingBak.isSymbolicLink() || !existingBak.isFile())) {
      throw new BackupRestoreError("UNSAFE_ARTIFACT", `config.json.bak at ${liveConfigBakPath} is unsafe.`);
    }
    const cfgBytes = await readFile(stagedConfigPath);
    testHooks?.injectIoError?.("config_bak_publish", liveConfigBakPath);
    await atomicWriteFile(liveConfigBakPath, cfgBytes);
    if (!(await verifyFileMatchesHash(liveConfigBakPath, journal.stagedConfigSha256, "config.json.bak"))) {
      throw new BackupRestoreError("INTEGRITY_FAILED", "Published config.json.bak hash mismatch.");
    }
    journal = { ...journal, state: "config_bak_published" };
    await writeRestoreJournal(dataDir, journal, testHooks);
  }

  // At config_bak_published: publish config.json
  if (journal.state === "config_bak_published") {
    const sourceCfgPath = (await verifyFileMatchesHash(
      stagedConfigPath,
      journal.stagedConfigSha256,
      "staged config",
    ))
      ? stagedConfigPath
      : (await verifyFileMatchesHash(liveConfigBakPath, journal.stagedConfigSha256, "config.json.bak"))
        ? liveConfigBakPath
        : null;
    if (!sourceCfgPath) {
      throw new BackupRestoreError(
        "INTEGRITY_FAILED",
        "Neither staged config nor config.json.bak matches stagedConfigSha256.",
      );
    }
    const existingCfg = lstatOrNull(liveConfigPath);
    if (existingCfg && (existingCfg.isSymbolicLink() || !existingCfg.isFile())) {
      throw new BackupRestoreError("UNSAFE_ARTIFACT", `config.json at ${liveConfigPath} is unsafe.`);
    }
    const cfgBytes = await readFile(sourceCfgPath);
    testHooks?.injectIoError?.("config_publish", liveConfigPath);
    await atomicWriteFile(liveConfigPath, cfgBytes);
    if (!(await verifyFileMatchesHash(liveConfigPath, journal.stagedConfigSha256, "config.json"))) {
      throw new BackupRestoreError("INTEGRITY_FAILED", "Published config.json hash mismatch.");
    }
    journal = { ...journal, state: "config_published" };
    await writeRestoreJournal(dataDir, journal, testHooks);
  }

  // At config_published: verify everything immutably BEFORE any mutable live reopen!
  if (journal.state === "config_published") {
    assertNoSqliteSidecars(liveDbPath);
    if (!(await verifyFileMatchesHash(liveDbPath, journal.stagedDbSha256, "live DB"))) {
      throw new BackupRestoreError("INTEGRITY_FAILED", "Live gmcp.sqlite hash mismatch at commit verification.");
    }
    if (!(await verifyFileMatchesHash(liveConfigBakPath, journal.stagedConfigSha256, "config.json.bak"))) {
      throw new BackupRestoreError("INTEGRITY_FAILED", "Live config.json.bak hash mismatch at commit verification.");
    }
    if (!(await verifyFileMatchesHash(liveConfigPath, journal.stagedConfigSha256, "config.json"))) {
      throw new BackupRestoreError("INTEGRITY_FAILED", "Live config.json hash mismatch at commit verification.");
    }
    await loadBootstrapConfig(dataDir, {});
    await verifyDbFileImmutably(dataDir, liveDbPath, lock);

    journal = { ...journal, state: "committed" };
    await writeRestoreJournal(dataDir, journal, testHooks);
  }

  // At committed: re-verify immutable hashes, then remove restore.journal & staging BEFORE mutable reopen!
  if (journal.state === "committed") {
    assertNoSqliteSidecars(liveDbPath);
    if (!(await verifyFileMatchesHash(liveDbPath, journal.stagedDbSha256, "committed DB"))) {
      throw new BackupRestoreError("INTEGRITY_FAILED", "Committed gmcp.sqlite hash mismatch.");
    }
    if (!(await verifyFileMatchesHash(liveConfigBakPath, journal.stagedConfigSha256, "committed config.json.bak"))) {
      throw new BackupRestoreError("INTEGRITY_FAILED", "Committed config.json.bak hash mismatch.");
    }
    if (!(await verifyFileMatchesHash(liveConfigPath, journal.stagedConfigSha256, "committed config.json"))) {
      throw new BackupRestoreError("INTEGRITY_FAILED", "Committed config.json hash mismatch.");
    }
    await removeFileSafe(path.join(dataDir, RESTORE_JOURNAL_FILENAME));
    await removeDirSafe(journal.stagingDir);
  }

  return {
    restoreId: journal.restoreId,
    sourceGenerationId: journal.sourceGenerationId,
    revokeTokens: journal.revokeTokens,
    revokedTokenCount: journal.revokedTokenCount,
    safetyBackupGenerationId: journal.safetyBackupGenerationId,
    safetyBackupSkippedReason: journal.safetyBackupSkippedReason,
    quarantineDir: journal.quarantineDir,
    outcome: "committed",
  };
}

export async function recoverRestoreJournal(options: {
  dataDir: string;
  lock: DataDirLock;
  testHooks?: MaintenanceTestHooks;
}): Promise<RestoreResult> {
  const { dataDir, lock, testHooks } = options;
  // Safeguard #1: reset.journal takes precedence over restore.journal
  assertNoBlockingJournals(dataDir, "restore journal recovery", [RESET_JOURNAL_FILENAME]);

  const journalPath = path.join(dataDir, RESTORE_JOURNAL_FILENAME);
  assertRegularFileNoSymlink(journalPath, "restore.journal", canonicalizePath(dataDir));
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(journalPath, "utf8"));
  } catch (err) {
    throw new BackupRestoreError(
      "JOURNAL_INVALID",
      `restore.journal is corrupt or unreadable JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const res = restoreJournalSchema.safeParse(parsed);
  if (!res.success) {
    throw new BackupRestoreError(
      "JOURNAL_INVALID",
      `restore.journal failed schema validation: ${res.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  return driveRestoreJournalFromState(dataDir, res.data, lock, testHooks);
}

export async function executeRestore(options: {
  dataDir: string;
  lock: DataDirLock;
  generationId: string;
  revokeTokens: boolean;
  liveDb: GmcpDatabase | null;
  onCloseLiveDb?: () => void;
  testHooks?: MaintenanceTestHooks;
}): Promise<RestoreResult> {
  const { dataDir, lock, generationId, revokeTokens, testHooks } = options;

  // Safeguard #2: refuse if ANY unresolved journal exists
  assertNoBlockingJournals(dataDir, "backup restore", [
    RESET_JOURNAL_FILENAME,
    RESTORE_JOURNAL_FILENAME,
    MIGRATION_JOURNAL_FILENAME,
  ]);

  // 1. Immutably verify source backup generation (never modifies source backup dir)
  await verifyBackupGeneration(dataDir, generationId, lock);

  const restoreId = Bun.randomUUIDv7();
  const stagingDir = deriveRestoreStagingDir(dataDir, restoreId);
  const quarantineDir = deriveRestoreQuarantineDir(dataDir, restoreId);
  assertDirChainNoSymlink(path.join(dataDir, QUARANTINE_DIRNAME), dataDir, "Quarantine root directory");
  assertNoArtifactOrSymlink(stagingDir, "Restore staging directory");
  assertNoArtifactOrSymlink(quarantineDir, "Restore quarantine directory");

  const sourceGenDir = path.join(dataDir, BACKUPS_DIRNAME, generationId);
  const stagedDbPath = path.join(stagingDir, GMCP_DB_FILENAME);
  const stagedConfigPath = path.join(stagingDir, "config.json");

  await mkdir(stagingDir, { recursive: true });
  let journalWritten = false;
  try {
    testHooks?.injectIoError?.("restore_stage_copy", stagedDbPath);
    await copyFile(path.join(sourceGenDir, GMCP_DB_FILENAME), stagedDbPath);
    await copyFile(path.join(sourceGenDir, "config.json"), stagedConfigPath);

    let revokedTokenCount = 0;
    if (revokeTokens) {
      const stagedDb = GmcpDatabase.open({
        dataDir,
        dbPath: stagedDbPath,
        mode: "existing",
        lock,
        registerMemoryPressure: false,
      });
      try {
        const tokenStore = new SqliteTokenStore(stagedDb);
        // Call async revokeAllMcpTokens() directly (never nested inside .immediate())
        revokedTokenCount = await tokenStore.revokeAllMcpTokens();
        const ckpt = stagedDb.checkpoint("TRUNCATE");
        if (ckpt.busy !== 0 || ckpt.log !== ckpt.checkpointed) {
          throw new BackupRestoreError(
            "INTEGRITY_FAILED",
            `Staged TRUNCATE checkpoint incomplete (busy=${ckpt.busy}, log=${ckpt.log}, checkpointed=${ckpt.checkpointed}).`,
          );
        }
      } finally {
        stagedDb.close();
      }
    }

    // After stagedDb.close(): assert zero sidecars, scratch-verify, and hash
    assertNoSqliteSidecars(stagedDbPath);
    await verifyDbFileImmutably(dataDir, stagedDbPath, lock);
    const { sha256: stagedDbSha256 } = await streamFileSha256(stagedDbPath);
    const { sha256: stagedConfigSha256 } = await streamFileSha256(stagedConfigPath);

    let journal: RestoreJournal = {
      version: 1,
      operation: "restore",
      restoreId,
      state: "candidate_verified",
      sourceGenerationId: generationId,
      revokeTokens,
      revokedTokenCount,
      stagingDir,
      quarantineDir,
      safetyBackupGenerationId: null,
      safetyBackupSkippedReason: null,
      stagedDbSha256,
      stagedConfigSha256,
      originalHashes: null,
    };
    await writeRestoreJournal(dataDir, journal, testHooks);
    journalWritten = true;

    // 2. Take verified pre-restore safety backup BEFORE closing healthy live DB
    let safetyBackupGenerationId: string | null = null;
    let safetyBackupSkippedReason: string | null = null;
    if (options.liveDb && !options.liveDb.isClosed) {
      try {
        const safety = await createVerifiedBackup({
          dataDir,
          db: options.liveDb,
          lock,
          reason: "pre-restore",
          ...(testHooks ? { testHooks } : {}),
        });
        safetyBackupGenerationId = safety.manifest.generationId;
      } catch (err) {
        if (err instanceof BackupRestoreError && err.code === "CONFIG_INVALID") {
          safetyBackupGenerationId = null;
          safetyBackupSkippedReason = "corrupt_bootstrap_config";
        } else {
          throw err;
        }
      }
      options.liveDb.close();
      options.onCloseLiveDb?.();
    }

    journal = {
      ...journal,
      state: "safety_backup_created",
      safetyBackupGenerationId,
      safetyBackupSkippedReason,
    };
    await writeRestoreJournal(dataDir, journal, testHooks);

    // 3. After db.close() and BEFORE moving any file: record originalHashes & journal quarantining_originals
    const originalHashes = await snapshotOriginalHashes(dataDir);
    journal = {
      ...journal,
      state: "quarantining_originals",
      originalHashes,
    };
    await writeRestoreJournal(dataDir, journal, testHooks);

    // 4. Drive remaining states deterministically
    return await driveRestoreJournalFromState(dataDir, journal, lock, testHooks);
  } catch (err) {
    if (!journalWritten) {
      try {
        await removeDirSafe(stagingDir);
      } catch {
        // Best-effort cleanup before journal existed
      }
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Crash-Safe Factory Reset Engine (`data/reset.journal`)
// ---------------------------------------------------------------------------

function deriveResetStagingDir(dataDir: string, resetId: string): string {
  return path.join(dataDir, `${RESET_STAGING_PREFIX}${resetId}`);
}

function deriveResetQuarantineDir(dataDir: string, resetId: string): string {
  return path.join(dataDir, QUARANTINE_DIRNAME, `factory-reset-${resetId}`);
}

async function writeResetJournal(
  dataDir: string,
  journal: ResetJournal,
  testHooks?: MaintenanceTestHooks,
): Promise<void> {
  const validated = resetJournalSchema.parse(journal);
  await testHooks?.onBeforeJournalState?.(validated.state, validated);
  const journalPath = path.join(dataDir, RESET_JOURNAL_FILENAME);
  const existing = lstatOrNull(journalPath);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new BackupRestoreError("UNSAFE_ARTIFACT", `reset.journal at ${journalPath} is not a regular file.`);
  }
  testHooks?.injectIoError?.("reset_journal_write", journalPath);
  await atomicWriteFile(journalPath, `${JSON.stringify(validated, null, 2)}\n`);
  await testHooks?.onAfterJournalState?.(validated.state, validated);
}

async function snapshotResetArtifacts(dataDir: string): Promise<ResetArtifactEntry[]> {
  const canonicalDataDir = canonicalizePath(dataDir);
  const inspection = inspectDataDirArtifacts(dataDir);
  const isWin = process.platform === "win32";
  const entries: ResetArtifactEntry[] = [];
  const seen = new Set<string>();

  for (const name of inspection.foundArtifacts) {
    const lower = isWin ? name.toLowerCase() : name;
    if (lower === RESET_JOURNAL_FILENAME) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);

    const full = path.join(dataDir, name);
    const st = lstatOrNull(full);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      throw new BackupRestoreError(
        "UNSAFE_ARTIFACT",
        `Refusing factory reset because artifact "${name}" is a symlink/junction.`,
        { artifact: name },
      );
    }
    if (!isPathInsideCanonicalDir(full, canonicalDataDir)) {
      throw new BackupRestoreError("UNSAFE_ARTIFACT", `Artifact "${name}" resolves outside dataDir.`);
    }
    if (st.isDirectory()) {
      entries.push({ name, kind: "dir" });
    } else if (st.isFile()) {
      const { sha256 } = await streamFileSha256(full);
      entries.push({ name, kind: "file", sha256 });
    } else {
      throw new BackupRestoreError("UNSAFE_ARTIFACT", `Unsupported artifact type for "${name}".`);
    }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return entries;
}

function resolveSafeResetArtifactPaths(
  dataDir: string,
  quarantineDir: string,
  artifactName: string,
): { livePath: string; qPath: string } {
  if (
    !SAFE_ARTIFACT_NAME_RE.test(artifactName) ||
    isReservedResetArtifactName(artifactName) ||
    path.basename(artifactName) !== artifactName
  ) {
    throw new BackupRestoreError(
      "JOURNAL_INVALID",
      `Unsafe reset artifact name "${artifactName}" in reset.journal.`,
      { artifact: artifactName },
    );
  }
  const canonicalDataDir = canonicalizePath(dataDir);
  const canonicalQuarantineDir = canonicalizePath(quarantineDir);
  const livePath = path.join(dataDir, artifactName);
  const qPath = path.join(quarantineDir, artifactName);
  if (!isPathInsideCanonicalDir(livePath, canonicalDataDir)) {
    throw new BackupRestoreError(
      "JOURNAL_INVALID",
      `Reset artifact "${artifactName}" resolves outside dataDir.`,
      { artifact: artifactName },
    );
  }
  if (!isPathInsideCanonicalDir(qPath, canonicalQuarantineDir)) {
    throw new BackupRestoreError(
      "JOURNAL_INVALID",
      `Reset quarantine target for "${artifactName}" resolves outside quarantineDir.`,
      { artifact: artifactName },
    );
  }
  return { livePath, qPath };
}

function assertUniqueResetArtifacts(artifacts: ResetArtifactEntry[]): void {
  const isWin = process.platform === "win32";
  const seen = new Set<string>();
  for (const entry of artifacts) {
    const key = isWin ? entry.name.toLowerCase() : entry.name;
    if (seen.has(key)) {
      throw new BackupRestoreError(
        "JOURNAL_INVALID",
        `Duplicate reset artifact entry "${entry.name}" in reset.journal.`,
      );
    }
    seen.add(key);
  }
}

async function executeResetRollback(
  dataDir: string,
  journal: ResetJournal,
  testHooks?: MaintenanceTestHooks,
): Promise<FactoryResetResult> {
  if (!journal.artifactsToQuarantine) {
    throw new BackupRestoreError("JOURNAL_INVALID", "Cannot roll back factory reset without artifactsToQuarantine.");
  }
  const artifactsToQuarantine = journal.artifactsToQuarantine;
  assertUniqueResetArtifacts(artifactsToQuarantine);
  for (const entry of artifactsToQuarantine) {
    resolveSafeResetArtifactPaths(dataDir, journal.quarantineDir, entry.name);
  }
  let current = journal;
  if (current.state !== "reset_rolling_back") {
    current = { ...current, state: "reset_rolling_back" };
    await writeResetJournal(dataDir, current, testHooks);
  }

  for (const entry of artifactsToQuarantine) {
    const { livePath, qPath } = resolveSafeResetArtifactPaths(dataDir, current.quarantineDir, entry.name);
    const liveStat = lstatOrNull(livePath);
    const qStat = lstatOrNull(qPath);
    if (liveStat?.isSymbolicLink() || qStat?.isSymbolicLink()) {
      throw new BackupRestoreError(
        "UNSAFE_ARTIFACT",
        `Symlink/junction detected for "${entry.name}" during reset rollback.`,
      );
    }

    if (liveStat !== null && qStat !== null) {
      throw new BackupRestoreError(
        "INTEGRITY_FAILED",
        `Ambiguous reset rollback: "${entry.name}" exists in both dataDir and quarantineDir.`,
      );
    }
    if (liveStat === null && qStat === null) {
      throw new BackupRestoreError(
        "INTEGRITY_FAILED",
        `Reset rollback halted: "${entry.name}" missing from both dataDir and quarantineDir.`,
      );
    }

    if (qStat !== null) {
      if (entry.kind === "file") {
        if (!entry.sha256 || !(await verifyFileMatchesHash(qPath, entry.sha256, `Quarantined ${entry.name}`))) {
          throw new BackupRestoreError("INTEGRITY_FAILED", `Quarantined "${entry.name}" hash mismatch during rollback.`);
        }
      } else if (qStat.isSymbolicLink() || !qStat.isDirectory()) {
        throw new BackupRestoreError("UNSAFE_ARTIFACT", `Quarantined "${entry.name}" is not a directory.`);
      }
      await moveWithRetry(qPath, livePath, testHooks, "reset_rollback_move");
      await testHooks?.onAfterRollbackFileMove?.(entry.name);
    }

    if (entry.kind === "file") {
      if (!entry.sha256 || !(await verifyFileMatchesHash(livePath, entry.sha256, `Restored ${entry.name}`))) {
        throw new BackupRestoreError("INTEGRITY_FAILED", `Restored "${entry.name}" hash mismatch after rollback.`);
      }
    } else {
      assertDirectoryNoSymlink(livePath, `Restored ${entry.name}`, canonicalizePath(dataDir));
    }
  }

  await removeDirSafe(current.stagingDir);
  await removeFileSafe(path.join(dataDir, RESET_JOURNAL_FILENAME));

  return {
    resetId: current.resetId,
    quarantineDir: current.quarantineDir,
    quarantinedArtifacts: artifactsToQuarantine.map((a) => a.name),
    outcome: "rolled_back",
  };
}

async function driveResetJournalFromState(
  dataDir: string,
  initialJournal: ResetJournal,
  lock: DataDirLock,
  testHooks?: MaintenanceTestHooks,
): Promise<FactoryResetResult> {
  const expectedStaging = deriveResetStagingDir(dataDir, initialJournal.resetId);
  const expectedQuarantine = deriveResetQuarantineDir(dataDir, initialJournal.resetId);
  assertDerivedPathsMatch(
    dataDir,
    expectedStaging,
    initialJournal.stagingDir,
    expectedQuarantine,
    initialJournal.quarantineDir,
  );

  let journal = initialJournal;
  const stagedDbPath = path.join(journal.stagingDir, GMCP_DB_FILENAME);
  const stagedConfigPath = path.join(journal.stagingDir, "config.json");
  const liveDbPath = path.join(dataDir, GMCP_DB_FILENAME);
  const liveConfigBakPath = path.join(dataDir, "config.json.bak");
  const liveConfigPath = path.join(dataDir, "config.json");

  if (journal.state === "reset_rolling_back") {
    return executeResetRollback(dataDir, journal, testHooks);
  }

  if (journal.state === "reset_staged") {
    await removeDirSafe(journal.stagingDir);
    await removeFileSafe(path.join(dataDir, RESET_JOURNAL_FILENAME));
    return {
      resetId: journal.resetId,
      quarantineDir: journal.quarantineDir,
      quarantinedArtifacts: [],
      outcome: "rolled_back",
    };
  }

  if (journal.state === "reset_quarantining") {
    if (!journal.artifactsToQuarantine) {
      throw new BackupRestoreError("JOURNAL_INVALID", "Missing artifactsToQuarantine at reset_quarantining.");
    }
    assertUniqueResetArtifacts(journal.artifactsToQuarantine);
    for (const entry of journal.artifactsToQuarantine) {
      resolveSafeResetArtifactPaths(dataDir, journal.quarantineDir, entry.name);
    }
    const stagingValid =
      (await verifyFileMatchesHash(stagedDbPath, journal.stagedDbSha256, "staged fresh DB")) &&
      (await verifyFileMatchesHash(stagedConfigPath, journal.stagedConfigSha256, "staged fresh config"));

    if (!stagingValid) {
      return executeResetRollback(dataDir, journal, testHooks);
    }

    await mkdir(journal.quarantineDir, { recursive: true });
    for (const entry of journal.artifactsToQuarantine) {
      const { livePath, qPath } = resolveSafeResetArtifactPaths(dataDir, journal.quarantineDir, entry.name);
      const liveStat = lstatOrNull(livePath);
      const qStat = lstatOrNull(qPath);
      if (liveStat?.isSymbolicLink() || qStat?.isSymbolicLink()) {
        throw new BackupRestoreError(
          "UNSAFE_ARTIFACT",
          `Symlink/junction detected for "${entry.name}" during factory reset quarantine.`,
        );
      }

      if (liveStat !== null && qStat !== null) {
        throw new BackupRestoreError(
          "INTEGRITY_FAILED",
          `Artifact "${entry.name}" exists in both dataDir and quarantineDir during reset.`,
        );
      }
      if (liveStat === null && qStat === null) {
        throw new BackupRestoreError(
          "INTEGRITY_FAILED",
          `Artifact "${entry.name}" missing from both dataDir and quarantineDir during reset.`,
        );
      }
      if (liveStat !== null) {
        if (entry.kind === "file") {
          if (!entry.sha256 || !(await verifyFileMatchesHash(livePath, entry.sha256, `Live ${entry.name}`))) {
            throw new BackupRestoreError("INTEGRITY_FAILED", `Artifact "${entry.name}" hash mismatch before quarantine.`);
          }
        } else if (liveStat.isSymbolicLink() || !liveStat.isDirectory()) {
          throw new BackupRestoreError("UNSAFE_ARTIFACT", `Artifact "${entry.name}" is not a real directory.`);
        }
        await moveWithRetry(livePath, qPath, testHooks, "reset_quarantine_move");
        await testHooks?.onAfterQuarantineFileMove?.(entry.name);
      }
      if (entry.kind === "file") {
        if (!entry.sha256 || !(await verifyFileMatchesHash(qPath, entry.sha256, `Quarantined ${entry.name}`))) {
          throw new BackupRestoreError("INTEGRITY_FAILED", `Quarantined "${entry.name}" hash mismatch.`);
        }
      }
    }

    // Verify inspectDataDirArtifacts reports ONLY reset.journal (zero weakening of 34-A guards!)
    const postInspection = inspectDataDirArtifacts(dataDir);
    const isWin = process.platform === "win32";
    const remaining = postInspection.foundArtifacts.filter(
      (n) => (isWin ? n.toLowerCase() : n) !== RESET_JOURNAL_FILENAME,
    );
    if (remaining.length > 0) {
      throw new BackupRestoreError(
        "UNSAFE_ARTIFACT",
        `Factory reset quarantine incomplete; remaining installation artifacts: ${remaining.join(", ")}.`,
      );
    }

    journal = { ...journal, state: "reset_quarantined" };
    await writeResetJournal(dataDir, journal, testHooks);
  }

  if (journal.state === "reset_quarantined") {
    const liveDbAlreadyPublished =
      lstatOrNull(liveDbPath) !== null &&
      (await verifyFileMatchesHash(liveDbPath, journal.stagedDbSha256, "published fresh DB"));

    if (liveDbAlreadyPublished) {
      assertNoSqliteSidecars(liveDbPath);
      journal = { ...journal, state: "db_published" };
      await writeResetJournal(dataDir, journal, testHooks);
    } else {
      const stagingValid =
        (await verifyFileMatchesHash(stagedDbPath, journal.stagedDbSha256, "staged fresh DB")) &&
        (await verifyFileMatchesHash(stagedConfigPath, journal.stagedConfigSha256, "staged fresh config"));
      if (!stagingValid) {
        if (lstatOrNull(liveDbPath) === null) {
          return executeResetRollback(dataDir, journal, testHooks);
        }
        throw new BackupRestoreError("INTEGRITY_FAILED", "Neither staged nor live DB valid during reset.");
      }

      assertNoArtifactOrSymlink(liveDbPath, "Target fresh gmcp.sqlite");
      assertNoSqliteSidecars(liveDbPath);

      await moveWithRetry(stagedDbPath, liveDbPath, testHooks, "reset_db_publish");
      await testHooks?.onAfterDbRenameBeforeJournal?.();

      if (!(await verifyFileMatchesHash(liveDbPath, journal.stagedDbSha256, "published fresh DB"))) {
        throw new BackupRestoreError("INTEGRITY_FAILED", "Published fresh gmcp.sqlite hash mismatch.");
      }
      journal = { ...journal, state: "db_published" };
      await writeResetJournal(dataDir, journal, testHooks);
    }
  }

  if (journal.state === "db_published") {
    if (!(await verifyFileMatchesHash(stagedConfigPath, journal.stagedConfigSha256, "staged fresh config"))) {
      throw new BackupRestoreError("INTEGRITY_FAILED", "Staged fresh config.json missing or corrupted.");
    }
    const existingBak = lstatOrNull(liveConfigBakPath);
    if (existingBak && (existingBak.isSymbolicLink() || !existingBak.isFile())) {
      throw new BackupRestoreError("UNSAFE_ARTIFACT", `config.json.bak at ${liveConfigBakPath} is unsafe.`);
    }
    const cfgBytes = await readFile(stagedConfigPath);
    testHooks?.injectIoError?.("reset_config_bak_publish", liveConfigBakPath);
    await atomicWriteFile(liveConfigBakPath, cfgBytes);
    if (!(await verifyFileMatchesHash(liveConfigBakPath, journal.stagedConfigSha256, "config.json.bak"))) {
      throw new BackupRestoreError("INTEGRITY_FAILED", "Published fresh config.json.bak hash mismatch.");
    }
    journal = { ...journal, state: "config_bak_published" };
    await writeResetJournal(dataDir, journal, testHooks);
  }

  if (journal.state === "config_bak_published") {
    const sourceCfgPath = (await verifyFileMatchesHash(
      stagedConfigPath,
      journal.stagedConfigSha256,
      "staged fresh config",
    ))
      ? stagedConfigPath
      : (await verifyFileMatchesHash(liveConfigBakPath, journal.stagedConfigSha256, "config.json.bak"))
        ? liveConfigBakPath
        : null;
    if (!sourceCfgPath) {
      throw new BackupRestoreError("INTEGRITY_FAILED", "No valid source for fresh config.json.");
    }
    const existingCfg = lstatOrNull(liveConfigPath);
    if (existingCfg && (existingCfg.isSymbolicLink() || !existingCfg.isFile())) {
      throw new BackupRestoreError("UNSAFE_ARTIFACT", `config.json at ${liveConfigPath} is unsafe.`);
    }
    const cfgBytes = await readFile(sourceCfgPath);
    testHooks?.injectIoError?.("reset_config_publish", liveConfigPath);
    await atomicWriteFile(liveConfigPath, cfgBytes);
    if (!(await verifyFileMatchesHash(liveConfigPath, journal.stagedConfigSha256, "config.json"))) {
      throw new BackupRestoreError("INTEGRITY_FAILED", "Published fresh config.json hash mismatch.");
    }
    journal = { ...journal, state: "config_published" };
    await writeResetJournal(dataDir, journal, testHooks);
  }

  if (journal.state === "config_published") {
    assertNoSqliteSidecars(liveDbPath);
    if (!(await verifyFileMatchesHash(liveDbPath, journal.stagedDbSha256, "fresh live DB"))) {
      throw new BackupRestoreError("INTEGRITY_FAILED", "Fresh gmcp.sqlite hash mismatch at commit.");
    }
    if (!(await verifyFileMatchesHash(liveConfigBakPath, journal.stagedConfigSha256, "fresh config.json.bak"))) {
      throw new BackupRestoreError("INTEGRITY_FAILED", "Fresh config.json.bak hash mismatch at commit.");
    }
    if (!(await verifyFileMatchesHash(liveConfigPath, journal.stagedConfigSha256, "fresh config.json"))) {
      throw new BackupRestoreError("INTEGRITY_FAILED", "Fresh config.json hash mismatch at commit.");
    }
    await loadBootstrapConfig(dataDir, {});
    await verifyDbFileImmutably(dataDir, liveDbPath, lock);

    journal = { ...journal, state: "committed" };
    await writeResetJournal(dataDir, journal, testHooks);
  }

  if (journal.state === "committed") {
    assertNoSqliteSidecars(liveDbPath);
    if (!(await verifyFileMatchesHash(liveDbPath, journal.stagedDbSha256, "committed fresh DB"))) {
      throw new BackupRestoreError("INTEGRITY_FAILED", "Committed fresh gmcp.sqlite hash mismatch.");
    }
    if (!(await verifyFileMatchesHash(liveConfigBakPath, journal.stagedConfigSha256, "committed fresh config.json.bak"))) {
      throw new BackupRestoreError("INTEGRITY_FAILED", "Committed fresh config.json.bak hash mismatch.");
    }
    if (!(await verifyFileMatchesHash(liveConfigPath, journal.stagedConfigSha256, "committed fresh config.json"))) {
      throw new BackupRestoreError("INTEGRITY_FAILED", "Committed fresh config.json hash mismatch.");
    }
    await removeFileSafe(path.join(dataDir, RESET_JOURNAL_FILENAME));
    await removeDirSafe(journal.stagingDir);
  }

  return {
    resetId: journal.resetId,
    quarantineDir: journal.quarantineDir,
    quarantinedArtifacts: (journal.artifactsToQuarantine ?? []).map((a) => a.name),
    outcome: "committed",
  };
}

export async function recoverResetJournal(options: {
  dataDir: string;
  lock: DataDirLock;
  testHooks?: MaintenanceTestHooks;
}): Promise<FactoryResetResult> {
  const { dataDir, lock, testHooks } = options;
  const journalPath = path.join(dataDir, RESET_JOURNAL_FILENAME);
  assertRegularFileNoSymlink(journalPath, "reset.journal", canonicalizePath(dataDir));
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(journalPath, "utf8"));
  } catch (err) {
    throw new BackupRestoreError(
      "JOURNAL_INVALID",
      `reset.journal is corrupt or unreadable JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const res = resetJournalSchema.safeParse(parsed);
  if (!res.success) {
    throw new BackupRestoreError(
      "JOURNAL_INVALID",
      `reset.journal failed schema validation: ${res.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  return driveResetJournalFromState(dataDir, res.data, lock, testHooks);
}

export async function executeFactoryReset(options: {
  dataDir: string;
  lock: DataDirLock;
  liveDb: GmcpDatabase | null;
  onCloseLiveDb?: () => void;
  freshConfig?: BootstrapConfig;
  testHooks?: MaintenanceTestHooks;
}): Promise<FactoryResetResult> {
  const { dataDir, lock, testHooks } = options;
  // Refuse only if another unresolved reset.journal already exists;
  // preserve any pre-existing unresolved restore.journal / migration.journal untouched into quarantine!
  assertNoBlockingJournals(dataDir, "factory reset", [RESET_JOURNAL_FILENAME]);

  const resetId = Bun.randomUUIDv7();
  const stagingDir = deriveResetStagingDir(dataDir, resetId);
  const quarantineDir = deriveResetQuarantineDir(dataDir, resetId);
  assertDirChainNoSymlink(path.join(dataDir, QUARANTINE_DIRNAME), dataDir, "Quarantine root directory");
  assertNoArtifactOrSymlink(stagingDir, "Reset staging directory");
  assertNoArtifactOrSymlink(quarantineDir, "Reset quarantine directory");

  const stagedDbPath = path.join(stagingDir, GMCP_DB_FILENAME);
  const stagedConfigPath = path.join(stagingDir, "config.json");
  const freshCfg = bootstrapConfigSchema.parse(options.freshConfig ?? DEFAULT_BOOTSTRAP_CONFIG);

  await mkdir(stagingDir, { recursive: true });
  let journalWritten = false;
  try {
    const freshDb = GmcpDatabase.open({
      dataDir,
      dbPath: stagedDbPath,
      mode: "create_staging",
      lock,
      registerMemoryPressure: false,
    });
    try {
      const ckpt = freshDb.checkpoint("TRUNCATE");
      if (ckpt.busy !== 0 || ckpt.log !== ckpt.checkpointed) {
        throw new BackupRestoreError("INTEGRITY_FAILED", "Fresh staged DB TRUNCATE checkpoint incomplete.");
      }
    } finally {
      freshDb.close();
    }

    assertNoSqliteSidecars(stagedDbPath);
    await verifyDbFileImmutably(dataDir, stagedDbPath, lock);
    await atomicWriteFile(stagedConfigPath, `${JSON.stringify(freshCfg, null, 2)}\n`);

    const { sha256: stagedDbSha256 } = await streamFileSha256(stagedDbPath);
    const { sha256: stagedConfigSha256 } = await streamFileSha256(stagedConfigPath);

    let journal: ResetJournal = {
      version: 1,
      operation: "factory_reset",
      resetId,
      state: "reset_staged",
      stagingDir,
      quarantineDir,
      stagedDbSha256,
      stagedConfigSha256,
      artifactsToQuarantine: null,
    };
    await writeResetJournal(dataDir, journal, testHooks);
    journalWritten = true;

    // Close live DB handle while keeping DataDirLock held
    if (options.liveDb && !options.liveDb.isClosed) {
      options.liveDb.close();
      options.onCloseLiveDb?.();
    }

    // Record exact artifacts + regular-file hashes BEFORE moving anything
    const artifactsToQuarantine = await snapshotResetArtifacts(dataDir);
    journal = {
      ...journal,
      state: "reset_quarantining",
      artifactsToQuarantine,
    };
    await writeResetJournal(dataDir, journal, testHooks);

    return await driveResetJournalFromState(dataDir, journal, lock, testHooks);
  } catch (err) {
    if (!journalWritten) {
      try {
        await removeDirSafe(stagingDir);
      } catch {
        // Best-effort cleanup
      }
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Config-Only Recovery (`config.json.bak` -> `config.json`)
// ---------------------------------------------------------------------------

export async function executeConfigBackupRecovery(options: {
  dataDir: string;
  lock: DataDirLock;
  testHooks?: MaintenanceTestHooks;
}): Promise<ConfigRecoveryResult> {
  const { dataDir, testHooks } = options;
  // Safeguard #2: refuse config-only recovery if ANY unresolved journal exists
  assertNoBlockingJournals(dataDir, "config-only recovery", [
    RESET_JOURNAL_FILENAME,
    RESTORE_JOURNAL_FILENAME,
    MIGRATION_JOURNAL_FILENAME,
  ]);

  const canonicalDataDir = canonicalizePath(dataDir);
  const primaryPath = path.join(dataDir, "config.json");
  const backupPath = path.join(dataDir, "config.json.bak");

  assertRegularFileNoSymlink(backupPath, "config.json.bak", canonicalDataDir);
  const bakRaw = await readFile(backupPath);
  const validatedConfig = parseValidatedBootstrapConfig(new TextDecoder().decode(bakRaw), "config.json.bak");
  const { sha256: bakSha256 } = await streamFileSha256(backupPath);

  let quarantineDir: string | null = null;
  const primaryStat = lstatOrNull(primaryPath);
  if (primaryStat !== null) {
    if (primaryStat.isSymbolicLink() || !primaryStat.isFile()) {
      throw new BackupRestoreError("UNSAFE_ARTIFACT", `Primary config.json at ${primaryPath} is not a regular file.`);
    }
    quarantineDir = path.join(dataDir, QUARANTINE_DIRNAME, `config-recovery-${Bun.randomUUIDv7()}`);
    assertDirChainNoSymlink(quarantineDir, dataDir, "Config recovery quarantine directory");
    await mkdir(quarantineDir, { recursive: true });
    await copyFile(primaryPath, path.join(quarantineDir, "config.json"));
  }

  testHooks?.injectIoError?.("config_recovery_write", primaryPath);
  await atomicWriteFile(primaryPath, bakRaw);

  const { sha256: newPrimarySha256 } = await streamFileSha256(primaryPath);
  if (newPrimarySha256 !== bakSha256) {
    throw new BackupRestoreError("INTEGRITY_FAILED", "Republished config.json hash mismatch against config.json.bak.");
  }
  await loadBootstrapConfig(dataDir, {});

  return {
    quarantineDir,
    configSha256: newPrimarySha256,
    config: validatedConfig,
  };
}

/**
 * Recovers pending Package 34-D journals with strict precedence:
 * 1. `reset.journal`
 * 2. `restore.journal`
 * 3. Reports `migration.journal` (does not run 34-C migration automatically)
 */
export async function recoverPendingMaintenanceJournals(options: {
  dataDir: string;
  lock: DataDirLock;
  testHooks?: MaintenanceTestHooks;
}): Promise<
  | { kind: "reset"; result: FactoryResetResult }
  | { kind: "restore"; result: RestoreResult }
  | { kind: "migration_pending" }
  | { kind: "none" }
> {
  const status = await inspectStartupJournals(options.dataDir);
  if (status.precedenceAction === "recover_reset") {
    const result = await recoverResetJournal(options);
    return { kind: "reset", result };
  }
  if (status.precedenceAction === "recover_restore") {
    const result = await recoverRestoreJournal(options);
    return { kind: "restore", result };
  }
  if (status.precedenceAction === "recover_migration") {
    return { kind: "migration_pending" };
  }
  return { kind: "none" };
}

// ---------------------------------------------------------------------------
// Single MaintenanceController
// ---------------------------------------------------------------------------

export interface MaintenanceControllerOptions {
  dataDir: string;
  lock?: DataDirLock;
  db?: GmcpDatabase | null;
  watchdog?: TunnelWatchdog;
  stopTunnel?: () => Promise<void>;
  invalidateSessions?: () => Promise<void> | void;
  onDatabaseReopened?: (db: GmcpDatabase) => Promise<void> | void;
  drainTimeoutMs?: number;
  dailyIntervalMs?: number;
  dailyRetentionCount?: number;
  now?: () => number;
}

export class MaintenanceController {
  readonly dataDir: string;
  private readonly lock: DataDirLock;
  private readonly ownsLock: boolean;
  private db: GmcpDatabase | null;
  private watchdog: TunnelWatchdog | undefined;
  private readonly stopTunnel: (() => Promise<void>) | undefined;
  private readonly invalidateSessions: (() => Promise<void> | void) | undefined;
  private readonly onDatabaseReopened: ((db: GmcpDatabase) => Promise<void> | void) | undefined;
  private readonly drainTimeoutMs: number;
  private readonly dailyIntervalMs: number;
  private readonly dailyRetentionCount: number;
  private readonly now: () => number;

  private state: MaintenanceState = "idle";
  private mutexTail: Promise<void> = Promise.resolve();
  private activeMaintenanceOps = 0;
  private activeDbOps = 0;
  private drainWaiters: Array<() => void> = [];
  private readonly sseClosers = new Set<() => void>();
  private dailyTimer: ReturnType<typeof setInterval> | null = null;
  private lastDailyBackupMs = 0;
  private lastVacuumDurationMs: number | null = null;
  private closed = false;

  constructor(options: MaintenanceControllerOptions) {
    this.dataDir = options.dataDir;
    if (options.lock) {
      this.lock = options.lock;
      this.ownsLock = false;
    } else {
      this.lock = acquireDataDirLock(options.dataDir);
      this.ownsLock = true;
    }
    this.db = options.db ?? null;
    this.watchdog = options.watchdog;
    this.stopTunnel = options.stopTunnel;
    this.invalidateSessions = options.invalidateSessions;
    this.onDatabaseReopened = options.onDatabaseReopened;
    this.drainTimeoutMs = Math.max(50, options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS);
    this.dailyIntervalMs = Math.max(1_000, options.dailyIntervalMs ?? DEFAULT_DAILY_INTERVAL_MS);
    this.dailyRetentionCount = Math.max(1, options.dailyRetentionCount ?? DEFAULT_DAILY_RETENTION_COUNT);
    this.now = options.now ?? (() => Date.now());
  }

  getLock(): DataDirLock {
    return this.lock;
  }

  attachWatchdog(watchdog: TunnelWatchdog): void {
    this.watchdog = watchdog;
  }

  /**
   * Immediately halts new DB-gated intake, stops background backup scheduling,
   * and terminates passive SSE streams at the start of graceful shutdown.
   */
  beginShutdownDrain(): void {
    if (this.closed) return;
    this.state = "maintenance_draining";
    this.stopDailyBackupScheduler();
    this.terminatePassiveSseStreams();
  }

  getDatabase(): GmcpDatabase | null {
    return this.db;
  }

  getState(): MaintenanceState {
    return this.state;
  }

  getActiveDbOps(): number {
    return this.activeDbOps;
  }

  isMaintenanceBusy(): boolean {
    return this.activeMaintenanceOps > 0;
  }

  setRecoveryMode(): void {
    this.state = "recovery";
  }

  getMaintenanceStatus(): {
    state: MaintenanceState;
    activeDbOps: number;
    sseStreamCount: number;
    lastDailyBackupMs: number;
    lastVacuumDurationMs: number | null;
    hasUnresolvedJournals: boolean;
    dbOpen: boolean;
  } {
    return {
      state: this.state,
      activeDbOps: this.activeDbOps,
      sseStreamCount: this.sseClosers.size,
      lastDailyBackupMs: this.lastDailyBackupMs,
      lastVacuumDurationMs: this.lastVacuumDurationMs,
      hasUnresolvedJournals: this.hasUnresolvedJournals(),
      dbOpen: Boolean(this.db && !this.db.isClosed),
    };
  }

  private hasUnresolvedJournals(): boolean {
    return (
      lstatOrNull(path.join(this.dataDir, RESET_JOURNAL_FILENAME)) !== null ||
      lstatOrNull(path.join(this.dataDir, RESTORE_JOURNAL_FILENAME)) !== null ||
      lstatOrNull(path.join(this.dataDir, MIGRATION_JOURNAL_FILENAME)) !== null
    );
  }

  async openExistingDatabase(): Promise<GmcpDatabase> {
    return this.withMaintenanceMutex(async () => {
      assertNoBlockingJournals(this.dataDir, "opening live database", [
        RESET_JOURNAL_FILENAME,
        RESTORE_JOURNAL_FILENAME,
        MIGRATION_JOURNAL_FILENAME,
      ]);
      await cleanupOrphanVerifyScratchDirs(this.dataDir);
      await cleanupOrphanBackupStagingDirs(this.dataDir, this.lock);
      if (this.db && !this.db.isClosed) {
        return this.db;
      }
      this.state = "restoring";
      let opened: GmcpDatabase;
      try {
        upgradeLiveDatabaseV1ToV2IfNeeded(this.dataDir, this.lock);
        opened = GmcpDatabase.open({
          dataDir: this.dataDir,
          mode: "existing",
          lock: this.lock,
        });
      } catch (openErr) {
        this.db = null;
        this.state = "recovery";
        throw openErr;
      }
      try {
        await this.onDatabaseReopened?.(opened);
      } catch (reopenErr) {
        if (!opened.isClosed) {
          opened.close();
        }
        this.db = null;
        this.state = "recovery";
        throw reopenErr;
      }
      this.db = opened;
      this.state = "idle";
      return opened;
    });
  }

  /**
   * Registers a passive SSE stream close/abort callback so maintenance can
   * proactively terminate passive streams without stalling drain.
   */
  registerSseStream(closeFn: () => void): () => void {
    this.sseClosers.add(closeFn);
    return () => {
      this.sseClosers.delete(closeFn);
    };
  }

  private terminatePassiveSseStreams(): void {
    const closers = [...this.sseClosers];
    this.sseClosers.clear();
    for (const closeFn of closers) {
      try {
        closeFn();
      } catch {
        // Best-effort SSE close
      }
    }
  }

  private readonly dbOpLeaseContext = new AsyncLocalStorage<symbol>();
  private readonly activeLeaseTokens = new Set<symbol>();

  /**
   * Acquires an independent reference-counted database operation lease decoupled from
   * HTTP/SSE connection lifetime. Nested calls inside an already-leased async context
   * remain allowed during `maintenance_draining` while holding their own refcount until
   * `release()` is called.
   */
  acquireDbOpLease(opts?: { isMaintenanceRequest?: boolean }): {
    db: GmcpDatabase;
    token: symbol;
    release: () => void;
  } {
    const isMaintenance = opts?.isMaintenanceRequest === true;
    const storeToken = this.dbOpLeaseContext.getStore();
    const alreadyLeased = storeToken !== undefined && this.activeLeaseTokens.has(storeToken);
    if (
      !isMaintenance &&
      !alreadyLeased &&
      (this.state === "maintenance_draining" || this.state === "restoring" || this.state === "recovery")
    ) {
      throw new BackupRestoreError(
        "MAINTENANCE_ACTIVE",
        `Database operations are unavailable while maintenance state is "${this.state}".`,
      );
    }
    const db = this.db;
    if (!db || db.isClosed) {
      throw new BackupRestoreError("MAINTENANCE_ACTIVE", "Database handle is closed.");
    }
    const token = Symbol("db-op-lease");
    this.activeLeaseTokens.add(token);
    if (!isMaintenance) {
      this.activeDbOps += 1;
    }
    let released = false;
    return {
      db,
      token,
      release: () => {
        if (released) return;
        released = true;
        this.activeLeaseTokens.delete(token);
        if (!isMaintenance) {
          this.activeDbOps = Math.max(0, this.activeDbOps - 1);
          if (this.activeDbOps === 0 && this.drainWaiters.length > 0) {
            const waiters = this.drainWaiters;
            this.drainWaiters = [];
            for (const resolve of waiters) resolve();
          }
        }
      },
    };
  }

  /**
   * Runs a callback with its own independent DB operation lease and AsyncLocalStorage
   * context so maintenance cannot close SQLite until `fn` completes, even if an outer
   * HTTP/SSE request disconnects.
   */
  async runWithDbOpLease<T>(
    fn: (db: GmcpDatabase) => Promise<T> | T,
    opts?: { isMaintenanceRequest?: boolean },
  ): Promise<T> {
    const lease = this.acquireDbOpLease(opts);
    try {
      return await this.dbOpLeaseContext.run(lease.token, () => fn(lease.db));
    } finally {
      lease.release();
    }
  }

  /**
   * Gates all genuine database-dependent operations (reads & writes) during maintenance.
   * Pass `{ isMaintenanceRequest: true }` for the initiating maintenance request so it
   * is excluded from its own drain counter and cannot self-deadlock.
   * Re-entrant inside an active `runWithDbOpLease` / `runDbOperation` context.
   */
  async runDbOperation<T>(
    fn: (db: GmcpDatabase) => Promise<T> | T,
    opts?: { isMaintenanceRequest?: boolean },
  ): Promise<T> {
    const isMaintenance = opts?.isMaintenanceRequest === true;
    const storeToken = this.dbOpLeaseContext.getStore();
    if (!isMaintenance && storeToken !== undefined && this.activeLeaseTokens.has(storeToken)) {
      const db = this.db;
      if (!db || db.isClosed) {
        throw new BackupRestoreError("MAINTENANCE_ACTIVE", "Database handle is closed.");
      }
      return await fn(db);
    }
    return this.runWithDbOpLease(fn, opts);
  }

  private async withMaintenanceMutex<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mutexTail;
    let release!: () => void;
    this.mutexTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    this.activeMaintenanceOps += 1;
    try {
      return await fn();
    } finally {
      this.activeMaintenanceOps = Math.max(0, this.activeMaintenanceOps - 1);
      release();
    }
  }

  private async waitForDbOpsDrain(): Promise<boolean> {
    if (this.activeDbOps === 0) return true;
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.drainWaiters = this.drainWaiters.filter((w) => w !== onDrained);
        resolve(false);
      }, this.drainTimeoutMs);
      const onDrained = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      };
      this.drainWaiters.push(onDrained);
    });
  }

  private async enterExclusiveMaintenance(): Promise<{ prevState: MaintenanceState; watchdogWasRunning: boolean }> {
    const prevState = this.state;
    const watchdogWasRunning = this.watchdog ? !this.watchdog.isSuspended() : false;
    this.state = "maintenance_draining";

    try {
      // 1. Proactively terminate passive SSE streams so they never stall drain
      this.terminatePassiveSseStreams();

      // 2. Suspend TunnelWatchdog timers AND await any in-flight probeNow()
      if (this.watchdog) {
        await this.watchdog.suspend();
      }

      // 3. Stop tunnel if active
      if (this.stopTunnel) {
        await this.stopTunnel();
      }

      // 4. Drain genuine in-flight DB operations (initiating maintenance request excluded)
      const drained = await this.waitForDbOpsDrain();
      if (!drained) {
        throw new BackupRestoreError(
          "DRAIN_TIMEOUT",
          `Timed out after ${this.drainTimeoutMs}ms waiting for ${this.activeDbOps} active DB operations to drain.`,
        );
      }
    } catch (err) {
      this.state = prevState;
      if (this.watchdog && watchdogWasRunning) {
        this.watchdog.resume(true);
      }
      throw err;
    }

    this.state = "restoring";
    return { prevState, watchdogWasRunning };
  }

  async saveBootstrapConfig(next: BootstrapConfig): Promise<BootstrapConfig> {
    return this.withMaintenanceMutex(async () => {
      if (this.state === "recovery") {
        throw new BackupRestoreError(
          "MAINTENANCE_ACTIVE",
          "Cannot save bootstrap config while in Safe Recovery Mode.",
        );
      }
      assertNoBlockingJournals(this.dataDir, "bootstrap config save", [
        RESET_JOURNAL_FILENAME,
        RESTORE_JOURNAL_FILENAME,
        MIGRATION_JOURNAL_FILENAME,
      ]);
      const canonicalDataDir = canonicalizePath(this.dataDir);
      const primaryPath = path.join(this.dataDir, "config.json");
      const backupPath = path.join(this.dataDir, "config.json.bak");
      const primaryStat = lstatOrNull(primaryPath);
      if (primaryStat && (primaryStat.isSymbolicLink() || !primaryStat.isFile())) {
        throw new BackupRestoreError("UNSAFE_ARTIFACT", `config.json at ${primaryPath} is not a regular file.`);
      }
      const backupStat = lstatOrNull(backupPath);
      if (backupStat && (backupStat.isSymbolicLink() || !backupStat.isFile())) {
        throw new BackupRestoreError("UNSAFE_ARTIFACT", `config.json.bak at ${backupPath} is not a regular file.`);
      }
      if (primaryStat && !isPathInsideCanonicalDir(primaryPath, canonicalDataDir)) {
        throw new BackupRestoreError("UNSAFE_ARTIFACT", "config.json resolves outside dataDir.");
      }
      if (backupStat && !isPathInsideCanonicalDir(backupPath, canonicalDataDir)) {
        throw new BackupRestoreError("UNSAFE_ARTIFACT", "config.json.bak resolves outside dataDir.");
      }
      return rawSaveBootstrapConfig(this.dataDir, next);
    });
  }

  /**
   * Executes a mixed SQLite runtime settings + bootstrap config.json update atomically
   * under the maintenance mutex without holding activeDbOps (preventing AB-BA deadlock).
   * If bootstrap persistence fails after SQLite commit, invokes `rollbackRuntimeSettings`
   * before releasing the mutex so both stores stay consistent.
   */
  async updateSettingsAndBootstrap(options: {
    applyRuntimeSettings?: () => Promise<void> | void;
    rollbackRuntimeSettings?: () => Promise<void> | void;
    nextBootstrap: BootstrapConfig;
  }): Promise<BootstrapConfig> {
    return this.withMaintenanceMutex(async () => {
      if (this.state !== "idle") {
        throw new BackupRestoreError(
          "MAINTENANCE_ACTIVE",
          `Configuration updates are unavailable while maintenance state is "${this.state}".`,
        );
      }
      assertNoBlockingJournals(this.dataDir, "bootstrap config save", [
        RESET_JOURNAL_FILENAME,
        RESTORE_JOURNAL_FILENAME,
        MIGRATION_JOURNAL_FILENAME,
      ]);
      const canonicalDataDir = canonicalizePath(this.dataDir);
      const primaryPath = path.join(this.dataDir, "config.json");
      const backupPath = path.join(this.dataDir, "config.json.bak");
      const primaryStat = lstatOrNull(primaryPath);
      if (primaryStat && (primaryStat.isSymbolicLink() || !primaryStat.isFile())) {
        throw new BackupRestoreError("UNSAFE_ARTIFACT", `config.json at ${primaryPath} is not a regular file.`);
      }
      const backupStat = lstatOrNull(backupPath);
      if (backupStat && (backupStat.isSymbolicLink() || !backupStat.isFile())) {
        throw new BackupRestoreError("UNSAFE_ARTIFACT", `config.json.bak at ${backupPath} is not a regular file.`);
      }
      if (primaryStat && !isPathInsideCanonicalDir(primaryPath, canonicalDataDir)) {
        throw new BackupRestoreError("UNSAFE_ARTIFACT", "config.json resolves outside dataDir.");
      }
      if (backupStat && !isPathInsideCanonicalDir(backupPath, canonicalDataDir)) {
        throw new BackupRestoreError("UNSAFE_ARTIFACT", "config.json.bak resolves outside dataDir.");
      }

      const db = this.db;
      if (options.applyRuntimeSettings && (!db || db.isClosed)) {
        throw new BackupRestoreError("MAINTENANCE_ACTIVE", "Database handle is closed.");
      }

      let runtimeApplied = false;
      if (options.applyRuntimeSettings) {
        await options.applyRuntimeSettings();
        runtimeApplied = true;
      }

      try {
        return await rawSaveBootstrapConfig(this.dataDir, options.nextBootstrap);
      } catch (err) {
        if (runtimeApplied && options.rollbackRuntimeSettings) {
          try {
            await options.rollbackRuntimeSettings();
          } catch (rollbackErr) {
            console.warn("[gmcp] failed to roll back SQLite runtime settings after bootstrap save failure", rollbackErr);
          }
        }
        throw err;
      }
    });
  }

  private async executeCreateBackupLocked(
    reason: BackupReason,
    testHooks?: MaintenanceTestHooks,
  ): Promise<CreateBackupResult> {
    if (this.state === "recovery") {
      throw new BackupRestoreError(
        "MAINTENANCE_ACTIVE",
        "Cannot create backup while in Safe Recovery Mode.",
      );
    }
    assertNoBlockingJournals(this.dataDir, "creating backup", [
      RESET_JOURNAL_FILENAME,
      RESTORE_JOURNAL_FILENAME,
      MIGRATION_JOURNAL_FILENAME,
    ]);
    const db = this.db;
    if (!db || db.isClosed) {
      throw new BackupRestoreError("MAINTENANCE_ACTIVE", "Cannot create backup without an open database.");
    }
    const prevState = this.state;
    this.state = "backup_running";
    try {
      const result = await createVerifiedBackup({
        dataDir: this.dataDir,
        db,
        lock: this.lock,
        reason,
        dailyRetentionCount: this.dailyRetentionCount,
        nowMs: this.now(),
        ...(testHooks ? { testHooks } : {}),
      });
      if (reason === "daily") {
        this.lastDailyBackupMs = this.now();
      }
      return result;
    } finally {
      this.state = prevState;
    }
  }

  async createBackup(
    reason: BackupReason = "manual",
    testHooks?: MaintenanceTestHooks,
  ): Promise<CreateBackupResult> {
    return this.withMaintenanceMutex(async () => this.executeCreateBackupLocked(reason, testHooks));
  }

  async triggerIdleDailyBackupIfEligible(
    testHooks?: MaintenanceTestHooks,
  ): Promise<{ ran: boolean; skippedReason?: string; result?: CreateBackupResult }> {
    return this.withMaintenanceMutex(async () => {
      if (this.state !== "idle") {
        return { ran: false, skippedReason: `state:${this.state}` };
      }
      if (!this.db || this.db.isClosed) {
        return { ran: false, skippedReason: "db_closed" };
      }
      if (this.hasUnresolvedJournals()) {
        return { ran: false, skippedReason: "unresolved_journal" };
      }
      if (this.activeDbOps > 0) {
        return { ran: false, skippedReason: "active_db_ops" };
      }
      const nowMs = this.now();
      if (this.lastDailyBackupMs > 0 && nowMs - this.lastDailyBackupMs < this.dailyIntervalMs) {
        return { ran: false, skippedReason: "interval_not_elapsed" };
      }
      const result = await this.executeCreateBackupLocked("daily", testHooks);
      return { ran: true, result };
    });
  }

  startDailyBackupScheduler(pollIntervalMs = 60_000): void {
    if (this.dailyTimer) return;
    this.dailyTimer = setInterval(() => {
      void this.triggerIdleDailyBackupIfEligible().catch(() => {
        // Logged/handled by caller; never crash background scheduler
      });
    }, Math.max(100, pollIntervalMs));
    if (typeof this.dailyTimer.unref === "function") this.dailyTimer.unref();
  }

  stopDailyBackupScheduler(): void {
    if (this.dailyTimer) {
      clearInterval(this.dailyTimer);
      this.dailyTimer = null;
    }
  }

  async restoreFromBackup(options: {
    generationId: string;
    revokeTokens: boolean;
    reopenAfterCommit?: boolean;
    testHooks?: MaintenanceTestHooks;
  }): Promise<RestoreResult> {
    return this.withMaintenanceMutex(async () => {
      const { prevState, watchdogWasRunning } = await this.enterExclusiveMaintenance();
      try {
        const result = await executeRestore({
          dataDir: this.dataDir,
          lock: this.lock,
          generationId: options.generationId,
          revokeTokens: options.revokeTokens,
          liveDb: this.db,
          onCloseLiveDb: () => {
            this.db = null;
          },
          ...(options.testHooks ? { testHooks: options.testHooks } : {}),
        });

        const journalsRemain = this.hasUnresolvedJournals();
        const shouldReopen = !journalsRemain && (options.reopenAfterCommit ?? prevState !== "recovery");
        if (shouldReopen) {
          const reopened = GmcpDatabase.open({
            dataDir: this.dataDir,
            mode: "existing",
            lock: this.lock,
          });
          try {
            await this.onDatabaseReopened?.(reopened);
            if (result.outcome === "committed") {
              await this.invalidateSessions?.();
            }
          } catch (reopenErr) {
            if (!reopened.isClosed) {
              reopened.close();
            }
            this.db = null;
            throw reopenErr;
          }
          this.db = reopened;
          this.state = "idle";
          if (this.watchdog && watchdogWasRunning) {
            this.watchdog.resume(true);
          }
        } else {
          if (journalsRemain && this.db && !this.db.isClosed) {
            this.db.close();
            this.db = null;
          }
          this.state = journalsRemain || !this.db || this.db.isClosed ? "recovery" : prevState;
        }
        return result;
      } catch (err) {
        // Never resume normal operation if DB is closed OR an unresolved maintenance journal exists
        const journalsRemain = this.hasUnresolvedJournals();
        if (journalsRemain && this.db && !this.db.isClosed) {
          this.db.close();
          this.db = null;
        }
        if (journalsRemain || !this.db || this.db.isClosed) {
          this.state = "recovery";
        } else {
          this.state = prevState;
          if (this.watchdog && watchdogWasRunning) {
            this.watchdog.resume(true);
          }
        }
        throw err;
      }
    });
  }

  async factoryReset(options?: {
    freshConfig?: BootstrapConfig;
    reopenAfterCommit?: boolean;
    testHooks?: MaintenanceTestHooks;
  }): Promise<FactoryResetResult> {
    return this.withMaintenanceMutex(async () => {
      const { prevState, watchdogWasRunning } = await this.enterExclusiveMaintenance();
      try {
        const result = await executeFactoryReset({
          dataDir: this.dataDir,
          lock: this.lock,
          liveDb: this.db,
          onCloseLiveDb: () => {
            this.db = null;
          },
          ...(options?.freshConfig ? { freshConfig: options.freshConfig } : {}),
          ...(options?.testHooks ? { testHooks: options.testHooks } : {}),
        });

        const journalsRemain = this.hasUnresolvedJournals();
        const shouldReopen = !journalsRemain && (options?.reopenAfterCommit ?? prevState !== "recovery");
        if (shouldReopen) {
          const reopened = GmcpDatabase.open({
            dataDir: this.dataDir,
            mode: "existing",
            lock: this.lock,
          });
          try {
            await this.onDatabaseReopened?.(reopened);
            if (result.outcome === "committed") {
              await this.invalidateSessions?.();
            }
          } catch (reopenErr) {
            if (!reopened.isClosed) {
              reopened.close();
            }
            this.db = null;
            throw reopenErr;
          }
          this.db = reopened;
          this.state = "idle";
          if (this.watchdog && watchdogWasRunning) {
            this.watchdog.resume(true);
          }
        } else {
          if (journalsRemain && this.db && !this.db.isClosed) {
            this.db.close();
            this.db = null;
          }
          this.state = journalsRemain || !this.db || this.db.isClosed ? "recovery" : prevState;
        }
        return result;
      } catch (err) {
        const journalsRemain = this.hasUnresolvedJournals();
        if (journalsRemain && this.db && !this.db.isClosed) {
          this.db.close();
          this.db = null;
        }
        if (journalsRemain || !this.db || this.db.isClosed) {
          this.state = "recovery";
        } else {
          this.state = prevState;
          if (this.watchdog && watchdogWasRunning) {
            this.watchdog.resume(true);
          }
        }
        throw err;
      }
    });
  }

  async recoverConfigFromBackup(testHooks?: MaintenanceTestHooks): Promise<ConfigRecoveryResult> {
    return this.withMaintenanceMutex(async () => {
      return executeConfigBackupRecovery({
        dataDir: this.dataDir,
        lock: this.lock,
        ...(testHooks ? { testHooks } : {}),
      });
    });
  }

  async runVacuum(): Promise<{ durationMs: number }> {
    return this.withMaintenanceMutex(async () => {
      if (this.state === "recovery") {
        throw new BackupRestoreError("MAINTENANCE_ACTIVE", "Cannot vacuum while in Safe Recovery Mode.");
      }
      assertNoBlockingJournals(this.dataDir, "vacuum", [
        RESET_JOURNAL_FILENAME,
        RESTORE_JOURNAL_FILENAME,
        MIGRATION_JOURNAL_FILENAME,
      ]);
      const db = this.db;
      if (!db || db.isClosed) {
        throw new BackupRestoreError("MAINTENANCE_ACTIVE", "Database handle is closed.");
      }
      const prevState = this.state;
      this.state = "maintenance_draining";
      try {
        const drained = await this.waitForDbOpsDrain();
        if (!drained) {
          throw new BackupRestoreError(
            "DRAIN_TIMEOUT",
            `Timed out after ${this.drainTimeoutMs}ms waiting for ${this.activeDbOps} active DB operations to drain before VACUUM.`,
          );
        }
        const started = performance.now();
        db.raw.exec("VACUUM");
        const durationMs = Math.round((performance.now() - started) * 100) / 100;
        this.lastVacuumDurationMs = durationMs;
        return { durationMs };
      } finally {
        if (!this.closed && this.state === "maintenance_draining") {
          this.state = prevState;
        }
      }
    });
  }

  /**
   * Graceful shutdown drain: stops intake and background schedulers, closes passive SSE
   * streams, suspends watchdog and tunnel, drains active DB operations, checkpoints and
   * closes SQLite, and releases the exclusive data-directory lock ONLY once all active
   * DB operations have drained and SQLite has closed cleanly.
   */
  async drainAndClose(): Promise<{ drained: boolean; dbClosed: boolean }> {
    if (this.closed && !this.db) {
      return { drained: this.activeDbOps === 0, dbClosed: true };
    }
    return this.withMaintenanceMutex(async () => {
      if (this.closed && !this.db) {
        return { drained: this.activeDbOps === 0, dbClosed: true };
      }
      this.state = "maintenance_draining";
      this.stopDailyBackupScheduler();
      this.terminatePassiveSseStreams();
      if (this.watchdog) {
        try {
          await this.watchdog.suspend();
        } catch {
          // Best-effort suspend on shutdown
        }
      }
      if (this.stopTunnel) {
        try {
          await this.stopTunnel();
        } catch {
          // Best-effort tunnel stop on shutdown
        }
      }
      const drained = await this.waitForDbOpsDrain();
      if (!drained || this.activeDbOps > 0) {
        console.warn(
          `[gmcp] shutdown drain timed out with ${this.activeDbOps} active DB op(s); keeping SQLite open and lock held until process exit.`,
        );
        return { drained: false, dbClosed: false };
      }
      this.closed = true;
      let dbClosed = true;
      if (this.db && !this.db.isClosed) {
        try {
          this.db.close();
        } catch (err) {
          dbClosed = false;
          console.warn("[gmcp] SQLite close error during shutdown", err);
        }
      }
      if (dbClosed) {
        this.db = null;
        if (this.ownsLock && this.lock.held) {
          this.lock.release();
        }
      }
      return { drained: true, dbClosed };
    });
  }

  close(): void {
    if (this.closed && !this.db) return;
    this.stopDailyBackupScheduler();
    this.terminatePassiveSseStreams();
    if (this.activeDbOps > 0 || this.activeMaintenanceOps > 0) {
      // Never close SQLite or release the exclusive lock while DB or maintenance ops are still running.
      return;
    }
    this.closed = true;
    if (this.db && !this.db.isClosed) {
      this.db.close();
    }
    this.db = null;
    if (this.ownsLock && this.lock.held) {
      this.lock.release();
    }
  }
}
