import path from "node:path";
import { JsonStore } from "./json-store.ts";

export type GoalStatus = "open" | "completed";

export interface GoalItem {
  id: string;
  repoId: string;
  title: string;
  note: string;
  status: GoalStatus;
  revision: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

interface GoalsFile {
  schemaVersion: 1;
  repos: Record<string, GoalItem[]>;
}

const DEFAULT_GOALS_FILE: GoalsFile = {
  schemaVersion: 1,
  repos: {},
};

const MAX_GOALS_PER_REPO = 500;

export class GoalsStore {
  private readonly store: JsonStore<GoalsFile>;

  constructor(dataDir: string) {
    this.store = new JsonStore<GoalsFile>(path.join(dataDir, "goals.json"), DEFAULT_GOALS_FILE);
  }

  async load(): Promise<void> {
    const loaded = await this.store.load();
    if (!loaded || loaded.schemaVersion !== 1 || typeof loaded.repos !== "object" || loaded.repos === null) {
      await this.store.replace(DEFAULT_GOALS_FILE);
    }
  }

  async list(
    repoId: string,
    opts?: { status?: "all" | GoalStatus | undefined; limit?: number | undefined; cursor?: string | undefined },
  ): Promise<{ goals: GoalItem[]; total: number; truncated: boolean; nextCursor?: string }> {
    const data = await this.store.get();
    const all = data.repos[repoId] ?? [];
    const status = opts?.status ?? "all";
    const filtered = status === "all" ? all : all.filter((g) => g.status === status);
    const offsetRaw = opts?.cursor ? Number.parseInt(opts.cursor, 10) : 0;
    const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0;
    const limit = Math.min(Math.max(1, opts?.limit ?? 50), 200);
    const page = filtered.slice(offset, offset + limit);
    const truncated = offset + page.length < filtered.length;
    return {
      goals: page,
      total: filtered.length,
      truncated,
      ...(truncated ? { nextCursor: String(offset + page.length) } : {}),
    };
  }

  async add(repoId: string, params: { title: string; note?: string | undefined }): Promise<GoalItem> {
    const now = new Date().toISOString();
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
    await this.store.update((cur) => {
      const list = [...(cur.repos[repoId] ?? [])];
      list.unshift(item);
      if (list.length > MAX_GOALS_PER_REPO) list.length = MAX_GOALS_PER_REPO;
      return {
        schemaVersion: 1,
        repos: { ...cur.repos, [repoId]: list },
      };
    });
    return item;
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
    let result: { ok: boolean; goal?: GoalItem; error?: string } = { ok: false, error: "Goal not found" };
    await this.store.update((cur) => {
      const list = [...(cur.repos[repoId] ?? [])];
      const idx = list.findIndex((g) => g.id === params.id);
      if (idx === -1) {
        result = { ok: false, error: `Goal not found: ${params.id}` };
        return cur;
      }
      const existing = list[idx]!;
      if (params.expectedRevision !== undefined && existing.revision !== params.expectedRevision) {
        result = {
          ok: false,
          error: `Revision mismatch (expected ${params.expectedRevision}, current ${existing.revision})`,
        };
        return cur;
      }
      const nextStatus = params.status ?? existing.status;
      const now = new Date().toISOString();
      const updated: GoalItem = {
        ...existing,
        title: params.title !== undefined ? params.title.trim() : existing.title,
        note: params.note !== undefined ? params.note.trim() : existing.note,
        status: nextStatus,
        revision: existing.revision + 1,
        updatedAt: now,
        ...(nextStatus === "completed"
          ? { completedAt: existing.completedAt ?? now }
          : {}),
      };
      if (nextStatus === "open") delete updated.completedAt;
      list[idx] = updated;
      result = { ok: true, goal: updated };
      return {
        schemaVersion: 1,
        repos: { ...cur.repos, [repoId]: list },
      };
    });
    return result;
  }

  async complete(
    repoId: string,
    params: { id?: string | undefined; title?: string | undefined },
  ): Promise<{ ok: boolean; goal?: GoalItem; error?: string }> {
    const data = await this.store.get();
    const list = data.repos[repoId] ?? [];
    let targetId = params.id?.trim();
    if (!targetId && params.title?.trim()) {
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
    return this.update(repoId, { id: targetId, status: "completed" });
  }

  async remove(repoId: string, id: string): Promise<{ ok: boolean; error?: string }> {
    let removed = false;
    await this.store.update((cur) => {
      const list = cur.repos[repoId] ?? [];
      const next = list.filter((g) => g.id !== id);
      if (next.length === list.length) return cur;
      removed = true;
      return {
        schemaVersion: 1,
        repos: { ...cur.repos, [repoId]: next },
      };
    });
    return removed ? { ok: true } : { ok: false, error: `Goal not found: ${id}` };
  }
}
