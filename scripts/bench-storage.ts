/**
 * Reproducible Windows SSD SQLite foundation benchmark for Package 34-A (Section 12).
 *
 * Scope: Standalone `bun:sqlite` foundation harness only (NOT final Package 34-E
 * end-to-end HTTP/MCP/WebUI performance acceptance).
 *
 * Usage:
 *   bun run scripts/bench-storage.ts [--rows=10000] [--runs=3] [--mixed-tx=200]
 *
 * Measures cold/warm startup, event append latency (p50/p95/p99), indexed
 * keyset pagination + EXPLAIN QUERY PLAN, mixed steering/goal/snapshot
 * IMMEDIATE transactions (p50/p95/p99), WAL checkpoint duration, VACUUM INTO
 * pause, and RSS memory under mandatory `journal_mode=WAL` + `synchronous=FULL`
 * + `busy_timeout=500`.
 */
import { mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { GmcpDatabase } from "../src/store/database.ts";
import { verifyDatabaseIntegrity } from "../src/store/schema.ts";

function parseArgInt(name: string, fallback: number): number {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  if (!found) return fallback;
  const val = Number(found.slice(prefix.length));
  return Number.isInteger(val) && val > 0 ? val : fallback;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(3));
}

function fileSizeOrZero(p: string): number {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
}

const totalRows = parseArgInt("rows", 10_000);
const runs = parseArgInt("runs", 3);
const mixedTxCount = parseArgInt("mixed-tx", 200);
const benchRoot = mkdtempSync(path.join(os.tmpdir(), "gmcp-bench-"));

try {
  const dataDir = path.join(benchRoot, "data");
  const startRssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));

  // 1. Seed representative database
  let sqliteVersion = "";
  let logicalBytes = 0;
  let walBytesBeforeCheckpoint = 0;
  let checkpointMs = 0;
  const insertLatenciesMs: number[] = [];
  const mixedTxLatenciesMs: number[] = [];

  {
    using db = GmcpDatabase.open({ dataDir, mode: "create_fresh" });
    sqliteVersion = db.pragmas.sqliteVersion;
    const insertEvent = db.raw.query(
      "INSERT INTO events (kind, id, repo_id, ts_ms, summary_json, payload_json, byte_size) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );

    const baseTs = Date.now() - totalRows * 1000;
    const batchSize = 250;
    const preSeed = Math.max(0, totalRows - 1000);
    for (let i = 0; i < preSeed; i += batchSize) {
      const end = Math.min(preSeed, i + batchSize);
      db.immediate(() => {
        for (let j = i; j < end; j++) {
          const ts = baseTs + j * 1000;
          const summary = JSON.stringify({ id: `ev_${j}`, repoId: j % 2 === 0 ? "gmcp" : "rtwiki", tool: "fs_read_batch", ok: true, ts: new Date(ts).toISOString() });
          const payload = JSON.stringify({ id: `ev_${j}`, output: "x".repeat(512) });
          const bytes = Buffer.byteLength(payload, "utf8");
          logicalBytes += bytes;
          insertEvent.run(j % 3 === 0 ? "output" : "tool", `ev_${String(j).padStart(7, "0")}`, j % 2 === 0 ? "gmcp" : "rtwiki", ts, summary, payload, bytes);
        }
      });
    }

    // Measure 1,000 individual synchronous=FULL event appends
    const measuredCount = Math.min(1000, totalRows);
    for (let j = preSeed; j < preSeed + measuredCount; j++) {
      const ts = baseTs + j * 1000;
      const summary = JSON.stringify({ id: `ev_${j}`, repoId: "gmcp", tool: "fs_read_batch", ok: true, ts: new Date(ts).toISOString() });
      const payload = JSON.stringify({ id: `ev_${j}`, output: "y".repeat(512) });
      const bytes = Buffer.byteLength(payload, "utf8");
      logicalBytes += bytes;
      const t0 = performance.now();
      insertEvent.run("tool", `ev_${String(j).padStart(7, "0")}`, "gmcp", ts, summary, payload, bytes);
      insertLatenciesMs.push(performance.now() - t0);
    }

    // Measure mixed steering + goal + snapshot IMMEDIATE transactions under synchronous=FULL
    const insertSteer = db.raw.query(
      "INSERT INTO steer_notes (repo_id, id, seq, text, status, created_at, created_ms, shown_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const upsertGoal = db.raw.query(
      "INSERT OR REPLACE INTO goals (repo_id, id, seq, status, updated_ms, record_json) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const insertSnap = db.raw.query(
      "INSERT INTO snapshots (repo_id, id, rel_path, existed, created_ms, metadata_json, content) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const snapBlob = new TextEncoder().encode("const x = 42;\n".repeat(64));
    for (let m = 0; m < mixedTxCount; m++) {
      const ts = baseTs + totalRows * 1000 + m * 100;
      const iso = new Date(ts).toISOString();
      const t0 = performance.now();
      db.immediate(() => {
        insertSteer.run("gmcp", `st_${m}`, m + 1, `Steer note ${m}`, "pending", iso, ts, 0);
        upsertGoal.run(
          "gmcp",
          `goal_${m % 25}`,
          m + 1,
          m % 4 === 0 ? "completed" : "open",
          ts,
          JSON.stringify({ id: `goal_${m % 25}`, title: `Goal ${m}`, revision: m + 1 }),
        );
        insertSnap.run(
          "gmcp",
          `snap_${m}`,
          `src/file_${m % 20}.ts`,
          1,
          ts,
          JSON.stringify({ size: snapBlob.byteLength }),
          snapBlob,
        );
      });
      mixedTxLatenciesMs.push(performance.now() - t0);
      logicalBytes += snapBlob.byteLength;
    }

    // Measure real dirty-WAL TRUNCATE checkpoint right after uncheckpointed writes
    walBytesBeforeCheckpoint = fileSizeOrZero(`${db.dbPath}-wal`);
    const tc = performance.now();
    db.checkpoint("TRUNCATE");
    checkpointMs = Number((performance.now() - tc).toFixed(3));
  }

  insertLatenciesMs.sort((a, b) => a - b);
  mixedTxLatenciesMs.sort((a, b) => a - b);

  // 2. Startup + indexed keyset pagination + EXPLAIN QUERY PLAN across runs
  const startupMs: number[] = [];
  const pageQueryMs: number[] = [];
  let explainPlan: string[] = [];
  let vacuumMs = 0;

  for (let r = 0; r < runs; r++) {
    const tOpen = performance.now();
    using db = GmcpDatabase.open({ dataDir, mode: "existing" });
    startupMs.push(Number((performance.now() - tOpen).toFixed(3)));

    const pageSql =
      "SELECT id, repo_id, ts_ms, summary_json FROM events WHERE repo_id = ? AND kind = ? ORDER BY ts_ms DESC, id DESC LIMIT 51";
    if (r === 0) {
      explainPlan = db.raw
        .query<{ detail: string }, [string, string]>(`EXPLAIN QUERY PLAN ${pageSql}`)
        .all("gmcp", "tool")
        .map((row) => row.detail);
    }

    const stmt = db.raw.query(pageSql);
    for (let q = 0; q < 50; q++) {
      const tq = performance.now();
      stmt.all("gmcp", "tool");
      pageQueryMs.push(performance.now() - tq);
    }

    if (r === runs - 1) {
      const backupPath = path.join(benchRoot, "bench-backup.sqlite");
      const tv = performance.now();
      db.vacuumInto(backupPath);
      vacuumMs = Number((performance.now() - tv).toFixed(3));
      const check = verifyDatabaseIntegrity(backupPath);
      if (!check.ok) throw new Error(`Benchmark backup integrity failed: ${check.integrityResult}`);
    }
  }

  pageQueryMs.sort((a, b) => a - b);
  const endRssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
  const dbPath = path.join(dataDir, "gmcp.sqlite");

  console.log(
    JSON.stringify(
      {
        benchmarkScope: "package-34a-foundation",
        note: "Standalone bun:sqlite foundation benchmark; final end-to-end HTTP/MCP/UI acceptance runs in Package 34-E.",
        bunVersion: Bun.version,
        sqliteVersion,
        platform: process.platform,
        totalRows,
        runs,
        startupMs,
        eventAppendMs: {
          count: insertLatenciesMs.length,
          p50: percentile(insertLatenciesMs, 50),
          p95: percentile(insertLatenciesMs, 95),
          p99: percentile(insertLatenciesMs, 99),
        },
        mixedSteerGoalSnapshotTxMs: {
          count: mixedTxLatenciesMs.length,
          p50: percentile(mixedTxLatenciesMs, 50),
          p95: percentile(mixedTxLatenciesMs, 95),
          p99: percentile(mixedTxLatenciesMs, 99),
        },
        indexedPageQueryMs: {
          count: pageQueryMs.length,
          p50: percentile(pageQueryMs, 50),
          p95: percentile(pageQueryMs, 95),
          p99: percentile(pageQueryMs, 99),
        },
        explainPlan,
        vacuumIntoMs: vacuumMs,
        walBytesBeforeCheckpoint,
        checkpointTruncateMs: checkpointMs,
        logicalPayloadBytes: logicalBytes,
        physicalDbBytes: fileSizeOrZero(dbPath),
        physicalWalBytes: fileSizeOrZero(`${dbPath}-wal`),
        rssMb: { start: startRssMb, end: endRssMb, delta: Number((endRssMb - startRssMb).toFixed(2)) },
      },
      null,
      2,
    ),
  );
} finally {
  try {
    rmSync(benchRoot, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
}
