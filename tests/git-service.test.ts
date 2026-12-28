import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GitService, sanitizeBranchName, sanitizeGitRef, sanitizeRepoRelPath } from "../src/git/service.ts";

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

describe("GitService", () => {
  let tmpRoot = "";
  let repoDir = "";
  let nonGitDir = "";
  const service = new GitService();

  beforeAll(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "gmcp-git-svc-"));
    repoDir = path.join(tmpRoot, "repo");
    nonGitDir = path.join(tmpRoot, "plain");
    await Bun.write(path.join(nonGitDir, "hello.txt"), "not a repo");
    await Bun.write(path.join(repoDir, "README.md"), "# Demo\n");

    await runGitCmd(repoDir, ["init", "-b", "main"]);
    await runGitCmd(repoDir, ["config", "user.name", "GMcp Test"]);
    await runGitCmd(repoDir, ["config", "user.email", "test@gmcp.local"]);
    await runGitCmd(repoDir, ["add", "README.md"]);
    await runGitCmd(repoDir, ["commit", "-m", "initial commit"]);
  });

  afterAll(async () => {
    if (tmpRoot) {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  test("sanitizers reject unsafe refs, branch names, and path traversal", () => {
    expect(sanitizeGitRef("--exec=calc")).toBeNull();
    expect(sanitizeGitRef("main..HEAD")).toBeNull();
    expect(sanitizeGitRef("feat/valid-1.0")).toBe("feat/valid-1.0");

    expect(sanitizeBranchName("-bad")).toBeNull();
    expect(sanitizeBranchName("bad..name")).toBeNull();
    expect(sanitizeBranchName("feat/git-manager")).toBe("feat/git-manager");

    expect(sanitizeRepoRelPath("../secret.txt")).toBeNull();
    expect(sanitizeRepoRelPath("/etc/passwd")).toBeNull();
    expect(sanitizeRepoRelPath("src\\app.ts")).toBe("src/app.ts");
  });

  test("getStatus returns isGit: false for non-git directory and clean status for git repo", async () => {
    const plain = await service.getStatus(nonGitDir);
    expect(plain.isGit).toBe(false);

    const status = await service.getStatus(repoDir);
    expect(status.isGit).toBe(true);
    expect(status.branch).toBe("main");
    expect(status.isClean).toBe(true);
  });

  test("stage, unstage, commit, branch, stash, and merge workflows succeed", async () => {
    await writeFile(path.join(repoDir, "notes.txt"), "hello world\n", "utf8");
    const dirty = await service.getStatus(repoDir);
    expect(dirty.isClean).toBe(false);
    expect(dirty.files.some((f) => f.path === "notes.txt" && f.status === "?")).toBe(true);

    const staged = await service.stageFiles(repoDir, ["notes.txt"]);
    expect(staged.ok).toBe(true);

    const unstaged = await service.unstageFiles(repoDir, ["notes.txt"]);
    expect(unstaged.ok).toBe(true);

    const committed = await service.commit(repoDir, "add notes", ["notes.txt"]);
    expect(committed.ok).toBe(true);

    const created = await service.createBranch(repoDir, "feat/demo");
    expect(created.ok).toBe(true);

    const branches = await service.listBranches(repoDir);
    expect(branches.current).toBe("feat/demo");
    expect(branches.branches.some((b) => b.name === "feat/demo" && b.current)).toBe(true);

    // Modify file, stash it, pop it, commit it on feat/demo
    await writeFile(path.join(repoDir, "notes.txt"), "hello world\nsecond line\n", "utf8");
    const stashCreated = await service.createStash(repoDir, "wip notes");
    expect(stashCreated.ok).toBe(true);

    const stashes = await service.listStashes(repoDir);
    expect(stashes.length).toBe(1);

    const stashPopped = await service.applyStash(repoDir, "stash@{0}", true);
    expect(stashPopped.ok).toBe(true);

    const commitFeat = await service.commit(repoDir, "update notes on feature", ["notes.txt"]);
    expect(commitFeat.ok).toBe(true);

    const cmp = await service.compareBranches(repoDir, "main", "feat/demo");
    expect(cmp.ok).toBe(true);
    expect(cmp.commits?.length).toBe(1);
    expect(cmp.files?.some((f) => f.path === "notes.txt")).toBe(true);

    const backToMain = await service.checkoutBranch(repoDir, "main");
    expect(backToMain.ok).toBe(true);

    const merged = await service.merge(repoDir, "feat/demo");
    expect(merged.ok).toBe(true);

    const deleted = await service.deleteBranch(repoDir, "feat/demo");
    expect(deleted.ok).toBe(true);
  });

  test("discardFiles respects includeUntracked and per-repo lock serializes parallel mutations", async () => {
    await writeFile(path.join(repoDir, "temp-untracked.txt"), "scratch\n", "utf8");
    const denied = await service.discardFiles(repoDir, ["temp-untracked.txt"], false);
    expect(denied.ok).toBe(false);
    expect(denied.error).toContain("includeUntracked");

    const allowed = await service.discardFiles(repoDir, ["temp-untracked.txt"], true);
    expect(allowed.ok).toBe(true);

    // Concurrent stage calls on the same repo must serialize cleanly without index.lock failure
    await writeFile(path.join(repoDir, "a.txt"), "a\n", "utf8");
    await writeFile(path.join(repoDir, "b.txt"), "b\n", "utf8");
    const [r1, r2] = await Promise.all([
      service.stageFiles(repoDir, ["a.txt"]),
      service.stageFiles(repoDir, ["b.txt"]),
    ]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);

    await service.unstageFiles(repoDir, "all");
    await service.discardFiles(repoDir, ["a.txt", "b.txt"], true);
  });
});
