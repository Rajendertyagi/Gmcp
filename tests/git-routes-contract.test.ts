import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAdminGitActionRoutes } from "../src/http/routes-git-actions.ts";
import { createAdminRoutes } from "../src/http/routes-admin.ts";
import { GitService } from "../src/git/service.ts";
import { GitApprovalQueue } from "../src/git/approvals.ts";
import { DEFAULT_GIT_POLICY } from "../src/git/types.ts";
import { appConfigSchema } from "../src/config.ts";
import type { RepoRegistryStore } from "../src/repos/registry.ts";
import { closeAllTestStores, openTestStoresInDir } from "./helpers/sqlite-test-env.ts";

async function runGitCmd(cwd: string, args: string[]): Promise<void> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    windowsHide: true,
  });
  const code = await proc.exited;
  if (code !== 0) {
    const err = await new Response(proc.stderr).text();
    throw new Error(`git ${args.join(" ")} failed (${code}): ${err}`);
  }
}

function makeReq(
  url: string,
  opts: { method?: string; body?: unknown; params?: Record<string, string>; headers?: Record<string, string> } = {},
): Request {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined && !headers["content-type"]) {
    headers["content-type"] = "application/json";
  }
  const base = ["http://", "127.0.0.1", ":8788"].join("");
  const req = new Request(`${base}${url}`, {
    method: opts.method ?? "GET",
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  }) as Request & { params?: Record<string, string> };
  if (opts.params) req.params = opts.params;
  return req;
}

describe("Admin Git Actions HTTP Contract", () => {
  let tmpRoot = "";
  let repoDir = "";
  let dataDir = "";
  let repos: RepoRegistryStore;
  let audit: Awaited<ReturnType<typeof openTestStoresInDir>>["audit"];
  let tokens: Awaited<ReturnType<typeof openTestStoresInDir>>["tokens"];
  let gitApprovals: GitApprovalQueue;
  let routes: ReturnType<typeof createAdminGitActionRoutes>;

  beforeAll(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "gmcp-git-routes-"));
    repoDir = path.join(tmpRoot, "demo-repo");
    dataDir = path.join(tmpRoot, "data");
    await Bun.write(path.join(repoDir, "README.md"), "# Contract Test\n");
    await runGitCmd(repoDir, ["init", "-b", "main"]);
    await runGitCmd(repoDir, ["config", "user.name", "GMcp Contract"]);
    await runGitCmd(repoDir, ["config", "user.email", "contract@gmcp.local"]);
    await runGitCmd(repoDir, ["add", "README.md"]);
    await runGitCmd(repoDir, ["commit", "-m", "init"]);

    const env = await openTestStoresInDir(dataDir);
    repos = env.repos;
    audit = env.audit;
    tokens = env.tokens;
    await repos.upsertRepo({
      id: "demo",
      name: "Demo Repo",
      path: repoDir,
      profile: "standard",
      allowWrite: true,
      allowShell: false,
      enabled: true,
    });

    const config = appConfigSchema.parse({});
    gitApprovals = new GitApprovalQueue();
    routes = createAdminGitActionRoutes({
      repos,
      config,
      gitService: new GitService(),
      gitApprovals,
      guard: async () => null,
    });
  });

  afterAll(async () => {
    gitApprovals.dispose();
    closeAllTestStores();
    if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
  });

  test("global and per-repo Git policy GET/POST contracts match frontend API shapes", async () => {
    const gGet = await routes["/api/admin/git/policy"].GET(makeReq("/api/admin/git/policy"));
    expect(gGet.status).toBe(200);
    const gBody = (await gGet.json()) as { ok: boolean; policy: typeof DEFAULT_GIT_POLICY };
    expect(gBody.ok).toBe(true);
    expect(gBody.policy.commit).toBe("allow");

    const gPost = await routes["/api/admin/git/policy"].POST(
      makeReq("/api/admin/git/policy", { method: "POST", body: { push: "ask", approvalTimeoutSec: 90 } }),
    );
    expect(gPost.status).toBe(200);
    const gUpdated = (await gPost.json()) as { ok: boolean; policy: typeof DEFAULT_GIT_POLICY };
    expect(gUpdated.policy.push).toBe("ask");
    expect(gUpdated.policy.approvalTimeoutSec).toBe(90);

    // Per-repo GET
    const rGet = await routes["/api/admin/repos/:repoId/git/policy"].GET(
      makeReq("/api/admin/repos/demo/git/policy", { params: { repoId: "demo" } }),
    );
    expect(rGet.status).toBe(200);
    const rBody = (await rGet.json()) as {
      ok: boolean;
      repoId: string;
      globalPolicy: typeof DEFAULT_GIT_POLICY;
      override: Record<string, unknown> | null;
      effectivePolicy: typeof DEFAULT_GIT_POLICY;
    };
    expect(rBody.ok).toBe(true);
    expect(rBody.repoId).toBe("demo");
    expect(rBody.override).toBeNull();
    expect(rBody.effectivePolicy.push).toBe("ask");

    // Per-repo POST override
    const rPost = await routes["/api/admin/repos/:repoId/git/policy"].POST(
      makeReq("/api/admin/repos/demo/git/policy", {
        method: "POST",
        params: { repoId: "demo" },
        body: { override: { commit: "ask", protectedBranches: ["main", "release/*"] } },
      }),
    );
    expect(rPost.status).toBe(200);
    const rSaved = (await rPost.json()) as typeof rBody;
    expect(rSaved.effectivePolicy.commit).toBe("ask");
    expect(rSaved.effectivePolicy.protectedBranches).toEqual(["main", "release/*"]);

    // Per-repo POST reset (override: null)
    const rReset = await routes["/api/admin/repos/:repoId/git/policy"].POST(
      makeReq("/api/admin/repos/demo/git/policy", {
        method: "POST",
        params: { repoId: "demo" },
        body: { override: null },
      }),
    );
    expect(rReset.status).toBe(200);
    const rCleared = (await rReset.json()) as typeof rBody;
    expect(rCleared.override).toBeNull();
    expect(rCleared.effectivePolicy.commit).toBe("allow");

    // Partial global POST preserves previously saved fields instead of resetting omitted keys to defaults
    const gPartial = await routes["/api/admin/git/policy"].POST(
      makeReq("/api/admin/git/policy", { method: "POST", body: { localBranch: "ask" } }),
    );
    expect(gPartial.status).toBe(200);
    const gPartialBody = (await gPartial.json()) as { ok: boolean; policy: typeof DEFAULT_GIT_POLICY };
    expect(gPartialBody.policy.localBranch).toBe("ask");
    expect(gPartialBody.policy.push).toBe("ask");
    expect(gPartialBody.policy.approvalTimeoutSec).toBe(90);

    // Partial per-repo override stores ONLY the specified keys (no default-filled keys)
    const rPartial = await routes["/api/admin/repos/:repoId/git/policy"].POST(
      makeReq("/api/admin/repos/demo/git/policy", {
        method: "POST",
        params: { repoId: "demo" },
        body: { override: { forcePush: "ask" } },
      }),
    );
    expect(rPartial.status).toBe(200);
    const rPartialBody = (await rPartial.json()) as typeof rBody;
    expect(rPartialBody.override).toEqual({ forcePush: "ask" });
    expect(rPartialBody.effectivePolicy.push).toBe("ask");
    expect(rPartialBody.effectivePolicy.forcePush).toBe("ask");

    // Pending approvals are invalidated when policy changes so stale requests cannot execute
    let staleExecuted = false;
    const stalePending = gitApprovals.requestApproval({
      repoId: "demo",
      repoName: "demo",
      operation: "git_push",
      group: "push",
      summary: "Stale push approval",
      timeoutSec: 30,
      execute: async () => {
        staleExecuted = true;
        return { summary: "should never execute", data: {} };
      },
    });
    const pendingId = gitApprovals.listPending("demo")[0]!.id;
    const denyRes = await routes["/api/admin/git/policy"].POST(
      makeReq("/api/admin/git/policy", { method: "POST", body: { push: "deny" } }),
    );
    expect(denyRes.status).toBe(200);
    const staleOutcome = await stalePending;
    expect(staleOutcome.approved).toBe(false);
    expect(staleOutcome.status).toBe("rejected");
    expect(staleExecuted).toBe(false);
    const approveStale = await gitApprovals.approve(pendingId);
    expect(approveStale.ok).toBe(false);

    // Clear override for subsequent tests
    await routes["/api/admin/repos/:repoId/git/policy"].POST(
      makeReq("/api/admin/repos/demo/git/policy", {
        method: "POST",
        params: { repoId: "demo" },
        body: { override: null },
      }),
    );
  });

  test("status, stage, commit, branches, stash, and approvals endpoints match contracts", async () => {
    await writeFile(path.join(repoDir, "hello.txt"), "contract\n", "utf8");

    const stRes = await routes["/api/admin/repos/:repoId/git/status"].GET(
      makeReq("/api/admin/repos/demo/git/status", { params: { repoId: "demo" } }),
    );
    expect(stRes.status).toBe(200);
    const stBody = (await stRes.json()) as {
      ok: boolean;
      status: { isGit: boolean; branch: string };
      effectivePolicy: unknown;
      isProtected: boolean;
    };
    expect(stBody.ok).toBe(true);
    expect(stBody.status.isGit).toBe(true);
    expect(stBody.status.branch).toBe("main");
    expect(stBody.isProtected).toBe(true);

    const stageRes = await routes["/api/admin/repos/:repoId/git/stage"].POST(
      makeReq("/api/admin/repos/demo/git/stage", {
        method: "POST",
        params: { repoId: "demo" },
        body: { paths: "all" },
      }),
    );
    expect(stageRes.status).toBe(200);

    const commitRes = await routes["/api/admin/repos/:repoId/git/commit-action"].POST(
      makeReq("/api/admin/repos/demo/git/commit-action", {
        method: "POST",
        params: { repoId: "demo" },
        body: { message: "add hello" },
      }),
    );
    expect(commitRes.status).toBe(200);

    const brCreate = await routes["/api/admin/repos/:repoId/git/branch"].POST(
      makeReq("/api/admin/repos/demo/git/branch", {
        method: "POST",
        params: { repoId: "demo" },
        body: { action: "create", name: "feat/contract", startPoint: "main", checkout: true },
      }),
    );
    expect(brCreate.status).toBe(200);

    // Approvals list contract returns `items` + `pendingCount`
    const pendingPromise = gitApprovals.requestApproval({
      repoId: "demo",
      repoName: "Demo Repo",
      operation: "git_commit",
      group: "commit",
      summary: "Contract test approval",
      timeoutSec: 30,
      execute: async () => ({ summary: "ok", data: {} }),
    });

    const listRes = await routes["/api/admin/git/approvals"].GET(makeReq("/api/admin/git/approvals?repoId=demo"));
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { ok: boolean; pendingCount: number; items: Array<{ id: string }> };
    expect(listBody.ok).toBe(true);
    expect(listBody.pendingCount).toBe(1);
    expect(listBody.items.length).toBe(1);

    const rejRes = await routes["/api/admin/git/approvals/:id/reject"].POST(
      makeReq(`/api/admin/git/approvals/${listBody.items[0]!.id}/reject`, {
        method: "POST",
        params: { id: listBody.items[0]!.id },
        body: { reason: "contract test" },
      }),
    );
    expect(rejRes.status).toBe(200);
    const outcome = await pendingPromise;
    expect(outcome.status).toBe("rejected");
  });

  test("general admin repo mutation endpoint invalidates pending approvals and bumps policy revision", async () => {
    const config = appConfigSchema.parse({});
    const adminToken = await tokens.getAdminToken();
    const adminRoutes = createAdminRoutes({
      config,
      repos,
      tokens,
      audit,
      gitApprovals,
      version: "test",
      instanceId: "test-instance",
      dataDir,
      getPublicBaseUrl: () => "",
    });
    const authHeaders = {
      authorization: `Bearer ${adminToken}`,
      host: "127.0.0.1:8788",
    };

    const revBefore = gitApprovals.getPolicyRevision("demo");
    const pendingUpsert = gitApprovals.requestApproval({
      repoId: "demo",
      repoName: "Demo Repo",
      operation: "git_push",
      group: "push",
      summary: "Pending before repo upsert",
      timeoutSec: 30,
      execute: async () => ({ summary: "should not run", data: {} }),
    });

    const upsertRes = await adminRoutes["/api/admin/repos"].POST(
      makeReq("/api/admin/repos", {
        method: "POST",
        headers: authHeaders,
        body: {
          action: "upsert",
          repo: {
            id: "demo",
            name: "Demo Repo Updated",
            path: repoDir,
            profile: "standard",
            allowWrite: true,
            allowShell: false,
            enabled: true,
          },
        },
      }),
    );
    expect(upsertRes.status).toBe(200);
    const upsertOutcome = await pendingUpsert;
    expect(upsertOutcome.status).toBe("rejected");
    expect(gitApprovals.getPolicyRevision("demo")).not.toBe(revBefore);

    const pendingDisable = gitApprovals.requestApproval({
      repoId: "demo",
      repoName: "Demo Repo Updated",
      operation: "git_commit",
      group: "commit",
      summary: "Pending before repo disable",
      timeoutSec: 30,
      execute: async () => ({ summary: "should not run", data: {} }),
    });
    const disableRes = await adminRoutes["/api/admin/repos"].POST(
      makeReq("/api/admin/repos", {
        method: "POST",
        headers: authHeaders,
        body: { action: "setEnabled", id: "demo", enabled: false },
      }),
    );
    expect(disableRes.status).toBe(200);
    const disableOutcome = await pendingDisable;
    expect(disableOutcome.status).toBe("rejected");

    await adminRoutes["/api/admin/repos"].POST(
      makeReq("/api/admin/repos", {
        method: "POST",
        headers: authHeaders,
        body: { action: "setEnabled", id: "demo", enabled: true },
      }),
    );
  });
});
