/**
 * WP7-D Unified Isolated Compiled-Binary & WebUI Benchmark (`G12`)
 *
 * Usage:
 *   bun run scripts/wp7-bench.ts --exe <path-to-gmcp.exe> [--label post-wp7] [--out <report.json>]
 *
 * Runs an identical isolated workload:
 *   - Temp GMCP_DATA_DIR, ephemeral 127.0.0.1 port, stripped supervisor env
 *   - Verifies autoStartTailscaleFunnel === false via GET /api/admin/state
 *   - Reports executable size in both binary MiB (1024^2) and decimal MB (10^6)
 *   - Measures coldStartupMs, idleRamMiB, activeRamMiB, restartMs, shutdownMs, orphans
 *   - Registers 2 isolated temp Git repos (repo-alpha with 5 root files, repo-beta)
 *   - Executes 40 batched Admin API calls
 *   - Opens headless Edge/Chrome via shared CDP helper (--no-sandbox, isolated --user-data-dir)
 *     and measures 20 repo-alpha <-> repo-beta switches (with post-GC heap/nodes/listeners
 *     before, at switch 10, and after switch 20) plus 5 Pierre FileViewer opens
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildCleanEnv,
  collectPostGcMetrics,
  connectPageCdp,
  fetchWithTimeout,
  formatBinarySize,
  getProcessTreeRamMiB,
  initGitRepo,
  launchIsolatedBrowser,
  median,
  p95,
  parseCliArg,
  readAdminTokenFromDataDir,
  round2,
  SimpleCdpSession,
  waitFor,
} from "./wp7-cdp-shared.ts";

export const G12_REPO_SWITCH_COUNT = 20;

async function main() {
  const exeArg = parseCliArg("--exe");
  if (!exeArg) {
    throw new Error("Missing required --exe <path-to-gmcp.exe>");
  }
  const exePath = resolve(exeArg);
  if (!existsSync(exePath)) {
    throw new Error(`Executable not found: ${exePath}`);
  }
  const label = parseCliArg("--label") ?? "unnamed";
  const outPath = parseCliArg("--out");

  const hashBytes = await Bun.file(exePath).arrayBuffer();
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(new Uint8Array(hashBytes));
  const exeSha256 = hasher.digest("hex").toUpperCase();
  const exeSize = formatBinarySize(hashBytes.byteLength);

  const workDir = mkdtempSync(join(tmpdir(), "gmcp-wp7-bench-"));
  const dataDir = join(workDir, "data");
  const profileDir = join(workDir, "browser-profile");
  const repoAlphaDir = join(workDir, "repo-alpha");
  const repoBetaDir = join(workDir, "repo-beta");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });

  initGitRepo(
    repoAlphaDir,
    {
      "README.md": "# Repo Alpha\nBench fixture.\n",
      "file-1.ts": "export const one = 1;\n",
      "file-2.ts": "export const two = 2;\n",
      "file-3.ts": "export const three = 3;\n",
      "file-4.ts": "export const four = 4;\n",
    },
    "WP7 Bench",
  );
  initGitRepo(
    repoBetaDir,
    {
      "README.md": "# Repo Beta\nBench fixture.\n",
    },
    "WP7 Bench",
  );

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
    const idleTree = getProcessTreeRamMiB(serverProc.pid);
    if (idleTree.mode !== "tree" || idleTree.count < 2) {
      throw new Error(
        `Combined supervisor/worker process-tree measurement required for idle RAM (got mode=${idleTree.mode}, count=${idleTree.count})`,
      );
    }

    const adminToken = await readAdminTokenFromDataDir(dataDir);
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    const stateRes = await fetchWithTimeout(`${baseUrl}/api/admin/state`, { headers: authHeaders }, 10_000);
    if (!stateRes.ok) throw new Error(`/api/admin/state failed: ${stateRes.status}`);
    const stateJson = (await stateRes.json()) as { config?: { autoStartTailscaleFunnel?: boolean } };
    if (stateJson.config?.autoStartTailscaleFunnel !== false) {
      throw new Error(`Expected autoStartTailscaleFunnel === false, got ${String(stateJson.config?.autoStartTailscaleFunnel)}`);
    }

    for (const repo of [
      { id: "repo-alpha", name: "Repo Alpha", path: repoAlphaDir },
      { id: "repo-beta", name: "Repo Beta", path: repoBetaDir },
    ]) {
      const r = await fetchWithTimeout(`${baseUrl}/api/admin/repos`, {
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
      }, 10_000);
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
        endpoints.map((ep) => fetchWithTimeout(`${baseUrl}${ep}`, { headers: authHeaders }, 10_000).then((r) => r.text())),
      );
    }

    // Launch isolated headless Edge/Chrome via shared CDP helper
    browserProc = launchIsolatedBrowser(profileDir);
    cdp = await connectPageCdp(profileDir);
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

    const postGcBefore = await collectPostGcMetrics(cdp);
    let postGcMid = postGcBefore;

    // 20 deterministic repo-alpha <-> repo-beta switches (Gate G12)
    const repoSwitchSamples: number[] = [];
    for (let i = 0; i < G12_REPO_SWITCH_COUNT; i++) {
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
      repoSwitchSamples.push(round2(performance.now() - t0));
      if (i === Math.floor(G12_REPO_SWITCH_COUNT / 2) - 1) {
        postGcMid = await collectPostGcMetrics(cdp);
      }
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
      fileOpenSamples.push(round2(performance.now() - t0));
    }

    const postGcAfter = await collectPostGcMetrics(cdp);
    await Bun.sleep(1000);
    const activeTree = getProcessTreeRamMiB(serverProc.pid);
    if (activeTree.mode !== "tree" || activeTree.count < 2) {
      throw new Error(
        `Combined supervisor/worker process-tree measurement required for active RAM (got mode=${activeTree.mode}, count=${activeTree.count})`,
      );
    }
    // Restart timing
    const tRestart = performance.now();
    await fetchWithTimeout(`${baseUrl}/api/admin/server/restart`, { method: "POST", headers: authHeaders }, 10_000);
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
    await fetchWithTimeout(`${baseUrl}/api/admin/server/stop`, { method: "POST", headers: authHeaders }, 10_000).catch(() => {});
    const exitCode = await Promise.race([
      serverProc.exited,
      Bun.sleep(10_000).then(() => -999),
    ]);
    const shutdownMs = Math.round(performance.now() - tStop);
    await Bun.sleep(500);
    const postStopTree = getProcessTreeRamMiB(serverProc.pid);
    serverProc = null;

    const report = {
      label,
      recordedAt: new Date().toISOString(),
      exePath,
      exeSizeBytes: exeSize.bytes,
      exeSizeMiB: exeSize.mib,
      exeSizeDecimalMB: exeSize.decimalMb,
      exeSha256,
      port,
      instanceIdBefore,
      instanceIdAfter,
      autoStartTailscaleFunnel: false,
      units: {
        ram: "MiB",
        heap: "MiB",
        latency: "ms",
        exeSize: "MiB (1024^2) and decimal MB (10^6)",
      },
      metrics: {
        coldStartupMs,
        idleRamMiB: idleTree.ramMiB,
        idleProcCount: idleTree.count,
        idleProcMode: idleTree.mode,
        activeRamMiB: activeTree.ramMiB,
        activeProcCount: activeTree.count,
        activeProcMode: activeTree.mode,
        restartMs,
        shutdownMs,
        exitCode,
        orphans: postStopTree.count,
        postStopProcMode: postStopTree.mode,
        repoSwitchCount: G12_REPO_SWITCH_COUNT,
        webuiTabSwitchMedianMs: median(repoSwitchSamples),
        webuiTabSwitchP95Ms: p95(repoSwitchSamples),
        webuiFileOpenMedianMs: median(fileOpenSamples),
        webuiFileOpenP95Ms: p95(fileOpenSamples),
        browserJsHeapMiB: postGcAfter.jsHeapMiB,
        postGcHeapBeforeMiB: postGcBefore.jsHeapMiB,
        postGcHeapMidMiB: postGcMid.jsHeapMiB,
        postGcHeapAfterMiB: postGcAfter.jsHeapMiB,
        postGcHeapDeltaMiB: round2(postGcAfter.jsHeapMiB - postGcBefore.jsHeapMiB),
        postGcNodesBefore: postGcBefore.nodes,
        postGcNodesAfter: postGcAfter.nodes,
        postGcListenersBefore: postGcBefore.jsEventListeners,
        postGcListenersAfter: postGcAfter.jsEventListeners,
        gcCollected: postGcBefore.gcCollected && postGcMid.gcCollected && postGcAfter.gcCollected,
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

if (import.meta.main) {
  await main();
}
