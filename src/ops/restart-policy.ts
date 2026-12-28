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
