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
  MEMORY_MAX_SOURCE_REF_CHARS,
  MEMORY_MAX_TAGS,
  MEMORY_MAX_TAG_CHARS,
  MEMORY_MAX_TITLE_CHARS,
  MemoryError,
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
const ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2}))?$/;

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

const memoryRememberSchema = z.object({
  layer: z.enum(MEMORY_LAYERS).describe("Memory layer: episodic, semantic, procedural, or resource"),
  kind: z.enum(MEMORY_KINDS).default("note").describe("Memory kind: note or handoff (handoff requires layer='episodic')"),
  title: z.string().min(1).max(MEMORY_MAX_TITLE_CHARS * 2).describe("Concise memory title (1..160 chars after trim)"),
  content: z.string().min(1).max(MEMORY_MAX_CONTENT_BYTES).describe("Memory content (1..16384 UTF-8 bytes after trim; never store secrets)"),
  tags: z.array(z.string().max(MEMORY_MAX_TAG_CHARS)).max(MEMORY_MAX_TAGS).optional().describe("Optional tags (up to 12)"),
  entity: z.string().max(MEMORY_MAX_ENTITY_CHARS).optional().describe("Optional entity or subsystem name"),
  sourceRef: z.string().max(MEMORY_MAX_SOURCE_REF_CHARS).optional().describe("Optional source file/commit/issue reference"),
  confidence: z.number().int().min(0).max(100).default(80).describe("Confidence score in 0..100"),
  importance: z.number().int().min(0).max(100).default(50).describe("Importance score in 0..100"),
  eventAt: dateInputSchema.optional().describe("Optional event timestamp (ISO-8601 date/datetime or epoch ms)"),
  expiresAt: dateInputSchema.optional().describe("Optional expiry timestamp (ISO-8601 date/datetime or epoch ms)"),
});

const memoryUpdateSchema = z.object({
  id: z.string().trim().min(1).max(64).describe("Expected current active memory ID (optimistic concurrency guard)"),
  layer: z.enum(MEMORY_LAYERS).optional().describe("Updated memory layer"),
  kind: z.enum(MEMORY_KINDS).optional().describe("Updated memory kind"),
  title: z.string().min(1).max(MEMORY_MAX_TITLE_CHARS * 2).optional().describe("Updated title"),
  content: z.string().min(1).max(MEMORY_MAX_CONTENT_BYTES).optional().describe("Updated content (never store secrets)"),
  tags: z.array(z.string().max(MEMORY_MAX_TAG_CHARS)).max(MEMORY_MAX_TAGS).optional().describe("Replacement tag list"),
  entity: z.string().max(MEMORY_MAX_ENTITY_CHARS).nullable().optional().describe("Updated entity name (null to clear)"),
  sourceRef: z.string().max(MEMORY_MAX_SOURCE_REF_CHARS).nullable().optional().describe("Updated source reference (null to clear)"),
  confidence: z.number().int().min(0).max(100).optional().describe("Updated confidence score in 0..100"),
  importance: z.number().int().min(0).max(100).optional().describe("Updated importance score in 0..100"),
  eventAt: nullableDateInputSchema.optional().describe("Updated event timestamp (ISO-8601, epoch ms, or null to clear)"),
  expiresAt: nullableDateInputSchema.optional().describe("Updated expiry timestamp (ISO-8601, epoch ms, or null to clear)"),
});

const memoryForgetSchema = z.object({
  id: z.string().trim().min(1).max(64).describe("Expected current active memory ID to soft-forget"),
});

/**
 * Strictly parses an ISO-8601 date/datetime string (rejecting calendar rollovers
 * like 2026-02-30) or finite non-negative epoch milliseconds.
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
    if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0 || raw > MAX_EPOCH_MS) {
      throw new MemoryError(
        "MEMORY_VALIDATION",
        `${fieldName} must be a valid non-negative integer epoch timestamp in milliseconds.`,
      );
    }
    return raw;
  }
  const trimmed = raw.trim();
  const match = ISO_DATE_RE.exec(trimmed);
  if (!match) {
    throw new MemoryError(
      "MEMORY_VALIDATION",
      `${fieldName} must be a valid ISO-8601 date/datetime (YYYY-MM-DD or YYYY-MM-DDTHH:mm:ssZ) or epoch ms.`,
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const checkDate = new Date(Date.UTC(year, month - 1, day));
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== month - 1 ||
    checkDate.getUTCDate() !== day
  ) {
    throw new MemoryError("MEMORY_VALIDATION", `${fieldName} is not a valid calendar date.`);
  }
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] !== undefined ? Number(match[6]) : 0;
    const tz = match[8] ?? "Z";
    if (hour > 23 || minute > 59 || second > 59) {
      throw new MemoryError("MEMORY_VALIDATION", `${fieldName} contains an out-of-range time component.`);
    }
    if (tz !== "Z") {
      const tzHour = Number(tz.slice(1, 3));
      const tzMin = Number(tz.slice(4, 6));
      if (tzHour > 23 || tzMin > 59) {
        throw new MemoryError("MEMORY_VALIDATION", `${fieldName} contains an out-of-range timezone offset.`);
      }
    }
  }
  const parsedMs = Date.parse(match[4] !== undefined ? trimmed : `${trimmed}T00:00:00.000Z`);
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

function serializeBoundedSearchResponse(
  repoId: string,
  scopeKey: string,
  includeGlobal: boolean,
  hits: readonly MemorySearchHit[],
): string {
  const compactHits: Array<{
    id: string;
    scopeKey: string;
    repoId: string | null;
    layer: MemoryRecord["layer"];
    kind: MemoryRecord["kind"];
    title: string;
    snippet: string;
    tags: string[];
    entity: string | null;
    sourceRef: string | null;
    importance: number;
    confidence: number;
    createdMs: number;
    updatedMs: number;
    eventMs: number | null;
    expiresMs: number | null;
    score: number;
    stale: boolean;
  }> = [];

  let truncated = false;
  for (const hit of hits) {
    const candidate = {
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
    compactHits.push(candidate);
    const serialized = JSON.stringify({
      ok: true,
      repoId,
      scopeKey,
      includeGlobal,
      count: compactHits.length,
      truncated: false,
      hits: compactHits,
    });
    if (Buffer.byteLength(serialized, "utf8") > MEMORY_MAX_CONTEXT_BYTES) {
      compactHits.pop();
      truncated = true;
      break;
    }
  }

  return JSON.stringify({
    ok: true,
    repoId,
    scopeKey,
    includeGlobal,
    count: compactHits.length,
    truncated,
    hits: compactHits,
  });
}

function serializeBoundedInspectResponse(
  repoId: string,
  entry: MemoryRecord,
  rawHistory: readonly MemoryRecord[],
  initialHistoryTruncated: boolean,
): string {
  const historySummaries: Array<{
    id: string;
    status: MemoryRecord["status"];
    layer: MemoryRecord["layer"];
    kind: MemoryRecord["kind"];
    title: string;
    snippet: string;
    createdMs: number;
    updatedMs: number;
    supersedesId: string | null;
    importance: number;
    confidence: number;
  }> = [];

  let historyTruncated = initialHistoryTruncated;
  for (const item of rawHistory) {
    historySummaries.push({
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
    });
    const serialized = JSON.stringify({
      ok: true,
      repoId,
      entry,
      history: historySummaries,
      historyTruncated,
    });
    if (Buffer.byteLength(serialized, "utf8") > MEMORY_MAX_CONTEXT_BYTES) {
      historySummaries.pop();
      historyTruncated = true;
      break;
    }
  }

  return JSON.stringify({
    ok: true,
    repoId,
    entry,
    history: historySummaries,
    historyTruncated,
  });
}

function serializeBoundedContextResponse(
  repoId: string,
  pack: ReturnType<SqliteMemoryStore["context"]>,
): string {
  const items = [...pack.items];
  let truncated = pack.truncated;

  while (items.length > 0) {
    const serialized = JSON.stringify({
      ok: true,
      repoId,
      scopeKey: pack.scopeKey,
      includeGlobal: pack.includeGlobal,
      truncated,
      items,
    });
    if (Buffer.byteLength(serialized, "utf8") <= MEMORY_MAX_CONTEXT_BYTES) {
      return serialized;
    }
    items.pop();
    truncated = true;
  }

  return JSON.stringify({
    ok: true,
    repoId,
    scopeKey: pack.scopeKey,
    includeGlobal: pack.includeGlobal,
    truncated,
    items,
  });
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
        const payload = serializeBoundedContextResponse(ctx.repoId, pack);
        await auditTool(exec, ctx, "memory_context", started, true, `${summary} items=${pack.items.length}`);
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
        const policy = exec.getMemoryPolicy?.() ?? DEFAULT_MEMORY_POLICY;
        const effectiveIncludeGlobal = Boolean(includeGlobal && policy.allowSharedGlobal);
        const hits = store.search(target, {
          ...(query !== undefined ? { query } : {}),
          ...(layer !== undefined ? { layer } : {}),
          ...(kind !== undefined ? { kind } : {}),
          ...(entity !== undefined ? { entity } : {}),
          ...(tags !== undefined ? { tags } : {}),
          ...(fromMs !== undefined ? { fromMs } : {}),
          ...(toMs !== undefined ? { toMs } : {}),
          includeGlobal: effectiveIncludeGlobal,
          limit,
        });
        const payload = serializeBoundedSearchResponse(ctx.repoId, target.scopeKey, effectiveIncludeGlobal, hits);
        await auditTool(exec, ctx, "memory_search", started, true, `${summary} hits=${hits.length}`);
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
        return textResult(JSON.stringify({ ok: true, repoId: ctx.repoId, ...res }));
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
        return textResult(JSON.stringify({ ok: true, repoId: ctx.repoId, ...res }));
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
        return textResult(JSON.stringify({ ok: true, repoId: ctx.repoId, ...res }));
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
