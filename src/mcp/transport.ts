import { AsyncLocalStorage } from "node:async_hooks";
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
import type { MaintenanceController } from "../store/backup.ts";
import type { MemoryPolicyConfig } from "../store/memory.ts";
import type { SqliteMemoryStore } from "../store/sqlite/memory.ts";

export interface McpHandleOptions {
  config: AppConfig;
  repo: RepoContext;
  request: Request;
  serverName: string;
  serverVersion: string;
  requestId: string;
  signal?: AbortSignal;
  audit?: AuditLog;
  events?: RepoEventBus;
  snapshots?: SnapshotStore;
  goals?: GoalsStore;
  steer?: SteerStore;
  universalMode?: boolean;
  universalRepos?: UniversalRepoSummary[];
  universalToolError?: string;
  ignoreDisabledTools?: boolean;
  routePath?: string;
  grantKey?: string;
  parsedBody?: unknown;
  validateFreshInit?: () => Promise<{ valid: boolean; configFingerprint?: string }>;
  gitService?: GitService;
  gitApprovals?: GitApprovalQueue;
  getGitPolicy?: () => Promise<GitPolicyConfig> | GitPolicyConfig;
  maintenance?: MaintenanceController;
  getMemory?: () => SqliteMemoryStore | undefined;
  getMemoryPolicy?: () => MemoryPolicyConfig;
  validateMemoryAccessSync?: (toolName: string, ctx: RepoContext) => void;
}

/** Internal memory-safety ceiling for stateful MCP sessions. */
export const MAX_STATEFUL_SESSIONS = 100;
export const DEFAULT_LOOPBACK_GRANT_KEY = "loopback_open";
const STATEFUL_SWEEP_INTERVAL_MS = 30_000;

const requestContextStorage = new AsyncLocalStorage<{ requestId: string; signal?: AbortSignal }>();

type SessionEntry = {
  transport: WebStandardStreamableHTTPServerTransport;
  server: McpServer;
  repoId: string;
  routePath: string;
  grantKey: string;
  globalGeneration: number;
  repoGeneration: number;
  configFingerprint: string;
  lastSeenAt: number;
  inFlight: number;
  idleTimeoutMs: number;
  invalidated: boolean;
  closed: boolean;
};

const sessions = new Map<string, SessionEntry>();
let globalGeneration = 0;
const repoGenerations = new Map<string, number>();
let pendingInits = 0;
let sweepTimer: ReturnType<typeof setInterval> | null = null;
let currentSweepIntervalMs = STATEFUL_SWEEP_INTERVAL_MS;

function ensureSweepTimer(intervalMs?: number): void {
  const nextInterval = Math.max(1_000, intervalMs ?? currentSweepIntervalMs);
  if (sweepTimer && nextInterval !== currentSweepIntervalMs) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
  currentSweepIntervalMs = nextInterval;
  if (sweepTimer || sessions.size === 0) return;
  sweepTimer = setInterval(() => {
    void sweepIdleSessions();
  }, currentSweepIntervalMs);
  sweepTimer.unref?.();
}

export function updateStatefulSweepInterval(intervalMs: number): void {
  const nextInterval = Math.max(1_000, intervalMs);
  if (nextInterval === currentSweepIntervalMs) return;
  currentSweepIntervalMs = nextInterval;
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
    ensureSweepTimer(nextInterval);
  }
}

function stopSweepTimerIfEmpty(): void {
  if (sessions.size === 0 && sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}

function resolveRoutePath(options: McpHandleOptions): string {
  if (options.routePath) return options.routePath;
  if (options.universalMode) return options.repo.readOnly ? "/mcp/ro" : "/mcp";
  return `/mcp/${options.repo.repoId}${options.repo.readOnly ? "/ro" : ""}`;
}

function getRepoGeneration(repoId: string): number {
  return repoGenerations.get(repoId) ?? 0;
}

export function computeSessionFingerprint(config: AppConfig, repo: RepoContext): string {
  return JSON.stringify({
    mode: config.mcpTransportMode,
    allowEditsWithoutBackup: Boolean(config.allowEditsWithoutBackup),
    localAuthMode: config.localAuthMode,
    disabledTools: config.disabledTools ?? [],
    blockedCommandPatterns: config.blockedCommandPatterns ?? [],
    limits: config.limits,
    gitPolicy: config.gitPolicy,
    memory: config.memory,
    repo: {
      id: repo.repoId,
      root: repo.root,
      profile: repo.profile,
      readOnly: repo.readOnly,
      allowWrite: repo.allowWrite,
      allowShell: repo.allowShell,
      pausedWrites: Boolean(repo.pausedWrites),
      gitPolicyOverride: repo.gitPolicyOverride ?? null,
      memoryGeneration: repo.memoryGeneration ?? null,
    },
  });
}

function getSessionIdFromRequest(request: Request): string | undefined {
  const value = request.headers.get("mcp-session-id")?.trim();
  return value ? value : undefined;
}

function getIdleTimeoutMs(config: AppConfig): number {
  const minutes = Math.max(1, config.limits.statefulSessionIdleMinutes ?? 30);
  return minutes * 60_000;
}

async function finalizeClosedEntry(sessionId: string, entry: SessionEntry): Promise<void> {
  entry.invalidated = true;
  if (sessions.get(sessionId) === entry) {
    sessions.delete(sessionId);
  }
  stopSweepTimerIfEmpty();
  if (entry.closed) return;
  entry.closed = true;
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

async function closeSession(sessionId: string): Promise<void> {
  const entry = sessions.get(sessionId);
  if (!entry) return;
  await finalizeClosedEntry(sessionId, entry);
}

async function invalidateSessionEntry(sessionId: string): Promise<boolean> {
  const entry = sessions.get(sessionId);
  if (!entry) return false;
  const wasActive = !entry.invalidated;
  // Mark invalidated immediately so any new request to this session receives HTTP 404,
  // while keeping draining sessions tracked in `sessions` until inFlight reaches 0 so
  // MAX_STATEFUL_SESSIONS and closeAllSessions() shutdown cleanup account for them.
  entry.invalidated = true;
  if (entry.inFlight === 0) {
    await finalizeClosedEntry(sessionId, entry);
  }
  return wasActive;
}

/**
 * Invalidate all stateful sessions bound to a specific repository after a
 * successful repository configuration change. New requests immediately receive
 * HTTP 404 while in-flight operations complete safely with their existing context.
 */
export async function invalidateRepoSessions(repoId: string): Promise<number> {
  // Bump repo generation synchronously before any await so concurrent initializations
  // detect the invalidation even if they have not registered in `sessions` yet.
  repoGenerations.set(repoId, getRepoGeneration(repoId) + 1);
  const targetIds: string[] = [];
  for (const [id, entry] of sessions.entries()) {
    if (entry.repoId === repoId && !entry.invalidated) {
      targetIds.push(id);
    }
  }
  if (targetIds.length === 0) return 0;
  const results = await Promise.all(targetIds.map((id) => invalidateSessionEntry(id)));
  return results.filter(Boolean).length;
}

/**
 * Gracefully invalidate all stateful sessions after a global MCP-affecting
 * configuration change. In-flight operations finish safely before closing.
 */
export async function invalidateAllSessions(): Promise<number> {
  // Bump global generation synchronously before any await so concurrent initializations
  // detect the invalidation even if they have not registered in `sessions` yet.
  globalGeneration++;
  const ids: string[] = [];
  for (const [id, entry] of sessions.entries()) {
    if (!entry.invalidated) {
      ids.push(id);
    }
  }
  if (ids.length === 0) return 0;
  const results = await Promise.all(ids.map((id) => invalidateSessionEntry(id)));
  return results.filter(Boolean).length;
}

/**
 * Shared config-mutation invalidation hook. Invalidates stateful sessions only
 * when MCP-affecting global fields change; WebUI activeRepoId switches never
 * invalidate or redirect MCP sessions.
 */
export async function invalidateSessionsForConfigChange(
  prev: AppConfig,
  next: AppConfig,
): Promise<number> {
  const affectsMcp =
    prev.mcpTransportMode !== next.mcpTransportMode ||
    prev.allowEditsWithoutBackup !== next.allowEditsWithoutBackup ||
    prev.localAuthMode !== next.localAuthMode ||
    JSON.stringify(prev.disabledTools) !== JSON.stringify(next.disabledTools) ||
    JSON.stringify(prev.blockedCommandPatterns) !== JSON.stringify(next.blockedCommandPatterns) ||
    JSON.stringify(prev.limits) !== JSON.stringify(next.limits) ||
    JSON.stringify(prev.gitPolicy) !== JSON.stringify(next.gitPolicy) ||
    JSON.stringify(prev.memory) !== JSON.stringify(next.memory);
  if (!affectsMcp) return 0;
  return await invalidateAllSessions();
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
  initSnapshot: {
    routePath: string;
    globalGen: number;
    repoGen: number;
    configFingerprint: string;
  },
  onSessionRegistered?: (entry: SessionEntry) => void,
): Promise<{ transport: WebStandardStreamableHTTPServerTransport; server: McpServer }> {
  const ref: { server?: McpServer } = {};
  const isStateless = options.universalMode === true || options.config.mcpTransportMode === "stateless";
  const idleTimeoutMs = getIdleTimeoutMs(options.config);
  const grantKey = options.grantKey ?? DEFAULT_LOOPBACK_GRANT_KEY;
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: isStateless ? undefined : () => crypto.randomUUID(),
    enableJsonResponse: isStateless,
    onsessioninitialized: async (sessionId) => {
      if (!isStateless && ref.server) {
        let staleDuringInit =
          globalGeneration !== initSnapshot.globalGen ||
          getRepoGeneration(options.repo.repoId) !== initSnapshot.repoGen ||
          computeSessionFingerprint(options.config, options.repo) !== initSnapshot.configFingerprint;
        if (!staleDuringInit && options.validateFreshInit) {
          try {
            const check = await options.validateFreshInit();
            if (
              !check.valid ||
              (check.configFingerprint !== undefined && check.configFingerprint !== initSnapshot.configFingerprint)
            ) {
              staleDuringInit = true;
            }
          } catch {
            staleDuringInit = true;
          }
        }
        const entry: SessionEntry = {
          transport,
          server: ref.server,
          repoId: options.repo.repoId,
          routePath: initSnapshot.routePath,
          grantKey,
          globalGeneration: initSnapshot.globalGen,
          repoGeneration: initSnapshot.repoGen,
          configFingerprint: initSnapshot.configFingerprint,
          lastSeenAt: Date.now(),
          inFlight: 1,
          idleTimeoutMs,
          invalidated: staleDuringInit,
          closed: false,
        };
        sessions.set(sessionId, entry);
        onSessionRegistered?.(entry);
        ensureSweepTimer(options.config.limits.statefulSweepIntervalMs);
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
    getRequestId: () => requestContextStorage.getStore()?.requestId ?? options.requestId,
    ...(options.signal ? { signal: options.signal } : {}),
    getRequestSignal: () => requestContextStorage.getStore()?.signal ?? options.signal,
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
    ...(options.universalToolError !== undefined ? { universalToolError: options.universalToolError } : {}),
    ...(!options.ignoreDisabledTools && options.config.disabledTools?.length
      ? { disabledTools: options.config.disabledTools }
      : {}),
    gitPolicy: mergeGitPolicy(options.config.gitPolicy, options.repo.gitPolicyOverride),
    ...(options.getGitPolicy
      ? { getGitPolicy: options.getGitPolicy }
      : { getGitPolicy: () => mergeGitPolicy(options.config.gitPolicy, options.repo.gitPolicyOverride) }),
    ...(options.gitService ? { gitService: options.gitService } : {}),
    ...(options.gitApprovals ? { gitApprovals: options.gitApprovals } : {}),
    ...(options.maintenance ? { maintenance: options.maintenance } : {}),
    ...(options.getMemory ? { getMemory: options.getMemory } : {}),
    getMemoryPolicy: options.getMemoryPolicy ?? (() => options.config.memory),
    ...(options.validateMemoryAccessSync ? { validateMemoryAccessSync: options.validateMemoryAccessSync } : {}),
  });
  ref.server = server;

  await server.connect(transport);
  return { transport, server };
}

async function bufferResponse(response: Response): Promise<Response> {
  // Never buffer an SSE stream into memory (could hang indefinitely).
  const ct = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (ct.includes("text/event-stream")) {
    return response;
  }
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
  signal?: AbortSignal,
): Response | null {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("text/event-stream") || !response.body) {
    return null;
  }
  const reader = response.body.getReader();
  let released = false;
  const onAbort = () => {
    releaseOnce();
    void reader.cancel("client_aborted").catch(() => {});
  };
  const releaseOnce = () => {
    if (released) return;
    released = true;
    signal?.removeEventListener("abort", onAbort);
    onRelease();
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }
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

  if (mode === "stateless" && options.universalMode !== true && requestSessionId) {
    return sessionNotFoundResponse();
  }

  const routePath = resolveRoutePath(options);
  const grantKey = options.grantKey ?? DEFAULT_LOOPBACK_GRANT_KEY;
  const handleOpts = options.parsedBody !== undefined ? { parsedBody: options.parsedBody } : undefined;

  if (mode === "stateful" && requestSessionId) {
    const entry = sessions.get(requestSessionId);
    if (!entry || entry.invalidated || entry.closed) {
      return sessionNotFoundResponse();
    }
    if (entry.routePath !== routePath) {
      return sessionNotFoundResponse("Session does not belong to this endpoint");
    }
    if (entry.repoId !== options.repo.repoId) {
      return sessionNotFoundResponse("Session does not belong to this repository");
    }
    if (entry.grantKey !== grantKey) {
      return sessionNotFoundResponse("Session does not belong to this authorization grant");
    }
    const now = Date.now();
    entry.idleTimeoutMs = getIdleTimeoutMs(options.config);
    if (entry.inFlight === 0 && now - entry.lastSeenAt > entry.idleTimeoutMs) {
      await closeSession(requestSessionId);
      return sessionNotFoundResponse();
    }
    const currentFingerprint = computeSessionFingerprint(options.config, options.repo);
    if (
      entry.globalGeneration !== globalGeneration ||
      entry.repoGeneration !== getRepoGeneration(entry.repoId) ||
      entry.configFingerprint !== currentFingerprint
    ) {
      await invalidateSessionEntry(requestSessionId);
      return sessionNotFoundResponse("Session invalidated by configuration change");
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
      if (entry.invalidated && entry.inFlight === 0) {
        void finalizeClosedEntry(requestSessionId, entry);
      }
    };
    try {
      // Reuse existing session transport/server. Do not close here.
      const response = await requestContextStorage.run(
        { requestId: options.requestId, ...(options.signal ? { signal: options.signal } : {}) },
        () => entry.transport.handleRequest(options.request, handleOpts),
      );
      // Defensive cleanup for DELETE when onsessionclosed is not triggered by SDK.
      if (method === "DELETE") {
        await closeSession(requestSessionId);
      }
      if (countsAsInFlight) {
        const tracked = trackSseStreamInFlight(
          response,
          entry,
          releaseInFlight,
          options.signal ?? options.request.signal,
        );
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
  let registeredEntry: SessionEntry | undefined;
  const initSnapshot = {
    routePath,
    globalGen: globalGeneration,
    repoGen: getRepoGeneration(options.repo.repoId),
    configFingerprint: computeSessionFingerprint(options.config, options.repo),
  };
  try {
    if (mode === "stateful" && !requestSessionId) {
      const maxSessions = Math.max(1, options.config.limits.maxStatefulSessions ?? MAX_STATEFUL_SESSIONS);
      pendingInits++;
      reservedInitSlot = true;
      await sweepIdleSessions();
      while (sessions.size + pendingInits > maxSessions) {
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

    const connected = await createConnected(options, initSnapshot, (entry) => {
      registeredEntry = entry;
      releaseInitSlot();
    });
    transport = connected.transport;
    server = connected.server;
    const response = await requestContextStorage.run(
      { requestId: options.requestId, ...(options.signal ? { signal: options.signal } : {}) },
      () => transport!.handleRequest(options.request, handleOpts),
    );
    if (mode === "stateful" && transport.sessionId) {
      keepStatefulSession = true;
      const sid = transport.sessionId;
      const created = registeredEntry ?? sessions.get(sid);
      if (created) {
        if (
          globalGeneration !== initSnapshot.globalGen ||
          getRepoGeneration(options.repo.repoId) !== initSnapshot.repoGen ||
          computeSessionFingerprint(options.config, options.repo) !== initSnapshot.configFingerprint
        ) {
          created.invalidated = true;
        }
        created.lastSeenAt = Date.now();
        const finishInitInFlight = () => {
          created.inFlight = Math.max(0, created.inFlight - 1);
          created.lastSeenAt = Date.now();
          if (created.invalidated && created.inFlight === 0) {
            void finalizeClosedEntry(sid, created);
          }
        };
        const tracked = trackSseStreamInFlight(
          response,
          created,
          finishInitInFlight,
          options.signal ?? options.request.signal,
        );
        if (tracked) {
          return tracked;
        }
        finishInitInFlight();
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
  globalGeneration++;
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
): { lastSeenAt: number; inFlight: number; idleTimeoutMs: number; invalidated: boolean } | null {
  const entry = sessions.get(sessionId);
  if (!entry) return null;
  return {
    lastSeenAt: entry.lastSeenAt,
    inFlight: entry.inFlight,
    idleTimeoutMs: entry.idleTimeoutMs,
    invalidated: entry.invalidated,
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
  opts?: {
    lastSeenAt?: number;
    inFlight?: number;
    idleTimeoutMs?: number;
    repoId?: string;
    repoKey?: string;
    routePath?: string;
    grantKey?: string;
    invalidated?: boolean;
  },
): void {
  const rk = opts?.repoKey ?? `${opts?.repoId ?? "dummy"}:rw`;
  const rid = opts?.repoId ?? rk.split(":")[0] ?? "dummy";
  const rp = opts?.routePath ?? `/mcp/${rid}${rk.endsWith(":ro") ? "/ro" : ""}`;
  sessions.set(sessionId, {
    transport: { close: async () => {} } as unknown as WebStandardStreamableHTTPServerTransport,
    server: { close: async () => {} } as unknown as McpServer,
    repoId: rid,
    routePath: rp,
    grantKey: opts?.grantKey ?? DEFAULT_LOOPBACK_GRANT_KEY,
    globalGeneration,
    repoGeneration: getRepoGeneration(rid),
    configFingerprint: "",
    lastSeenAt: opts?.lastSeenAt ?? Date.now(),
    inFlight: opts?.inFlight ?? 0,
    idleTimeoutMs: opts?.idleTimeoutMs ?? 30 * 60_000,
    invalidated: opts?.invalidated ?? false,
    closed: false,
  });
  ensureSweepTimer();
}