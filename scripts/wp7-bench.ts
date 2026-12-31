/**
 * WP7-D Unified Isolated Compiled-Binary & WebUI Benchmark (`G12`)
 *
 * Usage:
 *   bun run scripts/wp7-bench.ts --exe <path-to-gmcp.exe> [--label post-wp7] [--out <report.json>]
 *
 * Runs an identical isolated workload:
 *   - Temp GMCP_DATA_DIR, ephemeral 127.0.0.1 port, stripped supervisor env
 *   - Verifies autoStartTailscaleFunnel === false via GET /api/admin/state
 *   - Measures coldStartupMs, idleRamMb, activeRamMb, restartMs, shutdownMs, orphans
 *   - Registers 2 isolated temp Git repos (repo-alpha with 5 root files, repo-beta)
 *   - Executes 40 batched Admin API calls
 *   - Opens headless Edge/Chrome over raw CDP (--no-sandbox, isolated --user-data-dir)
 *     and measures 10 repo-alpha <-> repo-beta switches, 5 Pierre FileViewer opens,
 *     and JSHeapUsedSize (browserJsHeapMb)
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
      }
    };
  }

  static async connect(wsUrl: string): Promise<SimpleCdpSession> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolveOk, reject) => {
      ws.onopen = () => resolveOk();
      ws.onerror = () => reject(new Error(`Failed to open CDP WebSocket: ${wsUrl}`));
    });
    return new SimpleCdpSession(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolveOk, reject) => {
      this.pending.set(id, { resolve: resolveOk, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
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
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

function parseArg(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  if (idx === -1) return undefined;
  return process.argv[idx + 1];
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
  throw new Error("No Chrome or Edge executable found.");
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
  run(["config", "user.email", "wp7-bench@local.test"]);
  run(["config", "user.name", "WP7 Bench"]);
  run(["add", "-A"]);
  run(["commit", "-m", "initial commit"]);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? Math.round(sorted[mid]! * 100) / 100 : Math.round(((sorted[mid - 1]! + sorted[mid]!) / 2) * 100) / 100;
}

function p95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return Math.round(sorted[idx]! * 100) / 100;
}

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, timeoutMs = 15_000, label = "condition"): Promise<T> {
  const start = Date.now();
  let last!: T;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (pred(last)) return last;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label} (last=${JSON.stringify(last)})`);
}

function getProcessTreeRamMb(rootPid: number): { ramMb: number; count: number } {
  const script = `
    $root = ${rootPid}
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
    Write-Output "$cnt|$([math]::Round($sum / 1MB, 2))"
  `;
  const res = Bun.spawnSync(["pwsh", "-NoProfile", "-Command", script], { stdout: "pipe", stderr: "pipe" });
  const text = res.stdout.toString().trim();
  const [cntStr, mbStr] = text.split("|");
  const count = Number(cntStr);
  const ramMb = Number(mbStr);
  if (!Number.isFinite(count) || !Number.isFinite(ramMb)) {
    return { ramMb: 0, count: 0 };
  }
  return { ramMb, count };
}

function buildCleanEnv(dataDir: string, port: number): Record<string, string> {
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

async function readAdminTokenFromDataDir(dataDir: string): Promise<string> {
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

async function main() {
  const exeArg = parseArg("--exe");
  if (!exeArg) {
    throw new Error("Missing required --exe <path-to-gmcp.exe>");
  }
  const exePath = resolve(exeArg);
  if (!existsSync(exePath)) {
    throw new Error(`Executable not found: ${exePath}`);
  }
  const label = parseArg("--label") ?? "unnamed";
  const outPath = parseArg("--out");

  const hashBytes = await Bun.file(exePath).arrayBuffer();
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(new Uint8Array(hashBytes));
  const exeSha256 = hasher.digest("hex").toUpperCase();
  const exeSizeMb = Math.round((hashBytes.byteLength / (1024 * 1024)) * 100) / 100;

  const workDir = mkdtempSync(join(tmpdir(), "gmcp-wp7-bench-"));
  const dataDir = join(workDir, "data");
  const profileDir = join(workDir, "browser-profile");
  const repoAlphaDir = join(workDir, "repo-alpha");
  const repoBetaDir = join(workDir, "repo-beta");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });

  initGitRepo(repoAlphaDir, {
    "README.md": "# Repo Alpha\nBench fixture.\n",
    "file-1.ts": "export const one = 1;\n",
    "file-2.ts": "export const two = 2;\n",
    "file-3.ts": "export const three = 3;\n",
    "file-4.ts": "export const four = 4;\n",
  });
  initGitRepo(repoBetaDir, {
    "README.md": "# Repo Beta\nBench fixture.\n",
  });

  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = probe.port;
  await probe.stop(true);
  const baseUrl = `http://127.0.0.1:${port}`;

  let serverProc: Bun.Subprocess | null = null;
  let browserProc: Bun.Subprocess | null = null;
  let cdp: SimpleCdpSession | null = null;

  try {
    const tSpawn = performance.now();
    serverProc = Bun.spawn([exePath], {
      cwd: workDir,
      env: buildCleanEnv(dataDir, port),
      stdout: "ignore",
      stderr: "ignore",
    });

    const health1 = await waitFor(
      async () => {
        try {
          const r = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
          if (!r.ok) return null;
          return (await r.json()) as { ok?: boolean; instanceId?: string };
        } catch {
          return null;
        }
      },
      (v) => v?.ok === true && typeof v.instanceId === "string",
      15_000,
      "GET /health HTTP 200",
    );
    const coldStartupMs = Math.round(performance.now() - tSpawn);
    const instanceIdBefore = health1!.instanceId!;

    await Bun.sleep(2000);
    const idleTree = getProcessTreeRamMb(serverProc.pid);

    const adminToken = await readAdminTokenFromDataDir(dataDir);
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    const stateRes = await fetch(`${baseUrl}/api/admin/state`, { headers: authHeaders });
    if (!stateRes.ok) throw new Error(`/api/admin/state failed: ${stateRes.status}`);
    const stateJson = (await stateRes.json()) as { config?: { autoStartTailscaleFunnel?: boolean } };
    if (stateJson.config?.autoStartTailscaleFunnel !== false) {
      throw new Error(`Expected autoStartTailscaleFunnel === false, got ${String(stateJson.config?.autoStartTailscaleFunnel)}`);
    }

    for (const repo of [
      { id: "repo-alpha", name: "Repo Alpha", path: repoAlphaDir },
      { id: "repo-beta", name: "Repo Beta", path: repoBetaDir },
    ]) {
      const r = await fetch(`${baseUrl}/api/admin/repos`, {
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
      if (!r.ok) throw new Error(`Failed to register ${repo.id}: ${r.status}`);
    }

    // 40 batched Admin API calls
    const endpoints = [
      "/api/admin/state",
      "/api/admin/repos/repo-alpha/files?path=.",
      "/api/admin/repos/repo-alpha/file?path=README.md",
      "/api/admin/repos/repo-alpha/git/status",
      "/api/admin/repos/repo-alpha/git/changes",
      "/api/admin/storage/status",
      "/api/admin/repos/repo-beta/files?path=.",
      "/api/admin/repos/repo-beta/git/status",
    ];
    for (let batch = 0; batch < 5; batch++) {
      await Promise.all(
        endpoints.map((ep) => fetch(`${baseUrl}${ep}`, { headers: authHeaders }).then((r) => r.text())),
      );
    }

    // Launch isolated headless Edge/Chrome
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
    cdp = await SimpleCdpSession.connect(targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)!.webSocketDebuggerUrl!);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Performance.enable");

    await cdp.send("Page.navigate", { url: `${baseUrl}/admin/repos/repo-alpha` });
    await waitFor(
      () => cdp!.eval<boolean>(`(document.body?.innerText ?? "").includes("Repo Alpha") && (document.body?.innerText ?? "").includes("README.md")`),
      Boolean,
      15_000,
      "Repo Alpha workspace render",
    );

    // 10 repo-alpha <-> repo-beta switches
    const repoSwitchSamples: number[] = [];
    for (let i = 0; i < 10; i++) {
      const targetId = i % 2 === 0 ? "repo-beta" : "repo-alpha";
      const targetName = i % 2 === 0 ? "Repo Beta" : "Repo Alpha";
      const t0 = performance.now();
      await cdp.eval(`window.history.pushState(null, "", "/admin/repos/${targetId}"); window.dispatchEvent(new PopStateEvent("popstate"));`);
      await waitFor(
        () => cdp!.eval<boolean>(`(document.body?.innerText ?? "").includes(${JSON.stringify(targetName)})`),
        Boolean,
        10_000,
        `switch to ${targetId}`,
      );
      repoSwitchSamples.push(Math.round((performance.now() - t0) * 100) / 100);
    }

    // Wait for Repo Alpha FileTree to finish loading after the repo-switch loop
    await waitFor(
      () => cdp!.eval<boolean>(`(document.body?.innerText ?? "").includes("file-1.ts")`),
      Boolean,
      10_000,
      "Repo Alpha FileTree load",
    );

    // 5 Pierre FileViewer opens in repo-alpha
    const fileNames = ["README.md", "file-1.ts", "file-2.ts", "file-3.ts", "file-4.ts"];
    const fileOpenSamples: number[] = [];
    for (const fileName of fileNames) {
      const t0 = performance.now();
      const clicked = await cdp.eval<boolean>(`(() => {
        const b = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim().startsWith(${JSON.stringify(fileName)}));
        if (!b) return false;
        b.click();
        return true;
      })()`);
      if (!clicked) throw new Error(`FileTree entry not found: ${fileName}`);
      await waitFor(
        () =>
          cdp!.eval<boolean>(
            `[...document.querySelectorAll("span.font-mono.font-medium")].some((el) => el.textContent?.trim() === ${JSON.stringify(fileName)}) && (document.body?.innerText ?? "").includes("Ln 1, Col 1")`,
          ),
        Boolean,
        10_000,
        `Pierre FileViewer open ${fileName}`,
      );
      fileOpenSamples.push(Math.round((performance.now() - t0) * 100) / 100);
    }

    const perfMetrics = await cdp.send("Performance.getMetrics");
    const metricsList = (perfMetrics.metrics as Array<{ name: string; value: number }> | undefined) ?? [];
    const jsHeapBytes = metricsList.find((m) => m.name === "JSHeapUsedSize")?.value ?? 0;
    const browserJsHeapMb = Math.round((jsHeapBytes / (1024 * 1024)) * 100) / 100;
    const activeTree = getProcessTreeRamMb(serverProc.pid);

    // Restart timing
    const tRestart = performance.now();
    await fetch(`${baseUrl}/api/admin/server/restart`, { method: "POST", headers: authHeaders });
    const health2 = await waitFor(
      async () => {
        try {
          const r = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
          if (!r.ok) return null;
          return (await r.json()) as { ok?: boolean; instanceId?: string };
        } catch {
          return null;
        }
      },
      (v) => v?.ok === true && typeof v.instanceId === "string" && v.instanceId !== instanceIdBefore,
      15_000,
      "restart new instanceId",
    );
    const restartMs = Math.round(performance.now() - tRestart);
    const instanceIdAfter = health2!.instanceId!;

    // Shutdown timing
    const tStop = performance.now();
    await fetch(`${baseUrl}/api/admin/server/stop`, { method: "POST", headers: authHeaders }).catch(() => {});
    const exitCode = await Promise.race([
      serverProc.exited,
      Bun.sleep(10_000).then(() => -999),
    ]);
    const shutdownMs = Math.round(performance.now() - tStop);
    await Bun.sleep(500);
    const postStopTree = getProcessTreeRamMb(serverProc.pid);
    serverProc = null;

    const report = {
      label,
      recordedAt: new Date().toISOString(),
      exePath,
      exeSizeMb,
      exeSha256,
      port,
      instanceIdBefore,
      instanceIdAfter,
      autoStartTailscaleFunnel: false,
      metrics: {
        coldStartupMs,
        idleRamMb: idleTree.ramMb,
        idleProcCount: idleTree.count,
        activeRamMb: activeTree.ramMb,
        activeProcCount: activeTree.count,
        restartMs,
        shutdownMs,
        exitCode,
        orphans: postStopTree.count,
        webuiTabSwitchMedianMs: median(repoSwitchSamples),
        webuiTabSwitchP95Ms: p95(repoSwitchSamples),
        webuiFileOpenMedianMs: median(fileOpenSamples),
        webuiFileOpenP95Ms: p95(fileOpenSamples),
        browserJsHeapMb,
      },
      samples: {
        repoSwitchSamples,
        fileOpenSamples,
      },
    };

    const jsonText = JSON.stringify(report, null, 2);
    if (outPath) {
      writeFileSync(resolve(outPath), `${jsonText}\n`, "utf8");
    }
    console.log(jsonText);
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
    if (serverProc) {
      try {
        serverProc.kill();
      } catch {
        // ignore
      }
      await serverProc.exited.catch(() => {});
    }
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore Windows temp cleanup locks
    }
  }
}

await main();
