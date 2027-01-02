import type { CallToolResult, RegisteredTool, ServerContext, ToolAnnotations } from "@modelcontextprotocol/server";
import type { z } from "zod";
import type { AppLimits, RepoContext } from "../../types.ts";
import type { AuditLog } from "../../security/audit.ts";
import type { RepoEventBus } from "../events.ts";
import type { MaintenanceController } from "../../store/backup.ts";
import type { SnapshotStore } from "../../store/snapshots.ts";
import type { GoalsStore } from "../../store/goals.ts";
import type { SteerStore } from "../../store/steer.ts";
import type { GitPolicyConfig } from "../../git/types.ts";
import type { GitService } from "../../git/service.ts";
import type { GitApprovalQueue } from "../../git/approvals.ts";
import type { MemoryPolicyConfig } from "../../store/memory.ts";
import type { SqliteMemoryStore } from "../../store/sqlite/memory.ts";
import { registerFsTools, registerFsWriteTools } from "./fs.ts";
import { registerSearchTools } from "./search.ts";
import { registerCmdTools } from "./cmd.ts";
import { registerGitTools, registerGitWriteTools } from "./git.ts";
import { registerWorkspaceTools } from "./workspace.ts";
import { registerOutlineTools } from "./outline.ts";
import { registerCheckpointTools } from "./checkpoint.ts";
import { registerGoalReadTools, registerGoalWriteTools } from "./goals.ts";
import { registerSteerTools } from "./steer.ts";
import { registerProcManageTools } from "./proc.ts";
import { registerOpenFileTool, registerPanelReadTools, registerShowInPanelTool } from "./panel.ts";
import { registerWebDebugTools } from "./web-debug.ts";
import { registerMediaTools } from "./media.ts";
import { registerMemoryReadTools, registerMemoryWriteTools } from "./memory.ts";

export interface RepoToolConfig<TInput extends z.ZodObject<z.ZodRawShape>> {
  title?: string;
  description?: string;
  inputSchema: TInput;
  annotations?: ToolAnnotations;
}

export type ToolRegistrar = <TInput extends z.ZodObject<z.ZodRawShape>>(
  name: string,
  config: RepoToolConfig<TInput>,
  cb: (args: z.infer<TInput>, ctx: ServerContext) => CallToolResult | Promise<CallToolResult>,
) => RegisteredTool;

export interface ToolExecContext {
  requestId: string;
  signal?: AbortSignal | undefined;
  serverPort?: number;
  audit?: AuditLog;
  events?: RepoEventBus;
  snapshots?: SnapshotStore;
  maintenance?: MaintenanceController;
  allowEditsWithoutBackup?: boolean;
  goals?: GoalsStore;
  steer?: SteerStore;
  gitPolicy?: GitPolicyConfig;
  getGitPolicy?: () => Promise<GitPolicyConfig> | GitPolicyConfig;
  gitService?: GitService;
  gitApprovals?: GitApprovalQueue;
  getMemory?: () => SqliteMemoryStore | undefined;
  getMemoryPolicy?: () => MemoryPolicyConfig;
  validateMemoryAccessSync?: (toolName: string, ctx: RepoContext) => void;
}

const PANEL_ONLY_TOOLS = new Set(["show_in_panel", "web_debug"]);
const WRITE_GATED_TOOLS = new Set([
  "fs_write_batch",
  "fs_edit_file",
  "fs_manage",
  "git_commit",
  "add_goal",
  "update_goal",
  "complete_goal",
  "delete_goal",
  "memory_remember",
  "memory_update",
  "memory_forget",
]);
const SHELL_GATED_TOOLS = new Set(["run_cmd", "proc_manage", "open_file"]);

/**
 * Execution-time permission check mirroring registerRepoTools() gating.
 * Used by universal /mcp routing so the universal catalog stays consistent
 * while enforcing actual target repository permissions and global disabledTools.
 */
export function getToolPermissionDenial(
  toolName: string,
  ctx: RepoContext,
  disabledTools?: readonly string[],
): string | null {
  if (toolName !== "list_repos" && disabledTools?.includes(toolName)) {
    return `Tool "${toolName}" is disabled by server configuration.`;
  }
  if (PANEL_ONLY_TOOLS.has(toolName) && (ctx.readOnly || ctx.pausedWrites)) {
    return `Tool "${toolName}" is unavailable on repo "${ctx.repoId}" (read-only route or writes paused).`;
  }
  if (WRITE_GATED_TOOLS.has(toolName) && (ctx.readOnly || !ctx.allowWrite || ctx.pausedWrites)) {
    return `Tool "${toolName}" requires write permissions on repo "${ctx.repoId}" (blocked by read-only route, allowWrite=false, or pausedWrites).`;
  }
  if (SHELL_GATED_TOOLS.has(toolName) && (ctx.readOnly || !ctx.allowShell)) {
    return `Tool "${toolName}" requires shell permissions on repo "${ctx.repoId}" (blocked by read-only route, allowShell=false, or pausedWrites).`;
  }
  return null;
}

export function registerRepoTools(
  registerTool: ToolRegistrar,
  ctx: RepoContext,
  limits: AppLimits,
  exec: ToolExecContext,
): void {
  // Read tools always available (plus mixed checkpoint_undo, check_notes, and media tools).
  registerWorkspaceTools(registerTool, ctx, limits, exec);
  registerFsTools(registerTool, ctx, limits, exec);
  registerOutlineTools(registerTool, ctx, limits, exec);
  registerSearchTools(registerTool, ctx, limits, exec);
  registerGitTools(registerTool, ctx, limits, exec);
  registerCheckpointTools(registerTool, ctx, exec);
  registerGoalReadTools(registerTool, ctx, exec);
  registerMemoryReadTools(registerTool, ctx, exec);
  registerSteerTools(registerTool, ctx, exec);
  registerPanelReadTools(registerTool, ctx, exec);
  registerMediaTools(registerTool, ctx, limits, exec);

  // Panel display available on writable (non-/ro) routes.
  if (!ctx.readOnly && !ctx.pausedWrites) {
    registerShowInPanelTool(registerTool, ctx, exec);
    registerWebDebugTools(registerTool, ctx, limits, exec);
  }

  // Mutating tools are hard-gated.
  if (!ctx.readOnly && ctx.allowWrite && !ctx.pausedWrites) {
    registerFsWriteTools(registerTool, ctx, limits, exec);
    registerGitWriteTools(registerTool, ctx, limits, exec);
    registerGoalWriteTools(registerTool, ctx, exec);
    registerMemoryWriteTools(registerTool, ctx, exec);
  }
  if (!ctx.readOnly && ctx.allowShell) {
    registerCmdTools(registerTool, ctx, limits, exec);
    registerProcManageTools(registerTool, ctx, limits, exec);
    registerOpenFileTool(registerTool, ctx, exec);
  }
}
