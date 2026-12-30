import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SteerStore } from "../src/store/steer.ts";
import { createAdminV2Routes } from "../src/http/routes-admin-v2.ts";
import { acquireDataDirLock, GmcpDatabase } from "../src/store/database.ts";
import { createSqliteTestEnv, type SqliteTestEnv } from "./helpers/sqlite-test-env.ts";

const tempDirs: string[] = [];
const envs: SqliteTestEnv[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-steer-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.stop(true);
  }
  while (envs.length > 0) envs.pop()?.cleanup();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("WP2 SteerStore (SQLite)", () => {
  test("SteerStore lifecycle: pending -> shown (non-consuming) -> acked (shown-only, idempotent) -> clear", async () => {
    const env = await createSqliteTestEnv("gmcp-steer-life-");
    envs.push(env);
    const store = env.steer;

    expect((await store.add("repo1", "   ")).ok).toBe(false);

    const a = await store.add("repo1", "First note");
    const b = await store.add("repo1", "Second note");
    expect(a.ok && b.ok).toBe(true);
    const idA = a.note!.id;
    const idB = b.note!.id;

    const listed = await store.list("repo1");
    expect(listed.pendingCount).toBe(2);
    expect(listed.shownCount).toBe(0);
    expect(listed.ackedCount).toBe(0);
    expect(listed.unackedCount).toBe(2);

    // Pending notes cannot be acknowledged before being shown
    const prematureAck = await store.checkAndAcknowledge("repo1", [idA], "check_notes");
    expect(prematureAck.ackedIds).toEqual([]);
    expect(prematureAck.ignoredIds).toEqual([idA]);
    expect(prematureAck.notes.map((n) => n.id)).toEqual([idA, idB]);
    expect(prematureAck.notes.every((n) => n.status === "shown" && n.shownCount === 1)).toBe(true);
    expect(prematureAck.changed).toBe(true);

    // markShown does not consume notes; shownCount increments
    const shownAgain = await store.markShown("repo1", "repo_info");
    expect(shownAgain.changed).toBe(true);
    expect(shownAgain.notes).toHaveLength(2);
    expect(shownAgain.notes[0]?.shownCount).toBe(2);
    expect(shownAgain.notes[0]?.lastShownVia).toBe("repo_info");

    // Acknowledge idA explicitly
    const ack1 = await store.checkAndAcknowledge("repo1", [idA], "check_notes");
    expect(ack1.ackedIds).toEqual([idA]);
    expect(ack1.alreadyAckedIds).toEqual([]);
    expect(ack1.ignoredIds).toEqual([]);
    expect(ack1.notes.map((n) => n.id)).toEqual([idB]);
    expect(ack1.changed).toBe(true);

    // Repeated acknowledgement of idA is harmless
    const ackRepeat = await store.checkAndAcknowledge("repo1", [idA], "check_notes");
    expect(ackRepeat.ackedIds).toEqual([]);
    expect(ackRepeat.alreadyAckedIds).toEqual([idA]);
    expect(ackRepeat.notes.map((n) => n.id)).toEqual([idB]);

    // Acknowledge idB as well
    const ack2 = await store.checkAndAcknowledge("repo1", [idB], "check_notes");
    expect(ack2.ackedIds).toEqual([idB]);
    expect(ack2.notes).toEqual([]);

    // No-op checkAndAcknowledge and markShown when nothing is unacked
    const noopShown = await store.markShown("repo1", "repo_info");
    expect(noopShown).toEqual({ notes: [], changed: false });
    const noopAck = await store.checkAndAcknowledge("repo1", [idA], "check_notes");
    expect(noopAck.alreadyAckedIds).toEqual([idA]);
    expect(noopAck.changed).toBe(false);

    // Add a pending note and clear only acked notes
    const c = await store.add("repo1", "Third pending");
    expect(c.ok).toBe(true);

    const clearedAcked = await store.clear("repo1", "acked");
    expect(clearedAcked.removedCount).toBe(2);

    const afterClear = await store.list("repo1");
    expect(afterClear.pendingCount).toBe(1);
    expect(afterClear.shownCount).toBe(0);
    expect(afterClear.ackedCount).toBe(0);
    expect(afterClear.unackedCount).toBe(1);

    const rem = await store.remove("repo1", c.note!.id);
    expect(rem.ok).toBe(true);
    expect((await store.list("repo1")).notes).toHaveLength(0);
  });

  test("never prunes unacknowledged notes even when total notes exceed 50", async () => {
    const env = await createSqliteTestEnv("gmcp-steer-prune-");
    envs.push(env);
    const { db, steer: store } = env;

    // Seed 30 unacked + 30 acked notes directly in SQLite (60 total > MAX_NOTES_PER_REPO=50)
    db.immediate(() => {
      for (let i = 0; i < 30; i++) {
        db.raw
          .query(
            `INSERT INTO steer_notes (repo_id, id, seq, text, status, created_at, created_ms, shown_count)
             VALUES (?, ?, ?, ?, 'shown', '2026-01-01T00:00:00.000Z', ?, 1)`,
          )
          .run("repo1", `u-${i}`, i + 1, `Unacked ${i}`, 1_767_225_600_000 + i);
      }
      for (let i = 0; i < 30; i++) {
        db.raw
          .query(
            `INSERT INTO steer_notes (repo_id, id, seq, text, status, created_at, created_ms, shown_count, acked_at)
             VALUES (?, ?, ?, ?, 'acked', '2026-01-01T00:00:00.000Z', ?, 1, '2026-01-01T00:01:00.000Z')`,
          )
          .run("repo1", `a-${i}`, 31 + i, `Acked ${i}`, 1_767_225_600_000 + 30 + i);
      }
    });

    await store.markShown("repo1", "repo_info");

    const listed = await store.list("repo1");
    expect(listed.unackedCount).toBe(30);
    expect(listed.notes.filter((n) => n.status !== "acked")).toHaveLength(30);
    expect(listed.notes.length).toBeLessThanOrEqual(50);
  });

  test("restart preserves unacknowledged notes and concurrent mutations never lose notes", async () => {
    const dir = await makeTempDir();
    const lock1 = acquireDataDirLock(dir);
    const db1 = GmcpDatabase.open({ dataDir: dir, mode: "create_fresh", lock: lock1 });
    try {
      const store1 = new SteerStore(db1);
      await store1.load();

      const initial = await store1.add("repo1", "Initial note");
      expect(initial.ok).toBe(true);
      await store1.markShown("repo1", "repo_info");

      const results = await Promise.all([
        store1.add("repo1", "Concurrent A"),
        store1.add("repo1", "Concurrent B"),
        store1.markShown("repo1", "search_files"),
        store1.checkAndAcknowledge("repo1", [initial.note!.id], "check_notes"),
        store1.add("repo1", "Concurrent C"),
      ]);
      expect(results[0].ok && results[1].ok && results[4].ok).toBe(true);
    } finally {
      db1.close();
      lock1.release();
    }

    // Reopen SQLite in a fresh SteerStore instance (simulating server restart)
    const lock2 = acquireDataDirLock(dir);
    const db2 = GmcpDatabase.open({ dataDir: dir, mode: "existing", lock: lock2 });
    try {
      const store2 = new SteerStore(db2);
      await store2.load();
      const listed = await store2.list("repo1");
      const texts = listed.notes.map((n) => n.text);
      expect(texts).toContain("Initial note");
      expect(texts).toContain("Concurrent A");
      expect(texts).toContain("Concurrent B");
      expect(texts).toContain("Concurrent C");
      expect(listed.ackedCount).toBe(1);
      expect(listed.unackedCount).toBe(3);
    } finally {
      db2.close();
      lock2.release();
    }
  });

  test("markShown serializes behind in-flight add when repo starts with zero unacked notes", async () => {
    const env = await createSqliteTestEnv("gmcp-steer-race-");
    envs.push(env);
    const store = env.steer;

    const [added, shown] = await Promise.all([
      store.add("repo1", "Queued concurrently"),
      store.markShown("repo1", "repo_info"),
    ]);

    expect(added.ok).toBe(true);
    expect(shown.changed).toBe(true);
    expect(shown.notes.map((n) => n.id)).toEqual([added.note!.id]);
    expect(shown.notes[0]?.status).toBe("shown");
    expect(shown.notes[0]?.shownCount).toBe(1);
  });

  test("admin GET/POST /steer exposes v2 counts, supports v2 clear scopes, and suppresses SSE on no-op clear", async () => {
    const dir = await makeTempDir();
    const repoDir = path.join(dir, "repo");
    await mkdir(repoDir, { recursive: true });

    const env = await createSqliteTestEnv("gmcp-steer-admin-");
    envs.push(env);
    await env.configStore.update((c) => ({ ...c, bindHost: "127.0.0.1", localAuthMode: "loopback_open" }));
    const { config, configStore, tokens, audit, events, snapshots, steer, repos, dataDir } = env;

    await repos.upsertRepo({
      id: "demo",
      name: "Demo",
      path: repoDir,
      enabled: true,
      profile: "readonly",
      allowWrite: false,
      allowShell: false,
    });

    const seenEvents: string[] = [];
    events.subscribe("demo", (evt) => seenEvents.push(evt.type));

    const adminRoutes = createAdminV2Routes({
      config,
      configStore,
      repos,
      tokens,
      audit,
      events,
      snapshots,
      steer,
      version: "0.1.0",
      serverName: "gmcp",
      instanceId: "test-inst",
      dataDir,
      getPublicBaseUrl: () => "",
    });

    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: adminRoutes });
    servers.push(server);

    const base = `http://127.0.0.1:${server.port}`;
    const adminToken = await tokens.getAdminToken();
    const headers = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };

    const noopClear = await fetch(`${base}/api/admin/repos/demo/steer`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "clear", scope: "acked" }),
    });
    expect(noopClear.status).toBe(200);
    expect(seenEvents).toEqual([]);

    const badScope = await fetch(`${base}/api/admin/repos/demo/steer`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "clear", scope: "delivered" }),
    });
    expect(badScope.status).toBe(400);

    const addRes = await fetch(`${base}/api/admin/repos/demo/steer`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "add", text: "Check logs" }),
    });
    expect(addRes.status).toBe(200);
    expect(seenEvents).toEqual(["steer"]);

    await steer.markShown("demo", "repo_info");

    const listRes = await fetch(`${base}/api/admin/repos/demo/steer`, { headers });
    expect(listRes.status).toBe(200);
    const listData = (await listRes.json()) as {
      ok: boolean;
      pendingCount: number;
      shownCount: number;
      ackedCount: number;
      unackedCount: number;
      notes: Array<{ id: string; status: string; shownCount: number }>;
    };
    expect(listData.ok).toBe(true);
    expect(listData.pendingCount).toBe(0);
    expect(listData.shownCount).toBe(1);
    expect(listData.ackedCount).toBe(0);
    expect(listData.unackedCount).toBe(1);

    const clearShown = await fetch(`${base}/api/admin/repos/demo/steer`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "clear", scope: "shown" }),
    });
    expect(clearShown.status).toBe(200);
    expect(seenEvents).toEqual(["steer", "steer"]);
  });
});
