import type { AppLimits } from "../../types.ts";
import type { GoalItem, GoalStatus } from "../goals.ts";
import type { GmcpDatabase } from "../database.ts";

const DEFAULT_MAX_GOALS_PER_REPO = 500;

export class SqliteGoalsStore {
  private readonly db: GmcpDatabase;
  private readonly getLimits: (() => Pick<AppLimits, "maxGoalsPerRepo">) | undefined;

  constructor(db: GmcpDatabase, getLimits?: () => Pick<AppLimits, "maxGoalsPerRepo">) {
    this.db = db;
    this.getLimits = getLimits;
  }

  async load(): Promise<void> {
    // Schema and table readiness are guaranteed by GmcpDatabase.open().
  }

  async list(
    repoId: string,
    opts?: { status?: "all" | GoalStatus | undefined; limit?: number | undefined; cursor?: string | undefined },
  ): Promise<{ goals: GoalItem[]; total: number; truncated: boolean; nextCursor?: string }> {
    const status = opts?.status ?? "all";
    const offsetRaw = opts?.cursor ? Number.parseInt(opts.cursor, 10) : 0;
    const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0;
    const limit = Math.min(Math.max(1, opts?.limit ?? 50), 200);

    let total: number;
    let rows: Array<{ record_json: string }>;

    if (status === "all") {
      using countStmt = this.db.raw.prepare<{ cnt: number }, [string]>(
        "SELECT COUNT(*) AS cnt FROM goals WHERE repo_id = ?",
      );
      total = countStmt.get(repoId)?.cnt ?? 0;

      using pageStmt = this.db.raw.prepare<{ record_json: string }, [string, number, number]>(
        "SELECT record_json FROM goals WHERE repo_id = ? ORDER BY seq ASC LIMIT ? OFFSET ?",
      );
      rows = pageStmt.all(repoId, limit, offset);
    } else {
      using countStmt = this.db.raw.prepare<{ cnt: number }, [string, string]>(
        "SELECT COUNT(*) AS cnt FROM goals WHERE repo_id = ? AND status = ?",
      );
      total = countStmt.get(repoId, status)?.cnt ?? 0;

      using pageStmt = this.db.raw.prepare<{ record_json: string }, [string, string, number, number]>(
        "SELECT record_json FROM goals WHERE repo_id = ? AND status = ? ORDER BY seq ASC LIMIT ? OFFSET ?",
      );
      rows = pageStmt.all(repoId, status, limit, offset);
    }

    const goals = rows.map((r) => JSON.parse(r.record_json) as GoalItem);
    const truncated = offset + goals.length < total;
    return {
      goals,
      total,
      truncated,
      ...(truncated ? { nextCursor: String(offset + goals.length) } : {}),
    };
  }

  async add(repoId: string, params: { title: string; note?: string | undefined }): Promise<GoalItem> {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const item: GoalItem = {
      id: Bun.randomUUIDv7(),
      repoId,
      title: params.title.trim(),
      note: (params.note ?? "").trim(),
      status: "open",
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };

    await this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        // Prepend at front of repo list (matching GoalsStore list.unshift(item)):
        // assigning seq = MIN(seq) - 1 keeps ORDER BY seq ASC strictly newest-first.
        using minStmt = this.db.raw.prepare<{ min_seq: number | null }, [string]>(
          "SELECT MIN(seq) AS min_seq FROM goals WHERE repo_id = ?",
        );
        const minSeq = minStmt.get(repoId)?.min_seq;
        const nextSeq = minSeq === null || minSeq === undefined ? 0 : minSeq - 1;

        using insertStmt = this.db.raw.prepare(
          "INSERT INTO goals (repo_id, id, seq, status, updated_ms, record_json) VALUES (?, ?, ?, ?, ?, ?)",
        );
        insertStmt.run(repoId, item.id, nextSeq, item.status, nowMs, JSON.stringify(item));

        const maxGoalsPerRepo = Math.max(1, this.getLimits?.().maxGoalsPerRepo ?? DEFAULT_MAX_GOALS_PER_REPO);
        using countStmt = this.db.raw.prepare<{ cnt: number }, [string]>(
          "SELECT COUNT(*) AS cnt FROM goals WHERE repo_id = ?",
        );
        const count = countStmt.get(repoId)?.cnt ?? 0;
        if (count > maxGoalsPerRepo) {
          const excess = count - maxGoalsPerRepo;
          using pruneStmt = this.db.raw.prepare(
            "DELETE FROM goals WHERE repo_id = ? AND id IN (SELECT id FROM goals WHERE repo_id = ? ORDER BY seq DESC LIMIT ?)",
          );
          pruneStmt.run(repoId, repoId, excess);
        }
      }),
    );

    return item;
  }

  private updateInTx(
    repoId: string,
    params: {
      id: string;
      title?: string | undefined;
      note?: string | undefined;
      status?: GoalStatus | undefined;
      expectedRevision?: number | undefined;
    },
  ): { ok: boolean; goal?: GoalItem; error?: string } {
    using findStmt = this.db.raw.prepare<{ record_json: string }, [string, string]>(
      "SELECT record_json FROM goals WHERE repo_id = ? AND id = ?",
    );
    const row = findStmt.get(repoId, params.id);
    if (!row) {
      return { ok: false, error: `Goal not found: ${params.id}` };
    }
    const existing = JSON.parse(row.record_json) as GoalItem;
    if (params.expectedRevision !== undefined && existing.revision !== params.expectedRevision) {
      return {
        ok: false,
        error: `Revision mismatch (expected ${params.expectedRevision}, current ${existing.revision})`,
      };
    }

    const nextStatus = params.status ?? existing.status;
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const updated: GoalItem = {
      ...existing,
      title: params.title !== undefined ? params.title.trim() : existing.title,
      note: params.note !== undefined ? params.note.trim() : existing.note,
      status: nextStatus,
      revision: existing.revision + 1,
      updatedAt: now,
      ...(nextStatus === "completed" ? { completedAt: existing.completedAt ?? now } : {}),
    };
    if (nextStatus === "open") delete updated.completedAt;

    using updateStmt = this.db.raw.prepare(
      "UPDATE goals SET status = ?, updated_ms = ?, record_json = ? WHERE repo_id = ? AND id = ?",
    );
    updateStmt.run(updated.status, nowMs, JSON.stringify(updated), repoId, params.id);
    return { ok: true, goal: updated };
  }

  async update(
    repoId: string,
    params: {
      id: string;
      title?: string | undefined;
      note?: string | undefined;
      status?: GoalStatus | undefined;
      expectedRevision?: number | undefined;
    },
  ): Promise<{ ok: boolean; goal?: GoalItem; error?: string }> {
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => this.updateInTx(repoId, params)),
    );
  }

  async complete(
    repoId: string,
    params: { id?: string | undefined; title?: string | undefined },
  ): Promise<{ ok: boolean; goal?: GoalItem; error?: string }> {
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        let targetId = params.id?.trim();
        if (!targetId && params.title?.trim()) {
          using listStmt = this.db.raw.prepare<{ record_json: string }, [string]>(
            "SELECT record_json FROM goals WHERE repo_id = ? ORDER BY seq ASC",
          );
          const list = listStmt.all(repoId).map((r) => JSON.parse(r.record_json) as GoalItem);
          const q = params.title.trim().toLowerCase();
          const match =
            list.find((g) => g.title.toLowerCase() === q) ??
            list.find((g) => g.status === "open" && g.title.toLowerCase().includes(q)) ??
            list.find((g) => g.title.toLowerCase().includes(q));
          if (!match) {
            return { ok: false, error: `No goal matching title "${params.title}"` };
          }
          targetId = match.id;
        }
        if (!targetId) {
          return { ok: false, error: "Provide either `id` or `title`" };
        }
        return this.updateInTx(repoId, { id: targetId, status: "completed" });
      }),
    );
  }

  async remove(repoId: string, id: string): Promise<{ ok: boolean; error?: string }> {
    const removed = await this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        using delStmt = this.db.raw.prepare("DELETE FROM goals WHERE repo_id = ? AND id = ?");
        return delStmt.run(repoId, id).changes > 0;
      }),
    );
    return removed ? { ok: true } : { ok: false, error: `Goal not found: ${id}` };
  }
}
