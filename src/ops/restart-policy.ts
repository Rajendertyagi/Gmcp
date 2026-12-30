import net from "node:net";
import { setTimeout as sleepWithSignal } from "node:timers/promises";

export interface RestartDecisionInput {
  restarts: number;
  maxRestarts: number;
  uptimeMs: number;
  stableUptimeMs: number;
}

export interface RestartDecision {
  shouldRestart: boolean;
  restarts: number;
  attempt: number;
  resetForStability: boolean;
}

/**
 * Shared restart budget and stable-uptime reset calculation used by both the
 * GMcp server supervisor and managed child processes.
 */
export function evaluateRestartBudget(input: RestartDecisionInput): RestartDecision {
  const maxRestarts = Math.max(0, input.maxRestarts);
  const resetForStability = input.uptimeMs >= Math.max(0, input.stableUptimeMs);
  const current = resetForStability ? 0 : Math.max(0, input.restarts);

  if (current >= maxRestarts) {
    return {
      shouldRestart: false,
      restarts: current,
      attempt: current,
      resetForStability,
    };
  }

  const next = current + 1;
  return {
    shouldRestart: true,
    restarts: next,
    attempt: next,
    resetForStability,
  };
}

/**
 * AbortSignal-aware restart backoff sleep. Resolves `true` if the delay elapsed
 * normally, or `false` immediately if `signal` is aborted.
 */
export async function waitForRestartDelay(delayMs: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  if (delayMs <= 0) return true;
  try {
    await sleepWithSignal(delayMs, undefined, signal ? { signal } : undefined);
    return !signal?.aborted;
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return false;
    }
    if (signal?.aborted) return false;
    throw err;
  }
}

/**
 * Probes whether `host:port` is currently free to bind exclusively.
 * Never interacts with or terminates any external process holding the port.
 */
export function isPortAvailable(host: string, port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const srv = net.createServer();
    srv.unref();

    const finish = (available: boolean) => {
      if (settled) return;
      settled = true;
      resolve(available);
    };

    srv.once("error", () => {
      try {
        srv.close();
      } catch {
        // ignore
      }
      finish(false);
    });

    srv.once("listening", () => {
      srv.close(() => finish(true));
    });

    try {
      srv.listen({ host, port, exclusive: true });
    } catch {
      finish(false);
    }
  });
}

export interface WaitForPortAvailableOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
  checkPortFn?: (host: string, port: number) => Promise<boolean>;
}

export interface WaitForPortAvailableResult {
  available: boolean;
  waitedMs: number;
  aborted: boolean;
}

/**
 * Polls `checkPortFn(host, port)` with a bounded timeout until the port becomes
 * available, the timeout expires, or `signal` is aborted.
 */
export async function waitForPortAvailable(
  host: string,
  port: number,
  opts: WaitForPortAvailableOptions = {},
): Promise<WaitForPortAvailableResult> {
  const timeoutMs = Math.max(0, opts.timeoutMs ?? 5_000);
  const pollIntervalMs = Math.max(10, opts.pollIntervalMs ?? 100);
  const checkPort = opts.checkPortFn ?? isPortAvailable;
  const signal = opts.signal;
  const startedAt = Date.now();

  if (signal?.aborted) {
    return { available: false, waitedMs: 0, aborted: true };
  }

  while (true) {
    let available: boolean;
    try {
      available = await checkPort(host, port);
    } catch {
      available = false;
    }
    if (signal?.aborted) {
      return { available: false, waitedMs: Date.now() - startedAt, aborted: true };
    }
    if (available) {
      return { available: true, waitedMs: Date.now() - startedAt, aborted: false };
    }
    const elapsed = Date.now() - startedAt;
    const remaining = timeoutMs - elapsed;
    if (remaining <= 0) {
      return { available: false, waitedMs: elapsed, aborted: false };
    }
    const keepWaiting = await waitForRestartDelay(Math.min(pollIntervalMs, remaining), signal);
    if (!keepWaiting) {
      return { available: false, waitedMs: Date.now() - startedAt, aborted: true };
    }
  }
}
