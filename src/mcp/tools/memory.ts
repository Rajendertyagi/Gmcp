import type { RepoContext } from "../../types.ts";
import { DEFAULT_MEMORY_POLICY, MemoryError, repoScopeKey } from "../../store/memory.ts";
import type { MemoryScopeTarget, SqliteMemoryStore } from "../../store/sqlite/memory.ts";
import { redactString } from "../../security/redact.ts";
import { getToolPermissionDenial, type ToolExecContext, type ToolRegistrar } from "./index.ts";
import {
  serializeBoundedInspectResponse,
  serializeWithinUtf8Budget,
  toCompactSearchHit,
  toMemoryWriteReceipt,
} from "./memory/format.ts";
import {
  memoryContextSchema,
  memoryForgetSchema,
  memoryInspectSchema,
  memoryRememberSchema,
  memorySearchSchema,
  memoryUpdateSchema,
  parseMemoryDateInput,
} from "./memory/schemas.ts";
import { asErrorMessage, auditTool, textResult } from "./shared.ts";

export { parseMemoryDateInput } from "./memory/schemas.ts";

function formatMemoryError(err: unknown): string {
  if (err instanceof MemoryError) {
    return `${err.code}: ${redactString(err.message)}`;
  }
  return asErrorMessage(err);
}

function resolveScopeTarget(ctx: RepoContext): MemoryScopeTarget {
  if (!ctx.memoryGeneration || ctx.memoryGeneration.trim().length === 0) {
    throw new MemoryError(
      "MEMORY_SCOPE_REBIND",
      `Repository "${ctx.repoId}" is missing a captured memory scope generation; retry with fresh repo context.`,
    );
  }
  return {
    scopeKey: repoScopeKey(ctx.repoId),
    repoId: ctx.repoId,
    expectedGeneration: ctx.memoryGeneration,
  };
}

function getLiveMemoryStore(exec: ToolExecContext): SqliteMemoryStore {
  const store = exec.getMemory?.();
  if (!store) {
    throw new MemoryError("MEMORY_DISABLED", "Memory store is not available.");
  }
  return store;
}

function validateMemoryAccess(exec: ToolExecContext, ctx: RepoContext, toolName: string): void {
  if (exec.validateMemoryAccessSync) {
    exec.validateMemoryAccessSync(toolName, ctx);
    return;
  }
  const policy = exec.getMemoryPolicy?.() ?? DEFAULT_MEMORY_POLICY;
  if (!policy.enabled) {
    throw new MemoryError("MEMORY_DISABLED", "Memory is disabled by server configuration.");
  }
  const denial = getToolPermissionDenial(toolName, ctx);
  if (denial) {
    throw new MemoryError("MEMORY_VALIDATION", denial);
  }
  resolveScopeTarget(ctx);
}

export function registerMemoryReadTools(
  registerTool: ToolRegistrar,
  ctx: RepoContext,
  exec: ToolExecContext,
): void {
  registerTool(
    "memory_context",
    {
      description:
        "Bootstrap or resume work on this repository with a bounded memory context pack (recent handoffs, procedural rules, and relevant active memories). Read-only.",
      inputSchema: memoryContextSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, includeGlobal, maxChars, limit }) => {
      const started = Date.now();
      const summary = `memory_context (includeGlobal=${includeGlobal}, limit=${limit})`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "memory_context", summary });
      try {
        validateMemoryAccess(exec, ctx, "memory_context");
        const store = getLiveMemoryStore(exec);
        const target = resolveScopeTarget(ctx);
        const effectiveMaxChars =
          maxChars ?? exec.getMemoryPolicy?.().defaultMaxChars ?? DEFAULT_MEMORY_POLICY.defaultMaxChars;
        const pack = store.context(target, {
          ...(query !== undefined ? { query } : {}),
          includeGlobal,
          maxChars: effectiveMaxChars,
          limit,
        });
        const { payload, count } = serializeWithinUtf8Budget({
          items: pack.items,
          initialTruncated: pack.truncated,
          maxChars: effectiveMaxChars,
          buildEnvelope: (items, truncated) => ({
            ok: true,
            repoId: ctx.repoId,
            scopeKey: pack.scopeKey,
            includeGlobal: pack.includeGlobal,
            truncated,
            items,
          }),
        });
        await auditTool(exec, ctx, "memory_context", started, true, `${summary} items=${count}`);
        return textResult(payload);
      } catch (err) {
        const msg = formatMemoryError(err);
        await auditTool(exec, ctx, "memory_context", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  registerTool(
    "memory_search",
    {
      description:
        "Search active non-expired memories for this repository using FTS5 lexical ranking and optional filters. Returns compact bounded excerpts; call memory_inspect for full content. Read-only.",
      inputSchema: memorySearchSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, layer, kind, entity, tags, from, to, includeGlobal, limit }) => {
      const started = Date.now();
      const summary = `memory_search (layer=${layer ?? "any"}, kind=${kind ?? "any"}, limit=${limit})`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "memory_search", summary });
      try {
        validateMemoryAccess(exec, ctx, "memory_search");
        const fromMs = parseMemoryDateInput(from, "from") as number | undefined;
        const toMs = parseMemoryDateInput(to, "to") as number | undefined;
        if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
          throw new MemoryError("MEMORY_VALIDATION", "'from' cannot be later than 'to'.");
        }
        const store = getLiveMemoryStore(exec);
        const target = resolveScopeTarget(ctx);
        const hits = store.search(target, {
          ...(query !== undefined ? { query } : {}),
          ...(layer !== undefined ? { layer } : {}),
          ...(kind !== undefined ? { kind } : {}),
          ...(entity !== undefined ? { entity } : {}),
          ...(tags !== undefined ? { tags } : {}),
          ...(fromMs !== undefined ? { fromMs } : {}),
          ...(toMs !== undefined ? { toMs } : {}),
          includeGlobal,
          limit,
        });
        const compactHits = hits.map(toCompactSearchHit);
        const { payload, count } = serializeWithinUtf8Budget({
          items: compactHits,
          buildEnvelope: (included, truncated) => ({
            ok: true,
            repoId: ctx.repoId,
            scopeKey: target.scopeKey,
            count: included.length,
            truncated,
            hits: included,
          }),
        });
        await auditTool(exec, ctx, "memory_search", started, true, `${summary} hits=${count}`);
        return textResult(payload);
      } catch (err) {
        const msg = formatMemoryError(err);
        await auditTool(exec, ctx, "memory_search", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  registerTool(
    "memory_inspect",
    {
      description:
        "Inspect one scoped memory record by ID, with optional bounded version history. Inactive records (forgotten, expired, superseded) are excluded unless includeHistory=true. Read-only.",
      inputSchema: memoryInspectSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id, includeHistory, historyLimit, includeGlobal }) => {
      const started = Date.now();
      const summary = `memory_inspect (history=${includeHistory})`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "memory_inspect", summary });
      try {
        validateMemoryAccess(exec, ctx, "memory_inspect");
        const store = getLiveMemoryStore(exec);
        const target = resolveScopeTarget(ctx);
        const res = store.inspect(target, id, {
          includeHistory,
          historyLimit,
          includeGlobal,
        });
        const payload = serializeBoundedInspectResponse(
          ctx.repoId,
          res.entry,
          res.history,
          res.historyTruncated,
        );
        await auditTool(exec, ctx, "memory_inspect", started, true, `${summary} id=${res.entry.id}`);
        return textResult(payload);
      } catch (err) {
        const msg = formatMemoryError(err);
        await auditTool(exec, ctx, "memory_inspect", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}

export function registerMemoryWriteTools(
  registerTool: ToolRegistrar,
  ctx: RepoContext,
  exec: ToolExecContext,
): void {
  registerTool(
    "memory_remember",
    {
      description:
        "Persist a scoped memory or episodic handoff for this repository. Rejects obvious credentials and enforces scope quotas. Mutating; unavailable on read-only routes.",
      inputSchema: memoryRememberSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ layer, kind, title, content, tags, entity, sourceRef, confidence, importance, eventAt, expiresAt }) => {
      const started = Date.now();
      const summary = `memory_remember (${layer}/${kind})`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "memory_remember", summary });
      try {
        validateMemoryAccess(exec, ctx, "memory_remember");
        const eventMs = parseMemoryDateInput(eventAt, "eventAt") as number | undefined;
        const expiresMs = parseMemoryDateInput(expiresAt, "expiresAt") as number | undefined;
        const store = getLiveMemoryStore(exec);
        const target = resolveScopeTarget(ctx);
        const res = await store.remember(
          target,
          {
            layer,
            kind,
            title,
            content,
            ...(tags !== undefined ? { tags } : {}),
            ...(entity !== undefined ? { entity } : {}),
            ...(sourceRef !== undefined ? { sourceRef } : {}),
            confidence,
            importance,
            ...(eventMs !== undefined ? { eventMs } : {}),
            ...(expiresMs !== undefined ? { expiresMs } : {}),
          },
          Date.now(),
          {
            beforeWrite: () => validateMemoryAccess(exec, ctx, "memory_remember"),
          },
        );
        if (!res.deduplicated) {
          try {
            exec.events?.notifyMemoryChanged?.(ctx.repoId);
          } catch {
            // Notification failures must never falsify committed writes.
          }
        }
        await auditTool(
          exec,
          ctx,
          "memory_remember",
          started,
          true,
          `${summary} id=${res.entry.id} dedup=${res.deduplicated}`,
        );
        return textResult(
          JSON.stringify({
            ok: true,
            repoId: ctx.repoId,
            ...toMemoryWriteReceipt(res.entry),
            deduplicated: res.deduplicated,
          }),
        );
      } catch (err) {
        const msg = formatMemoryError(err);
        await auditTool(exec, ctx, "memory_remember", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  registerTool(
    "memory_update",
    {
      description:
        "Supersede an active repository memory using its expected current ID. Returns MEMORY_CONFLICT if stale or if updated content duplicates another active entry. Mutating.",
      inputSchema: memoryUpdateSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id, layer, kind, title, content, tags, entity, sourceRef, confidence, importance, eventAt, expiresAt }) => {
      const started = Date.now();
      const summary = "memory_update";
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "memory_update", summary });
      try {
        validateMemoryAccess(exec, ctx, "memory_update");
        const eventMs = parseMemoryDateInput(eventAt, "eventAt", true);
        const expiresMs = parseMemoryDateInput(expiresAt, "expiresAt", true);
        const store = getLiveMemoryStore(exec);
        const target = resolveScopeTarget(ctx);
        const res = await store.update(
          target,
          id,
          {
            ...(layer !== undefined ? { layer } : {}),
            ...(kind !== undefined ? { kind } : {}),
            ...(title !== undefined ? { title } : {}),
            ...(content !== undefined ? { content } : {}),
            ...(tags !== undefined ? { tags } : {}),
            ...(entity !== undefined ? { entity } : {}),
            ...(sourceRef !== undefined ? { sourceRef } : {}),
            ...(confidence !== undefined ? { confidence } : {}),
            ...(importance !== undefined ? { importance } : {}),
            ...(eventMs !== undefined ? { eventMs } : {}),
            ...(expiresMs !== undefined ? { expiresMs } : {}),
          },
          Date.now(),
          {
            beforeWrite: () => validateMemoryAccess(exec, ctx, "memory_update"),
          },
        );
        if (!res.unchanged) {
          try {
            exec.events?.notifyMemoryChanged?.(ctx.repoId);
          } catch {
            // Notification failures must never falsify committed writes.
          }
        }
        await auditTool(
          exec,
          ctx,
          "memory_update",
          started,
          true,
          `${summary} id=${res.entry.id} unchanged=${res.unchanged}`,
        );
        return textResult(
          JSON.stringify({
            ok: true,
            repoId: ctx.repoId,
            ...toMemoryWriteReceipt(res.entry),
            unchanged: res.unchanged,
            supersededId: res.supersededId,
          }),
        );
      } catch (err) {
        const msg = formatMemoryError(err);
        await auditTool(exec, ctx, "memory_update", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  registerTool(
    "memory_forget",
    {
      description:
        "Soft-forget an active repository memory by expected current ID so it is excluded from future recall. Retrying on an already-forgotten ID is idempotent. Mutating.",
      inputSchema: memoryForgetSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const started = Date.now();
      const summary = "memory_forget";
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "memory_forget", summary });
      try {
        validateMemoryAccess(exec, ctx, "memory_forget");
        const store = getLiveMemoryStore(exec);
        const target = resolveScopeTarget(ctx);
        const res = await store.forget(target, id, Date.now(), {
          beforeWrite: () => validateMemoryAccess(exec, ctx, "memory_forget"),
        });
        if (!res.alreadyForgotten) {
          try {
            exec.events?.notifyMemoryChanged?.(ctx.repoId);
          } catch {
            // Notification failures must never falsify committed writes.
          }
        }
        await auditTool(
          exec,
          ctx,
          "memory_forget",
          started,
          true,
          `${summary} id=${res.entry.id} alreadyForgotten=${res.alreadyForgotten}`,
        );
        return textResult(
          JSON.stringify({
            ok: true,
            repoId: ctx.repoId,
            ...toMemoryWriteReceipt(res.entry),
            alreadyForgotten: res.alreadyForgotten,
          }),
        );
      } catch (err) {
        const msg = formatMemoryError(err);
        await auditTool(exec, ctx, "memory_forget", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}
