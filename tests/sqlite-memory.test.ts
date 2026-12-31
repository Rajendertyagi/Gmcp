import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireDataDirLock, GmcpDatabase } from "../src/store/database.ts";
import { DEFAULT_MEMORY_POLICY, MemoryError, repoScopeKey } from "../src/store/memory.ts";
import { assertStoreRecordConsistency } from "../src/store/sqlite/consistency.ts";
import { SqliteMemoryStore } from "../src/store/sqlite/memory.ts";
import { SqliteRepoRegistryStore } from "../src/store/sqlite/registry.ts";

function setupFixture() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "gmcp-sqlite-memory-"));
  const repoADir = path.join(tmp, "repo-a");
  const repoBDir = path.join(tmp, "repo-b");
  const repoCOtherDir = path.join(tmp, "repo-c-other");
  const dataDir = path.join(tmp, "data");
  const lock = acquireDataDirLock(dataDir);
  const db = GmcpDatabase.open({ dataDir, mode: "create_fresh", lock });
  const registry = new SqliteRepoRegistryStore(db, { invalidateSessions: () => {} });
  let policy = { ...DEFAULT_MEMORY_POLICY };
  const memory = new SqliteMemoryStore(db, () => policy);

  return {
    tmp,
    repoADir,
    repoBDir,
    repoCOtherDir,
    db,
    lock,
    registry,
    memory,
    setPolicy(next: Partial<typeof DEFAULT_MEMORY_POLICY>) {
      policy = { ...policy, ...next };
    },
    cleanup() {
      db.close();
      lock.release();
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

describe("M2: SqliteMemoryStore isolation, versioning, dedup, secret guard, search, and lifecycle", () => {
  test("repo isolation, atomic dedup, version supersession, conflict, and idempotent forget", async () => {
    const fx = setupFixture();
    try {
      await fx.registry.upsertRepo({
        id: "repo-a",
        name: "Repo A",
        path: fx.repoADir,
        enabled: true,
        profile: "standard",
        allowWrite: true,
        allowShell: false,
      });
      await fx.registry.upsertRepo({
        id: "repo-b",
        name: "Repo B",
        path: fx.repoBDir,
        enabled: true,
        profile: "standard",
        allowWrite: true,
        allowShell: false,
      });

      const genA = fx.memory.getRepoGeneration("repo-a")!;
      const genB = fx.memory.getRepoGeneration("repo-b")!;
      expect(genA).toBeTruthy();
      expect(genB).toBeTruthy();
      expect(genA).not.toBe(genB);

      const scopeA = { scopeKey: repoScopeKey("repo-a"), repoId: "repo-a", expectedGeneration: genA };
      const scopeB = { scopeKey: repoScopeKey("repo-b"), repoId: "repo-b", expectedGeneration: genB };

      // Remember + atomic dedup
      const r1 = await fx.memory.remember(scopeA, {
        layer: "semantic",
        title: "ERR_TIMEOUT handling",
        content: "Use 30s backoff for wp7-cdp-verify retries.",
        tags: ["SQLite", "wp7-cdp-verify", "sqlite"],
        entity: "SQLite",
      });
      expect(r1.deduplicated).toBe(false);
      expect(r1.entry.tags).toEqual(["SQLite", "wp7-cdp-verify"]);

      const r1Dup = await fx.memory.remember(scopeA, {
        layer: "semantic",
        title: "  ERR_TIMEOUT handling ",
        content: "Use 30s backoff for wp7-cdp-verify retries.\r\n",
      });
      expect(r1Dup.deduplicated).toBe(true);
      expect(r1Dup.entry.id).toBe(r1.entry.id);

      // Repo B cannot see or inspect Repo A's memory
      expect(fx.memory.search(scopeB, { query: "ERR_TIMEOUT" })).toEqual([]);
      expect(() => fx.memory.inspect(scopeB, r1.entry.id)).toThrow(MemoryError);

      // Update creates a new version and supersedes old
      const u1 = await fx.memory.update(scopeA, r1.entry.id, {
        content: "Use 45s backoff for wp7-cdp-verify retries.",
      });
      expect(u1.unchanged).toBe(false);
      expect(u1.supersededId).toBe(r1.entry.id);
      expect(u1.entry.supersedesId).toBe(r1.entry.id);

      // Stale update on superseded ID throws MEMORY_CONFLICT
      await expect(
        fx.memory.update(scopeA, r1.entry.id, { content: "Stale edit" }),
      ).rejects.toMatchObject({ code: "MEMORY_CONFLICT" });

      // Unchanged update is a no-op returning same ID
      const uNoop = await fx.memory.update(scopeA, u1.entry.id, {
        content: "Use 45s backoff for wp7-cdp-verify retries.",
      });
      expect(uNoop.unchanged).toBe(true);
      expect(uNoop.entry.id).toBe(u1.entry.id);

      // Inspect with history walks predecessor chain
      const inspected = fx.memory.inspect(scopeA, u1.entry.id, { includeHistory: true });
      expect(inspected.history.map((h) => h.id)).toEqual([r1.entry.id]);

      // Search matches active v2 only, preserves technical identifier
      const hits = fx.memory.search(scopeA, { query: "ERR_TIMEOUT wp7-cdp-verify" });
      expect(hits.length).toBe(1);
      expect(hits[0]!.entry.id).toBe(u1.entry.id);

      // Forget is soft + idempotent on retry, never resurrects r1
      const f1 = await fx.memory.forget(scopeA, u1.entry.id);
      expect(f1.alreadyForgotten).toBe(false);
      expect(f1.entry.status).toBe("forgotten");

      const f2 = await fx.memory.forget(scopeA, u1.entry.id);
      expect(f2.alreadyForgotten).toBe(true);

      expect(fx.memory.search(scopeA, { query: "ERR_TIMEOUT" })).toEqual([]);

      // Fresh remember after forget creates a brand-new active row
      const rFresh = await fx.memory.remember(scopeA, {
        layer: "semantic",
        title: "ERR_TIMEOUT handling",
        content: "Use 45s backoff for wp7-cdp-verify retries.",
      });
      expect(rFresh.deduplicated).toBe(false);
      expect(rFresh.entry.id).not.toBe(u1.entry.id);

      // Purge forgotten/expired deletes the forgotten chain atomically without touching active rFresh
      const purged = await fx.memory.purge(scopeA, "forgotten_expired");
      expect(purged.deletedCount).toBe(2); // r1 + u1
      expect(fx.memory.list(scopeA, { status: "all" }).total).toBe(1);

      expect(() => assertStoreRecordConsistency(fx.db)).not.toThrow();
    } finally {
      fx.cleanup();
    }
  });

  test("write-time secret guard rejects credentials without stateful /g flakiness and allows safe text", async () => {
    const fx = setupFixture();
    try {
      await fx.registry.upsertRepo({
        id: "sec",
        name: "Sec",
        path: fx.repoADir,
        enabled: true,
        profile: "standard",
        allowWrite: true,
        allowShell: false,
      });
      const scope = {
        scopeKey: repoScopeKey("sec"),
        repoId: "sec",
        expectedGeneration: fx.memory.getRepoGeneration("sec")!,
      };

      // Consecutive calls with GMcp/third-party tokens must ALWAYS reject
      for (const bad of [
        "Authorization: Bearer abcdef1234567890",
        "Token gmcp_admin_1234567890abcdef",
        "Key sk-proj-abcdefghijklmnopqrstuvwxyz1234",
        "GH ghp_1234567890abcdefghij1234567890",
        "-----BEGIN RSA PRIVATE KEY-----\nMIIE...",
      ]) {
        await expect(
          fx.memory.remember(scope, { layer: "semantic", title: "Bad", content: bad }),
        ).rejects.toMatchObject({ code: "MEMORY_SECRET_DETECTED" });
      }

      // Safe documentation mentioning the word "password" passes
      const ok = await fx.memory.remember(scope, {
        layer: "procedural",
        title: "Auth password policy",
        content: "Never commit real passwords or API keys into docs.",
      });
      expect(ok.entry.id).toBeTruthy();
    } finally {
      fx.cleanup();
    }
  });

  test("registry repoint rejection (MEMORY_SCOPE_REBIND), scope reset generation rotation, and repo delete cascade", async () => {
    const fx = setupFixture();
    try {
      await fx.registry.upsertRepo({
        id: "r1",
        name: "R1",
        path: fx.repoADir,
        enabled: true,
        profile: "standard",
        allowWrite: true,
        allowShell: false,
      });
      const gen1 = fx.memory.getRepoGeneration("r1")!;
      const scope1 = { scopeKey: repoScopeKey("r1"), repoId: "r1", expectedGeneration: gen1 };

      await fx.memory.remember(scope1, {
        layer: "semantic",
        title: "Fact 1",
        content: "Persisted fact",
      });

      // Repointing root while memories exist must reject with MEMORY_SCOPE_REBIND
      await expect(
        fx.registry.upsertRepo({
          id: "r1",
          name: "R1",
          path: fx.repoCOtherDir,
          enabled: true,
          profile: "standard",
          allowWrite: true,
          allowShell: false,
        }),
      ).rejects.toMatchObject({ code: "MEMORY_SCOPE_REBIND" });

      // Resetting scope clears memory and rotates generation
      const reset = await fx.memory.purge(scope1, "reset_scope");
      expect(reset.deletedCount).toBe(1);
      expect(reset.newGeneration).toBeTruthy();
      expect(reset.newGeneration).not.toBe(gen1);

      // Stale generation handle is rejected
      await expect(
        fx.memory.remember(scope1, { layer: "semantic", title: "Stale", content: "Should fail" }),
      ).rejects.toMatchObject({ code: "MEMORY_SCOPE_REBIND" });

      // Now repoint succeeds because scope is empty
      await fx.registry.upsertRepo({
        id: "r1",
        name: "R1",
        path: fx.repoCOtherDir,
        enabled: true,
        profile: "standard",
        allowWrite: true,
        allowShell: false,
      });

      // Add a version chain and remove repo -> clean cascade with 0 FK violations
      const gen2 = fx.memory.getRepoGeneration("r1")!;
      const scope2 = { scopeKey: repoScopeKey("r1"), repoId: "r1", expectedGeneration: gen2 };
      const v1 = await fx.memory.remember(scope2, { layer: "episodic", kind: "handoff", title: "H1", content: "Step 1" });
      await fx.memory.update(scope2, v1.entry.id, { content: "Step 2" });

      const removed = await fx.registry.removeRepo("r1");
      expect(removed.removed).toBe(true);
      expect(fx.memory.getRepoGeneration("r1")).toBeNull();
      expect(() => assertStoreRecordConsistency(fx.db)).not.toThrow();
    } finally {
      fx.cleanup();
    }
  });

  test("global memory opt-in requires both includeGlobal=true and allowSharedGlobal policy", async () => {
    const fx = setupFixture();
    try {
      await fx.registry.upsertRepo({
        id: "r1",
        name: "R1",
        path: fx.repoADir,
        enabled: true,
        profile: "standard",
        allowWrite: true,
        allowShell: false,
      });
      await fx.memory.remember(
        { scopeKey: "global", repoId: null },
        { layer: "procedural", title: "Global rule", content: "Always run bun check before commit." },
      );

      const scopeR1 = {
        scopeKey: repoScopeKey("r1"),
        repoId: "r1",
        expectedGeneration: fx.memory.getRepoGeneration("r1")!,
      };

      // Policy off by default -> global not returned even when includeGlobal=true
      expect(fx.memory.search(scopeR1, { query: "bun check", includeGlobal: true })).toEqual([]);

      // Enable shared global -> returned only when includeGlobal=true
      fx.setPolicy({ allowSharedGlobal: true });
      expect(fx.memory.search(scopeR1, { query: "bun check", includeGlobal: false })).toEqual([]);
      const hits = fx.memory.search(scopeR1, { query: "bun check", includeGlobal: true });
      expect(hits.length).toBe(1);
      expect(hits[0]!.entry.scopeKey).toBe("global");

      const ctx = fx.memory.context(scopeR1, { query: "bun check", includeGlobal: true });
      expect(ctx.items.some((i) => i.section === "global")).toBe(true);
    } finally {
      fx.cleanup();
    }
  });

  test("audit regressions: secret false positives, expired-entry quota, SQL tag filter >100, context handoffs, list defaults, leading-prefix tokens, byte_size & validation errors", async () => {
    const fx = setupFixture();
    try {
      await fx.registry.upsertRepo({
        id: "aud",
        name: "Audit",
        path: fx.repoADir,
        enabled: true,
        profile: "standard",
        allowWrite: true,
        allowShell: false,
      });
      const scope = {
        scopeKey: repoScopeKey("aud"),
        repoId: "aud",
        expectedGeneration: fx.memory.getRepoGeneration("aud")!,
      };

      // P1-1: Normal engineering text passes; real-length tokens reject
      const safeNote = await fx.memory.remember(scope, {
        layer: "procedural",
        title: "Auth & startup conventions",
        content: "Use Bearer auth for admin endpoints; run at_startup check for rt_wiki and sec_header.",
      });
      expect(safeNote.entry.id).toBeTruthy();

      for (const bad of [
        "Authorization: Bearer abcdef1234567890",
        "Token at_1234567890abcdef",
        "Refresh rt_1234567890abcdef",
        "Secret sec_1234567890abcdef",
        "Pin gmcp-pin-1234567890ab",
      ]) {
        await expect(
          fx.memory.remember(scope, { layer: "semantic", title: "Bad", content: bad }),
        ).rejects.toMatchObject({ code: "MEMORY_SECRET_DETECTED" });
      }

      // P2-3: Invalid schema fields throw MemoryError("MEMORY_VALIDATION"), not raw ZodError
      await expect(
        fx.memory.remember(scope, {
          layer: "semantic",
          title: "Bad importance",
          content: "Out of range",
          importance: 999,
        }),
      ).rejects.toMatchObject({ name: "MemoryError", code: "MEMORY_VALIDATION" });

      // P2-1: Leading "--" and "__" identifiers match in FTS5
      const idNote = await fx.memory.remember(scope, {
        layer: "resource",
        title: "CLI smoke flags",
        content: "Run gmcp.exe --sqlite-smoke and check __dirname resolution.",
      });
      expect(fx.memory.search(scope, { query: "--sqlite-smoke" }).map((h) => h.entry.id)).toContain(idNote.entry.id);
      expect(fx.memory.search(scope, { query: "__dirname" }).map((h) => h.entry.id)).toContain(idNote.entry.id);

      // P1-5: context() always keeps latest handoffs & procedural rules even with unrelated query
      const handoff = await fx.memory.remember(scope, {
        layer: "episodic",
        kind: "handoff",
        title: "Paused WP7-D Phase 2",
        content: "4-hour soak passed; awaiting live binary swap approval.",
      });
      const ctx = fx.memory.context(scope, { query: "completely-unrelated-zebra-query" });
      expect(ctx.items.some((i) => i.section === "handoff" && i.entry.id === handoff.entry.id)).toBe(true);
      expect(ctx.items.some((i) => i.section === "procedural" && i.entry.id === safeNote.entry.id)).toBe(true);

      // P1-6: list() defaults to active non-expired only; includeExpired & status:"all" work cleanly
      const t0 = 1_700_000_000_000;
      const expEntry = await fx.memory.remember(
        scope,
        { layer: "episodic", title: "Temp note", content: "Expires soon", expiresMs: t0 + 1_000 },
        t0,
      );
      const forgottenEntry = await fx.memory.remember(scope, {
        layer: "semantic",
        title: "Forgotten note",
        content: "Will be forgotten",
      });
      await fx.memory.forget(scope, forgottenEntry.entry.id);

      const defaultList = fx.memory.list(scope, {}, t0 + 5_000);
      expect(defaultList.items.every((i) => i.status === "active")).toBe(true);
      expect(defaultList.items.some((i) => i.id === expEntry.entry.id)).toBe(false);
      expect(defaultList.items.some((i) => i.id === forgottenEntry.entry.id)).toBe(false);

      const withExpired = fx.memory.list(scope, { includeExpired: true }, t0 + 5_000);
      expect(withExpired.items.some((i) => i.id === expEntry.entry.id)).toBe(true);
      expect(withExpired.items.some((i) => i.id === forgottenEntry.entry.id)).toBe(false);

      const allStatuses = fx.memory.list(scope, { status: "all" }, t0 + 5_000);
      expect(allStatuses.items.some((i) => i.id === forgottenEntry.entry.id)).toBe(true);

      // P1-3: Un-expiring an expired entry cannot bypass maxActivePerScope
      const currentActive = fx.memory.list(scope, {}, t0 + 5_000).total;
      fx.setPolicy({ maxActivePerScope: currentActive });
      await expect(
        fx.memory.update(scope, expEntry.entry.id, { expiresMs: null }, t0 + 5_000),
      ).rejects.toMatchObject({ code: "MEMORY_QUOTA" });

      // P1-4: SQL json_each tag filter works past LIMIT 100 in both search() and list()
      fx.setPolicy({ maxActivePerScope: 2_000 });
      const rare = await fx.memory.remember(
        scope,
        {
          layer: "semantic",
          title: "Rare target shared_token",
          content: "Oldest entry with shared_token and rare tag.",
          tags: ["rare-tag"],
        },
        t0,
      );
      for (let i = 0; i < 105; i++) {
        await fx.memory.remember(
          scope,
          {
            layer: "semantic",
            title: `Filler ${i} shared_token`,
            content: `Newer entry #${i} with shared_token.`,
            tags: ["common"],
          },
          t0 + 10_000 + i,
        );
      }
      const rareHits = fx.memory.search(scope, { query: "shared_token", tags: ["rare-tag"] }, t0 + 200_000);
      expect(rareHits.map((h) => h.entry.id)).toEqual([rare.entry.id]);
      const rareList = fx.memory.list(scope, { tags: ["rare-tag"], limit: 5 }, t0 + 200_000);
      expect(rareList.total).toBe(1);
      expect(rareList.items[0]!.id).toBe(rare.entry.id);

      // P2-2: Consistency check catches tampered byte_size
      expect(() => assertStoreRecordConsistency(fx.db)).not.toThrow();
      fx.db.raw.query("UPDATE memory_entries SET byte_size = byte_size + 7 WHERE id = ?").run(rare.entry.id);
      expect(() => assertStoreRecordConsistency(fx.db)).toThrow(/byte_size/);
    } finally {
      fx.cleanup();
    }
  });
});
