import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import {
  findUnexpectedMemorySchemaArtifacts,
  MEMORY_REQUIRED_COLUMNS,
  MEMORY_REQUIRED_CONSTRAINTS,
  MEMORY_REQUIRED_INDEXES,
  MEMORY_REQUIRED_TABLES,
  SCHEMA_V2_MEMORY_DDL,
  validateMemoryFtsIntegrity,
  validateMemorySchema,
} from "./memory-schema.ts";

export const GMCP_DB_FILENAME = "gmcp.sqlite";
export const GMCP_APP_ID = "gmcp";
/** SQLite PRAGMA application_id (ASCII "GMCP" = 0x474d4350, header bytes 68..71). */
export const GMCP_SQLITE_APPLICATION_ID = 0x474d4350;
export const CURRENT_SCHEMA_VERSION = 2;
export const MIN_SQLITE_VERSION = [3, 51, 3] as const;

export const REQUIRED_TABLES = [
  "app_meta",
  "settings",
  "app_secrets",
  "repositories",
  "oauth_clients",
  "oauth_refresh_tokens",
  "oauth_access_tokens",
  "goals",
  "steer_notes",
  "events",
  "audit_meta",
  "audit_events",
  "snapshots",
  "theme",
  "migration_manifest",
  ...MEMORY_REQUIRED_TABLES,
] as const;

export type RequiredTableName = (typeof REQUIRED_TABLES)[number];

export interface RequiredColumnSpec {
  readonly name: string;
  readonly type: "TEXT" | "INTEGER" | "BLOB";
  readonly notnull: 0 | 1;
  readonly pk: number;
}

export interface RequiredIndexColumnSpec {
  readonly name: string;
  readonly desc: 0 | 1;
}

export interface RequiredIndexSpec {
  readonly name: string;
  readonly table: RequiredTableName;
  readonly columns: readonly RequiredIndexColumnSpec[];
}

export const REQUIRED_TABLE_COLUMNS: Record<RequiredTableName, readonly RequiredColumnSpec[]> = {
  app_meta: [
    { name: "key", type: "TEXT", notnull: 1, pk: 1 },
    { name: "value", type: "TEXT", notnull: 1, pk: 0 },
  ],
  settings: [
    { name: "key", type: "TEXT", notnull: 1, pk: 1 },
    { name: "value_json", type: "TEXT", notnull: 1, pk: 0 },
  ],
  app_secrets: [
    { name: "key", type: "TEXT", notnull: 1, pk: 1 },
    { name: "value", type: "TEXT", notnull: 1, pk: 0 },
    { name: "updated_ms", type: "INTEGER", notnull: 1, pk: 0 },
  ],
  repositories: [
    { name: "id", type: "TEXT", notnull: 1, pk: 1 },
    { name: "sort_order", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "record_json", type: "TEXT", notnull: 1, pk: 0 },
  ],
  oauth_clients: [
    { name: "client_id", type: "TEXT", notnull: 1, pk: 1 },
    { name: "created_ms", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "authorized_ms", type: "INTEGER", notnull: 0, pk: 0 },
    { name: "record_json", type: "TEXT", notnull: 1, pk: 0 },
  ],
  oauth_refresh_tokens: [
    { name: "token_hash", type: "TEXT", notnull: 1, pk: 1 },
    { name: "client_id", type: "TEXT", notnull: 0, pk: 0 },
    { name: "repo_id", type: "TEXT", notnull: 0, pk: 0 },
    { name: "read_only", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "expires_ms", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "record_json", type: "TEXT", notnull: 1, pk: 0 },
  ],
  oauth_access_tokens: [
    { name: "token_hash", type: "TEXT", notnull: 1, pk: 1 },
    { name: "refresh_token_id", type: "TEXT", notnull: 1, pk: 0 },
    { name: "client_id", type: "TEXT", notnull: 0, pk: 0 },
    { name: "repo_id", type: "TEXT", notnull: 0, pk: 0 },
    { name: "read_only", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "expires_ms", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "record_json", type: "TEXT", notnull: 1, pk: 0 },
  ],
  goals: [
    { name: "repo_id", type: "TEXT", notnull: 1, pk: 1 },
    { name: "id", type: "TEXT", notnull: 1, pk: 2 },
    { name: "seq", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "status", type: "TEXT", notnull: 1, pk: 0 },
    { name: "updated_ms", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "record_json", type: "TEXT", notnull: 1, pk: 0 },
  ],
  steer_notes: [
    { name: "repo_id", type: "TEXT", notnull: 1, pk: 1 },
    { name: "id", type: "TEXT", notnull: 1, pk: 2 },
    { name: "seq", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "text", type: "TEXT", notnull: 1, pk: 0 },
    { name: "status", type: "TEXT", notnull: 1, pk: 0 },
    { name: "created_at", type: "TEXT", notnull: 1, pk: 0 },
    { name: "created_ms", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "last_shown_at", type: "TEXT", notnull: 0, pk: 0 },
    { name: "shown_count", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "last_shown_via", type: "TEXT", notnull: 0, pk: 0 },
    { name: "acked_at", type: "TEXT", notnull: 0, pk: 0 },
  ],
  events: [
    { name: "kind", type: "TEXT", notnull: 1, pk: 1 },
    { name: "id", type: "TEXT", notnull: 1, pk: 2 },
    { name: "repo_id", type: "TEXT", notnull: 1, pk: 0 },
    { name: "ts_ms", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "summary_json", type: "TEXT", notnull: 1, pk: 0 },
    { name: "payload_json", type: "TEXT", notnull: 1, pk: 0 },
    { name: "byte_size", type: "INTEGER", notnull: 1, pk: 0 },
  ],
  audit_meta: [
    { name: "singleton", type: "INTEGER", notnull: 0, pk: 1 },
    { name: "current_generation", type: "INTEGER", notnull: 1, pk: 0 },
  ],
  audit_events: [
    { name: "seq", type: "INTEGER", notnull: 0, pk: 1 },
    { name: "generation", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "repo_id", type: "TEXT", notnull: 0, pk: 0 },
    { name: "ts_ms", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "tool", type: "TEXT", notnull: 0, pk: 0 },
    { name: "ok", type: "INTEGER", notnull: 0, pk: 0 },
    { name: "record_json", type: "TEXT", notnull: 1, pk: 0 },
    { name: "byte_size", type: "INTEGER", notnull: 1, pk: 0 },
  ],
  snapshots: [
    { name: "repo_id", type: "TEXT", notnull: 1, pk: 1 },
    { name: "id", type: "TEXT", notnull: 1, pk: 2 },
    { name: "rel_path", type: "TEXT", notnull: 1, pk: 0 },
    { name: "existed", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "created_ms", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "metadata_json", type: "TEXT", notnull: 1, pk: 0 },
    { name: "content", type: "BLOB", notnull: 0, pk: 0 },
  ],
  theme: [
    { name: "singleton", type: "INTEGER", notnull: 0, pk: 1 },
    { name: "record_json", type: "TEXT", notnull: 1, pk: 0 },
  ],
  migration_manifest: [
    { name: "source_path", type: "TEXT", notnull: 1, pk: 1 },
    { name: "sha256", type: "TEXT", notnull: 1, pk: 0 },
    { name: "byte_size", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "record_count", type: "INTEGER", notnull: 1, pk: 0 },
  ],
  ...MEMORY_REQUIRED_COLUMNS,
};

export const REQUIRED_INDEXES: readonly RequiredIndexSpec[] = [
  { name: "repositories_sort", table: "repositories", columns: [{ name: "sort_order", desc: 0 }, { name: "id", desc: 0 }] },
  { name: "oauth_refresh_client", table: "oauth_refresh_tokens", columns: [{ name: "client_id", desc: 0 }] },
  { name: "oauth_refresh_repo", table: "oauth_refresh_tokens", columns: [{ name: "repo_id", desc: 0 }] },
  { name: "oauth_refresh_expires", table: "oauth_refresh_tokens", columns: [{ name: "expires_ms", desc: 0 }] },
  { name: "oauth_access_refresh", table: "oauth_access_tokens", columns: [{ name: "refresh_token_id", desc: 0 }] },
  { name: "oauth_access_client", table: "oauth_access_tokens", columns: [{ name: "client_id", desc: 0 }] },
  { name: "oauth_access_repo", table: "oauth_access_tokens", columns: [{ name: "repo_id", desc: 0 }] },
  { name: "oauth_access_expires", table: "oauth_access_tokens", columns: [{ name: "expires_ms", desc: 0 }] },
  { name: "goals_repo_seq", table: "goals", columns: [{ name: "repo_id", desc: 0 }, { name: "seq", desc: 0 }] },
  { name: "goals_repo_status_seq", table: "goals", columns: [{ name: "repo_id", desc: 0 }, { name: "status", desc: 0 }, { name: "seq", desc: 0 }] },
  { name: "steer_repo_status", table: "steer_notes", columns: [{ name: "repo_id", desc: 0 }, { name: "status", desc: 0 }, { name: "seq", desc: 0 }, { name: "id", desc: 0 }] },
  { name: "steer_repo_seq", table: "steer_notes", columns: [{ name: "repo_id", desc: 0 }, { name: "seq", desc: 0 }] },
  { name: "events_repo_kind_time", table: "events", columns: [{ name: "repo_id", desc: 0 }, { name: "kind", desc: 0 }, { name: "ts_ms", desc: 1 }, { name: "id", desc: 1 }] },
  { name: "events_kind_time", table: "events", columns: [{ name: "kind", desc: 0 }, { name: "ts_ms", desc: 1 }, { name: "id", desc: 1 }] },
  { name: "events_retention", table: "events", columns: [{ name: "ts_ms", desc: 0 }, { name: "id", desc: 0 }, { name: "kind", desc: 0 }] },
  { name: "audit_generation_time", table: "audit_events", columns: [{ name: "generation", desc: 0 }, { name: "ts_ms", desc: 1 }, { name: "seq", desc: 1 }] },
  { name: "audit_repo_time", table: "audit_events", columns: [{ name: "repo_id", desc: 0 }, { name: "generation", desc: 0 }, { name: "ts_ms", desc: 1 }, { name: "seq", desc: 1 }] },
  { name: "snapshots_repo_time", table: "snapshots", columns: [{ name: "repo_id", desc: 0 }, { name: "created_ms", desc: 1 }, { name: "id", desc: 1 }] },
  { name: "snapshots_repo_path_time", table: "snapshots", columns: [{ name: "repo_id", desc: 0 }, { name: "rel_path", desc: 0 }, { name: "created_ms", desc: 1 }, { name: "id", desc: 1 }] },
  ...MEMORY_REQUIRED_INDEXES,
];

const REQUIRED_TABLE_CONSTRAINTS: Partial<Record<RequiredTableName, readonly RegExp[]>> = {
  settings: [/json_valid\s*\(\s*value_json\s*\)/i],
  app_secrets: [
    /key\s+in\s*\(\s*'admin_token'\s*,\s*'auth_pin'\s*\)/i,
    /length\s*\(\s*value\s*\)\s*>\s*0/i,
    /updated_ms\s*>=\s*0/i,
  ],
  repositories: [/json_valid\s*\(\s*record_json\s*\)/i],
  oauth_clients: [/created_ms\s*>=\s*0/i, /json_valid\s*\(\s*record_json\s*\)/i],
  oauth_refresh_tokens: [
    /read_only\s+in\s*\(\s*0\s*,\s*1\s*\)/i,
    /expires_ms\s*>=\s*0/i,
    /json_valid\s*\(\s*record_json\s*\)/i,
  ],
  oauth_access_tokens: [
    /read_only\s+in\s*\(\s*0\s*,\s*1\s*\)/i,
    /expires_ms\s*>=\s*0/i,
    /json_valid\s*\(\s*record_json\s*\)/i,
  ],
  goals: [
    /status\s+in\s*\(\s*'open'\s*,\s*'completed'\s*\)/i,
    /updated_ms\s*>=\s*0/i,
    /json_valid\s*\(\s*record_json\s*\)/i,
  ],
  steer_notes: [
    /status\s+in\s*\(\s*'pending'\s*,\s*'shown'\s*,\s*'acked'\s*\)/i,
    /created_ms\s*>=\s*0/i,
    /shown_count\s*>=\s*0/i,
  ],
  events: [
    /kind\s+in\s*\(\s*'tool'\s*,\s*'output'\s*,\s*'diff'\s*\)/i,
    /ts_ms\s*>=\s*0/i,
    /json_valid\s*\(\s*summary_json\s*\)/i,
    /json_valid\s*\(\s*payload_json\s*\)/i,
    /byte_size\s*>=\s*0/i,
  ],
  audit_meta: [/singleton\s*=\s*1/i, /current_generation\s*>=\s*0/i],
  audit_events: [
    /generation\s*>=\s*0/i,
    /ts_ms\s*>=\s*0/i,
    /ok\s+in\s*\(\s*0\s*,\s*1\s*\)/i,
    /json_valid\s*\(\s*record_json\s*\)/i,
    /byte_size\s*>=\s*0/i,
  ],
  snapshots: [
    /existed\s+in\s*\(\s*0\s*,\s*1\s*\)/i,
    /created_ms\s*>=\s*0/i,
    /json_valid\s*\(\s*metadata_json\s*\)/i,
    /existed\s*=\s*0\s+and\s+content\s+is\s+null/i,
    /existed\s*=\s*1\s+and\s+content\s+is\s+not\s+null/i,
  ],
  theme: [/singleton\s*=\s*1/i, /json_valid\s*\(\s*record_json\s*\)/i],
  migration_manifest: [/byte_size\s*>=\s*0/i, /record_count\s*>=\s*0/i],
  ...MEMORY_REQUIRED_CONSTRAINTS,
};

export const SCHEMA_V1_DDL = `
CREATE TABLE app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL CHECK(json_valid(value_json))
) STRICT;

CREATE TABLE app_secrets (
  key TEXT PRIMARY KEY CHECK(key IN ('admin_token', 'auth_pin')),
  value TEXT NOT NULL CHECK(length(value) > 0),
  updated_ms INTEGER NOT NULL CHECK(updated_ms >= 0)
) STRICT;

CREATE TABLE repositories (
  id TEXT PRIMARY KEY,
  sort_order INTEGER NOT NULL DEFAULT 0,
  record_json TEXT NOT NULL CHECK(json_valid(record_json))
) STRICT;
CREATE INDEX repositories_sort ON repositories(sort_order, id);

CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,
  created_ms INTEGER NOT NULL CHECK(created_ms >= 0),
  authorized_ms INTEGER,
  record_json TEXT NOT NULL CHECK(json_valid(record_json))
) STRICT;

CREATE TABLE oauth_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  client_id TEXT,
  repo_id TEXT,
  read_only INTEGER NOT NULL CHECK(read_only IN (0, 1)),
  expires_ms INTEGER NOT NULL CHECK(expires_ms >= 0),
  record_json TEXT NOT NULL CHECK(json_valid(record_json))
) STRICT;
CREATE INDEX oauth_refresh_client ON oauth_refresh_tokens(client_id);
CREATE INDEX oauth_refresh_repo ON oauth_refresh_tokens(repo_id);
CREATE INDEX oauth_refresh_expires ON oauth_refresh_tokens(expires_ms);

CREATE TABLE oauth_access_tokens (
  token_hash TEXT PRIMARY KEY,
  refresh_token_id TEXT NOT NULL,
  client_id TEXT,
  repo_id TEXT,
  read_only INTEGER NOT NULL CHECK(read_only IN (0, 1)),
  expires_ms INTEGER NOT NULL CHECK(expires_ms >= 0),
  record_json TEXT NOT NULL CHECK(json_valid(record_json))
) STRICT;
CREATE INDEX oauth_access_refresh ON oauth_access_tokens(refresh_token_id);
CREATE INDEX oauth_access_client ON oauth_access_tokens(client_id);
CREATE INDEX oauth_access_repo ON oauth_access_tokens(repo_id);
CREATE INDEX oauth_access_expires ON oauth_access_tokens(expires_ms);

CREATE TABLE goals (
  repo_id TEXT NOT NULL,
  id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open', 'completed')),
  updated_ms INTEGER NOT NULL CHECK(updated_ms >= 0),
  record_json TEXT NOT NULL CHECK(json_valid(record_json)),
  PRIMARY KEY (repo_id, id)
) STRICT;
CREATE INDEX goals_repo_seq ON goals(repo_id, seq);
CREATE INDEX goals_repo_status_seq ON goals(repo_id, status, seq);

CREATE TABLE steer_notes (
  repo_id TEXT NOT NULL,
  id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'shown', 'acked')),
  created_at TEXT NOT NULL,
  created_ms INTEGER NOT NULL CHECK(created_ms >= 0),
  last_shown_at TEXT,
  shown_count INTEGER NOT NULL CHECK(shown_count >= 0),
  last_shown_via TEXT,
  acked_at TEXT,
  PRIMARY KEY (repo_id, id)
) STRICT;
CREATE INDEX steer_repo_status ON steer_notes(repo_id, status, seq, id);
CREATE INDEX steer_repo_seq ON steer_notes(repo_id, seq);

CREATE TABLE events (
  kind TEXT NOT NULL CHECK(kind IN ('tool', 'output', 'diff')),
  id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  ts_ms INTEGER NOT NULL CHECK(ts_ms >= 0),
  summary_json TEXT NOT NULL CHECK(json_valid(summary_json)),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  byte_size INTEGER NOT NULL CHECK(byte_size >= 0),
  PRIMARY KEY (kind, id)
) STRICT;
CREATE INDEX events_repo_kind_time ON events(repo_id, kind, ts_ms DESC, id DESC);
CREATE INDEX events_kind_time ON events(kind, ts_ms DESC, id DESC);
CREATE INDEX events_retention ON events(ts_ms, id, kind);

CREATE TABLE audit_meta (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  current_generation INTEGER NOT NULL CHECK(current_generation >= 0)
) STRICT;

CREATE TABLE audit_events (
  seq INTEGER PRIMARY KEY,
  generation INTEGER NOT NULL CHECK(generation >= 0),
  repo_id TEXT,
  ts_ms INTEGER NOT NULL CHECK(ts_ms >= 0),
  tool TEXT,
  ok INTEGER CHECK(ok IN (0, 1)),
  record_json TEXT NOT NULL CHECK(json_valid(record_json)),
  byte_size INTEGER NOT NULL CHECK(byte_size >= 0)
) STRICT;
CREATE INDEX audit_generation_time ON audit_events(generation, ts_ms DESC, seq DESC);
CREATE INDEX audit_repo_time ON audit_events(repo_id, generation, ts_ms DESC, seq DESC);

CREATE TABLE snapshots (
  repo_id TEXT NOT NULL,
  id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  existed INTEGER NOT NULL CHECK(existed IN (0, 1)),
  created_ms INTEGER NOT NULL CHECK(created_ms >= 0),
  metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json)),
  content BLOB,
  PRIMARY KEY (repo_id, id),
  CHECK((existed = 0 AND content IS NULL) OR (existed = 1 AND content IS NOT NULL))
) STRICT;
CREATE INDEX snapshots_repo_time ON snapshots(repo_id, created_ms DESC, id DESC);
CREATE INDEX snapshots_repo_path_time ON snapshots(repo_id, rel_path, created_ms DESC, id DESC);

CREATE TABLE theme (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  record_json TEXT NOT NULL CHECK(json_valid(record_json))
) STRICT;

CREATE TABLE migration_manifest (
  source_path TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK(byte_size >= 0),
  record_count INTEGER NOT NULL CHECK(record_count >= 0)
) STRICT;
`;

export type DatabaseValidationErrorCode =
  | "SQLITE_VERSION_UNSUPPORTED"
  | "UNSUPPORTED_VERSION"
  | "IDENTITY_MISMATCH"
  | "SCHEMA_INCOMPLETE"
  | "READONLY_RECOVERY_REQUIRED"
  | "CORRUPT";

export class DatabaseValidationError extends Error {
  readonly code: DatabaseValidationErrorCode;

  constructor(code: DatabaseValidationErrorCode, message: string) {
    super(message);
    this.name = "DatabaseValidationError";
    this.code = code;
  }
}

export interface DatabaseIdentity {
  appId: string;
  schemaVersion: number;
  initializedMs: number;
  dbInstanceId: string;
  userVersion: number;
  sqliteVersion: string;
}

export function parseSqliteVersion(versionStr: string): [number, number, number] {
  const parts = versionStr.trim().split(".");
  const major = Number(parts[0] ?? 0);
  const minor = Number(parts[1] ?? 0);
  const patch = Number(parts[2] ?? 0);
  return [
    Number.isFinite(major) ? major : 0,
    Number.isFinite(minor) ? minor : 0,
    Number.isFinite(patch) ? patch : 0,
  ];
}

export function isSqliteVersionSupported(versionStr: string): boolean {
  const [maj, min, pat] = parseSqliteVersion(versionStr);
  const [reqMaj, reqMin, reqPat] = MIN_SQLITE_VERSION;
  if (maj !== reqMaj) return maj > reqMaj;
  if (min !== reqMin) return min > reqMin;
  return pat >= reqPat;
}

export function readSqliteVersion(db: Database): string {
  using stmt = db.prepare<{ v: string }, []>("SELECT sqlite_version() AS v");
  const row = stmt.get();
  return row?.v ?? "";
}

export function assertSupportedSqliteVersion(db: Database): string {
  const version = readSqliteVersion(db);
  if (!isSqliteVersionSupported(version)) {
    throw new DatabaseValidationError(
      "SQLITE_VERSION_UNSUPPORTED",
      `Embedded SQLite ${version} is below minimum supported ${MIN_SQLITE_VERSION.join(".")} (WAL-reset fix required).`,
    );
  }
  return version;
}

const SQLITE_HEADER_MAGIC = "SQLite format 3\0";

/**
 * Inspects the 100-byte SQLite file header without opening SQLite or mutating any file.
 * Rejects non-SQLite/corrupt headers, future user_version (> 1), and foreign/uninitialized
 * user_version (!== 1) before any read-only or WAL-recovery open occurs.
 */
export function readSqliteHeaderInfo(
  dbPath: string,
  options?: { allowSchemaV1?: boolean },
): {
  userVersion: number;
  applicationId: number;
  isWalHeader: boolean;
} {
  const header = Buffer.alloc(100);
  let fd: number;
  try {
    fd = openSync(dbPath, "r");
  } catch (err) {
    throw new DatabaseValidationError(
      "CORRUPT",
      `Failed to open database file at ${dbPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let bytesRead: number;
  try {
    bytesRead = readSync(fd, header, 0, 100, 0);
  } catch (err) {
    throw new DatabaseValidationError(
      "CORRUPT",
      `Failed to read SQLite header at ${dbPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    closeSync(fd);
  }

  if (bytesRead < 100 || header.subarray(0, 16).toString("latin1") !== SQLITE_HEADER_MAGIC) {
    throw new DatabaseValidationError("CORRUPT", `File at ${dbPath} is not a valid SQLite 3 database.`);
  }

  const userVersion = header.readUInt32BE(60);
  const applicationId = header.readUInt32BE(68);
  const isWalHeader = header[18] === 2 && header[19] === 2;
  const hasUncheckpointedWal = isWalHeader && existsSync(`${dbPath}-wal`);
  if (userVersion > CURRENT_SCHEMA_VERSION) {
    throw new DatabaseValidationError(
      "UNSUPPORTED_VERSION",
      `Database user_version ${userVersion} is newer than supported schema v${CURRENT_SCHEMA_VERSION}.`,
    );
  }
  if (applicationId !== GMCP_SQLITE_APPLICATION_ID && !(applicationId === 0 && userVersion === 0 && hasUncheckpointedWal)) {
    throw new DatabaseValidationError(
      "IDENTITY_MISMATCH",
      `Database application_id is 0x${applicationId.toString(16)} (expected 0x${GMCP_SQLITE_APPLICATION_ID.toString(16)}); refusing to mutate foreign database.`,
    );
  }
  const versionAllowed =
    userVersion === CURRENT_SCHEMA_VERSION || (Boolean(options?.allowSchemaV1) && userVersion === 1);
  if (!versionAllowed && !hasUncheckpointedWal) {
    throw new DatabaseValidationError(
      "IDENTITY_MISMATCH",
      `Database user_version is ${userVersion} (expected ${CURRENT_SCHEMA_VERSION}); refusing to mutate uninitialized or foreign database.`,
    );
  }

  return { userVersion, applicationId, isWalHeader };
}

export function isSqliteReadonlyRecoveryError(err: unknown, dbPath?: string): boolean {
  if (!err || typeof err !== "object") return false;
  const code = "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
  const errno = "errno" in err ? Number((err as { errno?: unknown }).errno) : Number.NaN;
  const msg = err instanceof Error ? err.message : String(err);
  if (
    errno === 264 ||
    code === "SQLITE_READONLY_RECOVERY" ||
    code === "SQLITE_READONLY_CANTINIT" ||
    code === "SQLITE_READONLY_ROLLBACK" ||
    msg.includes("SQLITE_READONLY_RECOVERY")
  ) {
    return true;
  }
  if (
    dbPath &&
    (code === "SQLITE_READONLY" || errno === 8 || msg.toLowerCase().includes("readonly database")) &&
    (existsSync(`${dbPath}-wal`) || existsSync(`${dbPath}-journal`))
  ) {
    return true;
  }
  return false;
}

const V1_REQUIRED_TABLES: readonly RequiredTableName[] = REQUIRED_TABLES.filter(
  (t) => !(MEMORY_REQUIRED_TABLES as readonly string[]).includes(t),
);
const MEMORY_INDEX_NAME_SET = new Set(MEMORY_REQUIRED_INDEXES.map((i) => i.name));
const V1_REQUIRED_INDEXES: readonly RequiredIndexSpec[] = REQUIRED_INDEXES.filter(
  (idx) => !MEMORY_INDEX_NAME_SET.has(idx.name),
);

/**
 * Validates an open SQLite connection's integrity, version, required STRICT tables,
 * columns, CHECK constraints, indexes, FTS5 schema (v2), app_meta, and audit_meta
 * singleton using non-cached prepared statements.
 */
export function validateDatabaseConnection(
  db: Database,
  options?: { fullIntegrity?: boolean; dbPathForRecoveryCheck?: string; expectedSchemaVersion?: 1 | 2 },
): DatabaseIdentity {
  const expectedVersion = options?.expectedSchemaVersion ?? CURRENT_SCHEMA_VERSION;
  const requiredTables = expectedVersion === 1 ? V1_REQUIRED_TABLES : REQUIRED_TABLES;
  const requiredIndexes = expectedVersion === 1 ? V1_REQUIRED_INDEXES : REQUIRED_INDEXES;

  const sqliteVersion = assertSupportedSqliteVersion(db);
  const checkPragma = options?.fullIntegrity ? "PRAGMA integrity_check" : "PRAGMA quick_check";
  const checkCol = options?.fullIntegrity ? "integrity_check" : "quick_check";

  let checkRows: Array<Record<string, unknown>>;
  try {
    using stmt = db.prepare<Record<string, unknown>, []>(checkPragma);
    checkRows = stmt.all();
  } catch (err) {
    if (isSqliteReadonlyRecoveryError(err, options?.dbPathForRecoveryCheck)) {
      throw new DatabaseValidationError(
        "READONLY_RECOVERY_REQUIRED",
        `WAL/journal crash recovery is required before validating ${options?.dbPathForRecoveryCheck ?? "database"}.`,
      );
    }
    throw new DatabaseValidationError(
      "CORRUPT",
      `${checkPragma} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const checkValues = checkRows.map((row) => String(row[checkCol] ?? "unknown"));
  if (checkValues.length !== 1 || checkValues[0] !== "ok") {
    throw new DatabaseValidationError(
      "CORRUPT",
      `Database failed ${checkPragma}: ${checkValues.slice(0, 5).join("; ") || "unknown"}`,
    );
  }

  let applicationId: number;
  {
    using appIdStmt = db.prepare<{ application_id: number }, []>("PRAGMA application_id");
    applicationId = appIdStmt.get()?.application_id ?? 0;
  }
  if (applicationId !== GMCP_SQLITE_APPLICATION_ID) {
    throw new DatabaseValidationError(
      "IDENTITY_MISMATCH",
      `Database application_id is 0x${applicationId.toString(16)} (expected 0x${GMCP_SQLITE_APPLICATION_ID.toString(16)}).`,
    );
  }

  let userVersion: number;
  {
    using uvStmt = db.prepare<{ user_version: number }, []>("PRAGMA user_version");
    userVersion = uvStmt.get()?.user_version ?? 0;
  }
  if (userVersion > CURRENT_SCHEMA_VERSION) {
    throw new DatabaseValidationError(
      "UNSUPPORTED_VERSION",
      `Database user_version ${userVersion} is newer than supported schema v${CURRENT_SCHEMA_VERSION}.`,
    );
  }
  if (userVersion !== expectedVersion) {
    throw new DatabaseValidationError(
      "IDENTITY_MISMATCH",
      `Database user_version is ${userVersion} (expected ${expectedVersion}); refusing to mutate uninitialized or foreign database.`,
    );
  }

  let tableRows: Array<{ name: string; sql: string | null }>;
  {
    using tblStmt = db.prepare<{ name: string; sql: string | null }, []>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table'",
    );
    tableRows = tblStmt.all();
  }
  const tableSqlByName = new Map(tableRows.map((r) => [r.name, r.sql ?? ""]));
  const missingTables = requiredTables.filter((t) => !tableSqlByName.has(t));
  if (missingTables.length > 0) {
    throw new DatabaseValidationError(
      "SCHEMA_INCOMPLETE",
      `Database is missing required tables: ${missingTables.join(", ")}`,
    );
  }

  // Validate STRICT mode on every required table via PRAGMA table_list
  let tableListRows: Array<{ name: string; strict: number }>;
  {
    using tlStmt = db.prepare<{ name: string; strict: number }, []>("PRAGMA table_list");
    tableListRows = tlStmt.all();
  }
  const strictByTable = new Map(tableListRows.map((r) => [r.name, r.strict]));
  for (const table of requiredTables) {
    if (strictByTable.get(table) !== 1) {
      throw new DatabaseValidationError(
        "SCHEMA_INCOMPLETE",
        `Required table "${table}" is missing STRICT table constraint.`,
      );
    }

    // Validate required columns (name, STRICT declared type, NOT NULL, and PRIMARY KEY order)
    using colStmt = db.prepare<{ name: string; type: string; notnull: number; pk: number }, []>(
      `PRAGMA table_info("${table}")`,
    );
    const colByName = new Map(colStmt.all().map((c) => [c.name, c]));
    for (const reqCol of REQUIRED_TABLE_COLUMNS[table]) {
      const actual = colByName.get(reqCol.name);
      if (!actual) {
        throw new DatabaseValidationError(
          "SCHEMA_INCOMPLETE",
          `Required table "${table}" is missing column "${reqCol.name}".`,
        );
      }
      if (actual.type.trim().toUpperCase() !== reqCol.type) {
        throw new DatabaseValidationError(
          "SCHEMA_INCOMPLETE",
          `Column "${table}.${reqCol.name}" has type "${actual.type}"; expected "${reqCol.type}".`,
        );
      }
      if (actual.notnull !== reqCol.notnull) {
        throw new DatabaseValidationError(
          "SCHEMA_INCOMPLETE",
          `Column "${table}.${reqCol.name}" has notnull=${actual.notnull}; expected ${reqCol.notnull}.`,
        );
      }
      if (actual.pk !== reqCol.pk) {
        throw new DatabaseValidationError(
          "SCHEMA_INCOMPLETE",
          `Column "${table}.${reqCol.name}" has pk=${actual.pk}; expected ${reqCol.pk}.`,
        );
      }
    }

    // Validate required CHECK constraints in table DDL
    const constraintPatterns = REQUIRED_TABLE_CONSTRAINTS[table];
    if (constraintPatterns) {
      const ddl = tableSqlByName.get(table) ?? "";
      for (const pattern of constraintPatterns) {
        if (!pattern.test(ddl)) {
          throw new DatabaseValidationError(
            "SCHEMA_INCOMPLETE",
            `Required table "${table}" is missing required CHECK constraint (${pattern.source}).`,
          );
        }
      }
    }
  }

  // Validate required indexes: table binding, non-partial status, exact key columns, and ASC/DESC direction
  const indexMetaByName = new Map<string, { table: RequiredTableName; partial: number }>();
  for (const table of requiredTables) {
    using idxListStmt = db.prepare<{ name: string; partial: number }, []>(`PRAGMA index_list("${table}")`);
    for (const row of idxListStmt.all()) {
      indexMetaByName.set(row.name, { table, partial: row.partial });
    }
  }
  for (const reqIdx of requiredIndexes) {
    const meta = indexMetaByName.get(reqIdx.name);
    if (!meta || meta.table !== reqIdx.table) {
      throw new DatabaseValidationError(
        "SCHEMA_INCOMPLETE",
        `Database is missing required index "${reqIdx.name}" on table "${reqIdx.table}".`,
      );
    }
    if (meta.partial !== 0) {
      throw new DatabaseValidationError(
        "SCHEMA_INCOMPLETE",
        `Index "${reqIdx.name}" must not be a partial index.`,
      );
    }
    using idxInfoStmt = db.prepare<{ seqno: number; name: string | null; desc: number; key: number }, []>(
      `PRAGMA index_xinfo("${reqIdx.name}")`,
    );
    const actualCols = idxInfoStmt
      .all()
      .filter((r) => r.key === 1)
      .sort((a, b) => a.seqno - b.seqno)
      .map((r) => ({ name: r.name ?? "", desc: r.desc }));
    const columnsMatch =
      actualCols.length === reqIdx.columns.length &&
      reqIdx.columns.every(
        (col, idx) => actualCols[idx]?.name === col.name && actualCols[idx]?.desc === col.desc,
      );
    if (!columnsMatch) {
      const actualDesc = actualCols.map((c) => `${c.name}${c.desc ? " DESC" : ""}`).join(", ");
      const expectedDesc = reqIdx.columns.map((c) => `${c.name}${c.desc ? " DESC" : ""}`).join(", ");
      throw new DatabaseValidationError(
        "SCHEMA_INCOMPLETE",
        `Index "${reqIdx.name}" has columns (${actualDesc}); expected (${expectedDesc}).`,
      );
    }
  }

  if (expectedVersion === 1) {
    const unexpectedArtifacts = findUnexpectedMemorySchemaArtifacts(db);
    if (unexpectedArtifacts.length > 0) {
      throw new DatabaseValidationError(
        "SCHEMA_INCOMPLETE",
        `Schema v1 database contains unexpected memory-schema artifacts: ${unexpectedArtifacts.join(", ")}`,
      );
    }
  } else if (expectedVersion === CURRENT_SCHEMA_VERSION) {
    const memorySchemaErrors = validateMemorySchema(db);
    if (memorySchemaErrors.length > 0) {
      throw new DatabaseValidationError(
        "SCHEMA_INCOMPLETE",
        `Memory FTS5 schema validation failed: ${memorySchemaErrors.join(" ")}`,
      );
    }
  }

  let metaRows: Array<{ key: string; value: string }>;
  {
    using metaStmt = db.prepare<{ key: string; value: string }, []>("SELECT key, value FROM app_meta");
    metaRows = metaStmt.all();
  }
  const meta = new Map(metaRows.map((r) => [r.key, r.value]));
  const appId = meta.get("app_id");
  const schemaVersionRaw = meta.get("schema_version");
  const initializedMsRaw = meta.get("initialized_ms");
  const dbInstanceId = meta.get("db_instance_id");

  if (appId !== GMCP_APP_ID) {
    throw new DatabaseValidationError(
      "IDENTITY_MISMATCH",
      `Database app_meta.app_id mismatch: expected "${GMCP_APP_ID}", got "${appId ?? ""}".`,
    );
  }
  const schemaVersionTrimmed = typeof schemaVersionRaw === "string" ? schemaVersionRaw.trim() : "";
  const schemaVersion = schemaVersionTrimmed.length > 0 ? Number(schemaVersionTrimmed) : Number.NaN;
  if (!Number.isInteger(schemaVersion) || schemaVersion !== expectedVersion) {
    throw new DatabaseValidationError(
      "IDENTITY_MISMATCH",
      `Database app_meta.schema_version mismatch: expected ${expectedVersion}, got "${schemaVersionRaw ?? ""}".`,
    );
  }
  const initializedMsTrimmed = typeof initializedMsRaw === "string" ? initializedMsRaw.trim() : "";
  const initializedMs = initializedMsTrimmed.length > 0 ? Number(initializedMsTrimmed) : Number.NaN;
  if (!Number.isInteger(initializedMs) || initializedMs < 0) {
    throw new DatabaseValidationError(
      "IDENTITY_MISMATCH",
      `Database app_meta.initialized_ms is missing or invalid.`,
    );
  }
  if (!dbInstanceId || dbInstanceId.trim().length === 0) {
    throw new DatabaseValidationError(
      "IDENTITY_MISMATCH",
      `Database app_meta.db_instance_id is missing.`,
    );
  }

  let auditMetaRow: { current_generation: number } | null;
  {
    using auditStmt = db.prepare<{ current_generation: number }, []>(
      "SELECT current_generation FROM audit_meta WHERE singleton = 1",
    );
    auditMetaRow = auditStmt.get();
  }
  if (!auditMetaRow || !Number.isInteger(auditMetaRow.current_generation) || auditMetaRow.current_generation < 0) {
    throw new DatabaseValidationError(
      "SCHEMA_INCOMPLETE",
      `Database audit_meta singleton row is missing or invalid.`,
    );
  }

  return {
    appId,
    schemaVersion,
    initializedMs,
    dbInstanceId,
    userVersion,
    sqliteVersion,
  };
}

/**
 * Single zero-mutation readonly opener shared by all validation and integrity entry points.
 * Checks the 100-byte SQLite header first and refuses to open SQLite readonly when an
 * uncheckpointed WAL lacks `-shm` (preventing SQLite from creating `-shm` in the live directory).
 */
export function openValidatedReadonlyConnection(
  dbPath: string,
  actionLabel: string,
  options?: { allowSchemaV1?: boolean },
): Database {
  const header = readSqliteHeaderInfo(dbPath, options);
  if (header.isWalHeader && existsSync(`${dbPath}-wal`) && !existsSync(`${dbPath}-shm`)) {
    throw new DatabaseValidationError(
      "READONLY_RECOVERY_REQUIRED",
      `Uncheckpointed WAL without -shm requires isolated scratch-copy recovery before ${actionLabel} ${dbPath}.`,
    );
  }

  try {
    return new Database(dbPath, { readonly: true, create: false, strict: true });
  } catch (err) {
    if (isSqliteReadonlyRecoveryError(err, dbPath)) {
      throw new DatabaseValidationError(
        "READONLY_RECOVERY_REQUIRED",
        `WAL/journal crash recovery is required before ${actionLabel} ${dbPath}.`,
      );
    }
    throw new DatabaseValidationError(
      "CORRUPT",
      `Failed to open database readonly for ${actionLabel} at ${dbPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Validates an existing SQLite database on an independent readonly connection
 * BEFORE any read-write open or persistent PRAGMA is applied (Section 5 precedence).
 * Never mutates the database file. Throws READONLY_RECOVERY_REQUIRED if the 100-byte
 * header confirms schema v2 but WAL crash recovery requires a write handle.
 */
export function validateExistingDatabaseReadonly(dbPath: string): DatabaseIdentity {
  using db = openValidatedReadonlyConnection(dbPath, "validating");
  return validateDatabaseConnection(db, { fullIntegrity: false, dbPathForRecoveryCheck: dbPath });
}

/**
 * Validates a Schema v1 database connection (quick/full integrity, application_id, user_version=1,
 * full STRICT tables, columns, CHECK constraints, indexes, app_meta, and audit_meta singleton)
 * before any in-place v1->v2 upgrade.
 */
export function validateSchemaV1Connection(
  db: Database,
  options?: { fullIntegrity?: boolean; dbPathForRecoveryCheck?: string },
): DatabaseIdentity {
  return validateDatabaseConnection(db, { ...options, expectedSchemaVersion: 1 });
}

/**
 * Zero-mutation readonly validation for a Schema v1 database prior to live v1->v2 upgrade.
 */
export function validateSchemaV1Readonly(dbPath: string): DatabaseIdentity {
  using db = openValidatedReadonlyConnection(dbPath, "validating v1", { allowSchemaV1: true });
  return validateSchemaV1Connection(db, { dbPathForRecoveryCheck: dbPath });
}

/**
 * Initializes immutable Schema v1 (strictly version 1; used for v1→v2 upgrade test fixtures).
 */
export function initializeSchemaV1(db: Database, nowMs = Date.now()): DatabaseIdentity {
  const sqliteVersion = assertSupportedSqliteVersion(db);
  const dbInstanceId = Bun.randomUUIDv7();
  const initTx = db.transaction(() => {
    db.exec(SCHEMA_V1_DDL);
    using insertMeta = db.prepare("INSERT INTO app_meta (key, value) VALUES (?, ?)");
    insertMeta.run("app_id", GMCP_APP_ID);
    insertMeta.run("schema_version", "1");
    insertMeta.run("initialized_ms", String(Math.trunc(nowMs)));
    insertMeta.run("db_instance_id", dbInstanceId);
    using insertAuditMeta = db.prepare("INSERT INTO audit_meta (singleton, current_generation) VALUES (1, 0)");
    insertAuditMeta.run();
    db.exec(`PRAGMA application_id = ${GMCP_SQLITE_APPLICATION_ID};`);
    db.exec("PRAGMA user_version = 1;");
  });
  initTx.immediate();

  return {
    appId: GMCP_APP_ID,
    schemaVersion: 1,
    initializedMs: Math.trunc(nowMs),
    dbInstanceId,
    userVersion: 1,
    sqliteVersion,
  };
}

/**
 * Initializes Schema v2 (base tables + memory_repo_scopes + memory_entries + memory_fts +
 * triggers), identity markers in app_meta, audit_meta singleton, and PRAGMA user_version = 2
 * inside a single IMMEDIATE transaction.
 */
export function initializeSchemaV2(db: Database, nowMs = Date.now()): DatabaseIdentity {
  const sqliteVersion = assertSupportedSqliteVersion(db);
  const dbInstanceId = Bun.randomUUIDv7();
  const initTx = db.transaction(() => {
    db.exec(SCHEMA_V1_DDL);
    db.exec(SCHEMA_V2_MEMORY_DDL);
    using insertMeta = db.prepare("INSERT INTO app_meta (key, value) VALUES (?, ?)");
    insertMeta.run("app_id", GMCP_APP_ID);
    insertMeta.run("schema_version", String(CURRENT_SCHEMA_VERSION));
    insertMeta.run("initialized_ms", String(Math.trunc(nowMs)));
    insertMeta.run("db_instance_id", dbInstanceId);
    using insertAuditMeta = db.prepare("INSERT INTO audit_meta (singleton, current_generation) VALUES (1, 0)");
    insertAuditMeta.run();
    db.exec(`PRAGMA application_id = ${GMCP_SQLITE_APPLICATION_ID};`);
    db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`);
  });
  initTx.immediate();

  return {
    appId: GMCP_APP_ID,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    initializedMs: Math.trunc(nowMs),
    dbInstanceId,
    userVersion: CURRENT_SCHEMA_VERSION,
    sqliteVersion,
  };
}

export interface UpgradeSchemaV1ToV2TestHooks {
  /** Test-only hook invoked inside the upgrade transaction immediately before full v2 validation and COMMIT. */
  onBeforeCommitValidate?: (db: Database) => void;
}

/**
 * Upgrades an already-validated Schema v1 database to Schema v2 inside a single
 * synchronous `BEGIN IMMEDIATE ... COMMIT` transaction.
 *
 * Rejects any unexpected pre-existing memory-schema artifacts in v1 before running DDL,
 * and validates the complete v2 schema (tables, STRICT, columns, CHECK constraints,
 * indexes, FTS5 definition + shadow tables + sync triggers, app_meta, user_version,
 * FTS5 integrity-check, and foreign_key_check) BEFORE committing.
 */
export function upgradeSchemaV1ToV2InTx(
  db: Database,
  testHooks?: UpgradeSchemaV1ToV2TestHooks,
): { seededRepos: number } {
  let seededRepos = 0;
  const tx = db.transaction(() => {
    const unexpectedArtifacts = findUnexpectedMemorySchemaArtifacts(db);
    if (unexpectedArtifacts.length > 0) {
      throw new DatabaseValidationError(
        "SCHEMA_INCOMPLETE",
        `Refusing v1->v2 upgrade: unexpected memory-schema artifacts already exist in v1 database: ${unexpectedArtifacts.join(", ")}`,
      );
    }

    db.exec(SCHEMA_V2_MEMORY_DDL);

    using repoStmt = db.prepare<{ id: string }, []>("SELECT id FROM repositories");
    using seedScope = db.prepare(
      "INSERT OR IGNORE INTO memory_repo_scopes (repo_id, generation) VALUES (?, ?)",
    );
    for (const row of repoStmt.all()) {
      const info = seedScope.run(row.id, Bun.randomUUIDv7());
      if (info.changes > 0) seededRepos += 1;
    }

    using updateMeta = db.prepare("UPDATE app_meta SET value = ? WHERE key = 'schema_version'");
    const updated = updateMeta.run(String(CURRENT_SCHEMA_VERSION));
    if (updated.changes !== 1) {
      throw new Error(`Failed to update app_meta.schema_version to ${CURRENT_SCHEMA_VERSION}.`);
    }
    db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`);

    testHooks?.onBeforeCommitValidate?.(db);

    validateDatabaseConnection(db, {
      fullIntegrity: false,
      expectedSchemaVersion: CURRENT_SCHEMA_VERSION,
    });
    validateMemoryFtsIntegrity(db);

    using fkStmt = db.prepare<Record<string, unknown>, []>("PRAGMA foreign_key_check");
    const fkViolations = fkStmt.all();
    if (fkViolations.length > 0) {
      throw new Error(`Post-upgrade PRAGMA foreign_key_check found ${fkViolations.length} violation(s).`);
    }
  });
  tx.immediate();

  return { seededRepos };
}

/**
 * Runs full PRAGMA integrity_check and PRAGMA foreign_key_check on a single
 * independent readonly connection (used for backup verification and post-migration checks).
 */
export function verifyDatabaseIntegrity(dbPath: string): {
  ok: boolean;
  integrityResult: string;
  foreignKeyViolations: number;
  identity: DatabaseIdentity;
} {
  using db = openValidatedReadonlyConnection(dbPath, "verifying");
  const identity = validateDatabaseConnection(db, { fullIntegrity: true, dbPathForRecoveryCheck: dbPath });
  using fkStmt = db.prepare<Record<string, unknown>, []>("PRAGMA foreign_key_check");
  const fkRows = fkStmt.all();
  return {
    ok: fkRows.length === 0,
    integrityResult: "ok",
    foreignKeyViolations: fkRows.length,
    identity,
  };
}
