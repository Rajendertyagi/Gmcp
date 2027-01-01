import {
  DEFAULT_GIT_POLICY,
  type GitOperationGroup,
  type GitPolicyConfig,
  type GitPolicyDecision,
  type GitPolicyOverride,
} from "./types.ts";

export interface GitPolicyEvalInput {
  policy: GitPolicyConfig;
  group: GitOperationGroup;
  targetBranch?: string | null;
  isForcePush?: boolean;
  isDeleteBranch?: boolean;
  mayAffectProtectedBranch?: boolean;
}

export interface GitPolicyEvalResult {
  decision: GitPolicyDecision;
  rule: string;
  reason: string;
  isProtectedBranch: boolean;
}

export function mergeGitPolicy(
  globalPolicy: GitPolicyConfig | undefined,
  repoOverride?: GitPolicyOverride | null,
): GitPolicyConfig {
  const base: GitPolicyConfig = {
    ...DEFAULT_GIT_POLICY,
    ...(globalPolicy ?? {}),
    protectedBranches: [...(globalPolicy?.protectedBranches ?? DEFAULT_GIT_POLICY.protectedBranches)],
  };
  if (!repoOverride) return base;
  return {
    read: repoOverride.read ?? base.read,
    commit: repoOverride.commit ?? base.commit,
    localBranch: repoOverride.localBranch ?? base.localBranch,
    remoteSync: repoOverride.remoteSync ?? base.remoteSync,
    push: repoOverride.push ?? base.push,
    mergeAndDelete: repoOverride.mergeAndDelete ?? base.mergeAndDelete,
    forcePush: repoOverride.forcePush ?? base.forcePush,
    protectedBranches: repoOverride.protectedBranches
      ? [...repoOverride.protectedBranches]
      : base.protectedBranches,
    protectedCommit: repoOverride.protectedCommit ?? base.protectedCommit,
    protectedPush: repoOverride.protectedPush ?? base.protectedPush,
    protectedMergeAndDelete: repoOverride.protectedMergeAndDelete ?? base.protectedMergeAndDelete,
    protectedDeleteBranch: repoOverride.protectedDeleteBranch ?? base.protectedDeleteBranch,
    runCmdGitPolicyMode: repoOverride.runCmdGitPolicyMode ?? base.runCmdGitPolicyMode,
    approvalTimeoutSec: repoOverride.approvalTimeoutSec ?? base.approvalTimeoutSec,
  };
}

function matchBranchPattern(branch: string, pattern: string): boolean {
  const cleanBranch = branch
    .trim()
    .replace(/^refs\/heads\//, "")
    .replace(/^refs\/remotes\/[^/]+\//, "")
    .replace(/^origin\//, "");
  const cleanPattern = pattern.trim();
  if (!cleanBranch || !cleanPattern) return false;
  if (cleanPattern === cleanBranch) return true;
  if (cleanPattern.endsWith("/*")) {
    const prefix = cleanPattern.slice(0, -1);
    return cleanBranch.startsWith(prefix);
  }
  return false;
}

export function isProtectedBranch(
  branch: string | null | undefined,
  protectedBranches: readonly string[] = DEFAULT_GIT_POLICY.protectedBranches,
): boolean {
  if (!branch) return false;
  return protectedBranches.some((pattern) => matchBranchPattern(branch, pattern));
}

const DECISION_SEVERITY: Record<GitPolicyDecision, number> = {
  allow: 0,
  ask: 1,
  deny: 2,
};

function pickStrictestDecision(results: GitPolicyEvalResult[]): GitPolicyEvalResult {
  let strictest = results[0]!;
  for (let i = 1; i < results.length; i++) {
    if (DECISION_SEVERITY[results[i]!.decision] > DECISION_SEVERITY[strictest.decision]) {
      strictest = results[i]!;
    }
  }
  return strictest;
}

export function evaluateGitPolicy(input: GitPolicyEvalInput): GitPolicyEvalResult {
  const { policy, group, targetBranch, isForcePush, isDeleteBranch, mayAffectProtectedBranch } = input;
  const protectedMatch =
    Boolean(mayAffectProtectedBranch) || isProtectedBranch(targetBranch, policy.protectedBranches);
  const protectedLabel = targetBranch ? `"${targetBranch}"` : "protected branches (bulk push)";

  if (isForcePush || (isDeleteBranch && protectedMatch)) {
    const applicable: GitPolicyEvalResult[] = [];
    if (isForcePush) {
      const decision = policy.forcePush;
      applicable.push({
        decision,
        rule: "forcePush",
        reason: `Force push is set to "${decision}" (policy.forcePush).`,
        isProtectedBranch: protectedMatch,
      });
    }
    if (isDeleteBranch && protectedMatch) {
      const decision = policy.protectedDeleteBranch;
      applicable.push({
        decision,
        rule: "protectedDeleteBranch",
        reason: `Deleting protected branch ${protectedLabel} is set to "${decision}" (policy.protectedDeleteBranch).`,
        isProtectedBranch: true,
      });
    }
    if (group === "push") {
      const decision = protectedMatch ? policy.protectedPush : policy.push;
      const rule = protectedMatch ? "protectedPush" : "push";
      applicable.push({
        decision,
        rule,
        reason: protectedMatch
          ? `Push to protected branch ${protectedLabel} is set to "${decision}" (policy.protectedPush).`
          : `Agent push is set to "${decision}" (policy.push).`,
        isProtectedBranch: protectedMatch,
      });
    } else if (group === "mergeAndDelete") {
      const decision = protectedMatch ? policy.protectedMergeAndDelete : policy.mergeAndDelete;
      const rule = protectedMatch ? "protectedMergeAndDelete" : "mergeAndDelete";
      applicable.push({
        decision,
        rule,
        reason: protectedMatch
          ? `Merge/delete involving protected branch ${protectedLabel} is set to "${decision}" (policy.protectedMergeAndDelete).`
          : `Agent merge/branch-delete is set to "${decision}" (policy.mergeAndDelete).`,
        isProtectedBranch: protectedMatch,
      });
    }
    return pickStrictestDecision(applicable);
  }

  if (group === "read") {
    return {
      decision: policy.read,
      rule: "read",
      reason:
        policy.read === "allow"
          ? "Git read operations are allowed (policy.read)."
          : "Git read operations are disabled by policy (policy.read).",
      isProtectedBranch: protectedMatch,
    };
  }

  if (group === "commit") {
    const decision = protectedMatch ? policy.protectedCommit : policy.commit;
    const rule = protectedMatch ? "protectedCommit" : "commit";
    return {
      decision,
      rule,
      reason: protectedMatch
        ? `Commit on protected branch "${targetBranch}" is set to "${decision}" (policy.protectedCommit).`
        : `Agent commit is set to "${decision}" (policy.commit).`,
      isProtectedBranch: protectedMatch,
    };
  }

  if (group === "localBranch") {
    return {
      decision: policy.localBranch,
      rule: "localBranch",
      reason: `Agent local branch/stash operations are set to "${policy.localBranch}" (policy.localBranch).`,
      isProtectedBranch: protectedMatch,
    };
  }

  if (group === "remoteSync") {
    return {
      decision: policy.remoteSync,
      rule: "remoteSync",
      reason: `Agent remote fetch/pull operations are set to "${policy.remoteSync}" (policy.remoteSync).`,
      isProtectedBranch: protectedMatch,
    };
  }

  if (group === "push") {
    const decision = protectedMatch ? policy.protectedPush : policy.push;
    const rule = protectedMatch ? "protectedPush" : "push";
    return {
      decision,
      rule,
      reason: protectedMatch
        ? `Push to protected branch "${targetBranch}" is set to "${decision}" (policy.protectedPush).`
        : `Agent push is set to "${decision}" (policy.push).`,
      isProtectedBranch: protectedMatch,
    };
  }

  // mergeAndDelete
  const decision = protectedMatch ? policy.protectedMergeAndDelete : policy.mergeAndDelete;
  const rule = protectedMatch ? "protectedMergeAndDelete" : "mergeAndDelete";
  return {
    decision,
    rule,
    reason: protectedMatch
      ? `Merge/delete involving protected branch "${targetBranch}" is set to "${decision}" (policy.protectedMergeAndDelete).`
      : `Agent merge/branch-delete is set to "${decision}" (policy.mergeAndDelete).`,
    isProtectedBranch: protectedMatch,
  };
}
