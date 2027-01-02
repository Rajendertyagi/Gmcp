import type { AppLimits } from "../../types.ts";
import type { GmcpDatabase } from "../database.ts";
import type {
  SteerCheckAckResult,
  SteerClearScope,
  SteerListResult,
  SteerMarkShownResult,
  SteerNote,
  SteerStatus,
} from "../steer.ts";

const DEFAULT_MAX_NOTES_PER_REPO = 50;
const DEFAULT_MAX_UNACKED_PER_REPO = 20;
const DEFAULT_MAX_NOTE_CHARS = 2000;

interface SteerRow {
  repo_id: string;
  id: string;
  seq: number;
  text: string;
  status: SteerStatus;
  created_at: string;
  created_ms: number;
  last_shown_at: string | null;
  shown_count: number;
  last_shown_via: string | null;
  acked_at: string | null;
}

function rowToNote(row: SteerRow): SteerNote {
  return {
    id: row.id,
    repoId: row.repo_id,
    text: row.text,
    status: row.status,
    createdAt: row.created_at,
    shownCount: row.shown_count,
    ...(row.last_shown_at ? { lastShownAt: row.last_shown_at } : {}),
    ...(row.last_shown_via ? { lastShownVia: row.last_shown_via } : {}),
    ...(row.acked_at ? { ackedAt: row.acked_at } : {}),
  };
}

export type SteerLimitsProvider = () => Pick<
  AppLimits,
  "steerMaxNotesPerRepo" | "steerMaxQueuedPerRepo" | "steerMaxNoteChars"
>;

export interface SqliteSteerStoreOptions {
  /**
   * Optional post-commit notification callback (e.g. `eventBus.notifySteerChanged`).
   * Invoked ONLY after a transaction commits AND mutated state (`changed === true`).
   * Listener exceptions are caught so notification failures never fail committed writes.
   */
  onChanged?: (repoId: string) => void;
  getLimits?: SteerLimitsProvider;
}

export class SqliteSteerStore {
  private readonly db: GmcpDatabase;
  private readonly onChanged: ((repoId: string) => void) | undefined;
  private readonly getLimits: SteerLimitsProvider | undefined;
  private ready = false;

  constructor(db: GmcpDatabase, options?: SqliteSteerStoreOptions) {
    this.db = db;
    this.onChanged = options?.onChanged;
    this.getLimits = options?.getLimits;
  }

  private getMaxNotesPerRepo(): number {
    return Math.max(1, this.getLimits?.().steerMaxNotesPerRepo ?? DEFAULT_MAX_NOTES_PER_REPO);
  }

  private getMaxUnackedPerRepo(): number {
    return Math.max(1, this.getLimits?.().steerMaxQueuedPerRepo ?? DEFAULT_MAX_UNACKED_PER_REPO);
  }

  private getMaxNoteChars(): number {
    return Math.max(1, this.getLimits?.().steerMaxNoteChars ?? DEFAULT_MAX_NOTE_CHARS);
  }

  private assertReady(): void {
    if (!this.ready) {
      throw new Error("SteerStore is not loaded");
    }
  }

  private emitChangedAfterCommit(repoId: string): void {
    if (!this.onChanged) return;
    try {
      this.onChanged(repoId);
    } catch {
      // Failure isolation: SSE/listener errors must never fail committed steering operations.
    }
  }

  /**
   * Prunes ONLY oldest `status = 'acked'` rows when total rows for `repoId` exceed
   * MAX_NOTES_PER_REPO (50). Unacknowledged (`pending`/`shown`) rows — including
   * migrated overflow — are never automatically pruned.
   */
  private pruneAckedOnlyInTx(repoId: string): void {
    const maxNotes = this.getMaxNotesPerRepo();
    using countsStmt = this.db.raw.prepare<{ total: number; unacked: number }, [string]>(
      "SELECT COUNT(*) AS total, SUM(CASE WHEN status != 'acked' THEN 1 ELSE 0 END) AS unacked FROM steer_notes WHERE repo_id = ?",
    );
    const counts = countsStmt.get(repoId);
    const total = counts?.total ?? 0;
    if (total <= maxNotes) return;

    const unacked = counts?.unacked ?? 0;
    const acked = total - unacked;
    const keepAcked = Math.max(0, maxNotes - unacked);
    const dropAcked = acked - keepAcked;
    if (dropAcked <= 0) return;

    using pruneStmt = this.db.raw.prepare(
      "DELETE FROM steer_notes WHERE repo_id = ? AND id IN (SELECT id FROM steer_notes WHERE repo_id = ? AND status = 'acked' ORDER BY seq DESC, id DESC LIMIT ?)",
    );
    pruneStmt.run(repoId, repoId, dropAcked);
  }

  async load(): Promise<void> {
    this.ready = false;
    // Validate table readability on the shared DB connection before marking ready.
    using checkStmt = this.db.raw.prepare<{ cnt: number }, []>(
      "SELECT COUNT(*) AS cnt FROM steer_notes",
    );
    checkStmt.get();
    this.ready = true;
  }

  async list(repoId: string): Promise<SteerListResult> {
    this.assertReady();
    using stmt = this.db.raw.prepare<SteerRow, [string]>(
      "SELECT repo_id, id, seq, text, status, created_at, created_ms, last_shown_at, shown_count, last_shown_via, acked_at FROM steer_notes WHERE repo_id = ? ORDER BY seq ASC",
    );
    const notes = stmt.all(repoId).map(rowToNote);
    let pendingCount = 0;
    let shownCount = 0;
    let ackedCount = 0;
    for (const n of notes) {
      if (n.status === "pending") pendingCount++;
      else if (n.status === "shown") shownCount++;
      else ackedCount++;
    }
    return {
      notes,
      pendingCount,
      shownCount,
      ackedCount,
      unackedCount: pendingCount + shownCount,
    };
  }

  async add(repoId: string, text: string): Promise<{ ok: boolean; note?: SteerNote; error?: string }> {
    this.assertReady();
    const clean = text.trim();
    if (!clean) return { ok: false, error: "Note text cannot be empty" };
    const maxChars = this.getMaxNoteChars();
    if (clean.length > maxChars) {
      return { ok: false, error: `Note text exceeds maximum length (${maxChars} characters)` };
    }

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const note: SteerNote = {
      id: Bun.randomUUIDv7(),
      repoId,
      text: clean,
      status: "pending",
      createdAt: now,
      shownCount: 0,
    };

    const result = await this.db.withBusyRetry(() =>
      this.db.immediate((): { ok: boolean; note?: SteerNote; error?: string } => {
        const maxUnacked = this.getMaxUnackedPerRepo();
        using unackedStmt = this.db.raw.prepare<{ cnt: number }, [string]>(
          "SELECT COUNT(*) AS cnt FROM steer_notes WHERE repo_id = ? AND status IN ('pending', 'shown')",
        );
        const unackedCount = unackedStmt.get(repoId)?.cnt ?? 0;
        if (unackedCount >= maxUnacked) {
          return {
            ok: false,
            error: `Maximum ${maxUnacked} unacknowledged notes reached for this repo`,
          };
        }

        // Prepend newest note at front (matching SteerStore `[note, ...existing]`):
        // assigning seq = MIN(seq) - 1 keeps ORDER BY seq ASC strictly newest-first.
        using minStmt = this.db.raw.prepare<{ min_seq: number | null }, [string]>(
          "SELECT MIN(seq) AS min_seq FROM steer_notes WHERE repo_id = ?",
        );
        const minSeq = minStmt.get(repoId)?.min_seq;
        const nextSeq = minSeq === null || minSeq === undefined ? 0 : minSeq - 1;

        using insertStmt = this.db.raw.prepare(
          "INSERT INTO steer_notes (repo_id, id, seq, text, status, created_at, created_ms, last_shown_at, shown_count, last_shown_via, acked_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, NULL, 0, NULL, NULL)",
        );
        insertStmt.run(repoId, note.id, nextSeq, note.text, note.createdAt, nowMs);

        this.pruneAckedOnlyInTx(repoId);
        return { ok: true, note };
      }),
    );

    if (result.ok) {
      this.emitChangedAfterCommit(repoId);
    }
    return result;
  }

  async markShown(repoId: string, via = "tool"): Promise<SteerMarkShownResult> {
    this.assertReady();
    const now = new Date().toISOString();

    const result = await this.db.withBusyRetry(() =>
      this.db.immediate((): SteerMarkShownResult => {
        using selectStmt = this.db.raw.prepare<SteerRow, [string]>(
          "SELECT repo_id, id, seq, text, status, created_at, created_ms, last_shown_at, shown_count, last_shown_via, acked_at FROM steer_notes WHERE repo_id = ? AND status IN ('pending', 'shown') ORDER BY seq ASC",
        );
        const unackedRows = selectStmt.all(repoId);
        if (unackedRows.length === 0) {
          return { notes: [], changed: false };
        }

        using updateStmt = this.db.raw.prepare(
          "UPDATE steer_notes SET status = 'shown', last_shown_at = ?, shown_count = shown_count + 1, last_shown_via = ? WHERE repo_id = ? AND id = ?",
        );
        const shownNewestFirst: SteerNote[] = [];
        for (const row of unackedRows) {
          updateStmt.run(now, via, repoId, row.id);
          shownNewestFirst.push({
            id: row.id,
            repoId: row.repo_id,
            text: row.text,
            status: "shown",
            createdAt: row.created_at,
            lastShownAt: now,
            shownCount: row.shown_count + 1,
            lastShownVia: via,
          });
        }

        this.pruneAckedOnlyInTx(repoId);
        // Return oldest-first so the agent reads instructions chronologically.
        return { notes: shownNewestFirst.reverse(), changed: true };
      }),
    );

    if (result.changed) {
      this.emitChangedAfterCommit(repoId);
    }
    return result;
  }

  async checkAndAcknowledge(
    repoId: string,
    rawAckIds: readonly string[] = [],
    via = "check_notes",
  ): Promise<SteerCheckAckResult> {
    this.assertReady();
    const requestedIds = Array.from(new Set(rawAckIds.map((id) => id.trim()).filter(Boolean)));
    const ackSet = new Set(requestedIds);
    const now = new Date().toISOString();

    const result = await this.db.withBusyRetry(() =>
      this.db.immediate((): SteerCheckAckResult => {
        using selectStmt = this.db.raw.prepare<SteerRow, [string]>(
          "SELECT repo_id, id, seq, text, status, created_at, created_ms, last_shown_at, shown_count, last_shown_via, acked_at FROM steer_notes WHERE repo_id = ? ORDER BY seq ASC",
        );
        const rows = selectStmt.all(repoId);

        const ackedIds: string[] = [];
        const alreadyAckedIds: string[] = [];
        const ignoredIds: string[] = [];
        const remainingNewestFirst: SteerNote[] = [];
        const matchedInRepo = new Set<string>();
        let changed = false;

        using ackStmt = this.db.raw.prepare(
          "UPDATE steer_notes SET status = 'acked', acked_at = ? WHERE repo_id = ? AND id = ?",
        );
        using showStmt = this.db.raw.prepare(
          "UPDATE steer_notes SET status = 'shown', last_shown_at = ?, shown_count = shown_count + 1, last_shown_via = ? WHERE repo_id = ? AND id = ?",
        );

        for (const row of rows) {
          if (ackSet.has(row.id)) {
            matchedInRepo.add(row.id);
            if (row.status === "shown") {
              changed = true;
              ackedIds.push(row.id);
              ackStmt.run(now, repoId, row.id);
              continue;
            }
            if (row.status === "acked") {
              alreadyAckedIds.push(row.id);
              continue;
            }
            // Pending (not yet shown) cannot be acknowledged before being shown.
            ignoredIds.push(row.id);
          }

          if (row.status === "acked") continue;

          // Remaining unacknowledged notes are returned to the agent and recorded as shown.
          changed = true;
          showStmt.run(now, via, repoId, row.id);
          remainingNewestFirst.push({
            id: row.id,
            repoId: row.repo_id,
            text: row.text,
            status: "shown",
            createdAt: row.created_at,
            lastShownAt: now,
            shownCount: row.shown_count + 1,
            lastShownVia: via,
          });
        }

        for (const id of requestedIds) {
          if (!matchedInRepo.has(id)) {
            ignoredIds.push(id);
          }
        }

        if (changed) {
          this.pruneAckedOnlyInTx(repoId);
        }

        // Return oldest-first so the agent reads instructions chronologically.
        return {
          ackedIds,
          alreadyAckedIds,
          ignoredIds,
          notes: remainingNewestFirst.reverse(),
          changed,
        };
      }),
    );

    if (result.changed) {
      this.emitChangedAfterCommit(repoId);
    }
    return result;
  }

  async remove(repoId: string, id: string): Promise<{ ok: boolean; error?: string }> {
    this.assertReady();
    const removed = await this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        using delStmt = this.db.raw.prepare("DELETE FROM steer_notes WHERE repo_id = ? AND id = ?");
        return delStmt.run(repoId, id).changes > 0;
      }),
    );
    if (removed) {
      this.emitChangedAfterCommit(repoId);
      return { ok: true };
    }
    return { ok: false, error: `Note not found: ${id}` };
  }

  async clear(repoId: string, scope: SteerClearScope = "all"): Promise<{ ok: boolean; removedCount: number }> {
    this.assertReady();
    const removedCount = await this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        if (scope === "all") {
          using delAll = this.db.raw.prepare("DELETE FROM steer_notes WHERE repo_id = ?");
          return delAll.run(repoId).changes;
        }
        using delScope = this.db.raw.prepare("DELETE FROM steer_notes WHERE repo_id = ? AND status = ?");
        return delScope.run(repoId, scope).changes;
      }),
    );
    if (removedCount > 0) {
      this.emitChangedAfterCommit(repoId);
    }
    return { ok: true, removedCount };
  }
}
