/**
 * WP7-D Gate G13a-2 — Isolated In-Process Tunnel-Drop Recovery Soak
 *
 * Exercises startGmcpServer() directly against a temp GMCP_DATA_DIR and ephemeral port
 * with autoStartTailscaleFunnel: false and fully mocked preflightFn / spawnFn / runCommandFn / probeFn.
 * Zero real Tailscale binary invocations and zero production Tunnel/DB/binary touch.
 *
 * Usage:
 *   bun run scripts/wp7-soak-tunnel.ts [--cycles 5] [--out docs/WP7_TUNNEL_SOAK_REPORT.json]
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startGmcpServer } from "../src/server.ts";
import type { ManagedFunnelProcess } from "../src/tunnel/tailscale.ts";

function parseArg(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  if (idx === -1) return undefined;
  return process.argv[idx + 1];
}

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

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, timeoutMs = 10_000, label = "condition"): Promise<T> {
  const start = Date.now();
  let last!: T;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (pred(last)) return last;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label} (last=${JSON.stringify(last)})`);
}

async function main() {
  const cycles = Math.max(2, Number(parseArg("--cycles") ?? "5"));
  const outPath = parseArg("--out");
  const mockHost = "gmcp-soak.tailnet-mock.ts.net";
  const mockUrl = ["https", "://", mockHost].join("");
  const workDir = mkdtempSync(join(tmpdir(), "gmcp-wp7-tunnel-soak-"));

  let preflightCalls = 0;
  let spawnCalls = 0;
  let runCommandCalls = 0;
  let probeCalls = 0;
  let probeHealthy = true;
  let currentFakeProc: ReturnType<typeof makeMockFunnelProcess> | null = null;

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
        currentFakeProc = makeMockFunnelProcess(mockUrl);
        return currentFakeProc.proc;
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
      backoffScheduleMs: [40, 80, 120],
      jitterRatio: 0,
      postRestartVerifyDelayMs: 40,
      stableHealthResetMs: 120,
      probeFn: async (publicBaseUrl, expectedInstanceId) => {
        probeCalls += 1;
        if (!probeHealthy) {
          return {
            ok: false,
            checkedUrl: `${publicBaseUrl}/health`,
            instanceId: expectedInstanceId,
            error: "Simulated tunnel drop",
            checkedAt: new Date().toISOString(),
          };
        }
        return {
          ok: true,
          checkedUrl: `${publicBaseUrl}/health`,
          instanceId: expectedInstanceId,
          checkedAt: new Date().toISOString(),
        };
      },
    },
  });

  if (!srv || !srv.runtime || !srv.tailscale || !srv.watchdog) {
    throw new Error("Server failed to start with runtime, tailscale, and watchdog handles");
  }

  try {
    const adminToken = await srv.runtime.stores.tokens.getAdminToken();
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    const stateRes = await fetch(`http://127.0.0.1:${srv.port}/api/admin/state`, { headers: authHeaders });
    const stateJson = (await stateRes.json()) as { config?: { autoStartTailscaleFunnel?: boolean } };
    if (stateJson.config?.autoStartTailscaleFunnel !== false) {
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

    const cycleResults: Array<{
      cycle: number;
      mode: string;
      spawnDelta: number;
      recoveredState: string;
      healAttemptsAfter: number;
      durationMs: number;
    }> = [];

    for (let i = 1; i <= cycles; i++) {
      const t0 = performance.now();
      const spawnsBefore = spawnCalls;
      const healsBefore = srv.watchdog.getStatus().healAttempts;

      if (i % 2 === 1) {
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
        currentFakeProc?.triggerCrash(1);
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
      cycleResults.push({
        cycle: i,
        mode: i % 2 === 1 ? "zombie_probe_drop" : "unexpected_process_crash",
        spawnDelta: spawnCalls - spawnsBefore,
        recoveredState: recovered.state,
        healAttemptsAfter: afterReset.healAttempts,
        durationMs: Math.round(performance.now() - t0),
      });
    }

    const report = {
      ok: true,
      gate: "G13a-2",
      recordedAt: new Date().toISOString(),
      isolated: true,
      autoStartTailscaleFunnelDefault: false,
      cyclesRequested: cycles,
      cyclesRecovered: cycleResults.length,
      hookCallCounts: {
        preflightCalls,
        spawnCalls,
        runCommandCalls,
        probeCalls,
      },
      finalWatchdogState: srv.watchdog.getStatus(),
      cycleResults,
    };

    const jsonText = JSON.stringify(report, null, 2);
    if (outPath) {
      writeFileSync(resolve(outPath), `${jsonText}\n`, "utf8");
    }
    console.log(jsonText);
  } finally {
    await srv.stop("wp7-soak-tunnel-done");
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore Windows temp cleanup locks
    }
  }
}

await main();
