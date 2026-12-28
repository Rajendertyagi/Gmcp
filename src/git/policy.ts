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
}

export interface GitPolicyEvalResult {
  decision: GitPolicyDecision;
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
    protectedBranches: repoOverride.protectedBranches
      ? [...repoOverride.protectedBranches]
      : base.protectedBranches,
    protectedCommit: repoOverride.protectedCommit ?? base.protectedCommit,
    protectedPush: repoOverride.protectedPush ?? base.protectedPush,
    protectedMergeAndDelete: repoOverride.protectedMergeAndDelete ?? base.protectedMergeAndDelete,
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

export function evaluateGitPolicy(input: GitPolicyEvalInput): GitPolicyEvalResult {
  const { policy, group, targetBranch, isForcePush, isDeleteBranch } = input;
  const protectedMatch = isProtectedBranch(targetBranch, policy.protectedBranches);

  if (isForcePush) {
    return {
      decision: "deny",
      reason: "Force push is permanently disabled for agents.",
      isProtectedBranch: protectedMatch,
    };
  }

  if (isDeleteBranch && protectedMatch) {
    return {
      decision: "deny",
      reason: `Deleting protected branch "${targetBranch}" is disabled for agents.`,
      isProtectedBranch: true,
    };
  }

  if (group === "read") {
    return {
      decision: policy.read,
      reason: policy.read === "allow" ? "Git read operations are allowed." : "Git read operations are disabled by policy.",
      isProtectedBranch: protectedMatch,
    };
  }

  if (group === "commit") {
    const decision = protectedMatch ? policy.protectedCommit : policy.commit;
    return {
      decision,
      reason: protectedMatch
        ? `Commit on protected branch "${targetBranch}" is set to "${decision}".`
        : `Agent commit is set to "${decision}".`,
      isProtectedBranch: protectedMatch,
    };
  }

  if (group === "localBranch") {
    return {
      decision: policy.localBranch,
      reason: `Agent local branch/stash operations are set to "${policy.localBranch}".`,
      isProtectedBranch: protectedMatch,
    };
  }

  if (group === "remoteSync") {
    return {
      decision: policy.remoteSync,
      reason: `Agent remote fetch/pull operations are set to "${policy.remoteSync}".`,
      isProtectedBranch: protectedMatch,
    };
  }

  if (group === "push") {
    const decision = protectedMatch ? policy.protectedPush : policy.push;
    return {
      decision,
      reason: protectedMatch
        ? `Push to protected branch "${targetBranch}" is set to "${decision}".`
        : `Agent push is set to "${decision}".`,
      isProtectedBranch: protectedMatch,
    };
  }

  // mergeAndDelete
  const decision = protectedMatch ? policy.protectedMergeAndDelete : policy.mergeAndDelete;
  return {
    decision,
    reason: protectedMatch
      ? `Merge/delete involving protected branch "${targetBranch}" is set to "${decision}".`
      : `Agent merge/branch-delete is set to "${decision}".`,
    isProtectedBranch: protectedMatch,
  };
}
