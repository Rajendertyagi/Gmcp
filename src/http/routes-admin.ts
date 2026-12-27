import path from "node:path";
import { z } from "zod";
import type { AppConfig } from "../types.ts";
import type { JsonStore } from "../store/json-store.ts";
import { appConfigSchema } from "../config.ts";
import { loadOrCreateAuthPin, rotateAuthPin, type OAuthStore } from "../auth/oauth.ts";
import type { TokenStore } from "../auth/tokens.ts";
import type { RepoRegistryStore } from "../repos/registry.ts";
import type { AuditLog } from "../security/audit.ts";
import { checkRepoAvailability, repoEntrySchema } from "../repos/registry.ts";
import { checkPublicHealth } from "../tunnel/health-check.ts";
import type { TailscaleFunnelController } from "../tunnel/tailscale.ts";
import type { TunnelWatchdog } from "../tunnel/watchdog.ts";
import { isDirectLoopback } from "./loopback.ts";

export interface AdminRouteDeps {
  config: AppConfig;
  configStore?: JsonStore<AppConfig>;
  oauth?: OAuthStore;
  tokens: TokenStore;
  repos: RepoRegistryStore;
  audit: AuditLog;
  watchdog?: TunnelWatchdog;
  tailscale?: TailscaleFunnelController;
  version: string;
  instanceId: string;
  dataDir: string;
  getPublicBaseUrl: () => string;
  onConfigUpdated?: (next: AppConfig) => void;
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

async function readJsonCapped(req: Request, maxBytes: number): Promise<unknown> {
  const contentLength = req.headers.get("content-length");
  if (contentLength) {
    const n = Number(contentLength);
    if (Number.isFinite(n) && n > maxBytes) {
      throw new Error("BODY_TOO_LARGE");
    }
  }
  const buf = await req.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new Error("BODY_TOO_LARGE");
  }
  const text = new TextDecoder().decode(buf);
  if (!text.trim()) return {};
  return JSON.parse(text);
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

export async function guardAdminRequest(req: Request, tokens: TokenStore): Promise<Response | null> {
  if (!isDirectLoopback(req)) {
    return json({ ok: false, error: "Not found" }, 404);
  }
  const token = getBearerToken(req);
  const ok = await tokens.validateAdminToken(token);
  if (!ok) {
    return json({ ok: false, error: "Unauthorized" }, 401);
  }
  return null;
}

async function guardAdmin(req: Request, deps: AdminRouteDeps): Promise<Response | null> {
  return guardAdminRequest(req, deps.tokens);
}

function redactConfig(config: AppConfig) {
  // Config currently has no secrets; still return an explicit redacted view.
  return {
    schemaVersion: config.schemaVersion,
    port: config.port,
    bindHost: config.bindHost,
    publicBaseUrl: config.publicBaseUrl,
    tailscaleHttpsPort: config.tailscaleHttpsPort,
    autoStartTailscaleFunnel: config.autoStartTailscaleFunnel,
    adminLocalOnly: config.adminLocalOnly,
    defaultProfile: config.defaultProfile,
    mcpTransportMode: config.mcpTransportMode,
    localAuthMode: config.localAuthMode,
    allowedRedirectHosts: config.allowedRedirectHosts,
    allowedCorsOrigins: config.allowedCorsOrigins,
    limits: config.limits,
  };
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
  port: z.number().int().min(1).max(65535).optional(),
  bindHost: z.string().min(1).optional(),
  publicBaseUrl: z.string().optional(),
  tailscaleHttpsPort: z.union([z.literal(443), z.literal(8443), z.literal(10000)]).optional(),
  autoStartTailscaleFunnel: z.boolean().optional(),
  defaultProfile: z.enum(["readonly", "standard", "power"]).optional(),
  mcpTransportMode: z.enum(["stateless", "stateful"]).optional(),
  localAuthMode: z.enum(["loopback_open", "require_token"]).optional(),
  allowedRedirectHosts: z.array(z.string().min(1)).optional(),
  allowedCorsOrigins: z.array(z.string().min(1)).optional(),
  limits: z
    .object({
      maxJsonBodyBytes: z.number().int().positive().optional(),
      maxToolArgBytes: z.number().int().positive().optional(),
      maxFileReadBytes: z.number().int().positive().optional(),
      maxFileWriteBytes: z.number().int().positive().optional(),
      maxCmdOutputBytes: z.number().int().positive().optional(),
      maxLogTailBytes: z.number().int().positive().optional(),
      maxAuditFileBytes: z.number().int().positive().optional(),
      maxConcurrentCmdPerRepo: z.number().int().positive().optional(),
      requestTimeoutMs: z.number().int().positive().optional(),
      cmdTimeoutMs: z.number().int().positive().optional(),
    })
    .optional(),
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

    const body = {
      ok: true,
      name: "gmcp",
      version: deps.version,
      instanceId: deps.instanceId,
      dataDir: deps.dataDir,
      auditPath: deps.audit.path,
      mcpTransportMode: deps.config.mcpTransportMode,
      config: redactConfig(deps.config),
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
      if (err instanceof Error && err.message === "BODY_TOO_LARGE") {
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

    const prevPort = deps.config.port;
    const prevBindHost = deps.config.bindHost;

    // Stop managed Tailscale Funnel if user overrides or clears publicBaseUrl.
    if (patch.publicBaseUrl !== undefined && deps.tailscale?.isRunning()) {
      const managedUrl = deps.tailscale.getPublicUrl();
      const norm = (s: string) => {
        try {
          return new URL(s).origin.toLowerCase();
        } catch {
          return s.trim().replace(/\/+$/, "").toLowerCase();
        }
      };
      if (!patch.publicBaseUrl || (managedUrl && norm(patch.publicBaseUrl) !== norm(managedUrl))) {
        await deps.tailscale.stop();
      }
    }

    const saved = await deps.configStore.update((current) => {
      const merged = {
        ...current,
        ...(patch.port !== undefined ? { port: patch.port } : {}),
        ...(patch.bindHost !== undefined ? { bindHost: patch.bindHost } : {}),
        ...(patch.publicBaseUrl !== undefined ? { publicBaseUrl: patch.publicBaseUrl } : {}),
        ...(patch.tailscaleHttpsPort !== undefined ? { tailscaleHttpsPort: patch.tailscaleHttpsPort } : {}),
        ...(patch.autoStartTailscaleFunnel !== undefined ? { autoStartTailscaleFunnel: patch.autoStartTailscaleFunnel } : {}),
        ...(patch.defaultProfile !== undefined ? { defaultProfile: patch.defaultProfile } : {}),
        ...(patch.mcpTransportMode !== undefined ? { mcpTransportMode: patch.mcpTransportMode } : {}),
        ...(patch.localAuthMode !== undefined ? { localAuthMode: patch.localAuthMode } : {}),
        ...(patch.allowedRedirectHosts !== undefined
          ? { allowedRedirectHosts: patch.allowedRedirectHosts.map((h) => h.trim().toLowerCase()).filter(Boolean) }
          : {}),
        ...(patch.allowedCorsOrigins !== undefined
          ? { allowedCorsOrigins: patch.allowedCorsOrigins.map((o) => o.trim().replace(/\/+$/, "")).filter(Boolean) }
          : {}),
        limits: {
          ...current.limits,
          ...(patch.limits ? Object.fromEntries(Object.entries(patch.limits).filter(([, v]) => v !== undefined)) : {}),
        },
      };
      return appConfigSchema.parse(merged);
    });

    // Apply live settings immediately in memory; port/bindHost take effect on restart.
    const restartRequired = saved.port !== prevPort || saved.bindHost !== prevBindHost;
    deps.config.publicBaseUrl = saved.publicBaseUrl;
    deps.config.tailscaleHttpsPort = saved.tailscaleHttpsPort;
    deps.config.autoStartTailscaleFunnel = saved.autoStartTailscaleFunnel;
    deps.config.defaultProfile = saved.defaultProfile;
    deps.config.mcpTransportMode = saved.mcpTransportMode;
    deps.config.localAuthMode = saved.localAuthMode;
    deps.config.allowedRedirectHosts = [...saved.allowedRedirectHosts];
    deps.config.allowedCorsOrigins = [...saved.allowedCorsOrigins];
    deps.config.limits = { ...saved.limits };
    deps.onConfigUpdated?.(saved);

    if (patch.publicBaseUrl !== undefined && deps.watchdog) {
      if (!saved.publicBaseUrl) {
        deps.watchdog.markIdle();
      } else {
        void deps.watchdog.resetAndProbe();
      }
    }

    return json({ ok: true, restartRequired, config: redactConfig(saved) });
  };

  const reposPost = async (req: Request): Promise<Response> => {
    const denied = await guardAdmin(req, deps);
    if (denied) return denied;

    let payload: unknown;
    try {
      payload = await readJsonCapped(req, deps.config.limits.maxJsonBodyBytes);
    } catch (err) {
      if (err instanceof Error && err.message === "BODY_TOO_LARGE") {
        return json({ ok: false, error: "Request body too large" }, 413);
      }
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const parsed = repoActionSchema.safeParse(payload);
    if (!parsed.success) {
      return json({ ok: false, error: "Invalid request", issues: parsed.error.issues }, 400);
    }

    const action = parsed.data;
    if (action.action === "upsert") {
      const registry = await deps.repos.upsertRepo(action.repo);
      return json({ ok: true, action: "upsert", repoId: action.repo.id, repos: registry.repos });
    }
    if (action.action === "remove") {
      const result = await deps.repos.removeRepo(action.id);
      return json({ ok: true, action: "remove", removed: result.removed, repos: result.registry.repos });
    }
    const result = await deps.repos.setRepoEnabled(action.id, action.enabled);
    if (!result.found) return json({ ok: false, error: "Repo not found" }, 404);
    return json({ ok: true, action: "setEnabled", id: action.id, enabled: action.enabled, repos: result.registry.repos });
  };

  const oauthGet = async (req: Request): Promise<Response> => {
    const denied = await guardAdmin(req, deps);
    if (denied) return denied;

    const clients = deps.oauth ? await deps.oauth.listClients() : [];
    const tokens = await deps.tokens.listSummaries();
    return json({
      ok: true,
      authPinPath: path.join(deps.dataDir, "auth_pin.txt"),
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
      if (err instanceof Error && err.message === "BODY_TOO_LARGE") {
        return json({ ok: false, error: "Request body too large" }, 413);
      }
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const parsed = removeClientSchema.safeParse(payload);
    if (!parsed.success) {
      return json({ ok: false, error: "Invalid request", issues: parsed.error.issues }, 400);
    }

    const removed = await deps.oauth.removeClient(parsed.data.clientId);
    const revokedTokens = await deps.tokens.revokeByClient(parsed.data.clientId);
    return json({ ok: true, removed, revokedTokens });
  };

  const tokensRevoke = async (req: Request): Promise<Response> => {
    const denied = await guardAdmin(req, deps);
    if (denied) return denied;

    let payload: unknown;
    try {
      payload = await readJsonCapped(req, deps.config.limits.maxJsonBodyBytes);
    } catch (err) {
      if (err instanceof Error && err.message === "BODY_TOO_LARGE") {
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
      if (err instanceof Error && err.message === "BODY_TOO_LARGE") {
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
    const pin = await loadOrCreateAuthPin(deps.dataDir);
    return json({ ok: true, pin, path: path.join(deps.dataDir, "auth_pin.txt") });
  };

  const pinRotate = async (req: Request): Promise<Response> => {
    const denied = await guardAdmin(req, deps);
    if (denied) return denied;
    const pin = await rotateAuthPin(deps.dataDir);
    return json({ ok: true, pin, path: path.join(deps.dataDir, "auth_pin.txt") });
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
    let oauthDiscovery: { ok: boolean; statusCode?: number; detail: string } | undefined;

    if (pubUrl && status.configured && status.ok) {
      const metaUrl = `${pubUrl}/.well-known/oauth-authorization-server`;
      try {
        const metaRes = await fetch(metaUrl, { signal: AbortSignal.timeout(4_000) });
        if (!metaRes.ok) {
          oauthDiscovery = {
            ok: false,
            statusCode: metaRes.status,
            detail: `HTTP ${metaRes.status} from ${metaUrl}`,
          };
        } else {
          const meta = (await metaRes.json()) as Record<string, unknown>;
          const missing = ["issuer", "authorization_endpoint", "token_endpoint"].filter(
            (k) => typeof meta[k] !== "string" || !(meta[k] as string).trim(),
          );
          oauthDiscovery =
            missing.length > 0
              ? { ok: false, statusCode: metaRes.status, detail: `Missing fields: ${missing.join(", ")}` }
              : { ok: true, statusCode: metaRes.status, detail: "OAuth discovery ready" };
        }
      } catch (err) {
        oauthDiscovery = { ok: false, detail: err instanceof Error ? err.message : String(err) };
      }
    }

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

  return {
    "/api/admin/state": { GET: state },
    "/api/admin/config": { POST: configPost },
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
