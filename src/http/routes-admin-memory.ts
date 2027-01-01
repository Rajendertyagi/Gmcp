import {
  formatMemoryContextPayload,
  MEMORY_CONTEXT_DEFAULT_LIMIT,
  toCompactSearchHit,
} from "../mcp/tools/memory/format.ts";
import {
  DEFAULT_MEMORY_POLICY,
  MemoryError,
  repoScopeKey,
} from "../store/memory.ts";
import type { MemoryScopeTarget, SqliteMemoryStore } from "../store/sqlite/memory.ts";
import { json, param, type AdminV2Context, type RouteMap } from "./admin-v2-shared.ts";
import {
  mapMemoryHttpError,
  MemoryUnavailableError,
  methodNotAllowed,
  readMemoryJsonBody,
} from "./memory/errors.ts";
import {
  adminMemoryCreateSchema,
  adminMemoryForgetSchema,
  adminMemoryPurgeSchema,
  adminMemoryUpdateSchema,
  parseAdminMemoryQuery,
  resolveOptionalDateMs,
  toAdminMemorySummary,
} from "./memory/schemas.ts";

const GLOBAL_TARGET: MemoryScopeTarget = { scopeKey: "global", repoId: null };

function requireMemoryStore(ctx: AdminV2Context): SqliteMemoryStore {
  const store = ctx.deps.memory;
  if (!store) {
    throw new MemoryUnavailableError();
  }
  return store;
}

async function resolveScope(
  ctx: AdminV2Context,
  store: SqliteMemoryStore,
  repoId: string | null,
  options: { requireGeneration?: string | undefined; mutation?: boolean },
): Promise<{ target: MemoryScopeTarget; memoryGeneration?: string }> {
  if (repoId === null) {
    return { target: GLOBAL_TARGET };
  }
  const repo = await ctx.deps.repos.getById(repoId);
  const currentGen = store.getRepoGeneration(repoId);
  if (!repo || !currentGen) {
    throw new MemoryError("MEMORY_NOT_FOUND", "Repository not found.");
  }
  if (options.mutation) {
    const expected = options.requireGeneration?.trim();
    if (!expected) {
      throw new MemoryError("MEMORY_VALIDATION", "expectedGeneration is required for repository memory mutations.");
    }
    return {
      target: { scopeKey: repoScopeKey(repoId), repoId, expectedGeneration: expected },
      memoryGeneration: currentGen,
    };
  }
  return {
    target: { scopeKey: repoScopeKey(repoId), repoId, expectedGeneration: currentGen },
    memoryGeneration: currentGen,
  };
}

function notifyRepoMemoryChanged(ctx: AdminV2Context, repoId: string | null): void {
  if (!repoId) return;
  try {
    ctx.deps.events.notifyMemoryChanged(repoId);
  } catch {
    // Notification failures must never falsify committed writes.
  }
}

async function recordAdminMemoryAudit(
  ctx: AdminV2Context,
  repoId: string | null,
  tool: string,
  startedMs: number,
  ok: boolean,
  summary: string,
  error?: string,
): Promise<void> {
  try {
    await ctx.deps.audit.append({
      ts: new Date().toISOString(),
      requestId: `admin-memory-${Bun.randomUUIDv7()}`,
      event: "admin_memory",
      repoId: repoId ?? "global",
      tool,
      summary,
      ok,
      durationMs: Math.max(0, Date.now() - startedMs),
      ...(error ? { error } : {}),
    });
  } catch {
    // Audit logging errors must not mask committed responses.
  }
}

function rejectReservedPurgeId(id: string | undefined): Response | null {
  if (!id) return json({ ok: false, code: "MEMORY_VALIDATION", error: "Missing memory id." }, 400);
  if (id === "purge") return methodNotAllowed("POST");
  return null;
}

export function createAdminMemoryRoutes(ctx: AdminV2Context): RouteMap {
  const handleCollectionGet = async (req: Request, repoId: string | null): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    try {
      const store = requireMemoryStore(ctx);
      const { target, memoryGeneration } = await resolveScope(ctx, store, repoId, { mutation: false });
      const q = parseAdminMemoryQuery(new URL(req.url));
      const scopeMeta = {
        ok: true,
        scopeKey: target.scopeKey,
        repoId,
        ...(memoryGeneration !== undefined ? { memoryGeneration } : {}),
      };

      if (q.view === "stats") {
        return json({ ...scopeMeta, stats: store.getStats(target), policy: ctx.deps.config.memory });
      }
      if (q.view === "context") {
        const effectiveMaxChars =
          q.maxChars ?? ctx.deps.config.memory?.defaultMaxChars ?? DEFAULT_MEMORY_POLICY.defaultMaxChars;
        const allowGlobal = Boolean(ctx.deps.config.memory?.allowSharedGlobal);
        const pack = store.context(target, {
          ...(q.query !== undefined ? { query: q.query } : {}),
          includeGlobal: repoId !== null && allowGlobal ? q.includeGlobal : false,
          maxChars: effectiveMaxChars,
          limit: q.limit ?? MEMORY_CONTEXT_DEFAULT_LIMIT,
        });
        const formatted = formatMemoryContextPayload({
          repoId,
          scopeKey: pack.scopeKey,
          includeGlobal: pack.includeGlobal,
          items: pack.items,
          initialTruncated: pack.truncated,
          maxChars: effectiveMaxChars,
        });
        return json({
          ...scopeMeta,
          includeGlobal: pack.includeGlobal,
          items: formatted.items,
          truncated: formatted.truncated,
          charCount: formatted.charCount,
          byteCount: formatted.byteCount,
          mcpPayload: formatted.payload,
        });
      }
      if (q.view === "search") {
        const hits = store.search(target, {
          ...(q.query !== undefined ? { query: q.query } : {}),
          ...(q.layer !== undefined ? { layer: q.layer } : {}),
          ...(q.kind !== undefined ? { kind: q.kind } : {}),
          ...(q.entity !== undefined ? { entity: q.entity } : {}),
          ...(q.tags !== undefined ? { tags: q.tags } : {}),
          ...(q.fromMs !== undefined ? { fromMs: q.fromMs } : {}),
          ...(q.toMs !== undefined ? { toMs: q.toMs } : {}),
          includeGlobal: repoId !== null ? q.includeGlobal : false,
          limit: q.limit ?? 20,
        });
        const compactHits = hits.map(toCompactSearchHit);
        return json({
          ...scopeMeta,
          view: "search",
          count: compactHits.length,
          hits: compactHits,
          ...(q.includeStats ? { stats: store.getStats(target), policy: ctx.deps.config.memory } : {}),
        });
      }

      const limit = q.limit ?? 25;
      const res = store.list(target, {
        ...(q.status !== undefined ? { status: q.status } : {}),
        ...(q.layer !== undefined ? { layer: q.layer } : {}),
        ...(q.kind !== undefined ? { kind: q.kind } : {}),
        ...(q.entity !== undefined ? { entity: q.entity } : {}),
        ...(q.tags !== undefined ? { tags: q.tags } : {}),
        includeExpired: q.includeExpired,
        ...(q.expiredOnly ? { expiredOnly: true } : {}),
        limit,
        offset: q.offset,
      });
      return json({
        ...scopeMeta,
        view: "list",
        items: res.items.map(toAdminMemorySummary),
        total: res.total,
        limit,
        offset: q.offset,
        hasMore: q.offset + res.items.length < res.total,
        ...(q.includeStats ? { stats: store.getStats(target), policy: ctx.deps.config.memory } : {}),
      });
    } catch (err) {
      return mapMemoryHttpError(err);
    }
  };

  const handleCreatePost = async (req: Request, repoId: string | null): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const started = Date.now();
    try {
      const store = requireMemoryStore(ctx);
      const rawBody = await readMemoryJsonBody(req, ctx.deps.config.limits.maxJsonBodyBytes);
      const parsed = adminMemoryCreateSchema.safeParse(rawBody);
      if (!parsed.success) {
        return json({ ok: false, code: "MEMORY_VALIDATION", error: "Invalid memory create payload.", issues: parsed.error.issues }, 400);
      }
      const d = parsed.data;
      const eventMs = resolveOptionalDateMs(d.eventMs, d.eventAt, "eventAt", true);
      const expiresMs = resolveOptionalDateMs(d.expiresMs, d.expiresAt, "expiresAt", true);
      const { target, memoryGeneration } = await resolveScope(ctx, store, repoId, {
        mutation: true,
        requireGeneration: d.expectedGeneration,
      });
      const res = await store.remember(target, {
        layer: d.layer,
        kind: d.kind,
        title: d.title,
        content: d.content,
        ...(d.tags !== undefined ? { tags: d.tags } : {}),
        ...(d.entity !== undefined ? { entity: d.entity } : {}),
        ...(d.sourceRef !== undefined ? { sourceRef: d.sourceRef } : {}),
        importance: d.importance,
        confidence: d.confidence,
        ...(eventMs !== undefined ? { eventMs } : {}),
        ...(expiresMs !== undefined ? { expiresMs } : {}),
      });
      if (!res.deduplicated) notifyRepoMemoryChanged(ctx, repoId);
      await recordAdminMemoryAudit(ctx, repoId, "admin_memory_create", started, true, `id=${res.entry.id} dedup=${res.deduplicated}`);
      return json(
        {
          ok: true,
          scopeKey: target.scopeKey,
          repoId,
          ...(memoryGeneration !== undefined ? { memoryGeneration } : {}),
          entry: res.entry,
          deduplicated: res.deduplicated,
        },
        res.deduplicated ? 200 : 201,
      );
    } catch (err) {
      const resp = mapMemoryHttpError(err);
      await recordAdminMemoryAudit(ctx, repoId, "admin_memory_create", started, false, "admin_memory_create", `status=${resp.status}`);
      return resp;
    }
  };

  const handleItemGet = async (req: Request, repoId: string | null): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const id = param(req, "id");
    const blocked = rejectReservedPurgeId(id);
    if (blocked) return blocked;
    try {
      const store = requireMemoryStore(ctx);
      const { target, memoryGeneration } = await resolveScope(ctx, store, repoId, { mutation: false });
      const sp = new URL(req.url).searchParams;
      const includeHistory = sp.get("includeHistory")?.trim().toLowerCase() !== "false";
      const historyLimitRaw = sp.get("historyLimit");
      let historyLimit = 20;
      if (historyLimitRaw !== null && historyLimitRaw.trim() !== "") {
        const n = Number(historyLimitRaw);
        if (!Number.isInteger(n) || n < 1 || n > 50) {
          throw new MemoryError("MEMORY_VALIDATION", "historyLimit must be an integer between 1 and 50.");
        }
        historyLimit = n;
      }
      const res = store.inspect(target, id!, {
        includeHistory,
        historyLimit,
        includeInactive: true,
        includeGlobal: false,
      });
      return json({
        ok: true,
        scopeKey: target.scopeKey,
        repoId,
        ...(memoryGeneration !== undefined ? { memoryGeneration } : {}),
        entry: res.entry,
        history: res.history,
        historyTruncated: res.historyTruncated,
      });
    } catch (err) {
      return mapMemoryHttpError(err);
    }
  };

  const handleItemPatch = async (req: Request, repoId: string | null): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const id = param(req, "id");
    const blocked = rejectReservedPurgeId(id);
    if (blocked) return blocked;
    const started = Date.now();
    try {
      const store = requireMemoryStore(ctx);
      const rawBody = await readMemoryJsonBody(req, ctx.deps.config.limits.maxJsonBodyBytes);
      const parsed = adminMemoryUpdateSchema.safeParse(rawBody);
      if (!parsed.success) {
        return json({ ok: false, code: "MEMORY_VALIDATION", error: "Invalid memory update payload.", issues: parsed.error.issues }, 400);
      }
      const d = parsed.data;
      const eventMs = resolveOptionalDateMs(d.eventMs, d.eventAt, "eventAt", true);
      const expiresMs = resolveOptionalDateMs(d.expiresMs, d.expiresAt, "expiresAt", true);
      const { target, memoryGeneration } = await resolveScope(ctx, store, repoId, {
        mutation: true,
        requireGeneration: d.expectedGeneration,
      });
      const res = await store.update(target, id!, {
        ...(d.layer !== undefined ? { layer: d.layer } : {}),
        ...(d.kind !== undefined ? { kind: d.kind } : {}),
        ...(d.title !== undefined ? { title: d.title } : {}),
        ...(d.content !== undefined ? { content: d.content } : {}),
        ...(d.tags !== undefined ? { tags: d.tags } : {}),
        ...(d.entity !== undefined ? { entity: d.entity } : {}),
        ...(d.sourceRef !== undefined ? { sourceRef: d.sourceRef } : {}),
        ...(d.importance !== undefined ? { importance: d.importance } : {}),
        ...(d.confidence !== undefined ? { confidence: d.confidence } : {}),
        ...(eventMs !== undefined ? { eventMs } : {}),
        ...(expiresMs !== undefined ? { expiresMs } : {}),
      });
      if (!res.unchanged) notifyRepoMemoryChanged(ctx, repoId);
      await recordAdminMemoryAudit(ctx, repoId, "admin_memory_update", started, true, `id=${res.entry.id} unchanged=${res.unchanged}`);
      return json({
        ok: true,
        scopeKey: target.scopeKey,
        repoId,
        ...(memoryGeneration !== undefined ? { memoryGeneration } : {}),
        entry: res.entry,
        unchanged: res.unchanged,
        supersededId: res.supersededId,
      });
    } catch (err) {
      const resp = mapMemoryHttpError(err);
      await recordAdminMemoryAudit(ctx, repoId, "admin_memory_update", started, false, "admin_memory_update", `status=${resp.status}`);
      return resp;
    }
  };

  const handleItemDelete = async (req: Request, repoId: string | null): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const id = param(req, "id");
    const blocked = rejectReservedPurgeId(id);
    if (blocked) return blocked;
    const started = Date.now();
    try {
      const store = requireMemoryStore(ctx);
      const rawBody = await readMemoryJsonBody(req, ctx.deps.config.limits.maxJsonBodyBytes);
      const parsed = adminMemoryForgetSchema.safeParse(rawBody);
      if (!parsed.success) {
        return json({ ok: false, code: "MEMORY_VALIDATION", error: "Invalid memory forget payload.", issues: parsed.error.issues }, 400);
      }
      const queryGen = new URL(req.url).searchParams.get("expectedGeneration") ?? undefined;
      const expectedGeneration = parsed.data.expectedGeneration ?? queryGen;
      const { target, memoryGeneration } = await resolveScope(ctx, store, repoId, {
        mutation: true,
        requireGeneration: expectedGeneration,
      });
      const res = await store.forget(target, id!);
      if (!res.alreadyForgotten) notifyRepoMemoryChanged(ctx, repoId);
      await recordAdminMemoryAudit(ctx, repoId, "admin_memory_forget", started, true, `id=${res.entry.id} alreadyForgotten=${res.alreadyForgotten}`);
      return json({
        ok: true,
        scopeKey: target.scopeKey,
        repoId,
        ...(memoryGeneration !== undefined ? { memoryGeneration } : {}),
        entry: res.entry,
        alreadyForgotten: res.alreadyForgotten,
      });
    } catch (err) {
      const resp = mapMemoryHttpError(err);
      await recordAdminMemoryAudit(ctx, repoId, "admin_memory_forget", started, false, "admin_memory_forget", `status=${resp.status}`);
      return resp;
    }
  };

  const handlePurgePost = async (req: Request, repoId: string | null): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const started = Date.now();
    try {
      const store = requireMemoryStore(ctx);
      const rawBody = await readMemoryJsonBody(req, ctx.deps.config.limits.maxJsonBodyBytes);
      const parsed = adminMemoryPurgeSchema.safeParse(rawBody);
      if (!parsed.success) {
        return json({ ok: false, code: "MEMORY_VALIDATION", error: 'Invalid purge payload (confirm "PURGE_MEMORY" required).', issues: parsed.error.issues }, 400);
      }
      const d = parsed.data;
      const { target, memoryGeneration } = await resolveScope(ctx, store, repoId, {
        mutation: true,
        requireGeneration: d.expectedGeneration,
      });
      const res = await store.purge(target, d.mode);
      if (res.deletedCount > 0 || res.newGeneration !== null) {
        notifyRepoMemoryChanged(ctx, repoId);
      }
      await recordAdminMemoryAudit(ctx, repoId, "admin_memory_purge", started, true, `mode=${d.mode} deleted=${res.deletedCount}`);
      const nextGeneration = res.newGeneration ?? memoryGeneration;
      return json({
        ok: true,
        scopeKey: target.scopeKey,
        repoId,
        mode: d.mode,
        deletedCount: res.deletedCount,
        ...(nextGeneration !== undefined ? { memoryGeneration: nextGeneration } : {}),
      });
    } catch (err) {
      const resp = mapMemoryHttpError(err);
      await recordAdminMemoryAudit(ctx, repoId, "admin_memory_purge", started, false, "admin_memory_purge", `status=${resp.status}`);
      return resp;
    }
  };

  const repoIdOr400 = (req: Request): string | Response =>
    param(req, "repoId") ?? json({ ok: false, code: "MEMORY_VALIDATION", error: "Missing repoId." }, 400);

  const purgeMethodNotAllowed = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    return methodNotAllowed("POST");
  };

  return {
    "/api/admin/repos/:repoId/memory": {
      GET: (req) => {
        const rid = repoIdOr400(req);
        return typeof rid === "string" ? handleCollectionGet(req, rid) : rid;
      },
      POST: (req) => {
        const rid = repoIdOr400(req);
        return typeof rid === "string" ? handleCreatePost(req, rid) : rid;
      },
    },
    "/api/admin/repos/:repoId/memory/purge": {
      GET: purgeMethodNotAllowed,
      POST: (req) => {
        const rid = repoIdOr400(req);
        return typeof rid === "string" ? handlePurgePost(req, rid) : rid;
      },
      PUT: purgeMethodNotAllowed,
      PATCH: purgeMethodNotAllowed,
      DELETE: purgeMethodNotAllowed,
    },
    "/api/admin/repos/:repoId/memory/:id": {
      GET: (req) => {
        const rid = repoIdOr400(req);
        return typeof rid === "string" ? handleItemGet(req, rid) : rid;
      },
      PATCH: (req) => {
        const rid = repoIdOr400(req);
        return typeof rid === "string" ? handleItemPatch(req, rid) : rid;
      },
      DELETE: (req) => {
        const rid = repoIdOr400(req);
        return typeof rid === "string" ? handleItemDelete(req, rid) : rid;
      },
    },
    "/api/admin/memory": {
      GET: (req) => handleCollectionGet(req, null),
      POST: (req) => handleCreatePost(req, null),
    },
    "/api/admin/memory/purge": {
      GET: purgeMethodNotAllowed,
      POST: (req) => handlePurgePost(req, null),
      PUT: purgeMethodNotAllowed,
      PATCH: purgeMethodNotAllowed,
      DELETE: purgeMethodNotAllowed,
    },
    "/api/admin/memory/:id": {
      GET: (req) => handleItemGet(req, null),
      PATCH: (req) => handleItemPatch(req, null),
      DELETE: (req) => handleItemDelete(req, null),
    },
  };
}
