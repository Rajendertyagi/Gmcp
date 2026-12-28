import { appendFile, mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { redactValue } from "./redact.ts";

export interface AuditEntry {
  ts: string;
  requestId: string;
  event: string;
  repoId?: string;
  tool?: string;
  summary?: string;
  ok: boolean;
  durationMs?: number;
  error?: string;
  [key: string]: unknown;
}

export interface AuditQueryFilter {
  repoId?: string;
  tool?: string;
  ok?: boolean;
  q?: string;
  limit?: number;
}

export interface DailyAuditCount {
  date: string;
  ok: number;
  fail: number;
}

export interface DailyAuditCountsResult {
  days: DailyAuditCount[];
  earliestTs: string | null;
  coverageDays: number;
  hasFullCoverage: boolean;
}

const DAILY_CACHE_TTL_MS = 60_000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function clampTzOffsetMinutes(tzOffsetMinutes: number): number {
  if (!Number.isFinite(tzOffsetMinutes)) return 0;
  return Math.max(-840, Math.min(840, Math.trunc(tzOffsetMinutes)));
}

/**
 * Convert a UTC epoch timestamp to a YYYY-MM-DD key in the user's local timezone.
 * tzOffsetMinutes follows Date.prototype.getTimezoneOffset() (UTC - local, e.g. -330 for IST).
 */
function toLocalDateKey(utcMs: number, tzOffsetMinutes: number): string {
  const localMs = utcMs - tzOffsetMinutes * 60_000;
  return new Date(localMs).toISOString().slice(0, 10);
}

function daysBetweenDateKeys(startKey: string, endKey: string): number {
  const s = Date.parse(`${startKey}T00:00:00.000Z`);
  const e = Date.parse(`${endKey}T00:00:00.000Z`);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return 0;
  return Math.floor((e - s) / MS_PER_DAY) + 1;
}

async function fileSize(filePath: string): Promise<number> {
  try {
    const s = await stat(filePath);
    return s.isFile() ? s.size : 0;
  } catch {
    return 0;
  }
}

export class AuditLog {
  private readonly filePath: string;
  private readonly rotatedPath: string;
  private readonly maxBytes: () => number;
  private queue: Promise<void> = Promise.resolve();
  private dirReady = false;
  private approxSize: number | null = null;
  private readonly dailyCache = new Map<string, { expiresAt: number; value: DailyAuditCountsResult }>();

  constructor(dataDir: string, maxBytes: () => number) {
    this.filePath = path.join(dataDir, "audit.jsonl");
    this.rotatedPath = path.join(dataDir, "audit.1.jsonl");
    this.maxBytes = maxBytes;
  }

  get path(): string {
    return this.filePath;
  }

  async flush(): Promise<void> {
    await this.queue;
  }

  async append(entry: AuditEntry): Promise<void> {
    const run = async () => {
      if (!this.dirReady) {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        this.dirReady = true;
      }
      if (this.approxSize === null) {
        this.approxSize = await fileSize(this.filePath);
      }

      const redacted = redactValue(entry) as AuditEntry;
      const line = JSON.stringify(redacted) + "\n";
      const lineBytes = Buffer.byteLength(line, "utf8");

      const limit = Math.max(1, this.maxBytes());
      if (this.approxSize > limit) {
        await rm(this.rotatedPath, { force: true });
        try {
          await rename(this.filePath, this.rotatedPath);
        } catch {
          // If rename fails, continue and append (best effort).
        }
        this.approxSize = 0;
      }

      await appendFile(this.filePath, line, "utf8");
      this.approxSize += lineBytes;
    };

    const result = this.queue.then(run, run);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async tail(maxBytes: number): Promise<string> {
    const limit = Math.max(0, maxBytes);
    try {
      const file = Bun.file(this.filePath);
      if (!(await file.exists())) return "";
      const size = file.size;
      if (size <= limit) return await file.text();
      const slice = file.slice(size - limit, size);
      return await slice.text();
    } catch {
      return "";
    }
  }

  async clear(): Promise<void> {
    const run = async () => {
      if (!this.dirReady) {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        this.dirReady = true;
      }
      if ((await Bun.file(this.filePath).exists())) {
        await rm(this.rotatedPath, { force: true });
        try {
          await rename(this.filePath, this.rotatedPath);
        } catch {
          // If rename fails, truncate in place below.
        }
      }
      await Bun.write(this.filePath, "");
      this.approxSize = 0;
      this.dailyCache.clear();
    };

    const result = this.queue.then(run, run);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async query(filter: AuditQueryFilter = {}, maxReadBytes = 524_288): Promise<AuditEntry[]> {
    const raw = await this.tail(maxReadBytes);
    if (!raw.trim()) return [];
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const items: AuditEntry[] = [];
    const q = filter.q?.trim().toLowerCase() ?? "";
    const limit = Math.max(1, Math.min(filter.limit ?? 200, 2000));

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      let parsed: AuditEntry;
      try {
        parsed = JSON.parse(line) as AuditEntry;
      } catch {
        continue;
      }
      if (filter.repoId && parsed.repoId !== filter.repoId) continue;
      if (filter.tool && parsed.tool !== filter.tool) continue;
      if (filter.ok !== undefined && parsed.ok !== filter.ok) continue;
      if (q) {
        const hay = `${parsed.tool ?? ""} ${parsed.repoId ?? ""} ${parsed.summary ?? ""} ${parsed.error ?? ""} ${parsed.requestId ?? ""}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }

      items.push(parsed);
      if (items.length >= limit) break;
    }
    return items;
  }

  /**
   * Read-only aggregation of daily ok/fail counts across audit.1.jsonl + audit.jsonl,
   * bucketed by the user's local calendar day. Cached for 60 seconds per (days, tzOffsetMinutes)
   * and invalidated on audit.clear().
   */
  async dailyCounts(
    days = 7,
    tzOffsetMinutes = 0,
    nowMs?: number,
  ): Promise<DailyAuditCountsResult> {
    const numDays = Math.max(1, Math.min(31, Math.trunc(days)));
    const tz = clampTzOffsetMinutes(tzOffsetMinutes);
    const cacheKey = `${numDays}:${tz}`;
    const useCache = nowMs === undefined;
    const effectiveNow = nowMs ?? Date.now();

    if (useCache) {
      const cached = this.dailyCache.get(cacheKey);
      if (cached && cached.expiresAt > effectiveNow) {
        return cached.value;
      }
    }

    const buckets: DailyAuditCount[] = [];
    const bucketMap = new Map<string, DailyAuditCount>();
    for (let i = numDays - 1; i >= 0; i--) {
      const key = toLocalDateKey(effectiveNow - i * MS_PER_DAY, tz);
      if (!bucketMap.has(key)) {
        const b: DailyAuditCount = { date: key, ok: 0, fail: 0 };
        buckets.push(b);
        bucketMap.set(key, b);
      }
    }

    let earliestMs: number | null = null;
    for (const filePath of [this.rotatedPath, this.filePath]) {
      try {
        const file = Bun.file(filePath);
        if (!(await file.exists())) continue;
        const text = await file.text();
        if (!text) continue;
        const lines = text.split(/\r?\n/);
        for (const line of lines) {
          if (!line.trim()) continue;
          let parsed: { ts?: unknown; ok?: unknown };
          try {
            parsed = JSON.parse(line) as { ts?: unknown; ok?: unknown };
          } catch {
            continue;
          }
          if (typeof parsed.ts !== "string") continue;
          const t = Date.parse(parsed.ts);
          if (!Number.isFinite(t)) continue;
          if (earliestMs === null || t < earliestMs) {
            earliestMs = t;
          }
          const key = toLocalDateKey(t, tz);
          const bucket = bucketMap.get(key);
          if (bucket) {
            if (parsed.ok === true) bucket.ok++;
            else bucket.fail++;
          }
        }
      } catch {
        // Ignore unreadable/missing audit file
      }
    }

    const firstBucketDate = buckets[0]?.date ?? toLocalDateKey(effectiveNow, tz);
    const todayDate = buckets[buckets.length - 1]?.date ?? firstBucketDate;
    let coverageDays = 0;
    let hasFullCoverage = false;
    if (earliestMs !== null) {
      const earliestDate = toLocalDateKey(earliestMs, tz);
      if (earliestDate <= firstBucketDate) {
        coverageDays = numDays;
        hasFullCoverage = true;
      } else {
        coverageDays = Math.min(numDays, Math.max(1, daysBetweenDateKeys(earliestDate, todayDate)));
        hasFullCoverage = coverageDays >= numDays;
      }
    }

    const result: DailyAuditCountsResult = {
      days: buckets,
      earliestTs: earliestMs !== null ? new Date(earliestMs).toISOString() : null,
      coverageDays,
      hasFullCoverage,
    };

    if (useCache) {
      this.dailyCache.set(cacheKey, {
        expiresAt: effectiveNow + DAILY_CACHE_TTL_MS,
        value: result,
      });
    }

    return result;
  }
}
