import { z } from "zod";

export const MEMORY_LAYERS = ["episodic", "semantic", "procedural", "resource"] as const;
export type MemoryLayer = (typeof MEMORY_LAYERS)[number];

export const MEMORY_KINDS = ["note", "handoff"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const MEMORY_STATUSES = ["active", "superseded", "forgotten"] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export const MEMORY_MAX_TITLE_CHARS = 160;
export const MEMORY_MAX_CONTENT_BYTES = 16_384; // 16 KiB UTF-8
export const MEMORY_MAX_TAGS = 12;
export const MEMORY_MAX_TAG_CHARS = 32;
export const MEMORY_MAX_ENTITY_CHARS = 80;
export const MEMORY_MAX_SOURCE_REF_CHARS = 240;
export const MEMORY_DEFAULT_CONTEXT_CHARS = 8_000;
export const MEMORY_MAX_CONTEXT_CHARS = 16_000;
export const MEMORY_MAX_CONTEXT_BYTES = 32_768; // 32 KiB UTF-8

export const memoryPolicyBaseSchema = z.object({
  enabled: z.boolean(),
  allowSharedGlobal: z.boolean(),
  maxActivePerScope: z.number().int().min(10).max(50_000),
  maxTotalVersions: z.number().int().min(50).max(200_000),
  maxTotalBytes: z.number().int().min(1_048_576).max(536_870_912),
  defaultMaxChars: z.number().int().min(1_000).max(MEMORY_MAX_CONTEXT_CHARS),
});

// Explicit no-default patch schema so Zod v4 never injects defaults for omitted keys.
export const memoryPolicyPatchSchema = memoryPolicyBaseSchema.partial().strict();

export const memoryPolicySchema = z.object({
  enabled: memoryPolicyBaseSchema.shape.enabled.default(true),
  allowSharedGlobal: memoryPolicyBaseSchema.shape.allowSharedGlobal.default(false),
  maxActivePerScope: memoryPolicyBaseSchema.shape.maxActivePerScope.default(2_000),
  maxTotalVersions: memoryPolicyBaseSchema.shape.maxTotalVersions.default(20_000),
  maxTotalBytes: memoryPolicyBaseSchema.shape.maxTotalBytes.default(67_108_864), // 64 MiB
  defaultMaxChars: memoryPolicyBaseSchema.shape.defaultMaxChars.default(MEMORY_DEFAULT_CONTEXT_CHARS),
});

export type MemoryPolicyConfig = z.infer<typeof memoryPolicySchema>;
export const DEFAULT_MEMORY_POLICY: MemoryPolicyConfig = memoryPolicySchema.parse({});

export type MemoryErrorCode =
  | "MEMORY_DISABLED"
  | "MEMORY_NOT_FOUND"
  | "MEMORY_CONFLICT"
  | "MEMORY_QUOTA"
  | "MEMORY_SECRET_DETECTED"
  | "MEMORY_SCOPE_REBIND"
  | "MEMORY_VALIDATION";

export class MemoryError extends Error {
  readonly code: MemoryErrorCode;
  readonly details?: Record<string, unknown> | undefined;

  constructor(code: MemoryErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "MemoryError";
    this.code = code;
    this.details = details;
  }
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
  entry: MemoryRecord;
  score: number;
  bm25Rank: number | null;
  snippet: string;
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

export interface MemoryContextPack {
  scopeKey: string;
  includeGlobal: boolean;
  items: MemoryContextItem[];
  truncated: boolean;
  charCount: number;
  byteCount: number;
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

export function repoScopeKey(repoId: string): `repo:${string}` {
  return `repo:${repoId}`;
}

export function normalizeMemoryText(raw: string): string {
  return raw.normalize("NFC").replace(/\r\n?/g, "\n").trim();
}

export function normalizeTags(rawTags?: readonly string[]): { tags: string[]; tagsJson: string; tagsText: string } {
  if (!rawTags || rawTags.length === 0) {
    return { tags: [], tagsJson: "[]", tagsText: "" };
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of rawTags) {
    const t = raw.normalize("NFC").trim();
    if (!t) continue;
    if (t.length > MEMORY_MAX_TAG_CHARS) {
      throw new MemoryError(
        "MEMORY_VALIDATION",
        `Tag exceeds max length of ${MEMORY_MAX_TAG_CHARS} characters.`,
      );
    }
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(t);
    if (normalized.length > MEMORY_MAX_TAGS) {
      throw new MemoryError("MEMORY_VALIDATION", `At most ${MEMORY_MAX_TAGS} distinct tags are allowed.`);
    }
  }
  return {
    tags: normalized,
    tagsJson: JSON.stringify(normalized),
    tagsText: normalized.join(" "),
  };
}

export function deriveTagsTextFromJson(tagsJson: string): string {
  const parsed = JSON.parse(tagsJson) as unknown;
  if (!Array.isArray(parsed)) return "";
  return parsed
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.normalize("NFC").trim())
    .filter(Boolean)
    .join(" ");
}

export function computeMemoryContentHash(input: {
  layer: MemoryLayer;
  kind: MemoryKind;
  title: string;
  content: string;
}): string {
  const canonical = JSON.stringify([input.layer, input.kind, input.title, input.content]);
  return new Bun.CryptoHasher("sha256").update(canonical).digest("hex");
}

export function computeMemoryByteSize(input: {
  title: string;
  content: string;
  tagsJson: string;
  entity: string | null;
  sourceRef: string | null;
}): number {
  return (
    Buffer.byteLength(input.title, "utf8") +
    Buffer.byteLength(input.content, "utf8") +
    Buffer.byteLength(input.tagsJson, "utf8") +
    (input.entity ? Buffer.byteLength(input.entity, "utf8") : 0) +
    (input.sourceRef ? Buffer.byteLength(input.sourceRef, "utf8") : 0)
  );
}

/**
 * Write-time secret guard patterns (strictly non-global so `.test()` never suffers
 * from stateful `/g` `lastIndex` bugs). Uses realistic credential length/format
 * thresholds so normal engineering prose ("Use Bearer auth", "at_startup",
 * "rt_wiki", "sec_header") is never falsely rejected.
 */
const WRITE_GUARD_SECRET_CHECKS: readonly { category: string; regex: RegExp }[] = [
  {
    category: "bearer_token",
    regex: /\bBearer\s+(?:eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|[A-Za-z0-9._\-~+/=]{16,})\b/i,
  },
  { category: "gmcp_admin_token", regex: /\bgmcp_admin_[A-Za-z0-9]{16,}\b/ },
  { category: "gmcp_auth_pin", regex: /\bgmcp-pin-[A-Za-z0-9]{12,}\b/ },
  { category: "gmcp_oauth_token", regex: /\b(?:at|rt|sec)_[A-Za-z0-9_-]{16,}\b/ },
  { category: "pem_private_key", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { category: "openai_api_key", regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { category: "github_token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { category: "aws_access_key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { category: "google_api_key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
];

export interface SecretDetectionHit {
  field: string;
  category: string;
}

/**
 * Deterministic write-time secret guard shared by MCP and admin create/update paths.
 * Returns only `{ field, category }` — never echoes matched secret text.
 */
export function detectSecretInMemoryCandidate(candidate: {
  title?: string | null;
  content?: string | null;
  tags?: readonly string[];
  entity?: string | null;
  sourceRef?: string | null;
}): SecretDetectionHit | null {
  const fields: Array<[string, string]> = [];
  if (candidate.title) fields.push(["title", candidate.title]);
  if (candidate.content) fields.push(["content", candidate.content]);
  if (candidate.entity) fields.push(["entity", candidate.entity]);
  if (candidate.sourceRef) fields.push(["sourceRef", candidate.sourceRef]);
  if (candidate.tags && candidate.tags.length > 0) {
    fields.push(["tags", candidate.tags.join(" ")]);
  }

  for (const [field, value] of fields) {
    for (const check of WRITE_GUARD_SECRET_CHECKS) {
      if (check.regex.test(value)) {
        return { field, category: check.category };
      }
    }
  }
  return null;
}

export const memoryRememberFieldsSchema = z.object({
  layer: z.enum(MEMORY_LAYERS),
  kind: z.enum(MEMORY_KINDS).default("note"),
  title: z.string().min(1),
  content: z.string().min(1),
  tags: z.array(z.string()).max(MEMORY_MAX_TAGS).optional(),
  entity: z.string().max(MEMORY_MAX_ENTITY_CHARS).nullable().optional(),
  sourceRef: z.string().max(MEMORY_MAX_SOURCE_REF_CHARS).nullable().optional(),
  importance: z.number().int().min(0).max(100).default(50),
  confidence: z.number().int().min(0).max(100).default(80),
  eventMs: z.number().int().nonnegative().nullable().optional(),
  expiresMs: z.number().int().nonnegative().nullable().optional(),
});

export const HANDOFF_LAYER_ERROR = 'kind "handoff" requires layer "episodic".';

export function isValidKindForLayer(v: { kind: MemoryKind; layer: MemoryLayer }): boolean {
  return v.kind !== "handoff" || v.layer === "episodic";
}

export const memoryRememberInputSchema = memoryRememberFieldsSchema
  .strict()
  .refine(isValidKindForLayer, {
    message: HANDOFF_LAYER_ERROR,
  });

export type MemoryRememberInput = z.input<typeof memoryRememberInputSchema>;

export const memoryUpdateFieldsSchema = z.object({
  layer: z.enum(MEMORY_LAYERS).optional(),
  kind: z.enum(MEMORY_KINDS).optional(),
  title: z.string().min(1).optional(),
  content: z.string().min(1).optional(),
  tags: z.array(z.string()).max(MEMORY_MAX_TAGS).optional(),
  entity: z.string().max(MEMORY_MAX_ENTITY_CHARS).nullable().optional(),
  sourceRef: z.string().max(MEMORY_MAX_SOURCE_REF_CHARS).nullable().optional(),
  importance: z.number().int().min(0).max(100).optional(),
  confidence: z.number().int().min(0).max(100).optional(),
  eventMs: z.number().int().nonnegative().nullable().optional(),
  expiresMs: z.number().int().nonnegative().nullable().optional(),
});

export const memoryUpdatePatchSchema = memoryUpdateFieldsSchema.strict();

export type MemoryUpdatePatch = z.input<typeof memoryUpdatePatchSchema>;
