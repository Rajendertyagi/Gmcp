import { Database } from "bun:sqlite";
import type { RequiredColumnSpec, RequiredIndexSpec } from "./schema.ts";

export const MEMORY_REQUIRED_TABLES = [
  "memory_repo_scopes",
  "memory_entries",
] as const;

export type MemoryRequiredTableName = (typeof MEMORY_REQUIRED_TABLES)[number];

export const MEMORY_REQUIRED_COLUMNS: Record<MemoryRequiredTableName, readonly RequiredColumnSpec[]> = {
  memory_repo_scopes: [
    { name: "repo_id", type: "TEXT", notnull: 1, pk: 1 },
    { name: "generation", type: "TEXT", notnull: 1, pk: 0 },
  ],
  memory_entries: [
    { name: "row_id", type: "INTEGER", notnull: 1, pk: 1 },
    { name: "id", type: "TEXT", notnull: 1, pk: 0 },
    { name: "scope_key", type: "TEXT", notnull: 1, pk: 0 },
    { name: "repo_id", type: "TEXT", notnull: 0, pk: 0 },
    { name: "layer", type: "TEXT", notnull: 1, pk: 0 },
    { name: "kind", type: "TEXT", notnull: 1, pk: 0 },
    { name: "title", type: "TEXT", notnull: 1, pk: 0 },
    { name: "content", type: "TEXT", notnull: 1, pk: 0 },
    { name: "tags_json", type: "TEXT", notnull: 1, pk: 0 },
    { name: "tags_text", type: "TEXT", notnull: 1, pk: 0 },
    { name: "entity", type: "TEXT", notnull: 0, pk: 0 },
    { name: "source_ref", type: "TEXT", notnull: 0, pk: 0 },
    { name: "importance", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "confidence", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "created_ms", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "updated_ms", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "event_ms", type: "INTEGER", notnull: 0, pk: 0 },
    { name: "expires_ms", type: "INTEGER", notnull: 0, pk: 0 },
    { name: "status", type: "TEXT", notnull: 1, pk: 0 },
    { name: "supersedes_id", type: "TEXT", notnull: 0, pk: 0 },
    { name: "content_hash", type: "TEXT", notnull: 1, pk: 0 },
    { name: "byte_size", type: "INTEGER", notnull: 1, pk: 0 },
  ],
};

export const MEMORY_REQUIRED_INDEXES: readonly RequiredIndexSpec[] = [
  {
    name: "idx_memory_scope_status_updated",
    table: "memory_entries",
    columns: [
      { name: "scope_key", desc: 0 },
      { name: "status", desc: 0 },
      { name: "updated_ms", desc: 1 },
      { name: "id", desc: 0 },
    ],
  },
  {
    name: "idx_memory_scope_layer_kind",
    table: "memory_entries",
    columns: [
      { name: "scope_key", desc: 0 },
      { name: "status", desc: 0 },
      { name: "layer", desc: 0 },
      { name: "kind", desc: 0 },
      { name: "updated_ms", desc: 1 },
      { name: "id", desc: 0 },
    ],
  },
  {
    name: "idx_memory_scope_hash",
    table: "memory_entries",
    columns: [
      { name: "scope_key", desc: 0 },
      { name: "layer", desc: 0 },
      { name: "kind", desc: 0 },
      { name: "content_hash", desc: 0 },
      { name: "status", desc: 0 },
    ],
  },
  {
    name: "idx_memory_scope_expiry",
    table: "memory_entries",
    columns: [
      { name: "scope_key", desc: 0 },
      { name: "status", desc: 0 },
      { name: "expires_ms", desc: 0 },
    ],
  },
  {
    name: "idx_memory_repo",
    table: "memory_entries",
    columns: [{ name: "repo_id", desc: 0 }],
  },
];

export const MEMORY_REQUIRED_CONSTRAINTS: Record<MemoryRequiredTableName, readonly RegExp[]> = {
  memory_repo_scopes: [/references\s+repositories\s*\(\s*id\s*\)\s+on\s+delete\s+cascade/i],
  memory_entries: [
    /layer\s+in\s*\(\s*'episodic'\s*,\s*'semantic'\s*,\s*'procedural'\s*,\s*'resource'\s*\)/i,
    /kind\s+in\s*\(\s*'note'\s*,\s*'handoff'\s*\)/i,
    /status\s+in\s*\(\s*'active'\s*,\s*'superseded'\s*,\s*'forgotten'\s*\)/i,
    /deferrable\s+initially\s+deferred/i,
  ],
};

export const MEMORY_REQUIRED_TRIGGERS = [
  "memory_entries_ai",
  "memory_entries_ad",
  "memory_entries_au",
] as const;

export type MemoryRequiredTriggerName = (typeof MEMORY_REQUIRED_TRIGGERS)[number];

/**
 * Canonical trigger DDL definitions (single source of truth shared by DDL creation
 * and `validateMemorySchema` anti-tamper verification).
 */
export const MEMORY_TRIGGER_DEFINITIONS: Record<MemoryRequiredTriggerName, string> = {
  memory_entries_ai: `CREATE TRIGGER memory_entries_ai AFTER INSERT ON memory_entries BEGIN
  INSERT INTO memory_fts(rowid, title, content, entity, tags_text)
  VALUES (new.row_id, new.title, new.content, coalesce(new.entity, ''), new.tags_text);
END`,
  memory_entries_ad: `CREATE TRIGGER memory_entries_ad AFTER DELETE ON memory_entries BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, title, content, entity, tags_text)
  VALUES ('delete', old.row_id, old.title, old.content, coalesce(old.entity, ''), old.tags_text);
END`,
  memory_entries_au: `CREATE TRIGGER memory_entries_au AFTER UPDATE OF title, content, entity, tags_text ON memory_entries BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, title, content, entity, tags_text)
  VALUES ('delete', old.row_id, old.title, old.content, coalesce(old.entity, ''), old.tags_text);
  INSERT INTO memory_fts(rowid, title, content, entity, tags_text)
  VALUES (new.row_id, new.title, new.content, coalesce(new.entity, ''), new.tags_text);
END`,
};

function normalizeTriggerSql(sql: string): string {
  return sql.replace(/\s+/g, " ").replace(/;\s*$/, "").trim().toLowerCase();
}

export const MEMORY_FTS_SHADOW_TABLES = [
  "memory_fts_data",
  "memory_fts_idx",
  "memory_fts_docsize",
  "memory_fts_config",
] as const;

export const MEMORY_FTS_REQUIRED_COLUMNS = [
  "title",
  "content",
  "entity",
  "tags_text",
] as const;

const MEMORY_SCHEMA_OBJECT_NAMES = new Set<string>([
  ...MEMORY_REQUIRED_TABLES,
  "memory_fts",
  ...MEMORY_FTS_SHADOW_TABLES,
  ...MEMORY_REQUIRED_INDEXES.map((idx) => idx.name),
  ...MEMORY_REQUIRED_TRIGGERS,
]);

/**
 * Detects unexpected v2 memory-schema objects (tables, FTS5 virtual/shadow tables,
 * indexes, triggers, or colliding views) already present in a Schema v1 database.
 */
export function findUnexpectedMemorySchemaArtifacts(db: Database): string[] {
  using stmt = db.prepare<{ type: string; name: string; tbl_name: string }, []>(
    "SELECT type, name, tbl_name FROM sqlite_master WHERE name IS NOT NULL",
  );
  const found: string[] = [];
  for (const row of stmt.all()) {
    const nameLower = row.name.toLowerCase();
    const tblLower = (row.tbl_name ?? "").toLowerCase();
    const isMemoryObject =
      MEMORY_SCHEMA_OBJECT_NAMES.has(nameLower) ||
      nameLower.startsWith("memory_fts_") ||
      tblLower === "memory_entries" ||
      tblLower === "memory_repo_scopes" ||
      tblLower === "memory_fts";
    if (isMemoryObject) {
      found.push(`${row.type}:${row.name}`);
    }
  }
  return found.sort();
}

/**
 * Canonical Schema v2 memory extension DDL.
 *
 * Official SQLite FTS5 durability rule:
 * Never run `INSERT OR REPLACE` / `REPLACE INTO` on `memory_entries` (when
 * `recursive_triggers` is off, SQLite skips the `AFTER DELETE` trigger for
 * displaced rows and corrupts external-content FTS5).
 */
export const SCHEMA_V2_MEMORY_DDL = `
CREATE TABLE memory_repo_scopes (
  repo_id    TEXT PRIMARY KEY NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  generation TEXT NOT NULL UNIQUE
) STRICT;

CREATE TABLE memory_entries (
  row_id        INTEGER PRIMARY KEY NOT NULL,
  id            TEXT NOT NULL UNIQUE,
  scope_key     TEXT NOT NULL,
  repo_id       TEXT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  layer         TEXT NOT NULL CHECK (layer IN ('episodic','semantic','procedural','resource')),
  kind          TEXT NOT NULL CHECK (kind IN ('note','handoff')),
  title         TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  content       TEXT NOT NULL CHECK (length(content) >= 1),
  tags_json     TEXT NOT NULL CHECK (json_valid(tags_json)),
  tags_text     TEXT NOT NULL,
  entity        TEXT NULL,
  source_ref    TEXT NULL,
  importance    INTEGER NOT NULL CHECK (importance BETWEEN 0 AND 100),
  confidence    INTEGER NOT NULL CHECK (confidence BETWEEN 0 AND 100),
  created_ms    INTEGER NOT NULL CHECK (created_ms >= 0),
  updated_ms    INTEGER NOT NULL CHECK (updated_ms >= 0),
  event_ms      INTEGER NULL CHECK (event_ms IS NULL OR event_ms >= 0),
  expires_ms    INTEGER NULL CHECK (expires_ms IS NULL OR expires_ms >= created_ms),
  status        TEXT NOT NULL CHECK (status IN ('active','superseded','forgotten')),
  supersedes_id TEXT NULL,
  content_hash  TEXT NOT NULL CHECK (length(content_hash) = 64),
  byte_size     INTEGER NOT NULL CHECK (byte_size >= 0),
  CHECK ((scope_key = 'global' AND repo_id IS NULL) OR (scope_key = 'repo:' || repo_id AND repo_id IS NOT NULL)),
  CHECK (kind != 'handoff' OR layer = 'episodic'),
  CHECK (supersedes_id IS NULL OR supersedes_id != id),
  UNIQUE (scope_key, id),
  UNIQUE (scope_key, supersedes_id),
  FOREIGN KEY (scope_key, supersedes_id) REFERENCES memory_entries(scope_key, id)
    ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE INDEX idx_memory_scope_status_updated ON memory_entries(scope_key, status, updated_ms DESC, id);
CREATE INDEX idx_memory_scope_layer_kind     ON memory_entries(scope_key, status, layer, kind, updated_ms DESC, id);
CREATE INDEX idx_memory_scope_hash           ON memory_entries(scope_key, layer, kind, content_hash, status);
CREATE INDEX idx_memory_scope_expiry         ON memory_entries(scope_key, status, expires_ms);
CREATE INDEX idx_memory_repo                 ON memory_entries(repo_id);

CREATE VIRTUAL TABLE memory_fts USING fts5(
  title, content, entity, tags_text,
  content='memory_entries', content_rowid='row_id',
  tokenize="unicode61 remove_diacritics 2 tokenchars '-_'"
);

${MEMORY_TRIGGER_DEFINITIONS.memory_entries_ai};

${MEMORY_TRIGGER_DEFINITIONS.memory_entries_ad};

${MEMORY_TRIGGER_DEFINITIONS.memory_entries_au};
`;

export interface Fts5CapabilityResult {
  ok: boolean;
  error?: string;
}

/**
 * Ephemeral `:memory:` probe verifying bundled SQLite supports external-content
 * FTS5, `unicode61 remove_diacritics 2 tokenchars '-_'`, triggers, weighted `bm25()`,
 * `integrity-check` (`rank=1`), and deferred self-FK whole-chain deletion.
 */
export function probeFts5Capability(): Fts5CapabilityResult {
  const db = new Database(":memory:", { strict: true });
  try {
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("CREATE TABLE repositories (id TEXT PRIMARY KEY) STRICT;");
    db.exec(SCHEMA_V2_MEMORY_DDL);
    db.query("INSERT INTO repositories (id) VALUES (?)").run("probe");
    const now = Date.now();
    const id1 = Bun.randomUUIDv7();
    const id2 = Bun.randomUUIDv7();
    const hash = "0".repeat(64);
    const tx = db.transaction(() => {
      db.query(
        `INSERT INTO memory_entries
          (id, scope_key, repo_id, layer, kind, title, content, tags_json, tags_text, entity, source_ref, importance, confidence, created_ms, updated_ms, event_ms, expires_ms, status, supersedes_id, content_hash, byte_size)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id1, "repo:probe", "probe", "semantic", "note", "ERR_TIMEOUT note", "Handle wp7-cdp-verify cleanly", "[]", "", "SQLite", null, 50, 80, now, now, null, null, "superseded", null, hash, 42);
      db.query(
        `INSERT INTO memory_entries
          (id, scope_key, repo_id, layer, kind, title, content, tags_json, tags_text, entity, source_ref, importance, confidence, created_ms, updated_ms, event_ms, expires_ms, status, supersedes_id, content_hash, byte_size)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id2, "repo:probe", "probe", "semantic", "note", "ERR_TIMEOUT v2", "Updated wp7-cdp-verify guidance", "[]", "", "SQLite", null, 50, 80, now + 1, now + 1, null, null, "active", id1, hash, 45);
    });
    tx.immediate();

    const hit = db
      .query<{ id: string; score: number }, [string]>(
        `SELECT m.id, bm25(memory_fts, 10.0, 1.0, 6.0, 4.0) AS score
         FROM memory_fts
         JOIN memory_entries m ON m.row_id = memory_fts.rowid
         WHERE memory_fts MATCH ? AND m.status = 'active'
         ORDER BY score ASC`,
      )
      .get('"ERR_TIMEOUT"');
    if (!hit || hit.id !== id2) {
      return { ok: false, error: "FTS5 bm25 query did not match expected active row." };
    }

    validateMemoryFtsIntegrity(db);

    const delTx = db.transaction(() => {
      db.query("DELETE FROM memory_entries WHERE repo_id = ?").run("probe");
    });
    delTx.immediate();

    const remaining = db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM memory_entries").get()?.c ?? -1;
    if (remaining !== 0) {
      return { ok: false, error: `Expected 0 rows after chain delete, got ${remaining}.` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    try {
      db.close(true);
    } catch {
      // ignore close error on ephemeral probe
    }
  }
}

/**
 * Validates that `memory_fts`, its SQLite-managed shadow tables, tokenizer/content
 * linkage, and the 3 external-content sync triggers exist intact.
 */
export function validateMemorySchema(db: Database): string[] {
  const errors: string[] = [];

  using tblStmt = db.prepare<{ name: string; sql: string | null }, []>(
    "SELECT name, sql FROM sqlite_master WHERE type = 'table'",
  );
  const tables = new Map(tblStmt.all().map((r) => [r.name, r.sql ?? ""]));

  const ftsSql = tables.get("memory_fts");
  if (!ftsSql) {
    errors.push("Missing virtual table memory_fts.");
  } else {
    if (!/using\s+fts5/i.test(ftsSql)) {
      errors.push("memory_fts is not an FTS5 virtual table.");
    }
    using ftsColStmt = db.prepare<{ name: string }, []>('PRAGMA table_info("memory_fts")');
    const ftsCols = ftsColStmt.all().map((c) => c.name);
    const ftsColsMatch =
      ftsCols.length === MEMORY_FTS_REQUIRED_COLUMNS.length &&
      MEMORY_FTS_REQUIRED_COLUMNS.every((col, idx) => ftsCols[idx] === col);
    if (!ftsColsMatch) {
      errors.push(
        `memory_fts columns mismatch (got [${ftsCols.join(", ")}], expected [${MEMORY_FTS_REQUIRED_COLUMNS.join(", ")}]).`,
      );
    }
    if (
      !/content\s*=\s*['"]memory_entries['"]/i.test(ftsSql) ||
      !/content_rowid\s*=\s*['"]row_id['"]/i.test(ftsSql)
    ) {
      errors.push("memory_fts external-content linkage mismatch.");
    }
    if (!/tokenize\s*=\s*["']\s*unicode61\s+remove_diacritics\s+2\s+tokenchars\s+'-_'\s*["']/i.test(ftsSql)) {
      errors.push("memory_fts tokenizer definition mismatch.");
    }
  }

  for (const shadow of MEMORY_FTS_SHADOW_TABLES) {
    if (!tables.has(shadow)) {
      errors.push(`Missing FTS5 shadow table ${shadow}.`);
    }
  }

  using trigStmt = db.prepare<{ name: string; sql: string | null }, []>(
    "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'memory_entries'",
  );
  const triggerSqlByName = new Map(trigStmt.all().map((r) => [r.name, r.sql ?? ""]));
  for (const trig of MEMORY_REQUIRED_TRIGGERS) {
    const actualSql = triggerSqlByName.get(trig);
    if (!actualSql) {
      errors.push(`Missing FTS5 sync trigger ${trig}.`);
      continue;
    }
    const expectedNorm = normalizeTriggerSql(MEMORY_TRIGGER_DEFINITIONS[trig]);
    const actualNorm = normalizeTriggerSql(actualSql);
    if (actualNorm !== expectedNorm) {
      errors.push(`FTS5 sync trigger ${trig} definition mismatch.`);
    }
  }

  return errors;
}

/**
 * Runs official FTS5 external-content integrity verification (`rank = 1` compares
 * the FTS index directly against `memory_entries`). Requires a writable connection.
 */
export function validateMemoryFtsIntegrity(db: Database): void {
  db.exec("INSERT INTO memory_fts(memory_fts, rank) VALUES('integrity-check', 1);");
}


