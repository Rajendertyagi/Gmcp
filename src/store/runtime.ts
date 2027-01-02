import {
  appConfigSchema,
  applyEnvOverrides,
  computeConfigRevision,
  DEFAULT_ALLOWED_REDIRECT_HOSTS,
  DEFAULT_CONFIG,
  type AppConfigStore,
} from "../config.ts";
import type { AppConfig } from "../types.ts";
import { BackupRestoreError, type MaintenanceController } from "./backup.ts";
import {
  BOOTSTRAP_CONFIG_SCHEMA_VERSION,
  DEFAULT_BOOTSTRAP_CONFIG,
  hasChangedBootstrapFields,
  loadBootstrapConfig,
  type BootstrapConfig,
} from "./bootstrap-config.ts";
import type { GmcpDatabase } from "./database.ts";
import {
  RUNTIME_SETTINGS_KEYS,
  SqliteAuditLog,
  SqliteEventBus,
  SqliteGoalsStore,
  SqliteMemoryStore,
  SqliteOAuthStore,
  SqliteRepoRegistryStore,
  SqliteSecretsStore,
  SqliteSettingsStore,
  SqliteSnapshotStore,
  SqliteSteerStore,
  SqliteThemeStore,
  SqliteTokenStore,
  type RuntimeSettings,
} from "./sqlite/index.ts";

export interface RuntimeStores {
  readonly db: GmcpDatabase;
  readonly settings: SqliteSettingsStore;
  readonly secrets: SqliteSecretsStore;
  readonly tokens: SqliteTokenStore;
  readonly oauth: SqliteOAuthStore;
  readonly repos: SqliteRepoRegistryStore;
  readonly audit: SqliteAuditLog;
  readonly events: SqliteEventBus;
  readonly snapshots: SqliteSnapshotStore;
  readonly goals: SqliteGoalsStore;
  readonly steer: SqliteSteerStore;
  readonly theme: SqliteThemeStore;
  readonly memory: SqliteMemoryStore;
}

function extractRuntimeSettings(config: AppConfig): RuntimeSettings {
  const out: Partial<RuntimeSettings> = {};
  for (const key of RUNTIME_SETTINGS_KEYS) {
    (out as Record<string, unknown>)[key] = config[key];
  }
  return out as RuntimeSettings;
}

function ensureDefaultRedirectHosts(config: AppConfig): { next: AppConfig; changed: boolean } {
  const existing = new Set(config.allowedRedirectHosts.map((h) => h.trim().toLowerCase()));
  const missing = DEFAULT_ALLOWED_REDIRECT_HOSTS.filter((h) => !existing.has(h.toLowerCase()));
  if (missing.length === 0) return { next: config, changed: false };
  return {
    next: { ...config, allowedRedirectHosts: [...config.allowedRedirectHosts, ...missing] },
    changed: true,
  };
}

/**
 * Authoritative configuration store backed by:
 * - Minimal bootstrap `data/config.json` (+ `.bak`) for `bindHost` and `port` only
 * - SQLite `settings` table for all runtime configuration
 * - Environment overrides applied in memory only
 */
export class SqliteAppConfigStore implements AppConfigStore {
  private readonly dataDir: string;
  private readonly env: Record<string, string | undefined>;
  private readonly getMaintenance: () => MaintenanceController;
  private readonly getStores: () => RuntimeStores;

  /**
   * Mutable live config object shared by reference across routes and tools so
   * database reopens/restores update every consumer without stale references.
   */
  readonly current: AppConfig = structuredClone(DEFAULT_CONFIG);
  private persistedBootstrap: BootstrapConfig = { ...DEFAULT_BOOTSTRAP_CONFIG };
  private persistedRuntime: RuntimeSettings = extractRuntimeSettings(DEFAULT_CONFIG);
  private revision: string = computeConfigRevision(DEFAULT_CONFIG, DEFAULT_CONFIG);
  private readonly changeListeners = new Set<(revision: string) => void>();
  private bootstrapRecoveredFromBackup = false;
  private updateTail: Promise<void> = Promise.resolve();

  private async withUpdateLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.updateTail;
    let release!: () => void;
    this.updateTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  constructor(options: {
    dataDir: string;
    env: Record<string, string | undefined>;
    getMaintenance: () => MaintenanceController;
    getStores: () => RuntimeStores;
  }) {
    this.dataDir = options.dataDir;
    this.env = options.env;
    this.getMaintenance = options.getMaintenance;
    this.getStores = options.getStores;
  }

  getBootstrapRecoveredFromBackup(): boolean {
    return this.bootstrapRecoveredFromBackup;
  }

  getPersistedBootstrap(): BootstrapConfig {
    return { ...this.persistedBootstrap };
  }

  get(): AppConfig {
    return this.current;
  }

  getRevision(): string {
    return this.revision;
  }

  onChanged(listener: (revision: string) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private emitChanged(): void {
    for (const fn of this.changeListeners) {
      try {
        fn(this.revision);
      } catch {
        // listener errors must not break config commits
      }
    }
  }

  async syncFromStorage(stores: RuntimeStores): Promise<AppConfig> {
    return this.withUpdateLock(async () => {
      const boot = await loadBootstrapConfig(this.dataDir, this.env);
      this.persistedBootstrap = { ...boot.fileConfig };
      this.bootstrapRecoveredFromBackup = boot.recoveredFromBackup;

      const runtimeLoaded = await stores.settings.load();
      const mergedRaw = appConfigSchema.parse({
        ...DEFAULT_CONFIG,
        ...runtimeLoaded,
        schemaVersion: 1,
        bindHost: boot.fileConfig.bindHost,
        port: boot.fileConfig.port,
      });
      const { next: merged, changed } = ensureDefaultRedirectHosts(mergedRaw);
      if (changed) {
        await stores.settings.update(() => ({ allowedRedirectHosts: merged.allowedRedirectHosts }));
      }

      this.persistedRuntime = extractRuntimeSettings(merged);
      const effective = applyEnvOverrides(merged, this.env);
      Object.assign(this.current, effective);
      this.revision = computeConfigRevision(merged, effective);
      return this.current;
    });
  }

  async update(updater: (current: AppConfig) => AppConfig): Promise<AppConfig> {
    return this.withUpdateLock(async () => {
      const maintenance = this.getMaintenance();
      // Compute against the authoritative persisted state (not env-overridden bindHost/port)
      const persistedBase: AppConfig = appConfigSchema.parse({
        ...DEFAULT_CONFIG,
        ...this.persistedRuntime,
        schemaVersion: 1,
        bindHost: this.persistedBootstrap.bindHost,
        port: this.persistedBootstrap.port,
      });

      const candidate = appConfigSchema.parse(updater(structuredClone(persistedBase)));
      const bootstrapChanged = hasChangedBootstrapFields(this.persistedBootstrap, candidate);
      const nextBootstrap: BootstrapConfig = {
        schemaVersion: BOOTSTRAP_CONFIG_SCHEMA_VERSION,
        bindHost: candidate.bindHost.trim(),
        port: candidate.port,
      };
      const nextRuntime = extractRuntimeSettings(candidate);

      const changedRuntimePatch: Partial<RuntimeSettings> = {};
      const rollbackRuntimePatch: Partial<RuntimeSettings> = {};
      let hasRuntimeChanges = false;
      for (const key of RUNTIME_SETTINGS_KEYS) {
        if (JSON.stringify(this.persistedRuntime[key]) !== JSON.stringify(nextRuntime[key])) {
          (changedRuntimePatch as Record<string, unknown>)[key] = nextRuntime[key];
          (rollbackRuntimePatch as Record<string, unknown>)[key] = structuredClone(this.persistedRuntime[key]);
          hasRuntimeChanges = true;
        }
      }

      if (maintenance.getState() !== "idle") {
        throw new BackupRestoreError(
          "MAINTENANCE_ACTIVE",
          `Configuration updates are unavailable while maintenance state is "${maintenance.getState()}".`,
        );
      }

      if (bootstrapChanged) {
        // Atomic mixed (or bootstrap-only) update under maintenanceMutex with rollback on failure.
        await maintenance.updateSettingsAndBootstrap({
          ...(hasRuntimeChanges
            ? {
                applyRuntimeSettings: async () => {
                  const stores = this.getStores();
                  await stores.settings.update(() => changedRuntimePatch);
                },
                rollbackRuntimeSettings: async () => {
                  const stores = this.getStores();
                  await stores.settings.update(() => rollbackRuntimePatch);
                },
              }
            : {}),
          nextBootstrap,
        });
        this.persistedBootstrap = nextBootstrap;
      } else if (hasRuntimeChanges) {
        // Runtime-only SQLite settings update gated by runDbOperation.
        await maintenance.runDbOperation(async () => {
          const stores = this.getStores();
          await stores.settings.update(() => changedRuntimePatch);
        });
      }

      this.persistedRuntime = nextRuntime;
      const persistedNext = appConfigSchema.parse({
        ...DEFAULT_CONFIG,
        ...this.persistedRuntime,
        schemaVersion: 1,
        bindHost: this.persistedBootstrap.bindHost,
        port: this.persistedBootstrap.port,
      });
      const effective = applyEnvOverrides(persistedNext, this.env);
      Object.assign(this.current, effective);
      const prevRev = this.revision;
      this.revision = computeConfigRevision(persistedNext, effective);
      if (bootstrapChanged || hasRuntimeChanges || this.revision !== prevRev) {
        this.emitChanged();
      }
      return this.current;
    });
  }
}

/**
 * Single authoritative runtime container for all SQLite-backed stores.
 * Rebuilt atomically on every database open, restore, or factory reset so
 * no HTTP route, MCP tool, or background callback ever holds a stale DB handle.
 */
export class GmcpRuntime {
  readonly dataDir: string;
  readonly env: Record<string, string | undefined>;
  readonly configStore: SqliteAppConfigStore;
  private maintenanceRef: MaintenanceController | null = null;
  private activeStores: RuntimeStores | null = null;
  private cachedAdminToken: string | null = null;

  constructor(options: {
    dataDir: string;
    env?: Record<string, string | undefined>;
  }) {
    this.dataDir = options.dataDir;
    this.env = options.env ?? process.env;
    this.configStore = new SqliteAppConfigStore({
      dataDir: this.dataDir,
      env: this.env,
      getMaintenance: () => this.maintenance,
      getStores: () => this.stores,
    });
  }

  attachMaintenance(controller: MaintenanceController): void {
    this.maintenanceRef = controller;
  }

  get maintenance(): MaintenanceController {
    if (!this.maintenanceRef) {
      throw new BackupRestoreError("MAINTENANCE_ACTIVE", "MaintenanceController is not attached.");
    }
    return this.maintenanceRef;
  }

  get config(): AppConfig {
    return this.configStore.current;
  }

  getCachedAdminToken(): string | null {
    return this.cachedAdminToken;
  }

  get isReady(): boolean {
    return Boolean(this.activeStores && !this.activeStores.db.isClosed);
  }

  get stores(): RuntimeStores {
    if (!this.activeStores || this.activeStores.db.isClosed) {
      throw new BackupRestoreError("MAINTENANCE_ACTIVE", "Database runtime stores are unavailable.");
    }
    return this.activeStores;
  }

  /**
   * Rebuilds every SQLite-backed store against `nextDb`, ensures required secrets exist,
   * reloads bootstrap + runtime config, and swaps the active bundle atomically.
   */
  async rebuildStores(nextDb: GmcpDatabase): Promise<RuntimeStores> {
    const settings = new SqliteSettingsStore(nextDb);
    const secrets = new SqliteSecretsStore(nextDb);
    const tokens = new SqliteTokenStore(nextDb, () => this.config.limits);
    const oauth = new SqliteOAuthStore(nextDb, () => this.config.limits);
    const repos = new SqliteRepoRegistryStore(nextDb);
    const audit = new SqliteAuditLog(
      nextDb,
      () => this.config.limits.maxAuditFileBytes,
      () => this.config.limits.auditDailyCacheTtlMs,
    );
    const events = new SqliteEventBus(nextDb, this.config.limits);
    const snapshots = new SqliteSnapshotStore(nextDb, () => this.config.limits);
    const goals = new SqliteGoalsStore(nextDb, () => this.config.limits);
    const steer = new SqliteSteerStore(nextDb, { getLimits: () => this.config.limits });
    const theme = new SqliteThemeStore(nextDb);
    const memory = new SqliteMemoryStore(nextDb, () => this.config.memory);

    // Ensure admin token, auth PIN, and store readiness gates complete before publishing activeStores.
    const adminToken = await secrets.loadOrCreateAdminToken();
    await secrets.loadOrCreateAuthPin();
    await goals.load();
    await steer.load();

    const bundle: RuntimeStores = {
      db: nextDb,
      settings,
      secrets,
      tokens,
      oauth,
      repos,
      audit,
      events,
      snapshots,
      goals,
      steer,
      theme,
      memory,
    };

    await this.configStore.syncFromStorage(bundle);
    events.applyPolicy(this.config.limits);
    this.activeStores = bundle;
    this.cachedAdminToken = adminToken;
    return bundle;
  }

  async reloadConfigFromStorage(): Promise<AppConfig> {
    return this.configStore.syncFromStorage(this.stores);
  }

  clearStores(): void {
    this.activeStores = null;
    this.cachedAdminToken = null;
  }
}
