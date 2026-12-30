export { SqliteSteerStore as SteerStore, type SqliteSteerStoreOptions as SteerStoreOptions } from "./sqlite/steer.ts";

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
