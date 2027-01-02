import { resolveDataDir } from "./config.ts";
import { handleHealth } from "./http/routes-health.ts";
import { createAdminRoutes, guardAdminPageRequest } from "./http/routes-admin.ts";
import { createAdminV2Routes } from "./http/routes-admin-v2.ts";
import { createMcpRoutes } from "./http/routes-mcp.ts";
import { createOAuthRoutes } from "./http/routes-oauth.ts";
import { closeAllSessions, updateStatefulSweepInterval } from "./mcp/transport.ts";
import { killActiveCommands } from "./mcp/tools/cmd.ts";
import { closeWebDebugSession } from "./util/cdp-client.ts";
import { serveBrandIconPng, serveBrandIconSvg } from "./util/brand-icon.ts";
import { logCrashCause } from "./ops/supervisor.ts";
import { TunnelOperationCoordinator } from "./tunnel/coordinator.ts";
import {
  isTailscaleOrigin,
  TailscaleFunnelController,
  type TailscaleFunnelControllerOptions,
} from "./tunnel/tailscale.ts";
import { TunnelWatchdog, type TunnelWatchdogOptions } from "./tunnel/watchdog.ts";
import { GitService } from "./git/service.ts";
import { GitApprovalQueue } from "./git/approvals.ts";
import { MonitorTelemetryService } from "./monitor/telemetry.ts";
import {
  BackupRestoreError,
  inspectStartupJournals,
  MaintenanceController,
  recoverPendingMaintenanceJournals,
} from "./store/backup.ts";
import {
  DEFAULT_BOOTSTRAP_CONFIG,
  saveBootstrapConfig,
} from "./store/bootstrap-config.ts";
import {
  acquireDataDirLock,
  DataDirLockError,
  GmcpDatabase,
  inspectDataDirArtifacts,
  type DataDirLock,
} from "./store/database.ts";
import { migrateLegacyDataDir } from "./store/migrate-legacy.ts";
import { startRecoveryServer, type RecoveryServerHandle } from "./store/recovery-server.ts";
import { GmcpRuntime } from "./store/runtime.ts";
import adminHtml from "../web/dist/index.html" with { type: "text" };

export const VERSION = "0.1.0";
export const SERVER_NAME = "gmcp";
export const HTTP_IDLE_TIMEOUT_SEC = 120;

export interface StartGmcpServerOptions {
  dataDir?: string;
  env?: Record<string, string | undefined>;
  /** Explicit owner approval for legacy JSON -> SQLite migration. */
  approveMigration?: boolean;
  /** Disable opening browser on single-instance detection (used by tests). */
  disableBrowserOpen?: boolean;
  /** Disable process signal handlers (used by in-process integration tests). */
  registerSignalHandlers?: boolean;
  /** Disable background daily backup timer and tunnel watchdog (used by tests). */
  disableBackgroundServices?: boolean;
  /** Optional port override (including 0 for ephemeral test port). */
  portOverride?: number;
  /** Optional timeout (ms) for SQLite drain/close during stop() (defaults to 3000ms). */
  shutdownDrainTimeoutMs?: number;
  /** Whether the Windows supervisor attached this worker to a KILL_ON_JOB_CLOSE Job Object. */
  jobObjectAttached?: boolean;
  /** Optional Tailscale controller hooks (used by integration tests). */
  tailscaleOptions?: TailscaleFunnelControllerOptions;
  /** Optional TunnelWatchdog overrides (used by integration tests). */
  watchdogOptions?: Partial<
    Pick<
      TunnelWatchdogOptions,
      | "intervalMs"
      | "initialDelayMs"
      | "probeTimeoutMs"
      | "probeFn"
      | "now"
      | "random"
      | "backoffScheduleMs"
      | "jitterRatio"
      | "postRestartVerifyDelayMs"
      | "stableHealthResetMs"
      | "scheduleFn"
      | "clearScheduleFn"
    >
  >;
  /** Optional logger callback. */
  logger?: (message: string) => void;
  /** Optional exit callback for recovery/shutdown paths. */
  onExit?: (exitCode: number) => void;
}

export interface GmcpServerHandle {
  mode: "normal" | "recovery";
  dataDir: string;
  instanceId: string;
  url: string;
  port: number;
  maintenance: MaintenanceController;
  runtime?: GmcpRuntime;
  recovery?: RecoveryServerHandle;
  watchdog?: TunnelWatchdog;
  tailscale?: TailscaleFunnelController;
  stop: (reason?: string) => Promise<void>;
}

async function checkAlreadyRunning(bindHost: string, port: number): Promise<boolean> {
  const probeHost = bindHost === "0.0.0.0" || bindHost === "::" ? "127.0.0.1" : bindHost;
  const host = probeHost.includes(":") && !probeHost.startsWith("[") ? `[${probeHost}]` : probeHost;
  try {
    const res = await fetch(`http://${host}:${port}/health`, {
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { ok?: boolean; name?: string };
    return data.ok === true && data.name === SERVER_NAME;
  } catch {
    return false;
  }
}

function openBrowser(url: string): void {
  if (process.platform !== "win32") return;
  try {
    const proc = Bun.spawn(["cmd", "/c", "start", "", url], {
      stdout: "ignore",
      stderr: "ignore",
      stdin: "ignore",
      windowsHide: true,
    });
    proc.unref();
  } catch {
    // ignore
  }
}

function withMaintenanceGate<TArgs extends unknown[]>(
  maintenance: MaintenanceController,
  handler: (...args: TArgs) => Promise<Response> | Response,
): (...args: TArgs) => Promise<Response> {
  return async (...args: TArgs): Promise<Response> => {
    try {
      return await maintenance.runDbOperation(() => handler(...args));
    } catch (err) {
      if (err instanceof BackupRestoreError && err.code === "MAINTENANCE_ACTIVE") {
        return Response.json(
          { ok: false, code: "MAINTENANCE_ACTIVE", error: "Server is undergoing storage maintenance. Retry shortly." },
          { status: 503, headers: { "Retry-After": "5" } },
        );
      }
      throw err;
    }
  };
}

type RouteHandler = (req: Request, server: Bun.Server<undefined>) => Promise<Response> | Response;
type RouteMapEntry = RouteHandler | Partial<Record<"GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS", RouteHandler>>;

function gateRouteMap(
  maintenance: MaintenanceController,
  routes: Record<string, RouteMapEntry>,
  excludePaths: ReadonlySet<string> = new Set(),
): Record<string, RouteMapEntry> {
  const out: Record<string, RouteMapEntry> = {};
  for (const [routePath, entry] of Object.entries(routes)) {
    if (excludePaths.has(routePath)) {
      out[routePath] = entry;
      continue;
    }
    if (typeof entry === "function") {
      out[routePath] = withMaintenanceGate(maintenance, entry);
      continue;
    }
    const wrappedObj: Partial<Record<"GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS", RouteHandler>> = {};
    for (const [method, fn] of Object.entries(entry)) {
      if (!fn) continue;
      wrappedObj[method as keyof typeof wrappedObj] =
        method === "OPTIONS" ? fn : withMaintenanceGate(maintenance, fn);
    }
    out[routePath] = wrappedObj;
  }
  return out;
}

const UNGATED_ADMIN_PATHS = new Set<string>([
  // Config updates manage their own SQLite runDbOperation + bootstrap saveBootstrapConfig ordering
  // so bootstrap config saves never hold activeDbOps while acquiring maintenanceMutex (prevents AB-BA deadlock).
  "/api/admin/config",
  // Maintenance endpoints acquire the maintenance mutex directly (must never self-deadlock on activeDbOps).
  "/api/admin/storage/status",
  "/api/admin/storage/backups/create",
  "/api/admin/storage/restore",
  "/api/admin/storage/reset",
  "/api/admin/storage/vacuum",
  // Passive SSE streams register via maintenance.registerSseStream() so they close immediately on drain.
  "/api/admin/events",
  "/api/admin/repos/:repoId/events",
  // Shutdown / restart endpoints must remain reachable during drain.
  "/api/admin/server/restart",
  "/api/admin/server/stop",
]);

function formatErrorCode(err: unknown): { code: string; message: string } {
  if (err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string") {
    return {
      code: (err as { code: string }).code,
      message: err instanceof Error ? err.message : String(err),
    };
  }
  return {
    code: "STARTUP_STORAGE_ERROR",
    message: err instanceof Error ? err.message : String(err),
  };
}

function normalizeOrigin(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

export async function startGmcpServer(options: StartGmcpServerOptions = {}): Promise<GmcpServerHandle | null> {
  const env = options.env ?? process.env;
  const logger = options.logger ?? ((msg: string) => console.log(msg));
  const dataDir = options.dataDir ?? resolveDataDir(env);
  const approveMigration = Boolean(options.approveMigration || env.GMCP_APPROVE_MIGRATION === "1");
  const instanceId = Bun.randomUUIDv7();

  // 1. Acquire exclusive data-directory ownership BEFORE any persistent mutation.
  let lock: DataDirLock;
  try {
    lock = acquireDataDirLock(dataDir);
  } catch (err) {
    if (err instanceof DataDirLockError && !options.disableBrowserOpen) {
      const envPort = env.GMCP_PORT ? Number(env.GMCP_PORT) : DEFAULT_BOOTSTRAP_CONFIG.port;
      const envHost = env.GMCP_BIND_HOST?.trim() || DEFAULT_BOOTSTRAP_CONFIG.bindHost;
      if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535 && (await checkAlreadyRunning(envHost, envPort))) {
        const probeHost = envHost === "0.0.0.0" || envHost === "::" ? "127.0.0.1" : envHost;
        const host = probeHost.includes(":") && !probeHost.startsWith("[") ? `[${probeHost}]` : probeHost;
        const adminUrl = `http://${host}:${envPort}/admin`;
        logger(`[gmcp] already running at ${adminUrl} — opening admin UI`);
        openBrowser(adminUrl);
        return null;
      }
    }
    throw err;
  }

  const runtime = new GmcpRuntime({ dataDir, env });
  const getPublicBaseUrl = () => runtime.config.publicBaseUrl;
  const shutdownAbort = new AbortController();
  const tunnelCoordinator = new TunnelOperationCoordinator(shutdownAbort.signal);
  let tailscale: TailscaleFunnelController | null = null;

  const maintenance = new MaintenanceController({
    dataDir,
    lock,
    stopTunnel: async () => {
      tunnelCoordinator.begin("maintenance");
      await tailscale?.stop({ skipStatus: true, preserveManagedIntent: true });
    },
    invalidateSessions: async () => {
      await closeAllSessions();
    },
    onDatabaseReopened: async (db) => {
      await runtime.rebuildStores(db);
      if (tailscale) {
        if (runtime.config.autoStartTailscaleFunnel) {
          const url = runtime.config.publicBaseUrl.trim();
          tailscale.setManagedIntent(true, isTailscaleOrigin(url) ? url : null);
        } else {
          tailscale.setManagedIntent(false, null);
        }
      }
    },
  });
  runtime.attachMaintenance(maintenance);

  const enterRecoveryMode = (failureCode: string, reason: string): GmcpServerHandle => {
    logger(`[gmcp] entering Safe Recovery Mode (${failureCode}): ${reason}`);
    const recovery = startRecoveryServer({
      dataDir,
      controller: maintenance,
      failureCode,
      reason,
      ...(options.portOverride !== undefined ? { port: options.portOverride } : {}),
      env,
      logger,
      ...(options.onExit ? { onExit: options.onExit } : {}),
    });

    let stopped = false;
    const onRecoveryIpc = (message: unknown) => {
      if (!message || typeof message !== "object") return;
      const msg = message as { type?: unknown };
      if (msg.type === "gmcp:shutdown") {
        void stop().finally(() => (options.onExit ?? ((c) => process.exit(c)))(0));
      }
    };
    const stop = async (): Promise<void> => {
      if (stopped) return;
      stopped = true;
      process.off("message", onRecoveryIpc);
      await recovery.stop(true);
      const drainResult = await maintenance.drainAndClose();
      if (drainResult.drained && drainResult.dbClosed && maintenance.getActiveDbOps() === 0 && !maintenance.isMaintenanceBusy()) {
        if (lock.held) lock.release();
      } else {
        console.warn(
          `[gmcp] skipping lock release on recovery shutdown because DB drain/close did not complete cleanly (drained=${drainResult.drained}, dbClosed=${drainResult.dbClosed}, activeDbOps=${maintenance.getActiveDbOps()}, maintenanceBusy=${maintenance.isMaintenanceBusy()}).`,
        );
      }
    };

    if (options.registerSignalHandlers) {
      process.on("SIGINT", () => {
        void stop().finally(() => (options.onExit ?? ((c) => process.exit(c)))(0));
      });
      process.on("SIGTERM", () => {
        void stop().finally(() => (options.onExit ?? ((c) => process.exit(c)))(0));
      });
      if (env.GMCP_SUPERVISED === "1") {
        process.on("message", onRecoveryIpc);
        try {
          process.send?.({ type: "gmcp:ready", mode: "recovery", port: recovery.port });
        } catch {
          // ignore
        }
      }
    }

    return {
      mode: "recovery",
      dataDir,
      instanceId,
      url: recovery.url,
      port: recovery.port,
      maintenance,
      recovery,
      stop,
    };
  };

  // 2. Resolve startup maintenance journals (reset > restore > migration) before normal init.
  try {
    const journalStatus = await inspectStartupJournals(dataDir);
    if (journalStatus.precedenceAction === "recover_reset" || journalStatus.precedenceAction === "recover_restore") {
      await recoverPendingMaintenanceJournals({ dataDir, lock });
    } else if (journalStatus.precedenceAction === "recover_migration") {
      if (!approveMigration) {
        return enterRecoveryMode(
          "LEGACY_MIGRATION_PENDING",
          "An interrupted legacy migration journal exists. Re-run with --migrate-legacy (or GMCP_APPROVE_MIGRATION=1) to complete migration, or restore from a backup.",
        );
      }
      await migrateLegacyDataDir({ dataDir, quiesceConfirmed: true, existingLock: lock });
    }
  } catch (err) {
    const { code, message } = formatErrorCode(err);
    return enterRecoveryMode(code, message);
  }

  // 3. Resolve installation state: fresh install vs legacy migration vs existing SQLite DB.
  try {
    const artifacts = inspectDataDirArtifacts(dataDir);
    if (artifacts.isFreshInstall) {
      const freshDb = GmcpDatabase.open({ dataDir, mode: "create_fresh", lock });
      freshDb.close();
      await saveBootstrapConfig(dataDir, DEFAULT_BOOTSTRAP_CONFIG);
    } else if (!artifacts.hasSqliteDb && artifacts.hasLegacyStores) {
      if (!approveMigration) {
        return enterRecoveryMode(
          "LEGACY_MIGRATION_APPROVAL_REQUIRED",
          "Legacy JSON data files detected without gmcp.sqlite. Explicit owner approval is required before migrating production data: restart with --migrate-legacy or set GMCP_APPROVE_MIGRATION=1.",
        );
      }
      await migrateLegacyDataDir({ dataDir, quiesceConfirmed: true, existingLock: lock });
    } else if (!artifacts.hasSqliteDb) {
      return enterRecoveryMode(
        "MISSING_DATABASE",
        `Existing GMcp data directory is missing gmcp.sqlite (found: ${artifacts.foundArtifacts.join(", ")}). Refusing to silently recreate an empty database.`,
      );
    }
  } catch (err) {
    const { code, message } = formatErrorCode(err);
    return enterRecoveryMode(code, message);
  }

  // 4. Open the single authoritative SQLite database and initialize all runtime stores
  //    BEFORE exposing normal routes or starting background/tunnel services.
  try {
    await maintenance.openExistingDatabase();
  } catch (err) {
    const { code, message } = formatErrorCode(err);
    return enterRecoveryMode(code, message);
  }

  const listenPort = options.portOverride !== undefined ? options.portOverride : runtime.config.port;
  let boundPort = listenPort;

  const tailscaleController = new TailscaleFunnelController({
    defaultHttpsPort: runtime.config.tailscaleHttpsPort,
    ...options.tailscaleOptions,
  });
  tailscale = tailscaleController;

  const gitService = new GitService(() => runtime.config.limits);
  const gitApprovals = new GitApprovalQueue({
    maxPending: runtime.config.limits.gitApprovalMaxPending,
    maxHistory: runtime.config.limits.gitApprovalMaxHistory,
    timeoutMinSec: runtime.config.limits.approvalTimeoutMinSec,
    timeoutMaxSec: runtime.config.limits.approvalTimeoutMaxSec,
  });
  const monitorService = new MonitorTelemetryService({
    get repos() { return runtime.stores.repos; },
    get events() { return runtime.stores.events; },
    gitService,
    gitApprovals,
    probeTimeoutMs: runtime.config.limits.monitorProbeTimeoutMs,
    cacheTtlMs: runtime.config.limits.monitorCacheTtlMs,
    maxConcurrentProbes: runtime.config.limits.monitorMaxConcurrentProbes,
    maxConcurrentFetches: runtime.config.limits.monitorMaxConcurrentFetches,
  });

  const persistManagedTunnelConfig = async (
    op: { isCurrent(): boolean },
    publicUrl: string,
    httpsPort: 443 | 8443 | 10000,
    expectedManagedOrigin?: string,
  ): Promise<"applied" | "deferred" | "cancelled"> => {
    let applied = false;
    try {
      const saved = await runtime.configStore.update((c) => {
        const originOk =
          !expectedManagedOrigin ||
          !c.publicBaseUrl.trim() ||
          normalizeOrigin(c.publicBaseUrl) === expectedManagedOrigin;
        const stillValid =
          op.isCurrent() &&
          maintenance.getState() === "idle" &&
          tailscaleController.isManagedIntentActive() &&
          originOk;
        if (!stillValid) return c;
        applied = true;
        if (
          publicUrl === c.publicBaseUrl &&
          c.tailscaleHttpsPort === httpsPort &&
          c.autoStartTailscaleFunnel === true
        ) {
          return c;
        }
        return {
          ...c,
          publicBaseUrl: publicUrl,
          tailscaleHttpsPort: httpsPort,
          autoStartTailscaleFunnel: true,
        };
      });
      if (applied) {
        runtime.config.publicBaseUrl = saved.publicBaseUrl;
        runtime.config.tailscaleHttpsPort = saved.tailscaleHttpsPort;
        runtime.config.autoStartTailscaleFunnel = saved.autoStartTailscaleFunnel;
        tailscaleController.setPendingUrlPersist(false);
        return "applied";
      }
      if (op.isCurrent() && maintenance.getState() !== "idle" && tailscaleController.isManagedIntentActive()) {
        tailscaleController.setPendingUrlPersist(true);
        return "deferred";
      }
      tailscaleController.setPendingUrlPersist(false);
      return "cancelled";
    } catch (err) {
      if (err instanceof BackupRestoreError && err.code === "MAINTENANCE_ACTIVE") {
        tailscaleController.setPendingUrlPersist(true);
        return "deferred";
      }
      console.warn(
        `[gmcp] failed to persist managed Tailscale settings (${err instanceof Error ? err.message : String(err)}); will retry on next recovery cycle`,
      );
      tailscaleController.setPendingUrlPersist(true);
      return "deferred";
    }
  };

  const watchdog = new TunnelWatchdog({
    port: listenPort,
    instanceId,
    getPublicBaseUrl,
    intervalMs: runtime.config.limits.tunnelIntervalMs,
    probeTimeoutMs: runtime.config.limits.tunnelProbeTimeoutMs,
    initialDelayMs: runtime.config.limits.tunnelInitialDelayMs,
    ...options.watchdogOptions,
    allowAutoHeal: true,
    isManagedTailscaleActive: () => tailscaleController.isManagedIntentActive(),
    getManagedTailscaleUrl: () => tailscaleController.getManagedUrl(),
    hasPendingManagedTunnelPersist: () => tailscaleController.isPendingUrlPersist(),
    restartManagedTailscaleFn: async (ctx) => {
      if (ctx.signal.aborted || shutdownAbort.signal.aborted) {
        return { ok: false, cancelled: true, error: "cancelled" };
      }
      if (maintenance.getState() !== "idle") {
        return { ok: false, cancelled: true, deferred: true, error: "deferred during maintenance" };
      }
      if (tunnelCoordinator.isStartInFlight()) {
        return { ok: false, cancelled: true, deferred: true, error: "deferred while tunnel start is in flight" };
      }
      const op = tunnelCoordinator.begin("watchdog_recover", ctx.signal);
      try {
        const targetHttpsPort = tailscaleController.getDesiredHttpsPort();
        const runningUrl = tailscaleController.isRunning() ? tailscaleController.getPublicUrl() : null;
        const configOutOfSync =
          Boolean(runningUrl) &&
          (normalizeOrigin(runtime.config.publicBaseUrl) !== normalizeOrigin(runningUrl!) ||
            runtime.config.tailscaleHttpsPort !== targetHttpsPort ||
            !runtime.config.autoStartTailscaleFunnel);
        if (
          runningUrl &&
          configOutOfSync &&
          (!ctx.expectedManagedOrigin || normalizeOrigin(runningUrl) === ctx.expectedManagedOrigin)
        ) {
          const persisted = await persistManagedTunnelConfig(op, runningUrl, targetHttpsPort, ctx.expectedManagedOrigin);
          if (persisted === "applied") return { ok: true };
          if (persisted === "deferred") {
            return { ok: false, cancelled: true, deferred: true, error: "deferred pending tunnel URL persistence" };
          }
          return { ok: false, cancelled: true, error: "cancelled" };
        }

        const res = await tailscaleController.start(boundPort, targetHttpsPort, {
          signal: op.signal,
          expectedManagedOrigin: ctx.expectedManagedOrigin,
          requireManagedIntent: true,
          operationId: op.id,
        });
        if (res.code === "cancelled" || !op.isCurrent()) {
          if (res.ok) {
            await tailscaleController.stop({
              skipStatus: true,
              onlyIfOperationId: op.id,
              preserveManagedIntent: true,
            });
          }
          return { ok: false, cancelled: true, error: res.error ?? "cancelled" };
        }
        if (res.ok && res.publicUrl) {
          const persisted = await persistManagedTunnelConfig(op, res.publicUrl, res.httpsPort, ctx.expectedManagedOrigin);
          if (persisted === "cancelled") {
            await tailscaleController.stop({
              skipStatus: true,
              onlyIfOperationId: op.id,
              preserveManagedIntent: true,
            });
            return { ok: false, cancelled: true, error: "cancelled" };
          }
          if (persisted === "deferred") {
            return { ok: false, cancelled: true, deferred: true, error: "deferred pending tunnel URL persistence" };
          }
          return { ok: true };
        }
        return { ok: false, ...(res.error ? { error: res.error } : {}) };
      } finally {
        op.finish();
      }
    },
  });
  maintenance.attachWatchdog(watchdog);

  let triggerShutdown: (reason: string, exitCode?: number) => void = () => {};

  const applyLiveLimitsSync = (next: typeof runtime.config): void => {
    gitApprovals.updateLimits({
      maxPending: next.limits.gitApprovalMaxPending,
      maxHistory: next.limits.gitApprovalMaxHistory,
      timeoutMinSec: next.limits.approvalTimeoutMinSec,
      timeoutMaxSec: next.limits.approvalTimeoutMaxSec,
    });
    monitorService.updateLimits({
      probeTimeoutMs: next.limits.monitorProbeTimeoutMs,
      cacheTtlMs: next.limits.monitorCacheTtlMs,
      maxConcurrentProbes: next.limits.monitorMaxConcurrentProbes,
      maxConcurrentFetches: next.limits.monitorMaxConcurrentFetches,
    });
    watchdog.updateLimits({
      intervalMs: next.limits.tunnelIntervalMs,
      probeTimeoutMs: next.limits.tunnelProbeTimeoutMs,
      initialDelayMs: next.limits.tunnelInitialDelayMs,
    });
    updateStatefulSweepInterval(next.limits.statefulSweepIntervalMs);
  };

  const pruneSnapshotsForLimits = async (next: typeof runtime.config, prev?: typeof runtime.config): Promise<void> => {
    if (!prev || next.limits.maxSnapshotsPerRepo < prev.limits.maxSnapshotsPerRepo) {
      await maintenance.runDbOperation(() => runtime.stores.snapshots.pruneAllRepos());
    }
  };

  const applyLiveLimits = async (next: typeof runtime.config, prev?: typeof runtime.config): Promise<void> => {
    applyLiveLimitsSync(next);
    await pruneSnapshotsForLimits(next, prev);
  };

  // Broadcast SSE config invalidation on EVERY committed configStore.update (config, gitPolicy, tool toggle, tunnel).
  runtime.configStore.onChanged((configRevision) => {
    if (runtime.isReady) {
      runtime.stores.events.notifyConfigChanged({ scope: "global", configRevision });
    }
  });

  // Live-getter route dependencies: EVERY handler reads runtime.stores.* dynamically so
  // database restores and factory resets NEVER leave stale store references anywhere.
  const oauthRoutes = gateRouteMap(
    maintenance,
    createOAuthRoutes({
      get oauth() { return runtime.stores.oauth; },
      get tokens() { return runtime.stores.tokens; },
      get repos() { return runtime.stores.repos; },
      dataDir,
      getPublicBaseUrl,
      getAllowedRedirectHosts: () => runtime.config.allowedRedirectHosts,
      getLimits: () => runtime.config.limits,
      get maxBodyBytes() { return runtime.config.limits.maxJsonBodyBytes; },
    }) as Record<string, RouteMapEntry>,
  );

  const mcpRoutes = createMcpRoutes({
    config: runtime.config,
    get registry() { return runtime.stores.repos; },
    get tokens() { return runtime.stores.tokens; },
    version: VERSION,
    serverName: SERVER_NAME,
    getPublicBaseUrl,
    get audit() { return runtime.stores.audit; },
    get events() { return runtime.stores.events; },
    get snapshots() { return runtime.stores.snapshots; },
    get goals() { return runtime.stores.goals; },
    get steer() { return runtime.stores.steer; },
    get memory() { return runtime.stores.memory; },
    gitService,
    gitApprovals,
    maintenance,
  });

  const adminRoutes = gateRouteMap(
    maintenance,
    createAdminRoutes({
      config: runtime.config,
      configStore: runtime.configStore,
      get oauth() { return runtime.stores.oauth; },
      get tokens() { return runtime.stores.tokens; },
      get repos() { return runtime.stores.repos; },
      get audit() { return runtime.stores.audit; },
      get events() { return runtime.stores.events; },
      gitApprovals,
      maintenance,
      watchdog,
      tailscale: tailscaleController,
      tunnelCoordinator,
      version: VERSION,
      instanceId,
      dataDir,
      getPublicBaseUrl,
      onConfigUpdatedSync: (saved) => applyLiveLimitsSync(saved),
      onConfigPrune: (saved, prev) => pruneSnapshotsForLimits(saved, prev),
    }) as Record<string, RouteMapEntry>,
    UNGATED_ADMIN_PATHS,
  );

  const adminV2Routes = gateRouteMap(
    maintenance,
    createAdminV2Routes({
      config: runtime.config,
      configStore: runtime.configStore,
      get repos() { return runtime.stores.repos; },
      get tokens() { return runtime.stores.tokens; },
      get oauth() { return runtime.stores.oauth; },
      get audit() { return runtime.stores.audit; },
      get events() { return runtime.stores.events; },
      get snapshots() { return runtime.stores.snapshots; },
      get goals() { return runtime.stores.goals; },
      get steer() { return runtime.stores.steer; },
      get memory() { return runtime.stores.memory; },
      get theme() { return runtime.stores.theme; },
      maintenance,
      watchdog,
      tailscale: tailscaleController,
      tunnelCoordinator,
      getListeningPort: () => boundPort,
      getFallbackAdminToken: () => runtime.getCachedAdminToken(),
      onConfigReloaded: async () => {
        if (runtime.isReady) {
          await maintenance.runDbOperation(() => runtime.reloadConfigFromStorage());
          await applyLiveLimits(runtime.config);
          runtime.stores.events.notifyConfigChanged({
            scope: "global",
            configRevision: runtime.configStore.getRevision(),
          });
        }
      },
      version: VERSION,
      serverName: SERVER_NAME,
      instanceId,
      dataDir,
      getPublicBaseUrl,
      shutdownSignal: shutdownAbort.signal,
      requestShutdown: (reason, exitCode = 0) => triggerShutdown(reason, exitCode),
      ...(options.jobObjectAttached !== undefined ? { jobObjectAttached: options.jobObjectAttached } : {}),
      gitService,
      gitApprovals,
      monitorService,
    }) as Record<string, RouteMapEntry>,
    UNGATED_ADMIN_PATHS,
  );

  const serveAdminPage = async (req: Request): Promise<Response> => {
    const denied = guardAdminPageRequest(req);
    if (denied) return denied;
    try {
      const adminToken = await maintenance.runDbOperation(() => runtime.stores.tokens.getAdminToken());
      const safeToken = Bun.escapeHTML(adminToken);
      const page = adminHtml.replace(
        "<!--GMCP_ADMIN_BOOTSTRAP-->",
        `<meta name="gmcp-admin-token" content="${safeToken}">`,
      );
      return new Response(page, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-frame-options": "DENY",
        },
      });
    } catch (err) {
      if (err instanceof BackupRestoreError && err.code === "MAINTENANCE_ACTIVE") {
        return new Response("Server is undergoing storage maintenance. Reload in a moment.", {
          status: 503,
          headers: { "Retry-After": "5", "content-type": "text/plain; charset=utf-8" },
        });
      }
      throw err;
    }
  };

  const server = Bun.serve({
    hostname: runtime.config.bindHost,
    port: listenPort,
    idleTimeout: Math.min(255, Math.max(1, runtime.config.limits.httpIdleTimeoutSec ?? HTTP_IDLE_TIMEOUT_SEC)),
    routes: {
      "/health": () => handleHealth({ version: VERSION, instanceId }),
      "/icon.svg": serveBrandIconSvg,
      "/icon.png": serveBrandIconPng,
      "/favicon.ico": serveBrandIconPng,
      "/admin": serveAdminPage,
      "/admin/*": serveAdminPage,
      ...(oauthRoutes as Record<string, never>),
      ...(mcpRoutes as unknown as Record<string, never>),
      ...(adminRoutes as Record<string, never>),
      ...(adminV2Routes as Record<string, never>),
    },
    fetch() {
      return Response.json({ ok: false, error: "Not found" }, { status: 404 });
    },
    error(error) {
      console.error("[gmcp] request error", error);
      return Response.json({ ok: false, error: "Internal server error" }, { status: 500 });
    },
  });

  boundPort = server.port ?? listenPort;
  const serverUrl = `http://${runtime.config.bindHost}:${boundPort}`;
  logger(`[gmcp] listening on ${serverUrl}/ (instanceId=${instanceId}, dataDir=${dataDir}, storage=sqlite)`);

  // 5. Start background services ONLY AFTER HTTP server & all SQLite stores are live.
  if (!options.disableBackgroundServices) {
    watchdog.start();
    maintenance.startDailyBackupScheduler();

    if (runtime.config.autoStartTailscaleFunnel) {
      const bootOp = tunnelCoordinator.begin("boot");
      const initialManagedUrl = isTailscaleOrigin(runtime.config.publicBaseUrl)
        ? runtime.config.publicBaseUrl.trim()
        : null;
      void (async () => {
        try {
          if (!bootOp.isCurrent()) return;
          logger(`[gmcp] auto-starting Tailscale Funnel on HTTPS port ${runtime.config.tailscaleHttpsPort}...`);
          const res = await tailscale.start(boundPort, runtime.config.tailscaleHttpsPort, {
            signal: bootOp.signal,
            operationId: bootOp.id,
            initialManagedUrl,
          });
          if (!bootOp.isCurrent() || res.code === "cancelled") {
            if (res.ok) {
              await tailscale.stop({
                skipStatus: true,
                onlyIfOperationId: bootOp.id,
                preserveManagedIntent: true,
              });
            }
            return;
          }
          if (res.ok && res.publicUrl) {
            const persisted = await persistManagedTunnelConfig(bootOp, res.publicUrl, res.httpsPort);
            if (persisted === "cancelled") {
              await tailscale.stop({
                skipStatus: true,
                onlyIfOperationId: bootOp.id,
                preserveManagedIntent: true,
              });
              return;
            }
            if (persisted === "deferred") {
              console.warn(`[gmcp] Tailscale Funnel active at ${res.publicUrl}, but settings could not be persisted yet; watchdog will retry`);
              return;
            }
            logger(`[gmcp] Tailscale Funnel active at ${res.publicUrl}`);
            if (bootOp.isCurrent()) {
              void watchdog.resetAndProbe();
            }
          } else {
            console.warn(`[gmcp] Tailscale Funnel auto-start failed: ${res.error ?? res.code ?? "unknown"}`);
          }
        } catch (err) {
          if (!shutdownAbort.signal.aborted) {
            console.warn("[gmcp] Tailscale Funnel auto-start error", err);
          }
        } finally {
          bootOp.finish();
        }
      })();
    }
  }

  const withTimeout = <T>(promise: Promise<T>, ms: number, label: string): Promise<void> =>
    new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        if (settled) return;
        console.warn(`[gmcp] shutdown step "${label}" timed out after ${ms}ms`);
        finish();
      }, ms);
      timer.unref();
      promise.then(
        () => finish(),
        (err) => {
          console.warn(`[gmcp] shutdown step "${label}" error`, err);
          finish();
        },
      );
    });

  let stopping = false;
  let stopPromise: Promise<void> | null = null;
  let exitCodeOnForce = 130;

  const onSupervisorIpc = (message: unknown) => {
    if (!message || typeof message !== "object") return;
    const msg = message as { type?: unknown; reason?: unknown };
    if (msg.type === "gmcp:shutdown") {
      const reason = typeof msg.reason === "string" && msg.reason.trim() ? msg.reason : "supervisor_stop";
      triggerShutdown(reason, 0);
    }
  };

  const stop = async (reason = "stop"): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopping = true;
    stopPromise = (async () => {
      process.off("message", onSupervisorIpc);
      // 1. Stop new HTTP intake and DB-gated requests immediately, dispose approvals, and abort shutdown signal.
      maintenance.beginShutdownDrain();
      gitApprovals.dispose();
      tunnelCoordinator.abortAll("shutdown");
      shutdownAbort.abort();
      const gracefulHttpStop = server.stop(false).catch(() => {});
      logger(`[gmcp] received ${reason}, shutting down`);

      // 2. Suspend watchdog (aborts any in-flight probe/restart immediately and awaits settlement).
      await withTimeout(watchdog.suspend(), 1_500, "watchdog");

      // 3. Terminate active subprocesses, web_debug sessions, and MCP sessions.
      //    tailscaleController.stop() serializes behind any cancelled in-flight start() via withLock().
      await Promise.all([
        withTimeout(tailscaleController.stop({ skipStatus: true }), 2_000, "tailscale"),
        withTimeout(killActiveCommands(), 2_000, "commands"),
        withTimeout(closeWebDebugSession(), 2_000, "web_debug"),
        withTimeout(closeAllSessions(), 1_500, "mcp_sessions"),
      ]);

      // 3. Drain active DB operations, close SQLite with WAL checkpoint, and release lock
      //    ONLY once all active DB operations have drained and SQLite closed cleanly.
      let drainResult: { drained: boolean; dbClosed: boolean } = { drained: false, dbClosed: false };
      const drainTimeoutMs = Math.max(20, options.shutdownDrainTimeoutMs ?? 3_000);
      await withTimeout(
        maintenance.drainAndClose().then((res) => {
          drainResult = res;
        }),
        drainTimeoutMs,
        "sqlite_drain_close",
      );
      if (drainResult.drained && drainResult.dbClosed && maintenance.getActiveDbOps() === 0 && !maintenance.isMaintenanceBusy()) {
        runtime.clearStores();
        if (lock.held) {
          lock.release();
        }
      } else {
        console.warn(
          `[gmcp] skipping lock release on shutdown because DB drain/close did not complete cleanly (drained=${drainResult.drained}, dbClosed=${drainResult.dbClosed}, activeDbOps=${maintenance.getActiveDbOps()}, maintenanceBusy=${maintenance.isMaintenanceBusy()}).`,
        );
      }

      // 4. Finish graceful HTTP server stop, falling back to force-closing any lingering sockets.
      await withTimeout(gracefulHttpStop, 500, "http_server_graceful");
      await withTimeout(server.stop(true), 500, "http_server");
    })();
    return stopPromise;
  };

  const requestShutdown = (reason: string, exitCode = 0) => {
    if (stopping) {
      if (reason === "SIGINT") {
        console.warn("[gmcp] second SIGINT received, forcing immediate exit");
        (options.onExit ?? ((c) => process.exit(c)))(exitCodeOnForce);
      }
      return;
    }
    exitCodeOnForce = exitCode || 130;
    const hardTimer = setTimeout(() => {
      console.warn(`[gmcp] shutdown deadline reached (5000ms), forcing exit(${exitCode})`);
      try {
        if (maintenance.getActiveDbOps() === 0 && !maintenance.isMaintenanceBusy()) {
          maintenance.close();
          if (lock.held && !maintenance.getDatabase()) lock.release();
        }
        void server.stop(true);
      } catch {
        // ignore
      }
      (options.onExit ?? ((c) => process.exit(c)))(exitCode);
    }, 5_000);
    hardTimer.unref();

    void stop(reason).finally(() => {
      clearTimeout(hardTimer);
      (options.onExit ?? ((c) => process.exit(c)))(exitCode);
    });
  };
  triggerShutdown = requestShutdown;

  if (options.registerSignalHandlers) {
    const fatalShutdown = (label: string, err: unknown) => {
      const errText = err instanceof Error ? err.stack ?? err.message : String(err);
      logCrashCause(dataDir, {
        source: label,
        action: "fatal_shutdown",
        exitCode: 1,
        error: errText,
      });
      console.error(`[gmcp] ${label}`, err);
      requestShutdown(label, 1);
    };

    process.on("SIGINT", () => requestShutdown("SIGINT", 0));
    process.on("SIGTERM", () => requestShutdown("SIGTERM", 0));
    process.on("uncaughtException", (err) => fatalShutdown("uncaughtException", err));
    process.on("unhandledRejection", (reason) => fatalShutdown("unhandledRejection", reason));
    if (env.GMCP_SUPERVISED === "1") {
      process.on("message", onSupervisorIpc);
      try {
        process.send?.({ type: "gmcp:ready", mode: "normal", port: boundPort });
      } catch {
        // ignore
      }
    }
  }

  return {
    mode: "normal",
    dataDir,
    instanceId,
    url: serverUrl,
    port: boundPort,
    maintenance,
    runtime,
    watchdog,
    tailscale: tailscaleController,
    stop,
  };
}
