import { createHash } from "node:crypto";
import { isJsonContentType, readRequestBody } from "@modelcontextprotocol/server";
import type { AppConfig, RepoContext } from "../types.ts";
import { checkRepoAvailability, toRepoContext } from "../repos/registry.ts";
import type { RepoRegistryStore } from "../repos/registry.ts";
import type { TokenStore } from "../auth/tokens.ts";
import type { AuditLog } from "../security/audit.ts";
import type { RepoEventBus } from "../mcp/events.ts";
import type { SnapshotStore } from "../store/snapshots.ts";
import type { GoalsStore } from "../store/goals.ts";
import type { SteerStore } from "../store/steer.ts";
import {
  computeSessionFingerprint,
  DEFAULT_LOOPBACK_GRANT_KEY,
  handleMcpRequest,
} from "../mcp/transport.ts";
import { getToolPermissionDenial } from "../mcp/tools/index.ts";
import { isDirectLoopback } from "./loopback.ts";
import { mergeGitPolicy } from "../git/policy.ts";
import type { GitService } from "../git/service.ts";
import type { GitApprovalQueue } from "../git/approvals.ts";
import { BackupRestoreError, type MaintenanceController } from "../store/backup.ts";
import { MemoryError } from "../store/memory.ts";
import type { SqliteMemoryStore } from "../store/sqlite/memory.ts";
import { canonicalizePathSync } from "../security/paths.ts";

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
  memory?: SqliteMemoryStore;
  gitService?: GitService;
  gitApprovals?: GitApprovalQueue;
  maintenance?: MaintenanceController;
}

function createLiveMemoryValidator(deps: McpRouteDeps, routeReadOnly: boolean) {
  return (toolName: string, capturedCtx: RepoContext): void => {
    if (!deps.config.memory.enabled) {
      throw new MemoryError("MEMORY_DISABLED", "Memory is disabled by server configuration.");
    }
    const resolved = deps.registry.getByIdWithMemoryGenerationSync(capturedCtx.repoId);
    if (!resolved || !resolved.repo.enabled) {
      throw new MemoryError(
        "MEMORY_NOT_FOUND",
        `Repository "${capturedCtx.repoId}" is unknown or disabled.`,
      );
    }
    const liveRoot = canonicalizePathSync(resolved.repo.path);
    if (liveRoot !== capturedCtx.root) {
      throw new MemoryError(
        "MEMORY_SCOPE_REBIND",
        `Repository "${capturedCtx.repoId}" root changed; retry with fresh repo context.`,
      );
    }
    if (
      !capturedCtx.memoryGeneration ||
      !resolved.memoryGeneration ||
      resolved.memoryGeneration !== capturedCtx.memoryGeneration
    ) {
      throw new MemoryError(
        "MEMORY_SCOPE_REBIND",
        `Repository "${capturedCtx.repoId}" memory scope generation changed; retry with fresh repo context.`,
      );
    }
    const liveCtx = toRepoContext(resolved.repo, routeReadOnly, resolved.memoryGeneration);
    const denial = getToolPermissionDenial(toolName, liveCtx, deps.config.disabledTools);
    if (denial) {
      throw new MemoryError("MEMORY_VALIDATION", denial);
    }
  };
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

export async function maybeCompressResponse(req: Request, res: Response, minBytes = GZIP_MIN_BYTES): Promise<Response> {
  const acceptEnc = req.headers.get("accept-encoding")?.toLowerCase() ?? "";
  if (!acceptEnc.includes("gzip")) return res;
  if (res.status < 200 || res.status >= 300) return res;
  if (res.headers.get("content-encoding")) return res;
  const ct = res.headers.get("content-type")?.toLowerCase() ?? "";
  if (!ct.includes("application/json")) return res;

  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength < Math.max(1, minBytes)) {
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

type JsonRpcId = string | number | null;

type ParsedMcpBodyResult =
  | {
      kind: "passthrough";
      method: string;
      protocolVersion: string;
      subscriptionsListen: boolean;
    }
  | {
      kind: "error";
      response: Response;
    }
  | {
      kind: "parsed";
      parsedBody: unknown;
      isBatch: boolean;
      method: string;
      protocolVersion: string;
      subscriptionsListen: boolean;
      id: JsonRpcId | undefined;
      toolName: string | undefined;
      hasValidArgsShape: boolean;
      rawRepoArg: unknown;
    };

function resolveGrantKey(
  allowLoopbackOpen: boolean,
  tokenResult?: { token: string; record: { refreshTokenId: string } },
): string {
  if (allowLoopbackOpen) {
    return DEFAULT_LOOPBACK_GRANT_KEY;
  }
  const refreshId = tokenResult?.record.refreshTokenId?.trim();
  if (refreshId) {
    return `grant:${refreshId}`;
  }
  const rawToken = tokenResult?.token ?? "";
  return `token:${createHash("sha256").update(rawToken).digest("hex")}`;
}

async function readAndParseMcpBody(
  req: Request,
  maxBytes: number,
  maxToolArgBytes?: number,
): Promise<ParsedMcpBodyResult> {
  const httpMethod = req.method.toUpperCase();
  const headerVersion = req.headers.get("mcp-protocol-version")?.trim() || "";

  // Let non-POST requests and non-JSON Content-Type pass through to the SDK
  // so standard 405 / 415 protocol responses are preserved.
  if (httpMethod !== "POST" || !isJsonContentType(req.headers.get("content-type"))) {
    return {
      kind: "passthrough",
      method: httpMethod,
      protocolVersion: headerVersion || "-",
      subscriptionsListen: false,
    };
  }

  // Single-pass streaming body read with byte-size limit enforced before parsing
  // (including chunked requests without Content-Length).
  const readResult = await readRequestBody(req, maxBytes);
  if (readResult.tooLarge) {
    return {
      kind: "error",
      response: Response.json(
        {
          jsonrpc: "2.0",
          error: { code: -32000, message: "Request body too large" },
          id: null,
        },
        { status: 413 },
      ),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readResult.text);
  } catch {
    return {
      kind: "error",
      response: Response.json(
        {
          jsonrpc: "2.0",
          error: { code: -32700, message: "Parse error: Invalid JSON" },
          id: null,
        },
        { status: 400 },
      ),
    };
  }

  const isBatch = Array.isArray(parsed);
  let method = httpMethod;
  let protocolVersion = headerVersion;
  let subscriptionsListen = false;
  let id: JsonRpcId | undefined;
  let toolName: string | undefined;
  let hasValidArgsShape = false;
  let rawRepoArg: unknown;

  const checkToolArgsCap = (
    item: unknown,
  ): Response | null => {
    if (maxToolArgBytes === undefined || !item || typeof item !== "object") return null;
    const obj = item as {
      id?: unknown;
      method?: unknown;
      params?: { arguments?: unknown };
    };
    if (obj.method !== "tools/call" || obj.params?.arguments === undefined) return null;
    const argBytes = Buffer.byteLength(JSON.stringify(obj.params.arguments), "utf8");
    if (argBytes > maxToolArgBytes) {
      const rpcId =
        typeof obj.id === "string" || typeof obj.id === "number" || obj.id === null ? obj.id : null;
      return Response.json(
        {
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: `Tool arguments too large (${argBytes} bytes exceeds maxToolArgBytes ${maxToolArgBytes})`,
          },
          id: rpcId,
        },
        { status: 413 },
      );
    }
    return null;
  };

  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const capErr = checkToolArgsCap(item);
      if (capErr) return { kind: "error", response: capErr };
    }
  } else if (parsed && typeof parsed === "object") {
    const capErr = checkToolArgsCap(parsed);
    if (capErr) return { kind: "error", response: capErr };

    const obj = parsed as {
      id?: unknown;
      method?: unknown;
      params?: {
        protocolVersion?: unknown;
        name?: unknown;
        arguments?: unknown;
      };
    };
    if (typeof obj.id === "string" || typeof obj.id === "number" || obj.id === null) {
      id = obj.id;
    }
    if (typeof obj.method === "string" && obj.method.trim()) {
      method = obj.method.trim();
    }
    if (
      method === "initialize" &&
      typeof obj.params?.protocolVersion === "string" &&
      obj.params.protocolVersion.trim()
    ) {
      protocolVersion = obj.params.protocolVersion.trim();
    }
    subscriptionsListen = method === "subscriptions/listen";
    if (method === "tools/call" && typeof obj.params?.name === "string") {
      toolName = obj.params.name;
      const rawArgs = obj.params.arguments;
      if (rawArgs === undefined) {
        hasValidArgsShape = true;
      } else if (rawArgs !== null && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
        hasValidArgsShape = true;
        rawRepoArg = (rawArgs as Record<string, unknown>).repo;
      }
    }
  }

  return {
    kind: "parsed",
    parsedBody: parsed,
    isBatch,
    method,
    protocolVersion: protocolVersion || "-",
    subscriptionsListen,
    id,
    toolName,
    hasValidArgsShape,
    rawRepoArg,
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
    requestTimeoutMs?: number;
    cancelGraceMs?: number;
    jsonRpcId?: JsonRpcId;
  },
  fn: (signal: AbortSignal) => Promise<T>,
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

  const abortController = new AbortController();
  const onAbort = () => {
    clientClosedEarly = true;
    console.warn(
      `[gmcp] mcp_client_closed requestId=${info.requestId} repo=${info.repoId} method=${rpcMethod} tool=${toolLabel} elapsedMs=${Date.now() - started}`,
    );
    if (!abortController.signal.aborted) {
      abortController.abort(req.signal.reason ?? new Error("Client disconnected"));
    }
  };
  if (req.signal.aborted) {
    onAbort();
  } else {
    req.signal.addEventListener("abort", onAbort, { once: true });
  }

  const timeoutMs =
    info.requestTimeoutMs !== undefined && req.method.toUpperCase() !== "GET" && !subscriptionsListen
      ? Math.max(1, info.requestTimeoutMs)
      : undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    const workPromise = fn(abortController.signal);
    let res: Response;
    if (timeoutMs !== undefined) {
      let timedOut = false;
      const timeoutPromise = new Promise<"timeout">((resolve) => {
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          console.warn(
            `[gmcp] mcp_request_timeout requestId=${info.requestId} repo=${info.repoId} method=${rpcMethod} tool=${toolLabel} timeoutMs=${timeoutMs}`,
          );
          if (!abortController.signal.aborted) {
            abortController.abort(new Error(`MCP request timed out after ${timeoutMs}ms`));
          }
          resolve("timeout");
        }, timeoutMs);
        if (typeof timeoutTimer.unref === "function") timeoutTimer.unref();
      });
      // Prevent unhandled rejection if the underlying work fails after timeout.
      const settledWork = workPromise.then(
        (response) => ({ kind: "response" as const, response }),
        (err) => ({ kind: "error" as const, err }),
      );
      const winner = await Promise.race([settledWork, timeoutPromise]);
      if (winner === "timeout" || timedOut) {
        const cancelGraceMs = Math.max(1, info.cancelGraceMs ?? 1500);
        // Wait up to cancelGraceMs for the aborted operation (e.g. child process termination or lock release)
        // to finish stopping before returning 504, and inspect the actual settlement outcome.
        const inspectSettledOutcome = async (
          outcome: { kind: "response"; response: T } | { kind: "error"; err: unknown },
        ): Promise<"cancelled" | "completed_after_timeout"> => {
          if (outcome.kind === "error") return "cancelled";
          const settledRes = outcome.response;
          if (settledRes.status >= 400) return "cancelled";
          const ct = (settledRes.headers.get("content-type") ?? "").toLowerCase();
          if (ct.includes("application/json")) {
            try {
              const payload = (await settledRes.clone().json()) as unknown;
              const isRpcErrorItem = (item: unknown): boolean => {
                if (!item || typeof item !== "object") return false;
                const rec = item as { error?: unknown; result?: { isError?: unknown } };
                return rec.error !== undefined || rec.result?.isError === true;
              };
              if (Array.isArray(payload)) {
                if (payload.length > 0 && payload.every(isRpcErrorItem)) return "cancelled";
              } else if (isRpcErrorItem(payload)) {
                return "cancelled";
              }
            } catch {
              // Unparseable 2xx body: treat conservatively as potentially completed.
            }
          }
          return "completed_after_timeout";
        };

        const cancelOutcome = await Promise.race([
          settledWork.then((outcome) => inspectSettledOutcome(outcome)),
          Bun.sleep(cancelGraceMs).then(() => "pending" as const),
        ]);
        if (cancelOutcome === "pending") {
          console.warn(
            `[gmcp] mcp_request_timeout_cancel_pending requestId=${info.requestId} repo=${info.repoId} method=${rpcMethod} tool=${toolLabel} timeoutMs=${timeoutMs} cancelGraceMs=${cancelGraceMs}`,
          );
        } else if (cancelOutcome === "completed_after_timeout") {
          console.warn(
            `[gmcp] mcp_request_timeout_completed_after_timeout requestId=${info.requestId} repo=${info.repoId} method=${rpcMethod} tool=${toolLabel} timeoutMs=${timeoutMs} cancelGraceMs=${cancelGraceMs}`,
          );
        }
        const message =
          cancelOutcome === "cancelled"
            ? `MCP request timed out after ${timeoutMs}ms`
            : cancelOutcome === "completed_after_timeout"
              ? `MCP request timed out after ${timeoutMs}ms; underlying operation completed after timeout`
              : `MCP request timed out after ${timeoutMs}ms; underlying operation did not finish cancelling within ${cancelGraceMs}ms and may still complete`;
        const data =
          cancelOutcome === "cancelled"
            ? { timedOut: true, cancelled: true, retrySafe: false }
            : cancelOutcome === "completed_after_timeout"
              ? { timedOut: true, cancelled: false, completedAfterTimeout: true, retrySafe: false }
              : { timedOut: true, cancelled: false, cancellationPending: true, retrySafe: false };
        res = Response.json(
          {
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message,
              data,
            },
            id: info.jsonRpcId ?? null,
          },
          { status: 504 },
        );
      } else if (winner.kind === "error") {
        throw winner.err;
      } else {
        res = winner.response;
      }
    } else {
      res = await workPromise;
    }
    status = res.status;
    return res;
  } finally {
    clearTimeout(slowTimer);
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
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
  let grantKey = DEFAULT_LOOPBACK_GRANT_KEY;
  if (!allowLoopbackOpen) {
    const tokenCheck = await deps.tokens.validateAccessToken(bearer, { repoId, readOnlyRoute: readOnly });
    if (!tokenCheck.ok) {
      console.warn(
        `[gmcp] mcp auth rejected requestId=${requestId} repoId=${repoId} readOnly=${readOnly} reason=${tokenCheck.reason}`,
      );
      return withCors(jsonError(401, "Unauthorized", requestId, { repoId }, { "www-authenticate": challenge }), origin);
    }
    grantKey = resolveGrantKey(false, tokenCheck);
  }

  // Read and parse the request body BEFORE capturing the repository snapshot so a
  // repository/config mutation during async body streaming cannot bind a new session
  // to a stale repository path or stale permissions.
  const bodyResult = await readAndParseMcpBody(
    req,
    deps.config.limits.maxJsonBodyBytes,
    deps.config.limits.maxToolArgBytes,
  );
  if (bodyResult.kind === "error") {
    return withCors(bodyResult.response, origin);
  }

  const resolved = await deps.registry.getByIdWithMemoryGeneration(repoId);
  const repo = resolved?.repo;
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

  const repoCtx = toRepoContext(repo, readOnly, resolved?.memoryGeneration);
  const routePath = `/mcp/${repoId}${readOnly ? "/ro" : ""}`;
  try {
    const res = await withMcpDiagnostics(
      req,
      {
        requestId,
        repoId,
        method: bodyResult.method,
        ...(bodyResult.kind === "parsed" && bodyResult.toolName ? { tool: bodyResult.toolName } : {}),
        ...(bodyResult.kind === "parsed" && bodyResult.id !== undefined ? { jsonRpcId: bodyResult.id } : {}),
        protocolVersion: bodyResult.protocolVersion,
        subscriptionsListen: bodyResult.subscriptionsListen,
        slowThresholdMs: deps.config.limits.httpSlowRequestThresholdMs,
        requestTimeoutMs: deps.config.limits.requestTimeoutMs,
      },
      (signal) =>
        handleMcpRequest({
          config: deps.config,
          repo: repoCtx,
          request: req,
          serverName: deps.serverName,
          serverVersion: deps.version,
          requestId,
          signal,
          routePath,
          grantKey,
          validateFreshInit: async () => {
            const latest = await deps.registry.getByIdWithMemoryGeneration(repoId);
            if (!latest || !latest.repo.enabled) return { valid: false };
            const latestAvail = await checkRepoAvailability(latest.repo);
            if (!latestAvail.available) return { valid: false };
            const latestCtx = toRepoContext(latest.repo, readOnly, latest.memoryGeneration);
            return {
              valid: true,
              configFingerprint: computeSessionFingerprint(deps.config, latestCtx),
            };
          },
          ...(bodyResult.kind === "parsed" ? { parsedBody: bodyResult.parsedBody } : {}),
          ...(deps.audit ? { audit: deps.audit } : {}),
          ...(deps.events ? { events: deps.events } : {}),
          ...(deps.snapshots ? { snapshots: deps.snapshots } : {}),
          ...(deps.goals ? { goals: deps.goals } : {}),
          ...(deps.steer ? { steer: deps.steer } : {}),
          ...(deps.gitService ? { gitService: deps.gitService } : {}),
          ...(deps.gitApprovals ? { gitApprovals: deps.gitApprovals } : {}),
          ...(deps.maintenance ? { maintenance: deps.maintenance } : {}),
          getMemory: () => deps.memory,
          getMemoryPolicy: () => deps.config.memory,
          validateMemoryAccessSync: createLiveMemoryValidator(deps, readOnly),
          getGitPolicy: async () => {
            const latest = await deps.registry.getById(repoId);
            return mergeGitPolicy(deps.config.gitPolicy, latest?.gitPolicyOverride);
          },
        }),
    );
    return withCors(await maybeCompressResponse(req, res, deps.config.limits.httpGzipMinBytes), origin);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[gmcp] mcp request error requestId=${requestId} repoId=${repoId}`, err);
    return withCors(jsonError(500, "MCP request failed", requestId, { repoId, message }), origin);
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
  let grantKey = DEFAULT_LOOPBACK_GRANT_KEY;
  if (!allowLoopbackOpen) {
    const tokenCheck = await deps.tokens.validateAccessToken(bearer, { repoId: null, readOnlyRoute: readOnly });
    if (!tokenCheck.ok) {
      console.warn(
        `[gmcp] universal mcp auth rejected requestId=${requestId} readOnly=${readOnly} reason=${tokenCheck.reason}`,
      );
      return withCors(jsonError(401, "Unauthorized", requestId, undefined, { "www-authenticate": challenge }), origin);
    }
    grantKey = resolveGrantKey(false, tokenCheck);
  }

  const bodyResult = await readAndParseMcpBody(
    req,
    deps.config.limits.maxJsonBodyBytes,
    deps.config.limits.maxToolArgBytes,
  );
  if (bodyResult.kind === "error") {
    return withCors(bodyResult.response, origin);
  }

  // Do not implement custom JSON-RPC batching; reject batch arrays cleanly on universal /mcp.
  if (bodyResult.kind === "parsed" && bodyResult.isBatch) {
    return withCors(
      Response.json(
        {
          jsonrpc: "2.0",
          error: {
            code: -32600,
            message: "Invalid Request: JSON-RPC batch requests are not supported on the universal /mcp endpoint.",
          },
          id: null,
        },
        { status: 400 },
      ),
      origin,
    );
  }

  const allRepos = (await deps.registry.get()).repos;
  const enabledRepos = allRepos.filter((r) => r.enabled);
  const universalRepos = enabledRepos.map((r) => ({
    id: r.id,
    name: r.name,
    profile: r.profile,
    pausedWrites: Boolean(r.pausedWrites),
    allowWrite: Boolean(r.allowWrite) && !r.pausedWrites,
    allowShell: Boolean(r.allowShell) && !r.pausedWrites,
  }));

  // Consistent universal catalog context for initialize, tools/list, and list_repos
  // — completely independent of WebUI activeRepoId or individual repo availability.
  // Repository tools are hard-blocked from ever executing against this synthetic context.
  let repoCtx: RepoContext = {
    repoId: "__universal__",
    root: "",
    profile: readOnly ? "readonly" : "power",
    readOnly,
    allowWrite: !readOnly,
    allowShell: !readOnly,
    pausedWrites: false,
  };

  // Resolve target repository and execution-time permissions for repo-scoped tools/call,
  // but ALWAYS delegate through the MCP SDK transport + server so HTTP Accept/Content-Type,
  // MCP-Protocol-Version, JSON-RPC 2.0 envelope, tool existence, and Zod schema validation
  // run first and preserve standard SDK protocol errors.
  let universalToolError: string | undefined;
  const isRepoScopedToolCall =
    bodyResult.kind === "parsed" &&
    bodyResult.method === "tools/call" &&
    typeof bodyResult.toolName === "string" &&
    bodyResult.toolName.length > 0 &&
    bodyResult.toolName !== "list_repos" &&
    bodyResult.hasValidArgsShape;

  if (isRepoScopedToolCall) {
    const toolName = bodyResult.toolName!;
    const requestedRepoId =
      typeof bodyResult.rawRepoArg === "string" ? bodyResult.rawRepoArg.trim() : "";

    if (!requestedRepoId) {
      universalToolError =
        "Missing required argument 'repo'. Call list_repos to list enabled repositories and pass repo:\"<id>\" explicitly.";
    } else {
      const resolved = await deps.registry.getByIdWithMemoryGeneration(requestedRepoId);
      const found = resolved?.repo;
      if (!found) {
        universalToolError = `Unknown repository "${requestedRepoId}". Call list_repos to list enabled repositories.`;
      } else if (!found.enabled) {
        universalToolError = `Repository "${requestedRepoId}" is disabled. Call list_repos to list enabled repositories.`;
      } else {
        const availability = await checkRepoAvailability(found);
        if (!availability.available) {
          universalToolError = `Repository "${requestedRepoId}" is unavailable: ${availability.reason ?? "unavailable"}.`;
        } else {
          const candidateCtx = toRepoContext(found, readOnly, resolved?.memoryGeneration);
          const permissionDenial = getToolPermissionDenial(toolName, candidateCtx, deps.config.disabledTools);
          if (permissionDenial) {
            universalToolError = permissionDenial;
          } else {
            repoCtx = candidateCtx;
          }
        }
      }
    }
  }

  const routePath = readOnly ? "/mcp/ro" : "/mcp";
  try {
    const res = await withMcpDiagnostics(
      req,
      {
        requestId,
        repoId: repoCtx.repoId,
        method: bodyResult.method,
        ...(bodyResult.kind === "parsed" && bodyResult.toolName ? { tool: bodyResult.toolName } : {}),
        ...(bodyResult.kind === "parsed" && bodyResult.id !== undefined ? { jsonRpcId: bodyResult.id } : {}),
        protocolVersion: bodyResult.protocolVersion,
        subscriptionsListen: bodyResult.subscriptionsListen,
        slowThresholdMs: deps.config.limits.httpSlowRequestThresholdMs,
        requestTimeoutMs: deps.config.limits.requestTimeoutMs,
      },
      (signal) =>
        handleMcpRequest({
          config: deps.config,
          repo: repoCtx,
          request: req,
          serverName: deps.serverName,
          serverVersion: deps.version,
          requestId,
          signal,
          routePath,
          grantKey,
          universalMode: true,
          universalRepos,
          ...(universalToolError !== undefined ? { universalToolError } : {}),
          ...(bodyResult.kind === "parsed" ? { parsedBody: bodyResult.parsedBody } : {}),
          ...(deps.audit ? { audit: deps.audit } : {}),
          ...(deps.events ? { events: deps.events } : {}),
          ...(deps.snapshots ? { snapshots: deps.snapshots } : {}),
          ...(deps.goals ? { goals: deps.goals } : {}),
          ...(deps.steer ? { steer: deps.steer } : {}),
          ...(deps.gitService ? { gitService: deps.gitService } : {}),
          ...(deps.gitApprovals ? { gitApprovals: deps.gitApprovals } : {}),
          ...(deps.maintenance ? { maintenance: deps.maintenance } : {}),
          getMemory: () => deps.memory,
          getMemoryPolicy: () => deps.config.memory,
          validateMemoryAccessSync: createLiveMemoryValidator(deps, readOnly),
          getGitPolicy: async () => {
            const latest = await deps.registry.getById(repoCtx.repoId);
            return mergeGitPolicy(deps.config.gitPolicy, latest?.gitPolicyOverride);
          },
        }),
    );
    return withCors(await maybeCompressResponse(req, res, deps.config.limits.httpGzipMinBytes), origin);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[gmcp] universal mcp error requestId=${requestId}`, err);
    return withCors(jsonError(500, "MCP request failed", requestId, { message }), origin);
  }
}

export function createMcpRoutes(deps: McpRouteDeps) {
  const wrap = (
    fn: (req: Request, server: BunServer) => Promise<Response>,
  ) => async (req: Request, server: BunServer): Promise<Response> => {
    if (req.method === "OPTIONS" || !deps.maintenance) {
      return fn(req, server);
    }
    try {
      return await deps.maintenance.runDbOperation(() => fn(req, server));
    } catch (err) {
      if (err instanceof BackupRestoreError && err.code === "MAINTENANCE_ACTIVE") {
        const origin = req.headers.get("origin");
        return withCors(
          Response.json(
            { ok: false, code: "MAINTENANCE_ACTIVE", error: "Server is undergoing storage maintenance. Retry shortly." },
            { status: 503, headers: { "Retry-After": "5" } },
          ),
          origin,
        );
      }
      throw err;
    }
  };

  return {
    "/mcp": wrap((req: Request, server: BunServer) =>
      handleUniversalMcpRequest(req, server, deps, false)),
    "/mcp/ro": wrap((req: Request, server: BunServer) =>
      handleUniversalMcpRequest(req, server, deps, true)),
    "/mcp/:repoId": wrap((req: Request, server: BunServer) =>
      handleRepoMcpRequest(req, server, deps, false)),
    "/mcp/:repoId/ro": wrap((req: Request, server: BunServer) =>
      handleRepoMcpRequest(req, server, deps, true)),
  };
}
