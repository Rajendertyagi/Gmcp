import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_BOOTSTRAP_CONFIG,
  loadBootstrapConfig,
  saveBootstrapConfig,
} from "../src/store/bootstrap-config.ts";
import { createSqliteTestEnv, type SqliteTestEnv } from "./helpers/sqlite-test-env.ts";

const tempDirs: string[] = [];
const envs: SqliteTestEnv[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-bootstrap-cfg-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (envs.length > 0) envs.pop()?.cleanup();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Bootstrap config.json & SqliteAppConfigStore", () => {
  test("saveBootstrapConfig writes config.json and preserves previous version as config.json.bak", async () => {
    const dir = await makeTempDir();
    await saveBootstrapConfig(dir, { ...DEFAULT_BOOTSTRAP_CONFIG, port: 8801 });
    expect(await Bun.file(path.join(dir, "config.json")).exists()).toBe(true);
    expect(await Bun.file(path.join(dir, "config.json.bak")).exists()).toBe(false);

    await saveBootstrapConfig(dir, { ...DEFAULT_BOOTSTRAP_CONFIG, port: 8802 });
    expect(await Bun.file(path.join(dir, "config.json.bak")).exists()).toBe(true);

    const loaded = await loadBootstrapConfig(dir);
    expect(loaded.fileConfig.port).toBe(8802);
    const bak = (await Bun.file(path.join(dir, "config.json.bak")).json()) as { port: number };
    expect(bak.port).toBe(8801);
  });

  test("loadBootstrapConfig rejects corrupted primary config.json when no valid backup exists", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "config.json"), '{"schemaVersion":1,"port":BROKEN', "utf8");

    await expect(loadBootstrapConfig(dir)).rejects.toThrow();
  });

  test("SqliteAppConfigStore separates runtime SQLite settings from bootstrap config.json", async () => {
    const env = await createSqliteTestEnv("gmcp-cfg-split-");
    envs.push(env);

    // Fresh install writes minimal bootstrap config.json without .bak
    expect(await Bun.file(path.join(env.dataDir, "config.json")).exists()).toBe(true);
    expect(await Bun.file(path.join(env.dataDir, "config.json.bak")).exists()).toBe(false);

    // Updating a runtime field writes to SQLite settings and does NOT rewrite bootstrap config.json
    await env.configStore.update((cur) => ({ ...cur, defaultProfile: "power" }));
    expect(env.config.defaultProfile).toBe("power");
    expect(await Bun.file(path.join(env.dataDir, "config.json.bak")).exists()).toBe(false);

    // Updating a bootstrap field rewrites config.json and preserves previous version as .bak
    await env.configStore.update((cur) => ({ ...cur, port: 8899 }));
    expect(env.config.port).toBe(8899);
    expect(await Bun.file(path.join(env.dataDir, "config.json.bak")).exists()).toBe(true);
    const loaded = await loadBootstrapConfig(env.dataDir);
    expect(loaded.fileConfig.port).toBe(8899);
  });
});
