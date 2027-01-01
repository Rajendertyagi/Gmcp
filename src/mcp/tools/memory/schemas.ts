import { z } from "zod";
import {
  HANDOFF_LAYER_ERROR,
  isValidKindForLayer,
  MEMORY_KINDS,
  MEMORY_LAYERS,
  MEMORY_MAX_CONTENT_BYTES,
  MEMORY_MAX_CONTEXT_CHARS,
  MEMORY_MAX_ENTITY_CHARS,
  MEMORY_MAX_TAGS,
  MEMORY_MAX_TAG_CHARS,
  MEMORY_MAX_TITLE_CHARS,
  MemoryError,
  memoryRememberFieldsSchema,
  memoryUpdateFieldsSchema,
} from "../../../store/memory.ts";
import { MAX_QUERY_CHARS } from "../../../store/memory-ranking.ts";

const MAX_EPOCH_MS = 8_640_000_000_000_000;
const isoDateOrDateTimeSchema = z.union([z.iso.datetime({ offset: true }), z.iso.date()]);
const epochMsSchema = z.number().int().min(0).max(MAX_EPOCH_MS);

// Keep outer MCP date schema permissive so validateMemoryAccess() runs before date parsing (P1 #2).
const DATE_FORMAT_HINT = "YYYY-MM-DD, YYYY-MM-DDTHH:mm:ssZ/+HH:MM, or non-negative epoch ms";
const dateInputSchema = z.union([z.string(), z.number()]);
const nullableDateInputSchema = z.union([z.string(), z.number(), z.null()]);

export const memoryContextSchema = z.object({
  query: z.string().max(MAX_QUERY_CHARS).optional().describe("Optional focus query to prioritize relevant memories"),
  includeGlobal: z.boolean().default(false).describe("Include admin-managed shared global memories when server policy allows"),
  maxChars: z.number().int().min(500).max(MEMORY_MAX_CONTEXT_CHARS).optional().describe("Maximum serialized character budget (500..16000)"),
  limit: z.number().int().min(1).max(24).default(16).describe("Maximum items in the returned context pack (1..24)"),
});

export const memorySearchSchema = z.object({
  query: z.string().max(MAX_QUERY_CHARS).optional().describe("Optional lexical search query"),
  layer: z.enum(MEMORY_LAYERS).optional().describe("Filter by memory layer"),
  kind: z.enum(MEMORY_KINDS).optional().describe("Filter by memory kind (note or handoff)"),
  entity: z.string().max(MEMORY_MAX_ENTITY_CHARS).optional().describe("Filter by exact entity name (case-insensitive)"),
  tags: z.array(z.string().max(MEMORY_MAX_TAG_CHARS)).max(MEMORY_MAX_TAGS).optional().describe("Filter by required tags (all must match)"),
  from: dateInputSchema.optional().describe(`Lower time bound (${DATE_FORMAT_HINT})`),
  to: dateInputSchema.optional().describe(`Upper time bound (${DATE_FORMAT_HINT})`),
  includeGlobal: z.boolean().default(false).describe("Include admin-managed shared global memories when server policy allows"),
  limit: z.number().int().min(1).max(20).default(8).describe("Maximum search hits to return (1..20)"),
});

export const memoryInspectSchema = z.object({
  id: z.string().trim().min(1).max(64).describe("Memory entry ID"),
  includeHistory: z.boolean().default(false).describe("Include bounded superseded version history (also allows inspecting inactive records)"),
  historyLimit: z.number().int().min(1).max(20).default(10).describe("Maximum historical versions to include when includeHistory=true (1..20)"),
  includeGlobal: z.boolean().default(false).describe("Allow inspecting a shared global memory ID when server policy allows"),
});

export const memoryRememberSchema = memoryRememberFieldsSchema
  .omit({ eventMs: true, expiresMs: true })
  .extend({
    title: z.string().min(1).max(MEMORY_MAX_TITLE_CHARS * 2).describe("Concise memory title (1..160 chars after trim)"),
    content: z.string().min(1).max(MEMORY_MAX_CONTENT_BYTES).describe("Memory content (1..16384 UTF-8 bytes after trim; never store secrets)"),
    tags: z.array(z.string().max(MEMORY_MAX_TAG_CHARS)).max(MEMORY_MAX_TAGS).optional().describe("Optional tags (up to 12)"),
    eventAt: dateInputSchema.optional().describe(`Optional event timestamp (${DATE_FORMAT_HINT})`),
    expiresAt: dateInputSchema.optional().describe(`Optional expiry timestamp (${DATE_FORMAT_HINT})`),
  })
  .refine(isValidKindForLayer, {
    message: HANDOFF_LAYER_ERROR,
  });

export const memoryUpdateSchema = memoryUpdateFieldsSchema
  .omit({ eventMs: true, expiresMs: true })
  .extend({
    id: z.string().trim().min(1).max(64).describe("Expected current active memory ID (optimistic concurrency guard)"),
    title: z.string().min(1).max(MEMORY_MAX_TITLE_CHARS * 2).optional().describe("Updated title"),
    content: z.string().min(1).max(MEMORY_MAX_CONTENT_BYTES).optional().describe("Updated content (never store secrets)"),
    tags: z.array(z.string().max(MEMORY_MAX_TAG_CHARS)).max(MEMORY_MAX_TAGS).optional().describe("Replacement tag list"),
    eventAt: nullableDateInputSchema.optional().describe(`Updated event timestamp (${DATE_FORMAT_HINT}, or null to clear)`),
    expiresAt: nullableDateInputSchema.optional().describe(`Updated expiry timestamp (${DATE_FORMAT_HINT}, or null to clear)`),
  });

export const memoryForgetSchema = z.object({
  id: z.string().trim().min(1).max(64).describe("Expected current active memory ID to soft-forget"),
});

/**
 * Strictly parses an ISO-8601 date/datetime string (using Zod v4's built-in ISO
 * validators, rejecting calendar rollovers like 2026-02-30) or finite non-negative epoch ms.
 */
export function parseMemoryDateInput(
  raw: string | number | null | undefined,
  fieldName: string,
  allowNull = false,
): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) {
    if (allowNull) return null;
    throw new MemoryError("MEMORY_VALIDATION", `${fieldName} cannot be null.`);
  }
  if (typeof raw === "number") {
    if (!epochMsSchema.safeParse(raw).success) {
      throw new MemoryError(
        "MEMORY_VALIDATION",
        `${fieldName} must be a valid non-negative integer epoch timestamp in milliseconds.`,
      );
    }
    return raw;
  }
  const trimmed = raw.trim();
  if (!isoDateOrDateTimeSchema.safeParse(trimmed).success) {
    throw new MemoryError(
      "MEMORY_VALIDATION",
      `${fieldName} must be a valid ISO-8601 date/datetime (YYYY-MM-DD or YYYY-MM-DDTHH:mm:ssZ) or epoch ms.`,
    );
  }
  const parsedMs = Date.parse(trimmed.includes("T") ? trimmed : `${trimmed}T00:00:00.000Z`);
  if (!Number.isFinite(parsedMs) || parsedMs < 0) {
    throw new MemoryError("MEMORY_VALIDATION", `${fieldName} could not be parsed as a valid timestamp.`);
  }
  return Math.trunc(parsedMs);
}
