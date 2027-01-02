import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";
import { killPidTreeSafe } from "../mcp/tools/proc.ts";
import { redactString } from "../security/redact.ts";
import {
  applyBootstrapEnvOverrides,
  DEFAULT_BOOTSTRAP_CONFIG,
  loadBootstrapConfig,
} from "../store/bootstrap-config.ts";
import { GMCP_DB_FILENAME } from "../store/schema.ts";
import {
  evaluateRestartBudget,
  isPortAvailable,
  waitForPortAvailable,
  waitForRestartDelay,
} from "./restart-policy.ts";
import {
  createWinJobObject,
  verifyWinProcessIdentity,
  type WinJobHandle,
  type WinProcessIdentityCheck,
} from "./win-job.ts";

export const DEFAULT_MAX_CRASH_RESTARTS = 3;
export const DEFAULT_RESTART_DELAY_MS = 1_000;
export const DEFAULT_STABLE_UPTIME_MS = 60_000;
export const DEFAULT_GRACEFUL_STOP_TIMEOUT_MS = 6_000;
export const DEFAULT_PORT_RELEASE_TIMEOUT_MS = 5_000;
export const DEFAULT_JOB_BARRIER_TIMEOUT_MS = 5_000;
export const RESTART_EXIT_CODE = 75; // EX_TEMPFAIL: intentional worker self-restart requested
const MAX_CRASH_LOG_BYTES = 1_048_576; // Rotate crash.log -> crash.log.1 above 1 MB

export interface CrashLogEntry {
  ts?: string;
  source: string;
  action: "fatal_shutdown" | "restarting" | "restart_limit_reached" | "port_occupied";
  exitCode?: number | null;
  attempt?: number;
  maxRestarts?: number;
  uptimeMs?: number;
  error?: string;
}

export function getCrashLogPath(dataDir: string): string {
  return path.join(dataDir, "crash.log");
}

/**
 * Synchronously appends a crash cause record to `<dataDir>/crash.log`
 * so the entry is guaranteed on disk even during uncaughtException exits.
 */
export interface SupervisorBootLimits {
  maxRestarts: number;
  restartDelayMs: number;
  stableUptimeMs: number;
  maxCrashLogBytes: number;
}

/**
 * Reads supervisor limits once from `gmcp.sqlite` using a short-lived read-only connection
 * and closes the DB immediately in `finally`. Falls back to defaults if absent or unreadable.
 */
export function readSupervisorLimitsFromSqlite(dataDir: string): SupervisorBootLimits {
  const defaults: SupervisorBootLimits = {
    maxRestarts: DEFAULT_MAX_CRASH_RESTARTS,
    restartDelayMs: DEFAULT_RESTART_DELAY_MS,
    stableUptimeMs: DEFAULT_STABLE_UPTIME_MS,
    maxCrashLogBytes: MAX_CRASH_LOG_BYTES,
  };
  const dbPath = path.join(dataDir, GMCP_DB_FILENAME);
  if (!existsSync(dbPath)) return defaults;

  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    const row = db
      .query<{ value_json: string }, [string]>("SELECT value_json FROM settings WHERE key = ?")
      .get("limits");
    if (!row?.value_json) return defaults;
    const parsed = JSON.parse(row.value_json) as Record<string, unknown>;
    const pickInt = (key: string, min: number, fallback: number): number => {
      const v = parsed?.[key];
      return typeof v === "number" && Number.isInteger(v) && v >= min ? v : fallback;
    };
    return {
      maxRestarts: pickInt("supervisorMaxCrashRestarts", 0, defaults.maxRestarts),
      restartDelayMs: pickInt("supervisorRestartDelayMs", 1, defaults.restartDelayMs),
      stableUptimeMs: pickInt("supervisorStableUptimeMs", 1, defaults.stableUptimeMs),
      maxCrashLogBytes: pickInt("supervisorMaxCrashLogBytes", 1, defaults.maxCrashLogBytes),
    };
  } catch {
    return defaults;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

export function logCrashCause(
  dataDir: string,
  entry: CrashLogEntry,
  maxCrashLogBytes: number = MAX_CRASH_LOG_BYTES,
): void {
  try {
    mkdirSync(dataDir, { recursive: true });
    const payload = {
      ts: entry.ts ?? new Date().toISOString(),
      source: entry.source,
      action: entry.action,
      ...(entry.exitCode !== undefined ? { exitCode: entry.exitCode } : {}),
      ...(entry.attempt !== undefined ? { attempt: entry.attempt } : {}),
      ...(entry.maxRestarts !== undefined ? { maxRestarts: entry.maxRestarts } : {}),
      ...(entry.uptimeMs !== undefined ? { uptimeMs: entry.uptimeMs } : {}),
      ...(entry.error ? { error: redactString(entry.error).slice(0, 2000) } : {}),
    };
    const logPath = getCrashLogPath(dataDir);
    const rotateAt = Math.max(1, maxCrashLogBytes);
    try {
      const st = statSync(logPath);
      if (st.size >= rotateAt) {
        renameSync(logPath, `${logPath}.1`);
      }
    } catch {
      // File may not exist yet.
    }
    appendFileSync(logPath, `${JSON.stringify(payload)}\n`, "utf8");
  } catch {
    // Never mask the original crash if crash.log cannot be written.
  }
}

export function isCompiledBinary(execPath: string = process.execPath): boolean {
  const base = path.basename(execPath).toLowerCase();
  return base !== "bun" && base !== "bun.exe";
}

export function buildWorkerArgv(
  execPath: string = process.execPath,
  argv: string[] = process.argv,
  compiled: boolean = isCompiledBinary(execPath),
): string[] {
  if (compiled) {
    return [execPath, ...argv.slice(2)];
  }
  const script = argv[1];
  return script ? [execPath, script, ...argv.slice(2)] : [execPath, ...argv.slice(2)];
}

export interface SupervisorOptions {
  dataDir: string;
  argv?: string[];
  env?: Record<string, string | undefined>;
  maxRestarts?: number;
  restartDelayMs?: number;
  stableUptimeMs?: number;
  maxCrashLogBytes?: number;
  gracefulStopTimeoutMs?: number;
  portReleaseTimeoutMs?: number;
  jobBarrierTimeoutMs?: number;
  enableJobBarrier?: boolean;
  skipPortCheck?: boolean;
  portCheckHost?: string;
  portCheckPort?: number;
  signal?: AbortSignal;
  stdio?: "inherit" | "pipe" | "ignore";
  onEvent?: (entry: CrashLogEntry) => void;
  // Injectable hooks for deterministic testing
  checkPortFn?: (host: string, port: number) => Promise<boolean>;
  createJobObjectFn?: () => WinJobHandle | null;
  killPidTreeFn?: (pid: number) => Promise<void> | void;
  verifyProcessIdentityFn?: (
    pid: number,
    expected: { startedAtMs?: number; execPath?: string },
  ) => WinProcessIdentityCheck;
}

interface ActiveWorkerState {
  proc: ReturnType<typeof Bun.spawn>;
  job: WinJobHandle | null;
  jobAttached: boolean;
  startedAtMs: number;
  ipcCapable: boolean;
  shutdownSent: boolean;
  stopEscalationTimer: ReturnType<typeof setTimeout> | null;
  forceKillVerifyTimer: ReturnType<typeof setTimeout> | null;
}

async function resolvePortTarget(
  options: SupervisorOptions,
  baseEnv: Record<string, string | undefined>,
): Promise<{ bindHost: string; port: number }> {
  if (options.portCheckHost !== undefined && options.portCheckPort !== undefined) {
    return { bindHost: options.portCheckHost, port: options.portCheckPort };
  }
  try {
    const loaded = await loadBootstrapConfig(options.dataDir, baseEnv);
    return {
      bindHost: options.portCheckHost ?? loaded.effectiveConfig.bindHost,
      port: options.portCheckPort ?? loaded.effectiveConfig.port,
    };
  } catch {
    try {
      const effective = applyBootstrapEnvOverrides({ ...DEFAULT_BOOTSTRAP_CONFIG }, baseEnv);
      return {
        bindHost: options.portCheckHost ?? effective.bindHost,
        port: options.portCheckPort ?? effective.port,
      };
    } catch {
      return {
        bindHost: options.portCheckHost ?? DEFAULT_BOOTSTRAP_CONFIG.bindHost,
        port: options.portCheckPort ?? DEFAULT_BOOTSTRAP_CONFIG.port,
      };
    }
  }
}

export async function runSupervised(options: SupervisorOptions): Promise<number> {
  const bootLimits = readSupervisorLimitsFromSqlite(options.dataDir);
  let maxRestarts = Math.max(0, options.maxRestarts ?? bootLimits.maxRestarts);
  let restartDelayMs = Math.max(0, options.restartDelayMs ?? bootLimits.restartDelayMs);
  let stableUptimeMs = Math.max(0, options.stableUptimeMs ?? bootLimits.stableUptimeMs);
  let maxCrashLogBytes = Math.max(1, options.maxCrashLogBytes ?? bootLimits.maxCrashLogBytes);
  const gracefulStopTimeoutMs = Math.max(50, options.gracefulStopTimeoutMs ?? DEFAULT_GRACEFUL_STOP_TIMEOUT_MS);
  const portReleaseTimeoutMs = Math.max(0, options.portReleaseTimeoutMs ?? DEFAULT_PORT_RELEASE_TIMEOUT_MS);
  const jobBarrierTimeoutMs = Math.max(50, options.jobBarrierTimeoutMs ?? DEFAULT_JOB_BARRIER_TIMEOUT_MS);
  const enableJobBarrier = options.enableJobBarrier ?? options.argv === undefined;
  const skipPortCheck =
    options.skipPortCheck ??
    (options.argv !== undefined && options.portCheckPort === undefined && options.checkPortFn === undefined);

  const workerArgv = options.argv ?? buildWorkerArgv();
  const workerExecPath = workerArgv[0];
  const baseEnv = options.env ?? process.env;
  const stdio = options.stdio ?? "inherit";
  const checkPort = options.checkPortFn ?? isPortAvailable;
  const createJob = options.createJobObjectFn ?? createWinJobObject;
  const killPidTree = options.killPidTreeFn ?? killPidTreeSafe;
  const verifyIdentity = options.verifyProcessIdentityFn ?? verifyWinProcessIdentity;

  if (options.signal?.aborted) {
    return 0;
  }

  let stopRequested = false;
  let stopReason = "stop";
  let activeWorker: ActiveWorkerState | null = null;
  let restarts = 0;
  let loggedDegradedWarning = false;
  const stopController = new AbortController();
  const stopSignal = options.signal
    ? AbortSignal.any([stopController.signal, options.signal])
    : stopController.signal;

  const directHandleKill = (proc: ReturnType<typeof Bun.spawn>): void => {
    if (proc.exitCode !== null) return;
    try {
      proc.kill("SIGKILL");
    } catch {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
  };

  const runFallbackTermination = (worker: ActiveWorkerState, reason: string): void => {
    const { proc, startedAtMs } = worker;
    // Never terminate by PID after the worker subprocess has exited (prevents PID-reuse kills).
    if (proc.exitCode !== null) return;

    // Degraded mode / fallback: verify process identity & lifetime before invoking
    // PID-tree termination while the live Subprocess handle reserves the PID.
    if (process.platform === "win32" && typeof proc.pid === "number" && proc.pid > 0) {
      const idCheck = verifyIdentity(proc.pid, {
        startedAtMs,
        ...(workerExecPath ? { execPath: workerExecPath } : {}),
      });
      if (idCheck.alive && idCheck.verified && proc.exitCode === null) {
        void (async () => {
          try {
            await Promise.race([
              Promise.resolve(killPidTree(proc.pid)).catch(() => {}),
              Bun.sleep(1_500),
            ]);
          } catch {
            // ignore
          }
          // If taskkill failed or did not terminate the worker, fall back to direct OS handle kill.
          if (proc.exitCode === null) {
            directHandleKill(proc);
          }
        })();
        return;
      }
      console.warn(
        `[gmcp-supervisor] skipping fallback PID-tree kill for pid=${proc.pid} (${reason}): identity check failed (${idCheck.reason ?? "unverified"})`,
      );
    }

    directHandleKill(proc);
  };

  const escalateKill = (worker: ActiveWorkerState, reason: string): void => {
    const { proc, job, jobAttached } = worker;
    if (proc.exitCode !== null) return;

    if (jobAttached && job && !job.isClosed()) {
      let terminated: boolean;
      try {
        terminated = job.terminate(1) === true;
      } catch {
        terminated = false;
      }
      if (terminated) {
        // Bounded verification: if TerminateJobObject returned non-zero but the worker
        // handle still has not exited promptly, escalate to identity-safe fallback.
        if (!worker.forceKillVerifyTimer) {
          const verifyMs = Math.min(1_000, gracefulStopTimeoutMs);
          worker.forceKillVerifyTimer = setTimeout(() => {
            worker.forceKillVerifyTimer = null;
            if (proc.exitCode === null) {
              console.warn(
                `[gmcp-supervisor] worker pid=${proc.pid} still alive ${verifyMs}ms after TerminateJobObject; escalating fallback`,
              );
              runFallbackTermination(worker, "job_terminate_verify_timeout");
            }
          }, verifyMs);
          worker.forceKillVerifyTimer.unref?.();
        }
        return;
      }
      console.warn(
        `[gmcp-supervisor] TerminateJobObject failed for pid=${proc.pid} (${reason}); escalating to identity-safe fallback`,
      );
      try {
        job.close();
      } catch {
        // ignore
      }
    }

    runFallbackTermination(worker, reason);
  };

  const stopWorkerGracefullyOrEscalate = (worker: ActiveWorkerState, reason: string): void => {
    if (worker.proc.exitCode !== null) return;

    if (worker.ipcCapable && !worker.shutdownSent) {
      worker.shutdownSent = true;
      let sent: boolean;
      try {
        worker.proc.send({ type: "gmcp:shutdown", reason });
        sent = true;
      } catch {
        sent = false;
      }
      if (sent) {
        worker.stopEscalationTimer = setTimeout(() => {
          worker.stopEscalationTimer = null;
          if (worker.proc.exitCode === null) {
            console.warn(
              `[gmcp-supervisor] worker did not exit within ${gracefulStopTimeoutMs}ms after IPC shutdown; escalating termination`,
            );
            escalateKill(worker, "graceful_stop_timeout");
          }
        }, gracefulStopTimeoutMs);
        worker.stopEscalationTimer.unref?.();
        return;
      }
    }

    escalateKill(worker, reason);
  };

  const requestStop = (reason: string) => {
    if (stopRequested) return;
    stopRequested = true;
    stopReason = reason;
    stopController.abort(reason);
    console.log(`[gmcp-supervisor] stopping (${reason})`);
    if (activeWorker) {
      stopWorkerGracefullyOrEscalate(activeWorker, reason);
    }
  };

  const onSigInt = () => requestStop("SIGINT");
  const onSigTerm = () => requestStop("SIGTERM");
  const onAbort = () => requestStop("abort");

  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    while (!stopRequested) {
      const startedAtMs = Date.now();
      const job = createJob();
      let jobAttached = false;
      let assignDone = false;
      let pendingBootWait = false;
      let barrierComplete = !enableJobBarrier;
      let jobBarrierTimer: ReturnType<typeof setTimeout> | null = null;
      let currentWorker: ActiveWorkerState | null = null;

      const sendJobAssigned = () => {
        if (!currentWorker || barrierComplete) return;
        barrierComplete = true;
        if (jobBarrierTimer) {
          clearTimeout(jobBarrierTimer);
          jobBarrierTimer = null;
        }
        try {
          if (stopRequested) {
            currentWorker.shutdownSent = true;
            currentWorker.proc.send({ type: "gmcp:shutdown", reason: stopReason });
          } else {
            currentWorker.proc.send({ type: "gmcp:job_assigned", jobAttached });
          }
        } catch {
          // IPC channel closed before reply; worker exit handler will resolve cleanly.
        }
      };

      const spawnEnv: Record<string, string | undefined> = {
        ...baseEnv,
        GMCP_SUPERVISED: "1",
      };
      if (enableJobBarrier) {
        spawnEnv.GMCP_JOB_BARRIER = "1";
      } else {
        delete spawnEnv.GMCP_JOB_BARRIER;
      }

      let proc: ReturnType<typeof Bun.spawn>;
      try {
        proc = Bun.spawn(workerArgv, {
          env: spawnEnv,
          stdin: stdio,
          stdout: stdio,
          stderr: stdio,
          ipc(message: unknown) {
            if (!message || typeof message !== "object") return;
            const msg = message as { type?: unknown };
            if (msg.type === "gmcp:boot_wait") {
              if (currentWorker) currentWorker.ipcCapable = true;
              if (assignDone) {
                sendJobAssigned();
              } else {
                pendingBootWait = true;
              }
              return;
            }
            if (msg.type === "gmcp:ready") {
              if (currentWorker) currentWorker.ipcCapable = true;
            }
          },
        });
      } catch (spawnErr) {
        try {
          job?.close();
        } catch {
          // ignore
        }
        throw spawnErr;
      }

      currentWorker = {
        proc,
        job,
        jobAttached: false,
        startedAtMs,
        ipcCapable: enableJobBarrier,
        shutdownSent: false,
        stopEscalationTimer: null,
        forceKillVerifyTimer: null,
      };
      activeWorker = currentWorker;

      // Immediately assign worker to its fresh per-generation Job Object before releasing the barrier.
      try {
        jobAttached = job ? job.assignPid(proc.pid) : false;
      } catch {
        jobAttached = false;
      }
      currentWorker.jobAttached = jobAttached;
      assignDone = true;

      if (!jobAttached && process.platform === "win32" && !loggedDegradedWarning) {
        loggedDegradedWarning = true;
        console.warn(
          "[gmcp-supervisor] Windows Job Object attachment unavailable; running in degraded mode (abrupt-crash descendant cleanup cannot be guaranteed without Job Object ownership)",
        );
      }

      if (pendingBootWait) {
        sendJobAssigned();
      } else if (enableJobBarrier && !barrierComplete) {
        jobBarrierTimer = setTimeout(() => {
          jobBarrierTimer = null;
          if (!barrierComplete && currentWorker && currentWorker.proc.exitCode === null) {
            console.error(
              `[gmcp-supervisor] worker failed to complete startup IPC barrier within ${jobBarrierTimeoutMs}ms; terminating`,
            );
            escalateKill(currentWorker, "job_barrier_timeout");
          }
        }, jobBarrierTimeoutMs);
        jobBarrierTimer.unref?.();
      }

      if (stopRequested) {
        stopWorkerGracefullyOrEscalate(currentWorker, stopReason);
      }

      let exitCode = -1;
      try {
        exitCode = await proc.exited.catch(() => -1);
      } finally {
        if (jobBarrierTimer) {
          clearTimeout(jobBarrierTimer);
          jobBarrierTimer = null;
        }
        if (currentWorker.stopEscalationTimer) {
          clearTimeout(currentWorker.stopEscalationTimer);
          currentWorker.stopEscalationTimer = null;
        }
        if (currentWorker.forceKillVerifyTimer) {
          clearTimeout(currentWorker.forceKillVerifyTimer);
          currentWorker.forceKillVerifyTimer = null;
        }
        activeWorker = null;
        // Deterministic OS-level cleanup: closing the Job handle triggers KILL_ON_JOB_CLOSE
        // for any surviving owned descendants with zero PID-reuse risk.
        // In degraded mode (!jobAttached), NEVER invoke taskkill after proc.exited resolves.
        try {
          job?.close();
        } catch {
          // ignore
        }
      }

      const uptimeMs = Date.now() - startedAtMs;

      if (stopRequested || exitCode === 0) {
        return 0;
      }

      const verifyPortBeforeRespawn = async (): Promise<"ready" | "aborted" | "occupied"> => {
        if (skipPortCheck) return "ready";
        const target = await resolvePortTarget(options, baseEnv);
        const portRes = await waitForPortAvailable(target.bindHost, target.port, {
          timeoutMs: portReleaseTimeoutMs,
          signal: stopSignal,
          checkPortFn: checkPort,
        });
        if (portRes.aborted || stopRequested) return "aborted";
        if (!portRes.available) {
          const entry: CrashLogEntry = {
            source: "supervisor",
            action: "port_occupied",
            exitCode,
            uptimeMs,
            error: `Port ${target.bindHost}:${target.port} still occupied after ${portRes.waitedMs}ms; refusing to terminate unrelated process`,
          };
          logCrashCause(options.dataDir, entry, maxCrashLogBytes);
          options.onEvent?.(entry);
          console.error(
            `[gmcp-supervisor] port ${target.bindHost}:${target.port} still occupied after ${portRes.waitedMs}ms; refusing to terminate unrelated process`,
          );
          return "occupied";
        }
        return "ready";
      };

      if (exitCode === RESTART_EXIT_CODE) {
        restarts = 0;
        const refreshedLimits = readSupervisorLimitsFromSqlite(options.dataDir);
        maxRestarts = Math.max(0, options.maxRestarts ?? refreshedLimits.maxRestarts);
        restartDelayMs = Math.max(0, options.restartDelayMs ?? refreshedLimits.restartDelayMs);
        stableUptimeMs = Math.max(0, options.stableUptimeMs ?? refreshedLimits.stableUptimeMs);
        maxCrashLogBytes = Math.max(1, options.maxCrashLogBytes ?? refreshedLimits.maxCrashLogBytes);
        console.log(`[gmcp-supervisor] restart requested (exit code ${RESTART_EXIT_CODE}); restarting worker`);
        const keepGoing = await waitForRestartDelay(Math.min(restartDelayMs, 200), stopSignal);
        if (!keepGoing) return 0;
        const portState = await verifyPortBeforeRespawn();
        if (portState === "aborted") return 0;
        if (portState === "occupied") return 1;
        continue;
      }

      const decision = evaluateRestartBudget({
        restarts,
        maxRestarts,
        uptimeMs,
        stableUptimeMs,
      });
      restarts = decision.restarts;

      if (!decision.shouldRestart) {
        const entry: CrashLogEntry = {
          source: "supervisor",
          action: "restart_limit_reached",
          exitCode,
          attempt: decision.attempt,
          maxRestarts,
          uptimeMs,
          error: `Worker crashed with exit code ${exitCode} after ${decision.attempt}/${maxRestarts} restarts`,
        };
        logCrashCause(options.dataDir, entry, maxCrashLogBytes);
        options.onEvent?.(entry);
        console.error(
          `[gmcp-supervisor] restart limit reached (${decision.attempt}/${maxRestarts}) after exit code ${exitCode}; see ${getCrashLogPath(options.dataDir)}`,
        );
        return exitCode || 1;
      }

      const entry: CrashLogEntry = {
        source: "supervisor",
        action: "restarting",
        exitCode,
        attempt: decision.attempt,
        maxRestarts,
        uptimeMs,
        error: `Worker crashed with exit code ${exitCode}; restarting (${decision.attempt}/${maxRestarts})`,
      };
      logCrashCause(options.dataDir, entry, maxCrashLogBytes);
      options.onEvent?.(entry);
      console.warn(
        `[gmcp-supervisor] worker exited with code ${exitCode}; restarting ${decision.attempt}/${maxRestarts} in ${restartDelayMs}ms (see ${getCrashLogPath(options.dataDir)})`,
      );

      const keepGoing = await waitForRestartDelay(restartDelayMs, stopSignal);
      if (!keepGoing) return 0;
      const portState = await verifyPortBeforeRespawn();
      if (portState === "aborted") return 0;
      if (portState === "occupied") return 1;
    }
    return 0;
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
