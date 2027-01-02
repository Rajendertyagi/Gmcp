import { createHash, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { BackupRestoreError, type MaintenanceController } from "../store/backup.ts";
import { MemoryError, memoryPolicyPatchSchema } from "../store/memory.ts";
import type { AppConfig, AppLimits } from "../types.ts";
import { appConfigSchema, computeConfigRevision, ConfigConflictError, LIMIT_SPECS, limitsPatchSchema, LimitValidationError, validateLimitsPatch, type AppConfigStore, type LimitWarningInfo } from "../config.ts";
import type { OAuthStore } from "../auth/oauth.ts";
import type { TokenStore } from "../auth/tokens.ts";
import type { RepoRegistryStore } from "../repos/registry.ts";
import { GMCP_DB_FILENAME } from "../store/schema.ts";
import type { AuditLog } from "../security/audit.ts";
import type { RepoEventBus } from "../mcp/events.ts";
import { openFolderInExplorer } from "../mcp/tools/panel.ts";
import { checkRepoAvailability, repoEntrySchema } from "../repos/registry.ts";
import { checkOAuthDiscovery, checkPublicHealth } from "../tunnel/health-check.ts";
import type { TunnelOperationCoordinator } from "../tunnel/coordinator.ts";
import type { TailscaleFunnelController } from "../tunnel/tailscale.ts";
import type { TunnelWatchdog } from "../tunnel/watchdog.ts";
import type { GitApprovalQueue } from "../git/approvals.ts";
import { invalidateSessionsForConfigChange } from "../mcp/transport.ts";
import { isDirectLoopback } from "./loopback.ts";
import { BodyTooLargeError, readJsonCapped } from "./request-body.ts";

export interface AdminRouteDeps {
  config: AppConfig;
  configStore?: AppConfigStore;
  oauth?: OAuthStore;
  tokens: TokenStore;
  repos: RepoRegistryStore;
  audit: AuditLog;
  events?: RepoEventBus;
  gitApprovals?: GitApprovalQueue;
  maintenance?: MaintenanceController;
  watchdog?: TunnelWatchdog;
  tailscale?: TailscaleFunnelController;
  tunnelCoordinator?: TunnelOperationCoordinator;
  version: string;
  instanceId: string;
  dataDir: string;
  getPublicBaseUrl: () => string;
  onConfigUpdated?: (next: AppConfig, prev?: AppConfig) => void | Promise<void>;
  onConfigUpdatedSync?: (next: AppConfig, prev?: AppConfig) => void;
  onConfigPrune?: (next: AppConfig, prev?: AppConfig) => void | Promise<void>;
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}


function getBearerToken(req: Request): string | undefined {
  const auth = req.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return undefined;
  const token = auth.slice(7).trim();
  return token || undefined;
}

export function guardAdminPageRequest(req: Request): Response | null {
  if (!isDirectLoopback(req)) {
    return new Response("Not found", { status: 404 });
  }
  return null;
}

function constantTimeMatches(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

export async function guardAdminRequest(
  req: Request,
  tokens: TokenStore | (() => TokenStore),
  options?: { fallbackAdminToken?: (() => string | null) | undefined },
): Promise<Response | null> {
  if (!isDirectLoopback(req)) {
    return json({ ok: false, error: "Not found" }, 404);
  }
  const token = getBearerToken(req);
  try {
    const store = typeof tokens === "function" ? tokens() : tokens;
    const ok = await store.validateAdminToken(token);
    if (!ok) {
      return json({ ok: false, error: "Unauthorized" }, 401);
    }
    return null;
  } catch (err) {
    if (err instanceof BackupRestoreError && err.code === "MAINTENANCE_ACTIVE") {
      const fallback = options?.fallbackAdminToken?.();
      if (fallback) {
        if (token && constantTimeMatches(token, fallback)) {
          return null;
        }
        return json({ ok: false, error: "Unauthorized" }, 401);
      }
      return Response.json(
        { ok: false, code: "MAINTENANCE_ACTIVE", error: "Server is undergoing storage maintenance. Retry shortly." },
        { status: 503, headers: { "Retry-After": "5" } },
      );
    }
    throw err;
  }
}

async function guardAdmin(req: Request, deps: AdminRouteDeps): Promise<Response | null> {
  return guardAdminRequest(req, () => deps.tokens);
}

const publicConfigSchema = appConfigSchema.omit({
  blockedCommandPatterns: true,
});

function redactConfig(config: AppConfig) {
  // Single source of truth derived from appConfigSchema; strips any unknown keys automatically.
  return publicConfigSchema.parse(config);
}

function mcpUrls(publicBaseUrl: string, repoId: string): { mcpUrl: string | null; mcpRoUrl: string | null } {
  const base = publicBaseUrl.trim().replace(/\/+$/, "");
  if (!base) return { mcpUrl: null, mcpRoUrl: null };
  return {
    mcpUrl: `${base}/mcp/${repoId}`,
    mcpRoUrl: `${base}/mcp/${repoId}/ro`,
  };
}

const configUpdateSchema = z.object({
  port: appConfigSchema.shape.port.unwrap().optional(),
  bindHost: appConfigSchema.shape.bindHost.unwrap().optional(),
  publicBaseUrl: appConfigSchema.shape.publicBaseUrl.unwrap().optional(),
  activeRepoId: appConfigSchema.shape.activeRepoId.unwrap().optional(),
  tailscaleHttpsPort: appConfigSchema.shape.tailscaleHttpsPort.unwrap().optional(),
  autoStartTailscaleFunnel: appConfigSchema.shape.autoStartTailscaleFunnel.unwrap().optional(),
  defaultProfile: appConfigSchema.shape.defaultProfile.unwrap().optional(),
  mcpTransportMode: appConfigSchema.shape.mcpTransportMode.unwrap().optional(),
  localAuthMode: appConfigSchema.shape.localAuthMode.unwrap().optional(),
  allowEditsWithoutBackup: appConfigSchema.shape.allowEditsWithoutBackup.unwrap().optional(),
  allowedRedirectHosts: appConfigSchema.shape.allowedRedirectHosts.unwrap().optional(),
  allowedCorsOrigins: appConfigSchema.shape.allowedCorsOrigins.unwrap().optional(),
  limits: limitsPatchSchema.optional(),
  memory: memoryPolicyPatchSchema.optional(),
  expectedConfigRevision: z.string().min(1).optional(),
});

const repoActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("upsert"),
    repo: repoEntrySchema,
  }),
  z.object({
    action: z.literal("remove"),
    id: z.string().min(1),
  }),
  z.object({
    action: z.literal("setEnabled"),
    id: z.string().min(1),
    enabled: z.boolean(),
  }),
]);

const removeClientSchema = z.object({
  clientId: z.string().min(1),
});

const revokeTokensSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("repo"), repoId: z.string().min(1) }),
  z.object({ action: z.literal("id"), id: z.string().min(1) }),
  z.object({ action: z.literal("all") }),
]);

const createTokenSchema = z.object({
  repoId: z.string().min(1).optional(),
  readOnly: z.boolean().default(false),
  ttlDays: z.number().int().min(1).max(3650).default(90),
});

export function createAdminRoutes(deps: AdminRouteDeps) {
  const state = async (req: Request): Promise<Response> => {
    const denied = await guardAdmin(req, deps);
    if (denied) return denied;

    const publicBaseUrl = deps.getPublicBaseUrl();
    const { registry } = await (Promise as unknown as {
      allKeyed<T extends Record<string, Promise<unknown>>>(obj: T): Promise<{ [K in keyof T]: Awaited<T[K]> }>;
    }).allKeyed({
      registry: deps.repos.get(),
    });
    const repos = await Promise.all(
      registry.repos.map(async (repo) => {
        const availability = await checkRepoAvailability(repo);
        return {
          ...repo,
          ...availability,
          ...mcpUrls(publicBaseUrl, repo.id),
        };
      }),
    );

    const configRevision = deps.configStore?.getRevision?.() ?? computeConfigRevision(deps.config, deps.config);
    const body = {
      ok: true,
      name: "gmcp",
      version: deps.version,
      instanceId: deps.instanceId,
      dataDir: deps.dataDir,
      auditPath: deps.audit.path,
      mcpTransportMode: deps.config.mcpTransportMode,
      configRevision,
      config: redactConfig(deps.config),
      limitSpecs: LIMIT_SPECS,
      repos,
    };
    return json(body);
  };

  const configPost = async (req: Request): Promise<Response> => {
    const denied = await guardAdmin(req, deps);
    if (denied) return denied;
    if (!deps.configStore) {
      return json({ ok: false, error: "Config store not available" }, 501);
    }

    let payload: unknown;
    try {
      payload = await readJsonCapped(req, deps.config.limits.maxJsonBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return json({ ok: false, error: "Request body too large" }, 413);
      }
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const parsed = configUpdateSchema.safeParse(payload);
    if (!parsed.success) {
      return json({ ok: false, error: "Invalid config update", issues: parsed.error.issues }, 400);
    }

    const patch = parsed.data;
    if (patch.publicBaseUrl !== undefined) {
      const trimmed = patch.publicBaseUrl.trim().replace(/\/+$/, "");
      if (trimmed) {
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(trimmed);
        } catch {
          return json({ ok: false, error: "publicBaseUrl must be a valid URL or empty" }, 400);
        }
        const hostname = parsedUrl.hostname.toLowerCase();
        const isLoopback = hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
        if (parsedUrl.protocol === "http:" && !isLoopback) {
          return json(
            { ok: false, error: "publicBaseUrl must use https:// (cloud MCP clients require HTTPS)" },
            400,
          );
        }
        if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
          return json({ ok: false, error: "publicBaseUrl must use https:// (cloud MCP clients require HTTPS)" }, 400);
        }
      }
      patch.publicBaseUrl = trimmed;
    }

    let validatedLimits: { limits: Partial<AppLimits>; warnings: LimitWarningInfo[] };
    try {
      validatedLimits = patch.limits
        ? validateLimitsPatch(patch.limits, deps.config.limits)
        : { limits: {}, warnings: [] };
    } catch (err) {
      return json(
        { ok: false, error: err instanceof Error ? err.message : "Invalid limits update" },
        400,
      );
    }

    try {
      if (patch.activeRepoId !== undefined) {
        const trimmedRepoId = patch.activeRepoId.trim();
        if (trimmedRepoId) {
          const repo = deps.maintenance
            ? await deps.maintenance.runDbOperation(() => deps.repos.getById(trimmedRepoId))
            : await deps.repos.getById(trimmedRepoId);
          if (!repo || !repo.enabled) {
            return json({ ok: false, error: `Active repo "${trimmedRepoId}" does not exist or is disabled` }, 400);
          }
        }
        patch.activeRepoId = trimmedRepoId;
      }

      // Determine whether this update overrides or clears a managed Tailscale Funnel URL
      // without mutating tunnel/watchdog state until AFTER configStore.update() commits.
      let shouldStopManagedTailscale = false;
      if (patch.publicBaseUrl !== undefined) {
        const managedUrl = deps.tailscale?.getManagedUrl() ?? null;
        const norm = (s: string) => {
          try {
            return new URL(s).origin.toLowerCase();
          } catch {
            return s.trim().replace(/\/+$/, "").toLowerCase();
          }
        };
        const matchesManaged = Boolean(managedUrl && patch.publicBaseUrl && norm(patch.publicBaseUrl) === norm(managedUrl));
        if (!matchesManaged) {
          if (deps.maintenance && deps.maintenance.getState() !== "idle") {
            return Response.json(
              { ok: false, code: "MAINTENANCE_ACTIVE", error: "Server is undergoing storage maintenance. Retry shortly." },
              { status: 503, headers: { "Retry-After": "5" } },
            );
          }
          shouldStopManagedTailscale = true;
        }
      }

      let prevConfigSnapshot: AppConfig = {
        ...deps.config,
        disabledTools: [...deps.config.disabledTools],
        blockedCommandPatterns: [...deps.config.blockedCommandPatterns],
        limits: { ...deps.config.limits },
        gitPolicy: { ...deps.config.gitPolicy },
        memory: { ...deps.config.memory },
      };
      let restartRequired = false;
      const expectedConfigRevision = patch.expectedConfigRevision;

      const saved = await deps.configStore.update((current) => {
        if (expectedConfigRevision) {
          const currentRevision = deps.configStore?.getRevision?.() ?? computeConfigRevision(current, current);
          if (currentRevision !== expectedConfigRevision) {
            throw new ConfigConflictError(currentRevision);
          }
        }
        // Re-validate inside the serialized update lock against authoritative current.limits
        // so concurrent patches cannot merge into contradictory bounds (e.g. min > max).
        validatedLimits = patch.limits
          ? validateLimitsPatch(patch.limits, current.limits)
          : { limits: {}, warnings: [] };
        prevConfigSnapshot = {
          ...current,
          disabledTools: [...current.disabledTools],
          blockedCommandPatterns: [...current.blockedCommandPatterns],
          limits: { ...current.limits },
          gitPolicy: { ...current.gitPolicy },
          memory: { ...current.memory },
        };
        const merged = appConfigSchema.parse({
          ...current,
          ...(patch.port !== undefined ? { port: patch.port } : {}),
          ...(patch.bindHost !== undefined ? { bindHost: patch.bindHost } : {}),
          ...(patch.publicBaseUrl !== undefined ? { publicBaseUrl: patch.publicBaseUrl } : {}),
          ...(patch.activeRepoId !== undefined ? { activeRepoId: patch.activeRepoId } : {}),
          ...(patch.tailscaleHttpsPort !== undefined ? { tailscaleHttpsPort: patch.tailscaleHttpsPort } : {}),
          ...(patch.autoStartTailscaleFunnel !== undefined
            ? { autoStartTailscaleFunnel: patch.autoStartTailscaleFunnel }
            : shouldStopManagedTailscale
              ? { autoStartTailscaleFunnel: false }
              : {}),
          ...(patch.defaultProfile !== undefined ? { defaultProfile: patch.defaultProfile } : {}),
          ...(patch.mcpTransportMode !== undefined ? { mcpTransportMode: patch.mcpTransportMode } : {}),
          ...(patch.localAuthMode !== undefined ? { localAuthMode: patch.localAuthMode } : {}),
          ...(patch.allowEditsWithoutBackup !== undefined
            ? { allowEditsWithoutBackup: patch.allowEditsWithoutBackup }
            : {}),
          ...(patch.allowedRedirectHosts !== undefined
            ? { allowedRedirectHosts: patch.allowedRedirectHosts.map((h) => h.trim().toLowerCase()).filter(Boolean) }
            : {}),
          ...(patch.allowedCorsOrigins !== undefined
            ? { allowedCorsOrigins: patch.allowedCorsOrigins.map((o) => o.trim().replace(/\/+$/, "")).filter(Boolean) }
            : {}),
          limits: {
            ...current.limits,
            ...validatedLimits.limits,
          },
          ...(patch.memory
            ? {
                memory: {
                  ...current.memory,
                  ...(patch.memory.enabled !== undefined ? { enabled: patch.memory.enabled } : {}),
                  ...(patch.memory.allowSharedGlobal !== undefined
                    ? { allowSharedGlobal: patch.memory.allowSharedGlobal }
                    : {}),
                  ...(patch.memory.maxActivePerScope !== undefined
                    ? { maxActivePerScope: patch.memory.maxActivePerScope }
                    : {}),
                  ...(patch.memory.maxTotalVersions !== undefined
                    ? { maxTotalVersions: patch.memory.maxTotalVersions }
                    : {}),
                  ...(patch.memory.maxTotalBytes !== undefined ? { maxTotalBytes: patch.memory.maxTotalBytes } : {}),
                  ...(patch.memory.defaultMaxChars !== undefined
                    ? { defaultMaxChars: patch.memory.defaultMaxChars }
                    : {}),
                },
              }
            : {}),
        });
        const restartLimitChanged = LIMIT_SPECS.some(
          (spec) => spec.applies === "restart" && merged.limits[spec.key] !== current.limits[spec.key],
        );
        restartRequired = merged.port !== current.port || merged.bindHost !== current.bindHost || restartLimitChanged;
        return merged;
      });

      // Keep legacy non-shared config object references synced if configStore returned a separate object.
      if (deps.config !== saved) {
        deps.config.publicBaseUrl = saved.publicBaseUrl;
        deps.config.activeRepoId = saved.activeRepoId;
        deps.config.tailscaleHttpsPort = saved.tailscaleHttpsPort;
        deps.config.autoStartTailscaleFunnel = saved.autoStartTailscaleFunnel;
        deps.config.defaultProfile = saved.defaultProfile;
        deps.config.mcpTransportMode = saved.mcpTransportMode;
        deps.config.localAuthMode = saved.localAuthMode;
        deps.config.allowEditsWithoutBackup = saved.allowEditsWithoutBackup;
        deps.config.allowedRedirectHosts = [...saved.allowedRedirectHosts];
        deps.config.allowedCorsOrigins = [...saved.allowedCorsOrigins];
        deps.config.limits = { ...saved.limits };
        deps.config.memory = { ...saved.memory };
      }
      const configRevision = deps.configStore.getRevision?.() ?? computeConfigRevision(saved, saved);

      // 1. Synchronous live-limit application (in-memory state updates).
      deps.onConfigUpdatedSync?.(saved, prevConfigSnapshot);

      // 2. Critical runtime side effects (tunnel shutdown, session invalidation, legacy hook).
      const criticalErrors: string[] = [];
      if (shouldStopManagedTailscale) {
        try {
          // Advance unified operation ownership now that the config write is committed.
          deps.tunnelCoordinator?.begin("external_url");
          deps.watchdog?.cancelRecovery();
          if (deps.tailscale && (deps.tailscale.isRunning() || deps.tailscale.isManagedIntentActive())) {
            await deps.tailscale.stop();
          } else {
            deps.tailscale?.setManagedIntent(false, null);
          }
        } catch (err) {
          criticalErrors.push(`Tailscale stop failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      try {
        await invalidateSessionsForConfigChange(prevConfigSnapshot, saved);
      } catch (err) {
        criticalErrors.push(`Session invalidation failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (deps.onConfigUpdated) {
        try {
          await deps.onConfigUpdated(saved, prevConfigSnapshot);
        } catch (err) {
          criticalErrors.push(`Live config hook failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (patch.publicBaseUrl !== undefined && deps.watchdog) {
        if (!saved.publicBaseUrl) {
          deps.watchdog.markIdle();
        } else {
          void deps.watchdog.resetAndProbe();
        }
      }

      // 3. Retryable retention pruning (does not invalidate live config consistency).
      const pruneWarnings: string[] = [];
      if (deps.onConfigPrune) {
        try {
          await deps.onConfigPrune(saved, prevConfigSnapshot);
        } catch (err) {
          pruneWarnings.push(`Snapshot pruning deferred: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      let pruned = { tools: 0, outputs: 0, diffs: 0 };
      if (deps.events) {
        try {
          pruned = deps.maintenance
            ? await deps.maintenance.runDbOperation(() => deps.events!.applyPolicy(saved.limits).pruned)
            : deps.events.applyPolicy(saved.limits).pruned;
        } catch (err) {
          pruneWarnings.push(`Event retention pruning deferred: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (criticalErrors.length > 0) {
        return json(
          {
            ok: false,
            code: "LIVE_APPLY_FAILED",
            error: `Configuration was saved, but live runtime application failed: ${criticalErrors.join("; ")}`,
            persisted: true,
            liveApplied: false,
            restartRequired: true,
            configRevision,
            config: redactConfig(saved),
            warnings: validatedLimits.warnings,
            ...(pruneWarnings.length > 0 ? { pruneWarnings } : {}),
          },
          503,
        );
      }

      return json({
        ok: true,
        restartRequired,
        configRevision,
        config: redactConfig(saved),
        warnings: validatedLimits.warnings,
        pruned,
        ...(pruneWarnings.length > 0 ? { pruneWarnings } : {}),
      });
    } catch (err) {
      if (err instanceof ConfigConflictError) {
        return json(
          {
            ok: false,
            code: "CONFIG_CONFLICT",
            error: err.message,
            currentRevision: err.currentRevision,
          },
          409,
        );
      }
      if (err instanceof LimitValidationError) {
        return json({ ok: false, error: err.message }, 400);
      }
      if (err instanceof BackupRestoreError) {
        if (err.code === "MAINTENANCE_ACTIVE") {
          return Response.json(
            { ok: false, code: "MAINTENANCE_ACTIVE", error: "Server is undergoing storage maintenance. Retry shortly." },
            { status: 503, headers: { "Retry-After": "5" } },
          );
        }
        if (err.code === "CONFLICT_JOURNAL" || err.code === "JOURNAL_INVALID" || err.code === "LOCK_ERROR" || err.code === "DRAIN_TIMEOUT") {
          return json({ ok: false, code: err.code, error: err.message }, 409);
        }
        if (err.code === "UNSAFE_ARTIFACT" || err.code === "CONFIG_INVALID" || err.code === "INVALID_BACKUP" || err.code === "INTEGRITY_FAILED") {
          return json({ ok: false, code: err.code, error: err.message }, 422);
        }
      }
      throw err;
    }
  };

  const reposPost = async (req: Request): Promise<Response> => {
    const denied = await guardAdmin(req, deps);
    if (denied) return denied;

    let payload: unknown;
    try {
      payload = await readJsonCapped(req, deps.config.limits.maxJsonBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return json({ ok: false, error: "Request body too large" }, 413);
      }
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const parsed = repoActionSchema.safeParse(payload);
    if (!parsed.success) {
      return json({ ok: false, error: "Invalid request", issues: parsed.error.issues }, 400);
    }

    const action = parsed.data;
    try {
      if (action.action === "upsert") {
        const registry = await deps.repos.upsertRepo(action.repo);
        deps.gitApprovals?.invalidatePending("Repository configuration updated via Admin API", action.repo.id);
        return json({ ok: true, action: "upsert", repoId: action.repo.id, repos: registry.repos });
      }
      if (action.action === "remove") {
        const result = await deps.repos.removeRepo(action.id);
        if (result.removed) {
          deps.gitApprovals?.invalidatePending("Repository removed via Admin API", action.id);
        }
        return json({ ok: true, action: "remove", removed: result.removed, repos: result.registry.repos });
      }
      const result = await deps.repos.setRepoEnabled(action.id, action.enabled);
      if (!result.found) return json({ ok: false, error: "Repo not found" }, 404);
      deps.gitApprovals?.invalidatePending(
        `Repository ${action.enabled ? "enabled" : "disabled"} via Admin API`,
        action.id,
      );
      return json({ ok: true, action: "setEnabled", id: action.id, enabled: action.enabled, repos: result.registry.repos });
    } catch (err) {
      if (err instanceof MemoryError && err.code === "MEMORY_SCOPE_REBIND") {
        return json({ ok: false, code: err.code, error: err.message }, 409);
      }
      if (err instanceof BackupRestoreError && err.code === "MAINTENANCE_ACTIVE") {
        return Response.json(
          { ok: false, code: "MAINTENANCE_ACTIVE", error: "Server is undergoing storage maintenance. Retry shortly." },
          { status: 503, headers: { "Retry-After": "5" } },
        );
      }
      throw err;
    }
  };

  const oauthGet = async (req: Request): Promise<Response> => {
    const denied = await guardAdmin(req, deps);
    if (denied) return denied;

    const clients = deps.oauth ? await deps.oauth.listClients() : [];
    const tokens = await deps.tokens.listSummaries();
    return json({
      ok: true,
      authPinPath: path.join(deps.dataDir, GMCP_DB_FILENAME),
      clients,
      tokens,
    });
  };

  const oauthRemoveClient = async (req: Request): Promise<Response> => {
    const denied = await guardAdmin(req, deps);
    if (denied) return denied;
    if (!deps.oauth) {
      return json({ ok: false, error: "OAuth store not available" }, 501);
    }

    let payload: unknown;
    try {
      payload = await readJsonCapped(req, deps.config.limits.maxJsonBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return json({ ok: false, error: "Request body too large" }, 413);
      }
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const parsed = removeClientSchema.safeParse(payload);
    if (!parsed.success) {
      return json({ ok: false, error: "Invalid request", issues: parsed.error.issues }, 400);
    }

    const { removed, revokedTokens } = await deps.oauth.removeClientWithRevocationCount(parsed.data.clientId);
    return json({ ok: true, removed, revokedTokens });
  };

  const tokensRevoke = async (req: Request): Promise<Response> => {
    const denied = await guardAdmin(req, deps);
    if (denied) return denied;

    let payload: unknown;
    try {
      payload = await readJsonCapped(req, deps.config.limits.maxJsonBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return json({ ok: false, error: "Request body too large" }, 413);
      }
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const parsed = revokeTokensSchema.safeParse(payload);
    if (!parsed.success) {
      return json({ ok: false, error: "Invalid request", issues: parsed.error.issues }, 400);
    }

    const action = parsed.data;
    const revoked =
      action.action === "repo"
        ? await deps.tokens.revokeByRepo(action.repoId)
        : action.action === "id"
          ? await deps.tokens.revokeById(action.id)
          : await deps.tokens.revokeAllMcpTokens();
    return json({ ok: true, action: action.action, revoked });
  };

  const tokensCreate = async (req: Request): Promise<Response> => {
    const denied = await guardAdmin(req, deps);
    if (denied) return denied;

    let payload: unknown;
    try {
      payload = await readJsonCapped(req, deps.config.limits.maxJsonBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return json({ ok: false, error: "Request body too large" }, 413);
      }
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const parsed = createTokenSchema.safeParse(payload);
    if (!parsed.success) {
      return json({ ok: false, error: "Invalid request", issues: parsed.error.issues }, 400);
    }

    const repoId = parsed.data.repoId?.trim() || null;
    if (repoId) {
      const repo = await deps.repos.getById(repoId);
      if (!repo) return json({ ok: false, error: "Repo not found" }, 404);
    }

    const base = deps.getPublicBaseUrl().trim().replace(/\/+$/, "");
    const resource = repoId && base ? `${base}/mcp/${repoId}${parsed.data.readOnly ? "/ro" : ""}` : null;
    const ttlMs = parsed.data.ttlDays * 24 * 60 * 60 * 1000;
    const issued = await deps.tokens.issueToken({
      clientId: "manual-api-token",
      repoId,
      readOnly: parsed.data.readOnly,
      resource,
      scope: "mcp",
      accessTtlMs: ttlMs,
      refreshTtlMs: ttlMs,
    });

    return json({
      ok: true,
      accessToken: issued.accessToken,
      expiresInSeconds: issued.expiresInSeconds,
      repoId,
      readOnly: parsed.data.readOnly,
      resource,
    }, 201);
  };

  const pinReveal = async (req: Request): Promise<Response> => {
    const denied = await guardAdmin(req, deps);
    if (denied) return denied;
    if (!deps.oauth) {
      return json({ ok: false, error: "OAuth store not available" }, 501);
    }
    const pin = await deps.oauth.loadOrCreateAuthPin();
    return json({ ok: true, pin, path: path.join(deps.dataDir, GMCP_DB_FILENAME) });
  };

  const pinRotate = async (req: Request): Promise<Response> => {
    const denied = await guardAdmin(req, deps);
    if (denied) return denied;
    if (!deps.oauth) {
      return json({ ok: false, error: "OAuth store not available" }, 501);
    }
    const pin = await deps.oauth.rotateAuthPin();
    return json({ ok: true, pin, path: path.join(deps.dataDir, GMCP_DB_FILENAME) });
  };

  const adminTokenRotate = async (req: Request): Promise<Response> => {
    const denied = await guardAdmin(req, deps);
    if (denied) return denied;
    const adminToken = await deps.tokens.rotateAdminToken();
    return json({ ok: true, adminToken });
  };

  const tunnelStatus = async (req: Request): Promise<Response> => {
    const denied = await guardAdmin(req, deps);
    if (denied) return denied;
    const pubUrl = deps.getPublicBaseUrl().trim().replace(/\/+$/, "");
    const status = await checkPublicHealth(pubUrl, deps.instanceId, 4_000);
    const oauthDiscovery =
      pubUrl && status.configured && status.ok ? await checkOAuthDiscovery(pubUrl, 4_000) : undefined;
    const watchdog = deps.watchdog?.getStatus();
    return json({
      ok: true,
      tunnel: {
        ...status,
        ...(oauthDiscovery ? { oauthDiscovery } : {}),
        ...(watchdog ? { watchdog } : {}),
      },
    });
  };

  const logs = async (req: Request): Promise<Response> => {
    const denied = await guardAdmin(req, deps);
    if (denied) return denied;
    const tail = await deps.audit.tail(deps.config.limits.maxLogTailBytes);
    return json({ ok: true, path: deps.audit.path, tail });
  };

  const logsClear = async (req: Request): Promise<Response> => {
    const denied = await guardAdmin(req, deps);
    if (denied) return denied;
    await deps.audit.clear();
    return json({ ok: true, path: deps.audit.path });
  };

  const dataDirOpen = async (req: Request): Promise<Response> => {
    if (!isDirectLoopback(req)) {
      return json({ ok: false, error: "Opening the data folder is only allowed from this computer" }, 403);
    }
    const denied = await guardAdmin(req, deps);
    if (denied) return denied;
    const res = await openFolderInExplorer(deps.dataDir);
    if (!res.ok) {
      return json({ ok: false, error: res.error ?? "Failed to open data folder" }, 500);
    }
    return json({ ok: true, dataDir: deps.dataDir });
  };

  return {
    "/api/admin/state": { GET: state },
    "/api/admin/config": { POST: configPost },
    "/api/admin/data-dir/open": { POST: dataDirOpen },
    "/api/admin/repos": { POST: reposPost },
    "/api/admin/oauth": { GET: oauthGet },
    "/api/admin/oauth/clients/remove": { POST: oauthRemoveClient },
    "/api/admin/tokens/create": { POST: tokensCreate },
    "/api/admin/tokens/revoke": { POST: tokensRevoke },
    "/api/admin/pin/reveal": { POST: pinReveal },
    "/api/admin/pin/rotate": { POST: pinRotate },
    "/api/admin/admin-token/rotate": { POST: adminTokenRotate },
    "/api/admin/tunnel/status": { GET: tunnelStatus },
    "/api/admin/logs": { GET: logs },
    "/api/admin/logs/clear": { POST: logsClear },
  };
}
