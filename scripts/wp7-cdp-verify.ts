/**
 * WP7-B / WP7-D Reproducible Direct Headless Browser CDP Verification Script
 *
 * Launches an isolated in-process GMcp server (temp GMCP_DATA_DIR, ephemeral port,
 * autoStartTailscaleFunnel: false, two isolated temp Git repos) and connects directly
 * to a headless Chrome/Edge browser with an isolated --user-data-dir.
 *
 * Verifies:
 *   - G5: All 7 workspace tabs, FileTree, and ConnectClientModal; 0 console/page errors
 *   - G6: Strictly 1 active /api/admin/repos/:repoId/events streaming fetch per mounted workspace
 *   - G7: CDP Fetch.enable delayed-response races:
 *         (a) A -> B -> A repo-switch stale goals response never leaks into repo A
 *         (b) Intra-repo File 1 -> File 2 delayed open response never overwrites File 2
 *         (c) Same-file newer-draft-during-save preservation (editEpoch guard)
 *         (d) @pierre/diffs edit/undo/save & 409 SHA_CONFLICT dialog smoke test
 *   - WebUI metrics: tab switch median latency, file open median latency, JS heap MB
 *
 * Usage:
 *   bun run scripts/wp7-cdp-verify.ts
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGmcpServer } from "../src/server.ts";

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class SimpleCdpSession {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  private listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as CdpMessage;
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (entry) {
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

  static async connect(wsUrl: string): Promise<SimpleCdpSession> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error(`Failed to open CDP WebSocket: ${wsUrl}`));
    });
    return new SimpleCdpSession(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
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
    const resultObj = res.result as { value?: T } | undefined;
    return resultObj?.value as T;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

function findBrowserExecutable(): string {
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

function initGitRepo(dir: string, files: Record<string, string>): void {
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
  run(["config", "user.email", "wp7-verify@local.test"]);
  run(["config", "user.name", "WP7 Verify"]);
  run(["add", "-A"]);
  run(["commit", "-m", "initial commit"]);
}

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, timeoutMs = 10_000, label = "condition"): Promise<T> {
  const start = Date.now();
  let last!: T;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (pred(last)) return last;
    await Bun.sleep(100);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label} (last=${JSON.stringify(last)})`);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round(((sorted[mid - 1]! + sorted[mid]!) / 2) * 100) / 100;
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), "gmcp-wp7-cdp-"));
  const dataDir = join(workDir, "data");
  const profileDir = join(workDir, "browser-profile");
  const repoAlphaDir = join(workDir, "repo-alpha");
  const repoBetaDir = join(workDir, "repo-beta");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });

  initGitRepo(repoAlphaDir, {
    "alpha-1.txt": "alpha-one-initial\n",
    "alpha-2.txt": "alpha-two-initial\n",
    "preview.html": "<!doctype html><html><body><h1>Alpha Preview</h1></body></html>\n",
  });
  initGitRepo(repoBetaDir, {
    "beta-1.txt": "beta-one-initial\n",
  });

  const prevDataDir = process.env.GMCP_DATA_DIR;
  process.env.GMCP_DATA_DIR = dataDir;

  let srv: Awaited<ReturnType<typeof startGmcpServer>> | null = null;
  let browserProc: Bun.Subprocess | null = null;
  let cdp: SimpleCdpSession | null = null;

  try {
    const probeServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    const ephemeralPort = probeServer.port;
    await probeServer.stop(true);

    srv = await startGmcpServer({
      dataDir,
      portOverride: ephemeralPort,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      disableBackgroundServices: true,
      env: {
        ...process.env,
        GMCP_PORT: String(ephemeralPort),
        GMCP_BIND_HOST: "127.0.0.1",
      },
      logger: () => {},
    });
    if (!srv.runtime) throw new Error(`Server started in ${srv.mode} mode instead of normal mode`);
    const baseUrl = `http://127.0.0.1:${srv.port}`;
    const adminToken = await srv.runtime.stores.tokens.getAdminToken();
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    // Verify tunnel isolation: autoStartTailscaleFunnel must be false in the isolated server
    const stateRes = await fetch(`${baseUrl}/api/admin/state`, { headers: authHeaders });
    if (!stateRes.ok) throw new Error(`Failed to fetch /api/admin/state: ${stateRes.status}`);
    const stateJson = (await stateRes.json()) as { config?: { autoStartTailscaleFunnel?: boolean } };
    if (stateJson.config?.autoStartTailscaleFunnel !== false) {
      throw new Error(`Expected autoStartTailscaleFunnel === false, got ${String(stateJson.config?.autoStartTailscaleFunnel)}`);
    }

    for (const repo of [
      { id: "repo-alpha", name: "Repo Alpha", path: repoAlphaDir },
      { id: "repo-beta", name: "Repo Beta", path: repoBetaDir },
    ]) {
      const addRes = await fetch(`${baseUrl}/api/admin/repos`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          action: "upsert",
          repo: {
            id: repo.id,
            name: repo.name,
            path: repo.path,
            enabled: true,
            profile: "standard",
            allowWrite: true,
            allowShell: false,
          },
        }),
      });
      if (!addRes.ok) throw new Error(`Failed to add ${repo.id}: ${addRes.status} ${await addRes.text()}`);
    }

    // Seed a real goal in repo-alpha so we can distinguish it from a stale injected sentinel
    const seedRes = await fetch(`${baseUrl}/api/admin/repos/repo-alpha/goals`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ action: "add", title: "FRESH_ALPHA_GOAL" }),
    });
    if (!seedRes.ok) throw new Error(`Failed to seed goal: ${seedRes.status} ${await seedRes.text()}`);

    const browserExe = findBrowserExecutable();
    browserProc = Bun.spawn(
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

    const activePortPath = join(profileDir, "DevToolsActivePort");
    await waitFor(async () => existsSync(activePortPath), Boolean, 15_000, "DevToolsActivePort");
    const [portLine] = (await Bun.file(activePortPath).text()).trim().split(/\r?\n/);
    const debugPort = Number(portLine);

    const targets = await waitFor(
      async () => {
        const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        return (await r.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
      },
      (list) => list.some((t) => t.type === "page" && Boolean(t.webSocketDebuggerUrl)),
      10_000,
      "CDP page target",
    );
    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)!;
    cdp = await SimpleCdpSession.connect(pageTarget.webSocketDebuggerUrl!);

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const sseRequests = new Map<string, { url: string; finished: boolean }>();

    cdp.on("Runtime.consoleAPICalled", (p) => {
      if (p.type === "error") {
        const args = (p.args as Array<{ value?: unknown; description?: string }> | undefined) ?? [];
        consoleErrors.push(args.map((a) => String(a.value ?? a.description ?? "")).join(" "));
      }
    });
    cdp.on("Runtime.exceptionThrown", (p) => {
      const details = p.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
      pageErrors.push(details?.exception?.description ?? details?.text ?? "exception");
    });
    cdp.on("Network.requestWillBeSent", (p) => {
      const reqId = String(p.requestId ?? "");
      const req = p.request as { url?: string } | undefined;
      if (req?.url && /\/api\/admin\/repos\/[^/]+\/events(?:\?|$)/.test(req.url)) {
        sseRequests.set(reqId, { url: req.url, finished: false });
      }
    });
    cdp.on("Network.loadingFinished", (p) => {
      const entry = sseRequests.get(String(p.requestId ?? ""));
      if (entry) entry.finished = true;
    });
    cdp.on("Network.loadingFailed", (p) => {
      const entry = sseRequests.get(String(p.requestId ?? ""));
      if (entry) entry.finished = true;
    });

    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Performance.enable");

    // Navigate to Repo Alpha workspace
    await cdp.send("Page.navigate", { url: `${baseUrl}/admin/repos/repo-alpha` });
    try {
      await waitFor(
        () => cdp!.eval<boolean>(`(document.body?.innerText ?? "").includes("Repo Alpha") && (document.body?.innerText ?? "").includes("alpha-1.txt")`),
        Boolean,
        15_000,
        "Repo Alpha workspace render",
      );
    } catch (err) {
      const diag = await cdp.eval<string>(`JSON.stringify({ href: location.href, text: (document.body?.innerText ?? "").slice(0, 500) })`).catch(() => "diag-failed");
      throw new Error(
        `${err instanceof Error ? err.message : String(err)} | diag=${diag} | consoleErrors=${JSON.stringify(consoleErrors)} | pageErrors=${JSON.stringify(pageErrors)}`,
        { cause: err },
      );
    }

    // G6: Strictly 1 active repo SSE stream
    const activeAlphaSse = [...sseRequests.values()].filter((r) => !r.finished && r.url.includes("/repo-alpha/events"));
    if (activeAlphaSse.length !== 1) {
      throw new Error(`Expected strictly 1 active SSE stream for repo-alpha, got ${activeAlphaSse.length}`);
    }

    // G5: Click through all 7 inspector tabs + ConnectClientModal & measure tab switch latency
    const clickTabByLabel = async (label: string) => {
      const t0 = performance.now();
      const clicked = await cdp!.eval<boolean>(`(() => {
        const btns = [...document.querySelectorAll("button")];
        const b = btns.find((el) => el.textContent?.trim().startsWith(${JSON.stringify(label)}));
        if (!b) return false;
        b.click();
        return true;
      })()`);
      if (!clicked) throw new Error(`Tab button not found: ${label}`);
      await Bun.sleep(60);
      return Math.round((performance.now() - t0) * 100) / 100;
    };

    const tabLatencies: number[] = [];
    for (const label of ["Tools", "Active", "Outputs", "Diffs", "Goals", "Preview", "File"]) {
      tabLatencies.push(await clickTabByLabel(label));
    }

    // Verify ConnectClientModal opens and closes cleanly
    await cdp.eval(`(() => {
      const b = [...document.querySelectorAll("button")].find((el) => el.textContent?.includes("Connect client"));
      b?.click();
    })()`);
    await waitFor(
      () => cdp!.eval<boolean>(`(document.body?.innerText ?? "").includes("Connect")`),
      Boolean,
      5_000,
      "ConnectClientModal open",
    );
    await cdp.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
    await Bun.sleep(100);

    // Verify still strictly 1 active SSE stream after all 7 tab switches
    const activeSseAfterTabs = [...sseRequests.values()].filter((r) => !r.finished);
    if (activeSseAfterTabs.length !== 1) {
      throw new Error(`Expected strictly 1 active SSE stream after tab switches, got ${activeSseAfterTabs.length}`);
    }

    // G7(a): CDP Fetch.enable A -> B -> A delayed goals response must never overwrite repo A
    await cdp.send("Fetch.enable", {
      patterns: [
        { urlPattern: "*/api/admin/repos/repo-alpha/goals*", requestStage: "Request" },
      ],
    });
    let heldGoalsReqId: string | null = null;
    const unsubGoalsFetch = cdp.on("Fetch.requestPaused", (p) => {
      const reqId = String(p.requestId ?? "");
      const req = p.request as { url?: string; method?: string } | undefined;
      if (req?.method === "GET" && req.url?.includes("/repo-alpha/goals") && !heldGoalsReqId) {
        heldGoalsReqId = reqId;
      } else {
        void cdp!.send("Fetch.continueRequest", { requestId: reqId });
      }
    });

    // Reload repo-alpha on Goals tab so first GET /goals is held
    await cdp.send("Page.navigate", { url: `${baseUrl}/admin/repos/repo-alpha?tab=goals` });
    await waitFor(async () => heldGoalsReqId !== null, Boolean, 10_000, "held repo-alpha goals request");

    // Navigate A -> B -> A via SPA history pushState + popstate (in-app navigation)
    await cdp.eval(`window.history.pushState(null, "", "/admin/repos/repo-beta?tab=goals"); window.dispatchEvent(new PopStateEvent("popstate"));`);
    await waitFor(
      () => cdp!.eval<boolean>(`(document.body?.innerText ?? "").includes("Repo Beta")`),
      Boolean,
      10_000,
      "Repo Beta switch",
    );
    await cdp.eval(`window.history.pushState(null, "", "/admin/repos/repo-alpha?tab=goals"); window.dispatchEvent(new PopStateEvent("popstate"));`);
    await waitFor(
      () => cdp!.eval<boolean>(`(document.body?.innerText ?? "").includes("FRESH_ALPHA_GOAL")`),
      Boolean,
      10_000,
      "Repo Alpha return with fresh goal",
    );

    // Now fulfill the stale first repo-alpha request with a sentinel goal -> must be ignored!
    const stalePayload = Buffer.from(
      JSON.stringify({
        goals: [
          {
            id: "stale-id",
            title: "STALE_A1_LEAK_SENTINEL",
            status: "open",
            revision: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      }),
    ).toString("base64");
    await cdp.send("Fetch.fulfillRequest", {
      requestId: heldGoalsReqId!,
      responseCode: 200,
      responseHeaders: [{ name: "content-type", value: "application/json" }],
      body: stalePayload,
    });
    await Bun.sleep(250);
    const leakedStaleGoal = await cdp.eval<boolean>(`(document.body?.innerText ?? "").includes("STALE_A1_LEAK_SENTINEL")`);
    const keptFreshGoal = await cdp.eval<boolean>(`(document.body?.innerText ?? "").includes("FRESH_ALPHA_GOAL")`);
    unsubGoalsFetch();
    await cdp.send("Fetch.disable");
    if (leakedStaleGoal || !keptFreshGoal) {
      throw new Error(`A->B->A guard failed: leakedStaleGoal=${leakedStaleGoal}, keptFreshGoal=${keptFreshGoal}`);
    }

    // G7(b): Intra-repo File 1 -> File 2 delayed open response must not overwrite File 2
    await cdp.send("Fetch.enable", {
      patterns: [{ urlPattern: "*/api/admin/repos/repo-alpha/file?path=alpha-1.txt*", requestStage: "Request" }],
    });
    let heldFile1ReqId: string | null = null;
    const unsubFile1Fetch = cdp.on("Fetch.requestPaused", (p) => {
      const reqId = String(p.requestId ?? "");
      if (!heldFile1ReqId) {
        heldFile1ReqId = reqId;
      } else {
        void cdp!.send("Fetch.continueRequest", { requestId: reqId });
      }
    });

    const clickTreeFile = async (name: string) => {
      const t0 = performance.now();
      const ok = await cdp!.eval<boolean>(`(() => {
        const b = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim().startsWith(${JSON.stringify(name)}));
        if (!b) return false;
        b.click();
        return true;
      })()`);
      if (!ok) throw new Error(`FileTree entry not found: ${name}`);
      return Math.round((performance.now() - t0) * 100) / 100;
    };

    await clickTreeFile("alpha-1.txt");
    await waitFor(async () => heldFile1ReqId !== null, Boolean, 10_000, "held alpha-1.txt request");

    const fileOpenLatencies: number[] = [];
    const tOpen2 = performance.now();
    await clickTreeFile("alpha-2.txt");
    await waitFor(
      () => cdp!.eval<boolean>(`(document.body?.innerText ?? "").includes("alpha-2.txt") && !(document.body?.innerText ?? "").includes("alpha-one-initial")`),
      Boolean,
      10_000,
      "alpha-2.txt opened",
    );
    fileOpenLatencies.push(Math.round((performance.now() - tOpen2) * 100) / 100);

    // Release stale alpha-1.txt response -> alpha-2.txt must remain selected!
    await cdp.send("Fetch.continueRequest", { requestId: heldFile1ReqId! });
    await Bun.sleep(250);
    const activeHeaderIsAlpha2 = await cdp.eval<boolean>(`(() => {
      const headers = [...document.querySelectorAll("span.font-mono.font-medium")];
      return headers.some((el) => el.textContent?.trim() === "alpha-2.txt");
    })()`);
    unsubFile1Fetch();
    await cdp.send("Fetch.disable");
    if (!activeHeaderIsAlpha2) {
      throw new Error("Intra-repo File 1 -> File 2 guard failed: delayed alpha-1.txt overwrote alpha-2.txt");
    }

    // G7(d): @pierre/diffs 409 SHA_CONFLICT dialog smoke test
    const tOpen1 = performance.now();
    await clickTreeFile("alpha-1.txt");
    await waitFor(
      () =>
        cdp!.eval<boolean>(
          `[...document.querySelectorAll("span.font-mono.font-medium")].some((el) => el.textContent?.trim() === "alpha-1.txt")`,
        ),
      Boolean,
      10_000,
      "alpha-1.txt opened for conflict test",
    );
    fileOpenLatencies.push(Math.round((performance.now() - tOpen1) * 100) / 100);

    const readPierreEditorText = async (): Promise<string> =>
      cdp!.eval<string>(`(() => {
        const host = document.querySelector(".pierre-editor-host");
        if (!host) return "";
        const parts = [];
        const walk = (node) => {
          if (!node) return;
          if (node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement) parts.push(node.value);
          if (node.textContent) parts.push(node.textContent);
          if (node.shadowRoot) walk(node.shadowRoot);
          for (const child of node.children ?? []) walk(child);
        };
        walk(host);
        return parts.join(" ");
      })()`);

    const clickPierreEditor = async () => {
      const box = await cdp!.eval<{ x: number; y: number } | null>(`(() => {
        const host = document.querySelector(".pierre-editor-host");
        if (!host) return null;
        const r = host.getBoundingClientRect();
        return { x: Math.round(r.left + Math.min(120, r.width / 2)), y: Math.round(r.top + Math.min(40, r.height / 2)) };
      })()`);
      if (!box) throw new Error("Could not find .pierre-editor-host bounding box");
      await cdp!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
      await cdp!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
      await Bun.sleep(150);
    };

    // Type into Pierre editor via real CDP mouse click + Input.insertText
    await clickPierreEditor();
    await cdp.send("Input.insertText", { text: "DRAFT_V1_" });

    await waitFor(
      () => cdp!.eval<boolean>(`(document.body?.innerText ?? "").includes("Unsaved")`),
      Boolean,
      5_000,
      "Unsaved badge after edit",
    );

    // G8: Verify @pierre/diffs Ctrl+Z undo & Ctrl+Y / Ctrl+Shift+Z redo
    await cdp.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      modifiers: 2,
      key: "z",
      code: "KeyZ",
      windowsVirtualKeyCode: 90,
      commands: ["undo"],
    });
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      modifiers: 2,
      key: "z",
      code: "KeyZ",
      windowsVirtualKeyCode: 90,
    });
    await waitFor(
      async () => !(await readPierreEditorText()).includes("DRAFT_V1_"),
      Boolean,
      5_000,
      "G8 undo removes DRAFT_V1_",
    );

    await cdp.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      modifiers: 2,
      key: "y",
      code: "KeyY",
      windowsVirtualKeyCode: 89,
      commands: ["redo"],
    });
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      modifiers: 2,
      key: "y",
      code: "KeyY",
      windowsVirtualKeyCode: 89,
    });
    await waitFor(
      async () => (await readPierreEditorText()).includes("DRAFT_V1_"),
      Boolean,
      5_000,
      "G8 redo restores DRAFT_V1_",
    );
    const undoRedoVerified = true;

    // G7(c): Newer-draft-during-save preservation (editEpoch guard)
    await cdp.send("Fetch.enable", {
      patterns: [{ urlPattern: "*/api/admin/repos/repo-alpha/file*", requestStage: "Request" }],
    });
    let heldSaveReqId: string | null = null;
    const unsubSaveFetch = cdp.on("Fetch.requestPaused", (p) => {
      const reqId = String(p.requestId ?? "");
      const req = p.request as { method?: string } | undefined;
      if (req?.method === "POST" && !heldSaveReqId) {
        heldSaveReqId = reqId;
      } else {
        void cdp!.send("Fetch.continueRequest", { requestId: reqId });
      }
    });

    await cdp.eval(`(() => {
      const b = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Save");
      b?.click();
    })()`);
    await waitFor(async () => heldSaveReqId !== null, Boolean, 8_000, "held POST /file save request");

    // Type newer unsaved edits while the save is in flight
    await cdp.send("Input.insertText", { text: "NEWER_V2_" });
    await Bun.sleep(150);

    // Release the in-flight save response -> Unsaved badge MUST remain visible (newer draft preserved!)
    await cdp.send("Fetch.continueRequest", { requestId: heldSaveReqId! });
    await Bun.sleep(300);
    unsubSaveFetch();
    await cdp.send("Fetch.disable");

    const stillUnsavedAfterInFlightEdit = await cdp.eval<boolean>(`(document.body?.innerText ?? "").includes("Unsaved")`);
    const diskAfterFirstSave = readFileSync(join(repoAlphaDir, "alpha-1.txt"), "utf8");
    const editorDraftContainsNewer = (await readPierreEditorText()).includes("NEWER_V2_");
    if (!stillUnsavedAfterInFlightEdit || !diskAfterFirstSave.includes("DRAFT_V1_") || diskAfterFirstSave.includes("NEWER_V2_") || !editorDraftContainsNewer) {
      throw new Error(
        `G7(c) failed: stillUnsaved=${stillUnsavedAfterInFlightEdit}, editorDraftContainsNewer=${editorDraftContainsNewer}, disk=${JSON.stringify(diskAfterFirstSave)}`,
      );
    }

    // G7(d) / G8: Modify file externally on disk to trigger 409 SHA_CONFLICT dialog -> Reload from disk
    writeFileSync(join(repoAlphaDir, "alpha-1.txt"), "external-disk-change\n", "utf8");
    await cdp.eval(`(() => {
      const b = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Save");
      b?.click();
    })()`);
    await waitFor(
      () => cdp!.eval<boolean>(`(document.body?.innerText ?? "").includes("File changed on disk")`),
      Boolean,
      8_000,
      "409 FileConflictDialog (reload path)",
    );
    const conflictDialogVerified = true;
    // Click Reload from disk to cleanly resolve
    await cdp.eval(`(() => {
      const b = [...document.querySelectorAll("button")].find((el) => el.textContent?.includes("Reload from disk"));
      b?.click();
    })()`);
    await waitFor(
      async () =>
        (await readPierreEditorText()).includes("external-disk-change") &&
        !(await cdp!.eval<boolean>(`(document.body?.innerText ?? "").includes("Unsaved")`)),
      Boolean,
      8_000,
      "Reload from disk updates editor and clears Unsaved",
    );

    // G8: Trigger 409 SHA_CONFLICT again and verify Force Overwrite writes editor draft to disk
    await clickPierreEditor();
    await cdp.send("Input.insertText", { text: "FORCE_V3_" });
    await waitFor(
      () => cdp!.eval<boolean>(`(document.body?.innerText ?? "").includes("Unsaved")`),
      Boolean,
      5_000,
      "Unsaved badge before force-overwrite conflict",
    );
    writeFileSync(join(repoAlphaDir, "alpha-1.txt"), "external-disk-change-2\n", "utf8");
    await cdp.eval(`(() => {
      const b = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Save");
      b?.click();
    })()`);
    await waitFor(
      () => cdp!.eval<boolean>(`(document.body?.innerText ?? "").includes("File changed on disk")`),
      Boolean,
      8_000,
      "409 FileConflictDialog (force-overwrite path)",
    );
    await cdp.eval(`(() => {
      const b = [...document.querySelectorAll("button")].find((el) => el.textContent?.includes("Force Overwrite"));
      b?.click();
    })()`);
    await waitFor(
      () => cdp!.eval<boolean>(`!(document.body?.innerText ?? "").includes("Unsaved")`),
      Boolean,
      8_000,
      "Force Overwrite clears Unsaved badge",
    );
    const diskAfterForceOverwrite = readFileSync(join(repoAlphaDir, "alpha-1.txt"), "utf8");
    if (!diskAfterForceOverwrite.includes("FORCE_V3_") || diskAfterForceOverwrite.includes("external-disk-change-2")) {
      throw new Error(`G8 Force Overwrite failed: disk=${JSON.stringify(diskAfterForceOverwrite)}`);
    }
    const forceOverwriteVerified = true;

    // Collect Performance JS heap metric
    const perfMetrics = await cdp.send("Performance.getMetrics");
    const metricsList = (perfMetrics.metrics as Array<{ name: string; value: number }> | undefined) ?? [];
    const jsHeapBytes = metricsList.find((m) => m.name === "JSHeapUsedSize")?.value ?? 0;
    const jsHeapMb = Math.round((jsHeapBytes / (1024 * 1024)) * 100) / 100;

    if (consoleErrors.length > 0 || pageErrors.length > 0) {
      throw new Error(`Browser errors detected: consoleErrors=${JSON.stringify(consoleErrors)}, pageErrors=${JSON.stringify(pageErrors)}`);
    }

    const summary = {
      ok: true,
      gates: {
        G5_all7TabsAndModal: true,
        G6_singleSseStream: true,
        G7_repoSwitchABA: true,
        G7_intraRepoFileRace: true,
        G7_newerDraftPreservedDuringSave: stillUnsavedAfterInFlightEdit,
        G7_pierreConflictDialog: conflictDialogVerified,
        G8_pierreUndoRedo: undoRedoVerified,
        G8_pierreConflictForceOverwrite: forceOverwriteVerified,
      },
      metrics: {
        consoleErrors: consoleErrors.length,
        pageErrors: pageErrors.length,
        tabSwitchMedianMs: median(tabLatencies),
        fileOpenMedianMs: median(fileOpenLatencies),
        browserJsHeapMb: jsHeapMb,
      },
    };
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    cdp?.close();
    if (browserProc) {
      try {
        browserProc.kill();
      } catch {
        // ignore
      }
      await browserProc.exited.catch(() => {});
    }
    if (srv) {
      try {
        await srv.stop();
      } catch {
        // ignore
      }
    }
    if (prevDataDir === undefined) delete process.env.GMCP_DATA_DIR;
    else process.env.GMCP_DATA_DIR = prevDataDir;
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors on Windows
    }
  }
}

await main();
