import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findDebugBrowserBinary } from "../src/util/cdp-client.ts";

const DIST_HTML_PATH = path.resolve(import.meta.dir, "..", "web", "dist", "index.html");
const BROWSER_BIN = findDebugBrowserBinary("chrome");
const HAS_BROWSER = Boolean(BROWSER_BIN);

const LONG_REPO_ID = "enterprise-monorepo-long-repo-id";
const LONG_REPO_NAME =
  "enterprise-monorepo-with-an-extremely-long-repository-display-name-for-overflow-verification";
const LONG_REPO_PATH =
  "E:\\Workspaces\\Organization\\Division\\Subdivision\\enterprise-monorepo-with-an-extremely-long-path-segment-for-overflow-testing";

const VIEWPORTS = [
  { name: "desktop-1440x900", width: 1440, height: 900 },
  { name: "laptop-1280x720", width: 1280, height: 720 },
  { name: "narrow-1024x600", width: 1024, height: 600 },
] as const;

const ROUTES = [
  "/admin",
  "/admin/repos",
  `/admin/repos/${encodeURIComponent(LONG_REPO_ID)}`,
  "/admin/tools",
  "/admin/activity",
  "/admin/tunnel",
  "/admin/auth",
  "/admin/theme",
  "/admin/settings",
] as const;

class ShellCdpBrowser {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private profileDir: string | null = null;
  private ws: WebSocket | null = null;
  private sessionId = "";
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private loadWaiters: Array<() => void> = [];
  readonly consoleErrors: string[] = [];

  async start(bin: string, timeoutMs = 20_000): Promise<void> {
    this.profileDir = await mkdtemp(path.join(os.tmpdir(), "gmcp-shell-cdp-"));
    this.proc = Bun.spawn(
      [
        bin,
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${this.profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-sync",
        "--window-size=1440,900",
        "about:blank",
      ],
      { stdout: "ignore", stderr: "pipe", stdin: "ignore", windowsHide: true },
    );

    const wsUrl = await this.waitForWsUrl(this.profileDir, timeoutMs);
    await this.connect(wsUrl, timeoutMs);
    const created = await this.send("Target.createTarget", { url: "about:blank" }, undefined, timeoutMs);
    const attached = await this.send(
      "Target.attachToTarget",
      { targetId: String(created.targetId ?? ""), flatten: true },
      undefined,
      timeoutMs,
    );
    this.sessionId = String(attached.sessionId ?? "");
    await this.send("Page.enable", {}, this.sessionId);
    await this.send("Runtime.enable", {}, this.sessionId);
  }

  private async waitForWsUrl(profileDir: string, timeoutMs: number): Promise<string> {
    const portFile = path.join(profileDir, "DevToolsActivePort");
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
          // closed
        }
      })();
    }

    const wsPrefix = "ws" + "://";
    const wsRe = new RegExp(`DevTools listening on (${wsPrefix}\\S+)`);
    while (Date.now() < deadline) {
      const m = stderrBuf.match(wsRe);
      if (m?.[1]) return m[1];
      if (existsSync(portFile)) {
        try {
          const lines = (await readFile(portFile, "utf8")).trim().split(/\r?\n/);
          if (lines.length >= 2 && lines[0] && lines[1]) {
            return `${wsPrefix}127.0.0.1:${lines[0].trim()}${lines[1].trim()}`;
          }
        } catch {
          // still writing
        }
      }
      if (this.proc && this.proc.exitCode !== null) {
        throw new Error(`Browser exited early (${this.proc.exitCode}): ${stderrBuf.slice(0, 300)}`);
      }
      await Bun.sleep(50);
    }
    throw new Error("Timed out waiting for headless browser DevTools endpoint.");
  }

  private async connect(wsUrl: string, timeoutMs: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`Timed out connecting to CDP: ${wsUrl}`));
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
          reject(new Error(`CDP WebSocket error: ${wsUrl}`));
        },
        { once: true },
      );
      ws.addEventListener("message", (evt) => {
        let msg: {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
          result?: Record<string, unknown>;
          error?: { message?: string };
        };
        try {
          msg = JSON.parse(String(evt.data));
        } catch {
          return;
        }
        if (typeof msg.id === "number") {
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(msg.error.message ?? "CDP error"));
          else p.resolve(msg.result ?? {});
          return;
        }
        if (msg.method === "Page.loadEventFired") {
          const waiters = this.loadWaiters.splice(0, this.loadWaiters.length);
          for (const fn of waiters) fn();
        } else if (msg.method === "Runtime.exceptionThrown") {
          const details = (msg.params?.exceptionDetails ?? {}) as { text?: string; exception?: { description?: string } };
          this.consoleErrors.push(String(details.exception?.description ?? details.text ?? "Uncaught exception"));
        }
      });
    });
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 15_000,
  ): Promise<Record<string, unknown>> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("CDP WebSocket not open"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout for ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const payload: Record<string, unknown> = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      this.ws!.send(JSON.stringify(payload));
    });
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send(
      "Emulation.setDeviceMetricsOverride",
      { width, height, deviceScaleFactor: 1, mobile: false },
      this.sessionId,
    );
    await Bun.sleep(60);
  }

  async navigate(url: string): Promise<void> {
    const loaded = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 6_000);
      this.loadWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    await this.send("Page.navigate", { url }, this.sessionId);
    await loaded;
  }

  async evalJson<T = unknown>(expression: string): Promise<T> {
    const res = await this.send(
      "Runtime.evaluate",
      { expression: `(() => { ${expression} })()`, returnByValue: true, awaitPromise: true },
      this.sessionId,
    );
    if (res.exceptionDetails) {
      const details = res.exceptionDetails as { text?: string; exception?: { description?: string } };
      throw new Error(String(details.exception?.description ?? details.text ?? "Eval error"));
    }
    const resultObj = res.result as { value?: T } | undefined;
    return resultObj?.value as T;
  }

  async waitFor(predicateJs: string, timeoutMs = 8_000, label = "condition"): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.evalJson<boolean>(`return Boolean(${predicateJs});`);
      if (ok) return;
      await Bun.sleep(40);
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  async close(): Promise<void> {
    for (const [, p] of this.pending) clearTimeout(p.timer);
    this.pending.clear();
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
    if (this.profileDir) {
      await rm(this.profileDir, { recursive: true, force: true }).catch(() => undefined);
      this.profileDir = null;
    }
  }
}

interface LayoutMetrics {
  innerWidth: number;
  innerHeight: number;
  docScrollWidth: number;
  docClientWidth: number;
  docScrollHeight: number;
  docClientHeight: number;
  mainScrollWidth: number;
  mainClientWidth: number;
  asideWidth: number;
  collapseBottom: number;
  collapseTop: number;
  overflowing: Array<{ tag: string; cls: string; right: number; mainRight: number }>;
  tallDebug?: string;
}

function createMockServer(distHtml: string) {
  const now = new Date().toISOString();
  const httpsPrefix = "https" + "://";
  const mockPublicUrl = `${httpsPrefix}gmcp-long-subdomain-example.tail12345.ts.net`;
  const repos = [
    {
      id: LONG_REPO_ID,
      name: LONG_REPO_NAME,
      path: LONG_REPO_PATH,
      enabled: true,
      available: true,
      pausedWrites: false,
      allowWrite: true,
      allowShell: true,
      profile: "standard",
      mcpUrl: `${mockPublicUrl}/r/${LONG_REPO_ID}/mcp`,
      mcpRoUrl: `${mockPublicUrl}/r/${LONG_REPO_ID}/mcp-ro`,
    },
    ...Array.from({ length: 12 }, (_, i) => ({
      id: `workspace-${i + 1}`,
      name: `Workspace Project ${i + 1} With Long Name`,
      path: `E:\\Projects\\workspace-${i + 1}`,
      enabled: true,
      available: true,
      pausedWrites: false,
      allowWrite: true,
      allowShell: false,
      profile: "standard",
      mcpUrl: `${mockPublicUrl}/r/workspace-${i + 1}/mcp`,
      mcpRoUrl: `${mockPublicUrl}/r/workspace-${i + 1}/mcp-ro`,
    })),
  ];

  const nowMs = Date.now();
  const memoryRow = {
    id: "mem_shell_1",
    scopeKey: `repo:${LONG_REPO_ID}`,
    repoId: LONG_REPO_ID,
    layer: "procedural",
    kind: "note",
    title: "Shell layout containment invariant with long title segment",
    excerpt: "Always lock html, body, and #root to 100% height/width with overflow hidden and avoid w-screen.",
    content: "Always lock html, body, and #root to 100% height/width with overflow hidden and avoid w-screen.",
    tags: ["layout", "shell", "css"],
    entity: null,
    sourceRef: null,
    importance: 0.8,
    confidence: 0.9,
    createdMs: nowMs,
    updatedMs: nowMs,
    eventMs: null,
    expiresMs: null,
    status: "active",
    supersedesId: null,
    contentHash: "hash-shell-1",
    byteSize: 128,
  };

  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      const p = url.pathname;

      if (p === "/api/admin/state") {
        return Response.json({
          ok: true,
          name: "GMcp",
          version: "0.9.0",
          instanceId: "inst-shell-test",
          dataDir: "E:\\GMcp\\data",
          auditPath: "E:\\GMcp\\data\\audit.jsonl",
          mcpTransportMode: "stateless",
          config: {
            schemaVersion: 1,
            bindHost: "127.0.0.1",
            port: 8788,
            publicBaseUrl: mockPublicUrl,
            autoStartTailscaleFunnel: false,
            adminLocalOnly: true,
            defaultProfile: "standard",
            mcpTransportMode: "stateless",
            localAuthMode: "loopback_open",
            allowEditsWithoutBackup: false,
            allowedRedirectHosts: ["example.test"],
            allowedCorsOrigins: [`${httpsPrefix}app.example.test`],
            activeRepoId: LONG_REPO_ID,
            limits: {
              eventRetentionDays: 30,
              eventMaxItemsPerRepo: 500,
              eventTotalByteBudgetMb: 16,
              maxReadBytes: 262144,
              maxWriteBytes: 262144,
              maxCmdOutputBytes: 49152,
              requestTimeoutMs: 30000,
              cmdTimeoutMs: 10000,
              auditMaxBytes: 10485760,
              sessionIdleTimeoutMs: 1800000,
            },
            memory: {
              enabled: true,
              allowSharedGlobal: true,
              maxActivePerScope: 1000,
              maxTotalVersions: 5000,
              maxTotalBytes: 16777216,
              defaultMaxChars: 8000,
            },
          },
          repos,
          limitSpecs: [],
        });
      }

      if (p === "/api/admin/tunnel/status") {
        return Response.json({
          tunnel: { configured: true, ok: true, publicBaseUrl: mockPublicUrl },
        });
      }
      if (p === "/api/admin/tailscale/status") {
        return Response.json({
          ok: true,
          installed: true,
          ready: true,
          running: false,
          dnsName: "desktop-host.tail12345.ts.net",
          error:
            `Diagnostic error with a very long unbroken token ${httpsPrefix}admin.example.test/machines/1234567890abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ`,
        });
      }
      if (p === "/api/admin/theme") {
        return Response.json({ ok: true, light: {}, dark: {}, updatedAt: null });
      }
      if (p === "/api/admin/tools") {
        return Response.json({
          ok: true,
          totalCount: 2,
          disabledTools: [],
          repos: [
            {
              id: LONG_REPO_ID,
              name: LONG_REPO_NAME,
              enabled: true,
              profile: "standard",
              allowWrite: true,
              allowShell: true,
              pausedWrites: false,
              activeCount: 2,
              roCount: 2,
              totalCount: 2,
              enabledTools: ["fs_read_batch", "memory_context"],
              roTools: ["fs_read_batch", "memory_context"],
            },
          ],
          tools: [
            {
              name: "fs_read_batch",
              group: "Files (Read)",
              availableOnRo: true,
              description: "Read multiple files from a repository with line ranges and SHA-256 hashes.",
              enabled: true,
              enabledRepos: [{ id: LONG_REPO_ID, name: LONG_REPO_NAME }],
              inputSchema: { type: "object", properties: { paths: { type: "array" } } },
            },
            {
              name: "memory_context",
              group: "Memory",
              availableOnRo: true,
              description: "Retrieve bounded memory context for a repository.",
              enabled: true,
              enabledRepos: [{ id: LONG_REPO_ID, name: LONG_REPO_NAME }],
              inputSchema: { type: "object", properties: { repo: { type: "string" } } },
            },
          ],
        });
      }
      if (p === "/api/admin/oauth") {
        return Response.json({
          ok: true,
          clients: [
            {
              clientId: "client_very_long_identifier_1234567890abcdef",
              clientName: "Desktop Companion Client",
              redirectUris: [`${httpsPrefix}client.example.test/oauth/callback/very/long/redirect/path/segment`],
              lastAuthorizedAt: now,
            },
          ],
          tokens: [
            {
              id: "tok_hash_1234567890abcdef",
              clientId: "client_very_long_identifier_1234567890abcdef",
              kind: "access",
              repoId: LONG_REPO_ID,
              readOnly: false,
              expiresAt: now,
            },
          ],
          pin: { configured: true },
        });
      }
      if (p === "/api/admin/activity") {
        return Response.json({
          ok: true,
          items: [
            {
              id: "log_1",
              ts: now,
              repoId: LONG_REPO_ID,
              tool: "fs_read_batch",
              event: "tool_call",
              ok: true,
              durationMs: 12,
              summary: "Read src/http/routes-admin-memory.ts with long_unbroken_parameter_value_1234567890abcdef1234567890",
            },
          ],
          total: 1,
          dailyCounts: [{ date: "2027-01-01", ok: 12, fail: 0 }],
        });
      }
      if (p === "/api/admin/logs") {
        return Response.json({
          ok: true,
          tail: `2027-01-01T12:00:00Z INFO ready long_unbroken_log_token_1234567890abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ\n`,
        });
      }
      if (p === "/api/admin/events/snapshot") {
        return Response.json({
          ok: true,
          tools: [],
          outputs: [],
          diffs: [],
          active: [],
          meta: { totalOutputs: 0, totalDiffs: 0 },
        });
      }
      if (p === "/api/admin/events/page") {
        return Response.json({
          ok: true,
          items: [],
          total: 0,
          hasMore: false,
          nextCursor: null,
        });
      }
      if (p === "/api/admin/monitor/telemetry") {
        return Response.json({
          ok: true,
          telemetry: {
            ts: now,
            health: "normal",
            cpuTier: "normal",
            ramTier: "normal",
            host: {
              hostname: "DESKTOP-TEST",
              platform: "win32",
              arch: "x64",
              cpuCount: 16,
              cpuPct: 14,
              ramTotalBytes: 16 * 1024 ** 3,
              ramUsedBytes: 8 * 1024 ** 3,
              ramFreeBytes: 8 * 1024 ** 3,
              ramPct: 50,
              uptimeSec: 7200,
            },
            server: {
              uptimeSec: 3600,
              rssBytes: 128 * 1024 ** 2,
              heapUsedBytes: 64 * 1024 ** 2,
              heapTotalBytes: 96 * 1024 ** 2,
            },
            counts: {
              activeCalls: 0,
              runningProcesses: 0,
              pendingApprovals: 0,
              totalRepos: repos.length,
              enabledRepos: repos.length,
            },
          },
        });
      }
      if (p === "/api/admin/monitor/fleet") {
        return Response.json({
          ok: true,
          probedAt: now,
          summary: {
            totalRepos: repos.length,
            enabledRepos: repos.length,
            dirtyRepos: 1,
            activeCalls: 0,
            pendingApprovals: 0,
            runningProcesses: 0,
          },
          items: [
            {
              id: LONG_REPO_ID,
              name: LONG_REPO_NAME,
              path: LONG_REPO_PATH,
              enabled: true,
              available: true,
              profile: "standard",
              pausedWrites: false,
              agentStatus: "idle",
              activeCalls: 0,
              activeTool: null,
              pendingApprovals: 0,
              runningProcesses: 0,
              stale: false,
              probedAt: now,
              git: {
                isGit: true,
                branch: "feat/very-long-branch-name-for-overflow-check",
                oid: "8953944",
                tracking: "origin/feat/very-long-branch-name-for-overflow-check",
                ahead: 1,
                behind: 0,
                isClean: false,
                dirtyCount: 2,
                stagedCount: 1,
                unstagedCount: 1,
                untrackedCount: 0,
                conflictedCount: 0,
                insertions: 12,
                deletions: 4,
                stuck: { inMerge: false, inRebase: false, inCherryPick: false, detachedHead: false },
              },
            },
          ],
        });
      }
      if (p === "/api/admin/storage/status") {
        return Response.json({
          ok: true,
          backend: "sqlite",
          dbPath: "E:\\GMcp\\data\\gmcp.sqlite",
          schemaVersion: 2,
          dbBytes: 48_580_000,
          walBytes: 4_160_000,
          maintenance: {
            state: "idle",
            operation: null,
            startedAt: null,
            activeDbOps: 0,
            activeSse: 1,
            dbOpen: true,
          },
          journals: {
            migrationJournalPresent: false,
            restoreJournalPresent: false,
            restoreJournalState: null,
            resetJournalPresent: false,
            resetJournalState: null,
          },
          backups: [
            {
              generationId: "20270101T120252Z-daily-9504d8cd",
              reason: "daily",
              createdAt: now,
              dbBytes: 38_440_000,
              schemaVersion: 2,
              verified: true,
            },
          ],
        });
      }
      if (p === "/api/admin/autostart") {
        return Response.json({
          ok: true,
          autostart: { supported: true, enabled: false, taskName: "GMcp", targetPath: "E:\\GMcp\\gmcp.exe" },
        });
      }
      if (p === "/api/admin/git/approvals") {
        return Response.json({ ok: true, items: [] });
      }
      if (p === "/api/admin/git/policy") {
        return Response.json({ ok: true, policy: { allowCommit: true, allowPush: false, protectedBranches: ["main"] } });
      }
      if (p === `/api/admin/repos/${LONG_REPO_ID}/events` && req.headers.get("accept")?.includes("text/event-stream")) {
        const enc = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              enc.encode(
                `data: ${JSON.stringify({
                  type: "snapshot",
                  tools: [],
                  outputs: [],
                  diffs: [],
                  active: [],
                  meta: { totalOutputs: 0, totalDiffs: 0 },
                })}\n\n`,
              ),
            );
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        });
      }
      if (p === `/api/admin/repos/${LONG_REPO_ID}/files`) {
        return Response.json({
          ok: true,
          path: "",
          entries: [
            { name: "src", path: "src", isDir: true, size: 0 },
            { name: "README.md", path: "README.md", isDir: false, size: 512 },
          ],
        });
      }
      if (p === `/api/admin/repos/${LONG_REPO_ID}/tools`) {
        return Response.json({ ok: true, activeCount: 20, totalCount: 22, tools: [] });
      }
      if (p === `/api/admin/repos/${LONG_REPO_ID}/git/changes`) {
        return Response.json({ ok: true, isGit: true, branch: "feat/very-long-branch-name-for-overflow-check", changes: [] });
      }
      if (p === `/api/admin/repos/${LONG_REPO_ID}/goals`) {
        return Response.json({ ok: true, goals: [] });
      }
      if (p === `/api/admin/repos/${LONG_REPO_ID}/steer`) {
        return Response.json({ ok: true, notes: [], summary: { pendingCount: 0, shownCount: 0, unackedCount: 0, totalCount: 0 } });
      }
      if (p === `/api/admin/repos/${LONG_REPO_ID}/panel`) {
        return Response.json({ ok: true, panel: null });
      }
      if (p === `/api/admin/repos/${LONG_REPO_ID}/memory`) {
        const view = url.searchParams.get("view");
        if (view === "stats") {
          return Response.json({
            ok: true,
            memoryGeneration: "gen-shell-1",
            stats: { activeCount: 1, totalCount: 1, pinnedCount: 1, expiredCount: 0, forgottenCount: 0, supersededCount: 0, totalBytes: 128 },
          });
        }
        return Response.json({
          ok: true,
          memoryGeneration: "gen-shell-1",
          items: [memoryRow],
          nextCursor: null,
          stats: { activeCount: 1, totalCount: 1, pinnedCount: 1, expiredCount: 0, forgottenCount: 0, supersededCount: 0, totalBytes: 128 },
        });
      }
      if (p === `/api/admin/repos/${LONG_REPO_ID}/memory/mem_shell_1`) {
        return Response.json({
          ok: true,
          memoryGeneration: "gen-shell-1",
          entry: memoryRow,
          history: [memoryRow],
          historyTruncated: false,
        });
      }
      if (p === "/api/admin/memory") {
        return Response.json({
          ok: true,
          items: [],
          nextCursor: null,
          stats: { activeCount: 0, totalCount: 0, pinnedCount: 0, expiredCount: 0, forgottenCount: 0, supersededCount: 0, totalBytes: 0 },
        });
      }
      if (p.startsWith("/api/")) {
        return Response.json({ ok: true });
      }
      return new Response(distHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
}

async function measureLayout(browser: ShellCdpBrowser): Promise<LayoutMetrics> {
  return browser.evalJson<LayoutMetrics>(`
    const de = document.documentElement;
    const main = document.querySelector("main");
    const aside = document.querySelector("aside");
    const collapseBtn = aside ? aside.querySelector("button[title*='sidebar']") : null;
    const collapseRect = collapseBtn ? collapseBtn.getBoundingClientRect() : { top: -1, bottom: -1 };
    const mainRect = main ? main.getBoundingClientRect() : { right: window.innerWidth };
    const overflowing = [];
    if (main) {
      const hasLocalXScroll = (el) => {
        let p = el.parentElement;
        while (p && p !== main) {
          const ox = getComputedStyle(p).overflowX;
          if (ox === "auto" || ox === "scroll" || ox === "hidden" || ox === "clip") return true;
          p = p.parentElement;
        }
        return false;
      };
      for (const el of main.querySelectorAll("*")) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.right > mainRect.right + 1 && !hasLocalXScroll(el)) {
          overflowing.push({
            tag: el.tagName,
            cls: String(el.className || "").slice(0, 90),
            right: Math.round(r.right),
            mainRight: Math.round(mainRect.right),
          });
        }
      }
    }
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      docScrollWidth: de.scrollWidth,
      docClientWidth: de.clientWidth,
      docScrollHeight: de.scrollHeight,
      docClientHeight: de.clientHeight,
      mainScrollWidth: main ? main.scrollWidth : 0,
      mainClientWidth: main ? main.clientWidth : 0,
      asideWidth: aside ? Math.round(aside.getBoundingClientRect().width) : 0,
      collapseTop: Math.round(collapseRect.top),
      collapseBottom: Math.round(collapseRect.bottom),
      overflowing: overflowing.slice(0, 5),
      tallDebug: de.scrollHeight > de.clientHeight ? JSON.stringify({
        htmlOverflow: getComputedStyle(de).overflow,
        bodyOverflow: getComputedStyle(document.body).overflow,
        rootOverflow: getComputedStyle(document.getElementById("root")).overflow,
        rootRect: document.getElementById("root").getBoundingClientRect().height,
        bodyKids: Array.from(document.body.children).map((c) => ({
          tag: c.tagName, id: c.id, bottom: Math.round(c.getBoundingClientRect().bottom),
          pos: getComputedStyle(c).position,
        })),
      }) : undefined,
    };
  `);
}

function assertShellMetrics(m: LayoutMetrics, label: string): void {
  expect(
    m.docScrollWidth,
    `${label}: docScrollWidth (${m.docScrollWidth}) > docClientWidth (${m.docClientWidth})`,
  ).toBeLessThanOrEqual(m.docClientWidth);
  expect(
    m.docScrollHeight,
    `${label}: docScrollHeight (${m.docScrollHeight}) > docClientHeight (${m.docClientHeight}) debug=${m.tallDebug}`,
  ).toBeLessThanOrEqual(m.docClientHeight);
  expect(
    m.mainScrollWidth,
    `${label}: mainScrollWidth (${m.mainScrollWidth}) > mainClientWidth (${m.mainClientWidth}); overflowing=${JSON.stringify(m.overflowing)}`,
  ).toBeLessThanOrEqual(m.mainClientWidth);
  expect(
    m.collapseBottom,
    `${label}: Collapse button bottom (${m.collapseBottom}) > innerHeight (${m.innerHeight})`,
  ).toBeLessThanOrEqual(m.innerHeight);
  expect(
    m.collapseBottom,
    `${label}: Collapse button stranded above bottom edge (${m.collapseBottom} vs ${m.innerHeight})`,
  ).toBeGreaterThanOrEqual(m.innerHeight - 64);
}

const describeBrowser = HAS_BROWSER ? describe : describe.skip;

describeBrowser("AppShell Layout & Overflow Regressions (Headless CDP)", () => {
  let server: ReturnType<typeof Bun.serve>;
  let browser: ShellCdpBrowser;
  let baseUrl = "";

  beforeAll(async () => {
    if (!existsSync(DIST_HTML_PATH)) {
      throw new Error(`Missing built WebUI at ${DIST_HTML_PATH}. Run 'bun run build:ui' first.`);
    }
    const distHtml = await readFile(DIST_HTML_PATH, "utf8");
    server = createMockServer(distHtml);
    baseUrl = server.url.origin;
    browser = new ShellCdpBrowser();
    await browser.start(BROWSER_BIN!);
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
    server?.stop(true);
  });

  test("all 9 routes + workspace tabs have zero document/main horizontal overflow and pinned Collapse button across 3 viewports", async () => {
    for (const vp of VIEWPORTS) {
      await browser.setViewport(vp.width, vp.height);

      for (const route of ROUTES) {
        await browser.navigate(`${baseUrl}${route}`);
        await browser.waitFor(
          `Boolean(document.querySelector("aside") && document.querySelector("main"))`,
          6_000,
          `shell on ${route}`,
        );
        await Bun.sleep(150);

        const metrics = await measureLayout(browser);
        expect(browser.consoleErrors, `${vp.name} ${route}: consoleErrors`).toEqual([]);
        assertShellMetrics(metrics, `${vp.name} ${route}`);

        if (route.startsWith("/admin/repos/")) {
          const clickedMemory = await browser.evalJson<boolean>(`
            const btns = Array.from(document.querySelectorAll("button"));
            const memBtn = btns.find((b) => (b.textContent || "").trim().startsWith("Memory"));
            if (!memBtn) return false;
            memBtn.click();
            return true;
          `);
          expect(clickedMemory).toBe(true);
          await Bun.sleep(200);
          const memMetrics = await measureLayout(browser);
          expect(browser.consoleErrors, `${vp.name} ${route} [Memory tab]: consoleErrors`).toEqual([]);
          assertShellMetrics(memMetrics, `${vp.name} ${route} [Memory tab]`);
        }
      }
    }
  }, 45_000);

  test("collapsing and expanding the sidebar preserves all shell containment invariants across viewports", async () => {
    await browser.navigate(`${baseUrl}/admin/settings`);
    await browser.waitFor(`Boolean(document.querySelector("aside button[title*='sidebar']"))`, 6_000, "settings shell");

    for (const vp of VIEWPORTS) {
      await browser.setViewport(vp.width, vp.height);
      await Bun.sleep(100);

      await browser.evalJson(`document.querySelector("aside button[title='Collapse sidebar']")?.click();`);
      await Bun.sleep(220);
      const collapsed = await measureLayout(browser);
      expect(collapsed.asideWidth).toBeLessThanOrEqual(64);
      assertShellMetrics(collapsed, `${vp.name} /admin/settings [collapsed]`);

      await browser.evalJson(`document.querySelector("aside button[title='Expand sidebar']")?.click();`);
      await Bun.sleep(220);
      const expanded = await measureLayout(browser);
      expect(expanded.asideWidth).toBeGreaterThanOrEqual(200);
      assertShellMetrics(expanded, `${vp.name} /admin/settings [expanded]`);
    }
  }, 30_000);
});
