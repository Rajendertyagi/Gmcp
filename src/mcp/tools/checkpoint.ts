import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { RepoContext } from "../../types.ts";
import type { ToolExecContext } from "./index.ts";
import { asErrorMessage, auditTool, textResult } from "./shared.ts";

const checkpointUndoSchema = z.object({
  action: z.enum(["list", "diff", "restore"]).describe("list/diff are read-only; restore requires write permissions"),
  id: z.string().min(1).optional().describe("Snapshot ID (required for diff and restore)"),
  path: z.string().optional().describe("Optional repo-relative path filter for list"),
  limit: z.number().int().min(1).max(50).default(20).describe("Maximum snapshots to list"),
  expectedCurrentSha256: z.string().optional().describe("Optional SHA-256 guard of the current file before restore"),
});

export function registerCheckpointTools(
  server: McpServer,
  ctx: RepoContext,
  exec: ToolExecContext,
): void {
  server.registerTool(
    "checkpoint_undo",
    {
      description:
        "Inspect pre-edit snapshots (`list`, `diff` — read-only) or perform hash-verified rollback (`restore` — requires write permissions).",
      inputSchema: checkpointUndoSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ action, id, path: filterPath, limit, expectedCurrentSha256 }) => {
      const started = Date.now();
      const summary = `checkpoint_undo ${action}${id ? ` ${id}` : filterPath ? ` ${filterPath}` : ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "checkpoint_undo", summary });
      try {
        if (!exec.snapshots) {
          const msg = "Snapshot store is not available";
          await auditTool(exec, ctx, "checkpoint_undo", started, false, summary, msg);
          return textResult(msg, true);
        }

        if (action === "list") {
          const snapshots = await exec.snapshots.list(ctx.repoId, { path: filterPath, limit });
          await auditTool(exec, ctx, "checkpoint_undo", started, true, summary);
          return textResult(JSON.stringify({ ok: true, count: snapshots.length, snapshots }, null, 2));
        }

        if (!id) {
          const msg = `Snapshot id is required for action=${action}`;
          await auditTool(exec, ctx, "checkpoint_undo", started, false, summary, msg);
          return textResult(msg, true);
        }

        if (action === "diff") {
          const res = await exec.snapshots.diff(ctx.root, ctx.repoId, id);
          await auditTool(exec, ctx, "checkpoint_undo", started, res.ok, summary, res.error);
          return textResult(JSON.stringify(res, null, 2), !res.ok);
        }

        // restore — strictly gated on write permissions
        if (ctx.readOnly || !ctx.allowWrite || ctx.pausedWrites) {
          const msg = "restore requires write permissions (blocked on read-only, allowWrite=false, or pausedWrites)";
          await auditTool(exec, ctx, "checkpoint_undo", started, false, summary, msg);
          return textResult(msg, true);
        }

        const res = await exec.snapshots.revert(ctx.root, ctx.repoId, id, expectedCurrentSha256);
        await auditTool(exec, ctx, "checkpoint_undo", started, res.ok, summary, res.error);
        return textResult(JSON.stringify(res, null, 2), !res.ok);
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "checkpoint_undo", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}
