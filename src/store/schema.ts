import { Database } from "bun:sqlite";

export const GMCP_DB_FILENAME = "gmcp.sqlite";
export const GMCP_APP_ID = "gmcp";
export const CURRENT_SCHEMA_VERSION = 1;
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
] as const;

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
  const row = db.query<{ v: string }, []>("SELECT sqlite_version() AS v").get();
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

/**
 * Validates an existing SQLite database on an independent readonly connection
 * BEFORE any read-write open or persistent PRAGMA is applied (Section 5 precedence).
 * Never mutates the database file.
 */
export function validateExistingDatabaseReadonly(dbPath: string): DatabaseIdentity {
  let checkDb: Database;
  try {
    checkDb = new Database(dbPath, { readonly: true, create: false, strict: true });
  } catch (err) {
    throw new DatabaseValidationError(
      "CORRUPT",
      `Failed to open database readonly at ${dbPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  using db = checkDb;
  const sqliteVersion = assertSupportedSqliteVersion(db);

  let quickCheckRow: { quick_check?: string } | null;
  try {
    quickCheckRow = db.query<{ quick_check?: string }, []>("PRAGMA quick_check").get();
  } catch (err) {
    throw new DatabaseValidationError(
      "CORRUPT",
      `PRAGMA quick_check failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (quickCheckRow?.quick_check !== "ok") {
    throw new DatabaseValidationError(
      "CORRUPT",
      `Database failed PRAGMA quick_check: ${String(quickCheckRow?.quick_check ?? "unknown")}`,
    );
  }

  const uvRow = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
  const userVersion = uvRow?.user_version ?? 0;
  if (userVersion > CURRENT_SCHEMA_VERSION) {
    throw new DatabaseValidationError(
      "UNSUPPORTED_VERSION",
      `Database user_version ${userVersion} is newer than supported schema v${CURRENT_SCHEMA_VERSION}.`,
    );
  }
  if (userVersion !== CURRENT_SCHEMA_VERSION) {
    throw new DatabaseValidationError(
      "IDENTITY_MISMATCH",
      `Database user_version is ${userVersion} (expected ${CURRENT_SCHEMA_VERSION}); refusing to mutate uninitialized or foreign database.`,
    );
  }

  const tableRows = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all();
  const existingTables = new Set(tableRows.map((r) => r.name));
  const missingTables = REQUIRED_TABLES.filter((t) => !existingTables.has(t));
  if (missingTables.length > 0) {
    throw new DatabaseValidationError(
      "SCHEMA_INCOMPLETE",
      `Database is missing required tables: ${missingTables.join(", ")}`,
    );
  }

  const metaRows = db.query<{ key: string; value: string }, []>("SELECT key, value FROM app_meta").all();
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
  const schemaVersion = Number(schemaVersionRaw);
  if (!Number.isInteger(schemaVersion) || schemaVersion !== CURRENT_SCHEMA_VERSION) {
    throw new DatabaseValidationError(
      "IDENTITY_MISMATCH",
      `Database app_meta.schema_version mismatch: expected ${CURRENT_SCHEMA_VERSION}, got "${schemaVersionRaw ?? ""}".`,
    );
  }
  const initializedMs = Number(initializedMsRaw);
  if (!Number.isFinite(initializedMs) || initializedMs < 0) {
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

  const auditMetaRow = db
    .query<{ current_generation: number }, []>("SELECT current_generation FROM audit_meta WHERE singleton = 1")
    .get();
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
 * Initializes Schema v1, identity markers in app_meta, audit_meta singleton,
 * and PRAGMA user_version = 1 inside a single IMMEDIATE transaction.
 */
export function initializeSchemaV1(db: Database, nowMs = Date.now()): DatabaseIdentity {
  const sqliteVersion = assertSupportedSqliteVersion(db);
  const dbInstanceId = Bun.randomUUIDv7();
  const initTx = db.transaction(() => {
    db.exec(SCHEMA_V1_DDL);
    const insertMeta = db.query("INSERT INTO app_meta (key, value) VALUES (?, ?)");
    insertMeta.run("app_id", GMCP_APP_ID);
    insertMeta.run("schema_version", String(CURRENT_SCHEMA_VERSION));
    insertMeta.run("initialized_ms", String(Math.trunc(nowMs)));
    insertMeta.run("db_instance_id", dbInstanceId);
    db.query("INSERT INTO audit_meta (singleton, current_generation) VALUES (1, 0)").run();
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

/**
 * Runs full PRAGMA integrity_check and PRAGMA foreign_key_check on an independent
 * readonly connection (used for backup verification and post-migration checks).
 */
export function verifyDatabaseIntegrity(dbPath: string): {
  ok: boolean;
  integrityResult: string;
  foreignKeyViolations: number;
  identity: DatabaseIdentity;
} {
  const identity = validateExistingDatabaseReadonly(dbPath);
  using db = new Database(dbPath, { readonly: true, create: false, strict: true });
  const integrityRow = db.query<{ integrity_check?: string }, []>("PRAGMA integrity_check").get();
  const integrityResult = integrityRow?.integrity_check ?? "unknown";
  const fkRows = db.query<Record<string, unknown>, []>("PRAGMA foreign_key_check").all();
  return {
    ok: integrityResult === "ok" && fkRows.length === 0,
    integrityResult,
    foreignKeyViolations: fkRows.length,
    identity,
  };
}
