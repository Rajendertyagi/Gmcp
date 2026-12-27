import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { RepoContext } from "../../types.ts";
import type { ToolExecContext } from "./index.ts";
import { asErrorMessage, auditTool, textResult } from "./shared.ts";

export function registerSteerTools(
  server: McpServer,
  ctx: RepoContext,
  exec: ToolExecContext,
): void {
  server.registerTool(
    "check_notes",
    {
      description:
        "Read and acknowledge any queued mid-run user notes/steering instructions for this repo. Read-only (no repo files modified).",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async () => {
      const started = Date.now();
      const summary = "check_notes";
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "check_notes", summary });
      try {
        if (!exec.steer) {
          const msg = "Steer notes store is not available";
          await auditTool(exec, ctx, "check_notes", started, false, summary, msg);
          return textResult(msg, true);
        }
        const notes = await exec.steer.drainUnread(ctx.repoId, "check_notes");
        if (notes.length > 0) {
          exec.events?.notifySteerChanged(ctx.repoId);
        }
        await auditTool(exec, ctx, "check_notes", started, true, `${summary} (${notes.length})`);
        return textResult(
          JSON.stringify(
            {
              ok: true,
              repoId: ctx.repoId,
              drainedCount: notes.length,
              notes,
            },
            null,
            2,
          ),
        );
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "check_notes", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}
