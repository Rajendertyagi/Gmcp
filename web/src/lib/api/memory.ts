import { api, ApiError } from "./client";
import type { MemoryPolicyConfig } from "./types";

export type { MemoryPolicyConfig };

export type MemoryLayer = "episodic" | "semantic" | "procedural" | "resource";
export type MemoryKind = "note" | "handoff";
export type MemoryStatus = "active" | "superseded" | "forgotten";

export interface MemorySummary {
  id: string;
  scopeKey: string;
  repoId: string | null;
  layer: MemoryLayer;
  kind: MemoryKind;
  title: string;
  excerpt: string;
  tags: string[];
  entity: string | null;
  sourceRef: string | null;
  importance: number;
  confidence: number;
  createdMs: number;
  updatedMs: number;
  eventMs: number | null;
  expiresMs: number | null;
  status: MemoryStatus;
  supersedesId: string | null;
  byteSize: number;
}

export interface MemoryRecord {
  id: string;
  scopeKey: string;
  repoId: string | null;
  layer: MemoryLayer;
  kind: MemoryKind;
  title: string;
  content: string;
  tags: string[];
  entity: string | null;
  sourceRef: string | null;
  importance: number;
  confidence: number;
  createdMs: number;
  updatedMs: number;
  eventMs: number | null;
  expiresMs: number | null;
  status: MemoryStatus;
  supersedesId: string | null;
  contentHash: string;
  byteSize: number;
}

export interface MemorySearchHit {
  id: string;
  scopeKey: string;
  repoId: string | null;
  layer: MemoryLayer;
  kind: MemoryKind;
  title: string;
  snippet: string;
  tags: string[];
  entity: string | null;
  sourceRef: string | null;
  importance: number;
  confidence: number;
  createdMs: number;
  updatedMs: number;
  eventMs: number | null;
  expiresMs: number | null;
  score: number;
  stale: boolean;
}

export interface MemoryContextItem {
  id: string;
  scopeKey: string;
  repoId: string | null;
  layer: MemoryLayer;
  kind: MemoryKind;
  title: string;
  snippet: string;
  tags: string[];
  entity: string | null;
  sourceRef: string | null;
  importance: number;
  confidence: number;
  createdMs: number;
  updatedMs: number;
  eventMs: number | null;
  expiresMs: number | null;
  section: "handoff" | "procedural" | "relevant" | "global";
  stale: boolean;
}

export interface MemoryStats {
  scopeKey: string | null;
  activeCount: number;
  expiredCount: number;
  supersededCount: number;
  forgottenCount: number;
  totalVersions: number;
  totalBytes: number;
  systemTotalVersions: number;
  systemTotalBytes: number;
}

export interface MemoryScopeMeta {
  ok: true;
  scopeKey: string;
  repoId: string | null;
  memoryGeneration?: string;
}

export interface MemoryListResponse extends MemoryScopeMeta {
  view: "list";
  items: MemorySummary[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  stats?: MemoryStats;
  policy?: MemoryPolicyConfig;
}

export interface MemorySearchResponse extends MemoryScopeMeta {
  view: "search";
  count: number;
  hits: MemorySearchHit[];
  stats?: MemoryStats;
  policy?: MemoryPolicyConfig;
}

export interface MemoryInspectResponse extends MemoryScopeMeta {
  entry: MemoryRecord;
  history: MemoryRecord[];
  historyTruncated: boolean;
}

export interface MemoryContextResponse extends MemoryScopeMeta {
  includeGlobal: boolean;
  items: MemoryContextItem[];
  truncated: boolean;
  charCount: number;
  byteCount: number;
  mcpPayload?: string;
}

export interface MemoryStatsResponse extends MemoryScopeMeta {
  stats: MemoryStats;
  policy?: MemoryPolicyConfig;
}

export interface MemoryCreateResponse extends MemoryScopeMeta {
  entry: MemoryRecord;
  deduplicated: boolean;
}

export interface MemoryUpdateResponse extends MemoryScopeMeta {
  entry: MemoryRecord;
  unchanged: boolean;
  supersededId: string | null;
}

export interface MemoryForgetResponse extends MemoryScopeMeta {
  entry: MemoryRecord;
  alreadyForgotten: boolean;
}

export interface MemoryPurgeResponse extends MemoryScopeMeta {
  mode: "reset_scope" | "forgotten_expired";
  deletedCount: number;
}

export interface MemoryListParams {
  status?: MemoryStatus | "expired" | "all";
  layer?: MemoryLayer;
  kind?: MemoryKind;
  entity?: string;
  tags?: string[];
  includeExpired?: boolean;
  expiredOnly?: boolean;
  includeStats?: boolean;
  limit?: number;
  offset?: number;
}

export interface MemorySearchParams {
  query: string;
  layer?: MemoryLayer;
  kind?: MemoryKind;
  entity?: string;
  tags?: string[];
  includeGlobal?: boolean;
  includeStats?: boolean;
  limit?: number;
}

export interface MemoryContextParams {
  query?: string;
  includeGlobal?: boolean;
  maxChars?: number;
  limit?: number;
}

export interface MemoryCreatePayload {
  layer: MemoryLayer;
  kind?: MemoryKind;
  title: string;
  content: string;
  tags?: string[];
  entity?: string;
  sourceRef?: string;
  importance?: number;
  confidence?: number;
  eventAt?: string | number | null;
  expiresAt?: string | number | null;
  expectedGeneration?: string;
}

export interface MemoryUpdatePayload {
  layer?: MemoryLayer;
  kind?: MemoryKind;
  title?: string;
  content?: string;
  tags?: string[];
  entity?: string | null;
  sourceRef?: string | null;
  importance?: number;
  confidence?: number;
  eventAt?: string | number | null;
  expiresAt?: string | number | null;
  expectedGeneration?: string;
}

export interface MemoryPurgePayload {
  mode: "reset_scope" | "forgotten_expired";
  confirm: "PURGE_MEMORY";
  expectedGeneration?: string;
}

export type MemoryScope = { kind: "repo"; repoId: string } | { kind: "global" };

function scopeBasePath(scope: MemoryScope): string {
  return scope.kind === "repo"
    ? `/api/admin/repos/${encodeURIComponent(scope.repoId)}/memory`
    : "/api/admin/memory";
}

function appendQuery(base: string, qs: URLSearchParams): string {
  const s = qs.toString();
  return s ? `${base}?${s}` : base;
}

export function fetchMemoryList(
  scope: MemoryScope,
  params: MemoryListParams = {},
  signal?: AbortSignal,
): Promise<MemoryListResponse> {
  const qs = new URLSearchParams({ view: "list" });
  if (params.status) qs.set("status", params.status);
  if (params.layer) qs.set("layer", params.layer);
  if (params.kind) qs.set("kind", params.kind);
  if (params.entity?.trim()) qs.set("entity", params.entity.trim());
  if (params.tags && params.tags.length > 0) qs.set("tags", params.tags.join(","));
  if (params.includeExpired) qs.set("includeExpired", "true");
  if (params.expiredOnly) qs.set("expiredOnly", "true");
  if (params.includeStats) qs.set("includeStats", "true");
  if (params.limit !== undefined) qs.set("limit", String(params.limit));
  if (params.offset !== undefined && params.offset > 0) qs.set("offset", String(params.offset));
  return api<MemoryListResponse>(appendQuery(scopeBasePath(scope), qs), { signal });
}

export function fetchMemorySearch(
  scope: MemoryScope,
  params: MemorySearchParams,
  signal?: AbortSignal,
): Promise<MemorySearchResponse> {
  const qs = new URLSearchParams({ view: "search", query: params.query });
  if (params.layer) qs.set("layer", params.layer);
  if (params.kind) qs.set("kind", params.kind);
  if (params.entity?.trim()) qs.set("entity", params.entity.trim());
  if (params.tags && params.tags.length > 0) qs.set("tags", params.tags.join(","));
  if (params.includeGlobal && scope.kind === "repo") qs.set("includeGlobal", "true");
  if (params.includeStats) qs.set("includeStats", "true");
  if (params.limit !== undefined) qs.set("limit", String(params.limit));
  return api<MemorySearchResponse>(appendQuery(scopeBasePath(scope), qs), { signal });
}

export function fetchMemoryInspect(
  scope: MemoryScope,
  id: string,
  opts: { includeHistory?: boolean; historyLimit?: number } = {},
  signal?: AbortSignal,
): Promise<MemoryInspectResponse> {
  const qs = new URLSearchParams();
  if (opts.includeHistory === false) qs.set("includeHistory", "false");
  if (opts.historyLimit !== undefined) qs.set("historyLimit", String(opts.historyLimit));
  return api<MemoryInspectResponse>(
    appendQuery(`${scopeBasePath(scope)}/${encodeURIComponent(id)}`, qs),
    { signal },
  );
}

export function fetchMemoryContext(
  scope: MemoryScope,
  params: MemoryContextParams = {},
  signal?: AbortSignal,
): Promise<MemoryContextResponse> {
  const qs = new URLSearchParams({ view: "context" });
  if (params.query?.trim()) qs.set("query", params.query.trim());
  if (params.includeGlobal && scope.kind === "repo") qs.set("includeGlobal", "true");
  if (params.maxChars !== undefined) qs.set("maxChars", String(params.maxChars));
  if (params.limit !== undefined) qs.set("limit", String(params.limit));
  return api<MemoryContextResponse>(appendQuery(scopeBasePath(scope), qs), { signal });
}

export function fetchMemoryStats(scope: MemoryScope, signal?: AbortSignal): Promise<MemoryStatsResponse> {
  return api<MemoryStatsResponse>(`${scopeBasePath(scope)}?view=stats`, { signal });
}

export function createMemoryEntry(
  scope: MemoryScope,
  payload: MemoryCreatePayload,
): Promise<MemoryCreateResponse> {
  return api<MemoryCreateResponse>(scopeBasePath(scope), {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function updateMemoryEntry(
  scope: MemoryScope,
  id: string,
  payload: MemoryUpdatePayload,
): Promise<MemoryUpdateResponse> {
  return api<MemoryUpdateResponse>(`${scopeBasePath(scope)}/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function forgetMemoryEntry(
  scope: MemoryScope,
  id: string,
  expectedGeneration?: string,
): Promise<MemoryForgetResponse> {
  const body = expectedGeneration ? { expectedGeneration } : {};
  return api<MemoryForgetResponse>(`${scopeBasePath(scope)}/${encodeURIComponent(id)}`, {
    method: "DELETE",
    body: JSON.stringify(body),
  });
}

export function purgeMemoryScope(
  scope: MemoryScope,
  payload: MemoryPurgePayload,
): Promise<MemoryPurgeResponse> {
  return api<MemoryPurgeResponse>(`${scopeBasePath(scope)}/purge`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

export function isMemoryConflictError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && err.code === "MEMORY_CONFLICT";
}

export function isMemoryScopeRebindError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && err.code === "MEMORY_SCOPE_REBIND";
}

export function isMemoryMaintenanceError(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    err.status === 503 &&
    (err.code === "MAINTENANCE_ACTIVE" || err.code === "MEMORY_UNAVAILABLE")
  );
}

export function formatMemoryApiError(err: unknown, fallback = "Memory request failed."): string {
  if (err instanceof ApiError) {
    if (err.status === 413 || err.code === "BODY_TOO_LARGE") {
      return "Request is too large. Shorten the memory text and try again.";
    }
    if (err.status === 503) {
      if (err.code === "MAINTENANCE_ACTIVE") {
        return "Storage maintenance is active. Retry in about 5 seconds.";
      }
      if (err.code === "MEMORY_UNAVAILABLE") {
        return "Memory store is temporarily unavailable. Retry in about 5 seconds.";
      }
    }
    if (err.status === 400 && err.code === "MEMORY_SECRET_DETECTED") {
      return "Blocked: looks like a password, token, or secret key. Remove credentials before saving.";
    }
    if (err.status === 409) {
      if (err.code === "MEMORY_CONFLICT") {
        return "This memory was updated elsewhere. Reload before saving your changes.";
      }
      if (err.code === "MEMORY_SCOPE_REBIND") {
        return "Repository memory was reset or rebound. Reload to see the latest state.";
      }
      if (err.code === "MEMORY_QUOTA") {
        return err.message || "Memory quota reached. Clean up old memories or adjust limits in Settings.";
      }
    }
    if (err.status === 404) {
      return err.message || "Memory entry or repository not found.";
    }
    return err.message || fallback;
  }
  return err instanceof Error ? err.message : fallback;
}
