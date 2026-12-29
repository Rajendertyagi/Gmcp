import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { AuditLog } from "../src/security/audit.ts";
import { RepoEventBus } from "../src/mcp/events.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";
import { JsonStore } from "../src/store/json-store.ts";
import { SteerStore } from "../src/store/steer.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { createAdminV2Routes } from "../src/http/routes-admin-v2.ts";

const tempDirs: string[] = [];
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
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("WP2 SteerStore & JsonStore", () => {
  test("JsonStore.update skips disk write when updater returns exact snapshot and preserves defensive copies", async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, "sample.json");
    const store = new JsonStore<{ count: number; items: string[] }>(filePath, { count: 0, items: [] });

    // Initial write
    const updated = await store.update((cur) => ({ count: cur.count + 1, items: ["a"] }));
    expect(updated.count).toBe(1);

    // Mutating returned defensive copy must not affect internal cache
    updated.items.push("mutated");
    expect((await store.get()).items).toEqual(["a"]);

    const beforeStat = await stat(filePath);
    await Bun.sleep(25);

    // Returning exact snapshot passed to updater must be a no-op (no disk write)
    const noopResult = await store.update((snapshot) => snapshot);
    expect(noopResult).toEqual({ count: 1, items: ["a"] });

    const afterStat = await stat(filePath);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
  });

  test("SteerStore lifecycle: pending -> shown (non-consuming) -> acked (shown-only, idempotent) -> clear", async () => {
    const dir = await makeTempDir();
    const store = new SteerStore(dir);
    await store.load();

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
    // checkAndAcknowledge still marks all unacked notes as shown so the agent sees them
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
    const steerPath = path.join(dir, "steer.json");
    const mtimeBefore = (await stat(steerPath)).mtimeMs;
    await Bun.sleep(25);
    const noopShown = await store.markShown("repo1", "repo_info");
    expect(noopShown).toEqual({ notes: [], changed: false });
    const noopAck = await store.checkAndAcknowledge("repo1", [idA], "check_notes");
    expect(noopAck.alreadyAckedIds).toEqual([idA]);
    expect(noopAck.changed).toBe(false);
    expect((await stat(steerPath)).mtimeMs).toBe(mtimeBefore);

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

  test("v1 -> v2 migration preserves all notes, maps delivered to shown (never acked), allows overflow > 20, and blocks new adds until < 20", async () => {
    const dir = await makeTempDir();
    const steerPath = path.join(dir, "steer.json");

    const v1Notes = Array.from({ length: 22 }, (_, i) => ({
      id: `v1-note-${i + 1}`,
      repoId: "repo1",
      text: `Legacy note ${i + 1}`,
      status: i < 12 ? "queued" : "delivered",
      createdAt: `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`,
      ...(i >= 12
        ? {
            deliveredAt: `2026-01-01T01:00:${String(i).padStart(2, "0")}.000Z`,
            deliveredVia: "repo_info",
          }
        : {}),
    }));

    await writeFile(
      steerPath,
      JSON.stringify({ schemaVersion: 1, repos: { repo1: v1Notes } }, null, 2),
      "utf-8",
    );

    const store = new SteerStore(dir);
    await store.load();

    const listed = await store.list("repo1");
    expect(listed.notes).toHaveLength(22);
    expect(listed.pendingCount).toBe(12);
    expect(listed.shownCount).toBe(10);
    expect(listed.ackedCount).toBe(0);
    expect(listed.unackedCount).toBe(22);

    const migratedDelivered = listed.notes.find((n) => n.id === "v1-note-13");
    expect(migratedDelivered?.status).toBe("shown");
    expect(migratedDelivered?.shownCount).toBe(1);
    expect(migratedDelivered?.lastShownVia).toBe("repo_info");
    expect(migratedDelivered?.ackedAt).toBeUndefined();

    // New additions must be rejected while unacked >= 20
    const blockedAdd = await store.add("repo1", "Should be rejected during overflow");
    expect(blockedAdd.ok).toBe(false);

    // Acknowledge 3 already-shown notes so unacked drops to 19
    const ackRes = await store.checkAndAcknowledge(
      "repo1",
      ["v1-note-13", "v1-note-14", "v1-note-15"],
      "check_notes",
    );
    expect(ackRes.ackedIds).toEqual(["v1-note-13", "v1-note-14", "v1-note-15"]);

    const afterDrop = await store.list("repo1");
    expect(afterDrop.unackedCount).toBe(19);

    // Now adding a new note succeeds
    const allowedAdd = await store.add("repo1", "Allowed once below 20");
    expect(allowedAdd.ok).toBe(true);

    // Verify persisted file is schemaVersion 2
    const raw = JSON.parse(await readFile(steerPath, "utf-8")) as { schemaVersion: number };
    expect(raw.schemaVersion).toBe(2);
  });

  test("unsupported schema version throws and preserves file on disk without wiping", async () => {
    const dir = await makeTempDir();
    const steerPath = path.join(dir, "steer.json");
    const original = JSON.stringify(
      {
        schemaVersion: 99,
        repos: { repo1: [{ id: "future-1", text: "Do not wipe" }] },
      },
      null,
      2,
    );
    await writeFile(steerPath, original, "utf-8");

    const store = new SteerStore(dir);
    await expect(store.load()).rejects.toThrow(/Unsupported steer store schemaVersion/i);

    // Store must remain locked after failed load so callers cannot overwrite unsupported data
    await expect(store.list("repo1")).rejects.toThrow(/not loaded/i);
    await expect(store.add("repo1", "Should be blocked")).rejects.toThrow(/not loaded/i);
    await expect(store.markShown("repo1", "repo_info")).rejects.toThrow(/not loaded/i);

    // File on disk must remain untouched
    const onDisk = await readFile(steerPath, "utf-8");
    expect(onDisk).toBe(original);
  });

  test("v1 -> v2 migration rejects malformed legacy records with actionable errors and preserves original file", async () => {
    const validNote = {
      id: "v1-ok-1",
      repoId: "repo1",
      text: "Valid legacy note",
      status: "queued",
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    const cases: Array<{ name: string; entry: unknown; errorPattern: RegExp }> = [
      {
        name: "non-object entry",
        entry: "corrupt-string-entry",
        errorPattern: /expected an object/i,
      },
      {
        name: "missing id",
        entry: { ...validNote, id: "" },
        errorPattern: /missing or invalid "id"/i,
      },
      {
        name: "missing repoId",
        entry: { id: "v1-bad-2", text: "Missing owner", status: "queued", createdAt: validNote.createdAt },
        errorPattern: /missing or invalid "repoId"/i,
      },
      {
        name: "mismatched repoId ownership",
        entry: { ...validNote, id: "v1-bad-3", repoId: "other-repo" },
        errorPattern: /does not match containing repository key "repo1"/i,
      },
      {
        name: "missing createdAt timestamp",
        entry: { id: "v1-bad-4", repoId: "repo1", text: "No timestamp", status: "queued" },
        errorPattern: /missing or invalid "createdAt"/i,
      },
      {
        name: "invalid createdAt timestamp",
        entry: { ...validNote, id: "v1-bad-5", createdAt: "not-a-timestamp" },
        errorPattern: /missing or invalid "createdAt"/i,
      },
      {
        name: "invalid deliveredAt timestamp",
        entry: {
          ...validNote,
          id: "v1-bad-6",
          status: "delivered",
          deliveredAt: "not-a-date",
        },
        errorPattern: /invalid "deliveredAt"/i,
      },
      {
        name: "unsupported legacy status",
        entry: { ...validNote, id: "v1-bad-7", status: "acked" },
        errorPattern: /unsupported legacy status/i,
      },
      {
        name: "empty text",
        entry: { ...validNote, id: "v1-bad-8", text: "   " },
        errorPattern: /missing or invalid "text"/i,
      },
      {
        name: "duplicate note id",
        entry: { ...validNote },
        errorPattern: /duplicate note id/i,
      },
    ];

    for (const tc of cases) {
      const dir = await makeTempDir();
      const steerPath = path.join(dir, "steer.json");
      const original = JSON.stringify(
        {
          schemaVersion: 1,
          repos: {
            repo1: [validNote, tc.entry],
          },
        },
        null,
        2,
      );
      await writeFile(steerPath, original, "utf-8");

      const store = new SteerStore(dir);
      await expect(store.load()).rejects.toThrow(tc.errorPattern);

      // Store remains locked after failed migration
      await expect(store.list("repo1")).rejects.toThrow(/not loaded/i);

      // Original v1 file on disk must remain byte-for-byte unchanged
      const onDisk = await readFile(steerPath, "utf-8");
      expect(onDisk).toBe(original);
    }
  });

  test("v2 load rejects malformed records or repo ownership mismatch and preserves file on disk", async () => {
    const dir = await makeTempDir();
    const steerPath = path.join(dir, "steer.json");
    const original = JSON.stringify(
      {
        schemaVersion: 2,
        repos: {
          repo1: [
            {
              id: "v2-bad-owner",
              repoId: "other-repo",
              text: "Wrong owner",
              status: "pending",
              createdAt: "2026-01-01T00:00:00.000Z",
              shownCount: 0,
            },
          ],
        },
      },
      null,
      2,
    );
    await writeFile(steerPath, original, "utf-8");

    const store = new SteerStore(dir);
    await expect(store.load()).rejects.toThrow(/does not match containing repository key "repo1"/i);
    await expect(store.list("repo1")).rejects.toThrow(/not loaded/i);
    expect(await readFile(steerPath, "utf-8")).toBe(original);
  });

  test("never prunes unacknowledged notes even when total notes exceed 50", async () => {
    const dir = await makeTempDir();
    const steerPath = path.join(dir, "steer.json");
    // Seed 30 unacked + 30 acked notes (60 total > MAX_NOTES_PER_REPO=50)
    const unacked = Array.from({ length: 30 }, (_, i) => ({
      id: `u-${i}`,
      repoId: "repo1",
      text: `Unacked ${i}`,
      status: "shown" as const,
      createdAt: "2026-01-01T00:00:00.000Z",
      shownCount: 1,
    }));
    const acked = Array.from({ length: 30 }, (_, i) => ({
      id: `a-${i}`,
      repoId: "repo1",
      text: `Acked ${i}`,
      status: "acked" as const,
      createdAt: "2026-01-01T00:00:00.000Z",
      shownCount: 1,
      ackedAt: "2026-01-01T00:01:00.000Z",
    }));
    await writeFile(
      steerPath,
      JSON.stringify({ schemaVersion: 2, repos: { repo1: [...unacked, ...acked] } }, null, 2),
      "utf-8",
    );

    const store = new SteerStore(dir);
    await store.load();
    await store.markShown("repo1", "repo_info");

    const listed = await store.list("repo1");
    expect(listed.unackedCount).toBe(30);
    expect(listed.notes.filter((n) => n.status !== "acked")).toHaveLength(30);
    expect(listed.notes.length).toBeLessThanOrEqual(50);
  });

  test("restart preserves unacknowledged notes and concurrent mutations never lose notes", async () => {
    const dir = await makeTempDir();
    const store1 = new SteerStore(dir);
    await store1.load();

    const initial = await store1.add("repo1", "Initial note");
    expect(initial.ok).toBe(true);
    await store1.markShown("repo1", "repo_info");

    // Concurrent adds, markShown, and checkAndAcknowledge
    const results = await Promise.all([
      store1.add("repo1", "Concurrent A"),
      store1.add("repo1", "Concurrent B"),
      store1.markShown("repo1", "search_files"),
      store1.checkAndAcknowledge("repo1", [initial.note!.id], "check_notes"),
      store1.add("repo1", "Concurrent C"),
    ]);
    expect(results[0].ok && results[1].ok && results[4].ok).toBe(true);

    // Reload from disk in a fresh SteerStore instance (simulating server restart)
    const store2 = new SteerStore(dir);
    await store2.load();
    const listed = await store2.list("repo1");
    const texts = listed.notes.map((n) => n.text);
    expect(texts).toContain("Initial note");
    expect(texts).toContain("Concurrent A");
    expect(texts).toContain("Concurrent B");
    expect(texts).toContain("Concurrent C");
    expect(listed.ackedCount).toBe(1);
    expect(listed.unackedCount).toBe(3);
  });

  test("markShown serializes behind in-flight add when repo starts with zero unacked notes", async () => {
    const dir = await makeTempDir();
    const store = new SteerStore(dir);
    await store.load();

    // Start with 0 notes; fire add() and markShown() concurrently without awaiting add() first.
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
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });

    const { config, store: configStore } = await loadConfig(dataDir, {
      GMCP_BIND_HOST: "127.0.0.1",
      GMCP_LOCAL_AUTH_MODE: "loopback_open",
    });
    const tokens = new TokenStore(dataDir);
    await tokens.load();
    const audit = new AuditLog(dataDir, () => 1_000_000);
    const events = new RepoEventBus();
    const snapshots = new SnapshotStore(dataDir);
    const steer = new SteerStore(dataDir);
    await steer.load();
    const repos = new RepoRegistryStore(dataDir, tokens);
    await repos.load();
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

    // No-op clear must NOT emit SSE event
    const noopClear = await fetch(`${base}/api/admin/repos/demo/steer`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "clear", scope: "acked" }),
    });
    expect(noopClear.status).toBe(200);
    expect(seenEvents).toEqual([]);

    // Legacy scope "delivered" is rejected
    const badScope = await fetch(`${base}/api/admin/repos/demo/steer`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "clear", scope: "delivered" }),
    });
    expect(badScope.status).toBe(400);

    // Add note, mark shown, check GET counts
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

    // Clear shown notes emits SSE
    const clearShown = await fetch(`${base}/api/admin/repos/demo/steer`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "clear", scope: "shown" }),
    });
    expect(clearShown.status).toBe(200);
    expect(seenEvents).toEqual(["steer", "steer"]);
  });
});
