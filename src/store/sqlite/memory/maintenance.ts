import type { MemoryStatus } from "../../memory.ts";
import type { MemoryScopeTarget, MemoryStoreContext } from "./types.ts";

/**
 * Permanently purges either all memories in a scope (`mode: "reset_scope"`, rotating
 * repo generation) or only complete forgotten/expired chains (`mode: "forgotten_expired"`).
 * Uses the deferred self-FK so complete chains delete atomically without disabling FKs.
 */
export async function purgeMemories(
  ctx: MemoryStoreContext,
  target: MemoryScopeTarget,
  mode: "reset_scope" | "forgotten_expired",
  nowMs = Date.now(),
): Promise<{ deletedCount: number; newGeneration: string | null }> {
  const ts = Math.trunc(nowMs);
  return ctx.db.withBusyRetry(() =>
    ctx.db.immediate(() => {
      ctx.assertScopeValidInTx(target);

      if (mode === "reset_scope") {
        const deletedCount = ctx.db.raw
          .query("DELETE FROM memory_entries WHERE scope_key = ?")
          .run(target.scopeKey).changes;
        let newGeneration: string | null = null;
        if (target.repoId !== null) {
          newGeneration = Bun.randomUUIDv7("hex", ts);
          ctx.db.raw
            .query("UPDATE memory_repo_scopes SET generation = ? WHERE repo_id = ?")
            .run(newGeneration, target.repoId);
        }
        return { deletedCount, newGeneration };
      }

      // Delete only complete chains whose head is forgotten or expired (never remove an
      // ancestor still needed by an active non-expired head).
      const rows = ctx.db.raw
        .query<{ id: string; status: MemoryStatus; expires_ms: number | null; supersedes_id: string | null }, [string]>(
          "SELECT id, status, expires_ms, supersedes_id FROM memory_entries WHERE scope_key = ?",
        )
        .all(target.scopeKey);

      const byId = new Map(rows.map((r) => [r.id, r]));
      const retainedIds = new Set<string>();
      for (const r of rows) {
        const isActiveNonExpired = r.status === "active" && (r.expires_ms === null || r.expires_ms > ts);
        if (!isActiveNonExpired) continue;
        let cur: typeof r | undefined = r;
        while (cur && !retainedIds.has(cur.id)) {
          retainedIds.add(cur.id);
          cur = cur.supersedes_id ? byId.get(cur.supersedes_id) : undefined;
        }
      }

      const deletableIds = rows.filter((r) => !retainedIds.has(r.id)).map((r) => r.id);
      if (deletableIds.length === 0) {
        return { deletedCount: 0, newGeneration: null };
      }

      using delStmt = ctx.db.raw.prepare("DELETE FROM memory_entries WHERE scope_key = ? AND id = ?");
      let deletedCount = 0;
      for (const id of deletableIds) {
        deletedCount += delStmt.run(target.scopeKey, id).changes;
      }
      if (deletedCount > 0) {
        ctx.db.raw.run("INSERT INTO memory_fts(memory_fts) VALUES('optimize')");
      }
      return { deletedCount, newGeneration: null };
    }),
  );
}
