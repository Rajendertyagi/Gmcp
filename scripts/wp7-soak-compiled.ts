/**
 * WP7-D Gate G13a-1 — Isolated Compiled-Binary & Real-Browser Soak Harness (default: 4 hours)
 *
 * Spawns an isolated compiled gmcp.exe with temp GMCP_DATA_DIR, ephemeral port,
 * autoStartTailscaleFunnel: false, isolated temp Git repos, and an isolated
 * headless Chrome/Edge browser profile reusing scripts/wp7-cdp-shared.ts.
 *
 * On every tick:
 *   - Performs real browser SPA navigation between repo-alpha and repo-beta
 *   - Clicks an inspector tab (Goals / Diffs / File) and opens a real file in Pierre FileViewer
 *   - Captures post-GC browser metrics (JSHeapUsedSize, Nodes, JSEventListeners)
 *   - Checks /api/admin/storage/status (structured JSON on HTTP 200 and non-2xx)
 *   - Checks /api/admin/repos/repo-alpha/file and git/status
 *   - Records dbBytes and walBytes (from API and disk) without forcing checkpoints
 *   - Exercises bounded SQLite write + delete mutations (caps synthetic soak goals)
 *   - Tracks server process-tree RSS (MiB) and process count
 *
 * Usage:
 *   bun run scripts/wp7-soak-compiled.ts --exe <path-to-gmcp.exe> [--duration-ms 14400000] [--sample-interval-ms 30000] [--out <report.json>]
 */

import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildCleanEnv,
  collectPostGcMetrics,
  computeQuarterDrift,
  connectPageCdp,
  fetchWithTimeout,
  formatBinarySize,
  getProcessTreeRamMiB,
  initGitRepo,
  launchIsolatedBrowser,
  parseCliArg,
  readAdminTokenFromDataDir,
  SimpleCdpSession,
  waitFor,
  type ProcessTreeMeasurementMode,
} from "./wp7-cdp-shared.ts";

const MIB = 1024 * 1024;
const SQLITE_ERROR_RE = /SQLITE_BUSY|database is locked|SQLITE_CORRUPT|WAL/i;

export interface SoakThresholds {
  maxServerRamMiB: number;
  maxServerRamDriftMiB: number;
  maxBrowserJsHeapMiB: number;
  maxBrowserJsHeapDriftMiB: number;
  maxBrowserNodesDrift: number;
  maxBrowserListenersDrift: number;
  maxDbBytes: number;
  maxDbGrowthBytes: number;
  maxWalBytes: number;
  minDriftSampleCount: number;
}

export const SOAK_THRESHOLDS: SoakThresholds = {
  maxServerRamMiB: 250,
  maxServerRamDriftMiB: 25,
  maxBrowserJsHeapMiB: 60,
  maxBrowserJsHeapDriftMiB: 15,
  maxBrowserNodesDrift: 500,
  maxBrowserListenersDrift: 50,
  maxDbBytes: 10 * MIB,
  maxDbGrowthBytes: 2 * MIB,
  maxWalBytes: 16 * MIB,
  minDriftSampleCount: 8,
};

export interface SoakSample {
  tick: number;
  elapsedMs: number;
  serverRamMiB: number;
  procCount: number;
  procMeasurementMode: ProcessTreeMeasurementMode;
  browserJsHeapMiB: number;
  browserNodes: number;
  browserEventListeners: number;
  gcCollected: boolean;
  dbBytes: number;
  walBytes: number;
  diskDbBytes: number;
  diskWalBytes: number;
  repoVisited: string;
  tabClicked: string;
  fileOpened: boolean;
  ok: boolean;
  error?: string;
}

export interface StorageStatusCheckResult {
  ok: boolean;
  walError: boolean;
  apiError: boolean;
  dbBytes: number;
  walBytes: number;
  reasons: string[];
}

export function detectStorageStatusErrors(
  httpOk: boolean,
  httpStatus: number,
  rawBody: string,
): StorageStatusCheckResult {
  const reasons: string[] = [];
  let walError = false;
  let apiError = false;
  let dbBytes = 0;
  let walBytes = 0;

  if (!httpOk) {
    apiError = true;
    reasons.push(`HTTP ${httpStatus}`);
    if (SQLITE_ERROR_RE.test(rawBody)) {
      walError = true;
      reasons.push("SQLite/WAL error text in non-2xx response");
    }
    return { ok: false, walError, apiError, dbBytes, walBytes, reasons };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    apiError = true;
    reasons.push("invalid JSON from storage/status");
    return { ok: false, walError, apiError, dbBytes, walBytes, reasons };
  }

  if (typeof parsed.dbBytes === "number" && Number.isFinite(parsed.dbBytes)) dbBytes = parsed.dbBytes;
  if (typeof parsed.walBytes === "number" && Number.isFinite(parsed.walBytes)) walBytes = parsed.walBytes;

  if (parsed.ok !== true) {
    apiError = true;
    reasons.push(`storage/status ok=${String(parsed.ok)}`);
  }
  if (parsed.backend !== "sqlite") {
    apiError = true;
    reasons.push(`unexpected backend=${String(parsed.backend)}`);
  }
  if (typeof parsed.backupsError === "string" && parsed.backupsError.length > 0) {
    walError = true;
    reasons.push(`backupsError=${parsed.backupsError}`);
  }
  if (typeof parsed.error === "string" && parsed.error.length > 0) {
    apiError = true;
    if (SQLITE_ERROR_RE.test(parsed.error)) walError = true;
    reasons.push(`error=${parsed.error}`);
  }

  const journals = parsed.journals as Record<string, unknown> | undefined;
  if (journals) {
    if (journals.restoreJournalPresent === true) {
      walError = true;
      reasons.push("unresolved restore journal");
    }
    if (journals.resetJournalPresent === true) {
      walError = true;
      reasons.push("unresolved reset journal");
    }
    if (journals.migrationJournalPresent === true) {
      walError = true;
      reasons.push("unresolved migration journal");
    }
  }

  const maintenance = parsed.maintenance as Record<string, unknown> | undefined;
  if (maintenance && maintenance.hasUnresolvedJournals === true) {
    walError = true;
    reasons.push("maintenance.hasUnresolvedJournals=true");
  }

  return {
    ok: !walError && !apiError,
    walError,
    apiError,
    dbBytes,
    walBytes,
    reasons,
  };
}

export interface SoakEvaluationInput {
  samples: SoakSample[];
  walErrors: number;
  apiErrors: number;
  browserErrors: number;
  exitCode: number;
  orphans: number;
  thresholds?: SoakThresholds;
  durationTargetMs?: number;
  durationActualMs?: number;
  minCompletionRatio?: number;
  requireProcessTree?: boolean;
  expectedMinProcCount?: number;
  goalCleanupVerified?: boolean;
  postStopProcMode?: ProcessTreeMeasurementMode;
}

export interface SoakEvaluationResult {
  ok: boolean;
  failures: string[];
  stats: {
    maxServerRamMiB: number;
    serverRamDriftMiB: number;
    maxBrowserJsHeapMiB: number;
    browserJsHeapDriftMiB: number;
    browserNodesDrift: number;
    browserListenersDrift: number;
    maxDbBytes: number;
    dbGrowthBytes: number;
    maxWalBytes: number;
    failedSamples: number;
    gcFailedSamples: number;
    missingMetricSamples: number;
    nonTreeSamples: number;
    driftChecked: boolean;
  };
}

export function evaluateSoakReport(input: SoakEvaluationInput): SoakEvaluationResult {
  const t = input.thresholds ?? SOAK_THRESHOLDS;
  const { samples } = input;
  const failures: string[] = [];
  const requireProcessTree = input.requireProcessTree ?? true;
  const expectedMinProcCount = input.expectedMinProcCount ?? 2;
  const minCompletionRatio = input.minCompletionRatio ?? 0.9;

  const failedSamples = samples.filter((s) => !s.ok).length;
  const gcFailedSamples = samples.filter((s) => !s.gcCollected).length;
  const missingMetricSamples = samples.filter(
    (s) =>
      !Number.isFinite(s.serverRamMiB) ||
      s.serverRamMiB <= 0 ||
      !Number.isFinite(s.procCount) ||
      s.procCount < expectedMinProcCount ||
      !Number.isFinite(s.browserJsHeapMiB) ||
      s.browserJsHeapMiB <= 0 ||
      !Number.isFinite(s.browserNodes) ||
      s.browserNodes <= 0 ||
      !Number.isFinite(s.dbBytes) ||
      s.dbBytes <= 0 ||
      !Number.isFinite(s.diskDbBytes) ||
      s.diskDbBytes <= 0,
  ).length;
  const nonTreeSamples = requireProcessTree
    ? samples.filter((s) => s.procMeasurementMode !== "tree").length
    : 0;

  const maxServerRamMiB = samples.reduce((m, s) => Math.max(m, s.serverRamMiB), 0);
  const maxBrowserJsHeapMiB = samples.reduce((m, s) => Math.max(m, s.browserJsHeapMiB), 0);
  const maxDbBytes = samples.reduce((m, s) => Math.max(m, s.dbBytes, s.diskDbBytes), 0);
  const maxWalBytes = samples.reduce((m, s) => Math.max(m, s.walBytes, s.diskWalBytes), 0);

  const firstDbBytes = samples.length > 0 ? Math.max(samples[0]!.dbBytes, samples[0]!.diskDbBytes) : 0;
  const lastDbBytes = samples.length > 0 ? Math.max(samples.at(-1)!.dbBytes, samples.at(-1)!.diskDbBytes) : 0;
  const dbGrowthBytes = Math.max(0, lastDbBytes - firstDbBytes);

  const driftChecked = samples.length >= t.minDriftSampleCount;
  const serverRamDriftMiB = driftChecked ? computeQuarterDrift(samples.map((s) => s.serverRamMiB)) : 0;
  const browserJsHeapDriftMiB = driftChecked ? computeQuarterDrift(samples.map((s) => s.browserJsHeapMiB)) : 0;
  const browserNodesDrift = driftChecked ? computeQuarterDrift(samples.map((s) => s.browserNodes)) : 0;
  const browserListenersDrift = driftChecked ? computeQuarterDrift(samples.map((s) => s.browserEventListeners)) : 0;

  if (samples.length === 0) failures.push("no soak samples collected");
  if (failedSamples > 0) failures.push(`failedSamples=${failedSamples} (expected 0)`);
  if (gcFailedSamples > 0) failures.push(`gcFailedSamples=${gcFailedSamples} (expected 0)`);
  if (missingMetricSamples > 0) failures.push(`missingMetricSamples=${missingMetricSamples} (expected 0)`);
  if (nonTreeSamples > 0) failures.push(`nonTreeSamples=${nonTreeSamples} (expected full process-tree measurement)`);
  if (input.goalCleanupVerified !== true) failures.push(`goalCleanupVerified=${String(input.goalCleanupVerified)} (expected true)`);
  if (input.postStopProcMode !== undefined && input.postStopProcMode !== "gone") failures.push(`postStopProcMode=${input.postStopProcMode} (expected gone)`);
  if (typeof input.durationTargetMs === "number" && input.durationTargetMs >= 4 * 60 * 60 * 1000 && input.postStopProcMode !== "gone") failures.push(`postStopProcMode=${String(input.postStopProcMode)} (expected gone for 4h soak)`);

  if (typeof input.durationTargetMs === "number" && input.durationTargetMs > 0) {
    const actual = input.durationActualMs ?? samples.at(-1)?.elapsedMs ?? 0;
    const minRequiredMs = input.durationTargetMs * minCompletionRatio;
    if (actual < minRequiredMs) {
      failures.push(`incompleteRun durationActualMs=${actual} < ${Math.round(minRequiredMs)} (target=${input.durationTargetMs})`);
    }
    if (input.durationTargetMs >= 4 * 60 * 60 * 1000 && samples.length < t.minDriftSampleCount) {
      failures.push(`sampleCount=${samples.length} < minDriftSampleCount=${t.minDriftSampleCount} for 4h soak`);
    }
  }

  if (input.walErrors > 0) failures.push(`walErrors=${input.walErrors} (expected 0)`);
  if (input.apiErrors > 0) failures.push(`apiErrors=${input.apiErrors} (expected 0)`);
  if (input.browserErrors > 0) failures.push(`browserErrors=${input.browserErrors} (expected 0)`);
  if (input.exitCode !== 0) failures.push(`exitCode=${input.exitCode} (expected 0)`);
  if (input.orphans > 0) failures.push(`orphans=${input.orphans} (expected 0)`);

  if (maxServerRamMiB > t.maxServerRamMiB) {
    failures.push(`maxServerRamMiB=${maxServerRamMiB} > ${t.maxServerRamMiB}`);
  }
  if (driftChecked && serverRamDriftMiB > t.maxServerRamDriftMiB) {
    failures.push(`serverRamDriftMiB=${serverRamDriftMiB} > ${t.maxServerRamDriftMiB}`);
  }
  if (maxBrowserJsHeapMiB > t.maxBrowserJsHeapMiB) {
    failures.push(`maxBrowserJsHeapMiB=${maxBrowserJsHeapMiB} > ${t.maxBrowserJsHeapMiB}`);
  }
  if (driftChecked && browserJsHeapDriftMiB > t.maxBrowserJsHeapDriftMiB) {
    failures.push(`browserJsHeapDriftMiB=${browserJsHeapDriftMiB} > ${t.maxBrowserJsHeapDriftMiB}`);
  }
  if (driftChecked && browserNodesDrift > t.maxBrowserNodesDrift) {
    failures.push(`browserNodesDrift=${browserNodesDrift} > ${t.maxBrowserNodesDrift}`);
  }
  if (driftChecked && browserListenersDrift > t.maxBrowserListenersDrift) {
    failures.push(`browserListenersDrift=${browserListenersDrift} > ${t.maxBrowserListenersDrift}`);
  }
  if (maxDbBytes > t.maxDbBytes) {
    failures.push(`maxDbBytes=${maxDbBytes} > ${t.maxDbBytes}`);
  }
  if (dbGrowthBytes > t.maxDbGrowthBytes) {
    failures.push(`dbGrowthBytes=${dbGrowthBytes} > ${t.maxDbGrowthBytes}`);
  }
  if (maxWalBytes > t.maxWalBytes) {
    failures.push(`maxWalBytes=${maxWalBytes} > ${t.maxWalBytes}`);
  }

  return {
    ok: failures.length === 0,
    failures,
    stats: {
      maxServerRamMiB,
      serverRamDriftMiB,
      maxBrowserJsHeapMiB,
      browserJsHeapDriftMiB,
      browserNodesDrift,
      browserListenersDrift,
      maxDbBytes,
      dbGrowthBytes,
      maxWalBytes,
      failedSamples,
      gcFailedSamples,
      missingMetricSamples,
      nonTreeSamples,
      driftChecked,
    },
  };
}

function getFileBytesOrZero(filePath: string): number {
  try {
    const st = lstatSync(filePath);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

async function main() {
  const exeArg = parseCliArg("--exe");
  if (!exeArg) throw new Error("Missing required --exe <path-to-gmcp.exe>");
  const exePath = resolve(exeArg);
  if (!existsSync(exePath)) throw new Error(`Executable not found: ${exePath}`);
  const durationMs = Math.max(1_000, Number(parseCliArg("--duration-ms") ?? String(4 * 60 * 60 * 1000)));
  const sampleIntervalMs = Math.max(500, Number(parseCliArg("--sample-interval-ms") ?? "30000"));
  const outPath = parseCliArg("--out");

  const hashBytes = await Bun.file(exePath).arrayBuffer();
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(new Uint8Array(hashBytes));
  const exeSha256 = hasher.digest("hex").toUpperCase();
  const exeSize = formatBinarySize(hashBytes.byteLength);

  const workDir = mkdtempSync(join(tmpdir(), "gmcp-wp7-soak-"));
  const dataDir = join(workDir, "data");
  const profileDir = join(workDir, "browser-profile");
  const repoAlphaDir = join(workDir, "repo-alpha");
  const repoBetaDir = join(workDir, "repo-beta");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });
  initGitRepo(repoAlphaDir, { "README.md": "# Soak Alpha\n", "notes.md": "initial notes\n" }, "WP7 Soak");
  initGitRepo(repoBetaDir, { "README.md": "# Soak Beta\n" }, "WP7 Soak");

  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = probe.port;
  await probe.stop(true);
  const baseUrl = `http://127.0.0.1:${port}`;

  let serverProc: Bun.Subprocess | null = null;
  let browserProc: Bun.Subprocess | null = null;
  let cdp: SimpleCdpSession | null = null;
  const samples: SoakSample[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  let walErrors = 0;
  let apiErrors = 0;

  try {
    serverProc = Bun.spawn([exePath], {
      cwd: workDir,
      env: buildCleanEnv(dataDir, port!),
      stdout: "ignore",
      stderr: "ignore",
    });
    await waitFor(
      async () => {
        try {
          const r = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
          return r.ok;
        } catch {
          return false;
        }
      },
      Boolean,
      15_000,
      "GET /health",
    );

    const adminToken = await readAdminTokenFromDataDir(dataDir);
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    const stateRes = await fetchWithTimeout(`${baseUrl}/api/admin/state`, { headers: authHeaders }, 10_000);
    const stateJson = (await stateRes.json()) as { config?: { autoStartTailscaleFunnel?: boolean } };
    if (stateJson.config?.autoStartTailscaleFunnel !== false) {
      throw new Error(`Expected autoStartTailscaleFunnel === false, got ${String(stateJson.config?.autoStartTailscaleFunnel)}`);
    }

    for (const repo of [
      { id: "repo-alpha", name: "Repo Alpha", path: repoAlphaDir },
      { id: "repo-beta", name: "Repo Beta", path: repoBetaDir },
    ]) {
      const r = await fetchWithTimeout(
        `${baseUrl}/api/admin/repos`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            action: "upsert",
            repo: { id: repo.id, name: repo.name, path: repo.path, enabled: true, profile: "standard", allowWrite: true, allowShell: false },
          }),
        },
        10_000,
      );
      if (!r.ok) throw new Error(`Failed to add ${repo.id}: ${r.status}`);
    }

    // Launch isolated headless browser via shared CDP helper
    browserProc = launchIsolatedBrowser(profileDir);
    cdp = await connectPageCdp(profileDir);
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
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Performance.enable");

    await cdp.send("Page.navigate", { url: `${baseUrl}/admin/repos/repo-alpha` });
    await waitFor(
      () => cdp!.eval<boolean>(`(document.body?.innerText ?? "").includes("Repo Alpha") && (document.body?.innerText ?? "").includes("README.md")`),
      Boolean,
      15_000,
      "initial Repo Alpha render",
    );

    const dbPath = join(dataDir, "gmcp.sqlite");
    const walPath = `${dbPath}-wal`;
    const tabCycle = ["Goals", "Diffs", "File"] as const;
    const start = Date.now();
    let tick = 0;
    let lastGoalId: string | null = null;

    while (Date.now() - start < durationMs) {
      tick += 1;
      let sampleOk = true;
      const errParts: string[] = [];
      const targetRepoId = tick % 2 === 1 ? "repo-beta" : "repo-alpha";
      const targetRepoName = tick % 2 === 1 ? "Repo Beta" : "Repo Alpha";
      const tabLabel = tabCycle[(tick - 1) % tabCycle.length]!;
      let fileOpened = false;
      let dbBytes = 0;
      let walBytes = 0;

      // 1. Real browser interaction: switch repo, click tab, open file in Pierre FileViewer
      try {
        await cdp.eval(
          `window.history.pushState(null, "", "/admin/repos/${targetRepoId}"); window.dispatchEvent(new PopStateEvent("popstate"));`,
        );
        await waitFor(
          () => cdp!.eval<boolean>(`(document.body?.innerText ?? "").includes(${JSON.stringify(targetRepoName)})`),
          Boolean,
          10_000,
          `switch to ${targetRepoId}`,
        );
        const tabClickedOk = await waitFor(
          () =>
            cdp!.eval<boolean>(`(() => {
              const b = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim().startsWith(${JSON.stringify(tabLabel)}));
              if (!b) return false;
              b.click();
              return true;
            })()`),
          Boolean,
          5_000,
          `tab button clickable: ${tabLabel}`,
        );
        if (!tabClickedOk) {
          throw new Error(`Tab button not found: ${tabLabel}`);
        }
        if (targetRepoId === "repo-alpha" && tabLabel === "File") {
          const fileName = tick % 4 === 0 ? "notes.md" : "README.md";
          const clicked = await waitFor(
            () =>
              cdp!.eval<boolean>(`(() => {
                const b = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim().startsWith(${JSON.stringify(fileName)}));
                if (!b) return false;
                b.click();
                return true;
              })()`),
            Boolean,
            5_000,
            `FileTree entry clickable: ${fileName}`,
          );
          if (!clicked) {
            throw new Error(`FileTree entry not found: ${fileName}`);
          }
          await waitFor(
            () =>
              cdp!.eval<boolean>(
                `[...document.querySelectorAll("span.font-mono.font-medium")].some((el) => el.textContent?.trim() === ${JSON.stringify(fileName)})`,
              ),
            Boolean,
            10_000,
            `open ${fileName}`,
          );
          fileOpened = true;
        }
      } catch (err) {
        sampleOk = false;
        errParts.push(`browser: ${err instanceof Error ? err.message : String(err)}`);
      }

      // 2. Collect post-GC browser metrics
      let postGc = { jsHeapMiB: 0, nodes: 0, jsEventListeners: 0, gcCollected: false };
      try {
        postGc = await collectPostGcMetrics(cdp);
        if (!postGc.gcCollected) {
          sampleOk = false;
          errParts.push("cdpMetrics: HeapProfiler.collectGarbage failed");
        }
      } catch (err) {
        sampleOk = false;
        errParts.push(`cdpMetrics: ${err instanceof Error ? err.message : String(err)}`);
      }

      // 3. Backend API + structured storage/status + bounded SQLite write/delete check (with bounded timeouts)
      try {
        const [storageRes, fileRes, gitRes] = await Promise.all([
          fetchWithTimeout(`${baseUrl}/api/admin/storage/status`, { headers: authHeaders }, 10_000),
          fetchWithTimeout(`${baseUrl}/api/admin/repos/repo-alpha/file?path=README.md`, { headers: authHeaders }, 10_000),
          fetchWithTimeout(`${baseUrl}/api/admin/repos/repo-alpha/git/status`, { headers: authHeaders }, 10_000),
        ]);
        const storageBody = await storageRes.text();
        const storageCheck = detectStorageStatusErrors(storageRes.ok, storageRes.status, storageBody);
        dbBytes = storageCheck.dbBytes;
        walBytes = storageCheck.walBytes;
        if (storageCheck.walError) walErrors += 1;
        if (storageCheck.apiError) apiErrors += 1;
        if (!storageCheck.ok) {
          sampleOk = false;
          errParts.push(`storage/status: ${storageCheck.reasons.join("; ")}`);
        }
        if (!fileRes.ok || !gitRes.ok) {
          apiErrors += 1;
          sampleOk = false;
          errParts.push(`file=${fileRes.status} git=${gitRes.status}`);
        }

        // Bounded SQLite write + verified delete cycle (keeps synthetic soak row count steady)
        if (lastGoalId) {
          const delRes = await fetchWithTimeout(
            `${baseUrl}/api/admin/repos/repo-alpha/goals`,
            {
              method: "POST",
              headers: authHeaders,
              body: JSON.stringify({ action: "delete", id: lastGoalId }),
            },
            10_000,
          );
          if (!delRes.ok) {
            apiErrors += 1;
            sampleOk = false;
            errParts.push(`goal delete=${delRes.status}`);
          } else {
            lastGoalId = null;
          }
        }
        const goalRes = await fetchWithTimeout(
          `${baseUrl}/api/admin/repos/repo-alpha/goals`,
          {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ action: "add", title: `soak-tick-${tick}` }),
          },
          10_000,
        );
        if (!goalRes.ok) {
          apiErrors += 1;
          sampleOk = false;
          errParts.push(`goal add=${goalRes.status}`);
        } else {
          const goalJson = (await goalRes.json()) as { goal?: { id?: string } };
          if (!goalJson.goal?.id) {
            apiErrors += 1;
            sampleOk = false;
            errParts.push("goal add missing id");
          } else {
            lastGoalId = goalJson.goal.id;
          }
        }
      } catch (err) {
        apiErrors += 1;
        sampleOk = false;
        errParts.push(err instanceof Error ? err.message : String(err));
      }

      const tree = getProcessTreeRamMiB(serverProc.pid);
      samples.push({
        tick,
        elapsedMs: Date.now() - start,
        serverRamMiB: tree.ramMiB,
        procCount: tree.count,
        procMeasurementMode: tree.mode,
        browserJsHeapMiB: postGc.jsHeapMiB,
        browserNodes: postGc.nodes,
        browserEventListeners: postGc.jsEventListeners,
        gcCollected: postGc.gcCollected,
        dbBytes,
        walBytes,
        diskDbBytes: getFileBytesOrZero(dbPath),
        diskWalBytes: getFileBytesOrZero(walPath),
        repoVisited: targetRepoId,
        tabClicked: tabLabel,
        fileOpened,
        ok: sampleOk,
        ...(errParts.length > 0 ? { error: errParts.join(" | ") } : {}),
      });

      const remaining = durationMs - (Date.now() - start);
      if (remaining > 0) {
        await Bun.sleep(Math.min(sampleIntervalMs, remaining));
      }
    }

    // Verified final goal cleanup before shutdown
    let goalCleanupVerified = true;
    if (lastGoalId) {
      try {
        const finalDel = await fetchWithTimeout(
          `${baseUrl}/api/admin/repos/repo-alpha/goals`,
          {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ action: "delete", id: lastGoalId }),
          },
          10_000,
        );
        if (!finalDel.ok) goalCleanupVerified = false;
      } catch {
        goalCleanupVerified = false;
      }
    }
    try {
      const goalsRes = await fetchWithTimeout(`${baseUrl}/api/admin/repos/repo-alpha/goals`, { headers: authHeaders }, 10_000);
      if (!goalsRes.ok) {
        goalCleanupVerified = false;
      } else {
        const goalsJson = (await goalsRes.json()) as { goals?: unknown[] };
        if ((goalsJson.goals?.length ?? 0) !== 0) {
          goalCleanupVerified = false;
        }
      }
    } catch {
      goalCleanupVerified = false;
    }

    await fetchWithTimeout(`${baseUrl}/api/admin/server/stop`, { method: "POST", headers: authHeaders }, 10_000).catch(() => {});
    const exitCode = await Promise.race([serverProc.exited, Bun.sleep(10_000).then(() => -999)]);
    await Bun.sleep(500);
    const postStop = getProcessTreeRamMiB(serverProc.pid);
    serverProc = null;

    const browserErrors = consoleErrors.length + pageErrors.length;
    const durationActualMs = samples.at(-1)?.elapsedMs ?? 0;
    const evaluation = evaluateSoakReport({
      samples,
      walErrors,
      apiErrors,
      browserErrors,
      exitCode,
      orphans: postStop.count,
      thresholds: SOAK_THRESHOLDS,
      durationTargetMs: durationMs,
      durationActualMs,
      requireProcessTree: true,
      expectedMinProcCount: 2,
      goalCleanupVerified,
      postStopProcMode: postStop.mode,
    });

    const report = {
      ok: evaluation.ok,
      gate: "G13a-1",
      recordedAt: new Date().toISOString(),
      exePath,
      exeSizeBytes: exeSize.bytes,
      exeSizeMiB: exeSize.mib,
      exeSizeDecimalMB: exeSize.decimalMb,
      exeSha256,
      durationTargetMs: durationMs,
      durationActualMs,
      fullFourHourSoak: durationMs >= 4 * 60 * 60 * 1000,
      autoStartTailscaleFunnel: false,
      forcedCheckpoint: false,
      goalCleanupVerified,
      thresholds: SOAK_THRESHOLDS,
      stats: evaluation.stats,
      failures: evaluation.failures,
      sampleCount: samples.length,
      walErrors,
      apiErrors,
      browserErrors,
      consoleErrors,
      pageErrors,
      exitCode,
      orphans: postStop.count,
      postStopProcMode: postStop.mode,
      samples,
    };

    const jsonText = JSON.stringify(report, null, 2);
    if (outPath) {
      writeFileSync(resolve(outPath), `${jsonText}\n`, "utf8");
    }
    console.log(jsonText);
    if (!evaluation.ok) {
      process.exitCode = 1;
    }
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
      // ignore
    }
  }
}

if (import.meta.main) {
  await main();
}
