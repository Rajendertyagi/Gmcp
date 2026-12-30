import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppConfigStore } from "../../src/config.ts";
import { MaintenanceController } from "../../src/store/backup.ts";
import { DEFAULT_BOOTSTRAP_CONFIG, saveBootstrapConfig } from "../../src/store/bootstrap-config.ts";
import { acquireDataDirLock, type DataDirLock, GmcpDatabase } from "../../src/store/database.ts";
import { GmcpRuntime, type RuntimeStores } from "../../src/store/runtime.ts";
import type { AppConfig } from "../../src/types.ts";

export interface SqliteTestEnv extends RuntimeStores {
  dataDir: string;
  lock: DataDirLock;
  maintenance: MaintenanceController;
  runtime: GmcpRuntime;
  config: AppConfig;
  configStore: AppConfigStore;
  cleanup: () => void;
}

const activeHandles: Array<{ db: () => GmcpDatabase | null; lock: DataDirLock }> = [];

/**
 * Closes all open SQLite databases and releases locks created via `openTestStoresInDir`.
 * Call in `afterEach` BEFORE removing temporary directories on Windows.
 */
export function closeAllTestStores(): void {
  while (activeHandles.length > 0) {
    const h = activeHandles.pop();
    if (!h) continue;
    try {
      const db = h.db();
      if (db && !db.isClosed) db.close();
    } catch {
      // ignore close errors during test teardown
    }
    try {
      if (h.lock.held) h.lock.release();
    } catch {
      // ignore lock release errors
    }
  }
}

/**
 * Opens or creates a SQLite-backed store bundle inside an existing `dataDir`,
 * applying optional env-style overrides.
 */
export async function openTestStoresInDir(
  dataDir: string,
  envOverrides?: Record<string, string | undefined>,
): Promise<SqliteTestEnv> {
  mkdirSync(dataDir, { recursive: true });
  const lock = acquireDataDirLock(dataDir);
  const runtime = new GmcpRuntime({ dataDir, env: envOverrides ?? {} });

  activeHandles.push({
    db: () => (runtime.isReady ? runtime.stores.db : null),
    lock,
  });

  const dbPath = path.join(dataDir, "gmcp.sqlite");
  const exists = await Bun.file(dbPath).exists();
  if (!exists) {
    const freshDb = GmcpDatabase.open({ dataDir, mode: "create_fresh", lock });
    freshDb.close();
    const cfgPath = path.join(dataDir, "config.json");
    if (!(await Bun.file(cfgPath).exists())) {
      await saveBootstrapConfig(dataDir, DEFAULT_BOOTSTRAP_CONFIG);
    }
  }

  const maintenance = new MaintenanceController({
    dataDir,
    lock,
    onDatabaseReopened: async (nextDb) => {
      await runtime.rebuildStores(nextDb);
    },
  });
  runtime.attachMaintenance(maintenance);
  await maintenance.openExistingDatabase();
  const stores = runtime.stores;

  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    try {
      const db = runtime.isReady ? runtime.stores.db : null;
      if (db && !db.isClosed) db.close();
    } catch {
      // ignore
    }
    try {
      if (lock.held) lock.release();
    } catch {
      // ignore
    }
  };

  return {
    dataDir,
    lock,
    maintenance,
    runtime,
    get config() {
      return runtime.config;
    },
    configStore: runtime.configStore,
    ...stores,
    cleanup,
  };
}

/**
 * Creates an isolated temporary data directory backed by an authoritative
 * SQLite database and initialized RuntimeStores for unit/integration tests.
 */
export async function createSqliteTestEnv(
  prefix = "gmcp-test-",
  envOverrides?: Record<string, string | undefined>,
): Promise<SqliteTestEnv> {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), prefix));
  const env = await openTestStoresInDir(dataDir, envOverrides);
  const origCleanup = env.cleanup;
  return {
    ...env,
    get config() {
      return env.runtime.config;
    },
    cleanup: () => {
      origCleanup();
      try {
        rmSync(dataDir, { recursive: true, force: true });
      } catch {
        // ignore Windows EBUSY during teardown
      }
    },
  };
}
