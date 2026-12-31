import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OAuthClient, TokenEndpointAuthMethod } from "../auth/oauth.ts";
import type { StoredAccessToken, StoredRefreshToken } from "../auth/tokens.ts";
import { appConfigSchema, DEFAULT_CONFIG } from "../config.ts";
import {
  type DiffEvent,
  type OutputEvent,
  summarizeDiffEvent,
  summarizeOutputEvent,
  type ToolEvent,
} from "../mcp/events.ts";
import { repoEntrySchema } from "../repos/registry.ts";
import type { AuditEntry } from "../security/audit.ts";
import { redactString } from "../security/redact.ts";
import type { AppConfig, RepoEntry } from "../types.ts";
import {
  type BootstrapConfig,
  bootstrapConfigSchema,
  DEFAULT_BOOTSTRAP_BIND_HOST,
  DEFAULT_BOOTSTRAP_PORT,
  loadBootstrapConfig,
} from "./bootstrap-config.ts";
import {
  acquireDataDirLock,
  canonicalizePath,
  type CheckpointResult,
  type DataDirLock,
  GmcpDatabase,
} from "./database.ts";
import { atomicWriteFile, withWindowsRetry } from "./fs-durable.ts";
import type { GoalItem, GoalStatus } from "./goals.ts";
import { GMCP_DB_FILENAME, validateExistingDatabaseReadonly } from "./schema.ts";
import type { SnapshotRecord, SnapshotSummary } from "./snapshots.ts";
import { SqliteAuditLog } from "./sqlite/audit.ts";
import { MANUAL_API_TOKEN_CLIENT_ID, SqliteOAuthStore, SqliteTokenStore } from "./sqlite/auth.ts";
import { validateStoreRecordConsistency } from "./sqlite/consistency.ts";
import { SqliteEventBus } from "./sqlite/events.ts";
import { SqliteGoalsStore } from "./sqlite/goals.ts";
import { SqliteRepoRegistryStore } from "./sqlite/registry.ts";
import { RUNTIME_SETTINGS_KEYS, SqliteSecretsStore, SqliteSettingsStore } from "./sqlite/settings.ts";
import { SqliteSnapshotStore } from "./sqlite/snapshots.ts";
import { SqliteSteerStore } from "./sqlite/steer.ts";
import { SqliteThemeStore, type StoredTheme } from "./sqlite/theme.ts";
import type { SteerNote, SteerStatus } from "./steer.ts";

export const MIGRATION_ARCHIVE_DIRNAME = "migration-archive";
export const ARCHIVE_MANIFEST_FILENAME = "archive-manifest.json";
export const MIGRATION_JOURNAL_FILENAME = "migration.journal";
export const RESTORE_JOURNAL_FILENAME = "restore.journal";
export const RESET_JOURNAL_FILENAME = "reset.journal";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MIGRATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_SNAPSHOT_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const RUNTIME_SNAPSHOT_LIST_CAP = 50;
const VALID_AUTH_METHODS = new Set<TokenEndpointAuthMethod>([
  "none",
  "client_secret_post",
  "client_secret_basic",
]);

export type MigrationErrorCode =
  | "QUIESCE_REQUIRED"
  | "LEGACY_SERVER_RUNNING"
  | "LOCK_HELD"
  | "PREEXISTING_ARTIFACT"
  | "MISSING_REQUIRED_FILE"
  | "ARCHIVE_HASH_MISMATCH"
  | "VALIDATION_FAILED"
  | "PARITY_FAILED"
  | "CHECKPOINT_FAILED"
  | "JOURNAL_INVALID"
  | "UNKNOWN_ARTIFACT"
  | "RECOVERY_FAILED";

export class LegacyMigrationError extends Error {
  readonly code: MigrationErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: MigrationErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "LegacyMigrationError";
    this.code = code;
    if (details) this.details = details;
  }
}

export type MigrationJournalState =
  | "staging_verified"
  | "db_published"
  | "config_bak_published"
  | "config_published"
  | "committed";

export type MigrationBoundary =
  | "after_archive_before_staging"
  | "during_staging_import"
  | "after_staging_verified_before_db_rename"
  | "after_db_rename_before_db_published_journal"
  | "after_db_published_before_config_bak_publish"
  | "after_config_bak_publish_before_config_bak_published_journal"
  | "after_config_bak_published_before_config_publish"
  | "after_config_publish_before_config_published_journal"
  | "after_config_published_before_committed_journal"
  | "after_committed_journal_before_journal_remove";

export interface MigrationFaultHook {
  onBoundary?: (boundary: MigrationBoundary) => void | Promise<void>;
  overrideCheckpoint?: (db: GmcpDatabase) => CheckpointResult;
}

export interface ArchiveManifestEntry {
  path: string;
  required: boolean;
  status: "present" | "absent";
  byteSize: number;
  sha256: string | null;
}

export interface ArchiveManifest {
  schemaVersion: 1;
  migrationId: string;
  createdAt: string;
  entries: ArchiveManifestEntry[];
}

export interface MigrationCounts {
  settings: number;
  secrets: number;
  repositories: number;
  oauthClients: number;
  refreshTokens: number;
  accessTokens: number;
  goals: number;
  steerNotes: number;
  snapshots: number;
  theme: number;
  auditEvents: number;
  events: number;
  auditDerivedToolEvents: number;
  migrationManifest: number;
}

export interface MigrationJournal {
  schemaVersion: 1;
  migrationId: string;
  state: MigrationJournalState;
  createdAt: string;
  updatedAt: string;
  archiveManifestSha256: string;
  stagingDir: string;
  stagingDbPath: string;
  stagingDbSha256: string;
  stagingConfigPath: string;
  stagingConfigBakPath: string;
  originalConfigSha256: string | null;
  originalConfigBakSha256: string | null;
  bootstrapConfigSha256: string;
  bootstrapConfigJson: string;
  recoveredFromBak: string[];
  absentOptionalFiles: string[];
  counts: MigrationCounts;
}

export interface MigrateLegacyOptions {
  dataDir: string;
  quiesceConfirmed: boolean;
  healthProbeHosts?: Array<{ host: string; port: number }>;
  healthProbeTimeoutMs?: number;
  healthProbeFn?: (url: string, timeoutMs: number) => Promise<boolean>;
  nowMs?: number;
  testHooks?: MigrationFaultHook;
  /** Optional already-held exclusive data-dir lock (caller retains ownership). */
  existingLock?: DataDirLock;
}

export interface MigrationReport {
  migrationId: string;
  recoveredFromJournal: boolean;
  recoveredFromBak: string[];
  absentOptionalFiles: string[];
  counts: MigrationCounts;
  stagingDbSha256: string;
  bootstrapConfigSha256: string;
  archiveManifestSha256: string;
  bootstrapConfig: BootstrapConfig;
}

// ---------------------------------------------------------------------------
// Utility helpers
// ---------------------------------------------------------------------------

function sha256HexBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha256HexText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function sha256File(filePath: string): Promise<string> {
  const buf = await readFile(filePath);
  return sha256HexBytes(buf);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Exact SQLite BINARY collation comparator (bytewise UTF-8 memcmp).
 * Avoids localeCompare divergences on hyphens, underscores, case, and Unicode.
 */
function compareSqliteBinary(a: string, b: string): number {
  if (a === b) return 0;
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

interface DerivedStagingPaths {
  stagingDir: string;
  stagingDbPath: string;
  stagingConfigPath: string;
  stagingConfigBakPath: string;
}

function deriveStagingPaths(dataDir: string, migrationId: string): DerivedStagingPaths {
  const stagingDir = path.join(dataDir, `.migration-staging-${migrationId}`);
  return {
    stagingDir,
    stagingDbPath: path.join(stagingDir, "gmcp.sqlite.staging"),
    stagingConfigPath: path.join(stagingDir, "config.json.staging"),
    stagingConfigBakPath: path.join(stagingDir, "config.json.bak.staging"),
  };
}

function parseStrictTimestampMs(value: unknown, label: string): { iso: string; ms: number } {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: missing or invalid timestamp.`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: unparseable timestamp "${value}".`);
  }
  return { iso: value, ms: Math.trunc(parsed) };
}

function clipText(text: string, max: number): string {
  const safe = redactString(text);
  if (safe.length <= max) return safe;
  return `${safe.slice(0, max)}\n...[truncated]`;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function isHashedTokenKey(key: string): boolean {
  return SHA256_HEX_RE.test(key);
}

function normalizeTokenKey(raw: string): string {
  return isHashedTokenKey(raw) ? raw : sha256HexText(raw);
}

function normalizeProbeHost(host: string): string {
  const trimmed = host.trim();
  if (!trimmed || trimmed === "0.0.0.0" || trimmed === "::" || trimmed === "[::]") {
    return "127.0.0.1";
  }
  return trimmed;
}

async function defaultHealthProbe(url: string, timeoutMs: number): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 200 || res.status === 503) {
      try {
        const body = (await res.json()) as Record<string, unknown>;
        if (body && typeof body === "object" && typeof body.ok === "boolean") {
          return true;
        }
      } catch {
        // Non-JSON response on /health; still treat 200 as active listener on configured GMcp port
        if (res.status === 200) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

async function peekConfigHostPortsReadonly(dataDir: string): Promise<Array<{ host: string; port: number }>> {
  const found: Array<{ host: string; port: number }> = [];
  for (const name of ["config.json", "config.json.bak"]) {
    const p = path.join(dataDir, name);
    const st = lstatOrNull(p);
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    try {
      const raw = await readFile(p, "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (isPlainObject(parsed)) {
        const port = typeof parsed.port === "number" && Number.isInteger(parsed.port) && parsed.port >= 1 && parsed.port <= 65535
          ? parsed.port
          : null;
        const bindHost = typeof parsed.bindHost === "string" && parsed.bindHost.trim().length > 0
          ? parsed.bindHost.trim()
          : DEFAULT_BOOTSTRAP_BIND_HOST;
        if (port !== null) {
          found.push({ host: normalizeProbeHost(bindHost), port });
        }
      }
    } catch {
      // Corrupt config will be handled strictly during archived validation.
    }
  }
  return found;
}

async function verifyLegacyServerQuiesced(options: MigrateLegacyOptions): Promise<void> {
  if (options.quiesceConfirmed !== true) {
    throw new LegacyMigrationError(
      "QUIESCE_REQUIRED",
      "Offline migration requires explicit quiesce confirmation (quiesceConfirmed: true) after stopping GMcp.",
    );
  }

  const probeTargets = await peekConfigHostPortsReadonly(options.dataDir);
  if (probeTargets.length === 0) {
    probeTargets.push({ host: DEFAULT_BOOTSTRAP_BIND_HOST, port: DEFAULT_BOOTSTRAP_PORT });
  }
  const envPortRaw = process.env.GMCP_PORT?.trim();
  if (envPortRaw) {
    const envPort = Number(envPortRaw);
    if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535) {
      const envHost = process.env.GMCP_BIND_HOST?.trim() || DEFAULT_BOOTSTRAP_BIND_HOST;
      probeTargets.push({ host: normalizeProbeHost(envHost), port: envPort });
    }
  }
  if (options.healthProbeHosts) {
    for (const extra of options.healthProbeHosts) {
      probeTargets.push({ host: normalizeProbeHost(extra.host), port: extra.port });
    }
  }

  const seenUrls = new Set<string>();
  const probeFn = options.healthProbeFn ?? defaultHealthProbe;
  const timeoutMs = Math.max(50, options.healthProbeTimeoutMs ?? 500);

  for (const target of probeTargets) {
    const hostFormatted = target.host.includes(":") && !target.host.startsWith("[")
      ? `[${target.host}]`
      : target.host;
    const url = `http://${hostFormatted}:${target.port}/health`;
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);

    const alive = await probeFn(url, timeoutMs);
    if (alive) {
      throw new LegacyMigrationError(
        "LEGACY_SERVER_RUNNING",
        `Active GMcp server detected at ${url}. Stop the GMcp supervisor and worker completely before running offline migration.`,
        { url },
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Inventory & immutable archive (§8.2)
// ---------------------------------------------------------------------------

interface InventorySpec {
  readonly path: string;
  readonly required: boolean;
}

const FIXED_INVENTORY: readonly InventorySpec[] = [
  { path: "config.json", required: true },
  { path: "config.json.bak", required: false },
  { path: "repos.json", required: true },
  { path: "repos.json.bak", required: false },
  { path: "tokens.json", required: true },
  { path: "tokens.json.bak", required: false },
  { path: "oauth.json", required: true },
  { path: "oauth.json.bak", required: false },
  { path: "auth_pin.txt", required: true },
  { path: "goals.json", required: false },
  { path: "goals.json.bak", required: false },
  { path: "steer.json", required: false },
  { path: "steer.json.bak", required: false },
  { path: "theme.json", required: false },
  { path: "theme.json.bak", required: false },
  { path: "audit.jsonl", required: false },
  { path: "audit.1.jsonl", required: false },
  { path: "events_history.json", required: false },
  { path: "events_history.json.bak", required: false },
];

async function scanSnapshotFilesStrict(dataDir: string): Promise<{ dirPresent: boolean; relPaths: string[] }> {
  const snapshotsRoot = path.join(dataDir, "snapshots");
  const rootStat = lstatOrNull(snapshotsRoot);
  if (!rootStat) {
    return { dirPresent: false, relPaths: [] };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      "Expected data/snapshots to be a regular directory, but found a symlink/junction or non-directory entry.",
    );
  }

  const repoDirs = (await readdir(snapshotsRoot, { withFileTypes: true })).sort((a, b) =>
    compareSqliteBinary(a.name, b.name),
  );
  const relPaths: string[] = [];

  for (const dirent of repoDirs) {
    if (!dirent.isDirectory()) {
      throw new LegacyMigrationError(
        "VALIDATION_FAILED",
        `Unexpected non-directory entry inside data/snapshots/: "${dirent.name}".`,
      );
    }
    const repoDirPath = path.join(snapshotsRoot, dirent.name);
    const files = (await readdir(repoDirPath, { withFileTypes: true })).sort((a, b) =>
      compareSqliteBinary(a.name, b.name),
    );
    for (const fileEnt of files) {
      if (!fileEnt.isFile() || !fileEnt.name.endsWith(".json")) {
        throw new LegacyMigrationError(
          "VALIDATION_FAILED",
          `Unexpected stray entry inside data/snapshots/${dirent.name}/: "${fileEnt.name}". Only <id>.json snapshot files are allowed.`,
        );
      }
      relPaths.push(`snapshots/${dirent.name}/${fileEnt.name}`);
    }
  }

  return { dirPresent: true, relPaths };
}

async function createAndVerifyImmutableArchive(
  dataDir: string,
  migrationId: string,
  nowIso: string,
): Promise<{
  archiveDir: string;
  manifest: ArchiveManifest;
  manifestSha256: string;
  absentOptionalFiles: string[];
}> {
  const archiveDir = path.join(dataDir, MIGRATION_ARCHIVE_DIRNAME);
  await mkdir(archiveDir, { recursive: true });

  const entries: ArchiveManifestEntry[] = [];
  const absentOptionalFiles: string[] = [];

  for (const spec of FIXED_INVENTORY) {
    const srcPath = path.join(dataDir, spec.path);
    const st = lstatOrNull(srcPath);
    if (!st) {
      entries.push({
        path: spec.path,
        required: spec.required,
        status: "absent",
        byteSize: 0,
        sha256: null,
      });
      if (!spec.required && !spec.path.endsWith(".bak")) {
        absentOptionalFiles.push(spec.path);
      }
      continue;
    }

    if (st.isSymbolicLink() || !st.isFile()) {
      throw new LegacyMigrationError(
        "VALIDATION_FAILED",
        `Expected regular file at data/${spec.path}, but found a symlink or non-file entry.`,
      );
    }

    const bytes = await readFile(srcPath);
    const hash = sha256HexBytes(bytes);
    const destPath = path.join(archiveDir, spec.path);
    await atomicWriteFile(destPath, bytes);

    entries.push({
      path: spec.path,
      required: spec.required,
      status: "present",
      byteSize: bytes.byteLength,
      sha256: hash,
    });
  }

  const snapScan = await scanSnapshotFilesStrict(dataDir);
  if (!snapScan.dirPresent) {
    entries.push({
      path: "snapshots",
      required: false,
      status: "absent",
      byteSize: 0,
      sha256: null,
    });
    absentOptionalFiles.push("snapshots");
  } else {
    for (const relPath of snapScan.relPaths) {
      const srcPath = path.join(dataDir, relPath);
      const bytes = await readFile(srcPath);
      const hash = sha256HexBytes(bytes);
      const destPath = path.join(archiveDir, relPath);
      await atomicWriteFile(destPath, bytes);
      entries.push({
        path: relPath,
        required: false,
        status: "present",
        byteSize: bytes.byteLength,
        sha256: hash,
      });
    }
  }

  const manifest: ArchiveManifest = {
    schemaVersion: 1,
    migrationId,
    createdAt: nowIso,
    entries,
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestPath = path.join(archiveDir, ARCHIVE_MANIFEST_FILENAME);
  await atomicWriteFile(manifestPath, manifestText);
  const manifestSha256 = sha256HexText(manifestText);

  // Re-read every archived file AND every live source file to detect corruption or
  // concurrent modification by an unstopped legacy writer.
  for (const entry of entries) {
    if (entry.status !== "present") continue;
    const archivedPath = path.join(archiveDir, entry.path);
    const livePath = path.join(dataDir, entry.path);
    const archivedHash = await sha256File(archivedPath);
    if (archivedHash !== entry.sha256) {
      throw new LegacyMigrationError(
        "ARCHIVE_HASH_MISMATCH",
        `Archived file "${entry.path}" failed SHA-256 verification after write.`,
        { path: entry.path },
      );
    }
    const liveHash = await sha256File(livePath);
    if (liveHash !== entry.sha256) {
      throw new LegacyMigrationError(
        "ARCHIVE_HASH_MISMATCH",
        `Live source file "${entry.path}" changed during archive creation (possible active legacy writer).`,
        { path: entry.path },
      );
    }
  }

  return { archiveDir, manifest, manifestSha256, absentOptionalFiles };
}

// ---------------------------------------------------------------------------
// Strict read-only archived validators (§8.3)
// ---------------------------------------------------------------------------

interface ValidatedTokenEntry {
  tokenHash: string;
  record: StoredAccessToken;
  rawToken?: string;
}

interface ValidatedRefreshEntry {
  tokenHash: string;
  record: StoredRefreshToken;
  rawToken?: string;
}

interface ValidatedAuditRow {
  seq: number;
  generation: number;
  lineIndex: number;
  repoId: string | null;
  tsMs: number;
  tool: string | null;
  ok: 0 | 1;
  entry: AuditEntry;
  recordJson: string;
  byteSize: number;
}

interface ValidatedEventRow {
  kind: "tool" | "output" | "diff";
  id: string;
  repoId: string;
  tsMs: number;
  summaryJson: string;
  payloadJson: string;
  byteSize: number;
}

interface ValidatedSnapshotRow {
  repoId: string;
  id: string;
  relPath: string;
  existed: 0 | 1;
  createdMs: number;
  summary: SnapshotSummary;
  metadataJson: string;
  content: Uint8Array | null;
  originalContent: string;
}

interface ValidatedArchiveData {
  config: AppConfig;
  bootstrapConfig: BootstrapConfig;
  repositories: RepoEntry[];
  adminToken: string;
  authPin: string;
  oauthClients: Array<{ clientId: string; client: OAuthClient }>;
  refreshTokens: ValidatedRefreshEntry[];
  accessTokens: ValidatedTokenEntry[];
  goals: Array<{ repoId: string; id: string; seq: number; updatedMs: number; item: GoalItem }>;
  steerNotes: Array<{ repoId: string; id: string; seq: number; createdMs: number; note: SteerNote }>;
  theme: StoredTheme | null;
  auditCurrentGeneration: number;
  auditEvents: ValidatedAuditRow[];
  events: ValidatedEventRow[];
  auditDerivedToolEventsCount: number;
  snapshots: ValidatedSnapshotRow[];
  recoveredFromBak: string[];
  manifestRecordCounts: Map<string, number>;
  sourceFilesUsed: Map<string, string>;
}

function validateConfigJson(rawText: string, label: string): AppConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      `${label}: invalid JSON (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: root must be a JSON object.`);
  }
  if (parsed.schemaVersion !== 1) {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      `${label}: unsupported schemaVersion "${String(parsed.schemaVersion)}" (expected 1).`,
    );
  }
  if (typeof parsed.bindHost !== "string" || parsed.bindHost.trim().length === 0) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: missing or invalid bindHost.`);
  }
  if (typeof parsed.port !== "number" || !Number.isInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: missing or invalid port.`);
  }
  const res = appConfigSchema.safeParse(parsed);
  if (!res.success) {
    const issues = res.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: schema validation failed (${issues}).`);
  }
  return res.data;
}

function validateReposJson(rawText: string, label: string): RepoEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      `${label}: invalid JSON (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: root must be a JSON object.`);
  }
  if (parsed.schemaVersion !== 1) {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      `${label}: unsupported schemaVersion "${String(parsed.schemaVersion)}" (expected 1).`,
    );
  }
  if (!Array.isArray(parsed.repos)) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: "repos" must be an array.`);
  }
  const out: RepoEntry[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < parsed.repos.length; i++) {
    const res = repoEntrySchema.safeParse(parsed.repos[i]);
    if (!res.success) {
      const issues = res.error.issues.map((is) => `${is.path.join(".")}: ${is.message}`).join("; ");
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: repos[${i}] invalid (${issues}).`);
    }
    if (seenIds.has(res.data.id)) {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: duplicate repo id "${res.data.id}".`);
    }
    seenIds.add(res.data.id);
    out.push(res.data);
  }
  return out;
}

function validateTokensJson(
  rawText: string,
  label: string,
): {
  adminToken: string;
  refreshTokens: ValidatedRefreshEntry[];
  accessTokens: ValidatedTokenEntry[];
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      `${label}: invalid JSON (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: root must be a JSON object.`);
  }
  if (parsed.schemaVersion !== 1) {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      `${label}: unsupported schemaVersion "${String(parsed.schemaVersion)}" (expected 1).`,
    );
  }
  if (typeof parsed.adminToken !== "string" || parsed.adminToken.trim().length === 0) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: missing or empty adminToken.`);
  }
  if (!isPlainObject(parsed.refreshTokens)) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: "refreshTokens" must be an object.`);
  }
  if (!isPlainObject(parsed.accessTokens)) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: "accessTokens" must be an object.`);
  }

  const refreshMap = new Map<string, StoredRefreshToken>();
  for (const [rawKey, rawVal] of Object.entries(parsed.refreshTokens)) {
    if (!rawKey || rawKey.trim().length === 0) {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: empty refresh token key.`);
    }
    if (!isPlainObject(rawVal)) {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: refresh token entry is not an object.`);
    }
    if (rawVal.clientId !== null && typeof rawVal.clientId !== "string") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: refresh token clientId must be string or null.`);
    }
    if (rawVal.repoId !== null && typeof rawVal.repoId !== "string") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: refresh token repoId must be string or null.`);
    }
    if (typeof rawVal.readOnly !== "boolean") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: refresh token readOnly must be boolean.`);
    }
    if (rawVal.resource !== null && typeof rawVal.resource !== "string") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: refresh token resource must be string or null.`);
    }
    if (typeof rawVal.expiresAt !== "number" || !Number.isFinite(rawVal.expiresAt) || rawVal.expiresAt < 0) {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: refresh token expiresAt must be a non-negative finite number.`);
    }

    const tokenHash = normalizeTokenKey(rawKey);
    const record: StoredRefreshToken = {
      clientId: rawVal.clientId,
      repoId: rawVal.repoId,
      readOnly: rawVal.readOnly,
      resource: rawVal.resource,
      expiresAt: Math.trunc(rawVal.expiresAt),
    };
    const existing = refreshMap.get(tokenHash);
    if (existing) {
      if (canonicalJson(existing) !== canonicalJson(record)) {
        throw new LegacyMigrationError(
          "VALIDATION_FAILED",
          `${label}: refresh token hash collision with differing payloads (${tokenHash.slice(0, 12)}).`,
        );
      }
      continue;
    }
    refreshMap.set(tokenHash, record);
  }

  const accessMap = new Map<string, StoredAccessToken>();
  for (const [rawKey, rawVal] of Object.entries(parsed.accessTokens)) {
    if (!rawKey || rawKey.trim().length === 0) {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: empty access token key.`);
    }
    if (!isPlainObject(rawVal)) {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: access token entry is not an object.`);
    }
    if (rawVal.clientId !== null && typeof rawVal.clientId !== "string") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: access token clientId must be string or null.`);
    }
    if (rawVal.repoId !== null && typeof rawVal.repoId !== "string") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: access token repoId must be string or null.`);
    }
    if (typeof rawVal.readOnly !== "boolean") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: access token readOnly must be boolean.`);
    }
    if (rawVal.resource !== null && typeof rawVal.resource !== "string") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: access token resource must be string or null.`);
    }
    if (typeof rawVal.expiresAt !== "number" || !Number.isFinite(rawVal.expiresAt) || rawVal.expiresAt < 0) {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: access token expiresAt must be a non-negative finite number.`);
    }
    if (typeof rawVal.refreshTokenId !== "string") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: access token refreshTokenId must be a string.`);
    }

    let normalizedRefreshTokenId: string;
    if (rawVal.refreshTokenId.length === 0) {
      if (rawVal.clientId !== MANUAL_API_TOKEN_CLIENT_ID && rawVal.clientId !== null) {
        throw new LegacyMigrationError(
          "VALIDATION_FAILED",
          `${label}: empty refreshTokenId is only valid for manual static API tokens (clientId "${MANUAL_API_TOKEN_CLIENT_ID}" or null), got "${rawVal.clientId}".`,
        );
      }
      normalizedRefreshTokenId = "";
    } else {
      normalizedRefreshTokenId = normalizeTokenKey(rawVal.refreshTokenId);
    }

    const tokenHash = normalizeTokenKey(rawKey);
    const record: StoredAccessToken = {
      clientId: rawVal.clientId,
      repoId: rawVal.repoId,
      readOnly: rawVal.readOnly,
      resource: rawVal.resource,
      expiresAt: Math.trunc(rawVal.expiresAt),
      refreshTokenId: normalizedRefreshTokenId,
    };
    const existing = accessMap.get(tokenHash);
    if (existing) {
      if (canonicalJson(existing) !== canonicalJson(record)) {
        throw new LegacyMigrationError(
          "VALIDATION_FAILED",
          `${label}: access token hash collision with differing payloads (${tokenHash.slice(0, 12)}).`,
        );
      }
      continue;
    }
    accessMap.set(tokenHash, record);
  }

  const refreshRawMap = new Map<string, string>();
  for (const [rawKey] of Object.entries(parsed.refreshTokens)) {
    if (!SHA256_HEX_RE.test(rawKey)) {
      refreshRawMap.set(normalizeTokenKey(rawKey), rawKey);
    }
  }
  const accessRawMap = new Map<string, string>();
  for (const [rawKey] of Object.entries(parsed.accessTokens)) {
    if (!SHA256_HEX_RE.test(rawKey)) {
      accessRawMap.set(normalizeTokenKey(rawKey), rawKey);
    }
  }

  return {
    // Preserve adminToken verbatim (matching legacy TokenStore normalize() which checks trim().length > 0 without trimming).
    adminToken: parsed.adminToken,
    refreshTokens: [...refreshMap.entries()]
      .sort(([a], [b]) => compareSqliteBinary(a, b))
      .map(([tokenHash, record]) => {
        const rawToken = refreshRawMap.get(tokenHash);
        return rawToken !== undefined ? { tokenHash, record, rawToken } : { tokenHash, record };
      }),
    accessTokens: [...accessMap.entries()]
      .sort(([a], [b]) => compareSqliteBinary(a, b))
      .map(([tokenHash, record]) => {
        const rawToken = accessRawMap.get(tokenHash);
        return rawToken !== undefined ? { tokenHash, record, rawToken } : { tokenHash, record };
      }),
  };
}

function validateOAuthJson(rawText: string, label: string): Array<{ clientId: string; client: OAuthClient }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      `${label}: invalid JSON (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: root must be a JSON object.`);
  }
  if (parsed.schemaVersion !== 1) {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      `${label}: unsupported schemaVersion "${String(parsed.schemaVersion)}" (expected 1).`,
    );
  }
  if (!isPlainObject(parsed.clients)) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: "clients" must be an object.`);
  }

  const out: Array<{ clientId: string; client: OAuthClient }> = [];
  const seen = new Set<string>();
  for (const [rawClientId, rawClient] of Object.entries(parsed.clients)) {
    const clientId = rawClientId.trim();
    if (!clientId || clientId !== rawClientId) {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: invalid clientId "${rawClientId}".`);
    }
    if (seen.has(clientId)) {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: duplicate clientId "${clientId}".`);
    }
    seen.add(clientId);
    if (!isPlainObject(rawClient)) {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: client "${clientId}" must be an object.`);
    }
    if (typeof rawClient.secret !== "string") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: client "${clientId}" secret must be a string.`);
    }
    if (
      !Array.isArray(rawClient.redirectUris) ||
      !rawClient.redirectUris.every((u) => typeof u === "string" && u.trim().length > 0)
    ) {
      throw new LegacyMigrationError(
        "VALIDATION_FAILED",
        `${label}: client "${clientId}" redirectUris must be an array of non-empty strings.`,
      );
    }
    if (typeof rawClient.createdAt !== "number" || !Number.isFinite(rawClient.createdAt) || rawClient.createdAt < 0) {
      throw new LegacyMigrationError(
        "VALIDATION_FAILED",
        `${label}: client "${clientId}" createdAt must be a non-negative finite number.`,
      );
    }
    if (
      rawClient.authorizedAt !== undefined &&
      (typeof rawClient.authorizedAt !== "number" ||
        !Number.isFinite(rawClient.authorizedAt) ||
        rawClient.authorizedAt < 0)
    ) {
      throw new LegacyMigrationError(
        "VALIDATION_FAILED",
        `${label}: client "${clientId}" authorizedAt must be a non-negative finite number.`,
      );
    }
    if (rawClient.clientName !== undefined && typeof rawClient.clientName !== "string") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: client "${clientId}" clientName must be a string.`);
    }
    if (
      rawClient.tokenEndpointAuthMethod !== undefined &&
      (typeof rawClient.tokenEndpointAuthMethod !== "string" ||
        !VALID_AUTH_METHODS.has(rawClient.tokenEndpointAuthMethod as TokenEndpointAuthMethod))
    ) {
      throw new LegacyMigrationError(
        "VALIDATION_FAILED",
        `${label}: client "${clientId}" has invalid tokenEndpointAuthMethod "${String(rawClient.tokenEndpointAuthMethod)}".`,
      );
    }

    const client: OAuthClient = {
      secret: rawClient.secret,
      redirectUris: [...(rawClient.redirectUris as string[])],
      createdAt: Math.trunc(rawClient.createdAt),
      ...(rawClient.authorizedAt !== undefined ? { authorizedAt: Math.trunc(rawClient.authorizedAt) } : {}),
      ...(rawClient.clientName !== undefined ? { clientName: rawClient.clientName } : {}),
      ...(rawClient.tokenEndpointAuthMethod !== undefined
        ? { tokenEndpointAuthMethod: rawClient.tokenEndpointAuthMethod as TokenEndpointAuthMethod }
        : {}),
    };
    out.push({ clientId, client });
  }
  out.sort((a, b) => compareSqliteBinary(a.clientId, b.clientId));
  return out;
}

function validateGoalsJson(
  rawText: string,
  label: string,
): Array<{ repoId: string; id: string; seq: number; updatedMs: number; item: GoalItem }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      `${label}: invalid JSON (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: root must be a JSON object.`);
  }
  if (parsed.schemaVersion !== 1) {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      `${label}: unsupported schemaVersion "${String(parsed.schemaVersion)}" (expected 1).`,
    );
  }
  if (!isPlainObject(parsed.repos)) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: "repos" must be an object.`);
  }

  const out: Array<{ repoId: string; id: string; seq: number; updatedMs: number; item: GoalItem }> = [];
  for (const [repoKey, list] of Object.entries(parsed.repos)) {
    if (!Array.isArray(list)) {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: repos["${repoKey}"] must be an array.`);
    }
    const seenIds = new Set<string>();
    for (let idx = 0; idx < list.length; idx++) {
      const raw = list[idx];
      const loc = `${label}: repos["${repoKey}"][${idx}]`;
      if (!isPlainObject(raw)) {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: expected an object.`);
      }
      if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: missing or invalid id.`);
      }
      if (raw.repoId !== repoKey) {
        throw new LegacyMigrationError(
          "VALIDATION_FAILED",
          `${loc}: repoId "${String(raw.repoId)}" does not match containing repo key "${repoKey}".`,
        );
      }
      if (seenIds.has(raw.id)) {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: duplicate goal id "${raw.id}".`);
      }
      seenIds.add(raw.id);
      if (typeof raw.title !== "string" || raw.title.trim().length === 0) {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: missing or invalid title.`);
      }
      if (typeof raw.note !== "string") {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: note must be a string.`);
      }
      if (raw.status !== "open" && raw.status !== "completed") {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: invalid status "${String(raw.status)}".`);
      }
      if (typeof raw.revision !== "number" || !Number.isInteger(raw.revision) || raw.revision < 1) {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: revision must be a positive integer.`);
      }
      const created = parseStrictTimestampMs(raw.createdAt, `${loc}.createdAt`);
      const updated = parseStrictTimestampMs(raw.updatedAt, `${loc}.updatedAt`);
      if (raw.completedAt !== undefined) {
        parseStrictTimestampMs(raw.completedAt, `${loc}.completedAt`);
      }
      const item: GoalItem = {
        id: raw.id,
        repoId: repoKey,
        title: raw.title,
        note: raw.note,
        status: raw.status as GoalStatus,
        revision: raw.revision,
        createdAt: created.iso,
        updatedAt: updated.iso,
        ...(typeof raw.completedAt === "string" ? { completedAt: raw.completedAt } : {}),
      };
      out.push({ repoId: repoKey, id: item.id, seq: idx, updatedMs: updated.ms, item });
    }
  }
  return out;
}

function validateSteerJson(
  rawText: string,
  label: string,
): Array<{ repoId: string; id: string; seq: number; createdMs: number; note: SteerNote }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      `${label}: invalid JSON (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: root must be a JSON object.`);
  }
  if (parsed.schemaVersion !== 1 && parsed.schemaVersion !== 2) {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      `${label}: unsupported schemaVersion "${String(parsed.schemaVersion)}" (expected 1 or 2).`,
    );
  }
  if (!isPlainObject(parsed.repos)) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: "repos" must be an object.`);
  }

  const out: Array<{ repoId: string; id: string; seq: number; createdMs: number; note: SteerNote }> = [];
  for (const [repoKey, list] of Object.entries(parsed.repos)) {
    if (!Array.isArray(list)) {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: repos["${repoKey}"] must be an array.`);
    }
    const seenIds = new Set<string>();
    for (let idx = 0; idx < list.length; idx++) {
      const raw = list[idx];
      const loc = `${label}: repos["${repoKey}"][${idx}]`;
      if (!isPlainObject(raw)) {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: expected an object.`);
      }
      if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: missing or invalid id.`);
      }
      const id = raw.id.trim();
      if (raw.repoId !== repoKey) {
        throw new LegacyMigrationError(
          "VALIDATION_FAILED",
          `${loc}: repoId "${String(raw.repoId)}" does not match containing repo key "${repoKey}".`,
        );
      }
      if (seenIds.has(id)) {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: duplicate steer note id "${id}".`);
      }
      seenIds.add(id);
      if (typeof raw.text !== "string" || raw.text.trim().length === 0) {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: missing or invalid text.`);
      }
      const created = parseStrictTimestampMs(raw.createdAt, `${loc}.createdAt`);

      let note: SteerNote;
      if (parsed.schemaVersion === 1) {
        if (raw.status === "queued") {
          note = {
            id,
            repoId: repoKey,
            text: raw.text,
            status: "pending",
            createdAt: created.iso,
            shownCount: 0,
          };
        } else if (raw.status === "delivered") {
          let lastShownAt = created.iso;
          if (raw.deliveredAt !== undefined) {
            lastShownAt = parseStrictTimestampMs(raw.deliveredAt, `${loc}.deliveredAt`).iso;
          }
          if (raw.deliveredVia !== undefined && (typeof raw.deliveredVia !== "string" || raw.deliveredVia.trim().length === 0)) {
            throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: invalid deliveredVia.`);
          }
          note = {
            id,
            repoId: repoKey,
            text: raw.text,
            status: "shown",
            createdAt: created.iso,
            lastShownAt,
            shownCount: 1,
            ...(typeof raw.deliveredVia === "string" ? { lastShownVia: raw.deliveredVia } : {}),
          };
        } else {
          throw new LegacyMigrationError(
            "VALIDATION_FAILED",
            `${loc}: unsupported v1 status "${String(raw.status)}" (expected "queued" or "delivered").`,
          );
        }
      } else {
        if (raw.status !== "pending" && raw.status !== "shown" && raw.status !== "acked") {
          throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: invalid v2 status "${String(raw.status)}".`);
        }
        if (typeof raw.shownCount !== "number" || !Number.isInteger(raw.shownCount) || raw.shownCount < 0) {
          throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: invalid shownCount.`);
        }
        if (raw.lastShownAt !== undefined) {
          parseStrictTimestampMs(raw.lastShownAt, `${loc}.lastShownAt`);
        }
        if (raw.lastShownVia !== undefined && (typeof raw.lastShownVia !== "string" || raw.lastShownVia.trim().length === 0)) {
          throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: invalid lastShownVia.`);
        }
        if (raw.ackedAt !== undefined) {
          parseStrictTimestampMs(raw.ackedAt, `${loc}.ackedAt`);
        }
        note = {
          id,
          repoId: repoKey,
          text: raw.text,
          status: raw.status as SteerStatus,
          createdAt: created.iso,
          shownCount: raw.shownCount,
          ...(typeof raw.lastShownAt === "string" ? { lastShownAt: raw.lastShownAt } : {}),
          ...(typeof raw.lastShownVia === "string" ? { lastShownVia: raw.lastShownVia } : {}),
          ...(typeof raw.ackedAt === "string" ? { ackedAt: raw.ackedAt } : {}),
        };
      }

      out.push({ repoId: repoKey, id: note.id, seq: idx, createdMs: created.ms, note });
    }
  }
  return out;
}

function validateThemeJson(rawText: string, label: string): StoredTheme {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      `${label}: invalid JSON (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: root must be a JSON object.`);
  }
  if (!isPlainObject(parsed.light)) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: "light" must be an object.`);
  }
  if (!isPlainObject(parsed.dark)) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: "dark" must be an object.`);
  }
  for (const [k, v] of Object.entries(parsed.light)) {
    if (typeof v !== "string") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: light["${k}"] must be a string.`);
    }
  }
  for (const [k, v] of Object.entries(parsed.dark)) {
    if (typeof v !== "string") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: dark["${k}"] must be a string.`);
    }
  }
  if (parsed.updatedAt !== null && typeof parsed.updatedAt !== "string") {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: "updatedAt" must be a string or null.`);
  }
  return {
    light: { ...(parsed.light as Record<string, string>) },
    dark: { ...(parsed.dark as Record<string, string>) },
    updatedAt: parsed.updatedAt,
  };
}

function validateAuditJsonl(
  rawText: string,
  label: string,
  generation: number,
  startingSeq: number,
): ValidatedAuditRow[] {
  const lines = rawText.split(/\r?\n/);
  const rows: ValidatedAuditRow[] = [];
  let seq = startingSeq;
  let lineIndex = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new LegacyMigrationError(
        "VALIDATION_FAILED",
        `${label} line ${i + 1}: malformed JSON (${err instanceof Error ? err.message : String(err)}).`,
      );
    }
    if (!isPlainObject(parsed)) {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label} line ${i + 1}: expected a JSON object.`);
    }
    const ts = parseStrictTimestampMs(parsed.ts, `${label} line ${i + 1}.ts`);
    if (typeof parsed.requestId !== "string") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label} line ${i + 1}: requestId must be a string.`);
    }
    if (typeof parsed.event !== "string") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label} line ${i + 1}: event must be a string.`);
    }
    if (typeof parsed.ok !== "boolean") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label} line ${i + 1}: ok must be a boolean.`);
    }
    if (parsed.repoId !== undefined && typeof parsed.repoId !== "string") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label} line ${i + 1}: repoId must be a string.`);
    }
    if (parsed.tool !== undefined && typeof parsed.tool !== "string") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label} line ${i + 1}: tool must be a string.`);
    }
    if (parsed.summary !== undefined && typeof parsed.summary !== "string") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label} line ${i + 1}: summary must be a string.`);
    }
    if (parsed.durationMs !== undefined && (typeof parsed.durationMs !== "number" || !Number.isFinite(parsed.durationMs))) {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label} line ${i + 1}: durationMs must be a finite number.`);
    }
    if (parsed.error !== undefined && typeof parsed.error !== "string") {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label} line ${i + 1}: error must be a string.`);
    }

    const entry = parsed as unknown as AuditEntry;
    const recordJson = JSON.stringify(entry);
    const byteSize = Buffer.byteLength(`${recordJson}\n`, "utf8");
    const repoId = typeof entry.repoId === "string" && entry.repoId ? entry.repoId : null;
    const tool = typeof entry.tool === "string" && entry.tool ? entry.tool : null;
    const ok: 0 | 1 = entry.ok === true ? 1 : 0;

    rows.push({
      seq,
      generation,
      lineIndex,
      repoId,
      tsMs: ts.ms,
      tool,
      ok,
      entry,
      recordJson,
      byteSize,
    });
    seq++;
    lineIndex++;
  }

  return rows;
}

function validateEventsHistoryJson(rawText: string, label: string): ValidatedEventRow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      `${label}: invalid JSON (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: root must be a JSON object.`);
  }
  if (!isPlainObject(parsed.outputs) || !isPlainObject(parsed.diffs)) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: expected plain objects for "outputs" and "diffs".`);
  }

  const rows: ValidatedEventRow[] = [];
  const seenOutputIds = new Set<string>();
  const seenDiffIds = new Set<string>();

  for (const [repoKey, list] of Object.entries(parsed.outputs)) {
    if (!Array.isArray(list)) {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: outputs["${repoKey}"] must be an array.`);
    }
    for (let i = 0; i < list.length; i++) {
      const raw = list[i];
      const loc = `${label}: outputs["${repoKey}"][${i}]`;
      if (!isPlainObject(raw)) {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: expected an object.`);
      }
      if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: missing or invalid id.`);
      }
      if (raw.repoId !== repoKey) {
        throw new LegacyMigrationError(
          "VALIDATION_FAILED",
          `${loc}: repoId "${String(raw.repoId)}" does not match containing repo key "${repoKey}".`,
        );
      }
      if (seenOutputIds.has(raw.id)) {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: duplicate output event id "${raw.id}".`);
      }
      seenOutputIds.add(raw.id);
      if (typeof raw.requestId !== "string") {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: requestId must be a string.`);
      }
      if (typeof raw.command !== "string") {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: command must be a string.`);
      }
      if (typeof raw.cwd !== "string") {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: cwd must be a string.`);
      }
      if (raw.exitCode !== null && (typeof raw.exitCode !== "number" || !Number.isFinite(raw.exitCode))) {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: exitCode must be a finite number or null.`);
      }
      if (typeof raw.timedOut !== "boolean" || typeof raw.overflow !== "boolean") {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: timedOut and overflow must be booleans.`);
      }
      if (typeof raw.stdout !== "string" || typeof raw.stderr !== "string") {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: stdout and stderr must be strings.`);
      }
      if (typeof raw.durationMs !== "number" || !Number.isFinite(raw.durationMs) || raw.durationMs < 0) {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: durationMs must be a non-negative finite number.`);
      }
      const ts = parseStrictTimestampMs(raw.ts, `${loc}.ts`);
      const ev: OutputEvent = {
        id: raw.id,
        requestId: raw.requestId,
        repoId: repoKey,
        command: raw.command,
        cwd: raw.cwd,
        exitCode: raw.exitCode,
        timedOut: raw.timedOut,
        overflow: raw.overflow,
        stdout: raw.stdout,
        stderr: raw.stderr,
        durationMs: raw.durationMs,
        ts: ts.iso,
      };
      const summaryJson = JSON.stringify(summarizeOutputEvent(ev));
      const payloadJson = JSON.stringify(ev);
      const byteSize = Buffer.byteLength(payloadJson, "utf8");
      rows.push({
        kind: "output",
        id: ev.id,
        repoId: ev.repoId,
        tsMs: ts.ms,
        summaryJson,
        payloadJson,
        byteSize,
      });
    }
  }

  for (const [repoKey, list] of Object.entries(parsed.diffs)) {
    if (!Array.isArray(list)) {
      throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: diffs["${repoKey}"] must be an array.`);
    }
    for (let i = 0; i < list.length; i++) {
      const raw = list[i];
      const loc = `${label}: diffs["${repoKey}"][${i}]`;
      if (!isPlainObject(raw)) {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: expected an object.`);
      }
      if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: missing or invalid id.`);
      }
      if (raw.repoId !== repoKey) {
        throw new LegacyMigrationError(
          "VALIDATION_FAILED",
          `${loc}: repoId "${String(raw.repoId)}" does not match containing repo key "${repoKey}".`,
        );
      }
      if (seenDiffIds.has(raw.id)) {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: duplicate diff event id "${raw.id}".`);
      }
      seenDiffIds.add(raw.id);
      if (typeof raw.requestId !== "string") {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: requestId must be a string.`);
      }
      if (typeof raw.path !== "string") {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: path must be a string.`);
      }
      if (raw.action !== "edit" && raw.action !== "write") {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: action must be "edit" or "write".`);
      }
      if (typeof raw.diff !== "string") {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: diff must be a string.`);
      }
      if (raw.snapshotId !== undefined && typeof raw.snapshotId !== "string") {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: snapshotId must be a string.`);
      }
      if (typeof raw.bytes !== "number" || !Number.isFinite(raw.bytes) || raw.bytes < 0) {
        throw new LegacyMigrationError("VALIDATION_FAILED", `${loc}: bytes must be a non-negative finite number.`);
      }
      const ts = parseStrictTimestampMs(raw.ts, `${loc}.ts`);
      const ev: DiffEvent = {
        id: raw.id,
        requestId: raw.requestId,
        repoId: repoKey,
        path: raw.path,
        action: raw.action,
        diff: raw.diff,
        ...(typeof raw.snapshotId === "string" ? { snapshotId: raw.snapshotId } : {}),
        bytes: raw.bytes,
        ts: ts.iso,
      };
      const summaryJson = JSON.stringify(summarizeDiffEvent(ev));
      const payloadJson = JSON.stringify(ev);
      const byteSize = Buffer.byteLength(payloadJson, "utf8");
      rows.push({
        kind: "diff",
        id: ev.id,
        repoId: ev.repoId,
        tsMs: ts.ms,
        summaryJson,
        payloadJson,
        byteSize,
      });
    }
  }

  return rows;
}

function validateSnapshotJson(
  rawText: string,
  expectedRepoId: string,
  expectedId: string,
  label: string,
): ValidatedSnapshotRow {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      `${label}: invalid JSON (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: root must be a JSON object.`);
  }
  if (typeof parsed.id !== "string" || parsed.id !== expectedId || !SAFE_SNAPSHOT_ID_RE.test(parsed.id)) {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      `${label}: snapshot id "${String(parsed.id)}" does not match filename stem "${expectedId}".`,
    );
  }
  if (typeof parsed.repoId !== "string" || parsed.repoId !== expectedRepoId) {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      `${label}: snapshot repoId "${String(parsed.repoId)}" does not match directory "${expectedRepoId}".`,
    );
  }
  if (typeof parsed.relPath !== "string" || parsed.relPath.trim().length === 0) {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: missing or invalid relPath.`);
  }
  if (typeof parsed.existed !== "boolean") {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: existed must be a boolean.`);
  }
  if (typeof parsed.originalContent !== "string") {
    throw new LegacyMigrationError("VALIDATION_FAILED", `${label}: originalContent must be a string.`);
  }
  if (!parsed.existed && parsed.originalContent !== "") {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      `${label}: snapshot with existed=false must have empty originalContent.`,
    );
  }
  const created = parseStrictTimestampMs(parsed.createdAt, `${label}.createdAt`);
  const relPath = parsed.relPath.replaceAll("\\", "/");
  const content: Uint8Array | null = parsed.existed ? Buffer.from(parsed.originalContent, "utf8") : null;
  const bytes = content ? content.byteLength : 0;
  const originalSha256 = content ? sha256HexBytes(content) : sha256HexText("");

  const summary: SnapshotSummary = {
    id: parsed.id,
    repoId: parsed.repoId,
    relPath,
    existed: parsed.existed,
    bytes,
    originalSha256,
    createdAt: created.iso,
  };

  return {
    repoId: parsed.repoId,
    id: parsed.id,
    relPath,
    existed: parsed.existed ? 1 : 0,
    createdMs: created.ms,
    summary,
    metadataJson: JSON.stringify(summary),
    content,
    originalContent: parsed.originalContent,
  };
}

async function validateArchivedPair<T>(
  archiveDir: string,
  manifestMap: Map<string, ArchiveManifestEntry>,
  primaryRelPath: string,
  bakRelPath: string,
  required: boolean,
  validator: (rawText: string, label: string) => T,
  recoveredFromBak: string[],
): Promise<{ present: false } | { present: true; value: T; sourcePath: string }> {
  const primaryEntry = manifestMap.get(primaryRelPath);
  const bakEntry = manifestMap.get(bakRelPath);
  const hasPrimary = primaryEntry?.status === "present";
  const hasBak = bakEntry?.status === "present";

  if (!hasPrimary && !hasBak) {
    if (required) {
      throw new LegacyMigrationError(
        "MISSING_REQUIRED_FILE",
        `Required legacy file "${primaryRelPath}" (and "${bakRelPath}") is missing.`,
        { path: primaryRelPath },
      );
    }
    return { present: false };
  }

  let primaryError: string | undefined;
  if (hasPrimary) {
    try {
      const text = await readFile(path.join(archiveDir, primaryRelPath), "utf8");
      const value = validator(text, primaryRelPath);
      return { present: true, value, sourcePath: primaryRelPath };
    } catch (err) {
      primaryError = err instanceof Error ? err.message : String(err);
    }
  } else {
    primaryError = `${primaryRelPath} is absent.`;
  }

  let bakError: string | undefined;
  if (hasBak) {
    try {
      const text = await readFile(path.join(archiveDir, bakRelPath), "utf8");
      const value = validator(text, bakRelPath);
      recoveredFromBak.push(primaryRelPath);
      return { present: true, value, sourcePath: bakRelPath };
    } catch (err) {
      bakError = err instanceof Error ? err.message : String(err);
    }
  } else {
    bakError = `${bakRelPath} is absent.`;
  }

  throw new LegacyMigrationError(
    "VALIDATION_FAILED",
    `Failed validating "${primaryRelPath}" (primary: ${primaryError}; backup: ${bakError}).`,
    { path: primaryRelPath, primaryError, bakError },
  );
}

async function validateAllArchivedInputs(
  archiveDir: string,
  manifest: ArchiveManifest,
): Promise<ValidatedArchiveData> {
  const manifestMap = new Map<string, ArchiveManifestEntry>();
  for (const entry of manifest.entries) {
    manifestMap.set(entry.path, entry);
  }

  const recoveredFromBak: string[] = [];
  const manifestRecordCounts = new Map<string, number>();
  const sourceFilesUsed = new Map<string, string>();

  // 1. config.json (Required)
  const cfgRes = await validateArchivedPair(
    archiveDir,
    manifestMap,
    "config.json",
    "config.json.bak",
    true,
    validateConfigJson,
    recoveredFromBak,
  );
  if (!cfgRes.present) {
    throw new LegacyMigrationError("MISSING_REQUIRED_FILE", "Required file config.json is missing.");
  }
  const config = cfgRes.value;
  const bootstrapConfig = bootstrapConfigSchema.parse({
    schemaVersion: 1,
    bindHost: config.bindHost.trim(),
    port: config.port,
  });
  manifestRecordCounts.set(cfgRes.sourcePath, RUNTIME_SETTINGS_KEYS.length);
  sourceFilesUsed.set("config", cfgRes.sourcePath);

  // 2. repos.json (Required)
  const reposRes = await validateArchivedPair(
    archiveDir,
    manifestMap,
    "repos.json",
    "repos.json.bak",
    true,
    validateReposJson,
    recoveredFromBak,
  );
  if (!reposRes.present) {
    throw new LegacyMigrationError("MISSING_REQUIRED_FILE", "Required file repos.json is missing.");
  }
  manifestRecordCounts.set(reposRes.sourcePath, reposRes.value.length);
  sourceFilesUsed.set("repos", reposRes.sourcePath);

  // 3. tokens.json (Required)
  const tokensRes = await validateArchivedPair(
    archiveDir,
    manifestMap,
    "tokens.json",
    "tokens.json.bak",
    true,
    validateTokensJson,
    recoveredFromBak,
  );
  if (!tokensRes.present) {
    throw new LegacyMigrationError("MISSING_REQUIRED_FILE", "Required file tokens.json is missing.");
  }
  manifestRecordCounts.set(
    tokensRes.sourcePath,
    1 + tokensRes.value.refreshTokens.length + tokensRes.value.accessTokens.length,
  );
  sourceFilesUsed.set("tokens", tokensRes.sourcePath);

  // 4. oauth.json (Required)
  const oauthRes = await validateArchivedPair(
    archiveDir,
    manifestMap,
    "oauth.json",
    "oauth.json.bak",
    true,
    validateOAuthJson,
    recoveredFromBak,
  );
  if (!oauthRes.present) {
    throw new LegacyMigrationError("MISSING_REQUIRED_FILE", "Required file oauth.json is missing.");
  }
  manifestRecordCounts.set(oauthRes.sourcePath, oauthRes.value.length);
  sourceFilesUsed.set("oauth", oauthRes.sourcePath);

  // 5. auth_pin.txt (Required)
  const pinEntry = manifestMap.get("auth_pin.txt");
  if (!pinEntry || pinEntry.status !== "present") {
    throw new LegacyMigrationError(
      "MISSING_REQUIRED_FILE",
      "Required legacy file \"auth_pin.txt\" is missing; refusing to generate a new PIN.",
    );
  }
  const rawPin = await readFile(path.join(archiveDir, "auth_pin.txt"), "utf8");
  const authPin = rawPin.trim();
  if (!authPin) {
    throw new LegacyMigrationError(
      "VALIDATION_FAILED",
      "Required legacy file \"auth_pin.txt\" is empty; refusing to generate a new PIN.",
    );
  }
  manifestRecordCounts.set("auth_pin.txt", 1);

  // 6. goals.json (Optional)
  const goalsRes = await validateArchivedPair(
    archiveDir,
    manifestMap,
    "goals.json",
    "goals.json.bak",
    false,
    validateGoalsJson,
    recoveredFromBak,
  );
  const goals = goalsRes.present ? goalsRes.value : [];
  if (goalsRes.present) {
    manifestRecordCounts.set(goalsRes.sourcePath, goals.length);
    sourceFilesUsed.set("goals", goalsRes.sourcePath);
  }

  // 7. steer.json (Optional)
  const steerRes = await validateArchivedPair(
    archiveDir,
    manifestMap,
    "steer.json",
    "steer.json.bak",
    false,
    validateSteerJson,
    recoveredFromBak,
  );
  const steerNotes = steerRes.present ? steerRes.value : [];
  if (steerRes.present) {
    manifestRecordCounts.set(steerRes.sourcePath, steerNotes.length);
    sourceFilesUsed.set("steer", steerRes.sourcePath);
  }

  // 8. theme.json (Optional)
  const themeRes = await validateArchivedPair(
    archiveDir,
    manifestMap,
    "theme.json",
    "theme.json.bak",
    false,
    validateThemeJson,
    recoveredFromBak,
  );
  const theme = themeRes.present ? themeRes.value : null;
  if (themeRes.present) {
    manifestRecordCounts.set(themeRes.sourcePath, 1);
    sourceFilesUsed.set("theme", themeRes.sourcePath);
  }

  // 9. audit.1.jsonl & audit.jsonl (Optional)
  const audit1Entry = manifestMap.get("audit.1.jsonl");
  const audit0Entry = manifestMap.get("audit.jsonl");
  const hasAudit1 = audit1Entry?.status === "present";
  const hasAudit0 = audit0Entry?.status === "present";
  const auditEvents: ValidatedAuditRow[] = [];
  let auditCurrentGeneration = 0;

  if (hasAudit1) {
    const raw1 = await readFile(path.join(archiveDir, "audit.1.jsonl"), "utf8");
    const gen0Rows = validateAuditJsonl(raw1, "audit.1.jsonl", 0, 1);
    auditEvents.push(...gen0Rows);
    manifestRecordCounts.set("audit.1.jsonl", gen0Rows.length);
    auditCurrentGeneration = 1;
    if (hasAudit0) {
      const raw0 = await readFile(path.join(archiveDir, "audit.jsonl"), "utf8");
      const gen1Rows = validateAuditJsonl(raw0, "audit.jsonl", 1, gen0Rows.length + 1);
      auditEvents.push(...gen1Rows);
      manifestRecordCounts.set("audit.jsonl", gen1Rows.length);
    }
  } else if (hasAudit0) {
    const raw0 = await readFile(path.join(archiveDir, "audit.jsonl"), "utf8");
    const gen0Rows = validateAuditJsonl(raw0, "audit.jsonl", 0, 1);
    auditEvents.push(...gen0Rows);
    manifestRecordCounts.set("audit.jsonl", gen0Rows.length);
    auditCurrentGeneration = 0;
  }

  // 10. events_history.json (Optional) + one-time deterministic audit-derived tool events
  const eventsRes = await validateArchivedPair(
    archiveDir,
    manifestMap,
    "events_history.json",
    "events_history.json.bak",
    false,
    validateEventsHistoryJson,
    recoveredFromBak,
  );
  const events: ValidatedEventRow[] = eventsRes.present ? [...eventsRes.value] : [];
  if (eventsRes.present) {
    manifestRecordCounts.set(eventsRes.sourcePath, eventsRes.value.length);
    sourceFilesUsed.set("events", eventsRes.sourcePath);
  }

  let auditDerivedToolEventsCount = 0;
  const seenToolIds = new Set<string>();
  for (const aRow of auditEvents) {
    if (!aRow.tool || !aRow.repoId) continue;
    const stableId = `audit:gen${aRow.generation}:line${aRow.lineIndex}`;
    if (seenToolIds.has(stableId)) {
      throw new LegacyMigrationError("VALIDATION_FAILED", `Duplicate audit-derived tool event id "${stableId}".`);
    }
    seenToolIds.add(stableId);
    const toolEv: ToolEvent = {
      id: stableId,
      requestId: aRow.entry.requestId,
      repoId: aRow.repoId,
      tool: aRow.tool,
      summary: clipText(typeof aRow.entry.summary === "string" ? aRow.entry.summary : "", 240),
      ok: Boolean(aRow.entry.ok),
      durationMs: typeof aRow.entry.durationMs === "number" ? aRow.entry.durationMs : 0,
      ts: aRow.entry.ts,
      ...(typeof aRow.entry.error === "string" && aRow.entry.error
        ? { error: clipText(aRow.entry.error, 500) }
        : {}),
    };
    const json = JSON.stringify(toolEv);
    const byteSize = Buffer.byteLength(json, "utf8");
    events.push({
      kind: "tool",
      id: stableId,
      repoId: toolEv.repoId,
      tsMs: aRow.tsMs,
      summaryJson: json,
      payloadJson: json,
      byteSize,
    });
    auditDerivedToolEventsCount++;
  }

  // 11. snapshots/<repoId>/*.json (Optional)
  const snapshots: ValidatedSnapshotRow[] = [];
  for (const entry of manifest.entries) {
    if (entry.status !== "present" || !entry.path.startsWith("snapshots/")) continue;
    const parts = entry.path.split("/");
    if (parts.length !== 3 || !parts[2]!.endsWith(".json")) {
      throw new LegacyMigrationError("VALIDATION_FAILED", `Invalid archived snapshot path "${entry.path}".`);
    }
    const repoId = parts[1]!;
    const stem = parts[2]!.slice(0, -".json".length);
    const rawText = await readFile(path.join(archiveDir, entry.path), "utf8");
    const validated = validateSnapshotJson(rawText, repoId, stem, entry.path);
    snapshots.push(validated);
    manifestRecordCounts.set(entry.path, 1);
  }

  return {
    config,
    bootstrapConfig,
    repositories: reposRes.value,
    adminToken: tokensRes.value.adminToken,
    authPin,
    oauthClients: oauthRes.value,
    refreshTokens: tokensRes.value.refreshTokens,
    accessTokens: tokensRes.value.accessTokens,
    goals,
    steerNotes,
    theme,
    auditCurrentGeneration,
    auditEvents,
    events,
    auditDerivedToolEventsCount,
    snapshots,
    recoveredFromBak,
    manifestRecordCounts,
    sourceFilesUsed,
  };
}

// ---------------------------------------------------------------------------
// Direct staging SQL import (§8.4)
// ---------------------------------------------------------------------------

async function populateStagingDatabase(
  stagingDb: GmcpDatabase,
  data: ValidatedArchiveData,
  manifest: ArchiveManifest,
  nowMs: number,
  testHooks?: MigrationFaultHook,
): Promise<MigrationCounts> {
  // 1. Settings + Secrets + Repositories + OAuth + Theme
  stagingDb.immediate(() => {
    using insertSetting = stagingDb.raw.prepare(
      "INSERT INTO settings (key, value_json) VALUES (?, ?)",
    );
    for (const key of RUNTIME_SETTINGS_KEYS) {
      insertSetting.run(key, JSON.stringify(data.config[key]));
    }

    using insertSecret = stagingDb.raw.prepare(
      "INSERT INTO app_secrets (key, value, updated_ms) VALUES (?, ?, ?)",
    );
    insertSecret.run("admin_token", data.adminToken, nowMs);
    insertSecret.run("auth_pin", data.authPin, nowMs);

    using markMeta = stagingDb.raw.prepare(
      "INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    markMeta.run("secret_initialized:admin_token", "1");
    markMeta.run("secret_initialized:auth_pin", "1");

    using insertRepo = stagingDb.raw.prepare(
      "INSERT INTO repositories (id, sort_order, record_json) VALUES (?, ?, ?)",
    );
    using insertRepoScope = stagingDb.raw.prepare(
      "INSERT INTO memory_repo_scopes (repo_id, generation) VALUES (?, ?)",
    );
    for (let i = 0; i < data.repositories.length; i++) {
      const repo = data.repositories[i]!;
      insertRepo.run(repo.id, i, JSON.stringify(repo));
      insertRepoScope.run(repo.id, Bun.randomUUIDv7());
    }

    using insertClient = stagingDb.raw.prepare(
      "INSERT INTO oauth_clients (client_id, created_ms, authorized_ms, record_json) VALUES (?, ?, ?, ?)",
    );
    for (const { clientId, client } of data.oauthClients) {
      insertClient.run(
        clientId,
        Math.trunc(client.createdAt),
        client.authorizedAt !== undefined ? Math.trunc(client.authorizedAt) : null,
        JSON.stringify(client),
      );
    }

    using insertRefresh = stagingDb.raw.prepare(
      "INSERT INTO oauth_refresh_tokens (token_hash, client_id, repo_id, read_only, expires_ms, record_json) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const { tokenHash, record } of data.refreshTokens) {
      insertRefresh.run(
        tokenHash,
        record.clientId,
        record.repoId,
        record.readOnly ? 1 : 0,
        Math.trunc(record.expiresAt),
        JSON.stringify(record),
      );
    }

    using insertAccess = stagingDb.raw.prepare(
      "INSERT INTO oauth_access_tokens (token_hash, refresh_token_id, client_id, repo_id, read_only, expires_ms, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const { tokenHash, record } of data.accessTokens) {
      insertAccess.run(
        tokenHash,
        record.refreshTokenId,
        record.clientId,
        record.repoId,
        record.readOnly ? 1 : 0,
        Math.trunc(record.expiresAt),
        JSON.stringify(record),
      );
    }

    if (data.theme) {
      using insertTheme = stagingDb.raw.prepare(
        "INSERT INTO theme (singleton, record_json) VALUES (1, ?)",
      );
      insertTheme.run(JSON.stringify(data.theme));
    }
  });

  if (testHooks?.onBoundary) {
    await testHooks.onBoundary("during_staging_import");
  }

  // 2. Goals + Steer Notes + Snapshots
  stagingDb.immediate(() => {
    using insertGoal = stagingDb.raw.prepare(
      "INSERT INTO goals (repo_id, id, seq, status, updated_ms, record_json) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const g of data.goals) {
      insertGoal.run(g.repoId, g.id, g.seq, g.item.status, g.updatedMs, JSON.stringify(g.item));
    }

    using insertSteer = stagingDb.raw.prepare(
      "INSERT INTO steer_notes (repo_id, id, seq, text, status, created_at, created_ms, last_shown_at, shown_count, last_shown_via, acked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const s of data.steerNotes) {
      insertSteer.run(
        s.repoId,
        s.id,
        s.seq,
        s.note.text,
        s.note.status,
        s.note.createdAt,
        s.createdMs,
        s.note.lastShownAt ?? null,
        s.note.shownCount,
        s.note.lastShownVia ?? null,
        s.note.ackedAt ?? null,
      );
    }

    using insertSnapshot = stagingDb.raw.prepare(
      "INSERT INTO snapshots (repo_id, id, rel_path, existed, created_ms, metadata_json, content) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const snap of data.snapshots) {
      insertSnapshot.run(
        snap.repoId,
        snap.id,
        snap.relPath,
        snap.existed,
        snap.createdMs,
        snap.metadataJson,
        snap.content,
      );
    }
  });

  // 3. Audit meta + Audit events (batched)
  const AUDIT_BATCH = 500;
  stagingDb.immediate(() => {
    using upsertMeta = stagingDb.raw.prepare(
      "INSERT INTO audit_meta (singleton, current_generation) VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET current_generation = excluded.current_generation",
    );
    upsertMeta.run(data.auditCurrentGeneration);
  });
  for (let i = 0; i < data.auditEvents.length; i += AUDIT_BATCH) {
    const batch = data.auditEvents.slice(i, i + AUDIT_BATCH);
    stagingDb.immediate(() => {
      using insertAudit = stagingDb.raw.prepare(
        "INSERT INTO audit_events (seq, generation, repo_id, ts_ms, tool, ok, record_json, byte_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const a of batch) {
        insertAudit.run(a.seq, a.generation, a.repoId, a.tsMs, a.tool, a.ok, a.recordJson, a.byteSize);
      }
    });
  }

  // 4. Events (batched, zero retention/pruning)
  const EVENTS_BATCH = 500;
  for (let i = 0; i < data.events.length; i += EVENTS_BATCH) {
    const batch = data.events.slice(i, i + EVENTS_BATCH);
    stagingDb.immediate(() => {
      using insertEvent = stagingDb.raw.prepare(
        "INSERT INTO events (kind, id, repo_id, ts_ms, summary_json, payload_json, byte_size) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      for (const ev of batch) {
        insertEvent.run(ev.kind, ev.id, ev.repoId, ev.tsMs, ev.summaryJson, ev.payloadJson, ev.byteSize);
      }
    });
  }

  // 5. Migration manifest rows (one per present archived source file)
  let manifestRows = 0;
  stagingDb.immediate(() => {
    using insertManifest = stagingDb.raw.prepare(
      "INSERT INTO migration_manifest (source_path, sha256, byte_size, record_count) VALUES (?, ?, ?, ?)",
    );
    for (const entry of manifest.entries) {
      if (entry.status !== "present" || !entry.sha256) continue;
      const recCount = data.manifestRecordCounts.get(entry.path) ?? 0;
      insertManifest.run(entry.path, entry.sha256, entry.byteSize, recCount);
      manifestRows++;
    }
  });

  return {
    settings: RUNTIME_SETTINGS_KEYS.length,
    secrets: 2,
    repositories: data.repositories.length,
    oauthClients: data.oauthClients.length,
    refreshTokens: data.refreshTokens.length,
    accessTokens: data.accessTokens.length,
    goals: data.goals.length,
    steerNotes: data.steerNotes.length,
    snapshots: data.snapshots.length,
    theme: data.theme ? 1 : 0,
    auditEvents: data.auditEvents.length,
    events: data.events.length,
    auditDerivedToolEvents: data.auditDerivedToolEventsCount,
    migrationManifest: manifestRows,
  };
}

// ---------------------------------------------------------------------------
// Tier 1 & Tier 2 verification on staging DB (§8.5)
// ---------------------------------------------------------------------------

function assertParity(condition: boolean, message: string): void {
  if (!condition) {
    throw new LegacyMigrationError("PARITY_FAILED", message);
  }
}

function verifyTier1AndTier2Parity(stagingDb: GmcpDatabase, data: ValidatedArchiveData, manifest: ArchiveManifest): void {
  // Tier 1 — Raw SQL parity (zero runtime pruning or expiry filters)
  // 1. Settings
  {
    const rows = stagingDb.raw
      .query<{ key: string; value_json: string }, []>("SELECT key, value_json FROM settings ORDER BY key ASC")
      .all();
    assertParity(rows.length === RUNTIME_SETTINGS_KEYS.length, `Tier 1 settings count mismatch: ${rows.length}.`);
    const expectedHash = sha256HexText(
      canonicalJson(
        [...RUNTIME_SETTINGS_KEYS]
          .sort(compareSqliteBinary)
          .map((k) => [k, data.config[k]]),
      ),
    );
    const actualHash = sha256HexText(
      canonicalJson(rows.map((r) => [r.key, JSON.parse(r.value_json)])),
    );
    assertParity(actualHash === expectedHash, "Tier 1 settings canonical hash mismatch.");
  }

  // 2. Secrets (compare SHA-256 only; never log plaintext)
  {
    const rows = stagingDb.raw
      .query<{ key: string; value: string }, []>("SELECT key, value FROM app_secrets ORDER BY key ASC")
      .all();
    assertParity(rows.length === 2, `Tier 1 app_secrets count mismatch: ${rows.length}.`);
    const map = new Map(rows.map((r) => [r.key, sha256HexText(r.value)]));
    assertParity(map.get("admin_token") === sha256HexText(data.adminToken), "Tier 1 admin_token hash mismatch.");
    assertParity(map.get("auth_pin") === sha256HexText(data.authPin), "Tier 1 auth_pin hash mismatch.");
  }

  // 3. Repositories
  {
    const rows = stagingDb.raw
      .query<{ id: string; sort_order: number; record_json: string }, []>(
        "SELECT id, sort_order, record_json FROM repositories ORDER BY sort_order ASC, id ASC",
      )
      .all();
    assertParity(rows.length === data.repositories.length, "Tier 1 repositories count mismatch.");
    const expectedHash = sha256HexText(
      canonicalJson(data.repositories.map((r, i) => ({ id: r.id, sortOrder: i, rec: r }))),
    );
    const actualHash = sha256HexText(
      canonicalJson(rows.map((r) => ({ id: r.id, sortOrder: r.sort_order, rec: JSON.parse(r.record_json) }))),
    );
    assertParity(actualHash === expectedHash, "Tier 1 repositories canonical hash mismatch.");
  }

  // 4. OAuth clients, refresh tokens, access tokens (including all indexed columns)
  {
    const cRows = stagingDb.raw
      .query<{ client_id: string; created_ms: number; authorized_ms: number | null; record_json: string }, []>(
        "SELECT client_id, created_ms, authorized_ms, record_json FROM oauth_clients ORDER BY client_id ASC",
      )
      .all();
    assertParity(cRows.length === data.oauthClients.length, "Tier 1 oauth_clients count mismatch.");
    const sortedClients = [...data.oauthClients].sort((a, b) => compareSqliteBinary(a.clientId, b.clientId));
    const expectedClientsHash = sha256HexText(
      canonicalJson(
        sortedClients.map((c) => [
          c.clientId,
          Math.trunc(c.client.createdAt),
          c.client.authorizedAt !== undefined ? Math.trunc(c.client.authorizedAt) : null,
          c.client,
        ]),
      ),
    );
    const actualClientsHash = sha256HexText(
      canonicalJson(
        cRows.map((r) => [r.client_id, r.created_ms, r.authorized_ms, JSON.parse(r.record_json)]),
      ),
    );
    assertParity(actualClientsHash === expectedClientsHash, "Tier 1 oauth_clients canonical hash mismatch.");

    const rRows = stagingDb.raw
      .query<
        {
          token_hash: string;
          client_id: string | null;
          repo_id: string | null;
          read_only: number;
          expires_ms: number;
          record_json: string;
        },
        []
      >(
        "SELECT token_hash, client_id, repo_id, read_only, expires_ms, record_json FROM oauth_refresh_tokens ORDER BY token_hash ASC",
      )
      .all();
    assertParity(rRows.length === data.refreshTokens.length, "Tier 1 oauth_refresh_tokens count mismatch.");
    const sortedRefresh = [...data.refreshTokens].sort((a, b) => compareSqliteBinary(a.tokenHash, b.tokenHash));
    const expectedRefreshHash = sha256HexText(
      canonicalJson(
        sortedRefresh.map((r) => [
          r.tokenHash,
          r.record.clientId ?? null,
          r.record.repoId ?? null,
          r.record.readOnly ? 1 : 0,
          Math.trunc(r.record.expiresAt),
          r.record,
        ]),
      ),
    );
    const actualRefreshHash = sha256HexText(
      canonicalJson(
        rRows.map((r) => [
          r.token_hash,
          r.client_id,
          r.repo_id,
          r.read_only,
          r.expires_ms,
          JSON.parse(r.record_json),
        ]),
      ),
    );
    assertParity(actualRefreshHash === expectedRefreshHash, "Tier 1 oauth_refresh_tokens canonical hash mismatch.");

    const aRows = stagingDb.raw
      .query<
        {
          token_hash: string;
          refresh_token_id: string;
          client_id: string | null;
          repo_id: string | null;
          read_only: number;
          expires_ms: number;
          record_json: string;
        },
        []
      >(
        "SELECT token_hash, refresh_token_id, client_id, repo_id, read_only, expires_ms, record_json FROM oauth_access_tokens ORDER BY token_hash ASC",
      )
      .all();
    assertParity(aRows.length === data.accessTokens.length, "Tier 1 oauth_access_tokens count mismatch.");
    const sortedAccess = [...data.accessTokens].sort((a, b) => compareSqliteBinary(a.tokenHash, b.tokenHash));
    const expectedAccessHash = sha256HexText(
      canonicalJson(
        sortedAccess.map((a) => [
          a.tokenHash,
          a.record.refreshTokenId,
          a.record.clientId ?? null,
          a.record.repoId ?? null,
          a.record.readOnly ? 1 : 0,
          Math.trunc(a.record.expiresAt),
          a.record,
        ]),
      ),
    );
    const actualAccessHash = sha256HexText(
      canonicalJson(
        aRows.map((r) => [
          r.token_hash,
          r.refresh_token_id,
          r.client_id,
          r.repo_id,
          r.read_only,
          r.expires_ms,
          JSON.parse(r.record_json),
        ]),
      ),
    );
    assertParity(actualAccessHash === expectedAccessHash, "Tier 1 oauth_access_tokens canonical hash mismatch.");
  }

  // 5. Goals (order + status + updated_ms + hash)
  {
    const gRows = stagingDb.raw
      .query<{ repo_id: string; id: string; seq: number; status: string; updated_ms: number; record_json: string }, []>(
        "SELECT repo_id, id, seq, status, updated_ms, record_json FROM goals ORDER BY repo_id ASC, seq ASC, id ASC",
      )
      .all();
    assertParity(gRows.length === data.goals.length, "Tier 1 goals count mismatch.");
    const sortedExpected = [...data.goals].sort((a, b) =>
      compareSqliteBinary(a.repoId, b.repoId) || a.seq - b.seq || compareSqliteBinary(a.id, b.id),
    );
    const expectedHash = sha256HexText(
      canonicalJson(sortedExpected.map((g) => [g.repoId, g.id, g.seq, g.item.status, g.updatedMs, g.item])),
    );
    const actualHash = sha256HexText(
      canonicalJson(gRows.map((r) => [r.repo_id, r.id, r.seq, r.status, r.updated_ms, JSON.parse(r.record_json)])),
    );
    assertParity(actualHash === expectedHash, "Tier 1 goals canonical hash mismatch.");
  }

  // 6. Steer notes (order + status + created_ms + overflow preserved)
  {
    const sRows = stagingDb.raw
      .query<{
        repo_id: string;
        id: string;
        seq: number;
        text: string;
        status: string;
        created_at: string;
        created_ms: number;
        last_shown_at: string | null;
        shown_count: number;
        last_shown_via: string | null;
        acked_at: string | null;
      }, []>(
        "SELECT repo_id, id, seq, text, status, created_at, created_ms, last_shown_at, shown_count, last_shown_via, acked_at FROM steer_notes ORDER BY repo_id ASC, seq ASC, id ASC",
      )
      .all();
    assertParity(sRows.length === data.steerNotes.length, "Tier 1 steer_notes count mismatch.");
    const sortedExpected = [...data.steerNotes].sort((a, b) =>
      compareSqliteBinary(a.repoId, b.repoId) || a.seq - b.seq || compareSqliteBinary(a.id, b.id),
    );
    const expectedHash = sha256HexText(
      canonicalJson(
        sortedExpected.map((s) => [
          s.repoId,
          s.id,
          s.seq,
          s.note.text,
          s.note.status,
          s.note.createdAt,
          s.createdMs,
          s.note.lastShownAt ?? null,
          s.note.shownCount,
          s.note.lastShownVia ?? null,
          s.note.ackedAt ?? null,
        ]),
      ),
    );
    const actualHash = sha256HexText(
      canonicalJson(
        sRows.map((r) => [
          r.repo_id,
          r.id,
          r.seq,
          r.text,
          r.status,
          r.created_at,
          r.created_ms,
          r.last_shown_at,
          r.shown_count,
          r.last_shown_via,
          r.acked_at,
        ]),
      ),
    );
    assertParity(actualHash === expectedHash, "Tier 1 steer_notes canonical hash mismatch.");
  }

  // 7. Theme
  {
    const tRows = stagingDb.raw
      .query<{ record_json: string }, []>("SELECT record_json FROM theme WHERE singleton = 1")
      .all();
    if (data.theme === null) {
      assertParity(tRows.length === 0, "Tier 1 theme should be absent when theme.json is absent.");
    } else {
      assertParity(tRows.length === 1, "Tier 1 theme row missing.");
      assertParity(
        canonicalJson(JSON.parse(tRows[0]!.record_json)) === canonicalJson(data.theme),
        "Tier 1 theme canonical hash mismatch.",
      );
    }
  }

  // 8. Audit meta + audit_events (including all indexed columns: repo_id, ts_ms, tool, ok)
  {
    const metaRow = stagingDb.raw
      .query<{ current_generation: number }, []>("SELECT current_generation FROM audit_meta WHERE singleton = 1")
      .get();
    assertParity(
      metaRow?.current_generation === data.auditCurrentGeneration,
      `Tier 1 audit_meta.current_generation mismatch (got ${String(metaRow?.current_generation)}, expected ${data.auditCurrentGeneration}).`,
    );
    const aRows = stagingDb.raw
      .query<
        {
          seq: number;
          generation: number;
          repo_id: string | null;
          ts_ms: number;
          tool: string | null;
          ok: number;
          record_json: string;
          byte_size: number;
        },
        []
      >(
        "SELECT seq, generation, repo_id, ts_ms, tool, ok, record_json, byte_size FROM audit_events ORDER BY seq ASC",
      )
      .all();
    assertParity(aRows.length === data.auditEvents.length, "Tier 1 audit_events count mismatch.");
    const expectedHash = sha256HexText(
      canonicalJson(
        data.auditEvents.map((a) => [a.seq, a.generation, a.repoId, a.tsMs, a.tool, a.ok, a.byteSize, a.entry]),
      ),
    );
    const actualHash = sha256HexText(
      canonicalJson(
        aRows.map((r) => [
          r.seq,
          r.generation,
          r.repo_id,
          r.ts_ms,
          r.tool,
          r.ok,
          r.byte_size,
          JSON.parse(r.record_json),
        ]),
      ),
    );
    assertParity(actualHash === expectedHash, "Tier 1 audit_events canonical hash mismatch.");
  }

  // 9. Events (raw SQL including expired rows + summary_json + ts_ms — zero pruning)
  {
    const eRows = stagingDb.raw
      .query<
        {
          kind: string;
          id: string;
          repo_id: string;
          ts_ms: number;
          byte_size: number;
          summary_json: string;
          payload_json: string;
        },
        []
      >(
        "SELECT kind, id, repo_id, ts_ms, byte_size, summary_json, payload_json FROM events ORDER BY kind ASC, id ASC",
      )
      .all();
    assertParity(eRows.length === data.events.length, "Tier 1 events count mismatch.");
    const sortedExpected = [...data.events].sort(
      (a, b) => compareSqliteBinary(a.kind, b.kind) || compareSqliteBinary(a.id, b.id),
    );
    const expectedBytes = sortedExpected.reduce((acc, e) => acc + e.byteSize, 0);
    const actualBytes = eRows.reduce((acc, e) => acc + e.byte_size, 0);
    assertParity(actualBytes === expectedBytes, `Tier 1 events total bytes mismatch (${actualBytes} vs ${expectedBytes}).`);
    const expectedHash = sha256HexText(
      canonicalJson(
        sortedExpected.map((e) => [
          e.kind,
          e.id,
          e.repoId,
          e.tsMs,
          e.byteSize,
          JSON.parse(e.summaryJson),
          JSON.parse(e.payloadJson),
        ]),
      ),
    );
    const actualHash = sha256HexText(
      canonicalJson(
        eRows.map((r) => [
          r.kind,
          r.id,
          r.repo_id,
          r.ts_ms,
          r.byte_size,
          JSON.parse(r.summary_json),
          JSON.parse(r.payload_json),
        ]),
      ),
    );
    assertParity(actualHash === expectedHash, "Tier 1 events canonical hash mismatch.");
  }

  // 10. Snapshots (all indexed columns + BLOB vs NULL, exact byte length & SHA-256)
  {
    const sRows = stagingDb.raw
      .query<{
        repo_id: string;
        id: string;
        rel_path: string;
        existed: number;
        created_ms: number;
        metadata_json: string;
        content: Uint8Array | null;
      }, []>(
        "SELECT repo_id, id, rel_path, existed, created_ms, metadata_json, content FROM snapshots ORDER BY repo_id ASC, id ASC",
      )
      .all();
    assertParity(sRows.length === data.snapshots.length, "Tier 1 snapshots count mismatch.");
    const sortedExpected = [...data.snapshots].sort((a, b) =>
      compareSqliteBinary(a.repoId, b.repoId) || compareSqliteBinary(a.id, b.id),
    );
    for (let i = 0; i < sortedExpected.length; i++) {
      const exp = sortedExpected[i]!;
      const act = sRows[i]!;
      assertParity(act.repo_id === exp.repoId && act.id === exp.id, "Tier 1 snapshot key mismatch.");
      assertParity(
        act.rel_path === exp.relPath && act.created_ms === exp.createdMs,
        `Tier 1 snapshot indexed rel_path/created_ms mismatch for ${exp.repoId}/${exp.id}.`,
      );
      assertParity(act.existed === exp.existed, `Tier 1 snapshot existed mismatch for ${exp.repoId}/${exp.id}.`);
      assertParity(
        canonicalJson(JSON.parse(act.metadata_json)) === canonicalJson(exp.summary),
        `Tier 1 snapshot metadata mismatch for ${exp.repoId}/${exp.id}.`,
      );
      if (exp.existed === 0) {
        assertParity(act.content === null, `Tier 1 snapshot ${exp.repoId}/${exp.id} expected NULL BLOB.`);
      } else {
        assertParity(act.content !== null, `Tier 1 snapshot ${exp.repoId}/${exp.id} expected non-NULL BLOB.`);
        assertParity(
          act.content!.byteLength === exp.content!.byteLength,
          `Tier 1 snapshot ${exp.repoId}/${exp.id} BLOB byteLength mismatch.`,
        );
        assertParity(
          sha256HexBytes(act.content!) === exp.summary.originalSha256,
          `Tier 1 snapshot ${exp.repoId}/${exp.id} BLOB SHA-256 mismatch.`,
        );
      }
    }
  }

  // 11. Migration manifest table parity (full row-by-row path, sha256, byte_size, record_count)
  {
    const presentArchiveEntries = manifest.entries
      .filter((e) => e.status === "present")
      .sort((a, b) => compareSqliteBinary(a.path, b.path));
    const mRows = stagingDb.raw
      .query<{ source_path: string; sha256: string; byte_size: number; record_count: number }, []>(
        "SELECT source_path, sha256, byte_size, record_count FROM migration_manifest ORDER BY source_path ASC",
      )
      .all();
    assertParity(mRows.length === presentArchiveEntries.length, "Tier 1 migration_manifest count mismatch.");
    const expectedManifestHash = sha256HexText(
      canonicalJson(
        presentArchiveEntries.map((e) => [
          e.path,
          e.sha256,
          e.byteSize,
          data.manifestRecordCounts.get(e.path) ?? 0,
        ]),
      ),
    );
    const actualManifestHash = sha256HexText(
      canonicalJson(mRows.map((r) => [r.source_path, r.sha256, r.byte_size, r.record_count])),
    );
    assertParity(actualManifestHash === expectedManifestHash, "Tier 1 migration_manifest record hash mismatch.");
  }

  // Tier 2 — Indexed-column consistency + indexed timestamps + SQLite structural integrity
  const consistency = validateStoreRecordConsistency(stagingDb);
  if (!consistency.ok) {
    throw new LegacyMigrationError(
      "PARITY_FAILED",
      `Tier 2 indexed-column consistency failed: ${consistency.errors.join("; ")}`,
    );
  }
  // Verify indexed timestamps & summary consistency on goals, steer_notes, audit_events, and events
  {
    for (const row of stagingDb.raw
      .query<{ repo_id: string; id: string; updated_ms: number; record_json: string }, []>(
        "SELECT repo_id, id, updated_ms, record_json FROM goals",
      )
      .all()) {
      const parsed = JSON.parse(row.record_json) as GoalItem;
      const expectedMs = Date.parse(parsed.updatedAt);
      assertParity(
        Number.isFinite(expectedMs) && Math.trunc(expectedMs) === row.updated_ms,
        `Tier 2 goals(${row.repo_id}/${row.id}) updated_ms disagrees with record_json.updatedAt.`,
      );
    }
    for (const row of stagingDb.raw
      .query<{ repo_id: string; id: string; created_at: string; created_ms: number }, []>(
        "SELECT repo_id, id, created_at, created_ms FROM steer_notes",
      )
      .all()) {
      const expectedMs = Date.parse(row.created_at);
      assertParity(
        Number.isFinite(expectedMs) && Math.trunc(expectedMs) === row.created_ms,
        `Tier 2 steer_notes(${row.repo_id}/${row.id}) created_ms disagrees with created_at.`,
      );
    }
    for (const row of stagingDb.raw
      .query<{ seq: number; ts_ms: number; record_json: string }, []>(
        "SELECT seq, ts_ms, record_json FROM audit_events",
      )
      .all()) {
      const parsed = JSON.parse(row.record_json) as AuditEntry;
      const expectedMs = Date.parse(parsed.ts);
      assertParity(
        Number.isFinite(expectedMs) && Math.trunc(expectedMs) === row.ts_ms,
        `Tier 2 audit_events(seq=${row.seq}) ts_ms disagrees with record_json.ts.`,
      );
    }
    for (const row of stagingDb.raw
      .query<{ kind: string; id: string; ts_ms: number; summary_json: string; payload_json: string }, []>(
        "SELECT kind, id, ts_ms, summary_json, payload_json FROM events",
      )
      .all()) {
      const parsed = JSON.parse(row.payload_json) as { ts?: string };
      const expectedMs = typeof parsed.ts === "string" ? Date.parse(parsed.ts) : Number.NaN;
      assertParity(
        Number.isFinite(expectedMs) && Math.trunc(expectedMs) === row.ts_ms,
        `Tier 2 events(${row.kind}/${row.id}) ts_ms disagrees with payload_json.ts.`,
      );
      const expectedSummary =
        row.kind === "output"
          ? summarizeOutputEvent(parsed as OutputEvent)
          : row.kind === "diff"
            ? summarizeDiffEvent(parsed as DiffEvent)
            : parsed;
      assertParity(
        canonicalJson(JSON.parse(row.summary_json)) === canonicalJson(expectedSummary),
        `Tier 2 events(${row.kind}/${row.id}) summary_json disagrees with payload_json.`,
      );
    }
  }
  const integrityRow = stagingDb.raw.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get();
  if (integrityRow?.integrity_check !== "ok") {
    throw new LegacyMigrationError(
      "PARITY_FAILED",
      `Tier 2 PRAGMA integrity_check failed: ${String(integrityRow?.integrity_check)}`,
    );
  }
  const fkRows = stagingDb.raw.query<Record<string, unknown>, []>("PRAGMA foreign_key_check").all();
  if (fkRows.length > 0) {
    throw new LegacyMigrationError(
      "PARITY_FAILED",
      `Tier 2 PRAGMA foreign_key_check failed with ${fkRows.length} violation(s).`,
    );
  }
}

// ---------------------------------------------------------------------------
// Tier 3 — Isolated runtime DTO parity on a scratch DB copy (§8.5.3 + Clarification #3)
// ---------------------------------------------------------------------------

async function verifyTier3RuntimeParityOnScratchDb(
  dataDir: string,
  stagingDir: string,
  stagingDbPath: string,
  lock: DataDirLock,
  data: ValidatedArchiveData,
): Promise<void> {
  const scratchDbPath = path.join(stagingDir, `parity-scratch-${Bun.randomUUIDv7()}.sqlite`);
  await copyFile(stagingDbPath, scratchDbPath);

  let scratchDb: GmcpDatabase | null = null;
  try {
    scratchDb = GmcpDatabase.open({
      dataDir,
      dbPath: scratchDbPath,
      mode: "existing",
      lock,
      registerMemoryPressure: false,
    });

    // 1. Settings & Bootstrap composition (including mutating .load() safely on scratch DB)
    const settingsStore = new SqliteSettingsStore(scratchDb);
    await settingsStore.load();
    const composed = settingsStore.composeConfig(data.bootstrapConfig, {});
    assertParity(composed.port === data.bootstrapConfig.port, "Tier 3 composed config port mismatch.");
    assertParity(composed.bindHost === data.bootstrapConfig.bindHost, "Tier 3 composed config bindHost mismatch.");
    for (const key of RUNTIME_SETTINGS_KEYS) {
      if (key === "allowedRedirectHosts") {
        const expectedHosts = [...data.config.allowedRedirectHosts];
        for (const h of DEFAULT_CONFIG.allowedRedirectHosts) {
          if (!expectedHosts.includes(h)) expectedHosts.push(h);
        }
        assertParity(
          canonicalJson(composed.allowedRedirectHosts) === canonicalJson(expectedHosts),
          "Tier 3 composed config allowedRedirectHosts mismatch.",
        );
      } else {
        assertParity(
          canonicalJson(composed[key]) === canonicalJson(data.config[key]),
          `Tier 3 composed config setting "${key}" mismatch.`,
        );
      }
    }

    // 2. Secrets (including verbatim adminToken validation without trimming)
    const secretsStore = new SqliteSecretsStore(scratchDb);
    assertParity(await secretsStore.validateAdminToken(data.adminToken), "Tier 3 admin token validation failed.");
    assertParity(
      !(await secretsStore.validateAdminToken(`${data.adminToken}x`)),
      "Tier 3 admin token validation accepted mutated token.",
    );
    if (data.adminToken !== data.adminToken.trim()) {
      assertParity(
        !(await secretsStore.validateAdminToken(data.adminToken.trim())),
        "Tier 3 admin token validation accepted trimmed variant instead of verbatim token.",
      );
    }
    assertParity(
      sha256HexText(secretsStore.getSecret("auth_pin") ?? "") === sha256HexText(data.authPin),
      "Tier 3 auth_pin read mismatch.",
    );

    // 3. Repositories
    const repoStore = new SqliteRepoRegistryStore(scratchDb);
    const loadedRegistry = await repoStore.load();
    const loadedRepos = loadedRegistry.repos;
    assertParity(loadedRepos.length === data.repositories.length, "Tier 3 repo list length mismatch.");
    assertParity(
      canonicalJson(loadedRepos) === canonicalJson(data.repositories),
      "Tier 3 repositories DTO parity mismatch.",
    );

    // 4. OAuth clients & Tokens (full DTO parity + live authentication behavior on scratch DB)
    const oauthStore = new SqliteOAuthStore(scratchDb);
    await oauthStore.load();
    const clientSummaries = await oauthStore.listClients();
    assertParity(clientSummaries.length === data.oauthClients.length, "Tier 3 oauth client count mismatch.");
    const expectedClientSummaries = [...data.oauthClients]
      .sort((a, b) => Math.trunc(b.client.createdAt) - Math.trunc(a.client.createdAt) || compareSqliteBinary(a.clientId, b.clientId))
      .map(({ clientId, client }) => ({
        clientId,
        redirectUris: [...client.redirectUris],
        createdAt: client.createdAt,
        ...(client.authorizedAt !== undefined ? { authorizedAt: client.authorizedAt } : {}),
        ...(client.clientName ? { clientName: client.clientName } : {}),
        ...(client.tokenEndpointAuthMethod ? { tokenEndpointAuthMethod: client.tokenEndpointAuthMethod } : {}),
      }));
    assertParity(
      canonicalJson(clientSummaries) === canonicalJson(expectedClientSummaries),
      "Tier 3 oauth client summary DTO mismatch.",
    );
    for (const { clientId, client } of data.oauthClients) {
      const fetched = await oauthStore.getClient(clientId);
      assertParity(
        fetched !== null && canonicalJson(fetched) === canonicalJson(client),
        `Tier 3 oauth getClient("${clientId}") DTO mismatch.`,
      );
    }

    const tokenStore = new SqliteTokenStore(scratchDb);
    // Validate expired raw legacy access tokens BEFORE load() prunes them
    const preLoadNow = Date.now();
    for (const entry of data.accessTokens) {
      if (entry.rawToken && entry.record.expiresAt <= preLoadNow) {
        const res = await tokenStore.validateAccessToken(entry.rawToken, {
          repoId: entry.record.repoId,
          readOnlyRoute: entry.record.readOnly,
        });
        assertParity(
          !res.ok && res.reason === "expired",
          `Tier 3 expired raw access token (${entry.tokenHash.slice(0, 12)}) did not fail with reason="expired".`,
        );
      }
    }

    await tokenStore.load();
    const nowForSummary = Date.now();
    const tokenSummaries = await tokenStore.listSummaries();
    const expectedActiveAccess = data.accessTokens.filter((t) => t.record.expiresAt > nowForSummary);
    const expectedActiveRefresh = data.refreshTokens.filter((t) => t.record.expiresAt > nowForSummary);
    const expectedSummaries = [
      ...expectedActiveAccess.map((t) => ({
        id: t.tokenHash.slice(0, 12),
        kind: "access" as const,
        clientId: t.record.clientId,
        repoId: t.record.repoId,
        readOnly: t.record.readOnly,
        resource: t.record.resource,
        expiresAt: t.record.expiresAt,
      })),
      ...expectedActiveRefresh.map((t) => ({
        id: t.tokenHash.slice(0, 12),
        kind: "refresh" as const,
        clientId: t.record.clientId,
        repoId: t.record.repoId,
        readOnly: t.record.readOnly,
        resource: t.record.resource,
        expiresAt: t.record.expiresAt,
      })),
    ];
    const sortTokenSummaries = <T extends { expiresAt: number; kind: string; id: string }>(arr: T[]): T[] =>
      [...arr].sort(
        (a, b) => a.expiresAt - b.expiresAt || compareSqliteBinary(a.kind, b.kind) || compareSqliteBinary(a.id, b.id),
      );
    assertParity(
      tokenSummaries.length === expectedSummaries.length &&
        canonicalJson(sortTokenSummaries(tokenSummaries)) === canonicalJson(sortTokenSummaries(expectedSummaries)),
      `Tier 3 token summary DTO mismatch (got ${tokenSummaries.length}, expected ${expectedSummaries.length}).`,
    );

    const tokenData = await tokenStore.getData();
    const expectedAccessObj: Record<string, StoredAccessToken> = {};
    for (const t of expectedActiveAccess) expectedAccessObj[t.tokenHash] = t.record;
    const expectedRefreshObj: Record<string, StoredRefreshToken> = {};
    for (const t of expectedActiveRefresh) expectedRefreshObj[t.tokenHash] = t.record;
    assertParity(
      canonicalJson(tokenData.accessTokens) === canonicalJson(expectedAccessObj) &&
        canonicalJson(tokenData.refreshTokens) === canonicalJson(expectedRefreshObj),
      "Tier 3 tokenStore.getData() active token map mismatch.",
    );

    // Exercise live access-token authentication & binding checks on raw legacy tokens
    for (const entry of expectedActiveAccess) {
      if (!entry.rawToken) continue;
      const validRes = await tokenStore.validateAccessToken(entry.rawToken, {
        repoId: entry.record.repoId,
        readOnlyRoute: entry.record.readOnly,
      });
      assertParity(
        validRes.ok && canonicalJson(validRes.record) === canonicalJson(entry.record),
        `Tier 3 active raw access token (${entry.tokenHash.slice(0, 12)}) failed validateAccessToken().`,
      );
      if (entry.record.readOnly) {
        const writeBlocked = await tokenStore.validateAccessToken(entry.rawToken, {
          repoId: entry.record.repoId,
          readOnlyRoute: false,
        });
        assertParity(
          !writeBlocked.ok && writeBlocked.reason === "write_forbidden",
          `Tier 3 readOnly raw access token (${entry.tokenHash.slice(0, 12)}) was not blocked on writable route.`,
        );
      }
    }
    // Exercise live refresh-token exchange on scratch DB for active raw refresh tokens with active principals
    const enabledRepoIds = new Set(data.repositories.filter((r) => r.enabled).map((r) => r.id));
    const activeClientIds = new Set(data.oauthClients.map((c) => c.clientId));
    let testedRefreshCount = 0;
    for (const entry of expectedActiveRefresh) {
      if (!entry.rawToken || testedRefreshCount >= 2) continue;
      const clientActive = entry.record.clientId === null || activeClientIds.has(entry.record.clientId);
      const repoActive = entry.record.repoId === null || enabledRepoIds.has(entry.record.repoId);
      if (!clientActive || !repoActive) continue;
      const refreshed = await tokenStore.refreshAccessToken(entry.rawToken, {
        clientId: entry.record.clientId,
        ...(entry.record.resource !== null ? { resource: entry.record.resource } : {}),
      });
      assertParity(
        refreshed !== null && refreshed.refreshToken === entry.rawToken && refreshed.accessToken.startsWith("at_"),
        `Tier 3 active raw refresh token (${entry.tokenHash.slice(0, 12)}) failed refreshAccessToken().`,
      );
      testedRefreshCount++;
    }

    // 5. Goals (full paginated contents per repo)
    const goalsStore = new SqliteGoalsStore(scratchDb);
    await goalsStore.load();
    const goalsByRepo = new Map<string, GoalItem[]>();
    for (const g of [...data.goals].sort((a, b) => a.seq - b.seq)) {
      const arr = goalsByRepo.get(g.repoId) ?? [];
      arr.push(g.item);
      goalsByRepo.set(g.repoId, arr);
    }
    for (const [repoId, expectedGoals] of goalsByRepo) {
      const collected: GoalItem[] = [];
      let cursor: string | undefined;
      let pageGuard = 0;
      while (pageGuard++ < 100) {
        const page = await goalsStore.list(repoId, { limit: 200, cursor });
        assertParity(page.total === expectedGoals.length, `Tier 3 goals total mismatch for repo "${repoId}".`);
        collected.push(...page.goals);
        if (!page.truncated || !page.nextCursor) break;
        cursor = page.nextCursor;
      }
      assertParity(
        collected.length === expectedGoals.length && canonicalJson(collected) === canonicalJson(expectedGoals),
        `Tier 3 goals paginated content parity mismatch for repo "${repoId}".`,
      );
    }

    // 6. Steer notes (full DTO & counts parity per repo)
    const steerStore = new SqliteSteerStore(scratchDb);
    await steerStore.load();
    const steerByRepo = new Map<string, SteerNote[]>();
    for (const s of [...data.steerNotes].sort((a, b) => a.seq - b.seq)) {
      const arr = steerByRepo.get(s.repoId) ?? [];
      arr.push(s.note);
      steerByRepo.set(s.repoId, arr);
    }
    for (const [repoId, expectedNotes] of steerByRepo) {
      const listRes = await steerStore.list(repoId);
      assertParity(
        listRes.notes.length === expectedNotes.length && canonicalJson(listRes.notes) === canonicalJson(expectedNotes),
        `Tier 3 steer notes content parity mismatch for repo "${repoId}".`,
      );
      const expPending = expectedNotes.filter((n) => n.status === "pending").length;
      const expShown = expectedNotes.filter((n) => n.status === "shown").length;
      const expAcked = expectedNotes.filter((n) => n.status === "acked").length;
      assertParity(
        listRes.pendingCount === expPending &&
          listRes.shownCount === expShown &&
          listRes.ackedCount === expAcked &&
          listRes.unackedCount === expPending + expShown,
        `Tier 3 steer notes counts mismatch for repo "${repoId}".`,
      );
    }

    // 7. Snapshots (respect runtime list() cap of 50 while verifying ALL unlimited imported snapshots via get())
    const snapshotStore = new SqliteSnapshotStore(scratchDb);
    const snapsByRepo = new Map<string, ValidatedSnapshotRow[]>();
    for (const snap of data.snapshots) {
      const arr = snapsByRepo.get(snap.repoId) ?? [];
      arr.push(snap);
      snapsByRepo.set(snap.repoId, arr);
    }
    for (const [repoId, expectedSnaps] of snapsByRepo) {
      const sortedSnaps = [...expectedSnaps].sort(
        (a, b) => b.createdMs - a.createdMs || compareSqliteBinary(b.id, a.id),
      );
      const expectedListedSummaries = sortedSnaps.slice(0, RUNTIME_SNAPSHOT_LIST_CAP).map((s) => s.summary);
      const listed = await snapshotStore.list(repoId, {
        limit: Math.max(RUNTIME_SNAPSHOT_LIST_CAP, expectedSnaps.length),
      });
      assertParity(
        listed.length === expectedListedSummaries.length &&
          canonicalJson(listed) === canonicalJson(expectedListedSummaries),
        `Tier 3 snapshots list parity mismatch for "${repoId}" (got ${listed.length}, expected ${expectedListedSummaries.length}).`,
      );
      for (const exp of expectedSnaps) {
        const fetched: SnapshotRecord | null = await snapshotStore.get(repoId, exp.id);
        assertParity(fetched !== null, `Tier 3 snapshot get() returned null for ${repoId}/${exp.id}.`);
        const bytesMatch =
          exp.existed === 0
            ? fetched!.originalBytes === null && fetched!.bytes === 0
            : fetched!.originalBytes !== null &&
              exp.content !== null &&
              Buffer.compare(fetched!.originalBytes, exp.content) === 0 &&
              fetched!.bytes === exp.content.byteLength;
        assertParity(
          fetched!.existed === (exp.existed === 1) &&
            bytesMatch &&
            fetched!.originalSha256 === exp.summary.originalSha256,
          `Tier 3 snapshot raw-byte parity mismatch for ${repoId}/${exp.id}.`,
        );
      }
    }

    // 8. Theme
    const themeStore = new SqliteThemeStore(scratchDb);
    const loadedTheme = themeStore.get();
    if (data.theme) {
      assertParity(canonicalJson(loadedTheme) === canonicalJson(data.theme), "Tier 3 theme DTO mismatch.");
    }

    // 9. Audit log
    const auditLog = new SqliteAuditLog(scratchDb, () => data.config.limits.maxAuditFileBytes);
    const currentGenRows = data.auditEvents.filter((a) => a.generation === data.auditCurrentGeneration);
    const AUDIT_QUERY_LIMIT = 2000;
    const AUDIT_QUERY_BUDGET = 524_288;
    const expectedQueriedEntries: AuditEntry[] = [];
    let expectedQueryBytes = 0;
    for (let i = currentGenRows.length - 1; i >= 0; i--) {
      const row = currentGenRows[i]!;
      if (expectedQueryBytes + row.byteSize > AUDIT_QUERY_BUDGET) break;
      expectedQueryBytes += row.byteSize;
      expectedQueriedEntries.push(row.entry);
      if (expectedQueriedEntries.length >= AUDIT_QUERY_LIMIT) break;
    }
    const queriedAudit = await auditLog.query({ limit: AUDIT_QUERY_LIMIT }, AUDIT_QUERY_BUDGET);
    assertParity(
      queriedAudit.length === expectedQueriedEntries.length &&
        canonicalJson(queriedAudit) === canonicalJson(expectedQueriedEntries),
      `Tier 3 audit query DTO mismatch for current generation (got ${queriedAudit.length}, expected ${expectedQueriedEntries.length}).`,
    );

    const AUDIT_TAIL_BUDGET = 1024 * 1024;
    const tailedAudit = await auditLog.tail(AUDIT_TAIL_BUDGET);
    if (currentGenRows.length === 0) {
      assertParity(tailedAudit === "", "Tier 3 audit tail expected empty string when current generation is empty.");
    } else {
      const expectedLinesDesc: string[] = [];
      let tailBytes = 0;
      for (let i = currentGenRows.length - 1; i >= 0; i--) {
        const row = currentGenRows[i]!;
        expectedLinesDesc.push(row.recordJson);
        tailBytes += row.byteSize;
        if (tailBytes >= AUDIT_TAIL_BUDGET) break;
      }
      const fullTail = `${expectedLinesDesc.reverse().join("\n")}\n`;
      const fullBuf = Buffer.from(fullTail, "utf8");
      const expectedTail =
        fullBuf.length <= AUDIT_TAIL_BUDGET
          ? fullTail
          : fullBuf.subarray(fullBuf.length - AUDIT_TAIL_BUDGET).toString("utf8");
      assertParity(tailedAudit === expectedTail, "Tier 3 audit tail content mismatch for current generation.");
    }

    const daily = await auditLog.dailyCounts(31, 0);
    const bucketDates = new Set(daily.days.map((d) => d.date));
    const expectedBucketedOk = data.auditEvents.filter(
      (a) => a.ok === 1 && bucketDates.has(new Date(a.tsMs).toISOString().slice(0, 10)),
    ).length;
    const expectedBucketedFail = data.auditEvents.filter(
      (a) => a.ok === 0 && bucketDates.has(new Date(a.tsMs).toISOString().slice(0, 10)),
    ).length;
    const actualBucketedOk = daily.days.reduce((acc, d) => acc + d.ok, 0);
    const actualBucketedFail = daily.days.reduce((acc, d) => acc + d.fail, 0);
    assertParity(
      actualBucketedOk === expectedBucketedOk && actualBucketedFail === expectedBucketedFail,
      `Tier 3 audit dailyCounts mismatch (got ok=${actualBucketedOk}/fail=${actualBucketedFail}, expected ok=${expectedBucketedOk}/fail=${expectedBucketedFail}).`,
    );

    // 10. EventBus (non-expired summary, full paginated contents, and detail DTOs on scratch DB)
    const eventBus = new SqliteEventBus(scratchDb, data.config.limits);
    const cutoffMs = Date.now() - Math.max(1, data.config.limits.eventRetentionDays) * 24 * 60 * 60 * 1000;
    const sortEventsDesc = (rows: ValidatedEventRow[]): ValidatedEventRow[] =>
      [...rows].sort((a, b) => b.tsMs - a.tsMs || compareSqliteBinary(b.id, a.id));
    const nonExpiredTools = sortEventsDesc(data.events.filter((e) => e.kind === "tool" && e.tsMs >= cutoffMs));
    const nonExpiredOutputs = sortEventsDesc(data.events.filter((e) => e.kind === "output" && e.tsMs >= cutoffMs));
    const nonExpiredDiffs = sortEventsDesc(data.events.filter((e) => e.kind === "diff" && e.tsMs >= cutoffMs));
    const globalSnap = eventBus.getGlobalSnapshot();
    assertParity(
      globalSnap.meta.totals.tools === nonExpiredTools.length &&
        globalSnap.meta.totals.outputs === nonExpiredOutputs.length &&
        globalSnap.meta.totals.diffs === nonExpiredDiffs.length,
      `Tier 3 EventBus non-expired totals mismatch (got ${JSON.stringify(globalSnap.meta.totals)}, expected tools=${nonExpiredTools.length}, outputs=${nonExpiredOutputs.length}, diffs=${nonExpiredDiffs.length}).`,
    );
    assertParity(
      canonicalJson(globalSnap.tools) ===
        canonicalJson(nonExpiredTools.slice(0, globalSnap.tools.length).map((e) => JSON.parse(e.summaryJson))) &&
        canonicalJson(globalSnap.outputs) ===
          canonicalJson(nonExpiredOutputs.slice(0, globalSnap.outputs.length).map((e) => JSON.parse(e.summaryJson))) &&
        canonicalJson(globalSnap.diffs) ===
          canonicalJson(nonExpiredDiffs.slice(0, globalSnap.diffs.length).map((e) => JSON.parse(e.summaryJson))),
      "Tier 3 EventBus globalSnapshot summary DTO mismatch.",
    );

    const verifyFullEventPagination = (kind: "tool" | "output" | "diff", expectedRows: ValidatedEventRow[]): void => {
      const collected: unknown[] = [];
      let beforeTs: string | undefined;
      let beforeId: string | undefined;
      let guard = 0;
      while (guard++ < 500) {
        const page = eventBus.getPage({
          kind,
          limit: 200,
          ...(beforeTs !== undefined ? { beforeTs } : {}),
          ...(beforeId !== undefined ? { beforeId } : {}),
        });
        assertParity(page.total === expectedRows.length, `Tier 3 EventBus ${kind} page total mismatch.`);
        collected.push(...page.items);
        if (!page.hasMore || page.items.length === 0) break;
        const last = page.items[page.items.length - 1] as { ts: string; id: string };
        beforeTs = last.ts;
        beforeId = last.id;
      }
      const expectedSummaries = expectedRows.map((e) => JSON.parse(e.summaryJson));
      assertParity(
        collected.length === expectedSummaries.length && canonicalJson(collected) === canonicalJson(expectedSummaries),
        `Tier 3 EventBus ${kind} paginated summary content mismatch.`,
      );
    };
    verifyFullEventPagination("tool", nonExpiredTools);
    verifyFullEventPagination("output", nonExpiredOutputs);
    verifyFullEventPagination("diff", nonExpiredDiffs);

    for (const ev of nonExpiredOutputs.slice(0, 5)) {
      const detail = eventBus.getOutputById(ev.id);
      assertParity(
        detail !== null && canonicalJson(detail) === canonicalJson(JSON.parse(ev.payloadJson)),
        `Tier 3 output detail DTO mismatch for "${ev.id}".`,
      );
    }
    for (const ev of nonExpiredDiffs.slice(0, 5)) {
      const detail = eventBus.getDiffById(ev.id);
      assertParity(
        detail !== null && canonicalJson(detail) === canonicalJson(JSON.parse(ev.payloadJson)),
        `Tier 3 diff detail DTO mismatch for "${ev.id}".`,
      );
    }
    for (const ev of data.events.filter((e) => e.kind === "output" && e.tsMs < cutoffMs).slice(0, 3)) {
      assertParity(eventBus.getOutputById(ev.id) === null, `Tier 3 expired output "${ev.id}" was exposed by detail endpoint.`);
    }
    for (const ev of data.events.filter((e) => e.kind === "diff" && e.tsMs < cutoffMs).slice(0, 3)) {
      assertParity(eventBus.getDiffById(ev.id) === null, `Tier 3 expired diff "${ev.id}" was exposed by detail endpoint.`);
    }
  } finally {
    if (scratchDb) {
      try {
        scratchDb.close();
      } catch {
        // ignore close errors on scratch cleanup
      }
    }
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      await rm(`${scratchDbPath}${suffix}`, { force: true, maxRetries: 4, retryDelay: 50 }).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------
// Checkpoint & close (§8.6.1)
// ---------------------------------------------------------------------------

async function validateClosedDbWithoutSidecarCreation(dbPath: string): Promise<void> {
  // SQLite opens WAL-header DBs readonly by creating a 0-byte -wal file that a readonly
  // handle cannot unlink on close. Validate an exact byte-for-byte temp copy so the
  // verified staging/live DB directory stays 100% free of -wal/-shm sidecars.
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gmcp-34c-ro-"));
  const copyPath = path.join(tmpDir, GMCP_DB_FILENAME);
  try {
    await copyFile(dbPath, copyPath);
    validateExistingDatabaseReadonly(copyPath);
  } finally {
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }).catch(() => {});
  }
}

async function checkpointAndCloseStagingDb(
  stagingDb: GmcpDatabase,
  stagingDbPath: string,
  testHooks?: MigrationFaultHook,
): Promise<string> {
  const maxAttempts = 5;
  let lastCkpt: CheckpointResult | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const ckpt = testHooks?.overrideCheckpoint
      ? testHooks.overrideCheckpoint(stagingDb)
      : stagingDb.checkpoint("TRUNCATE");
    lastCkpt = ckpt;
    if (ckpt.busy === 0 && ckpt.log === ckpt.checkpointed) {
      break;
    }
    if (attempt < maxAttempts) {
      await Bun.sleep(25 * attempt);
    }
  }

  if (!lastCkpt || lastCkpt.busy !== 0 || lastCkpt.log !== lastCkpt.checkpointed) {
    throw new LegacyMigrationError(
      "CHECKPOINT_FAILED",
      `Verified WAL TRUNCATE checkpoint failed before DB publication (busy=${lastCkpt?.busy ?? -1}, log=${lastCkpt?.log ?? -1}, checkpointed=${lastCkpt?.checkpointed ?? -1}).`,
      { checkpoint: lastCkpt },
    );
  }

  stagingDb.close();

  // Verify WAL, SHM, and rollback-journal sidecars are absent before and after readonly validation
  const assertStagingSidecarsAbsent = (phase: string): void => {
    const walPath = `${stagingDbPath}-wal`;
    const shmPath = `${stagingDbPath}-shm`;
    const jrnPath = `${stagingDbPath}-journal`;
    const walStat = lstatOrNull(walPath);
    if (walStat) {
      if (walStat.isFile() && walStat.size > 0) {
        throw new LegacyMigrationError(
          "CHECKPOINT_FAILED",
          `Non-empty WAL sidecar (${walStat.size} bytes) remains ${phase}.`,
        );
      }
      throw new LegacyMigrationError(
        "CHECKPOINT_FAILED",
        `WAL sidecar file remains ${phase}.`,
      );
    }
    if (lstatOrNull(shmPath) !== null) {
      throw new LegacyMigrationError(
        "CHECKPOINT_FAILED",
        `SHM sidecar file remains ${phase}.`,
      );
    }
    if (lstatOrNull(jrnPath) !== null) {
      throw new LegacyMigrationError(
        "CHECKPOINT_FAILED",
        `Rollback journal sidecar file remains ${phase}.`,
      );
    }
  };

  assertStagingSidecarsAbsent("after TRUNCATE checkpoint and close");

  // Independent read-only structural validation of closed staging DB (without creating sidecars)
  await validateClosedDbWithoutSidecarCreation(stagingDbPath);

  assertStagingSidecarsAbsent("after independent readonly validation");

  return sha256File(stagingDbPath);
}

// ---------------------------------------------------------------------------
// Publication journal state machine & crash recovery (§8.6.3 + Clarifications #1 & #2)
// ---------------------------------------------------------------------------

const REQUIRED_COUNT_FIELDS: readonly (keyof MigrationCounts)[] = [
  "settings",
  "secrets",
  "repositories",
  "oauthClients",
  "refreshTokens",
  "accessTokens",
  "goals",
  "steerNotes",
  "snapshots",
  "theme",
  "auditEvents",
  "events",
  "auditDerivedToolEvents",
  "migrationManifest",
];

function validateJournalShape(raw: unknown): MigrationJournal {
  if (!isPlainObject(raw) || raw.schemaVersion !== 1) {
    throw new LegacyMigrationError("JOURNAL_INVALID", "migration.journal is missing valid schemaVersion: 1.");
  }
  const validStates = new Set<MigrationJournalState>([
    "staging_verified",
    "db_published",
    "config_bak_published",
    "config_published",
    "committed",
  ]);
  if (typeof raw.state !== "string" || !validStates.has(raw.state as MigrationJournalState)) {
    throw new LegacyMigrationError("JOURNAL_INVALID", `migration.journal has invalid state "${String(raw.state)}".`);
  }
  const requiredStrFields = [
    "migrationId",
    "createdAt",
    "updatedAt",
    "archiveManifestSha256",
    "stagingDir",
    "stagingDbPath",
    "stagingDbSha256",
    "stagingConfigPath",
    "stagingConfigBakPath",
    "bootstrapConfigSha256",
    "bootstrapConfigJson",
  ] as const;
  for (const field of requiredStrFields) {
    if (typeof raw[field] !== "string" || (raw[field] as string).length === 0) {
      throw new LegacyMigrationError("JOURNAL_INVALID", `migration.journal is missing required field "${field}".`);
    }
  }
  if (!MIGRATION_ID_RE.test(raw.migrationId as string)) {
    throw new LegacyMigrationError(
      "JOURNAL_INVALID",
      `migration.journal migrationId "${String(raw.migrationId)}" is not a valid UUID.`,
    );
  }
  for (const hashField of ["archiveManifestSha256", "stagingDbSha256", "bootstrapConfigSha256"] as const) {
    if (!SHA256_HEX_RE.test(raw[hashField] as string)) {
      throw new LegacyMigrationError("JOURNAL_INVALID", `migration.journal field "${hashField}" is not a valid SHA-256 hex digest.`);
    }
  }
  if (
    raw.originalConfigSha256 !== null &&
    (typeof raw.originalConfigSha256 !== "string" || !SHA256_HEX_RE.test(raw.originalConfigSha256))
  ) {
    throw new LegacyMigrationError("JOURNAL_INVALID", "migration.journal originalConfigSha256 must be a valid SHA-256 hex digest or null.");
  }
  if (
    raw.originalConfigBakSha256 !== null &&
    (typeof raw.originalConfigBakSha256 !== "string" || !SHA256_HEX_RE.test(raw.originalConfigBakSha256))
  ) {
    throw new LegacyMigrationError("JOURNAL_INVALID", "migration.journal originalConfigBakSha256 must be a valid SHA-256 hex digest or null.");
  }
  // Verify bootstrapConfigJson hash self-consistency AND strict bootstrap schema validity
  if (sha256HexText(raw.bootstrapConfigJson as string) !== raw.bootstrapConfigSha256) {
    throw new LegacyMigrationError(
      "JOURNAL_INVALID",
      "migration.journal bootstrapConfigJson does not match bootstrapConfigSha256.",
    );
  }
  try {
    const parsedBoot = JSON.parse(raw.bootstrapConfigJson as string);
    const bootRes = bootstrapConfigSchema.safeParse(parsedBoot);
    if (!bootRes.success) {
      throw new Error(bootRes.error.issues.map((i) => i.message).join("; "));
    }
  } catch (err) {
    throw new LegacyMigrationError(
      "JOURNAL_INVALID",
      `migration.journal bootstrapConfigJson failed strict bootstrap schema validation (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  if (!Array.isArray(raw.recoveredFromBak) || !raw.recoveredFromBak.every((x) => typeof x === "string")) {
    throw new LegacyMigrationError("JOURNAL_INVALID", "migration.journal recoveredFromBak must be a string array.");
  }
  if (!Array.isArray(raw.absentOptionalFiles) || !raw.absentOptionalFiles.every((x) => typeof x === "string")) {
    throw new LegacyMigrationError("JOURNAL_INVALID", "migration.journal absentOptionalFiles must be a string array.");
  }
  if (!isPlainObject(raw.counts)) {
    throw new LegacyMigrationError("JOURNAL_INVALID", "migration.journal counts must be an object.");
  }
  for (const field of REQUIRED_COUNT_FIELDS) {
    const val = raw.counts[field];
    if (typeof val !== "number" || !Number.isInteger(val) || val < 0) {
      throw new LegacyMigrationError("JOURNAL_INVALID", `migration.journal counts.${field} must be a non-negative integer.`);
    }
  }
  return raw as unknown as MigrationJournal;
}

function normalizeForExactPathCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function assertSafeRelativeArchiveEntryPath(relPath: string): void {
  if (
    !relPath ||
    relPath.startsWith("/") ||
    relPath.startsWith("\\") ||
    path.isAbsolute(relPath) ||
    relPath.includes("\0")
  ) {
    throw new LegacyMigrationError("ARCHIVE_HASH_MISMATCH", `Invalid archive manifest path "${relPath}".`);
  }
  const parts = relPath.split(/[\\/]+/);
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    throw new LegacyMigrationError("ARCHIVE_HASH_MISMATCH", `Unsafe archive manifest path "${relPath}".`);
  }
}

function lstatOrNull(p: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

async function verifyArchiveManifestIntegrity(dataDir: string, journal: MigrationJournal): Promise<ArchiveManifest> {
  const canonDataDir = canonicalizePath(dataDir);
  const archiveDir = path.join(dataDir, MIGRATION_ARCHIVE_DIRNAME);
  const archiveDirStat = lstatOrNull(archiveDir);
  if (!archiveDirStat) {
    throw new LegacyMigrationError(
      "RECOVERY_FAILED",
      `Migration archive directory missing at ${archiveDir}; cannot safely recover migration.`,
    );
  }
  if (archiveDirStat.isSymbolicLink() || !archiveDirStat.isDirectory()) {
    throw new LegacyMigrationError(
      "ARCHIVE_HASH_MISMATCH",
      `Migration archive at ${archiveDir} is a symlink/junction or non-directory; refusing to recover.`,
    );
  }
  const canonArchiveDir = canonicalizePath(archiveDir);
  const expectedCanonArchiveDir = path.join(canonDataDir, MIGRATION_ARCHIVE_DIRNAME);
  if (normalizeForExactPathCompare(canonArchiveDir) !== normalizeForExactPathCompare(expectedCanonArchiveDir)) {
    throw new LegacyMigrationError(
      "ARCHIVE_HASH_MISMATCH",
      "Migration archive directory resolves to an unexpected path alias; refusing to recover.",
    );
  }

  const manifestPath = path.join(archiveDir, ARCHIVE_MANIFEST_FILENAME);
  const manifestStat = lstatOrNull(manifestPath);
  if (!manifestStat) {
    throw new LegacyMigrationError(
      "RECOVERY_FAILED",
      `Archive manifest missing at ${manifestPath}; cannot safely recover migration.`,
    );
  }
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw new LegacyMigrationError(
      "ARCHIVE_HASH_MISMATCH",
      `Archive manifest at ${manifestPath} is a symlink or non-file; refusing to recover.`,
    );
  }
  const manifestBytes = await readFile(manifestPath);
  const actualSha = sha256HexBytes(manifestBytes);
  if (actualSha !== journal.archiveManifestSha256) {
    throw new LegacyMigrationError(
      "ARCHIVE_HASH_MISMATCH",
      "Archive manifest SHA-256 does not match migration.journal; refusing to recover.",
    );
  }

  let parsedManifest: unknown;
  try {
    parsedManifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch (err) {
    throw new LegacyMigrationError(
      "ARCHIVE_HASH_MISMATCH",
      `Archive manifest is not valid JSON (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  if (
    !isPlainObject(parsedManifest) ||
    parsedManifest.schemaVersion !== 1 ||
    typeof parsedManifest.migrationId !== "string" ||
    typeof parsedManifest.createdAt !== "string" ||
    !Array.isArray(parsedManifest.entries)
  ) {
    throw new LegacyMigrationError("ARCHIVE_HASH_MISMATCH", "Archive manifest has invalid top-level structure.");
  }
  if (parsedManifest.migrationId !== journal.migrationId) {
    throw new LegacyMigrationError(
      "JOURNAL_INVALID",
      `migration.journal migrationId ("${journal.migrationId}") does not match archive-manifest.json migrationId ("${parsedManifest.migrationId}").`,
    );
  }

  const entries: ArchiveManifestEntry[] = [];
  const seenPaths = new Set<string>();
  const archivePrefix = canonArchiveDir.endsWith(path.sep) ? canonArchiveDir : `${canonArchiveDir}${path.sep}`;
  const archivePrefixCmp = process.platform === "win32" ? archivePrefix.toLowerCase() : archivePrefix;

  for (const rawEntry of parsedManifest.entries) {
    if (!isPlainObject(rawEntry)) {
      throw new LegacyMigrationError("ARCHIVE_HASH_MISMATCH", "Archive manifest contains non-object entry.");
    }
    const entryPath = rawEntry.path;
    const required = rawEntry.required;
    const status = rawEntry.status;
    const byteSize = rawEntry.byteSize;
    const sha256 = rawEntry.sha256;
    if (
      typeof entryPath !== "string" ||
      typeof required !== "boolean" ||
      (status !== "present" && status !== "absent") ||
      typeof byteSize !== "number" ||
      !Number.isInteger(byteSize) ||
      byteSize < 0 ||
      (sha256 !== null && (typeof sha256 !== "string" || !SHA256_HEX_RE.test(sha256)))
    ) {
      throw new LegacyMigrationError("ARCHIVE_HASH_MISMATCH", "Archive manifest contains malformed entry.");
    }
    assertSafeRelativeArchiveEntryPath(entryPath);
    if (seenPaths.has(entryPath)) {
      throw new LegacyMigrationError("ARCHIVE_HASH_MISMATCH", `Archive manifest contains duplicate path "${entryPath}".`);
    }
    seenPaths.add(entryPath);

    const archivedFilePath = path.join(archiveDir, entryPath);
    if (status === "present") {
      if (sha256 === null) {
        throw new LegacyMigrationError(
          "ARCHIVE_HASH_MISMATCH",
          `Archive manifest entry "${entryPath}" is marked present without sha256.`,
        );
      }
      const st = lstatOrNull(archivedFilePath);
      if (!st) {
        throw new LegacyMigrationError(
          "ARCHIVE_HASH_MISMATCH",
          `Archived file "${entryPath}" is missing from migration-archive; refusing to recover.`,
        );
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new LegacyMigrationError(
          "ARCHIVE_HASH_MISMATCH",
          `Archived file "${entryPath}" is a symlink or non-file; refusing to recover.`,
        );
      }
      const canonEntry = canonicalizePath(archivedFilePath);
      const canonEntryCmp = process.platform === "win32" ? canonEntry.toLowerCase() : canonEntry;
      if (!canonEntryCmp.startsWith(archivePrefixCmp)) {
        throw new LegacyMigrationError(
          "ARCHIVE_HASH_MISMATCH",
          `Archived file "${entryPath}" resolves outside migration-archive; refusing to recover.`,
        );
      }
      const fileBytes = await readFile(archivedFilePath);
      if (fileBytes.byteLength !== byteSize || sha256HexBytes(fileBytes) !== sha256) {
        throw new LegacyMigrationError(
          "ARCHIVE_HASH_MISMATCH",
          `Archived file "${entryPath}" failed SHA-256 / byte-size revalidation during recovery; refusing to proceed.`,
        );
      }
    } else {
      if (sha256 !== null || byteSize !== 0) {
        throw new LegacyMigrationError(
          "ARCHIVE_HASH_MISMATCH",
          `Archive manifest absent entry "${entryPath}" has non-empty hash or byteSize.`,
        );
      }
      if (lstatOrNull(archivedFilePath) !== null) {
        throw new LegacyMigrationError(
          "ARCHIVE_HASH_MISMATCH",
          `Archive manifest marks "${entryPath}" absent, but an unexpected artifact exists at ${archivedFilePath}.`,
        );
      }
    }

    entries.push({ path: entryPath, required, status, byteSize, sha256 });
  }

  // Verify required legacy inventory entries exist in manifest (§8.2: primary-or-.bak for required JSON stores, present for auth_pin.txt)
  for (const [primaryFile, bakFile] of [
    ["repos.json", "repos.json.bak"],
    ["tokens.json", "tokens.json.bak"],
    ["oauth.json", "oauth.json.bak"],
  ] as const) {
    const primaryEntry = entries.find((e) => e.path === primaryFile);
    const bakEntry = entries.find((e) => e.path === bakFile);
    if (!primaryEntry || !bakEntry || (primaryEntry.status !== "present" && bakEntry.status !== "present")) {
      throw new LegacyMigrationError(
        "ARCHIVE_HASH_MISMATCH",
        `Archive manifest is missing required ${primaryFile} / ${bakFile} inventory entries.`,
      );
    }
  }
  const pinEntry = entries.find((e) => e.path === "auth_pin.txt");
  if (!pinEntry || pinEntry.status !== "present") {
    throw new LegacyMigrationError(
      "ARCHIVE_HASH_MISMATCH",
      'Archive manifest is missing required present inventory entry "auth_pin.txt".',
    );
  }

  // Bind journal originalConfigSha256 and originalConfigBakSha256 directly to verified manifest entries
  const cfgEntry = entries.find((e) => e.path === "config.json");
  const cfgBakEntry = entries.find((e) => e.path === "config.json.bak");
  if (!cfgEntry || !cfgBakEntry || (cfgEntry.status !== "present" && cfgBakEntry.status !== "present")) {
    throw new LegacyMigrationError(
      "ARCHIVE_HASH_MISMATCH",
      "Archive manifest is missing required config.json / config.json.bak inventory entries.",
    );
  }
  const expectedOrigConfigSha = cfgEntry.status === "present" ? cfgEntry.sha256 : null;
  const expectedOrigConfigBakSha = cfgBakEntry.status === "present" ? cfgBakEntry.sha256 : null;
  if (journal.originalConfigSha256 !== expectedOrigConfigSha) {
    throw new LegacyMigrationError(
      "JOURNAL_INVALID",
      "migration.journal originalConfigSha256 disagrees with verified archive-manifest.json.",
    );
  }
  if (journal.originalConfigBakSha256 !== expectedOrigConfigBakSha) {
    throw new LegacyMigrationError(
      "JOURNAL_INVALID",
      "migration.journal originalConfigBakSha256 disagrees with verified archive-manifest.json.",
    );
  }

  return {
    schemaVersion: 1,
    migrationId: parsedManifest.migrationId,
    createdAt: parsedManifest.createdAt,
    entries,
  };
}

async function writeJournalState(
  journalPath: string,
  journal: MigrationJournal,
  nextState: MigrationJournalState,
): Promise<MigrationJournal> {
  const updated: MigrationJournal = {
    ...journal,
    state: nextState,
    updatedAt: new Date().toISOString(),
  };
  await atomicWriteFile(journalPath, `${JSON.stringify(updated, null, 2)}\n`);
  return updated;
}

type ConfigTargetCheck = "already_replaced" | "ready_to_replace";

/**
 * Clarification #1: Before replacing either config file during publication or recovery,
 * verify its hash matches the archived original, known absence, or intended replacement.
 * Reject unknown changes without overwriting.
 */
async function checkConfigTargetBeforeReplace(
  targetPath: string,
  displayName: string,
  originalSha256: string | null,
  intendedSha256: string,
): Promise<ConfigTargetCheck> {
  const targetStat = lstatOrNull(targetPath);
  if (!targetStat) {
    if (originalSha256 === null) {
      return "ready_to_replace";
    }
    throw new LegacyMigrationError(
      "UNKNOWN_ARTIFACT",
      `Live "${displayName}" disappeared unexpectedly before publication (expected original SHA-256 ${originalSha256.slice(0, 12)}). Refusing to overwrite.`,
      { path: displayName },
    );
  }
  if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
    throw new LegacyMigrationError(
      "UNKNOWN_ARTIFACT",
      `Live "${displayName}" is a symlink or non-file; refusing to overwrite.`,
      { path: displayName },
    );
  }

  const liveHash = await sha256File(targetPath);
  if (liveHash === intendedSha256) {
    return "already_replaced";
  }
  if (originalSha256 !== null && liveHash === originalSha256) {
    return "ready_to_replace";
  }
  throw new LegacyMigrationError(
    "UNKNOWN_ARTIFACT",
    `Live "${displayName}" has unrecognized content (SHA-256 ${liveHash.slice(0, 12)}) that matches neither the archived original nor the intended minimal bootstrap replacement. Refusing to overwrite.`,
    { path: displayName, liveHash },
  );
}

async function publishConfigFileFromStagingOrJournal(
  stagingFilePath: string,
  liveTargetPath: string,
  journal: MigrationJournal,
): Promise<void> {
  const stagedStat = lstatOrNull(stagingFilePath);
  if (stagedStat) {
    if (stagedStat.isSymbolicLink() || !stagedStat.isFile()) {
      throw new LegacyMigrationError(
        "RECOVERY_FAILED",
        `Staged bootstrap config at "${stagingFilePath}" is a symlink or non-file.`,
      );
    }
    const stagedHash = await sha256File(stagingFilePath);
    if (stagedHash !== journal.bootstrapConfigSha256) {
      throw new LegacyMigrationError(
        "RECOVERY_FAILED",
        `Staged bootstrap config at "${stagingFilePath}" failed SHA-256 verification.`,
      );
    }
    await withWindowsRetry(() => rename(stagingFilePath, liveTargetPath));
  } else {
    // Recovery fallback when staging file was already moved/cleaned up
    await atomicWriteFile(liveTargetPath, journal.bootstrapConfigJson);
  }
  const liveHash = await sha256File(liveTargetPath);
  if (liveHash !== journal.bootstrapConfigSha256) {
    throw new LegacyMigrationError(
      "RECOVERY_FAILED",
      `Published "${path.basename(liveTargetPath)}" failed post-write SHA-256 verification.`,
    );
  }
}

async function assertDerivedStagingPathsAndCleanRecoveryState(
  dataDir: string,
  journal: MigrationJournal,
): Promise<DerivedStagingPaths> {
  // 1. Reject conflicting recovery journals (e.g. restore.journal or stray *.journal) before modifying anything
  if (lstatOrNull(dataDir) !== null) {
    const dirEntries = await readdir(dataDir);
    const activeJournalCmp =
      process.platform === "win32" ? MIGRATION_JOURNAL_FILENAME.toLowerCase() : MIGRATION_JOURNAL_FILENAME;
    for (const name of dirEntries) {
      const cmp = process.platform === "win32" ? name.toLowerCase() : name;
      if (cmp.endsWith(".journal") && cmp !== activeJournalCmp) {
        throw new LegacyMigrationError(
          "PREEXISTING_ARTIFACT",
          `Conflicting recovery journal "${name}" exists alongside ${MIGRATION_JOURNAL_FILENAME}; refusing to proceed.`,
          { artifact: name },
        );
      }
    }
  }

  // 2. Derive exact staging paths from migrationId and reject any mismatch in journal fields
  const derived = deriveStagingPaths(dataDir, journal.migrationId);
  const canonDataDir = canonicalizePath(dataDir);
  const expectedCanonStagingDir = path.join(canonDataDir, `.migration-staging-${journal.migrationId}`);
  const expectedCanonByLabel: Record<string, { derivedPath: string; expectedCanon: string; journalValue: string }> = {
    stagingDir: {
      derivedPath: derived.stagingDir,
      expectedCanon: expectedCanonStagingDir,
      journalValue: journal.stagingDir,
    },
    stagingDbPath: {
      derivedPath: derived.stagingDbPath,
      expectedCanon: path.join(expectedCanonStagingDir, "gmcp.sqlite.staging"),
      journalValue: journal.stagingDbPath,
    },
    stagingConfigPath: {
      derivedPath: derived.stagingConfigPath,
      expectedCanon: path.join(expectedCanonStagingDir, "config.json.staging"),
      journalValue: journal.stagingConfigPath,
    },
    stagingConfigBakPath: {
      derivedPath: derived.stagingConfigBakPath,
      expectedCanon: path.join(expectedCanonStagingDir, "config.json.bak.staging"),
      journalValue: journal.stagingConfigBakPath,
    },
  };

  for (const [label, spec] of Object.entries(expectedCanonByLabel)) {
    const lexicalMatch =
      normalizeForExactPathCompare(spec.journalValue) === normalizeForExactPathCompare(spec.derivedPath);
    const canonMatch =
      normalizeForExactPathCompare(canonicalizePath(spec.journalValue)) ===
      normalizeForExactPathCompare(spec.expectedCanon);
    if (!lexicalMatch || !canonMatch) {
      throw new LegacyMigrationError(
        "JOURNAL_INVALID",
        `migration.journal field "${label}" does not match exact derived staging path for migrationId "${journal.migrationId}".`,
      );
    }
  }

  // 3. Reject symlinks, dangling symlinks, Windows junctions, path aliases, or unexpected staging DB sidecars
  const stagingStat = lstatOrNull(derived.stagingDir);
  if (stagingStat) {
    if (stagingStat.isSymbolicLink() || !stagingStat.isDirectory()) {
      throw new LegacyMigrationError(
        "JOURNAL_INVALID",
        `Staging directory "${derived.stagingDir}" is a symlink/junction or non-directory; refusing to proceed.`,
      );
    }
    const actualCanonStagingDir = canonicalizePath(derived.stagingDir);
    if (normalizeForExactPathCompare(actualCanonStagingDir) !== normalizeForExactPathCompare(expectedCanonStagingDir)) {
      throw new LegacyMigrationError(
        "JOURNAL_INVALID",
        `Staging directory "${derived.stagingDir}" resolves to an unexpected junction/alias target; refusing to proceed.`,
      );
    }

    for (const filePath of [derived.stagingDbPath, derived.stagingConfigPath, derived.stagingConfigBakPath]) {
      const fst = lstatOrNull(filePath);
      if (fst) {
        if (fst.isSymbolicLink() || !fst.isFile()) {
          throw new LegacyMigrationError(
            "JOURNAL_INVALID",
            `Staged file "${path.basename(filePath)}" is a symlink or non-file; refusing to proceed.`,
          );
        }
      }
    }

    // Reject unexpected WAL/SHM/rollback-journal sidecars next to the closed staging DB
    assertNoLiveDbSidecars(derived.stagingDbPath);
  }

  return derived;
}

async function removeDerivedStagingDirSafely(derivedStagingDir: string, dataDir: string, migrationId: string): Promise<void> {
  const st = lstatOrNull(derivedStagingDir);
  if (!st) return;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new LegacyMigrationError(
      "JOURNAL_INVALID",
      `Refusing to remove staging directory "${derivedStagingDir}" because it is a symlink/junction or non-directory.`,
    );
  }
  const expectedCanon = path.join(canonicalizePath(dataDir), `.migration-staging-${migrationId}`);
  if (normalizeForExactPathCompare(canonicalizePath(derivedStagingDir)) !== normalizeForExactPathCompare(expectedCanon)) {
    throw new LegacyMigrationError(
      "JOURNAL_INVALID",
      `Refusing to remove staging directory "${derivedStagingDir}" because its canonical path does not match the derived staging directory.`,
    );
  }
  await rm(derivedStagingDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
}

function assertNoLiveDbSidecars(liveDbPath: string): void {
  const sidecars: Array<{ suffix: string; label: string }> = [
    { suffix: "-journal", label: "SQLite rollback journal" },
    { suffix: "-wal", label: "SQLite WAL sidecar" },
    { suffix: "-shm", label: "SQLite SHM sidecar" },
  ];
  for (const { suffix, label } of sidecars) {
    const p = `${liveDbPath}${suffix}`;
    if (lstatOrNull(p) !== null) {
      throw new LegacyMigrationError(
        "UNKNOWN_ARTIFACT",
        `Unexpected ${label} "${path.basename(p)}" present during publication/recovery; refusing to proceed.`,
        { artifact: path.basename(p) },
      );
    }
  }
}

async function verifyAllLivePublishedTargets(dataDir: string, journal: MigrationJournal): Promise<BootstrapConfig> {
  const liveDbPath = path.join(dataDir, GMCP_DB_FILENAME);
  const liveConfigPath = path.join(dataDir, "config.json");
  const liveConfigBakPath = path.join(dataDir, "config.json.bak");

  const liveDbStat = lstatOrNull(liveDbPath);
  if (!liveDbStat) {
    throw new LegacyMigrationError("RECOVERY_FAILED", "Published gmcp.sqlite is missing during final verification.");
  }
  if (liveDbStat.isSymbolicLink() || !liveDbStat.isFile()) {
    throw new LegacyMigrationError("UNKNOWN_ARTIFACT", "Published gmcp.sqlite is a symlink/junction or non-file during final verification.");
  }
  assertNoLiveDbSidecars(liveDbPath);
  const liveDbHash = await sha256File(liveDbPath);
  if (liveDbHash !== journal.stagingDbSha256) {
    throw new LegacyMigrationError("UNKNOWN_ARTIFACT", "Published gmcp.sqlite SHA-256 does not match verified staging DB.");
  }
  await validateClosedDbWithoutSidecarCreation(liveDbPath);
  assertNoLiveDbSidecars(liveDbPath);

  const bakStat = lstatOrNull(liveConfigBakPath);
  if (!bakStat) {
    throw new LegacyMigrationError("RECOVERY_FAILED", "Published config.json.bak is missing during final verification.");
  }
  if (bakStat.isSymbolicLink() || !bakStat.isFile()) {
    throw new LegacyMigrationError("UNKNOWN_ARTIFACT", "Published config.json.bak is a symlink/junction or non-file during final verification.");
  }
  const bakHash = await sha256File(liveConfigBakPath);
  if (bakHash !== journal.bootstrapConfigSha256) {
    throw new LegacyMigrationError("UNKNOWN_ARTIFACT", "Published config.json.bak SHA-256 mismatch.");
  }

  const cfgStat = lstatOrNull(liveConfigPath);
  if (!cfgStat) {
    throw new LegacyMigrationError("RECOVERY_FAILED", "Published config.json is missing during final verification.");
  }
  if (cfgStat.isSymbolicLink() || !cfgStat.isFile()) {
    throw new LegacyMigrationError("UNKNOWN_ARTIFACT", "Published config.json is a symlink/junction or non-file during final verification.");
  }
  const cfgHash = await sha256File(liveConfigPath);
  if (cfgHash !== journal.bootstrapConfigSha256) {
    throw new LegacyMigrationError("UNKNOWN_ARTIFACT", "Published config.json SHA-256 mismatch.");
  }
  const loaded = await loadBootstrapConfig(dataDir, {});
  if (loaded.recoveredFromBackup || loaded.freshInstall) {
    throw new LegacyMigrationError("RECOVERY_FAILED", "Published bootstrap config.json did not load cleanly as primary.");
  }
  return loaded.fileConfig;
}

async function drivePublicationJournal(
  dataDir: string,
  initialJournal: MigrationJournal,
  recoveredFromJournal: boolean,
  testHooks?: MigrationFaultHook,
): Promise<MigrationReport> {
  const journalPath = path.join(dataDir, MIGRATION_JOURNAL_FILENAME);
  const liveDbPath = path.join(dataDir, GMCP_DB_FILENAME);
  const liveConfigBakPath = path.join(dataDir, "config.json.bak");
  const liveConfigPath = path.join(dataDir, "config.json");

  const derived = await assertDerivedStagingPathsAndCleanRecoveryState(dataDir, initialJournal);
  await verifyArchiveManifestIntegrity(dataDir, initialJournal);

  let journal = initialJournal;

  // Step 2: staging_verified -> db_published
  if (journal.state === "staging_verified") {
    assertNoLiveDbSidecars(liveDbPath);
    const liveDbStat = lstatOrNull(liveDbPath);
    if (liveDbStat) {
      if (liveDbStat.isSymbolicLink() || !liveDbStat.isFile()) {
        throw new LegacyMigrationError(
          "UNKNOWN_ARTIFACT",
          "Pre-existing data/gmcp.sqlite is a symlink/junction or non-file; refusing to overwrite.",
        );
      }
      const liveHash = await sha256File(liveDbPath);
      if (liveHash !== journal.stagingDbSha256) {
        throw new LegacyMigrationError(
          "UNKNOWN_ARTIFACT",
          `Pre-existing data/gmcp.sqlite has unrecognized SHA-256 (${liveHash.slice(0, 12)}); refusing to overwrite.`,
        );
      }
      // Process crashed between DB rename and db_published journal write
      journal = await writeJournalState(journalPath, journal, "db_published");
    } else {
      assertNoLiveDbSidecars(derived.stagingDbPath);
      const stagedDbStat = lstatOrNull(derived.stagingDbPath);
      if (!stagedDbStat) {
        throw new LegacyMigrationError(
          "RECOVERY_FAILED",
          `Verified staging DB missing at "${derived.stagingDbPath}"; cannot roll forward.`,
        );
      }
      if (stagedDbStat.isSymbolicLink() || !stagedDbStat.isFile()) {
        throw new LegacyMigrationError(
          "RECOVERY_FAILED",
          `Verified staging DB at "${derived.stagingDbPath}" is a symlink/junction or non-file; refusing to publish.`,
        );
      }
      const stagedHash = await sha256File(derived.stagingDbPath);
      if (stagedHash !== journal.stagingDbSha256) {
        throw new LegacyMigrationError(
          "RECOVERY_FAILED",
          "Verified staging DB SHA-256 mismatch before publication.",
        );
      }
      if (testHooks?.onBoundary) {
        await testHooks.onBoundary("after_staging_verified_before_db_rename");
      }
      await withWindowsRetry(() => rename(derived.stagingDbPath, liveDbPath));
      const liveHash = await sha256File(liveDbPath);
      if (liveHash !== journal.stagingDbSha256) {
        throw new LegacyMigrationError("RECOVERY_FAILED", "Live gmcp.sqlite SHA-256 mismatch after rename.");
      }
      if (testHooks?.onBoundary) {
        await testHooks.onBoundary("after_db_rename_before_db_published_journal");
      }
      journal = await writeJournalState(journalPath, journal, "db_published");
    }
  }

  // Step 3: db_published -> config_bak_published
  if (journal.state === "db_published") {
    assertNoLiveDbSidecars(liveDbPath);
    const liveDbStat = lstatOrNull(liveDbPath);
    if (!liveDbStat || liveDbStat.isSymbolicLink() || !liveDbStat.isFile() || (await sha256File(liveDbPath)) !== journal.stagingDbSha256) {
      throw new LegacyMigrationError("UNKNOWN_ARTIFACT", "Live gmcp.sqlite missing, non-regular, or hash mismatch in db_published state.");
    }
    const bakCheck = await checkConfigTargetBeforeReplace(
      liveConfigBakPath,
      "config.json.bak",
      journal.originalConfigBakSha256,
      journal.bootstrapConfigSha256,
    );
    if (bakCheck === "ready_to_replace") {
      if (testHooks?.onBoundary) {
        await testHooks.onBoundary("after_db_published_before_config_bak_publish");
      }
      await publishConfigFileFromStagingOrJournal(derived.stagingConfigBakPath, liveConfigBakPath, journal);
      if (testHooks?.onBoundary) {
        await testHooks.onBoundary("after_config_bak_publish_before_config_bak_published_journal");
      }
    }
    journal = await writeJournalState(journalPath, journal, "config_bak_published");
  }

  // Step 4: config_bak_published -> config_published
  if (journal.state === "config_bak_published") {
    assertNoLiveDbSidecars(liveDbPath);
    const liveDbStat = lstatOrNull(liveDbPath);
    if (!liveDbStat || liveDbStat.isSymbolicLink() || !liveDbStat.isFile() || (await sha256File(liveDbPath)) !== journal.stagingDbSha256) {
      throw new LegacyMigrationError("UNKNOWN_ARTIFACT", "Live gmcp.sqlite missing, non-regular, or hash mismatch in config_bak_published state.");
    }
    const liveBakStat = lstatOrNull(liveConfigBakPath);
    if (!liveBakStat || liveBakStat.isSymbolicLink() || !liveBakStat.isFile() || (await sha256File(liveConfigBakPath)) !== journal.bootstrapConfigSha256) {
      throw new LegacyMigrationError("UNKNOWN_ARTIFACT", "Live config.json.bak missing, non-regular, or hash mismatch in config_bak_published state.");
    }
    const cfgCheck = await checkConfigTargetBeforeReplace(
      liveConfigPath,
      "config.json",
      journal.originalConfigSha256,
      journal.bootstrapConfigSha256,
    );
    if (cfgCheck === "ready_to_replace") {
      if (testHooks?.onBoundary) {
        await testHooks.onBoundary("after_config_bak_published_before_config_publish");
      }
      await publishConfigFileFromStagingOrJournal(derived.stagingConfigPath, liveConfigPath, journal);
      if (testHooks?.onBoundary) {
        await testHooks.onBoundary("after_config_publish_before_config_published_journal");
      }
    }
    journal = await writeJournalState(journalPath, journal, "config_published");
  }

  // Step 5: config_published -> committed
  let verifiedBootstrap: BootstrapConfig | null = null;
  if (journal.state === "config_published") {
    verifiedBootstrap = await verifyAllLivePublishedTargets(dataDir, journal);
    await removeDerivedStagingDirSafely(derived.stagingDir, dataDir, journal.migrationId);
    if (testHooks?.onBoundary) {
      await testHooks.onBoundary("after_config_published_before_committed_journal");
    }
    journal = await writeJournalState(journalPath, journal, "committed");
  }

  // Step 6 (Clarification #2): committed -> journal removal
  if (journal.state === "committed") {
    if (!verifiedBootstrap) {
      verifiedBootstrap = await verifyAllLivePublishedTargets(dataDir, journal);
    }
    await removeDerivedStagingDirSafely(derived.stagingDir, dataDir, journal.migrationId);
    if (testHooks?.onBoundary) {
      await testHooks.onBoundary("after_committed_journal_before_journal_remove");
    }
    await rm(journalPath, { force: true, maxRetries: 4, retryDelay: 50 });
  }

  return {
    migrationId: journal.migrationId,
    recoveredFromJournal,
    recoveredFromBak: [...journal.recoveredFromBak],
    absentOptionalFiles: [...journal.absentOptionalFiles],
    counts: { ...journal.counts },
    stagingDbSha256: journal.stagingDbSha256,
    bootstrapConfigSha256: journal.bootstrapConfigSha256,
    archiveManifestSha256: journal.archiveManifestSha256,
    bootstrapConfig: verifiedBootstrap!,
  };
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

export async function recoverMigrationJournal(options: MigrateLegacyOptions): Promise<MigrationReport> {
  await verifyLegacyServerQuiesced(options);

  const lock = acquireDataDirLock(options.dataDir);
  try {
    const resetJournalPath = path.join(options.dataDir, RESET_JOURNAL_FILENAME);
    if (lstatOrNull(resetJournalPath) !== null) {
      throw new LegacyMigrationError(
        "PREEXISTING_ARTIFACT",
        `Refusing migration journal recovery because "${RESET_JOURNAL_FILENAME}" exists in ${options.dataDir}; reset.journal recovery takes precedence over migration.journal.`,
        { artifact: RESET_JOURNAL_FILENAME },
      );
    }
    const restoreJournalPath = path.join(options.dataDir, RESTORE_JOURNAL_FILENAME);
    if (lstatOrNull(restoreJournalPath) !== null) {
      throw new LegacyMigrationError(
        "PREEXISTING_ARTIFACT",
        `Refusing migration journal recovery because "${RESTORE_JOURNAL_FILENAME}" exists in ${options.dataDir}; restore.journal recovery takes precedence over migration.journal.`,
        { artifact: RESTORE_JOURNAL_FILENAME },
      );
    }
    const journalPath = path.join(options.dataDir, MIGRATION_JOURNAL_FILENAME);
    const journalStat = lstatOrNull(journalPath);
    if (!journalStat) {
      throw new LegacyMigrationError(
        "JOURNAL_INVALID",
        `No migration journal found at ${journalPath}.`,
      );
    }
    if (journalStat.isSymbolicLink() || !journalStat.isFile()) {
      throw new LegacyMigrationError(
        "JOURNAL_INVALID",
        `migration.journal at ${journalPath} is a symlink or non-file; refusing to recover.`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(journalPath, "utf8"));
    } catch (err) {
      throw new LegacyMigrationError(
        "JOURNAL_INVALID",
        `migration.journal is not valid JSON (${err instanceof Error ? err.message : String(err)}).`,
      );
    }
    const journal = validateJournalShape(parsed);
    return await drivePublicationJournal(options.dataDir, journal, true, options.testHooks);
  } finally {
    lock.release();
  }
}

export async function migrateLegacyDataDir(options: MigrateLegacyOptions): Promise<MigrationReport> {
  await verifyLegacyServerQuiesced(options);

  const ownsLock = !options.existingLock;
  const lock = options.existingLock ?? acquireDataDirLock(options.dataDir);
  if (!lock.held) {
    throw new LegacyMigrationError("LOCK_HELD", `Provided data-dir lock for ${options.dataDir} is not held.`);
  }
  try {
    const resetJournalPath = path.join(options.dataDir, RESET_JOURNAL_FILENAME);
    if (lstatOrNull(resetJournalPath) !== null) {
      throw new LegacyMigrationError(
        "PREEXISTING_ARTIFACT",
        `Refusing legacy migration because "${RESET_JOURNAL_FILENAME}" exists in ${options.dataDir}; reset.journal recovery takes precedence over migration.journal.`,
        { artifact: RESET_JOURNAL_FILENAME },
      );
    }
    const restoreJournalPath = path.join(options.dataDir, RESTORE_JOURNAL_FILENAME);
    if (lstatOrNull(restoreJournalPath) !== null) {
      throw new LegacyMigrationError(
        "PREEXISTING_ARTIFACT",
        `Refusing legacy migration because "${RESTORE_JOURNAL_FILENAME}" exists in ${options.dataDir}; restore.journal recovery takes precedence over migration.journal.`,
        { artifact: RESTORE_JOURNAL_FILENAME },
      );
    }
    const journalPath = path.join(options.dataDir, MIGRATION_JOURNAL_FILENAME);
    const journalStat = lstatOrNull(journalPath);
    if (journalStat) {
      if (journalStat.isSymbolicLink() || !journalStat.isFile()) {
        throw new LegacyMigrationError(
          "JOURNAL_INVALID",
          `migration.journal at ${journalPath} is a symlink or non-file; refusing to proceed.`,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readFile(journalPath, "utf8"));
      } catch (err) {
        throw new LegacyMigrationError(
          "JOURNAL_INVALID",
          `migration.journal is not valid JSON (${err instanceof Error ? err.message : String(err)}).`,
        );
      }
      const journal = validateJournalShape(parsed);
      return await drivePublicationJournal(options.dataDir, journal, true, options.testHooks);
    }

    // Pre-existing artifact guard (§8.1.3 & pre-journal crash safety)
    const blockingArtifacts = [
      GMCP_DB_FILENAME,
      `${GMCP_DB_FILENAME}-wal`,
      `${GMCP_DB_FILENAME}-shm`,
      `${GMCP_DB_FILENAME}-journal`,
      RESTORE_JOURNAL_FILENAME,
      RESET_JOURNAL_FILENAME,
      MIGRATION_ARCHIVE_DIRNAME,
    ];
    for (const name of blockingArtifacts) {
      const full = path.join(options.dataDir, name);
      if (lstatOrNull(full) !== null) {
        throw new LegacyMigrationError(
          "PREEXISTING_ARTIFACT",
          `Refusing to start migration because "${name}" already exists in ${options.dataDir} without an active migration.journal. Inspect or archive it explicitly before retrying.`,
          { artifact: name },
        );
      }
    }
    if (lstatOrNull(options.dataDir) !== null) {
      const dirEntries = await readdir(options.dataDir);
      for (const name of dirEntries) {
        const lower = process.platform === "win32" ? name.toLowerCase() : name;
        if (lower.startsWith(".migration-staging-") || lower.endsWith(".journal")) {
          throw new LegacyMigrationError(
            "PREEXISTING_ARTIFACT",
            `Refusing to start migration because "${name}" already exists in ${options.dataDir} without an active migration.journal. Inspect or archive it explicitly before retrying.`,
            { artifact: name },
          );
        }
      }
    }

    const migrationId = Bun.randomUUIDv7();
    const nowMs = options.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // 1. Strict inventory + immutable SHA-256 archive
    const { archiveDir, manifest, manifestSha256, absentOptionalFiles } =
      await createAndVerifyImmutableArchive(options.dataDir, migrationId, nowIso);

    if (options.testHooks?.onBoundary) {
      await options.testHooks.onBoundary("after_archive_before_staging");
    }

    // 2. Read-only validation exclusively from migration-archive/
    const validated = await validateAllArchivedInputs(archiveDir, manifest);

    // 3. Direct staging SQL import (no runtime mutators/retention)
    const { stagingDir, stagingDbPath, stagingConfigPath, stagingConfigBakPath } = deriveStagingPaths(
      options.dataDir,
      migrationId,
    );
    await mkdir(stagingDir, { recursive: true });

    let stagingDb: GmcpDatabase | null = null;
    let stagingDbSha256: string;
    let counts: MigrationCounts;
    try {
      stagingDb = GmcpDatabase.open({
        dataDir: options.dataDir,
        dbPath: stagingDbPath,
        mode: "create_staging",
        lock,
        registerMemoryPressure: false,
      });

      counts = await populateStagingDatabase(stagingDb, validated, manifest, nowMs, options.testHooks);

      // 4. Tier 1 & Tier 2 verification on staging DB
      verifyTier1AndTier2Parity(stagingDb, validated, manifest);

      // 5. Verified WAL TRUNCATE checkpoint, close, sidecar absence, and readonly check
      stagingDbSha256 = await checkpointAndCloseStagingDb(stagingDb, stagingDbPath, options.testHooks);
      stagingDb = null;
    } catch (err) {
      if (stagingDb && !stagingDb.isClosed) {
        try {
          stagingDb.close();
        } catch {
          // ignore close error on abort
        }
      }
      throw err;
    }

    // 6. Tier 3 — Isolated runtime DTO parity exclusively against a scratch DB copy (Clarification #3)
    await verifyTier3RuntimeParityOnScratchDb(
      options.dataDir,
      stagingDir,
      stagingDbPath,
      lock,
      validated,
    );

    // Prove the verified staging DB was 100% untouched by Tier 3
    const postTier3Hash = await sha256File(stagingDbPath);
    if (postTier3Hash !== stagingDbSha256) {
      throw new LegacyMigrationError(
        "PARITY_FAILED",
        "Verified staging database hash changed unexpectedly during Tier 3 verification.",
      );
    }

    // 7. Stage BOTH minimal bootstrap config.json and config.json.bak
    const bootstrapConfigJson = `${JSON.stringify(validated.bootstrapConfig, null, 2)}\n`;
    const bootstrapConfigSha256 = sha256HexText(bootstrapConfigJson);
    await atomicWriteFile(stagingConfigPath, bootstrapConfigJson);
    await atomicWriteFile(stagingConfigBakPath, bootstrapConfigJson);

    const origConfigEntry = manifest.entries.find((e) => e.path === "config.json");
    const origConfigBakEntry = manifest.entries.find((e) => e.path === "config.json.bak");

    // 8. Write initial journal state (staging_verified) and drive crash-safe publication
    const initialJournal: MigrationJournal = {
      schemaVersion: 1,
      migrationId,
      state: "staging_verified",
      createdAt: nowIso,
      updatedAt: nowIso,
      archiveManifestSha256: manifestSha256,
      stagingDir,
      stagingDbPath,
      stagingDbSha256,
      stagingConfigPath,
      stagingConfigBakPath,
      originalConfigSha256: origConfigEntry?.status === "present" ? origConfigEntry.sha256 : null,
      originalConfigBakSha256: origConfigBakEntry?.status === "present" ? origConfigBakEntry.sha256 : null,
      bootstrapConfigSha256,
      bootstrapConfigJson,
      recoveredFromBak: validated.recoveredFromBak,
      absentOptionalFiles,
      counts,
    };
    await atomicWriteFile(journalPath, `${JSON.stringify(initialJournal, null, 2)}\n`);

    return await drivePublicationJournal(options.dataDir, initialJournal, false, options.testHooks);
  } finally {
    if (ownsLock) lock.release();
  }
}
