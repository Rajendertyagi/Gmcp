import { resolveTailscaleBin } from "../ops/binaries.ts";
import { killPidTreeSafe } from "../mcp/tools/proc.ts";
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
  | "failed"
  | "timeout";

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
  status: TailscaleStatus;
}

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
    return u.origin;
  } catch {
    return undefined;
  }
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
 * - Tracks `wantRunning` + `lastManagedUrl` so watchdog can auto-heal unexpected child crashes.
 * - Drains stdout/stderr on fast exit before classifying error reason.
 */
export class TailscaleFunnelController {
  private readonly startupTimeoutMs: number;
  private readonly preflightFn: () => Promise<TailscaleBackendCheck>;
  private readonly spawnFn: (bin: string, args: string[]) => ManagedFunnelProcess;

  private lock: Promise<void> = Promise.resolve();
  private proc: ManagedFunnelProcess | null = null;
  private running = false;
  private wantRunning = false;
  private lastManagedUrl: string | null = null;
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
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async killManagedProc(graceMs = 2_500): Promise<boolean> {
    const p = this.proc;
    this.proc = null;
    this.running = false;
    if (!p) return false;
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

  isRunning(): boolean {
    return this.running && this.proc !== null;
  }

  isManagedIntentActive(): boolean {
    return this.wantRunning;
  }

  getPublicUrl(): string | null {
    return this.running && this.publicUrl ? this.publicUrl : null;
  }

  getManagedUrl(): string | null {
    return this.publicUrl ?? this.lastManagedUrl;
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

  async start(localPort: number, httpsPort: TailscaleHttpsPort = this.httpsPort): Promise<TailscaleStartResult> {
    return this.withLock(async () => {
      await this.killManagedProc();
      this.httpsPort = httpsPort;
      this.publicUrl = undefined;
      this.clearErrorState();

      const backend = await this.preflightFn();
      this.lastBackend = backend;
      if (!backend.installed || !backend.binPath) {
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
      let combinedOutput = "";
      let settled = false;

      let resolveStartup!: (res: TailscaleStartResult) => void;
      const startupPromise = new Promise<TailscaleStartResult>((resolve) => {
        resolveStartup = resolve;
      });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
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
          void (async () => {
            await this.killManagedProc();
            resolveStartup({ ...fatal, status: this.getCachedStatus() });
          })();
          return;
        }
        if (parsed.publicUrl) {
          settled = true;
          clearTimeout(timer);
          this.running = true;
          this.wantRunning = true;
          this.publicUrl = parsed.publicUrl;
          this.lastManagedUrl = parsed.publicUrl;
          this.clearErrorState();
          resolveStartup({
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
          settled = true;
          clearTimeout(timer);
          if (this.proc === child) {
            this.proc = null;
            this.running = false;
          }
          const finalParsed = parseTailscaleOutput(combinedOutput, { complete: true });
          const fatal = classifyParsed(finalParsed);
          if (fatal) {
            resolveStartup({ ...fatal, status: this.getCachedStatus() });
            return;
          }
          const lastLine = combinedOutput.trim().split(/\r?\n/).filter(Boolean).pop();
          this.lastErrorCode = "failed";
          this.lastError = lastLine || `Tailscale Funnel exited with code ${code}.`;
          resolveStartup({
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

  async stop(opts?: { skipStatus?: boolean }): Promise<TailscaleStopResult> {
    return this.withLock(async () => {
      const skipStatus = opts?.skipStatus === true;
      const stopped = await this.killManagedProc(skipStatus ? 1_000 : 2_500);
      this.wantRunning = false;
      this.lastManagedUrl = null;
      this.publicUrl = undefined;
      this.clearErrorState();
      const status = skipStatus ? this.getCachedStatus() : await this.getStatus();
      return { ok: true, stopped, status };
    });
  }
}
