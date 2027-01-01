import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findDebugBrowserBinary } from "../src/util/cdp-client.ts";

const DIST_HTML_PATH = path.resolve(import.meta.dir, "..", "web", "dist", "index.html");
const BROWSER_BIN = findDebugBrowserBinary("chrome");
const HAS_BROWSER = Boolean(BROWSER_BIN);

// Minimal deterministic CDP wrapper reusing GMcp's built-in Edge/Chrome discovery (zero extra dependencies).
class TestCdpBrowser {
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
    this.profileDir = await mkdtemp(path.join(os.tmpdir(), "gmcp-webui-cdp-"));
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
        "--window-size=1400,900",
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

    while (Date.now() < deadline) {
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m?.[1]) return m[1];
      if (existsSync(portFile)) {
        try {
          const lines = (await readFile(portFile, "utf8")).trim().split(/\r?\n/);
          if (lines.length >= 2 && lines[0] && lines[1]) {
            return `ws://127.0.0.1:${lines[0].trim()}${lines[1].trim()}`;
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

  private async send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 15_000,
  ): Promise<Record<string, unknown>> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error("CDP socket closed");
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws!.send(JSON.stringify(payload));
    });
  }

  async navigate(url: string): Promise<void> {
    const loadPromise = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 10_000);
      this.loadWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    await this.send("Page.navigate", { url }, this.sessionId);
    await loadPromise;
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      this.sessionId,
    );
    const ex = res.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
    if (ex) throw new Error(ex.exception?.description ?? ex.text ?? "eval error");
    return (res.result as { value?: T } | undefined)?.value as T;
  }

  async waitFor<T>(fn: () => Promise<T | false | null | undefined>, label: string, timeoutMs = 6_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await fn();
      if (val) return val;
      await Bun.sleep(40);
    }
    const bodyText = await this.eval<string>(`(document.body?.innerText || "").slice(0, 1200)`).catch(() => "");
    const errs = this.consoleErrors.slice(-5).join("\n");
    throw new Error(`Timed out waiting for: ${label}\n--- Console errors ---\n${errs}\n--- Page text ---\n${bodyText}`);
  }

  async close(): Promise<void> {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    try {
      this.proc?.kill();
    } catch {
      // ignore
    }
    if (this.profileDir) {
      const dir = this.profileDir;
      this.profileDir = null;
      await Promise.race([
        rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }).catch(() => {}),
        Bun.sleep(1_000),
      ]);
    }
  }
}

interface MockRequestLog {
  method: string;
  pathname: string;
  search: string;
  body?: unknown;
}

interface MockMemoryItem {
  id: string;
  scopeKey: string;
  repoId: string | null;
  layer: "episodic" | "semantic" | "procedural" | "resource";
  kind: "note" | "handoff";
  title: string;
  content: string;
  excerpt: string;
  tags: string[];
  entity: string | null;
  sourceRef: string | null;
  importance: number;
  confidence: number;
  createdMs: number;
  updatedMs: number;
  eventMs: number | null;
  expiresMs: number | null;
  status: "active" | "superseded" | "forgotten";
  supersedesId: string | null;
  byteSize: number;
}

function makeItem(overrides: Partial<MockMemoryItem> & { id: string; title: string; repoId: string | null }): MockMemoryItem {
  const now = Date.now();
  const content = overrides.content ?? `Body for ${overrides.title}`;
  return {
    id: overrides.id,
    scopeKey: overrides.repoId ? `repo:${overrides.repoId}` : "global",
    repoId: overrides.repoId,
    layer: overrides.layer ?? "semantic",
    kind: overrides.kind ?? "note",
    title: overrides.title,
    content,
    excerpt: content.slice(0, 140),
    tags: overrides.tags ?? [],
    entity: overrides.entity ?? null,
    sourceRef: overrides.sourceRef ?? null,
    importance: overrides.importance ?? 50,
    confidence: overrides.confidence ?? 80,
    createdMs: overrides.createdMs ?? now,
    updatedMs: overrides.updatedMs ?? now,
    eventMs: overrides.eventMs ?? null,
    expiresMs: overrides.expiresMs ?? null,
    status: overrides.status ?? "active",
    supersedesId: overrides.supersedesId ?? null,
    byteSize: new TextEncoder().encode(content).byteLength,
  };
}

describe.skipIf(!HAS_BROWSER)("M4+M5 Audit Browser Regressions (Headless CDP)", () => {
  let browser: TestCdpBrowser;
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl = "";
  let distHtml = "";

  // Mutable mock server state reset before each test scenario
  let requests: MockRequestLog[] = [];
  let repoGenerations: Record<string, string> = {};
  let repoItems: Record<string, MockMemoryItem[]> = {};
  let globalItems: MockMemoryItem[] = [];
  let memoryPolicy = {
    enabled: true,
    allowSharedGlobal: false,
    maxActivePerScope: 2000,
    maxTotalVersions: 10000,
    maxTotalBytes: 64 * 1024 * 1024,
    defaultMaxChars: 8000,
  };
  let holdNextPatch: { promise: Promise<void>; release: () => void } | null = null;
  const sseControllers = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>();
  const encoder = new TextEncoder();

  function resetMockState(): void {
    requests = [];
    holdNextPatch = null;
    memoryPolicy = {
      enabled: true,
      allowSharedGlobal: false,
      maxActivePerScope: 2000,
      maxTotalVersions: 10000,
      maxTotalBytes: 64 * 1024 * 1024,
      defaultMaxChars: 8000,
    };
    repoGenerations = {
      "repo-a": "gen-a-1",
      "repo-b": "gen-b-1",
      global: "gen-global-repo-1",
    };
    repoItems = {
      "repo-a": [
        makeItem({
          id: "mem-a-1",
          repoId: "repo-a",
          title: "Repo A Active Rule",
          content: "Always use Bun test in repo A.",
          layer: "procedural",
        }),
        makeItem({
          id: "mem-a-2",
          repoId: "repo-a",
          title: "Repo A Second Fact",
          content: "Second active memory in repo A.",
          layer: "semantic",
        }),
        makeItem({
          id: "mem-a-old",
          repoId: "repo-a",
          title: "Repo A Superseded Fact",
          content: "Old superseded version body.",
          status: "superseded",
        }),
      ],
      "repo-b": [
        makeItem({
          id: "mem-b-1",
          repoId: "repo-b",
          title: "Repo B Only Fact",
          content: "Scoped exclusively to repo B.",
        }),
      ],
      global: [
        makeItem({
          id: "mem-repo-global-1",
          repoId: "global",
          title: "Repo Named Global Entry",
          content: "Lives in repo:global, not shared global scope.",
        }),
      ],
    };
    globalItems = [
      makeItem({
        id: "mem-shared-1",
        repoId: null,
        title: "True Shared Global Entry",
        content: "Lives in global shared scope.",
      }),
    ];
  }

  function pushSse(repoId: string, eventObj: Record<string, unknown>): void {
    const set = sseControllers.get(repoId);
    if (!set) return;
    const chunk = encoder.encode(`data: ${JSON.stringify(eventObj)}\n\n`);
    for (const ctrl of Array.from(set)) {
      try {
        ctrl.enqueue(chunk);
      } catch {
        set.delete(ctrl);
      }
    }
  }

  function closeSse(repoId: string): void {
    const set = sseControllers.get(repoId);
    if (!set) return;
    for (const ctrl of Array.from(set)) {
      try {
        ctrl.close();
      } catch {
        // ignore
      }
      set.delete(ctrl);
    }
  }

  function buildStats(scopeKey: string, items: MockMemoryItem[]) {
    const activeCount = items.filter((i) => i.status === "active").length;
    const supersededCount = items.filter((i) => i.status === "superseded").length;
    const forgottenCount = items.filter((i) => i.status === "forgotten").length;
    const totalBytes = items.reduce((s, i) => s + i.byteSize, 0);
    return {
      scopeKey,
      activeCount,
      expiredCount: 0,
      supersededCount,
      forgottenCount,
      totalVersions: items.length,
      totalBytes,
      systemTotalVersions: items.length,
      systemTotalBytes: totalBytes,
    };
  }

  beforeAll(async () => {
    if (!existsSync(DIST_HTML_PATH)) {
      throw new Error(`Missing built WebUI at ${DIST_HTML_PATH}. Run "bun run build:ui" first.`);
    }
    distHtml = await readFile(DIST_HTML_PATH, "utf8");
    resetMockState();

    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        const { pathname, search } = url;

        if (!pathname.startsWith("/api/")) {
          return new Response(distHtml, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }

        let body: unknown;
        if (req.method !== "GET" && req.method !== "HEAD") {
          const raw = await req.text();
          if (raw) {
            try {
              body = JSON.parse(raw);
            } catch {
              body = raw;
            }
          }
        }
        requests.push({ method: req.method, pathname, search, ...(body !== undefined ? { body } : {}) });

        const jsonResp = (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), {
            status,
            headers: { "content-type": "application/json" },
          });

        if (pathname === "/api/admin/storage/status" || pathname === "/api/admin/autostart") {
          return jsonResp({ ok: false, error: "Not mocked in browser test" }, 404);
        }
        if (pathname === "/api/admin/theme") {
          return jsonResp({ ok: true, light: {}, dark: {}, updatedAt: null });
        }
        if (pathname === "/api/admin/tunnel/status") {
          return jsonResp({ ok: true, tunnel: { running: false, url: null, provider: "none" } });
        }
        if (pathname === "/api/admin/state") {
          return jsonResp({
            ok: true,
            instanceId: "test-inst",
            version: "1.0.0-test",
            repos: [
              { id: "repo-a", name: "Repo A", path: "C:\\work\\repo-a", enabled: true, available: true, profile: "power", allowWrite: true, allowShell: false },
              { id: "repo-b", name: "Repo B", path: "C:\\work\\repo-b", enabled: true, available: true, profile: "power", allowWrite: true, allowShell: false },
              { id: "global", name: "Repo Named Global", path: "C:\\work\\global-repo", enabled: true, available: true, profile: "power", allowWrite: true, allowShell: false },
            ],
            config: {
              schemaVersion: 1,
              port: 8788,
              bindHost: "127.0.0.1",
              publicBaseUrl: "http://127.0.0.1:8788",
              activeRepoId: "repo-a",
              tailscaleHttpsPort: 443,
              autoStartTailscaleFunnel: false,
              adminLocalOnly: true,
              defaultProfile: "power",
              mcpTransportMode: "stateless",
              localAuthMode: "loopback_open",
              allowedRedirectHosts: [],
              allowedCorsOrigins: [],
              limits: {
                maxJsonBodyBytes: 2 * 1024 * 1024,
                maxToolArgBytes: 2 * 1024 * 1024,
                maxFileReadBytes: 1024 * 1024,
                maxFileWriteBytes: 1024 * 1024,
                maxCmdOutputBytes: 48 * 1024,
                maxLogTailBytes: 48 * 1024,
                maxAuditFileBytes: 10 * 1024 * 1024,
                maxConcurrentCmdPerRepo: 4,
                requestTimeoutMs: 30000,
                cmdTimeoutMs: 10000,
                eventRetentionDays: 30,
                eventMaxItemsPerRepo: 5000,
                eventInitialPageSize: 50,
                eventTotalByteBudgetMb: 50,
                eventMaxOutputChars: 12000,
                eventMaxDiffChars: 12000,
                statefulSessionIdleMinutes: 30,
              },
              memory: memoryPolicy,
            },
            stats: { activeTokens: 0, totalClients: 0, auditEntries: 0 },
          });
        }
        if (pathname === "/api/admin/config" && req.method === "POST") {
          const patch = (body as { memory?: Partial<typeof memoryPolicy> })?.memory;
          if (patch) memoryPolicy = { ...memoryPolicy, ...patch };
          return jsonResp({ ok: true, config: { memory: memoryPolicy } });
        }

        // SSE stream for repo workspace events
        const eventsMatch = pathname.match(/^\/api\/admin\/repos\/([^/]+)\/events$/);
        if (eventsMatch) {
          const repoId = decodeURIComponent(eventsMatch[1]!);
          let ctrlRef: ReadableStreamDefaultController<Uint8Array> | null = null;
          const stream = new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrlRef = ctrl;
              let set = sseControllers.get(repoId);
              if (!set) {
                set = new Set();
                sseControllers.set(repoId, set);
              }
              set.add(ctrl);
              // Initial snapshot event (EventSource emits onopen + first snapshot; reconnect emits another snapshot)
              ctrl.enqueue(
                encoder.encode(
                  `retry: 120\ndata: ${JSON.stringify({
                    type: "snapshot",
                    repoId,
                    active: [],
                    tools: [],
                    outputs: [],
                    diffs: [],
                    meta: {
                      retentionDays: 30,
                      maxItemsPerRepo: 5000,
                      initialPageSize: 50,
                      totalByteBudgetMb: 50,
                      totalBytes: 0,
                      evictedBySize: false,
                      totals: { tools: 0, outputs: 0, diffs: 0 },
                      hasMore: { tools: false, outputs: false, diffs: false },
                    },
                    git: { isGitRepo: false, branch: "", ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0 },
                    goals: { open: 0, completed: 0 },
                    notes: { unacknowledged: 0 },
                    panel: null,
                  })}\n\n`,
                ),
              );
            },
            cancel() {
              if (ctrlRef) sseControllers.get(repoId)?.delete(ctrlRef);
            },
          });
          return new Response(stream, {
            headers: {
              "content-type": "text/event-stream",
              "cache-control": "no-cache",
              connection: "keep-alive",
            },
          });
        }

        // Minimal workspace stubs so RepoWorkspacePage loads cleanly
        if (/^\/api\/admin\/repos\/[^/]+\/(tree|goals|notes|steer|tools|panel|git\/status|git\/changes|procs)$/.test(pathname)) {
          if (pathname.endsWith("/tree")) return jsonResp({ ok: true, entries: [], truncated: false });
          if (pathname.endsWith("/goals")) return jsonResp({ ok: true, goals: [] });
          if (pathname.endsWith("/notes") || pathname.endsWith("/steer")) return jsonResp({ ok: true, notes: [] });
          if (pathname.endsWith("/tools")) return jsonResp({ ok: true, tools: [], activeCount: 0, totalCount: 0, enabledTools: [] });
          if (pathname.endsWith("/panel")) return jsonResp({ ok: true, panel: null });
          if (pathname.endsWith("/procs")) return jsonResp({ ok: true, processes: [] });
          if (pathname.endsWith("/git/changes")) {
            return jsonResp({
              ok: true,
              isGit: false,
              counts: { total: 0, modified: 0, added: 0, deleted: 0, untracked: 0 },
              files: [],
            });
          }
          return jsonResp({ ok: true, isGitRepo: false, files: [] });
        }

        // Memory endpoints (repo-scoped & global)
        const repoMemMatch = pathname.match(/^\/api\/admin\/repos\/([^/]+)\/memory(?:\/([^/]+))?$/);
        const globalMemMatch = pathname.match(/^\/api\/admin\/memory(?:\/([^/]+))?$/);
        if (repoMemMatch || globalMemMatch) {
          const isGlobal = Boolean(globalMemMatch);
          const repoId = isGlobal ? null : decodeURIComponent(repoMemMatch![1]!);
          const sub = isGlobal ? globalMemMatch![1] : repoMemMatch![2];
          const scopeKey = repoId ? `repo:${repoId}` : "global";
          const items = repoId ? (repoItems[repoId] ??= []) : globalItems;
          const gen = repoId ? (repoGenerations[repoId] ?? "gen-1") : undefined;
          const scopeMeta = repoId ? { ok: true, scopeKey, repoId, memoryGeneration: gen } : { ok: true, scopeKey, repoId: null };

          if (sub === "purge" && req.method === "POST") {
            const payload = (body ?? {}) as { mode?: string; confirm?: string; expectedGeneration?: string };
            if (repoId && payload.expectedGeneration !== gen) {
              return jsonResp({ ok: false, code: "MEMORY_SCOPE_REBIND", error: "Generation mismatch" }, 409);
            }
            const deletedCount = items.length;
            items.length = 0;
            if (repoId) repoGenerations[repoId] = `${gen}-next`;
            return jsonResp({
              ...scopeMeta,
              ...(repoId ? { memoryGeneration: repoGenerations[repoId] } : {}),
              mode: payload.mode,
              deletedCount,
            });
          }

          if (sub && req.method === "GET") {
            const found = items.find((i) => i.id === sub);
            if (!found) return jsonResp({ ok: false, code: "MEMORY_NOT_FOUND", error: "Not found" }, 404);
            return jsonResp({
              ...scopeMeta,
              entry: found,
              history: [],
              historyTruncated: false,
            });
          }

          if (sub && req.method === "PATCH") {
            if (holdNextPatch) {
              const gate = holdNextPatch;
              holdNextPatch = null;
              await gate.promise;
            }
            const payload = (body ?? {}) as { title?: string; content?: string; expectedGeneration?: string };
            if (repoId && payload.expectedGeneration !== gen) {
              return jsonResp({ ok: false, code: "MEMORY_SCOPE_REBIND", error: "Stale generation" }, 409);
            }
            const idx = items.findIndex((i) => i.id === sub);
            if (idx < 0) return jsonResp({ ok: false, code: "MEMORY_NOT_FOUND", error: "Not found" }, 404);
            const prev = items[idx]!;
            const next = makeItem({
              ...prev,
              id: `${prev.id}-v2`,
              title: payload.title ?? prev.title,
              content: payload.content ?? prev.content,
              supersedesId: prev.id,
              updatedMs: Date.now(),
            });
            items[idx] = { ...prev, status: "superseded" };
            items.unshift(next);
            return jsonResp({ ...scopeMeta, entry: next, supersededId: prev.id, unchanged: false });
          }

          if (sub && req.method === "DELETE") {
            const payload = (body ?? {}) as { expectedGeneration?: string };
            if (repoId && payload.expectedGeneration !== gen) {
              return jsonResp({ ok: false, code: "MEMORY_SCOPE_REBIND", error: "Stale generation" }, 409);
            }
            const found = items.find((i) => i.id === sub);
            if (!found) return jsonResp({ ok: false, code: "MEMORY_NOT_FOUND", error: "Not found" }, 404);
            found.status = "forgotten";
            return jsonResp({ ...scopeMeta, entry: found, alreadyForgotten: false });
          }

          if (!sub && req.method === "POST") {
            const payload = (body ?? {}) as {
              layer: MockMemoryItem["layer"];
              kind?: MockMemoryItem["kind"];
              title: string;
              content: string;
              expectedGeneration?: string;
            };
            if (repoId && payload.expectedGeneration !== gen) {
              return jsonResp({ ok: false, code: "MEMORY_SCOPE_REBIND", error: "Stale generation" }, 409);
            }
            const created = makeItem({
              id: `mem-created-${Date.now()}`,
              repoId,
              layer: payload.layer,
              kind: payload.kind ?? "note",
              title: payload.title,
              content: payload.content,
            });
            items.unshift(created);
            return jsonResp({ ...scopeMeta, entry: created, deduplicated: false }, 201);
          }

          // GET list / search / context / stats
          const view = url.searchParams.get("view") ?? "list";
          if (view === "stats") {
            return jsonResp({ ...scopeMeta, view: "stats", stats: buildStats(scopeKey, items) });
          }
          if (view === "context") {
            const active = items.filter((i) => i.status === "active");
            const packItems = active.map((i) => ({
              id: i.id,
              scopeKey: i.scopeKey,
              repoId: i.repoId,
              layer: i.layer,
              kind: i.kind,
              title: i.title,
              snippet: i.content,
              tags: i.tags,
              entity: i.entity,
              sourceRef: i.sourceRef,
              importance: i.importance,
              confidence: i.confidence,
              createdMs: i.createdMs,
              updatedMs: i.updatedMs,
              eventMs: i.eventMs,
              expiresMs: i.expiresMs,
              section: i.layer === "procedural" ? "procedural" : "relevant",
              stale: false,
            }));
            const mcpPayload = JSON.stringify({
              ok: true,
              repoId,
              scopeKey,
              includeGlobal: false,
              truncated: false,
              items: packItems,
              marker: "EXACT_MCP_PAYLOAD_PARITY",
            });
            return jsonResp({
              ...scopeMeta,
              includeGlobal: false,
              items: packItems,
              truncated: false,
              charCount: mcpPayload.length,
              byteCount: encoder.encode(mcpPayload).byteLength,
              mcpPayload,
            });
          }

          const statusFilter = url.searchParams.get("status") ?? "active";
          const filtered =
            statusFilter === "all" ? items : items.filter((i) => i.status === statusFilter);
          const includeStats = url.searchParams.get("includeStats") === "true";
          return jsonResp({
            ...scopeMeta,
            view: "list",
            items: filtered,
            total: filtered.length,
            limit: 25,
            offset: 0,
            hasMore: false,
            ...(includeStats ? { stats: buildStats(scopeKey, items), policy: memoryPolicy } : {}),
          });
        }

        return jsonResp({ ok: true });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;

    browser = new TestCdpBrowser();
    await browser.start(BROWSER_BIN!);
  }, 30_000);

  afterAll(async () => {
    for (const repoId of Array.from(sseControllers.keys())) {
      closeSse(repoId);
    }
    await browser?.close();
    server?.stop(true);
  });

  async function clickButtonByText(text: string): Promise<boolean> {
    return await browser.eval<boolean>(`(() => {
      const target = ${JSON.stringify(text)};
      const buttons = Array.from(document.querySelectorAll("button, a, [role='tab']"));
      const el = buttons.find((b) => (b.textContent || "").trim().includes(target));
      if (!el) return false;
      el.click();
      return true;
    })()`);
  }

  async function setInputValue(selector: string, value: string): Promise<boolean> {
    return await browser.eval<boolean>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(el, ${JSON.stringify(value)});
      else el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
  }

  async function selectRadixOption(ariaLabel: string, optionTextMatch: string): Promise<void> {
    const opened = await browser.eval<boolean>(`(() => {
      const trigger = document.querySelector(${JSON.stringify(`button[aria-label="${ariaLabel}"]`)});
      if (!trigger) return false;
      trigger.focus();
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      return true;
    })()`);
    expect(opened).toBe(true);
    await browser.waitFor(
      async () =>
        await browser.eval<boolean>(`(() => {
          const opts = Array.from(document.querySelectorAll('[role="option"]'));
          const hit = opts.find((o) => (o.textContent || "").includes(${JSON.stringify(optionTextMatch)}));
          if (!hit) return false;
          hit.click();
          return true;
        })()`),
      `Radix option "${optionTextMatch}"`,
    );
  }

  test("1. Repo switch discards unfinished create draft & draft stays bound to captured generation", async () => {
    resetMockState();
    await browser.navigate(`${baseUrl}/admin/repos/repo-a?tab=memory`);
    await browser.waitFor(
      async () => (await browser.eval<string>(`document.body.innerText`)).includes("Repo A Active Rule"),
      "Repo A memory list loaded",
    );

    // Start creating a draft in repo-a
    expect(await clickButtonByText("Save memory")).toBe(true);
    await browser.waitFor(
      async () => (await browser.eval<string>(`document.body.innerText`)).includes("Saved for future chats"),
      "Create form visible",
    );
    const filled = await browser.eval<boolean>(`(() => {
      const form = document.querySelector("form");
      if (!form) return false;
      const titleInput = form.querySelector("input");
      const contentArea = form.querySelector("textarea");
      if (!titleInput || !contentArea) return false;
      const setVal = (el, proto, val) => {
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(el, val);
        else el.value = val;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      };
      setVal(titleInput, HTMLInputElement.prototype, "Unfinished Draft A");
      setVal(contentArea, HTMLTextAreaElement.prototype, "Draft body only for repo A");
      return true;
    })()`);
    expect(filled).toBe(true);

    // Simulate generation rotating in background while creating (SSE memory event + new server generation)
    repoGenerations["repo-a"] = "gen-a-2";
    pushSse("repo-a", { type: "memory", repoId: "repo-a" });
    await Bun.sleep(500);

    // Submitting the draft must still send captured gen-a-1 (NOT silently adopt gen-a-2) -> server returns 409
    await browser.eval(`(() => {
      const submitBtn = document.querySelector('form button[type="submit"]');
      submitBtn?.click();
    })()`);
    await browser.waitFor(
      async () =>
        requests.some(
          (r) =>
            r.method === "POST" &&
            r.pathname === "/api/admin/repos/repo-a/memory" &&
            (r.body as { expectedGeneration?: string })?.expectedGeneration === "gen-a-1",
        ),
      "POST sent with captured gen-a-1",
    );
    const postReq = requests.find((r) => r.method === "POST" && r.pathname === "/api/admin/repos/repo-a/memory");
    expect((postReq?.body as { expectedGeneration?: string })?.expectedGeneration).toBe("gen-a-1");

    // Now switch client-side route to repo-b (key={repoId} must unmount/remount WorkspaceMemory cleanly)
    await browser.eval(`(() => {
      window.history.pushState({}, "", "/admin/repos/repo-b?tab=memory");
      window.dispatchEvent(new PopStateEvent("popstate"));
    })()`);
    await browser.waitFor(
      async () => (await browser.eval<string>(`document.body.innerText`)).includes("Repo B Only Fact"),
      "Repo B memory loaded",
    );
    const textOnRepoB = await browser.eval<string>(`document.body.innerText`);
    expect(textOnRepoB).not.toContain("Unfinished Draft A");
    expect(textOnRepoB).not.toContain("Draft body only for repo A");
  }, 25_000);

  test("2. MemorySettingsCard isolates repo:global vs global, clears confirmations on scope change, and captures exact target", async () => {
    resetMockState();
    await browser.navigate(`${baseUrl}/admin/settings`);
    await browser.waitFor(
      async () => (await browser.eval<string>(`document.body.innerText`)).includes("AI Memory"),
      "AI Memory settings card visible",
    );

    // Select repo:global (the repository literally named "global") via Radix Select
    await selectRadixOption("Memory usage scope", "Repo: Repo Named Global (global)");
    await browser.waitFor(
      async () =>
        requests.some((r) => r.pathname === "/api/admin/repos/global/memory" && r.search.includes("view=stats")),
      "Stats loaded for repo:global",
    );

    // Open both cleanup <details> sections so controls are visible
    await browser.eval(`(() => {
      document.querySelectorAll("details").forEach((d) => { d.open = true; });
    })()`);

    // Type PURGE_MEMORY in reset confirmation box, then switch scope to shared global -> must clear input
    expect(await setInputValue('input[placeholder="Type PURGE_MEMORY"]', "PURGE_MEMORY")).toBe(true);
    await selectRadixOption("Memory usage scope", "Shared memory (global)");
    await browser.waitFor(
      async () => (await browser.eval<string>(`document.querySelector('input[placeholder="Type PURGE_MEMORY"]')?.value ?? ""`)) === "",
      "Reset confirmation text cleared on scope change",
    );

    // Switch back to repo:global and run Remove forgotten & expired -> confirm dialog -> must target /api/admin/repos/global/memory/purge
    await selectRadixOption("Memory usage scope", "Repo: Repo Named Global (global)");
    await browser.waitFor(
      async () =>
        await browser.eval<boolean>(`(() => {
          const btn = Array.from(document.querySelectorAll("button")).find((b) =>
            (b.textContent || "").includes("Remove forgotten & expired")
          );
          return Boolean(btn && !btn.disabled);
        })()`),
      "Remove forgotten & expired button enabled for repo:global",
    );
    expect(await clickButtonByText("Remove forgotten & expired")).toBe(true);
    await browser.waitFor(
      async () => (await browser.eval<string>(`document.body.innerText`)).includes("Remove forgotten & expired memory in Repo: Repo Named Global (global)?"),
      "Cleanup confirm dialog visible",
    );
    // Click the confirm button inside the dialog
    await browser.eval(`(() => {
      const btns = Array.from(document.querySelectorAll("button")).filter((b) => (b.textContent || "").trim() === "Remove versions");
      btns[btns.length - 1]?.click();
    })()`);
    await browser.waitFor(
      async () => requests.some((r) => r.method === "POST" && r.pathname === "/api/admin/repos/global/memory/purge"),
      "Purge POST sent to repo:global",
    );
    const purgeReq = requests.find((r) => r.method === "POST" && r.pathname === "/api/admin/repos/global/memory/purge");
    expect((purgeReq?.body as { expectedGeneration?: string; mode?: string })?.expectedGeneration).toBe("gen-global-repo-1");
    expect((purgeReq?.body as { mode?: string })?.mode).toBe("forgotten_expired");
    expect(requests.some((r) => r.method === "POST" && r.pathname === "/api/admin/memory/purge")).toBe(false);
  }, 25_000);

  test("3. Editor concurrency: disables conflicting actions while saving", async () => {
    resetMockState();
    await browser.navigate(`${baseUrl}/admin/repos/repo-a?tab=memory`);
    await browser.waitFor(
      async () => (await browser.eval<string>(`document.body.innerText`)).includes("Repo A Active Rule"),
      "Repo A list loaded",
    );
    expect(await clickButtonByText("Repo A Active Rule")).toBe(true);
    await browser.waitFor(
      async () => (await browser.eval<boolean>(`Array.from(document.querySelectorAll("button")).some((b) => (b.textContent || "").trim() === "Edit")`)),
      "Edit button visible in detail pane",
    );

    expect(await clickButtonByText("Edit")).toBe(true);
    await browser.waitFor(
      async () => (await browser.eval<boolean>(`Boolean(document.querySelector('textarea'))`)),
      "Edit form open",
    );

    // Hold PATCH open so we can verify disabled state while saving
    let releasePatch!: () => void;
    holdNextPatch = {
      promise: new Promise<void>((r) => {
        releasePatch = r;
      }),
      release: () => releasePatch(),
    };

    expect(await setInputValue("textarea", "Updated body in flight")).toBe(true);
    expect(await clickButtonByText("Save changes")).toBe(true);

    // While PATCH is in flight, conflicting actions (Cancel/Back/list rows) must be disabled
    await browser.waitFor(
      async () =>
        await browser.eval<boolean>(`(() => {
          const cancelBtn = Array.from(document.querySelectorAll("button")).find((b) => (b.textContent || "").trim() === "Cancel");
          const secondRow = Array.from(document.querySelectorAll("button")).find((b) => (b.textContent || "").includes("Repo A Second Fact"));
          return Boolean((cancelBtn && cancelBtn.disabled) || (secondRow && secondRow.disabled));
        })()`),
      "Conflicting actions disabled while saving",
    );

    releasePatch();
    await browser.waitFor(
      async () => (await browser.eval<string>(`document.body.innerText`)).includes("Updated body in flight"),
      "Updated entry rendered after save",
    );
  }, 25_000);

  test("4. SSE coalescing (350ms), SSE reconnect refresh, inactive tab badge-only, and zero duplicate ?view=stats", async () => {
    resetMockState();
    await browser.navigate(`${baseUrl}/admin/repos/repo-a?tab=memory`);
    await browser.waitFor(
      async () => (await browser.eval<string>(`document.body.innerText`)).includes("Repo A Active Rule"),
      "Initial repo-a memory list loaded",
    );

    // Active tab initial load must use includeStats=true on list, NOT a duplicate ?view=stats call
    const initialStatsCalls = requests.filter(
      (r) => r.pathname === "/api/admin/repos/repo-a/memory" && r.search.includes("view=stats"),
    );
    expect(initialStatsCalls.length).toBe(0);

    // Fire 3 rapid SSE memory events -> must coalesce into 1 list refresh (and 0 view=stats)
    const beforeCoalesce = requests.length;
    pushSse("repo-a", { type: "memory", repoId: "repo-a" });
    await Bun.sleep(40);
    pushSse("repo-a", { type: "memory", repoId: "repo-a" });
    await Bun.sleep(40);
    pushSse("repo-a", { type: "memory", repoId: "repo-a" });
    await Bun.sleep(650);

    const afterCoalesceReqs = requests
      .slice(beforeCoalesce)
      .filter((r) => r.pathname === "/api/admin/repos/repo-a/memory");
    const listRefreshes = afterCoalesceReqs.filter((r) => !r.search.includes("view=stats"));
    const statsRefreshes = afterCoalesceReqs.filter((r) => r.search.includes("view=stats"));
    expect(listRefreshes.length).toBe(1);
    expect(statsRefreshes.length).toBe(0);

    // Simulate SSE disconnect -> EventSource reconnects and receives a second snapshot -> must refresh memory
    const beforeReconnect = requests.length;
    closeSse("repo-a");
    await browser.waitFor(
      async () =>
        requests
          .slice(beforeReconnect)
          .some((r) => r.pathname === "/api/admin/repos/repo-a/memory" && !r.search.includes("view=stats")),
      "Memory refreshed after SSE reconnect snapshot",
      6_000,
    );

    // Switch to File tab (Memory tab inactive) -> SSE memory event must refresh ONLY ?view=stats (badge only)
    expect(await clickButtonByText("File")).toBe(true);
    await Bun.sleep(150);
    const beforeInactiveSse = requests.length;
    pushSse("repo-a", { type: "memory", repoId: "repo-a" });
    await Bun.sleep(650);

    const inactiveReqs = requests
      .slice(beforeInactiveSse)
      .filter((r) => r.pathname === "/api/admin/repos/repo-a/memory");
    expect(inactiveReqs.some((r) => r.search.includes("view=stats"))).toBe(true);
    expect(inactiveReqs.some((r) => !r.search.includes("view=stats"))).toBe(false);
  }, 25_000);

  test("5. Context preview renders exact MCP payload, invalidates on policy change, and historical entries are not labelled current", async () => {
    resetMockState();
    await browser.navigate(`${baseUrl}/admin/repos/repo-a?tab=memory`);
    await browser.waitFor(
      async () => (await browser.eval<string>(`document.body.innerText`)).includes("Repo A Active Rule"),
      "Repo A memory list loaded",
    );

    // Open Context Preview ("What agents see"), expand Exact JSON payload, and verify exact mcpPayload marker appears
    expect(await clickButtonByText("What agents see")).toBe(true);
    await browser.waitFor(
      async () => (await browser.eval<string>(`document.body.innerText`)).includes("Exact JSON payload"),
      "Context preview loaded",
    );
    await browser.eval(`(() => {
      document.querySelectorAll("details").forEach((d) => { d.open = true; });
    })()`);
    await browser.waitFor(
      async () => (await browser.eval<string>(`document.body.innerText`)).includes("EXACT_MCP_PAYLOAD_PARITY"),
      "Context preview rendered exact mcpPayload",
    );

    // Mutate memory policy on server + trigger SSE refresh -> policy change must invalidate preview
    memoryPolicy = { ...memoryPolicy, allowSharedGlobal: true };
    pushSse("repo-a", { type: "memory", repoId: "repo-a" });
    await browser.waitFor(
      async () => !(await browser.eval<string>(`document.body.innerText`)).includes("EXACT_MCP_PAYLOAD_PARITY"),
      "Context preview invalidated after policy change",
    );

    // Return to list, switch filter to All, inspect superseded entry -> must NOT be labelled "current" or "now in use"
    expect(await clickButtonByText("What agents see")).toBe(true);
    expect(await clickButtonByText("Filters")).toBe(true);
    await selectRadixOption("Filter by status", "All statuses");
    await browser.waitFor(
      async () => (await browser.eval<string>(`document.body.innerText`)).includes("Repo A Superseded Fact"),
      "Superseded entry visible in list",
    );
    expect(await clickButtonByText("Repo A Superseded Fact")).toBe(true);
    await browser.waitFor(
      async () => (await browser.eval<string>(`document.body.innerText`)).includes("Old superseded version body."),
      "Superseded entry detail loaded",
    );
    const detailText = await browser.eval<string>(`document.body.innerText`);
    expect(detailText).not.toContain("now in use");
    expect(detailText).toContain("superseded");
  }, 25_000);

  test("6. ReposPage displays memory count + permanent deletion warning and repointing memory-reset explanation", async () => {
    resetMockState();
    await browser.navigate(`${baseUrl}/admin/repos`);
    await browser.waitFor(
      async () => (await browser.eval<string>(`document.body.innerText`)).includes("Repo A"),
      "Repos page loaded",
    );

    // Click Remove on first repo card (Repo A)
    await browser.eval(`(() => {
      const btn = document.querySelector('button[title="Remove"]');
      btn?.click();
    })()`);
    await browser.waitFor(
      async () => {
        const text = await browser.eval<string>(`document.body.innerText`);
        return text.includes("permanently delete") && text.includes("2 active");
      },
      "Remove repo dialog shows memory count and permanent deletion warning",
    );

    // Cancel remove dialog, click Edit on first repo card, change path -> repointing explanation appears
    expect(await clickButtonByText("Cancel")).toBe(true);
    await browser.eval(`(() => {
      const btn = document.querySelector('button[title="Edit"]');
      btn?.click();
    })()`);
    await browser.waitFor(
      async () => (await browser.eval<string>(`document.body.innerText`)).includes("Edit repo — repo-a"),
      "Edit repository dialog open",
    );
    const pathUpdated = await browser.eval<boolean>(`(() => {
      const input = Array.from(document.querySelectorAll("input")).find((el) => el.value === "C:\\\\work\\\\repo-a");
      if (!input) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      if (setter) setter.call(input, "C:\\\\work\\\\repo-a-new");
      else input.value = "C:\\\\work\\\\repo-a-new";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
    expect(pathUpdated).toBe(true);
    await browser.waitFor(
      async () => (await browser.eval<string>(`document.body.innerText`)).includes("clearing its scoped AI memory"),
      "Repointing memory-reset warning displayed",
    );
  }, 25_000);
});
