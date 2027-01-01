import {
  MEMORY_DEFAULT_CONTEXT_CHARS,
  MEMORY_MAX_CONTEXT_BYTES,
  MEMORY_MAX_CONTEXT_CHARS,
  type MemoryContextPack,
  type MemoryLayer,
  type MemoryRecord,
  type MemorySearchHit,
} from "./memory.ts";

/**
 * Pure lexical query sanitization, BM25 normalization, temporal decay, and
 * bounded context packing adapted from Mnemon (MIT, 4e1a320).
 */

export const MAX_QUERY_CHARS = 512;
export const MAX_QUERY_TOKENS = 32;

const MS_PER_DAY = 86_400_000;

/** Layer half-life in days (null = no decay). */
const LAYER_HALF_LIFE_DAYS: Record<MemoryLayer, number | null> = {
  episodic: 30,
  semantic: null,
  procedural: null,
  resource: 90,
};

/**
 * Extracts bounded, sanitized search tokens for FTS5 `unicode61 tokenchars '-_'`.
 * Preserves technical identifiers (`ERR_TIMEOUT`, `wp7-cdp-verify`, `user_version`)
 * while stripping FTS5 operator syntax characters so user input can never trigger
 * `no such column` or FTS5 syntax errors.
 */
export function extractSanitizedTokens(rawQuery: string): string[] {
  const bounded = rawQuery.normalize("NFC").slice(0, MAX_QUERY_CHARS).trim();
  if (!bounded) return [];

  // Keep Unicode letters, numbers, hyphens, and underscores (matching FTS5 tokenchars '-_');
  // drop empty or pure-punctuation tokens (e.g. "---", "_") without stripping leading
  // "--" / "__" from real technical identifiers like "--sqlite-smoke" or "__dirname".
  const rawTokens = bounded
    .split(/[^\p{L}\p{N}_-]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !/^[-_]+$/.test(t));

  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of rawTokens) {
    const key = tok.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tok);
    if (out.length >= MAX_QUERY_TOKENS) break;
  }
  return out;
}

function quoteFtsToken(token: string, prefix: boolean): string {
  const escaped = token.replace(/"/g, '""');
  return prefix && token.length >= 3 ? `"${escaped}"*` : `"${escaped}"`;
}

export function buildFtsAndQuery(tokens: readonly string[], prefix = true): string | null {
  if (tokens.length === 0) return null;
  return tokens.map((t) => quoteFtsToken(t, prefix)).join(" AND ");
}

export function buildFtsOrQuery(tokens: readonly string[], prefix = true): string | null {
  if (tokens.length === 0) return null;
  return tokens.map((t) => quoteFtsToken(t, prefix)).join(" OR ");
}

/**
 * SQLite FTS5 `bm25()` returns negative numbers where more-negative is a better match.
 * Normalize to [0, 1] relative to the candidate batch.
 */
export function normalizeBm25Scores(ranks: readonly (number | null)[]): number[] {
  const valid = ranks.filter((r): r is number => typeof r === "number" && Number.isFinite(r));
  if (valid.length === 0) return ranks.map(() => 0);

  let minRank = valid[0]!;
  let maxRank = valid[0]!;
  for (const r of valid) {
    if (r < minRank) minRank = r;
    if (r > maxRank) maxRank = r;
  }
  const span = maxRank - minRank;
  return ranks.map((r) => {
    if (r === null || !Number.isFinite(r)) return 0;
    if (span <= 1e-9) return 1;
    // More negative (closer to minRank) -> closer to 1.0
    return clamp01((maxRank - r) / span);
  });
}

export function computeTemporalDecay(layer: MemoryLayer, referenceMs: number, nowMs: number): number {
  const halfLifeDays = LAYER_HALF_LIFE_DAYS[layer];
  if (halfLifeDays === null) return 1;
  const ageDays = Math.max(0, (nowMs - referenceMs) / MS_PER_DAY);
  return clamp01(Math.pow(0.5, ageDays / halfLifeDays));
}

export function computeRecencyBoost(updatedMs: number, nowMs: number): number {
  const ageDays = Math.max(0, (nowMs - updatedMs) / MS_PER_DAY);
  // Smooth decay from 1.0 (today) toward 0.0 over ~60 days
  return clamp01(1 / (1 + ageDays / 14));
}

export function isEntryStale(entry: MemoryRecord, nowMs: number): boolean {
  const halfLifeDays = LAYER_HALF_LIFE_DAYS[entry.layer];
  if (halfLifeDays === null) return entry.confidence < 50;
  const ageDays = Math.max(0, (nowMs - entry.updatedMs) / MS_PER_DAY);
  return ageDays > halfLifeDays * 2 || entry.confidence < 50;
}

export function buildMemorySnippet(content: string, tokens: readonly string[], maxChars = 320): string {
  const clean = content.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;

  if (tokens.length > 0) {
    const lower = clean.toLowerCase();
    for (const tok of tokens) {
      const idx = lower.indexOf(tok.toLowerCase());
      if (idx >= 0) {
        const start = Math.max(0, idx - Math.floor(maxChars / 3));
        const end = Math.min(clean.length, start + maxChars);
        const prefix = start > 0 ? "…" : "";
        const suffix = end < clean.length ? "…" : "";
        return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
      }
    }
  }
  return `${clean.slice(0, maxChars - 1).trim()}…`;
}

export interface RawMemoryCandidate {
  entry: MemoryRecord;
  bm25Rank: number | null;
}

export function rankMemoryCandidates(
  candidates: readonly RawMemoryCandidate[],
  tokens: readonly string[],
  nowMs: number,
  limit: number,
): MemorySearchHit[] {
  if (candidates.length === 0) return [];
  const normBm25 = normalizeBm25Scores(candidates.map((c) => c.bm25Rank));
  const lowerTokens = tokens.map((t) => t.toLowerCase());

  const scored: MemorySearchHit[] = candidates.map((cand, idx) => {
    const { entry, bm25Rank } = cand;
    const lexical = normBm25[idx] ?? 0;
    const importance = clamp01(entry.importance / 100);
    const confidence = clamp01(entry.confidence / 100);
    const decay = computeTemporalDecay(entry.layer, entry.eventMs ?? entry.updatedMs, nowMs);
    const recency = computeRecencyBoost(entry.updatedMs, nowMs);

    // Exact identifier/title boost for technical lookups
    let exactBoost = 0;
    if (lowerTokens.length > 0) {
      const titleLower = entry.title.toLowerCase();
      const entityLower = (entry.entity ?? "").toLowerCase();
      for (const t of lowerTokens) {
        if (titleLower.includes(t) || (entityLower && entityLower === t)) {
          exactBoost = Math.min(0.2, exactBoost + 0.1);
        }
      }
    }

    const baseScore =
      tokens.length > 0
        ? lexical * 0.55 + importance * 0.15 + confidence * 0.12 + recency * 0.1 + exactBoost
        : recency * 0.45 + importance * 0.3 + confidence * 0.25;

    const finalScore = clamp01(baseScore * (0.4 + 0.6 * decay));

    return {
      entry,
      score: Math.round(finalScore * 10_000) / 10_000,
      bm25Rank,
      snippet: buildMemorySnippet(entry.content, tokens),
      stale: isEntryStale(entry, nowMs),
    };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.entry.updatedMs !== a.entry.updatedMs) return b.entry.updatedMs - a.entry.updatedMs;
    return a.entry.id.localeCompare(b.entry.id);
  });

  return scored.slice(0, limit);
}

export function packMemoryContext(options: {
  scopeKey: string;
  includeGlobal: boolean;
  handoffs: readonly MemoryRecord[];
  procedural: readonly MemoryRecord[];
  relevant: readonly MemoryRecord[];
  globalEntries: readonly MemoryRecord[];
  tokens: readonly string[];
  nowMs: number;
  maxChars?: number;
  limit?: number;
}): MemoryContextPack {
  const maxChars = Math.max(500, Math.min(options.maxChars ?? MEMORY_DEFAULT_CONTEXT_CHARS, MEMORY_MAX_CONTEXT_CHARS));
  const maxItems = Math.max(1, Math.min(options.limit ?? 20, 50));

  const seenIds = new Set<string>();
  const items: MemoryContextPack["items"] = [];
  let truncated = false;

  // Compute exact worst-case envelope size (`truncated: false` is 5 chars vs `true` 4 chars)
  const envelopeTemplate: MemoryContextPack = {
    scopeKey: options.scopeKey,
    includeGlobal: options.includeGlobal,
    items: [],
    truncated: false,
    charCount: maxChars,
    byteCount: MEMORY_MAX_CONTEXT_BYTES,
  };
  const baseJson = JSON.stringify(envelopeTemplate);
  let usedChars = baseJson.length;
  let usedBytes = Buffer.byteLength(baseJson, "utf8");

  const makeItem = (
    entry: MemoryRecord,
    section: "handoff" | "procedural" | "relevant" | "global",
    snippetMaxChars: number,
  ): MemoryContextPack["items"][number] => ({
    id: entry.id,
    scopeKey: entry.scopeKey,
    repoId: entry.repoId,
    layer: entry.layer,
    kind: entry.kind,
    title: entry.title,
    snippet: buildMemorySnippet(entry.content, options.tokens, snippetMaxChars),
    tags: entry.tags,
    entity: entry.entity,
    sourceRef: entry.sourceRef,
    importance: entry.importance,
    confidence: entry.confidence,
    createdMs: entry.createdMs,
    updatedMs: entry.updatedMs,
    eventMs: entry.eventMs,
    expiresMs: entry.expiresMs,
    section,
    stale: isEntryStale(entry, options.nowMs),
  });

  const tryAdd = (
    entry: MemoryRecord,
    section: "handoff" | "procedural" | "relevant" | "global",
  ): boolean => {
    if (seenIds.has(entry.id)) return true;
    if (items.length >= maxItems) {
      truncated = true;
      return false;
    }

    const comma = items.length > 0 ? 1 : 0;
    let item = makeItem(entry, section, 600);
    const itemJson = JSON.stringify(item);
    let itemChars = itemJson.length + comma;
    let itemBytes = Buffer.byteLength(itemJson, "utf8") + comma;

    // If the first item overflows with a 600-char snippet (including heavily JSON-escaped content),
    // binary-search the largest snippet length measured directly on JSON.stringify(item).
    if (
      items.length === 0 &&
      (usedChars + itemChars > maxChars || usedBytes + itemBytes > MEMORY_MAX_CONTEXT_BYTES)
    ) {
      let lo = 16;
      let hi = Math.min(600, item.snippet.length) - 1;
      let best: { item: MemoryContextPack["items"][number]; chars: number; bytes: number } | null = null;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const candidate = makeItem(entry, section, mid);
        const candJson = JSON.stringify(candidate);
        const candChars = candJson.length + comma;
        const candBytes = Buffer.byteLength(candJson, "utf8") + comma;
        if (usedChars + candChars <= maxChars && usedBytes + candBytes <= MEMORY_MAX_CONTEXT_BYTES) {
          best = { item: candidate, chars: candChars, bytes: candBytes };
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (best) {
        item = best.item;
        itemChars = best.chars;
        itemBytes = best.bytes;
        truncated = true;
      }
    }

    if (usedChars + itemChars > maxChars || usedBytes + itemBytes > MEMORY_MAX_CONTEXT_BYTES) {
      truncated = true;
      return false;
    }

    seenIds.add(entry.id);
    items.push(item);
    usedChars += itemChars;
    usedBytes += itemBytes;
    return true;
  };

  for (const e of options.handoffs) {
    if (!tryAdd(e, "handoff")) break;
  }
  for (const e of options.procedural) {
    if (!tryAdd(e, "procedural")) break;
  }
  for (const e of options.relevant) {
    if (!tryAdd(e, "relevant")) break;
  }
  if (options.includeGlobal) {
    for (const e of options.globalEntries) {
      if (!tryAdd(e, "global")) break;
    }
  }

  // Finalize exact serialized charCount and byteCount (converges in <= 2 passes)
  const pack: MemoryContextPack = {
    scopeKey: options.scopeKey,
    includeGlobal: options.includeGlobal,
    items,
    truncated,
    charCount: 0,
    byteCount: 0,
  };
  for (let i = 0; i < 3; i++) {
    const serialized = JSON.stringify(pack);
    const nextChars = serialized.length;
    const nextBytes = Buffer.byteLength(serialized, "utf8");
    if (nextChars === pack.charCount && nextBytes === pack.byteCount) break;
    pack.charCount = nextChars;
    pack.byteCount = nextBytes;
  }
  return pack;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 1) return 1;
  return n;
}
