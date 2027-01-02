import { stat } from "node:fs/promises";
import { z } from "zod";
import type { ToolRegistrar } from "./index.ts";
import type { AppLimits, RepoContext } from "../../types.ts";
import { resolveRepoPath, toRepoRelative } from "../../security/paths.ts";
import { checkBlockedCommand } from "../../security/command-guard.ts";
import { redactString } from "../../security/redact.ts";
import type { ToolExecContext } from "./index.ts";
import { asErrorMessage, auditTool, textResult, type ToolResult } from "./shared.ts";
import { enforceShellGitPolicy } from "./shell-git-gate.ts";
import {
  DEFAULT_RUN_WAIT_MS,
  MAX_RUN_WAIT_MS,
  buildShellArgv,
  detectShell,
  killAllManagedProcesses,
  killManagedPid,
  killPidTreeSafe,
  serializeProcess,
  spawnManagedProcess,
  stopManagedProcess,
  type ShellKind,
} from "./proc.ts";

const runCmdInputSchema = z.object({
  cmd: z.array(z.string().min(1)).min(1).optional().describe("Arg-array command (no shell wrapper)"),
  command: z.string().min(1).max(16_000).optional().describe("Shell command string (auto-detects pwsh -> powershell -> cmd)"),
  cwd: z.string().optional().describe("Repo-relative working directory (defaults to repo root)"),
  waitMs: z.number().int().positive().optional().describe("Max wait time before auto-handoff to proc_manage (clamped to configured runCmdMaxWaitMs)"),
  timeoutMs: z.number().int().positive().optional().describe("Legacy timeout alias (used as hard kill timeout when autoHandoff:false, or capped waitMs)"),
  autoHandoff: z.boolean().default(true).describe("If still running after waitMs, promote cleanly to proc_manage instead of killing"),
});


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
  return killPidTreeSafe(pid);
}

export async function killActiveCommands(): Promise<void> {
  const pids = [...activePids];
  await Promise.all([
    ...pids.map((pid) => killPidTreeSafe(pid)),
    killAllManagedProcesses(),
  ]);
}

export async function killRepoPid(repoId: string, pid: number): Promise<boolean> {
  if (activePids.has(pid) && activePidRepo.get(pid) === repoId) {
    await killPidTreeSafe(pid);
    return true;
  }
  return killManagedPid(repoId, pid);
}

export function registerCmdTools(registerTool: ToolRegistrar, ctx: RepoContext, limits: AppLimits, exec: ToolExecContext): void {
  registerTool(
    "run_cmd",
    {
      description:
        "Run an arg-array (`cmd`) or shell command (`command`, auto-detects pwsh -> powershell -> cmd) in the repo. Waits up to 10s by default (max 20s) with 48 KiB tail-protected output; if still running, auto-hands off to `proc_manage`. Requires allowShell.",
      inputSchema: runCmdInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ cmd, command, cwd, waitMs, timeoutMs, autoHandoff }) => {
      const started = Date.now();
      const label = cmd ? cmd.join(" ") : (command ?? "");
      const summary = `cmd: ${label.slice(0, 120)}`;
      if (!cmd && !command) {
        const msg = "Provide either `cmd` (arg array) or `command` (shell string)";
        await auditTool(exec, ctx, "run_cmd", started, false, summary, msg);
        return textResult(msg, true);
      }

      const blocked = checkBlockedCommand(label);
      if (blocked.blocked) {
        const msg = `Command blocked by safety rule: ${blocked.matched}`;
        await auditTool(exec, ctx, "run_cmd", started, false, summary, msg);
        return textResult(msg, true);
      }

      let cwdAbs: string;
      try {
        cwdAbs = cwd ? await resolveRepoPath(ctx.root, cwd) : ctx.root;
        const st = await stat(cwdAbs);
        if (!st.isDirectory()) {
          const msg = "cwd is not a directory";
          await auditTool(exec, ctx, "run_cmd", started, false, summary, msg);
          return textResult(msg, true);
        }
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "run_cmd", started, false, summary, msg);
        return textResult(msg, true);
      }

      const executeShellCommand = async (): Promise<ToolResult> => {
        const inFlight = (repoInFlight.get(ctx.repoId) ?? 0) + 1;
        if (inFlight > limits.maxConcurrentCmdPerRepo) {
          const msg = `Repo command concurrency limit reached (${limits.maxConcurrentCmdPerRepo})`;
          await auditTool(exec, ctx, "run_cmd", started, false, summary, msg);
          return textResult(msg, true);
        }

        incRepo(ctx.repoId);
        let trackedPid: number | undefined;
        const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "run_cmd", summary });
        try {
          let argv: string[];
          let shell: ShellKind | null = null;
          if (cmd) {
            argv = cmd;
          } else {
            const detected = detectShell();
            if (!detected) {
              const msg = "No supported shell (pwsh/powershell/cmd/sh) found in PATH";
              await auditTool(exec, ctx, "run_cmd", started, false, summary, msg);
              return textResult(msg, true);
            }
            argv = buildShellArgv(detected, command!);
            shell = detected.kind;
          }

          if (exec.signal?.aborted) {
            await auditTool(exec, ctx, "run_cmd", started, false, summary, "request_timeout");
            return textResult("Command aborted: MCP request timed out", true);
          }

          const cwdRel = toRepoRelative(ctx.root, cwdAbs).replaceAll("\\", "/");
          const configuredHead = Math.max(1, limits.procHeadBytes);
          const configuredTail = Math.max(1, limits.procTailBytes);
          const configuredSum = configuredHead + configuredTail;
          const effectiveCap = Math.max(2, Math.min(configuredSum, limits.maxCmdOutputBytes));
          const headCap =
            effectiveCap === configuredSum
              ? configuredHead
              : Math.max(1, Math.floor((effectiveCap * configuredHead) / configuredSum));
          const tailCap = effectiveCap === configuredSum ? configuredTail : Math.max(1, effectiveCap - headCap);
          const entry = spawnManagedProcess({
            repoId: ctx.repoId,
            label,
            argv,
            cwdAbs,
            cwdRel,
            shell,
            maxPerRepo: limits.maxManagedProcsPerRepo,
            maxTotal: limits.maxManagedProcsTotal,
            headBytes: headCap,
            tailBytes: tailCap,
            maxCombinedBytes: effectiveCap,
          });

          trackedPid = entry.pid;
          trackActivePid(entry.pid, ctx.repoId);
          if (callId) exec.events?.attachPid(callId, entry.pid);

          const defaultRunWaitMs = Math.max(1, limits.runCmdWaitMs ?? DEFAULT_RUN_WAIT_MS);
          const maxRunWaitMs = Math.max(1, limits.runCmdMaxWaitMs ?? MAX_RUN_WAIT_MS);
          const effectiveWait = autoHandoff
            ? Math.max(100, Math.min(waitMs ?? timeoutMs ?? defaultRunWaitMs, maxRunWaitMs))
            : Math.max(1, Math.min(timeoutMs ?? waitMs ?? limits.cmdTimeoutMs, maxRunWaitMs));

          let cleanupAbort: (() => void) | undefined;
          const abortPromise = exec.signal
            ? new Promise<"aborted">((resolve) => {
                if (exec.signal!.aborted) {
                  resolve("aborted");
                  return;
                }
                const onAbort = () => resolve("aborted");
                exec.signal!.addEventListener("abort", onAbort, { once: true });
                cleanupAbort = () => exec.signal!.removeEventListener("abort", onAbort);
              })
            : undefined;
          let raced: "exited" | "timeout" | "aborted";
          try {
            raced = await Promise.race([
              entry.drainPromise.then(() => "exited" as const),
              Bun.sleep(effectiveWait).then(() => "timeout" as const),
              ...(abortPromise ? [abortPromise] : []),
            ]);
          } finally {
            cleanupAbort?.();
          }

          if (raced === "aborted") {
            await stopManagedProcess(entry);
            untrackActivePid(entry.pid);
            await auditTool(exec, ctx, "run_cmd", started, false, summary, "request_timeout");
            return textResult("Command aborted: MCP request timed out", true);
          }

          if (raced === "timeout" && autoHandoff) {
            // Promote cleanly to proc_manage without killing.
            untrackActivePid(entry.pid);
            const stdoutSoFar = redactString(entry.stdout.toString());
            const stderrSoFar = redactString(entry.stderr.toString());
            await auditTool(exec, ctx, "run_cmd", started, true, `${summary} (handed off -> ${entry.id})`);
            return textResult(
              JSON.stringify(
                {
                  ok: true,
                  handedOff: true,
                  ...serializeProcess(entry),
                  status: "running",
                  stdoutSoFar,
                  stderrSoFar,
                  hint: `Command is still running after ${effectiveWait}ms. Use proc_manage (logs/input/close_stdin/stop) with processId="${entry.id}".`,
                },
                null,
                2,
              ),
            );
          }

          let timedOut = false;
          if (raced === "timeout" && !autoHandoff) {
            timedOut = true;
            await stopManagedProcess(entry);
          }
          untrackActivePid(entry.pid);

          const stdoutText = redactString(entry.stdout.toString());
          const stderrText = redactString(entry.stderr.toString());
          const overflow = entry.stdout.truncated || entry.stderr.truncated;
          const ok = !timedOut && entry.exitCode === 0;
          const durationMs = Date.now() - started;

          exec.events?.recordOutput({
            requestId: exec.requestId,
            repoId: ctx.repoId,
            command: label,
            cwd: cwdRel,
            exitCode: entry.exitCode,
            timedOut,
            overflow,
            stdout: stdoutText,
            stderr: stderrText,
            durationMs,
          });
          await auditTool(
            exec,
            ctx,
            "run_cmd",
            started,
            ok,
            summary,
            timedOut ? "timeout" : entry.exitCode !== 0 ? `exit_${entry.exitCode}` : undefined,
          );

          return textResult(
            JSON.stringify(
              {
                ok,
                status: "exited",
                shell,
                exitCode: entry.exitCode,
                timedOut,
                overflow,
                outputTruncated: overflow,
                durationMs,
                stdout: stdoutText,
                stderr: stderrText,
              },
              null,
              2,
            ),
            !ok,
          );
        } catch (err) {
          const msg = asErrorMessage(err);
          await auditTool(exec, ctx, "run_cmd", started, false, summary, msg);
          return textResult(msg, true);
        } finally {
          if (trackedPid !== undefined) untrackActivePid(trackedPid);
          decRepo(ctx.repoId);
          if (callId) exec.events?.endCall(callId);
        }
      };

      return enforceShellGitPolicy({
        toolName: "run_cmd",
        input: cmd ?? command!,
        label,
        cwdAbs,
        ctx,
        exec,
        started,
        summary,
        executeAction: executeShellCommand,
      });
    },
  );
}
