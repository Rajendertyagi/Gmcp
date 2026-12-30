import type { SnapshotRecord, SnapshotStore } from "./snapshots.ts";

export interface BackupGuardOptions {
  snapshots?: SnapshotStore | undefined;
  repoId: string;
  relPath: string;
  existed: boolean;
  originalLoaded: boolean;
  /** Authoritative raw bytes (`null` when `existed === false`). */
  originalBytes?: Uint8Array | null | undefined;
  /** Legacy text fallback when caller has not passed `originalBytes`. */
  originalContent?: string | undefined;
  allowEditsWithoutBackup?: boolean | undefined;
}

export interface BackupGuardResult {
  ok: boolean;
  snapshot: SnapshotRecord | null;
  /** Unpins the pre-edit snapshot and triggers deferred pruning. Always call in `finally`. */
  release?: () => Promise<void>;
  warning?: string;
  error?: string;
}

const CONFIG_HINT =
  "Only the server owner can enable allowEditsWithoutBackup in Admin Settings or config.json.";

/**
 * Single shared backup policy gate for all file-mutating paths (MCP edit/write/manage/media/web-debug,
 * Admin UI save/manage/revert). Commits and pins a raw-byte safety snapshot before mutation unless
 * `allowEditsWithoutBackup` is explicitly enabled in server config.
 */
export async function ensureBackupBeforeMutate(opts: BackupGuardOptions): Promise<BackupGuardResult> {
  const allowWithoutBackup = opts.allowEditsWithoutBackup === true;

  if (!opts.existed) {
    if (opts.snapshots && opts.originalLoaded) {
      const pinned = await opts.snapshots.savePinned({
        repoId: opts.repoId,
        relPath: opts.relPath,
        existed: false,
        originalBytes: null,
      });
      if (pinned) {
        return { ok: true, snapshot: pinned.snapshot, release: pinned.release };
      }
      return { ok: true, snapshot: null };
    }
    return { ok: true, snapshot: null };
  }

  if (!opts.originalLoaded) {
    if (allowWithoutBackup) {
      return {
        ok: true,
        snapshot: null,
        warning:
          "Backup snapshot skipped (existing file unreadable or exceeded size limit; allowEditsWithoutBackup enabled).",
      };
    }
    return {
      ok: false,
      snapshot: null,
      error: `Backup snapshot could not be created (existing file could not be read or exceeds size limit). ${CONFIG_HINT}`,
    };
  }

  if (!opts.snapshots) {
    if (allowWithoutBackup) {
      return {
        ok: true,
        snapshot: null,
        warning: "Backup snapshot skipped (snapshot store unavailable; allowEditsWithoutBackup enabled).",
      };
    }
    return {
      ok: false,
      snapshot: null,
      error: `Backup snapshot store is unavailable. ${CONFIG_HINT}`,
    };
  }

  const rawBytes =
    opts.originalBytes !== undefined && opts.originalBytes !== null
      ? opts.originalBytes
      : Buffer.from(opts.originalContent ?? "", "utf8");

  const pinned = await opts.snapshots.savePinned({
    repoId: opts.repoId,
    relPath: opts.relPath,
    existed: true,
    originalBytes: rawBytes,
  });

  if (!pinned) {
    if (allowWithoutBackup) {
      return {
        ok: true,
        snapshot: null,
        warning: "Backup snapshot skipped (file exceeds 1 MB snapshot limit; allowEditsWithoutBackup enabled).",
      };
    }
    return {
      ok: false,
      snapshot: null,
      error: `Backup snapshot could not be created (file exceeds 1 MB snapshot limit). ${CONFIG_HINT}`,
    };
  }

  return { ok: true, snapshot: pinned.snapshot, release: pinned.release };
}
