import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { computeQuarterDrift, formatBinarySize, median, p95 } from "../scripts/wp7-cdp-shared.ts";
import {
  detectStorageStatusErrors,
  evaluateSoakReport,
  SOAK_THRESHOLDS,
  type SoakSample,
} from "../scripts/wp7-soak-compiled.ts";
import { evaluateTunnelSoakReport, type TunnelSoakReport } from "../scripts/wp7-soak-tunnel.ts";

function makeSample(overrides: Partial<SoakSample> = {}): SoakSample {
  return {
    tick: 1,
    elapsedMs: 1_000,
    serverRamMiB: 80,
    procCount: 2,
    procMeasurementMode: "tree",
    browserJsHeapMiB: 12,
    browserNodes: 400,
    browserEventListeners: 30,
    gcCollected: true,
    dbBytes: 128 * 1024,
    walBytes: 64 * 1024,
    diskDbBytes: 128 * 1024,
    diskWalBytes: 64 * 1024,
    repoVisited: "repo-alpha",
    tabClicked: "File",
    fileOpened: true,
    ok: true,
    ...overrides,
  };
}

function makeHealthyTunnelReport(
  overrides: Partial<Omit<TunnelSoakReport, "ok" | "failures">> = {},
): Omit<TunnelSoakReport, "ok" | "failures"> {
  return {
    gate: "G13a-2",
    recordedAt: "2026-12-31T00:00:00.000Z",
    isolated: true,
    autoStartTailscaleFunnelDefault: false,
    cyclesRequested: 6,
    cyclesRecovered: 6,
    hookCallCounts: {
      preflightCalls: 7,
      spawnCalls: 7,
      runCommandCalls: 1,
      probeCalls: 30,
    },
    backupDeferral: {
      verified: true,
      deferredDuringBackup: true,
      healAttemptsDuringBackup: 0,
      spawnDeltaDuringBackup: 0,
      rescheduledTimerCount: 1,
      rescheduledDelayMs: 500,
      recoveredAfterTimer: true,
      backupGenerationId: "gen-test-001",
      backupCountAfter: 1,
      maintenanceStateAfter: "idle",
      hasUnresolvedJournalsAfter: false,
      pendingUrlPersistAfter: false,
    },
    backoffEscalation: {
      verified: true,
      observedAttempts: 2,
      observedDelaysMs: [40, 80],
    },
    finalWatchdogState: {
      state: "healthy",
      recovering: false,
      consecutiveFailures: 0,
      healAttempts: 0,
    },
    cycleResults: [],
    ...overrides,
  };
}

describe("WP7 verification harness helpers", () => {
  test("formatBinarySize reports both binary MiB and decimal MB accurately", () => {
    const size = formatBinarySize(124_434_677);
    expect(size.bytes).toBe(124_434_677);
    expect(size.mib).toBe(118.67);
    expect(size.decimalMb).toBe(124.43);
  });

  test("median, p95, and computeQuarterDrift handle edge and trend cases", () => {
    expect(median([])).toBe(0);
    expect(median([10])).toBe(10);
    expect(median([30, 10, 20])).toBe(20);
    expect(median([40, 10, 20, 30])).toBe(25);
    expect(p95([])).toBe(0);
    expect(p95([1, 2, 3, 4, 5, 6, 7, 8, 9, 100])).toBe(100);
    expect(computeQuarterDrift([1, 2, 3])).toBe(0);
    expect(computeQuarterDrift([10, 10, 12, 14, 20, 22, 30, 30])).toBe(20);
  });

  test("all CDP-based WP7 scripts reuse scripts/wp7-cdp-shared.ts without duplicating SimpleCdpSession", () => {
    const root = join(import.meta.dir, "..");
    for (const rel of ["scripts/wp7-cdp-verify.ts", "scripts/wp7-bench.ts", "scripts/wp7-soak-compiled.ts"]) {
      const content = readFileSync(join(root, rel), "utf8");
      expect(content).toContain("./wp7-cdp-shared.ts");
      expect(content).not.toContain("class SimpleCdpSession");
    }
  });
});

describe("detectStorageStatusErrors", () => {
  test("accepts healthy SQLite storage/status payload", () => {
    const res = detectStorageStatusErrors(
      true,
      200,
      JSON.stringify({
        ok: true,
        backend: "sqlite",
        dbBytes: 204800,
        walBytes: 4096,
        maintenance: { state: "idle", hasUnresolvedJournals: false },
        journals: {
          restoreJournalPresent: false,
          resetJournalPresent: false,
          migrationJournalPresent: false,
        },
      }),
    );
    expect(res.ok).toBe(true);
    expect(res.walError).toBe(false);
    expect(res.apiError).toBe(false);
    expect(res.dbBytes).toBe(204800);
    expect(res.walBytes).toBe(4096);
  });

  test("flags structured errors even on HTTP 200", () => {
    const res = detectStorageStatusErrors(
      true,
      200,
      JSON.stringify({
        ok: false,
        backend: "sqlite",
        backupsError: "SQLITE_BUSY: database is locked",
        maintenance: { hasUnresolvedJournals: true },
        journals: { restoreJournalPresent: true },
      }),
    );
    expect(res.ok).toBe(false);
    expect(res.apiError).toBe(true);
    expect(res.walError).toBe(true);
    expect(res.reasons.length).toBeGreaterThanOrEqual(4);
  });

  test("flags non-2xx SQLite lock text and invalid JSON", () => {
    const busy = detectStorageStatusErrors(false, 503, "SQLITE_BUSY: database is locked");
    expect(busy.ok).toBe(false);
    expect(busy.apiError).toBe(true);
    expect(busy.walError).toBe(true);

    const badJson = detectStorageStatusErrors(true, 200, "not-json");
    expect(badJson.ok).toBe(false);
    expect(badJson.apiError).toBe(true);
  });
});

describe("evaluateSoakReport", () => {
  test("passes bounded healthy 8-sample soak", () => {
    const samples = Array.from({ length: 8 }, (_, idx) =>
      makeSample({
        tick: idx + 1,
        serverRamMiB: 80 + (idx % 2),
        browserJsHeapMiB: 12 + (idx % 2) * 0.5,
        browserNodes: 400 + (idx % 3) * 10,
        browserEventListeners: 30 + (idx % 2),
      }),
    );
    const result = evaluateSoakReport({
      samples,
      walErrors: 0,
      apiErrors: 0,
      browserErrors: 0,
      exitCode: 0,
      orphans: 0,
      goalCleanupVerified: true,
      postStopProcMode: "gone",
    });
    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.stats.driftChecked).toBe(true);
  });

  test("fails on RSS/heap/node/listener drift, DB/WAL growth, and error counters", () => {
    const samples = Array.from({ length: 8 }, (_, idx) =>
      makeSample({
        tick: idx + 1,
        serverRamMiB: idx < 2 ? 90 : 260,
        browserJsHeapMiB: idx < 2 ? 10 : 40,
        browserNodes: idx < 2 ? 300 : 1200,
        browserEventListeners: idx < 2 ? 20 : 120,
        dbBytes: idx === 0 ? 100_000 : SOAK_THRESHOLDS.maxDbBytes + 1,
        walBytes: SOAK_THRESHOLDS.maxWalBytes + 1,
      }),
    );
    const result = evaluateSoakReport({
      samples,
      walErrors: 1,
      apiErrors: 1,
      browserErrors: 2,
      exitCode: 1,
      orphans: 1,
    });
    expect(result.ok).toBe(false);
    expect(result.failures.some((f) => f.includes("walErrors"))).toBe(true);
    expect(result.failures.some((f) => f.includes("apiErrors"))).toBe(true);
    expect(result.failures.some((f) => f.includes("browserErrors"))).toBe(true);
    expect(result.failures.some((f) => f.includes("maxServerRamMiB"))).toBe(true);
    expect(result.failures.some((f) => f.includes("serverRamDriftMiB"))).toBe(true);
    expect(result.failures.some((f) => f.includes("browserJsHeapDriftMiB"))).toBe(true);
    expect(result.failures.some((f) => f.includes("browserNodesDrift"))).toBe(true);
    expect(result.failures.some((f) => f.includes("browserListenersDrift"))).toBe(true);
    expect(result.failures.some((f) => f.includes("maxDbBytes"))).toBe(true);
    expect(result.failures.some((f) => f.includes("dbGrowthBytes"))).toBe(true);
    expect(result.failures.some((f) => f.includes("maxWalBytes"))).toBe(true);
  });

  test("rejects failed samples, unsuccessful GC, missing metrics, non-tree fallback, incomplete runs, unverified goal cleanup, and unavailable post-stop mode", () => {
    const samples = Array.from({ length: 8 }, (_, idx) =>
      makeSample({
        tick: idx + 1,
        ok: idx !== 1,
        gcCollected: idx !== 2,
        procCount: idx === 3 ? 1 : 2,
        procMeasurementMode: idx === 4 ? "root_fallback" : "tree",
        browserJsHeapMiB: idx === 5 ? 0 : 12,
        dbBytes: idx === 6 ? 0 : 128 * 1024,
      }),
    );
    const result = evaluateSoakReport({
      samples,
      walErrors: 0,
      apiErrors: 0,
      browserErrors: 0,
      exitCode: 0,
      orphans: 0,
      durationTargetMs: 100_000,
      durationActualMs: 50_000,
      postStopProcMode: "unavailable",
    });
    expect(result.ok).toBe(false);
    expect(result.stats.failedSamples).toBe(1);
    expect(result.stats.gcFailedSamples).toBe(1);
    expect(result.stats.missingMetricSamples).toBe(3);
    expect(result.stats.nonTreeSamples).toBe(1);
    expect(result.failures.some((f) => f.includes("failedSamples"))).toBe(true);
    expect(result.failures.some((f) => f.includes("gcFailedSamples"))).toBe(true);
    expect(result.failures.some((f) => f.includes("missingMetricSamples"))).toBe(true);
    expect(result.failures.some((f) => f.includes("nonTreeSamples"))).toBe(true);
    expect(result.failures.some((f) => f.includes("goalCleanupVerified"))).toBe(true);
    expect(result.failures.some((f) => f.includes("postStopProcMode"))).toBe(true);
    expect(result.failures.some((f) => f.includes("incompleteRun"))).toBe(true);
  });
});

describe("evaluateTunnelSoakReport", () => {
  test("passes complete healthy tunnel soak report", () => {
    const res = evaluateTunnelSoakReport(makeHealthyTunnelReport());
    expect(res.ok).toBe(true);
    expect(res.failures).toEqual([]);
  });

  test("catches missing runCommandFn, stuck pending persist, backup failure, and unverified backoff", () => {
    const res = evaluateTunnelSoakReport(
      makeHealthyTunnelReport({
        cyclesRecovered: 5,
        hookCallCounts: { preflightCalls: 7, spawnCalls: 7, runCommandCalls: 0, probeCalls: 30 },
        backupDeferral: {
          verified: false,
          deferredDuringBackup: false,
          healAttemptsDuringBackup: 1,
          spawnDeltaDuringBackup: 1,
          rescheduledTimerCount: 0,
          rescheduledDelayMs: null,
          recoveredAfterTimer: false,
          backupGenerationId: null,
          backupCountAfter: 0,
          maintenanceStateAfter: "backup",
          hasUnresolvedJournalsAfter: true,
          pendingUrlPersistAfter: true,
        },
        backoffEscalation: { verified: false, observedAttempts: 1, observedDelaysMs: [40] },
      }),
    );
    expect(res.ok).toBe(false);
    expect(res.failures.some((f) => f.includes("cyclesRecovered"))).toBe(true);
    expect(res.failures.some((f) => f.includes("runCommandCalls"))).toBe(true);
    expect(res.failures.some((f) => f.includes("backup deferral"))).toBe(true);
    expect(res.failures.some((f) => f.includes("deferredDuringBackup"))).toBe(true);
    expect(res.failures.some((f) => f.includes("healAttemptsDuringBackup"))).toBe(true);
    expect(res.failures.some((f) => f.includes("spawnDeltaDuringBackup"))).toBe(true);
    expect(res.failures.some((f) => f.includes("rescheduled timer"))).toBe(true);
    expect(res.failures.some((f) => f.includes("recoveredAfterTimer"))).toBe(true);
    expect(res.failures.some((f) => f.includes("maintenanceStateAfter"))).toBe(true);
    expect(res.failures.some((f) => f.includes("hasUnresolvedJournalsAfter"))).toBe(true);
    expect(res.failures.some((f) => f.includes("pendingUrlPersistAfter"))).toBe(true);
    expect(res.failures.some((f) => f.includes("backoff escalation"))).toBe(true);
  });
});
