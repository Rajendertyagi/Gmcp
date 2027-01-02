import { api } from "./client";

export interface GitChangeFile {
  path: string;
  status: "M" | "A" | "D" | "R" | "?";
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
}

export interface GitChangesResponse {
  ok: boolean;
  isGit: boolean;
  branch?: string;
  counts: {
    total: number;
    modified: number;
    added: number;
    deleted: number;
    untracked: number;
  };
  files: GitChangeFile[];
}

export interface GitDiffResponse {
  ok: boolean;
  path: string;
  scope: "all" | "unstaged" | "staged";
  diff: string;
  truncated: boolean;
  isUntracked?: boolean;
  isBinary?: boolean;
}

export interface GitDiffFilesResponse {
  ok: boolean;
  path: string;
  scope: "all" | "unstaged" | "staged";
  oldFile: { name: string; contents: string } | null;
  newFile: { name: string; contents: string };
  sha256?: string;
  isBinary?: boolean;
  error?: string;
}

export interface GitLogCommit {
  hash: string;
  shortHash: string;
  author: string;
  date: string;
  subject: string;
  refs?: string;
}

export interface GitLogResponse {
  ok: boolean;
  isGit: boolean;
  count: number;
  truncated: boolean;
  truncatedByBytes?: boolean;
  recordTruncated?: boolean;
  nextCursor?: string;
  commits: GitLogCommit[];
}

export interface GitCommitFile {
  path: string;
  status: "M" | "A" | "D" | "R" | "C";
  additions: number;
  deletions: number;
}

export interface GitCommitDetailResponse {
  ok: boolean;
  commit: {
    hash: string;
    shortHash: string;
    author: string;
    date: string;
    subject: string;
    parents: string[];
  };
  files: GitCommitFile[];
}

export interface GitRangeDiffResponse {
  ok: boolean;
  sha?: string;
  base?: string;
  head?: string;
  path: string;
  diff: string;
  truncated: boolean;
}

export type GitPolicyDecision = "allow" | "ask" | "deny";
export type RunCmdGitPolicyMode = "off" | "log-only" | "enforce";

export interface GitPolicyConfig {
  read: "allow" | "deny";
  commit: GitPolicyDecision;
  localBranch: GitPolicyDecision;
  remoteSync: GitPolicyDecision;
  push: GitPolicyDecision;
  mergeAndDelete: GitPolicyDecision;
  forcePush: GitPolicyDecision;
  protectedBranches: string[];
  protectedCommit: GitPolicyDecision;
  protectedPush: GitPolicyDecision;
  protectedMergeAndDelete: GitPolicyDecision;
  protectedDeleteBranch: GitPolicyDecision;
  runCmdGitPolicyMode: RunCmdGitPolicyMode;
  approvalTimeoutSec: number;
}

export type GitPolicyOverride = Partial<GitPolicyConfig>;

export type GitApprovalStatus = "pending" | "approved" | "rejected" | "expired" | "executed" | "failed";

export interface GitApprovalRecord {
  id: string;
  repoId: string;
  repoName: string;
  operation: string;
  group: string;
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

export interface GitRepoStatus {
  isGit: boolean;
  branch: string | null;
  oid: string | null;
  tracking: string | null;
  ahead: number;
  behind: number;
  isClean: boolean;
  stuck: {
    inMerge: boolean;
    inRebase: boolean;
    inCherryPick: boolean;
    detachedHead: boolean;
  };
  counts: {
    total: number;
    staged: number;
    unstaged: number;
    untracked: number;
    conflicted: number;
  };
  files: Array<{
    path: string;
    origPath?: string;
    status: "M" | "A" | "D" | "R" | "C" | "U" | "?";
    staged: boolean;
    unstaged: boolean;
  }>;
  conflicted: string[];
}

export interface GitRepoStatusResponse {
  ok: boolean;
  status: GitRepoStatus;
  effectivePolicy: GitPolicyConfig;
  isProtected: boolean;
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

export interface GitWorktreesResponse {
  ok: boolean;
  worktrees: GitWorktreeInfo[];
  defaultParentDir: string;
}

export type GitWorktreeActionPayload =
  | {
      action: "add";
      path?: string;
      branch?: string;
      newBranch?: string;
      startPoint?: string;
      detach?: boolean;
      registerRepo?: boolean;
      repoName?: string;
    }
  | {
      action: "remove";
      path: string;
      force?: boolean;
      unregisterRepo?: boolean;
    }
  | {
      action: "lock";
      path: string;
      reason?: string;
    }
  | {
      action: "unlock";
      path: string;
    }
  | {
      action: "prune";
    }
  | {
      action: "register";
      path: string;
      name?: string;
    };

export interface GitWorktreeActionResult extends GitActionResult {
  worktreePath?: string;
  registeredRepoId?: string;
  registerError?: string;
  unregisteredRepoId?: string;
  alreadyRegistered?: boolean;
}

export interface GitActionResult {
  ok: boolean;
  summary: string;
  branch?: string;
  commit?: string;
  conflicts?: string[];
  error?: string;
}

export interface ApprovalTimeoutBounds {
  minSec: number;
  maxSec: number;
}

export interface GlobalGitPolicyResponse {
  ok: boolean;
  policy: GitPolicyConfig;
  revision: string;
  effectiveApprovalTimeoutSec: number;
  approvalTimeoutBounds: ApprovalTimeoutBounds;
}

export interface RepoGitPolicyResponse {
  ok: boolean;
  repoId: string;
  globalPolicy: GitPolicyConfig;
  override: GitPolicyOverride | null;
  effectivePolicy: GitPolicyConfig;
  revision: string;
  effectiveApprovalTimeoutSec: number;
  approvalTimeoutBounds: ApprovalTimeoutBounds;
}

export interface GitCompareResponse {
  ok: boolean;
  base?: string;
  head?: string;
  ahead?: number;
  behind?: number;
  files?: Array<{ path: string; insertions: number; deletions: number }>;
  commits?: Array<{ hash: string; shortHash: string; author: string; date: string; subject: string }>;
  error?: string;
}

export function fetchRepoGitChanges(repoId: string): Promise<GitChangesResponse> {
  return api<GitChangesResponse>(`/api/admin/repos/${encodeURIComponent(repoId)}/git/changes`);
}

export function fetchRepoGitDiff(
  repoId: string,
  params: { path?: string; scope?: "all" | "unstaged" | "staged"; fullContext?: boolean } = {},
): Promise<GitDiffResponse> {
  const qs = new URLSearchParams();
  if (params.path) qs.set("path", params.path);
  if (params.scope) qs.set("scope", params.scope);
  if (params.fullContext) qs.set("context", "full");
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return api<GitDiffResponse>(`/api/admin/repos/${encodeURIComponent(repoId)}/git/diff${suffix}`);
}

export function fetchRepoGitDiffFiles(
  repoId: string,
  params: { path: string; scope?: "all" | "unstaged" | "staged"; oldPath?: string },
): Promise<GitDiffFilesResponse> {
  const qs = new URLSearchParams({ path: params.path });
  if (params.scope) qs.set("scope", params.scope);
  if (params.oldPath && params.oldPath !== params.path) qs.set("oldPath", params.oldPath);
  return api<GitDiffFilesResponse>(
    `/api/admin/repos/${encodeURIComponent(repoId)}/git/diff-files?${qs.toString()}`,
  );
}

export function fetchRepoGitLog(
  repoId: string,
  params: { limit?: number; cursor?: string; range?: string; path?: string } = {},
): Promise<GitLogResponse> {
  const qs = new URLSearchParams();
  if (params.limit !== undefined) qs.set("limit", String(params.limit));
  if (params.cursor) qs.set("cursor", params.cursor);
  if (params.range) qs.set("range", params.range);
  if (params.path) qs.set("path", params.path);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return api<GitLogResponse>(`/api/admin/repos/${encodeURIComponent(repoId)}/git/log${suffix}`);
}

export function fetchRepoGitCommit(repoId: string, sha: string): Promise<GitCommitDetailResponse> {
  const qs = new URLSearchParams({ sha });
  return api<GitCommitDetailResponse>(
    `/api/admin/repos/${encodeURIComponent(repoId)}/git/commit?${qs.toString()}`,
  );
}

export function fetchRepoGitRangeDiff(
  repoId: string,
  params: { sha?: string; base?: string; head?: string; path?: string; fullContext?: boolean },
): Promise<GitRangeDiffResponse> {
  const qs = new URLSearchParams();
  if (params.sha) qs.set("sha", params.sha);
  if (params.base) qs.set("base", params.base);
  if (params.head) qs.set("head", params.head);
  if (params.path) qs.set("path", params.path);
  if (params.fullContext) qs.set("context", "full");
  return api<GitRangeDiffResponse>(
    `/api/admin/repos/${encodeURIComponent(repoId)}/git/range-diff?${qs.toString()}`,
  );
}

export function fetchGlobalGitPolicy(): Promise<GlobalGitPolicyResponse> {
  return api<GlobalGitPolicyResponse>("/api/admin/git/policy");
}

export function updateGlobalGitPolicy(
  patch: GitPolicyOverride,
  expectedRevision?: string,
): Promise<GlobalGitPolicyResponse> {
  return api<GlobalGitPolicyResponse>("/api/admin/git/policy", {
    method: "POST",
    body: JSON.stringify({
      ...patch,
      ...(expectedRevision ? { expectedRevision } : {}),
    }),
  });
}

export function fetchRepoGitPolicy(repoId: string): Promise<RepoGitPolicyResponse> {
  return api<RepoGitPolicyResponse>(`/api/admin/repos/${encodeURIComponent(repoId)}/git/policy`);
}

export function updateRepoGitPolicy(
  repoId: string,
  override: GitPolicyOverride | null,
  expectedRevision?: string,
): Promise<RepoGitPolicyResponse> {
  return api<RepoGitPolicyResponse>(`/api/admin/repos/${encodeURIComponent(repoId)}/git/policy`, {
    method: "POST",
    body: JSON.stringify({
      override,
      ...(expectedRevision ? { expectedRevision } : {}),
    }),
  });
}

export function fetchGitApprovals(params: {
  repoId?: string;
  includeHistory?: boolean;
} = {}): Promise<{ ok: boolean; pendingCount: number; items: GitApprovalRecord[] }> {
  const qs = new URLSearchParams();
  if (params.repoId) qs.set("repoId", params.repoId);
  if (params.includeHistory) qs.set("history", "1");
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return api(`/api/admin/git/approvals${suffix}`);
}

export function approveGitApproval(
  id: string,
): Promise<{ ok: boolean; record?: GitApprovalRecord; error?: string }> {
  return api(`/api/admin/git/approvals/${encodeURIComponent(id)}/approve`, { method: "POST" });
}

export function rejectGitApproval(
  id: string,
  reason?: string,
): Promise<{ ok: boolean; record?: GitApprovalRecord; error?: string }> {
  return api(`/api/admin/git/approvals/${encodeURIComponent(id)}/reject`, {
    method: "POST",
    body: JSON.stringify(reason ? { reason } : {}),
  });
}

export function fetchRepoGitStatus(repoId: string): Promise<GitRepoStatusResponse> {
  return api<GitRepoStatusResponse>(`/api/admin/repos/${encodeURIComponent(repoId)}/git/status`);
}

export function fetchRepoGitBranches(
  repoId: string,
): Promise<{ ok: boolean; current: string | null; branches: GitBranchInfo[] }> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/branches`);
}

export function gitCheckoutBranch(repoId: string, branch: string): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/checkout`, {
    method: "POST",
    body: JSON.stringify({ branch }),
  });
}

export function gitCreateBranch(
  repoId: string,
  name: string,
  startPoint?: string,
  checkout = true,
): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/branch`, {
    method: "POST",
    body: JSON.stringify({
      action: "create",
      name,
      checkout,
      ...(startPoint ? { startPoint } : {}),
    }),
  });
}

export function gitRenameBranch(
  repoId: string,
  name: string,
  newName: string,
): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/branch`, {
    method: "POST",
    body: JSON.stringify({ action: "rename", name, newName }),
  });
}

export function gitDeleteBranch(
  repoId: string,
  name: string,
  force = false,
): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/branch`, {
    method: "POST",
    body: JSON.stringify({ action: "delete", name, force }),
  });
}

export function gitStageFiles(
  repoId: string,
  paths: string[] | "all",
): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/stage`, {
    method: "POST",
    body: JSON.stringify({ paths }),
  });
}

export function gitUnstageFiles(
  repoId: string,
  paths: string[] | "all",
): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/unstage`, {
    method: "POST",
    body: JSON.stringify({ paths }),
  });
}

export function gitDiscardFiles(
  repoId: string,
  paths: string[],
  includeUntracked = false,
): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/discard`, {
    method: "POST",
    body: JSON.stringify({ paths, includeUntracked }),
  });
}

export function gitCommitChanges(
  repoId: string,
  message: string,
  paths?: string[],
): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/commit-action`, {
    method: "POST",
    body: JSON.stringify({ message, ...(paths?.length ? { paths } : {}) }),
  });
}

export function gitFetchRemote(
  repoId: string,
  remote?: string,
  prune = true,
): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/fetch`, {
    method: "POST",
    body: JSON.stringify({ ...(remote ? { remote } : {}), prune }),
  });
}

export function gitPullRemote(
  repoId: string,
  params: { remote?: string; branch?: string; mode?: "ff-only" | "merge" | "rebase" } = {},
): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/pull`, {
    method: "POST",
    body: JSON.stringify({ mode: "ff-only", ...params }),
  });
}

export function gitPushRemote(
  repoId: string,
  params: { remote?: string; branch?: string; setUpstream?: boolean } = {},
): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/push`, {
    method: "POST",
    body: JSON.stringify(params),
  });
}

export function gitMergeBranch(
  repoId: string,
  source: string,
  opts: { noFf?: boolean; squash?: boolean } = {},
): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/merge`, {
    method: "POST",
    body: JSON.stringify({ source, ...opts }),
  });
}

export function gitAbortOperation(
  repoId: string,
  kind: "merge" | "rebase" | "cherry-pick",
): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/abort`, {
    method: "POST",
    body: JSON.stringify({ kind }),
  });
}

export function fetchRepoGitStashes(
  repoId: string,
): Promise<{ ok: boolean; stashes: GitStashEntry[] }> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/stashes`);
}

export function gitStashAction(
  repoId: string,
  payload:
    | { action: "push"; message?: string; includeUntracked?: boolean }
    | { action: "apply" | "pop" | "drop"; ref: string },
): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/stash`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function fetchRepoGitCompare(
  repoId: string,
  base: string,
  head: string,
): Promise<GitCompareResponse> {
  const qs = new URLSearchParams({ base, head });
  return api<GitCompareResponse>(
    `/api/admin/repos/${encodeURIComponent(repoId)}/git/compare?${qs.toString()}`,
  );
}

export function fetchRepoGitWorktrees(repoId: string): Promise<GitWorktreesResponse> {
  return api<GitWorktreesResponse>(
    `/api/admin/repos/${encodeURIComponent(repoId)}/git/worktrees`,
  );
}

export function gitWorktreeAction(
  repoId: string,
  payload: GitWorktreeActionPayload,
): Promise<GitWorktreeActionResult> {
  return api<GitWorktreeActionResult>(
    `/api/admin/repos/${encodeURIComponent(repoId)}/git/worktree`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
}
