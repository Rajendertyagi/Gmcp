import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  applyEnvOverrides,
  appConfigSchema,
  DEFAULT_ALLOWED_REDIRECT_HOSTS,
  DEFAULT_CONFIG,
  parseConfigFile,
} from "../../config.ts";
import type { AppConfig } from "../../types.ts";
import type { BootstrapConfig } from "../bootstrap-config.ts";
import type { GmcpDatabase } from "../database.ts";

export const RUNTIME_SETTINGS_KEYS = [
  "publicBaseUrl",
  "activeRepoId",
  "tailscaleHttpsPort",
  "autoStartTailscaleFunnel",
  "adminLocalOnly",
  "defaultProfile",
  "mcpTransportMode",
  "localAuthMode",
  "allowedRedirectHosts",
  "allowedCorsOrigins",
  "blockedCommandPatterns",
  "disabledTools",
  "allowEditsWithoutBackup",
  "limits",
  "gitPolicy",
  "memory",
] as const;

export type RuntimeSettingKey = (typeof RUNTIME_SETTINGS_KEYS)[number];
export type RuntimeSettings = Pick<AppConfig, RuntimeSettingKey>;

const RUNTIME_SETTINGS_KEY_SET = new Set<string>(RUNTIME_SETTINGS_KEYS);

function extractRuntimeSettings(config: AppConfig): RuntimeSettings {
  return {
    publicBaseUrl: config.publicBaseUrl,
    activeRepoId: config.activeRepoId,
    tailscaleHttpsPort: config.tailscaleHttpsPort,
    autoStartTailscaleFunnel: config.autoStartTailscaleFunnel,
    adminLocalOnly: config.adminLocalOnly,
    defaultProfile: config.defaultProfile,
    mcpTransportMode: config.mcpTransportMode,
    localAuthMode: config.localAuthMode,
    allowedRedirectHosts: [...config.allowedRedirectHosts],
    allowedCorsOrigins: [...config.allowedCorsOrigins],
    blockedCommandPatterns: [...config.blockedCommandPatterns],
    disabledTools: [...config.disabledTools],
    allowEditsWithoutBackup: config.allowEditsWithoutBackup,
    limits: { ...config.limits },
    gitPolicy: structuredClone(config.gitPolicy),
    memory: { ...config.memory },
  };
}

function mergeMissingDefaultRedirectHosts(config: AppConfig): AppConfig {
  const existingHosts = new Set(config.allowedRedirectHosts.map((h) => h.trim().toLowerCase()));
  const missingDefaults = DEFAULT_ALLOWED_REDIRECT_HOSTS.filter(
    (h) => !existingHosts.has(h.toLowerCase()),
  );
  if (missingDefaults.length === 0) return config;
  return {
    ...config,
    allowedRedirectHosts: [...config.allowedRedirectHosts, ...missingDefaults],
  };
}

export class SqliteSettingsStore {
  private readonly db: GmcpDatabase;

  constructor(db: GmcpDatabase) {
    this.db = db;
  }

  private readRawMap(): Record<string, unknown> {
    using stmt = this.db.raw.prepare<{ key: string; value_json: string }, []>(
      "SELECT key, value_json FROM settings",
    );
    const out: Record<string, unknown> = {};
    for (const row of stmt.all()) {
      if (!RUNTIME_SETTINGS_KEY_SET.has(row.key)) continue;
      out[row.key] = JSON.parse(row.value_json);
    }
    return out;
  }

  private readRuntimeSettingsSync(): { runtime: RuntimeSettings; existingKeys: Set<string>; rawMap: Record<string, unknown> } {
    using stmt = this.db.raw.prepare<{ key: string; value_json: string }, []>(
      "SELECT key, value_json FROM settings",
    );
    const rawMap: Record<string, unknown> = {};
    const existingKeys = new Set<string>();
    for (const row of stmt.all()) {
      if (!RUNTIME_SETTINGS_KEY_SET.has(row.key)) continue;
      existingKeys.add(row.key);
      rawMap[row.key] = JSON.parse(row.value_json);
    }
    const parsed = parseConfigFile({
      ...DEFAULT_CONFIG,
      ...rawMap,
    });
    const normalized = mergeMissingDefaultRedirectHosts(parsed);
    return {
      runtime: extractRuntimeSettings(normalized),
      existingKeys,
      rawMap,
    };
  }

  private writeRuntimeSettingsInTx(next: RuntimeSettings, prevRaw?: Record<string, unknown>, existingKeys?: Set<string>): void {
    using upsertStmt = this.db.raw.prepare(
      "INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
    );
    for (const key of RUNTIME_SETTINGS_KEYS) {
      const nextJson = JSON.stringify(next[key]);
      if (existingKeys?.has(key) && prevRaw && JSON.stringify(prevRaw[key]) === nextJson) {
        continue;
      }
      upsertStmt.run(key, nextJson);
    }
  }

  /**
   * Loads runtime settings, persisting any missing default keys or default redirect
   * hosts inside a single IMMEDIATE transaction. Never writes env overrides.
   */
  async load(): Promise<RuntimeSettings> {
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        const { runtime, existingKeys, rawMap } = this.readRuntimeSettingsSync();
        let needsWrite = existingKeys.size < RUNTIME_SETTINGS_KEYS.length;
        if (!needsWrite) {
          for (const key of RUNTIME_SETTINGS_KEYS) {
            if (JSON.stringify(rawMap[key]) !== JSON.stringify(runtime[key])) {
              needsWrite = true;
              break;
            }
          }
        }
        if (needsWrite) {
          this.writeRuntimeSettingsInTx(runtime, rawMap, existingKeys);
        }
        return runtime;
      }),
    );
  }

  getRuntimeSettings(): RuntimeSettings {
    const rawMap = this.readRawMap();
    const parsed = parseConfigFile({
      ...DEFAULT_CONFIG,
      ...rawMap,
    });
    return extractRuntimeSettings(mergeMissingDefaultRedirectHosts(parsed));
  }

  composeConfig(
    bootstrap: BootstrapConfig,
    env: Record<string, string | undefined> = process.env,
  ): AppConfig {
    const runtime = this.getRuntimeSettings();
    const merged: AppConfig = appConfigSchema.parse({
      schemaVersion: 1,
      port: bootstrap.port,
      bindHost: bootstrap.bindHost,
      ...runtime,
    });
    return applyEnvOverrides(merged, env);
  }

  async replace(next: Partial<AppConfig>): Promise<RuntimeSettings> {
    const parsed = appConfigSchema.parse({
      ...DEFAULT_CONFIG,
      ...next,
    });
    const runtime = extractRuntimeSettings(parsed);
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        this.writeRuntimeSettingsInTx(runtime);
        return runtime;
      }),
    );
  }

  async update(updater: (current: RuntimeSettings) => Partial<RuntimeSettings> | RuntimeSettings): Promise<RuntimeSettings> {
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        const { runtime: current, existingKeys, rawMap } = this.readRuntimeSettingsSync();
        const patched = updater(structuredClone(current));
        const parsed = appConfigSchema.parse({
          ...DEFAULT_CONFIG,
          ...current,
          ...patched,
        });
        const next = extractRuntimeSettings(parsed);
        this.writeRuntimeSettingsInTx(next, rawMap, existingKeys);
        return next;
      }),
    );
  }
}

export type AppSecretKey = "admin_token" | "auth_pin";

export class MissingSecretError extends Error {
  readonly key: AppSecretKey;

  constructor(key: AppSecretKey, message?: string) {
    super(
      message ??
        `Existing GMcp database is missing required secret "${key}"; refusing to silently regenerate credentials.`,
    );
    this.name = "MissingSecretError";
    this.key = key;
  }
}

function secretInitMetaKey(key: AppSecretKey): string {
  return `secret_initialized:${key}`;
}

export class SqliteSecretsStore {
  private readonly db: GmcpDatabase;

  constructor(db: GmcpDatabase) {
    this.db = db;
  }

  getSecret(key: AppSecretKey): string | null {
    const row = this.db.raw
      .query<{ value: string }, [string]>("SELECT value FROM app_secrets WHERE key = ?")
      .get(key);
    return row && row.value.trim().length > 0 ? row.value : null;
  }

  private markSecretInitializedInTx(key: AppSecretKey): void {
    this.db.raw
      .query(
        "INSERT INTO app_meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
      )
      .run(secretInitMetaKey(key));
  }

  private isExistingInstallationForSecretInTx(key: AppSecretKey): boolean {
    const marker = this.db.raw
      .query<{ value: string }, [string]>("SELECT value FROM app_meta WHERE key = ?")
      .get(secretInitMetaKey(key));
    if (marker?.value === "1") return true;

    const hasMigration = this.db.raw
      .query<{ hit: number }, []>("SELECT 1 AS hit FROM migration_manifest LIMIT 1")
      .get();
    if (hasMigration) return true;

    if (key === "admin_token") {
      const hasOAuthState =
        this.db.raw.query<{ hit: number }, []>("SELECT 1 AS hit FROM oauth_clients LIMIT 1").get() ??
        this.db.raw.query<{ hit: number }, []>("SELECT 1 AS hit FROM oauth_refresh_tokens LIMIT 1").get() ??
        this.db.raw.query<{ hit: number }, []>("SELECT 1 AS hit FROM oauth_access_tokens LIMIT 1").get();
      if (hasOAuthState) return true;
    }

    return false;
  }

  setSecretInTx(key: AppSecretKey, value: string, nowMs = Date.now()): void {
    if (!this.db.raw.inTransaction) {
      throw new Error("setSecretInTx requires an active IMMEDIATE transaction.");
    }
    const trimmed = value.trim();
    if (!trimmed) {
      throw new Error(`Secret "${key}" must be non-empty.`);
    }
    this.db.raw
      .query(
        "INSERT INTO app_secrets (key, value, updated_ms) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_ms = excluded.updated_ms",
      )
      .run(key, trimmed, Math.max(0, Math.trunc(nowMs)));
    this.markSecretInitializedInTx(key);
  }

  ensureAdminTokenInTx(nowMs = Date.now()): string {
    if (!this.db.raw.inTransaction) {
      throw new Error("ensureAdminTokenInTx requires an active IMMEDIATE transaction.");
    }
    const existing = this.getSecret("admin_token");
    if (existing) {
      this.markSecretInitializedInTx("admin_token");
      return existing;
    }
    if (this.isExistingInstallationForSecretInTx("admin_token")) {
      throw new MissingSecretError("admin_token");
    }
    const generated = `gmcp_admin_${randomBytes(24).toString("hex")}`;
    this.setSecretInTx("admin_token", generated, nowMs);
    return generated;
  }

  ensureAuthPinInTx(nowMs = Date.now()): string {
    if (!this.db.raw.inTransaction) {
      throw new Error("ensureAuthPinInTx requires an active IMMEDIATE transaction.");
    }
    const existing = this.getSecret("auth_pin");
    if (existing) {
      this.markSecretInitializedInTx("auth_pin");
      return existing;
    }
    if (this.isExistingInstallationForSecretInTx("auth_pin")) {
      throw new MissingSecretError("auth_pin");
    }
    const pin = `gmcp-pin-${randomBytes(18).toString("hex")}`;
    this.setSecretInTx("auth_pin", pin, nowMs);
    return pin;
  }

  async loadOrCreateAdminToken(): Promise<string> {
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => this.ensureAdminTokenInTx()),
    );
  }

  async rotateAdminToken(): Promise<string> {
    const nextToken = `gmcp_admin_${randomBytes(24).toString("hex")}`;
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        this.setSecretInTx("admin_token", nextToken);
        return nextToken;
      }),
    );
  }

  async validateAdminToken(token: string | undefined): Promise<boolean> {
    if (!token) return false;
    const expected = this.getSecret("admin_token");
    if (!expected) return false;
    const a = Buffer.from(token, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  async loadOrCreateAuthPin(): Promise<string> {
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => this.ensureAuthPinInTx()),
    );
  }

  async rotateAuthPin(): Promise<string> {
    const pin = `gmcp-pin-${randomBytes(18).toString("hex")}`;
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        this.setSecretInTx("auth_pin", pin);
        return pin;
      }),
    );
  }
}