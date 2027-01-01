import { z } from "zod";
import {
  buildCompactExcerpt,
  MEMORY_CONTEXT_MAX_LIMIT,
} from "../../mcp/tools/memory/format.ts";
import { parseMemoryDateInput } from "../../mcp/tools/memory/schemas.ts";
import {
  HANDOFF_LAYER_ERROR,
  isValidKindForLayer,
  MEMORY_KINDS,
  MEMORY_LAYERS,
  MEMORY_MAX_CONTEXT_CHARS,
  MEMORY_STATUSES,
  MemoryError,
  memoryRememberFieldsSchema,
  memoryUpdateFieldsSchema,
  type MemoryKind,
  type MemoryLayer,
  type MemoryRecord,
  type MemoryStatus,
} from "../../store/memory.ts";

const dateInputSchema = z.union([z.string(), z.number()]);

export const adminMemoryCreateSchema = memoryRememberFieldsSchema
  .extend({
    eventAt: dateInputSchema.nullable().optional(),
    expiresAt: dateInputSchema.nullable().optional(),
    expectedGeneration: z.string().trim().min(1).optional(),
  })
  .strict()
  .refine(isValidKindForLayer, { message: HANDOFF_LAYER_ERROR });

export const adminMemoryUpdateSchema = memoryUpdateFieldsSchema
  .extend({
    eventAt: dateInputSchema.nullable().optional(),
    expiresAt: dateInputSchema.nullable().optional(),
    expectedGeneration: z.string().trim().min(1).optional(),
  })
  .strict();

export const adminMemoryForgetSchema = z
  .object({
    expectedGeneration: z.string().trim().min(1).optional(),
  })
  .strict();

export const adminMemoryPurgeSchema = z
  .object({
    mode: z.enum(["reset_scope", "forgotten_expired"]),
    confirm: z.literal("PURGE_MEMORY"),
    expectedGeneration: z.string().trim().min(1).optional(),
  })
  .strict();

export interface AdminMemorySummary {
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

export function toAdminMemorySummary(record: MemoryRecord): AdminMemorySummary {
  return {
    id: record.id,
    scopeKey: record.scopeKey,
    repoId: record.repoId,
    layer: record.layer,
    kind: record.kind,
    title: record.title,
    excerpt: buildCompactExcerpt(record.content, 280),
    tags: record.tags,
    entity: record.entity,
    sourceRef: record.sourceRef,
    importance: record.importance,
    confidence: record.confidence,
    createdMs: record.createdMs,
    updatedMs: record.updatedMs,
    eventMs: record.eventMs,
    expiresMs: record.expiresMs,
    status: record.status,
    supersedesId: record.supersedesId,
    byteSize: record.byteSize,
  };
}

export interface ParsedAdminMemoryQuery {
  view: "list" | "search" | "context" | "stats";
  query?: string;
  status?: MemoryStatus | "all";
  layer?: MemoryLayer;
  kind?: MemoryKind;
  entity?: string;
  tags?: string[];
  fromMs?: number;
  toMs?: number;
  includeExpired: boolean;
  expiredOnly: boolean;
  includeGlobal: boolean;
  includeStats: boolean;
  limit?: number;
  offset: number;
  maxChars?: number;
}

function parseBoolParam(raw: string | null, defaultValue = false): boolean {
  if (raw === null) return defaultValue;
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0" || v === "") return false;
  throw new MemoryError("MEMORY_VALIDATION", `Invalid boolean query parameter "${raw}".`);
}

function parseIntParam(raw: string | null, name: string, min: number, max: number): number | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new MemoryError("MEMORY_VALIDATION", `Query parameter "${name}" must be an integer between ${min} and ${max}.`);
  }
  return n;
}

export function parseAdminMemoryQuery(url: URL): ParsedAdminMemoryQuery {
  const sp = url.searchParams;
  const queryRaw = (sp.get("query") ?? sp.get("q") ?? "").trim();
  const viewRaw = sp.get("view")?.trim().toLowerCase();
  let view: "list" | "search" | "context" | "stats";
  if (!viewRaw) {
    view = queryRaw.length > 0 ? "search" : "list";
  } else if (viewRaw === "list" || viewRaw === "search" || viewRaw === "context" || viewRaw === "stats") {
    view = viewRaw;
  } else {
    throw new MemoryError("MEMORY_VALIDATION", 'Invalid view parameter (expected "list", "search", "context", or "stats").');
  }

  const statusRaw = sp.get("status")?.trim();
  let status: MemoryStatus | "all" | undefined;
  let expiredOnly = parseBoolParam(sp.get("expiredOnly"), false);
  if (statusRaw) {
    if (statusRaw === "expired") {
      status = "active";
      expiredOnly = true;
    } else if (statusRaw === "all" || (MEMORY_STATUSES as readonly string[]).includes(statusRaw)) {
      status = statusRaw as MemoryStatus | "all";
    } else {
      throw new MemoryError("MEMORY_VALIDATION", "Invalid status filter.");
    }
  }

  const layerRaw = sp.get("layer")?.trim();
  let layer: MemoryLayer | undefined;
  if (layerRaw) {
    if ((MEMORY_LAYERS as readonly string[]).includes(layerRaw)) {
      layer = layerRaw as MemoryLayer;
    } else {
      throw new MemoryError("MEMORY_VALIDATION", "Invalid layer filter.");
    }
  }

  const kindRaw = sp.get("kind")?.trim();
  let kind: MemoryKind | undefined;
  if (kindRaw) {
    if ((MEMORY_KINDS as readonly string[]).includes(kindRaw)) {
      kind = kindRaw as MemoryKind;
    } else {
      throw new MemoryError("MEMORY_VALIDATION", "Invalid kind filter.");
    }
  }

  const entity = sp.get("entity")?.trim() || undefined;
  const tagParams = sp.getAll("tag").concat(
    (sp.get("tags") ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean),
  );
  const tags = tagParams.length > 0 ? Array.from(new Set(tagParams)) : undefined;

  const fromRaw = sp.get("from")?.trim() || undefined;
  const toRaw = sp.get("to")?.trim() || undefined;
  const fromMs = parseMemoryDateInput(fromRaw, "from") as number | undefined;
  const toMs = parseMemoryDateInput(toRaw, "to") as number | undefined;
  if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
    throw new MemoryError("MEMORY_VALIDATION", "'from' cannot be later than 'to'.");
  }

  const maxLimit = view === "search" ? 20 : view === "context" ? MEMORY_CONTEXT_MAX_LIMIT : 25;
  const limit = parseIntParam(sp.get("limit"), "limit", 1, maxLimit);
  const offset = parseIntParam(sp.get("offset"), "offset", 0, 1_000_000) ?? 0;
  const maxChars = parseIntParam(sp.get("maxChars"), "maxChars", 500, MEMORY_MAX_CONTEXT_CHARS);

  return {
    view,
    ...(queryRaw ? { query: queryRaw } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(layer !== undefined ? { layer } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(entity !== undefined ? { entity } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(fromMs !== undefined ? { fromMs } : {}),
    ...(toMs !== undefined ? { toMs } : {}),
    includeExpired: parseBoolParam(sp.get("includeExpired"), false),
    expiredOnly,
    includeGlobal: parseBoolParam(sp.get("includeGlobal"), false),
    includeStats: parseBoolParam(sp.get("includeStats"), false),
    ...(limit !== undefined ? { limit } : {}),
    offset,
    ...(maxChars !== undefined ? { maxChars } : {}),
  };
}

export function resolveOptionalDateMs(
  explicitMs: number | null | undefined,
  dateInput: string | number | null | undefined,
  field: string,
  allowNull = false,
): number | null | undefined {
  if (dateInput !== undefined) {
    return parseMemoryDateInput(dateInput, field, allowNull);
  }
  return explicitMs;
}
