import { z } from "zod";
import type { RepoContext } from "../../types.ts";
import type { ToolExecContext, ToolRegistrar } from "./index.ts";
import { asErrorMessage, auditTool, textResult } from "./shared.ts";

const checkNotesInputSchema = z.object({
  ackIds: z
    .array(z.string().trim().min(1))
    .optional()
    .describe(
      "Optional note IDs to explicitly acknowledge for this repository. Only previously shown notes belonging to this repository are acknowledged; repeated acknowledgement of the same ID is harmless.",
    ),
});

export function registerSteerTools(
  registerTool: ToolRegistrar,
  ctx: RepoContext,
  exec: ToolExecContext,
): void {
  registerTool(
    "check_notes",
    {
      description:
        "Retrieve unacknowledged mid-run user steering notes for this repo and optionally acknowledge specific previously shown notes by passing ackIds. No repository files are modified.",
      inputSchema: checkNotesInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const started = Date.now();
      const ackIds = args.ackIds ?? [];
      const summary = ackIds.length > 0 ? `check_notes (ack ${ackIds.length})` : "check_notes";
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "check_notes", summary });
      try {
        if (!exec.steer) {
          const msg = "Steer notes store is not available";
          await auditTool(exec, ctx, "check_notes", started, false, summary, msg);
          return textResult(msg, true);
        }
        const res = await exec.steer.checkAndAcknowledge(ctx.repoId, ackIds, "check_notes");
        if (res.changed) {
          try {
            exec.events?.notifySteerChanged(ctx.repoId);
          } catch (notifyErr) {
            console.warn("[gmcp] steer SSE notification failed:", notifyErr);
          }
        }
        await auditTool(
          exec,
          ctx,
          "check_notes",
          started,
          true,
          `${summary} -> acked=${res.ackedIds.length}, remaining=${res.notes.length}`,
        );
        const remainingIds = res.notes.map((n) => n.id);
        const instructions =
          remainingIds.length > 0
            ? `Unacknowledged steering notes remain. After reading and handling them, call check_notes with ackIds: ${JSON.stringify(remainingIds)}.`
            : "No unacknowledged steering notes remain for this repository.";
        return textResult(
          JSON.stringify(
            {
              ok: true,
              repoId: ctx.repoId,
              ackedIds: res.ackedIds,
              ...(res.alreadyAckedIds.length > 0 ? { alreadyAckedIds: res.alreadyAckedIds } : {}),
              ...(res.ignoredIds.length > 0 ? { ignoredIds: res.ignoredIds } : {}),
              remainingCount: res.notes.length,
              notes: res.notes,
              instructions,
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
