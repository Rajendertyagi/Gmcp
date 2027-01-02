import { stat } from "node:fs/promises";
import { z } from "zod";
import type { ToolRegistrar } from "./index.ts";
import type { AppLimits, RepoContext } from "../../types.ts";
import { resolveRepoPath, toRepoRelative } from "../../security/paths.ts";
import { checkBlockedCommand } from "../../security/command-guard.ts";
import { redactString } from "../../security/redact.ts";
import type { ToolExecContext } from "./index.ts";
import { resolveShell, type ShellKind } from "../../ops/binaries.ts";
import { evaluateRestartBudget, waitForRestartDelay } from "../../ops/restart-policy.ts";
import { asErrorMessage, auditTool, textResult } from "./shared.ts";
import { enforceShellGitPolicy } from "./shell-git-gate.ts";

export const DEFAULT_RUN_WAIT_MS = 10_000;
export const MAX_RUN_WAIT_MS = 20_000;
export const DEFAULT_OUTPUT_BYTES = 48 * 1024; // 48 KiB tail-protected buffer
const HEAD_BYTES = 8 * 1024; // 8 KiB head
const TAIL_BYTES = 40 * 1024; // 40 KiB tail
const MAX_MANAGED_PER_REPO = 8;
const MAX_MANAGED_TOTAL = 24;

export class TailBuffer {
  private readonly headCap: number;
  private readonly tailCap: number;
  private head: Uint8Array = new Uint8Array(0);
  private tail: Uint8Array = new Uint8Array(0);
  private totalBytes = 0;
  private overflowed = false;

  constructor(headCap = HEAD_BYTES, tailCap = TAIL_BYTES) {
    this.headCap = headCap;
    this.tailCap = tailCap;
  }

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.totalBytes += chunk.byteLength;

    if (!this.overflowed && this.head.byteLength + chunk.byteLength <= this.headCap) {
      const merged = new Uint8Array(this.head.byteLength + chunk.byteLength);
      merged.set(this.head, 0);
      merged.set(chunk, this.head.byteLength);
      this.head = merged;
      return;
    }

    let rest = chunk;
    if (this.head.byteLength < this.headCap) {
      const need = this.headCap - this.head.byteLength;
      const merged = new Uint8Array(this.headCap);
      merged.set(this.head, 0);
      merged.set(chunk.subarray(0, need), this.head.byteLength);
      this.head = merged;
      rest = chunk.subarray(need);
    }

    if (rest.byteLength === 0) return;

    if (this.tail.byteLength + rest.byteLength <= this.tailCap) {
      const merged = new Uint8Array(this.tail.byteLength + rest.byteLength);
      merged.set(this.tail, 0);
      merged.set(rest, this.tail.byteLength);
      this.tail = merged;
      return;
    }

    this.overflowed = true;
    const combinedLen = this.tail.byteLength + rest.byteLength;
    if (rest.byteLength >= this.tailCap) {
      this.tail = rest.slice(rest.byteLength - this.tailCap);
    } else {
      const drop = combinedLen - this.tailCap;
      const merged = new Uint8Array(this.tailCap);
      const keepFromTail = this.tail.byteLength - drop;
      merged.set(this.tail.subarray(drop), 0);
      merged.set(rest, keepFromTail);
      this.tail = merged;
    }
  }

  get bytesSeen(): number {
    return this.totalBytes;
  }

  get retainedBytes(): number {
    return this.head.byteLength + this.tail.byteLength;
  }

  get truncated(): boolean {
    return this.overflowed;
  }

  shrinkTo(maxBytes: number): void {
    const cap = Math.max(0, Math.floor(maxBytes));
    const current = this.head.byteLength + this.tail.byteLength;
    if (current <= cap) return;
    this.overflowed = true;
    if (cap === 0) {
      this.head = new Uint8Array(0);
      this.tail = new Uint8Array(0);
      return;
    }
    const configuredSum = this.headCap + this.tailCap;
    const targetHead =
      configuredSum > 0 ? Math.min(this.head.byteLength, Math.floor((cap * this.headCap) / configuredSum)) : 0;
    const targetTail = cap - targetHead;
    const keepTail = Math.min(this.tail.byteLength, targetTail);
    const keepHead = Math.min(this.head.byteLength, cap - keepTail);
    if (this.head.byteLength > keepHead) {
      const extraForTail = cap - targetHead;
      if (this.tail.byteLength < extraForTail) {
        const combined = new Uint8Array(current);
        combined.set(this.head, 0);
        combined.set(this.tail, this.head.byteLength);
        this.head = combined.slice(0, targetHead);
        this.tail = combined.slice(current - extraForTail);
        return;
      }
      this.head = this.head.slice(0, keepHead);
    }
    if (this.tail.byteLength > keepTail) {
      this.tail = this.tail.slice(this.tail.byteLength - keepTail);
    }
  }

  toString(): string {
    const decoder = new TextDecoder("utf-8", { fatal: false });
    if (!this.overflowed) {
      if (this.tail.byteLength === 0) return decoder.decode(this.head);
      const merged = new Uint8Array(this.head.byteLength + this.tail.byteLength);
      merged.set(this.head, 0);
      merged.set(this.tail, this.head.byteLength);
      return decoder.decode(merged);
    }
    const omitted = Math.max(0, this.totalBytes - this.head.byteLength - this.tail.byteLength);
    return `${decoder.decode(this.head)}\n...[omitted ${omitted} bytes]...\n${decoder.decode(this.tail)}`;
  }
}

export type { ShellKind };

export function detectShell(): { kind: ShellKind; bin: string } | null {
  return resolveShell();
}

export function buildShellArgv(shell: { kind: ShellKind; bin: string }, command: string): string[] {
  if (shell.kind === "pwsh" || shell.kind === "powershell") {
    const wrapped = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; ${command}`;
    return [shell.bin, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", wrapped];
  }
  if (shell.kind === "cmd") {
    return [shell.bin, "/d", "/s", "/c", `chcp 65001 > nul && ${command}`];
  }
  return [shell.bin, "-c", command];
}

export async function killPidTreeSafe(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      const killer = Bun.spawn(["taskkill", "/T", "/F", "/PID", String(pid)], {
        stdout: "ignore",
        stderr: "ignore",
        windowsHide: true,
      });
      await killer.exited;
    } catch {
      // best effort
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // best effort
    }
  }
}

export interface OneShotOptions {
  cmd?: string[];
  command?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  redact?: boolean;
  signal?: AbortSignal;
  onSpawn?: (pid: number) => void;
  onExit?: (pid: number) => void;
}

export interface OneShotResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  combined: string;
  timedOut: boolean;
  aborted?: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

function makeTailBufferForCap(maxBytes: number): TailBuffer {
  const cap = Math.max(1024, maxBytes);
  const headCap = Math.min(HEAD_BYTES, Math.floor(cap / 4));
  const tailCap = Math.max(512, cap - headCap);
  return new TailBuffer(headCap, tailCap);
}

/** Shared one-shot subprocess runner with Windows UTF-8, windowsHide, bounded TailBuffer, and timeout/abort tree-kill. */
export async function runOneShotCommand(opts: OneShotOptions): Promise<OneShotResult> {
  if (opts.signal?.aborted) {
    return {
      exitCode: -1,
      stdout: "",
      stderr: "Command aborted",
      combined: "Command aborted",
      timedOut: false,
      aborted: true,
      stdoutTruncated: false,
      stderrTruncated: false,
    };
  }

  let argv: string[];
  if (opts.cmd && opts.cmd.length > 0) {
    argv = opts.cmd;
  } else if (opts.command) {
    const shell = detectShell();
    if (!shell) throw new Error("No supported shell (pwsh/powershell/cmd/sh) found in PATH");
    argv = buildShellArgv(shell, opts.command);
  } else {
    throw new Error("runOneShotCommand requires either `cmd` or `command`");
  }

  const baseEnv = opts.env ? opts.env : process.env;
  const proc = Bun.spawn(argv, {
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    env: { ...baseEnv, PYTHONUTF8: "1" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });

  opts.onSpawn?.(proc.pid);
  const outBuf = makeTailBufferForCap(opts.maxStdoutBytes ?? DEFAULT_OUTPUT_BYTES);
  const errBuf = makeTailBufferForCap(opts.maxStderrBytes ?? DEFAULT_OUTPUT_BYTES);

  let timedOut = false;
  let aborted = false;
  const terminateChild = () => {
    void killPidTreeSafe(proc.pid);
    try {
      proc.kill();
    } catch {
      // ignore if already exited
    }
  };
  const onAbort = () => {
    aborted = true;
    terminateChild();
  };
  if (opts.signal) {
    if (opts.signal.aborted) {
      onAbort();
    } else {
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    terminateChild();
  }, opts.timeoutMs);

  try {
    const [, , exitCode] = await Promise.all([
      drainIntoBuffer(proc.stdout, outBuf),
      drainIntoBuffer(proc.stderr, errBuf),
      proc.exited.catch(() => -1),
    ]);
    const rawOut = outBuf.toString();
    const rawErr = errBuf.toString();
    const stdout = opts.redact ? redactString(rawOut) : rawOut;
    const stderr = opts.redact ? redactString(rawErr) : rawErr;
    const combined = [stdout, stderr].filter(Boolean).join("\n").trim();
    return {
      exitCode: typeof exitCode === "number" ? exitCode : -1,
      stdout,
      stderr,
      combined,
      timedOut,
      ...(aborted ? { aborted: true } : {}),
      stdoutTruncated: outBuf.truncated,
      stderrTruncated: errBuf.truncated,
    };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
    opts.onExit?.(proc.pid);
  }
}

export interface CrashRestartRecord {
  attempt: number;
  exitCode: number;
  reason: string;
  at: string;
}

export interface SpawnManagedProcessSpec {
  repoId: string;
  label: string;
  argv: string[];
  cwdAbs: string;
  cwdRel: string;
  shell: ShellKind | null;
  restartOnCrash?: boolean;
  maxRestarts?: number;
  restartDelayMs?: number;
  maxPerRepo?: number;
  maxTotal?: number;
  headBytes?: number;
  tailBytes?: number;
  maxCombinedBytes?: number;
  onCrash?: ManagedProcess["onCrash"];
}

export interface ManagedProcess {
  id: string;
  spec: SpawnManagedProcessSpec;
  repoId: string;
  label: string;
  argv: string[];
  cwdAbs: string;
  cwdRel: string;
  shell: ShellKind | null;
  pid: number;
  status: "running" | "backoff" | "stopping" | "exited" | "fatal";
  exitCode: number | null;
  startedAt: number;
  endedAt?: number;
  stdinOpen: boolean;
  /** Trailing incomplete stdin line buffered across appendNewline:false chunks for Git policy inspection */
  pendingStdinLine: string;
  stdout: TailBuffer;
  stderr: TailBuffer;
  maxCombinedBytes?: number;
  proc: ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">>;
  drainPromise: Promise<void>;
  restartOnCrash: boolean;
  maxRestarts: number;
  restartDelayMs: number;
  stableUptimeMs: number;
  restartCount: number;
  restartPending: boolean;
  stopRequested: boolean;
  stopController: AbortController;
  lastCrashReason?: string;
  restartHistory: CrashRestartRecord[];
  onCrash?: (info: {
    processId: string;
    repoId: string;
    exitCode: number;
    reason: string;
    attempt: number;
    maxRestarts: number;
    exhausted: boolean;
  }) => void;
}

const managed = new Map<string, ManagedProcess>();

function pruneExited(maxTotal = MAX_MANAGED_TOTAL): void {
  const exited = [...managed.values()]
    .filter((p) => p.status === "exited" || p.status === "fatal")
    .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
  while (managed.size > maxTotal && exited.length > 0) {
    const old = exited.shift()!;
    managed.delete(old.id);
  }
}

async function drainIntoBuffer(
  stream: ReadableStream<Uint8Array> | null,
  buf: TailBuffer,
  onPush?: () => void,
): Promise<void> {
  if (!stream) return;
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        buf.push(value);
        onPush?.();
      }
    }
  } catch {
    // stream closed/aborted
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

export function serializeProcess(p: ManagedProcess) {
  return {
    processId: p.id,
    repoId: p.repoId,
    pid: p.pid,
    label: redactString(p.label),
    cwd: p.cwdRel,
    shell: p.shell,
    status: p.status,
    exitCode: p.exitCode,
    startedAt: new Date(p.startedAt).toISOString(),
    ...(p.endedAt ? { endedAt: new Date(p.endedAt).toISOString() } : {}),
    durationMs: (p.endedAt ?? Date.now()) - p.startedAt,
    stdinOpen: p.stdinOpen,
    stdoutBytes: p.stdout.bytesSeen,
    stderrBytes: p.stderr.bytesSeen,
    truncated: p.stdout.truncated || p.stderr.truncated,
    restartOnCrash: p.restartOnCrash,
    maxRestarts: p.maxRestarts,
    restartDelayMs: p.restartDelayMs,
    restartCount: p.restartCount,
    ...(p.lastCrashReason ? { lastCrashReason: redactString(p.lastCrashReason) } : {}),
    ...(p.restartHistory.length > 0 ? { restartHistory: p.restartHistory } : {}),
  };
}

function buildCrashReason(exitCode: number, stderr: TailBuffer): string {
  const raw = stderr.toString().trim();
  const lastLine = raw ? raw.split(/\r?\n/).filter((l) => l.trim().length > 0).pop() ?? "" : "";
  const detail = redactString(lastLine).slice(0, 240);
  return detail ? `exited with code ${exitCode}: ${detail}` : `exited with code ${exitCode}`;
}

function emitCrashOutcome(
  entry: ManagedProcess,
  info: { exitCode: number; reason: string; attempt: number; exhausted: boolean },
): void {
  if (info.exhausted) {
    console.error(
      `[gmcp] proc_restart_limit_reached processId=${entry.id} repo=${entry.repoId} restarts=${info.attempt}/${entry.maxRestarts} reason=${info.reason}`,
    );
  } else {
    console.warn(
      `[gmcp] proc_crash_restarting processId=${entry.id} repo=${entry.repoId} attempt=${info.attempt}/${entry.maxRestarts} delayMs=${entry.restartDelayMs} reason=${info.reason}`,
    );
  }
  entry.onCrash?.({
    processId: entry.id,
    repoId: entry.repoId,
    exitCode: info.exitCode,
    reason: info.reason,
    attempt: info.attempt,
    maxRestarts: entry.maxRestarts,
    exhausted: info.exhausted,
  });
}

function attachProcessLifecycle(entry: ManagedProcess, proc: ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">>): void {
  entry.proc = proc;
  entry.pid = proc.pid;
  entry.status = "running";
  entry.exitCode = null;
  entry.startedAt = Date.now();
  delete entry.endedAt;
  entry.stdinOpen = true;

  const enforceCombinedCap =
    entry.maxCombinedBytes !== undefined
      ? () => {
          const maxBytes = entry.maxCombinedBytes!;
          const outBytes = entry.stdout.retainedBytes;
          const errBytes = entry.stderr.retainedBytes;
          if (outBytes + errBytes <= maxBytes) return;
          const half = Math.floor(maxBytes / 2);
          let outCap: number;
          let errCap: number;
          if (outBytes <= half) {
            outCap = outBytes;
            errCap = maxBytes - outCap;
          } else if (errBytes <= half) {
            errCap = errBytes;
            outCap = maxBytes - errCap;
          } else {
            outCap = half;
            errCap = maxBytes - half;
          }
          if (outBytes > outCap) entry.stdout.shrinkTo(outCap);
          if (errBytes > errCap) entry.stderr.shrinkTo(errCap);
        }
      : undefined;

  entry.drainPromise = Promise.all([
    drainIntoBuffer(proc.stdout, entry.stdout, enforceCombinedCap),
    drainIntoBuffer(proc.stderr, entry.stderr, enforceCombinedCap),
    proc.exited.catch(() => -1),
  ]).then(([, , code]) => {
    const exitCode = typeof code === "number" ? code : -1;
    const uptimeMs = Date.now() - entry.startedAt;
    entry.exitCode = exitCode;
    entry.endedAt = Date.now();
    entry.stdinOpen = false;

    if (entry.status === "stopping" || entry.stopRequested || !entry.restartOnCrash || exitCode === 0) {
      entry.status = "exited";
      return;
    }

    const reason = buildCrashReason(exitCode, entry.stderr);
    entry.lastCrashReason = reason;
    const decision = evaluateRestartBudget({
      restarts: entry.restartCount,
      maxRestarts: entry.maxRestarts,
      uptimeMs,
      stableUptimeMs: entry.stableUptimeMs,
    });
    entry.restartCount = decision.restarts;

    if (!decision.shouldRestart) {
      entry.status = "exited";
      emitCrashOutcome(entry, {
        exitCode,
        reason,
        attempt: decision.attempt,
        exhausted: true,
      });
      return;
    }

    entry.status = "backoff";
    entry.restartPending = true;
    emitCrashOutcome(entry, {
      exitCode,
      reason,
      attempt: decision.attempt,
      exhausted: false,
    });

    void (async () => {
      const keepGoing = await waitForRestartDelay(entry.restartDelayMs, entry.stopController.signal);
      entry.restartPending = false;
      if (!keepGoing || entry.stopRequested || entry.status === "stopping") {
        entry.status = "exited";
        return;
      }
      try {
        entry.restartHistory.push({
          attempt: decision.attempt,
          exitCode,
          reason,
          at: new Date().toISOString(),
        });
        entry.stderr.push(new TextEncoder().encode(`\n[gmcp] --- restarted (attempt ${decision.attempt}) ---\n`));
        const nextProc = Bun.spawn(entry.argv, {
          cwd: entry.cwdAbs,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, PYTHONUTF8: "1" },
          windowsHide: true,
        });
        attachProcessLifecycle(entry, nextProc);
      } catch (err) {
        const msg = asErrorMessage(err, entry.label);
        const failReason = `restart failed: ${msg}`;
        entry.status = "fatal";
        entry.endedAt = Date.now();
        entry.lastCrashReason = failReason;
        console.error(`[gmcp] proc_restart_failed processId=${entry.id} repo=${entry.repoId} error=${msg}`);
        emitCrashOutcome(entry, {
          exitCode,
          reason: failReason,
          attempt: decision.attempt,
          exhausted: true,
        });
      }
    })();
  });
}

export function spawnManagedProcess(
  params: SpawnManagedProcessSpec & {
    stdout?: TailBuffer;
    stderr?: TailBuffer;
  },
): ManagedProcess {
  const maxTotal = Math.max(1, params.maxTotal ?? MAX_MANAGED_TOTAL);
  const maxPerRepo = Math.max(1, params.maxPerRepo ?? MAX_MANAGED_PER_REPO);
  pruneExited(maxTotal);
  const runningForRepo = [...managed.values()].filter(
    (p) => p.repoId === params.repoId && (p.status === "running" || p.status === "backoff"),
  ).length;
  if (runningForRepo >= maxPerRepo) {
    throw new Error(`Managed process limit reached for repo (${maxPerRepo})`);
  }

  const id = `proc_${Bun.randomUUIDv7().replace(/-/g, "").slice(0, 12)}`;
  const headCap = params.headBytes ?? HEAD_BYTES;
  const tailCap = params.tailBytes ?? TAIL_BYTES;
  const stdout = params.stdout ?? new TailBuffer(headCap, tailCap);
  const stderr = params.stderr ?? new TailBuffer(headCap, tailCap);
  const proc = Bun.spawn(params.argv, {
    cwd: params.cwdAbs,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, PYTHONUTF8: "1" },
    windowsHide: true,
  });

  const spec: SpawnManagedProcessSpec = {
    repoId: params.repoId,
    label: params.label,
    argv: [...params.argv],
    cwdAbs: params.cwdAbs,
    cwdRel: params.cwdRel,
    shell: params.shell,
    ...(params.restartOnCrash !== undefined ? { restartOnCrash: params.restartOnCrash } : {}),
    ...(params.maxRestarts !== undefined ? { maxRestarts: params.maxRestarts } : {}),
    ...(params.restartDelayMs !== undefined ? { restartDelayMs: params.restartDelayMs } : {}),
    ...(params.maxPerRepo !== undefined ? { maxPerRepo: params.maxPerRepo } : {}),
    ...(params.maxTotal !== undefined ? { maxTotal: params.maxTotal } : {}),
    ...(params.headBytes !== undefined ? { headBytes: params.headBytes } : {}),
    ...(params.tailBytes !== undefined ? { tailBytes: params.tailBytes } : {}),
    ...(params.maxCombinedBytes !== undefined ? { maxCombinedBytes: params.maxCombinedBytes } : {}),
    ...(params.onCrash ? { onCrash: params.onCrash } : {}),
  };

  const entry: ManagedProcess = {
    id,
    spec,
    repoId: params.repoId,
    label: params.label,
    argv: spec.argv,
    cwdAbs: params.cwdAbs,
    cwdRel: params.cwdRel,
    shell: params.shell,
    pid: proc.pid,
    status: "running",
    exitCode: null,
    startedAt: Date.now(),
    stdinOpen: true,
    pendingStdinLine: "",
    stdout,
    stderr,
    ...(params.maxCombinedBytes !== undefined ? { maxCombinedBytes: params.maxCombinedBytes } : {}),
    proc,
    drainPromise: Promise.resolve(),
    restartOnCrash: Boolean(params.restartOnCrash),
    maxRestarts: Math.min(Math.max(1, params.maxRestarts ?? 3), 20),
    restartDelayMs: Math.min(Math.max(0, params.restartDelayMs ?? 500), 30_000),
    stableUptimeMs: 60_000,
    restartCount: 0,
    restartPending: false,
    stopRequested: false,
    stopController: new AbortController(),
    restartHistory: [],
    ...(params.onCrash ? { onCrash: params.onCrash } : {}),
  };

  attachProcessLifecycle(entry, proc);
  managed.set(id, entry);
  return entry;
}

export function getManagedProcess(repoId: string, processId: string): ManagedProcess | undefined {
  const entry = managed.get(processId);
  if (!entry || entry.repoId !== repoId) return undefined;
  return entry;
}

export function listManagedProcesses(repoId: string): ManagedProcess[] {
  return [...managed.values()]
    .filter((p) => p.repoId === repoId)
    .sort((a, b) => b.startedAt - a.startedAt);
}

export function listAllManagedProcesses(): ManagedProcess[] {
  return [...managed.values()].sort((a, b) => b.startedAt - a.startedAt);
}

export async function stopManagedProcess(entry: ManagedProcess): Promise<void> {
  entry.stopRequested = true;
  entry.stopController.abort("stopRequested");
  entry.restartPending = false;
  if (entry.status === "running") {
    entry.status = "stopping";
    try {
      if (entry.stdinOpen) {
        entry.stdinOpen = false;
        await entry.proc.stdin.end();
      }
    } catch {
      // ignore
    }
    await killPidTreeSafe(entry.pid);
    try {
      entry.proc.kill();
    } catch {
      // ignore if already exited
    }
    await Promise.race([entry.drainPromise, Bun.sleep(2000)]);
    // Move to "exited" after the process ends so pruneExited() can clean it up.
    entry.status = "exited";
    entry.endedAt ??= Date.now();
  } else if (entry.status === "backoff") {
    entry.status = "exited";
    entry.endedAt ??= Date.now();
  }
}

export async function killAllManagedProcesses(): Promise<void> {
  const active = [...managed.values()].filter((p) => p.status === "running" || p.status === "backoff");
  await Promise.all(active.map((p) => stopManagedProcess(p)));
}

export async function killManagedPid(repoId: string, pid: number): Promise<boolean> {
  const entry = [...managed.values()].find((p) => p.repoId === repoId && p.pid === pid && p.status === "running");
  if (!entry) return false;
  await stopManagedProcess(entry);
  return true;
}

const procManageSchema = z.object({
  action: z
    .enum(["start", "restart", "list", "logs", "input", "close_stdin", "stop"])
    .describe("Process management action"),
  processId: z.string().min(1).optional().describe("Process ID returned by start or run_cmd handoff"),
  cmd: z.array(z.string().min(1)).min(1).max(64).optional().describe("Arg-array command for start"),
  command: z.string().min(1).max(8000).optional().describe("Shell command string for start (auto-detects pwsh -> powershell -> cmd)"),
  cwd: z.string().optional().describe("Repo-relative working directory (defaults to repo root)"),
  input: z.string().max(65_536).optional().describe("Text to write to stdin for action=input"),
  appendNewline: z.boolean().default(false).describe("Append newline when writing stdin"),
  waitMs: z.number().int().min(0).max(15_000).default(0).describe("Optional ms to wait for new output after action=input"),
  restartOnCrash: z.boolean().default(false).describe("For action=start: automatically restart on non-zero exit"),
  maxRestarts: z.number().int().min(1).max(20).default(3).describe("For action=start with restartOnCrash: max restart attempts"),
  restartDelayMs: z.number().int().min(0).max(30_000).default(500).describe("For action=start with restartOnCrash: delay before restarting in ms"),
});

export function registerProcManageTools(
  registerTool: ToolRegistrar,
  ctx: RepoContext,
  limits: AppLimits,
  exec: ToolExecContext,
): void {
  registerTool(
    "proc_manage",
    {
      description:
        "Manage long-running repo processes: start, restart, list, logs (48 KiB tail-protected), piped input, close_stdin, stop. Status values: running, backoff, stopping, exited, fatal. Requires allowShell; unavailable on /ro.",
      inputSchema: procManageSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ action, processId, cmd, command, cwd, input, appendNewline, waitMs, restartOnCrash, maxRestarts, restartDelayMs }) => {
      const started = Date.now();
      const summary = `proc_manage ${action}${processId ? ` ${processId}` : ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "proc_manage", summary });
      try {
        if (action === "list") {
          const list = listManagedProcesses(ctx.repoId).map(serializeProcess);
          await auditTool(exec, ctx, "proc_manage", started, true, summary);
          return textResult(JSON.stringify({ ok: true, count: list.length, processes: list }, null, 2));
        }

        if (action === "start") {
          if (!cmd && !command) {
            const msg = "Provide either `cmd` (arg array) or `command` (shell string) for action=start";
            await auditTool(exec, ctx, "proc_manage", started, false, summary, msg);
            return textResult(msg, true);
          }
          const cwdAbs = cwd ? await resolveRepoPath(ctx.root, cwd) : ctx.root;
          const st = await stat(cwdAbs);
          if (!st.isDirectory()) {
            const msg = "cwd is not a directory";
            await auditTool(exec, ctx, "proc_manage", started, false, summary, msg);
            return textResult(msg, true);
          }
          let argv: string[];
          let shell: ShellKind | null = null;
          let label: string;
          if (cmd) {
            argv = cmd;
            label = cmd.join(" ");
          } else {
            const detected = detectShell();
            if (!detected) {
              const msg = "No supported shell (pwsh/powershell/cmd/sh) found in PATH";
              await auditTool(exec, ctx, "proc_manage", started, false, summary, msg);
              return textResult(msg, true);
            }
            argv = buildShellArgv(detected, command!);
            shell = detected.kind;
            label = command!;
          }
          const blocked = checkBlockedCommand(label);
          if (blocked.blocked) {
            const msg = `Command blocked by safety rule: ${blocked.matched}`;
            await auditTool(exec, ctx, "proc_manage", started, false, summary, msg);
            return textResult(msg, true);
          }
          return enforceShellGitPolicy({
            toolName: "proc_manage",
            input: cmd ?? command!,
            label,
            cwdAbs,
            ctx,
            exec,
            started,
            summary,
            executeAction: async () => {
              const cwdRel = toRepoRelative(ctx.root, cwdAbs).replaceAll("\\", "/");
              const entry = spawnManagedProcess({
                repoId: ctx.repoId,
                label,
                argv,
                cwdAbs,
                cwdRel,
                shell,
                restartOnCrash,
                maxRestarts,
                restartDelayMs,
                maxPerRepo: limits.maxManagedProcsPerRepo,
                maxTotal: limits.maxManagedProcsTotal,
                headBytes: limits.procHeadBytes,
                tailBytes: limits.procTailBytes,
                onCrash: (info) => {
                  void exec.audit?.append({
                    ts: new Date().toISOString(),
                    requestId: exec.requestId,
                    event: "tool_call",
                    repoId: info.repoId,
                    tool: "proc_manage",
                    ok: false,
                    summary: info.exhausted
                      ? `proc_restart_limit_reached ${info.processId} (${info.attempt}/${info.maxRestarts})`
                      : `proc_crash_restarting ${info.processId} (${info.attempt}/${info.maxRestarts})`,
                    error: info.reason,
                  });
                },
              });
              if (callId) exec.events?.attachPid(callId, entry.pid);
              await auditTool(exec, ctx, "proc_manage", started, true, summary);
              return textResult(JSON.stringify({ ok: true, ...serializeProcess(entry) }, null, 2));
            },
          });
        }

        if (!processId) {
          const msg = `processId is required for action=${action}`;
          await auditTool(exec, ctx, "proc_manage", started, false, summary, msg);
          return textResult(msg, true);
        }

        const entry = getManagedProcess(ctx.repoId, processId);
        if (!entry) {
          const msg = `Process not found in repo: ${processId}`;
          await auditTool(exec, ctx, "proc_manage", started, false, summary, msg);
          return textResult(msg, true);
        }

        if (action === "logs") {
          await auditTool(exec, ctx, "proc_manage", started, true, summary);
          return textResult(
            JSON.stringify(
              {
                ok: true,
                ...serializeProcess(entry),
                stdout: redactString(entry.stdout.toString()),
                stderr: redactString(entry.stderr.toString()),
              },
              null,
              2,
            ),
          );
        }

        if (action === "input") {
          if (input === undefined) {
            const msg = "`input` string is required for action=input";
            await auditTool(exec, ctx, "proc_manage", started, false, summary, msg);
            return textResult(msg, true);
          }
          if (entry.status !== "running" || !entry.stdinOpen) {
            const msg = `Process stdin is closed (status=${entry.status})`;
            await auditTool(exec, ctx, "proc_manage", started, false, summary, msg);
            return textResult(msg, true);
          }
          const payload = appendNewline ? `${input}\n` : input;
          const combinedForPolicy = entry.pendingStdinLine + payload;
          return enforceShellGitPolicy({
            toolName: "proc_manage",
            input: combinedForPolicy,
            label: combinedForPolicy.trim() || "(stdin)",
            cwdAbs: entry.cwdAbs,
            ctx,
            exec,
            started,
            summary,
            executeAction: async () => {
              const beforeOutBytes = entry.stdout.bytesSeen;
              const beforeErrBytes = entry.stderr.bytesSeen;
              const beforeOutText = waitMs > 0 ? entry.stdout.toString() : "";
              const beforeErrText = waitMs > 0 ? entry.stderr.toString() : "";
              try {
                entry.proc.stdin.write(payload);
                await entry.proc.stdin.flush();
                const lastNl = combinedForPolicy.lastIndexOf("\n");
                const trailing = lastNl >= 0 ? combinedForPolicy.slice(lastNl + 1) : combinedForPolicy;
                entry.pendingStdinLine = trailing.length > 16_384 ? trailing.slice(-16_384) : trailing;
              } catch (err) {
                entry.stdinOpen = false;
                const msg = `Failed to write stdin (pipe closed): ${asErrorMessage(err)}`;
                await auditTool(exec, ctx, "proc_manage", started, false, summary, msg);
                return textResult(msg, true);
              }

              if (waitMs > 0) {
                const deadline = Date.now() + waitMs;
                let lastSeenTotal = beforeOutBytes + beforeErrBytes;
                let lastChangeAt = 0;
                while (Date.now() < deadline && entry.status === "running") {
                  await Bun.sleep(40);
                  const curTotal = entry.stdout.bytesSeen + entry.stderr.bytesSeen;
                  if (curTotal > lastSeenTotal) {
                    lastSeenTotal = curTotal;
                    lastChangeAt = Date.now();
                  } else if (lastChangeAt > 0 && Date.now() - lastChangeAt >= 150) {
                    break;
                  }
                }
                const afterOut = entry.stdout.toString();
                const afterErr = entry.stderr.toString();
                const stdoutDelta = redactString(
                  afterOut.startsWith(beforeOutText) ? afterOut.slice(beforeOutText.length) : afterOut,
                );
                const stderrDelta = redactString(
                  afterErr.startsWith(beforeErrText) ? afterErr.slice(beforeErrText.length) : afterErr,
                );
                await auditTool(exec, ctx, "proc_manage", started, true, summary);
                return textResult(
                  JSON.stringify(
                    {
                      ok: true,
                      processId: entry.id,
                      bytesWritten: Buffer.byteLength(payload, "utf8"),
                      status: entry.status,
                      exitCode: entry.exitCode,
                      stdoutDelta,
                      stderrDelta,
                    },
                    null,
                    2,
                  ),
                );
              }

              await auditTool(exec, ctx, "proc_manage", started, true, summary);
              return textResult(
                JSON.stringify({ ok: true, processId: entry.id, bytesWritten: Buffer.byteLength(payload, "utf8") }, null, 2),
              );
            },
          });
        }

        if (action === "close_stdin") {
          if (entry.stdinOpen) {
            entry.stdinOpen = false;
            await entry.proc.stdin.end();
          }
          await auditTool(exec, ctx, "proc_manage", started, true, summary);
          return textResult(JSON.stringify({ ok: true, processId: entry.id, stdinOpen: false }, null, 2));
        }

        if (action === "stop") {
          await stopManagedProcess(entry);
          exec.events?.recordOutput({
            requestId: exec.requestId,
            repoId: ctx.repoId,
            command: entry.label,
            cwd: entry.cwdRel,
            exitCode: entry.exitCode,
            timedOut: false,
            overflow: entry.stdout.truncated || entry.stderr.truncated,
            stdout: entry.stdout.toString(),
            stderr: entry.stderr.toString(),
            durationMs: (entry.endedAt ?? Date.now()) - entry.startedAt,
          });
          await auditTool(exec, ctx, "proc_manage", started, true, summary);
          return textResult(JSON.stringify({ ok: true, ...serializeProcess(entry) }, null, 2));
        }

        // restart
        return enforceShellGitPolicy({
          toolName: "proc_manage",
          input: entry.spec.argv,
          label: entry.label,
          cwdAbs: entry.cwdAbs,
          ctx,
          exec,
          started,
          summary,
          executeAction: async () => {
            await stopManagedProcess(entry);
            const restarted = spawnManagedProcess({
              ...entry.spec,
              maxPerRepo: limits.maxManagedProcsPerRepo,
              maxTotal: limits.maxManagedProcsTotal,
              headBytes: limits.procHeadBytes,
              tailBytes: limits.procTailBytes,
            });
            await auditTool(exec, ctx, "proc_manage", started, true, summary);
            return textResult(
              JSON.stringify({ ok: true, stoppedProcessId: entry.id, ...serializeProcess(restarted) }, null, 2),
            );
          },
        });
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "proc_manage", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}
