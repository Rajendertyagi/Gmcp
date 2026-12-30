import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { simpleGit } from "simple-git";
import { GitApprovalQueue } from "../src/git/approvals.ts";
import { GitService } from "../src/git/service.ts";
import { DEFAULT_GIT_POLICY } from "../src/git/types.ts";
import { createAdminGitActionRoutes } from "../src/http/routes-git-actions.ts";
import { resolveGitBin } from "../src/ops/binaries.ts";
import { closeAllTestStores, openTestStoresInDir } from "./helpers/sqlite-test-env.ts";
import type { AppConfig } from "../src/types.ts";

async function initTempGitRepo(parentDir: string, name = "main-repo"): Promise<string> {
  const repoDir = path.join(parentDir, name);
  const gitBin = resolveGitBin() ?? "git";
  const git = simpleGit({ binary: gitBin });
  await git.raw(["init", "-b", "main", repoDir]);
  const repoGit = simpleGit({ baseDir: repoDir, binary: gitBin });
  await repoGit.addConfig("user.email", "test@gmcp.local");
  await repoGit.addConfig("user.name", "GMcp Test");
  await writeFile(path.join(repoDir, "README.md"), "# Test Repo\n", "utf8");
  await repoGit.add(["README.md"]);
  await repoGit.commit("initial commit");
  return repoDir;
}

describe("GitService worktrees", () => {
  let tmpRoot = "";
  let repoDir = "";
  const service = new GitService();

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "gmcp-wt-"));
    repoDir = await initTempGitRepo(tmpRoot);
  });

  afterEach(async () => {
    closeAllTestStores();
    if (tmpRoot) {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  test("lists main worktree, adds linked worktree, locks/unlocks, and removes safely", async () => {
    const initial = await service.listWorktrees(repoDir);
    expect(initial.length).toBe(1);
    expect(initial[0]?.isMain).toBe(true);
    expect(initial[0]?.isCurrent).toBe(true);
    expect(initial[0]?.branch).toBe("main");

    // Create linked worktree on a new branch with auto-sibling path
    const added = await service.addWorktree(repoDir, { newBranch: "feat/wt-test" });
    expect(added.ok).toBe(true);
    expect(added.branch).toBe("feat/wt-test");
    expect(added.worktreePath).toBeTruthy();

    const afterAdd = await service.listWorktrees(repoDir);
    expect(afterAdd.length).toBe(2);
    const linked = afterAdd.find((w) => !w.isMain);
    expect(linked?.branch).toBe("feat/wt-test");
    expect(linked?.locked).toBe(false);

    // Lock with reason, then unlock
    const locked = await service.lockWorktree(repoDir, linked!.path, true, "active agent");
    expect(locked.ok).toBe(true);
    const afterLock = await service.listWorktrees(repoDir);
    expect(afterLock.find((w) => !w.isMain)?.locked).toBe(true);

    const unlocked = await service.lockWorktree(repoDir, linked!.path, false);
    expect(unlocked.ok).toBe(true);

    // Guardrails: refuse removing main worktree or unknown paths
    const rmMain = await service.removeWorktree(repoDir, repoDir);
    expect(rmMain.ok).toBe(false);
    const rmUnknown = await service.removeWorktree(repoDir, path.join(tmpRoot, "does-not-exist"));
    expect(rmUnknown.ok).toBe(false);

    // Make worktree dirty: non-force remove fails, force remove succeeds
    await writeFile(path.join(linked!.path, "dirty.txt"), "uncommitted\n", "utf8");
    const rmDirty = await service.removeWorktree(repoDir, linked!.path, false);
    expect(rmDirty.ok).toBe(false);
    const rmForce = await service.removeWorktree(repoDir, linked!.path, true);
    expect(rmForce.ok).toBe(true);

    const finalList = await service.listWorktrees(repoDir);
    expect(finalList.length).toBe(1);
  });

  test("prunes stale worktree metadata when linked directory is deleted externally", async () => {
    const added = await service.addWorktree(repoDir, { newBranch: "feat/stale-wt" });
    expect(added.ok).toBe(true);

    await rm(added.worktreePath!, { recursive: true, force: true });
    const beforePrune = await service.listWorktrees(repoDir);
    expect(beforePrune.some((w) => w.prunable)).toBe(true);

    const pruned = await service.pruneWorktrees(repoDir);
    expect(pruned.ok).toBe(true);

    const afterPrune = await service.listWorktrees(repoDir);
    expect(afterPrune.length).toBe(1);
  });

  test("rejects worktree paths inside repoRoot and handles flag-like lock reasons safely", async () => {
    const insideRes = await service.addWorktree(repoDir, {
      path: path.join(repoDir, "nested-wt"),
      newBranch: "feat/nested",
    });
    expect(insideRes.ok).toBe(false);
    expect(insideRes.error).toBeTruthy();

    const sameRootRes = await service.addWorktree(repoDir, {
      path: repoDir,
      newBranch: "feat/same-root",
    });
    expect(sameRootRes.ok).toBe(false);

    const added = await service.addWorktree(repoDir, { newBranch: "feat/flag-reason" });
    expect(added.ok).toBe(true);

    const locked = await service.lockWorktree(repoDir, added.worktreePath!, true, "--flag-reason");
    expect(locked.ok).toBe(true);
    const listAfterLock = await service.listWorktrees(repoDir);
    const linked = listAfterLock.find((w) => !w.isMain);
    expect(linked?.locked).toBe(true);
    expect(linked?.lockedReason).toBe("--flag-reason");

    const unlocked = await service.lockWorktree(repoDir, added.worktreePath!, false);
    expect(unlocked.ok).toBe(true);
    const removed = await service.removeWorktree(repoDir, added.worktreePath!);
    expect(removed.ok).toBe(true);
  });
});

describe("Admin worktree HTTP routes", () => {
  let tmpRoot = "";
  let repoDir = "";
  let dataDir = "";

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "gmcp-wt-http-"));
    dataDir = path.join(tmpRoot, "data");
    repoDir = await initTempGitRepo(tmpRoot, "demo-app");
  });

  afterEach(async () => {
    closeAllTestStores();
    if (tmpRoot) {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  test("GET /worktrees and POST /worktree support add+register, lock/unlock, and remove+unregister", async () => {
    const { repos } = await openTestStoresInDir(dataDir);
    await repos.upsertRepo({
      id: "demo",
      name: "Demo App",
      path: repoDir,
      enabled: true,
      profile: "power",
      allowWrite: true,
      allowShell: true,
    });

    const routes = createAdminGitActionRoutes({
      repos,
      config: { gitPolicy: DEFAULT_GIT_POLICY } as AppConfig,
      gitService: new GitService(),
      gitApprovals: new GitApprovalQueue(),
      guard: async () => null,
    });

    const withParams = (req: Request) =>
      Object.assign(req, { params: { repoId: "demo" } });

    // 1. Add worktree + register as GMcp repo
    const addRes = await routes["/api/admin/repos/:repoId/git/worktree"].POST(
      withParams(
        new Request("http://127.0.0.1/api/admin/repos/demo/git/worktree", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "add",
            newBranch: "feat/parallel",
            registerRepo: true,
          }),
        }),
      ),
    );
    expect(addRes.status).toBe(200);
    const addBody = (await addRes.json()) as {
      ok: boolean;
      worktreePath: string;
      registeredRepoId?: string;
    };
    expect(addBody.ok).toBe(true);
    expect(addBody.registeredRepoId).toBe("demo-feat-parallel");

    // 2. GET /worktrees reflects registeredRepoId
    const listRes = await routes["/api/admin/repos/:repoId/git/worktrees"].GET(
      withParams(new Request("http://127.0.0.1/api/admin/repos/demo/git/worktrees")),
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      ok: boolean;
      worktrees: Array<{ path: string; isMain: boolean; registeredRepoId?: string }>;
    };
    expect(listBody.ok).toBe(true);
    expect(listBody.worktrees.length).toBe(2);
    const linked = listBody.worktrees.find((w) => !w.isMain);
    expect(linked?.registeredRepoId).toBe("demo-feat-parallel");

    // 3. Remove worktree + unregister GMcp repo
    const rmRes = await routes["/api/admin/repos/:repoId/git/worktree"].POST(
      withParams(
        new Request("http://127.0.0.1/api/admin/repos/demo/git/worktree", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "remove",
            path: addBody.worktreePath,
            unregisterRepo: true,
          }),
        }),
      ),
    );
    expect(rmRes.status).toBe(200);
    const rmBody = (await rmRes.json()) as { ok: boolean; unregisteredRepoId?: string };
    expect(rmBody.ok).toBe(true);
    expect(rmBody.unregisteredRepoId).toBe("demo-feat-parallel");

    const regAfter = await repos.get();
    expect(regAfter.repos.some((r) => r.id === "demo-feat-parallel")).toBe(false);
  });

  test("rejects registering a prunable worktree with 400", async () => {
    const { repos } = await openTestStoresInDir(dataDir);
    await repos.upsertRepo({
      id: "demo",
      name: "Demo App",
      path: repoDir,
      enabled: true,
      profile: "power",
      allowWrite: true,
      allowShell: true,
    });

    const routes = createAdminGitActionRoutes({
      repos,
      config: { gitPolicy: DEFAULT_GIT_POLICY } as AppConfig,
      gitService: new GitService(),
      gitApprovals: new GitApprovalQueue(),
      guard: async () => null,
    });

    const withParams = (req: Request) =>
      Object.assign(req, { params: { repoId: "demo" } });

    const addRes = await routes["/api/admin/repos/:repoId/git/worktree"].POST(
      withParams(
        new Request("http://127.0.0.1/api/admin/repos/demo/git/worktree", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "add",
            newBranch: "feat/prunable-reg",
            registerRepo: false,
          }),
        }),
      ),
    );
    expect(addRes.status).toBe(200);
    const addBody = (await addRes.json()) as { ok: boolean; worktreePath: string };
    expect(addBody.ok).toBe(true);

    // Delete the linked worktree directory externally so Git marks it prunable
    await rm(addBody.worktreePath, { recursive: true, force: true });

    const regRes = await routes["/api/admin/repos/:repoId/git/worktree"].POST(
      withParams(
        new Request("http://127.0.0.1/api/admin/repos/demo/git/worktree", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "register",
            path: addBody.worktreePath,
          }),
        }),
      ),
    );
    expect(regRes.status).toBe(400);
    const regBody = (await regRes.json()) as { ok: boolean; error?: string };
    expect(regBody.ok).toBe(false);
    expect(regBody.error).toBeTruthy();
  });
});
