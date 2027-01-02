import { z } from "zod";
import { diffRepoSnapshot, FileOpError, revertRepoSnapshot } from "../../store/file-ops.ts";
import type { RepoContext } from "../../types.ts";
import type { ToolExecContext, ToolRegistrar } from "./index.ts";
import { asErrorMessage, auditTool, textResult } from "./shared.ts";

const checkpointUndoSchema = z.object({
  action: z.enum(["list", "diff", "restore"]).describe("list/diff are read-only; restore requires write permissions"),
  id: z.string().min(1).optional().describe("Snapshot ID (required for diff and restore)"),
  path: z.string().optional().describe("Optional repo-relative path filter for list"),
  limit: z.number().int().min(1).max(50).default(20).describe("Maximum snapshots to list"),
  expectedCurrentSha256: z.string().optional().describe("Optional raw-byte SHA-256 guard of the current file before restore"),
  expectedCurrentExists: z.boolean().optional().describe("Optional existence guard of the current file before restore (e.g. false when deleted)"),
  force: z.boolean().optional().describe("Explicitly override conflict checks (never bypasses read-only or pausedWrites policy)"),
});

export function registerCheckpointTools(
  registerTool: ToolRegistrar,
  ctx: RepoContext,
  exec: ToolExecContext,
): void {
  registerTool(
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
    async ({ action, id, path: filterPath, limit, expectedCurrentSha256, expectedCurrentExists, force }) => {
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
          const res = await diffRepoSnapshot({
            snapshots: exec.snapshots,
            root: ctx.root,
            repoId: ctx.repoId,
            snapshotId: id,
          });
          await auditTool(exec, ctx, "checkpoint_undo", started, res.ok, summary, res.error);
          return textResult(JSON.stringify(res, null, 2), !res.ok);
        }

        // restore — routed through shared file-ops.ts (policy, conflict check, pre-revert backup, raw-byte restore)
        try {
          const res = await revertRepoSnapshot({
            policy: {
              repoId: ctx.repoId,
              root: ctx.root,
              allowWrite: ctx.allowWrite,
              pausedWrites: ctx.pausedWrites,
              readOnly: ctx.readOnly,
            },
            snapshotId: id,
            ...(expectedCurrentSha256 !== undefined ? { expectedCurrentSha256 } : {}),
            ...(expectedCurrentExists !== undefined ? { expectedCurrentExists } : {}),
            ...(force !== undefined ? { force } : {}),
            requireConflictGuard: true,
            snapshots: exec.snapshots,
            maintenance: exec.maintenance,
            allowEditsWithoutBackup: exec.allowEditsWithoutBackup,
            ...(exec.signal ? { signal: exec.signal } : {}),
          });
          await auditTool(exec, ctx, "checkpoint_undo", started, true, summary);
          return textResult(JSON.stringify(res, null, 2));
        } catch (err) {
          if (err instanceof FileOpError) {
            const payload = {
              ok: false,
              code: err.code,
              error: err.message,
              ...(err.conflict ? err.conflict : {}),
            };
            await auditTool(exec, ctx, "checkpoint_undo", started, false, summary, err.message);
            return textResult(JSON.stringify(payload, null, 2), true);
          }
          throw err;
        }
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
