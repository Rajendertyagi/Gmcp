/**
 * WP7-D Gate G13a-2 — Isolated In-Process Tunnel-Drop Recovery & Backup-Deferral Soak
 *
 * Exercises startGmcpServer() directly against a temp GMCP_DATA_DIR and ephemeral port
 * with autoStartTailscaleFunnel: false and fully mocked preflightFn / spawnFn / runCommandFn / probeFn.
 * Zero real Tailscale binary invocations and zero production Tunnel/DB/binary touch.
 *
 * Covers:
 *   - zombie_probe_drop (alternating odd cycles)
 *   - unexpected_process_crash (alternating even cycles)
 *   - cli_ok_health_fail_backoff (escalating backoff across consecutive failed probes)
 *   - backup_deferral_during_recovery (real backup triggered alongside tunnel drop;
 *     verifies eventual completion, zero stuck pending URL persist flags, zero unresolved
 *     journals, and automatic recovery to healthy)
 *   - runCommandFn hook verification via GET /api/admin/tunnel/tailscale/status
 *
 * Usage:
 *   bun run scripts/wp7-soak-tunnel.ts [--cycles 6] [--out docs/WP7_TUNNEL_SOAK_REPORT.json]
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startGmcpServer } from "../src/server.ts";
import type { ManagedFunnelProcess } from "../src/tunnel/tailscale.ts";
import { fetchWithTimeout, parseCliArg, waitFor } from "./wp7-cdp-shared.ts";

function makeFakeStream(text: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

function makeMockFunnelProcess(url: string): { proc: ManagedFunnelProcess; triggerCrash: (code: number) => void } {
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((r) => {
    resolveExit = r;
  });
  let closed = false;
  const proc: ManagedFunnelProcess = {
    pid: 90000 + Math.floor(Math.random() * 9000),
    stdout: makeFakeStream(`Available on the internet:\n${url}\n`),
    stderr: makeFakeStream(""),
    exited,
    kill() {
      if (!closed) {
        closed = true;
        resolveExit(0);
      }
    },
  };
  return {
    proc,
    triggerCrash(code: number) {
      if (!closed) {
        closed = true;
        resolveExit(code);
      }
    },
  };
}

export interface TunnelCycleResult {
  cycle: number;
  mode: string;
  spawnDelta: number;
  recoveredState: string;
  healAttemptsAfter: number;
  durationMs: number;
  backupVerified?: boolean;
  pendingUrlPersistAfter?: boolean;
  backoffEscalated?: boolean;
}

export interface TunnelSoakReport {
  ok: boolean;
  gate: "G13a-2";
  recordedAt: string;
  isolated: boolean;
  autoStartTailscaleFunnelDefault: boolean;
  cyclesRequested: number;
  cyclesRecovered: number;
  hookCallCounts: {
    preflightCalls: number;
    spawnCalls: number;
    runCommandCalls: number;
    probeCalls: number;
  };
  backupDeferral: {
    verified: boolean;
    deferredDuringBackup: boolean;
    healAttemptsDuringBackup: number;
    spawnDeltaDuringBackup: number;
    rescheduledTimerCount: number;
    rescheduledDelayMs: number | null;
    recoveredAfterTimer: boolean;
    backupGenerationId: string | null;
    backupCountAfter: number;
    maintenanceStateAfter: string;
    hasUnresolvedJournalsAfter: boolean;
    pendingUrlPersistAfter: boolean;
  };
  backoffEscalation: {
    verified: boolean;
    observedAttempts: number;
    observedDelaysMs: number[];
  };
  finalWatchdogState: {
    state: string;
    recovering: boolean;
    consecutiveFailures: number;
    healAttempts: number;
  };
  cycleResults: TunnelCycleResult[];
  failures: string[];
}

export function evaluateTunnelSoakReport(report: Omit<TunnelSoakReport, "ok" | "failures">): { ok: boolean; failures: string[] } {
  const failures: string[] = [];
  if (report.autoStartTailscaleFunnelDefault !== false) {
    failures.push(`autoStartTailscaleFunnelDefault=${String(report.autoStartTailscaleFunnelDefault)} (expected false)`);
  }
  if (report.cyclesRecovered !== report.cyclesRequested) {
    failures.push(`cyclesRecovered=${report.cyclesRecovered} !== cyclesRequested=${report.cyclesRequested}`);
  }
  if (report.hookCallCounts.runCommandCalls < 1) {
    failures.push(`runCommandCalls=${report.hookCallCounts.runCommandCalls} (expected >= 1)`);
  }
  if (report.hookCallCounts.preflightCalls < 1) {
    failures.push(`preflightCalls=${report.hookCallCounts.preflightCalls} (expected >= 1)`);
  }
  if (report.hookCallCounts.spawnCalls < 1) {
    failures.push(`spawnCalls=${report.hookCallCounts.spawnCalls} (expected >= 1)`);
  }
  if (report.hookCallCounts.probeCalls < 1) {
    failures.push(`probeCalls=${report.hookCallCounts.probeCalls} (expected >= 1)`);
  }
  const bd = report.backupDeferral;
  if (!bd.verified || bd.backupCountAfter < 1 || !bd.backupGenerationId) {
    failures.push("backup deferral/completion check failed");
  }
  if (!bd.deferredDuringBackup) {
    failures.push("deferredDuringBackup=false (recovery was not proven deferred during backup_running)");
  }
  if (bd.healAttemptsDuringBackup !== 0) {
    failures.push(`healAttemptsDuringBackup=${bd.healAttemptsDuringBackup} (expected 0)`);
  }
  if (bd.spawnDeltaDuringBackup !== 0) {
    failures.push(`spawnDeltaDuringBackup=${bd.spawnDeltaDuringBackup} (expected 0)`);
  }
  if (bd.rescheduledTimerCount < 1 || bd.rescheduledDelayMs === null || bd.rescheduledDelayMs > 5_000) {
    failures.push(`invalid rescheduled timer after backup deferral: count=${bd.rescheduledTimerCount}, delayMs=${String(bd.rescheduledDelayMs)}`);
  }
  if (!bd.recoveredAfterTimer) {
    failures.push("recoveredAfterTimer=false (expected automatic recovery when follow-up timer fired)");
  }
  if (bd.maintenanceStateAfter !== "idle") {
    failures.push(`maintenanceStateAfter=${bd.maintenanceStateAfter} (expected idle)`);
  }
  if (bd.hasUnresolvedJournalsAfter) {
    failures.push("hasUnresolvedJournalsAfter=true (expected false)");
  }
  if (bd.pendingUrlPersistAfter) {
    failures.push("pendingUrlPersistAfter=true (expected false)");
  }
  if (!report.backoffEscalation.verified) {
    failures.push("CLI-ok/health-fail backoff escalation not verified");
  }
  if (
    report.finalWatchdogState.state !== "healthy" ||
    report.finalWatchdogState.recovering ||
    report.finalWatchdogState.consecutiveFailures !== 0
  ) {
    failures.push(`finalWatchdogState unhealthy: ${JSON.stringify(report.finalWatchdogState)}`);
  }
  return { ok: failures.length === 0, failures };
}

async function main() {
  const cycles = Math.max(4, Number(parseCliArg("--cycles") ?? "6"));
  const outPath = parseCliArg("--out");
  const mockHost = "gmcp-soak.tailnet-mock.ts.net";
  const mockUrl = ["https", "://", mockHost].join("");
  const workDir = mkdtempSync(join(tmpdir(), "gmcp-wp7-tunnel-soak-"));

  let preflightCalls = 0;
  let spawnCalls = 0;
  let runCommandCalls = 0;
  let probeCalls = 0;
  let probeHealthy = true;
  const mockState: { currentFakeProc: ReturnType<typeof makeMockFunnelProcess> | null } = {
    currentFakeProc: null,
  };

  const srv = await startGmcpServer({
    dataDir: workDir,
    portOverride: 0,
    disableBrowserOpen: true,
    registerSignalHandlers: false,
    disableBackgroundServices: false,
    logger: () => {},
    tailscaleOptions: {
      startupTimeoutMs: 3_000,
      preflightFn: async () => {
        preflightCalls += 1;
        return {
          installed: true,
          binPath: "mock-tailscale",
          backendState: "Running",
          ready: true,
          detail: "mock-ready",
        };
      },
      spawnFn: () => {
        spawnCalls += 1;
        mockState.currentFakeProc = makeMockFunnelProcess(mockUrl);
        return mockState.currentFakeProc.proc;
      },
      runCommandFn: async (_bin, args) => {
        runCommandCalls += 1;
        if (args.includes("status") && args.includes("--json")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              BackendState: "Running",
              Self: { DNSName: `${mockHost}.` },
              AllowFunnel: { [`${mockHost}:443`]: true },
              Web: {
                [`${mockHost}:443`]: {
                  Handlers: { "/": { Proxy: `http://127.0.0.1:${srv?.port ?? 0}` } },
                },
              },
            }),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
    watchdogOptions: {
      initialDelayMs: 20,
      intervalMs: 40,
      probeTimeoutMs: 500,
      backoffScheduleMs: [1000, 1500, 2000],
      jitterRatio: 0,
      postRestartVerifyDelayMs: 40,
      stableHealthResetMs: 120,
      probeFn: async (publicBaseUrl, expectedInstanceId) => {
        probeCalls += 1;
        if (!probeHealthy) {
          return {
            configured: true,
            ok: false,
            checkedUrl: `${publicBaseUrl}/health`,
            instanceId: expectedInstanceId,
            error: "Simulated tunnel drop",
            checkedAt: new Date().toISOString(),
          };
        }
        return {
          configured: true,
          ok: true,
          checkedUrl: `${publicBaseUrl}/health`,
          instanceId: expectedInstanceId,
          checkedAt: new Date().toISOString(),
        };
      },
    },
  });

  if (!srv || !srv.runtime || !srv.tailscale || !srv.watchdog || !srv.maintenance) {
    throw new Error("Server failed to start with runtime, tailscale, watchdog, and maintenance handles");
  }

  try {
    const adminToken = await srv.runtime.stores.tokens.getAdminToken();
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    const stateRes = await fetchWithTimeout(`http://127.0.0.1:${srv.port}/api/admin/state`, { headers: authHeaders }, 10_000);
    const stateJson = (await stateRes.json()) as { config?: { autoStartTailscaleFunnel?: boolean } };
    const autoStartDefault = stateJson.config?.autoStartTailscaleFunnel === false;
    if (!autoStartDefault) {
      throw new Error(`Expected autoStartTailscaleFunnel === false, got ${String(stateJson.config?.autoStartTailscaleFunnel)}`);
    }

    const startRes = await fetchWithTimeout(`http://127.0.0.1:${srv.port}/api/admin/tunnel/tailscale/start`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ httpsPort: 443 }),
    }, 10_000);
    if (!startRes.ok) {
      throw new Error(`Mock funnel start failed: ${startRes.status} ${await startRes.text()}`);
    }

    // Exercise runCommandFn explicitly via clean stop + restart cycle
    const stopRes = await fetchWithTimeout(`http://127.0.0.1:${srv.port}/api/admin/tunnel/tailscale/stop`, { method: "POST", headers: authHeaders }, 10_000);
    if (!stopRes.ok) {
      throw new Error(`Mock funnel stop failed: ${stopRes.status}`);
    }
    const restartStartRes = await fetchWithTimeout(`http://127.0.0.1:${srv.port}/api/admin/tunnel/tailscale/start`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ httpsPort: 443 }),
    }, 10_000);
    if (!restartStartRes.ok) {
      throw new Error(`Mock funnel restart failed: ${restartStartRes.status}`);
    }

    const cycleResults: TunnelCycleResult[] = [];
    const observedBackoffDelays: number[] = [];
    let observedBackoffAttempts = 0;
    let backoffVerified = false;
    let g9BackupDeferralResult: TunnelSoakReport["backupDeferral"] = {
      verified: false,
      deferredDuringBackup: false,
      healAttemptsDuringBackup: -1,
      spawnDeltaDuringBackup: -1,
      rescheduledTimerCount: 0,
      rescheduledDelayMs: null,
      recoveredAfterTimer: false,
      backupGenerationId: null,
      backupCountAfter: 0,
      maintenanceStateAfter: "not_run",
      hasUnresolvedJournalsAfter: true,
      pendingUrlPersistAfter: true,
    };

    for (let i = 1; i <= cycles; i++) {
      const t0 = performance.now();
      const spawnsBefore = spawnCalls;
      const healsBefore = srv.watchdog.getStatus().healAttempts;
      let mode = i % 2 === 1 ? "zombie_probe_drop" : "unexpected_process_crash";
      let cycleBackupVerified: boolean | undefined;
      let cycleBackoffEscalated: boolean | undefined;

      if (i === cycles - 1) {
        // Dedicated CLI-ok / health-fail escalating backoff cycle
        mode = "cli_ok_health_fail_backoff";
        probeHealthy = false;
        const firstHeal = await waitFor(
          async () => srv.watchdog!.getStatus(),
          (st) => st.healAttempts >= healsBefore + 1,
          5_000,
          `cycle ${i} first failed heal`,
        );
        if (typeof firstHeal.nextRetryDelayMs === "number") observedBackoffDelays.push(firstHeal.nextRetryDelayMs);

        const secondHeal = await waitFor(
          async () => srv.watchdog!.getStatus(),
          (st) => st.healAttempts >= healsBefore + 2,
          5_000,
          `cycle ${i} second failed heal`,
        );
        if (typeof secondHeal.nextRetryDelayMs === "number") observedBackoffDelays.push(secondHeal.nextRetryDelayMs);
        observedBackoffAttempts = secondHeal.healAttempts;
        backoffVerified =
          observedBackoffDelays.length >= 2 && observedBackoffDelays[1]! > observedBackoffDelays[0]!;
        cycleBackoffEscalated = backoffVerified;
        probeHealthy = true;
      } else if (i === cycles) {
        // Dedicated deterministic G9 backup-deferral proof (reusing tests/lifecycle-recovery.test.ts G9 pattern)
        mode = "backup_deferral_during_recovery";
        const g9Dir = mkdtempSync(join(tmpdir(), "gmcp-wp7-g9-defer-"));
        const g9Scheduled: Array<{ cb: () => void; delayMs: number; cleared: boolean }> = [];
        let g9SpawnCount = 0;
        let g9ProbeHealthy = true;
        const g9Srv = await startGmcpServer({
          dataDir: g9Dir,
          portOverride: 0,
          disableBackgroundServices: false,
          disableBrowserOpen: true,
          registerSignalHandlers: false,
          logger: () => {},
          tailscaleOptions: {
            preflightFn: async () => ({
              installed: true,
              binPath: "mock-tailscale",
              backendState: "Running",
              ready: true,
              detail: "ready",
            }),
            spawnFn: () => {
              g9SpawnCount += 1;
              return makeMockFunnelProcess(mockUrl).proc;
            },
            runCommandFn: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
          },
          watchdogOptions: {
            initialDelayMs: 60_000,
            intervalMs: 60_000,
            postRestartVerifyDelayMs: 5_000,
            scheduleFn: (cb, delayMs) => {
              const entry = { cb, delayMs, cleared: false };
              g9Scheduled.push(entry);
              return entry;
            },
            clearScheduleFn: (handle) => {
              (handle as { cleared: boolean }).cleared = true;
            },
            probeFn: async (publicBaseUrl, expectedInstanceId) =>
              g9ProbeHealthy
                ? { configured: true, ok: true, checkedUrl: `${publicBaseUrl}/health`, instanceId: expectedInstanceId, checkedAt: new Date().toISOString() }
                : { configured: true, ok: false, checkedUrl: `${publicBaseUrl}/health`, instanceId: expectedInstanceId, error: "502 bad gateway", checkedAt: new Date().toISOString() },
          },
        });
        if (!g9Srv || !g9Srv.runtime || !g9Srv.tailscale || !g9Srv.watchdog || !g9Srv.maintenance) {
          throw new Error("G9 deterministic backup-deferral server failed to initialize");
        }
        try {
          const g9Token = await g9Srv.maintenance.runDbOperation(() => g9Srv.runtime!.stores.tokens.getAdminToken());
          const g9Headers = { "content-type": "application/json", authorization: `Bearer ${g9Token}` };
          const g9Start = await fetchWithTimeout(`http://127.0.0.1:${g9Srv.port}/api/admin/tunnel/tailscale/start`, {
            method: "POST",
            headers: g9Headers,
            body: JSON.stringify({ httpsPort: 443 }),
          }, 10_000);
          if (!g9Start.ok) throw new Error(`G9 start failed: ${g9Start.status}`);

          // 1st failure -> degraded
          g9ProbeHealthy = false;
          await g9Srv.watchdog.resetAndProbe();
          const spawnsBeforeBackup = g9SpawnCount;

          // Start real backup -> enters backup_running synchronously on first microtask
          const backupPromise = g9Srv.maintenance.createBackup("manual");
          await Promise.resolve();
          const stateDuringBackup = g9Srv.maintenance.getState();
          if (stateDuringBackup !== "backup_running") {
            throw new Error(`Expected backup_running during createBackup, got ${stateDuringBackup}`);
          }

          // 2nd failure during backup_running MUST defer recovery and keep a follow-up timer scheduled
          const deferredStatus = await g9Srv.watchdog.probeNow();
          const spawnsAfterDeferredProbe = g9SpawnCount;
          const activeTimersAfterBackup = g9Scheduled.filter((t) => !t.cleared);
          const backupResult = await backupPromise;

          const deferredOk = Boolean(deferredStatus.lastHealResult?.includes("deferred"));
          const healAttemptsDuring = deferredStatus.healAttempts;
          const spawnDeltaDuring = spawnsAfterDeferredProbe - spawnsBeforeBackup;
          const timerDelayMs = activeTimersAfterBackup[0]?.delayMs ?? null;

          // Fire the rescheduled timer now that backup completed -> MUST recover automatically!
          let recoveredAfterTimer = false;
          if (activeTimersAfterBackup.length > 0) {
            const nextTimer = activeTimersAfterBackup[0]!;
            nextTimer.cleared = true;
            nextTimer.cb();
            await waitFor(async () => g9SpawnCount, (c) => c === spawnsBeforeBackup + 1, 3_000, "G9 recovery after timer");
            recoveredAfterTimer = g9Srv.tailscale.isRunning();
          }

          const g9StatusRes = await fetchWithTimeout(`http://127.0.0.1:${g9Srv.port}/api/admin/storage/status`, { headers: g9Headers }, 10_000);
          const g9StatusJson = (await g9StatusRes.json()) as {
            backups?: unknown[];
            maintenance?: { state?: string; hasUnresolvedJournals?: boolean };
          };
          g9BackupDeferralResult = {
            verified: Boolean(backupResult.manifest.generationId),
            deferredDuringBackup: deferredOk,
            healAttemptsDuringBackup: healAttemptsDuring,
            spawnDeltaDuringBackup: spawnDeltaDuring,
            rescheduledTimerCount: activeTimersAfterBackup.length,
            rescheduledDelayMs: timerDelayMs,
            recoveredAfterTimer,
            backupGenerationId: backupResult.manifest.generationId ?? null,
            backupCountAfter: g9StatusJson.backups?.length ?? 0,
            maintenanceStateAfter: g9StatusJson.maintenance?.state ?? "unknown",
            hasUnresolvedJournalsAfter: Boolean(g9StatusJson.maintenance?.hasUnresolvedJournals),
            pendingUrlPersistAfter: g9Srv.tailscale.isPendingUrlPersist(),
          };
          cycleBackupVerified = g9BackupDeferralResult.verified && g9BackupDeferralResult.deferredDuringBackup && g9BackupDeferralResult.recoveredAfterTimer;
          probeHealthy = true;
        } finally {
          await g9Srv.stop("wp7-g9-defer-done");
          try {
            rmSync(g9Dir, { recursive: true, force: true });
          } catch {
            // ignore Windows cleanup lock
          }
        }
      } else if (i % 2 === 1) {
        probeHealthy = false;
        await waitFor(
          async () => srv.watchdog!.getStatus().state,
          (s) => s === "degraded" || s === "offline",
          5_000,
          `cycle ${i} degraded/offline`,
        );
        await waitFor(
          async () => srv.watchdog!.getStatus().healAttempts,
          (h) => h > healsBefore,
          5_000,
          `cycle ${i} heal attempt`,
        );
        probeHealthy = true;
      } else {
        mockState.currentFakeProc?.triggerCrash(1);
        probeHealthy = false;
        await waitFor(
          async () => srv.watchdog!.getStatus().healAttempts,
          (h) => h > healsBefore,
          5_000,
          `cycle ${i} crash heal attempt`,
        );
        probeHealthy = true;
      }

      const recovered = await waitFor(
        async () => srv.watchdog!.getStatus(),
        (st) => st.state === "healthy" && !st.recovering && st.consecutiveFailures === 0,
        5_000,
        `cycle ${i} recovery to healthy`,
      );

      await Bun.sleep(160);
      const afterReset = srv.watchdog.getStatus();
      const cyclePendingUrlPersistAfter = srv.tailscale.isPendingUrlPersist();

      cycleResults.push({
        cycle: i,
        mode,
        spawnDelta: spawnCalls - spawnsBefore,
        recoveredState: recovered.state,
        healAttemptsAfter: afterReset.healAttempts,
        durationMs: Math.round(performance.now() - t0),
        ...(cycleBackupVerified !== undefined ? { backupVerified: cycleBackupVerified } : {}),
        ...(mode === "backup_deferral_during_recovery" ? { pendingUrlPersistAfter: cyclePendingUrlPersistAfter } : {}),
        ...(cycleBackoffEscalated !== undefined ? { backoffEscalated: cycleBackoffEscalated } : {}),
      });
    }

    const baseReport: Omit<TunnelSoakReport, "ok" | "failures"> = {
      gate: "G13a-2",
      recordedAt: new Date().toISOString(),
      isolated: true,
      autoStartTailscaleFunnelDefault: !autoStartDefault ? true : false,
      cyclesRequested: cycles,
      cyclesRecovered: cycleResults.length,
      hookCallCounts: {
        preflightCalls,
        spawnCalls,
        runCommandCalls,
        probeCalls,
      },
      backupDeferral: g9BackupDeferralResult,
      backoffEscalation: {
        verified: backoffVerified,
        observedAttempts: observedBackoffAttempts,
        observedDelaysMs: observedBackoffDelays,
      },
      finalWatchdogState: {
        state: srv.watchdog.getStatus().state,
        recovering: srv.watchdog.getStatus().recovering,
        consecutiveFailures: srv.watchdog.getStatus().consecutiveFailures,
        healAttempts: srv.watchdog.getStatus().healAttempts,
      },
      cycleResults,
    };

    const evaluation = evaluateTunnelSoakReport(baseReport);
    const report: TunnelSoakReport = {
      ok: evaluation.ok,
      ...baseReport,
      failures: evaluation.failures,
    };

    const jsonText = JSON.stringify(report, null, 2);
    if (outPath) {
      writeFileSync(resolve(outPath), `${jsonText}\n`, "utf8");
    }
    console.log(jsonText);
    if (!evaluation.ok) {
      process.exitCode = 1;
    }
  } finally {
    await srv.stop("wp7-soak-tunnel-done");
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore Windows temp cleanup locks
    }
  }
}

if (import.meta.main) {
  await main();
}
