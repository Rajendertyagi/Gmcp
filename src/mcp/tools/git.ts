import { z } from "zod";
import type { ToolRegistrar } from "./index.ts";
import type { AppLimits, RepoContext } from "../../types.ts";
import { resolveRepoPath, toRepoRelative } from "../../security/paths.ts";
import type { ToolExecContext } from "./index.ts";
import { resolveGitBin } from "../../ops/binaries.ts";
import { asErrorMessage, auditTool, textResult } from "./shared.ts";
import { evaluateGitPolicy } from "../../git/policy.ts";
import { sanitizeGitRange, sanitizeGitRef } from "../../git/validators.ts";

function getGitBin(): string | null {
  return resolveGitBin();
}

export const validateGitRange = sanitizeGitRange;
export const validateGitRef = sanitizeGitRef;

const gitStatusSchema = z.object({});

const gitDiffSchema = z.object({
  staged: z.boolean().default(false).describe("If true, diff staged changes (--cached)"),
  range: z.string().optional().describe("Optional commit range (e.g. HEAD~1..HEAD or main..HEAD)"),
  path: z.string().optional().describe("Optional repo-relative file path to scope diff"),
  summaryOnly: z.boolean().default(false).describe("Return concise --stat summary only"),
  byteOffset: z.number().int().nonnegative().optional().describe("Optional byte offset for pagination"),
  maxBytes: z.number().int().positive().optional().describe("Max bytes to return (capped by server maxCmdOutputBytes)"),
  cursor: z.string().optional().describe("Opaque cursor (B:<offset>) from a previous truncated diff"),
});

const gitLogSchema = z.object({
  limit: z.number().int().min(1).max(100).default(15).describe("Number of commits to return"),
  range: z.string().optional().describe("Optional revision range (e.g. main..HEAD)"),
  path: z.string().optional().describe("Optional repo-relative file path"),
  cursor: z.string().optional().describe("Offset cursor from a previous truncated log"),
});

const gitCommitSchema = z.object({
  paths: z
    .array(z.string().min(1))
    .min(1)
    .max(100)
    .describe("Explicit repo-relative file paths to stage and commit"),
  message: z.string().min(1).max(4000).describe("Commit message"),
});

async function readStreamCappedBytes(
  stream: ReadableStream<Uint8Array> | null | undefined,
  maxBytes: number,
  onOverflow?: () => void,
): Promise<{ buf: Buffer; text: string; truncated: boolean }> {
  if (!stream) return { buf: Buffer.alloc(0), text: "", truncated: false };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let used = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - used;
      if (value.byteLength <= remaining) {
        chunks.push(value);
        used += value.byteLength;
      } else {
        if (remaining > 0) {
          chunks.push(value.slice(0, remaining));
          used += remaining;
        }
        truncated = true;
        onOverflow?.();
        try {
          await reader.cancel();
        } catch {
          // stream may already be closed
        }
        break;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // lock may already be released
    }
  }
  const buf = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  return { buf, text: buf.toString("utf8"), truncated };
}

async function runGit(
  cwd: string,
  args: string[],
  maxBytes: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number; truncated: boolean; aborted?: boolean }> {
  if (signal?.aborted) {
    return { ok: false, stdout: "", stderr: "git command aborted", exitCode: -1, truncated: false, aborted: true };
  }
  const gitBin = getGitBin();
  if (!gitBin) {
    return { ok: false, stdout: "", stderr: "git binary not found in PATH", exitCode: -1, truncated: false };
  }
  const proc = Bun.spawn([gitBin, "-c", "core.pager=cat", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    windowsHide: true,
  });

  let timedOut = false;
  let aborted = false;
  const killProc = () => {
    try {
      proc.kill();
    } catch {
      // ignore
    }
  };
  const onAbort = () => {
    aborted = true;
    killProc();
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    killProc();
  }, Math.min(timeoutMs, 15_000));

  try {
    const [stdoutRes, stderrRes, exitCode] = await Promise.all([
      readStreamCappedBytes(proc.stdout as ReadableStream<Uint8Array> | null, maxBytes, killProc),
      readStreamCappedBytes(proc.stderr as ReadableStream<Uint8Array> | null, 16_384),
      proc.exited.catch(() => -1),
    ]);
    return {
      ok: !timedOut && !aborted && !stdoutRes.truncated && exitCode === 0,
      stdout: stdoutRes.text,
      stderr: aborted ? "git command aborted" : timedOut ? "git command timed out" : stderrRes.text,
      exitCode,
      truncated: stdoutRes.truncated,
      ...(aborted ? { aborted: true } : {}),
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function isNotGitError(res: { exitCode: number; stderr: string }): boolean {
  return (res.exitCode === 128 || res.exitCode === 129) && res.stderr.toLowerCase().includes("not a git repository");
}

function parsePorcelainV2Z(raw: string): {
  branch: string | null;
  oid: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: Array<{ path: string; status: string; origPath?: string }>;
  unstaged: Array<{ path: string; status: string }>;
  untracked: string[];
  unmerged: string[];
} {
  let branch: string | null = null;
  let oid: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const staged: Array<{ path: string; status: string; origPath?: string }> = [];
  const unstaged: Array<{ path: string; status: string }> = [];
  const untracked: string[] = [];
  const unmerged: string[] = [];

  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const rec = tokens[i];
    if (!rec) continue;
    if (rec.startsWith("# branch.oid ")) {
      oid = rec.slice("# branch.oid ".length).trim();
    } else if (rec.startsWith("# branch.head ")) {
      branch = rec.slice("# branch.head ".length).trim();
    } else if (rec.startsWith("# branch.upstream ")) {
      upstream = rec.slice("# branch.upstream ".length).trim();
    } else if (rec.startsWith("# branch.ab ")) {
      const m = rec.match(/\+(\d+)\s+-(\d+)/);
      if (m && m[1] && m[2]) {
        ahead = Number.parseInt(m[1], 10);
        behind = Number.parseInt(m[2], 10);
      }
    } else if (rec.startsWith("1 ")) {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const m = rec.match(/^1 (\S{2}) \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/);
      if (m && m[1] && m[2]) {
        const xy = m[1];
        const filePath = m[2];
        if (xy[0] !== ".") staged.push({ path: filePath, status: xy[0]! });
        if (xy[1] !== ".") unstaged.push({ path: filePath, status: xy[1]! });
      }
    } else if (rec.startsWith("2 ")) {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
      const m = rec.match(/^2 (\S{2}) \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/);
      const origPath = tokens[i + 1] ?? "";
      i++; // consume origPath token
      if (m && m[1] && m[2]) {
        const xy = m[1];
        const filePath = m[2];
        if (xy[0] !== ".") staged.push({ path: filePath, status: xy[0]!, ...(origPath ? { origPath } : {}) });
        if (xy[1] !== ".") unstaged.push({ path: filePath, status: xy[1]! });
      }
    } else if (rec.startsWith("u ")) {
      const m = rec.match(/^u \S{2} \S+ \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/);
      if (m && m[1]) unmerged.push(m[1]);
    } else if (rec.startsWith("? ")) {
      untracked.push(rec.slice(2));
    }
  }

  return { branch, oid, upstream, ahead, behind, staged, unstaged, untracked, unmerged };
}

export function registerGitTools(registerTool: ToolRegistrar, ctx: RepoContext, limits: AppLimits, exec: ToolExecContext): void {
  registerTool(
    "git_status",
    {
      description:
        "Show structured Git status (branch, oid, upstream, ahead/behind, staged/unstaged/untracked/unmerged counts and paths) using porcelain v2. Returns a clean non-Git response outside Git repos. Read-only.",
      inputSchema: gitStatusSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const started = Date.now();
      const summary = "git status";
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "git_status", summary });
      try {
        const activePolicy = exec.getGitPolicy ? await exec.getGitPolicy() : exec.gitPolicy;
        if (activePolicy) {
          const check = evaluateGitPolicy({ policy: activePolicy, group: "read" });
          if (check.decision === "deny") {
            await auditTool(exec, ctx, "git_status", started, false, summary, check.reason);
            return textResult(JSON.stringify({ ok: false, policyBlocked: true, error: check.reason }, null, 2), true);
          }
        }
        const res = await runGit(
          ctx.root,
          ["status", "--porcelain=v2", "--branch", "-z"],
          Math.max(limits.maxCmdOutputBytes, 65_536),
          limits.cmdTimeoutMs,
          exec.signal,
        );
        if (!res.ok && isNotGitError(res)) {
          await auditTool(exec, ctx, "git_status", started, true, summary);
          return textResult(JSON.stringify({ ok: true, isGit: false, message: "Not a git repository" }, null, 2));
        }
        if (!res.ok) {
          await auditTool(exec, ctx, "git_status", started, false, summary, res.stderr || `exit_${res.exitCode}`);
          return textResult(JSON.stringify({ ok: false, error: res.stderr.trim() || `git exited ${res.exitCode}` }, null, 2), true);
        }
        const parsed = parsePorcelainV2Z(res.stdout);
        const dirtyCount = parsed.staged.length + parsed.unstaged.length + parsed.untracked.length + parsed.unmerged.length;
        await auditTool(exec, ctx, "git_status", started, true, summary);
        return textResult(
          JSON.stringify(
            {
              ok: true,
              isGit: true,
              clean: dirtyCount === 0,
              dirtyCount,
              counts: {
                staged: parsed.staged.length,
                unstaged: parsed.unstaged.length,
                untracked: parsed.untracked.length,
                unmerged: parsed.unmerged.length,
              },
              ...parsed,
            },
            null,
            2,
          ),
        );
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "git_status", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  registerTool(
    "git_diff",
    {
      description:
        "Show git diff for staged, unstaged, or commit range changes with optional file filter, summaryOnly (--stat), and byte pagination. Read-only.",
      inputSchema: gitDiffSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ staged, range, path: relPath, summaryOnly, byteOffset, maxBytes, cursor }) => {
      const started = Date.now();
      const summary = `git diff${staged ? " --cached" : ""}${range ? ` ${range}` : ""}${summaryOnly ? " --stat" : ""}${relPath ? ` ${relPath}` : ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "git_diff", summary });
      try {
        const activePolicy = exec.getGitPolicy ? await exec.getGitPolicy() : exec.gitPolicy;
        if (activePolicy) {
          const check = evaluateGitPolicy({ policy: activePolicy, group: "read" });
          if (check.decision === "deny") {
            await auditTool(exec, ctx, "git_diff", started, false, summary, check.reason);
            return textResult(JSON.stringify({ ok: false, policyBlocked: true, error: check.reason }, null, 2), true);
          }
        }
        const args = ["diff", "--no-color", "--no-ext-diff"];
        if (staged) args.push("--cached");
        if (summaryOnly) args.push("--stat");
        if (range) {
          const safeRange = validateGitRange(range);
          if (!safeRange) {
            const msg = `Invalid git range: ${range}`;
            await auditTool(exec, ctx, "git_diff", started, false, summary, msg);
            return textResult(msg, true);
          }
          args.push(safeRange);
        }
        if (relPath) {
          const abs = await resolveRepoPath(ctx.root, relPath);
          args.push("--", toRepoRelative(ctx.root, abs).replaceAll("\\", "/"));
        }

        const pageBytes = Math.min(maxBytes ?? limits.maxCmdOutputBytes, limits.maxCmdOutputBytes);
        const curMatch = cursor?.trim().match(/^B:(\d+)$/);
        const rawOffset = curMatch && curMatch[1] ? Number.parseInt(curMatch[1], 10) : (byteOffset ?? 0);
        const offset = Math.max(0, rawOffset);

        const DIFF_HARD_CAP = 4_194_304;
        // Fetch up to offset + pageBytes + 1 so we can slice accurately (capped at 4 MB).
        const fetchCap = Math.min(Math.max(offset + pageBytes + 1, pageBytes), DIFF_HARD_CAP);
        const res = await runGit(ctx.root, args, fetchCap, limits.cmdTimeoutMs, exec.signal);
        if (res.exitCode !== 0 && !res.truncated) {
          if (isNotGitError(res)) {
            await auditTool(exec, ctx, "git_diff", started, true, summary);
            return textResult(JSON.stringify({ ok: true, isGit: false, message: "Not a git repository" }, null, 2));
          }
          await auditTool(exec, ctx, "git_diff", started, false, summary, res.stderr || `exit_${res.exitCode}`);
          return textResult(JSON.stringify({ ok: false, error: res.stderr.trim() || `git exited ${res.exitCode}` }, null, 2), true);
        }

        const fullBuf = Buffer.from(res.stdout, "utf8");
        const clampedOffset = Math.min(offset, fullBuf.byteLength);
        const end = Math.min(clampedOffset + pageBytes, fullBuf.byteLength);
        const slice = fullBuf.subarray(clampedOffset, end).toString("utf8");
        const truncated = end < fullBuf.byteLength || res.truncated;
        const capReached = res.truncated && end >= DIFF_HARD_CAP;

        await auditTool(exec, ctx, "git_diff", started, true, summary);
        return textResult(
          JSON.stringify(
            {
              ok: true,
              byteOffset: clampedOffset,
              bytesReturned: end - clampedOffset,
              totalBytes: fullBuf.byteLength,
              truncated,
              ...(capReached ? { capReached: true } : truncated ? { nextCursor: `B:${end}` } : {}),
              stdout: slice,
              ...(res.stderr ? { stderr: res.stderr } : {}),
            },
            null,
            2,
          ),
        );
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "git_diff", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  registerTool(
    "git_log",
    {
      description:
        "Show bounded structured git commit history with optional revision range, path filter, and cursor pagination. Read-only.",
      inputSchema: gitLogSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, range, path: relPath, cursor }) => {
      const started = Date.now();
      const summary = `git log -n ${limit}${range ? ` ${range}` : ""}${relPath ? ` ${relPath}` : ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "git_log", summary });
      try {
        const activePolicy = exec.getGitPolicy ? await exec.getGitPolicy() : exec.gitPolicy;
        if (activePolicy) {
          const check = evaluateGitPolicy({ policy: activePolicy, group: "read" });
          if (check.decision === "deny") {
            await auditTool(exec, ctx, "git_log", started, false, summary, check.reason);
            return textResult(JSON.stringify({ ok: false, policyBlocked: true, error: check.reason }, null, 2), true);
          }
        }
        const offsetRaw = cursor ? Number.parseInt(cursor, 10) : 0;
        const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0;

        // Fetch limit + 1 to accurately detect whether another page exists.
        const args = [
          "log",
          `--max-count=${limit + 1}`,
          `--skip=${offset}`,
          "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1f%D%x00",
        ];
        if (range) {
          const safeRange = validateGitRange(range);
          if (!safeRange) {
            const msg = `Invalid git range: ${range}`;
            await auditTool(exec, ctx, "git_log", started, false, summary, msg);
            return textResult(msg, true);
          }
          args.push(safeRange);
        }
        if (relPath) {
          const abs = await resolveRepoPath(ctx.root, relPath);
          args.push("--", toRepoRelative(ctx.root, abs).replaceAll("\\", "/"));
        }

        const res = await runGit(ctx.root, args, Math.max(limits.maxCmdOutputBytes, 65_536), limits.cmdTimeoutMs, exec.signal);
        if (!res.ok) {
          if (isNotGitError(res)) {
            await auditTool(exec, ctx, "git_log", started, true, summary);
            return textResult(JSON.stringify({ ok: true, isGit: false, message: "Not a git repository" }, null, 2));
          }
          if (res.exitCode === 128 && res.stderr.toLowerCase().includes("does not have any commits yet")) {
            await auditTool(exec, ctx, "git_log", started, true, summary);
            return textResult(JSON.stringify({ ok: true, count: 0, truncated: false, commits: [] }, null, 2));
          }
          await auditTool(exec, ctx, "git_log", started, false, summary, res.stderr || `exit_${res.exitCode}`);
          return textResult(JSON.stringify({ ok: false, error: res.stderr.trim() || `git exited ${res.exitCode}` }, null, 2), true);
        }

        const commits: Array<{ hash: string; shortHash: string; author: string; date: string; subject: string; refs?: string }> = [];
        for (const rec of res.stdout.split("\0")) {
          const trimmed = rec.replace(/^\r?\n/, "");
          if (!trimmed) continue;
          const [hash, shortHash, author, date, subject, refs] = trimmed.split("\x1f");
          if (!hash) continue;
          commits.push({
            hash,
            shortHash: shortHash ?? hash.slice(0, 7),
            author: author ?? "",
            date: date ?? "",
            subject: subject ?? "",
            ...(refs ? { refs } : {}),
          });
        }
        const hasMore = commits.length > limit;
        const page = hasMore ? commits.slice(0, limit) : commits;
        await auditTool(exec, ctx, "git_log", started, true, summary);
        return textResult(
          JSON.stringify(
            {
              ok: true,
              count: page.length,
              truncated: hasMore,
              ...(hasMore ? { nextCursor: String(offset + page.length) } : {}),
              commits: page,
            },
            null,
            2,
          ),
        );
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "git_log", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}

export function registerGitWriteTools(registerTool: ToolRegistrar, ctx: RepoContext, limits: AppLimits, exec: ToolExecContext): void {
  registerTool(
    "git_commit",
    {
      description:
        "Create a local-only Git commit containing ONLY the explicitly listed repo-relative paths (uses `git add -- <paths>` + `git commit --only -m <msg> -- <paths>`). Never pushes, never amends, never skips hooks. Mutating.",
      inputSchema: gitCommitSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ paths, message }) => {
      const started = Date.now();
      const summary = `git commit (${paths.length} path${paths.length === 1 ? "" : "s"})`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "git_commit", summary });
      try {
        const msgTrim = message.trim();
        if (!msgTrim) {
          const msg = "Commit message must not be empty";
          await auditTool(exec, ctx, "git_commit", started, false, summary, msg);
          return textResult(msg, true);
        }

        const safePaths: string[] = [];
        for (const p of paths) {
          const abs = await resolveRepoPath(ctx.root, p);
          const rel = toRepoRelative(ctx.root, abs).replaceAll("\\", "/");
          if (rel === ".") {
            const msg = "Explicit file paths required ('.' is not allowed in git_commit)";
            await auditTool(exec, ctx, "git_commit", started, false, summary, msg);
            return textResult(msg, true);
          }
          if (rel.startsWith("-")) {
            const msg = `Unsafe pathspec rejected: ${rel}`;
            await auditTool(exec, ctx, "git_commit", started, false, summary, msg);
            return textResult(msg, true);
          }
          safePaths.push(rel);
        }

        const executeCommit = async (): Promise<{
          ok: boolean;
          isGit?: boolean;
          stage?: string;
          commit?: string;
          paths?: string[];
          output?: string;
          error?: string;
        }> => {
          if (exec.signal?.aborted) {
            return { ok: false, stage: "add", error: "git commit aborted" };
          }
          const addRes = await runGit(ctx.root, ["add", "--", ...safePaths], 65_536, limits.cmdTimeoutMs, exec.signal);
          if (!addRes.ok) {
            if (isNotGitError(addRes)) {
              return { ok: false, isGit: false, error: "Not a git repository" };
            }
            const err = addRes.stderr.trim() || `git add exited ${addRes.exitCode}`;
            return { ok: false, stage: "add", error: err };
          }
          if (exec.signal?.aborted) {
            return { ok: false, stage: "commit", error: "git commit aborted" };
          }

          const commitRes = await runGit(
            ctx.root,
            ["commit", "--only", "-m", msgTrim, "--", ...safePaths],
            65_536,
            limits.cmdTimeoutMs,
            exec.signal,
          );
          if (!commitRes.ok) {
            const err = commitRes.stderr.trim() || commitRes.stdout.trim() || `git commit exited ${commitRes.exitCode}`;
            return { ok: false, stage: "commit", error: err };
          }

          const revRes = await runGit(ctx.root, ["rev-parse", "--short", "HEAD"], 4096, limits.cmdTimeoutMs, exec.signal);
          return {
            ok: true,
            ...(revRes.ok ? { commit: revRes.stdout.trim() } : {}),
            paths: safePaths,
            output: commitRes.stdout.trim(),
          };
        };

        const policyRevision = exec.gitApprovals?.getPolicyRevision(ctx.repoId);
        const activePolicy = exec.getGitPolicy ? await exec.getGitPolicy() : exec.gitPolicy;
        if (activePolicy) {
          const branchRes = await runGit(ctx.root, ["symbolic-ref", "--short", "HEAD"], 4096, 4_000, exec.signal);
          if (branchRes.aborted || exec.signal?.aborted) {
            const msg = "git commit aborted: MCP request timed out or disconnected";
            await auditTool(exec, ctx, "git_commit", started, false, summary, msg);
            return textResult(JSON.stringify({ ok: false, error: msg }, null, 2), true);
          }
          const currentBranch = branchRes.ok ? branchRes.stdout.trim() : null;
          const check = evaluateGitPolicy({
            policy: activePolicy,
            group: "commit",
            targetBranch: currentBranch && currentBranch !== "HEAD" ? currentBranch : null,
          });
          if (check.decision === "deny") {
            await auditTool(exec, ctx, "git_commit", started, false, summary, check.reason);
            return textResult(
              JSON.stringify({ ok: false, policyBlocked: true, error: check.reason }, null, 2),
              true,
            );
          }
          if (check.decision === "ask") {
            if (!exec.gitApprovals) {
              const reason = `${check.reason} Approval queue is unavailable.`;
              await auditTool(exec, ctx, "git_commit", started, false, summary, reason);
              return textResult(
                JSON.stringify({ ok: false, policyBlocked: true, error: reason }, null, 2),
                true,
              );
            }
            const approval = await exec.gitApprovals.requestApproval({
              repoId: ctx.repoId,
              repoName: ctx.repoName ?? ctx.repoId,
              operation: "git_commit",
              group: "commit",
              summary: `Commit ${safePaths.length} file${safePaths.length === 1 ? "" : "s"}: "${msgTrim.slice(0, 72)}"`,
              ...(currentBranch && currentBranch !== "HEAD" ? { targetBranch: currentBranch } : {}),
              details: { paths: safePaths, message: msgTrim },
              timeoutSec: activePolicy.approvalTimeoutSec,
              ...(policyRevision !== undefined ? { expectedPolicyRevision: policyRevision } : {}),
              ...(exec.signal ? { signal: exec.signal } : {}),
              execute: async () => {
                if (exec.signal?.aborted) {
                  throw new Error("git commit aborted");
                }
                const branchNowRes = await runGit(ctx.root, ["symbolic-ref", "--short", "HEAD"], 4096, 4_000, exec.signal);
                const branchNow = branchNowRes.ok ? branchNowRes.stdout.trim() : null;
                if (branchNow !== currentBranch) {
                  throw new Error(
                    `Repository branch changed from "${currentBranch ?? "(detached)"}" to "${branchNow ?? "(detached)"}" while waiting for approval — commit aborted.`,
                  );
                }
                const res = await executeCommit();
                if (!res.ok) {
                  throw new Error(res.error ?? "git commit failed");
                }
                return {
                  summary: `Committed ${res.commit ?? ""} (${safePaths.length} file${safePaths.length === 1 ? "" : "s"})`.trim(),
                  data: res,
                };
              },
            });
            if (!approval.approved || approval.status !== "executed" || !approval.data) {
              const errMsg = approval.error ?? `Approval ${approval.status}`;
              await auditTool(exec, ctx, "git_commit", started, false, summary, errMsg);
              return textResult(
                JSON.stringify(
                  { ok: false, approvalStatus: approval.status, approvalId: approval.record.id, error: errMsg },
                  null,
                  2,
                ),
                true,
              );
            }
            await auditTool(exec, ctx, "git_commit", started, true, summary);
            return textResult(
              JSON.stringify({ ...approval.data, approvalId: approval.record.id }, null, 2),
            );
          }
        }

        const result = await executeCommit();
        if (!result.ok) {
          await auditTool(exec, ctx, "git_commit", started, false, summary, result.error ?? "git commit failed");
          return textResult(JSON.stringify(result, null, 2), true);
        }
        await auditTool(exec, ctx, "git_commit", started, true, summary);
        return textResult(JSON.stringify(result, null, 2));
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "git_commit", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}
