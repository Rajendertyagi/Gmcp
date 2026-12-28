import path from "node:path";
import { z } from "zod";
import type { AppConfig } from "./types.ts";
import { JsonStore } from "./store/json-store.ts";
import { DEFAULT_BLOCKED_COMMAND_PATTERNS } from "./security/command-guard.ts";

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
});

export const limitsPatchSchema = limitsBaseSchema.partial();

const limitsSchema = z.object({
  maxJsonBodyBytes: limitsBaseSchema.shape.maxJsonBodyBytes.default(2_097_152),
  maxToolArgBytes: limitsBaseSchema.shape.maxToolArgBytes.default(1_048_576),
  maxFileReadBytes: limitsBaseSchema.shape.maxFileReadBytes.default(5_242_880),
  maxFileWriteBytes: limitsBaseSchema.shape.maxFileWriteBytes.default(5_242_880),
  maxCmdOutputBytes: limitsBaseSchema.shape.maxCmdOutputBytes.default(262_144),
  maxLogTailBytes: limitsBaseSchema.shape.maxLogTailBytes.default(131_072),
  maxAuditFileBytes: limitsBaseSchema.shape.maxAuditFileBytes.default(10_485_760),
  maxConcurrentCmdPerRepo: limitsBaseSchema.shape.maxConcurrentCmdPerRepo.default(3),
  requestTimeoutMs: limitsBaseSchema.shape.requestTimeoutMs.default(60_000),
  cmdTimeoutMs: limitsBaseSchema.shape.cmdTimeoutMs.default(120_000),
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
