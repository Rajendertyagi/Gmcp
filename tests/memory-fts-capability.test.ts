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

  test("validateMemorySchema rejects tampered FTS5 trigger definitions even when trigger names match", () => {
    using db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("CREATE TABLE repositories (id TEXT PRIMARY KEY) STRICT;");
    db.exec(SCHEMA_V2_MEMORY_DDL);
    expect(validateMemorySchema(db)).toEqual([]);

    // Tamper memory_entries_ai with a same-named no-op trigger
    db.exec(`
      DROP TRIGGER memory_entries_ai;
      CREATE TRIGGER memory_entries_ai AFTER INSERT ON memory_entries BEGIN SELECT 1; END;
    `);
    const aiErrors = validateMemorySchema(db);
    expect(aiErrors.some((e) => /memory_entries_ai.*definition mismatch/i.test(e))).toBe(true);

    // Tamper memory_entries_au by dropping column scope (OF title, content, entity, tags_text)
    db.exec(`
      DROP TRIGGER memory_entries_au;
      CREATE TRIGGER memory_entries_au AFTER UPDATE ON memory_entries BEGIN
        INSERT INTO memory_fts(memory_fts, rowid, title, content, entity, tags_text)
        VALUES ('delete', old.row_id, old.title, old.content, coalesce(old.entity, ''), old.tags_text);
        INSERT INTO memory_fts(rowid, title, content, entity, tags_text)
        VALUES (new.row_id, new.title, new.content, coalesce(new.entity, ''), new.tags_text);
      END;
    `);
    const auErrors = validateMemorySchema(db);
    expect(auErrors.some((e) => /memory_entries_au.*definition mismatch/i.test(e))).toBe(true);
  });
});
