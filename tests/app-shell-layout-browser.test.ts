import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findDebugBrowserBinary } from "../src/util/cdp-client.ts";

const DIST_HTML_PATH = path.resolve(import.meta.dir, "..", "web", "dist", "index.html");
const BROWSER_BIN = findDebugBrowserBinary("chrome");
const HAS_BROWSER = Boolean(BROWSER_BIN);
const G5_CAPTURE_DIR = process.env.GMCP_CAPTURE_G5_DIR ? path.resolve(process.env.GMCP_CAPTURE_G5_DIR) : null;

const LONG_REPO_ID = "enterprise-monorepo-long-repo-id";
const LONG_REPO_NAME =
  "enterprise-monorepo-with-an-extremely-long-repository-display-name-for-overflow-verification";
const LONG_REPO_PATH =
  "E:\\Workspaces\\Organization\\Division\\Subdivision\\enterprise-monorepo-with-an-extremely-long-path-segment-for-overflow-testing";

const VIEWPORTS = [
  { name: "ultrawide-1920x1080", width: 1920, height: 1080 },
  { name: "desktop-1440x900", width: 1440, height: 900 },
  { name: "laptop-1280x720", width: 1280, height: 720 },
  { name: "narrow-1024x600", width: 1024, height: 600 },
] as const;

const ROUTES: ReadonlyArray<{ slug: string; path: string; variant: "fluid" | "form" | "full" }> = [
  { slug: "overview", path: "/admin", variant: "fluid" },
  { slug: "repos", path: "/admin/repos", variant: "fluid" },
  { slug: "workspace", path: `/admin/repos/${encodeURIComponent(LONG_REPO_ID)}`, variant: "full" },
  { slug: "tools", path: "/admin/tools", variant: "fluid" },
  { slug: "activity", path: "/admin/activity", variant: "fluid" },
  { slug: "tunnel", path: "/admin/tunnel", variant: "form" },
  { slug: "clients-auth", path: "/admin/auth", variant: "fluid" },
  { slug: "theme", path: "/admin/theme", variant: "fluid" },
  { slug: "settings", path: "/admin/settings", variant: "form" },
];

const WORKSPACE_TABS = ["File", "Tools", "Active", "Outputs", "Diffs", "Goals", "Preview", "Memory"] as const;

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
        ...(process.env.GMCP_CHROME_NO_SANDBOX === "1" ? ["--no-sandbox", "--disable-gpu"] : []),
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

  async dispatchKey(key: string, code: string, windowsVirtualKeyCode: number): Promise<void> {
    await this.send(
      "Input.dispatchKeyEvent",
      { type: "rawKeyDown", key, code, windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode },
      this.sessionId,
    );
    await this.send(
      "Input.dispatchKeyEvent",
      { type: "keyUp", key, code, windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode },
      this.sessionId,
    );
  }

  async moveMouse(x: number, y: number): Promise<void> {
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(x), y: Math.round(y) }, this.sessionId);
  }

  async captureScreenshot(filePath: string): Promise<void> {
    const res = await this.send("Page.captureScreenshot", { format: "png", fromSurface: true }, this.sessionId);
    const data = typeof res.data === "string" ? res.data : "";
    if (!data) throw new Error(`Empty screenshot data for ${filePath}`);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, Buffer.from(data, "base64"));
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
  mainScrollHeight: number;
  mainClientHeight: number;
  mainLeft: number;
  mainHeight: number;
  asideWidth: number;
  collapseBottom: number;
  collapseTop: number;
  pageVariant: string | null;
  pageLeft: number;
  pageWidth: number;
  pageHeight: number;
  settingsRowCols: number[];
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
    const pageEl = main ? main.querySelector("[data-page-variant]") : null;
    const collapseBtn = aside ? aside.querySelector("button[title*='sidebar']") : null;
    const collapseRect = collapseBtn ? collapseBtn.getBoundingClientRect() : { top: -1, bottom: -1 };
    const mainRect = main ? main.getBoundingClientRect() : { left: 0, right: window.innerWidth, height: window.innerHeight };
    const pageRect = pageEl ? pageEl.getBoundingClientRect() : { left: 0, width: 0, height: 0 };
    const settingsRowCols = Array.from(document.querySelectorAll("[data-settings-row]")).map((el) => {
      const cols = getComputedStyle(el).gridTemplateColumns.trim();
      if (!cols || cols === "none") return 1;
      return cols.split(/\\s+/).length;
    });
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
      mainScrollHeight: main ? main.scrollHeight : 0,
      mainClientHeight: main ? main.clientHeight : 0,
      mainLeft: Math.round(mainRect.left),
      mainHeight: Math.round(mainRect.height),
      asideWidth: aside ? Math.round(aside.getBoundingClientRect().width) : 0,
      collapseTop: Math.round(collapseRect.top),
      collapseBottom: Math.round(collapseRect.bottom),
      pageVariant: pageEl ? pageEl.getAttribute("data-page-variant") : null,
      pageLeft: Math.round(pageRect.left),
      pageWidth: Math.round(pageRect.width),
      pageHeight: Math.round(pageRect.height),
      settingsRowCols,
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

function assertShellMetrics(
  m: LayoutMetrics,
  label: string,
  expectedVariant?: "fluid" | "form" | "full",
  expectedSidebar: "expanded" | "collapsed" = "expanded",
): void {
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

  if (expectedSidebar === "expanded") {
    expect(m.asideWidth, `${label}: expanded sidebar width (${m.asideWidth}) should be ~240px`).toBeGreaterThanOrEqual(236);
    expect(m.asideWidth, `${label}: expanded sidebar width (${m.asideWidth}) should be ~240px`).toBeLessThanOrEqual(244);
  } else {
    expect(m.asideWidth, `${label}: collapsed sidebar width (${m.asideWidth}) should be ~56px`).toBeGreaterThanOrEqual(52);
    expect(m.asideWidth, `${label}: collapsed sidebar width (${m.asideWidth}) should be ~56px`).toBeLessThanOrEqual(60);
  }

  if (expectedVariant) {
    expect(m.pageVariant, `${label}: expected data-page-variant=${expectedVariant}`).toBe(expectedVariant);
    if (expectedVariant === "fluid") {
      expect(
        m.pageWidth,
        `${label}: fluid pageWidth (${m.pageWidth}) < mainClientWidth - 2 (${m.mainClientWidth - 2})`,
      ).toBeGreaterThanOrEqual(m.mainClientWidth - 2);
    } else if (expectedVariant === "form") {
      expect(
        Math.abs(m.pageLeft - m.mainLeft),
        `${label}: form pageLeft (${m.pageLeft}) not left-aligned with mainLeft (${m.mainLeft})`,
      ).toBeLessThanOrEqual(2);
      expect(
        m.pageWidth,
        `${label}: form pageWidth (${m.pageWidth}) exceeds 1024 + 2`,
      ).toBeLessThanOrEqual(1026);
    } else if (expectedVariant === "full") {
      expect(
        Math.abs(m.pageWidth - m.mainClientWidth),
        `${label}: full pageWidth (${m.pageWidth}) != mainClientWidth (${m.mainClientWidth})`,
      ).toBeLessThanOrEqual(2);
      expect(
        Math.abs(m.pageHeight - m.mainHeight),
        `${label}: full pageHeight (${m.pageHeight}) != mainHeight (${m.mainHeight})`,
      ).toBeLessThanOrEqual(2);
      expect(
        m.mainScrollHeight,
        `${label}: full page should not cause outer main scroll (${m.mainScrollHeight} vs ${m.mainClientHeight})`,
      ).toBeLessThanOrEqual(m.mainClientHeight + 2);
    }
  }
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

  test("G2/G3: all 9 routes, all 8 workspace tabs, and page geometry hold across all 4 viewports", async () => {
    for (const vp of VIEWPORTS) {
      await browser.setViewport(vp.width, vp.height);

      for (const route of ROUTES) {
        await browser.navigate(`${baseUrl}${route.path}`);
        await browser.waitFor(
          `Boolean(document.querySelector("aside") && document.querySelector("main [data-page-variant]"))`,
          6_000,
          `shell on ${route.path}`,
        );
        await Bun.sleep(120);

        const metrics = await measureLayout(browser);
        expect(browser.consoleErrors, `${vp.name} ${route.path}: consoleErrors`).toEqual([]);
        assertShellMetrics(metrics, `${vp.name} ${route.path}`, route.variant, "expanded");

        if (G5_CAPTURE_DIR) {
          await browser.captureScreenshot(path.join(G5_CAPTURE_DIR, `${vp.name}__${route.slug}.png`));
        }

        if (route.path === "/admin/settings") {
          expect(metrics.settingsRowCols.length, `${vp.name} /admin/settings: expected SettingsRow elements`).toBeGreaterThan(0);
          const expectedCols = metrics.pageWidth >= 896 ? 2 : 1;
          for (const cols of metrics.settingsRowCols) {
            expect(
              cols,
              `${vp.name} /admin/settings: SettingsRow cols (${cols}) expected ${expectedCols} for pageWidth=${metrics.pageWidth}`,
            ).toBe(expectedCols);
          }
        }

        if (route.path.startsWith("/admin/repos/")) {
          for (const tabLabel of WORKSPACE_TABS) {
            const clicked = await browser.evalJson<boolean>(`
              const btns = Array.from(document.querySelectorAll("button"));
              const btn = btns.find((b) => (b.textContent || "").trim().startsWith(${JSON.stringify(tabLabel)}));
              if (!btn) return false;
              btn.click();
              return true;
            `);
            expect(clicked, `${vp.name} ${route.path}: failed to click workspace tab ${tabLabel}`).toBe(true);
            await Bun.sleep(100);
            const tabMetrics = await measureLayout(browser);
            expect(browser.consoleErrors, `${vp.name} ${route.path} [${tabLabel} tab]: consoleErrors`).toEqual([]);
            assertShellMetrics(tabMetrics, `${vp.name} ${route.path} [${tabLabel} tab]`, "full", "expanded");
          }
        }
      }
    }
  }, 60_000);

  test("G3/G4: collapsed sidebar persists across reload, supports keyboard Tab, aria-label, hover/focus Radix tooltips, and Escape", async () => {
    await browser.setViewport(1280, 720);
    await browser.navigate(`${baseUrl}/admin/settings`);
    await browser.waitFor(`Boolean(document.querySelector("aside button[title*='sidebar']"))`, 6_000, "settings shell");

    // Fresh profile defaults to expanded
    const initialStorage = await browser.evalJson<string | null>(`return window.localStorage.getItem("gmcp.ui.sidebarCollapsed.v1");`);
    expect(initialStorage).toBeNull();
    const initialMetrics = await measureLayout(browser);
    assertShellMetrics(initialMetrics, "fresh /admin/settings [expanded]", "form", "expanded");

    // Collapse sidebar and verify localStorage + geometry
    await browser.evalJson(`document.querySelector("aside button[title='Collapse sidebar']")?.click();`);
    await Bun.sleep(220);
    const storedAfterCollapse = await browser.evalJson<string | null>(`return window.localStorage.getItem("gmcp.ui.sidebarCollapsed.v1");`);
    expect(storedAfterCollapse).toBe("true");
    const collapsedMetrics = await measureLayout(browser);
    assertShellMetrics(collapsedMetrics, "1280x720 /admin/settings [collapsed]", "form", "collapsed");

    // Full-page reload preserves collapsed state
    await browser.navigate(`${baseUrl}/admin/settings`);
    await browser.waitFor(`Boolean(document.querySelector("aside button[title='Expand sidebar']"))`, 6_000, "reloaded collapsed shell");
    await Bun.sleep(150);
    const reloadedMetrics = await measureLayout(browser);
    assertShellMetrics(reloadedMetrics, "reloaded /admin/settings [collapsed]", "form", "collapsed");

    // Verify every collapsed nav link (8 main + 13 workspace shortcuts) has exact aria-label and active link has aria-current="page"
    const navMeta = await browser.evalJson<{
      count: number;
      workspaceCount: number;
      missingAriaLabel: number;
      activeCurrentLabels: string[];
      labels: string[];
      workspaceLabels: string[];
    }>(`
      const links = Array.from(document.querySelectorAll("aside nav a"));
      const workspaceLinks = links.filter((a) => (a.getAttribute("href") || "").startsWith("/admin/repos/"));
      return {
        count: links.length,
        workspaceCount: workspaceLinks.length,
        missingAriaLabel: links.filter((a) => !a.getAttribute("aria-label")).length,
        activeCurrentLabels: links.filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.getAttribute("aria-label") || ""),
        labels: links.map((a) => a.getAttribute("aria-label") || ""),
        workspaceLabels: workspaceLinks.map((a) => a.getAttribute("aria-label") || ""),
      };
    `);
    expect(navMeta.workspaceCount).toBe(13);
    expect(navMeta.count).toBe(21);
    expect(navMeta.missingAriaLabel).toBe(0);
    expect(navMeta.activeCurrentLabels).toEqual(["Settings"]);
    expect(navMeta.workspaceLabels).toContain(LONG_REPO_NAME);

    // Hover a collapsed main nav link -> opens Radix tooltip -> Escape dismisses it
    const firstLinkRect = await browser.evalJson<{ x: number; y: number; label: string }>(`
      const a = document.querySelector("aside nav a");
      const r = a.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, label: a.getAttribute("aria-label") || "" };
    `);
    await browser.moveMouse(firstLinkRect.x, firstLinkRect.y);
    await browser.waitFor(
      `Boolean(document.querySelector("[role='tooltip']"))`,
      3_000,
      "hover Radix tooltip on collapsed nav link",
    );
    const hoverTooltipText = await browser.evalJson<string>(
      `return (document.querySelector("[role='tooltip']")?.textContent || "").trim();`,
    );
    expect(hoverTooltipText).toContain(firstLinkRect.label);

    await browser.dispatchKey("Escape", "Escape", 27);
    await browser.waitFor(`!document.querySelector("[role='tooltip']")`, 3_000, "Escape dismisses hover tooltip");

    // Hover a collapsed workspace shortcut -> opens Radix tooltip with repo name -> Escape dismisses it
    const workspaceLinkRect = await browser.evalJson<{ x: number; y: number; label: string }>(`
      const a = document.querySelector("aside nav a[href^='/admin/repos/']");
      a.scrollIntoView({ block: "center" });
      const r = a.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, label: a.getAttribute("aria-label") || "" };
    `);
    await browser.moveMouse(workspaceLinkRect.x, workspaceLinkRect.y);
    await browser.waitFor(
      `Boolean(document.querySelector("[role='tooltip']"))`,
      3_000,
      "hover Radix tooltip on collapsed workspace shortcut",
    );
    const wsTooltipText = await browser.evalJson<string>(
      `return (document.querySelector("[role='tooltip']")?.textContent || "").trim();`,
    );
    expect(wsTooltipText).toContain(workspaceLinkRect.label);

    if (G5_CAPTURE_DIR) {
      await browser.captureScreenshot(path.join(G5_CAPTURE_DIR, "laptop-1280x720__collapsed-workspace-tooltip.png"));
    }

    await browser.dispatchKey("Escape", "Escape", 27);
    await browser.waitFor(`!document.querySelector("[role='tooltip']")`, 3_000, "Escape dismisses workspace hover tooltip");

    // Move mouse away before testing keyboard Tab + focus tooltip
    await browser.moveMouse(600, 400);
    await Bun.sleep(100);

    // Keyboard Tab reaches every collapsed nav link (main + workspace) and keyboard focus opens tooltip
    await browser.evalJson(`document.body.focus();`);
    const focusedNavLabels = new Set<string>();
    let sawFocusTooltip = false;
    let sawWorkspaceFocusTooltip = false;
    for (let step = 0; step < navMeta.count + 16; step++) {
      await browser.dispatchKey("Tab", "Tab", 9);
      await Bun.sleep(30);
      const activeInfo = await browser.evalJson<{ inAsideNav: boolean; isWorkspace: boolean; label: string }>(`
        const el = document.activeElement;
        const inAsideNav = Boolean(el && el.matches("aside nav a"));
        const isWorkspace = Boolean(inAsideNav && (el.getAttribute("href") || "").startsWith("/admin/repos/"));
        return { inAsideNav, isWorkspace, label: inAsideNav ? (el.getAttribute("aria-label") || "") : "" };
      `);
      if (activeInfo.inAsideNav && activeInfo.label) {
        focusedNavLabels.add(activeInfo.label);
        if (!sawFocusTooltip || (activeInfo.isWorkspace && !sawWorkspaceFocusTooltip)) {
          await browser.waitFor(
            `Boolean(document.querySelector("[role='tooltip']"))`,
            3_000,
            `keyboard focus tooltip on ${activeInfo.label}`,
          );
          const focusTip = await browser.evalJson<string>(
            `return (document.querySelector("[role='tooltip']")?.textContent || "").trim();`,
          );
          expect(focusTip).toContain(activeInfo.label);
          await browser.dispatchKey("Escape", "Escape", 27);
          await browser.waitFor(`!document.querySelector("[role='tooltip']")`, 3_000, "Escape dismisses focus tooltip");
          if (activeInfo.isWorkspace) sawWorkspaceFocusTooltip = true;
          else sawFocusTooltip = true;
        }
      }
      if (focusedNavLabels.size === navMeta.count) break;
    }
    expect(focusedNavLabels.size, `Keyboard Tab reached ${focusedNavLabels.size}/${navMeta.count} collapsed nav links`).toBe(navMeta.count);
    expect(sawFocusTooltip).toBe(true);
    expect(sawWorkspaceFocusTooltip).toBe(true);

    // Clicking a collapsed workspace shortcut navigates directly and marks it aria-current="page"
    await browser.evalJson(`document.querySelector("aside nav a[href^='/admin/repos/']")?.click();`);
    await browser.waitFor(
      `window.location.pathname.startsWith("/admin/repos/") && Boolean(document.querySelector("aside nav a[href^='/admin/repos/'][aria-current='page']"))`,
      6_000,
      "collapsed workspace shortcut navigation",
    );
    const activeWorkspaceLabel = await browser.evalJson<string>(
      `return document.querySelector("aside nav a[href^='/admin/repos/'][aria-current='page']")?.getAttribute("aria-label") || "";`,
    );
    expect(activeWorkspaceLabel).toBe(LONG_REPO_NAME);

    // Return to /admin/settings for the 4-viewport collapsed/expanded sweep
    await browser.navigate(`${baseUrl}/admin/settings`);
    await browser.waitFor(`Boolean(document.querySelector("aside button[title='Expand sidebar']"))`, 6_000, "settings shell after workspace check");
    await Bun.sleep(150);

    // Verify collapsed + expanded invariants across all 4 viewports
    for (const vp of VIEWPORTS) {
      await browser.setViewport(vp.width, vp.height);
      await Bun.sleep(100);

      const collapsed = await measureLayout(browser);
      assertShellMetrics(collapsed, `${vp.name} /admin/settings [collapsed]`, "form", "collapsed");

      await browser.evalJson(`document.querySelector("aside button[title='Expand sidebar']")?.click();`);
      await Bun.sleep(220);
      const expanded = await measureLayout(browser);
      assertShellMetrics(expanded, `${vp.name} /admin/settings [expanded]`, "form", "expanded");

      // Re-collapse for next viewport iteration except after last
      if (vp !== VIEWPORTS[VIEWPORTS.length - 1]) {
        await browser.evalJson(`document.querySelector("aside button[title='Collapse sidebar']")?.click();`);
        await Bun.sleep(220);
      }
    }

    const storedAfterExpand = await browser.evalJson<string | null>(`return window.localStorage.getItem("gmcp.ui.sidebarCollapsed.v1");`);
    expect(storedAfterExpand).toBe("false");
  }, 45_000);
});
