import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/server";
import type { AppLimits, RepoContext } from "../types.ts";
import type { AuditLog } from "../security/audit.ts";
import type { RepoEventBus } from "./events.ts";
import type { SnapshotStore } from "../store/snapshots.ts";
import type { GoalsStore } from "../store/goals.ts";
import { formatSteerBlock, type SteerStore } from "../store/steer.ts";
import { registerRepoTools } from "./tools/index.ts";
import { buildServerIcons } from "../util/brand-icon.ts";
import type { GitPolicyConfig } from "../git/types.ts";
import type { GitService } from "../git/service.ts";
import type { GitApprovalQueue } from "../git/approvals.ts";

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
}

const MISSING_REPO_MESSAGE =
  "Missing required argument 'repo'. Call list_repos to list enabled repositories and pass repo:\"<id>\" explicitly.";

const repoArgField = z
  .string({ error: MISSING_REPO_MESSAGE })
  .trim()
  .min(1, MISSING_REPO_MESSAGE)
  .describe("Target repo ID (required on universal /mcp calls. Call list_repos to list available enabled repos.)");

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

  // Wrap registerTool once to apply optional universal `repo` param stripping,
  // automatic mid-run steer-note piggybacking, and SDK-level tool disabling.
  if (options.universalMode || options.steer || disabledSet.size > 0) {
    const origRegisterTool = server.registerTool.bind(server) as (
      name: string,
      config: Record<string, unknown>,
      cb: (args: Record<string, unknown>, extra: unknown) => unknown,
    ) => unknown;

    (server as unknown as { registerTool: typeof origRegisterTool }).registerTool = (name, config, cb) => {
      if (name === "list_repos") {
        return origRegisterTool(name, config, cb);
      }
      const schema = config.inputSchema;
      const wrappedSchema =
        options.universalMode && schema instanceof z.ZodObject ? schema.extend({ repo: repoArgField }) : schema;
      const wrappedConfig = options.universalMode ? { ...config, inputSchema: wrappedSchema } : config;
      const shouldPiggyback = Boolean(options.steer) && name !== "check_notes";
      const wrappedCb = async (args: Record<string, unknown>, extra: unknown) => {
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
        const cleanArgs =
          options.universalMode && args && typeof args === "object" && "repo" in args
            ? (() => {
                const { repo: _repo, ...rest } = args;
                return rest;
              })()
            : args;
        const result = await cb(cleanArgs, extra);
        if (!shouldPiggyback || !options.steer) return result;
        const notes = await options.steer.drainUnread(options.repo.repoId, name);
        if (notes.length === 0) return result;
        options.events?.notifySteerChanged(options.repo.repoId);
        const block = formatSteerBlock(notes);
        if (result && typeof result === "object" && Array.isArray((result as { content?: unknown[] }).content)) {
          const r = result as { content: Array<Record<string, unknown>>; [k: string]: unknown };
          return {
            ...r,
            content: [...r.content, { type: "text", text: block }],
          };
        }
        return result;
      };
      const registered = origRegisterTool(name, wrappedConfig, wrappedCb) as { disable?: () => void };
      if (disabledSet.has(name) && typeof registered?.disable === "function") {
        registered.disable();
      }
      return registered;
    };
  }

  const getRequestId = options.getRequestId;
  registerRepoTools(server, options.repo, options.limits, {
    get requestId() {
      return getRequestId ? getRequestId() : options.requestId;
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
  });
  return server;
}
