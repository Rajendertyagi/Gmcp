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

export interface GitPolicyConfig {
  read: "allow" | "deny";
  commit: GitPolicyDecision;
  localBranch: GitPolicyDecision;
  remoteSync: GitPolicyDecision;
  push: GitPolicyDecision;
  mergeAndDelete: GitPolicyDecision;
  protectedBranches: string[];
  protectedCommit: GitPolicyDecision;
  protectedPush: GitPolicyDecision;
  protectedMergeAndDelete: GitPolicyDecision;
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

export interface GitRepoStatusResponse {
  ok: boolean;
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

export interface GitBranchInfo {
  name: string;
  current: boolean;
  remote: boolean;
  commit: string;
  label: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  isProtected?: boolean;
}

export interface GitStashEntry {
  index: number;
  ref: string;
  message: string;
  date: string;
  hash: string;
}

export interface GitActionResult {
  ok: boolean;
  summary: string;
  error?: string;
  data?: unknown;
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

export function fetchGlobalGitPolicy(): Promise<{ ok: boolean; policy: GitPolicyConfig }> {
  return api<{ ok: boolean; policy: GitPolicyConfig }>("/api/admin/git/policy");
}

export function updateGlobalGitPolicy(
  patch: GitPolicyOverride,
): Promise<{ ok: boolean; policy: GitPolicyConfig }> {
  return api<{ ok: boolean; policy: GitPolicyConfig }>("/api/admin/git/policy", {
    method: "POST",
    body: JSON.stringify(patch),
  });
}

export function fetchRepoGitPolicy(repoId: string): Promise<{
  ok: boolean;
  repoId: string;
  global: GitPolicyConfig;
  override: GitPolicyOverride | null;
  effective: GitPolicyConfig;
}> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/policy`);
}

export function updateRepoGitPolicy(
  repoId: string,
  override: GitPolicyOverride | null,
): Promise<{
  ok: boolean;
  repoId: string;
  global: GitPolicyConfig;
  override: GitPolicyOverride | null;
  effective: GitPolicyConfig;
}> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/policy`, {
    method: "POST",
    body: JSON.stringify(override === null ? { clear: true } : override),
  });
}

export function fetchGitApprovals(params: {
  repoId?: string;
  includeHistory?: boolean;
} = {}): Promise<{ ok: boolean; pendingCount: number; approvals: GitApprovalRecord[] }> {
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
  fromRef?: string,
): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/branch`, {
    method: "POST",
    body: JSON.stringify({ action: "create", name, ...(fromRef ? { fromRef } : {}) }),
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
  paths?: string[],
  all = false,
): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/stage`, {
    method: "POST",
    body: JSON.stringify({ ...(paths ? { paths } : {}), all }),
  });
}

export function gitUnstageFiles(
  repoId: string,
  paths?: string[],
  all = false,
): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/unstage`, {
    method: "POST",
    body: JSON.stringify({ ...(paths ? { paths } : {}), all }),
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

export function gitFetchRemote(repoId: string, remote?: string): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/fetch`, {
    method: "POST",
    body: JSON.stringify(remote ? { remote } : {}),
  });
}

export function gitPullRemote(
  repoId: string,
  mode: "ff-only" | "merge" | "rebase" = "ff-only",
): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/pull`, {
    method: "POST",
    body: JSON.stringify({ mode }),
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

export function gitMergeBranch(repoId: string, sourceBranch: string): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/merge`, {
    method: "POST",
    body: JSON.stringify({ sourceBranch }),
  });
}

export function gitAbortOperation(
  repoId: string,
  operation: "merge" | "rebase" | "cherry-pick",
): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/abort`, {
    method: "POST",
    body: JSON.stringify({ operation }),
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
    | { action: "create"; message?: string; includeUntracked?: boolean }
    | { action: "apply" | "pop" | "drop"; index: number },
): Promise<GitActionResult> {
  return api(`/api/admin/repos/${encodeURIComponent(repoId)}/git/stash`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}
