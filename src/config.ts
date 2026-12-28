import path from "node:path";
import { z } from "zod";
import type { AppConfig, AppLimits } from "./types.ts";
import { JsonStore } from "./store/json-store.ts";
import { DEFAULT_BLOCKED_COMMAND_PATTERNS } from "./security/command-guard.ts";

export type LimitGroup = "Activity & History" | "MCP & Requests" | "Files & Logs";

export interface LimitSpec {
  key: keyof AppLimits;
  label: string;
  group: LimitGroup;
  unit: string;
  defaultValue: number;
  min: number;
  max: number;
  applies: "live" | "restart";
  description: string;
  /** True when lowering this limit immediately deletes older retained history. */
  destructiveOnLower?: boolean;
}

export interface ClampedLimitInfo {
  key: keyof AppLimits;
  requested: number;
  saved: number;
  bound: "min" | "max";
  limit: number;
}

/**
 * Single source of truth for all configurable limits: defaults, Settings min/max bounds,
 * and UI metadata. Safety ceilings (snapshots, 100-session cap, 5s persist gap) stay
 * internal by design.
 *
 * Clamping applies ONLY when edited through Settings (`clampLimitsPatch`), NEVER when
 * loading `config.json` from disk so legacy configs with large values load unchanged.
 */
export const LIMIT_SPECS: readonly LimitSpec[] = [
  // Activity & History
  {
    key: "eventRetentionDays",
    label: "Event retention",
    group: "Activity & History",
    unit: "days",
    defaultValue: 7,
    min: 1,
    max: 90,
    applies: "live",
    description: "Days to keep tool calls, command outputs, and file diffs before automatic cleanup.",
    destructiveOnLower: true,
  },
  {
    key: "eventMaxItemsPerRepo",
    label: "Max items per repo",
    group: "Activity & History",
    unit: "items",
    defaultValue: 500,
    min: 50,
    max: 2000,
    applies: "live",
    description: "Maximum retained items per category (tools, outputs, diffs) for each repository.",
    destructiveOnLower: true,
  },
  {
    key: "eventInitialPageSize",
    label: "Initial page size",
    group: "Activity & History",
    unit: "items",
    defaultValue: 40,
    min: 10,
    max: 200,
    applies: "live",
    description: "Items loaded initially per category (live tool calls load 2x, capped at 200).",
  },
  {
    key: "eventTotalByteBudgetMb",
    label: "Total history budget",
    group: "Activity & History",
    unit: "MB (UTF-8 bytes)",
    defaultValue: 16,
    min: 2,
    max: 128,
    applies: "live",
    description: "Total UTF-8 byte budget across all repositories. Oldest items drop first when full.",
    destructiveOnLower: true,
  },
  {
    key: "eventMaxOutputChars",
    label: "Max output length",
    group: "Activity & History",
    unit: "characters",
    defaultValue: 32_768,
    min: 4_096,
    max: 262_144,
    applies: "live",
    description: "Maximum characters kept per new command output. Existing items are only removed by the byte budget.",
  },
  {
    key: "eventMaxDiffChars",
    label: "Max diff length",
    group: "Activity & History",
    unit: "characters",
    defaultValue: 65_536,
    min: 8_192,
    max: 524_288,
    applies: "live",
    description: "Maximum characters kept per new file diff. Existing items are only removed by the byte budget.",
  },
  // MCP & Requests
  {
    key: "statefulSessionIdleMinutes",
    label: "Stateful session idle timeout",
    group: "MCP & Requests",
    unit: "minutes",
    defaultValue: 30,
    min: 5,
    max: 1_440,
    applies: "live",
    description: "Minutes an idle stateful MCP session stays open before automatic cleanup (stateful mode only).",
  },
  {
    key: "maxJsonBodyBytes",
    label: "Max JSON request body",
    group: "MCP & Requests",
    unit: "bytes",
    defaultValue: 2_097_152,
    min: 65_536,
    max: 104_857_600,
    applies: "live",
    description: "Maximum HTTP JSON body size accepted by MCP and admin endpoints.",
  },
  {
    key: "maxToolArgBytes",
    label: "Max tool arguments size",
    group: "MCP & Requests",
    unit: "bytes",
    defaultValue: 1_048_576,
    min: 16_384,
    max: 52_428_800,
    applies: "live",
    description: "Maximum payload size accepted for MCP tool arguments.",
  },
  {
    key: "maxConcurrentCmdPerRepo",
    label: "Max concurrent commands per repo",
    group: "MCP & Requests",
    unit: "commands",
    defaultValue: 3,
    min: 1,
    max: 32,
    applies: "live",
    description: "Maximum simultaneous shell commands allowed per repository.",
  },
  {
    key: "requestTimeoutMs",
    label: "Request timeout",
    group: "MCP & Requests",
    unit: "ms",
    defaultValue: 60_000,
    min: 1_000,
    max: 3_600_000,
    applies: "live",
    description: "Timeout in milliseconds for standard MCP/HTTP requests.",
  },
  {
    key: "cmdTimeoutMs",
    label: "Command timeout",
    group: "MCP & Requests",
    unit: "ms",
    defaultValue: 120_000,
    min: 1_000,
    max: 3_600_000,
    applies: "live",
    description: "Default timeout in milliseconds for shell commands.",
  },
  // Files & Logs
  {
    key: "maxFileReadBytes",
    label: "Max file read size",
    group: "Files & Logs",
    unit: "bytes",
    defaultValue: 5_242_880,
    min: 4_096,
    max: 268_435_456,
    applies: "live",
    description: "Maximum bytes read per file read operation.",
  },
  {
    key: "maxFileWriteBytes",
    label: "Max file write size",
    group: "Files & Logs",
    unit: "bytes",
    defaultValue: 5_242_880,
    min: 4_096,
    max: 268_435_456,
    applies: "live",
    description: "Maximum bytes written per file write operation.",
  },
  {
    key: "maxCmdOutputBytes",
    label: "Max command output capture",
    group: "Files & Logs",
    unit: "bytes",
    defaultValue: 262_144,
    min: 4_096,
    max: 67_108_864,
    applies: "live",
    description: "Maximum stdout/stderr bytes captured per command execution.",
  },
  {
    key: "maxLogTailBytes",
    label: "Max log tail read",
    group: "Files & Logs",
    unit: "bytes",
    defaultValue: 131_072,
    min: 4_096,
    max: 67_108_864,
    applies: "live",
    description: "Maximum bytes returned when reading raw audit log tails.",
  },
  {
    key: "maxAuditFileBytes",
    label: "Audit log rotation size",
    group: "Files & Logs",
    unit: "bytes",
    defaultValue: 10_485_760,
    min: 65_536,
    max: 536_870_912,
    applies: "live",
    description: "Size in bytes at which audit.jsonl rotates to audit.1.jsonl.",
  },
] as const;

export const LIMIT_SPEC_MAP: Record<keyof AppLimits, LimitSpec> = Object.fromEntries(
  LIMIT_SPECS.map((s) => [s.key, s]),
) as Record<keyof AppLimits, LimitSpec>;

export const DEFAULT_LIMITS: AppLimits = Object.fromEntries(
  LIMIT_SPECS.map((s) => [s.key, s.defaultValue]),
) as unknown as AppLimits;

// Loading config.json only requires positive integers (never clamps legacy values).
const limitsBaseSchema = z.object({
  maxJsonBodyBytes: z.number().int().positive(),
  maxToolArgBytes: z.number().int().positive(),
  maxFileReadBytes: z.number().int().positive(),
  maxFileWriteBytes: z.number().int().positive(),
  maxCmdOutputBytes: z.number().int().positive(),
  maxLogTailBytes: z.number().int().positive(),
  maxAuditFileBytes: z.number().int().positive(),
  maxConcurrentCmdPerRepo: z.number().int().positive(),
  requestTimeoutMs: z.number().int().positive(),
  cmdTimeoutMs: z.number().int().positive(),
  eventRetentionDays: z.number().int().positive(),
  eventMaxItemsPerRepo: z.number().int().positive(),
  eventInitialPageSize: z.number().int().positive(),
  eventTotalByteBudgetMb: z.number().int().positive(),
  eventMaxOutputChars: z.number().int().positive(),
  eventMaxDiffChars: z.number().int().positive(),
  statefulSessionIdleMinutes: z.number().int().positive(),
});

// Settings PATCH accepts any finite integer per key so out-of-range edits can be clamped
// and reported cleanly; NaN / non-integers still fail validation with HTTP 400.
export const limitsPatchSchema = z
  .object({
    maxJsonBodyBytes: z.number().int(),
    maxToolArgBytes: z.number().int(),
    maxFileReadBytes: z.number().int(),
    maxFileWriteBytes: z.number().int(),
    maxCmdOutputBytes: z.number().int(),
    maxLogTailBytes: z.number().int(),
    maxAuditFileBytes: z.number().int(),
    maxConcurrentCmdPerRepo: z.number().int(),
    requestTimeoutMs: z.number().int(),
    cmdTimeoutMs: z.number().int(),
    eventRetentionDays: z.number().int(),
    eventMaxItemsPerRepo: z.number().int(),
    eventInitialPageSize: z.number().int(),
    eventTotalByteBudgetMb: z.number().int(),
    eventMaxOutputChars: z.number().int(),
    eventMaxDiffChars: z.number().int(),
    statefulSessionIdleMinutes: z.number().int(),
  })
  .partial();

export function clampLimitsPatch(
  patch: Partial<Record<keyof AppLimits, number | undefined>>,
): { limits: Partial<AppLimits>; clamped: ClampedLimitInfo[] } {
  const limits: Partial<AppLimits> = {};
  const clamped: ClampedLimitInfo[] = [];
  for (const spec of LIMIT_SPECS) {
    const raw = patch[spec.key];
    if (raw === undefined) continue;
    if (raw < spec.min) {
      limits[spec.key] = spec.min;
      clamped.push({ key: spec.key, requested: raw, saved: spec.min, bound: "min", limit: spec.min });
    } else if (raw > spec.max) {
      limits[spec.key] = spec.max;
      clamped.push({ key: spec.key, requested: raw, saved: spec.max, bound: "max", limit: spec.max });
    } else {
      limits[spec.key] = raw;
    }
  }
  return { limits, clamped };
}

const limitsSchema = z.object({
  maxJsonBodyBytes: limitsBaseSchema.shape.maxJsonBodyBytes.default(DEFAULT_LIMITS.maxJsonBodyBytes),
  maxToolArgBytes: limitsBaseSchema.shape.maxToolArgBytes.default(DEFAULT_LIMITS.maxToolArgBytes),
  maxFileReadBytes: limitsBaseSchema.shape.maxFileReadBytes.default(DEFAULT_LIMITS.maxFileReadBytes),
  maxFileWriteBytes: limitsBaseSchema.shape.maxFileWriteBytes.default(DEFAULT_LIMITS.maxFileWriteBytes),
  maxCmdOutputBytes: limitsBaseSchema.shape.maxCmdOutputBytes.default(DEFAULT_LIMITS.maxCmdOutputBytes),
  maxLogTailBytes: limitsBaseSchema.shape.maxLogTailBytes.default(DEFAULT_LIMITS.maxLogTailBytes),
  maxAuditFileBytes: limitsBaseSchema.shape.maxAuditFileBytes.default(DEFAULT_LIMITS.maxAuditFileBytes),
  maxConcurrentCmdPerRepo: limitsBaseSchema.shape.maxConcurrentCmdPerRepo.default(DEFAULT_LIMITS.maxConcurrentCmdPerRepo),
  requestTimeoutMs: limitsBaseSchema.shape.requestTimeoutMs.default(DEFAULT_LIMITS.requestTimeoutMs),
  cmdTimeoutMs: limitsBaseSchema.shape.cmdTimeoutMs.default(DEFAULT_LIMITS.cmdTimeoutMs),
  eventRetentionDays: limitsBaseSchema.shape.eventRetentionDays.default(DEFAULT_LIMITS.eventRetentionDays),
  eventMaxItemsPerRepo: limitsBaseSchema.shape.eventMaxItemsPerRepo.default(DEFAULT_LIMITS.eventMaxItemsPerRepo),
  eventInitialPageSize: limitsBaseSchema.shape.eventInitialPageSize.default(DEFAULT_LIMITS.eventInitialPageSize),
  eventTotalByteBudgetMb: limitsBaseSchema.shape.eventTotalByteBudgetMb.default(DEFAULT_LIMITS.eventTotalByteBudgetMb),
  eventMaxOutputChars: limitsBaseSchema.shape.eventMaxOutputChars.default(DEFAULT_LIMITS.eventMaxOutputChars),
  eventMaxDiffChars: limitsBaseSchema.shape.eventMaxDiffChars.default(DEFAULT_LIMITS.eventMaxDiffChars),
  statefulSessionIdleMinutes: limitsBaseSchema.shape.statefulSessionIdleMinutes.default(DEFAULT_LIMITS.statefulSessionIdleMinutes),
});

export const DEFAULT_ALLOWED_REDIRECT_HOSTS: string[] = [
  "gemini.google.com",
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
  "claude.ai",
  "claude.com",
  "chatgpt.com",
];

export const appConfigSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  port: z.number().int().min(1).max(65535).default(8788),
  bindHost: z.string().min(1).default("127.0.0.1"),
  publicBaseUrl: z.string().default(""),
  activeRepoId: z.string().default(""),
  tailscaleHttpsPort: z.union([z.literal(443), z.literal(8443), z.literal(10000)]).default(443),
  autoStartTailscaleFunnel: z.boolean().default(false),
  adminLocalOnly: z.boolean().default(true),
  defaultProfile: z.enum(["readonly", "standard", "power"]).default("standard"),
  mcpTransportMode: z.enum(["stateless", "stateful"]).default("stateless"),
  localAuthMode: z.enum(["loopback_open", "require_token"]).default("loopback_open"),
  allowedRedirectHosts: z.array(z.string().min(1)).default([...DEFAULT_ALLOWED_REDIRECT_HOSTS]),
  allowedCorsOrigins: z.array(z.string().min(1)).default([]),
  blockedCommandPatterns: z.array(z.string().min(1)).default([...DEFAULT_BLOCKED_COMMAND_PATTERNS]),
  disabledTools: z.array(z.string().min(1)).default([]),
  allowEditsWithoutBackup: z.boolean().default(false),
  limits: limitsSchema.default(limitsSchema.parse({})),
});

export type AppConfigInput = z.input<typeof appConfigSchema>;

export const DEFAULT_CONFIG: AppConfig = appConfigSchema.parse({});

export function resolveDataDir(env: Record<string, string | undefined> = process.env): string {
  const configured = env.GMCP_DATA_DIR?.trim();
  if (configured) return path.resolve(configured);

  // Compiled single-exe: data lives next to the executable.
  // Dev (`bun run src/index.ts`): data lives under current working directory.
  const execBase = path.basename(process.execPath).toLowerCase();
  const isCompiled = execBase !== "bun" && execBase !== "bun.exe";
  const base = isCompiled ? path.dirname(process.execPath) : process.cwd();
  return path.join(base, "data");
}

function readEnvOverrides(env: Record<string, string | undefined>): Partial<AppConfig> {
  const overrides: Partial<AppConfig> = {};
  const port = env.GMCP_PORT?.trim();
  if (port) {
    const parsed = Number(port);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      throw new Error(`GMCP_PORT must be an integer between 1 and 65535 (got "${port}")`);
    }
    overrides.port = parsed;
  }
  const bindHost = env.GMCP_BIND_HOST?.trim();
  if (bindHost) overrides.bindHost = bindHost;
  const publicBaseUrl = env.GMCP_PUBLIC_BASE_URL?.trim();
  if (publicBaseUrl !== undefined && publicBaseUrl !== "") {
    overrides.publicBaseUrl = publicBaseUrl.replace(/\/+$/, "");
  }
  return overrides;
}

export function parseConfigFile(raw: unknown): AppConfig {
  const base = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return appConfigSchema.parse(base);
}

export function applyEnvOverrides(config: AppConfig, env: Record<string, string | undefined> = process.env): AppConfig {
  return appConfigSchema.parse({ ...config, ...readEnvOverrides(env) });
}

export async function loadConfig(
  dataDir: string,
  env: Record<string, string | undefined> = process.env,
): Promise<{ config: AppConfig; store: JsonStore<AppConfig> }> {
  const configPath = path.join(dataDir, "config.json");
  const exists = await Bun.file(configPath).exists();
  const store = new JsonStore<AppConfig>(configPath, DEFAULT_CONFIG);
  const loaded = await store.load();

  // Normalize/persist defaults using file content only (never env overrides).
  const parsed = parseConfigFile(loaded);
  const existingHosts = new Set(parsed.allowedRedirectHosts.map((h) => h.trim().toLowerCase()));
  const missingDefaults = DEFAULT_ALLOWED_REDIRECT_HOSTS.filter(
    (h) => !existingHosts.has(h.toLowerCase()),
  );
  const fileConfig: AppConfig =
    missingDefaults.length > 0
      ? { ...parsed, allowedRedirectHosts: [...parsed.allowedRedirectHosts, ...missingDefaults] }
      : parsed;
  if (!exists || JSON.stringify(loaded) !== JSON.stringify(fileConfig)) {
    await store.replace(fileConfig);
  }

  // Apply env overrides in memory only.
  const config = applyEnvOverrides(fileConfig, env);
  return { config, store };
}
