import type { GitPolicyConfig, GitPolicyOverride } from "./git/types.ts";
import type { MemoryPolicyConfig } from "./store/memory.ts";

export type McpTransportMode = "stateless" | "stateful";

export type LocalAuthMode = "loopback_open" | "require_token";

export type RepoProfile = "readonly" | "standard" | "power";
export type DefaultProfile = RepoProfile;

export interface AppLimits {
  maxJsonBodyBytes: number;
  maxToolArgBytes: number;
  maxFileReadBytes: number;
  maxFileWriteBytes: number;
  maxCmdOutputBytes: number;
  maxLogTailBytes: number;
  maxAuditFileBytes: number;
  maxConcurrentCmdPerRepo: number;
  requestTimeoutMs: number;
  cmdTimeoutMs: number;
  eventRetentionDays: number;
  eventMaxItemsPerRepo: number;
  eventInitialPageSize: number;
  eventTotalByteBudgetMb: number;
  eventMaxOutputChars: number;
  eventMaxDiffChars: number;
  statefulSessionIdleMinutes: number;
}

export type TailscaleHttpsPort = 443 | 8443 | 10000;

export interface AppConfig {
  schemaVersion: 1;
  port: number;
  bindHost: string;
  publicBaseUrl: string;
  activeRepoId: string;
  tailscaleHttpsPort: TailscaleHttpsPort;
  autoStartTailscaleFunnel: boolean;
  adminLocalOnly: boolean;
  defaultProfile: DefaultProfile;
  mcpTransportMode: McpTransportMode;
  localAuthMode: LocalAuthMode;
  allowedRedirectHosts: string[];
  allowedCorsOrigins: string[];
  blockedCommandPatterns: string[];
  disabledTools: string[];
  allowEditsWithoutBackup: boolean;
  limits: AppLimits;
  gitPolicy: GitPolicyConfig;
  memory: MemoryPolicyConfig;
}

export interface HealthResponse {
  ok: true;
  name: "gmcp";
  version: string;
  instanceId: string;
}
export interface RepoEntry {
  id: string;
  name: string;
  path: string;
  enabled: boolean;
  profile: RepoProfile;
  allowWrite: boolean;
  allowShell: boolean;
  pausedWrites?: boolean | undefined;
  gitPolicyOverride?: GitPolicyOverride | undefined;
}

export interface RepoRegistry {
  schemaVersion: 1;
  repos: RepoEntry[];
}

export interface RepoContext {
  repoId: string;
  root: string;
  profile: RepoProfile;
  readOnly: boolean;
  allowWrite: boolean;
  allowShell: boolean;
  pausedWrites?: boolean;
  repoName?: string;
  gitPolicyOverride?: GitPolicyOverride;
  memoryGeneration?: string;
}
