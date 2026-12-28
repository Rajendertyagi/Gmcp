import { api } from "./client";

export interface RepoFileReadResponse {
  ok: boolean;
  path: string;
  content: string;
  sha256: string;
}

export interface RepoFileSavePayload {
  path: string;
  content: string;
  expectedSha256?: string;
}

export interface RepoFileSaveResponse {
  ok: boolean;
  path?: string;
  sha256?: string;
  error?: string;
}

export function fetchRepoFile(repoId: string, filePath: string): Promise<RepoFileReadResponse> {
  const qs = new URLSearchParams({ path: filePath });
  return api<RepoFileReadResponse>(
    `/api/admin/repos/${encodeURIComponent(repoId)}/file?${qs.toString()}`,
  );
}

export function saveRepoFile(
  repoId: string,
  payload: RepoFileSavePayload,
): Promise<RepoFileSaveResponse> {
  return api<RepoFileSaveResponse>(`/api/admin/repos/${encodeURIComponent(repoId)}/file`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}
