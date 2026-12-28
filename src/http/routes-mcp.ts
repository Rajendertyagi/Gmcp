import type { AppConfig, RepoContext } from "../types.ts";
import { checkRepoAvailability, resolveActiveRepo, toRepoContext } from "../repos/registry.ts";
import type { RepoRegistryStore } from "../repos/registry.ts";
import type { TokenStore } from "../auth/tokens.ts";
import type { AuditLog } from "../security/audit.ts";
import type { RepoEventBus } from "../mcp/events.ts";
import type { SnapshotStore } from "../store/snapshots.ts";
import type { GoalsStore } from "../store/goals.ts";
import type { SteerStore } from "../store/steer.ts";
import { handleMcpRequest } from "../mcp/transport.ts";
import { isDirectLoopback } from "./loopback.ts";
import { mergeGitPolicy } from "../git/policy.ts";
import type { GitService } from "../git/service.ts";
import type { GitApprovalQueue } from "../git/approvals.ts";

type BunServer = {
  timeout(req: Request, seconds: number): void;
};

export interface McpRouteDeps {
  config: AppConfig;
  registry: RepoRegistryStore;
  tokens: TokenStore;
  version: string;
  serverName: string;
  getPublicBaseUrl: () => string;
  audit?: AuditLog;
  events?: RepoEventBus;
  snapshots?: SnapshotStore;
  goals?: GoalsStore;
  steer?: SteerStore;
  gitService?: GitService;
  gitApprovals?: GitApprovalQueue;
}

function jsonError(
  status: number,
  message: string,
  requestId: string,
  extra?: Record<string, unknown>,
  headers?: Record<string, string>,
): Response {
  return Response.json(
    { ok: false, error: message, requestId, ...extra },
    headers ? { status, headers } : { status },
  );
}

function getRepoId(req: Request): string | undefined {
  const anyReq = req as Request & { params?: Record<string, string> };
  const id = anyReq.params?.repoId;
  if (typeof id === "string" && id.length > 0) return id;
  return undefined;
}

function getBearerToken(req: Request): string | undefined {
  const auth = req.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return undefined;
  const token = auth.slice(7).trim();
  return token || undefined;
}

function getBaseUrl(req: Request, configured: string): string {
  const trimmed = configured.trim().replace(/\/+$/, "");
  if (trimmed) return trimmed;
  return new URL(req.url).origin;
}

function resourceMetadataUrl(baseUrl: string, repoId: string | null, readOnly: boolean): string {
  if (!repoId) {
    return `${baseUrl}/.well-known/oauth-protected-resource/mcp${readOnly ? "/ro" : ""}`;
  }
  return `${baseUrl}/.well-known/oauth-protected-resource/mcp/${repoId}${readOnly ? "/ro" : ""}`;
}

function wwwAuthenticate(baseUrl: string, repoId: string | null, readOnly: boolean): string {
  return `Bearer resource_metadata="${resourceMetadataUrl(baseUrl, repoId, readOnly)}"`;
}

function isAllowedOrigin(origin: string | null, allowedOrigins: string[]): boolean {
  if (!origin) return true; // Non-browser MCP clients (CLI, IDE, curl) omit Origin.
  const norm = origin.trim().toLowerCase().replace(/\/+$/, "");
  if (!norm) return true;
  // Allow loopback origins for local tools like MCP Inspector.
  try {
    const u = new URL(norm);
    const host = u.hostname.toLowerCase();
    if ((u.protocol === "http:" || u.protocol === "https:") && (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]")) {
      return true;
    }
  } catch {
    return false;
  }
  return allowedOrigins.some((o) => o.trim().toLowerCase().replace(/\/+$/, "") === norm);
}

function corsHeaders(origin: string | null): Record<string, string> {
  if (!origin) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "access-control-allow-headers": "Content-Type, Authorization, Accept, MCP-Protocol-Version, mcp-session-id, Last-Event-ID",
    "access-control-expose-headers": "mcp-session-id, WWW-Authenticate",
    "vary": "Origin",
  };
}

function withCors(response: Response, origin: string | null): Response {
  const extra = corsHeaders(origin);
  if (Object.keys(extra).length === 0) return response;
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(extra)) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const GZIP_MIN_BYTES = 4096;
const DEFAULT_SLOW_THRESHOLD_MS = 45_000;

export async function maybeCompressResponse(req: Request, res: Response): Promise<Response> {
  const acceptEnc = req.headers.get("accept-encoding")?.toLowerCase() ?? "";
  if (!acceptEnc.includes("gzip")) return res;
  if (res.status < 200 || res.status >= 300) return res;
  if (res.headers.get("content-encoding")) return res;
  const ct = res.headers.get("content-type")?.toLowerCase() ?? "";
  if (!ct.includes("application/json")) return res;

  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength < GZIP_MIN_BYTES) {
    return new Response(bytes, { status: res.status, statusText: res.statusText, headers: res.headers });
  }

  const compressed = Bun.gzipSync(bytes);
  const headers = new Headers(res.headers);
  headers.set("content-encoding", "gzip");
  headers.set("content-length", String(compressed.byteLength));
  const prevVary = headers.get("vary");
  if (!prevVary) {
    headers.set("vary", "Accept-Encoding");
  } else if (!prevVary.toLowerCase().includes("accept-encoding")) {
    headers.set("vary", `${prevVary}, Accept-Encoding`);
  }
  return new Response(compressed, { status: res.status, statusText: res.statusText, headers });
}

async function inspectMcpRequestMeta(
  req: Request,
  maxBytes: number,
): Promise<{ method: string; protocolVersion: string; subscriptionsListen: boolean }> {
  const httpMethod = req.method.toUpperCase();
  const headerVersion = req.headers.get("mcp-protocol-version")?.trim() || "";
  let method = httpMethod;
  let protocolVersion = headerVersion;
  let subscriptionsListen = false;

  if (httpMethod === "POST") {
    const contentLength = req.headers.get("content-length");
    const cl = contentLength ? Number(contentLength) : NaN;
    if (!Number.isFinite(cl) || cl <= maxBytes) {
      try {
        const buf = await req.clone().arrayBuffer();
        if (buf.byteLength <= maxBytes) {
          const parsed = JSON.parse(new TextDecoder().decode(buf)) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const obj = parsed as { method?: unknown; params?: { protocolVersion?: unknown } };
            if (typeof obj.method === "string" && obj.method.trim()) {
              method = obj.method.trim();
            }
            if (method === "initialize" && typeof obj.params?.protocolVersion === "string" && obj.params.protocolVersion.trim()) {
              protocolVersion = obj.params.protocolVersion.trim();
            }
            subscriptionsListen = method === "subscriptions/listen";
          }
        }
      } catch {
        // Ignore unparseable or non-JSON bodies; log HTTP method & header version.
      }
    }
  }

  return {
    method,
    protocolVersion: protocolVersion || "-",
    subscriptionsListen,
  };
}

export async function withMcpDiagnostics<T extends Response>(
  req: Request,
  info: {
    requestId: string;
    repoId: string;
    method?: string;
    tool?: string;
    protocolVersion?: string;
    subscriptionsListen?: boolean;
    slowThresholdMs?: number;
  },
  fn: () => Promise<T>,
): Promise<Response> {
  const started = Date.now();
  const threshold = info.slowThresholdMs ?? DEFAULT_SLOW_THRESHOLD_MS;
  let slowFired = false;
  let clientClosedEarly = false;
  let status = 500;

  const rpcMethod = info.method ?? req.method.toUpperCase();
  const toolLabel = info.tool ?? "-";
  const protocolVersion = info.protocolVersion ?? (req.headers.get("mcp-protocol-version")?.trim() || "-");
  const subscriptionsListen = Boolean(info.subscriptionsListen ?? rpcMethod === "subscriptions/listen");

  const slowTimer = setTimeout(() => {
    slowFired = true;
    console.warn(
      `[gmcp] mcp_slow requestId=${info.requestId} repo=${info.repoId} method=${rpcMethod} tool=${toolLabel} elapsedMs=${Date.now() - started}`,
    );
  }, threshold);
  if (typeof slowTimer.unref === "function") slowTimer.unref();

  const onAbort = () => {
    clientClosedEarly = true;
    console.warn(
      `[gmcp] mcp_client_closed requestId=${info.requestId} repo=${info.repoId} method=${rpcMethod} tool=${toolLabel} elapsedMs=${Date.now() - started}`,
    );
  };
  if (req.signal.aborted) {
    onAbort();
  } else {
    req.signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    const res = await fn();
    status = res.status;
    return res;
  } finally {
    clearTimeout(slowTimer);
    req.signal.removeEventListener("abort", onAbort);
    const durationMs = Date.now() - started;
    const line = `[gmcp] mcp_http requestId=${info.requestId} repo=${info.repoId} method=${rpcMethod} protocolVersion=${protocolVersion} subscriptionsListen=${subscriptionsListen} status=${status} durationMs=${durationMs} client=${clientClosedEarly ? "closed_early" : "ok"}`;
    if (slowFired || clientClosedEarly || status >= 400) {
      console.warn(line);
    } else {
      console.info(line);
    }
  }
}

async function handleRepoMcpRequest(
  req: Request,
  bunServer: BunServer,
  deps: McpRouteDeps,
  readOnly: boolean,
): Promise<Response> {
  const requestId = Bun.randomUUIDv7();
  try {
    bunServer.timeout(req, 0);
  } catch {
    // Best effort (e.g. in tests/mocks).
  }

  const origin = req.headers.get("origin");
  if (!isAllowedOrigin(origin, deps.config.allowedCorsOrigins)) {
    console.warn(`[gmcp] mcp origin rejected requestId=${requestId} origin=${origin ?? ""}`);
    return jsonError(403, "Forbidden origin", requestId);
  }

  if (req.method.toUpperCase() === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }

  const repoId = getRepoId(req);
  if (!repoId) {
    return withCors(jsonError(400, "Missing repoId route parameter", requestId), origin);
  }

  const baseUrl = getBaseUrl(req, deps.getPublicBaseUrl());
  const challenge = wwwAuthenticate(baseUrl, repoId, readOnly);
  const bearer = getBearerToken(req);
  const allowLoopbackOpen =
    !bearer && deps.config.localAuthMode === "loopback_open" && isDirectLoopback(req);
  if (!allowLoopbackOpen) {
    const tokenCheck = await deps.tokens.validateAccessToken(bearer, { repoId, readOnlyRoute: readOnly });
    if (!tokenCheck.ok) {
      console.warn(
        `[gmcp] mcp auth rejected requestId=${requestId} repoId=${repoId} readOnly=${readOnly} reason=${tokenCheck.reason}`,
      );
      return withCors(jsonError(401, "Unauthorized", requestId, { repoId }, { "www-authenticate": challenge }), origin);
    }
  }

  const repo = await deps.registry.getById(repoId);
  if (!repo || !repo.enabled) {
    console.warn(`[gmcp] mcp request rejected requestId=${requestId} repoId=${repoId} reason=not_found`);
    return withCors(jsonError(404, "Unknown or disabled repo", requestId, { repoId }), origin);
  }

  const availability = await checkRepoAvailability(repo);
  if (!availability.available) {
    console.warn(
      `[gmcp] mcp request degraded requestId=${requestId} repoId=${repoId} reason=${availability.reason ?? "unavailable"}`,
    );
    return withCors(
      jsonError(503, "Repo is unavailable", requestId, {
        repoId,
        reason: availability.reason ?? "unavailable",
      }),
      origin,
    );
  }

  const repoCtx = toRepoContext(repo, readOnly);
  const reqMeta = await inspectMcpRequestMeta(req, deps.config.limits.maxJsonBodyBytes);
  try {
    const res = await withMcpDiagnostics(
      req,
      {
        requestId,
        repoId,
        method: reqMeta.method,
        protocolVersion: reqMeta.protocolVersion,
        subscriptionsListen: reqMeta.subscriptionsListen,
      },
      () =>
        handleMcpRequest({
          config: deps.config,
          repo: repoCtx,
          request: req,
          serverName: deps.serverName,
          serverVersion: deps.version,
          requestId,
          ...(deps.audit ? { audit: deps.audit } : {}),
          ...(deps.events ? { events: deps.events } : {}),
          ...(deps.snapshots ? { snapshots: deps.snapshots } : {}),
          ...(deps.goals ? { goals: deps.goals } : {}),
          ...(deps.steer ? { steer: deps.steer } : {}),
          ...(deps.gitService ? { gitService: deps.gitService } : {}),
          ...(deps.gitApprovals ? { gitApprovals: deps.gitApprovals } : {}),
          getGitPolicy: async () => {
            const latest = await deps.registry.getById(repoId);
            return mergeGitPolicy(deps.config.gitPolicy, latest?.gitPolicyOverride);
          },
        }),
    );
    return withCors(await maybeCompressResponse(req, res), origin);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[gmcp] mcp request error requestId=${requestId} repoId=${repoId}`, err);
    return withCors(jsonError(500, "MCP request failed", requestId, { repoId, message }), origin);
  }
}

async function readUniversalToolRepo(req: Request, maxBytes: number): Promise<string | null> {
  if (req.method.toUpperCase() !== "POST") return null;
  const contentLength = req.headers.get("content-length");
  if (contentLength) {
    const n = Number(contentLength);
    if (Number.isFinite(n) && n > maxBytes) return null;
  }
  try {
    const buf = await req.clone().arrayBuffer();
    if (buf.byteLength > maxBytes) return null;
    const parsed = JSON.parse(new TextDecoder().decode(buf)) as unknown;
    // Ignore JSON-RPC batch arrays or non-object payloads.
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as { method?: unknown; params?: { name?: unknown; arguments?: Record<string, unknown> } };
    if (obj.method !== "tools/call") return null;
    if (obj.params?.name === "list_repos") return null;
    const repoArg = obj.params?.arguments?.repo;
    if (typeof repoArg === "string" && repoArg.trim().length > 0) {
      return repoArg.trim();
    }
    return null;
  } catch {
    return null;
  }
}

async function handleUniversalMcpRequest(
  req: Request,
  bunServer: BunServer,
  deps: McpRouteDeps,
  readOnly: boolean,
): Promise<Response> {
  const requestId = Bun.randomUUIDv7();
  try {
    bunServer.timeout(req, 0);
  } catch {
    // Best effort.
  }

  const origin = req.headers.get("origin");
  if (!isAllowedOrigin(origin, deps.config.allowedCorsOrigins)) {
    console.warn(`[gmcp] mcp origin rejected requestId=${requestId} origin=${origin ?? ""}`);
    return jsonError(403, "Forbidden origin", requestId);
  }

  if (req.method.toUpperCase() === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }

  const baseUrl = getBaseUrl(req, deps.getPublicBaseUrl());
  const challenge = wwwAuthenticate(baseUrl, null, readOnly);
  const bearer = getBearerToken(req);
  const allowLoopbackOpen =
    !bearer && deps.config.localAuthMode === "loopback_open" && isDirectLoopback(req);
  if (!allowLoopbackOpen) {
    const tokenCheck = await deps.tokens.validateAccessToken(bearer, { repoId: null, readOnlyRoute: readOnly });
    if (!tokenCheck.ok) {
      console.warn(
        `[gmcp] universal mcp auth rejected requestId=${requestId} readOnly=${readOnly} reason=${tokenCheck.reason}`,
      );
      return withCors(jsonError(401, "Unauthorized", requestId, undefined, { "www-authenticate": challenge }), origin);
    }
  }

  const allRepos = (await deps.registry.get()).repos;
  const enabledRepos = allRepos.filter((r) => r.enabled);
  const activeRepo = resolveActiveRepo(allRepos, deps.config.activeRepoId);
  const activeRepoId = activeRepo?.id ?? null;

  const requestedRepoId = await readUniversalToolRepo(req, deps.config.limits.maxJsonBodyBytes);
  let targetRepo = activeRepo;
  if (requestedRepoId) {
    const found = await deps.registry.getById(requestedRepoId);
    if (!found || !found.enabled) {
      return withCors(
        jsonError(404, `Unknown or disabled repo: ${requestedRepoId}`, requestId, { repoId: requestedRepoId }),
        origin,
      );
    }
    targetRepo = found;
  }

  if (targetRepo) {
    const availability = await checkRepoAvailability(targetRepo);
    if (!availability.available) {
      return withCors(
        jsonError(503, "Repo is unavailable", requestId, {
          repoId: targetRepo.id,
          reason: availability.reason ?? "unavailable",
        }),
        origin,
      );
    }
  }

  const universalRepos = enabledRepos.map((r) => ({
    id: r.id,
    name: r.name,
    profile: r.profile,
    pausedWrites: Boolean(r.pausedWrites),
    active: r.id === activeRepoId,
  }));

  const repoCtx: RepoContext = targetRepo
    ? toRepoContext(targetRepo, readOnly)
    : {
        repoId: "__none__",
        root: "",
        profile: "readonly",
        readOnly: true,
        allowWrite: false,
        allowShell: false,
      };

  const reqMeta = await inspectMcpRequestMeta(req, deps.config.limits.maxJsonBodyBytes);
  try {
    const res = await withMcpDiagnostics(
      req,
      {
        requestId,
        repoId: repoCtx.repoId,
        method: reqMeta.method,
        protocolVersion: reqMeta.protocolVersion,
        subscriptionsListen: reqMeta.subscriptionsListen,
      },
      () =>
        handleMcpRequest({
          config: deps.config,
          repo: repoCtx,
          request: req,
          serverName: deps.serverName,
          serverVersion: deps.version,
          requestId,
          universalMode: true,
          universalRepos,
          activeRepoId,
          hasResolvedRepo: Boolean(targetRepo),
          ...(deps.audit ? { audit: deps.audit } : {}),
          ...(deps.events ? { events: deps.events } : {}),
          ...(deps.snapshots ? { snapshots: deps.snapshots } : {}),
          ...(deps.goals ? { goals: deps.goals } : {}),
          ...(deps.steer ? { steer: deps.steer } : {}),
          ...(deps.gitService ? { gitService: deps.gitService } : {}),
          ...(deps.gitApprovals ? { gitApprovals: deps.gitApprovals } : {}),
          getGitPolicy: async () => {
            const latest = await deps.registry.getById(repoCtx.repoId);
            return mergeGitPolicy(deps.config.gitPolicy, latest?.gitPolicyOverride);
          },
        }),
    );
    return withCors(await maybeCompressResponse(req, res), origin);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[gmcp] universal mcp error requestId=${requestId}`, err);
    return withCors(jsonError(500, "MCP request failed", requestId, { message }), origin);
  }
}

export function createMcpRoutes(deps: McpRouteDeps) {
  return {
    "/mcp": (req: Request, server: BunServer) =>
      handleUniversalMcpRequest(req, server, deps, false),
    "/mcp/ro": (req: Request, server: BunServer) =>
      handleUniversalMcpRequest(req, server, deps, true),
    "/mcp/:repoId": (req: Request, server: BunServer) =>
      handleRepoMcpRequest(req, server, deps, false),
    "/mcp/:repoId/ro": (req: Request, server: BunServer) =>
      handleRepoMcpRequest(req, server, deps, true),
  };
}
