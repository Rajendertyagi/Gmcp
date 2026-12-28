import { access, rm, stat } from "node:fs/promises";
import path from "node:path";
import { simpleGit, type SimpleGit } from "simple-git";
import { resolveGitBin } from "../ops/binaries.ts";
import { resolveRepoPath, toRepoRelative } from "../security/paths.ts";
import { isProtectedBranch } from "./policy.ts";
import {
  DEFAULT_PROTECTED_BRANCHES,
  type GitActionResult,
  type GitBranchInfo,
  type GitRepoStatus,
  type GitStashEntry,
  type GitStatusFile,
  type GitStuckState,
} from "./types.ts";

const SAFE_REF_RE = /^[A-Za-z0-9._/~^@:+-]+$/;
const SAFE_BRANCH_RE = /^[A-Za-z0-9._/-]+$/;

export function sanitizeGitRef(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-") || trimmed.includes("..") || trimmed.includes("@{")) return null;
  if (!SAFE_REF_RE.test(trimmed)) return null;
  return trimmed;
}

export function sanitizeBranchName(raw: string): string | null {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith("-") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".lock") ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.includes("@{")
  ) {
    return null;
  }
  if (!SAFE_BRANCH_RE.test(trimmed)) return null;
  return trimmed;
}

export function sanitizeRepoRelPath(raw: string): string | null {
  const normalized = raw.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  if (
    !normalized ||
    normalized.includes("\0") ||
    normalized.startsWith("/") ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.split("/").some((seg) => seg === "..")
  ) {
    return null;
  }
  return normalized;
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function resolveGitDir(repoRoot: string): Promise<string | null> {
  const dotGit = path.join(repoRoot, ".git");
  try {
    const st = await stat(dotGit);
    if (st.isDirectory()) return dotGit;
    if (st.isFile()) {
      const content = await Bun.file(dotGit).text();
      const match = content.match(/^gitdir:\s*(.+)$/m);
      if (match?.[1]) {
        return path.resolve(repoRoot, match[1].trim());
      }
    }
  } catch {
    // not a git repo or nested inside parent
  }
  return null;
}

export class GitService {
  private createClient(repoRoot: string, timeoutMs = 15_000): SimpleGit {
    const gitBin = resolveGitBin() ?? "git";
    return simpleGit({
      baseDir: repoRoot,
      binary: gitBin,
      maxConcurrentProcesses: 4,
      trimmed: false,
      timeout: { block: timeoutMs },
    });
  }

  private async detectStuckState(repoRoot: string, currentBranch: string | null): Promise<GitStuckState> {
    const gitDir = await resolveGitDir(repoRoot);
    if (!gitDir) {
      return { inMerge: false, inRebase: false, inCherryPick: false, detachedHead: false };
    }
    const [inMerge, rebaseMerge, rebaseApply, inCherryPick] = await Promise.all([
      exists(path.join(gitDir, "MERGE_HEAD")),
      exists(path.join(gitDir, "rebase-merge")),
      exists(path.join(gitDir, "rebase-apply")),
      exists(path.join(gitDir, "CHERRY_PICK_HEAD")),
    ]);
    return {
      inMerge,
      inRebase: rebaseMerge || rebaseApply,
      inCherryPick,
      detachedHead: currentBranch === "HEAD" || currentBranch === "(detached)",
    };
  }

  async getStatus(repoRoot: string): Promise<GitRepoStatus> {
    const empty: GitRepoStatus = {
      isGit: false,
      branch: null,
      oid: null,
      tracking: null,
      ahead: 0,
      behind: 0,
      isClean: true,
      stuck: { inMerge: false, inRebase: false, inCherryPick: false, detachedHead: false },
      counts: { total: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
      files: [],
      conflicted: [],
    };

    const git = this.createClient(repoRoot, 8_000);
    const isRepo = await git.checkIsRepo().catch(() => false);
    if (!isRepo) return empty;

    const [status, oid] = await Promise.all([
      git.status(),
      git.revparse(["--short", "HEAD"]).then((s) => s.trim()).catch(() => null),
    ]);

    const files: GitStatusFile[] = [];
    const conflictedSet = new Set(status.conflicted.map((p) => p.replaceAll("\\", "/")));
    const renamedMap = new Map(
      status.renamed.map((r) => [r.to.replaceAll("\\", "/"), r.from.replaceAll("\\", "/")]),
    );

    let stagedCount = 0;
    let unstagedCount = 0;
    let untrackedCount = 0;

    for (const f of status.files) {
      const cleanPath = f.path.replaceAll("\\", "/");
      const x = f.index;
      const y = f.working_dir;
      const isUntracked = x === "?" && y === "?";
      const isConflicted = conflictedSet.has(cleanPath) || x === "U" || y === "U";
      const staged = !isUntracked && !isConflicted && x !== " " && x !== "";
      const unstaged = !isUntracked && !isConflicted && y !== " " && y !== "";

      let code: GitStatusFile["status"] = "M";
      if (isConflicted) code = "U";
      else if (isUntracked) code = "?";
      else if (x === "D" || y === "D") code = "D";
      else if (x === "A" || y === "A") code = "A";
      else if (x === "R" || y === "R" || renamedMap.has(cleanPath)) code = "R";
      else if (x === "C" || y === "C") code = "C";

      if (staged) stagedCount++;
      if (unstaged) unstagedCount++;
      if (isUntracked) untrackedCount++;

      const origPath = renamedMap.get(cleanPath);
      files.push({
        path: cleanPath,
        ...(origPath ? { origPath } : {}),
        status: code,
        staged,
        unstaged,
      });
    }

    const stuck = await this.detectStuckState(repoRoot, status.current);
    const conflicted = [...conflictedSet];

    return {
      isGit: true,
      branch: status.current || null,
      oid,
      tracking: status.tracking || null,
      ahead: status.ahead,
      behind: status.behind,
      isClean: status.isClean(),
      stuck,
      counts: {
        total: files.length,
        staged: stagedCount,
        unstaged: unstagedCount,
        untracked: untrackedCount,
        conflicted: conflicted.length,
      },
      files,
      conflicted,
    };
  }

  async listBranches(
    repoRoot: string,
    protectedBranches: readonly string[] = DEFAULT_PROTECTED_BRANCHES,
  ): Promise<{ current: string | null; branches: GitBranchInfo[] }> {
    const git = this.createClient(repoRoot, 8_000);
    const summary = await git.branch(["-a"]);
    const branches: GitBranchInfo[] = [];

    for (const [name, info] of Object.entries(summary.branches)) {
      if (name.includes("->")) continue;
      const isRemote = name.startsWith("remotes/");
      const displayName = isRemote ? name.replace(/^remotes\//, "") : name;
      branches.push({
        name: displayName,
        current: info.current,
        remote: isRemote,
        commit: info.commit,
        label: info.label,
        isProtected: !isRemote && isProtectedBranch(displayName, protectedBranches),
      });
    }

    branches.sort((a, b) => {
      if (a.current !== b.current) return a.current ? -1 : 1;
      if (a.remote !== b.remote) return a.remote ? 1 : -1;
      return a.name.localeCompare(b.name);
    });

    return { current: summary.current || null, branches };
  }

  async checkoutBranch(repoRoot: string, branch: string): Promise<GitActionResult> {
    const safe = sanitizeBranchName(branch);
    if (!safe) return { ok: false, summary: "", error: `Invalid branch name: ${branch}` };
    const git = this.createClient(repoRoot, 15_000);
    try {
      await git.checkout(safe);
      return { ok: true, branch: safe, summary: `Switched to branch ${safe}` };
    } catch (err) {
      return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async createBranch(
    repoRoot: string,
    name: string,
    startPoint?: string,
    checkout = true,
  ): Promise<GitActionResult> {
    const safeName = sanitizeBranchName(name);
    if (!safeName) return { ok: false, summary: "", error: `Invalid branch name: ${name}` };
    let safeStart: string | undefined;
    if (startPoint?.trim()) {
      const checked = sanitizeGitRef(startPoint);
      if (!checked) return { ok: false, summary: "", error: `Invalid start point: ${startPoint}` };
      safeStart = checked;
    }

    const git = this.createClient(repoRoot, 15_000);
    try {
      if (checkout) {
        if (safeStart) {
          await git.checkoutBranch(safeName, safeStart);
        } else {
          await git.checkoutLocalBranch(safeName);
        }
        return { ok: true, branch: safeName, summary: `Created and switched to branch ${safeName}` };
      }
      const args = safeStart ? ["branch", "--", safeName, safeStart] : ["branch", "--", safeName];
      await git.raw(args);
      return { ok: true, branch: safeName, summary: `Created branch ${safeName}` };
    } catch (err) {
      return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async renameBranch(repoRoot: string, oldName: string, newName: string): Promise<GitActionResult> {
    const safeOld = sanitizeBranchName(oldName);
    const safeNew = sanitizeBranchName(newName);
    if (!safeOld || !safeNew) {
      return { ok: false, summary: "", error: "Invalid branch name" };
    }
    const git = this.createClient(repoRoot, 15_000);
    try {
      await git.raw(["branch", "-m", "--", safeOld, safeNew]);
      return { ok: true, branch: safeNew, summary: `Renamed branch ${safeOld} to ${safeNew}` };
    } catch (err) {
      return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async deleteBranch(repoRoot: string, name: string, force = false): Promise<GitActionResult> {
    const safeName = sanitizeBranchName(name);
    if (!safeName) return { ok: false, summary: "", error: `Invalid branch name: ${name}` };
    const git = this.createClient(repoRoot, 15_000);
    try {
      await git.deleteLocalBranch(safeName, force);
      return { ok: true, branch: safeName, summary: `Deleted local branch ${safeName}` };
    } catch (err) {
      return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async stageFiles(repoRoot: string, paths: string[] | "all"): Promise<GitActionResult> {
    const git = this.createClient(repoRoot, 15_000);
    try {
      if (paths === "all") {
        await git.add(["-A"]);
        return { ok: true, summary: "Staged all changes" };
      }
      const clean = paths.map(sanitizeRepoRelPath);
      if (clean.some((p) => !p)) return { ok: false, summary: "", error: "Invalid file path" };
      await git.raw(["add", "--", ...(clean as string[])]);
      return { ok: true, summary: `Staged ${clean.length} file(s)` };
    } catch (err) {
      return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async unstageFiles(repoRoot: string, paths: string[] | "all"): Promise<GitActionResult> {
    const git = this.createClient(repoRoot, 15_000);
    try {
      if (paths === "all") {
        await git.raw(["reset", "HEAD"]).catch(async () => {
          await git.raw(["rm", "--cached", "-r", "."]);
        });
        return { ok: true, summary: "Unstaged all changes" };
      }
      const clean = paths.map(sanitizeRepoRelPath);
      if (clean.some((p) => !p)) return { ok: false, summary: "", error: "Invalid file path" };
      await git.raw(["reset", "HEAD", "--", ...(clean as string[])]).catch(async () => {
        await git.raw(["rm", "--cached", "--", ...(clean as string[])]);
      });
      return { ok: true, summary: `Unstaged ${clean.length} file(s)` };
    } catch (err) {
      return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async discardFiles(repoRoot: string, paths: string[]): Promise<GitActionResult> {
    const clean = paths.map(sanitizeRepoRelPath);
    if (clean.length === 0 || clean.some((p) => !p)) {
      return { ok: false, summary: "", error: "Invalid file path" };
    }
    const git = this.createClient(repoRoot, 15_000);
    try {
      const status = await git.status();
      const untrackedSet = new Set(status.not_added.map((p) => p.replaceAll("\\", "/")));
      const tracked: string[] = [];
      const untracked: string[] = [];

      for (const rel of clean as string[]) {
        if (untrackedSet.has(rel)) untracked.push(rel);
        else tracked.push(rel);
      }

      if (tracked.length > 0) {
        await git.raw(["checkout", "--", ...tracked]);
      }
      for (const rel of untracked) {
        const abs = await resolveRepoPath(repoRoot, rel);
        const verifiedRel = toRepoRelative(repoRoot, abs).replaceAll("\\", "/");
        if (verifiedRel === rel) {
          await rm(abs, { force: true });
        }
      }
      return { ok: true, summary: `Discarded changes in ${clean.length} file(s)` };
    } catch (err) {
      return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async commit(repoRoot: string, message: string, paths?: string[]): Promise<GitActionResult> {
    const trimmed = message.trim();
    if (!trimmed) return { ok: false, summary: "", error: "Commit message is required" };
    const git = this.createClient(repoRoot, 20_000);
    try {
      if (paths && paths.length > 0) {
        const clean = paths.map(sanitizeRepoRelPath);
        if (clean.some((p) => !p)) return { ok: false, summary: "", error: "Invalid file path" };
        await git.raw(["add", "--", ...(clean as string[])]);
        const res = await git.commit(trimmed, clean as string[], { "--only": null });
        return {
          ok: true,
          commit: res.commit,
          branch: res.branch,
          summary: `Committed ${res.commit || "changes"} (${clean.length} file(s))`,
        };
      }
      const res = await git.commit(trimmed);
      return {
        ok: true,
        commit: res.commit,
        branch: res.branch,
        summary: `Committed ${res.commit || "changes"}`,
      };
    } catch (err) {
      return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async fetch(repoRoot: string, remote?: string, prune = true): Promise<GitActionResult> {
    const git = this.createClient(repoRoot, 30_000);
    try {
      const args: string[] = [];
      if (prune) args.push("--prune");
      if (remote?.trim()) {
        const safeRemote = sanitizeBranchName(remote);
        if (!safeRemote) return { ok: false, summary: "", error: `Invalid remote: ${remote}` };
        args.push(safeRemote);
      } else {
        args.push("--all");
      }
      await git.fetch(args);
      return { ok: true, summary: remote ? `Fetched from ${remote}` : "Fetched all remotes" };
    } catch (err) {
      return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async pull(
    repoRoot: string,
    remote?: string,
    branch?: string,
    mode: "ff-only" | "merge" | "rebase" = "ff-only",
  ): Promise<GitActionResult> {
    const git = this.createClient(repoRoot, 30_000);
    try {
      const options: Record<string, null> =
        mode === "ff-only"
          ? { "--ff-only": null }
          : mode === "rebase"
            ? { "--rebase": null }
            : { "--no-rebase": null };
      const safeRemote = remote?.trim() ? sanitizeBranchName(remote) : undefined;
      const safeBranch = branch?.trim() ? sanitizeBranchName(branch) : undefined;
      if (remote?.trim() && !safeRemote) return { ok: false, summary: "", error: `Invalid remote: ${remote}` };
      if (branch?.trim() && !safeBranch) return { ok: false, summary: "", error: `Invalid branch: ${branch}` };
      const res = await git.pull(safeRemote ?? undefined, safeBranch ?? undefined, options);
      return {
        ok: true,
        summary: `Pulled (${res.summary.changes} changed, +${res.summary.insertions}/-${res.summary.deletions})`,
      };
    } catch (err) {
      return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async push(
    repoRoot: string,
    remote = "origin",
    branch?: string,
    setUpstream = true,
  ): Promise<GitActionResult> {
    const safeRemote = sanitizeBranchName(remote);
    if (!safeRemote) return { ok: false, summary: "", error: `Invalid remote: ${remote}` };
    const git = this.createClient(repoRoot, 30_000);
    try {
      const status = await git.status();
      const targetBranch = branch?.trim() ? sanitizeBranchName(branch) : status.current;
      if (!targetBranch) return { ok: false, summary: "", error: "No active branch to push" };

      const needsUpstream = setUpstream && !status.tracking;
      const args = needsUpstream
        ? ["push", "--set-upstream", safeRemote, targetBranch]
        : ["push", safeRemote, targetBranch];
      await git.raw(args);
      return {
        ok: true,
        branch: targetBranch,
        summary: needsUpstream
          ? `Pushed ${targetBranch} to ${safeRemote} (upstream set)`
          : `Pushed ${targetBranch} to ${safeRemote}`,
      };
    } catch (err) {
      return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async merge(
    repoRoot: string,
    sourceBranch: string,
    opts: { noFf?: boolean; squash?: boolean } = {},
  ): Promise<GitActionResult> {
    const safeSource = sanitizeBranchName(sourceBranch);
    if (!safeSource) return { ok: false, summary: "", error: `Invalid branch: ${sourceBranch}` };
    const git = this.createClient(repoRoot, 20_000);
    const args: string[] = [];
    if (opts.noFf) args.push("--no-ff");
    if (opts.squash) args.push("--squash");
    args.push(safeSource);
    try {
      await git.merge(args);
      return { ok: true, summary: `Merged ${safeSource} cleanly` };
    } catch (err) {
      const status = await git.status().catch(() => null);
      const conflicts = status?.conflicted ?? [];
      if (conflicts.length > 0) {
        return {
          ok: false,
          conflicts,
          summary: `Merge conflicts in ${conflicts.length} file(s)`,
          error: `Merge conflicts in: ${conflicts.join(", ")}`,
        };
      }
      return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async abortMerge(repoRoot: string): Promise<GitActionResult> {
    const git = this.createClient(repoRoot, 15_000);
    try {
      await git.merge(["--abort"]);
      return { ok: true, summary: "Aborted in-progress merge" };
    } catch (err) {
      return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async abortRebase(repoRoot: string): Promise<GitActionResult> {
    const git = this.createClient(repoRoot, 15_000);
    try {
      await git.rebase(["--abort"]);
      return { ok: true, summary: "Aborted in-progress rebase" };
    } catch (err) {
      return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async abortCherryPick(repoRoot: string): Promise<GitActionResult> {
    const git = this.createClient(repoRoot, 15_000);
    try {
      await git.raw(["cherry-pick", "--abort"]);
      return { ok: true, summary: "Aborted in-progress cherry-pick" };
    } catch (err) {
      return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async listStashes(repoRoot: string): Promise<GitStashEntry[]> {
    const git = this.createClient(repoRoot, 8_000);
    const raw = await git.raw(["stash", "list", "--format=%gd%x1f%aI%x1f%gs"]).catch(() => "");
    const entries: GitStashEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [ref, date, message] = line.split("\x1f");
      if (!ref) continue;
      entries.push({
        index: entries.length,
        ref: ref.trim(),
        date: (date ?? "").trim(),
        message: (message ?? "").trim(),
      });
    }
    return entries;
  }

  async createStash(
    repoRoot: string,
    message?: string,
    includeUntracked = true,
  ): Promise<GitActionResult> {
    const git = this.createClient(repoRoot, 15_000);
    const args = ["push"];
    if (includeUntracked) args.push("--include-untracked");
    if (message?.trim()) args.push("-m", message.trim());
    try {
      const out = await git.stash(args);
      if (out.toLowerCase().includes("no local changes to save")) {
        return { ok: false, summary: "", error: "No local changes to stash" };
      }
      return { ok: true, summary: message?.trim() ? `Stashed: ${message.trim()}` : "Created stash" };
    } catch (err) {
      return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async applyStash(repoRoot: string, ref: string, pop = false): Promise<GitActionResult> {
    const trimmed = ref.trim();
    if (!/^stash@\{\d+\}$/.test(trimmed)) {
      return { ok: false, summary: "", error: `Invalid stash ref: ${ref}` };
    }
    const git = this.createClient(repoRoot, 15_000);
    try {
      await git.stash([pop ? "pop" : "apply", trimmed]);
      return { ok: true, summary: `${pop ? "Popped" : "Applied"} ${trimmed}` };
    } catch (err) {
      return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async dropStash(repoRoot: string, ref: string): Promise<GitActionResult> {
    const trimmed = ref.trim();
    if (!/^stash@\{\d+\}$/.test(trimmed)) {
      return { ok: false, summary: "", error: `Invalid stash ref: ${ref}` };
    }
    const git = this.createClient(repoRoot, 15_000);
    try {
      await git.stash(["drop", trimmed]);
      return { ok: true, summary: `Dropped ${trimmed}` };
    } catch (err) {
      return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async compareBranches(
    repoRoot: string,
    base: string,
    head: string,
  ): Promise<{
    ok: boolean;
    base?: string;
    head?: string;
    ahead?: number;
    behind?: number;
    files?: Array<{ path: string; insertions: number; deletions: number }>;
    commits?: Array<{ hash: string; shortHash: string; author: string; date: string; subject: string }>;
    error?: string;
  }> {
    const safeBase = sanitizeGitRef(base);
    const safeHead = sanitizeGitRef(head);
    if (!safeBase || !safeHead) {
      return { ok: false, error: "Invalid base or head ref" };
    }
    const git = this.createClient(repoRoot, 15_000);
    try {
      const [revListRaw, diffSummary, logRaw] = await Promise.all([
        git.raw(["rev-list", "--left-right", "--count", `${safeBase}...${safeHead}`]),
        git.diffSummary([`${safeBase}...${safeHead}`]),
        git.raw(["log", "--max-count=50", "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x00", `${safeBase}..${safeHead}`]),
      ]);
      const parts = revListRaw.trim().split(/\s+/);
      const behind = Number.parseInt(parts[0] ?? "0", 10) || 0;
      const ahead = Number.parseInt(parts[1] ?? "0", 10) || 0;

      const commits: Array<{ hash: string; shortHash: string; author: string; date: string; subject: string }> = [];
      for (const rec of logRaw.split("\0")) {
        const trimmed = rec.replace(/^\r?\n/, "");
        if (!trimmed) continue;
        const [hash, shortHash, author, date, subject] = trimmed.split("\x1f");
        if (!hash) continue;
        commits.push({
          hash,
          shortHash: shortHash ?? hash.slice(0, 7),
          author: author ?? "",
          date: date ?? "",
          subject: subject ?? "",
        });
      }

      const files = diffSummary.files.map((f) => ({
        path: f.file.replaceAll("\\", "/"),
        insertions: "insertions" in f ? f.insertions : 0,
        deletions: "deletions" in f ? f.deletions : 0,
      }));

      return { ok: true, base: safeBase, head: safeHead, ahead, behind, files, commits };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
