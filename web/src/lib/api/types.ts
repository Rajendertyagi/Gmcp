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

export type LimitGroup =
  | "Activity & History"
  | "Processes & Shell"
  | "Git & Approvals"
  | "MCP & Requests"
  | "Auth & Security"
  | "Live Monitor"
  | "Server & Ops"
  | "Files & Logs"
  | "Media & Browser";
export type LimitTier = "common" | "advanced";

export interface LimitSpec {
  key: keyof AppLimits;
  label: string;
  group: LimitGroup;
  tier: LimitTier;
  unit: string;
  defaultValue: number;
  min: number;
  max: number;
  hardMin?: number;
  hardMax?: number;
  applies: "live" | "restart";
  description: string;
  destructiveOnLower?: boolean;
}

export interface LimitWarningInfo {
  key: keyof AppLimits;
  value: number;
  bound: "min" | "max";
  recommended: number;
}

export interface PrunedCounts {
  tools: number;
  outputs: number;
  diffs: number;
}

export interface DailyAuditCount {
  date: string;
  ok: number;
  fail: number;
}

export interface AuditCoverage {
  earliestTs: string | null;
  coverageDays: number;
  hasFullCoverage: boolean;
}

export interface MemoryPolicyConfig {
  enabled: boolean;
  allowSharedGlobal: boolean;
  maxActivePerScope: number;
  maxTotalVersions: number;
  maxTotalBytes: number;
  defaultMaxChars: number;
}

export interface AppConfig {
  schemaVersion: 1;
  port: number;
  bindHost: string;
  publicBaseUrl: string;
  activeRepoId: string;
  tailscaleHttpsPort: 443 | 8443 | 10000;
  autoStartTailscaleFunnel: boolean;
  adminLocalOnly: boolean;
  defaultProfile: "readonly" | "standard" | "power";
  mcpTransportMode: "stateless" | "stateful";
  localAuthMode: "loopback_open" | "require_token";
  allowEditsWithoutBackup?: boolean;
  allowedRedirectHosts: string[];
  allowedCorsOrigins: string[];
  limits: AppLimits;
  memory?: MemoryPolicyConfig;
}

export interface RepoRuntime {
  id: string;
  name: string;
  path: string;
  enabled: boolean;
  profile: "readonly" | "standard" | "power";
  allowWrite: boolean;
  allowShell: boolean;
  pausedWrites?: boolean;
  available: boolean;
  reason?: string;
  mcpUrl: string | null;
  mcpRoUrl: string | null;
}

export interface AdminState {
  ok: boolean;
  name: string;
  version: string;
  instanceId: string;
  dataDir: string;
  auditPath: string;
  mcpTransportMode: "stateless" | "stateful";
  configRevision?: string;
  config: AppConfig;
  limitSpecs?: LimitSpec[];
  repos: RepoRuntime[];
}

export interface ActiveCall {
  id: string;
  repoId: string;
  tool: string;
  summary: string;
  startedAt: number;
  pid?: number;
}

export interface ToolEvent {
  id: string;
  requestId: string;
  repoId: string;
  tool: string;
  summary: string;
  ok: boolean;
  durationMs: number;
  ts: string;
  error?: string;
}

export interface OutputEvent {
  id: string;
  requestId: string;
  repoId: string;
  command: string;
  cwd: string;
  exitCode: number | null;
  timedOut: boolean;
  overflow: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
  ts: string;
}

export interface DiffEvent {
  id: string;
  requestId: string;
  repoId: string;
  path: string;
  action: "edit" | "write";
  diff: string;
  snapshotId?: string;
  bytes: number;
  ts: string;
}

export interface OutputEventSummary {
  id: string;
  requestId: string;
  repoId: string;
  command: string;
  cwd: string;
  exitCode: number | null;
  timedOut: boolean;
  overflow: boolean;
  durationMs: number;
  ts: string;
  stdoutBytes: number;
  stderrBytes: number;
  hasOutput: boolean;
}

export interface DiffEventSummary {
  id: string;
  requestId: string;
  repoId: string;
  path: string;
  action: "edit" | "write";
  snapshotId?: string;
  bytes: number;
  diffBytes: number;
  ts: string;
}

export interface PanelState {
  repoId: string;
  mode: "file" | "url";
  path?: string;
  url?: string;
  title: string;
  note?: string;
  updatedAt: string;
}

export interface EventHistoryMeta {
  retentionDays: number;
  maxItemsPerRepo: number;
  initialPageSize: number;
  totalByteBudgetMb: number;
  totalBytes: number;
  evictedBySize: boolean;
  totals: {
    tools: number;
    outputs: number;
    diffs: number;
  };
  hasMore: {
    tools: boolean;
    outputs: boolean;
    diffs: boolean;
  };
}

export interface EventPageCursor {
  beforeTs: string;
  beforeId: string;
}

export interface EventPageResult<T> {
  items: T[];
  hasMore: boolean;
  nextCursor: EventPageCursor | null;
  total: number;
}

export interface RepoEventsSnapshot {
  active: ActiveCall[];
  tools: ToolEvent[];
  outputs: OutputEventSummary[];
  diffs: DiffEventSummary[];
  panel?: PanelState | null;
  meta?: EventHistoryMeta;
}

export interface GlobalEventsSnapshot {
  active: ActiveCall[];
  tools: ToolEvent[];
  outputs: OutputEventSummary[];
  diffs: DiffEventSummary[];
  meta?: EventHistoryMeta;
  configRevision?: string;
}

export interface AuditItem {
  ts: string;
  requestId: string;
  event: string;
  repoId?: string;
  tool?: string;
  summary?: string;
  ok: boolean;
  durationMs?: number;
  error?: string;
}

export interface ActivityQueryResponse {
  ok: boolean;
  items: AuditItem[];
  appliedLimit?: number;
  hasMore?: boolean;
  truncatedByBytes?: boolean;
  oversizedSkippedCount?: number;
  searchIncomplete?: boolean;
  scanTruncated?: boolean;
}

export interface WatchdogStatus {
  state: "idle" | "healthy" | "degraded" | "offline";
  consecutiveFailures: number;
  zombieFunnelSuspected: boolean;
  healAttempts: number;
  maxHealAttempts: number | null;
  recovering?: boolean;
  nextRetryAt?: string;
  nextRetryDelayMs?: number;
  healthySinceAt?: string;
  stableResetRemainingMs?: number;
  lastCheckAt?: string;
  lastOkAt?: string;
  lastError?: string;
  lastHealAttemptAt?: string;
  lastHealResult?: string;
}

export interface TunnelHealth {
  configured: boolean;
  ok: boolean;
  url?: string;
  statusCode?: number;
  matchedInstance?: boolean;
  reason?: string;
  latencyMs?: number;
  oauthDiscovery?: { ok: boolean; statusCode?: number; detail: string };
  watchdog?: WatchdogStatus;
}

export interface TailscaleStatus {
  installed: boolean;
  binPath?: string;
  backendState: string;
  ready: boolean;
  detail: string;
  running: boolean;
  httpsPort: 443 | 8443 | 10000;
  publicUrl?: string;
  approvalUrl?: string;
  operatorCommand?: string;
  dnsAdminUrl?: string;
  errorCode?: string;
  error?: string;
}

export interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "error";
  detail: string;
}

export interface FileEntry {
  name: string;
  path: string;
  type: "directory" | "file" | "other" | "drive";
  size?: number;
  mtimeMs?: number;
}

export interface OAuthClientSummary {
  clientId: string;
  redirectUris: string[];
  createdAt: number;
  authorizedAt?: number;
  clientName?: string;
  tokenEndpointAuthMethod?: string;
}

export interface TokenSummary {
  id: string;
  kind: "access" | "refresh";
  clientId: string | null;
  repoId: string | null;
  readOnly: boolean;
  resource: string | null;
  expiresAt: number;
}

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolCatalogItem {
  name: string;
  title?: string;
  description: string;
  group: string;
  enabled?: boolean;
  availableOnRo: boolean;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
  enabledRepos: Array<{ id: string; name: string }>;
}

export interface RepoToolSummary {
  id: string;
  name: string;
  enabled: boolean;
  profile: string;
  allowWrite: boolean;
  allowShell: boolean;
  pausedWrites: boolean;
  activeCount: number;
  roCount: number;
  totalCount: number;
  enabledTools: string[];
  roTools: string[];
}

export interface GlobalToolsResponse {
  ok: boolean;
  totalCount: number;
  disabledTools?: string[];
  tools: McpToolCatalogItem[];
  repos: RepoToolSummary[];
}

export interface RepoToolItem {
  name: string;
  title?: string;
  description: string;
  group: string;
  enabled: boolean;
  availableOnRo: boolean;
  reason?: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface GoalItem {
  id: string;
  repoId: string;
  title: string;
  note: string;
  status: "open" | "completed";
  revision: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export type SteerStatus = "pending" | "shown" | "acked";

export interface SteerNote {
  id: string;
  repoId: string;
  text: string;
  status: SteerStatus;
  createdAt: string;
  lastShownAt?: string;
  shownCount: number;
  lastShownVia?: string;
  ackedAt?: string;
}

export interface RepoToolsResponse {
  ok: boolean;
  repoId: string;
  repoName: string;
  profile: string;
  allowWrite: boolean;
  allowShell: boolean;
  pausedWrites: boolean;
  totalCount: number;
  activeCount: number;
  roCount: number;
  tools: RepoToolItem[];
}

export interface StorageBackupItem {
  generationId: string;
  createdAtIso: string;
  reason: "daily" | "manual" | "pre-migration" | "pre-restore";
  dbBytes: number;
  schemaVersion: number;
  verified: boolean;
}

export interface StorageMaintenanceTelemetry {
  state: "idle" | "backup_running" | "maintenance_draining" | "restoring" | "recovery";
  activeDbOps: number;
  sseStreamCount: number;
  lastDailyBackupMs: number;
  lastVacuumDurationMs: number | null;
  hasUnresolvedJournals: boolean;
  dbOpen: boolean;
}

export interface StorageStatusResponse {
  ok: boolean;
  backend: "sqlite";
  dbPath: string;
  schemaVersion: number;
  dbBytes: number;
  walBytes: number;
  maintenance: StorageMaintenanceTelemetry;
  journals: {
    migrationJournalPresent: boolean;
    restoreJournalPresent: boolean;
    restoreJournalState: string | null;
    resetJournalPresent: boolean;
    resetJournalState: string | null;
  };
  backups: StorageBackupItem[];
  backupsError?: string;
}
