import { checkPublicHealth, type PublicHealthStatus } from "./health-check.ts";

export type WatchdogState = "idle" | "healthy" | "degraded" | "offline";

export const RECOVERY_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000] as const;
export const RECOVERY_MAX_BACKOFF_MS = 300_000;
export const RECOVERY_JITTER_RATIO = 0.15;
export const POST_RESTART_VERIFY_DELAY_MS = 5_000;
export const STABLE_HEALTH_RESET_MS = 120_000;

export interface WatchdogStatus {
  state: WatchdogState;
  consecutiveFailures: number;
  zombieFunnelSuspected: boolean;
  healAttempts: number;
  maxHealAttempts: number | null;
  recovering: boolean;
  nextRetryAt?: string;
  nextRetryDelayMs?: number;
  healthySinceAt?: string;
  stableResetRemainingMs?: number;
  lastCheckAt?: string;
  lastOkAt?: string;
  lastError?: string;
  lastHealAttemptAt?: string;
  lastHealResult?: string;
}

export interface WatchdogRestartContext {
  signal: AbortSignal;
  expectedManagedOrigin: string;
  generation: number;
}

export interface TunnelWatchdogOptions {
  port: number;
  instanceId: string;
  getPublicBaseUrl: () => string;
  intervalMs?: number;
  probeTimeoutMs?: number;
  initialDelayMs?: number;
  allowAutoHeal?: boolean;
  isManagedTailscaleActive?: () => boolean;
  getManagedTailscaleUrl?: () => string | null;
  hasPendingManagedTunnelPersist?: () => boolean;
  restartManagedTailscaleFn?: (
    ctx: WatchdogRestartContext,
  ) => Promise<{ ok: boolean; cancelled?: boolean; deferred?: boolean; error?: string }>;
  // Injectable dependencies for deterministic unit testing
  now?: () => number;
  random?: () => number;
  stableHealthResetMs?: number;
  backoffScheduleMs?: readonly number[];
  jitterRatio?: number;
  postRestartVerifyDelayMs?: number;
  scheduleFn?: (cb: () => void, delayMs: number) => unknown;
  clearScheduleFn?: (handle: unknown) => void;
  probeFn?: (
    publicBaseUrl: string,
    expectedInstanceId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<PublicHealthStatus>;
}

function normalizeOrigin(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

function isTailscaleOrigin(origin: string): boolean {
  return /^https:\/\/[a-z0-9.-]+\.ts\.net(?::\d+)?$/i.test(origin);
}

export function computeBackoffDelayMs(
  attempt: number,
  opts?: {
    scheduleMs?: readonly number[];
    jitterRatio?: number;
    maxBackoffMs?: number;
    random?: () => number;
  },
): number {
  const schedule = opts?.scheduleMs && opts.scheduleMs.length > 0 ? opts.scheduleMs : RECOVERY_BACKOFF_MS;
  const idx = Math.min(Math.max(0, attempt - 1), schedule.length - 1);
  const base = schedule[idx] ?? RECOVERY_MAX_BACKOFF_MS;
  const maxMs = opts?.maxBackoffMs ?? RECOVERY_MAX_BACKOFF_MS;
  const ratio = Math.max(0, opts?.jitterRatio ?? RECOVERY_JITTER_RATIO);
  if (ratio === 0) {
    return Math.min(maxMs, Math.max(1_000, Math.round(base)));
  }
  const r = opts?.random ? opts.random() : Math.random();
  // Map [0, 1] -> [-1, +1]
  const factor = 1 + (r * 2 - 1) * ratio;
  const jittered = Math.round(base * factor);
  return Math.min(maxMs, Math.max(1_000, jittered));
}

/**
 * Single-timer background tunnel watchdog:
 * - Never overlaps concurrent probes or schedules overlapping timers.
 * - Normal healthy polling stays on `intervalMs` (60s).
 * - Continuous capped backoff recovery (5s -> 15s -> 30s -> 60s -> 120s -> 300s)
 *   for managed Tailscale Funnel; never permanently abandons recovery.
 * - Enforces escalating backoff even when CLI restart succeeds but subsequent
 *   5s health verification fails (P1-3).
 * - Resets backoff only after 2 minutes of continuous observed healthy operation.
 * - Propagates per-attempt AbortSignal + generation cancellation (P1-4).
 * - Leaves external tunnel providers (Cloudflare, ngrok, custom HTTPS) untouched.
 */
export class TunnelWatchdog {
  private readonly instanceId: string;
  private readonly getPublicBaseUrl: () => string;
  private intervalMs: number;
  private probeTimeoutMs: number;
  private initialDelayMs: number;
  private readonly allowAutoHeal: boolean;
  private readonly isManagedTailscaleActive: () => boolean;
  private readonly getManagedTailscaleUrl: () => string | null;
  private readonly hasPendingManagedTunnelPersist: () => boolean;
  private readonly restartManagedTailscaleFn: TunnelWatchdogOptions["restartManagedTailscaleFn"];
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly stableHealthResetMs: number;
  private readonly backoffScheduleMs: readonly number[];
  private readonly jitterRatio: number;
  private readonly postRestartVerifyDelayMs: number;
  private readonly scheduleFn: (cb: () => void, delayMs: number) => unknown;
  private readonly clearScheduleFn: (handle: unknown) => void;
  private readonly probeFn: NonNullable<TunnelWatchdogOptions["probeFn"]>;

  private nextTimer: unknown = null;
  private started = false;
  private probing = false;
  private suspended = false;
  private generation = 0;
  private activeAttemptAbort: AbortController | null = null;
  private activeProbePromise: Promise<WatchdogStatus> | null = null;
  private lastObservedOrigin = "";

  private state: WatchdogState = "idle";
  private consecutiveFailures = 0;
  private zombieFunnelSuspected = false;
  private healAttempts = 0;
  private nextHealAllowedAtMs: number | null = null;
  private nextRetryAt: string | undefined;
  private nextRetryDelayMs: number | undefined;
  private healthySinceMs: number | undefined;
  private lastCheckAt: string | undefined;
  private lastOkAt: string | undefined;
  private lastError: string | undefined;
  private lastHealAttemptAt: string | undefined;
  private lastHealResult: string | undefined;

  constructor(opts: TunnelWatchdogOptions) {
    this.instanceId = opts.instanceId;
    this.getPublicBaseUrl = opts.getPublicBaseUrl;
    this.intervalMs = opts.intervalMs ?? 60_000;
    this.probeTimeoutMs = opts.probeTimeoutMs ?? 4_000;
    this.initialDelayMs = opts.initialDelayMs ?? 3_000;
    this.allowAutoHeal = opts.allowAutoHeal ?? true;
    this.isManagedTailscaleActive = opts.isManagedTailscaleActive ?? (() => false);
    this.getManagedTailscaleUrl = opts.getManagedTailscaleUrl ?? (() => null);
    this.hasPendingManagedTunnelPersist = opts.hasPendingManagedTunnelPersist ?? (() => false);
    this.restartManagedTailscaleFn = opts.restartManagedTailscaleFn;
    this.now = opts.now ?? (() => Date.now());
    this.random = opts.random ?? (() => Math.random());
    this.stableHealthResetMs = opts.stableHealthResetMs ?? STABLE_HEALTH_RESET_MS;
    this.backoffScheduleMs = opts.backoffScheduleMs ?? RECOVERY_BACKOFF_MS;
    this.jitterRatio = opts.jitterRatio ?? RECOVERY_JITTER_RATIO;
    this.postRestartVerifyDelayMs = opts.postRestartVerifyDelayMs ?? POST_RESTART_VERIFY_DELAY_MS;
    this.scheduleFn =
      opts.scheduleFn ??
      ((cb, delayMs) => {
        const handle = setTimeout(cb, delayMs);
        if (typeof handle.unref === "function") handle.unref();
        return handle;
      });
    this.clearScheduleFn =
      opts.clearScheduleFn ??
      ((handle) => {
        clearTimeout(handle as ReturnType<typeof setTimeout>);
      });
    this.probeFn = opts.probeFn ?? checkPublicHealth;
  }

  updateLimits(limits: {
    intervalMs?: number;
    probeTimeoutMs?: number;
    initialDelayMs?: number;
  }): void {
    if (limits.intervalMs !== undefined) {
      this.intervalMs = Math.max(1_000, limits.intervalMs);
    }
    if (limits.probeTimeoutMs !== undefined) {
      this.probeTimeoutMs = Math.max(500, limits.probeTimeoutMs);
    }
    if (limits.initialDelayMs !== undefined) {
      this.initialDelayMs = Math.max(0, limits.initialDelayMs);
    }
  }

  private clearNextTimer(): void {
    if (this.nextTimer !== null) {
      this.clearScheduleFn(this.nextTimer);
      this.nextTimer = null;
    }
  }

  private abortActiveAttempt(reason: string): void {
    if (this.activeAttemptAbort) {
      try {
        this.activeAttemptAbort.abort(reason);
      } catch {
        // ignore
      }
      this.activeAttemptAbort = null;
    }
  }

  private clearRecoveryScheduleFields(): void {
    this.nextHealAllowedAtMs = null;
    this.nextRetryAt = undefined;
    this.nextRetryDelayMs = undefined;
  }

  private scheduleNext(delayMs: number, expectedGen: number): void {
    if (!this.started || this.suspended || expectedGen !== this.generation) return;
    this.clearNextTimer();
    const safeDelay = Math.max(0, delayMs);
    this.nextTimer = this.scheduleFn(() => {
      this.nextTimer = null;
      if (!this.started || this.suspended || expectedGen !== this.generation) return;
      void this.probeNow();
    }, safeDelay);
  }

  start(): void {
    if (this.started && this.nextTimer !== null) return;
    this.started = true;
    if (this.suspended) return;
    const gen = this.generation;
    const delay = this.initialDelayMs > 0 ? this.initialDelayMs : this.intervalMs;
    this.scheduleNext(delay, gen);
  }

  stop(): void {
    this.started = false;
    this.generation += 1;
    this.abortActiveAttempt("watchdog_stop");
    this.clearNextTimer();
    this.clearRecoveryScheduleFields();
  }

  /**
   * Cancels any in-flight or scheduled recovery attempt (e.g., manual tunnel stop
   * or publicBaseUrl change) without necessarily forcing `idle` when an external URL
   * remains configured.
   */
  cancelRecovery(): void {
    this.generation += 1;
    this.abortActiveAttempt("recovery_cancelled");
    this.clearNextTimer();
    this.clearRecoveryScheduleFields();
    this.healAttempts = 0;
    this.healthySinceMs = undefined;
    this.zombieFunnelSuspected = false;
    if (this.started && !this.suspended) {
      this.scheduleNext(this.intervalMs, this.generation);
    }
  }

  /**
   * Suspends watchdog timers, immediately aborts any in-flight probe or tunnel restart,
   * and awaits completion while suppressing auto-heal (used during maintenance and shutdown).
   */
  async suspend(): Promise<void> {
    this.suspended = true;
    this.generation += 1;
    this.abortActiveAttempt("watchdog_suspend");
    this.clearNextTimer();
    this.clearRecoveryScheduleFields();
    if (this.activeProbePromise) {
      try {
        await this.activeProbePromise;
      } catch {
        // Ignore probe errors during maintenance/shutdown suspension.
      }
    }
  }

  resume(restartTimers = true): void {
    this.suspended = false;
    if (restartTimers) {
      this.started = true;
      const gen = this.generation;
      const delay = this.initialDelayMs > 0 ? this.initialDelayMs : this.intervalMs;
      this.scheduleNext(delay, gen);
    }
  }

  isSuspended(): boolean {
    return this.suspended;
  }

  markIdle(): void {
    this.generation += 1;
    this.abortActiveAttempt("mark_idle");
    this.clearNextTimer();
    this.clearRecoveryScheduleFields();
    this.state = "idle";
    this.consecutiveFailures = 0;
    this.zombieFunnelSuspected = false;
    this.healAttempts = 0;
    this.healthySinceMs = undefined;
    this.lastError = undefined;
    this.lastObservedOrigin = "";
    if (this.started && !this.suspended) {
      this.scheduleNext(this.intervalMs, this.generation);
    }
  }

  async resetAndProbe(): Promise<WatchdogStatus> {
    this.generation += 1;
    this.abortActiveAttempt("reset_and_probe");
    this.clearNextTimer();
    this.clearRecoveryScheduleFields();
    this.consecutiveFailures = 0;
    this.zombieFunnelSuspected = false;
    this.healAttempts = 0;
    this.healthySinceMs = undefined;
    this.lastError = undefined;
    if (this.activeProbePromise) {
      try {
        await this.activeProbePromise;
      } catch {
        // ignore
      }
    }
    return this.probeNow();
  }

  getStatus(): WatchdogStatus {
    const nowMs = this.now();
    const stableRemaining =
      this.healthySinceMs !== undefined && this.healAttempts > 0
        ? Math.max(0, this.stableHealthResetMs - (nowMs - this.healthySinceMs))
        : undefined;
    const recovering =
      this.state === "offline" &&
      this.zombieFunnelSuspected &&
      (this.healAttempts > 0 || this.nextRetryAt !== undefined);

    return {
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      zombieFunnelSuspected: this.zombieFunnelSuspected,
      healAttempts: this.healAttempts,
      maxHealAttempts: null,
      recovering,
      ...(this.nextRetryAt ? { nextRetryAt: this.nextRetryAt } : {}),
      ...(this.nextRetryDelayMs !== undefined ? { nextRetryDelayMs: this.nextRetryDelayMs } : {}),
      ...(this.healthySinceMs !== undefined ? { healthySinceAt: new Date(this.healthySinceMs).toISOString() } : {}),
      ...(stableRemaining !== undefined ? { stableResetRemainingMs: stableRemaining } : {}),
      ...(this.lastCheckAt ? { lastCheckAt: this.lastCheckAt } : {}),
      ...(this.lastOkAt ? { lastOkAt: this.lastOkAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.lastHealAttemptAt ? { lastHealAttemptAt: this.lastHealAttemptAt } : {}),
      ...(this.lastHealResult ? { lastHealResult: this.lastHealResult } : {}),
    };
  }

  async probeNow(): Promise<WatchdogStatus> {
    if (this.suspended || this.probing) return this.getStatus();

    const baseUrl = this.getPublicBaseUrl().trim();
    const currentOrigin = normalizeOrigin(baseUrl);
    const managedActiveBeforeProbe = this.isManagedTailscaleActive();

    if (!baseUrl && !managedActiveBeforeProbe) {
      this.markIdle();
      return this.getStatus();
    }

    // Detect publicBaseUrl change and cancel any stale recovery state from a prior origin.
    if (this.lastObservedOrigin && currentOrigin && currentOrigin !== this.lastObservedOrigin) {
      this.generation += 1;
      this.abortActiveAttempt("origin_changed");
      this.clearNextTimer();
      this.clearRecoveryScheduleFields();
      this.consecutiveFailures = 0;
      this.healAttempts = 0;
      this.healthySinceMs = undefined;
      this.zombieFunnelSuspected = false;
      this.lastError = undefined;
    }
    if (currentOrigin) {
      this.lastObservedOrigin = currentOrigin;
    }

    const gen = this.generation;
    const attemptAbort = new AbortController();
    this.activeAttemptAbort = attemptAbort;
    this.probing = true;
    this.clearNextTimer();

    const isStale = () => this.suspended || gen !== this.generation || attemptAbort.signal.aborted;

    const runProbe = (async (): Promise<WatchdogStatus> => {
      try {
        const tsMs = this.now();
        this.lastCheckAt = new Date(tsMs).toISOString();
        if (this.allowAutoHeal && this.restartManagedTailscaleFn && this.isManagedTailscaleActive() && this.hasPendingManagedTunnelPersist()) {
          let persisted: { ok: boolean; cancelled?: boolean; deferred?: boolean; error?: string };
          try {
            persisted = await this.restartManagedTailscaleFn({
              signal: attemptAbort.signal,
              expectedManagedOrigin: "",
              generation: gen,
            });
          } catch (err) {
            if (isStale()) return this.getStatus();
            const msg = err instanceof Error ? err.message : String(err);
            this.lastHealResult = `persist failed: ${msg}`;
            this.lastError = msg;
            const retryDelayMs = Math.min(this.intervalMs, Math.max(this.postRestartVerifyDelayMs, 5_000));
            this.nextRetryAt = new Date(tsMs + retryDelayMs).toISOString();
            this.nextRetryDelayMs = retryDelayMs;
            this.scheduleNext(retryDelayMs, gen);
            return this.getStatus();
          }
          if (isStale()) return this.getStatus();
          if (persisted.ok) {
            this.lastHealResult = "published";
            this.lastError = undefined;
            this.clearRecoveryScheduleFields();
            this.scheduleNext(Math.min(this.intervalMs, this.postRestartVerifyDelayMs), gen);
            return this.getStatus();
          }
          if (persisted.deferred) {
            this.lastHealResult = persisted.error ?? "deferred pending tunnel URL persistence";
            const deferDelayMs = Math.min(this.intervalMs, Math.max(this.postRestartVerifyDelayMs, 5_000));
            this.nextRetryAt = new Date(tsMs + deferDelayMs).toISOString();
            this.nextRetryDelayMs = deferDelayMs;
            this.scheduleNext(deferDelayMs, gen);
            return this.getStatus();
          }
        }
        const res: PublicHealthStatus = baseUrl
          ? await this.probeFn(baseUrl, this.instanceId, this.probeTimeoutMs, attemptAbort.signal)
          : { configured: true, ok: false, reason: "Managed Tailscale Funnel has not established a public URL yet" };
        if (isStale()) {
          return this.getStatus();
        }

        if (res.ok) {
          this.state = "healthy";
          this.consecutiveFailures = 0;
          this.zombieFunnelSuspected = false;
          this.lastOkAt = this.lastCheckAt;
          this.lastError = undefined;
          this.clearRecoveryScheduleFields();

          if (this.healAttempts > 0) {
            if (this.healthySinceMs === undefined) {
              this.healthySinceMs = tsMs;
            }
            if (tsMs - this.healthySinceMs >= this.stableHealthResetMs) {
              this.healAttempts = 0;
              this.healthySinceMs = undefined;
            }
          } else {
            this.healthySinceMs = undefined;
          }

          this.scheduleNext(this.intervalMs, gen);
          return this.getStatus();
        }

        // Probe failed
        this.consecutiveFailures += 1;
        this.healthySinceMs = undefined;
        this.lastError = res.reason ?? "Public health probe failed";

        if (this.consecutiveFailures === 1) {
          this.state = "degraded";
          this.zombieFunnelSuspected = false;
          this.scheduleNext(this.intervalMs, gen);
          return this.getStatus();
        }

        this.state = "offline";
        const managedActive = this.isManagedTailscaleActive();
        const managedUrl = this.getManagedTailscaleUrl();
        const matchesManaged =
          managedActive &&
          (!baseUrl ||
            (managedUrl
              ? currentOrigin === normalizeOrigin(managedUrl)
              : isTailscaleOrigin(currentOrigin)));

        this.zombieFunnelSuspected = matchesManaged;

        if (!matchesManaged || !this.allowAutoHeal || !this.restartManagedTailscaleFn) {
          // External provider (Cloudflare Tunnel, ngrok, custom HTTPS) or auto-heal disabled:
          // monitor only, never restart or mutate external providers.
          this.clearRecoveryScheduleFields();
          if (!matchesManaged) {
            this.healAttempts = 0;
          }
          this.scheduleNext(this.intervalMs, gen);
          return this.getStatus();
        }

        // P1-3: If a prior recovery attempt set a backoff ceiling that has not elapsed yet
        // (e.g., fast 5s post-restart verification probe failed after CLI restart succeeded),
        // wait out the remaining backoff before invoking another restart.
        if (this.nextHealAllowedAtMs !== null && tsMs < this.nextHealAllowedAtMs) {
          const remainingMs = Math.max(1, this.nextHealAllowedAtMs - tsMs);
          this.nextRetryAt = new Date(this.nextHealAllowedAtMs).toISOString();
          this.nextRetryDelayMs = remainingMs;
          this.scheduleNext(remainingMs, gen);
          return this.getStatus();
        }

        // Escalate attempt and compute bounded backoff immediately before invoking restart.
        this.healAttempts += 1;
        const backoffMs = computeBackoffDelayMs(this.healAttempts, {
          scheduleMs: this.backoffScheduleMs,
          jitterRatio: this.jitterRatio,
          maxBackoffMs: RECOVERY_MAX_BACKOFF_MS,
          random: this.random,
        });
        this.nextHealAllowedAtMs = tsMs + backoffMs;
        this.lastHealAttemptAt = new Date(tsMs).toISOString();

        let restarted: { ok: boolean; cancelled?: boolean; deferred?: boolean; error?: string };
        try {
          restarted = await this.restartManagedTailscaleFn({
            signal: attemptAbort.signal,
            expectedManagedOrigin: currentOrigin,
            generation: gen,
          });
        } catch (err) {
          if (isStale()) return this.getStatus();
          restarted = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }

        if (isStale()) {
          return this.getStatus();
        }

        if (restarted.deferred) {
          // Transient deferral (e.g. backup/maintenance running): never stop monitoring
          // and do not penalize backoff for a skipped attempt.
          this.healAttempts = Math.max(0, this.healAttempts - 1);
          this.clearRecoveryScheduleFields();
          this.lastHealResult = restarted.error ?? "deferred during maintenance";
          const deferDelayMs = Math.min(this.intervalMs, Math.max(this.postRestartVerifyDelayMs, 5_000));
          this.scheduleNext(deferDelayMs, gen);
          return this.getStatus();
        }

        if (restarted.cancelled) {
          // Non-stale cancellation: keep monitoring alive on the normal interval.
          this.healAttempts = Math.max(0, this.healAttempts - 1);
          this.clearRecoveryScheduleFields();
          this.lastHealResult = restarted.error ?? "cancelled";
          this.scheduleNext(this.intervalMs, gen);
          return this.getStatus();
        }

        this.lastHealResult = restarted.ok
          ? "restarted"
          : `restart failed: ${restarted.error ?? "unknown"}`;

        this.nextRetryAt = new Date(this.nextHealAllowedAtMs).toISOString();
        this.nextRetryDelayMs = backoffMs;

        if (restarted.ok) {
          // Run a fast read-only verification probe without allowing early restart if it fails.
          const verifyDelayMs = Math.min(this.postRestartVerifyDelayMs, backoffMs);
          this.scheduleNext(verifyDelayMs, gen);
        } else {
          this.scheduleNext(backoffMs, gen);
        }

        return this.getStatus();
      } finally {
        if (this.activeAttemptAbort === attemptAbort) {
          this.activeAttemptAbort = null;
        }
        this.probing = false;
        this.activeProbePromise = null;
      }
    })();

    this.activeProbePromise = runProbe;
    return runProbe;
  }
}
