import { api } from "./client";

export type HealthTier = "normal" | "warning" | "critical";
export type FleetAgentStatus = "waiting_approval" | "running" | "idle";

export interface SystemTelemetrySnapshot {
  ts: string;
  health: HealthTier;
  cpuTier: HealthTier;
  ramTier: HealthTier;
  host: {
    hostname: string;
    platform: string;
    arch: string;
    cpuCount: number;
    cpuPct: number | null;
    ramTotalBytes: number;
    ramUsedBytes: number;
    ramFreeBytes: number;
    ramPct: number;
    uptimeSec: number;
  };
  server: {
    uptimeSec: number;
    rssBytes: number;
    heapUsedBytes: number;
    heapTotalBytes: number;
  };
  counts: {
    activeCalls: number;
    runningProcesses: number;
    pendingApprovals: number;
    totalRepos: number;
    enabledRepos: number;
  };
}

export interface FleetGitSnapshot {
  isGit: boolean;
  branch: string | null;
  oid: string | null;
  tracking: string | null;
  ahead: number;
  behind: number;
  isClean: boolean;
  dirtyCount: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  conflictedCount: number;
  insertions: number;
  deletions: number;
  stuck: {
    inMerge: boolean;
    inRebase: boolean;
    inCherryPick: boolean;
    detachedHead: boolean;
  };
}

export interface FleetRepoSnapshot {
  id: string;
  name: string;
  path: string;
  enabled: boolean;
  available: boolean;
  profile: string;
  pausedWrites: boolean;
  agentStatus: FleetAgentStatus;
  activeCalls: number;
  activeTool: string | null;
  pendingApprovals: number;
  runningProcesses: number;
  git: FleetGitSnapshot;
  stale: boolean;
  probedAt: string | null;
  probeError?: string;
}

export interface FleetSummary {
  totalRepos: number;
  enabledRepos: number;
  dirtyRepos: number;
  activeCalls: number;
  pendingApprovals: number;
  runningProcesses: number;
}

export interface FleetResponse {
  ok: boolean;
  items: FleetRepoSnapshot[];
  summary: FleetSummary;
  probedAt: string;
}

export interface FetchAllRepoResult {
  repoId: string;
  name: string;
  ok: boolean;
  summary: string;
  error?: string;
}

export interface FetchAllResponse {
  ok: boolean;
  results: FetchAllRepoResult[];
  succeeded: number;
  failed: number;
}

export function fetchMonitorTelemetry(): Promise<{ ok: boolean; telemetry: SystemTelemetrySnapshot }> {
  return api<{ ok: boolean; telemetry: SystemTelemetrySnapshot }>("/api/admin/monitor/telemetry");
}

export function fetchMonitorFleet(refresh = false): Promise<FleetResponse> {
  return api<FleetResponse>(`/api/admin/monitor/fleet${refresh ? "?refresh=1" : ""}`);
}

export function triggerMonitorFetchAll(): Promise<FetchAllResponse> {
  return api<FetchAllResponse>("/api/admin/monitor/fetch-all", { method: "POST" });
}
