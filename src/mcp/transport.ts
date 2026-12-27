import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import type { McpServer } from "@modelcontextprotocol/server";
import type { AppConfig, RepoContext } from "../types.ts";
import type { AuditLog } from "../security/audit.ts";
import type { RepoEventBus } from "./events.ts";
import type { SnapshotStore } from "../store/snapshots.ts";
import type { GoalsStore } from "../store/goals.ts";
import type { SteerStore } from "../store/steer.ts";
import { createRepoMcpServer, type UniversalRepoSummary } from "./server-factory.ts";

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
}

type SessionEntry = {
  transport: WebStandardStreamableHTTPServerTransport;
  server: McpServer;
  repoKey: string;
};

const sessions = new Map<string, SessionEntry>();

function repoKey(repo: RepoContext): string {
  return `${repo.repoId}:${repo.readOnly ? "ro" : "rw"}`;
}

function getSessionIdFromRequest(request: Request): string | undefined {
  const value = request.headers.get("mcp-session-id")?.trim();
  return value ? value : undefined;
}

async function closeSession(sessionId: string): Promise<void> {
  const entry = sessions.get(sessionId);
  if (!entry) return;
  sessions.delete(sessionId);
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

async function createConnected(
  options: McpHandleOptions,
): Promise<{ transport: WebStandardStreamableHTTPServerTransport; server: McpServer }> {
  const ref: { server?: McpServer } = {};
  const isStateless = options.universalMode === true || options.config.mcpTransportMode === "stateless";
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: isStateless ? undefined : () => crypto.randomUUID(),
    enableJsonResponse: isStateless,
    onsessioninitialized: async (sessionId) => {
      if (!isStateless && ref.server) {
        sessions.set(sessionId, { transport, server: ref.server, repoKey: repoKey(options.repo) });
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
      return Response.json(
        {
          jsonrpc: "2.0",
          error: { code: -32001, message: "Session not found" },
          id: null,
        },
        { status: 404 },
      );
    }
    if (entry.repoKey !== repoKey(options.repo)) {
      return Response.json(
        {
          jsonrpc: "2.0",
          error: { code: -32001, message: "Session does not belong to this repo route" },
          id: null,
        },
        { status: 404 },
      );
    }
    // Reuse existing session transport/server. Do not close here.
    const response = await entry.transport.handleRequest(options.request);
    // Defensive cleanup for DELETE when onsessionclosed is not triggered by SDK.
    if (options.request.method.toUpperCase() === "DELETE") {
      await closeSession(requestSessionId);
    }
    return response;
  }

  // Stateless mode (default) or stateful initialization request (no session id).
  const { transport, server } = await createConnected(options);
  let keepStatefulSession = false;
  try {
    const response = await transport.handleRequest(options.request);
    if (mode === "stateful" && transport.sessionId) {
      keepStatefulSession = true;
      return response;
    }
    // Stateless: buffer fully, then close in finally.
    return await bufferResponse(response);
  } finally {
    if (!keepStatefulSession) {
      // Stateless: always close. Stateful init that did not produce a session: close.
      const sid = transport.sessionId;
      if (sid) {
        sessions.delete(sid);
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
  const ids = [...sessions.keys()];
  await Promise.all(ids.map((id) => closeSession(id)));
}
