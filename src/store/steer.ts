import path from "node:path";
import { JsonStore } from "./json-store.ts";

export type SteerStatus = "pending" | "shown" | "acked";

export interface SteerNote {
  id: string;
  repoId: string;
  text: string;
  status: SteerStatus;
  createdAt: string;
  lastShownAt?: string;
  shownCount: number;
  lastShownVia?: string;
  ackedAt?: string;
}

interface SteerFile {
  schemaVersion: 2;
  repos: Record<string, SteerNote[]>;
}

const DEFAULT_STEER_FILE: SteerFile = {
  schemaVersion: 2,
  repos: {},
};

const MAX_NOTES_PER_REPO = 50;
const MAX_UNACKED_PER_REPO = 20;
const MAX_NOTE_CHARS = 2000;

export type SteerClearScope = "all" | "pending" | "shown" | "acked";

export interface SteerListResult {
  notes: SteerNote[];
  pendingCount: number;
  shownCount: number;
  ackedCount: number;
  unackedCount: number;
}

export interface SteerMarkShownResult {
  notes: SteerNote[];
  changed: boolean;
}

export interface SteerCheckAckResult {
  ackedIds: string[];
  alreadyAckedIds: string[];
  ignoredIds: string[];
  notes: SteerNote[];
  changed: boolean;
}

export function formatSteerBlock(notes: SteerNote[]): string {
  if (notes.length === 0) return "";
  const ids = notes.map((n) => n.id);
  const lines = [
    "",
    `---`,
    `[MID-RUN USER NOTE${notes.length > 1 ? "S" : ""} — read and adjust course accordingly]`,
  ];
  for (const n of notes) {
    lines.push(`- [id=${n.id}] (${n.createdAt}) ${n.text}`);
  }
  lines.push(
    `To acknowledge after handling, call check_notes with ackIds: ${JSON.stringify(ids)}.`,
  );
  lines.push(`[/MID-RUN USER NOTE${notes.length > 1 ? "S" : ""}]`);
  return lines.join("\n");
}

function pruneRepoNotes(list: SteerNote[]): SteerNote[] {
  if (list.length <= MAX_NOTES_PER_REPO) return list;
  const unacked: SteerNote[] = [];
  const acked: SteerNote[] = [];
  for (const item of list) {
    if (item.status === "acked") acked.push(item);
    else unacked.push(item);
  }
  // Never automatically prune unacknowledged (pending/shown) notes.
  const keepAcked = Math.max(0, MAX_NOTES_PER_REPO - unacked.length);
  return [...unacked, ...acked.slice(0, keepAcked)];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && Number.isFinite(Date.parse(value));
}

function migrateV1Note(raw: unknown, expectedRepoId: string, index: number): SteerNote {
  const loc = `repos["${expectedRepoId}"][${index}]`;
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid steer store v1 record at ${loc}: expected an object`);
  }

  if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
    throw new Error(`Invalid steer store v1 record at ${loc}: missing or invalid "id"`);
  }
  const id = raw.id.trim();

  if (typeof raw.repoId !== "string" || raw.repoId.trim().length === 0) {
    throw new Error(`Invalid steer store v1 record "${id}" at ${loc}: missing or invalid "repoId"`);
  }
  if (raw.repoId !== expectedRepoId) {
    throw new Error(
      `Invalid steer store v1 record "${id}" at ${loc}: repoId "${raw.repoId}" does not match containing repository key "${expectedRepoId}"`,
    );
  }
  const repoId = raw.repoId;

  if (typeof raw.text !== "string" || raw.text.trim().length === 0) {
    throw new Error(`Invalid steer store v1 record "${id}" at ${loc}: missing or invalid "text"`);
  }
  const text = raw.text;

  if (!isValidTimestamp(raw.createdAt)) {
    throw new Error(`Invalid steer store v1 record "${id}" at ${loc}: missing or invalid "createdAt" timestamp`);
  }
  const createdAt = raw.createdAt;

  if (raw.status === "queued") {
    return {
      id,
      repoId,
      text,
      status: "pending",
      createdAt,
      shownCount: 0,
    };
  }

  if (raw.status === "delivered") {
    if (raw.deliveredAt !== undefined && !isValidTimestamp(raw.deliveredAt)) {
      throw new Error(`Invalid steer store v1 record "${id}" at ${loc}: invalid "deliveredAt" timestamp`);
    }
    if (raw.deliveredVia !== undefined && (typeof raw.deliveredVia !== "string" || raw.deliveredVia.trim().length === 0)) {
      throw new Error(`Invalid steer store v1 record "${id}" at ${loc}: invalid "deliveredVia"`);
    }
    const lastShownAt = raw.deliveredAt ?? createdAt;
    const lastShownVia = raw.deliveredVia;
    return {
      id,
      repoId,
      text,
      status: "shown",
      createdAt,
      lastShownAt,
      shownCount: 1,
      ...(lastShownVia ? { lastShownVia } : {}),
    };
  }

  throw new Error(
    `Invalid steer store v1 record "${id}" at ${loc}: unsupported legacy status "${String(raw.status)}" (expected "queued" or "delivered")`,
  );
}

function validateV2Note(raw: unknown, expectedRepoId: string, index: number): void {
  const loc = `repos["${expectedRepoId}"][${index}]`;
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid steer store v2 record at ${loc}: expected an object`);
  }
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
    throw new Error(`Invalid steer store v2 record at ${loc}: missing or invalid "id"`);
  }
  const id = raw.id.trim();
  if (typeof raw.repoId !== "string" || raw.repoId !== expectedRepoId) {
    throw new Error(
      `Invalid steer store v2 record "${id}" at ${loc}: repoId "${String(raw.repoId)}" does not match containing repository key "${expectedRepoId}"`,
    );
  }
  if (typeof raw.text !== "string" || raw.text.trim().length === 0) {
    throw new Error(`Invalid steer store v2 record "${id}" at ${loc}: missing or invalid "text"`);
  }
  if (raw.status !== "pending" && raw.status !== "shown" && raw.status !== "acked") {
    throw new Error(
      `Invalid steer store v2 record "${id}" at ${loc}: invalid status "${String(raw.status)}"`,
    );
  }
  if (!isValidTimestamp(raw.createdAt)) {
    throw new Error(`Invalid steer store v2 record "${id}" at ${loc}: missing or invalid "createdAt" timestamp`);
  }
  if (typeof raw.shownCount !== "number" || !Number.isInteger(raw.shownCount) || raw.shownCount < 0) {
    throw new Error(`Invalid steer store v2 record "${id}" at ${loc}: invalid "shownCount"`);
  }
  if (raw.lastShownAt !== undefined && !isValidTimestamp(raw.lastShownAt)) {
    throw new Error(`Invalid steer store v2 record "${id}" at ${loc}: invalid "lastShownAt" timestamp`);
  }
  if (raw.lastShownVia !== undefined && (typeof raw.lastShownVia !== "string" || raw.lastShownVia.trim().length === 0)) {
    throw new Error(`Invalid steer store v2 record "${id}" at ${loc}: invalid "lastShownVia"`);
  }
  if (raw.ackedAt !== undefined && !isValidTimestamp(raw.ackedAt)) {
    throw new Error(`Invalid steer store v2 record "${id}" at ${loc}: invalid "ackedAt" timestamp`);
  }
}

export class SteerStore {
  private readonly store: JsonStore<SteerFile>;
  private ready = false;

  constructor(dataDir: string) {
    this.store = new JsonStore<SteerFile>(path.join(dataDir, "steer.json"), DEFAULT_STEER_FILE);
  }

  private assertReady(): void {
    if (!this.ready) {
      throw new Error("SteerStore is not loaded");
    }
  }

  async load(): Promise<void> {
    this.ready = false;
    const loaded = (await this.store.load()) as unknown;
    if (!isPlainObject(loaded)) {
      throw new Error("Invalid steer store format: expected JSON object");
    }

    if (loaded.schemaVersion === 2) {
      if (!isPlainObject(loaded.repos)) {
        throw new Error("Invalid steer store format (schemaVersion 2): repos must be an object");
      }
      for (const [repoId, entries] of Object.entries(loaded.repos)) {
        if (repoId.trim().length === 0) {
          throw new Error("Invalid steer store format (schemaVersion 2): repository key must be non-empty");
        }
        if (!Array.isArray(entries)) {
          throw new Error(`Invalid steer store format (schemaVersion 2): repos["${repoId}"] must be an array`);
        }
        const seenIds = new Set<string>();
        for (let i = 0; i < entries.length; i++) {
          validateV2Note(entries[i], repoId, i);
          const id = ((entries[i] as Record<string, unknown>).id as string).trim();
          if (seenIds.has(id)) {
            throw new Error(`Invalid steer store v2 record "${id}" at repos["${repoId}"][${i}]: duplicate note id`);
          }
          seenIds.add(id);
        }
      }
      this.ready = true;
      return;
    }

    if (loaded.schemaVersion === 1) {
      if (!isPlainObject(loaded.repos)) {
        throw new Error("Invalid steer store format (schemaVersion 1): repos must be an object");
      }
      const migratedRepos: Record<string, SteerNote[]> = {};
      for (const [repoId, entries] of Object.entries(loaded.repos)) {
        if (repoId.trim().length === 0) {
          throw new Error("Invalid steer store format (schemaVersion 1): repository key must be non-empty");
        }
        if (!Array.isArray(entries)) {
          throw new Error(`Invalid steer store format (schemaVersion 1): repos["${repoId}"] must be an array`);
        }
        const migratedList: SteerNote[] = [];
        const seenIds = new Set<string>();
        for (let i = 0; i < entries.length; i++) {
          const migrated = migrateV1Note(entries[i], repoId, i);
          if (seenIds.has(migrated.id)) {
            throw new Error(
              `Invalid steer store v1 record "${migrated.id}" at repos["${repoId}"][${i}]: duplicate note id`,
            );
          }
          seenIds.add(migrated.id);
          migratedList.push(migrated);
        }
        migratedRepos[repoId] = migratedList;
      }
      await this.store.replace({
        schemaVersion: 2,
        repos: migratedRepos,
      });
      this.ready = true;
      return;
    }

    // Never silently replace unsupported schema versions with an empty store.
    throw new Error(`Unsupported steer store schemaVersion: ${String(loaded.schemaVersion)}`);
  }

  async list(repoId: string): Promise<SteerListResult> {
    this.assertReady();
    const data = this.store.get();
    const notes = [...(data.repos[repoId] ?? [])];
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
    if (clean.length > MAX_NOTE_CHARS) {
      return { ok: false, error: `Note text exceeds maximum length (${MAX_NOTE_CHARS} characters)` };
    }
    const now = new Date().toISOString();
    const note: SteerNote = {
      id: Bun.randomUUIDv7(),
      repoId,
      text: clean,
      status: "pending",
      createdAt: now,
      shownCount: 0,
    };
    let result: { ok: boolean; note?: SteerNote; error?: string } = { ok: false, error: "Failed to queue note" };
    await this.store.update((cur) => {
      const existing = [...(cur.repos[repoId] ?? [])];
      const unackedCount = existing.filter((n) => n.status !== "acked").length;
      if (unackedCount >= MAX_UNACKED_PER_REPO) {
        result = {
          ok: false,
          error: `Maximum ${MAX_UNACKED_PER_REPO} unacknowledged notes reached for this repo`,
        };
        return cur;
      }
      const next = pruneRepoNotes([note, ...existing]);
      result = { ok: true, note };
      return {
        schemaVersion: 2,
        repos: { ...cur.repos, [repoId]: next },
      };
    });
    return result;
  }

  async markShown(repoId: string, via = "tool"): Promise<SteerMarkShownResult> {
    this.assertReady();
    // Always serialize through JsonStore.update() so concurrent add/markShown/ack
    // calls are strictly linearizable; returning `cur` unchanged skips disk I/O.
    const shown: SteerNote[] = [];
    let changed = false;
    const now = new Date().toISOString();
    await this.store.update((cur) => {
      const list = cur.repos[repoId] ?? [];
      const updated = list.map((item) => {
        if (item.status === "acked") return item;
        changed = true;
        const next: SteerNote = {
          ...item,
          status: "shown",
          lastShownAt: now,
          shownCount: (item.shownCount ?? 0) + 1,
          lastShownVia: via,
        };
        shown.push(next);
        return next;
      });
      if (!changed) return cur;
      return {
        schemaVersion: 2,
        repos: { ...cur.repos, [repoId]: pruneRepoNotes(updated) },
      };
    });
    // Return oldest-first so the agent reads instructions chronologically.
    return { notes: shown.reverse(), changed };
  }

  async checkAndAcknowledge(
    repoId: string,
    rawAckIds: readonly string[] = [],
    via = "check_notes",
  ): Promise<SteerCheckAckResult> {
    this.assertReady();
    const requestedIds = Array.from(new Set(rawAckIds.map((id) => id.trim()).filter(Boolean)));
    const ackSet = new Set(requestedIds);

    // Serialize through JsonStore.update() so concurrent add/markShown/ack calls
    // never lose updates; when !changed, returning `cur` triggers the exact-snapshot
    // no-op guard in JsonStore.update() with zero disk writes.
    const ackedIds: string[] = [];
    const alreadyAckedIds: string[] = [];
    const ignoredIds: string[] = [];
    const remaining: SteerNote[] = [];
    let changed = false;
    const now = new Date().toISOString();

    await this.store.update((cur) => {
      const list = cur.repos[repoId] ?? [];
      const matchedInRepo = new Set<string>();
      const updated = list.map((item) => {
        if (ackSet.has(item.id)) {
          matchedInRepo.add(item.id);
          if (item.status === "shown") {
            changed = true;
            ackedIds.push(item.id);
            return {
              ...item,
              status: "acked" as const,
              ackedAt: now,
            };
          }
          if (item.status === "acked") {
            alreadyAckedIds.push(item.id);
            return item;
          }
          // Pending (not yet shown) cannot be acknowledged before being shown.
          ignoredIds.push(item.id);
        }

        if (item.status === "acked") return item;

        // Remaining unacknowledged notes are returned to the agent and recorded as shown.
        changed = true;
        const shownItem: SteerNote = {
          ...item,
          status: "shown",
          lastShownAt: now,
          shownCount: (item.shownCount ?? 0) + 1,
          lastShownVia: via,
        };
        remaining.push(shownItem);
        return shownItem;
      });

      for (const id of requestedIds) {
        if (!matchedInRepo.has(id)) {
          ignoredIds.push(id);
        }
      }

      if (!changed) return cur;
      return {
        schemaVersion: 2,
        repos: { ...cur.repos, [repoId]: pruneRepoNotes(updated) },
      };
    });

    // Return oldest-first so the agent reads instructions chronologically.
    return {
      ackedIds,
      alreadyAckedIds,
      ignoredIds,
      notes: remaining.reverse(),
      changed,
    };
  }

  async remove(repoId: string, id: string): Promise<{ ok: boolean; error?: string }> {
    this.assertReady();
    let removed = false;
    await this.store.update((cur) => {
      const list = cur.repos[repoId] ?? [];
      const next = list.filter((n) => n.id !== id);
      if (next.length === list.length) return cur;
      removed = true;
      return {
        schemaVersion: 2,
        repos: { ...cur.repos, [repoId]: next },
      };
    });
    return removed ? { ok: true } : { ok: false, error: `Note not found: ${id}` };
  }

  async clear(repoId: string, scope: SteerClearScope = "all"): Promise<{ ok: boolean; removedCount: number }> {
    this.assertReady();
    const matchesScope = (n: SteerNote): boolean => scope === "all" || n.status === scope;
    let removedCount = 0;
    await this.store.update((cur) => {
      const list = cur.repos[repoId] ?? [];
      if (list.length === 0) return cur;
      const next = scope === "all" ? [] : list.filter((n) => !matchesScope(n));
      removedCount = list.length - next.length;
      if (removedCount === 0) return cur;
      return {
        schemaVersion: 2,
        repos: { ...cur.repos, [repoId]: next },
      };
    });
    return { ok: true, removedCount };
  }
}
