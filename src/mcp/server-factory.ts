import { z } from "zod";
import { McpServer, type CallToolResult, type ServerContext } from "@modelcontextprotocol/server";
import type { AppLimits, RepoContext } from "../types.ts";
import type { AuditLog } from "../security/audit.ts";
import type { RepoEventBus } from "./events.ts";
import type { SnapshotStore } from "../store/snapshots.ts";
import type { GoalsStore } from "../store/goals.ts";
import { formatSteerBlock, type SteerStore } from "../store/steer.ts";
import { registerRepoTools, type RepoToolConfig, type ToolRegistrar } from "./tools/index.ts";
import { buildServerIcons } from "../util/brand-icon.ts";
import type { GitPolicyConfig } from "../git/types.ts";
import type { GitService } from "../git/service.ts";
import type { GitApprovalQueue } from "../git/approvals.ts";
import { BackupRestoreError, type MaintenanceController } from "../store/backup.ts";
import type { MemoryPolicyConfig } from "../store/memory.ts";
import type { SqliteMemoryStore } from "../store/sqlite/memory.ts";

export interface UniversalRepoSummary {
  id: string;
  name: string;
  profile: string;
  pausedWrites: boolean;
  allowWrite: boolean;
  allowShell: boolean;
}

export interface ServerBuildOptions {
  name: string;
  version: string;
  repo: RepoContext;
  limits: AppLimits;
  requestId: string;
  getRequestId?: () => string;
  signal?: AbortSignal;
  getRequestSignal?: () => AbortSignal | undefined;
  audit?: AuditLog;
  events?: RepoEventBus;
  snapshots?: SnapshotStore;
  allowEditsWithoutBackup?: boolean;
  goals?: GoalsStore;
  steer?: SteerStore;
  serverPort?: number;
  publicBaseUrl?: string;
  universalMode?: boolean;
  universalRepos?: UniversalRepoSummary[];
  universalToolError?: string;
  disabledTools?: string[];
  gitPolicy?: GitPolicyConfig;
  getGitPolicy?: () => Promise<GitPolicyConfig> | GitPolicyConfig;
  gitService?: GitService;
  gitApprovals?: GitApprovalQueue;
  maintenance?: MaintenanceController;
  getMemory?: () => SqliteMemoryStore | undefined;
  getMemoryPolicy?: () => MemoryPolicyConfig;
  validateMemoryAccessSync?: (toolName: string, ctx: RepoContext) => void;
}

const MISSING_REPO_MESSAGE =
  "Missing required argument 'repo'. Call list_repos to list enabled repositories and pass repo:\"<id>\" explicitly.";

const repoArgField = z
  .string({ error: MISSING_REPO_MESSAGE })
  .trim()
  .min(1, MISSING_REPO_MESSAGE)
  .describe("Target repo ID (required on universal /mcp calls. Call list_repos to list available enabled repos.)");

export async function appendSteerNotesToResult(
  result: CallToolResult,
  opts: {
    shouldPiggyback: boolean;
    steer?: SteerStore | undefined;
    events?: RepoEventBus | undefined;
    repoId: string;
    toolName: string;
  },
): Promise<CallToolResult> {
  const hasContentArray = Boolean(result && typeof result === "object" && Array.isArray(result.content));
  const hasStructuredOnly = Boolean(
    result &&
      typeof result === "object" &&
      result.content === undefined &&
      result.structuredContent !== undefined,
  );

  if (
    !opts.shouldPiggyback ||
    !opts.steer ||
    !result ||
    typeof result !== "object" ||
    result.isError === true ||
    (!hasContentArray && !hasStructuredOnly)
  ) {
    return result;
  }

  try {
    const { notes, changed } = await opts.steer.markShown(opts.repoId, opts.toolName);
    if (changed) {
      try {
        opts.events?.notifySteerChanged(opts.repoId);
      } catch (notifyErr) {
        console.warn("[gmcp] steer SSE notification failed:", notifyErr);
      }
    }
    if (notes.length === 0) return result;
    const block = formatSteerBlock(notes);
    const baseContent: CallToolResult["content"] = hasContentArray
      ? result.content
      : [{ type: "text" as const, text: JSON.stringify(result.structuredContent) }];
    return {
      ...result,
      content: [...baseContent, { type: "text" as const, text: block }],
    };
  } catch (steerErr) {
    // A steering persistence failure must never turn a successful repo operation into an error.
    console.warn("[gmcp] steer note delivery failed:", steerErr);
    return result;
  }
}

export function createRepoMcpServer(options: ServerBuildOptions): McpServer {
  const server = new McpServer(
    { name: options.name, version: options.version, icons: buildServerIcons(options.publicBaseUrl) },
    { capabilities: { logging: {}, tools: { listChanged: false } } },
  );

  if (options.universalMode) {
    const reposList = options.universalRepos ?? [];
    const routeReadOnly = options.repo.readOnly;

    server.registerTool(
      "list_repos",
      {
        description:
          "List enabled GMcp repositories available through the universal /mcp endpoint. Pass repo:\"<id>\" explicitly on every repository-scoped tool call.",
        inputSchema: z.object({}),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async () => ({
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                routeReadOnly,
                repos: reposList,
              },
              null,
              2,
            ),
          },
        ],
      }),
    );
  }

  const disabledSet = new Set(
    (options.disabledTools ?? []).filter((name) => name !== "list_repos"),
  );

  const registerTool: ToolRegistrar = <TInput extends z.ZodObject<z.ZodRawShape>>(
    name: string,
    config: RepoToolConfig<TInput>,
    cb: (args: z.infer<TInput>, ctx: ServerContext) => CallToolResult | Promise<CallToolResult>,
  ) => {
    const wrappedSchema = options.universalMode
      ? config.inputSchema.extend({ repo: repoArgField })
      : config.inputSchema;

    const shouldPiggyback =
      Boolean(options.steer) &&
      name !== "check_notes" &&
      options.repo.repoId !== "__universal__" &&
      Boolean(options.repo.root);

    const registered = server.registerTool(
      name,
      {
        ...config,
        inputSchema: wrappedSchema,
      },
      async (rawArgs, extra) => {
        if (options.universalMode) {
          if (options.universalToolError) {
            return {
              isError: true,
              content: [{ type: "text" as const, text: options.universalToolError }],
            };
          }
          // Defense-in-depth: never execute a repository tool against the synthetic
          // universal discovery context (repoId="__universal__" or empty root).
          if (options.repo.repoId === "__universal__" || !options.repo.root) {
            return {
              isError: true,
              content: [{ type: "text" as const, text: MISSING_REPO_MESSAGE }],
            };
          }
        }

        const cleanArgs = (() => {
          if (options.universalMode && rawArgs && typeof rawArgs === "object" && "repo" in rawArgs) {
            const { repo: _repo, ...rest } = rawArgs as Record<string, unknown>;
            return rest as z.infer<TInput>;
          }
          return rawArgs as z.infer<TInput>;
        })();

        const runTool = async (): Promise<CallToolResult> => {
          const activeSignal = options.getRequestSignal ? options.getRequestSignal() : options.signal;
          if (activeSignal?.aborted) {
            return {
              isError: true,
              content: [{ type: "text", text: "MCP request timed out or was aborted." }],
            };
          }
          const result = await cb(cleanArgs, extra);
          if (activeSignal?.aborted) {
            return result;
          }
          return appendSteerNotesToResult(result, {
            shouldPiggyback,
            steer: options.steer,
            events: options.events,
            repoId: options.repo.repoId,
            toolName: name,
          });
        };

        try {
          return options.maintenance
            ? await options.maintenance.runWithDbOpLease(runTool)
            : await runTool();
        } catch (err) {
          if (err instanceof BackupRestoreError && err.code === "MAINTENANCE_ACTIVE") {
            return {
              isError: true,
              content: [{ type: "text" as const, text: "Server is undergoing storage maintenance. Retry shortly." }],
            };
          }
          throw err;
        }
      },
    );

    if (disabledSet.has(name)) {
      registered.disable();
    }
    return registered;
  };

  const getRequestId = options.getRequestId;
  const getRequestSignal = options.getRequestSignal;
  registerRepoTools(registerTool, options.repo, options.limits, {
    get requestId() {
      return getRequestId ? getRequestId() : options.requestId;
    },
    get signal() {
      return getRequestSignal ? getRequestSignal() : options.signal;
    },
    ...(options.serverPort !== undefined ? { serverPort: options.serverPort } : {}),
    ...(options.audit ? { audit: options.audit } : {}),
    ...(options.events ? { events: options.events } : {}),
    ...(options.snapshots ? { snapshots: options.snapshots } : {}),
    ...(options.allowEditsWithoutBackup !== undefined ? { allowEditsWithoutBackup: options.allowEditsWithoutBackup } : {}),
    ...(options.goals ? { goals: options.goals } : {}),
    ...(options.steer ? { steer: options.steer } : {}),
    ...(options.gitPolicy ? { gitPolicy: options.gitPolicy } : {}),
    ...(options.getGitPolicy ? { getGitPolicy: options.getGitPolicy } : {}),
    ...(options.gitService ? { gitService: options.gitService } : {}),
    ...(options.gitApprovals ? { gitApprovals: options.gitApprovals } : {}),
    ...(options.maintenance ? { maintenance: options.maintenance } : {}),
    ...(options.getMemory ? { getMemory: options.getMemory } : {}),
    ...(options.getMemoryPolicy ? { getMemoryPolicy: options.getMemoryPolicy } : {}),
    ...(options.validateMemoryAccessSync ? { validateMemoryAccessSync: options.validateMemoryAccessSync } : {}),
  });
  return server;
}
