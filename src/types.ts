import type { GitPolicyConfig, GitPolicyOverride } from "./git/types.ts";
import type { MemoryPolicyConfig } from "./store/memory.ts";

export type McpTransportMode = "stateless" | "stateful";

export type LocalAuthMode = "loopback_open" | "require_token";

export type RepoProfile = "readonly" | "standard" | "power";
export type DefaultProfile = RepoProfile;

export interface AppLimits {
  // Activity & History
  eventRetentionDays: number;
  eventMaxItemsPerRepo: number;
  eventInitialPageSize: number;
  eventTotalByteBudgetMb: number;
  eventMaxOutputChars: number;
  eventMaxDiffChars: number;
  maxSnapshotsPerRepo: number;
  maxSnapshotBytes: number;
  maxGoalsPerRepo: number;
  steerMaxNotesPerRepo: number;
  steerMaxQueuedPerRepo: number;
  steerMaxNoteChars: number;
  uiOverviewActivityLimit: number;
  uiActivityPageLimit: number;
  uiGitHistoryPageSize: number;
  // Processes & Shell
  maxManagedProcsPerRepo: number;
  maxManagedProcsTotal: number;
  runCmdWaitMs: number;
  runCmdMaxWaitMs: number;
  procHeadBytes: number;
  procTailBytes: number;
  // Git & Approvals
  approvalTimeoutMinSec: number;
  approvalTimeoutMaxSec: number;
  gitApprovalMaxPending: number;
  gitApprovalMaxHistory: number;
  gitProbeTimeoutMs: number;
  gitStatusTimeoutMs: number;
  gitCommandTimeoutMs: number;
  gitMaxConcurrentProcesses: number;
  gitMaxDiffBytes: number;
  // MCP & Requests
  statefulSessionIdleMinutes: number;
  maxJsonBodyBytes: number;
  maxToolArgBytes: number;
  maxConcurrentCmdPerRepo: number;
  requestTimeoutMs: number;
  cmdTimeoutMs: number;
  maxStatefulSessions: number;
  statefulSweepIntervalMs: number;
  sseStallTimeoutMs: number;
  // Auth & Security
  oauthAccessTtlHours: number;
  oauthRefreshTtlDays: number;
  oauthAuthCodeTtlMin: number;
  pinMaxFailures: number;
  pinWindowSec: number;
  pinMaxTrackedKeys: number;
  // Live Monitor
  monitorProbeTimeoutMs: number;
  monitorCacheTtlMs: number;
  monitorMaxConcurrentProbes: number;
  monitorMaxConcurrentFetches: number;
  monitorPollIntervalMs: number;
  // Server & Ops
  supervisorMaxCrashRestarts: number;
  supervisorRestartDelayMs: number;
  supervisorStableUptimeMs: number;
  supervisorMaxCrashLogBytes: number;
  httpIdleTimeoutSec: number;
  httpSlowRequestThresholdMs: number;
  httpGzipMinBytes: number;
  tunnelMaxHealAttempts: number;
  tunnelIntervalMs: number;
  tunnelProbeTimeoutMs: number;
  tunnelInitialDelayMs: number;
  // Files & Logs
  maxFileReadBytes: number;
  maxFileWriteBytes: number;
  maxCmdOutputBytes: number;
  maxLogTailBytes: number;
  maxAuditFileBytes: number;
  searchDefaultMaxResults: number;
  searchAbsoluteMaxResults: number;
  searchMaxStderrBytes: number;
  fsOpCacheMax: number;
  fsOpCacheTtlMs: number;
  zipMaxEntries: number;
  zipMaxUncompressedBytes: number;
  zipMaxListBytes: number;
  duplicateMaxDirEntries: number;
  duplicateMaxDirBytes: number;
  auditDailyCacheTtlMs: number;
  maxEditableFileBytes: number;
  // Media & Browser
  mediaMaxOfficeOutputBytes: number;
  mediaMaxScannedOcrPages: number;
  mediaMaxInlineImageBytes: number;
  winMediaTimeoutMs: number;
  winPdfRenderTimeoutMs: number;
  cdpMaxLogEntries: number;
  cdpIdleTimeoutMs: number;
  cdpCmdTimeoutMs: number;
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
