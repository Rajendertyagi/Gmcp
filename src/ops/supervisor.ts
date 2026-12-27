import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { redactString } from "../security/redact.ts";

export const DEFAULT_MAX_CRASH_RESTARTS = 3;
export const DEFAULT_RESTART_DELAY_MS = 1_000;
export const DEFAULT_STABLE_UPTIME_MS = 60_000;

export interface CrashLogEntry {
  ts?: string;
  source: string;
  action: "fatal_shutdown" | "restarting" | "restart_limit_reached";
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
export function logCrashCause(dataDir: string, entry: CrashLogEntry): void {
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
    appendFileSync(getCrashLogPath(dataDir), `${JSON.stringify(payload)}\n`, "utf8");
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
  signal?: AbortSignal;
  stdio?: "inherit" | "pipe" | "ignore";
  onEvent?: (entry: CrashLogEntry) => void;
}

export async function runSupervised(options: SupervisorOptions): Promise<number> {
  const maxRestarts = Math.max(0, options.maxRestarts ?? DEFAULT_MAX_CRASH_RESTARTS);
  const restartDelayMs = Math.max(0, options.restartDelayMs ?? DEFAULT_RESTART_DELAY_MS);
  const stableUptimeMs = Math.max(0, options.stableUptimeMs ?? DEFAULT_STABLE_UPTIME_MS);
  const workerArgv = options.argv ?? buildWorkerArgv();
  const baseEnv = options.env ?? process.env;
  const stdio = options.stdio ?? "inherit";

  let stopRequested = false;
  let activeProc: ReturnType<typeof Bun.spawn> | null = null;
  let restarts = 0;

  const requestStop = (reason: string) => {
    if (stopRequested) return;
    stopRequested = true;
    console.log(`[gmcp-supervisor] stopping (${reason})`);
    if (activeProc) {
      try {
        activeProc.kill();
      } catch {
        // ignore
      }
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
      const startedAt = Date.now();
      const proc = Bun.spawn(workerArgv, {
        env: { ...baseEnv, GMCP_SUPERVISED: "1" },
        stdin: stdio,
        stdout: stdio,
        stderr: stdio,
      });
      activeProc = proc;

      const exitCode = await proc.exited.catch(() => -1);
      activeProc = null;
      const uptimeMs = Date.now() - startedAt;

      if (stopRequested || exitCode === 0) {
        return 0;
      }

      if (uptimeMs >= stableUptimeMs) {
        restarts = 0;
      }

      if (restarts >= maxRestarts) {
        const entry: CrashLogEntry = {
          source: "supervisor",
          action: "restart_limit_reached",
          exitCode,
          attempt: restarts,
          maxRestarts,
          uptimeMs,
          error: `Worker crashed with exit code ${exitCode} after ${restarts}/${maxRestarts} restarts`,
        };
        logCrashCause(options.dataDir, entry);
        options.onEvent?.(entry);
        console.error(
          `[gmcp-supervisor] restart limit reached (${restarts}/${maxRestarts}) after exit code ${exitCode}; see ${getCrashLogPath(options.dataDir)}`,
        );
        return exitCode || 1;
      }

      restarts += 1;
      const entry: CrashLogEntry = {
        source: "supervisor",
        action: "restarting",
        exitCode,
        attempt: restarts,
        maxRestarts,
        uptimeMs,
        error: `Worker crashed with exit code ${exitCode}; restarting (${restarts}/${maxRestarts})`,
      };
      logCrashCause(options.dataDir, entry);
      options.onEvent?.(entry);
      console.warn(
        `[gmcp-supervisor] worker exited with code ${exitCode}; restarting ${restarts}/${maxRestarts} in ${restartDelayMs}ms (see ${getCrashLogPath(options.dataDir)})`,
      );

      if (restartDelayMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, restartDelayMs);
          if (stopRequested || options.signal?.aborted) {
            clearTimeout(timer);
            resolve();
            return;
          }
          options.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      }
    }
    return 0;
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
