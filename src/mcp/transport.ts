import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import type { McpServer } from "@modelcontextprotocol/server";
import type { AppConfig, RepoContext } from "../types.ts";
import type { AuditLog } from "../security/audit.ts";
import type { RepoEventBus } from "./events.ts";
import type { SnapshotStore } from "../store/snapshots.ts";
import type { GoalsStore } from "../store/goals.ts";
import type { SteerStore } from "../store/steer.ts";
import { createRepoMcpServer, type UniversalRepoSummary } from "./server-factory.ts";
import { mergeGitPolicy } from "../git/policy.ts";
import type { GitPolicyConfig } from "../git/types.ts";
import type { GitService } from "../git/service.ts";
import type { GitApprovalQueue } from "../git/approvals.ts";

export interface McpHandleOptions {
  config: AppConfig;
  repo: RepoContext;
  request: Request;
  serverName: string;
  serverVersion: string;
  requestId: string;
  audit?: AuditLog;
  events?: RepoEventBus;
  snapshots?: SnapshotStore;
  goals?: GoalsStore;
  steer?: SteerStore;
  universalMode?: boolean;
  universalRepos?: UniversalRepoSummary[];
  activeRepoId?: string | null;
  hasResolvedRepo?: boolean;
  ignoreDisabledTools?: boolean;
  gitService?: GitService;
  gitApprovals?: GitApprovalQueue;
  getGitPolicy?: () => Promise<GitPolicyConfig> | GitPolicyConfig;
}

/** Internal memory-safety ceiling for stateful MCP sessions. */
export const MAX_STATEFUL_SESSIONS = 100;
const STATEFUL_SWEEP_INTERVAL_MS = 30_000;

type SessionEntry = {
  transport: WebStandardStreamableHTTPServerTransport;
  server: McpServer;
  repoKey: string;
  lastSeenAt: number;
  inFlight: number;
  idleTimeoutMs: number;
};

const sessions = new Map<string, SessionEntry>();
let pendingInits = 0;
let sweepTimer: ReturnType<typeof setInterval> | null = null;

function ensureSweepTimer(): void {
  if (sweepTimer || sessions.size === 0) return;
  sweepTimer = setInterval(() => {
    void sweepIdleSessions();
  }, STATEFUL_SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
}

function stopSweepTimerIfEmpty(): void {
  if (sessions.size === 0 && sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}

function repoKey(repo: RepoContext): string {
  return `${repo.repoId}:${repo.readOnly ? "ro" : "rw"}`;
}

function getSessionIdFromRequest(request: Request): string | undefined {
  const value = request.headers.get("mcp-session-id")?.trim();
  return value ? value : undefined;
}

function getIdleTimeoutMs(config: AppConfig): number {
  const minutes = Math.max(1, config.limits.statefulSessionIdleMinutes ?? 30);
  return minutes * 60_000;
}

async function closeSession(sessionId: string): Promise<void> {
  const entry = sessions.get(sessionId);
  if (!entry) return;
  sessions.delete(sessionId);
  stopSweepTimerIfEmpty();
  try {
    await entry.transport.close();
  } catch {
    // ignore
  }
  try {
    await entry.server.close();
  } catch {
    // ignore
  }
}

/**
 * Expire stateful sessions that have no active in-flight requests and have been
 * idle longer than their configured idle timeout.
 *
 * Note: Only active non-GET requests (POST/DELETE) are counted as in-flight.
 * A long-lived GET SSE stream with no traffic for the idle time counts as idle.
 */
export async function sweepIdleSessions(nowMs = Date.now()): Promise<number> {
  const expired: string[] = [];
  for (const [id, entry] of sessions.entries()) {
    if (entry.inFlight === 0 && nowMs - entry.lastSeenAt > entry.idleTimeoutMs) {
      expired.push(id);
    }
  }
  if (expired.length > 0) {
    await Promise.all(expired.map((id) => closeSession(id)));
  }
  stopSweepTimerIfEmpty();
  return expired.length;
}

function findOldestIdleSessionId(): string | null {
  let oldestId: string | null = null;
  let oldestAt = Number.POSITIVE_INFINITY;
  for (const [id, entry] of sessions.entries()) {
    if (entry.inFlight === 0 && entry.lastSeenAt < oldestAt) {
      oldestAt = entry.lastSeenAt;
      oldestId = id;
    }
  }
  return oldestId;
}

async function createConnected(
  options: McpHandleOptions,
  onSessionRegistered?: () => void,
): Promise<{ transport: WebStandardStreamableHTTPServerTransport; server: McpServer }> {
  const ref: { server?: McpServer } = {};
  const isStateless = options.universalMode === true || options.config.mcpTransportMode === "stateless";
  const idleTimeoutMs = getIdleTimeoutMs(options.config);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: isStateless ? undefined : () => crypto.randomUUID(),
    enableJsonResponse: isStateless,
    onsessioninitialized: async (sessionId) => {
      if (!isStateless && ref.server) {
        sessions.set(sessionId, {
          transport,
          server: ref.server,
          repoKey: repoKey(options.repo),
          lastSeenAt: Date.now(),
          inFlight: 1,
          idleTimeoutMs,
        });
        onSessionRegistered?.();
        ensureSweepTimer();
      }
    },
    onsessionclosed: async (sessionId) => {
      await closeSession(sessionId);
    },
    maxRequestBodySize: options.config.limits.maxJsonBodyBytes,
  });

  const fwdProto = options.request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  const fwdHost = options.request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const reqOrigin = fwdProto === "https" && fwdHost
    ? `https://${fwdHost}`
    : (() => {
        try {
          const u = new URL(options.request.url);
          return u.protocol === "https:" ? u.origin : undefined;
        } catch {
          return undefined;
        }
      })();
  const publicBaseUrl = options.config.publicBaseUrl?.trim() || reqOrigin;

  const server = createRepoMcpServer({
    name: options.serverName,
    version: options.serverVersion,
    repo: options.repo,
    limits: options.config.limits,
    requestId: options.requestId,
    serverPort: options.config.port,
    ...(publicBaseUrl ? { publicBaseUrl } : {}),
    ...(options.audit ? { audit: options.audit } : {}),
    ...(options.events ? { events: options.events } : {}),
    ...(options.snapshots ? { snapshots: options.snapshots } : {}),
    ...(options.config.allowEditsWithoutBackup ? { allowEditsWithoutBackup: true } : {}),
    ...(options.goals ? { goals: options.goals } : {}),
    ...(options.steer ? { steer: options.steer } : {}),
    ...(options.universalMode !== undefined ? { universalMode: options.universalMode } : {}),
    ...(options.universalRepos ? { universalRepos: options.universalRepos } : {}),
    ...(options.activeRepoId !== undefined ? { activeRepoId: options.activeRepoId } : {}),
    ...(options.hasResolvedRepo !== undefined ? { hasResolvedRepo: options.hasResolvedRepo } : {}),
    ...(!options.ignoreDisabledTools && options.config.disabledTools?.length
      ? { disabledTools: options.config.disabledTools }
      : {}),
    gitPolicy: mergeGitPolicy(options.config.gitPolicy, options.repo.gitPolicyOverride),
    ...(options.getGitPolicy
      ? { getGitPolicy: options.getGitPolicy }
      : { getGitPolicy: () => mergeGitPolicy(options.config.gitPolicy, options.repo.gitPolicyOverride) }),
    ...(options.gitService ? { gitService: options.gitService } : {}),
    ...(options.gitApprovals ? { gitApprovals: options.gitApprovals } : {}),
  });
  ref.server = server;

  await server.connect(transport);
  return { transport, server };
}

async function bufferResponse(response: Response): Promise<Response> {
  // Buffer before closing stateless transport/server so the body isn't cut off.
  const body = await response.arrayBuffer();
  const headers = new Headers(response.headers);
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function sessionNotFoundResponse(message = "Session not found"): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: { code: -32001, message },
      id: null,
    },
    { status: 404 },
  );
}

function trackSseStreamInFlight(
  response: Response,
  entry: SessionEntry,
  onRelease: () => void,
): Response | null {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("text/event-stream") || !response.body) {
    return null;
  }
  const reader = response.body.getReader();
  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    onRelease();
  };
  const trackedBody = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          releaseOnce();
          controller.close();
          return;
        }
        entry.lastSeenAt = Date.now();
        controller.enqueue(value);
      } catch (err) {
        releaseOnce();
        controller.error(err);
      }
    },
    async cancel(reason) {
      releaseOnce();
      try {
        await reader.cancel(reason);
      } catch {
        // ignore
      }
    },
  });
  return new Response(trackedBody, {
    status: response.status,
    statusText: response.statusText,
    headers: new Headers(response.headers),
  });
}

export async function handleMcpRequest(options: McpHandleOptions): Promise<Response> {
  const mode = options.universalMode === true ? "stateless" : options.config.mcpTransportMode;
  const method = options.request.method.toUpperCase();
  const requestSessionId = getSessionIdFromRequest(options.request);

  // Per MCP Streamable HTTP spec, stateless servers do not offer a standalone
  // GET SSE stream or session DELETE. Returning 405 immediately prevents
  // buffering an infinite SSE stream inside bufferResponse().
  if (mode === "stateless" && (method === "GET" || method === "DELETE")) {
    return Response.json(
      {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed." },
        id: null,
      },
      {
        status: 405,
        headers: {
          Allow: "POST",
          "Content-Type": "application/json",
        },
      },
    );
  }

  if (mode === "stateful" && requestSessionId) {
    const entry = sessions.get(requestSessionId);
    if (!entry) {
      return sessionNotFoundResponse();
    }
    const now = Date.now();
    entry.idleTimeoutMs = getIdleTimeoutMs(options.config);
    if (entry.inFlight === 0 && now - entry.lastSeenAt > entry.idleTimeoutMs) {
      await closeSession(requestSessionId);
      return sessionNotFoundResponse();
    }
    if (entry.repoKey !== repoKey(options.repo)) {
      return sessionNotFoundResponse("Session does not belong to this repo route");
    }

    // Count only active requests (non-GET, e.g. POST/DELETE) as in-flight.
    // A long-lived GET SSE stream with no traffic for the idle time counts as
    // idle so it does not pin the session open indefinitely.
    // For stateful POST SSE responses (enableJsonResponse: false), keep inFlight
    // incremented until the response ReadableStream finishes or is cancelled.
    const countsAsInFlight = method !== "GET";
    entry.lastSeenAt = now;
    if (countsAsInFlight) {
      entry.inFlight++;
    }
    let releaseOnStreamEnd = false;
    const releaseInFlight = () => {
      if (countsAsInFlight) {
        entry.inFlight = Math.max(0, entry.inFlight - 1);
      }
      entry.lastSeenAt = Date.now();
    };
    try {
      // Reuse existing session transport/server. Do not close here.
      const response = await entry.transport.handleRequest(options.request);
      // Defensive cleanup for DELETE when onsessionclosed is not triggered by SDK.
      if (method === "DELETE") {
        await closeSession(requestSessionId);
      }
      if (countsAsInFlight) {
        const tracked = trackSseStreamInFlight(response, entry, releaseInFlight);
        if (tracked) {
          releaseOnStreamEnd = true;
          return tracked;
        }
      }
      return response;
    } finally {
      if (!releaseOnStreamEnd) {
        releaseInFlight();
      }
    }
  }

  // Enforce MAX_STATEFUL_SESSIONS cap before initializing a new stateful session.
  // Evict the oldest idle session first; refuse with 503 only if all 100 are in-flight.
  // Reserve pendingInits synchronously BEFORE any await so concurrent initialize
  // requests cannot interleave and overshoot the cap, and release it as soon as
  // onsessioninitialized registers the session (avoiding double-counting).
  let reservedInitSlot = false;
  const releaseInitSlot = () => {
    if (!reservedInitSlot) return;
    reservedInitSlot = false;
    pendingInits = Math.max(0, pendingInits - 1);
  };

  // Stateless mode (default) or stateful initialization request (no session id).
  let keepStatefulSession = false;
  let transport: WebStandardStreamableHTTPServerTransport | undefined;
  let server: McpServer | undefined;
  try {
    if (mode === "stateful" && !requestSessionId) {
      pendingInits++;
      reservedInitSlot = true;
      await sweepIdleSessions();
      while (sessions.size + pendingInits > MAX_STATEFUL_SESSIONS) {
        const victimId = findOldestIdleSessionId();
        if (victimId) {
          await closeSession(victimId);
        } else {
          return Response.json(
            {
              jsonrpc: "2.0",
              error: {
                code: -32000,
                message: "All stateful MCP sessions are currently busy; try again shortly.",
              },
              id: null,
            },
            { status: 503 },
          );
        }
      }
    }

    const connected = await createConnected(options, releaseInitSlot);
    transport = connected.transport;
    server = connected.server;
    const response = await transport.handleRequest(options.request);
    if (mode === "stateful" && transport.sessionId) {
      keepStatefulSession = true;
      const created = sessions.get(transport.sessionId);
      if (created) {
        created.lastSeenAt = Date.now();
        const tracked = trackSseStreamInFlight(response, created, () => {
          created.inFlight = Math.max(0, created.inFlight - 1);
          created.lastSeenAt = Date.now();
        });
        if (tracked) {
          return tracked;
        }
        created.inFlight = Math.max(0, created.inFlight - 1);
      }
      return response;
    }
    // Stateless: buffer fully, then close in finally.
    return await bufferResponse(response);
  } finally {
    releaseInitSlot();
    if (!keepStatefulSession && transport && server) {
      // Stateless: always close. Stateful init that did not produce a session: close.
      const sid = transport.sessionId;
      if (sid) {
        sessions.delete(sid);
        stopSweepTimerIfEmpty();
      }
      try {
        await transport.close();
      } catch {
        // ignore
      }
      try {
        await server.close();
      } catch {
        // ignore
      }
    }
  }
}

export async function closeAllSessions(): Promise<void> {
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
  const ids = [...sessions.keys()];
  await Promise.all(ids.map((id) => closeSession(id)));
}

export function getStatefulSessionCount(): number {
  return sessions.size;
}

export function _testGetSessionMeta(
  sessionId: string,
): { lastSeenAt: number; inFlight: number; idleTimeoutMs: number } | null {
  const entry = sessions.get(sessionId);
  if (!entry) return null;
  return {
    lastSeenAt: entry.lastSeenAt,
    inFlight: entry.inFlight,
    idleTimeoutMs: entry.idleTimeoutMs,
  };
}

export function _testSetSessionLastSeen(sessionId: string, lastSeenAt: number): void {
  const entry = sessions.get(sessionId);
  if (entry) entry.lastSeenAt = lastSeenAt;
}

export function _testSetSessionInFlight(sessionId: string, inFlight: number): void {
  const entry = sessions.get(sessionId);
  if (entry) entry.inFlight = Math.max(0, inFlight);
}

export function _testRegisterDummySession(
  sessionId: string,
  opts?: { lastSeenAt?: number; inFlight?: number; idleTimeoutMs?: number; repoKey?: string },
): void {
  sessions.set(sessionId, {
    transport: { close: async () => {} } as unknown as WebStandardStreamableHTTPServerTransport,
    server: { close: async () => {} } as unknown as McpServer,
    repoKey: opts?.repoKey ?? "dummy:rw",
    lastSeenAt: opts?.lastSeenAt ?? Date.now(),
    inFlight: opts?.inFlight ?? 0,
    idleTimeoutMs: opts?.idleTimeoutMs ?? 30 * 60_000,
  });
  ensureSweepTimer();
}
