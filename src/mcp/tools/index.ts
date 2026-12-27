import type { McpServer } from "@modelcontextprotocol/server";
import type { AppLimits, RepoContext } from "../../types.ts";
import type { AuditLog } from "../../security/audit.ts";
import type { RepoEventBus } from "../events.ts";
import type { SnapshotStore } from "../../store/snapshots.ts";
import { registerFsTools, registerFsWriteTools } from "./fs.ts";
import { registerSearchTools } from "./search.ts";
import { registerCmdTools } from "./cmd.ts";
import { registerGitTools } from "./git.ts";

export interface ToolExecContext {
  requestId: string;
  audit?: AuditLog;
  events?: RepoEventBus;
  snapshots?: SnapshotStore;
}

export function registerRepoTools(
  server: McpServer,
  ctx: RepoContext,
  limits: AppLimits,
  exec: ToolExecContext,
): void {
  // Read tools always available.
  registerFsTools(server, ctx, limits, exec);
  registerSearchTools(server, ctx, limits, exec);
  registerGitTools(server, ctx, limits, exec);

  // Mutating tools are hard-gated.
  if (!ctx.readOnly && ctx.allowWrite) {
    registerFsWriteTools(server, ctx, limits, exec);
  }
  if (!ctx.readOnly && ctx.allowShell) {
    registerCmdTools(server, ctx, limits, exec);
  }
}
