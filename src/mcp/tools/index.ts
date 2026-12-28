import type { McpServer } from "@modelcontextprotocol/server";
import type { AppLimits, RepoContext } from "../../types.ts";
import type { AuditLog } from "../../security/audit.ts";
import type { RepoEventBus } from "../events.ts";
import type { SnapshotStore } from "../../store/snapshots.ts";
import type { GoalsStore } from "../../store/goals.ts";
import type { SteerStore } from "../../store/steer.ts";
import type { GitPolicyConfig } from "../../git/types.ts";
import type { GitService } from "../../git/service.ts";
import type { GitApprovalQueue } from "../../git/approvals.ts";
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

export interface ToolExecContext {
  requestId: string;
  serverPort?: number;
  audit?: AuditLog;
  events?: RepoEventBus;
  snapshots?: SnapshotStore;
  allowEditsWithoutBackup?: boolean;
  goals?: GoalsStore;
  steer?: SteerStore;
  gitPolicy?: GitPolicyConfig;
  getGitPolicy?: () => Promise<GitPolicyConfig> | GitPolicyConfig;
  gitService?: GitService;
  gitApprovals?: GitApprovalQueue;
}

export function registerRepoTools(
  server: McpServer,
  ctx: RepoContext,
  limits: AppLimits,
  exec: ToolExecContext,
): void {
  // Read tools always available (plus mixed checkpoint_undo, which hard-gates restore).
  registerWorkspaceTools(server, ctx, limits, exec);
  registerFsTools(server, ctx, limits, exec);
  registerOutlineTools(server, ctx, limits, exec);
  registerSearchTools(server, ctx, limits, exec);
  registerGitTools(server, ctx, limits, exec);
  registerCheckpointTools(server, ctx, exec);
  registerGoalReadTools(server, ctx, exec);
  registerSteerTools(server, ctx, exec);
  registerPanelReadTools(server, ctx, exec);
  registerMediaTools(server, ctx, limits, exec);

  // Panel display available on writable (non-/ro) routes.
  if (!ctx.readOnly && !ctx.pausedWrites) {
    registerShowInPanelTool(server, ctx, exec);
    registerWebDebugTools(server, ctx, limits, exec);
  }

  // Mutating tools are hard-gated.
  if (!ctx.readOnly && ctx.allowWrite) {
    registerFsWriteTools(server, ctx, limits, exec);
    registerGitWriteTools(server, ctx, limits, exec);
    registerGoalWriteTools(server, ctx, exec);
  }
  if (!ctx.readOnly && ctx.allowShell) {
    registerCmdTools(server, ctx, limits, exec);
    registerProcManageTools(server, ctx, limits, exec);
    registerOpenFileTool(server, ctx, exec);
  }
}
