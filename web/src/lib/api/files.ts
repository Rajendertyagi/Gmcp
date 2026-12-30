import { ApiError, api } from "./client";

export interface RepoFileReadResponse {
  ok: boolean;
  path: string;
  content: string;
  size?: number;
  sha256: string;
  isBinary?: boolean;
}

export interface RepoFileSavePayload {
  path: string;
  content: string;
  expectedSha256?: string;
  expectedExists?: boolean;
  force?: boolean;
}

export interface RepoFileSaveResponse {
  ok: boolean;
  path?: string;
  size?: number;
  sha256?: string;
  error?: string;
}

export interface RepoSnapshotRevertPayload {
  expectedCurrentSha256?: string;
  expectedCurrentExists?: boolean;
  force?: boolean;
}

export interface RepoSnapshotRevertResponse {
  ok: boolean;
  path?: string;
  restoredExisted?: boolean;
  sha256?: string;
  preRevertSnapshotId?: string;
  warning?: string;
  error?: string;
}

export function isConflictError(err: unknown): err is ApiError {
  return err instanceof ApiError && (err.code === "SHA_CONFLICT" || (err.status === 409 && !err.code));
}

export function fetchRepoFile(repoId: string, filePath: string): Promise<RepoFileReadResponse> {
  const qs = new URLSearchParams({ path: filePath });
  return api<RepoFileReadResponse>(
    `/api/admin/repos/${encodeURIComponent(repoId)}/file?${qs.toString()}`,
  );
}

/**
 * Probe current disk state for a repo file (works for text, binary, and deleted files)
 * so snapshot reverts can pass an explicit optimistic concurrency guard.
 */
export async function probeRepoFileState(
  repoId: string,
  filePath: string,
): Promise<{ exists: true; sha256: string } | { exists: false }> {
  try {
    const res = await fetchRepoFile(repoId, filePath);
    return { exists: true, sha256: res.sha256 };
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      return { exists: false };
    }
    throw err;
  }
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

export function revertRepoSnapshotApi(
  repoId: string,
  snapshotId: string,
  payload: RepoSnapshotRevertPayload,
): Promise<RepoSnapshotRevertResponse> {
  return api<RepoSnapshotRevertResponse>(
    `/api/admin/repos/${encodeURIComponent(repoId)}/snapshots/${encodeURIComponent(snapshotId)}/revert`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
}
