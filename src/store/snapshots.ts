export { SqliteSnapshotStore as SnapshotStore } from "./sqlite/snapshots.ts";

export interface SnapshotRecord {
  id: string;
  repoId: string;
  relPath: string;
  existed: boolean;
  /** Authoritative raw file bytes (`null` when `existed === false`). */
  originalBytes: Uint8Array | null;
  /** Raw-byte SHA-256 hex (`e3b0c442...` when `existed === false` or 0-byte file). */
  originalSha256: string;
  /** Raw byte length (`0` when `existed === false` or 0-byte file). */
  bytes: number;
  /** Display-only UTF-8 decoded view for legacy/text consumers. */
  originalContent: string;
  createdAt: string;
}

export interface SnapshotSummary {
  id: string;
  repoId: string;
  relPath: string;
  existed: boolean;
  bytes: number;
  originalSha256: string;
  createdAt: string;
}
