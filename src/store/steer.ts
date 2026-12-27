import path from "node:path";
import { JsonStore } from "./json-store.ts";

export type SteerStatus = "queued" | "delivered";

export interface SteerNote {
  id: string;
  repoId: string;
  text: string;
  status: SteerStatus;
  createdAt: string;
  deliveredAt?: string;
  deliveredVia?: string;
}

interface SteerFile {
  schemaVersion: 1;
  repos: Record<string, SteerNote[]>;
}

const DEFAULT_STEER_FILE: SteerFile = {
  schemaVersion: 1,
  repos: {},
};

const MAX_NOTES_PER_REPO = 50;
const MAX_QUEUED_PER_REPO = 20;
const MAX_NOTE_CHARS = 2000;

export function formatSteerBlock(notes: SteerNote[]): string {
  if (notes.length === 0) return "";
  const lines = [
    "",
    `---`,
    `[MID-RUN USER NOTE${notes.length > 1 ? "S" : ""} — read and adjust course accordingly]`,
  ];
  for (const n of notes) {
    lines.push(`- (${n.createdAt}) ${n.text}`);
  }
  lines.push(`[/MID-RUN USER NOTE${notes.length > 1 ? "S" : ""}]`);
  return lines.join("\n");
}

function pruneRepoNotes(list: SteerNote[]): SteerNote[] {
  if (list.length <= MAX_NOTES_PER_REPO) return list;
  const queued: SteerNote[] = [];
  const delivered: SteerNote[] = [];
  for (const item of list) {
    if (item.status === "queued") queued.push(item);
    else delivered.push(item);
  }
  const keepDelivered = Math.max(0, MAX_NOTES_PER_REPO - queued.length);
  return [...queued, ...delivered.slice(0, keepDelivered)];
}

export class SteerStore {
  private readonly store: JsonStore<SteerFile>;

  constructor(dataDir: string) {
    this.store = new JsonStore<SteerFile>(path.join(dataDir, "steer.json"), DEFAULT_STEER_FILE);
  }

  async load(): Promise<void> {
    const loaded = await this.store.load();
    if (!loaded || loaded.schemaVersion !== 1 || typeof loaded.repos !== "object" || loaded.repos === null) {
      await this.store.replace(DEFAULT_STEER_FILE);
    }
  }

  async list(repoId: string): Promise<{ notes: SteerNote[]; queuedCount: number; deliveredCount: number }> {
    const data = await this.store.get();
    const notes = [...(data.repos[repoId] ?? [])];
    let queuedCount = 0;
    let deliveredCount = 0;
    for (const n of notes) {
      if (n.status === "queued") queuedCount++;
      else deliveredCount++;
    }
    return { notes, queuedCount, deliveredCount };
  }

  async add(repoId: string, text: string): Promise<{ ok: boolean; note?: SteerNote; error?: string }> {
    const clean = text.trim();
    if (!clean) return { ok: false, error: "Note text cannot be empty" };
    if (clean.length > MAX_NOTE_CHARS) {
      return { ok: false, error: `Note text exceeds maximum length (${MAX_NOTE_CHARS} characters)` };
    }
    const now = new Date().toISOString();
    const note: SteerNote = {
      id: Bun.randomUUIDv7(),
      repoId,
      text: clean,
      status: "queued",
      createdAt: now,
    };
    let result: { ok: boolean; note?: SteerNote; error?: string } = { ok: false, error: "Failed to queue note" };
    await this.store.update((cur) => {
      const existing = [...(cur.repos[repoId] ?? [])];
      const queuedCount = existing.filter((n) => n.status === "queued").length;
      if (queuedCount >= MAX_QUEUED_PER_REPO) {
        result = { ok: false, error: `Maximum ${MAX_QUEUED_PER_REPO} queued notes reached for this repo` };
        return cur;
      }
      const next = pruneRepoNotes([note, ...existing]);
      result = { ok: true, note };
      return {
        schemaVersion: 1,
        repos: { ...cur.repos, [repoId]: next },
      };
    });
    return result;
  }

  async drainUnread(repoId: string, via = "tool"): Promise<SteerNote[]> {
    const data = await this.store.get();
    const current = data.repos[repoId];
    if (!current || current.every((n) => n.status !== "queued")) {
      return [];
    }
    const drained: SteerNote[] = [];
    const now = new Date().toISOString();
    await this.store.update((cur) => {
      const list = cur.repos[repoId] ?? [];
      let changed = false;
      const updated = list.map((item) => {
        if (item.status !== "queued") return item;
        changed = true;
        const next: SteerNote = {
          ...item,
          status: "delivered",
          deliveredAt: now,
          deliveredVia: via,
        };
        drained.push(next);
        return next;
      });
      if (!changed) return cur;
      return {
        schemaVersion: 1,
        repos: { ...cur.repos, [repoId]: pruneRepoNotes(updated) },
      };
    });
    // Return oldest-first so the agent reads instructions chronologically.
    return drained.reverse();
  }

  async remove(repoId: string, id: string): Promise<{ ok: boolean; error?: string }> {
    let removed = false;
    await this.store.update((cur) => {
      const list = cur.repos[repoId] ?? [];
      const next = list.filter((n) => n.id !== id);
      if (next.length === list.length) return cur;
      removed = true;
      return {
        schemaVersion: 1,
        repos: { ...cur.repos, [repoId]: next },
      };
    });
    return removed ? { ok: true } : { ok: false, error: `Note not found: ${id}` };
  }

  async clear(repoId: string, scope: "all" | "queued" | "delivered" = "all"): Promise<{ ok: boolean; removedCount: number }> {
    let removedCount = 0;
    await this.store.update((cur) => {
      const list = cur.repos[repoId] ?? [];
      if (list.length === 0) return cur;
      const next =
        scope === "all"
          ? []
          : list.filter((n) => (scope === "queued" ? n.status !== "queued" : n.status !== "delivered"));
      removedCount = list.length - next.length;
      if (removedCount === 0) return cur;
      return {
        schemaVersion: 1,
        repos: { ...cur.repos, [repoId]: next },
      };
    });
    return { ok: true, removedCount };
  }
}
