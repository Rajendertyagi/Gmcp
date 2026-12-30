export type TunnelOperationKind =
  | "boot"
  | "manual_start"
  | "manual_stop"
  | "watchdog_recover"
  | "external_url"
  | "maintenance"
  | "shutdown";

export interface TunnelOperationHandle {
  readonly id: number;
  readonly kind: TunnelOperationKind;
  readonly signal: AbortSignal;
  isCurrent(): boolean;
  finish(): void;
}

/**
 * Unified cancellation and ownership coordinator for all tunnel lifecycle
 * transitions (boot auto-start, manual WebUI start/stop, external URL override,
 * watchdog recovery, maintenance, and server shutdown).
 *
 * Every new operation atomically advances `generation` and aborts any prior
 * in-flight operation so stale operations can neither overwrite newer config
 * nor stop a newer tunnel.
 */
export class TunnelOperationCoordinator {
  private readonly shutdownSignal: AbortSignal;
  private generation = 0;
  private activeAbort: AbortController | null = null;
  private inFlightKind: TunnelOperationKind | null = null;

  constructor(shutdownSignal: AbortSignal) {
    this.shutdownSignal = shutdownSignal;
  }

  getCurrentId(): number {
    return this.generation;
  }

  getInFlightKind(): TunnelOperationKind | null {
    return this.inFlightKind;
  }

  isStartInFlight(): boolean {
    return this.inFlightKind === "boot" || this.inFlightKind === "manual_start";
  }

  begin(kind: TunnelOperationKind, externalSignal?: AbortSignal): TunnelOperationHandle {
    this.generation += 1;
    const id = this.generation;

    if (this.activeAbort) {
      try {
        this.activeAbort.abort(`superseded_by:${kind}`);
      } catch {
        // ignore
      }
      this.activeAbort = null;
    }

    const opAbort = new AbortController();
    this.activeAbort = opAbort;
    this.inFlightKind = kind;

    const signals: AbortSignal[] = [opAbort.signal, this.shutdownSignal];
    if (externalSignal) {
      signals.push(externalSignal);
    }
    const combinedSignal = AbortSignal.any(signals);

    return {
      id,
      kind,
      signal: combinedSignal,
      isCurrent: () => id === this.generation && !combinedSignal.aborted,
      finish: () => {
        if (id === this.generation) {
          this.inFlightKind = null;
        }
      },
    };
  }

  abortAll(reason: string): number {
    this.generation += 1;
    this.inFlightKind = null;
    if (this.activeAbort) {
      try {
        this.activeAbort.abort(reason);
      } catch {
        // ignore
      }
      this.activeAbort = null;
    }
    return this.generation;
  }
}
