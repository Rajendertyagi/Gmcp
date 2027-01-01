import {
  MEMORY_MAX_CONTEXT_BYTES,
  type MemoryRecord,
  type MemorySearchHit,
} from "../../../store/memory.ts";

export function buildCompactExcerpt(content: string, maxChars = 280): string {
  const collapsed = content.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function sliceWithoutSplitSurrogate(text: string, maxCodeUnits: number): string {
  if (maxCodeUnits <= 0) return "";
  if (maxCodeUnits >= text.length) return text;
  const code = text.charCodeAt(maxCodeUnits - 1);
  // Avoid cutting between a UTF-16 high surrogate (0xD800..0xDBFF) and its low surrogate
  const end = code >= 0xd800 && code <= 0xdbff ? maxCodeUnits - 1 : maxCodeUnits;
  return text.slice(0, end);
}

/**
 * Single O(N) UTF-8 byte (and optional character) budget serializer shared by
 * memory_context, memory_search, and memory_inspect.
 * Serializes each list item once and accumulates UTF-8 bytes (and UTF-16 code units
 * when maxChars is set) against the remaining envelope budget so the final JSON
 * payload is guaranteed <= maxBytes and (when specified) <= maxChars.
 */
export function serializeWithinUtf8Budget<T>(options: {
  items: readonly T[];
  initialTruncated?: boolean;
  maxBytes?: number;
  maxChars?: number;
  buildEnvelope: (included: T[], truncated: boolean) => Record<string, unknown>;
}): { payload: string; count: number; truncated: boolean } {
  const maxBytes = options.maxBytes ?? MEMORY_MAX_CONTEXT_BYTES;
  const maxChars = options.maxChars;
  // Reserve worst-case envelope overhead (`truncated: false` is 5 chars vs `true` 4 chars + max digits for count)
  const emptyWorstCase = JSON.stringify(options.buildEnvelope([], false));
  const countSlack = Math.max(2, String(options.items.length).length);
  const baseBytes = Buffer.byteLength(emptyWorstCase, "utf8") + countSlack;
  const baseChars = emptyWorstCase.length + countSlack;

  const included: T[] = [];
  let usedBytes = baseBytes;
  let usedChars = baseChars;
  let truncated = options.initialTruncated ?? false;

  for (const item of options.items) {
    const itemJson = JSON.stringify(item);
    const sep = included.length > 0 ? 1 : 0;
    const itemBytes = Buffer.byteLength(itemJson, "utf8") + sep;
    const itemChars = itemJson.length + sep;
    if (
      usedBytes + itemBytes > maxBytes ||
      (maxChars !== undefined && usedChars + itemChars > maxChars)
    ) {
      truncated = true;
      break;
    }
    included.push(item);
    usedBytes += itemBytes;
    usedChars += itemChars;
  }

  const exceedsBudget = (text: string): boolean =>
    Buffer.byteLength(text, "utf8") > maxBytes ||
    (maxChars !== undefined && text.length > maxChars);

  let payload = JSON.stringify(options.buildEnvelope(included, truncated));
  while (included.length > 0 && exceedsBudget(payload)) {
    included.pop();
    truncated = true;
    payload = JSON.stringify(options.buildEnvelope(included, truncated));
  }

  return { payload, count: included.length, truncated };
}

export function serializeBoundedInspectResponse(
  repoId: string,
  entry: MemoryRecord,
  rawHistory: readonly MemoryRecord[],
  initialHistoryTruncated: boolean,
): string {
  let boundedEntry = entry;
  let contentTruncated = false;

  const buildInspectEnvelope = (
    targetEntry: MemoryRecord,
    clipped: boolean,
    history: readonly Record<string, unknown>[],
    historyTruncated: boolean,
  ): Record<string, unknown> => ({
    ok: true,
    repoId,
    entry: targetEntry,
    ...(clipped ? { contentTruncated: true } : {}),
    history,
    historyTruncated,
  });

  // Ensure entry itself fits within MEMORY_MAX_CONTEXT_BYTES (handles 16 KiB raw content
  // expanding to 32-98 KiB after JSON escaping of quotes or control characters).
  const entryOnlyWorstCase = JSON.stringify(buildInspectEnvelope(boundedEntry, true, [], true));
  if (Buffer.byteLength(entryOnlyWorstCase, "utf8") > MEMORY_MAX_CONTEXT_BYTES) {
    let lo = 0;
    let hi = entry.content.length;
    let bestContent = "";
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const prefix = sliceWithoutSplitSurrogate(entry.content, mid);
      const candidateContent = prefix.length < entry.content.length ? `${prefix}…` : prefix;
      const candidateJson = JSON.stringify(
        buildInspectEnvelope({ ...entry, content: candidateContent }, true, [], true),
      );
      if (Buffer.byteLength(candidateJson, "utf8") <= MEMORY_MAX_CONTEXT_BYTES) {
        bestContent = candidateContent;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    boundedEntry = { ...entry, content: bestContent };
    contentTruncated = true;
  }

  const historySummaries = contentTruncated
    ? []
    : rawHistory.map((item) => ({
        id: item.id,
        status: item.status,
        layer: item.layer,
        kind: item.kind,
        title: item.title,
        snippet: buildCompactExcerpt(item.content, 280),
        createdMs: item.createdMs,
        updatedMs: item.updatedMs,
        supersedesId: item.supersedesId,
        importance: item.importance,
        confidence: item.confidence,
      }));

  const { payload } = serializeWithinUtf8Budget({
    items: historySummaries,
    initialTruncated: initialHistoryTruncated || (contentTruncated && rawHistory.length > 0),
    buildEnvelope: (history, historyTruncated) =>
      buildInspectEnvelope(boundedEntry, contentTruncated, history, historyTruncated),
  });

  return payload;
}

export function toCompactSearchHit(hit: MemorySearchHit) {
  return {
    id: hit.entry.id,
    scopeKey: hit.entry.scopeKey,
    repoId: hit.entry.repoId,
    layer: hit.entry.layer,
    kind: hit.entry.kind,
    title: hit.entry.title,
    snippet: hit.snippet,
    tags: hit.entry.tags,
    entity: hit.entry.entity,
    sourceRef: hit.entry.sourceRef,
    importance: hit.entry.importance,
    confidence: hit.entry.confidence,
    createdMs: hit.entry.createdMs,
    updatedMs: hit.entry.updatedMs,
    eventMs: hit.entry.eventMs,
    expiresMs: hit.entry.expiresMs,
    score: hit.score,
    stale: hit.stale,
  };
}

export function toMemoryWriteReceipt(entry: MemoryRecord) {
  return {
    id: entry.id,
    scopeKey: entry.scopeKey,
    status: entry.status,
    updatedMs: entry.updatedMs,
    byteSize: entry.byteSize,
    contentHash: entry.contentHash,
  };
}
