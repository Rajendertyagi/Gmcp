import type { AppConfig } from "../types.ts";
import type { AppConfigStore } from "../config.ts";
import type { MaintenanceController } from "../store/backup.ts";
import type { SqliteThemeStore } from "../store/sqlite/theme.ts";
import type { RepoRegistryStore } from "../repos/registry.ts";
import type { TokenStore } from "../auth/tokens.ts";
import type { OAuthStore } from "../auth/oauth.ts";
import type { AuditLog } from "../security/audit.ts";
import type { RepoEventBus } from "../mcp/events.ts";
import type { SnapshotStore } from "../store/snapshots.ts";
import type { GoalsStore } from "../store/goals.ts";
import type { SteerStore } from "../store/steer.ts";
import type { SqliteMemoryStore } from "../store/sqlite/memory.ts";
import type { TunnelOperationCoordinator } from "../tunnel/coordinator.ts";
import type { TunnelWatchdog } from "../tunnel/watchdog.ts";
import type { TailscaleFunnelController } from "../tunnel/tailscale.ts";
import type { GitService } from "../git/service.ts";
import type { GitApprovalQueue } from "../git/approvals.ts";
import type { MonitorTelemetryService } from "../monitor/telemetry.ts";

export type BunServer = {
  timeout(req: Request, seconds: number): void;
};

export interface AdminV2Deps {
  config: AppConfig;
  configStore?: AppConfigStore;
  repos: RepoRegistryStore;
  tokens: TokenStore;
  oauth?: OAuthStore;
  audit: AuditLog;
  events: RepoEventBus;
  snapshots: SnapshotStore;
  goals?: GoalsStore;
  steer?: SteerStore;
  memory?: SqliteMemoryStore;
  theme?: SqliteThemeStore;
  maintenance?: MaintenanceController;
  watchdog?: TunnelWatchdog;
  tailscale?: TailscaleFunnelController;
  tunnelCoordinator?: TunnelOperationCoordinator;
  getListeningPort?: () => number;
  getFallbackAdminToken?: () => string | null;
  onConfigReloaded?: () => Promise<void>;
  version: string;
  serverName: string;
  instanceId: string;
  dataDir: string;
  getPublicBaseUrl: () => string;
  shutdownSignal?: AbortSignal;
  requestShutdown?: (reason: string, exitCode?: number) => void;
  jobObjectAttached?: boolean;
  gitService?: GitService;
  gitApprovals?: GitApprovalQueue;
  monitorService?: MonitorTelemetryService;
}

export interface AdminV2Context {
  readonly deps: AdminV2Deps;
  readonly guard: (req: Request) => Promise<Response | null>;
  readonly guardWithRecoveryFallback: (req: Request) => Promise<Response | null>;
}

export type RouteHandler = (req: Request, server: BunServer) => Response | Promise<Response>;
export type RouteMethodMap = Partial<Record<"GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS", RouteHandler>>;
export type RouteMap = Record<string, RouteHandler | RouteMethodMap>;

export function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

export function param(req: Request, key: string): string | undefined {
  const anyReq = req as Request & { params?: Record<string, string> };
  const val = anyReq.params?.[key];
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

/**
 * Merges domain route maps and throws immediately at startup if any two modules
 * register the same route path, preventing silent overwrites.
 */
export function mergeRouteMaps(...maps: RouteMap[]): RouteMap {
  const merged: RouteMap = {};
  for (const map of maps) {
    for (const [routePath, entry] of Object.entries(map)) {
      if (Object.prototype.hasOwnProperty.call(merged, routePath)) {
        throw new Error(`Duplicate admin route registration: ${routePath}`);
      }
      merged[routePath] = entry;
    }
  }
  return merged;
}
