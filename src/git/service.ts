import { access, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { refName, simpleGit, type SimpleGit } from "simple-git";
import { resolveGitBin } from "../ops/binaries.ts";
import { resolveRepoPath, toRepoRelative } from "../security/paths.ts";
import { isProtectedBranch } from "./policy.ts";
import { normalizeFsPath, sanitizeBranchName, sanitizeGitRef, sanitizeRepoRelPath } from "./validators.ts";
import {
  DEFAULT_PROTECTED_BRANCHES,
  type GitActionResult,
  type GitBranchInfo,
  type GitRepoStatus,
  type GitStashEntry,
  type GitStatusFile,
  type GitStuckState,
  type GitWorktreeInfo,
} from "./types.ts";

export { sanitizeBranchName, sanitizeGitRef, sanitizeRepoRelPath } from "./validators.ts";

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

function isUnbornHeadError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("ambiguous argument 'head'") ||
    msg.includes("unknown revision") ||
    msg.includes("not a valid object name head") ||
    msg.includes("does not have any commits yet")
  );
}

export interface GitServiceLimits {
  gitProbeTimeoutMs: number;
  gitStatusTimeoutMs: number;
  gitCommandTimeoutMs: number;
  gitMaxConcurrentProcesses: number;
}

export class GitService {
  private readonly repoLocks = new Map<string, Promise<void>>();
  private readonly getLimits: (() => GitServiceLimits) | undefined;

  constructor(getLimits?: () => GitServiceLimits) {
    this.getLimits = getLimits;
  }

  private probeTimeoutMs(): number {
    return Math.max(500, this.getLimits?.().gitProbeTimeoutMs ?? 4_000);
  }

  private statusTimeoutMs(): number {
    return Math.max(500, this.getLimits?.().gitStatusTimeoutMs ?? 8_000);
  }

  private commandTimeoutMs(): number {
    return Math.max(500, this.getLimits?.().gitCommandTimeoutMs ?? 15_000);
  }

  /**
   * Serialize mutating Git operations per repository root to prevent
   * concurrent `.git/index.lock` races between agent tools and Web UI actions.
   */
  private async withRepoLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
    const key = path.resolve(repoRoot).toLowerCase();
    const prev = this.repoLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.then(() => gate);
    this.repoLocks.set(key, next);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.repoLocks.get(key) === next) {
        this.repoLocks.delete(key);
      }
    }
  }

  private createClient(repoRoot: string, timeoutMs?: number, hardTimeout = false): SimpleGit {
    const gitBin = resolveGitBin() ?? "git";
    const effectiveTimeout = timeoutMs ?? this.commandTimeoutMs();
    const maxConcurrent = Math.max(1, this.getLimits?.().gitMaxConcurrentProcesses ?? 4);
    return simpleGit({
      baseDir: repoRoot,
      binary: gitBin,
      maxConcurrentProcesses: maxConcurrent,
      trimmed: false,
      strict: true,
      allowEnvironment: ["GIT_TERMINAL_PROMPT"],
      timeout: hardTimeout
        ? { block: effectiveTimeout, stdOut: false, stdErr: false }
        : { block: effectiveTimeout },
    }).env("GIT_TERMINAL_PROMPT", "0");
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

  async getStatus(repoRoot: string, timeoutMs?: number): Promise<GitRepoStatus> {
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

    const git = this.createClient(repoRoot, timeoutMs ?? this.statusTimeoutMs(), true);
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

  /**
   * Local-only working tree + staged diff shortstat using official simple-git diffSummary.
   * Falls back cleanly for unborn HEAD (repos with no commits yet).
   */
  async getWorkingTreeDiffSummary(
    repoRoot: string,
    timeoutMs?: number,
  ): Promise<{ insertions: number; deletions: number; changed: number }> {
    const git = this.createClient(repoRoot, timeoutMs ?? this.probeTimeoutMs(), true);
    try {
      const summary = await git.diffSummary(["HEAD"]);
      return {
        insertions: summary.insertions,
        deletions: summary.deletions,
        changed: summary.changed,
      };
    } catch (err) {
      if (!isUnbornHeadError(err)) {
        throw err;
      }
      const summary = await git.diffSummary(["--cached"]).catch(() => null);
      return {
        insertions: summary?.insertions ?? 0,
        deletions: summary?.deletions ?? 0,
        changed: summary?.changed ?? 0,
      };
    }
  }

  async listBranches(
    repoRoot: string,
    protectedBranches: readonly string[] = DEFAULT_PROTECTED_BRANCHES,
  ): Promise<{ current: string | null; branches: GitBranchInfo[] }> {
    const git = this.createClient(repoRoot, this.statusTimeoutMs(), true);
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
    return this.withRepoLock(repoRoot, async () => {
      const git = this.createClient(repoRoot);
      try {
        await git.cmd`checkout ${refName(safe)}`;
        return { ok: true, branch: safe, summary: `Switched to branch ${safe}` };
      } catch (err) {
        return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
      }
    });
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

    return this.withRepoLock(repoRoot, async () => {
      const git = this.createClient(repoRoot);
      try {
        if (checkout) {
          if (safeStart) {
            await git.cmd`checkout -b ${refName(safeName)} ${safeStart}`;
          } else {
            await git.cmd`checkout -b ${refName(safeName)}`;
          }
          return { ok: true, branch: safeName, summary: `Created and switched to branch ${safeName}` };
        }
        if (safeStart) {
          await git.cmd`branch ${refName(safeName)} ${safeStart}`;
        } else {
          await git.cmd`branch ${refName(safeName)}`;
        }
        return { ok: true, branch: safeName, summary: `Created branch ${safeName}` };
      } catch (err) {
        return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  async renameBranch(repoRoot: string, oldName: string, newName: string): Promise<GitActionResult> {
    const safeOld = sanitizeBranchName(oldName);
    const safeNew = sanitizeBranchName(newName);
    if (!safeOld || !safeNew) {
      return { ok: false, summary: "", error: "Invalid branch name" };
    }
    return this.withRepoLock(repoRoot, async () => {
      const git = this.createClient(repoRoot);
      try {
        await git.cmd`branch -m ${refName(safeOld)} ${refName(safeNew)}`;
        return { ok: true, branch: safeNew, summary: `Renamed branch ${safeOld} to ${safeNew}` };
      } catch (err) {
        return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  async deleteBranch(repoRoot: string, name: string, force = false): Promise<GitActionResult> {
    const safeName = sanitizeBranchName(name);
    if (!safeName) return { ok: false, summary: "", error: `Invalid branch name: ${name}` };
    return this.withRepoLock(repoRoot, async () => {
      const git = this.createClient(repoRoot);
      try {
        if (force) {
          await git.cmd`branch -D ${refName(safeName)}`;
        } else {
          await git.cmd`branch -d ${refName(safeName)}`;
        }
        return { ok: true, branch: safeName, summary: `Deleted local branch ${safeName}` };
      } catch (err) {
        return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  async stageFiles(repoRoot: string, paths: string[] | "all"): Promise<GitActionResult> {
    return this.withRepoLock(repoRoot, async () => {
      const git = this.createClient(repoRoot);
      try {
        if (paths === "all") {
          await git.cmd`add -A`;
          return { ok: true, summary: "Staged all changes" };
        }
        const clean = paths.map(sanitizeRepoRelPath);
        if (clean.length === 0 || clean.some((p) => !p)) {
          return { ok: false, summary: "", error: "Invalid file path" };
        }
        await git.cmd`add -- ${clean as string[]}`;
        return { ok: true, summary: `Staged ${clean.length} file(s)` };
      } catch (err) {
        return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  async unstageFiles(repoRoot: string, paths: string[] | "all"): Promise<GitActionResult> {
    return this.withRepoLock(repoRoot, async () => {
      const git = this.createClient(repoRoot);
      try {
        if (paths === "all") {
          try {
            await git.cmd`reset HEAD`;
          } catch (err) {
            if (!isUnbornHeadError(err)) throw err;
            await git.cmd`rm --cached -r .`;
          }
          return { ok: true, summary: "Unstaged all changes" };
        }
        const clean = paths.map(sanitizeRepoRelPath);
        if (clean.length === 0 || clean.some((p) => !p)) {
          return { ok: false, summary: "", error: "Invalid file path" };
        }
        const cleanPaths = clean as string[];
        try {
          await git.cmd`reset HEAD -- ${cleanPaths}`;
        } catch (err) {
          if (!isUnbornHeadError(err)) throw err;
          await git.cmd`rm --cached -- ${cleanPaths}`;
        }
        return { ok: true, summary: `Unstaged ${clean.length} file(s)` };
      } catch (err) {
        return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  async discardFiles(
    repoRoot: string,
    paths: string[],
    includeUntracked = false,
  ): Promise<GitActionResult> {
    const clean = paths.map(sanitizeRepoRelPath);
    if (clean.length === 0 || clean.some((p) => !p)) {
      return { ok: false, summary: "", error: "Invalid file path" };
    }
    return this.withRepoLock(repoRoot, async () => {
      const git = this.createClient(repoRoot);
      try {
        const status = await git.status();
        const untrackedSet = new Set(status.not_added.map((p) => p.replaceAll("\\", "/")));
        const tracked: string[] = [];
        const untracked: string[] = [];

        for (const rel of clean as string[]) {
          if (untrackedSet.has(rel)) untracked.push(rel);
          else tracked.push(rel);
        }

        if (untracked.length > 0 && !includeUntracked && tracked.length === 0) {
          return {
            ok: false,
            summary: "",
            error: "Untracked file(s) require includeUntracked: true to delete",
          };
        }

        if (tracked.length > 0) {
          await git.cmd`checkout -- ${tracked}`;
        }

        let discardedCount = tracked.length;
        if (includeUntracked) {
          for (const rel of untracked) {
            const abs = await resolveRepoPath(repoRoot, rel);
            const verifiedRel = toRepoRelative(repoRoot, abs).replaceAll("\\", "/");
            if (verifiedRel === rel) {
              await rm(abs, { force: true, recursive: true });
              discardedCount++;
            }
          }
        }
        return { ok: true, summary: `Discarded changes in ${discardedCount} file(s)` };
      } catch (err) {
        return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  async commit(repoRoot: string, message: string, paths?: string[]): Promise<GitActionResult> {
    const trimmed = message.trim();
    if (!trimmed) return { ok: false, summary: "", error: "Commit message is required" };
    return this.withRepoLock(repoRoot, async () => {
      const git = this.createClient(repoRoot, this.commandTimeoutMs());
      try {
        if (paths && paths.length > 0) {
          const clean = paths.map(sanitizeRepoRelPath);
          if (clean.some((p) => !p)) return { ok: false, summary: "", error: "Invalid file path" };
          const cleanPaths = clean as string[];
          await git.cmd`add -- ${cleanPaths}`;
          await git.cmd`commit --only --message=${trimmed} -- ${cleanPaths}`;
          const [commit, branch] = await Promise.all([
            git.revparse(["--short", "HEAD"]).then((s) => s.trim()).catch(() => ""),
            git.revparse(["--abbrev-ref", "HEAD"]).then((s) => s.trim()).catch(() => ""),
          ]);
          return {
            ok: true,
            commit,
            branch,
            summary: `Committed ${commit || "changes"} (${clean.length} file(s))`,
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
    });
  }

  async fetch(repoRoot: string, remote?: string, prune = true): Promise<GitActionResult> {
    const git = this.createClient(repoRoot, this.commandTimeoutMs() * 2);
    try {
      if (remote?.trim()) {
        const safeRemote = sanitizeBranchName(remote);
        if (!safeRemote) return { ok: false, summary: "", error: `Invalid remote: ${remote}` };
        if (prune) {
          await git.cmd`fetch --prune ${safeRemote}`;
        } else {
          await git.cmd`fetch ${safeRemote}`;
        }
        return { ok: true, summary: `Fetched from ${safeRemote}` };
      }
      if (prune) {
        await git.cmd`fetch --prune --all`;
      } else {
        await git.cmd`fetch --all`;
      }
      return { ok: true, summary: "Fetched all remotes" };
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
    const safeRemote = remote?.trim() ? sanitizeBranchName(remote) : undefined;
    const safeBranch = branch?.trim() ? sanitizeBranchName(branch) : undefined;
    if (remote?.trim() && !safeRemote) return { ok: false, summary: "", error: `Invalid remote: ${remote}` };
    if (branch?.trim() && !safeBranch) return { ok: false, summary: "", error: `Invalid branch: ${branch}` };

    return this.withRepoLock(repoRoot, async () => {
      const git = this.createClient(repoRoot, this.commandTimeoutMs() * 2);
      try {
        const options: Record<string, null> =
          mode === "ff-only"
            ? { "--ff-only": null }
            : mode === "rebase"
              ? { "--rebase": null }
              : { "--no-rebase": null };
        const res = await git.pull(safeRemote ?? undefined, safeBranch ?? undefined, options);
        return {
          ok: true,
          summary: `Pulled (${res.summary.changes} changed, +${res.summary.insertions}/-${res.summary.deletions})`,
        };
      } catch (err) {
        return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  async push(
    repoRoot: string,
    remote = "origin",
    branch?: string,
    setUpstream = true,
  ): Promise<GitActionResult> {
    const safeRemote = sanitizeBranchName(remote);
    if (!safeRemote) return { ok: false, summary: "", error: `Invalid remote: ${remote}` };

    return this.withRepoLock(repoRoot, async () => {
      const git = this.createClient(repoRoot, this.commandTimeoutMs() * 2);
      try {
        const status = await git.status();
        const targetBranch = branch?.trim() ? sanitizeBranchName(branch) : status.current;
        if (!targetBranch) return { ok: false, summary: "", error: "No active branch to push" };

        const needsUpstream = setUpstream && !status.tracking;
        if (needsUpstream) {
          await git.cmd`push --set-upstream ${safeRemote} ${refName(targetBranch)}`;
        } else {
          await git.cmd`push ${safeRemote} ${refName(targetBranch)}`;
        }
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
    });
  }

  async merge(
    repoRoot: string,
    sourceBranch: string,
    opts: { noFf?: boolean; squash?: boolean } = {},
  ): Promise<GitActionResult> {
    const safeSource = sanitizeBranchName(sourceBranch);
    if (!safeSource) return { ok: false, summary: "", error: `Invalid branch: ${sourceBranch}` };

    return this.withRepoLock(repoRoot, async () => {
      const git = this.createClient(repoRoot, this.commandTimeoutMs());
      try {
        if (opts.noFf && opts.squash) {
          await git.cmd`merge --no-ff --squash ${refName(safeSource)}`;
        } else if (opts.noFf) {
          await git.cmd`merge --no-ff ${refName(safeSource)}`;
        } else if (opts.squash) {
          await git.cmd`merge --squash ${refName(safeSource)}`;
        } else {
          await git.cmd`merge ${refName(safeSource)}`;
        }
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
    });
  }

  async abortMerge(repoRoot: string): Promise<GitActionResult> {
    return this.withRepoLock(repoRoot, async () => {
      const git = this.createClient(repoRoot);
      try {
        await git.cmd`merge --abort`;
        return { ok: true, summary: "Aborted in-progress merge" };
      } catch (err) {
        return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  async abortRebase(repoRoot: string): Promise<GitActionResult> {
    return this.withRepoLock(repoRoot, async () => {
      const git = this.createClient(repoRoot);
      try {
        await git.cmd`rebase --abort`;
        return { ok: true, summary: "Aborted in-progress rebase" };
      } catch (err) {
        return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  async abortCherryPick(repoRoot: string): Promise<GitActionResult> {
    return this.withRepoLock(repoRoot, async () => {
      const git = this.createClient(repoRoot);
      try {
        await git.cmd`cherry-pick --abort`;
        return { ok: true, summary: "Aborted in-progress cherry-pick" };
      } catch (err) {
        return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  async listStashes(repoRoot: string): Promise<GitStashEntry[]> {
    const git = this.createClient(repoRoot, this.statusTimeoutMs(), true);
    const raw = await git.cmd`stash list --format=%gd%x1f%aI%x1f%gs`.catch(() => "");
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
    return this.withRepoLock(repoRoot, async () => {
      const git = this.createClient(repoRoot);
      const msg = message?.trim();
      try {
        let out: string;
        if (includeUntracked && msg) {
          out = await git.cmd`stash push --include-untracked --message=${msg}`;
        } else if (includeUntracked) {
          out = await git.cmd`stash push --include-untracked`;
        } else if (msg) {
          out = await git.cmd`stash push --message=${msg}`;
        } else {
          out = await git.cmd`stash push`;
        }
        if (out.toLowerCase().includes("no local changes to save")) {
          return { ok: false, summary: "", error: "No local changes to stash" };
        }
        return { ok: true, summary: msg ? `Stashed: ${msg}` : "Created stash" };
      } catch (err) {
        return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  async applyStash(repoRoot: string, ref: string, pop = false): Promise<GitActionResult> {
    const trimmed = ref.trim();
    if (!/^stash@\{\d+\}$/.test(trimmed)) {
      return { ok: false, summary: "", error: `Invalid stash ref: ${ref}` };
    }
    return this.withRepoLock(repoRoot, async () => {
      const git = this.createClient(repoRoot);
      try {
        if (pop) {
          await git.cmd`stash pop ${trimmed}`;
        } else {
          await git.cmd`stash apply ${trimmed}`;
        }
        return { ok: true, summary: `${pop ? "Popped" : "Applied"} ${trimmed}` };
      } catch (err) {
        return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  async dropStash(repoRoot: string, ref: string): Promise<GitActionResult> {
    const trimmed = ref.trim();
    if (!/^stash@\{\d+\}$/.test(trimmed)) {
      return { ok: false, summary: "", error: `Invalid stash ref: ${ref}` };
    }
    return this.withRepoLock(repoRoot, async () => {
      const git = this.createClient(repoRoot);
      try {
        await git.cmd`stash drop ${trimmed}`;
        return { ok: true, summary: `Dropped ${trimmed}` };
      } catch (err) {
        return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
      }
    });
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
    const git = this.createClient(repoRoot, this.commandTimeoutMs(), true);
    try {
      const triple = `${safeBase}...${safeHead}`;
      const doubleDot = `${safeBase}..${safeHead}`;
      const [revListRaw, diffSummary, logRaw] = await Promise.all([
        git.cmd`rev-list --left-right --count ${triple}`,
        git.diffSummary([triple]),
        git.cmd`log --max-count=50 --format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x00 ${doubleDot}`,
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

  private sanitizeWorktreeSlug(label: string): string {
    const slug = label
      .trim()
      .replace(/[\\/]+/g, "-")
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    return slug.slice(0, 64) || "worktree";
  }

  private resolveNewWorktreePath(repoRoot: string, customPath: string | undefined, label: string): { ok: true; targetPath: string } | { ok: false; error: string } {
    const absRoot = path.resolve(repoRoot);
    const parentDir = path.dirname(absRoot);
    const repoBase = path.basename(absRoot);
    const raw = customPath?.trim();

    if (raw && raw.includes("\0")) {
      return { ok: false, error: "Invalid worktree path" };
    }

    const targetPath = raw
      ? path.isAbsolute(raw)
        ? path.resolve(raw)
        : path.resolve(parentDir, raw)
      : path.join(parentDir, `${repoBase}-${this.sanitizeWorktreeSlug(label)}`);

    const normRoot = normalizeFsPath(absRoot);
    const normTarget = normalizeFsPath(targetPath);
    if (normTarget === normRoot || normTarget.startsWith(`${normRoot}${path.sep}`)) {
      return { ok: false, error: "Worktree path cannot be inside the repository root" };
    }
    return { ok: true, targetPath };
  }

  async listWorktrees(repoRoot: string): Promise<GitWorktreeInfo[]> {
    const git = this.createClient(repoRoot, this.statusTimeoutMs(), true);
    const raw = await git.cmd`worktree list --porcelain -z`.catch(() => "");
    if (!raw) return [];

    const normCurrent = normalizeFsPath(repoRoot);
    const entries: GitWorktreeInfo[] = [];
    const tokens = raw.split("\0");

    let current: GitWorktreeInfo | null = null;
    const flush = () => {
      if (!current) return;
      current.isMain = entries.length === 0;
      current.isCurrent = normalizeFsPath(current.path) === normCurrent;
      entries.push(current);
      current = null;
    };

    for (const token of tokens) {
      if (token === "") {
        flush();
        continue;
      }
      if (token.startsWith("worktree ")) {
        flush();
        const wtPath = path.resolve(token.slice("worktree ".length));
        current = {
          path: wtPath,
          head: null,
          branch: null,
          bare: false,
          detached: false,
          locked: false,
          prunable: false,
          isMain: false,
          isCurrent: false,
        };
        continue;
      }
      if (!current) continue;
      if (token.startsWith("HEAD ")) {
        const sha = token.slice("HEAD ".length).trim();
        current.head = sha && !/^0+$/.test(sha) ? sha.slice(0, 7) : null;
      } else if (token.startsWith("branch ")) {
        const ref = token.slice("branch ".length).trim();
        current.branch = ref.replace(/^refs\/heads\//, "");
      } else if (token === "bare") {
        current.bare = true;
      } else if (token === "detached") {
        current.detached = true;
      } else if (token === "locked" || token.startsWith("locked ")) {
        current.locked = true;
        const reason = token.slice("locked".length).trim();
        if (reason) current.lockedReason = reason;
      } else if (token === "prunable" || token.startsWith("prunable ")) {
        current.prunable = true;
        const reason = token.slice("prunable".length).trim();
        if (reason) current.prunableReason = reason;
      }
    }
    flush();

    return entries;
  }

  async addWorktree(
    repoRoot: string,
    opts: {
      path?: string;
      branch?: string;
      newBranch?: string;
      startPoint?: string;
      detach?: boolean;
    },
  ): Promise<GitActionResult & { worktreePath?: string }> {
    const newBranch = opts.newBranch?.trim() ? sanitizeBranchName(opts.newBranch) : undefined;
    const branch = opts.branch?.trim() ? sanitizeBranchName(opts.branch) : undefined;
    const startPoint = opts.startPoint?.trim() ? sanitizeGitRef(opts.startPoint) : undefined;

    if (opts.newBranch?.trim() && !newBranch) {
      return { ok: false, summary: "", error: `Invalid new branch name: ${opts.newBranch}` };
    }
    if (opts.branch?.trim() && !branch) {
      return { ok: false, summary: "", error: `Invalid branch name: ${opts.branch}` };
    }
    if (opts.startPoint?.trim() && !startPoint) {
      return { ok: false, summary: "", error: `Invalid start point: ${opts.startPoint}` };
    }
    if (!newBranch && !branch && !opts.detach) {
      return { ok: false, summary: "", error: "Provide branch, newBranch, or detach: true" };
    }

    const label = newBranch ?? branch ?? startPoint ?? "detached";
    const resolved = this.resolveNewWorktreePath(repoRoot, opts.path, label);
    if (!resolved.ok) {
      return { ok: false, summary: "", error: resolved.error };
    }
    const targetPath = resolved.targetPath;

    // Reject an already-existing non-empty directory before invoking git.
    try {
      const st = await stat(targetPath);
      if (!st.isDirectory()) {
        return { ok: false, summary: "", error: `Target path exists and is not a directory: ${targetPath}` };
      }
      const existing = await readdir(targetPath);
      if (existing.length > 0) {
        return { ok: false, summary: "", error: `Target directory is not empty: ${targetPath}` };
      }
    } catch {
      // Does not exist yet — expected for a new worktree.
    }

    return this.withRepoLock(repoRoot, async () => {
      const git = this.createClient(repoRoot, this.commandTimeoutMs());
      try {
        if (newBranch) {
          if (startPoint) {
            await git.cmd`worktree add -b ${refName(newBranch)} ${targetPath} ${startPoint}`;
          } else {
            await git.cmd`worktree add -b ${refName(newBranch)} ${targetPath}`;
          }
          return {
            ok: true,
            branch: newBranch,
            worktreePath: targetPath,
            summary: `Created worktree for new branch ${newBranch}`,
          };
        }
        if (opts.detach) {
          if (startPoint) {
            await git.cmd`worktree add --detach ${targetPath} ${startPoint}`;
          } else {
            await git.cmd`worktree add --detach ${targetPath}`;
          }
          return {
            ok: true,
            worktreePath: targetPath,
            summary: `Created detached worktree at ${targetPath}`,
          };
        }
        await git.cmd`worktree add ${targetPath} ${refName(branch!)}`;
        return {
          ok: true,
          branch: branch!,
          worktreePath: targetPath,
          summary: `Created worktree for branch ${branch!}`,
        };
      } catch (err) {
        return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  async removeWorktree(repoRoot: string, worktreePath: string, force = false): Promise<GitActionResult> {
    if (!worktreePath.trim() || worktreePath.includes("\0")) {
      return { ok: false, summary: "", error: "Invalid worktree path" };
    }
    return this.withRepoLock(repoRoot, async () => {
      const list = await this.listWorktrees(repoRoot);
      const normTarget = normalizeFsPath(worktreePath);
      const match = list.find((w) => normalizeFsPath(w.path) === normTarget);
      if (!match) {
        return { ok: false, summary: "", error: `Worktree not found: ${worktreePath}` };
      }
      if (match.isMain) {
        return { ok: false, summary: "", error: "Cannot remove the main worktree" };
      }
      if (match.isCurrent) {
        return { ok: false, summary: "", error: "Cannot remove the currently active worktree" };
      }

      const git = this.createClient(repoRoot, this.commandTimeoutMs());
      try {
        if (force) {
          await git.cmd`worktree remove --force -- ${match.path}`;
        } else {
          await git.cmd`worktree remove -- ${match.path}`;
        }
        return { ok: true, summary: `Removed worktree ${match.path}` };
      } catch (err) {
        return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  async lockWorktree(
    repoRoot: string,
    worktreePath: string,
    lock: boolean,
    reason?: string,
  ): Promise<GitActionResult> {
    if (!worktreePath.trim() || worktreePath.includes("\0")) {
      return { ok: false, summary: "", error: "Invalid worktree path" };
    }
    return this.withRepoLock(repoRoot, async () => {
      const list = await this.listWorktrees(repoRoot);
      const normTarget = normalizeFsPath(worktreePath);
      const match = list.find((w) => normalizeFsPath(w.path) === normTarget);
      if (!match) {
        return { ok: false, summary: "", error: `Worktree not found: ${worktreePath}` };
      }
      if (match.isMain) {
        return { ok: false, summary: "", error: "Cannot lock or unlock the main worktree" };
      }

      const git = this.createClient(repoRoot);
      try {
        if (lock) {
          const cleanReason = reason?.trim();
          if (cleanReason) {
            await git.cmd`worktree lock --reason=${cleanReason} -- ${match.path}`;
          } else {
            await git.cmd`worktree lock -- ${match.path}`;
          }
          return { ok: true, summary: `Locked worktree ${match.path}` };
        }
        await git.cmd`worktree unlock -- ${match.path}`;
        return { ok: true, summary: `Unlocked worktree ${match.path}` };
      } catch (err) {
        return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  async pruneWorktrees(repoRoot: string): Promise<GitActionResult> {
    return this.withRepoLock(repoRoot, async () => {
      const git = this.createClient(repoRoot);
      try {
        await git.cmd`worktree prune`;
        return { ok: true, summary: "Pruned stale worktree metadata" };
      } catch (err) {
        return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
      }
    });
  }
}
