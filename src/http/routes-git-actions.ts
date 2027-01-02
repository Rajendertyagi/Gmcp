import path from "node:path";
import { z } from "zod";
import type { AppConfig, RepoEntry } from "../types.ts";
import {
  computeGlobalGitPolicyRevision,
  computeRepoGitPolicyRevision,
  GitPolicyValidationError,
  PolicyConflictError,
  type AppConfigStore,
} from "../config.ts";
import type { RepoRegistryStore } from "../repos/registry.ts";
import type { AuditLog } from "../security/audit.ts";
import type { RepoEventBus } from "../mcp/events.ts";
import { GitService } from "../git/service.ts";
import { isProtectedBranch, mergeGitPolicy } from "../git/policy.ts";
import { invalidateAllSessions } from "../mcp/transport.ts";
import { GitApprovalQueue } from "../git/approvals.ts";
import { gitPolicyPatchSchema, gitPolicySchema } from "../git/types.ts";
import { normalizeFsPath } from "../git/validators.ts";
import { BodyTooLargeError, readJsonCapped } from "./request-body.ts";

export interface AdminGitActionsDeps {
  repos: RepoRegistryStore;
  config: AppConfig;
  configStore?: AppConfigStore;
  audit?: AuditLog;
  events?: RepoEventBus;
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

async function readJsonBody<T>(
  req: Request,
  schema: z.ZodType<T>,
  maxBytes = 2_097_152,
): Promise<{ ok: true; data: T } | { ok: false; res: Response }> {
  let raw: unknown;
  try {
    raw = await readJsonCapped(req, maxBytes);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return { ok: false, res: json({ ok: false, error: "Request body too large" }, 413) };
    }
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

const globalPolicyPostSchema = gitPolicyPatchSchema.extend({
  expectedRevision: z.string().min(1).optional(),
});

const repoPolicyPostSchema = z.object({
  override: gitPolicyPatchSchema.nullable(),
  expectedRevision: z.string().min(1).optional(),
});

const rejectSchema = z.object({
  reason: z.string().max(300).optional(),
});

const worktreeActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("add"),
    path: z.string().min(1).max(500).optional(),
    branch: z.string().min(1).max(200).optional(),
    newBranch: z.string().min(1).max(200).optional(),
    startPoint: z.string().min(1).max(200).optional(),
    detach: z.boolean().optional(),
    registerRepo: z.boolean().optional(),
    repoName: z.string().min(1).max(120).optional(),
  }),
  z.object({
    action: z.literal("remove"),
    path: z.string().min(1).max(500),
    force: z.boolean().optional(),
    unregisterRepo: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("lock"),
    path: z.string().min(1).max(500),
    reason: z.string().max(300).optional(),
  }),
  z.object({
    action: z.literal("unlock"),
    path: z.string().min(1).max(500),
  }),
  z.object({
    action: z.literal("prune"),
  }),
  z.object({
    action: z.literal("register"),
    path: z.string().min(1).max(500),
    name: z.string().min(1).max(120).optional(),
  }),
]);

function buildWorktreeRepoId(parentId: string, label: string, existingIds: ReadonlySet<string>): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "wt";
  const base = `${parentId}-${slug}`.slice(0, 60).replace(/-+$/, "");
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 100; i++) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `${base.slice(0, 55)}-${Date.now().toString(36).slice(-6)}`;
}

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

  const registerWorktreeAsRepo = async (
    parent: RepoEntry,
    worktreePath: string,
    branchLabel: string | null,
    customName?: string,
  ): Promise<{ id: string; alreadyRegistered: boolean }> => {
    const reg = await deps.repos.get();
    const normWt = normalizeFsPath(worktreePath);
    const existing = reg.repos.find((entry) => normalizeFsPath(entry.path) === normWt);
    if (existing) {
      return { id: existing.id, alreadyRegistered: true };
    }
    const existingIds = new Set(reg.repos.map((entry) => entry.id));
    const label = branchLabel || path.basename(worktreePath);
    const id = buildWorktreeRepoId(parent.id, label, existingIds);
    const name = customName?.trim() || `${parent.name} (${label})`;
    await deps.repos.upsertRepo({
      id,
      name,
      path: path.resolve(worktreePath),
      enabled: true,
      profile: parent.profile,
      allowWrite: parent.allowWrite,
      allowShell: parent.allowShell,
      ...(parent.gitPolicyOverride ? { gitPolicyOverride: parent.gitPolicyOverride } : {}),
    });
    return { id, alreadyRegistered: false };
  };

  const repoGitWorktrees = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const [worktrees, reg] = await Promise.all([
      gitService.listWorktrees(r.repo.path),
      deps.repos.get(),
    ]);
    const repoIdByPath = new Map<string, string>();
    for (const entry of reg.repos) {
      repoIdByPath.set(normalizeFsPath(entry.path), entry.id);
    }
    const enriched = worktrees.map((wt) => {
      const registeredRepoId = repoIdByPath.get(normalizeFsPath(wt.path));
      return registeredRepoId ? { ...wt, registeredRepoId } : wt;
    });
    return json({
      ok: true,
      worktrees: enriched,
      defaultParentDir: path.dirname(path.resolve(r.repo.path)),
    });
  };

  const repoGitWorktreeAction = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const body = await readJsonBody(req, worktreeActionSchema);
    if (!body.ok) return body.res;

    const data = body.data;
    if (data.action === "add") {
      const res = await gitService.addWorktree(r.repo.path, {
        ...(data.path ? { path: data.path } : {}),
        ...(data.branch ? { branch: data.branch } : {}),
        ...(data.newBranch ? { newBranch: data.newBranch } : {}),
        ...(data.startPoint ? { startPoint: data.startPoint } : {}),
        ...(data.detach !== undefined ? { detach: data.detach } : {}),
      });
      let registeredRepoId: string | undefined;
      let registerError: string | undefined;
      if (res.ok && data.registerRepo && res.worktreePath) {
        try {
          const regRes = await registerWorktreeAsRepo(
            r.repo,
            res.worktreePath,
            res.branch ?? data.newBranch ?? data.branch ?? null,
            data.repoName,
          );
          registeredRepoId = regRes.id;
        } catch (err) {
          registerError = err instanceof Error ? err.message : String(err);
        }
      }
      await logAction(
        r.repo.id,
        "admin_git_worktree_add",
        res.summary || "worktree add",
        res.ok,
        res.error ?? registerError,
      );
      return json(
        {
          ...res,
          ...(registeredRepoId ? { registeredRepoId } : {}),
          ...(registerError ? { registerError } : {}),
        },
        res.ok ? 200 : 400,
      );
    }

    if (data.action === "remove") {
      const res = await gitService.removeWorktree(r.repo.path, data.path, Boolean(data.force));
      let unregisteredRepoId: string | undefined;
      if (res.ok && data.unregisterRepo) {
        const reg = await deps.repos.get();
        const normTarget = normalizeFsPath(data.path);
        const match = reg.repos.find(
          (entry) => entry.id !== r.repo.id && normalizeFsPath(entry.path) === normTarget,
        );
        if (match) {
          await deps.repos.removeRepo(match.id);
          unregisteredRepoId = match.id;
        }
      }
      await logAction(
        r.repo.id,
        "admin_git_worktree_remove",
        res.summary || `remove worktree ${data.path}`,
        res.ok,
        res.error,
      );
      return json(
        unregisteredRepoId ? { ...res, unregisteredRepoId } : res,
        res.ok ? 200 : 400,
      );
    }

    if (data.action === "lock" || data.action === "unlock") {
      const res = await gitService.lockWorktree(
        r.repo.path,
        data.path,
        data.action === "lock",
        data.action === "lock" ? data.reason : undefined,
      );
      await logAction(
        r.repo.id,
        `admin_git_worktree_${data.action}`,
        res.summary || `${data.action} worktree`,
        res.ok,
        res.error,
      );
      return json(res, res.ok ? 200 : 400);
    }

    if (data.action === "prune") {
      const res = await gitService.pruneWorktrees(r.repo.path);
      await logAction(
        r.repo.id,
        "admin_git_worktree_prune",
        res.summary || "prune worktrees",
        res.ok,
        res.error,
      );
      return json(res, res.ok ? 200 : 400);
    }

    // action === "register": register an existing linked worktree as a GMcp repo
    const list = await gitService.listWorktrees(r.repo.path);
    const normTarget = normalizeFsPath(data.path);
    const match = list.find((w) => normalizeFsPath(w.path) === normTarget);
    if (!match) {
      return json({ ok: false, summary: "", error: `Worktree not found: ${data.path}` }, 404);
    }
    if (match.prunable) {
      return json(
        { ok: false, summary: "", error: "Cannot register a prunable (missing) worktree" },
        400,
      );
    }
    if (match.bare) {
      return json({ ok: false, summary: "", error: "Cannot register a bare worktree" }, 400);
    }
    const regRes = await registerWorktreeAsRepo(r.repo, match.path, match.branch, data.name);
    await logAction(
      r.repo.id,
      "admin_git_worktree_register",
      regRes.alreadyRegistered
        ? `Worktree already registered as ${regRes.id}`
        : `Registered worktree as repo ${regRes.id}`,
      true,
    );
    return json({
      ok: true,
      registeredRepoId: regRes.id,
      alreadyRegistered: regRes.alreadyRegistered,
      summary: regRes.alreadyRegistered
        ? `Worktree is already registered as ${regRes.id}`
        : `Registered worktree as GMcp repo ${regRes.id}`,
    });
  };

  const getTimeoutBounds = (limits = deps.config.limits) => {
    const minSec = Math.max(1, Math.floor(limits.approvalTimeoutMinSec));
    const maxSec = Math.max(minSec, Math.floor(limits.approvalTimeoutMaxSec));
    return { minSec, maxSec };
  };

  const clampEffectiveTimeout = (timeoutSec: number, bounds: { minSec: number; maxSec: number }): number =>
    Math.max(bounds.minSec, Math.min(bounds.maxSec, timeoutSec));

  const globalGitPolicyGet = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const bounds = getTimeoutBounds();
    const policy = deps.config.gitPolicy;
    return json({
      ok: true,
      policy,
      revision: computeGlobalGitPolicyRevision(policy, bounds),
      effectiveApprovalTimeoutSec: clampEffectiveTimeout(policy.approvalTimeoutSec, bounds),
      approvalTimeoutBounds: bounds,
    });
  };

  const globalGitPolicyPost = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const body = await readJsonBody(req, globalPolicyPostSchema, deps.config.limits.maxJsonBodyBytes);
    if (!body.ok) return body.res;
    const { expectedRevision, ...patch } = body.data;

    try {
      if (deps.configStore) {
        const saved = await deps.configStore.update((current) => {
          const bounds = getTimeoutBounds(current.limits);
          const currentRev = computeGlobalGitPolicyRevision(current.gitPolicy, bounds);
          if (expectedRevision !== undefined && expectedRevision !== currentRev) {
            throw new PolicyConflictError(currentRev);
          }
          const nextPolicy = gitPolicySchema.parse({ ...current.gitPolicy, ...patch });
          if (
            patch.approvalTimeoutSec !== undefined &&
            (nextPolicy.approvalTimeoutSec < bounds.minSec || nextPolicy.approvalTimeoutSec > bounds.maxSec)
          ) {
            throw new GitPolicyValidationError(
              `approvalTimeoutSec (${nextPolicy.approvalTimeoutSec}s) must be between ${bounds.minSec} and ${bounds.maxSec} seconds.`,
            );
          }
          return { ...current, gitPolicy: nextPolicy };
        });
        deps.config.gitPolicy = saved.gitPolicy;
      } else {
        const bounds = getTimeoutBounds(deps.config.limits);
        const currentRev = computeGlobalGitPolicyRevision(deps.config.gitPolicy, bounds);
        if (expectedRevision !== undefined && expectedRevision !== currentRev) {
          throw new PolicyConflictError(currentRev);
        }
        const nextPolicy = gitPolicySchema.parse({ ...deps.config.gitPolicy, ...patch });
        if (
          patch.approvalTimeoutSec !== undefined &&
          (nextPolicy.approvalTimeoutSec < bounds.minSec || nextPolicy.approvalTimeoutSec > bounds.maxSec)
        ) {
          throw new GitPolicyValidationError(
            `approvalTimeoutSec (${nextPolicy.approvalTimeoutSec}s) must be between ${bounds.minSec} and ${bounds.maxSec} seconds.`,
          );
        }
        deps.config.gitPolicy = nextPolicy;
      }
    } catch (err) {
      if (err instanceof GitPolicyValidationError) {
        return json({ ok: false, code: err.code, error: err.message }, 400);
      }
      if (err instanceof PolicyConflictError) {
        return json({ ok: false, code: err.code, error: err.message, currentRevision: err.currentRevision }, 409);
      }
      throw err;
    }

    gitApprovals.invalidatePending("Git policy updated; pending approval cancelled.");
    await invalidateAllSessions();
    const bounds = getTimeoutBounds();
    const policy = deps.config.gitPolicy;
    return json({
      ok: true,
      policy,
      revision: computeGlobalGitPolicyRevision(policy, bounds),
      effectiveApprovalTimeoutSec: clampEffectiveTimeout(policy.approvalTimeoutSec, bounds),
      approvalTimeoutBounds: bounds,
    });
  };

  const repoGitPolicyGet = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const bounds = getTimeoutBounds();
    const effectivePolicy = mergeGitPolicy(deps.config.gitPolicy, r.repo.gitPolicyOverride);
    return json({
      ok: true,
      repoId: r.repo.id,
      globalPolicy: deps.config.gitPolicy,
      override: r.repo.gitPolicyOverride ?? null,
      effectivePolicy,
      revision: computeRepoGitPolicyRevision(r.repo.gitPolicyOverride ?? null, effectivePolicy, bounds),
      effectiveApprovalTimeoutSec: clampEffectiveTimeout(effectivePolicy.approvalTimeoutSec, bounds),
      approvalTimeoutBounds: bounds,
    });
  };

  const repoGitPolicyPost = async (req: Request): Promise<Response> => {
    const r = await resolveRepo(req);
    if (!r.ok) return r.res;
    const body = await readJsonBody(req, repoPolicyPostSchema, deps.config.limits.maxJsonBodyBytes);
    if (!body.ok) return body.res;

    let updated: { found: boolean; revision?: string };
    try {
      updated = await deps.repos.setGitPolicyOverride(r.repo.id, body.data.override, {
        ...(body.data.expectedRevision !== undefined ? { expectedRevision: body.data.expectedRevision } : {}),
        validateBounds: true,
      });
    } catch (err) {
      if (err instanceof GitPolicyValidationError) {
        return json({ ok: false, code: err.code, error: err.message }, 400);
      }
      if (err instanceof PolicyConflictError) {
        return json({ ok: false, code: err.code, error: err.message, currentRevision: err.currentRevision }, 409);
      }
      throw err;
    }
    if (!updated.found) return json({ ok: false, error: "Repo not found" }, 404);
    gitApprovals.invalidatePending(
      "Repository git policy updated; pending approval cancelled.",
      r.repo.id,
    );
    const refreshed = await deps.repos.getById(r.repo.id);
    const bounds = getTimeoutBounds();
    const effectivePolicy = mergeGitPolicy(deps.config.gitPolicy, refreshed?.gitPolicyOverride);
    const revision = updated.revision ?? computeRepoGitPolicyRevision(refreshed?.gitPolicyOverride ?? null, effectivePolicy, bounds);
    deps.events?.notifyConfigChanged({
      scope: "repo_git_policy",
      configRevision: revision,
      repoId: r.repo.id,
    });
    return json({
      ok: true,
      repoId: r.repo.id,
      globalPolicy: deps.config.gitPolicy,
      override: refreshed?.gitPolicyOverride ?? null,
      effectivePolicy,
      revision,
      effectiveApprovalTimeoutSec: clampEffectiveTimeout(effectivePolicy.approvalTimeoutSec, bounds),
      approvalTimeoutBounds: bounds,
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
    "/api/admin/repos/:repoId/git/worktrees": { GET: repoGitWorktrees },
    "/api/admin/repos/:repoId/git/worktree": { POST: repoGitWorktreeAction },
    "/api/admin/git/policy": { GET: globalGitPolicyGet, POST: globalGitPolicyPost },
    "/api/admin/repos/:repoId/git/policy": { GET: repoGitPolicyGet, POST: repoGitPolicyPost },
    "/api/admin/git/approvals": { GET: listApprovals },
    "/api/admin/git/approvals/:id/approve": { POST: approveRequest },
    "/api/admin/git/approvals/:id/reject": { POST: rejectRequest },
  };
}
