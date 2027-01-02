import { resolve as resolvePath } from "node:path";
import type { RepoContext } from "../../types.ts";
import { resolveGitBin } from "../../ops/binaries.ts";
import {
  inspectGitCommandsInShell,
  parsePushRefspec,
  type DetectedGitCommand,
} from "../../git/cmd-detector.ts";
import { evaluateGitPolicy, isProtectedBranch, type GitPolicyEvalResult } from "../../git/policy.ts";
import type { ToolExecContext } from "./index.ts";
import { auditTool, textResult, type ToolResult } from "./shared.ts";

export async function resolveCurrentGitBranch(cwdAbs: string): Promise<string | null> {
  const gitBin = resolveGitBin();
  if (!gitBin) return null;
  try {
    const proc = Bun.spawn([gitBin, "symbolic-ref", "--short", "HEAD"], {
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
      [gitBin, "config", "--get-regexp", "^(push\\.default|remote\\..+\\.(mirror|push))$"],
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
      const m = /^remote\.(.+)\.(mirror|push)$/i.exec(key);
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

export interface EnforceShellGitPolicyParams {
  toolName: "run_cmd" | "proc_manage";
  input: string | readonly string[];
  label: string;
  cwdAbs: string;
  ctx: RepoContext;
  exec: ToolExecContext;
  started: number;
  summary: string;
  executeAction: () => Promise<ToolResult>;
}

/**
 * Unified shell Git policy gate shared by `run_cmd` and `proc_manage` (`start` / `input`).
 * Evaluates detected Git commands (including config-driven and wildcard/matching pushes),
 * blocks uninspectable wrappers under `enforce`, routes `ask` through `GitApprovalQueue`
 * with policy-revision and HEAD-branch drift protection, and audits risky executions.
 */
export async function enforceShellGitPolicy(
  params: EnforceShellGitPolicyParams,
): Promise<ToolResult> {
  const { toolName, input, label, cwdAbs, ctx, exec, started, summary, executeAction } = params;

  const policyRevision = exec.gitApprovals?.getPolicyRevision(ctx.repoId);
  const activePolicy = exec.getGitPolicy ? await exec.getGitPolicy() : exec.gitPolicy;
  if (!activePolicy || activePolicy.runCmdGitPolicyMode === "off") {
    return executeAction();
  }

  const { commands: detectedGit, uninspectable } = inspectGitCommandsInShell(input);
  if (detectedGit.length === 0 && uninspectable.length === 0) {
    return executeAction();
  }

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
          tool: toolName,
          summary: `Git policy log-only warning: ${ops} | ${summary}`,
          ok: true,
          durationMs: Date.now() - started,
          mode: "log-only",
        })
        .catch(() => {});
    }
    return executeAction();
  }

  // enforce mode: fail closed if nested shell exceeded inspection depth or env -S was unparseable
  if (uninspectable.length > 0) {
    const firstUninspectable = uninspectable[0]!;
    await auditTool(exec, ctx, toolName, started, false, summary, firstUninspectable.reason);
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
  // Track the set of possible checked-out branches per effective directory across chained commands.
  // Retaining the initial checked-out branch ensures a failed switch (`git switch nonexistent; git push`)
  // cannot mask a currently checked-out protected branch, while adding each switched target catches
  // `git switch main && git push` and `git symbolic-ref HEAD refs/heads/main && git push`.
  const possibleBranchesByDir = new Map<string, Set<string>>();
  const unknownBranchSwitchDirs = new Set<string>();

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
          parsed.isMatching ||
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
      const actualBranch = await getBranchForDir(effectiveDir);
      if (unknownBranchSwitchDirs.has(effectiveDir)) {
        mayAffectProtectedBranch = true;
        targetBranch = actualBranch;
      } else {
        const candidates = new Set<string>();
        if (actualBranch) candidates.add(actualBranch);
        const switched = possibleBranchesByDir.get(effectiveDir);
        if (switched) {
          for (const b of switched) candidates.add(b);
        }
        const protectedCandidate = [...candidates].find((b) =>
          isProtectedBranch(b, activePolicy.protectedBranches),
        );
        if (protectedCandidate) {
          targetBranch = protectedCandidate;
        } else {
          const switchedArr = switched ? [...switched] : [];
          targetBranch = switchedArr.length > 0 ? switchedArr[switchedArr.length - 1]! : actualBranch;
        }
      }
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

    if (det.switchesBranch) {
      if (det.targetBranch) {
        let set = possibleBranchesByDir.get(effectiveDir);
        if (!set) {
          set = new Set<string>();
          possibleBranchesByDir.set(effectiveDir, set);
        }
        set.add(det.targetBranch);
      } else {
        unknownBranchSwitchDirs.add(effectiveDir);
      }
    }
  }

  const denied = evaluated.find((item) => item.eval.decision === "deny");
  if (denied) {
    await auditTool(exec, ctx, toolName, started, false, summary, denied.eval.reason);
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
        tool: toolName,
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
      await auditTool(exec, ctx, toolName, started, false, summary, reason);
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

    if (exec.signal?.aborted) {
      const reason = "Shell Git command aborted: MCP request timed out or disconnected";
      await auditTool(exec, ctx, toolName, started, false, summary, reason);
      return textResult(
        JSON.stringify({ ok: false, error: reason }, null, 2),
        true,
      );
    }

    const approval = await exec.gitApprovals.requestApproval({
      repoId: ctx.repoId,
      repoName: ctx.repoName ?? ctx.repoId,
      operation: `${toolName}:git_${askItem.cmd.subcommand}`,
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
      ...(exec.signal ? { signal: exec.signal } : {}),
      execute: async () => {
        if (exec.signal?.aborted) {
          throw new Error("Shell Git command aborted");
        }
        // Re-verify HEAD branch for any directory whose current branch informed policy
        // evaluation so a branch switch while waiting for approval cannot retarget the action.
        for (const [dir, expectedBranch] of branchCache.entries()) {
          const branchNow = await resolveCurrentGitBranch(dir);
          if (branchNow !== expectedBranch) {
            throw new Error(
              `Repository branch changed from "${expectedBranch ?? "(detached)"}" to "${branchNow ?? "(detached)"}" while waiting for approval — command aborted.`,
            );
          }
        }
        if (exec.signal?.aborted) {
          throw new Error("Shell Git command aborted");
        }
        const res = await executeAction();
        return {
          summary: `Executed shell git command: ${label.slice(0, 80)}`,
          data: res,
        };
      },
    });

    if (!approval.approved || approval.status !== "executed" || !approval.data) {
      const errMsg = approval.error ?? `Approval ${approval.status}`;
      await auditTool(exec, ctx, toolName, started, false, summary, errMsg);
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

  const res = await executeAction();
  await logRiskyExecution(!res.isError, false);
  return res;
}
