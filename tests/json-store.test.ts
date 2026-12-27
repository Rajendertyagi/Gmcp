import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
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
});
