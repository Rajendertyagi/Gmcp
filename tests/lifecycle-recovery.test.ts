import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { LIMIT_SPECS } from "../src/config.ts";
import { startGmcpServer, type GmcpServerHandle } from "../src/server.ts";
import { BackupRestoreError } from "../src/store/backup.ts";
import { acquireDataDirLock } from "../src/store/database.ts";
import { getCrashLogPath, RESTART_EXIT_CODE, runSupervised } from "../src/ops/supervisor.ts";
import { waitForPortAvailable } from "../src/ops/restart-policy.ts";
import { checkPublicHealth } from "../src/tunnel/health-check.ts";
import {
  inspectFunnelOwnerForPort,
  TailscaleFunnelController,
  type ManagedFunnelProcess,
} from "../src/tunnel/tailscale.ts";
import {
  computeBackoffDelayMs,
  RECOVERY_BACKOFF_MS,
  RECOVERY_MAX_BACKOFF_MS,
  TunnelWatchdog,
} from "../src/tunnel/watchdog.ts";

const tempDirs: string[] = [];
const handles: GmcpServerHandle[] = [];
const openServers: net.Server[] = [];

const TS_SUFFIX = ["ts", "net"].join(".");
const makeTsHost = (label: string) => `${label}.${TS_SUFFIX}`;
const makeHttps = (host: string) => ["https", "://", host].join("");
const makeHttp = (hostPort: string) => ["http", "://", hostPort].join("");

function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix)).then((dir) => {
    tempDirs.push(dir);
    return dir;
  });
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 4_000, stepMs = 25): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await Bun.sleep(stepMs);
  }
  return pred();
}

afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop();
    if (h) await h.stop("test_cleanup").catch(() => {});
  }
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("WP6 Lifecycle, Tunnel Auto-Recovery & Curated Settings (G1-G11)", () => {
  test("G1: graceful shutdown drains active DB op, cancels in-flight production tunnel restart, and releases lock", async () => {
    const dataDir = await makeTempDir("gmcp-wp6-g1-");
    const initialTsUrl = makeHttps(makeTsHost("g1-prod"));
    let spawnCount = 0;
    let recoveryProcKilled = false;
    let secondSpawnEntered!: () => void;
    const secondSpawnEnteredPromise = new Promise<void>((r) => {
      secondSpawnEntered = r;
    });

    const h = await startGmcpServer({
      dataDir,
      portOverride: 0,
      disableBackgroundServices: false,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      logger: () => {},
      tailscaleOptions: {
        preflightFn: async () => ({
          installed: true,
          binPath: "tailscale",
          backendState: "Running",
          ready: true,
          detail: "ready",
        }),
        spawnFn: (): ManagedFunnelProcess => {
          spawnCount += 1;
          if (spawnCount === 1) {
            let resolveFirst!: (code: number) => void;
            return {
              stdout: new ReadableStream<Uint8Array>({
                start(c) {
                  c.enqueue(new TextEncoder().encode(`Available on ${initialTsUrl}/\n`));
                },
              }),
              stderr: new ReadableStream<Uint8Array>({ start() {} }),
              exited: new Promise<number>((r) => {
                resolveFirst = r;
              }),
              kill() {
                resolveFirst(0);
              },
            };
          }
          secondSpawnEntered();
          let resolveSecond!: (code: number) => void;
          return {
            stdout: new ReadableStream<Uint8Array>({ start() {} }),
            stderr: new ReadableStream<Uint8Array>({ start() {} }),
            exited: new Promise<number>((r) => {
              resolveSecond = r;
            }),
            kill() {
              recoveryProcKilled = true;
              resolveSecond(1);
            },
          };
        },
        runCommandFn: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
      },
      watchdogOptions: {
        initialDelayMs: 60_000,
        intervalMs: 60_000,
        probeFn: async () => ({ configured: true, ok: false, reason: "unreachable" }),
      },
    });
    expect(h).not.toBeNull();
    handles.push(h!);

    const adminToken = await h!.maintenance.runDbOperation(() => h!.runtime!.stores.tokens.getAdminToken());
    const headers = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    // Start managed Funnel via the real HTTP route so production wiring owns it.
    const startRes = await fetch(`${h!.url}/api/admin/tunnel/tailscale/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ httpsPort: 443 }),
    });
    expect(startRes.status).toBe(200);
    expect(h!.runtime!.config.publicBaseUrl).toBe(initialTsUrl);

    // Hold an active DB op to verify graceful drain waits for it before closing SQLite.
    let releaseDbOp!: () => void;
    let dbOpEntered!: () => void;
    const dbEnteredPromise = new Promise<void>((r) => {
      dbOpEntered = r;
    });
    const dbHoldPromise = new Promise<void>((r) => {
      releaseDbOp = r;
    });
    let dbCompletedBeforeClose = false;
    const dbOp = h!.maintenance.runDbOperation(async () => {
      dbOpEntered();
      await dbHoldPromise;
      dbCompletedBeforeClose = h!.maintenance.getDatabase() !== null;
      return "done";
    });
    await dbEnteredPromise;

    // Trigger real production watchdog recovery (1st failure = degraded, 2nd = offline + heal).
    await h!.watchdog!.resetAndProbe();
    const healProbe = h!.watchdog!.probeNow();
    await secondSpawnEnteredPromise;
    await Promise.resolve();

    // Initiate real server shutdown while both DB op and Funnel recovery are in flight.
    const serverStopPromise = h!.stop("test_g1_shutdown");
    await healProbe;
    releaseDbOp();
    await dbOp;
    await serverStopPromise;

    expect(recoveryProcKilled).toBe(true);
    expect(h!.runtime!.config.publicBaseUrl).toBe(initialTsUrl);
    expect(dbCompletedBeforeClose).toBe(true);
    const reacquired = acquireDataDirLock(dataDir);
    expect(reacquired.held).toBe(true);
    reacquired.release();
  });

  test("G2: Job Object startup IPC barrier (P1-1), tree cleanup, barrier timeout, and safe degraded fallback (P1-2)", async () => {
    const dataDir = await makeTempDir("gmcp-wp6-g2-");

    if (process.platform === "win32") {
      const pidFile = path.join(dataDir, "pids.json");
      const orderFile = path.join(dataDir, "order.txt");

      const workerScript = `
        const fs = require("node:fs");
        const orderFile = ${JSON.stringify(orderFile)};
        const pidFile = ${JSON.stringify(pidFile)};
        const mode = process.env.GMCP_TEST_MODE || "graceful";
        fs.appendFileSync(orderFile, "boot_wait\\n");
        process.on("message", (msg) => {
          if (msg && msg.type === "gmcp:job_assigned") {
            fs.appendFileSync(orderFile, "job_assigned:" + String(Boolean(msg.jobAttached)) + "\\n");
            const grand = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60000)"], { stdio: ["ignore", "ignore", "ignore"] });
            const child = Bun.spawn(["cmd.exe", "/c", "ping", "-n", "60", "127.0.0.1"], { stdio: ["ignore", "ignore", "ignore"], windowsHide: true });
            fs.writeFileSync(pidFile, JSON.stringify({ worker: process.pid, child: child.pid, grand: grand.pid }));
            fs.appendFileSync(orderFile, "children_spawned\\n");
            process.send({ type: "gmcp:ready", mode: "test", port: 0 });
            if (mode === "crash") {
              setTimeout(() => process.exit(2), 60);
            }
          } else if (msg && msg.type === "gmcp:shutdown") {
            fs.appendFileSync(orderFile, "shutdown_received\\n");
            if (mode === "graceful") {
              process.exit(0);
            }
          }
        });
        process.send({ type: "gmcp:boot_wait", pid: process.pid });
        setTimeout(() => {}, 60000);
      `;

      const stopCtrl1 = new AbortController();
      const sup1 = runSupervised({
        dataDir,
        argv: [process.execPath, "-e", workerScript],
        env: { ...process.env, GMCP_TEST_MODE: "graceful" },
        enableJobBarrier: true,
        skipPortCheck: true,
        maxRestarts: 0,
        gracefulStopTimeoutMs: 2_000,
        signal: stopCtrl1.signal,
        stdio: "ignore",
      });

      expect(await waitUntil(() => existsSync(pidFile), 4_000)).toBe(true);
      const pids1 = JSON.parse(await Bun.file(pidFile).text()) as { worker: number; child: number; grand: number };
      const order1 = (await Bun.file(orderFile).text()).trim().split(/\r?\n/);
      expect(order1[0]).toBe("boot_wait");
      expect(order1[1]).toBe("job_assigned:true");
      expect(order1[2]).toBe("children_spawned");
      expect(isPidAlive(pids1.grand)).toBe(true);

      stopCtrl1.abort();
      expect(await sup1).toBe(0);
      expect(await waitUntil(() => !isPidAlive(pids1.child) && !isPidAlive(pids1.grand), 3_000)).toBe(true);

      await rm(pidFile, { force: true });
      await rm(orderFile, { force: true });
      const sup2 = await runSupervised({
        dataDir,
        argv: [process.execPath, "-e", workerScript],
        env: { ...process.env, GMCP_TEST_MODE: "crash" },
        enableJobBarrier: true,
        skipPortCheck: true,
        maxRestarts: 0,
        stdio: "ignore",
      });
      expect(sup2).toBe(2);
      const pids2 = JSON.parse(await Bun.file(pidFile).text()) as { worker: number; child: number; grand: number };
      expect(await waitUntil(() => !isPidAlive(pids2.child) && !isPidAlive(pids2.grand), 3_000)).toBe(true);
    }

    const silentWorker = `setTimeout(() => {}, 30000);`;
    const startedAt = Date.now();
    const barrierTimeoutCode = await runSupervised({
      dataDir,
      argv: [process.execPath, "-e", silentWorker],
      enableJobBarrier: true,
      jobBarrierTimeoutMs: 180,
      skipPortCheck: true,
      maxRestarts: 0,
      stdio: "ignore",
    });
    expect(barrierTimeoutCode).not.toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(3_000);

    const postExitKillPids: number[] = [];
    const crashExitCode = await runSupervised({
      dataDir,
      argv: [process.execPath, "-e", "process.exit(4);"],
      enableJobBarrier: false,
      skipPortCheck: true,
      maxRestarts: 0,
      createJobObjectFn: () => null,
      killPidTreeFn: (pid) => {
        postExitKillPids.push(pid);
      },
      stdio: "ignore",
    });
    expect(crashExitCode).toBe(4);
    expect(postExitKillPids).toEqual([]);

    if (process.platform === "win32") {
      const verifiedReady = path.join(dataDir, "verified-ready.txt");
      const verifiedKillPids: number[] = [];
      const abortVerified = new AbortController();
      const supVerified = runSupervised({
        dataDir,
        argv: [
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(verifiedReady)}, "1"); setTimeout(() => {}, 30000);`,
        ],
        enableJobBarrier: false,
        skipPortCheck: true,
        maxRestarts: 0,
        createJobObjectFn: () => null,
        verifyProcessIdentityFn: () => ({ alive: true, verified: true }),
        killPidTreeFn: (pid) => {
          verifiedKillPids.push(pid);
          try {
            process.kill(pid);
          } catch {
            // ignore
          }
        },
        signal: abortVerified.signal,
        stdio: "ignore",
      });
      await waitUntil(() => existsSync(verifiedReady), 5_000);
      abortVerified.abort();
      expect(await supVerified).toBe(0);
      expect(verifiedKillPids.length).toBe(1);

      const unverifiedReady = path.join(dataDir, "unverified-ready.txt");
      const unverifiedKillPids: number[] = [];
      const abortUnverified = new AbortController();
      const supUnverified = runSupervised({
        dataDir,
        argv: [
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(unverifiedReady)}, "1"); setTimeout(() => {}, 30000);`,
        ],
        enableJobBarrier: false,
        skipPortCheck: true,
        maxRestarts: 0,
        createJobObjectFn: () => null,
        verifyProcessIdentityFn: () => ({ alive: true, verified: false, reason: "creation_time_mismatch" }),
        killPidTreeFn: (pid) => {
          unverifiedKillPids.push(pid);
        },
        signal: abortUnverified.signal,
        stdio: "ignore",
      });
      await waitUntil(() => existsSync(unverifiedReady), 5_000);
      abortUnverified.abort();
      expect(await supUnverified).toBe(0);
      expect(unverifiedKillPids).toEqual([]);
    }

    // Pre-aborted signal must return 0 immediately without spawning a worker.
    const preAbortedSentinel = path.join(dataDir, "pre-aborted.txt");
    const preAborted = new AbortController();
    preAborted.abort("already_aborted");
    const preAbortedCode = await runSupervised({
      dataDir,
      argv: [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(preAbortedSentinel)}, "ran")`],
      enableJobBarrier: false,
      skipPortCheck: true,
      maxRestarts: 0,
      signal: preAborted.signal,
      stdio: "ignore",
    });
    expect(preAbortedCode).toBe(0);
    expect(existsSync(preAbortedSentinel)).toBe(false);

    // Job handle must be closed if Bun.spawn() throws.
    let closedOnSpawnFailure = false;
    await expect(
      runSupervised({
        dataDir,
        argv: [path.join(dataDir, "nonexistent-gmcp-worker-binary-xyz.exe")],
        enableJobBarrier: false,
        skipPortCheck: true,
        maxRestarts: 0,
        createJobObjectFn: () => ({
          assignPid: () => true,
          terminate: () => true,
          close: () => {
            closedOnSpawnFailure = true;
          },
          isClosed: () => closedOnSpawnFailure,
        }),
        stdio: "ignore",
      }),
    ).rejects.toThrow();
    expect(closedOnSpawnFailure).toBe(true);

    // Failed job.terminate() (returns false) + failed killPidTreeFn must escalate to direct handle kill without hanging.
    const failedTerminateReady = path.join(dataDir, "failed-terminate-ready.txt");
    let fakeJobClosed = false;
    let fakeJobTerminateCalls = 0;
    let failedTaskkillCalls = 0;
    const abortFailedTerminate = new AbortController();
    const supFailedTerminate = runSupervised({
      dataDir,
      argv: [
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(failedTerminateReady)}, "1"); setTimeout(() => {}, 30000);`,
      ],
      enableJobBarrier: false,
      skipPortCheck: true,
      maxRestarts: 0,
      createJobObjectFn: () => ({
        assignPid: () => true,
        terminate: () => {
          fakeJobTerminateCalls += 1;
          return false;
        },
        close: () => {
          fakeJobClosed = true;
        },
        isClosed: () => fakeJobClosed,
      }),
      verifyProcessIdentityFn: () => ({ alive: true, verified: true }),
      killPidTreeFn: async () => {
        failedTaskkillCalls += 1;
        throw new Error("simulated taskkill failure");
      },
      signal: abortFailedTerminate.signal,
      stdio: "ignore",
    });
    await waitUntil(() => existsSync(failedTerminateReady), 5_000);
    const killStartMs = Date.now();
    abortFailedTerminate.abort();
    expect(await supFailedTerminate).toBe(0);
    expect(Date.now() - killStartMs).toBeLessThan(4_000);
    expect(fakeJobTerminateCalls).toBe(1);
    expect(fakeJobClosed).toBe(true);
    if (process.platform === "win32") {
      expect(failedTaskkillCalls).toBe(1);
    }
  });

  test("G3: port-release verification waits for port availability and never kills an unrelated listener", async () => {
    const dataDir = await makeTempDir("gmcp-wp6-g3-");

    const responses = [false, false, true];
    let calls = 0;
    const portRes = await waitForPortAvailable("127.0.0.1", 54321, {
      timeoutMs: 2_000,
      pollIntervalMs: 15,
      checkPortFn: async () => {
        const val = responses[calls] ?? true;
        calls += 1;
        return val;
      },
    });
    expect(portRes.available).toBe(true);
    expect(portRes.aborted).toBe(false);
    expect(calls).toBe(3);

    const unrelatedListener = net.createServer();
    openServers.push(unrelatedListener);
    const occupiedPort = await new Promise<number>((resolve, reject) => {
      unrelatedListener.once("error", reject);
      unrelatedListener.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
        const addr = unrelatedListener.address();
        if (addr && typeof addr === "object") resolve(addr.port);
        else reject(new Error("Failed to bind ephemeral port"));
      });
    });

    const countFile = path.join(dataDir, "runs.txt");
    const workerScript = `
      const fs = require("node:fs");
      const prev = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) : 0;
      fs.writeFileSync(${JSON.stringify(countFile)}, String(prev + 1));
      process.exit(${RESTART_EXIT_CODE});
    `;

    const events: string[] = [];
    const exitCode = await runSupervised({
      dataDir,
      argv: [process.execPath, "-e", workerScript],
      enableJobBarrier: false,
      skipPortCheck: false,
      portCheckHost: "127.0.0.1",
      portCheckPort: occupiedPort,
      portReleaseTimeoutMs: 180,
      restartDelayMs: 20,
      onEvent: (e) => events.push(e.action),
      stdio: "ignore",
    });

    expect(exitCode).toBe(1);
    expect(Number(await Bun.file(countFile).text())).toBe(1);
    expect(events).toContain("port_occupied");
    expect(unrelatedListener.listening).toBe(true);
    const crashLog = await Bun.file(getCrashLogPath(dataDir)).text();
    expect(crashLog).toContain("port_occupied");
  });

  test("G4: repeated stop/restart HTTP requests are idempotent and never trigger duplicate shutdowns", async () => {
    const dataDir = await makeTempDir("gmcp-wp6-g4-");
    let exitCalls = 0;
    const h = await startGmcpServer({
      dataDir,
      portOverride: 0,
      disableBackgroundServices: true,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      onExit: () => {
        exitCalls += 1;
      },
      logger: () => {},
    });
    expect(h).not.toBeNull();
    handles.push(h!);

    const adminToken = await h!.maintenance.runDbOperation(() => h!.runtime!.stores.tokens.getAdminToken());
    const headers = { authorization: `Bearer ${adminToken}` };

    const [r1, r2, r3] = await Promise.all([
      fetch(`${h!.url}/api/admin/server/stop`, { method: "POST", headers }),
      fetch(`${h!.url}/api/admin/server/stop`, { method: "POST", headers }),
      fetch(`${h!.url}/api/admin/server/restart`, { method: "POST", headers }),
    ]);

    const b1 = (await r1.json()) as { ok: boolean; alreadyInProgress?: boolean };
    const b2 = (await r2.json()) as { ok: boolean; alreadyInProgress?: boolean };
    const b3 = (await r3.json()) as { ok: boolean; alreadyInProgress?: boolean };

    expect(b1.ok).toBe(true);
    expect(b2.ok).toBe(true);
    expect(b3.ok).toBe(true);
    const alreadyCount = [b1, b2, b3].filter((b) => b.alreadyInProgress === true).length;
    expect(alreadyCount).toBe(2);

    expect(await waitUntil(() => exitCalls >= 1, 3_000)).toBe(true);
    await Bun.sleep(100);
    expect(exitCalls).toBe(1);
  });

  test("G5 & G6: continuous backoff past 3 failures, CLI-ok/health-fail escalation (P1-3), jitter bounds & 2-min stable-health reset", async () => {
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      const base = RECOVERY_BACKOFF_MS[Math.min(attempt - 1, RECOVERY_BACKOFF_MS.length - 1)]!;
      const low = computeBackoffDelayMs(attempt, { random: () => 0 });
      const mid = computeBackoffDelayMs(attempt, { random: () => 0.5 });
      const high = computeBackoffDelayMs(attempt, { random: () => 1 });
      expect(mid).toBe(base);
      expect(low).toBeGreaterThanOrEqual(Math.max(1_000, Math.round(base * 0.85)));
      expect(high).toBeLessThanOrEqual(RECOVERY_MAX_BACKOFF_MS);
    }

    let clock = 10_000_000;
    let probeHealthy = false;
    const restartTimes: number[] = [];
    const scheduled: Array<{ id: number; fireAt: number; delayMs: number; cb: () => void; cleared: boolean }> = [];
    let nextTimerId = 1;
    const g6Url = makeHttps(makeTsHost("g6"));

    const wd = new TunnelWatchdog({
      port: 8788,
      instanceId: "inst-g6",
      getPublicBaseUrl: () => g6Url,
      initialDelayMs: 0,
      now: () => clock,
      random: () => 0.5,
      isManagedTailscaleActive: () => true,
      getManagedTailscaleUrl: () => g6Url,
      scheduleFn: (cb, delayMs) => {
        const entry = { id: nextTimerId++, fireAt: clock + delayMs, delayMs, cb, cleared: false };
        scheduled.push(entry);
        return entry;
      },
      clearScheduleFn: (handle) => {
        (handle as { cleared: boolean }).cleared = true;
      },
      probeFn: async () =>
        probeHealthy
          ? { configured: true, ok: true }
          : { configured: true, ok: false, reason: "502 bad gateway" },
      restartManagedTailscaleFn: async () => {
        restartTimes.push(clock);
        return { ok: true };
      },
    });

    wd.start();
    const fireNextTimer = async () => {
      const active = scheduled.filter((t) => !t.cleared);
      expect(active.length).toBe(1);
      const next = active[0]!;
      next.cleared = true;
      clock = next.fireAt;
      next.cb();
      await Bun.sleep(0);
      await Bun.sleep(0);
    };

    await fireNextTimer();
    expect(wd.getStatus().state).toBe("degraded");
    await fireNextTimer();
    expect(wd.getStatus().healAttempts).toBe(1);
    expect(wd.getStatus().maxHealAttempts).toBeNull();
    expect(restartTimes.length).toBe(1);

    while (restartTimes.length < 7) {
      await fireNextTimer();
    }
    const gaps = restartTimes.slice(1).map((t, i) => t - restartTimes[i]!);
    expect(gaps).toEqual([5_000, 15_000, 30_000, 60_000, 120_000, 300_000]);

    probeHealthy = true;
    await fireNextTimer();
    expect(wd.getStatus().state).toBe("healthy");
    expect(wd.getStatus().healAttempts).toBe(7);
    expect(wd.getStatus().healthySinceAt).toBeDefined();

    await fireNextTimer();
    expect(wd.getStatus().healAttempts).toBe(7);
    expect(wd.getStatus().stableResetRemainingMs).toBe(60_000);

    probeHealthy = false;
    clock += 30_000;
    await wd.probeNow();
    expect(wd.getStatus().state).toBe("degraded");
    expect(wd.getStatus().healAttempts).toBe(7);
    expect(wd.getStatus().healthySinceAt).toBeUndefined();

    probeHealthy = true;
    await fireNextTimer();
    expect(wd.getStatus().healAttempts).toBe(7);
    await fireNextTimer();
    expect(wd.getStatus().healAttempts).toBe(7);
    await fireNextTimer();
    expect(wd.getStatus().healAttempts).toBe(0);
    expect(wd.getStatus().healthySinceAt).toBeUndefined();
    wd.stop();
  });

  test("G7: production unified cancellation (P1-3), boot-failure auto-recovery (P1-2), and owned-handler Funnel protection", async () => {
    const managedUrl = makeHttps(makeTsHost("g7-managed"));
    const newerManualUrl = makeHttps(makeTsHost("g7-newer"));
    const externalUrl = makeHttps("g7-external.example.test");
    const boxHost = makeTsHost("my-box");
    const boxUrl = makeHttps(boxHost);

    // 7a. Production wiring: in-flight watchdog recovery cancelled by external URL update via /api/admin/config.
    {
      const dataDir = await makeTempDir("gmcp-wp6-g7a-");
      let spawnCount = 0;
      let recoveryChildKilled = false;
      let secondSpawnEntered!: () => void;
      const secondSpawnEnteredPromise = new Promise<void>((r) => {
        secondSpawnEntered = r;
      });

      const h = await startGmcpServer({
        dataDir,
        portOverride: 0,
        disableBackgroundServices: false,
        disableBrowserOpen: true,
        registerSignalHandlers: false,
        logger: () => {},
        tailscaleOptions: {
          preflightFn: async () => ({
            installed: true,
            binPath: "tailscale",
            backendState: "Running",
            ready: true,
            detail: "ready",
          }),
          spawnFn: (): ManagedFunnelProcess => {
            spawnCount += 1;
            if (spawnCount === 1) {
              let resolveFirst!: (code: number) => void;
              return {
                stdout: new ReadableStream<Uint8Array>({
                  start(c) {
                    c.enqueue(new TextEncoder().encode(`Available on ${managedUrl}/\n`));
                  },
                }),
                stderr: new ReadableStream<Uint8Array>({ start() {} }),
                exited: new Promise<number>((r) => {
                  resolveFirst = r;
                }),
                kill() {
                  resolveFirst(0);
                },
              };
            }
            secondSpawnEntered();
            let resolveSecond!: (code: number) => void;
            return {
              stdout: new ReadableStream<Uint8Array>({ start() {} }),
              stderr: new ReadableStream<Uint8Array>({ start() {} }),
              exited: new Promise<number>((r) => {
                resolveSecond = r;
              }),
              kill() {
                recoveryChildKilled = true;
                resolveSecond(1);
              },
            };
          },
          runCommandFn: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
        },
        watchdogOptions: {
          initialDelayMs: 60_000,
          intervalMs: 60_000,
          probeFn: async () => ({ configured: true, ok: false, reason: "unreachable" }),
        },
      });
      expect(h).not.toBeNull();
      handles.push(h!);

      const adminToken = await h!.maintenance.runDbOperation(() => h!.runtime!.stores.tokens.getAdminToken());
      const headers = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

      const startRes = await fetch(`${h!.url}/api/admin/tunnel/tailscale/start`, {
        method: "POST",
        headers,
        body: JSON.stringify({ httpsPort: 443 }),
      });
      expect(startRes.status).toBe(200);

      await h!.watchdog!.resetAndProbe();
      const healProbe = h!.watchdog!.probeNow();
      await secondSpawnEnteredPromise;
      await Promise.resolve();

      // User switches to an external URL while watchdog recovery is mid-flight.
      const cfgRes = await fetch(`${h!.url}/api/admin/config`, {
        method: "POST",
        headers,
        body: JSON.stringify({ publicBaseUrl: externalUrl }),
      });
      expect(cfgRes.status).toBe(200);
      await healProbe;

      expect(recoveryChildKilled).toBe(true);
      expect(h!.runtime!.config.publicBaseUrl).toBe(externalUrl);
      expect(h!.runtime!.config.autoStartTailscaleFunnel).toBe(false);
      expect(h!.tailscale!.isManagedIntentActive()).toBe(false);
    }

    // 7b. Production wiring: stale boot auto-start superseded by manual Start must NOT overwrite config or stop newer tunnel.
    {
      const dataDir = await makeTempDir("gmcp-wp6-g7b-");
      // First boot briefly to persist autoStartTailscaleFunnel=true in SQLite.
      const seed = await startGmcpServer({
        dataDir,
        portOverride: 0,
        disableBackgroundServices: true,
        disableBrowserOpen: true,
        registerSignalHandlers: false,
        logger: () => {},
      });
      expect(seed).not.toBeNull();
      await seed!.runtime!.configStore.update((c) => ({ ...c, autoStartTailscaleFunnel: true }));
      await seed!.stop("seed_done");

      let spawnCount = 0;
      let bootSpawnKilled = false;
      let newerManualKilled = false;
      let bootSpawnEntered!: () => void;
      const bootSpawnEnteredPromise = new Promise<void>((r) => {
        bootSpawnEntered = r;
      });

      const h = await startGmcpServer({
        dataDir,
        portOverride: 0,
        disableBackgroundServices: false,
        disableBrowserOpen: true,
        registerSignalHandlers: false,
        logger: () => {},
        tailscaleOptions: {
          preflightFn: async () => ({
            installed: true,
            binPath: "tailscale",
            backendState: "Running",
            ready: true,
            detail: "ready",
          }),
          spawnFn: (): ManagedFunnelProcess => {
            spawnCount += 1;
            if (spawnCount === 1) {
              bootSpawnEntered();
              let resolveBoot!: (code: number) => void;
              return {
                stdout: new ReadableStream<Uint8Array>({ start() {} }),
                stderr: new ReadableStream<Uint8Array>({ start() {} }),
                exited: new Promise<number>((r) => {
                  resolveBoot = r;
                }),
                kill() {
                  bootSpawnKilled = true;
                  resolveBoot(1);
                },
              };
            }
            let resolveManual!: (code: number) => void;
            return {
              stdout: new ReadableStream<Uint8Array>({
                start(c) {
                  c.enqueue(new TextEncoder().encode(`Available on ${newerManualUrl}/\n`));
                },
              }),
              stderr: new ReadableStream<Uint8Array>({ start() {} }),
              exited: new Promise<number>((r) => {
                resolveManual = r;
              }),
              kill() {
                newerManualKilled = true;
                resolveManual(0);
              },
            };
          },
          runCommandFn: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
        },
        watchdogOptions: {
          initialDelayMs: 60_000,
          intervalMs: 60_000,
          probeFn: async () => ({ configured: true, ok: true }),
        },
      });
      expect(h).not.toBeNull();
      handles.push(h!);

      await bootSpawnEnteredPromise;
      await Promise.resolve();

      const adminToken = await h!.maintenance.runDbOperation(() => h!.runtime!.stores.tokens.getAdminToken());
      const headers = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

      const manualRes = await fetch(`${h!.url}/api/admin/tunnel/tailscale/start`, {
        method: "POST",
        headers,
        body: JSON.stringify({ httpsPort: 8443 }),
      });
      expect(manualRes.status).toBe(200);
      expect(bootSpawnKilled).toBe(true);
      expect(newerManualKilled).toBe(false);
      expect(h!.tailscale!.isRunning()).toBe(true);
      expect(h!.runtime!.config.publicBaseUrl).toBe(newerManualUrl);
    }

    // 7c. Production wiring: transient boot-time Funnel startup failure preserves managed intent and recovers via watchdog.
    {
      const dataDir = await makeTempDir("gmcp-wp6-g7c-");
      const seed = await startGmcpServer({
        dataDir,
        portOverride: 0,
        disableBackgroundServices: true,
        disableBrowserOpen: true,
        registerSignalHandlers: false,
        logger: () => {},
      });
      expect(seed).not.toBeNull();
      await seed!.runtime!.configStore.update((c) => ({ ...c, autoStartTailscaleFunnel: true, publicBaseUrl: "" }));
      await seed!.stop("seed_done");

      let preflightCalls = 0;
      const bootRecoveredUrl = makeHttps(makeTsHost("g7-boot-recovered"));

      const h = await startGmcpServer({
        dataDir,
        portOverride: 0,
        disableBackgroundServices: false,
        disableBrowserOpen: true,
        registerSignalHandlers: false,
        logger: () => {},
        tailscaleOptions: {
          preflightFn: async () => {
            preflightCalls += 1;
            if (preflightCalls === 1) {
              return {
                installed: true,
                binPath: "tailscale",
                backendState: "Starting",
                ready: false,
                detail: "Tailscale daemon starting",
              };
            }
            return {
              installed: true,
              binPath: "tailscale",
              backendState: "Running",
              ready: true,
              detail: "ready",
            };
          },
          spawnFn: (): ManagedFunnelProcess => {
            let resolveExit!: (code: number) => void;
            return {
              stdout: new ReadableStream<Uint8Array>({
                start(c) {
                  c.enqueue(new TextEncoder().encode(`Available on ${bootRecoveredUrl}/\n`));
                },
              }),
              stderr: new ReadableStream<Uint8Array>({ start() {} }),
              exited: new Promise<number>((r) => {
                resolveExit = r;
              }),
              kill() {
                resolveExit(0);
              },
            };
          },
          runCommandFn: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
        },
        watchdogOptions: {
          initialDelayMs: 60_000,
          intervalMs: 60_000,
          probeFn: async () => ({ configured: true, ok: true }),
        },
      });
      expect(h).not.toBeNull();
      handles.push(h!);

      // Wait for boot auto-start to hit the transient not_ready preflight failure.
      expect(await waitUntil(() => preflightCalls >= 1, 3_000)).toBe(true);
      await Bun.sleep(20);
      expect(h!.tailscale!.isRunning()).toBe(false);
      expect(h!.tailscale!.isManagedIntentActive()).toBe(true);

      // Watchdog sees managed intent active with empty publicBaseUrl -> 2nd probe triggers recovery!
      await h!.watchdog!.probeNow();
      await h!.watchdog!.probeNow();
      expect(h!.tailscale!.isRunning()).toBe(true);
      expect(h!.runtime!.config.publicBaseUrl).toBe(bootRecoveredUrl);
    }

    const foreignStatusJson = JSON.stringify({
      Web: {
        [`${boxHost}:443`]: {
          Handlers: { "/": { Proxy: makeHttp("127.0.0.1:9999") } },
        },
      },
    });
    expect(inspectFunnelOwnerForPort(foreignStatusJson, 443, 8788).owned).toBe(false);

    const ownedStatusJson = JSON.stringify({
      Web: {
        [`${boxHost}:443`]: {
          Handlers: { "/": { Proxy: makeHttp("127.0.0.1:8788") } },
        },
      },
    });
    const ownedBg = inspectFunnelOwnerForPort(ownedStatusJson, 443, 8788);
    expect(ownedBg.owned).toBe(true);
    expect(ownedBg.hasBackgroundRule).toBe(true);
    expect(ownedBg.hasForegroundSession).toBe(false);

    // Verified against live Tailscale 1.106.6 foreground `tailscale funnel status --json` schema:
    const ownedForegroundStatusJson = JSON.stringify({
      Foreground: {
        "0d8d00d787022dd5": {
          TCP: { "10000": { HTTPS: true } },
          Web: {
            [`${boxHost}:10000`]: {
              Handlers: { "/": { Proxy: makeHttp("127.0.0.1:8788") } },
            },
          },
          AllowFunnel: { [`${boxHost}:10000`]: true },
        },
      },
    });
    const ownedFg = inspectFunnelOwnerForPort(ownedForegroundStatusJson, 10000, 8788);
    expect(ownedFg.owned).toBe(true);
    expect(ownedFg.hasBackgroundRule).toBe(false);
    expect(ownedFg.hasForegroundSession).toBe(true);

    const foreignForegroundStatusJson = JSON.stringify({
      Foreground: {
        "0d8d00d787022dd5": {
          Web: {
            [`${boxHost}:10000`]: {
              Handlers: { "/": { Proxy: makeHttp("127.0.0.1:9999") } },
            },
          },
        },
      },
    });
    expect(inspectFunnelOwnerForPort(foreignForegroundStatusJson, 10000, 8788).owned).toBe(false);

    // Foreground-only session teardown skips redundant `funnel --https=<port> off` (only persistent background rules need `off`).
    const runCommandsFgOnly: string[][] = [];
    const ctrlFgOnly = new TailscaleFunnelController({
      preflightFn: async () => ({ installed: true, binPath: "tailscale", backendState: "Running", ready: true, detail: "ok" }),
      spawnFn: (): ManagedFunnelProcess => ({
        stdout: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode(`Available on ${boxUrl}:10000/\n`));
          },
        }),
        stderr: new ReadableStream<Uint8Array>({ start() {} }),
        exited: new Promise<number>((r) => setTimeout(() => r(0), 5)),
        kill() {},
      }),
      runCommandFn: async (_bin, args) => {
        runCommandsFgOnly.push(args);
        return { exitCode: 0, stdout: ownedForegroundStatusJson, stderr: "" };
      },
    });
    await ctrlFgOnly.start(8788, 10000);
    const stopFgOnly = await ctrlFgOnly.stop({ skipStatus: true });
    expect(stopFgOnly.funnelTurnedOff).toBe(false);
    expect(runCommandsFgOnly.some((a) => a.includes("off"))).toBe(false);

    // Cancelling a first-time start() before/during spawn must restore wantRunning=false.
    const cancelAbort = new AbortController();
    const ctrlCancelFirst = new TailscaleFunnelController({
      preflightFn: async () => {
        cancelAbort.abort("user_cancelled");
        return { installed: true, binPath: "tailscale", backendState: "Running", ready: true, detail: "ok" };
      },
    });
    expect(ctrlCancelFirst.isManagedIntentActive()).toBe(false);
    const cancelledFirst = await ctrlCancelFirst.start(8788, 443, { signal: cancelAbort.signal });
    expect(cancelledFirst.code).toBe("cancelled");
    expect(ctrlCancelFirst.isManagedIntentActive()).toBe(false);

    const runCommandsForeign: string[][] = [];
    const ctrlForeign = new TailscaleFunnelController({
      preflightFn: async () => ({ installed: true, binPath: "tailscale", backendState: "Running", ready: true, detail: "ok" }),
      spawnFn: (): ManagedFunnelProcess => ({
        stdout: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode(`Available on ${boxUrl}/\n`));
          },
        }),
        stderr: new ReadableStream<Uint8Array>({ start() {} }),
        exited: new Promise<number>((r) => setTimeout(() => r(0), 5)),
        kill() {},
      }),
      runCommandFn: async (_bin, args) => {
        runCommandsForeign.push(args);
        return { exitCode: 0, stdout: foreignStatusJson, stderr: "" };
      },
    });
    await ctrlForeign.start(8788, 443);
    const stopForeign = await ctrlForeign.stop({ skipStatus: true });
    expect(stopForeign.funnelTurnedOff).toBe(false);
    expect(runCommandsForeign.some((a) => a.includes("off"))).toBe(false);
    expect(runCommandsForeign.some((a) => a.includes("reset"))).toBe(false);

    const runCommandsOwned: string[][] = [];
    const ctrlOwned = new TailscaleFunnelController({
      preflightFn: async () => ({ installed: true, binPath: "tailscale", backendState: "Running", ready: true, detail: "ok" }),
      spawnFn: (): ManagedFunnelProcess => ({
        stdout: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode(`Available on ${boxUrl}/\n`));
          },
        }),
        stderr: new ReadableStream<Uint8Array>({ start() {} }),
        exited: new Promise<number>((r) => setTimeout(() => r(0), 5)),
        kill() {},
      }),
      runCommandFn: async (_bin, args) => {
        runCommandsOwned.push(args);
        return { exitCode: 0, stdout: args.includes("status") ? ownedStatusJson : "", stderr: "" };
      },
    });
    await ctrlOwned.start(8788, 443);
    const stopOwned = await ctrlOwned.stop({ skipStatus: true });
    expect(stopOwned.funnelTurnedOff).toBe(true);
    expect(runCommandsOwned).toContainEqual(["funnel", "--https=443", "off"]);
    expect(runCommandsOwned.some((a) => a.includes("reset"))).toBe(false);
  });

  test("G8: external tunnel providers (Cloudflare, ngrok, custom HTTPS) are monitored only and never restarted", async () => {
    const externalUrls = [
      makeHttps("cloudflare-tunnel.example.test"),
      makeHttps("ngrok-tunnel.example.test"),
      makeHttps("mcp-custom.example.test"),
    ];
    const otherTsUrl = makeHttps(makeTsHost("other-host"));
    for (const url of externalUrls) {
      let restarts = 0;
      const wd = new TunnelWatchdog({
        port: 8788,
        instanceId: "inst-g8",
        getPublicBaseUrl: () => url,
        initialDelayMs: 0,
        isManagedTailscaleActive: () => true,
        getManagedTailscaleUrl: () => otherTsUrl,
        probeFn: async () => ({ configured: true, ok: false, reason: "503" }),
        restartManagedTailscaleFn: async () => {
          restarts += 1;
          return { ok: true };
        },
      });
      await wd.probeNow();
      await wd.probeNow();
      const st = await wd.probeNow();
      expect(st.state).toBe("offline");
      expect(st.zombieFunnelSuspected).toBe(false);
      expect(st.healAttempts).toBe(0);
      expect(restarts).toBe(0);
    }
  });

  test("G9: backup deferral resumes monitoring (P1-1) and actual maintenance restore preserves managed intent (P1-2)", async () => {
    const dataDir = await makeTempDir("gmcp-wp6-g9-");
    const tsUrl = makeHttps(makeTsHost("g9-prod"));
    let spawnCount = 0;
    let probeHealthy = true;
    const scheduled: Array<{ cb: () => void; delayMs: number; cleared: boolean }> = [];

    const h = await startGmcpServer({
      dataDir,
      portOverride: 0,
      disableBackgroundServices: false,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      logger: () => {},
      tailscaleOptions: {
        preflightFn: async () => ({
          installed: true,
          binPath: "tailscale",
          backendState: "Running",
          ready: true,
          detail: "ready",
        }),
        spawnFn: (): ManagedFunnelProcess => {
          spawnCount += 1;
          let resolveExit!: (code: number) => void;
          return {
            stdout: new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(new TextEncoder().encode(`Available on ${tsUrl}/\n`));
              },
            }),
            stderr: new ReadableStream<Uint8Array>({ start() {} }),
            exited: new Promise<number>((r) => {
              resolveExit = r;
            }),
            kill() {
              resolveExit(0);
            },
          };
        },
        runCommandFn: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
      },
      watchdogOptions: {
        initialDelayMs: 60_000,
        intervalMs: 60_000,
        postRestartVerifyDelayMs: 5_000,
        scheduleFn: (cb, delayMs) => {
          const entry = { cb, delayMs, cleared: false };
          scheduled.push(entry);
          return entry;
        },
        clearScheduleFn: (handle) => {
          (handle as { cleared: boolean }).cleared = true;
        },
        probeFn: async () =>
          probeHealthy
            ? { configured: true, ok: true }
            : { configured: true, ok: false, reason: "502 bad gateway" },
      },
    });
    expect(h).not.toBeNull();
    handles.push(h!);

    const adminToken = await h!.maintenance.runDbOperation(() => h!.runtime!.stores.tokens.getAdminToken());
    const headers = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    // 1. Start managed Funnel via real HTTP route so autoStartTailscaleFunnel=true is persisted in SQLite.
    const startRes = await fetch(`${h!.url}/api/admin/tunnel/tailscale/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ httpsPort: 443 }),
    });
    expect(startRes.status).toBe(200);
    expect(spawnCount).toBe(1);
    expect(h!.tailscale!.isManagedIntentActive()).toBe(true);

    // 2. Create a real backup while triggering a watchdog failure during backup_running (P1-1).
    probeHealthy = false;
    await h!.watchdog!.resetAndProbe(); // 1st failure -> degraded

    const backupPromise = h!.maintenance.createBackup("manual");
    // createBackup transitions maintenance.state to "backup_running" synchronously inside withMaintenanceMutex
    // on the first microtask before async I/O completes.
    await Promise.resolve();
    expect(h!.maintenance.getState()).toBe("backup_running");
    // 2nd failure during backup_running must defer recovery AND schedule a follow-up timer!
    const deferredStatusDuringBackup = await h!.watchdog!.probeNow();
    const backupResult = await backupPromise;
    expect(backupResult.manifest.generationId).toBeTruthy();
    expect(deferredStatusDuringBackup.lastHealResult).toContain("deferred");
    expect(deferredStatusDuringBackup.healAttempts).toBe(0);
    expect(spawnCount).toBe(1); // Did not spawn Funnel during backup.

    // Crucial P1-1 assertion: an active timer MUST still be scheduled after backup deferral!
    const activeTimersAfterBackup = scheduled.filter((t) => !t.cleared);
    expect(activeTimersAfterBackup.length).toBe(1);
    expect(activeTimersAfterBackup[0]!.delayMs).toBeLessThanOrEqual(5_000);

    // Fire the rescheduled timer now that backup finished -> must recover Funnel automatically!
    const nextTimer = activeTimersAfterBackup[0]!;
    nextTimer.cleared = true;
    nextTimer.cb();
    expect(await waitUntil(() => spawnCount === 2, 3_000)).toBe(true);
    expect(h!.tailscale!.isRunning()).toBe(true);

    // 3. Run ACTUAL maintenance restoreFromBackup() (P1-2):
    //    must suspend watchdog, stop Funnel during restore, then resume watchdog & preserve managed intent!
    const restoreRes = await h!.maintenance.restoreFromBackup({
      generationId: backupResult.manifest.generationId,
      revokeTokens: false,
    });
    expect(restoreRes.outcome).toBe("committed");
    expect(h!.watchdog!.isSuspended()).toBe(false);
    expect(h!.tailscale!.isRunning()).toBe(false); // Stopped during exclusive maintenance
    expect(h!.tailscale!.isManagedIntentActive()).toBe(true); // Preserved from restored config!

    // Watchdog probes after restore -> must automatically restart managed Funnel!
    probeHealthy = false;
    await h!.watchdog!.resetAndProbe();
    await h!.watchdog!.probeNow();
    expect(spawnCount).toBe(3);
    expect(h!.tailscale!.isRunning()).toBe(true);
  });

  test("G10: curated settings expose common/advanced tiers, validate/clamp limits, and separate SQLite vs bootstrap restart flags", async () => {
    const commonSpecs = LIMIT_SPECS.filter((s) => s.tier === "common");
    const advancedSpecs = LIMIT_SPECS.filter((s) => s.tier === "advanced");
    expect(commonSpecs.length).toBe(14);
    expect(advancedSpecs.length).toBe(72);
    expect(commonSpecs.length + advancedSpecs.length).toBe(LIMIT_SPECS.length);

    const dataDir = await makeTempDir("gmcp-wp6-g10-");
    const h = await startGmcpServer({
      dataDir,
      portOverride: 0,
      disableBackgroundServices: true,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      logger: () => {},
    });
    expect(h).not.toBeNull();
    handles.push(h!);

    const adminToken = await h!.maintenance.runDbOperation(() => h!.runtime!.stores.tokens.getAdminToken());
    const headers = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };

    const stateRes = await fetch(`${h!.url}/api/admin/state`, { headers });
    expect(stateRes.status).toBe(200);
    const stateJson = (await stateRes.json()) as {
      limitSpecs: Array<{ key: string; tier: string }>;
    };
    expect(stateJson.limitSpecs.filter((s) => s.tier === "common").length).toBe(commonSpecs.length);
    expect(stateJson.limitSpecs.filter((s) => s.tier === "advanced").length).toBe(advancedSpecs.length);

    const badRes = await fetch(`${h!.url}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ limits: { requestTimeoutMs: 12.5 } }),
    });
    expect(badRes.status).toBe(400);

    const liveRes = await fetch(`${h!.url}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        autoStartTailscaleFunnel: true,
        allowEditsWithoutBackup: true,
        limits: { requestTimeoutMs: 999_999_999 },
      }),
    });
    expect(liveRes.status).toBe(200);
    const liveJson = (await liveRes.json()) as {
      ok: boolean;
      restartRequired: boolean;
      warnings?: Array<{ key: string; value: number; bound: string; recommended: number }>;
      config: { autoStartTailscaleFunnel: boolean; allowEditsWithoutBackup: boolean; limits: { requestTimeoutMs: number } };
    };
    expect(liveJson.ok).toBe(true);
    expect(liveJson.restartRequired).toBe(false);
    expect(liveJson.config.autoStartTailscaleFunnel).toBe(true);
    expect(liveJson.config.allowEditsWithoutBackup).toBe(true);
    expect(liveJson.config.limits.requestTimeoutMs).toBe(999_999_999);
    expect(liveJson.warnings?.some((w) => w.key === "requestTimeoutMs" && w.bound === "max" && w.recommended === 3_600_000)).toBe(true);

    const bootRes = await fetch(`${h!.url}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ port: 9876 }),
    });
    expect(bootRes.status).toBe(200);
    const bootJson = (await bootRes.json()) as { ok: boolean; restartRequired: boolean };
    expect(bootJson.ok).toBe(true);
    expect(bootJson.restartRequired).toBe(true);
    const diskBootstrap = JSON.parse(await Bun.file(path.join(dataDir, "config.json")).text()) as { port: number };
    expect(diskBootstrap.port).toBe(9876);
  });

  test("G11: concurrent independent MCP repo sessions stay isolated during live settings updates and active production watchdog probes", async () => {
    const dataDir = await makeTempDir("gmcp-wp6-g11-data-");
    const repoADir = await makeTempDir("gmcp-wp6-g11-repoA-");
    const repoBDir = await makeTempDir("gmcp-wp6-g11-repoB-");
    await writeFile(path.join(repoADir, "marker.txt"), "ALPHA_ONLY\n", "utf8");
    await writeFile(path.join(repoBDir, "marker.txt"), "BETA_ONLY\n", "utf8");

    let liveServerUrl = "";
    let watchdogProbeCalls = 0;
    const h = await startGmcpServer({
      dataDir,
      portOverride: 0,
      disableBackgroundServices: false,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      logger: () => {},
      watchdogOptions: {
        initialDelayMs: 60_000,
        intervalMs: 60_000,
        probeFn: async (_url, expectedInstanceId, timeoutMs, signal) => {
          watchdogProbeCalls += 1;
          return checkPublicHealth(liveServerUrl, expectedInstanceId, timeoutMs, signal);
        },
      },
    });
    expect(h).not.toBeNull();
    liveServerUrl = h!.url;
    handles.push(h!);

    const adminToken = await h!.maintenance.runDbOperation(() => h!.runtime!.stores.tokens.getAdminToken());
    const adminHeaders = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };

    // Configure an external publicBaseUrl so the production watchdog actively probes /health.
    const setUrlRes = await fetch(`${h!.url}/api/admin/config`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ publicBaseUrl: makeHttps("g11-external.example.test") }),
    });
    expect(setUrlRes.status).toBe(200);

    const addRepo = async (id: string, dir: string) => {
      const r = await fetch(`${h!.url}/api/admin/repos`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          action: "upsert",
          repo: { id, name: id, path: dir, profile: "standard", enabled: true },
        }),
      });
      expect(r.status).toBe(200);
    };
    await addRepo("repo-a", repoADir);
    await addRepo("repo-b", repoBDir);

    const mcpCall = async (repo: string, callId: number) => {
      const res = await fetch(`${h!.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: callId,
          method: "tools/call",
          params: {
            name: "fs_read_batch",
            arguments: { repo, paths: ["marker.txt"] },
          },
        }),
      });
      expect(res.status).toBe(200);
      return res.text();
    };

    const [outA, outB, cfgRes, watchdogStatus] = await Promise.all([
      mcpCall("repo-a", 1),
      mcpCall("repo-b", 2),
      fetch(`${h!.url}/api/admin/config`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ limits: { cmdTimeoutMs: 90_000 } }),
      }),
      h!.watchdog!.resetAndProbe(),
    ]);

    expect(outA).toContain("ALPHA_ONLY");
    expect(outA).not.toContain("BETA_ONLY");
    expect(outB).toContain("BETA_ONLY");
    expect(outB).not.toContain("ALPHA_ONLY");
    expect(cfgRes.status).toBe(200);
    expect(watchdogProbeCalls).toBeGreaterThanOrEqual(1);
    expect(watchdogStatus.state).toBe("healthy");
    expect(watchdogStatus.lastOkAt).toBeDefined();
  });

  test("WP6 polish: watchdog defers during in-flight manual_start and /api/admin/doctor surfaces Job Object isolation", async () => {
    const dataDir = await makeTempDir("gmcp-wp6-polish-");
    const slowUrl = makeHttps("slow-manual.example.ts.net");
    let releaseStart!: () => void;
    let startEntered = false;
    let spawnCount = 0;

    const h = await startGmcpServer({
      dataDir,
      portOverride: 0,
      disableBackgroundServices: false,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      jobObjectAttached: true,
      logger: () => {},
      tailscaleOptions: {
        preflightFn: async () => ({
          installed: true,
          binPath: "tailscale",
          backendState: "Running",
          ready: true,
          detail: "ok",
        }),
        spawnFn: (): ManagedFunnelProcess => {
          spawnCount += 1;
          startEntered = true;
          let resolveExit!: (code: number) => void;
          const exited = new Promise<number>((r) => { resolveExit = r; });
          return {
            stdout: new ReadableStream<Uint8Array>({
              start(controller) {
                releaseStart = () => {
                  controller.enqueue(new TextEncoder().encode(`Available on ${slowUrl}/\n`));
                };
              },
            }),
            stderr: new ReadableStream<Uint8Array>({ start() {} }),
            exited,
            kill() {
              resolveExit(0);
            },
          };
        },
      },
      watchdogOptions: {
        initialDelayMs: 60_000,
        intervalMs: 60_000,
        backoffScheduleMs: [5],
        jitterRatio: 0,
        probeFn: async () => ({ configured: true, ok: false, reason: "simulated_offline" }),
      },
    });
    expect(h).not.toBeNull();
    handles.push(h!);

    const adminToken = await h!.maintenance.runDbOperation(() => h!.runtime!.stores.tokens.getAdminToken());
    const headers = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };

    // Start a slow manual_start via production /api/admin/tunnel/tailscale/start.
    const manualPromise = fetch(`${h!.url}/api/admin/tunnel/tailscale/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ httpsPort: 443 }),
    });
    await waitUntil(() => startEntered, 3_000);

    // Seed publicBaseUrl so watchdog probes fail while manual_start is in flight.
    await h!.runtime!.configStore.update((c) => ({ ...c, publicBaseUrl: slowUrl }));
    await h!.watchdog!.probeNow();
    await h!.watchdog!.probeNow();

    // Watchdog must defer rather than aborting the in-flight manual_start.
    expect(spawnCount).toBe(1);
    releaseStart();
    const manualRes = await manualPromise;
    expect(manualRes.status).toBe(200);
    const manualJson = (await manualRes.json()) as { ok: boolean; publicBaseUrl: string };
    expect(manualJson.ok).toBe(true);
    expect(manualJson.publicBaseUrl).toBe(slowUrl);

    // /api/admin/doctor reports Windows Job Object isolation status.
    const doctorRes = await fetch(`${h!.url}/api/admin/doctor`, { headers });
    expect(doctorRes.status).toBe(200);
    const doctorJson = (await doctorRes.json()) as {
      ok: boolean;
      checks: Array<{ name: string; status: string; detail: string }>;
    };
    expect(doctorJson.ok).toBe(true);
    if (process.platform === "win32") {
      const iso = doctorJson.checks.find((c) => c.name === "Process tree isolation");
      expect(iso?.status).toBe("ok");
      expect(iso?.detail).toContain("Job Object attached");
    }
  });

  test("WP6 re-audit: config persistence failure during backup converges automatically without leaving an unpublished URL (including from external URL)", async () => {
    const dataDir = await makeTempDir("gmcp-wp6-persist-fail-");
    const funnelUrl = makeHttps("persist-converge.example.ts.net");
    const priorExternalUrl = makeHttps("prior-cf.example.test");
    let spawnCount = 0;

    const h = await startGmcpServer({
      dataDir,
      portOverride: 0,
      disableBackgroundServices: false,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      logger: () => {},
      tailscaleOptions: {
        preflightFn: async () => ({
          installed: true,
          binPath: "tailscale",
          backendState: "Running",
          ready: true,
          detail: "ok",
        }),
        runCommandFn: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
        spawnFn: (): ManagedFunnelProcess => {
          spawnCount += 1;
          return {
            stdout: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(`Available on ${funnelUrl}/\n`));
              },
            }),
            stderr: new ReadableStream<Uint8Array>({ start() {} }),
            exited: new Promise<number>(() => {}),
            kill() {},
          };
        },
      },
      watchdogOptions: {
        initialDelayMs: 60_000,
        intervalMs: 60_000,
        backoffScheduleMs: [5],
        jitterRatio: 0,
        probeFn: async () => ({ configured: true, ok: true, latencyMs: 5 }),
      },
    });
    expect(h).not.toBeNull();
    handles.push(h!);

    const adminToken = await h!.maintenance.runDbOperation(() => h!.runtime!.stores.tokens.getAdminToken());
    const headers = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };

    // Start with a reachable external URL configured before switching to Funnel during maintenance.
    await h!.runtime!.configStore.update((c) => ({ ...c, publicBaseUrl: priorExternalUrl }));
    h!.runtime!.config.publicBaseUrl = priorExternalUrl;

    const originalUpdate = h!.runtime!.configStore.update.bind(h!.runtime!.configStore);
    let blockWrites = true;
    h!.runtime!.configStore.update = async (updater) => {
      if (blockWrites) {
        throw new BackupRestoreError("MAINTENANCE_ACTIVE", "Backup in progress");
      }
      return originalUpdate(updater);
    };

    const startRes = await fetch(`${h!.url}/api/admin/tunnel/tailscale/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ httpsPort: 10000 }),
    });
    expect(startRes.status).toBe(503);
    const startJson = (await startRes.json()) as { ok: boolean; code: string; pendingPersist?: boolean };
    expect(startJson.ok).toBe(false);
    expect(startJson.code).toBe("MAINTENANCE_ACTIVE");
    expect(startJson.pendingPersist).toBe(true);
    expect(h!.tailscale!.isRunning()).toBe(true);
    expect(h!.tailscale!.isManagedIntentActive()).toBe(true);
    expect(h!.tailscale!.isPendingUrlPersist()).toBe(true);
    expect(h!.runtime!.config.publicBaseUrl).toBe(priorExternalUrl);
    expect(spawnCount).toBe(1);

    // Maintenance finishes; a SINGLE watchdog probe publishes the new Funnel URL immediately without restarting Funnel.
    blockWrites = false;
    await h!.watchdog!.probeNow();

    expect(spawnCount).toBe(1);
    expect(h!.tailscale!.isPendingUrlPersist()).toBe(false);
    expect(h!.runtime!.config.publicBaseUrl).toBe(funnelUrl);
    expect(h!.runtime!.config.tailscaleHttpsPort).toBe(10000);
    expect(h!.runtime!.config.autoStartTailscaleFunnel).toBe(true);
  });

  test("WP6 re-audit: requested HTTPS port and auto-start preference survive transient startup failure into recovery", async () => {
    const dataDir = await makeTempDir("gmcp-wp6-port-persist-");
    const recoveredUrl = makeHttps("port-10000.example.ts.net");
    let backendReady = false;
    const spawnedArgs: string[][] = [];

    const h = await startGmcpServer({
      dataDir,
      portOverride: 0,
      disableBackgroundServices: false,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      logger: () => {},
      tailscaleOptions: {
        preflightFn: async () =>
          backendReady
            ? { installed: true, binPath: "tailscale", backendState: "Running", ready: true, detail: "ok" }
            : { installed: true, binPath: "tailscale", backendState: "Starting", ready: false, detail: "daemon starting" },
        runCommandFn: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
        spawnFn: (_bin, args): ManagedFunnelProcess => {
          spawnedArgs.push(args);
          return {
            stdout: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(`Available on ${recoveredUrl}/\n`));
              },
            }),
            stderr: new ReadableStream<Uint8Array>({ start() {} }),
            exited: new Promise<number>(() => {}),
            kill() {},
          };
        },
      },
      watchdogOptions: {
        initialDelayMs: 60_000,
        intervalMs: 60_000,
        backoffScheduleMs: [5],
        jitterRatio: 0,
        probeFn: async () => ({ configured: true, ok: true, latencyMs: 5 }),
      },
    });
    expect(h).not.toBeNull();
    handles.push(h!);

    const adminToken = await h!.maintenance.runDbOperation(() => h!.runtime!.stores.tokens.getAdminToken());
    const headers = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };

    expect(h!.runtime!.config.tailscaleHttpsPort).toBe(443);
    expect(h!.runtime!.config.autoStartTailscaleFunnel).toBe(false);

    const startRes = await fetch(`${h!.url}/api/admin/tunnel/tailscale/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ httpsPort: 10000 }),
    });
    expect(startRes.status).toBe(500);
    expect(h!.tailscale!.isManagedIntentActive()).toBe(true);
    expect(h!.tailscale!.getDesiredHttpsPort()).toBe(10000);
    expect(h!.runtime!.config.tailscaleHttpsPort).toBe(443);

    backendReady = true;
    await h!.watchdog!.probeNow();
    await h!.watchdog!.probeNow();

    expect(spawnedArgs.length).toBe(1);
    expect(spawnedArgs[0]).toContain("--https=10000");
    expect(h!.runtime!.config.publicBaseUrl).toBe(recoveredUrl);
    expect(h!.runtime!.config.tailscaleHttpsPort).toBe(10000);
    expect(h!.runtime!.config.autoStartTailscaleFunnel).toBe(true);
  });

  test("WP6 re-audit: explicit external URL cancels managed intent when idle and refuses during active maintenance", async () => {
    const dataDir = await makeTempDir("gmcp-wp6-external-cancel-");
    const externalUrl = makeHttps("custom-cf.example.test");

    const h = await startGmcpServer({
      dataDir,
      portOverride: 0,
      disableBackgroundServices: false,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      logger: () => {},
      watchdogOptions: {
        initialDelayMs: 60_000,
        intervalMs: 60_000,
        probeFn: async () => ({ configured: true, ok: true, latencyMs: 5 }),
      },
    });
    expect(h).not.toBeNull();
    handles.push(h!);

    const adminToken = await h!.maintenance.runDbOperation(() => h!.runtime!.stores.tokens.getAdminToken());
    const headers = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };

    await h!.runtime!.configStore.update((c) => ({ ...c, autoStartTailscaleFunnel: true }));
    h!.runtime!.config.autoStartTailscaleFunnel = true;
    h!.tailscale!.setManagedIntent(true, makeHttps("stale.example.ts.net"));
    expect(h!.tailscale!.isRunning()).toBe(false);
    expect(h!.tailscale!.isManagedIntentActive()).toBe(true);

    // During active maintenance, switching to an external URL must return 503 WITHOUT clearing managed intent.
    const origGetState = h!.maintenance.getState.bind(h!.maintenance);
    h!.maintenance.getState = () => "backup_running";
    const blockedRes = await fetch(`${h!.url}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ publicBaseUrl: externalUrl }),
    });
    expect(blockedRes.status).toBe(503);
    expect(h!.tailscale!.isManagedIntentActive()).toBe(true);
    h!.maintenance.getState = origGetState;

    const cfgRes = await fetch(`${h!.url}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ publicBaseUrl: externalUrl }),
    });
    expect(cfgRes.status).toBe(200);
    const cfgJson = (await cfgRes.json()) as {
      ok: boolean;
      config: { publicBaseUrl: string; autoStartTailscaleFunnel: boolean };
    };
    expect(cfgJson.ok).toBe(true);
    expect(cfgJson.config.publicBaseUrl).toBe(externalUrl);
    expect(cfgJson.config.autoStartTailscaleFunnel).toBe(false);
    expect(h!.tailscale!.isManagedIntentActive()).toBe(false);
    expect(h!.tailscale!.getManagedUrl()).toBeNull();

    // Also verify when managedIntent is already false and Funnel is not running, autoStartTailscaleFunnel is still cleared.
    await h!.runtime!.configStore.update((c) => ({ ...c, autoStartTailscaleFunnel: true }));
    h!.runtime!.config.autoStartTailscaleFunnel = true;
    expect(h!.tailscale!.isRunning()).toBe(false);
    expect(h!.tailscale!.isManagedIntentActive()).toBe(false);

    const cfgRes2 = await fetch(`${h!.url}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ publicBaseUrl: makeHttps("other-ext.example.test") }),
    });
    expect(cfgRes2.status).toBe(200);
    const cfgJson2 = (await cfgRes2.json()) as {
      ok: boolean;
      config: { autoStartTailscaleFunnel: boolean };
    };
    expect(cfgJson2.ok).toBe(true);
    expect(cfgJson2.config.autoStartTailscaleFunnel).toBe(false);
    expect(h!.tailscale!.isManagedIntentActive()).toBe(false);
  });
});
