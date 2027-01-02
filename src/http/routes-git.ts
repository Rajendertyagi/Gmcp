import { stat } from "node:fs/promises";
import type { RepoRegistryStore } from "../repos/registry.ts";
import { PathAccessError, resolveRepoPath, toRepoRelative } from "../security/paths.ts";
import { resolveGitBin } from "../ops/binaries.ts";
import { runOneShotCommand } from "../mcp/tools/proc.ts";
import { validateGitRange, validateGitRef } from "../mcp/tools/git.ts";
import { FileOpError, readRepoTextFile } from "../store/file-ops.ts";

import type { AppConfig } from "../types.ts";
import type { AppConfigStore } from "../config.ts";
import type { AuditLog } from "../security/audit.ts";
import { GitService } from "../git/service.ts";
import { runGitLogPage } from "../git/log-stream.ts";
import { parseNumstatMap, sanitizeRepoRelPath } from "../git/validators.ts";
import { GitApprovalQueue } from "../git/approvals.ts";
import type { RepoEventBus } from "../mcp/events.ts";
import { parseNonNegativeIntQueryParam, parsePositiveIntQueryParam } from "./query-params.ts";
import { createAdminGitActionRoutes } from "./routes-git-actions.ts";

export interface AdminGitRouteDeps {
  repos: RepoRegistryStore;
  config?: AppConfig;
  configStore?: AppConfigStore;
  audit?: AuditLog;
  events?: RepoEventBus;
  shutdownSignal?: AbortSignal;
  gitService?: GitService;
  gitApprovals?: GitApprovalQueue;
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

export function createAdminGitRoutes(deps: AdminGitRouteDeps) {
  const { guard } = deps;

  const repoGitChanges = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);

    const empty = {
      ok: true,
      isGit: false,
      counts: { total: 0, modified: 0, added: 0, deleted: 0, untracked: 0 },
      files: [] as Array<{
        path: string;
        status: "M" | "A" | "D" | "R" | "?";
        staged: boolean;
        unstaged: boolean;
        additions: number;
        deletions: number;
      }>,
    };

    const gitBin = resolveGitBin();
    if (!gitBin) return json(empty);

    const statusRes = await runOneShotCommand({
      cmd: [gitBin, "-c", "core.pager=cat", "status", "--porcelain=v1", "-uall", "--branch"],
      cwd: repo.path,
      timeoutMs: 5_000,
      maxStdoutBytes: 262_144,
      maxStderrBytes: 16_384,
    });
    if (statusRes.timedOut || statusRes.exitCode !== 0) {
      return json(empty);
    }

    const [unstagedStat, stagedStat] = await Promise.all([
      runOneShotCommand({
        cmd: [gitBin, "-c", "core.pager=cat", "diff", "--numstat"],
        cwd: repo.path,
        timeoutMs: 5_000,
        maxStdoutBytes: 262_144,
        maxStderrBytes: 16_384,
      }),
      runOneShotCommand({
        cmd: [gitBin, "-c", "core.pager=cat", "diff", "--cached", "--numstat"],
        cwd: repo.path,
        timeoutMs: 5_000,
        maxStdoutBytes: 262_144,
        maxStderrBytes: 16_384,
      }),
    ]);

    const addMap = new Map<string, number>();
    const delMap = new Map<string, number>();
    for (const statRes of [unstagedStat, stagedStat]) {
      if (statRes.exitCode !== 0) continue;
      const parsed = parseNumstatMap(statRes.stdout);
      for (const [k, v] of parsed.addMap) addMap.set(k, (addMap.get(k) ?? 0) + v);
      for (const [k, v] of parsed.delMap) delMap.set(k, (delMap.get(k) ?? 0) + v);
    }

    let branch: string | undefined;
    const files: typeof empty.files = [];
    const counts = { total: 0, modified: 0, added: 0, deleted: 0, untracked: 0 };

    for (const line of statusRes.stdout.split(/\r?\n/)) {
      if (!line) continue;
      if (line.startsWith("## ")) {
        const b = line.slice(3).split("...")[0]?.trim();
        if (b && !b.startsWith("No commits yet")) branch = b;
        continue;
      }
      if (line.length < 4) continue;
      const x = line[0]!;
      const y = line[1]!;
      let p = line.slice(3).trim();
      if (p.includes(" -> ")) p = p.split(" -> ").pop()!.trim();
      p = p.replace(/^"|"$/g, "").replaceAll("\\", "/");

      const isUntracked = x === "?" && y === "?";
      const staged = !isUntracked && x !== " ";
      const unstaged = !isUntracked && y !== " ";
      let status: "M" | "A" | "D" | "R" | "?" = "M";
      if (isUntracked) status = "?";
      else if (x === "D" || y === "D") status = "D";
      else if (x === "A" || y === "A") status = "A";
      else if (x === "R" || y === "R") status = "R";

      counts.total++;
      if (status === "?") counts.untracked++;
      else if (status === "A") counts.added++;
      else if (status === "D") counts.deleted++;
      else counts.modified++;

      files.push({
        path: p,
        status,
        staged,
        unstaged,
        additions: addMap.get(p) ?? 0,
        deletions: delMap.get(p) ?? 0,
      });
    }

    return json({ ok: true, isGit: true, ...(branch ? { branch } : {}), counts, files });
  };

  const repoGitDiff = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);

    const url = new URL(req.url);
    const rawRel = url.searchParams.get("path")?.trim() ?? "";
    const scopeRaw = url.searchParams.get("scope")?.trim() ?? "all";
    const scope: "all" | "unstaged" | "staged" =
      scopeRaw === "staged" || scopeRaw === "unstaged" ? scopeRaw : "all";
    const fullContext = url.searchParams.get("context")?.trim() === "full";
    const contextArgs = fullContext ? ["-U99999"] : [];

    let relClean = "";
    let absPath = "";
    if (rawRel) {
      try {
        absPath = await resolveRepoPath(repo.path, rawRel);
        relClean = toRepoRelative(repo.path, absPath).replaceAll("\\", "/");
      } catch (err) {
        if (err instanceof PathAccessError) {
          return json({ ok: false, error: err.message }, 403);
        }
        // Deleted files fail realpath/stat with ENOENT; allow lexical repo-relative path so git diff still works.
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT") {
          const normalized = rawRel.replaceAll("\\", "/").replace(/^\.\//, "");
          if (
            !normalized ||
            normalized.includes("\0") ||
            normalized.startsWith("/") ||
            /^[a-zA-Z]:/.test(normalized) ||
            normalized.split("/").some((seg) => seg === "..")
          ) {
            return json({ ok: false, error: "Invalid path" }, 403);
          }
          relClean = normalized;
          absPath = "";
        } else {
          return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }
    }

    const gitBin = resolveGitBin();
    if (!gitBin) return json({ ok: true, path: relClean, scope, diff: "", truncated: false });

    const MAX_DIFF_BYTES = deps.config?.limits.gitMaxDiffBytes ?? 512 * 1024;
    const pathArgs = relClean ? ["--", relClean] : [];
    const args =
      scope === "staged"
        ? ["diff", "--cached", ...contextArgs, ...pathArgs]
        : scope === "unstaged"
          ? ["diff", ...contextArgs, ...pathArgs]
          : ["diff", "HEAD", ...contextArgs, ...pathArgs];

    let diffRes = await runOneShotCommand({
      cmd: [gitBin, "-c", "core.pager=cat", ...args],
      cwd: repo.path,
      timeoutMs: 8_000,
      maxStdoutBytes: MAX_DIFF_BYTES,
      maxStderrBytes: 16_384,
    });

    // Repos with no commits yet fail `git diff HEAD`; fall back to `git diff`.
    if (scope === "all" && diffRes.exitCode !== 0 && !diffRes.timedOut) {
      diffRes = await runOneShotCommand({
        cmd: [gitBin, "-c", "core.pager=cat", "diff", ...contextArgs, ...pathArgs],
        cwd: repo.path,
        timeoutMs: 8_000,
        maxStdoutBytes: MAX_DIFF_BYTES,
        maxStderrBytes: 16_384,
      });
    }

    // Synthetic unified diff for untracked text files (<= 256 KiB).
    if (!diffRes.stdout.trim() && relClean && absPath && scope !== "staged") {
      try {
        const st = await stat(absPath);
        if (st.isFile() && st.size <= 256 * 1024) {
          const checkTracked = await runOneShotCommand({
            cmd: [gitBin, "ls-files", "--error-unmatch", "--", relClean],
            cwd: repo.path,
            timeoutMs: 4_000,
            maxStdoutBytes: 4_096,
            maxStderrBytes: 4_096,
          });
          if (checkTracked.exitCode !== 0) {
            const bytes = new Uint8Array(await Bun.file(absPath).arrayBuffer());
            const isBinary = bytes.subarray(0, 8192).some((b) => b === 0);
            if (isBinary) {
              return json({ ok: true, path: relClean, scope, diff: "", truncated: false, isUntracked: true, isBinary: true });
            }
            const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
            const lines = text.split(/\r?\n/);
            if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
            const synth = [
              `--- /dev/null`,
              `+++ b/${relClean}`,
              `@@ -0,0 +1,${lines.length} @@`,
              ...lines.map((l) => `+${l}`),
            ].join("\n");
            return json({
              ok: true,
              path: relClean,
              scope,
              diff: synth,
              truncated: synth.length > MAX_DIFF_BYTES,
              isUntracked: true,
            });
          }
        }
      } catch {
        // ignore synthetic diff fallback failure
      }
    }

    return json({
      ok: true,
      path: relClean,
      scope,
      diff: diffRes.stdout,
      truncated: diffRes.stdoutTruncated,
    });
  };

  const repoGitDiffFiles = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);

    const url = new URL(req.url);
    const rawRel = url.searchParams.get("path")?.trim() ?? "";
    if (!rawRel) return json({ ok: false, error: "Missing path" }, 400);
    const rawOldRel = url.searchParams.get("oldPath")?.trim() ?? "";
    const scopeRaw = url.searchParams.get("scope")?.trim() ?? "unstaged";
    const scope: "all" | "unstaged" | "staged" =
      scopeRaw === "staged" || scopeRaw === "all" ? scopeRaw : "unstaged";

    let relClean = "";
    let absPath = "";
    try {
      absPath = await resolveRepoPath(repo.path, rawRel);
      relClean = toRepoRelative(repo.path, absPath).replaceAll("\\", "/");
    } catch (err) {
      if (err instanceof PathAccessError) {
        return json({ ok: false, error: err.message }, 403);
      }
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        if (scope !== "staged") {
          return json({ ok: false, error: `File not found: ${rawRel}` }, 404);
        }
        const checked = sanitizeRepoRelPath(rawRel);
        if (!checked) return json({ ok: false, error: "Invalid path" }, 403);
        relClean = checked;
      } else {
        return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    let oldRel = relClean;
    if (rawOldRel) {
      const checkedOld = sanitizeRepoRelPath(rawOldRel);
      if (!checkedOld) return json({ ok: false, error: "Invalid oldPath" }, 403);
      oldRel = checkedOld;
    }

    const MAX_DIFF_FILE_BYTES = deps.config?.limits.gitMaxDiffBytes ?? 512 * 1024;
    const gitBin = resolveGitBin();

    const readGitBlob = async (revSpec: string): Promise<{ text: string | null; isBinary: boolean; tooLarge: boolean }> => {
      if (!gitBin) return { text: null, isBinary: false, tooLarge: false };
      const res = await runOneShotCommand({
        cmd: [gitBin, "-c", "core.pager=cat", "show", revSpec],
        cwd: repo.path,
        timeoutMs: 8_000,
        maxStdoutBytes: MAX_DIFF_FILE_BYTES + 1,
        maxStderrBytes: 8_192,
      });
      if (res.exitCode !== 0 || res.timedOut) {
        return { text: null, isBinary: false, tooLarge: false };
      }
      if (res.stdoutTruncated || Buffer.byteLength(res.stdout, "utf-8") > MAX_DIFF_FILE_BYTES) {
        return { text: null, isBinary: false, tooLarge: true };
      }
      if (res.stdout.slice(0, 8192).includes("\0")) {
        return { text: null, isBinary: true, tooLarge: false };
      }
      return { text: res.stdout, isBinary: false, tooLarge: false };
    };

    const oldBaseRel = scope === "unstaged" ? relClean : oldRel;
    const oldSpec = scope === "unstaged" ? `:0:${oldBaseRel}` : `HEAD:${oldBaseRel}`;
    const oldBlob = await readGitBlob(oldSpec);
    if (oldBlob.isBinary) {
      return json({ ok: false, isBinary: true, error: "Binary file cannot be edited inline" }, 400);
    }
    if (oldBlob.tooLarge) {
      return json({ ok: false, error: "Base file exceeds 512 KiB inline diff limit" }, 413);
    }

    let newText = "";
    let sha256: string | undefined;

    if (scope === "staged") {
      const stagedBlob = await readGitBlob(`:0:${relClean}`);
      if (stagedBlob.isBinary) {
        return json({ ok: false, isBinary: true, error: "Binary file cannot be edited inline" }, 400);
      }
      if (stagedBlob.tooLarge) {
        return json({ ok: false, error: "Staged file exceeds 512 KiB inline diff limit" }, 413);
      }
      if (stagedBlob.text === null) {
        return json({ ok: false, error: `Staged file not found: ${relClean}` }, 404);
      }
      newText = stagedBlob.text;
    } else {
      try {
        const fileState = await readRepoTextFile({ root: repo.path, relPath: relClean, maxBytes: MAX_DIFF_FILE_BYTES });
        if (fileState.isBinary || !fileState.decoded) {
          return json({ ok: false, isBinary: true, error: fileState.decodeError ?? "Binary file cannot be edited inline" }, 400);
        }
        newText = fileState.decoded.content;
        sha256 = fileState.sha256;
      } catch (err) {
        if (err instanceof FileOpError) {
          const status = err.code === "FILE_TOO_LARGE" ? 413 : err.code === "NOT_FOUND" ? 404 : 400;
          return json({ ok: false, code: err.code, error: err.message }, status);
        }
        return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    return json({
      ok: true,
      path: relClean,
      scope,
      oldFile: oldBlob.text !== null ? { name: oldBaseRel, contents: oldBlob.text } : null,
      newFile: { name: relClean, contents: newText },
      ...(sha256 ? { sha256 } : {}),
    });
  };

  const repoGitLog = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);

    const url = new URL(req.url);
    const defaultLimit = deps.config?.limits.uiGitHistoryPageSize ?? 30;
    const maxLimit = Math.max(100, defaultLimit);
    const parsedLimit = parsePositiveIntQueryParam(url.searchParams.get("limit"), {
      name: "limit",
      defaultValue: defaultLimit,
      max: maxLimit,
    });
    if (!parsedLimit.ok) return json({ ok: false, error: parsedLimit.error }, 400);
    const limit = parsedLimit.value;

    const parsedCursor = parseNonNegativeIntQueryParam(url.searchParams.get("cursor"), {
      name: "cursor",
      defaultValue: 0,
    });
    if (!parsedCursor.ok) return json({ ok: false, error: parsedCursor.error }, 400);
    const offset = parsedCursor.value;

    const rawRange = url.searchParams.get("range")?.trim() ?? "";
    const rawRel = url.searchParams.get("path")?.trim() ?? "";

    let safeRange = "";
    if (rawRange) {
      const checked = validateGitRange(rawRange);
      if (!checked) return json({ ok: false, error: `Invalid git range: ${rawRange}` }, 400);
      safeRange = checked;
    }

    let relClean = "";
    if (rawRel) {
      const checked = sanitizeRepoRelPath(rawRel);
      if (!checked) return json({ ok: false, error: "Invalid path" }, 403);
      relClean = checked;
    }

    const gitBin = resolveGitBin();
    if (!gitBin) return json({ ok: true, isGit: false, count: 0, truncated: false, truncatedByBytes: false, commits: [] });

    const maxOutputBytes = Math.min(Math.max(262_144, limit * 1_024), 4_194_304);
    const pageRes = await runGitLogPage({
      gitBin,
      cwd: repo.path,
      limit,
      offset,
      ...(safeRange ? { safeRange } : {}),
      ...(relClean ? { relClean } : {}),
      timeoutMs: deps.config?.limits.gitCommandTimeoutMs ?? 15_000,
      maxOutputBytes,
      maxStderrBytes: 16_384,
      signal: req.signal,
      ...(deps.shutdownSignal ? { shutdownSignal: deps.shutdownSignal } : {}),
    });
    if (!pageRes.ok) {
      if (pageRes.kind === "not_git") {
        return json({ ok: true, isGit: false, count: 0, truncated: false, truncatedByBytes: false, commits: [] });
      }
      if (pageRes.kind === "no_commits") {
        return json({ ok: true, isGit: true, count: 0, truncated: false, truncatedByBytes: false, commits: [] });
      }
      if (pageRes.kind === "timed_out") {
        return json({ ok: false, error: pageRes.error }, 504);
      }
      if (pageRes.kind === "aborted") {
        return json({ ok: false, error: pageRes.error }, 499);
      }
      if (pageRes.kind === "record_too_large") {
        return json(
          {
            ok: false,
            code: pageRes.code,
            error: pageRes.error,
            offset,
            maxRawReadBytes: pageRes.maxRawReadBytes,
          },
          422,
        );
      }
      return json({ ok: false, error: pageRes.error }, 400);
    }

    return json({
      ok: true,
      isGit: true,
      count: pageRes.commits.length,
      truncated: pageRes.hasMore,
      truncatedByBytes: pageRes.truncatedByBytes,
      ...(pageRes.nextCursor !== undefined ? { nextCursor: pageRes.nextCursor } : {}),
      commits: pageRes.commits,
    });
  };

  const repoGitCommit = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);

    const url = new URL(req.url);
    const rawSha = url.searchParams.get("sha")?.trim() ?? "";
    const safeSha = validateGitRef(rawSha);
    if (!safeSha) return json({ ok: false, error: "Missing or invalid sha" }, 400);

    const gitBin = resolveGitBin();
    if (!gitBin) return json({ ok: false, error: "git binary not found" }, 500);

    const [metaRes, numstatRes, statusRes] = await Promise.all([
      runOneShotCommand({
        cmd: [gitBin, "-c", "core.pager=cat", "show", "--no-patch", "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1f%P", safeSha],
        cwd: repo.path,
        timeoutMs: 6_000,
        maxStdoutBytes: 32_768,
        maxStderrBytes: 16_384,
      }),
      runOneShotCommand({
        cmd: [gitBin, "-c", "core.pager=cat", "diff-tree", "--root", "--no-commit-id", "--numstat", "-r", "-m", "--first-parent", safeSha],
        cwd: repo.path,
        timeoutMs: 8_000,
        maxStdoutBytes: 262_144,
        maxStderrBytes: 16_384,
      }),
      runOneShotCommand({
        cmd: [gitBin, "-c", "core.pager=cat", "diff-tree", "--root", "--no-commit-id", "--name-status", "-r", "-m", "--first-parent", safeSha],
        cwd: repo.path,
        timeoutMs: 8_000,
        maxStdoutBytes: 262_144,
        maxStderrBytes: 16_384,
      }),
    ]);

    if (metaRes.timedOut || metaRes.exitCode !== 0) {
      return json({ ok: false, error: metaRes.stderr.trim() || `Commit not found: ${safeSha}` }, 404);
    }

    const [hash, shortHash, author, date, subject, parentsRaw] = metaRes.stdout.trim().split("\x1f");
    const parents = (parentsRaw ?? "").trim() ? (parentsRaw ?? "").trim().split(/\s+/) : [];

    const { addMap, delMap } = numstatRes.exitCode === 0
      ? parseNumstatMap(numstatRes.stdout)
      : { addMap: new Map<string, number>(), delMap: new Map<string, number>() };

    const files: Array<{ path: string; status: "M" | "A" | "D" | "R" | "C"; additions: number; deletions: number }> = [];
    if (statusRes.exitCode === 0) {
      for (const line of statusRes.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parts = line.split("\t");
        const code = (parts[0] ?? "M")[0] as "M" | "A" | "D" | "R" | "C";
        const filePath = (parts.length >= 3 ? (parts[2] ?? "") : (parts[1] ?? "")).replaceAll("\\", "/");
        if (!filePath) continue;
        files.push({
          path: filePath,
          status: code === "A" || code === "D" || code === "R" || code === "C" ? code : "M",
          additions: addMap.get(filePath) ?? 0,
          deletions: delMap.get(filePath) ?? 0,
        });
      }
    }

    return json({
      ok: true,
      commit: {
        hash: hash ?? safeSha,
        shortHash: shortHash ?? safeSha.slice(0, 7),
        author: author ?? "",
        date: date ?? "",
        subject: subject ?? "",
        parents,
      },
      files,
    });
  };

  const repoGitRangeDiff = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);

    const url = new URL(req.url);
    const rawSha = url.searchParams.get("sha")?.trim() ?? "";
    const rawBase = url.searchParams.get("base")?.trim() ?? "";
    const rawHead = url.searchParams.get("head")?.trim() ?? "";
    const rawRel = url.searchParams.get("path")?.trim() ?? "";
    const fullContext = url.searchParams.get("context")?.trim() === "full";
    const contextArgs = fullContext ? ["-U99999"] : [];

    let relClean = "";
    if (rawRel) {
      const checked = sanitizeRepoRelPath(rawRel);
      if (!checked) return json({ ok: false, error: "Invalid path" }, 403);
      relClean = checked;
    }

    const gitBin = resolveGitBin();
    if (!gitBin) return json({ ok: true, path: relClean, diff: "", truncated: false });

    const MAX_DIFF_BYTES = deps.config?.limits.gitMaxDiffBytes ?? 512 * 1024;
    const pathArgs = relClean ? ["--", relClean] : [];
    let cmd: string[];
    let meta: { sha?: string; base?: string; head?: string };

    if (rawSha) {
      const safeSha = validateGitRef(rawSha);
      if (!safeSha) return json({ ok: false, error: `Invalid git ref: ${rawSha}` }, 400);
      cmd = [gitBin, "-c", "core.pager=cat", "show", "--no-color", "--no-ext-diff", "--format=", "--root", "--first-parent", ...contextArgs, safeSha, ...pathArgs];
      meta = { sha: safeSha };
    } else if (rawBase && rawHead) {
      const safeBase = validateGitRef(rawBase);
      const safeHead = validateGitRef(rawHead);
      if (!safeBase || !safeHead) {
        return json({ ok: false, error: "Invalid base or head git ref" }, 400);
      }
      cmd = [gitBin, "-c", "core.pager=cat", "diff", "--no-color", "--no-ext-diff", ...contextArgs, `${safeBase}..${safeHead}`, ...pathArgs];
      meta = { base: safeBase, head: safeHead };
    } else {
      return json({ ok: false, error: "Provide either sha or both base and head refs" }, 400);
    }

    const res = await runOneShotCommand({
      cmd,
      cwd: repo.path,
      timeoutMs: 8_000,
      maxStdoutBytes: MAX_DIFF_BYTES,
      maxStderrBytes: 16_384,
    });
    if (res.timedOut) return json({ ok: false, error: "git diff timed out" }, 504);
    if (res.exitCode !== 0) {
      return json({ ok: false, error: res.stderr.trim() || `git exited ${res.exitCode}` }, 400);
    }

    return json({
      ok: true,
      ...meta,
      path: relClean,
      diff: res.stdout,
      truncated: res.stdoutTruncated,
    });
  };

  let actionRoutes: Record<string, unknown> = {};
  if (deps.config) {
    const actionDeps: Parameters<typeof createAdminGitActionRoutes>[0] = {
      get repos() { return deps.repos; },
      get config() { return deps.config!; },
      gitService: deps.gitService ?? new GitService(),
      gitApprovals: deps.gitApprovals ?? new GitApprovalQueue(),
      guard,
    };
    if (deps.configStore !== undefined) {
      Object.defineProperty(actionDeps, "configStore", {
        enumerable: true,
        configurable: true,
        get: () => deps.configStore,
      });
    }
    if (deps.audit !== undefined) {
      Object.defineProperty(actionDeps, "audit", {
        enumerable: true,
        configurable: true,
        get: () => deps.audit,
      });
    }
    if (deps.events !== undefined) {
      Object.defineProperty(actionDeps, "events", {
        enumerable: true,
        configurable: true,
        get: () => deps.events,
      });
    }
    actionRoutes = createAdminGitActionRoutes(actionDeps);
  }

  return {
    ...actionRoutes,
    "/api/admin/repos/:repoId/git/changes": { GET: repoGitChanges },
    "/api/admin/repos/:repoId/git/diff": { GET: repoGitDiff },
    "/api/admin/repos/:repoId/git/diff-files": { GET: repoGitDiffFiles },
    "/api/admin/repos/:repoId/git/log": { GET: repoGitLog },
    "/api/admin/repos/:repoId/git/commit": { GET: repoGitCommit },
    "/api/admin/repos/:repoId/git/range-diff": { GET: repoGitRangeDiff },
  };
}
