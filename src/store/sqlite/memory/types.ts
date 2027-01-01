import {
  MemoryError,
  type MemoryKind,
  type MemoryLayer,
  type MemoryPolicyConfig,
  type MemoryRecord,
  type MemoryStatus,
} from "../../memory.ts";
import type { GmcpDatabase } from "../../database.ts";

export interface MemoryEntryRow {
  row_id: number;
  id: string;
  scope_key: string;
  repo_id: string | null;
  layer: MemoryLayer;
  kind: MemoryKind;
  title: string;
  content: string;
  tags_json: string;
  tags_text: string;
  entity: string | null;
  source_ref: string | null;
  importance: number;
  confidence: number;
  created_ms: number;
  updated_ms: number;
  event_ms: number | null;
  expires_ms: number | null;
  status: MemoryStatus;
  supersedes_id: string | null;
  content_hash: string;
  byte_size: number;
}

export interface MemoryFtsRow extends MemoryEntryRow {
  bm25_rank: number;
}

export type MemoryScopeTarget =
  | {
      scopeKey: "global";
      repoId: null;
      expectedGeneration?: undefined;
    }
  | {
      scopeKey: `repo:${string}`;
      repoId: string;
      /** Required captured repo incarnation generation; validated inside every scoped mutation/read. */
      expectedGeneration: string;
    };

export interface MemoryRememberResult {
  entry: MemoryRecord;
  deduplicated: boolean;
}

export interface MemoryUpdateResult {
  entry: MemoryRecord;
  unchanged: boolean;
  supersededId: string | null;
}

export interface MemoryForgetResult {
  entry: MemoryRecord;
  alreadyForgotten: boolean;
}

export interface MemoryInspectResult {
  entry: MemoryRecord;
  history: MemoryRecord[];
  historyTruncated: boolean;
}

export interface MemoryListOptions {
  status?: MemoryStatus | "all";
  layer?: MemoryLayer;
  kind?: MemoryKind;
  entity?: string;
  tags?: readonly string[];
  includeExpired?: boolean;
  expiredOnly?: boolean;
  limit?: number;
  offset?: number;
}

export interface MemorySearchOptions {
  query?: string | undefined;
  layer?: MemoryLayer | undefined;
  kind?: MemoryKind | undefined;
  entity?: string | undefined;
  tags?: readonly string[] | undefined;
  fromMs?: number | undefined;
  toMs?: number | undefined;
  includeGlobal?: boolean | undefined;
  limit?: number | undefined;
}

export interface MemoryContextOptions {
  query?: string;
  includeGlobal?: boolean;
  maxChars?: number;
  limit?: number;
}

export interface MemoryStoreContext {
  readonly db: GmcpDatabase;
  policy(): MemoryPolicyConfig;
  assertScopeValidInTx(target: MemoryScopeTarget): void;
}

export const MAX_CANDIDATES_PER_PASS = 100;
export const MAX_HISTORY_CHAIN = 50;

export function rowToRecord(row: MemoryEntryRow): MemoryRecord {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(row.tags_json) as unknown;
    if (Array.isArray(parsed)) {
      tags = parsed.filter((t): t is string => typeof t === "string");
    }
  } catch {
    tags = [];
  }
  return {
    id: row.id,
    scopeKey: row.scope_key,
    repoId: row.repo_id,
    layer: row.layer,
    kind: row.kind,
    title: row.title,
    content: row.content,
    tags,
    entity: row.entity,
    sourceRef: row.source_ref,
    importance: row.importance,
    confidence: row.confidence,
    createdMs: row.created_ms,
    updatedMs: row.updated_ms,
    eventMs: row.event_ms,
    expiresMs: row.expires_ms,
    status: row.status,
    supersedesId: row.supersedes_id,
    contentHash: row.content_hash,
    byteSize: row.byte_size,
  };
}

export function parseOrValidationError<T>(
  schema: {
    safeParse(
      input: unknown,
    ): { success: true; data: T } | { success: false; error: { issues: Array<{ path: readonly PropertyKey[]; message: string }> } };
  },
  raw: unknown,
): T {
  const res = schema.safeParse(raw);
  if (!res.success) {
    const detail = res.error.issues
      .map((issue) => (issue.path.length > 0 ? `${issue.path.map(String).join(".")}: ${issue.message}` : issue.message))
      .join("; ");
    throw new MemoryError("MEMORY_VALIDATION", detail || "Invalid memory input.");
  }
  return res.data;
}

export function appendSqlTagFilters(
  requiredTags: readonly string[] | undefined,
  where: string[],
  params: Array<string | number>,
  tablePrefix = "",
): void {
  if (!requiredTags || requiredTags.length === 0) return;
  const seen = new Set<string>();
  for (const raw of requiredTags) {
    const norm = raw.normalize("NFC").trim().toLowerCase();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    where.push(`EXISTS (SELECT 1 FROM json_each(${tablePrefix}tags_json) je WHERE lower(je.value) = ?)`);
    params.push(norm);
  }
}
