import { killPidTreeSafe } from "../mcp/tools/proc.ts";
import { resolveTailscaleBin } from "../ops/binaries.ts";
import type { TailscaleHttpsPort } from "../types.ts";

export const TAILSCALE_DNS_ADMIN_URL = "https://login.tailscale.com/admin/dns";

export interface TailscaleBackendCheck {
  installed: boolean;
  binPath?: string;
  backendState: string;
  ready: boolean;
  detail: string;
}

export interface TailscaleParsedOutput {
  publicUrl?: string;
  approvalUrl?: string;
  operatorDenied?: boolean;
  operatorCommand?: string;
  httpsCertsDisabled?: boolean;
  dnsAdminUrl?: string;
  portInUse?: boolean;
}

export interface TailscaleStatus {
  installed: boolean;
  binPath?: string;
  backendState: string;
  ready: boolean;
  detail: string;
  running: boolean;
  httpsPort: TailscaleHttpsPort;
  publicUrl?: string;
  approvalUrl?: string;
  operatorCommand?: string;
  dnsAdminUrl?: string;
  errorCode?: TailscaleErrorCode;
  error?: string;
}

export type TailscaleErrorCode =
  | "not_installed"
  | "not_ready"
  | "approval_required"
  | "operator_required"
  | "https_certs_disabled"
  | "port_in_use"
  | "cancelled"
  | "failed"
  | "timeout";

export interface TailscaleStartOptions {
  signal?: AbortSignal;
  expectedManagedOrigin?: string;
  requireManagedIntent?: boolean;
  operationId?: number;
  initialManagedUrl?: string | null;
}

export interface TailscaleStopOptions {
  skipStatus?: boolean;
  preserveManagedIntent?: boolean;
  onlyIfOperationId?: number;
}

export interface TailscaleStartResult {
  ok: boolean;
  code?: TailscaleErrorCode;
  publicUrl?: string;
  httpsPort: TailscaleHttpsPort;
  approvalUrl?: string;
  operatorCommand?: string;
  dnsAdminUrl?: string;
  error?: string;
  status: TailscaleStatus;
}

export interface TailscaleStopResult {
  ok: boolean;
  stopped: boolean;
  funnelTurnedOff?: boolean;
  status: TailscaleStatus;
}

export type TailscaleCommandRunner = (
  bin: string,
  args: string[],
  timeoutMs?: number,
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export function findTailscaleBin(env: Record<string, string | undefined> = process.env): string | undefined {
  return resolveTailscaleBin(env) ?? undefined;
}

export function getOperatorCommand(): string | undefined {
  return process.platform === "win32" ? undefined : "sudo tailscale set --operator=$USER";
}

function getOperatorDeniedMessage(): string {
  return process.platform === "win32"
    ? "Tailscale denied Funnel permission on Windows. Run GMcp as Administrator or check Tailscale app permissions."
    : "Tailscale denied Funnel permission.";
}

function normalizeOrigin(rawUrl: string): string | undefined {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:") return undefined;
    return u.origin.toLowerCase();
  } catch {
    return undefined;
  }
}

export function isTailscaleOrigin(rawUrl: string): boolean {
  const origin = normalizeOrigin(rawUrl);
  if (!origin) return false;
  return /^https:\/\/[a-z0-9.-]+\.ts\.net(?::\d+)?$/i.test(origin);
}

export function parseTailscaleOutput(text: string, opts?: { complete?: boolean }): TailscaleParsedOutput {
  const out: TailscaleParsedOutput = {};
  const complete = opts?.complete ?? true;

  if (/serve config denied/i.test(text)) {
    out.operatorDenied = true;
    const cmd = getOperatorCommand();
    if (cmd) out.operatorCommand = cmd;
  }

  if (/https is not enabled|enable https|certificates?.*not enabled/i.test(text)) {
    out.httpsCertsDisabled = true;
    out.dnsAdminUrl = TAILSCALE_DNS_ADMIN_URL;
  }

  if (/already in use|already serving|port.*busy|background.*serve/i.test(text)) {
    out.portInUse = true;
  }

  // Only match approval URL once whitespace/newline follows (or on final flush) to avoid mid-chunk TCP truncation.
  const approvalRe = complete
    ? /https:\/\/[^\s"'<>]+\/f\/[^\s"'<>]+/i
    : /https:\/\/[^\s"'<>]+\/f\/[^\s"'<>]+(?=\s)/i;
  const approvalMatch = text.match(approvalRe);
  if (approvalMatch?.[0]) {
    out.approvalUrl = approvalMatch[0].replace(/[.,;)]+$/, "");
  }

  const urlMatch = text.match(/https:\/\/[a-z0-9.-]+\.ts\.net(?::\d+)?/i);
  if (urlMatch?.[0]) {
    const origin = normalizeOrigin(urlMatch[0]);
    if (origin) out.publicUrl = origin;
  }

  return out;
}

/**
 * Inspects `tailscale funnel status --json` output and verifies that the active
 * Funnel handler on `httpsPort` proxies exclusively to GMcp's local loopback
 * port (`127.0.0.1:<expectedLocalPort>` or `localhost:<expectedLocalPort>`).
 * Returns `owned: false` for foreign, ambiguous, or unparseable configs so GMcp
 * never disables a user-managed Funnel rule it does not own.
 */
export function inspectFunnelOwnerForPort(
  statusJson: string,
  httpsPort: number,
  expectedLocalPort: number,
): { owned: boolean; reason: string; hasBackgroundRule: boolean; hasForegroundSession: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(statusJson);
  } catch {
    return { owned: false, reason: "invalid_json", hasBackgroundRule: false, hasForegroundSession: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { owned: false, reason: "empty_status", hasBackgroundRule: false, hasForegroundSession: false };
  }

  const obj = parsed as Record<string, unknown>;
  const webSources: Array<{ scope: "background" | "foreground"; web: Record<string, unknown> }> = [];
  if (obj.Web && typeof obj.Web === "object" && !Array.isArray(obj.Web)) {
    webSources.push({ scope: "background", web: obj.Web as Record<string, unknown> });
  }
  if (obj.Foreground && typeof obj.Foreground === "object" && !Array.isArray(obj.Foreground)) {
    for (const session of Object.values(obj.Foreground as Record<string, unknown>)) {
      if (!session || typeof session !== "object" || Array.isArray(session)) continue;
      const fgWeb = (session as Record<string, unknown>).Web;
      if (fgWeb && typeof fgWeb === "object" && !Array.isArray(fgWeb)) {
        webSources.push({ scope: "foreground", web: fgWeb as Record<string, unknown> });
      }
    }
  }
  if (webSources.length === 0) {
    return { owned: false, reason: "no_web_handlers", hasBackgroundRule: false, hasForegroundSession: false };
  }

  const portSuffix = `:${httpsPort}`;
  let backgroundMatching = 0;
  let foregroundMatching = 0;
  const foreignProxies: string[] = [];

  for (const { scope, web } of webSources) {
    for (const [hostPort, entry] of Object.entries(web)) {
      if (!hostPort.endsWith(portSuffix)) continue;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const handlers = (entry as Record<string, unknown>).Handlers;
      if (!handlers || typeof handlers !== "object" || Array.isArray(handlers)) continue;

      for (const handler of Object.values(handlers as Record<string, unknown>)) {
        if (!handler || typeof handler !== "object" || Array.isArray(handler)) continue;
        const proxy = (handler as Record<string, unknown>).Proxy;
        if (typeof proxy !== "string" || !proxy.trim()) {
          foreignProxies.push("non_proxy_handler");
          continue;
        }
        const trimmed = proxy.trim().replace(/\/+$/, "").toLowerCase();
        const expectedLoopback = `http://127.0.0.1:${expectedLocalPort}`;
        const expectedLocalhost = `http://localhost:${expectedLocalPort}`;
        if (trimmed === expectedLoopback || trimmed === expectedLocalhost) {
          if (scope === "background") backgroundMatching += 1;
          else foregroundMatching += 1;
        } else {
          foreignProxies.push(trimmed);
        }
      }
    }
  }

  const hasBackgroundRule = backgroundMatching > 0;
  const hasForegroundSession = foregroundMatching > 0;

  if (backgroundMatching + foregroundMatching === 0) {
    return {
      owned: false,
      reason: foreignProxies.length > 0 ? `foreign_handler:${foreignProxies[0]}` : "port_not_configured",
      hasBackgroundRule: false,
      hasForegroundSession: false,
    };
  }
  if (foreignProxies.length > 0) {
    return {
      owned: false,
      reason: `mixed_handlers:${foreignProxies[0]}`,
      hasBackgroundRule,
      hasForegroundSession,
    };
  }
  return { owned: true, reason: "matched_gmcp_handler", hasBackgroundRule, hasForegroundSession };
}

async function runTailscaleCommand(
  bin: string,
  args: string[],
  timeoutMs = 8_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([bin, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    windowsHide: true,
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }, timeoutMs);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text().catch(() => ""),
    new Response(proc.stderr).text().catch(() => ""),
    proc.exited.catch(() => -1),
  ]);
  clearTimeout(timer);
  return { exitCode, stdout, stderr: timedOut ? "Tailscale CLI timed out" : stderr };
}

export function mapBackendState(backendState: string): { ready: boolean; detail: string } {
  switch (backendState) {
    case "Running":
      return { ready: true, detail: "Tailscale is running and signed in." };
    case "NeedsLogin":
    case "NeedsMachineAuth":
      return { ready: false, detail: "Tailscale is not signed in. Open the Tailscale app and sign in." };
    case "Stopped":
      return { ready: false, detail: "Tailscale is turned off. Turn it on in the Tailscale app and retry." };
    default:
      return { ready: false, detail: `Tailscale backend state is ${backendState || "unknown"}.` };
  }
}

export async function checkTailscaleBackend(
  env: Record<string, string | undefined> = process.env,
): Promise<TailscaleBackendCheck> {
  const bin = findTailscaleBin(env);
  if (!bin) {
    return {
      installed: false,
      backendState: "not_installed",
      ready: false,
      detail: "Tailscale CLI not found.",
    };
  }

  const res = await runTailscaleCommand(bin, ["status", "--json"], 8_000);
  if (res.exitCode !== 0) {
    const errText = res.stderr.trim() || res.stdout.trim() || `tailscale status exited ${res.exitCode}`;
    return {
      installed: true,
      binPath: bin,
      backendState: "unknown",
      ready: false,
      detail: errText,
    };
  }

  try {
    const parsed = JSON.parse(res.stdout) as { BackendState?: unknown };
    const state = typeof parsed.BackendState === "string" ? parsed.BackendState : "unknown";
    const mapped = mapBackendState(state);
    return {
      installed: true,
      binPath: bin,
      backendState: state,
      ready: mapped.ready,
      detail: mapped.detail,
    };
  } catch {
    return {
      installed: true,
      binPath: bin,
      backendState: "unknown",
      ready: false,
      detail: "Failed to parse tailscale status JSON.",
    };
  }
}

export interface ManagedFunnelProcess {
  pid?: number;
  stdout: ReadableStream<Uint8Array> | null;
  stderr: ReadableStream<Uint8Array> | null;
  exited: Promise<number>;
  kill(): void;
}

export interface TailscaleFunnelControllerOptions {
  defaultHttpsPort?: TailscaleHttpsPort;
  startupTimeoutMs?: number;
  preflightFn?: () => Promise<TailscaleBackendCheck>;
  spawnFn?: (bin: string, args: string[]) => ManagedFunnelProcess;
  runCommandFn?: TailscaleCommandRunner;
}

function defaultSpawn(bin: string, args: string[]): ManagedFunnelProcess {
  const proc = Bun.spawn([bin, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    windowsHide: true,
  });
  return {
    pid: proc.pid,
    stdout: proc.stdout,
    stderr: proc.stderr,
    exited: proc.exited.catch(() => -1),
    kill: () => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    },
  };
}

/**
 * Managed foreground Tailscale Funnel controller.
 * - Serializes start/stop via internal async mutex.
 * - Validates AbortSignal, managed intent, and origin inside the mutex before spawning.
 * - Tracks `ownedHttpsPort` + `ownedLocalPort` and verifies Funnel handler ownership
 *   via `tailscale funnel status --json` before targeted `--https=<port> off` (never `reset`).
 */
export class TailscaleFunnelController {
  private readonly startupTimeoutMs: number;
  private readonly preflightFn: () => Promise<TailscaleBackendCheck>;
  private readonly spawnFn: (bin: string, args: string[]) => ManagedFunnelProcess;
  private readonly runCommandFn: TailscaleCommandRunner;

  private lock: Promise<void> = Promise.resolve();
  private proc: ManagedFunnelProcess | null = null;
  private activeOperationId: number | null = null;
  private internalOpSeq = 0;
  private running = false;
  private wantRunning = false;
  private pendingUrlPersist = false;
  private lastManagedUrl: string | null = null;
  private ownedLocalPort: number | null = null;
  private ownedHttpsPort: TailscaleHttpsPort | null = null;
  private httpsPort: TailscaleHttpsPort;
  private publicUrl: string | undefined;
  private approvalUrl: string | undefined;
  private operatorCommand: string | undefined;
  private dnsAdminUrl: string | undefined;
  private lastErrorCode: TailscaleErrorCode | undefined;
  private lastError: string | undefined;
  private lastBackend: TailscaleBackendCheck | null = null;

  constructor(opts: TailscaleFunnelControllerOptions = {}) {
    this.httpsPort = opts.defaultHttpsPort ?? 443;
    this.startupTimeoutMs = opts.startupTimeoutMs ?? 30_000;
    this.preflightFn = opts.preflightFn ?? (() => checkTailscaleBackend());
    this.spawnFn = opts.spawnFn ?? defaultSpawn;
    this.runCommandFn = opts.runCommandFn ?? runTailscaleCommand;
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async killProcInstance(p: ManagedFunnelProcess | null, graceMs = 2_500): Promise<boolean> {
    if (!p) return false;
    if (this.proc === p) {
      this.proc = null;
      this.running = false;
    }
    try {
      p.kill();
    } catch {
      // ignore
    }
    const exitedInTime = await Promise.race([
      p.exited.then(() => true, () => true),
      Bun.sleep(graceMs).then(() => false),
    ]);
    if (!exitedInTime && p.pid !== undefined) {
      await killPidTreeSafe(p.pid);
    }
    return true;
  }

  private async killManagedProc(graceMs = 2_500): Promise<boolean> {
    const p = this.proc;
    this.proc = null;
    this.running = false;
    return this.killProcInstance(p, graceMs);
  }

  private async turnOffOwnedFunnelPort(
    bin: string,
    httpsPort: TailscaleHttpsPort,
    expectedLocalPort: number,
    timeoutMs: number,
  ): Promise<boolean> {
    try {
      const statusRes = await this.runCommandFn(bin, ["funnel", "status", "--json"], timeoutMs);
      if (statusRes.exitCode !== 0) {
        return false;
      }
      const ownership = inspectFunnelOwnerForPort(statusRes.stdout, httpsPort, expectedLocalPort);
      if (!ownership.owned) {
        if (ownership.reason !== "port_not_configured" && ownership.reason !== "no_web_handlers") {
          console.warn(
            `[gmcp] skipping targeted Tailscale Funnel off on HTTPS port ${httpsPort}: handler ownership unverified (${ownership.reason})`,
          );
        }
        return false;
      }
      if (!ownership.hasBackgroundRule) {
        return false;
      }
      const offRes = await this.runCommandFn(bin, ["funnel", `--https=${httpsPort}`, "off"], timeoutMs);
      return offRes.exitCode === 0;
    } catch {
      return false;
    }
  }

  isRunning(): boolean {
    return this.running && this.proc !== null;
  }

  isManagedIntentActive(): boolean {
    return this.wantRunning;
  }

  setManagedIntent(active: boolean, managedUrl?: string | null): void {
    this.wantRunning = active;
    if (!active) {
      this.lastManagedUrl = null;
      this.pendingUrlPersist = false;
    } else if (managedUrl !== undefined) {
      this.lastManagedUrl = managedUrl ? (normalizeOrigin(managedUrl) ?? null) : null;
    }
  }

  isPendingUrlPersist(): boolean {
    return this.pendingUrlPersist;
  }

  setPendingUrlPersist(pending: boolean): void {
    this.pendingUrlPersist = pending;
  }

  getActiveOperationId(): number | null {
    return this.activeOperationId;
  }

  getPublicUrl(): string | null {
    return this.running && this.publicUrl ? this.publicUrl : null;
  }

  getManagedUrl(): string | null {
    return this.publicUrl ?? this.lastManagedUrl;
  }

  getOwnedTarget(): { httpsPort: TailscaleHttpsPort; localPort: number } | null {
    if (this.ownedHttpsPort === null || this.ownedLocalPort === null) return null;
    return { httpsPort: this.ownedHttpsPort, localPort: this.ownedLocalPort };
  }

  getDesiredHttpsPort(): TailscaleHttpsPort {
    return this.httpsPort;
  }

  async getStatus(): Promise<TailscaleStatus> {
    const backend = await this.preflightFn();
    this.lastBackend = backend;
    return {
      installed: backend.installed,
      ...(backend.binPath ? { binPath: backend.binPath } : {}),
      backendState: backend.backendState,
      ready: backend.ready,
      detail: backend.detail,
      running: this.running,
      httpsPort: this.httpsPort,
      ...(this.publicUrl ? { publicUrl: this.publicUrl } : {}),
      ...(this.approvalUrl ? { approvalUrl: this.approvalUrl } : {}),
      ...(this.operatorCommand ? { operatorCommand: this.operatorCommand } : {}),
      ...(this.dnsAdminUrl ? { dnsAdminUrl: this.dnsAdminUrl } : {}),
      ...(this.lastErrorCode ? { errorCode: this.lastErrorCode } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  getCachedStatus(): TailscaleStatus {
    const b = this.lastBackend;
    return {
      installed: b?.installed ?? false,
      ...(b?.binPath ? { binPath: b.binPath } : {}),
      backendState: b?.backendState ?? "unknown",
      ready: b?.ready ?? false,
      detail: b?.detail ?? "Checking Tailscale status...",
      running: this.running,
      httpsPort: this.httpsPort,
      ...(this.publicUrl ? { publicUrl: this.publicUrl } : {}),
      ...(this.approvalUrl ? { approvalUrl: this.approvalUrl } : {}),
      ...(this.operatorCommand ? { operatorCommand: this.operatorCommand } : {}),
      ...(this.dnsAdminUrl ? { dnsAdminUrl: this.dnsAdminUrl } : {}),
      ...(this.lastErrorCode ? { errorCode: this.lastErrorCode } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  private clearErrorState(): void {
    this.approvalUrl = undefined;
    this.operatorCommand = undefined;
    this.dnsAdminUrl = undefined;
    this.lastErrorCode = undefined;
    this.lastError = undefined;
  }

  async start(
    localPort: number,
    httpsPort: TailscaleHttpsPort = this.httpsPort,
    opts?: TailscaleStartOptions,
  ): Promise<TailscaleStartResult> {
    return this.withLock(async () => {
      const signal = opts?.signal;
      const opId = opts?.operationId ?? ++this.internalOpSeq;
      const wasAlreadyManaged = this.wantRunning;
      const prevHttpsPort = this.httpsPort;

      const checkCancelledBeforeSpawn = (): TailscaleStartResult | null => {
        if (signal?.aborted) {
          return {
            ok: false,
            code: "cancelled",
            httpsPort,
            error: "Tailscale Funnel start cancelled.",
            status: this.getCachedStatus(),
          };
        }
        if (opts?.requireManagedIntent && !this.wantRunning) {
          return {
            ok: false,
            code: "cancelled",
            httpsPort,
            error: "Tailscale managed intent is no longer active.",
            status: this.getCachedStatus(),
          };
        }
        if (opts?.expectedManagedOrigin !== undefined && opts.expectedManagedOrigin !== "") {
          const currentManaged = this.getManagedUrl();
          const expected = normalizeOrigin(opts.expectedManagedOrigin) ?? opts.expectedManagedOrigin.trim().toLowerCase();
          if (currentManaged) {
            const actual = normalizeOrigin(currentManaged) ?? currentManaged.trim().toLowerCase();
            if (actual !== expected) {
              return {
                ok: false,
                code: "cancelled",
                httpsPort,
                error: "Managed Tailscale origin changed before restart.",
                status: this.getCachedStatus(),
              };
            }
          } else if (!isTailscaleOrigin(expected)) {
            return {
              ok: false,
              code: "cancelled",
              httpsPort,
              error: "Managed Tailscale origin changed before restart.",
              status: this.getCachedStatus(),
            };
          }
        }
        return null;
      };

      const preCancel = checkCancelledBeforeSpawn();
      if (preCancel) return preCancel;

      // Establish managed intent BEFORE preflight/spawn so transient startup failures
      // (e.g. Tailscale daemon still booting, timeout, or CLI blip) automatically recover.
      if (!opts?.requireManagedIntent) {
        this.wantRunning = true;
        if (opts?.initialManagedUrl && !this.lastManagedUrl) {
          const normalizedInitial = normalizeOrigin(opts.initialManagedUrl);
          if (normalizedInitial && isTailscaleOrigin(normalizedInitial)) {
            this.lastManagedUrl = normalizedInitial;
          }
        }
      }

      await this.killManagedProc();
      this.httpsPort = httpsPort;
      this.publicUrl = undefined;
      this.clearErrorState();

      const backend = await this.preflightFn();
      this.lastBackend = backend;

      const postPreflightCancel = checkCancelledBeforeSpawn();
      if (postPreflightCancel) {
        if (!wasAlreadyManaged && !opts?.requireManagedIntent) {
          this.wantRunning = false;
          this.httpsPort = prevHttpsPort;
        }
        return postPreflightCancel;
      }

      if (!backend.installed || !backend.binPath) {
        if (!wasAlreadyManaged && !opts?.requireManagedIntent) {
          this.wantRunning = false;
        }
        this.lastErrorCode = "not_installed";
        this.lastError = backend.detail;
        return {
          ok: false,
          code: "not_installed",
          httpsPort,
          error: backend.detail,
          status: this.getCachedStatus(),
        };
      }
      if (!backend.ready) {
        this.lastErrorCode = "not_ready";
        this.lastError = backend.detail;
        return {
          ok: false,
          code: "not_ready",
          httpsPort,
          error: backend.detail,
          status: this.getCachedStatus(),
        };
      }

      const args = ["funnel", `--https=${httpsPort}`, `http://127.0.0.1:${localPort}`];
      let child: ManagedFunnelProcess;
      try {
        child = this.spawnFn(backend.binPath, args);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastErrorCode = "failed";
        this.lastError = msg;
        return { ok: false, code: "failed", httpsPort, error: msg, status: this.getCachedStatus() };
      }

      this.proc = child;
      this.activeOperationId = opId;
      let combinedOutput = "";
      let settled = false;

      let resolveStartup!: (res: TailscaleStartResult) => void;
      const startupPromise = new Promise<TailscaleStartResult>((resolve) => {
        resolveStartup = resolve;
      });

      const finish = (res: TailscaleStartResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolveStartup(res);
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (!wasAlreadyManaged && !opts?.requireManagedIntent) {
          this.wantRunning = false;
          this.httpsPort = prevHttpsPort;
        }
        void (async () => {
          await this.killProcInstance(child, 1_000);
          if (this.activeOperationId === opId) {
            this.activeOperationId = null;
          }
          resolveStartup({
            ok: false,
            code: "cancelled",
            httpsPort,
            error: "Tailscale Funnel start cancelled.",
            status: this.getCachedStatus(),
          });
        })();
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return startupPromise;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        void (async () => {
          await this.killManagedProc();
          const lastLine = combinedOutput.trim().split(/\r?\n/).filter(Boolean).pop();
          this.lastErrorCode = "timeout";
          this.lastError = lastLine
            ? `Timed out waiting for Tailscale Funnel URL: ${lastLine}`
            : "Timed out waiting for Tailscale Funnel URL.";
          resolveStartup({
            ok: false,
            code: "timeout",
            httpsPort,
            error: this.lastError,
            status: this.getCachedStatus(),
          });
        })();
      }, this.startupTimeoutMs);

      const classifyParsed = (parsed: TailscaleParsedOutput): TailscaleStartResult | null => {
        if (parsed.approvalUrl) {
          this.approvalUrl = parsed.approvalUrl;
          this.lastErrorCode = "approval_required";
          this.lastError = "Enable Funnel for your tailnet, then click Start Funnel again.";
          return {
            ok: false,
            code: "approval_required",
            httpsPort,
            approvalUrl: parsed.approvalUrl,
            error: this.lastError,
            status: this.getCachedStatus(),
          };
        }
        if (parsed.operatorDenied) {
          this.operatorCommand = parsed.operatorCommand;
          this.lastErrorCode = "operator_required";
          this.lastError = getOperatorDeniedMessage();
          return {
            ok: false,
            code: "operator_required",
            httpsPort,
            ...(parsed.operatorCommand ? { operatorCommand: parsed.operatorCommand } : {}),
            error: this.lastError,
            status: this.getCachedStatus(),
          };
        }
        if (parsed.httpsCertsDisabled) {
          this.dnsAdminUrl = parsed.dnsAdminUrl ?? TAILSCALE_DNS_ADMIN_URL;
          this.lastErrorCode = "https_certs_disabled";
          this.lastError = "Enable MagicDNS and HTTPS Certificates in Tailscale Admin Console, then retry.";
          return {
            ok: false,
            code: "https_certs_disabled",
            httpsPort,
            dnsAdminUrl: this.dnsAdminUrl,
            error: this.lastError,
            status: this.getCachedStatus(),
          };
        }
        if (parsed.portInUse) {
          this.lastErrorCode = "port_in_use";
          this.lastError = `Port ${httpsPort} is already in use (possibly by an existing background Tailscale rule). Pick port 8443 or 10000 in the dropdown, or run: tailscale funnel --https=${httpsPort} off`;
          return {
            ok: false,
            code: "port_in_use",
            httpsPort,
            error: this.lastError,
            status: this.getCachedStatus(),
          };
        }
        return null;
      };

      const inspectChunk = (chunkText: string) => {
        if (!chunkText) return;
        combinedOutput = (combinedOutput + chunkText).slice(-16_384);
        if (settled) return;

        const parsed = parseTailscaleOutput(combinedOutput, { complete: false });
        const fatal = classifyParsed(parsed);
        if (fatal) {
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          if (!wasAlreadyManaged && !opts?.requireManagedIntent) {
            this.wantRunning = false;
          }
          void (async () => {
            await this.killProcInstance(child);
            if (this.activeOperationId === opId) {
              this.activeOperationId = null;
            }
            resolveStartup({ ...fatal, status: this.getCachedStatus() });
          })();
          return;
        }
        if (parsed.publicUrl) {
          if (signal?.aborted) {
            onAbort();
            return;
          }
          this.running = true;
          this.wantRunning = true;
          this.publicUrl = parsed.publicUrl;
          this.lastManagedUrl = parsed.publicUrl;
          this.ownedLocalPort = localPort;
          this.ownedHttpsPort = httpsPort;
          this.activeOperationId = opId;
          this.clearErrorState();
          finish({
            ok: true,
            httpsPort,
            publicUrl: parsed.publicUrl,
            status: this.getCachedStatus(),
          });
        }
      };

      const drainStream = async (stream: ReadableStream<Uint8Array> | null) => {
        if (!stream) return;
        const reader = stream.getReader();
        const decoder = new TextDecoder("utf-8", { fatal: false });
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) inspectChunk(decoder.decode(value, { stream: true }));
          }
        } catch {
          // stream aborted/closed
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // ignore
          }
        }
      };

      const stdoutDone = drainStream(child.stdout);
      const stderrDone = drainStream(child.stderr);

      void child.exited.then(async (code) => {
        if (settled) {
          // Unexpected exit after startup — mark stopped immediately; keep wantRunning & lastManagedUrl for watchdog auto-heal.
          if (this.proc === child) {
            this.proc = null;
            this.running = false;
            const lastLine = combinedOutput.trim().split(/\r?\n/).filter(Boolean).pop();
            this.lastErrorCode = "failed";
            this.lastError = lastLine || `Tailscale Funnel exited unexpectedly (code ${code}).`;
          }
          return;
        }
        await Promise.race([Promise.all([stdoutDone, stderrDone]), Bun.sleep(250)]);
        if (!settled) {
          if (this.proc === child) {
            this.proc = null;
            this.running = false;
          }
          if (this.activeOperationId === opId) {
            this.activeOperationId = null;
          }
          const finalParsed = parseTailscaleOutput(combinedOutput, { complete: true });
          const fatal = classifyParsed(finalParsed);
          if (fatal) {
            if (!wasAlreadyManaged && !opts?.requireManagedIntent) {
              this.wantRunning = false;
            }
            finish({ ...fatal, status: this.getCachedStatus() });
            return;
          }
          const lastLine = combinedOutput.trim().split(/\r?\n/).filter(Boolean).pop();
          this.lastErrorCode = "failed";
          this.lastError = lastLine || `Tailscale Funnel exited with code ${code}.`;
          finish({
            ok: false,
            code: "failed",
            httpsPort,
            error: this.lastError,
            status: this.getCachedStatus(),
          });
        }
      });

      return startupPromise;
    });
  }

  async stop(opts?: TailscaleStopOptions): Promise<TailscaleStopResult> {
    return this.withLock(async () => {
      const skipStatus = opts?.skipStatus === true;
      if (opts?.onlyIfOperationId !== undefined && this.activeOperationId !== opts.onlyIfOperationId) {
        const status = skipStatus ? this.getCachedStatus() : await this.getStatus();
        return { ok: true, stopped: false, funnelTurnedOff: false, status };
      }

      const ownedHttpsPort = this.ownedHttpsPort;
      const ownedLocalPort = this.ownedLocalPort;
      const binPath = this.lastBackend?.binPath ?? findTailscaleBin();

      const stopped = await this.killManagedProc(skipStatus ? 1_000 : 2_500);
      this.activeOperationId = null;
      if (opts?.preserveManagedIntent !== true) {
        this.wantRunning = false;
        this.lastManagedUrl = null;
        this.pendingUrlPersist = false;
      }
      this.publicUrl = undefined;
      this.ownedLocalPort = null;
      this.ownedHttpsPort = null;
      this.clearErrorState();

      let funnelTurnedOff = false;
      if (ownedHttpsPort !== null && ownedLocalPort !== null && binPath) {
        funnelTurnedOff = await this.turnOffOwnedFunnelPort(
          binPath,
          ownedHttpsPort,
          ownedLocalPort,
          skipStatus ? 1_500 : 4_000,
        );
      }

      const status = skipStatus ? this.getCachedStatus() : await this.getStatus();
      return { ok: true, stopped, funnelTurnedOff, status };
    });
  }
}
