import { z } from "zod";

export const gitPolicyDecisionSchema = z.enum(["allow", "ask", "deny"]);
export type GitPolicyDecision = z.infer<typeof gitPolicyDecisionSchema>;

export const gitReadDecisionSchema = z.enum(["allow", "deny"]);
export type GitReadDecision = z.infer<typeof gitReadDecisionSchema>;

export const runCmdGitPolicyModeSchema = z.enum(["off", "log-only", "enforce"]);
export type RunCmdGitPolicyMode = z.infer<typeof runCmdGitPolicyModeSchema>;

export type GitOperationGroup =
  | "read"
  | "commit"
  | "localBranch"
  | "remoteSync"
  | "push"
  | "mergeAndDelete";

export const DEFAULT_PROTECTED_BRANCHES = ["main", "master"] as const;

const protectedBranchesField = z.array(z.string().trim().min(1).max(120)).max(50);
const approvalTimeoutSecField = z.number().int().min(15).max(600);

export const gitPolicySchema = z.object({
  read: gitReadDecisionSchema.default("allow"),
  commit: gitPolicyDecisionSchema.default("allow"),
  localBranch: gitPolicyDecisionSchema.default("deny"),
  remoteSync: gitPolicyDecisionSchema.default("deny"),
  push: gitPolicyDecisionSchema.default("allow"),
  mergeAndDelete: gitPolicyDecisionSchema.default("deny"),
  forcePush: gitPolicyDecisionSchema.default("deny"),
  protectedBranches: protectedBranchesField.default([...DEFAULT_PROTECTED_BRANCHES]),
  protectedCommit: gitPolicyDecisionSchema.default("allow"),
  protectedPush: gitPolicyDecisionSchema.default("deny"),
  protectedMergeAndDelete: gitPolicyDecisionSchema.default("deny"),
  protectedDeleteBranch: gitPolicyDecisionSchema.default("deny"),
  runCmdGitPolicyMode: runCmdGitPolicyModeSchema.default("enforce"),
  approvalTimeoutSec: approvalTimeoutSecField.default(120),
});

export type GitPolicyConfig = z.infer<typeof gitPolicySchema>;

export const gitPolicyPatchSchema = z.object({
  read: gitReadDecisionSchema.optional(),
  commit: gitPolicyDecisionSchema.optional(),
  localBranch: gitPolicyDecisionSchema.optional(),
  remoteSync: gitPolicyDecisionSchema.optional(),
  push: gitPolicyDecisionSchema.optional(),
  mergeAndDelete: gitPolicyDecisionSchema.optional(),
  forcePush: gitPolicyDecisionSchema.optional(),
  protectedBranches: protectedBranchesField.optional(),
  protectedCommit: gitPolicyDecisionSchema.optional(),
  protectedPush: gitPolicyDecisionSchema.optional(),
  protectedMergeAndDelete: gitPolicyDecisionSchema.optional(),
  protectedDeleteBranch: gitPolicyDecisionSchema.optional(),
  runCmdGitPolicyMode: runCmdGitPolicyModeSchema.optional(),
  approvalTimeoutSec: approvalTimeoutSecField.optional(),
});
export type GitPolicyOverride = z.infer<typeof gitPolicyPatchSchema>;

export const DEFAULT_GIT_POLICY: GitPolicyConfig = gitPolicySchema.parse({});

export interface GitStatusFile {
  path: string;
  origPath?: string;
  status: "M" | "A" | "D" | "R" | "C" | "U" | "?";
  staged: boolean;
  unstaged: boolean;
}

export interface GitStuckState {
  inMerge: boolean;
  inRebase: boolean;
  inCherryPick: boolean;
  detachedHead: boolean;
}

export interface GitRepoStatus {
  isGit: boolean;
  branch: string | null;
  oid: string | null;
  tracking: string | null;
  ahead: number;
  behind: number;
  isClean: boolean;
  stuck: GitStuckState;
  counts: {
    total: number;
    staged: number;
    unstaged: number;
    untracked: number;
    conflicted: number;
  };
  files: GitStatusFile[];
  conflicted: string[];
}

export interface GitBranchInfo {
  name: string;
  current: boolean;
  remote: boolean;
  commit: string;
  label: string;
  isProtected: boolean;
}

export interface GitStashEntry {
  index: number;
  ref: string;
  date: string;
  message: string;
}

export interface GitWorktreeInfo {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  lockedReason?: string;
  prunable: boolean;
  prunableReason?: string;
  isMain: boolean;
  isCurrent: boolean;
  registeredRepoId?: string;
}

export interface GitActionResult {
  ok: boolean;
  summary: string;
  branch?: string;
  commit?: string;
  conflicts?: string[];
  error?: string;
}

export type GitApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "expired"
  | "executed"
  | "failed";

export interface GitApprovalRecord {
  id: string;
  repoId: string;
  repoName: string;
  operation: string;
  group: GitOperationGroup;
  summary: string;
  targetBranch?: string;
  details?: Record<string, unknown>;
  status: GitApprovalStatus;
  createdAt: string;
  expiresAt: string;
  resolvedAt?: string;
  resultSummary?: string;
  error?: string;
}
