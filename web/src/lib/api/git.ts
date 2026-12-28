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
