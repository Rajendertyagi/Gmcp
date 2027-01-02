import path from "node:path";
import { z } from "zod";
import type { AppConfig, AppLimits } from "./types.ts";
import { DEFAULT_BLOCKED_COMMAND_PATTERNS } from "./security/command-guard.ts";
import { gitPolicySchema } from "./git/types.ts";
import { memoryPolicySchema } from "./store/memory.ts";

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
  /** Absolute minimum accepted (defaults to 1; 0 for keys where 0 disables/skips). */
  hardMin?: number;
  /** Optional absolute maximum accepted (defaults to Number.MAX_SAFE_INTEGER). */
  hardMax?: number;
  applies: "live" | "restart";
  description: string;
  /** True when lowering this limit immediately deletes older retained history. */
  destructiveOnLower?: boolean;
}

export interface LimitWarningInfo {
  key: keyof AppLimits;
  value: number;
  bound: "min" | "max";
  recommended: number;
}

/**
 * Single source of truth for all configurable limits: defaults, recommended min/max bounds,
 * hard safety bounds, and UI metadata.
 *
 * Warn-don't-block: values outside `[spec.min, spec.max]` save unclamped and return structured
 * `warnings[]`. Values failing `< hardMin`, `> hardMax`, `NaN`, or non-integer fail validation
 * with HTTP 400.
 */
export const LIMIT_SPECS: readonly LimitSpec[] = [
  // Activity & History
  {
    key: "eventRetentionDays",
    label: "Event retention",
    group: "Activity & History",
    tier: "common",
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
    tier: "advanced",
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
    tier: "advanced",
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
    tier: "advanced",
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
    tier: "advanced",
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
    tier: "advanced",
    unit: "characters",
    defaultValue: 65_536,
    min: 8_192,
    max: 524_288,
    applies: "live",
    description: "Maximum characters kept per new file diff. Existing items are only removed by the byte budget.",
  },
  {
    key: "maxSnapshotsPerRepo",
    label: "Max snapshots per repo",
    group: "Activity & History",
    tier: "common",
    unit: "snapshots",
    defaultValue: 50,
    min: 5,
    max: 500,
    applies: "live",
    description: "Maximum pre-edit rollback snapshots retained per repository. Oldest unpinned snapshots are pruned when lowered.",
    destructiveOnLower: true,
  },
  {
    key: "maxSnapshotBytes",
    label: "Max snapshot file size",
    group: "Activity & History",
    tier: "advanced",
    unit: "bytes",
    defaultValue: 1_048_576,
    min: 65_536,
    max: 10_485_760,
    applies: "live",
    description: "Maximum raw byte size of a single file captured as a pre-edit rollback snapshot.",
  },
  {
    key: "maxGoalsPerRepo",
    label: "Max goals per repo",
    group: "Activity & History",
    tier: "advanced",
    unit: "goals",
    defaultValue: 500,
    min: 20,
    max: 5_000,
    applies: "live",
    description: "Maximum persistent goals retained per repository.",
  },
  {
    key: "steerMaxNotesPerRepo",
    label: "Max steering notes per repo",
    group: "Activity & History",
    tier: "advanced",
    unit: "notes",
    defaultValue: 50,
    min: 10,
    max: 500,
    applies: "live",
    description: "Maximum total steering notes retained per repository before oldest acknowledged notes are pruned.",
  },
  {
    key: "steerMaxQueuedPerRepo",
    label: "Max queued steering notes",
    group: "Activity & History",
    tier: "advanced",
    unit: "notes",
    defaultValue: 20,
    min: 5,
    max: 200,
    applies: "live",
    description: "Maximum unacknowledged steering notes allowed in queue per repository.",
  },
  {
    key: "steerMaxNoteChars",
    label: "Max steering note length",
    group: "Activity & History",
    tier: "advanced",
    unit: "characters",
    defaultValue: 2_000,
    min: 200,
    max: 16_000,
    applies: "live",
    description: "Maximum character length allowed for a single steering note.",
  },
  {
    key: "uiOverviewActivityLimit",
    label: "Overview activity fetch limit",
    group: "Activity & History",
    tier: "advanced",
    unit: "items",
    defaultValue: 200,
    min: 50,
    max: 1_000,
    applies: "live",
    description: "Default number of recent activity items loaded on the Overview page.",
  },
  {
    key: "uiActivityPageLimit",
    label: "Activity page fetch limit",
    group: "Activity & History",
    tier: "advanced",
    unit: "items",
    defaultValue: 300,
    min: 50,
    max: 2_000,
    applies: "live",
    description: "Default number of activity items loaded on the Activity page.",
  },
  {
    key: "uiGitHistoryPageSize",
    label: "Git history page size",
    group: "Activity & History",
    tier: "advanced",
    unit: "commits",
    defaultValue: 30,
    min: 10,
    max: 200,
    applies: "live",
    description: "Default number of commits fetched per page in the Git History tab.",
  },

  // Processes & Shell
  {
    key: "maxManagedProcsPerRepo",
    label: "Max background processes per repo",
    group: "Processes & Shell",
    tier: "common",
    unit: "processes",
    defaultValue: 8,
    min: 1,
    max: 32,
    applies: "live",
    description: "Maximum concurrent managed background processes allowed per repository.",
  },
  {
    key: "maxManagedProcsTotal",
    label: "Max background processes total",
    group: "Processes & Shell",
    tier: "advanced",
    unit: "processes",
    defaultValue: 24,
    min: 2,
    max: 128,
    applies: "live",
    description: "Maximum concurrent managed background processes across all repositories.",
  },
  {
    key: "runCmdWaitMs",
    label: "Default run_cmd handoff wait",
    group: "Processes & Shell",
    tier: "common",
    unit: "ms",
    defaultValue: 10_000,
    min: 1_000,
    max: 60_000,
    applies: "live",
    description: "Default wait time before a long-running shell command auto-hands off to background tracking.",
  },
  {
    key: "runCmdMaxWaitMs",
    label: "Max run_cmd handoff wait",
    group: "Processes & Shell",
    tier: "advanced",
    unit: "ms",
    defaultValue: 20_000,
    min: 5_000,
    max: 120_000,
    applies: "live",
    description: "Maximum allowed waitMs parameter for shell command auto-handoff.",
  },
  {
    key: "procHeadBytes",
    label: "Managed process head buffer",
    group: "Processes & Shell",
    tier: "advanced",
    unit: "bytes",
    defaultValue: 8_192,
    min: 1_024,
    max: 65_536,
    applies: "live",
    description: "Initial output bytes preserved at the start of a managed process ring buffer.",
  },
  {
    key: "procTailBytes",
    label: "Managed process tail buffer",
    group: "Processes & Shell",
    tier: "advanced",
    unit: "bytes",
    defaultValue: 40_960,
    min: 4_096,
    max: 262_144,
    applies: "live",
    description: "Rolling tail output bytes preserved at the end of a managed process ring buffer.",
  },

  // Git & Approvals
  {
    key: "approvalTimeoutMinSec",
    label: "Min approval timeout",
    group: "Git & Approvals",
    tier: "advanced",
    unit: "seconds",
    defaultValue: 15,
    min: 5,
    max: 120,
    applies: "live",
    description: "Minimum allowed timeout in seconds for interactive Git approval prompts.",
  },
  {
    key: "approvalTimeoutMaxSec",
    label: "Max approval timeout",
    group: "Git & Approvals",
    tier: "advanced",
    unit: "seconds",
    defaultValue: 600,
    min: 60,
    max: 3_600,
    applies: "live",
    description: "Maximum allowed timeout in seconds for interactive Git approval prompts.",
  },
  {
    key: "gitApprovalMaxPending",
    label: "Max pending Git approvals",
    group: "Git & Approvals",
    tier: "advanced",
    unit: "requests",
    defaultValue: 50,
    min: 5,
    max: 500,
    applies: "live",
    description: "Maximum simultaneous pending Git approval requests queued before new ones are rejected.",
  },
  {
    key: "gitApprovalMaxHistory",
    label: "Max Git approval history",
    group: "Git & Approvals",
    tier: "advanced",
    unit: "records",
    defaultValue: 100,
    min: 20,
    max: 1_000,
    applies: "live",
    description: "Maximum resolved Git approval records kept in memory. Excess history is trimmed when lowered.",
    destructiveOnLower: true,
  },
  {
    key: "gitProbeTimeoutMs",
    label: "Git probe timeout",
    group: "Git & Approvals",
    tier: "advanced",
    unit: "ms",
    defaultValue: 4_000,
    min: 1_000,
    max: 30_000,
    applies: "live",
    description: "Timeout in milliseconds for quick Git metadata/branch probes.",
  },
  {
    key: "gitStatusTimeoutMs",
    label: "Git status timeout",
    group: "Git & Approvals",
    tier: "advanced",
    unit: "ms",
    defaultValue: 8_000,
    min: 2_000,
    max: 60_000,
    applies: "live",
    description: "Timeout in milliseconds for Git status and diff-stat queries.",
  },
  {
    key: "gitCommandTimeoutMs",
    label: "Git command timeout",
    group: "Git & Approvals",
    tier: "advanced",
    unit: "ms",
    defaultValue: 15_000,
    min: 5_000,
    max: 120_000,
    applies: "live",
    description: "Default timeout in milliseconds for Git operations (commit, fetch, push, checkout).",
  },
  {
    key: "gitMaxConcurrentProcesses",
    label: "Max concurrent Git processes",
    group: "Git & Approvals",
    tier: "advanced",
    unit: "processes",
    defaultValue: 4,
    min: 1,
    max: 16,
    applies: "live",
    description: "Maximum concurrent child git processes spawned per Git client instance.",
  },
  {
    key: "gitMaxDiffBytes",
    label: "Max Git diff payload",
    group: "Git & Approvals",
    tier: "advanced",
    unit: "bytes",
    defaultValue: 524_288,
    min: 65_536,
    max: 10_485_760,
    applies: "live",
    description: "Maximum byte size of Git diff and inline diff-file payloads returned by admin routes.",
  },

  // MCP & Requests
  {
    key: "statefulSessionIdleMinutes",
    label: "Stateful session idle timeout",
    group: "MCP & Requests",
    tier: "common",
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
    tier: "advanced",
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
    tier: "advanced",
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
    tier: "advanced",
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
    tier: "common",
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
    tier: "common",
    unit: "ms",
    defaultValue: 120_000,
    min: 1_000,
    max: 3_600_000,
    applies: "live",
    description: "Default timeout in milliseconds for shell commands.",
  },
  {
    key: "maxStatefulSessions",
    label: "Max stateful MCP sessions",
    group: "MCP & Requests",
    tier: "advanced",
    unit: "sessions",
    defaultValue: 100,
    min: 10,
    max: 1_000,
    applies: "live",
    description: "Maximum concurrent stateful MCP sessions held in memory.",
  },
  {
    key: "statefulSweepIntervalMs",
    label: "Stateful session sweep interval",
    group: "MCP & Requests",
    tier: "advanced",
    unit: "ms",
    defaultValue: 30_000,
    min: 5_000,
    max: 300_000,
    applies: "restart",
    description: "Interval in milliseconds between idle stateful MCP session cleanup sweeps.",
  },
  {
    key: "sseStallTimeoutMs",
    label: "SSE stall watchdog timeout",
    group: "MCP & Requests",
    tier: "advanced",
    unit: "ms",
    defaultValue: 45_000,
    min: 10_000,
    max: 180_000,
    applies: "live",
    description: "Client-side SSE inactivity threshold before triggering automatic reconnection.",
  },

  // Auth & Security
  {
    key: "oauthAccessTtlHours",
    label: "OAuth access token TTL",
    group: "Auth & Security",
    tier: "advanced",
    unit: "hours",
    defaultValue: 24,
    min: 1,
    max: 168,
    applies: "live",
    description: "Lifetime in hours for newly issued or refreshed OAuth access tokens.",
  },
  {
    key: "oauthRefreshTtlDays",
    label: "OAuth refresh token TTL",
    group: "Auth & Security",
    tier: "advanced",
    unit: "days",
    defaultValue: 90,
    min: 1,
    max: 365,
    applies: "live",
    description: "Lifetime in days for newly issued OAuth refresh tokens.",
  },
  {
    key: "oauthAuthCodeTtlMin",
    label: "OAuth authorization code TTL",
    group: "Auth & Security",
    tier: "advanced",
    unit: "minutes",
    defaultValue: 10,
    min: 1,
    max: 30,
    applies: "live",
    description: "Lifetime in minutes for one-time OAuth authorization codes.",
  },
  {
    key: "pinMaxFailures",
    label: "PIN max failed attempts",
    group: "Auth & Security",
    tier: "common",
    unit: "attempts",
    defaultValue: 5,
    min: 3,
    max: 20,
    applies: "live",
    description: "Failed OAuth approval PIN attempts allowed within the lockout window before rate-limiting.",
  },
  {
    key: "pinWindowSec",
    label: "PIN lockout window",
    group: "Auth & Security",
    tier: "advanced",
    unit: "seconds",
    defaultValue: 300,
    min: 30,
    max: 3_600,
    applies: "live",
    description: "Duration in seconds for counting failed PIN attempts and enforcing temporary lockout.",
  },
  {
    key: "pinMaxTrackedKeys",
    label: "PIN rate-limit max tracked keys",
    group: "Auth & Security",
    tier: "advanced",
    unit: "keys",
    defaultValue: 500,
    min: 50,
    max: 5_000,
    applies: "live",
    description: "Maximum client IP/key buckets tracked simultaneously by the PIN brute-force limiter.",
  },

  // Live Monitor
  {
    key: "monitorProbeTimeoutMs",
    label: "Monitor Git probe timeout",
    group: "Live Monitor",
    tier: "advanced",
    unit: "ms",
    defaultValue: 4_000,
    min: 1_000,
    max: 30_000,
    applies: "live",
    description: "Timeout in milliseconds for per-repository fleet telemetry probes.",
  },
  {
    key: "monitorCacheTtlMs",
    label: "Monitor fleet cache TTL",
    group: "Live Monitor",
    tier: "advanced",
    unit: "ms",
    defaultValue: 10_000,
    min: 2_000,
    max: 120_000,
    applies: "live",
    description: "Milliseconds to cache fleet Git telemetry snapshots between refreshes.",
  },
  {
    key: "monitorMaxConcurrentProbes",
    label: "Monitor max concurrent probes",
    group: "Live Monitor",
    tier: "advanced",
    unit: "probes",
    defaultValue: 4,
    min: 1,
    max: 16,
    applies: "live",
    description: "Maximum simultaneous repository probes executed during fleet telemetry refresh.",
  },
  {
    key: "monitorMaxConcurrentFetches",
    label: "Monitor max concurrent fetches",
    group: "Live Monitor",
    tier: "advanced",
    unit: "fetches",
    defaultValue: 3,
    min: 1,
    max: 16,
    applies: "live",
    description: "Maximum simultaneous git fetch operations executed during Fetch All.",
  },
  {
    key: "monitorPollIntervalMs",
    label: "System health poll interval",
    group: "Live Monitor",
    tier: "common",
    unit: "ms",
    defaultValue: 3_000,
    min: 1_000,
    max: 30_000,
    applies: "live",
    description: "Web UI polling interval in milliseconds for the live system health strip.",
  },

  // Server & Ops
  {
    key: "supervisorMaxCrashRestarts",
    label: "Supervisor max crash restarts",
    group: "Server & Ops",
    tier: "advanced",
    unit: "restarts",
    defaultValue: 3,
    min: 0,
    max: 20,
    hardMin: 0,
    applies: "restart",
    description: "Maximum consecutive worker crash restarts before the supervisor stops (0 disables auto-restart).",
  },
  {
    key: "supervisorRestartDelayMs",
    label: "Supervisor restart delay",
    group: "Server & Ops",
    tier: "advanced",
    unit: "ms",
    defaultValue: 1_000,
    min: 100,
    max: 30_000,
    applies: "restart",
    description: "Delay in milliseconds before the supervisor respawns a crashed worker.",
  },
  {
    key: "supervisorStableUptimeMs",
    label: "Supervisor stable uptime window",
    group: "Server & Ops",
    tier: "advanced",
    unit: "ms",
    defaultValue: 60_000,
    min: 5_000,
    max: 600_000,
    applies: "restart",
    description: "Uptime in milliseconds after which a worker is considered stable and the crash counter resets.",
  },
  {
    key: "supervisorMaxCrashLogBytes",
    label: "Max crash log size",
    group: "Server & Ops",
    tier: "advanced",
    unit: "bytes",
    defaultValue: 1_048_576,
    min: 65_536,
    max: 20_971_520,
    applies: "restart",
    description: "Maximum byte size of crash.log before rotation to crash.log.1.",
  },
  {
    key: "httpIdleTimeoutSec",
    label: "HTTP idle timeout",
    group: "Server & Ops",
    tier: "advanced",
    unit: "seconds",
    defaultValue: 120,
    min: 10,
    max: 255,
    hardMin: 1,
    hardMax: 255,
    applies: "restart",
    description: "Bun HTTP server connection idle timeout in seconds (Bun ceiling: 255s).",
  },
  {
    key: "httpSlowRequestThresholdMs",
    label: "Slow request log threshold",
    group: "Server & Ops",
    tier: "advanced",
    unit: "ms",
    defaultValue: 45_000,
    min: 1_000,
    max: 300_000,
    applies: "live",
    description: "Duration in milliseconds above which an MCP HTTP request is logged as slow.",
  },
  {
    key: "httpGzipMinBytes",
    label: "HTTP gzip minimum size",
    group: "Server & Ops",
    tier: "advanced",
    unit: "bytes",
    defaultValue: 4_096,
    min: 512,
    max: 1_048_576,
    applies: "live",
    description: "Minimum JSON response byte size before applying gzip compression.",
  },

  {
    key: "tunnelIntervalMs",
    label: "Tunnel health check interval",
    group: "Server & Ops",
    tier: "advanced",
    unit: "ms",
    defaultValue: 60_000,
    min: 10_000,
    max: 600_000,
    applies: "restart",
    description: "Interval in milliseconds between healthy public tunnel probes.",
  },
  {
    key: "tunnelProbeTimeoutMs",
    label: "Tunnel probe timeout",
    group: "Server & Ops",
    tier: "advanced",
    unit: "ms",
    defaultValue: 4_000,
    min: 1_000,
    max: 30_000,
    applies: "restart",
    description: "Timeout in milliseconds for each public tunnel health probe.",
  },
  {
    key: "tunnelInitialDelayMs",
    label: "Tunnel initial probe delay",
    group: "Server & Ops",
    tier: "advanced",
    unit: "ms",
    defaultValue: 3_000,
    min: 0,
    max: 30_000,
    hardMin: 0,
    applies: "restart",
    description: "Initial delay in milliseconds after startup before the first tunnel health probe (0 starts immediately).",
  },

  // Files & Logs
  {
    key: "maxFileReadBytes",
    label: "Max file read size",
    group: "Files & Logs",
    tier: "common",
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
    tier: "common",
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
    tier: "advanced",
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
    tier: "advanced",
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
    tier: "advanced",
    unit: "bytes",
    defaultValue: 10_485_760,
    min: 65_536,
    max: 536_870_912,
    applies: "live",
    description: "Logical size threshold in bytes for audit log generation rotation.",
  },
  {
    key: "searchDefaultMaxResults",
    label: "Default search max results",
    group: "Files & Logs",
    tier: "common",
    unit: "matches",
    defaultValue: 200,
    min: 10,
    max: 1_000,
    applies: "live",
    description: "Default number of matches returned per page by search_files when maxResults is omitted.",
  },
  {
    key: "searchAbsoluteMaxResults",
    label: "Absolute search max results",
    group: "Files & Logs",
    tier: "advanced",
    unit: "matches",
    defaultValue: 5_000,
    min: 100,
    max: 50_000,
    applies: "live",
    description: "Hard upper ceiling for the maxResults parameter in search_files.",
  },
  {
    key: "searchMaxStderrBytes",
    label: "Search stderr capture cap",
    group: "Files & Logs",
    tier: "advanced",
    unit: "bytes",
    defaultValue: 16_384,
    min: 2_048,
    max: 262_144,
    applies: "live",
    description: "Maximum ripgrep stderr bytes captured during content search.",
  },
  {
    key: "fsOpCacheMax",
    label: "FS idempotency cache size",
    group: "Files & Logs",
    tier: "advanced",
    unit: "entries",
    defaultValue: 128,
    min: 16,
    max: 1_024,
    applies: "live",
    description: "Maximum operationId entries cached for fs_write_batch idempotency replay.",
  },
  {
    key: "fsOpCacheTtlMs",
    label: "FS idempotency cache TTL",
    group: "Files & Logs",
    tier: "advanced",
    unit: "ms",
    defaultValue: 600_000,
    min: 60_000,
    max: 3_600_000,
    applies: "live",
    description: "Time-to-live in milliseconds for cached fs_write_batch operationId entries.",
  },
  {
    key: "zipMaxEntries",
    label: "Zip max archive entries",
    group: "Files & Logs",
    tier: "advanced",
    unit: "entries",
    defaultValue: 5_000,
    min: 100,
    max: 100_000,
    applies: "live",
    description: "Maximum entries allowed when extracting or listing zip archives.",
  },
  {
    key: "zipMaxUncompressedBytes",
    label: "Zip max uncompressed bytes",
    group: "Files & Logs",
    tier: "advanced",
    unit: "bytes",
    defaultValue: 536_870_912,
    min: 10_485_760,
    max: 4_294_967_296,
    applies: "live",
    description: "Zip-bomb protection ceiling for total uncompressed bytes during archive extraction.",
  },
  {
    key: "zipMaxListBytes",
    label: "Zip max list output bytes",
    group: "Files & Logs",
    tier: "advanced",
    unit: "bytes",
    defaultValue: 2_097_152,
    min: 131_072,
    max: 16_777_216,
    applies: "live",
    description: "Maximum output bytes captured when listing zip archive contents.",
  },
  {
    key: "duplicateMaxDirEntries",
    label: "Duplicate dir max entries",
    group: "Files & Logs",
    tier: "advanced",
    unit: "entries",
    defaultValue: 1_000,
    min: 50,
    max: 20_000,
    applies: "live",
    description: "Maximum entries allowed when duplicating a directory via fs_manage.",
  },
  {
    key: "duplicateMaxDirBytes",
    label: "Duplicate dir max bytes",
    group: "Files & Logs",
    tier: "advanced",
    unit: "bytes",
    defaultValue: 104_857_600,
    min: 1_048_576,
    max: 1_073_741_824,
    applies: "live",
    description: "Maximum total bytes allowed when duplicating a directory via fs_manage.",
  },
  {
    key: "auditDailyCacheTtlMs",
    label: "Audit daily summary cache TTL",
    group: "Files & Logs",
    tier: "advanced",
    unit: "ms",
    defaultValue: 60_000,
    min: 5_000,
    max: 300_000,
    applies: "live",
    description: "Cache duration in milliseconds for 7-day daily audit count summaries.",
  },
  {
    key: "maxEditableFileBytes",
    label: "Max inline-editable file size",
    group: "Files & Logs",
    tier: "common",
    unit: "bytes",
    defaultValue: 524_288,
    min: 65_536,
    max: 5_242_880,
    applies: "live",
    description: "Maximum file size in bytes allowed for inline editing in the Web UI workspace.",
  },

  // Media & Browser
  {
    key: "mediaMaxOfficeOutputBytes",
    label: "Max office extraction bytes",
    group: "Media & Browser",
    tier: "advanced",
    unit: "bytes",
    defaultValue: 20_971_520,
    min: 1_048_576,
    max: 104_857_600,
    applies: "live",
    description: "Maximum extracted text byte ceiling for Office documents (DOCX, XLSX, PPTX).",
  },
  {
    key: "mediaMaxScannedOcrPages",
    label: "Max scanned PDF OCR pages",
    group: "Media & Browser",
    tier: "common",
    unit: "pages",
    defaultValue: 10,
    min: 1,
    max: 100,
    applies: "live",
    description: "Maximum pages processed via Windows OCR fallback for scanned PDFs.",
  },
  {
    key: "mediaMaxInlineImageBytes",
    label: "Max inline image bytes",
    group: "Media & Browser",
    tier: "advanced",
    unit: "bytes",
    defaultValue: 2_097_152,
    min: 262_144,
    max: 20_971_520,
    applies: "live",
    description: "Maximum byte size of inline base64 images returned to MCP clients.",
  },
  {
    key: "winMediaTimeoutMs",
    label: "Windows media/OCR timeout",
    group: "Media & Browser",
    tier: "advanced",
    unit: "ms",
    defaultValue: 15_000,
    min: 3_000,
    max: 120_000,
    applies: "live",
    description: "Timeout in milliseconds for Windows OCR, screenshot, and window-capture commands.",
  },
  {
    key: "winPdfRenderTimeoutMs",
    label: "Windows PDF render timeout",
    group: "Media & Browser",
    tier: "advanced",
    unit: "ms",
    defaultValue: 30_000,
    min: 5_000,
    max: 300_000,
    applies: "live",
    description: "Timeout in milliseconds for rendering scanned PDF pages via Windows WinRT.",
  },
  {
    key: "cdpMaxLogEntries",
    label: "Headless browser max log entries",
    group: "Media & Browser",
    tier: "advanced",
    unit: "entries",
    defaultValue: 100,
    min: 20,
    max: 1_000,
    applies: "live",
    description: "Maximum console and network log entries retained per headless CDP browser session.",
  },
  {
    key: "cdpIdleTimeoutMs",
    label: "Headless browser idle timeout",
    group: "Media & Browser",
    tier: "advanced",
    unit: "ms",
    defaultValue: 180_000,
    min: 15_000,
    max: 900_000,
    applies: "live",
    description: "Idle timeout in milliseconds before an inactive headless CDP browser session closes.",
  },
  {
    key: "cdpCmdTimeoutMs",
    label: "Headless browser command timeout",
    group: "Media & Browser",
    tier: "advanced",
    unit: "ms",
    defaultValue: 15_000,
    min: 2_000,
    max: 120_000,
    applies: "live",
    description: "Default timeout in milliseconds for individual CDP protocol commands.",
  },
] as const;

export const LIMIT_SPEC_MAP: Record<keyof AppLimits, LimitSpec> = Object.fromEntries(
  LIMIT_SPECS.map((s) => [s.key, s]),
) as Record<keyof AppLimits, LimitSpec>;

export const DEFAULT_LIMITS: AppLimits = Object.fromEntries(
  LIMIT_SPECS.map((s) => [s.key, s.defaultValue]),
) as unknown as AppLimits;

function buildLimitNumberSchema(spec: LimitSpec): z.ZodNumber {
  const hardMin = spec.hardMin ?? 1;
  let schema = z.number().int().min(hardMin);
  if (spec.hardMax !== undefined) {
    schema = schema.max(spec.hardMax);
  }
  return schema;
}

// Single source of truth derived directly from LIMIT_SPECS for both load-time and PATCH validation.
const limitsBaseShape = Object.fromEntries(
  LIMIT_SPECS.map((s) => [s.key, buildLimitNumberSchema(s)]),
) as Record<keyof AppLimits, z.ZodNumber>;
export const limitsBaseSchema = z.object(limitsBaseShape);

// Settings PATCH accepts any finite integer within [hardMin, hardMax] per key.
// Values outside [spec.min, spec.max] save unclamped and emit warnings[]; values violating
// hardMin/hardMax, NaN, or non-integer fail validation with HTTP 400.
export const limitsPatchSchema = limitsBaseSchema.partial();

export class LimitValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LimitValidationError";
  }
}

const PAIRED_LIMIT_BOUNDS: ReadonlyArray<readonly [keyof AppLimits, keyof AppLimits]> = [
  ["approvalTimeoutMinSec", "approvalTimeoutMaxSec"],
  ["runCmdWaitMs", "runCmdMaxWaitMs"],
  ["searchDefaultMaxResults", "searchAbsoluteMaxResults"],
];

export function validateLimitsPatch(
  patch: Partial<Record<keyof AppLimits, number | undefined>>,
  currentLimits?: Partial<AppLimits>,
): { limits: Partial<AppLimits>; warnings: LimitWarningInfo[] } {
  const limits: Partial<AppLimits> = {};
  const warnings: LimitWarningInfo[] = [];
  for (const spec of LIMIT_SPECS) {
    const raw = patch[spec.key];
    if (raw === undefined) continue;
    const hardMin = spec.hardMin ?? 1;
    if (
      typeof raw !== "number" ||
      !Number.isSafeInteger(raw) ||
      raw < hardMin ||
      (spec.hardMax !== undefined && raw > spec.hardMax)
    ) {
      const boundDesc =
        spec.hardMax !== undefined
          ? `a safe integer between ${hardMin} and ${spec.hardMax}`
          : `a safe integer >= ${hardMin}`;
      throw new LimitValidationError(`Invalid limit "${spec.key}": expected ${boundDesc}, received ${String(raw)}`);
    }
    limits[spec.key] = raw;
    if (raw < spec.min) {
      warnings.push({ key: spec.key, value: raw, bound: "min", recommended: spec.min });
    } else if (raw > spec.max) {
      warnings.push({ key: spec.key, value: raw, bound: "max", recommended: spec.max });
    }
  }
  for (const [lowerKey, upperKey] of PAIRED_LIMIT_BOUNDS) {
    if (limits[lowerKey] !== undefined || limits[upperKey] !== undefined) {
      const effectiveLower = limits[lowerKey] ?? currentLimits?.[lowerKey] ?? DEFAULT_LIMITS[lowerKey];
      const effectiveUpper = limits[upperKey] ?? currentLimits?.[upperKey] ?? DEFAULT_LIMITS[upperKey];
      if (effectiveLower > effectiveUpper) {
        throw new LimitValidationError(
          `Invalid limits: "${lowerKey}" (${effectiveLower}) cannot exceed "${upperKey}" (${effectiveUpper})`,
        );
      }
    }
  }
  return { limits, warnings };
}

const limitsSchemaShape = Object.fromEntries(
  LIMIT_SPECS.map((s) => [s.key, buildLimitNumberSchema(s).default(s.defaultValue)]),
) as Record<keyof AppLimits, z.ZodDefault<z.ZodNumber>>;
const limitsSchema = z.object(limitsSchemaShape);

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
  gitPolicy: gitPolicySchema.default(() => gitPolicySchema.parse({})),
  memory: memoryPolicySchema.default(() => memoryPolicySchema.parse({})),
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

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        out[key] = canonicalizeValue(v);
      }
    }
    return out;
  }
  return value;
}

function sha256Prefix16(input: unknown): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(JSON.stringify(canonicalizeValue(input)));
  return hasher.digest("hex").slice(0, 16);
}

/**
 * Deterministic content-addressed revision covering BOTH persisted config
 * (including redacted fields like `blockedCommandPatterns`) AND active
 * env-overridden effective config. Survives restarts, restores, and resets
 * without counter collisions or SQLite schema migrations.
 */
export function computeConfigRevision(persisted: AppConfig, effective: AppConfig): string {
  return sha256Prefix16({ persisted, effective });
}

export function computeGlobalGitPolicyRevision(
  policy: AppConfig["gitPolicy"],
  bounds: { minSec: number; maxSec: number },
): string {
  return sha256Prefix16({ policy, bounds });
}

export function computeRepoGitPolicyRevision(
  override: { [K in keyof AppConfig["gitPolicy"]]?: AppConfig["gitPolicy"][K] | undefined } | null | undefined,
  effectivePolicy: AppConfig["gitPolicy"],
  bounds: { minSec: number; maxSec: number },
): string {
  return sha256Prefix16({ override: override ?? null, effectivePolicy, bounds });
}

export class ConfigConflictError extends Error {
  readonly code = "CONFIG_CONFLICT";
  readonly currentRevision: string;

  constructor(currentRevision: string, message = "Configuration was modified by another request. Reload latest settings before saving.") {
    super(message);
    this.name = "ConfigConflictError";
    this.currentRevision = currentRevision;
  }
}

export class GitPolicyValidationError extends Error {
  readonly code = "GIT_POLICY_VALIDATION";

  constructor(message: string) {
    super(message);
    this.name = "GitPolicyValidationError";
  }
}

export class PolicyConflictError extends Error {
  readonly code = "POLICY_CONFLICT";
  readonly currentRevision: string;

  constructor(currentRevision: string, message = "Git policy was modified by another request. Reload latest policy before saving.") {
    super(message);
    this.name = "PolicyConflictError";
    this.currentRevision = currentRevision;
  }
}

export interface AppConfigStore {
  get(): AppConfig;
  getRevision?(): string;
  onChanged?(listener: (revision: string) => void): () => void;
  update(updater: (current: AppConfig) => AppConfig): Promise<AppConfig>;
}
