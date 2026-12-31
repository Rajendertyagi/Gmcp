import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  probeFts5Capability,
  SCHEMA_V2_MEMORY_DDL,
  validateMemoryFtsIntegrity,
  validateMemorySchema,
} from "../src/store/memory-schema.ts";

describe("M0: SQLite FTS5 & Bun runtime capability", () => {
  test("probeFts5Capability succeeds on bundled SQLite", () => {
    const res = probeFts5Capability();
    expect(res.ok).toBe(true);
    expect(res.error).toBeUndefined();
  });

  test("Bun.randomUUIDv7 generates monotonic sortable UUIDv7 IDs", () => {
    const ts = Date.now();
    const ids = [Bun.randomUUIDv7("hex", ts), Bun.randomUUIDv7("hex", ts), Bun.randomUUIDv7("hex", ts)];
    expect(ids[0]! < ids[1]!).toBe(true);
    expect(ids[1]! < ids[2]!).toBe(true);
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
  });

  test("strict: true throws on missing named SQLite binding", () => {
    using db = new Database(":memory:", { strict: true });
    expect(() => db.query("SELECT $val AS v").get({ wrong: 1 } as never)).toThrow();
  });

  test("validateMemorySchema and column-scoped AFTER UPDATE trigger keep FTS5 consistent", () => {
    using db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("CREATE TABLE repositories (id TEXT PRIMARY KEY) STRICT;");
    db.exec(SCHEMA_V2_MEMORY_DDL);
    expect(validateMemorySchema(db)).toEqual([]);

    db.query("INSERT INTO repositories (id) VALUES (?)").run("r1");
    const now = Date.now();
    const id = Bun.randomUUIDv7("hex", now);
    db.query(
      `INSERT INTO memory_entries
        (id, scope_key, repo_id, layer, kind, title, content, tags_json, tags_text, entity, source_ref, importance, confidence, created_ms, updated_ms, event_ms, expires_ms, status, supersedes_id, content_hash, byte_size)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, "repo:r1", "r1", "semantic", "note", "OLD_TOKEN", "Body text", "[]", "", null, null, 50, 80, now, now, null, null, "active", null, "a".repeat(64), 20);

    // Column-scoped update syncs FTS5
    db.query("UPDATE memory_entries SET title = ? WHERE id = ?").run("NEW_TOKEN", id);
    const oldHit = db
      .query<{ rowid: number }, [string]>("SELECT rowid FROM memory_fts WHERE memory_fts MATCH ?")
      .get('"OLD_TOKEN"');
    const newHit = db
      .query<{ rowid: number }, [string]>("SELECT rowid FROM memory_fts WHERE memory_fts MATCH ?")
      .get('"NEW_TOKEN"');
    expect(oldHit).toBeNull();
    expect(newHit).not.toBeNull();
    expect(() => validateMemoryFtsIntegrity(db)).not.toThrow();
  });
});
