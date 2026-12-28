import type { SnapshotRecord, SnapshotStore } from "./snapshots.ts";

export interface BackupGuardOptions {
  snapshots?: SnapshotStore | undefined;
  repoId: string;
  relPath: string;
  existed: boolean;
  originalLoaded: boolean;
  originalContent: string;
  allowEditsWithoutBackup?: boolean | undefined;
}

export interface BackupGuardResult {
  ok: boolean;
  snapshot: SnapshotRecord | null;
  warning?: string;
  error?: string;
}

const CONFIG_HINT =
  "Only the server owner can enable allowEditsWithoutBackup in Admin Settings or config.json.";

/**
 * Single shared backup policy gate for all file-mutating paths (MCP edit/write/manage,
 * Admin UI save, etc.). Refuses overwriting or deleting an existing file without a
 * saved snapshot unless `allowEditsWithoutBackup` is explicitly enabled in server config.
 */
export async function ensureBackupBeforeMutate(opts: BackupGuardOptions): Promise<BackupGuardResult> {
  const allowWithoutBackup = opts.allowEditsWithoutBackup === true;

  if (!opts.existed) {
    if (opts.snapshots && opts.originalLoaded) {
      const snap = await opts.snapshots.save({
        repoId: opts.repoId,
        relPath: opts.relPath,
        existed: false,
        originalContent: "",
      });
      return { ok: true, snapshot: snap };
    }
    return { ok: true, snapshot: null };
  }

  if (!opts.originalLoaded) {
    if (allowWithoutBackup) {
      return {
        ok: true,
        snapshot: null,
        warning: "Backup snapshot skipped (existing file unreadable as text or exceeded maxFileReadBytes; allowEditsWithoutBackup enabled).",
      };
    }
    return {
      ok: false,
      snapshot: null,
      error: `Backup snapshot could not be created (existing file could not be read as text or exceeds maxFileReadBytes). ${CONFIG_HINT}`,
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

  const snap = await opts.snapshots.save({
    repoId: opts.repoId,
    relPath: opts.relPath,
    existed: true,
    originalContent: opts.originalContent,
  });

  if (!snap) {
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

  return { ok: true, snapshot: snap };
}
