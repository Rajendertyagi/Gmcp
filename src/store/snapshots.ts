import { createHash } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { resolveRepoPath } from "../security/paths.ts";
import { atomicWriteFile } from "./fs-durable.ts";
import { withFileLock } from "./file-lock.ts";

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

const MAX_SNAPSHOTS_PER_REPO = 50;
const MAX_SNAPSHOT_BYTES = 1_048_576; // 1 MB cap per snapshot to prevent disk bloat
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const utf8PreserveBom = new TextDecoder("utf-8", { ignoreBOM: true });

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export class SnapshotStore {
  private readonly baseDir: string;
  private readonly pruneQueues = new Map<string, Promise<void>>();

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
    await atomicWriteFile(path.join(dir, `${id}.json`), JSON.stringify(record));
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

  async list(repoId: string, opts?: { path?: string | undefined; limit?: number | undefined }): Promise<SnapshotSummary[]> {
    const dir = this.repoDir(repoId);
    let files: string[];
    try {
      files = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort().reverse();
    } catch {
      return [];
    }
    const filterPath = opts?.path?.replaceAll("\\", "/").replace(/^\.\//, "");
    const limit = Math.min(Math.max(1, opts?.limit ?? 30), MAX_SNAPSHOTS_PER_REPO);
    const out: SnapshotSummary[] = [];
    for (const f of files) {
      if (out.length >= limit) break;
      const id = f.slice(0, -5);
      const rec = await this.get(repoId, id);
      if (!rec) continue;
      if (filterPath && rec.relPath !== filterPath) continue;
      out.push({
        id: rec.id,
        repoId: rec.repoId,
        relPath: rec.relPath,
        existed: rec.existed,
        bytes: Buffer.byteLength(rec.originalContent, "utf8"),
        originalSha256: sha256Hex(rec.originalContent),
        createdAt: rec.createdAt,
      });
    }
    return out;
  }

  async diff(
    repoRoot: string,
    repoId: string,
    id: string,
  ): Promise<{ ok: boolean; path?: string; currentExists?: boolean; currentSha256?: string; originalSha256?: string; diff?: string; error?: string }> {
    const rec = await this.get(repoId, id);
    if (!rec) return { ok: false, error: "Snapshot not found" };
    const abs = await resolveRepoPath(repoRoot, rec.relPath);
    const file = Bun.file(abs);
    const currentExists = await file.exists();
    const currentContent = currentExists ? utf8PreserveBom.decode(await file.arrayBuffer()) : "";
    let patch: string;
    try {
      // Patch shows what restoring would change (current -> snapshot).
      patch = Bun.diff.createPatch(currentContent, rec.existed ? rec.originalContent : "");
    } catch {
      patch = "";
    }
    return {
      ok: true,
      path: rec.relPath,
      currentExists,
      currentSha256: currentExists ? sha256Hex(currentContent) : "",
      originalSha256: sha256Hex(rec.originalContent),
      diff: patch,
    };
  }

  async revert(
    repoRoot: string,
    repoId: string,
    id: string,
    expectedCurrentSha256?: string,
  ): Promise<{ ok: boolean; path?: string; restoredSha256?: string; error?: string }> {
    const record = await this.get(repoId, id);
    if (!record) return { ok: false, error: "Snapshot not found" };
    const abs = await resolveRepoPath(repoRoot, record.relPath);
    return withFileLock(abs, async () => {
      if (expectedCurrentSha256) {
        const f = Bun.file(abs);
        if (!(await f.exists())) {
          return { ok: false, error: "Current file does not exist; SHA-256 check failed" };
        }
        const cur = utf8PreserveBom.decode(await f.arrayBuffer());
        const actual = sha256Hex(cur);
        if (actual.toLowerCase() !== expectedCurrentSha256.trim().toLowerCase()) {
          return {
            ok: false,
            error: `SHA-256 mismatch (expected ${expectedCurrentSha256.slice(0, 12)}, got ${actual.slice(0, 12)})`,
          };
        }
      }
      if (record.existed) {
        await atomicWriteFile(abs, record.originalContent);
        return { ok: true, path: record.relPath, restoredSha256: sha256Hex(record.originalContent) };
      } else {
        await rm(abs, { force: true, maxRetries: 4, retryDelay: 50 });
        return { ok: true, path: record.relPath };
      }
    });
  }

  private prune(repoId: string): Promise<void> {
    const prev = this.pruneQueues.get(repoId) ?? Promise.resolve();
    const run = async () => {
      const dir = this.repoDir(repoId);
      try {
        const files = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
        if (files.length <= MAX_SNAPSHOTS_PER_REPO) return;
        const drop = files.slice(0, files.length - MAX_SNAPSHOTS_PER_REPO);
        await Promise.all(drop.map((f) => rm(path.join(dir, f), { force: true })));
      } catch {
        // best effort cleanup
      }
    };
    const next = prev.then(run, run);
    this.pruneQueues.set(repoId, next);
    void next.finally(() => {
      if (this.pruneQueues.get(repoId) === next) {
        this.pruneQueues.delete(repoId);
      }
    });
    return next;
  }
}
