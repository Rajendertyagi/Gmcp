import { z } from "zod";
import type { AppConfig } from "../types.ts";
import type { JsonStore } from "../store/json-store.ts";
import type { RepoRegistryStore } from "../repos/registry.ts";
import type { AuditLog } from "../security/audit.ts";
import { GitService } from "../git/service.ts";
import { isProtectedBranch, mergeGitPolicy } from "../git/policy.ts";
import { GitApprovalQueue } from "../git/approvals.ts";
import { gitPolicyPatchSchema, gitPolicySchema } from "../git/types.ts";

export interface AdminGitActionsDeps {
  repos: RepoRegistryStore;
  config: AppConfig;
  configStore?: JsonStore<AppConfig>;
  audit?: AuditLog;
  gitService: GitService;
  gitApprovals: GitApprovalQueue;
  guard: (req: Request) => Promise<Response | null>;
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

function param(req: Request, key: string): string | undefined {
  const anyReq = req as Request & { params?: Record<string, string> };
  const val = anyReq.params?.[key];
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

async function readJsonBody<T>(req: Request, schema: z.ZodType<T>): Promise<{ ok: true; data: T } | { ok: false; res: Response }> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return { ok: false, res: json({ ok: false, error: "Invalid JSON body" }, 400) };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, res: json({ ok: false, error: parsed.error.issues[0]?.message ?? "Validation error" }, 400) };
  }
  return { ok: true, data: parsed.data };
}

const checkoutSchema = z.object({
  branch: z.string().min(1),
});

const branchActionSchema = z.object({
  action: z.enum(["create", "rename", "delete"]),
  name: z.string().min(1),
  newName: z.string().min(1).optional(),
  startPoint: z.string().min(1).optional(),
  checkout: z.boolean().optional(),
  force: z.boolean().optional(),
});

const pathsOrAllSchema = z.object({
  paths: z.union([z.literal("all"), z.array(z.string().min(1)).min(1).max(200)]),
});

const discardSchema = z.object({
  paths: z.array(z.string().min(1)).min(1).max(200),
  includeUntracked: z.boolean().optional(),
});

const commitSchema = z.object({
  message: z.string().min(1).max(4000),
  paths: z.array(z.string().min(1)).max(200).optional(),
});

const fetchSchema = z.object({
  remote: z.string().min(1).optional(),
  prune: z.boolean().optional(),
});

const pullSchema = z.object({
  remote: z.string().min(1).optional(),
  branch: z.string().min(1).optional(),
  mode: z.enum(["ff-only", "merge", "rebase"]).optional(),
});

const pushSchema = z.object({
  remote: z.string().min(1).optional(),
  branch: z.string().min(1).optional(),
  setUpstream: z.boolean().optional(),
});

const mergeSchema = z.object({
  source: z.string().min(1),
  noFf: z.boolean().optional(),
  squash: z.boolean().optional(),
});

const abortSchema = z.object({
  kind: z.enum(["merge", "rebase", "cherry-pick"]),
});

const stashSchema = z.object({
  action: z.enum(["push", "apply", "pop", "drop"]),
  message: z.string().max(300).optional(),
  includeUntracked: z.boolean().optional(),
  ref: z.string().min(1).optional(),
});

const repoPolicyPostSchema = z.object({
  override: gitPolicyPatchSchema.nullable(),
});

const rejectSchema = z.object({
  reason: z.string().max(300).optional(),
});

export function createAdminGitActionRoutes(deps: AdminGitActionsDeps) {
  const { guard, gitService, gitApprovals } = deps;

  const resolveRepo = async (req: Request) => {
    const denied = await guard(req);
    if (denied) return { ok: false as const, res: denied };
    const repoId = param(req, "repoId");
    if (!repoId) return { ok: false as const, res: json({ ok: false, error: "Missing repoId" }, 400) };
    const repo = await deps.repos.getById(repoId);
    if (!repo) return { ok: false as const, res: json({ ok: false, error: "Repo not found" }, 404) };
    return { ok: true as const, repo };
  };

  const logAction = async (repoId: string, event: string, summary: string, ok: boolean, error?: string) => {
    await deps.audit?.append({
      ts: new Date().toISOString(),
      requestId: Bun.randomUUIDv7(),
      event,
      repoId,
      summary,
      ok,
      ...(error ? { error } : {}),
    });
  };

  const repoGitStatus = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const status = await gitService.getStatus(r.repo.path);
    const effectivePolicy = mergeGitPolicy(deps.config.gitPolicy, r.repo.gitPolicyOverride);
    const isProtected = status.branch
      ? isProtectedBranch(status.branch, effectivePolicy.protectedBranches)
      : false;
    return json({ ok: true, status, effectivePolicy, isProtected });
  };

  const repoGitBranches = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const effectivePolicy = mergeGitPolicy(deps.config.gitPolicy, r.repo.gitPolicyOverride);
    try {
      const data = await gitService.listBranches(r.repo.path, effectivePolicy.protectedBranches);
      return json({ ok: true, ...data });
    } catch (err) {
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  };

  const repoGitCheckout = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const body = await readJsonBody(req, checkoutSchema);
    if (!body.ok) return body.res;
    const res = await gitService.checkoutBranch(r.repo.path, body.data.branch);
    await logAction(r.repo.id, "admin_git_checkout", res.summary || `checkout ${body.data.branch}`, res.ok, res.error);
    return json(res, res.ok ? 200 : 400);
  };

  const repoGitBranchAction = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const body = await readJsonBody(req, branchActionSchema);
    if (!body.ok) return body.res;
    let res;
    if (body.data.action === "create") {
      res = await gitService.createBranch(r.repo.path, body.data.name, body.data.startPoint, body.data.checkout ?? true);
    } else if (body.data.action === "rename") {
      if (!body.data.newName) return json({ ok: false, error: "newName is required for rename" }, 400);
      res = await gitService.renameBranch(r.repo.path, body.data.name, body.data.newName);
    } else {
      res = await gitService.deleteBranch(r.repo.path, body.data.name, Boolean(body.data.force));
    }
    await logAction(r.repo.id, `admin_git_branch_${body.data.action}`, res.summary || body.data.name, res.ok, res.error);
    return json(res, res.ok ? 200 : 400);
  };

  const repoGitStage = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const body = await readJsonBody(req, pathsOrAllSchema);
    if (!body.ok) return body.res;
    const res = await gitService.stageFiles(r.repo.path, body.data.paths);
    return json(res, res.ok ? 200 : 400);
  };

  const repoGitUnstage = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const body = await readJsonBody(req, pathsOrAllSchema);
    if (!body.ok) return body.res;
    const res = await gitService.unstageFiles(r.repo.path, body.data.paths);
    return json(res, res.ok ? 200 : 400);
  };

  const repoGitDiscard = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const body = await readJsonBody(req, discardSchema);
    if (!body.ok) return body.res;
    const res = await gitService.discardFiles(r.repo.path, body.data.paths, Boolean(body.data.includeUntracked));
    await logAction(r.repo.id, "admin_git_discard", res.summary || "discard files", res.ok, res.error);
    return json(res, res.ok ? 200 : 400);
  };

  const repoGitCommitPost = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const body = await readJsonBody(req, commitSchema);
    if (!body.ok) return body.res;
    const res = await gitService.commit(r.repo.path, body.data.message, body.data.paths);
    await logAction(r.repo.id, "admin_git_commit", res.summary || "commit", res.ok, res.error);
    return json(res, res.ok ? 200 : 400);
  };

  const repoGitFetch = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const body = await readJsonBody(req, fetchSchema);
    if (!body.ok) return body.res;
    const res = await gitService.fetch(r.repo.path, body.data.remote, body.data.prune ?? true);
    await logAction(r.repo.id, "admin_git_fetch", res.summary || "fetch", res.ok, res.error);
    return json(res, res.ok ? 200 : 400);
  };

  const repoGitPull = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const body = await readJsonBody(req, pullSchema);
    if (!body.ok) return body.res;
    const res = await gitService.pull(r.repo.path, body.data.remote, body.data.branch, body.data.mode ?? "ff-only");
    await logAction(r.repo.id, "admin_git_pull", res.summary || "pull", res.ok, res.error);
    return json(res, res.ok ? 200 : 400);
  };

  const repoGitPush = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const body = await readJsonBody(req, pushSchema);
    if (!body.ok) return body.res;
    const res = await gitService.push(r.repo.path, body.data.remote ?? "origin", body.data.branch, body.data.setUpstream ?? true);
    await logAction(r.repo.id, "admin_git_push", res.summary || "push", res.ok, res.error);
    return json(res, res.ok ? 200 : 400);
  };

  const repoGitMerge = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const body = await readJsonBody(req, mergeSchema);
    if (!body.ok) return body.res;
    const res = await gitService.merge(r.repo.path, body.data.source, {
      ...(body.data.noFf !== undefined ? { noFf: body.data.noFf } : {}),
      ...(body.data.squash !== undefined ? { squash: body.data.squash } : {}),
    });
    await logAction(r.repo.id, "admin_git_merge", res.summary || `merge ${body.data.source}`, res.ok, res.error);
    return json(res, res.ok ? 200 : res.conflicts?.length ? 409 : 400);
  };

  const repoGitAbort = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const body = await readJsonBody(req, abortSchema);
    if (!body.ok) return body.res;
    const res =
      body.data.kind === "merge"
        ? await gitService.abortMerge(r.repo.path)
        : body.data.kind === "rebase"
          ? await gitService.abortRebase(r.repo.path)
          : await gitService.abortCherryPick(r.repo.path);
    await logAction(r.repo.id, "admin_git_abort", res.summary || `abort ${body.data.kind}`, res.ok, res.error);
    return json(res, res.ok ? 200 : 400);
  };

  const repoGitStashes = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const stashes = await gitService.listStashes(r.repo.path);
    return json({ ok: true, stashes });
  };

  const repoGitStashAction = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const body = await readJsonBody(req, stashSchema);
    if (!body.ok) return body.res;
    let res;
    if (body.data.action === "push") {
      res = await gitService.createStash(r.repo.path, body.data.message, body.data.includeUntracked ?? true);
    } else {
      if (!body.data.ref) return json({ ok: false, error: "ref is required" }, 400);
      if (body.data.action === "drop") res = await gitService.dropStash(r.repo.path, body.data.ref);
      else res = await gitService.applyStash(r.repo.path, body.data.ref, body.data.action === "pop");
    }
    await logAction(r.repo.id, `admin_git_stash_${body.data.action}`, res.summary || "stash", res.ok, res.error);
    return json(res, res.ok ? 200 : 400);
  };

  const repoGitCompare = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const url = new URL(req.url);
    const base = url.searchParams.get("base")?.trim() ?? "";
    const head = url.searchParams.get("head")?.trim() ?? "";
    if (!base || !head) return json({ ok: false, error: "Provide both base and head refs" }, 400);
    const res = await gitService.compareBranches(r.repo.path, base, head);
    return json(res, res.ok ? 200 : 400);
  };

  const globalGitPolicyGet = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    return json({ ok: true, policy: deps.config.gitPolicy });
  };

  const globalGitPolicyPost = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const body = await readJsonBody(req, gitPolicyPatchSchema);
    if (!body.ok) return body.res;
    const nextPolicy = gitPolicySchema.parse({ ...deps.config.gitPolicy, ...body.data });
    if (deps.configStore) {
      const saved = await deps.configStore.update((c) => ({ ...c, gitPolicy: nextPolicy }));
      deps.config.gitPolicy = saved.gitPolicy;
    } else {
      deps.config.gitPolicy = nextPolicy;
    }
    return json({ ok: true, policy: deps.config.gitPolicy });
  };

  const repoGitPolicyGet = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    return json({
      ok: true,
      repoId: r.repo.id,
      globalPolicy: deps.config.gitPolicy,
      override: r.repo.gitPolicyOverride ?? null,
      effectivePolicy: mergeGitPolicy(deps.config.gitPolicy, r.repo.gitPolicyOverride),
    });
  };

  const repoGitPolicyPost = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const body = await readJsonBody(req, repoPolicyPostSchema);
    if (!body.ok) return body.res;
    const updated = await deps.repos.setGitPolicyOverride(r.repo.id, body.data.override);
    if (!updated.found) return json({ ok: false, error: "Repo not found" }, 404);
    const refreshed = await deps.repos.getById(r.repo.id);
    return json({
      ok: true,
      repoId: r.repo.id,
      globalPolicy: deps.config.gitPolicy,
      override: refreshed?.gitPolicyOverride ?? null,
      effectivePolicy: mergeGitPolicy(deps.config.gitPolicy, refreshed?.gitPolicyOverride),
    });
  };

  const listApprovals = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const url = new URL(req.url);
    const repoId = url.searchParams.get("repoId")?.trim() || undefined;
    const includeHistory = url.searchParams.get("history") === "1";
    const items = includeHistory ? gitApprovals.listAll(repoId) : gitApprovals.listPending(repoId);
    return json({ ok: true, pendingCount: gitApprovals.listPending(repoId).length, items });
  };

  const approveRequest = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const id = param(req, "id");
    if (!id) return json({ ok: false, error: "Missing approval id" }, 400);
    const res = await gitApprovals.approve(id);
    return json(res, res.ok ? 200 : 400);
  };

  const rejectRequest = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const id = param(req, "id");
    if (!id) return json({ ok: false, error: "Missing approval id" }, 400);
    let reason: string | undefined;
    try {
      const parsed = rejectSchema.safeParse(await req.json());
      if (parsed.success) reason = parsed.data.reason;
    } catch {
      // optional body
    }
    const res = gitApprovals.reject(id, reason);
    return json(res, res.ok ? 200 : 400);
  };

  return {
    "/api/admin/repos/:repoId/git/status": { GET: repoGitStatus },
    "/api/admin/repos/:repoId/git/branches": { GET: repoGitBranches },
    "/api/admin/repos/:repoId/git/checkout": { POST: repoGitCheckout },
    "/api/admin/repos/:repoId/git/branch": { POST: repoGitBranchAction },
    "/api/admin/repos/:repoId/git/stage": { POST: repoGitStage },
    "/api/admin/repos/:repoId/git/unstage": { POST: repoGitUnstage },
    "/api/admin/repos/:repoId/git/discard": { POST: repoGitDiscard },
    "/api/admin/repos/:repoId/git/commit-action": { POST: repoGitCommitPost },
    "/api/admin/repos/:repoId/git/fetch": { POST: repoGitFetch },
    "/api/admin/repos/:repoId/git/pull": { POST: repoGitPull },
    "/api/admin/repos/:repoId/git/push": { POST: repoGitPush },
    "/api/admin/repos/:repoId/git/merge": { POST: repoGitMerge },
    "/api/admin/repos/:repoId/git/abort": { POST: repoGitAbort },
    "/api/admin/repos/:repoId/git/stashes": { GET: repoGitStashes },
    "/api/admin/repos/:repoId/git/stash": { POST: repoGitStashAction },
    "/api/admin/repos/:repoId/git/compare": { GET: repoGitCompare },
    "/api/admin/git/policy": { GET: globalGitPolicyGet, POST: globalGitPolicyPost },
    "/api/admin/repos/:repoId/git/policy": { GET: repoGitPolicyGet, POST: repoGitPolicyPost },
    "/api/admin/git/approvals": { GET: listApprovals },
    "/api/admin/git/approvals/:id/approve": { POST: approveRequest },
    "/api/admin/git/approvals/:id/reject": { POST: rejectRequest },
  };
}
