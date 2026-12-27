import { checkPublicHealth, type PublicHealthStatus } from "./health-check.ts";
import {
  getTailscaleStatus,
  startTailscaleFunnel,
  stopTailscaleFunnel,
  type TailscaleStatus,
} from "./tailscale.ts";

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
  allowAutoHeal?: boolean;
  // Injectable dependencies for deterministic unit testing
  now?: () => number;
  probeFn?: (publicBaseUrl: string, expectedInstanceId: string, timeoutMs: number) => Promise<PublicHealthStatus>;
  getTailscaleStatusFn?: (port: number) => Promise<TailscaleStatus>;
  stopFunnelFn?: (port: number) => Promise<{ ok: boolean; error?: string }>;
  startFunnelFn?: (port: number) => Promise<TailscaleStatus & { ok: boolean }>;
}

const MAX_HEAL_ATTEMPTS = 3;
const HEAL_COOLDOWNS_MS = [30_000, 60_000, 120_000] as const;

/**
 * 60s background tunnel watchdog:
 * - Never overlaps concurrent probes.
 * - Single failure -> "degraded" (no thrash).
 * - 2+ consecutive failures -> "offline", inspects Tailscale to flag zombie funnel.
 * - Optional bounded auto-heal (max 3 attempts, 30s -> 60s -> 120s cooldown).
 */
export class TunnelWatchdog {
  private readonly port: number;
  private readonly instanceId: string;
  private readonly getPublicBaseUrl: () => string;
  private readonly intervalMs: number;
  private readonly probeTimeoutMs: number;
  private readonly allowAutoHeal: boolean;
  private readonly now: () => number;
  private readonly probeFn: NonNullable<TunnelWatchdogOptions["probeFn"]>;
  private readonly getTailscaleStatusFn: NonNullable<TunnelWatchdogOptions["getTailscaleStatusFn"]>;
  private readonly stopFunnelFn: NonNullable<TunnelWatchdogOptions["stopFunnelFn"]>;
  private readonly startFunnelFn: NonNullable<TunnelWatchdogOptions["startFunnelFn"]>;

  private timer: ReturnType<typeof setInterval> | null = null;
  private probing = false;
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
    this.port = opts.port;
    this.instanceId = opts.instanceId;
    this.getPublicBaseUrl = opts.getPublicBaseUrl;
    this.intervalMs = opts.intervalMs ?? 60_000;
    this.probeTimeoutMs = opts.probeTimeoutMs ?? 4_000;
    this.allowAutoHeal = opts.allowAutoHeal ?? true;
    this.now = opts.now ?? (() => Date.now());
    this.probeFn = opts.probeFn ?? checkPublicHealth;
    this.getTailscaleStatusFn = opts.getTailscaleStatusFn ?? getTailscaleStatus;
    this.stopFunnelFn = opts.stopFunnelFn ?? ((port) => stopTailscaleFunnel(port));
    this.startFunnelFn = opts.startFunnelFn ?? ((port) => startTailscaleFunnel(port));
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.probeNow();
    }, this.intervalMs);
    // Avoid keeping the event loop alive solely for the watchdog timer.
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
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
    if (this.probing) return this.getStatus();
    const baseUrl = this.getPublicBaseUrl().trim();
    if (!baseUrl) {
      this.state = "idle";
      this.consecutiveFailures = 0;
      this.zombieFunnelSuspected = false;
      this.healAttempts = 0;
      this.lastError = undefined;
      return this.getStatus();
    }

    this.probing = true;
    try {
      const tsMs = this.now();
      this.lastCheckAt = new Date(tsMs).toISOString();
      const res = await this.probeFn(baseUrl, this.instanceId, this.probeTimeoutMs);

      if (res.ok) {
        this.state = "healthy";
        this.consecutiveFailures = 0;
        this.healAttempts = 0;
        this.zombieFunnelSuspected = false;
        this.lastOkAt = this.lastCheckAt;
        this.lastError = undefined;
        return this.getStatus();
      }

      this.consecutiveFailures += 1;
      this.lastError = res.reason ?? "Public health probe failed";

      if (this.consecutiveFailures === 1) {
        this.state = "degraded";
        return this.getStatus();
      }

      this.state = "offline";
      let tsStatus: TailscaleStatus | undefined;
      try {
        tsStatus = await this.getTailscaleStatusFn(this.port);
      } catch {
        tsStatus = undefined;
      }

      const funnelReportsOn =
        Boolean(tsStatus?.installed) &&
        (tsStatus?.state === "ours" || tsStatus?.state === "ours_foreground");
      this.zombieFunnelSuspected = funnelReportsOn;

      if (this.allowAutoHeal && funnelReportsOn && this.healAttempts < MAX_HEAL_ATTEMPTS) {
        const cooldown =
          this.healAttempts === 0
            ? 0
            : (HEAL_COOLDOWNS_MS[Math.min(this.healAttempts - 1, HEAL_COOLDOWNS_MS.length - 1)] ?? 30_000);
        if (this.lastHealAttemptMs === 0 || tsMs - this.lastHealAttemptMs >= cooldown) {
          this.healAttempts += 1;
          this.lastHealAttemptMs = tsMs;
          this.lastHealAttemptAt = new Date(tsMs).toISOString();
          try {
            const stopped = await this.stopFunnelFn(this.port);
            const started = await this.startFunnelFn(this.port);
            this.lastHealResult = started.ok
              ? `restarted (stop=${stopped.ok ? "ok" : "warn"})`
              : `start failed: ${started.error ?? "unknown"}`;
          } catch (err) {
            this.lastHealResult = `error: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
      }

      return this.getStatus();
    } finally {
      this.probing = false;
    }
  }
}
