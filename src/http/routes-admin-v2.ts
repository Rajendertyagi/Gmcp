import { guardAdminRequest } from "./routes-admin.ts";
import { createAdminGitRoutes } from "./routes-git.ts";
import { createAdminMonitorRoutes } from "./routes-monitor.ts";
import { mergeRouteMaps, type AdminV2Context, type AdminV2Deps, type RouteMap } from "./admin-v2-shared.ts";
import { createAdminEventsRoutes } from "./routes-admin-events.ts";
import { createAdminFilesRoutes } from "./routes-admin-files.ts";
import { createAdminToolsRoutes } from "./routes-admin-tools.ts";
import { createAdminRepoRoutes } from "./routes-admin-repo.ts";
import { createAdminTunnelRoutes } from "./routes-admin-tunnel.ts";
import { createAdminStorageRoutes } from "./routes-admin-storage.ts";
import { createAdminSystemRoutes } from "./routes-admin-system.ts";
import { createAdminConfigRoutes } from "./routes-admin-config.ts";
import { createAdminMemoryRoutes } from "./routes-admin-memory.ts";

export type { AdminV2Deps } from "./admin-v2-shared.ts";

export function createAdminV2Routes(deps: AdminV2Deps): RouteMap {
  const guard = (req: Request) => guardAdminRequest(req, () => deps.tokens);
  const guardWithRecoveryFallback = (req: Request) =>
    guardAdminRequest(req, () => deps.tokens, {
      fallbackAdminToken: deps.getFallbackAdminToken,
    });

  const ctx: AdminV2Context = {
    deps,
    guard,
    guardWithRecoveryFallback,
  };

  const gitDeps: Parameters<typeof createAdminGitRoutes>[0] = {
    get repos() {
      return deps.repos;
    },
    get config() {
      return deps.config;
    },
    get audit() {
      return deps.audit;
    },
    get events() {
      return deps.events;
    },
    ...(deps.shutdownSignal ? { shutdownSignal: deps.shutdownSignal } : {}),
    ...(deps.gitService ? { gitService: deps.gitService } : {}),
    ...(deps.gitApprovals ? { gitApprovals: deps.gitApprovals } : {}),
    guard,
  };
  if (deps.configStore !== undefined) {
    Object.defineProperty(gitDeps, "configStore", {
      enumerable: true,
      configurable: true,
      get: () => deps.configStore,
    });
  }

  const gitRoutes = createAdminGitRoutes(gitDeps) as RouteMap;

  const monitorRoutes = createAdminMonitorRoutes({
    get repos() {
      return deps.repos;
    },
    get events() {
      return deps.events;
    },
    get audit() {
      return deps.audit;
    },
    ...(deps.gitService ? { gitService: deps.gitService } : {}),
    ...(deps.gitApprovals ? { gitApprovals: deps.gitApprovals } : {}),
    ...(deps.monitorService ? { monitorService: deps.monitorService } : {}),
    guard,
  }) as RouteMap;

  return mergeRouteMaps(
    createAdminEventsRoutes(ctx),
    createAdminConfigRoutes(ctx),
    createAdminStorageRoutes(ctx),
    createAdminToolsRoutes(ctx),
    createAdminFilesRoutes(ctx),
    gitRoutes,
    monitorRoutes,
    createAdminRepoRoutes(ctx),
    createAdminMemoryRoutes(ctx),
    createAdminTunnelRoutes(ctx),
    createAdminSystemRoutes(ctx),
  );
}
