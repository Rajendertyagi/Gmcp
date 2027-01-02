import type {
  AuditEntry,
  AuditQueryFilter,
  DailyAuditCount,
  DailyAuditCountsResult,
} from "../../security/audit.ts";
import { redactValue } from "../../security/redact.ts";
import type { GmcpDatabase } from "../database.ts";

const DAILY_CACHE_TTL_MS = 60_000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function clampTzOffsetMinutes(tzOffsetMinutes: number): number {
  if (!Number.isFinite(tzOffsetMinutes)) return 0;
  return Math.max(-840, Math.min(840, Math.trunc(tzOffsetMinutes)));
}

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

function parseTsMs(ts: string): number {
  const parsed = Date.parse(ts);
  if (Number.isFinite(parsed) && parsed >= 0) return Math.trunc(parsed);
  return Date.now();
}

export class SqliteAuditLog {
  private readonly db: GmcpDatabase;
  private readonly maxBytes: () => number;
  private readonly getDailyCacheTtlMs: (() => number) | undefined;
  private currentGenBytes: number | null = null;
  private cachedGeneration: number | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly dailyCache = new Map<string, { expiresAt: number; value: DailyAuditCountsResult }>();

  constructor(db: GmcpDatabase, maxBytes: () => number, getDailyCacheTtlMs?: () => number) {
    this.db = db;
    this.maxBytes = maxBytes;
    this.getDailyCacheTtlMs = getDailyCacheTtlMs;
  }

  get path(): string {
    return this.db.dbPath;
  }

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(fn, fn);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async flush(): Promise<void> {
    await this.writeQueue;
  }
  private readCurrentGenerationSync(): number {
    const row = this.db.raw
      .query<{ current_generation: number }, []>(
        "SELECT current_generation FROM audit_meta WHERE singleton = 1",
      )
      .get();
    if (!row) {
      throw new Error("audit_meta singleton row is missing.");
    }
    return row.current_generation;
  }

  private readCurrentGenBytesSync(currentGen: number): number {
    if (this.currentGenBytes !== null && this.cachedGeneration === currentGen) {
      return this.currentGenBytes;
    }
    const row = this.db.raw
      .query<{ total: number }, [number]>(
        "SELECT COALESCE(SUM(byte_size), 0) AS total FROM audit_events WHERE generation = ?",
      )
      .get(currentGen);
    return row?.total ?? 0;
  }

  getCurrentGeneration(): number {
    return this.readCurrentGenerationSync();
  }

  async append(entry: AuditEntry): Promise<void> {
    return this.enqueueWrite(async () => {
      const redacted = redactValue(entry) as AuditEntry;
      const recordJson = JSON.stringify(redacted);
      const lineBytes = Buffer.byteLength(`${recordJson}\n`, "utf8");
      const tsMs = parseTsMs(typeof redacted.ts === "string" ? redacted.ts : new Date().toISOString());
      const repoId = typeof redacted.repoId === "string" && redacted.repoId ? redacted.repoId : null;
      const tool = typeof redacted.tool === "string" && redacted.tool ? redacted.tool : null;
      const okVal = redacted.ok === true ? 1 : 0;

      try {
        const committed = await this.db.withBusyRetry(() =>
          this.db.immediate(() => {
            let gen = this.readCurrentGenerationSync();
            let genBytes = this.readCurrentGenBytesSync(gen);
            const limit = Math.max(1, this.maxBytes());
            let didRotate = false;

            // Match AuditLog rotation semantics: rotate before appending when current generation exceeds limit.
            if (genBytes > limit) {
              gen = gen + 1;
              this.db.raw
                .query("UPDATE audit_meta SET current_generation = ? WHERE singleton = 1")
                .run(gen);

              if (gen >= 2) {
                this.db.raw.query("DELETE FROM audit_events WHERE generation < ?").run(gen - 1);
              }

              genBytes = 0;
              didRotate = true;
            }

            this.db.raw
              .query(
                "INSERT INTO audit_events (generation, repo_id, ts_ms, tool, ok, record_json, byte_size) VALUES (?, ?, ?, ?, ?, ?, ?)",
              )
              .run(gen, repoId, tsMs, tool, okVal, recordJson, lineBytes);

            return { didRotate, nextGen: gen, nextGenBytes: genBytes + lineBytes };
          }),
        );

        // Update in-memory byte/generation cache and invalidate daily cache strictly AFTER commit.
        this.cachedGeneration = committed.nextGen;
        this.currentGenBytes = committed.nextGenBytes;
        if (committed.didRotate) {
          this.dailyCache.clear();
        }
      } catch (err) {
        // Force fresh DB byte sum on the next serialized write after any failed/rolled-back attempt.
        this.cachedGeneration = null;
        this.currentGenBytes = null;
        throw err;
      }
    });
  }

  /**
   * Generates a JSONL tail from the current audit generation (ordered in append order,
   * bounded by `maxBytes` from the end, matching `AuditLog.tail()`).
   */
  async tail(maxBytes: number): Promise<string> {
    const limit = Math.max(0, Math.trunc(maxBytes));
    if (limit === 0) return "";
    const gen = this.readCurrentGenerationSync();

    using stmt = this.db.raw.prepare<{ generation: number; record_json: string; byte_size: number }, []>(
      "SELECT generation, record_json, byte_size FROM audit_events ORDER BY seq DESC",
    );

    const linesDesc: string[] = [];
    let totalBytes = 0;
    for (const row of stmt.iterate()) {
      if (row.generation < gen) break;
      if (row.generation !== gen) continue;
      linesDesc.push(row.record_json);
      totalBytes += row.byte_size;
      if (totalBytes >= limit) break;
    }

    if (linesDesc.length === 0) return "";
    const full = `${linesDesc.reverse().join("\n")}\n`;
    const buf = Buffer.from(full, "utf8");
    if (buf.length <= limit) return full;
    return buf.subarray(buf.length - limit).toString("utf8");
  }

  /**
   * Atomically advances `audit_meta.current_generation`, prunes `generation < current - 1`,
   * resets current-generation byte counter, and clears the 60s dailyCounts cache after commit.
   */
  async clear(): Promise<void> {
    return this.enqueueWrite(async () => {
      try {
        const nextGen = await this.db.withBusyRetry(() =>
          this.db.immediate(() => {
            const gen = this.readCurrentGenerationSync();
            const bumped = gen + 1;
            this.db.raw
              .query("UPDATE audit_meta SET current_generation = ? WHERE singleton = 1")
              .run(bumped);

            if (bumped >= 2) {
              this.db.raw.query("DELETE FROM audit_events WHERE generation < ?").run(bumped - 1);
            }

            return bumped;
          }),
        );

        // Update in-memory state strictly AFTER commit.
        this.currentGenBytes = 0;
        this.cachedGeneration = nextGen;
        this.dailyCache.clear();
      } catch (err) {
        this.cachedGeneration = null;
        this.currentGenBytes = null;
        throw err;
      }
    });
  }

  /**
   * Queries the trailing `maxReadBytes` window of the current audit generation in reverse
   * append order (`seq DESC`), matching legacy `AuditLog.query()` byte-budget and ordering semantics.
   */
  async query(filter: AuditQueryFilter = {}, maxReadBytes = 524_288): Promise<AuditEntry[]> {
    const readBudget = Math.max(0, Math.trunc(maxReadBytes));
    if (readBudget === 0) return [];
    const gen = this.readCurrentGenerationSync();
    const limit = Math.max(1, Math.min(filter.limit ?? 200, 2000));
    const q = filter.q?.trim().toLowerCase() ?? "";

    using stmt = this.db.raw.prepare<
      { generation: number; repo_id: string | null; tool: string | null; ok: number | null; record_json: string; byte_size: number },
      []
    >(
      "SELECT generation, repo_id, tool, ok, record_json, byte_size FROM audit_events ORDER BY seq DESC",
    );

    const items: AuditEntry[] = [];
    let readBytes = 0;
    for (const row of stmt.iterate()) {
      if (row.generation < gen) break;
      if (row.generation !== gen) continue;
      if (readBytes + row.byte_size > readBudget) {
        break;
      }
      readBytes += row.byte_size;

      if (filter.repoId && row.repo_id !== filter.repoId) continue;
      if (filter.tool && row.tool !== filter.tool) continue;
      if (filter.ok !== undefined && (row.ok === 1) !== filter.ok) continue;

      const parsed = JSON.parse(row.record_json) as AuditEntry;
      if (q) {
        const hay =
          `${parsed.tool ?? ""} ${parsed.repoId ?? ""} ${parsed.summary ?? ""} ${parsed.error ?? ""} ${parsed.requestId ?? ""}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }

      items.push(parsed);
      if (items.length >= limit) break;
    }

    return items;
  }
  /**
   * Read-only aggregation of daily ok/fail counts across current and previous generation
   * (`current_generation` and `current_generation - 1`, matching `audit.jsonl` + `audit.1.jsonl`),
   * bucketed by local calendar day and cached for 60 seconds per (days, tzOffsetMinutes).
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

    const currentGen = this.readCurrentGenerationSync();
    const minGen = Math.max(0, currentGen - 1);

    using stmt = this.db.raw.prepare<{ ts_ms: number; ok: number | null }, [number, number]>(
      "SELECT ts_ms, ok FROM audit_events WHERE generation IN (?, ?)",
    );

    let earliestMs: number | null = null;
    for (const row of stmt.iterate(minGen, currentGen)) {
      const t = row.ts_ms;
      if (!Number.isFinite(t)) continue;
      if (earliestMs === null || t < earliestMs) {
        earliestMs = t;
      }
      const key = toLocalDateKey(t, tz);
      const bucket = bucketMap.get(key);
      if (bucket) {
        if (row.ok === 1) bucket.ok++;
        else bucket.fail++;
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
      const ttlMs = Math.max(1, this.getDailyCacheTtlMs?.() ?? DAILY_CACHE_TTL_MS);
      this.dailyCache.set(cacheKey, {
        expiresAt: effectiveNow + ttlMs,
        value: result,
      });
    }

    return result;
  }
}
