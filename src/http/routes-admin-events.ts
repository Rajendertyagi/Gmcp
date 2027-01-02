import type { RepoLiveSummaryMessage, GlobalLiveMessage } from "../mcp/events.ts";
import { json, param, type AdminV2Context, type BunServer, type RouteMap } from "./admin-v2-shared.ts";
import { parsePositiveIntQueryParam } from "./query-params.ts";

export function createAdminEventsRoutes(ctx: AdminV2Context): RouteMap {
  const activity = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const url = new URL(req.url);
    const repoId = url.searchParams.get("repoId")?.trim() || undefined;
    const tool = url.searchParams.get("tool")?.trim() || undefined;
    const okParam = url.searchParams.get("ok")?.trim();
    const ok = okParam === "true" ? true : okParam === "false" ? false : undefined;
    const q = url.searchParams.get("q")?.trim() || undefined;
    const defaultLimit = ctx.deps.config.limits.uiOverviewActivityLimit;
    const maxLimit = Math.max(
      1_000,
      ctx.deps.config.limits.uiOverviewActivityLimit,
      ctx.deps.config.limits.uiActivityPageLimit,
    );
    const parsedLimit = parsePositiveIntQueryParam(url.searchParams.get("limit"), {
      name: "limit",
      defaultValue: defaultLimit,
      max: maxLimit,
    });
    if (!parsedLimit.ok) {
      return json({ ok: false, error: parsedLimit.error }, 400);
    }
    const limit = parsedLimit.value;

    const tzRaw = Number(url.searchParams.get("tzOffsetMinutes") ?? "0");
    const tzOffsetMinutes = Number.isFinite(tzRaw) ? tzRaw : 0;
    const daysRaw = Number(url.searchParams.get("days") ?? "7");
    const days = Number.isFinite(daysRaw) && daysRaw > 0 ? Math.min(31, Math.trunc(daysRaw)) : 7;

    const filter = {
      ...(repoId ? { repoId } : {}),
      ...(tool ? { tool } : {}),
      ...(ok !== undefined ? { ok } : {}),
      ...(q ? { q } : {}),
      limit,
    };
    const byteBudget = Math.max(ctx.deps.config.limits.maxLogTailBytes, 524_288);
    const [auditResult, daily] = await Promise.all([
      typeof ctx.deps.audit.queryDetailed === "function"
        ? ctx.deps.audit.queryDetailed(filter, byteBudget, { maxLimit })
        : ctx.deps.audit.query(filter, byteBudget).then((items) => ({
            items,
            appliedLimit: limit,
            hasMore: false,
            truncatedByBytes: false,
            oversizedSkippedCount: 0,
            searchIncomplete: false,
            scanTruncated: false,
            byteBudget,
            scannedBytes: 0,
          })),
      ctx.deps.audit.dailyCounts(days, tzOffsetMinutes),
    ]);
    return json({
      ok: true,
      items: auditResult.items,
      appliedLimit: auditResult.appliedLimit,
      hasMore: auditResult.hasMore,
      truncatedByBytes: auditResult.truncatedByBytes,
      oversizedSkippedCount: auditResult.oversizedSkippedCount,
      searchIncomplete: auditResult.searchIncomplete,
      scanTruncated: auditResult.scanTruncated,
      byteBudget: auditResult.byteBudget,
      scannedBytes: auditResult.scannedBytes,
      recentLive: ctx.deps.events.getGlobalRecentTools(10),
      dailyCounts: daily.days,
      auditCoverage: {
        earliestTs: daily.earliestTs,
        coverageDays: daily.coverageDays,
        hasFullCoverage: daily.hasFullCoverage,
      },
    });
  };

  const createSseResponse = (
    req: Request,
    server: BunServer,
    getInitial: () => unknown,
    subscribe: (send: (payload: unknown) => void) => () => void,
  ): Response => {
    try {
      server.timeout(req, 0);
    } catch {
      // ignore in mocks/tests
    }

    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | undefined;
    let unregisterSse: (() => void) | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let cleaned = false;
    const onAbort = () => {
      cleanup();
      try {
        streamController?.close();
      } catch {
        // stream already closed
      }
    };
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      req.signal.removeEventListener("abort", onAbort);
      ctx.deps.shutdownSignal?.removeEventListener("abort", onAbort);
      unregisterSse?.();
      unregisterSse = undefined;
      unsubscribe?.();
      unsubscribe = undefined;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        if (req.signal.aborted || ctx.deps.shutdownSignal?.aborted) {
          onAbort();
          return;
        }
        req.signal.addEventListener("abort", onAbort, { once: true });
        ctx.deps.shutdownSignal?.addEventListener("abort", onAbort, { once: true });
        unregisterSse = ctx.deps.maintenance?.registerSseStream(onAbort);
        const send = (payload: unknown) => {
          if (cleaned) return;
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
          } catch {
            cleanup();
          }
        };
        send(getInitial());
        unsubscribe = subscribe(send);
        heartbeat = setInterval(() => {
          if (cleaned) return;
          try {
            controller.enqueue(encoder.encode(": ping\n\n"));
          } catch {
            cleanup();
          }
        }, 15_000);
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      },
    });
  };

  const repoEvents = async (req: Request, server: BunServer): Promise<Response> => {
    if (ctx.deps.maintenance && ctx.deps.maintenance.getState() !== "idle") {
      return Response.json(
        { ok: false, code: "MAINTENANCE_ACTIVE", error: "Server is undergoing storage maintenance. Retry shortly." },
        { status: 503, headers: { "Retry-After": "5" } },
      );
    }
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    return createSseResponse(
      req,
      server,
      () => ({ type: "snapshot", ...ctx.deps.events.getRepoSummarySnapshot(repoId) }),
      (send) => ctx.deps.events.subscribeSummary(repoId, (msg: RepoLiveSummaryMessage) => send(msg)),
    );
  };

  const globalEvents = async (req: Request, server: BunServer): Promise<Response> => {
    if (ctx.deps.maintenance && ctx.deps.maintenance.getState() !== "idle") {
      return Response.json(
        { ok: false, code: "MAINTENANCE_ACTIVE", error: "Server is undergoing storage maintenance. Retry shortly." },
        { status: 503, headers: { "Retry-After": "5" } },
      );
    }
    const denied = await ctx.guard(req);
    if (denied) return denied;
    return createSseResponse(
      req,
      server,
      () => ({
        type: "snapshot",
        ...ctx.deps.events.getGlobalSnapshot(),
        ...(ctx.deps.configStore?.getRevision ? { configRevision: ctx.deps.configStore.getRevision() } : {}),
        ...(ctx.deps.gitApprovals ? { approvals: ctx.deps.gitApprovals.listPending() } : {}),
      }),
      (send) => {
        const unsubEvents = ctx.deps.events.subscribeAll((msg: GlobalLiveMessage) => send(msg));
        const unsubApprovals = ctx.deps.gitApprovals?.onChange((pending) => {
          send({ type: "approvals", items: pending });
        });
        return () => {
          unsubEvents();
          unsubApprovals?.();
        };
      },
    );
  };

  const globalEventsSnapshot = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    return json({ ok: true, ...ctx.deps.events.getGlobalSnapshot() });
  };

  const globalEventDetail = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const url = new URL(req.url);
    const kind = url.searchParams.get("type");
    const id = url.searchParams.get("id")?.trim() ?? "";
    if (!id) return json({ ok: false, error: "Missing id" }, 400);
    if (kind === "output") {
      const item = ctx.deps.events.getOutputById(id);
      if (!item) return json({ ok: false, error: "Output event not found" }, 404);
      return json({ ok: true, type: "output", item });
    }
    if (kind === "diff") {
      const item = ctx.deps.events.getDiffById(id);
      if (!item) return json({ ok: false, error: "Diff event not found" }, 404);
      return json({ ok: true, type: "diff", item });
    }
    return json({ ok: false, error: "type must be 'output' or 'diff'" }, 400);
  };

  const eventsPage = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const url = new URL(req.url);
    const kind = url.searchParams.get("type");
    if (kind !== "tool" && kind !== "output" && kind !== "diff") {
      return json({ ok: false, error: "type must be 'tool', 'output', or 'diff'" }, 400);
    }
    const repoId = url.searchParams.get("repoId")?.trim() || undefined;
    const beforeTs = url.searchParams.get("beforeTs")?.trim() || undefined;
    const beforeId = url.searchParams.get("beforeId")?.trim() || undefined;
    const limitRaw = url.searchParams.get("limit");
    const limitNum = limitRaw !== null ? Number(limitRaw) : undefined;
    const limit =
      limitNum !== undefined && Number.isFinite(limitNum) && limitNum > 0
        ? Math.min(200, Math.trunc(limitNum))
        : undefined;
    const page = ctx.deps.events.getPage({
      kind,
      ...(repoId ? { repoId } : {}),
      ...(beforeTs ? { beforeTs } : {}),
      ...(beforeId ? { beforeId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return json({ ok: true, type: kind, ...page });
  };

  return {
    "/api/admin/activity": { GET: activity },
    "/api/admin/events": { GET: globalEvents },
    "/api/admin/events/snapshot": { GET: globalEventsSnapshot },
    "/api/admin/events/page": { GET: eventsPage },
    "/api/admin/events/detail": { GET: globalEventDetail },
    "/api/admin/repos/:repoId/events": { GET: repoEvents },
  };
}
