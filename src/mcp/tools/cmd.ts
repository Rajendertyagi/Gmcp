import { stat } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { z } from "zod";
import type { ToolRegistrar } from "./index.ts";
import type { AppLimits, RepoContext } from "../../types.ts";
import { resolveRepoPath, toRepoRelative } from "../../security/paths.ts";
import { checkBlockedCommand } from "../../security/command-guard.ts";
import { redactString } from "../../security/redact.ts";
import { resolveGitBin } from "../../ops/binaries.ts";
import {
  inspectGitCommandsInShell,
  parsePushRefspec,
  type DetectedGitCommand,
} from "../../git/cmd-detector.ts";
import { evaluateGitPolicy, isProtectedBranch, type GitPolicyEvalResult } from "../../git/policy.ts";
import type { ToolExecContext } from "./index.ts";
import { asErrorMessage, auditTool, textResult, type ToolResult } from "./shared.ts";
import {
  DEFAULT_OUTPUT_BYTES,
  DEFAULT_RUN_WAIT_MS,
  MAX_RUN_WAIT_MS,
  TailBuffer,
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
  waitMs: z.number().int().positive().max(MAX_RUN_WAIT_MS).optional().describe("Max wait time before auto-handoff to proc_manage (default 10000ms, max 20000ms)"),
  timeoutMs: z.number().int().positive().optional().describe("Legacy timeout alias (used as hard kill timeout when autoHandoff:false, or capped waitMs)"),
  autoHandoff: z.boolean().default(true).describe("If still running after waitMs, promote cleanly to proc_manage instead of killing"),
});

async function resolveCurrentGitBranch(cwdAbs: string): Promise<string | null> {
  const gitBin = resolveGitBin();
  if (!gitBin) return null;
  try {
    const proc = Bun.spawn([gitBin, "rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: cwdAbs,
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      windowsHide: true,
    });
    const out = await new Response(proc.stdout).text();
    const exit = await proc.exited.catch(() => -1);
    if (exit !== 0) return null;
    const branch = out.trim();
    return branch && branch !== "HEAD" ? branch : null;
  } catch {
    return null;
  }
}

interface RepoPushConfigSummary {
  pushDefaultMatching: boolean;
  mirrorRemotes: Set<string>;
  pushRefspecsByRemote: Map<string, string[]>;
}

async function readGitPushConfig(cwdAbs: string): Promise<RepoPushConfigSummary> {
  const empty: RepoPushConfigSummary = {
    pushDefaultMatching: false,
    mirrorRemotes: new Set(),
    pushRefspecsByRemote: new Map(),
  };
  const gitBin = resolveGitBin();
  if (!gitBin) return empty;
  try {
    const proc = Bun.spawn(
      [gitBin, "config", "--get-regexp", "^(push\\.default|remote\\.[^.]+\\.(mirror|push))$"],
      {
        cwd: cwdAbs,
        stdout: "pipe",
        stderr: "ignore",
        stdin: "ignore",
        windowsHide: true,
      },
    );
    const out = await new Response(proc.stdout).text();
    const exit = await proc.exited.catch(() => -1);
    if (exit !== 0 || !out.trim()) return empty;
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const spaceIdx = trimmed.indexOf(" ");
      const key = (spaceIdx >= 0 ? trimmed.slice(0, spaceIdx) : trimmed).trim();
      const val = (spaceIdx >= 0 ? trimmed.slice(spaceIdx + 1) : "").trim();
      const keyLower = key.toLowerCase();
      if (keyLower === "push.default" && val.toLowerCase() === "matching") {
        empty.pushDefaultMatching = true;
        continue;
      }
      const m = /^remote\.([^.]+)\.(mirror|push)$/i.exec(key);
      if (!m) continue;
      const remote = m[1]!;
      const prop = m[2]!.toLowerCase();
      if (prop === "mirror") {
        const v = val.toLowerCase();
        if (v === "true" || v === "yes" || v === "on" || v === "1") {
          empty.mirrorRemotes.add(remote);
        }
      } else if (prop === "push" && val) {
        const existing = empty.pushRefspecsByRemote.get(remote) ?? [];
        existing.push(val);
        empty.pushRefspecsByRemote.set(remote, existing);
      }
    }
    return empty;
  } catch {
    return empty;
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

          const cwdRel = toRepoRelative(ctx.root, cwdAbs).replaceAll("\\", "/");
          const bufCap = Math.min(limits.maxCmdOutputBytes, DEFAULT_OUTPUT_BYTES);
          const headCap = Math.max(1, Math.floor(bufCap / 6));
          const tailCap = Math.max(1, bufCap - headCap);
          const entry = spawnManagedProcess({
            repoId: ctx.repoId,
            label,
            argv,
            cwdAbs,
            cwdRel,
            shell,
            stdout: new TailBuffer(headCap, tailCap),
            stderr: new TailBuffer(headCap, tailCap),
          });

          trackedPid = entry.pid;
          trackActivePid(entry.pid, ctx.repoId);
          if (callId) exec.events?.attachPid(callId, entry.pid);

          const effectiveWait = autoHandoff
            ? Math.max(100, Math.min(waitMs ?? timeoutMs ?? DEFAULT_RUN_WAIT_MS, MAX_RUN_WAIT_MS))
            : Math.max(1, Math.min(timeoutMs ?? waitMs ?? limits.cmdTimeoutMs, MAX_RUN_WAIT_MS));

          const raced = await Promise.race([
            entry.drainPromise.then(() => "exited" as const),
            Bun.sleep(effectiveWait).then(() => "timeout" as const),
          ]);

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

      const policyRevision = exec.gitApprovals?.getPolicyRevision(ctx.repoId);
      const activePolicy = exec.getGitPolicy ? await exec.getGitPolicy() : exec.gitPolicy;
      if (activePolicy && activePolicy.runCmdGitPolicyMode !== "off") {
        const { commands: detectedGit, uninspectable } = inspectGitCommandsInShell(cmd ?? command!);
        if (detectedGit.length > 0 || uninspectable.length > 0) {
          if (activePolicy.runCmdGitPolicyMode === "log-only") {
            if (exec.audit) {
              const ops = [
                ...detectedGit.map(
                  (d) =>
                    `${d.subcommand}(${d.group}${d.isForcePush ? ",force" : ""}${d.isDeleteBranch ? ",delete" : ""}${d.mayAffectProtectedBranch ? ",bulk" : ""})`,
                ),
                ...uninspectable.map(() => "uninspectable_shell(depth_exceeded)"),
              ].join(", ");
              await exec.audit
                .append({
                  ts: new Date().toISOString(),
                  requestId: exec.requestId,
                  event: "git_policy_warning",
                  repoId: ctx.repoId,
                  tool: "run_cmd",
                  summary: `Git policy log-only warning: ${ops} | ${summary}`,
                  ok: true,
                  durationMs: Date.now() - started,
                  mode: "log-only",
                })
                .catch(() => {});
            }
            return executeShellCommand();
          }

          // enforce mode: fail closed if nested shell exceeded inspection depth
          if (uninspectable.length > 0) {
            const firstUninspectable = uninspectable[0]!;
            await auditTool(exec, ctx, "run_cmd", started, false, summary, firstUninspectable.reason);
            return textResult(
              JSON.stringify(
                {
                  ok: false,
                  policyBlocked: true,
                  rule: "runCmdGitPolicyMode",
                  uninspectable: true,
                  gitCommand: firstUninspectable.raw,
                  error: firstUninspectable.reason,
                },
                null,
                2,
              ),
              true,
            );
          }

          // enforce mode
          const branchCache = new Map<string, string | null>();
          const getBranchForDir = async (dir: string): Promise<string | null> => {
            if (!branchCache.has(dir)) {
              branchCache.set(dir, await resolveCurrentGitBranch(dir));
            }
            return branchCache.get(dir) ?? null;
          };
          const pushConfigCache = new Map<string, RepoPushConfigSummary>();
          const getPushConfigForDir = async (dir: string): Promise<RepoPushConfigSummary> => {
            if (!pushConfigCache.has(dir)) {
              pushConfigCache.set(dir, await readGitPushConfig(dir));
            }
            return pushConfigCache.get(dir)!;
          };

          const evaluated: Array<{
            cmd: DetectedGitCommand;
            targetBranch: string | null;
            eval: GitPolicyEvalResult;
          }> = [];

          for (const det of detectedGit) {
            let targetBranch: string | null = det.targetBranch ?? null;
            let isForcePush = det.isForcePush;
            let isDeleteBranch = det.isDeleteBranch;
            let mayAffectProtectedBranch = Boolean(det.mayAffectProtectedBranch);
            const effectiveDir = det.cwdOverride ? resolvePath(cwdAbs, det.cwdOverride) : cwdAbs;

            // For bare `git push` with no explicit refspec, inspect repo git config for
            // `push.default=matching`, `remote.<name>.mirror`, and `remote.<name>.push` refspecs.
            if (det.subcommand === "push" && !targetBranch) {
              const pushCfg = await getPushConfigForDir(effectiveDir);
              if (pushCfg.pushDefaultMatching) {
                mayAffectProtectedBranch = true;
              }
              const matchingMirror = det.remoteName
                ? pushCfg.mirrorRemotes.has(det.remoteName)
                : pushCfg.mirrorRemotes.size > 0;
              if (matchingMirror) {
                mayAffectProtectedBranch = true;
                isForcePush = true;
                isDeleteBranch = true;
              }
              const configuredRefspecs = det.remoteName
                ? (pushCfg.pushRefspecsByRemote.get(det.remoteName) ?? [])
                : [...pushCfg.pushRefspecsByRemote.values()].flat();
              for (const rawRefspec of configuredRefspecs) {
                const parsed = parsePushRefspec(rawRefspec);
                if (parsed.isForcePush) isForcePush = true;
                if (parsed.isDeleteBranch) isDeleteBranch = true;
                if (
                  parsed.isWildcard ||
                  isProtectedBranch(parsed.targetBranch, activePolicy.protectedBranches)
                ) {
                  mayAffectProtectedBranch = true;
                }
              }
            }

            if (
              !targetBranch &&
              !mayAffectProtectedBranch &&
              (det.group === "commit" || det.group === "push" || det.group === "mergeAndDelete")
            ) {
              targetBranch = await getBranchForDir(effectiveDir);
            }
            const effectiveCmd: DetectedGitCommand = {
              ...det,
              isForcePush,
              isDeleteBranch,
              ...(mayAffectProtectedBranch ? { mayAffectProtectedBranch: true } : {}),
            };
            const evalRes = evaluateGitPolicy({
              policy: activePolicy,
              group: det.group,
              targetBranch,
              isForcePush,
              isDeleteBranch,
              ...(mayAffectProtectedBranch ? { mayAffectProtectedBranch: true } : {}),
            });
            evaluated.push({ cmd: effectiveCmd, targetBranch, eval: evalRes });
          }

          const denied = evaluated.find((item) => item.eval.decision === "deny");
          if (denied) {
            await auditTool(exec, ctx, "run_cmd", started, false, summary, denied.eval.reason);
            return textResult(
              JSON.stringify(
                {
                  ok: false,
                  policyBlocked: true,
                  rule: denied.eval.rule,
                  group: denied.cmd.group,
                  gitCommand: denied.cmd.raw,
                  error: denied.eval.reason,
                },
                null,
                2,
              ),
              true,
            );
          }

          const riskyItems = evaluated.filter(
            (item) => item.cmd.isForcePush || (item.cmd.isDeleteBranch && item.eval.isProtectedBranch),
          );
          const logRiskyExecution = async (
            ok: boolean,
            viaApproval: boolean,
            approvalId?: string,
          ): Promise<void> => {
            if (riskyItems.length === 0 || !exec.audit) return;
            const rules = [...new Set(riskyItems.map((r) => r.eval.rule))].join(", ");
            await exec.audit
              .append({
                ts: new Date().toISOString(),
                requestId: exec.requestId,
                event: "git_policy_risky_action",
                repoId: ctx.repoId,
                tool: "run_cmd",
                summary: `Risky git action executed (${rules}${viaApproval ? ", approved" : ""}): ${summary}`,
                ok,
                durationMs: Date.now() - started,
                ...(approvalId ? { approvalId } : {}),
              })
              .catch(() => {});
          };

          const getAskPriority = (item: { cmd: DetectedGitCommand; eval: GitPolicyEvalResult }): number => {
            if (item.eval.rule === "forcePush" || item.cmd.isForcePush) return 5;
            if (
              item.eval.rule === "protectedDeleteBranch" ||
              (item.cmd.isDeleteBranch && item.eval.isProtectedBranch)
            ) {
              return 4;
            }
            if (item.eval.isProtectedBranch || item.eval.rule.startsWith("protected")) return 3;
            if (item.cmd.group === "mergeAndDelete") return 2;
            if (item.cmd.group === "push") return 1;
            return 0;
          };

          const askItems = evaluated.filter((item) => item.eval.decision === "ask");
          const askItem =
            askItems.length > 0
              ? askItems.reduce((highest, current) =>
                  getAskPriority(current) > getAskPriority(highest) ? current : highest,
                )
              : undefined;
          if (askItem) {
            const orderedAskRules = [
              askItem.eval.rule,
              ...[...new Set(askItems.map((item) => item.eval.rule))].filter(
                (rule) => rule !== askItem.eval.rule,
              ),
            ];
            const rulesSummary = orderedAskRules.join(", ");

            if (!exec.gitApprovals) {
              const reason = `${askItem.eval.reason} Approval queue is unavailable.`;
              await auditTool(exec, ctx, "run_cmd", started, false, summary, reason);
              return textResult(
                JSON.stringify(
                  {
                    ok: false,
                    policyBlocked: true,
                    rule: askItem.eval.rule,
                    error: reason,
                  },
                  null,
                  2,
                ),
                true,
              );
            }

            const approval = await exec.gitApprovals.requestApproval({
              repoId: ctx.repoId,
              repoName: ctx.repoName ?? ctx.repoId,
              operation: `run_cmd:git_${askItem.cmd.subcommand}`,
              group: askItem.cmd.group,
              summary: `Shell Git command (${rulesSummary}): ${label.slice(0, 120)}`,
              ...(askItem.targetBranch ? { targetBranch: askItem.targetBranch } : {}),
              details: {
                command: label,
                rule: askItem.eval.rule,
                rules: orderedAskRules,
                detectedGit: evaluated.map((item) => ({
                  subcommand: item.cmd.subcommand,
                  group: item.cmd.group,
                  rule: item.eval.rule,
                  decision: item.eval.decision,
                  isForcePush: item.cmd.isForcePush,
                  isDeleteBranch: item.cmd.isDeleteBranch,
                  ...(item.targetBranch ? { targetBranch: item.targetBranch } : {}),
                })),
              },
              timeoutSec: activePolicy.approvalTimeoutSec,
              ...(policyRevision !== undefined ? { expectedPolicyRevision: policyRevision } : {}),
              execute: async () => {
                const res = await executeShellCommand();
                return {
                  summary: `Executed shell git command: ${label.slice(0, 80)}`,
                  data: res,
                };
              },
            });

            if (!approval.approved || approval.status !== "executed" || !approval.data) {
              const errMsg = approval.error ?? `Approval ${approval.status}`;
              await auditTool(exec, ctx, "run_cmd", started, false, summary, errMsg);
              return textResult(
                JSON.stringify(
                  {
                    ok: false,
                    approvalStatus: approval.status,
                    approvalId: approval.record.id,
                    rule: askItem.eval.rule,
                    error: errMsg,
                  },
                  null,
                  2,
                ),
                true,
              );
            }

            await logRiskyExecution(!approval.data.isError, true, approval.record.id);
            return approval.data;
          }

          const res = await executeShellCommand();
          await logRiskyExecution(!res.isError, false);
          return res;
        }
      }

      return executeShellCommand();
    },
  );
}
