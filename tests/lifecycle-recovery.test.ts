import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { LIMIT_SPECS } from "../src/config.ts";
import { startGmcpServer, type GmcpServerHandle } from "../src/server.ts";
import { acquireDataDirLock } from "../src/store/database.ts";
import { getCrashLogPath, RESTART_EXIT_CODE, runSupervised } from "../src/ops/supervisor.ts";
import { waitForPortAvailable } from "../src/ops/restart-policy.ts";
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
  type WatchdogRestartContext,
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
  test("G1: graceful shutdown drains active DB op, cancels in-flight tunnel restart, and releases lock", async () => {
    const dataDir = await makeTempDir("gmcp-wp6-g1-");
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

    let spawnedProcKilled = false;
    let releaseExit!: (code: number) => void;
    let spawnEntered!: () => void;
    const spawnEnteredPromise = new Promise<void>((r) => {
      spawnEntered = r;
    });
    const ctrl = new TailscaleFunnelController({
      preflightFn: async () => ({
        installed: true,
        binPath: "tailscale",
        backendState: "Running",
        ready: true,
        detail: "ready",
      }),
      spawnFn: (): ManagedFunnelProcess => {
        spawnEntered();
        return {
          stdout: new ReadableStream<Uint8Array>({ start() {} }),
          stderr: new ReadableStream<Uint8Array>({ start() {} }),
          exited: new Promise<number>((r) => {
            releaseExit = r;
          }),
          kill() {
            spawnedProcKilled = true;
            releaseExit(1);
          },
        };
      },
      runCommandFn: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
    });

    let restartStarted!: () => void;
    const restartStartedPromise = new Promise<void>((r) => {
      restartStarted = r;
    });
    let observedSignalAborted = false;
    let configWrites = 0;
    const tsUrl = makeHttps(makeTsHost("g1-test"));

    const wd = new TunnelWatchdog({
      port: h!.port,
      instanceId: h!.instanceId,
      getPublicBaseUrl: () => tsUrl,
      initialDelayMs: 0,
      isManagedTailscaleActive: () => true,
      getManagedTailscaleUrl: () => tsUrl,
      probeFn: async () => ({ configured: true, ok: false, reason: "unreachable" }),
      restartManagedTailscaleFn: async (ctx) => {
        restartStarted();
        const res = await ctrl.start(h!.port, 443, { signal: ctx.signal });
        observedSignalAborted = ctx.signal.aborted;
        if (res.ok && !ctx.signal.aborted) {
          configWrites += 1;
        }
        return { ok: res.ok, cancelled: res.code === "cancelled", ...(res.error ? { error: res.error } : {}) };
      },
    });

    await wd.probeNow();
    const secondProbe = wd.probeNow();
    await Promise.all([restartStartedPromise, spawnEnteredPromise]);
    // Let start() attach its abort listener on the next microtask before suspending.
    await Promise.resolve();

    const suspendPromise = wd.suspend();
    const tsStopPromise = ctrl.stop({ skipStatus: true });
    const serverStopPromise = h!.stop("test_g1_shutdown");

    await Promise.all([secondProbe, suspendPromise, tsStopPromise]);
    releaseDbOp();
    await dbOp;
    await serverStopPromise;

    expect(observedSignalAborted).toBe(true);
    expect(spawnedProcKilled).toBe(true);
    expect(configWrites).toBe(0);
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
      const verifiedKillPids: number[] = [];
      const abortVerified = new AbortController();
      const supVerified = runSupervised({
        dataDir,
        argv: [process.execPath, "-e", "setTimeout(() => {}, 30000);"],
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
      await Bun.sleep(100);
      abortVerified.abort();
      expect(await supVerified).toBe(0);
      expect(verifiedKillPids.length).toBe(1);

      const unverifiedKillPids: number[] = [];
      const abortUnverified = new AbortController();
      const supUnverified = runSupervised({
        dataDir,
        argv: [process.execPath, "-e", "setTimeout(() => {}, 30000);"],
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
      await Bun.sleep(100);
      abortUnverified.abort();
      expect(await supUnverified).toBe(0);
      expect(unverifiedKillPids).toEqual([]);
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

  test("G7: in-flight AbortSignal cancels Tailscale start inside withLock() (P1-4) and owned-handler check protects foreign Funnels", async () => {
    let childKilled = false;
    let resolveChildExit!: (code: number) => void;
    let secondSpawnEntered!: () => void;
    const secondSpawnEnteredPromise = new Promise<void>((r) => {
      secondSpawnEntered = r;
    });
    let spawnCount = 0;
    const managedUrl = makeHttps(makeTsHost("g7-managed"));
    const boxHost = makeTsHost("my-box");
    const boxUrl = makeHttps(boxHost);

    const ctrl = new TailscaleFunnelController({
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
          let resolveFirstExit!: (code: number) => void;
          return {
            stdout: new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(new TextEncoder().encode(`Available on ${managedUrl}/\n`));
              },
            }),
            stderr: new ReadableStream<Uint8Array>({ start() {} }),
            exited: new Promise<number>((r) => {
              resolveFirstExit = r;
            }),
            kill() {
              resolveFirstExit(0);
            },
          };
        }
        secondSpawnEntered();
        return {
          stdout: new ReadableStream<Uint8Array>({ start() {} }),
          stderr: new ReadableStream<Uint8Array>({ start() {} }),
          exited: new Promise<number>((r) => {
            resolveChildExit = r;
          }),
          kill() {
            childKilled = true;
            resolveChildExit(1);
          },
        };
      },
      runCommandFn: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
    });

    const initial = await ctrl.start(8788, 443);
    expect(initial.ok).toBe(true);

    let restartEntered!: () => void;
    const restartEnteredPromise = new Promise<void>((r) => {
      restartEntered = r;
    });
    let restartResultCode: string | undefined;
    let staleConfigWrites = 0;

    const wd = new TunnelWatchdog({
      port: 8788,
      instanceId: "inst-g7",
      getPublicBaseUrl: () => managedUrl,
      initialDelayMs: 0,
      isManagedTailscaleActive: () => ctrl.isManagedIntentActive(),
      getManagedTailscaleUrl: () => ctrl.getManagedUrl(),
      probeFn: async () => ({ configured: true, ok: false, reason: "unreachable" }),
      restartManagedTailscaleFn: async (ctx: WatchdogRestartContext) => {
        restartEntered();
        const res = await ctrl.start(8788, 443, {
          signal: ctx.signal,
          expectedManagedOrigin: ctx.expectedManagedOrigin,
          requireManagedIntent: true,
        });
        restartResultCode = res.code;
        if (res.ok && !ctx.signal.aborted) {
          staleConfigWrites += 1;
        }
        return { ok: res.ok, cancelled: res.code === "cancelled" };
      },
    });

    await wd.probeNow();
    const healProbe = wd.probeNow();
    await Promise.all([restartEnteredPromise, secondSpawnEnteredPromise]);
    await Promise.resolve();

    wd.cancelRecovery();
    await healProbe;
    expect(restartResultCode).toBe("cancelled");
    expect(childKilled).toBe(true);
    expect(staleConfigWrites).toBe(0);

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
    expect(inspectFunnelOwnerForPort(ownedStatusJson, 443, 8788).owned).toBe(true);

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

  test("G9: maintenance suspend aborts in-flight recovery, suppresses auto-heal, and resume restores monitoring", async () => {
    let restarts = 0;
    let probeAborted = false;
    let probeEntered!: () => void;
    const probeEnteredPromise = new Promise<void>((r) => {
      probeEntered = r;
    });
    const g9Url = makeHttps(makeTsHost("g9"));

    const wd = new TunnelWatchdog({
      port: 8788,
      instanceId: "inst-g9",
      getPublicBaseUrl: () => g9Url,
      initialDelayMs: 60_000,
      isManagedTailscaleActive: () => true,
      getManagedTailscaleUrl: () => g9Url,
      probeFn: async (_url, _id, _t, signal) => {
        probeEntered();
        return new Promise((resolve) => {
          signal?.addEventListener(
            "abort",
            () => {
              probeAborted = true;
              resolve({ configured: true, ok: false, reason: "aborted" });
            },
            { once: true },
          );
        });
      },
      restartManagedTailscaleFn: async () => {
        restarts += 1;
        return { ok: true };
      },
    });

    wd.start();
    const inFlight = wd.probeNow();
    await probeEnteredPromise;

    await wd.suspend();
    await inFlight;
    expect(probeAborted).toBe(true);
    expect(wd.isSuspended()).toBe(true);
    expect(restarts).toBe(0);

    await wd.probeNow();
    expect(restarts).toBe(0);

    wd.resume(true);
    expect(wd.isSuspended()).toBe(false);
    wd.stop();
  });

  test("G10: curated settings expose common/advanced tiers, validate/clamp limits, and separate SQLite vs bootstrap restart flags", async () => {
    const commonSpecs = LIMIT_SPECS.filter((s) => s.tier === "common");
    const advancedSpecs = LIMIT_SPECS.filter((s) => s.tier === "advanced");
    expect(commonSpecs.length).toBe(6);
    expect(advancedSpecs.length).toBe(11);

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
    expect(stateJson.limitSpecs.filter((s) => s.tier === "common").length).toBe(6);
    expect(stateJson.limitSpecs.filter((s) => s.tier === "advanced").length).toBe(11);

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
      clamped?: Array<{ key: string; saved: number; bound: string }>;
      config: { autoStartTailscaleFunnel: boolean; allowEditsWithoutBackup: boolean; limits: { requestTimeoutMs: number } };
    };
    expect(liveJson.ok).toBe(true);
    expect(liveJson.restartRequired).toBe(false);
    expect(liveJson.config.autoStartTailscaleFunnel).toBe(true);
    expect(liveJson.config.allowEditsWithoutBackup).toBe(true);
    expect(liveJson.config.limits.requestTimeoutMs).toBe(3_600_000);
    expect(liveJson.clamped?.some((c) => c.key === "requestTimeoutMs" && c.bound === "max")).toBe(true);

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

  test("G11: concurrent independent MCP repo sessions stay isolated during live settings updates and watchdog probes", async () => {
    const dataDir = await makeTempDir("gmcp-wp6-g11-data-");
    const repoADir = await makeTempDir("gmcp-wp6-g11-repoA-");
    const repoBDir = await makeTempDir("gmcp-wp6-g11-repoB-");
    await writeFile(path.join(repoADir, "marker.txt"), "ALPHA_ONLY\n", "utf8");
    await writeFile(path.join(repoBDir, "marker.txt"), "BETA_ONLY\n", "utf8");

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
    const adminHeaders = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };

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

    const [outA, outB, cfgRes, healthRes] = await Promise.all([
      mcpCall("repo-a", 1),
      mcpCall("repo-b", 2),
      fetch(`${h!.url}/api/admin/config`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ limits: { cmdTimeoutMs: 90_000 } }),
      }),
      fetch(`${h!.url}/health`),
    ]);

    expect(outA).toContain("ALPHA_ONLY");
    expect(outA).not.toContain("BETA_ONLY");
    expect(outB).toContain("BETA_ONLY");
    expect(outB).not.toContain("ALPHA_ONLY");
    expect(cfgRes.status).toBe(200);
    expect(healthRes.status).toBe(200);
  });
});
