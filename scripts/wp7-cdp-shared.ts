/**
 * Shared CDP, process-tree, Git fixture, and statistical helpers for WP7 verification scripts.
 *
 * Reused by:
 *   - scripts/wp7-cdp-verify.ts
 *   - scripts/wp7-bench.ts
 *   - scripts/wp7-soak-compiled.ts
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

export class SimpleCdpSession {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as CdpMessage;
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
          else entry.resolve(msg.result ?? {});
        }
        return;
      }
      if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) {
          for (const fn of set) fn(msg.params ?? {});
        }
      }
    };
  }

  static async connect(wsUrl: string, timeoutMs = 10_000): Promise<SimpleCdpSession> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolveOk, reject) => {
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`Timed out after ${timeoutMs}ms opening CDP WebSocket: ${wsUrl}`));
      }, timeoutMs);
      ws.onopen = () => {
        clearTimeout(timer);
        resolveOk();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error(`Failed to open CDP WebSocket: ${wsUrl}`));
      };
    });
    return new SimpleCdpSession(ws);
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolveOk, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveOk, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  on(method: string, handler: (params: Record<string, unknown>) => void): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(handler);
    return () => set!.delete(handler);
  }

  async eval<T>(expression: string): Promise<T> {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    const ex = res.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
    if (ex) {
      throw new Error(ex.exception?.description ?? ex.text ?? "Runtime.evaluate exception");
    }
    return (res.result as { value?: T } | undefined)?.value as T;
  }

  close(): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error("CDP session closed"));
      this.pending.delete(id);
    }
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

export interface PostGcBrowserMetrics {
  jsHeapBytes: number;
  jsHeapMiB: number;
  nodes: number;
  jsEventListeners: number;
  gcCollected: boolean;
}

/**
 * Triggers CDP HeapProfiler.collectGarbage (best-effort; falls back cleanly if unavailable)
 * and reads Performance.getMetrics for comparable leak tracking across repeated switches.
 */
export async function collectPostGcMetrics(cdp: SimpleCdpSession): Promise<PostGcBrowserMetrics> {
  let gcCollected: boolean;
  try {
    await cdp.send("HeapProfiler.enable");
    await cdp.send("HeapProfiler.collectGarbage");
    gcCollected = true;
  } catch {
    gcCollected = false;
  }
  const perfMetrics = await cdp.send("Performance.getMetrics");
  const metricsList = (perfMetrics.metrics as Array<{ name: string; value: number }> | undefined) ?? [];
  const getMetric = (name: string): number => metricsList.find((m) => m.name === name)?.value ?? 0;
  const jsHeapBytes = getMetric("JSHeapUsedSize");
  return {
    jsHeapBytes,
    jsHeapMiB: round2(jsHeapBytes / (1024 * 1024)),
    nodes: Math.round(getMetric("Nodes")),
    jsEventListeners: Math.round(getMetric("JSEventListeners")),
    gcCollected,
  };
}

export function findBrowserExecutable(): string {
  const candidates = [
    process.env.GMCP_CDP_BROWSER,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error("No Chrome or Edge executable found for CDP verification.");
}

export function launchIsolatedBrowser(profileDir: string): Bun.Subprocess {
  const browserExe = findBrowserExecutable();
  return Bun.spawn(
    [
      browserExe,
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--no-sandbox",
      "--window-size=1440,900",
      "about:blank",
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
}

export async function connectPageCdp(profileDir: string): Promise<SimpleCdpSession> {
  const activePortPath = join(profileDir, "DevToolsActivePort");
  await waitFor(async () => existsSync(activePortPath), Boolean, 15_000, "DevToolsActivePort");
  const [portLine] = (await Bun.file(activePortPath).text()).trim().split(/\r?\n/);
  const debugPort = Number(portLine);
  const targets = await waitFor(
    async () => {
      const r = await fetchWithTimeout(`http://127.0.0.1:${debugPort}/json/list`, {}, 10_000);
      return (await r.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    },
    (list) => list.some((t) => t.type === "page" && Boolean(t.webSocketDebuggerUrl)),
    10_000,
    "CDP page target",
  );
  const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)!;
  return SimpleCdpSession.connect(pageTarget.webSocketDebuggerUrl!);
}

export function initGitRepo(dir: string, files: Record<string, string>, authorName = "WP7 Harness"): void {
  mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  const run = (args: string[]) => {
    const res = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
    }
  };
  run(["init", "-b", "main"]);
  run(["config", "user.email", "wp7-harness@local.test"]);
  run(["config", "user.name", authorName]);
  run(["add", "-A"]);
  run(["commit", "-m", "initial commit"]);
}

export async function waitFor<T>(
  fn: () => Promise<T>,
  pred: (v: T) => boolean,
  timeoutMs = 15_000,
  label = "condition",
): Promise<T> {
  const start = Date.now();
  let last!: T;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (pred(last)) return last;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label} (last=${JSON.stringify(last)})`);
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? round2(sorted[mid]!) : round2((sorted[mid - 1]! + sorted[mid]!) / 2);
}

export function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return round2(sorted[idx]!);
}

/**
 * Returns the binary size in both MiB (1024^2) and decimal MB (10^6)
 * so reports match both filesystem tools and Bun compile output verbatim.
 */
export function formatBinarySize(byteLength: number): { bytes: number; mib: number; decimalMb: number } {
  return {
    bytes: byteLength,
    mib: round2(byteLength / (1024 * 1024)),
    decimalMb: round2(byteLength / 1_000_000),
  };
}

/**
 * Computes drift between the first-quarter median and last-quarter median
 * of a series (returns 0 if fewer than 4 samples).
 */
export function computeQuarterDrift(values: number[]): number {
  if (values.length < 4) return 0;
  const q = Math.max(1, Math.floor(values.length / 4));
  const firstQ = values.slice(0, q);
  const lastQ = values.slice(values.length - q);
  return round2(median(lastQ) - median(firstQ));
}

export type ProcessTreeMeasurementMode = "tree" | "root_fallback" | "gone" | "unavailable";

export interface ProcessTreeRamResult {
  ramMiB: number;
  count: number;
  mode: ProcessTreeMeasurementMode;
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 10_000,
): Promise<Response> {
  const signal = init.signal
    ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  return fetch(url, { ...init, signal });
}

export function getProcessTreeRamMiB(rootPid: number): ProcessTreeRamResult {
  const script = `
    $root = ${rootPid}
    $ErrorActionPreference = 'Stop'
    try {
      $procs = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, WorkingSetSize
      $ids = New-Object System.Collections.Generic.HashSet[int]
      $queue = New-Object System.Collections.Generic.Queue[int]
      [void]$ids.Add($root)
      $queue.Enqueue($root)
      while ($queue.Count -gt 0) {
        $cur = $queue.Dequeue()
        foreach ($p in $procs) {
          if ($p.ParentProcessId -eq $cur -and -not $ids.Contains([int]$p.ProcessId)) {
            [void]$ids.Add([int]$p.ProcessId)
            $queue.Enqueue([int]$p.ProcessId)
          }
        }
      }
      $sum = 0; $cnt = 0
      foreach ($p in $procs) {
        if ($ids.Contains([int]$p.ProcessId)) {
          $sum += [int64]$p.WorkingSetSize
          $cnt++
        }
      }
      if ($cnt -eq 0) {
        Write-Output "gone|0|0"
      } else {
        Write-Output "tree|$cnt|$([math]::Round($sum / 1MB, 2))"
      }
    } catch {
      $p = Get-Process -Id $root -ErrorAction SilentlyContinue
      if ($null -eq $p) {
        Write-Output "gone|0|0"
      } else {
        Write-Output "root_fallback|1|$([math]::Round($p.WorkingSet64 / 1MB, 2))"
      }
    }
  `;
  let stdoutText = "";
  for (const shell of ["pwsh", "powershell.exe"]) {
    try {
      const res = Bun.spawnSync([shell, "-NoProfile", "-Command", script], { stdout: "pipe", stderr: "pipe" });
      if (res.exitCode === 0) {
        stdoutText = res.stdout.toString().trim();
        if (stdoutText.includes("|")) break;
      }
    } catch {
      // Try next available PowerShell binary
    }
  }
  const parts = stdoutText.split("|");
  if (parts.length !== 3) {
    return { ramMiB: 0, count: 0, mode: "unavailable" };
  }
  const [modeRaw, cntStr, mbStr] = parts;
  const mode: ProcessTreeMeasurementMode =
    modeRaw === "tree" || modeRaw === "root_fallback" || modeRaw === "gone" ? modeRaw : "unavailable";
  const count = Number(cntStr);
  const ramMiB = Number(mbStr);
  if (!Number.isFinite(count) || !Number.isFinite(ramMiB)) {
    return { ramMiB: 0, count: 0, mode: "unavailable" };
  }
  return { count, ramMiB, mode };
}

export function buildCleanEnv(dataDir: string, port: number): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === "GMCP_SUPERVISED" || k === "GMCP_JOB_BARRIER" || k === "GMCP_NO_SUPERVISOR") continue;
    env[k] = v;
  }
  env.GMCP_DATA_DIR = dataDir;
  env.GMCP_PORT = String(port);
  env.GMCP_BIND_HOST = "127.0.0.1";
  env.GMCP_NO_BROWSER = "1";
  return env;
}

export async function readAdminTokenFromDataDir(dataDir: string): Promise<string> {
  const { Database } = await import("bun:sqlite");
  const dbPath = join(dataDir, "gmcp.sqlite");
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.query("SELECT value FROM app_secrets WHERE key = 'admin_token'").get() as { value?: string } | null;
    if (row?.value) return row.value;
  } catch {
    // fallback below
  } finally {
    db.close();
  }
  const cfgPath = join(dataDir, "config.json");
  if (existsSync(cfgPath)) {
    const cfg = JSON.parse(await Bun.file(cfgPath).text()) as { adminToken?: string };
    if (cfg.adminToken) return cfg.adminToken;
  }
  throw new Error(`Could not locate admin token in ${dataDir}`);
}

export function parseCliArg(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  if (idx === -1) return undefined;
  return process.argv[idx + 1];
}
