export { SqliteSnapshotStore as SnapshotStore } from "./sqlite/snapshots.ts";

export interface SnapshotRecord {
  id: string;
  repoId: string;
  relPath: string;
  existed: boolean;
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
