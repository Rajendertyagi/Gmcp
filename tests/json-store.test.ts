import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { JsonStore } from "../src/store/json-store.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-json-store-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("JsonStore", () => {
  test("concurrent updates do not lose data", async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, "state.json");
    const store = new JsonStore<{ count: number }>(file, { count: 0 });
    await store.load();

    const updates = Array.from({ length: 25 }, () =>
      store.update((current) => ({ count: current.count + 1 })),
    );
    const results = await Promise.all(updates);

    expect(store.get().count).toBe(25);
    expect(results.map((r) => r.count).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 25 }, (_, i) => i + 1),
    );

    const reloaded = new JsonStore<{ count: number }>(file, { count: 0 });
    await reloaded.load();
    expect(reloaded.get().count).toBe(25);
  });

  test("atomic write keeps previous version as .bak and reload reads persisted state", async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, "config.json");
    const store = new JsonStore<{ schemaVersion: number; name: string }>(file, {
      schemaVersion: 1,
      name: "default",
    });

    await store.load();
    await store.replace({ schemaVersion: 1, name: "first" });
    expect(await Bun.file(file).exists()).toBe(true);
    expect(await Bun.file(`${file}.bak`).exists()).toBe(false);

    await store.replace({ schemaVersion: 1, name: "second" });
    expect(await Bun.file(`${file}.bak`).exists()).toBe(true);

    const current = (await Bun.file(file).json()) as { schemaVersion: number; name: string };
    const backup = (await Bun.file(`${file}.bak`).json()) as { schemaVersion: number; name: string };
    expect(current.name).toBe("second");
    expect(backup.name).toBe("first");

    const reloaded = new JsonStore<{ schemaVersion: number; name: string }>(file, {
      schemaVersion: 1,
      name: "default",
    });
    await reloaded.load();
    expect(reloaded.get()).toEqual({ schemaVersion: 1, name: "second" });
  });

  test("load returns default when file is missing", async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, "missing.json");
    const store = new JsonStore<{ ok: boolean }>(file, { ok: true });
    const value = await store.load();
    expect(value).toEqual({ ok: true });
    expect(store.get()).toEqual({ ok: true });
  });

  test("load recovers from .bak when primary JSON is corrupted and preserves .corrupt.* with no .tmp left behind", async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, "state.json");
    const store = new JsonStore<{ schemaVersion: number; name: string }>(file, {
      schemaVersion: 1,
      name: "default",
    });

    await store.load();
    await store.replace({ schemaVersion: 1, name: "v1" });
    await store.replace({ schemaVersion: 1, name: "v2" });
    // Corrupt primary file (truncated invalid JSON)
    await Bun.write(file, '{"schemaVersion":1,"name":"BROK');

    const recovered = new JsonStore<{ schemaVersion: number; name: string }>(file, {
      schemaVersion: 1,
      name: "default",
    });
    const loaded = await recovered.load();
    expect(loaded).toEqual({ schemaVersion: 1, name: "v1" });
    expect(recovered.get()).toEqual({ schemaVersion: 1, name: "v1" });

    // Primary restored on disk
    const onDisk = (await Bun.file(file).json()) as { schemaVersion: number; name: string };
    expect(onDisk).toEqual({ schemaVersion: 1, name: "v1" });

    // Corrupt file preserved and no .tmp files left behind
    const entries = await readdir(dir);
    expect(entries.some((e) => e.startsWith("state.json.corrupt."))).toBe(true);
    expect(entries.some((e) => e.endsWith(".tmp"))).toBe(false);
  });

  test("update requires immutable return to persist and treats exact snapshot return as no-op", async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, "immutable.json");
    const store = new JsonStore<{ value: number }>(file, { value: 1 });
    await store.load();
    await store.update((cur) => ({ value: cur.value + 1 }));
    expect(store.get()).toEqual({ value: 2 });

    // Mutating the supplied snapshot and returning the same reference is treated as a no-op
    // and must NOT mutate cache or disk.
    const sameRefResult = await store.update((cur) => {
      cur.value = 999;
      return cur;
    });
    expect(sameRefResult).toEqual({ value: 2 });
    expect(store.get()).toEqual({ value: 2 });

    const reloaded = new JsonStore<{ value: number }>(file, { value: 1 });
    await reloaded.load();
    expect(reloaded.get()).toEqual({ value: 2 });
  });
});
