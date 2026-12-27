import { stat } from "node:fs/promises";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { AppLimits, RepoContext } from "../../types.ts";
import { PathAccessError, resolveRepoPath } from "../../security/paths.ts";
import { redactString } from "../../security/redact.ts";
import type { ToolExecContext } from "./index.ts";

const runCmdInputSchema = z.object({
  cmd: z.array(z.string().min(1)).min(1).describe("Command and args (arg array, no shell wrapper)"),
  cwd: z.string().optional().describe("Repo-relative working directory (defaults to repo root)"),
  timeoutMs: z.number().int().positive().optional().describe("Timeout in ms (capped by server config)"),
});

type TextContent = { type: "text"; text: string };
type ToolResult = { content: TextContent[]; isError?: boolean };

function textResult(text: string, isError = false): ToolResult {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

function asErrorMessage(err: unknown): string {
  const raw =
    err instanceof PathAccessError ? err.message :
    err instanceof Error ? err.message :
    String(err);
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

const activePids = new Set<number>();
const activePidRepo = new Map<number, string>();
const repoInFlight = new Map<string, number>();

function incRepo(repoId: string): number {
  const next = (repoInFlight.get(repoId) ?? 0) + 1;
  repoInFlight.set(repoId, next);
  return next;
}

function decRepo(repoId: string): void {
  const next = (repoInFlight.get(repoId) ?? 1) - 1;
  if (next <= 0) repoInFlight.delete(repoId);
  else repoInFlight.set(repoId, next);
}

export function trackActivePid(pid: number, repoId: string): void {
  activePids.add(pid);
  activePidRepo.set(pid, repoId);
}

export function untrackActivePid(pid: number): void {
  activePids.delete(pid);
  activePidRepo.delete(pid);
}

export async function killPidTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      const killer = Bun.spawn(["taskkill", "/T", "/F", "/PID", String(pid)], {
        stdout: "ignore",
        stderr: "ignore",
      });
      await killer.exited;
    } catch {
      // best effort
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // best effort
    }
  }
}

export async function killActiveCommands(): Promise<void> {
  const pids = [...activePids];
  await Promise.all(pids.map((pid) => killPidTree(pid)));
}

export async function killRepoPid(repoId: string, pid: number): Promise<boolean> {
  if (!activePids.has(pid)) return false;
  if (activePidRepo.get(pid) !== repoId) return false;
  await killPidTree(pid);
  return true;
}

async function readStreamCapped(
  stream: ReadableStream<Uint8Array> | null | undefined,
  maxBytes: number,
  state: { used: number; overflow: boolean },
  onOverflow?: () => Promise<void> | void,
): Promise<{ text: string; bytes: number; truncated: boolean }> {
  if (!stream) return { text: "", bytes: 0, truncated: false };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      bytes += value.byteLength;
      const remaining = maxBytes - state.used;
      if (remaining > 0) {
        const slice = value.byteLength <= remaining ? value : value.slice(0, remaining);
        chunks.push(slice);
        state.used += slice.byteLength;
        if (slice.byteLength < value.byteLength) {
          truncated = true;
          if (!state.overflow) {
            state.overflow = true;
            await onOverflow?.();
          }
          try {
            await reader.cancel();
          } catch {
            // stream may already be closed
          }
          break;
        }
      } else {
        truncated = true;
        if (!state.overflow) {
          state.overflow = true;
          await onOverflow?.();
        }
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
  const merged = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  return { text: merged.toString("utf8"), bytes, truncated };
}

export function registerCmdTools(server: McpServer, ctx: RepoContext, limits: AppLimits, exec: ToolExecContext): void {
  server.registerTool(
    "run_cmd",
    {
      description:
        "Run a command (arg array, no shell) in the repo. Bounded output/timeout. Mutating/privileged; unavailable on read-only routes or when shell is disabled.",
      inputSchema: runCmdInputSchema,
    },
    async ({ cmd, cwd, timeoutMs }) => {
      const started = Date.now();
      const summary = `cmd: ${cmd.join(" ")}`;
      const inFlight = (repoInFlight.get(ctx.repoId) ?? 0) + 1;
      if (inFlight > limits.maxConcurrentCmdPerRepo) {
        const msg = `Repo command concurrency limit reached (${limits.maxConcurrentCmdPerRepo})`;
        await auditTool(exec, ctx, "run_cmd", started, false, summary, msg);
        return textResult(msg, true);
      }

      incRepo(ctx.repoId);
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "run_cmd", summary });
      let proc: ReturnType<typeof Bun.spawn> | undefined;
      let timedOut = false;
      try {
        const cwdAbs = cwd ? await resolveRepoPath(ctx.root, cwd) : ctx.root;
        // Ensure cwd is a directory.
        const st = await stat(cwdAbs);
        if (!st.isDirectory()) {
          const msg = "cwd is not a directory";
          await auditTool(exec, ctx, "run_cmd", started, false, summary, msg);
          return textResult(msg, true);
        }

        const effectiveTimeout = Math.max(1, Math.min(timeoutMs ?? limits.cmdTimeoutMs, limits.cmdTimeoutMs));
        proc = Bun.spawn(cmd, {
          cwd: cwdAbs,
          stdout: "pipe",
          stderr: "pipe",
          stdin: "ignore",
          env: process.env,
        });

        if (typeof proc.pid === "number" && proc.pid > 0) {
          activePids.add(proc.pid);
          activePidRepo.set(proc.pid, ctx.repoId);
          if (callId) exec.events?.attachPid(callId, proc.pid);
        }

        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<"timeout">((resolve) => {
          timeoutHandle = setTimeout(() => resolve("timeout"), effectiveTimeout);
        });

        // Read streams with combined cap.
        const capState = { used: 0, overflow: false };
        const onOverflow = async () => {
          if (typeof proc!.pid === "number") await killPidTree(proc!.pid);
        };
        const outPromise = readStreamCapped(proc.stdout as ReadableStream<Uint8Array> | null, limits.maxCmdOutputBytes, capState, onOverflow);
        const errPromise = readStreamCapped(proc.stderr as ReadableStream<Uint8Array> | null, limits.maxCmdOutputBytes, capState, onOverflow);

        const exitPromise = proc.exited.then((code) => ({ kind: "exit" as const, code }));
        const raced = await Promise.race([exitPromise, timeoutPromise]);

        if (raced === "timeout") {
          timedOut = true;
          if (typeof proc.pid === "number") await killPidTree(proc.pid);
        }

        const [stdout, stderr, exitCode] = await Promise.all([
          outPromise,
          errPromise,
          proc.exited.catch(() => -1),
        ]);

        if (timeoutHandle) clearTimeout(timeoutHandle);

        const overflow = stdout.truncated || stderr.truncated || capState.overflow;

        const ok = !timedOut && !overflow && exitCode === 0;
        const durationMs = Date.now() - started;
        exec.events?.recordOutput({
          requestId: exec.requestId,
          repoId: ctx.repoId,
          command: cmd.join(" "),
          cwd: cwd ?? ".",
          exitCode: typeof exitCode === "number" ? exitCode : null,
          timedOut,
          overflow,
          stdout: stdout.text,
          stderr: stderr.text,
          durationMs,
        });
        await auditTool(
          exec,
          ctx,
          "run_cmd",
          started,
          ok,
          summary,
          timedOut ? "timeout" : overflow ? "output_cap_exceeded" : exitCode !== 0 ? `exit_${exitCode}` : undefined,
        );

        return textResult(
          JSON.stringify(
            {
              ok,
              exitCode,
              timedOut,
              overflow,
              stdout: stdout.text,
              stderr: stderr.text,
            },
            null,
            2,
          ),
          !ok,
        );
      } catch (err) {
        if (proc && typeof proc.pid === "number") {
          await killPidTree(proc.pid);
        }
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "run_cmd", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
        if (proc && typeof proc.pid === "number") {
          activePids.delete(proc.pid);
          activePidRepo.delete(proc.pid);
        }
        decRepo(ctx.repoId);
      }
    },
  );
}
