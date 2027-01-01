import { z } from "zod";
import type { RepoContext } from "../../types.ts";
import {
  DEFAULT_MEMORY_POLICY,
  MEMORY_KINDS,
  MEMORY_LAYERS,
  MEMORY_MAX_CONTENT_BYTES,
  MEMORY_MAX_CONTEXT_BYTES,
  MEMORY_MAX_CONTEXT_CHARS,
  MEMORY_MAX_ENTITY_CHARS,
  MEMORY_MAX_TAGS,
  MEMORY_MAX_TAG_CHARS,
  MEMORY_MAX_TITLE_CHARS,
  MemoryError,
  memoryRememberFieldsSchema,
  memoryUpdateFieldsSchema,
  repoScopeKey,
  type MemoryRecord,
  type MemorySearchHit,
} from "../../store/memory.ts";
import { MAX_QUERY_CHARS } from "../../store/memory-ranking.ts";
import type { MemoryScopeTarget, SqliteMemoryStore } from "../../store/sqlite/memory.ts";
import { redactString } from "../../security/redact.ts";
import { getToolPermissionDenial, type ToolExecContext, type ToolRegistrar } from "./index.ts";
import { asErrorMessage, auditTool, textResult } from "./shared.ts";

const MAX_EPOCH_MS = 8_640_000_000_000_000;
const isoDateOrDateTimeSchema = z.union([z.iso.datetime({ offset: true }), z.iso.date()]);
const epochMsSchema = z.number().int().min(0).max(MAX_EPOCH_MS);

const dateInputSchema = z.union([z.string(), z.number()]);
const nullableDateInputSchema = z.union([z.string(), z.number(), z.null()]);

const memoryContextSchema = z.object({
  query: z.string().max(MAX_QUERY_CHARS).optional().describe("Optional focus query to prioritize relevant memories"),
  includeGlobal: z.boolean().default(false).describe("Include admin-managed shared global memories when server policy allows"),
  maxChars: z.number().int().min(500).max(MEMORY_MAX_CONTEXT_CHARS).optional().describe("Maximum serialized character budget (500..16000)"),
  limit: z.number().int().min(1).max(24).default(16).describe("Maximum items in the returned context pack (1..24)"),
});

const memorySearchSchema = z.object({
  query: z.string().max(MAX_QUERY_CHARS).optional().describe("Optional lexical search query"),
  layer: z.enum(MEMORY_LAYERS).optional().describe("Filter by memory layer"),
  kind: z.enum(MEMORY_KINDS).optional().describe("Filter by memory kind (note or handoff)"),
  entity: z.string().max(MEMORY_MAX_ENTITY_CHARS).optional().describe("Filter by exact entity name (case-insensitive)"),
  tags: z.array(z.string().max(MEMORY_MAX_TAG_CHARS)).max(MEMORY_MAX_TAGS).optional().describe("Filter by required tags (all must match)"),
  from: dateInputSchema.optional().describe("Lower time bound (ISO-8601 date/datetime or epoch ms)"),
  to: dateInputSchema.optional().describe("Upper time bound (ISO-8601 date/datetime or epoch ms)"),
  includeGlobal: z.boolean().default(false).describe("Include admin-managed shared global memories when server policy allows"),
  limit: z.number().int().min(1).max(20).default(8).describe("Maximum search hits to return (1..20)"),
});

const memoryInspectSchema = z.object({
  id: z.string().trim().min(1).max(64).describe("Memory entry ID"),
  includeHistory: z.boolean().default(false).describe("Include bounded superseded version history (also allows inspecting inactive records)"),
  historyLimit: z.number().int().min(1).max(20).default(10).describe("Maximum historical versions to include when includeHistory=true (1..20)"),
  includeGlobal: z.boolean().default(false).describe("Allow inspecting a shared global memory ID when server policy allows"),
});

const memoryRememberSchema = memoryRememberFieldsSchema
  .omit({ eventMs: true, expiresMs: true })
  .extend({
    title: z.string().min(1).max(MEMORY_MAX_TITLE_CHARS * 2).describe("Concise memory title (1..160 chars after trim)"),
    content: z.string().min(1).max(MEMORY_MAX_CONTENT_BYTES).describe("Memory content (1..16384 UTF-8 bytes after trim; never store secrets)"),
    tags: z.array(z.string().max(MEMORY_MAX_TAG_CHARS)).max(MEMORY_MAX_TAGS).optional().describe("Optional tags (up to 12)"),
    eventAt: dateInputSchema.optional().describe("Optional event timestamp (ISO-8601 date/datetime or epoch ms)"),
    expiresAt: dateInputSchema.optional().describe("Optional expiry timestamp (ISO-8601 date/datetime or epoch ms)"),
  });

const memoryUpdateSchema = memoryUpdateFieldsSchema
  .omit({ eventMs: true, expiresMs: true })
  .extend({
    id: z.string().trim().min(1).max(64).describe("Expected current active memory ID (optimistic concurrency guard)"),
    title: z.string().min(1).max(MEMORY_MAX_TITLE_CHARS * 2).optional().describe("Updated title"),
    content: z.string().min(1).max(MEMORY_MAX_CONTENT_BYTES).optional().describe("Updated content (never store secrets)"),
    tags: z.array(z.string().max(MEMORY_MAX_TAG_CHARS)).max(MEMORY_MAX_TAGS).optional().describe("Replacement tag list"),
    eventAt: nullableDateInputSchema.optional().describe("Updated event timestamp (ISO-8601, epoch ms, or null to clear)"),
    expiresAt: nullableDateInputSchema.optional().describe("Updated expiry timestamp (ISO-8601, epoch ms, or null to clear)"),
  });

const memoryForgetSchema = z.object({
  id: z.string().trim().min(1).max(64).describe("Expected current active memory ID to soft-forget"),
});

/**
 * Strictly parses an ISO-8601 date/datetime string (using Zod v4's built-in ISO
 * validators, rejecting calendar rollovers like 2026-02-30) or finite non-negative epoch ms.
 */
export function parseMemoryDateInput(
  raw: string | number | null | undefined,
  fieldName: string,
  allowNull = false,
): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) {
    if (allowNull) return null;
    throw new MemoryError("MEMORY_VALIDATION", `${fieldName} cannot be null.`);
  }
  if (typeof raw === "number") {
    if (!epochMsSchema.safeParse(raw).success) {
      throw new MemoryError(
        "MEMORY_VALIDATION",
        `${fieldName} must be a valid non-negative integer epoch timestamp in milliseconds.`,
      );
    }
    return raw;
  }
  const trimmed = raw.trim();
  if (!isoDateOrDateTimeSchema.safeParse(trimmed).success) {
    throw new MemoryError(
      "MEMORY_VALIDATION",
      `${fieldName} must be a valid ISO-8601 date/datetime (YYYY-MM-DD or YYYY-MM-DDTHH:mm:ssZ) or epoch ms.`,
    );
  }
  const parsedMs = Date.parse(trimmed.includes("T") ? trimmed : `${trimmed}T00:00:00.000Z`);
  if (!Number.isFinite(parsedMs) || parsedMs < 0) {
    throw new MemoryError("MEMORY_VALIDATION", `${fieldName} could not be parsed as a valid timestamp.`);
  }
  return Math.trunc(parsedMs);
}

function buildCompactExcerpt(content: string, maxChars = 280): string {
  const collapsed = content.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function sliceWithoutSplitSurrogate(text: string, maxCodeUnits: number): string {
  if (maxCodeUnits <= 0) return "";
  if (maxCodeUnits >= text.length) return text;
  const code = text.charCodeAt(maxCodeUnits - 1);
  // Avoid cutting between a UTF-16 high surrogate (0xD800..0xDBFF) and its low surrogate
  const end = code >= 0xd800 && code <= 0xdbff ? maxCodeUnits - 1 : maxCodeUnits;
  return text.slice(0, end);
}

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

/**
 * Single O(N) UTF-8 budget serializer shared by memory_context, memory_search, and memory_inspect.
 * Serializes each list item once and accumulates UTF-8 bytes against the remaining envelope budget
 * so the final JSON payload is guaranteed <= maxBytes.
 */
function serializeWithinUtf8Budget<T>(options: {
  items: readonly T[];
  initialTruncated?: boolean;
  maxBytes?: number;
  buildEnvelope: (included: T[], truncated: boolean) => Record<string, unknown>;
}): { payload: string; count: number; truncated: boolean } {
  const maxBytes = options.maxBytes ?? MEMORY_MAX_CONTEXT_BYTES;
  // Reserve worst-case envelope overhead (truncated: true + max digits for count)
  const emptyWorstCase = JSON.stringify(options.buildEnvelope([], true));
  const countSlackBytes = Math.max(2, String(options.items.length).length);
  const baseBytes = Buffer.byteLength(emptyWorstCase, "utf8") + countSlackBytes;

  const included: T[] = [];
  let usedBytes = baseBytes;
  let truncated = options.initialTruncated ?? false;

  for (const item of options.items) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item), "utf8") + (included.length > 0 ? 1 : 0);
    if (usedBytes + itemBytes > maxBytes) {
      truncated = true;
      break;
    }
    included.push(item);
    usedBytes += itemBytes;
  }

  let payload = JSON.stringify(options.buildEnvelope(included, truncated));
  while (included.length > 0 && Buffer.byteLength(payload, "utf8") > maxBytes) {
    included.pop();
    truncated = true;
    payload = JSON.stringify(options.buildEnvelope(included, truncated));
  }

  return { payload, count: included.length, truncated };
}

function serializeBoundedInspectResponse(
  repoId: string,
  entry: MemoryRecord,
  rawHistory: readonly MemoryRecord[],
  initialHistoryTruncated: boolean,
): string {
  let boundedEntry = entry;
  let contentTruncated = false;

  const buildInspectEnvelope = (
    targetEntry: MemoryRecord,
    clipped: boolean,
    history: readonly Record<string, unknown>[],
    historyTruncated: boolean,
  ): Record<string, unknown> => ({
    ok: true,
    repoId,
    entry: targetEntry,
    ...(clipped ? { contentTruncated: true } : {}),
    history,
    historyTruncated,
  });

  // Ensure entry itself fits within MEMORY_MAX_CONTEXT_BYTES (handles 16 KiB raw content
  // expanding to 32-98 KiB after JSON escaping of quotes or control characters).
  const entryOnlyWorstCase = JSON.stringify(buildInspectEnvelope(boundedEntry, true, [], true));
  if (Buffer.byteLength(entryOnlyWorstCase, "utf8") > MEMORY_MAX_CONTEXT_BYTES) {
    let lo = 0;
    let hi = entry.content.length;
    let bestContent = "";
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const prefix = sliceWithoutSplitSurrogate(entry.content, mid);
      const candidateContent = prefix.length < entry.content.length ? `${prefix}…` : prefix;
      const candidateJson = JSON.stringify(
        buildInspectEnvelope({ ...entry, content: candidateContent }, true, [], true),
      );
      if (Buffer.byteLength(candidateJson, "utf8") <= MEMORY_MAX_CONTEXT_BYTES) {
        bestContent = candidateContent;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    boundedEntry = { ...entry, content: bestContent };
    contentTruncated = true;
  }

  const historySummaries = contentTruncated
    ? []
    : rawHistory.map((item) => ({
        id: item.id,
        status: item.status,
        layer: item.layer,
        kind: item.kind,
        title: item.title,
        snippet: buildCompactExcerpt(item.content, 280),
        createdMs: item.createdMs,
        updatedMs: item.updatedMs,
        supersedesId: item.supersedesId,
        importance: item.importance,
        confidence: item.confidence,
      }));

  const { payload } = serializeWithinUtf8Budget({
    items: historySummaries,
    initialTruncated: initialHistoryTruncated || (contentTruncated && rawHistory.length > 0),
    buildEnvelope: (history, historyTruncated) =>
      buildInspectEnvelope(boundedEntry, contentTruncated, history, historyTruncated),
  });

  return payload;
}

function toCompactSearchHit(hit: MemorySearchHit) {
  return {
    id: hit.entry.id,
    scopeKey: hit.entry.scopeKey,
    repoId: hit.entry.repoId,
    layer: hit.entry.layer,
    kind: hit.entry.kind,
    title: hit.entry.title,
    snippet: hit.snippet,
    tags: hit.entry.tags,
    entity: hit.entry.entity,
    sourceRef: hit.entry.sourceRef,
    importance: hit.entry.importance,
    confidence: hit.entry.confidence,
    createdMs: hit.entry.createdMs,
    updatedMs: hit.entry.updatedMs,
    eventMs: hit.entry.eventMs,
    expiresMs: hit.entry.expiresMs,
    score: hit.score,
    stale: hit.stale,
  };
}

function toMemoryWriteReceipt(entry: MemoryRecord) {
  return {
    id: entry.id,
    scopeKey: entry.scopeKey,
    status: entry.status,
    updatedMs: entry.updatedMs,
    byteSize: entry.byteSize,
    contentHash: entry.contentHash,
  };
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
        const pack = store.context(target, {
          ...(query !== undefined ? { query } : {}),
          includeGlobal,
          ...(maxChars !== undefined ? { maxChars } : {}),
          limit,
        });
        const { payload, count } = serializeWithinUtf8Budget({
          items: pack.items,
          initialTruncated: pack.truncated,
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
      const summary = `memory_inspect (id=${id.slice(0, 36)}, history=${includeHistory})`;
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
        await auditTool(exec, ctx, "memory_inspect", started, true, summary);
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
      const summary = `memory_update (id=${id.slice(0, 36)})`;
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
        await auditTool(
          exec,
          ctx,
          "memory_update",
          started,
          true,
          `${summary} newId=${res.entry.id} unchanged=${res.unchanged}`,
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
      const summary = `memory_forget (id=${id.slice(0, 36)})`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "memory_forget", summary });
      try {
        validateMemoryAccess(exec, ctx, "memory_forget");
        const store = getLiveMemoryStore(exec);
        const target = resolveScopeTarget(ctx);
        const res = await store.forget(target, id, Date.now(), {
          beforeWrite: () => validateMemoryAccess(exec, ctx, "memory_forget"),
        });
        await auditTool(
          exec,
          ctx,
          "memory_forget",
          started,
          true,
          `${summary} alreadyForgotten=${res.alreadyForgotten}`,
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
