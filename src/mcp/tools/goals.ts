import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { RepoContext } from "../../types.ts";
import type { ToolExecContext } from "./index.ts";
import { asErrorMessage, auditTool, textResult } from "./shared.ts";

const listGoalsSchema = z.object({
  status: z.enum(["all", "open", "completed"]).default("all").describe("Filter goals by status"),
  limit: z.number().int().min(1).max(200).default(50).describe("Maximum goals per page"),
  cursor: z.string().optional().describe("Pagination offset cursor from a previous call"),
});

const addGoalSchema = z.object({
  title: z.string().trim().min(1).max(200).describe("Short goal title"),
  note: z.string().max(4000).optional().describe("Optional goal details or acceptance criteria"),
});

const updateGoalSchema = z.object({
  id: z.string().min(1).describe("Goal ID"),
  title: z.string().trim().min(1).max(200).optional().describe("Updated title"),
  note: z.string().max(4000).optional().describe("Updated note"),
  status: z.enum(["open", "completed"]).optional().describe("Updated status"),
  expectedRevision: z.number().int().positive().optional().describe("Optimistic concurrency guard against stale revisions"),
});

const completeGoalSchema = z.object({
  id: z.string().min(1).optional().describe("Goal ID"),
  title: z.string().min(1).optional().describe("Goal title keyword (used if id is omitted)"),
});

const deleteGoalSchema = z.object({
  id: z.string().trim().min(1).describe("Goal ID to delete"),
});

export function registerGoalReadTools(
  server: McpServer,
  ctx: RepoContext,
  exec: ToolExecContext,
): void {
  server.registerTool(
    "list_goals",
    {
      description: "List persistent workspace-scoped goals with status filter and cursor pagination. Read-only.",
      inputSchema: listGoalsSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ status, limit, cursor }) => {
      const started = Date.now();
      const summary = `list_goals (${status})`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "list_goals", summary });
      try {
        if (!exec.goals) {
          const msg = "Goals store is not available";
          await auditTool(exec, ctx, "list_goals", started, false, summary, msg);
          return textResult(msg, true);
        }
        const res = await exec.goals.list(ctx.repoId, { status, limit, cursor });
        await auditTool(exec, ctx, "list_goals", started, true, summary);
        return textResult(JSON.stringify({ ok: true, repoId: ctx.repoId, ...res }, null, 2));
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "list_goals", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}

export function registerGoalWriteTools(
  server: McpServer,
  ctx: RepoContext,
  exec: ToolExecContext,
): void {
  server.registerTool(
    "add_goal",
    {
      description: "Create a persistent workspace-scoped goal (revision 1). Mutating; unavailable on read-only routes.",
      inputSchema: addGoalSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, note }) => {
      const started = Date.now();
      const summary = `add_goal ${title.slice(0, 60)}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "add_goal", summary });
      try {
        if (!exec.goals) {
          const msg = "Goals store is not available";
          await auditTool(exec, ctx, "add_goal", started, false, summary, msg);
          return textResult(msg, true);
        }
        const goal = await exec.goals.add(ctx.repoId, { title, note });
        exec.events?.notifyGoalsChanged(ctx.repoId);
        await auditTool(exec, ctx, "add_goal", started, true, summary);
        return textResult(JSON.stringify({ ok: true, goal }, null, 2));
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "add_goal", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  server.registerTool(
    "update_goal",
    {
      description: "Update an existing workspace goal with monotonic revision tracking and optional expectedRevision guard. Mutating.",
      inputSchema: updateGoalSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id, title, note, status, expectedRevision }) => {
      const started = Date.now();
      const summary = `update_goal ${id}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "update_goal", summary });
      try {
        if (!exec.goals) {
          const msg = "Goals store is not available";
          await auditTool(exec, ctx, "update_goal", started, false, summary, msg);
          return textResult(msg, true);
        }
        const res = await exec.goals.update(ctx.repoId, { id, title, note, status, expectedRevision });
        if (res.ok) exec.events?.notifyGoalsChanged(ctx.repoId);
        await auditTool(exec, ctx, "update_goal", started, res.ok, summary, res.error);
        return textResult(JSON.stringify(res, null, 2), !res.ok);
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "update_goal", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  server.registerTool(
    "complete_goal",
    {
      description: "Mark a workspace goal as completed by `id` or `title` keyword. Mutating.",
      inputSchema: completeGoalSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id, title }) => {
      const started = Date.now();
      const summary = `complete_goal ${id ?? title ?? ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "complete_goal", summary });
      try {
        if (!exec.goals) {
          const msg = "Goals store is not available";
          await auditTool(exec, ctx, "complete_goal", started, false, summary, msg);
          return textResult(msg, true);
        }
        const res = await exec.goals.complete(ctx.repoId, { id, title });
        if (res.ok) exec.events?.notifyGoalsChanged(ctx.repoId);
        await auditTool(exec, ctx, "complete_goal", started, res.ok, summary, res.error);
        return textResult(JSON.stringify(res, null, 2), !res.ok);
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "complete_goal", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  server.registerTool(
    "delete_goal",
    {
      description: "Delete a workspace goal by `id`. Mutating; unavailable on read-only routes.",
      inputSchema: deleteGoalSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const started = Date.now();
      const summary = `delete_goal ${id}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "delete_goal", summary });
      try {
        if (!exec.goals) {
          const msg = "Goals store is not available";
          await auditTool(exec, ctx, "delete_goal", started, false, summary, msg);
          return textResult(msg, true);
        }
        const res = await exec.goals.remove(ctx.repoId, id);
        if (res.ok) exec.events?.notifyGoalsChanged(ctx.repoId);
        await auditTool(exec, ctx, "delete_goal", started, res.ok, summary, res.error);
        return textResult(JSON.stringify(res, null, 2), !res.ok);
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "delete_goal", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}
