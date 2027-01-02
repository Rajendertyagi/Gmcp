import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";

export type DebugBrowserEngine = "chrome" | "obscura";

export interface DebugConsoleEntry {
  type: string;
  text: string;
  ts: string;
}

export interface DebugNetworkEntry {
  requestId: string;
  url: string;
  method?: string;
  status?: number;
  failed?: boolean;
  errorText?: string;
  ts: string;
}

export interface DebugSnapshotResult {
  url: string;
  title: string;
  text: string;
  links: Array<{ text: string; href: string }>;
  markdown?: string;
  truncated: boolean;
}

const MAX_LOG_ENTRIES = 100;
const IDLE_TIMEOUT_MS = 180_000;
const DEFAULT_CMD_TIMEOUT_MS = 15_000;

export interface CdpSessionLimits {
  maxLogEntries?: number;
  idleTimeoutMs?: number;
  cmdTimeoutMs?: number;
}

export function validateLocalDebugUrl(
  rawUrl: string,
  ownPort?: number,
  options?: { allowExternal?: boolean },
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, error: "URL cannot be empty." };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `Invalid URL: ${trimmed}` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: `Only http:// or https:// URLs are allowed (got ${parsed.protocol}).` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "URLs with embedded credentials are not allowed." };
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  const allowExternal = options?.allowExternal ?? process.env.GMCP_WEB_DEBUG_LOCAL_ONLY !== "1";
  if (!isLoopback && !allowExternal) {
    return { ok: false, error: `Blocked non-localhost host "${host}". Set allowExternal (or unset GMCP_WEB_DEBUG_LOCAL_ONLY) to reach external sites.` };
  }
  const effectivePort = parsed.port ? Number.parseInt(parsed.port, 10) : parsed.protocol === "https:" ? 443 : 80;
  if (ownPort && isLoopback && effectivePort === ownPort) {
    return { ok: false, error: `Blocked GMcp's own port (${ownPort}).` };
  }
  return { ok: true, url: parsed.toString() };
}

export function findDebugBrowserBinary(engine: DebugBrowserEngine = "chrome"): string | null {
  if (engine === "obscura") {
    const envBin = process.env.GMCP_OBSCURA_BIN?.trim();
    if (envBin && existsSync(envBin)) return envBin;
    const found = Bun.which("obscura");
    if (found) return found;
    if (process.platform === "win32") {
      const local = process.env.LOCALAPPDATA ?? "";
      const home = os.homedir();
      const candidates = [
        path.join(home, "scoop", "shims", "obscura.exe"),
        path.join(local, "obscura", "obscura.exe"),
      ];
      for (const c of candidates) {
        if (c && existsSync(c)) return c;
      }
    }
    return null;
  }

  const envBin = process.env.GMCP_CHROME_BIN?.trim();
  if (envBin && existsSync(envBin)) return envBin;

  if (process.platform === "win32") {
    const pf = process.env["ProgramFiles"] ?? "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    const local = process.env.LOCALAPPDATA ?? "";
    const candidates = [
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(local, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(local, "Microsoft", "Edge", "Application", "msedge.exe"),
    ];
    for (const c of candidates) {
      if (c && existsSync(c)) return c;
    }
    return null;
  }

  for (const name of ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"]) {
    const found = Bun.which(name);
    if (found) return found;
  }
  return null;
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function formatRemoteArg(arg: unknown): string {
  if (!arg || typeof arg !== "object") return String(arg ?? "");
  const a = arg as { type?: string; value?: unknown; description?: string };
  if ("value" in a && a.value !== undefined) {
    return typeof a.value === "string" ? a.value : JSON.stringify(a.value);
  }
  if (a.description) return a.description;
  return String(a.type ?? "");
}

function pushRing<T>(arr: T[], item: T, maxEntries: number): void {
  arr.push(item);
  while (arr.length > maxEntries) arr.shift();
}

export class CdpBrowserSession {
  readonly engine: DebugBrowserEngine;
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private profileDir: string | null = null;
  private ws: WebSocket | null = null;
  private sessionId: string | null = null;
  private targetId: string | null = null;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private loadWaiters: Array<() => void> = [];
  private consoleEntries: DebugConsoleEntry[] = [];
  private networkMap = new Map<string, DebugNetworkEntry>();
  private networkOrder: string[] = [];
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private maxLogEntries: number;
  private idleTimeoutMs: number;
  private cmdTimeoutMs: number;

  constructor(engine: DebugBrowserEngine, limits?: CdpSessionLimits) {
    this.engine = engine;
    this.maxLogEntries = Math.max(1, limits?.maxLogEntries ?? MAX_LOG_ENTRIES);
    this.idleTimeoutMs = Math.max(1000, limits?.idleTimeoutMs ?? IDLE_TIMEOUT_MS);
    this.cmdTimeoutMs = Math.max(500, limits?.cmdTimeoutMs ?? DEFAULT_CMD_TIMEOUT_MS);
  }

  updateLimits(limits?: CdpSessionLimits): void {
    if (!limits) return;
    if (limits.maxLogEntries !== undefined) {
      this.maxLogEntries = Math.max(1, limits.maxLogEntries);
      while (this.consoleEntries.length > this.maxLogEntries) this.consoleEntries.shift();
      while (this.networkOrder.length > this.maxLogEntries) {
        const old = this.networkOrder.shift();
        if (old) this.networkMap.delete(old);
      }
    }
    if (limits.idleTimeoutMs !== undefined) {
      this.idleTimeoutMs = Math.max(1000, limits.idleTimeoutMs);
      if (this.idleTimer) this.touchIdle();
    }
    if (limits.cmdTimeoutMs !== undefined) {
      this.cmdTimeoutMs = Math.max(500, limits.cmdTimeoutMs);
    }
  }

  private touchIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      void this.close();
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private recordNetwork(entry: DebugNetworkEntry): void {
    if (!this.networkMap.has(entry.requestId)) {
      this.networkOrder.push(entry.requestId);
      while (this.networkOrder.length > this.maxLogEntries) {
        const old = this.networkOrder.shift();
        if (old) this.networkMap.delete(old);
      }
    }
    const prev = this.networkMap.get(entry.requestId);
    this.networkMap.set(entry.requestId, prev ? { ...prev, ...entry } : entry);
  }

  async start(timeoutMs = 15_000): Promise<void> {
    const bin = findDebugBrowserBinary(this.engine);
    if (!bin) {
      throw new Error(
        this.engine === "obscura"
          ? "Obscura binary not found. Install via Scoop or set GMCP_OBSCURA_BIN."
          : "No Edge/Chrome binary found. Install Chrome or Edge, or set GMCP_CHROME_BIN.",
      );
    }

    let wsUrl: string;
    if (this.engine === "obscura") {
      const port = await getFreePort();
      this.proc = Bun.spawn([bin, "serve", "--port", String(port), "--allow-private-network"], {
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
        windowsHide: true,
      });
      wsUrl = `ws://127.0.0.1:${port}/devtools/browser`;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          const probe = await fetch(`http://127.0.0.1:${port}/json/version`, {
            signal: AbortSignal.timeout(500),
          });
          if (probe.ok) break;
        } catch {
          // retry until ready
        }
        await Bun.sleep(100);
      }
    } else {
      this.profileDir = await mkdtemp(path.join(os.tmpdir(), "gmcp-cdp-"));
      const args = [
        bin,
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${this.profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-sync",
        "--window-size=1280,800",
        "about:blank",
      ];
      this.proc = Bun.spawn(args, {
        stdout: "ignore",
        stderr: "pipe",
        stdin: "ignore",
        windowsHide: true,
      });
      wsUrl = await this.waitForBrowserWsUrl(this.profileDir, timeoutMs);
    }

    await this.connectWs(wsUrl, timeoutMs);
    const created = await this.send("Target.createTarget", { url: "about:blank" }, undefined, timeoutMs);
    this.targetId = String(created.targetId ?? "");
    const attached = await this.send(
      "Target.attachToTarget",
      { targetId: this.targetId, flatten: true },
      undefined,
      timeoutMs,
    );
    this.sessionId = String(attached.sessionId ?? "");

    await this.send("Page.enable", {}, this.sessionId);
    await this.send("Runtime.enable", {}, this.sessionId);
    await this.send("Network.enable", {}, this.sessionId);
    this.touchIdle();
  }

  private async waitForBrowserWsUrl(profileDir: string, timeoutMs: number): Promise<string> {
    const activePortFile = path.join(profileDir, "DevToolsActivePort");
    const deadline = Date.now() + timeoutMs;

    let stderrBuf = "";
    const stderr = this.proc?.stderr;
    if (stderr && typeof stderr !== "number") {
      void (async () => {
        const reader = stderr.getReader();
        const dec = new TextDecoder();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            stderrBuf += dec.decode(value, { stream: true });
          }
        } catch {
          // ignore stream close
        }
      })();
    }

    while (Date.now() < deadline) {
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m?.[1]) return m[1];
      if (existsSync(activePortFile)) {
        try {
          const text = (await readFile(activePortFile, "utf8")).trim();
          const lines = text.split(/\r?\n/);
          if (lines.length >= 2 && lines[0] && lines[1]) {
            return `ws://127.0.0.1:${lines[0].trim()}${lines[1].trim()}`;
          }
        } catch {
          // file still writing
        }
      }
      if (this.proc && this.proc.exitCode !== null) {
        throw new Error(`Browser exited early (code ${this.proc.exitCode}): ${stderrBuf.slice(0, 300)}`);
      }
      await Bun.sleep(60);
    }
    throw new Error("Timed out waiting for browser DevTools endpoint.");
  }

  private async connectWs(wsUrl: string, timeoutMs: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`Timed out connecting to CDP WebSocket: ${wsUrl}`));
      }, timeoutMs);

      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          this.ws = ws;
          resolve();
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error(`Failed to connect to CDP WebSocket: ${wsUrl}`));
        },
        { once: true },
      );
      ws.addEventListener("message", (evt) => {
        this.handleMessage(String(evt.data));
      });
      ws.addEventListener("close", () => {
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error("CDP WebSocket closed."));
        }
        this.pending.clear();
      });
    });
  }

  private handleMessage(raw: string): void {
    let msg: {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      result?: Record<string, unknown>;
      error?: { message?: string };
    };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (typeof msg.id === "number") {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
      else entry.resolve(msg.result ?? {});
      return;
    }

    const params = msg.params ?? {};
    if (msg.method === "Page.loadEventFired") {
      const waiters = this.loadWaiters.splice(0, this.loadWaiters.length);
      for (const fn of waiters) fn();
    } else if (msg.method === "Runtime.consoleAPICalled") {
      const args = Array.isArray(params.args) ? params.args : [];
      pushRing(
        this.consoleEntries,
        {
          type: String(params.type ?? "log"),
          text: args.map(formatRemoteArg).join(" ").slice(0, 1000),
          ts: new Date().toISOString(),
        },
        this.maxLogEntries,
      );
    } else if (msg.method === "Runtime.exceptionThrown") {
      const details = (params.exceptionDetails ?? {}) as {
        text?: string;
        exception?: { description?: string };
      };
      pushRing(
        this.consoleEntries,
        {
          type: "exception",
          text: String(details.exception?.description ?? details.text ?? "Uncaught exception").slice(0, 1000),
          ts: new Date().toISOString(),
        },
        this.maxLogEntries,
      );
    } else if (msg.method === "Network.requestWillBeSent") {
      const req = (params.request ?? {}) as { url?: string; method?: string };
      const id = String(params.requestId ?? "");
      if (id && req.url) {
        this.recordNetwork({
          requestId: id,
          url: req.url,
          method: req.method ?? "GET",
          ts: new Date().toISOString(),
        });
      }
    } else if (msg.method === "Network.responseReceived") {
      const resp = (params.response ?? {}) as { url?: string; status?: number };
      const id = String(params.requestId ?? "");
      if (id && resp.url) {
        this.recordNetwork({
          requestId: id,
          url: resp.url,
          ...(typeof resp.status === "number" ? { status: resp.status } : {}),
          ts: new Date().toISOString(),
        });
      }
    } else if (msg.method === "Network.loadingFailed") {
      const id = String(params.requestId ?? "");
      if (id) {
        const prev = this.networkMap.get(id);
        this.recordNetwork({
          requestId: id,
          url: prev?.url ?? "",
          failed: true,
          errorText: String(params.errorText ?? "Network request failed"),
          ts: new Date().toISOString(),
        });
      }
    }
  }

  private async send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    const effectiveTimeout = timeoutMs ?? this.cmdTimeoutMs;
    this.touchIdle();
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("CDP WebSocket is not open.");
    }
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;

    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, effectiveTimeout);
      this.pending.set(id, { resolve, reject, timer });
      this.ws!.send(JSON.stringify(payload));
    });
  }

  private async evalValue<T>(expression: string, timeoutMs?: number): Promise<T> {
    if (!this.sessionId) throw new Error("No active CDP page session.");
    const res = await this.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      this.sessionId,
      timeoutMs ?? this.cmdTimeoutMs,
    );
    const exception = res.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
    if (exception) {
      throw new Error(exception.exception?.description ?? exception.text ?? "Page evaluation failed.");
    }
    const result = (res.result ?? {}) as { value?: T };
    return result.value as T;
  }

  async navigate(url: string, ownPort?: number, waitMs = 10_000): Promise<{ url: string; title: string }> {
    const check = validateLocalDebugUrl(url, ownPort);
    if (!check.ok) throw new Error(check.error);
    if (!this.sessionId) throw new Error("No active CDP page session.");

    const loadPromise = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, waitMs);
      this.loadWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });

    await this.send("Page.navigate", { url: check.url }, this.sessionId, waitMs);
    await loadPromise;

    const loc = await this.evalValue<{ url: string; title: string }>(
      `({ url: String(location.href || ""), title: String(document.title || "") })`,
    );
    if (loc.url && loc.url !== "about:blank") {
      const afterCheck = validateLocalDebugUrl(loc.url, ownPort);
      if (!afterCheck.ok) {
        await this.send("Page.navigate", { url: "about:blank" }, this.sessionId);
        throw new Error(`Navigation redirected to a blocked URL and was aborted: ${afterCheck.error}`);
      }
    }
    return loc;
  }

  async snapshot(maxChars = 8000): Promise<DebugSnapshotResult> {
    const cap = Math.min(Math.max(500, maxChars), 40_000);
    const raw = await this.evalValue<{
      url: string;
      title: string;
      text: string;
      links: Array<{ text: string; href: string }>;
    }>(`(() => {
      const text = (document.body && document.body.innerText ? document.body.innerText : "").trim();
      const links = Array.from(document.querySelectorAll("a[href]")).slice(0, 50).map(a => ({
        text: (a.textContent || "").trim().slice(0, 120),
        href: String(a.getAttribute("href") || "").slice(0, 300),
      }));
      return { url: String(location.href || ""), title: String(document.title || ""), text, links };
    })()`);

    let markdown: string | undefined;
    if (this.engine === "obscura" && this.sessionId) {
      try {
        const md = await this.send("LP.getMarkdown", {}, this.sessionId, 5_000);
        if (typeof md.markdown === "string") {
          markdown = md.markdown.slice(0, cap);
        }
      } catch {
        // Optional Obscura extension
      }
    }

    const truncated = raw.text.length > cap;
    return {
      url: raw.url,
      title: raw.title,
      text: truncated ? `${raw.text.slice(0, cap)}\n...[truncated]` : raw.text,
      links: raw.links,
      ...(markdown ? { markdown } : {}),
      truncated,
    };
  }

  getConsole(clear = false): DebugConsoleEntry[] {
    const out = [...this.consoleEntries];
    if (clear) this.consoleEntries = [];
    return out;
  }

  getNetwork(onlyErrors = false, clear = false): DebugNetworkEntry[] {
    const out: DebugNetworkEntry[] = [];
    for (const id of this.networkOrder) {
      const entry = this.networkMap.get(id);
      if (!entry) continue;
      if (onlyErrors && !entry.failed && (entry.status ?? 0) < 400) continue;
      out.push(entry);
    }
    if (clear) {
      this.networkMap.clear();
      this.networkOrder = [];
    }
    return out;
  }

  async click(selector: string): Promise<{ ok: boolean; error?: string }> {
    const sel = JSON.stringify(selector);
    return await this.evalValue<{ ok: boolean; error?: string }>(`(() => {
      const el = document.querySelector(${sel});
      if (!el) return { ok: false, error: "Element not found: " + ${sel} };
      if (typeof el.click === "function") el.click();
      return { ok: true };
    })()`);
  }

  async fill(selector: string, value: string): Promise<{ ok: boolean; error?: string }> {
    const sel = JSON.stringify(selector);
    const val = JSON.stringify(value);
    return await this.evalValue<{ ok: boolean; error?: string }>(`(() => {
      const el = document.querySelector(${sel});
      if (!el) return { ok: false, error: "Element not found: " + ${sel} };
      el.value = ${val};
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true };
    })()`);
  }

  async screenshot(): Promise<Uint8Array> {
    if (!this.sessionId) throw new Error("No active CDP page session.");
    const res = await this.send("Page.captureScreenshot", { format: "png" }, this.sessionId, 20_000);
    const data = res.data;
    if (typeof data !== "string" || !data) {
      throw new Error("Page.captureScreenshot returned empty image data.");
    }
    return new Uint8Array(Buffer.from(data, "base64"));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
    if (this.profileDir) {
      const dir = this.profileDir;
      this.profileDir = null;
      await Promise.race([
        rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }).catch(() => {}),
        Bun.sleep(1_000),
      ]);
    }
    if (activeSession === this) {
      activeSession = null;
    }
  }
}

let activeSession: CdpBrowserSession | null = null;

export async function getOrCreateWebDebugSession(
  engine: DebugBrowserEngine = "chrome",
  limits?: CdpSessionLimits,
): Promise<CdpBrowserSession> {
  if (activeSession && activeSession.engine === engine) {
    activeSession.updateLimits(limits);
    return activeSession;
  }
  if (activeSession) {
    await activeSession.close();
  }
  const next = new CdpBrowserSession(engine, limits);
  await next.start(limits?.cmdTimeoutMs);
  activeSession = next;
  return next;
}

export async function closeWebDebugSession(): Promise<void> {
  if (activeSession) {
    await activeSession.close();
  }
}
