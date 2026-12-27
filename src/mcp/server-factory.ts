import { McpServer } from "@modelcontextprotocol/server";
import type { AppLimits, RepoContext } from "../types.ts";
import type { AuditLog } from "../security/audit.ts";
import type { RepoEventBus } from "./events.ts";
import type { SnapshotStore } from "../store/snapshots.ts";
import type { GoalsStore } from "../store/goals.ts";
import { registerRepoTools } from "./tools/index.ts";

export interface ServerBuildOptions {
  name: string;
  version: string;
  repo: RepoContext;
  limits: AppLimits;
  requestId: string;
  audit?: AuditLog;
  events?: RepoEventBus;
  snapshots?: SnapshotStore;
  goals?: GoalsStore;
  serverPort?: number;
}

export function createRepoMcpServer(options: ServerBuildOptions): McpServer {
  const server = new McpServer(
    { name: options.name, version: options.version },
    { capabilities: { logging: {}, tools: { listChanged: false } } },
  );
  registerRepoTools(server, options.repo, options.limits, {
    requestId: options.requestId,
    ...(options.serverPort !== undefined ? { serverPort: options.serverPort } : {}),
    ...(options.audit ? { audit: options.audit } : {}),
    ...(options.events ? { events: options.events } : {}),
    ...(options.snapshots ? { snapshots: options.snapshots } : {}),
    ...(options.goals ? { goals: options.goals } : {}),
  });
  return server;
}
