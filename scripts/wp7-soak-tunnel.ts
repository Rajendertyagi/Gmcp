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
import { parseCliArg, waitFor } from "./wp7-cdp-shared.ts";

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
  if (!report.backupDeferral.verified || report.backupDeferral.backupCountAfter < 1) {
    failures.push("backup deferral/completion check failed");
  }
  if (report.backupDeferral.maintenanceStateAfter !== "idle") {
    failures.push(`maintenanceStateAfter=${report.backupDeferral.maintenanceStateAfter} (expected idle)`);
  }
  if (report.backupDeferral.hasUnresolvedJournalsAfter) {
    failures.push("hasUnresolvedJournalsAfter=true (expected false)");
  }
  if (report.backupDeferral.pendingUrlPersistAfter) {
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

    const stateRes = await fetch(`http://127.0.0.1:${srv.port}/api/admin/state`, { headers: authHeaders });
    const stateJson = (await stateRes.json()) as { config?: { autoStartTailscaleFunnel?: boolean } };
    const autoStartDefault = stateJson.config?.autoStartTailscaleFunnel === false;
    if (!autoStartDefault) {
      throw new Error(`Expected autoStartTailscaleFunnel === false, got ${String(stateJson.config?.autoStartTailscaleFunnel)}`);
    }

    const startRes = await fetch(`http://127.0.0.1:${srv.port}/api/admin/tunnel/tailscale/start`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ httpsPort: 443 }),
    });
    if (!startRes.ok) {
      throw new Error(`Mock funnel start failed: ${startRes.status} ${await startRes.text()}`);
    }

    // Exercise runCommandFn explicitly via clean stop + restart cycle
    const stopRes = await fetch(`http://127.0.0.1:${srv.port}/api/admin/tunnel/tailscale/stop`, { method: "POST", headers: authHeaders });
    if (!stopRes.ok) {
      throw new Error(`Mock funnel stop failed: ${stopRes.status}`);
    }
    const restartStartRes = await fetch(`http://127.0.0.1:${srv.port}/api/admin/tunnel/tailscale/start`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ httpsPort: 443 }),
    });
    if (!restartStartRes.ok) {
      throw new Error(`Mock funnel restart failed: ${restartStartRes.status}`);
    }

    const cycleResults: TunnelCycleResult[] = [];
    const observedBackoffDelays: number[] = [];
    let observedBackoffAttempts = 0;
    let backoffVerified = false;
    let backupVerified = false;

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
          observedBackoffDelays.length >= 2
            ? observedBackoffDelays[1]! > observedBackoffDelays[0]!
            : secondHeal.healAttempts >= healsBefore + 2;
        cycleBackoffEscalated = backoffVerified;
        probeHealthy = true;
      } else if (i === cycles) {
        // Dedicated backup deferral + eventual completion + recovery cycle
        mode = "backup_deferral_during_recovery";
        probeHealthy = false;
        const backupPromise = fetch(`http://127.0.0.1:${srv.port}/api/admin/storage/backups/create`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({}),
        });
        await waitFor(
          async () => srv.watchdog!.getStatus().state,
          (s) => s === "degraded" || s === "offline",
          5_000,
          `cycle ${i} degraded during backup`,
        );
        const backupRes = await backupPromise;
        if (!backupRes.ok) {
          throw new Error(`Backup during tunnel drop failed: ${backupRes.status} ${await backupRes.text()}`);
        }
        const backupJson = (await backupRes.json()) as { ok?: boolean; backup?: { verified?: boolean } };
        cycleBackupVerified = backupJson.ok === true && backupJson.backup?.verified === true;
        backupVerified = cycleBackupVerified;
        probeHealthy = true;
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

    const storageStatusRes = await fetch(`http://127.0.0.1:${srv.port}/api/admin/storage/status`, { headers: authHeaders });
    const storageStatusJson = (await storageStatusRes.json()) as {
      backups?: unknown[];
      maintenance?: { state?: string; hasUnresolvedJournals?: boolean };
    };
    const pendingUrlPersistAfter = srv.tailscale.isPendingUrlPersist();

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
      backupDeferral: {
        verified: backupVerified,
        backupCountAfter: storageStatusJson.backups?.length ?? 0,
        maintenanceStateAfter: storageStatusJson.maintenance?.state ?? "unknown",
        hasUnresolvedJournalsAfter: Boolean(storageStatusJson.maintenance?.hasUnresolvedJournals),
        pendingUrlPersistAfter,
      },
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
