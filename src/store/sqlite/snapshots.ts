import { rm } from "node:fs/promises";
import type { AppLimits } from "../../types.ts";
import { resolveRepoPath } from "../../security/paths.ts";
import type { GmcpDatabase } from "../database.ts";
import { withFileLock } from "../file-lock.ts";
import { atomicWriteFile } from "../fs-durable.ts";
import type { SnapshotRecord, SnapshotSummary } from "../snapshots.ts";

const DEFAULT_MAX_SNAPSHOTS_PER_REPO = 50;
const DEFAULT_MAX_SNAPSHOT_BYTES = 1_048_576; // 1 MB cap per snapshot measured in raw bytes
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const EMPTY_BYTES_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const utf8DisplayDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

function sha256HexBytes(buf: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(buf).digest("hex");
}

function pinKey(repoId: string, id: string): string {
  return `${repoId}\0${id}`;
}

function resolveSnapshotBytes(params: {
  existed: boolean;
  originalBytes?: Uint8Array | null | undefined;
  originalContent?: string | undefined;
}): Uint8Array | null {
  if (!params.existed) return null;
  if (params.originalBytes !== undefined && params.originalBytes !== null) {
    return params.originalBytes;
  }
  const text = params.originalContent ?? "";
  if (text.length === 0) return new Uint8Array(0);
  const buf = Buffer.from(text, "utf8");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function assertSnapshotMetadataConsistency(
  row: {
    repo_id: string;
    id: string;
    rel_path: string;
    existed: number;
    created_ms: number;
    metadata_json: string;
    content?: Uint8Array | null;
  },
  meta: SnapshotSummary,
): void {
  if (
    meta.repoId !== row.repo_id ||
    meta.id !== row.id ||
    meta.relPath !== row.rel_path ||
    (meta.existed ? 1 : 0) !== row.existed
  ) {
    throw new Error(
      `Snapshot metadata consistency mismatch for (${row.repo_id}, ${row.id}): indexed columns disagree with metadata_json.`,
    );
  }
  const parsedCreatedMs = Date.parse(meta.createdAt);
  if (!Number.isFinite(parsedCreatedMs) || Math.trunc(parsedCreatedMs) !== row.created_ms) {
    throw new Error(
      `Snapshot created_ms consistency mismatch for (${row.repo_id}, ${row.id}): indexed=${row.created_ms}, json=${meta.createdAt}.`,
    );
  }
  if (row.content !== undefined) {
    if (row.existed === 0 && (row.content !== null || meta.bytes !== 0)) {
      throw new Error(`Snapshot (${row.repo_id}, ${row.id}) with existed=0 has non-empty content or bytes.`);
    }
    if (row.existed === 1) {
      if (row.content === null || row.content.byteLength !== meta.bytes) {
        throw new Error(
          `Snapshot (${row.repo_id}, ${row.id}) content length mismatch: blob=${row.content?.byteLength ?? -1}, metadata=${meta.bytes}.`,
        );
      }
      const actualSha256 = sha256HexBytes(row.content);
      if (actualSha256 !== meta.originalSha256) {
        throw new Error(
          `Snapshot (${row.repo_id}, ${row.id}) content SHA-256 mismatch: blob=${actualSha256.slice(0, 12)}, metadata=${String(meta.originalSha256 ?? "").slice(0, 12)}.`,
        );
      }
    }
  }
}

export interface SaveSnapshotParams {
  repoId: string;
  relPath: string;
  existed: boolean;
  /** Authoritative raw bytes (`null` when `existed === false`). */
  originalBytes?: Uint8Array | null | undefined;
  /** Legacy UTF-8 text input for backward-compatible callers/tests. */
  originalContent?: string | undefined;
}

export type SnapshotLimitsProvider = () => Pick<AppLimits, "maxSnapshotsPerRepo" | "maxSnapshotBytes">;

export class SqliteSnapshotStore {
  private readonly db: GmcpDatabase;
  private readonly getLimits: SnapshotLimitsProvider | undefined;
  private readonly activePins = new Map<string, number>();
  private readonly pruneQueues = new Map<string, Promise<void>>();

  constructor(db: GmcpDatabase, getLimits?: SnapshotLimitsProvider) {
    this.db = db;
    this.getLimits = getLimits;
  }

  private getMaxSnapshotsPerRepo(): number {
    return Math.max(1, this.getLimits?.().maxSnapshotsPerRepo ?? DEFAULT_MAX_SNAPSHOTS_PER_REPO);
  }

  private getMaxSnapshotBytes(): number {
    return Math.max(1, this.getLimits?.().maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES);
  }

  /**
   * Pins an active pre-edit snapshot in memory so concurrent saves/prunes cannot delete it
   * while the owning file operation (write/edit/verify/rollback) is still in flight.
   * Returns an idempotent release function.
   */
  pin(repoId: string, id: string): () => void {
    const key = pinKey(repoId, id);
    this.activePins.set(key, (this.activePins.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.unpin(repoId, id);
    };
  }

  unpin(repoId: string, id: string): void {
    const key = pinKey(repoId, id);
    const cur = this.activePins.get(key) ?? 0;
    if (cur <= 1) {
      this.activePins.delete(key);
    } else {
      this.activePins.set(key, cur - 1);
    }
  }

  isPinned(repoId: string, id: string): boolean {
    return (this.activePins.get(pinKey(repoId, id)) ?? 0) > 0;
  }

  private getPinnedIdsForRepo(repoId: string, extraProtectedId?: string): Set<string> {
    const prefix = `${repoId}\0`;
    const pinned = new Set<string>();
    for (const [k, count] of this.activePins) {
      if (count > 0 && k.startsWith(prefix)) {
        pinned.add(k.slice(prefix.length));
      }
    }
    if (extraProtectedId) pinned.add(extraProtectedId);
    return pinned;
  }

  /**
   * Saves a pre-edit raw-byte snapshot and keeps it pinned until `release()` is called after
   * the owning file operation completes. `release()` unpins and triggers deferred pruning.
   */
  async savePinned(
    params: SaveSnapshotParams,
  ): Promise<{ snapshot: SnapshotRecord; release: () => Promise<void> } | null> {
    const contentBlob = resolveSnapshotBytes(params);
    const byteLength = contentBlob ? contentBlob.byteLength : 0;
    if (byteLength > this.getMaxSnapshotBytes()) {
      return null;
    }

    const id = Bun.randomUUIDv7();
    const releasePin = this.pin(params.repoId, id);
    try {
      const snapshot = await this.saveWithId(id, params, contentBlob, byteLength);
      let released = false;
      return {
        snapshot,
        release: async () => {
          if (released) return;
          released = true;
          releasePin();
          await this.pruneAfterCommit(params.repoId);
        },
      };
    } catch (err) {
      releasePin();
      throw err;
    }
  }

  /**
   * Inserts pre-edit raw bytes as a lossless BLOB (or SQL NULL when `existed === false`)
   * inside an IMMEDIATE transaction. Prunes oldest unpinned snapshots beyond 50/repo ONLY AFTER
   * the insert transaction commits so active pre-edit backups are never dropped mid-operation.
   */
  async save(params: SaveSnapshotParams): Promise<SnapshotRecord | null> {
    const contentBlob = resolveSnapshotBytes(params);
    const byteLength = contentBlob ? contentBlob.byteLength : 0;
    if (byteLength > this.getMaxSnapshotBytes()) {
      return null;
    }
    const id = Bun.randomUUIDv7();
    return this.saveWithId(id, params, contentBlob, byteLength);
  }

  private async saveWithId(
    id: string,
    params: SaveSnapshotParams,
    contentBlob: Uint8Array | null,
    byteLength: number,
  ): Promise<SnapshotRecord> {
    const relPath = params.relPath.replaceAll("\\", "/");
    const createdMs = Date.now();
    const createdAt = new Date(createdMs).toISOString();
    const originalSha256 = contentBlob ? sha256HexBytes(contentBlob) : EMPTY_BYTES_SHA256;

    const summary: SnapshotSummary = {
      id,
      repoId: params.repoId,
      relPath,
      existed: params.existed,
      bytes: byteLength,
      originalSha256,
      createdAt,
    };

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

    // Prune strictly AFTER commit, protecting the just-saved snapshot and any active pinned snapshots.
    await this.pruneAfterCommit(params.repoId, id);

    const displayContent = contentBlob ? utf8DisplayDecoder.decode(contentBlob) : "";

    return {
      id,
      repoId: params.repoId,
      relPath,
      existed: params.existed,
      originalBytes: contentBlob,
      originalSha256,
      bytes: byteLength,
      originalContent: displayContent,
      createdAt,
    };
  }

  async get(repoId: string, id: string): Promise<SnapshotRecord | null> {
    if (!SAFE_ID_RE.test(id)) return null;
    const row = this.db.raw
      .query<
        {
          repo_id: string;
          id: string;
          rel_path: string;
          existed: number;
          created_ms: number;
          metadata_json: string;
          content: Uint8Array | null;
        },
        [string, string]
      >(
        "SELECT repo_id, id, rel_path, existed, created_ms, metadata_json, content FROM snapshots WHERE repo_id = ? AND id = ?",
      )
      .get(repoId, id);
    if (!row) return null;
    const meta = JSON.parse(row.metadata_json) as SnapshotSummary;
    assertSnapshotMetadataConsistency(row, meta);
    const originalBytes = row.existed === 1 ? (row.content ?? new Uint8Array(0)) : null;
    const originalContent = originalBytes ? utf8DisplayDecoder.decode(originalBytes) : "";
    return {
      id: meta.id,
      repoId: meta.repoId,
      relPath: meta.relPath,
      existed: row.existed === 1,
      originalBytes,
      originalSha256: meta.originalSha256,
      bytes: meta.bytes,
      originalContent,
      createdAt: meta.createdAt,
    };
  }

  async list(
    repoId: string,
    opts?: { path?: string | undefined; limit?: number | undefined },
  ): Promise<SnapshotSummary[]> {
    const filterPath = opts?.path?.replaceAll("\\", "/").replace(/^\.\//, "");
    const limit = Math.min(Math.max(1, opts?.limit ?? 30), this.getMaxSnapshotsPerRepo());

    // Never select `content` BLOB for metadata listings.
    const rows = filterPath
      ? this.db.raw
          .query<
            {
              repo_id: string;
              id: string;
              rel_path: string;
              existed: number;
              created_ms: number;
              metadata_json: string;
            },
            [string, string, number]
          >(
            "SELECT repo_id, id, rel_path, existed, created_ms, metadata_json FROM snapshots WHERE repo_id = ? AND rel_path = ? ORDER BY created_ms DESC, id DESC LIMIT ?",
          )
          .all(repoId, filterPath, limit)
      : this.db.raw
          .query<
            {
              repo_id: string;
              id: string;
              rel_path: string;
              existed: number;
              created_ms: number;
              metadata_json: string;
            },
            [string, number]
          >(
            "SELECT repo_id, id, rel_path, existed, created_ms, metadata_json FROM snapshots WHERE repo_id = ? ORDER BY created_ms DESC, id DESC LIMIT ?",
          )
          .all(repoId, limit);

    return rows.map((row) => {
      const meta = JSON.parse(row.metadata_json) as SnapshotSummary;
      assertSnapshotMetadataConsistency(row, meta);
      return meta;
    });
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
    const currentBytes = currentExists ? await file.bytes() : null;
    const currentContent = currentBytes ? utf8DisplayDecoder.decode(currentBytes) : "";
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
      currentSha256: currentBytes ? sha256HexBytes(currentBytes) : "",
      originalSha256: rec.originalSha256,
      diff: patch,
    };
  }

  /**
   * Direct store-level byte-exact revert (retained for direct unit test callers;
   * production MCP and WebUI callers MUST use `revertRepoSnapshot` in `file-ops.ts`
   * for write policy enforcement, conflict guards, and pre-revert backup).
   */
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
        const curBytes = await f.bytes();
        const actual = sha256HexBytes(curBytes);
        if (actual.toLowerCase() !== expectedCurrentSha256.trim().toLowerCase()) {
          return {
            ok: false,
            error: `SHA-256 mismatch (expected ${expectedCurrentSha256.slice(0, 12)}, got ${actual.slice(0, 12)})`,
          };
        }
      }
      if (record.existed) {
        const restoreBytes = record.originalBytes ?? new Uint8Array(0);
        await atomicWriteFile(abs, restoreBytes);
        return { ok: true, path: record.relPath, restoredSha256: sha256HexBytes(restoreBytes) };
      } else {
        await rm(abs, { force: true, maxRetries: 4, retryDelay: 50 });
        return { ok: true, path: record.relPath };
      }
    });
  }

  /**
   * Prunes excess unpinned snapshots across all repositories according to the current
   * `maxSnapshotsPerRepo` limit. Called live when Settings lowers `maxSnapshotsPerRepo`.
   */
  async pruneAllRepos(): Promise<number> {
    if (this.db.isClosed) return 0;
    const repoRows = this.db.raw
      .query<{ repo_id: string }, []>("SELECT DISTINCT repo_id FROM snapshots")
      .all();
    let totalDeleted = 0;
    for (const row of repoRows) {
      totalDeleted += await this.pruneRepoNow(row.repo_id);
    }
    return totalDeleted;
  }

  private pruneRepoNow(repoId: string, protectedId?: string): Promise<number> {
    const prev = this.pruneQueues.get(repoId) ?? Promise.resolve();
    let deleted = 0;
    const run = async () => {
      try {
        if (this.db.isClosed) return;
        const maxPerRepo = this.getMaxSnapshotsPerRepo();
        await this.db.withBusyRetry(() =>
          this.db.immediate(() => {
            const count =
              this.db.raw
                .query<{ cnt: number }, [string]>(
                  "SELECT COUNT(*) AS cnt FROM snapshots WHERE repo_id = ?",
                )
                .get(repoId)?.cnt ?? 0;
            if (count <= maxPerRepo) return;

            const pinnedIds = this.getPinnedIdsForRepo(repoId, protectedId);
            const excess = count - maxPerRepo;
            // Fetch oldest snapshots via snapshots_repo_time index; skip any pinned/protected IDs.
            const oldestRows = this.db.raw
              .query<{ id: string }, [string, number]>(
                "SELECT id FROM snapshots WHERE repo_id = ? ORDER BY created_ms ASC, id ASC LIMIT ?",
              )
              .all(repoId, excess + pinnedIds.size);

            const toDelete: string[] = [];
            for (const row of oldestRows) {
              if (toDelete.length >= excess) break;
              if (pinnedIds.has(row.id)) continue;
              toDelete.push(row.id);
            }
            if (toDelete.length === 0) return;

            const delStmt = this.db.raw.query("DELETE FROM snapshots WHERE repo_id = ? AND id = ?");
            for (const id of toDelete) {
              deleted += delStmt.run(repoId, id).changes;
            }
          }),
        );
      } catch {
        // Best-effort post-commit prune; never fails the already-committed snapshot save.
      }
    };
    const next = prev.then(run, run);
    this.pruneQueues.set(repoId, next);
    void next.finally(() => {
      if (this.pruneQueues.get(repoId) === next) {
        this.pruneQueues.delete(repoId);
      }
    });
    return next.then(() => deleted);
  }

  private pruneAfterCommit(repoId: string, protectedId?: string): Promise<void> {
    return this.pruneRepoNow(repoId, protectedId).then(() => undefined);
  }
}
