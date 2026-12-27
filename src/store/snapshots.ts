import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { resolveRepoPath } from "../security/paths.ts";

export interface SnapshotRecord {
  id: string;
  repoId: string;
  relPath: string;
  existed: boolean;
  originalContent: string;
  createdAt: string;
}

const MAX_SNAPSHOTS_PER_REPO = 50;
const MAX_SNAPSHOT_BYTES = 1_048_576; // 1 MB cap per snapshot to prevent disk bloat
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

export class SnapshotStore {
  private readonly baseDir: string;

  constructor(dataDir: string) {
    this.baseDir = path.join(dataDir, "snapshots");
  }

  private repoDir(repoId: string): string {
    return path.join(this.baseDir, repoId);
  }

  async save(params: {
    repoId: string;
    relPath: string;
    existed: boolean;
    originalContent: string;
  }): Promise<SnapshotRecord | null> {
    if (Buffer.byteLength(params.originalContent, "utf8") > MAX_SNAPSHOT_BYTES) {
      return null;
    }
    const id = Bun.randomUUIDv7();
    const record: SnapshotRecord = {
      id,
      repoId: params.repoId,
      relPath: params.relPath.replaceAll("\\", "/"),
      existed: params.existed,
      originalContent: params.originalContent,
      createdAt: new Date().toISOString(),
    };
    const dir = this.repoDir(params.repoId);
    await mkdir(dir, { recursive: true });
    await Bun.write(path.join(dir, `${id}.json`), JSON.stringify(record));
    await this.prune(params.repoId);
    return record;
  }

  async get(repoId: string, id: string): Promise<SnapshotRecord | null> {
    if (!SAFE_ID_RE.test(id)) return null;
    const file = Bun.file(path.join(this.repoDir(repoId), `${id}.json`));
    if (!(await file.exists())) return null;
    try {
      return (await file.json()) as SnapshotRecord;
    } catch {
      return null;
    }
  }

  async revert(repoRoot: string, repoId: string, id: string): Promise<{ ok: boolean; path?: string; error?: string }> {
    const record = await this.get(repoId, id);
    if (!record) return { ok: false, error: "Snapshot not found" };
    const abs = await resolveRepoPath(repoRoot, record.relPath);
    if (record.existed) {
      await Bun.write(abs, record.originalContent);
    } else {
      await rm(abs, { force: true });
    }
    return { ok: true, path: record.relPath };
  }

  private async prune(repoId: string): Promise<void> {
    const dir = this.repoDir(repoId);
    try {
      const files = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
      if (files.length <= MAX_SNAPSHOTS_PER_REPO) return;
      const drop = files.slice(0, files.length - MAX_SNAPSHOTS_PER_REPO);
      await Promise.all(drop.map((f) => rm(path.join(dir, f), { force: true })));
    } catch {
      // best effort cleanup
    }
  }
}
