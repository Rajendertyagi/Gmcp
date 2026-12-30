import { checkPublicHealth, type PublicHealthStatus } from "./health-check.ts";

export type WatchdogState = "idle" | "healthy" | "degraded" | "offline";

export interface WatchdogStatus {
  state: WatchdogState;
  consecutiveFailures: number;
  zombieFunnelSuspected: boolean;
  healAttempts: number;
  maxHealAttempts: number;
  lastCheckAt?: string;
  lastOkAt?: string;
  lastError?: string;
  lastHealAttemptAt?: string;
  lastHealResult?: string;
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
  restartManagedTailscaleFn?: () => Promise<{ ok: boolean; error?: string }>;
  // Injectable dependencies for deterministic unit testing
  now?: () => number;
  probeFn?: (publicBaseUrl: string, expectedInstanceId: string, timeoutMs: number) => Promise<PublicHealthStatus>;
}

const MAX_HEAL_ATTEMPTS = 3;
const HEAL_COOLDOWNS_MS = [30_000, 60_000, 120_000] as const;

function normalizeOrigin(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

/**
 * 60s background tunnel watchdog:
 * - Never overlaps concurrent probes.
 * - Initial non-blocking probe ~3s after boot.
 * - Only blames/restarts Tailscale when the active publicBaseUrl matches the managed Funnel URL.
 */
export class TunnelWatchdog {
  private readonly instanceId: string;
  private readonly getPublicBaseUrl: () => string;
  private readonly intervalMs: number;
  private readonly probeTimeoutMs: number;
  private readonly initialDelayMs: number;
  private readonly allowAutoHeal: boolean;
  private readonly isManagedTailscaleActive: () => boolean;
  private readonly getManagedTailscaleUrl: () => string | null;
  private readonly restartManagedTailscaleFn: (() => Promise<{ ok: boolean; error?: string }>) | undefined;
  private readonly now: () => number;
  private readonly probeFn: NonNullable<TunnelWatchdogOptions["probeFn"]>;

  private timer: ReturnType<typeof setInterval> | null = null;
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private probing = false;
  private suspended = false;
  private activeProbePromise: Promise<WatchdogStatus> | null = null;
  private state: WatchdogState = "idle";
  private consecutiveFailures = 0;
  private zombieFunnelSuspected = false;
  private healAttempts = 0;
  private lastCheckAt: string | undefined;
  private lastOkAt: string | undefined;
  private lastError: string | undefined;
  private lastHealAttemptAt: string | undefined;
  private lastHealAttemptMs = 0;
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
    this.restartManagedTailscaleFn = opts.restartManagedTailscaleFn;
    this.now = opts.now ?? (() => Date.now());
    this.probeFn = opts.probeFn ?? checkPublicHealth;
  }

  start(): void {
    if (this.timer) return;
    if (this.initialDelayMs > 0) {
      this.initialTimer = setTimeout(() => {
        this.initialTimer = null;
        void this.probeNow();
      }, this.initialDelayMs);
      if (typeof this.initialTimer.unref === "function") this.initialTimer.unref();
    }
    this.timer = setInterval(() => {
      void this.probeNow();
    }, this.intervalMs);
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  stop(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Suspends watchdog timers and awaits any in-flight probe while suppressing
   * auto-heal tunnel restarts (used during Package 34-D storage maintenance).
   */
  async suspend(): Promise<void> {
    this.suspended = true;
    this.stop();
    if (this.activeProbePromise) {
      try {
        await this.activeProbePromise;
      } catch {
        // Ignore probe errors during maintenance suspension.
      }
    }
  }

  resume(restartTimers = true): void {
    this.suspended = false;
    if (restartTimers) {
      this.start();
    }
  }

  isSuspended(): boolean {
    return this.suspended;
  }

  markIdle(): void {
    this.state = "idle";
    this.consecutiveFailures = 0;
    this.zombieFunnelSuspected = false;
    this.healAttempts = 0;
    this.lastHealAttemptMs = 0;
    this.lastError = undefined;
  }

  async resetAndProbe(): Promise<WatchdogStatus> {
    this.consecutiveFailures = 0;
    this.zombieFunnelSuspected = false;
    this.healAttempts = 0;
    this.lastHealAttemptMs = 0;
    this.lastError = undefined;
    return this.probeNow();
  }

  getStatus(): WatchdogStatus {
    return {
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      zombieFunnelSuspected: this.zombieFunnelSuspected,
      healAttempts: this.healAttempts,
      maxHealAttempts: MAX_HEAL_ATTEMPTS,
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
    if (!baseUrl) {
      this.markIdle();
      return this.getStatus();
    }

    this.probing = true;
    const runProbe = (async (): Promise<WatchdogStatus> => {
      try {
        const tsMs = this.now();
        this.lastCheckAt = new Date(tsMs).toISOString();
        const res = await this.probeFn(baseUrl, this.instanceId, this.probeTimeoutMs);
        if (this.suspended) {
          return this.getStatus();
        }
      if (res.ok) {
        this.state = "healthy";
        this.consecutiveFailures = 0;
        this.healAttempts = 0;
        this.lastHealAttemptMs = 0;
        this.zombieFunnelSuspected = false;
        this.lastOkAt = this.lastCheckAt;
        this.lastError = undefined;
        return this.getStatus();
      }

      this.consecutiveFailures += 1;
      this.lastError = res.reason ?? "Public health probe failed";

      if (this.consecutiveFailures === 1) {
        this.state = "degraded";
        this.zombieFunnelSuspected = false;
        return this.getStatus();
      }

      this.state = "offline";
      const managedUrl = this.getManagedTailscaleUrl();
      const matchesManaged =
        this.isManagedTailscaleActive() &&
        Boolean(managedUrl) &&
        normalizeOrigin(baseUrl) === normalizeOrigin(managedUrl!);

      this.zombieFunnelSuspected = matchesManaged;

      if (
        !this.suspended &&
        this.allowAutoHeal &&
        matchesManaged &&
        this.restartManagedTailscaleFn &&
        this.healAttempts < MAX_HEAL_ATTEMPTS
      ) {
        const cooldown =
          this.healAttempts === 0
            ? 0
            : (HEAL_COOLDOWNS_MS[Math.min(this.healAttempts - 1, HEAL_COOLDOWNS_MS.length - 1)] ?? 30_000);
        if (this.lastHealAttemptMs === 0 || tsMs - this.lastHealAttemptMs >= cooldown) {
          this.healAttempts += 1;
          this.lastHealAttemptMs = tsMs;
          this.lastHealAttemptAt = new Date(tsMs).toISOString();
          try {
            const restarted = await this.restartManagedTailscaleFn();
            this.lastHealResult = restarted.ok
              ? "restarted"
              : `restart failed: ${restarted.error ?? "unknown"}`;
          } catch (err) {
            this.lastHealResult = `error: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
      }

      return this.getStatus();
      } finally {
        this.probing = false;
        this.activeProbePromise = null;
      }
    })();
    this.activeProbePromise = runProbe;
    return runProbe;
  }
}
