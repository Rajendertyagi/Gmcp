import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolveRepoPath } from "../../security/paths.ts";
import type { GmcpDatabase } from "../database.ts";
import { withFileLock } from "../file-lock.ts";
import { atomicWriteFile } from "../fs-durable.ts";
import type { SnapshotRecord, SnapshotSummary } from "../snapshots.ts";

const MAX_SNAPSHOTS_PER_REPO = 50;
const MAX_SNAPSHOT_BYTES = 1_048_576; // 1 MB cap per snapshot to prevent disk bloat
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const utf8PreserveBom = new TextDecoder("utf-8", { ignoreBOM: true });

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export class SqliteSnapshotStore {
  private readonly db: GmcpDatabase;

  constructor(db: GmcpDatabase) {
    this.db = db;
  }

  /**
   * Inserts pre-edit UTF-8 text as a lossless BLOB (or SQL NULL when `existed === false`)
   * inside an IMMEDIATE transaction. Prunes oldest snapshots beyond 50/repo ONLY AFTER
   * the insert transaction commits so active pre-edit backups are never dropped mid-operation.
   */
  async save(params: {
    repoId: string;
    relPath: string;
    existed: boolean;
    originalContent: string;
  }): Promise<SnapshotRecord | null> {
    const effectiveContent = params.existed ? params.originalContent : "";
    const byteLength = Buffer.byteLength(effectiveContent, "utf8");
    if (byteLength > MAX_SNAPSHOT_BYTES) {
      return null;
    }

    const id = Bun.randomUUIDv7();
    const relPath = params.relPath.replaceAll("\\", "/");
    const createdMs = Date.now();
    const createdAt = new Date(createdMs).toISOString();
    const originalSha256 = sha256Hex(effectiveContent);

    const summary: SnapshotSummary = {
      id,
      repoId: params.repoId,
      relPath,
      existed: params.existed,
      bytes: byteLength,
      originalSha256,
      createdAt,
    };

    const contentBlob: Uint8Array | null = params.existed
      ? Buffer.from(effectiveContent, "utf8")
      : null;

    await this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        this.db.raw
          .query(
            "INSERT INTO snapshots (repo_id, id, rel_path, existed, created_ms, metadata_json, content) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            params.repoId,
            id,
            relPath,
            params.existed ? 1 : 0,
            createdMs,
            JSON.stringify(summary),
            contentBlob,
          );
      }),
    );

    // Prune strictly AFTER commit so active pre-edit backups are never dropped mid-operation.
    await this.pruneAfterCommit(params.repoId);

    return {
      id,
      repoId: params.repoId,
      relPath,
      existed: params.existed,
      originalContent: effectiveContent,
      createdAt,
    };
  }

  async get(repoId: string, id: string): Promise<SnapshotRecord | null> {
    if (!SAFE_ID_RE.test(id)) return null;
    const row = this.db.raw
      .query<
        { metadata_json: string; existed: number; content: Uint8Array | null },
        [string, string]
      >("SELECT metadata_json, existed, content FROM snapshots WHERE repo_id = ? AND id = ?")
      .get(repoId, id);
    if (!row) return null;
    const meta = JSON.parse(row.metadata_json) as SnapshotSummary;
    const originalContent =
      row.existed === 1 && row.content !== null
        ? utf8PreserveBom.decode(row.content)
        : "";
    return {
      id: meta.id,
      repoId: meta.repoId,
      relPath: meta.relPath,
      existed: row.existed === 1,
      originalContent,
      createdAt: meta.createdAt,
    };
  }

  async list(
    repoId: string,
    opts?: { path?: string | undefined; limit?: number | undefined },
  ): Promise<SnapshotSummary[]> {
    const filterPath = opts?.path?.replaceAll("\\", "/").replace(/^\.\//, "");
    const limit = Math.min(Math.max(1, opts?.limit ?? 30), MAX_SNAPSHOTS_PER_REPO);

    // Never select `content` BLOB for metadata listings.
    if (filterPath) {
      return this.db.raw
        .query<{ metadata_json: string }, [string, string, number]>(
          "SELECT metadata_json FROM snapshots WHERE repo_id = ? AND rel_path = ? ORDER BY created_ms DESC, id DESC LIMIT ?",
        )
        .all(repoId, filterPath, limit)
        .map((r) => JSON.parse(r.metadata_json) as SnapshotSummary);
    }

    return this.db.raw
      .query<{ metadata_json: string }, [string, number]>(
        "SELECT metadata_json FROM snapshots WHERE repo_id = ? ORDER BY created_ms DESC, id DESC LIMIT ?",
      )
      .all(repoId, limit)
      .map((r) => JSON.parse(r.metadata_json) as SnapshotSummary);
  }

  async diff(
    repoRoot: string,
    repoId: string,
    id: string,
  ): Promise<{
    ok: boolean;
    path?: string;
    currentExists?: boolean;
    currentSha256?: string;
    originalSha256?: string;
    diff?: string;
    error?: string;
  }> {
    const rec = await this.get(repoId, id);
    if (!rec) return { ok: false, error: "Snapshot not found" };
    const abs = await resolveRepoPath(repoRoot, rec.relPath);
    const file = Bun.file(abs);
    const currentExists = await file.exists();
    const currentContent = currentExists ? utf8PreserveBom.decode(await file.arrayBuffer()) : "";
    let patch: string;
    try {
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

  private async pruneAfterCommit(repoId: string): Promise<void> {
    try {
      await this.db.withBusyRetry(() =>
        this.db.immediate(() => {
          const count =
            this.db.raw
              .query<{ cnt: number }, [string]>(
                "SELECT COUNT(*) AS cnt FROM snapshots WHERE repo_id = ?",
              )
              .get(repoId)?.cnt ?? 0;
          if (count <= MAX_SNAPSHOTS_PER_REPO) return;
          const excess = count - MAX_SNAPSHOTS_PER_REPO;
          this.db.raw
            .query(
              "DELETE FROM snapshots WHERE repo_id = ? AND id IN (SELECT id FROM snapshots WHERE repo_id = ? ORDER BY created_ms ASC, id ASC LIMIT ?)",
            )
            .run(repoId, repoId, excess);
        }),
      );
    } catch {
      // Best-effort post-commit prune; never fails the already-committed snapshot save.
    }
  }
}
