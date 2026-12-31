import { stat } from "node:fs/promises";
import { z } from "zod";
import { PathAccessError, resolveRepoPath, toRepoRelative } from "../security/paths.ts";
import { killRepoPid } from "../mcp/tools/cmd.ts";
import { buildPanelRawResponse } from "../util/panel-render.ts";
import { json, param, type AdminV2Context, type RouteMap } from "./admin-v2-shared.ts";

const pauseSchema = z.object({ paused: z.boolean() });
const killSchema = z.object({ pid: z.number().int().positive() });

export function createAdminRepoRoutes(ctx: AdminV2Context): RouteMap {
  const repoKillCmd = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const parsed = killSchema.safeParse(body);
    if (!parsed.success) return json({ ok: false, error: "Invalid pid" }, 400);
    const killed = await killRepoPid(repoId, parsed.data.pid);
    return json({ ok: true, killed, pid: parsed.data.pid });
  };

  const repoPauseWrites = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const parsed = pauseSchema.safeParse(body);
    if (!parsed.success) return json({ ok: false, error: "Invalid paused flag" }, 400);
    const res = await ctx.deps.repos.setPausedWrites(repoId, parsed.data.paused);
    if (!res.found) return json({ ok: false, error: "Repo not found" }, 404);
    return json({ ok: true, repoId, pausedWrites: parsed.data.paused });
  };

  const repoGoalsGet = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    if (!(await ctx.deps.repos.getById(repoId))) return json({ ok: false, error: "Repo not found" }, 404);
    if (!ctx.deps.goals) return json({ ok: true, repoId, goals: [], total: 0, truncated: false });
    const res = await ctx.deps.goals.list(repoId, { status: "all", limit: 200 });
    return json({ ok: true, repoId, ...res });
  };

  const repoGoalsPost = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    if (!(await ctx.deps.repos.getById(repoId))) return json({ ok: false, error: "Repo not found" }, 404);
    if (!ctx.deps.goals) return json({ ok: false, error: "Goals store not available" }, 501);
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const schema = z.discriminatedUnion("action", [
      z.object({ action: z.literal("add"), title: z.string().trim().min(1).max(200), note: z.string().max(4000).optional() }),
      z.object({
        action: z.literal("update"),
        id: z.string().min(1),
        title: z.string().trim().min(1).max(200).optional(),
        note: z.string().max(4000).optional(),
        status: z.enum(["open", "completed"]).optional(),
      }),
      z.object({ action: z.literal("complete"), id: z.string().min(1) }),
      z.object({ action: z.literal("delete"), id: z.string().min(1) }),
    ]);
    const parsed = schema.safeParse(body);
    if (!parsed.success) return json({ ok: false, error: "Invalid goal action payload" }, 400);

    const d = parsed.data;
    if (d.action === "add") {
      const goal = await ctx.deps.goals.add(repoId, { title: d.title, note: d.note });
      ctx.deps.events.notifyGoalsChanged(repoId);
      return json({ ok: true, goal });
    }
    if (d.action === "update") {
      const res = await ctx.deps.goals.update(repoId, { id: d.id, title: d.title, note: d.note, status: d.status });
      if (res.ok) ctx.deps.events.notifyGoalsChanged(repoId);
      return json(res, res.ok ? 200 : 404);
    }
    if (d.action === "complete") {
      const res = await ctx.deps.goals.complete(repoId, { id: d.id });
      if (res.ok) ctx.deps.events.notifyGoalsChanged(repoId);
      return json(res, res.ok ? 200 : 404);
    }
    const res = await ctx.deps.goals.remove(repoId, d.id);
    if (res.ok) ctx.deps.events.notifyGoalsChanged(repoId);
    return json(res, res.ok ? 200 : 404);
  };

  const repoSteerGet = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    if (!(await ctx.deps.repos.getById(repoId))) return json({ ok: false, error: "Repo not found" }, 404);
    if (!ctx.deps.steer) {
      return json({
        ok: true,
        repoId,
        notes: [],
        pendingCount: 0,
        shownCount: 0,
        ackedCount: 0,
        unackedCount: 0,
      });
    }
    const res = await ctx.deps.steer.list(repoId);
    return json({ ok: true, repoId, ...res });
  };

  const repoSteerPost = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    if (!(await ctx.deps.repos.getById(repoId))) return json({ ok: false, error: "Repo not found" }, 404);
    if (!ctx.deps.steer) return json({ ok: false, error: "Steer store not available" }, 501);
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const schema = z.discriminatedUnion("action", [
      z.object({ action: z.literal("add"), text: z.string().trim().min(1).max(2000) }),
      z.object({ action: z.literal("delete"), id: z.string().min(1) }),
      z.object({ action: z.literal("clear"), scope: z.enum(["all", "pending", "shown", "acked"]).optional() }),
    ]);
    const parsed = schema.safeParse(body);
    if (!parsed.success) return json({ ok: false, error: "Invalid steer action payload" }, 400);

    const safeNotifySteer = () => {
      try {
        ctx.deps.events.notifySteerChanged(repoId);
      } catch (notifyErr) {
        console.warn("[gmcp] steer SSE notification failed:", notifyErr);
      }
    };

    const d = parsed.data;
    if (d.action === "add") {
      const res = await ctx.deps.steer.add(repoId, d.text);
      if (res.ok) safeNotifySteer();
      return json(res, res.ok ? 200 : 400);
    }
    if (d.action === "delete") {
      const res = await ctx.deps.steer.remove(repoId, d.id);
      if (res.ok) safeNotifySteer();
      return json(res, res.ok ? 200 : 404);
    }
    const res = await ctx.deps.steer.clear(repoId, d.scope ?? "all");
    if (res.removedCount > 0) safeNotifySteer();
    return json(res);
  };

  const repoPanelClear = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    if (!(await ctx.deps.repos.getById(repoId))) return json({ ok: false, error: "Repo not found" }, 404);
    ctx.deps.events.setPanelState(repoId, null);
    return json({ ok: true, repoId, active: false });
  };

  const repoPanelSet = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await ctx.deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);

    let body: { target?: string; title?: string; note?: string };
    try {
      body = (await req.json()) as { target?: string; title?: string; note?: string };
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const raw = (body.target ?? "").trim();
    if (!raw) return json({ ok: false, error: "Enter a file path or http:// URL" }, 400);

    const updatedAt = new Date().toISOString();
    if (/^https?:\/\//i.test(raw)) {
      let parsed: URL;
      try {
        parsed = new URL(raw);
      } catch {
        return json({ ok: false, error: `Invalid URL: ${raw}` }, 400);
      }
      const state = {
        repoId,
        mode: "url" as const,
        url: parsed.toString(),
        title: (body.title ?? parsed.toString()).slice(0, 120),
        ...(body.note ? { note: body.note.slice(0, 500) } : {}),
        updatedAt,
      };
      ctx.deps.events.setPanelState(repoId, state);
      return json({ ok: true, active: true, panel: state });
    }

    try {
      const abs = await resolveRepoPath(repo.path, raw);
      const rel = toRepoRelative(repo.path, abs).replaceAll("\\", "/");
      const st = await stat(abs);
      if (!st.isFile()) return json({ ok: false, error: `Not a file: ${rel}` }, 400);
      const state = {
        repoId,
        mode: "file" as const,
        path: rel,
        title: (body.title ?? rel).slice(0, 120),
        ...(body.note ? { note: body.note.slice(0, 500) } : {}),
        updatedAt,
      };
      ctx.deps.events.setPanelState(repoId, state);
      return json({ ok: true, active: true, panel: state });
    } catch (err) {
      if (err instanceof PathAccessError) {
        return json({ ok: false, error: err.message }, 403);
      }
      return json({ ok: false, error: err instanceof Error ? err.message : "File not found" }, 404);
    }
  };

  const repoPanelRaw = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return new Response("Missing repoId", { status: 400 });
    const repo = await ctx.deps.repos.getById(repoId);
    if (!repo) return new Response("Repo not found", { status: 404 });

    const u = new URL(req.url);
    const relInput = (u.searchParams.get("path") ?? "").trim();
    if (!relInput) return new Response("Missing path", { status: 400 });
    const download = u.searchParams.get("download") === "1";

    try {
      const abs = await resolveRepoPath(repo.path, relInput);
      const rel = toRepoRelative(repo.path, abs).replaceAll("\\", "/");
      return await buildPanelRawResponse(abs, rel, download);
    } catch (err) {
      if (err instanceof PathAccessError) {
        return new Response(err.message, { status: 403 });
      }
      return new Response(err instanceof Error ? err.message : "Failed to render preview", { status: 404 });
    }
  };

  return {
    "/api/admin/repos/:repoId/goals": { GET: repoGoalsGet, POST: repoGoalsPost },
    "/api/admin/repos/:repoId/steer": { GET: repoSteerGet, POST: repoSteerPost },
    "/api/admin/repos/:repoId/panel/clear": { POST: repoPanelClear },
    "/api/admin/repos/:repoId/panel/set": { POST: repoPanelSet },
    "/api/admin/repos/:repoId/panel/raw": { GET: repoPanelRaw },
    "/api/admin/repos/:repoId/cmd/kill": { POST: repoKillCmd },
    "/api/admin/repos/:repoId/pause-writes": { POST: repoPauseWrites },
  };
}
