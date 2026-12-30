import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { inspectDataDirArtifacts } from "./database.ts";
import { atomicWriteFile } from "./fs-durable.ts";

export const BOOTSTRAP_CONFIG_SCHEMA_VERSION = 1;
export const DEFAULT_BOOTSTRAP_BIND_HOST = "127.0.0.1";
export const DEFAULT_BOOTSTRAP_PORT = 8788;

export const bootstrapConfigSchema = z
  .object({
    schemaVersion: z.literal(BOOTSTRAP_CONFIG_SCHEMA_VERSION),
    bindHost: z.string().trim().min(1),
    port: z.number().int().min(1).max(65535),
  })
  .strict();

export type BootstrapConfig = z.infer<typeof bootstrapConfigSchema>;

export const DEFAULT_BOOTSTRAP_CONFIG: BootstrapConfig = {
  schemaVersion: BOOTSTRAP_CONFIG_SCHEMA_VERSION,
  bindHost: DEFAULT_BOOTSTRAP_BIND_HOST,
  port: DEFAULT_BOOTSTRAP_PORT,
};

export type BootstrapConfigErrorCode =
  | "MISSING_EXISTING_INSTALL"
  | "CORRUPT_BOTH"
  | "INVALID_ENV";

export class BootstrapConfigError extends Error {
  readonly code: BootstrapConfigErrorCode;
  readonly primaryError?: string;
  readonly backupError?: string;

  constructor(
    code: BootstrapConfigErrorCode,
    message: string,
    details?: { primaryError?: string; backupError?: string },
  ) {
    super(message);
    this.name = "BootstrapConfigError";
    this.code = code;
    if (details?.primaryError) this.primaryError = details.primaryError;
    if (details?.backupError) this.backupError = details.backupError;
  }
}

function parseBootstrapJson(rawText: string): { ok: true; value: BootstrapConfig } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return { ok: false, error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Bootstrap config root must be a JSON object." };
  }
  const obj = parsed as Record<string, unknown>;
  // Reject unknown schemaVersion explicitly; accept minimal bootstrap shape strictly.
  if (obj.schemaVersion !== BOOTSTRAP_CONFIG_SCHEMA_VERSION) {
    return {
      ok: false,
      error: `Unsupported bootstrap config schemaVersion: ${String(obj.schemaVersion)}`,
    };
  }
  const res = bootstrapConfigSchema.safeParse(obj);
  if (!res.success) {
    return { ok: false, error: res.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  }
  return { ok: true, value: res.data };
}

export function applyBootstrapEnvOverrides(
  config: BootstrapConfig,
  env: Record<string, string | undefined> = process.env,
): BootstrapConfig {
  let bindHost = config.bindHost;
  let port = config.port;

  const envHost = env.GMCP_BIND_HOST?.trim();
  if (envHost) bindHost = envHost;

  const envPort = env.GMCP_PORT?.trim();
  if (envPort) {
    const parsed = Number(envPort);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      throw new BootstrapConfigError(
        "INVALID_ENV",
        `GMCP_PORT must be an integer between 1 and 65535 (got "${envPort}").`,
      );
    }
    port = parsed;
  }

  return {
    schemaVersion: BOOTSTRAP_CONFIG_SCHEMA_VERSION,
    bindHost,
    port,
  };
}

export interface LoadBootstrapConfigResult {
  fileConfig: BootstrapConfig;
  effectiveConfig: BootstrapConfig;
  recoveredFromBackup: boolean;
  freshInstall: boolean;
}

/**
 * Loads minimal bootstrap `data/config.json` with validated `.bak` recovery.
 * - Fresh defaults apply ONLY when positively identified as a fresh installation
 *   (zero installation artifacts in `dataDir`).
 * - Corrupt primary falls back to validated `.bak` and reports `recoveredFromBackup: true`.
 * - Corrupt primary + missing/corrupt `.bak` throws `BootstrapConfigError("CORRUPT_BOTH")`
 *   while preserving both files untouched on disk.
 */
export async function loadBootstrapConfig(
  dataDir: string,
  env: Record<string, string | undefined> = process.env,
): Promise<LoadBootstrapConfigResult> {
  const primaryPath = path.join(dataDir, "config.json");
  const backupPath = path.join(dataDir, "config.json.bak");
  const hasPrimary = existsSync(primaryPath);
  const hasBackup = existsSync(backupPath);

  if (!hasPrimary && !hasBackup) {
    const inspection = inspectDataDirArtifacts(dataDir);
    if (!inspection.isFreshInstall) {
      throw new BootstrapConfigError(
        "MISSING_EXISTING_INSTALL",
        `config.json is missing in an existing installation (found: ${inspection.foundArtifacts.join(", ")}).`,
      );
    }
    const fileConfig = { ...DEFAULT_BOOTSTRAP_CONFIG };
    const effectiveConfig = applyBootstrapEnvOverrides(fileConfig, env);
    return {
      fileConfig,
      effectiveConfig,
      recoveredFromBackup: false,
      freshInstall: true,
    };
  }

  let primaryError: string | undefined;
  if (hasPrimary) {
    try {
      const raw = await readFile(primaryPath, "utf8");
      const res = parseBootstrapJson(raw);
      if (res.ok) {
        return {
          fileConfig: res.value,
          effectiveConfig: applyBootstrapEnvOverrides(res.value, env),
          recoveredFromBackup: false,
          freshInstall: false,
        };
      }
      primaryError = res.error;
    } catch (err) {
      primaryError = err instanceof Error ? err.message : String(err);
    }
  } else {
    primaryError = "Primary config.json is missing.";
  }

  let backupError: string | undefined;
  if (hasBackup) {
    try {
      const rawBak = await readFile(backupPath, "utf8");
      const resBak = parseBootstrapJson(rawBak);
      if (resBak.ok) {
        return {
          fileConfig: resBak.value,
          effectiveConfig: applyBootstrapEnvOverrides(resBak.value, env),
          recoveredFromBackup: true,
          freshInstall: false,
        };
      }
      backupError = resBak.error;
    } catch (err) {
      backupError = err instanceof Error ? err.message : String(err);
    }
  } else {
    backupError = "Backup config.json.bak is missing.";
  }

  throw new BootstrapConfigError(
    "CORRUPT_BOTH",
    `Both config.json and config.json.bak failed validation (primary: ${primaryError}; backup: ${backupError}).`,
    { primaryError, backupError },
  );
}

const bootstrapSaveQueues = new Map<string, Promise<unknown>>();

function canonicalizeBootstrapKey(dataDir: string): string {
  const resolved = path.resolve(dataDir);
  let canonical = resolved;
  try {
    canonical = realpathSync.native(resolved);
  } catch {
    // Directory may not exist yet; fall back to path.resolve
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

/**
 * Atomically and serially saves minimal bootstrap `data/config.json`:
 * validates input, serializes concurrent saves per canonical `dataDir`, refreshes
 * validated `.bak` from current valid primary (propagating `.bak` write failures
 * without touching primary), then atomically replaces primary via `atomicWriteFile`.
 */
export async function saveBootstrapConfig(dataDir: string, next: BootstrapConfig): Promise<BootstrapConfig> {
  const validated = bootstrapConfigSchema.parse(next);
  const queueKey = canonicalizeBootstrapKey(dataDir);
  const prev = bootstrapSaveQueues.get(queueKey) ?? Promise.resolve();

  const task = prev
    .catch(() => {})
    .then(async () => {
      const primaryPath = path.join(dataDir, "config.json");
      const backupPath = path.join(dataDir, "config.json.bak");

      let validExisting: BootstrapConfig | null = null;
      if (existsSync(primaryPath)) {
        try {
          const currentRaw = await readFile(primaryPath, "utf8");
          const parsed = parseBootstrapJson(currentRaw);
          if (parsed.ok) {
            validExisting = parsed.value;
          }
        } catch {
          // Never overwrite a valid .bak with unreadable/corrupt primary bytes
        }
      }

      if (validExisting !== null) {
        // Propagate .bak write failures without replacing primaryPath
        await atomicWriteFile(backupPath, `${JSON.stringify(validExisting, null, 2)}\n`);
      }

      await atomicWriteFile(primaryPath, `${JSON.stringify(validated, null, 2)}\n`);
      return validated;
    });

  bootstrapSaveQueues.set(queueKey, task);
  try {
    return await task;
  } finally {
    if (bootstrapSaveQueues.get(queueKey) === task) {
      bootstrapSaveQueues.delete(queueKey);
    }
  }
}

/**
 * Helper for Section 3 mixed-mutation guard: returns true only when a config
 * patch actually changes `bindHost` or `port` relative to current values.
 */
export function hasChangedBootstrapFields(
  current: Pick<BootstrapConfig, "bindHost" | "port">,
  patch: { bindHost?: string | undefined; port?: number | undefined },
): boolean {
  if (patch.bindHost !== undefined && patch.bindHost.trim() !== current.bindHost.trim()) return true;
  if (patch.port !== undefined && patch.port !== current.port) return true;
  return false;
}
