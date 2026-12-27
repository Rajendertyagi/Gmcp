import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { AppLimits, RepoContext } from "../../types.ts";
import { PathAccessError, resolveRepoPath, toRepoRelative } from "../../security/paths.ts";
import { redactString } from "../../security/redact.ts";
import type { ToolExecContext } from "./index.ts";

let cachedGitBin: string | null | undefined;

function getGitBin(): string | null {
  if (cachedGitBin === undefined) {
    cachedGitBin = Bun.which("git") ?? null;
  }
  return cachedGitBin;
}

const gitStatusSchema = z.object({});

const gitDiffSchema = z.object({
  staged: z.boolean().default(false).describe("If true, diff staged changes (--cached)"),
  path: z.string().optional().describe("Optional repo-relative file path to scope diff"),
});

const gitLogSchema = z.object({
  limit: z.number().int().min(1).max(100).default(15).describe("Number of commits to return"),
  path: z.string().optional().describe("Optional repo-relative file path"),
});

type TextContent = { type: "text"; text: string };
type ToolResult = { content: TextContent[]; isError?: boolean };

function textResult(text: string, isError = false): ToolResult {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

function asErrorMessage(err: unknown): string {
  const raw =
    err instanceof PathAccessError ? err.message : err instanceof Error ? err.message : String(err);
  return redactString(raw);
}

async function auditTool(
  exec: ToolExecContext,
  ctx: RepoContext,
  tool: string,
  startedAt: number,
  ok: boolean,
  summary: string,
  error?: string,
): Promise<void> {
  const durationMs = Date.now() - startedAt;
  const safeError = error ? redactString(error) : undefined;
  const safeSummary = redactString(summary);
  exec.events?.recordTool({
    requestId: exec.requestId,
    repoId: ctx.repoId,
    tool,
    summary: safeSummary,
    ok,
    durationMs,
    ...(safeError ? { error: safeError } : {}),
  });
  try {
    await exec.audit?.append({
      ts: new Date().toISOString(),
      requestId: exec.requestId,
      event: "tool_call",
      repoId: ctx.repoId,
      tool,
      summary: safeSummary,
      ok,
      durationMs,
      ...(safeError ? { error: safeError } : {}),
    });
  } catch {
    // Audit failures must not break tool execution.
  }
}

async function readStreamCappedBytes(
  stream: ReadableStream<Uint8Array> | null | undefined,
  maxBytes: number,
  onOverflow?: () => void,
): Promise<{ text: string; truncated: boolean }> {
  if (!stream) return { text: "", truncated: false };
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
  return { text: Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8"), truncated };
}

async function runGit(
  cwd: string,
  args: string[],
  maxBytes: number,
  timeoutMs: number,
): Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number; truncated: boolean }> {
  const gitBin = getGitBin();
  if (!gitBin) {
    return { ok: false, stdout: "", stderr: "git binary not found in PATH", exitCode: -1, truncated: false };
  }
  const proc = Bun.spawn([gitBin, "-c", "core.pager=cat", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });

  let timedOut = false;
  const killProc = () => {
    try {
      proc.kill();
    } catch {
      // ignore
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    killProc();
  }, Math.min(timeoutMs, 15_000));

  const [stdoutRes, stderrRes, exitCode] = await Promise.all([
    readStreamCappedBytes(proc.stdout as ReadableStream<Uint8Array> | null, maxBytes, killProc),
    readStreamCappedBytes(proc.stderr as ReadableStream<Uint8Array> | null, 16_384),
    proc.exited.catch(() => -1),
  ]);
  clearTimeout(timer);

  return {
    ok: !timedOut && !stdoutRes.truncated && exitCode === 0,
    stdout: stdoutRes.text,
    stderr: timedOut ? "git command timed out" : stderrRes.text,
    exitCode,
    truncated: stdoutRes.truncated,
  };
}

export function registerGitTools(server: McpServer, ctx: RepoContext, limits: AppLimits, exec: ToolExecContext): void {
  server.registerTool(
    "git_status",
    {
      description: "Show concise git status (branch + short status). Read-only.",
      inputSchema: gitStatusSchema,
    },
    async () => {
      const started = Date.now();
      const summary = "git status";
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "git_status", summary });
      try {
        const res = await runGit(ctx.root, ["status", "--short", "--branch"], limits.maxCmdOutputBytes, limits.cmdTimeoutMs);
        await auditTool(exec, ctx, "git_status", started, res.ok, summary, res.ok ? undefined : res.stderr || `exit_${res.exitCode}`);
        return textResult(JSON.stringify(res, null, 2), !res.ok);
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "git_status", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  server.registerTool(
    "git_diff",
    {
      description: "Show git diff for working tree or staged changes. Read-only.",
      inputSchema: gitDiffSchema,
    },
    async ({ staged, path: relPath }) => {
      const started = Date.now();
      const summary = `git diff${staged ? " --cached" : ""}${relPath ? ` ${relPath}` : ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "git_diff", summary });
      try {
        const args = ["diff", "--no-color", "--no-ext-diff"];
        if (staged) args.push("--cached");
        if (relPath) {
          const abs = await resolveRepoPath(ctx.root, relPath);
          args.push("--", toRepoRelative(ctx.root, abs).replaceAll("\\", "/"));
        }
        const res = await runGit(ctx.root, args, limits.maxCmdOutputBytes, limits.cmdTimeoutMs);
        await auditTool(exec, ctx, "git_diff", started, res.ok, summary, res.ok ? undefined : res.stderr || `exit_${res.exitCode}`);
        return textResult(JSON.stringify(res, null, 2), !res.ok);
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "git_diff", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  server.registerTool(
    "git_log",
    {
      description: "Show recent git commits (--oneline). Read-only.",
      inputSchema: gitLogSchema,
    },
    async ({ limit, path: relPath }) => {
      const started = Date.now();
      const summary = `git log -n ${limit}${relPath ? ` ${relPath}` : ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "git_log", summary });
      try {
        const args = ["log", `--max-count=${limit}`, "--oneline", "--decorate"];
        if (relPath) {
          const abs = await resolveRepoPath(ctx.root, relPath);
          args.push("--", toRepoRelative(ctx.root, abs).replaceAll("\\", "/"));
        }
        const res = await runGit(ctx.root, args, limits.maxCmdOutputBytes, limits.cmdTimeoutMs);
        await auditTool(exec, ctx, "git_log", started, res.ok, summary, res.ok ? undefined : res.stderr || `exit_${res.exitCode}`);
        return textResult(JSON.stringify(res, null, 2), !res.ok);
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
