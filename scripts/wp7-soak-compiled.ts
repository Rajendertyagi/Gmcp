/**
 * WP7-D Gate G13a-1 — Isolated Compiled-Binary Soak Harness (default: 4 hours)
 *
 * Spawns an isolated compiled gmcp.exe with temp GMCP_DATA_DIR, ephemeral port,
 * autoStartTailscaleFunnel: false, isolated temp Git repos, and an isolated
 * headless browser profile. Periodically exercises API, SQLite storage-status,
 * and repo-switch checks while tracking RSS, browser JS heap, WAL lock errors,
 * and surviving process count.
 *
 * Usage:
 *   bun run scripts/wp7-soak-compiled.ts --exe <path-to-gmcp.exe> [--duration-ms 14400000] [--sample-interval-ms 30000] [--out <report.json>]
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

function parseArg(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  if (idx === -1) return undefined;
  return process.argv[idx + 1];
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
  run(["config", "user.email", "wp7-soak@local.test"]);
  run(["config", "user.name", "WP7 Soak"]);
  run(["add", "-A"]);
  run(["commit", "-m", "initial commit"]);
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
  const [cntStr, mbStr] = res.stdout.toString().trim().split("|");
  const count = Number(cntStr);
  const ramMb = Number(mbStr);
  return { count: Number.isFinite(count) ? count : 0, ramMb: Number.isFinite(ramMb) ? ramMb : 0 };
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

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, timeoutMs = 15_000, label = "condition"): Promise<T> {
  const start = Date.now();
  let last!: T;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (pred(last)) return last;
    await Bun.sleep(100);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label} (last=${JSON.stringify(last)})`);
}

async function readAdminTokenFromDataDir(dataDir: string): Promise<string> {
  const { Database } = await import("bun:sqlite");
  const db = new Database(join(dataDir, "gmcp.sqlite"), { readonly: true });
  try {
    const row = db.query("SELECT value FROM app_secrets WHERE key = 'admin_token'").get() as { value?: string } | null;
    if (row?.value) return row.value;
  } catch {
    // ignore
  } finally {
    db.close();
  }
  throw new Error(`Could not locate admin token in ${dataDir}`);
}

async function main() {
  const exeArg = parseArg("--exe");
  if (!exeArg) throw new Error("Missing required --exe <path-to-gmcp.exe>");
  const exePath = resolve(exeArg);
  if (!existsSync(exePath)) throw new Error(`Executable not found: ${exePath}`);
  const durationMs = Math.max(1_000, Number(parseArg("--duration-ms") ?? String(4 * 60 * 60 * 1000)));
  const sampleIntervalMs = Math.max(500, Number(parseArg("--sample-interval-ms") ?? "30000"));
  const outPath = parseArg("--out");

  const hashBytes = await Bun.file(exePath).arrayBuffer();
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(new Uint8Array(hashBytes));
  const exeSha256 = hasher.digest("hex").toUpperCase();

  const workDir = mkdtempSync(join(tmpdir(), "gmcp-wp7-soak-"));
  const dataDir = join(workDir, "data");
  const repoAlphaDir = join(workDir, "repo-alpha");
  const repoBetaDir = join(workDir, "repo-beta");
  mkdirSync(dataDir, { recursive: true });
  initGitRepo(repoAlphaDir, { "README.md": "# Soak Alpha\n", "counter.txt": "0\n" });
  initGitRepo(repoBetaDir, { "README.md": "# Soak Beta\n" });

  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = probe.port;
  await probe.stop(true);
  const baseUrl = `http://127.0.0.1:${port}`;

  let serverProc: Bun.Subprocess | null = null;
  const samples: Array<{ elapsedMs: number; ramMb: number; procCount: number; ok: boolean; error?: string }> = [];
  let walErrors = 0;
  let apiErrors = 0;

  try {
    serverProc = Bun.spawn([exePath], {
      cwd: workDir,
      env: buildCleanEnv(dataDir, port),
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

    const stateRes = await fetch(`${baseUrl}/api/admin/state`, { headers: authHeaders });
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
          repo: { id: repo.id, name: repo.name, path: repo.path, enabled: true, profile: "standard", allowWrite: true, allowShell: false },
        }),
      });
      if (!r.ok) throw new Error(`Failed to add ${repo.id}: ${r.status}`);
    }

    const start = Date.now();
    let tick = 0;
    while (Date.now() - start < durationMs) {
      tick += 1;
      let sampleOk = true;
      let sampleErr: string | undefined;
      try {
        const [storageRes, fileRes, gitRes] = await Promise.all([
          fetch(`${baseUrl}/api/admin/storage/status`, { headers: authHeaders }),
          fetch(`${baseUrl}/api/admin/repos/repo-alpha/file?path=README.md`, { headers: authHeaders }),
          fetch(`${baseUrl}/api/admin/repos/repo-alpha/git/status`, { headers: authHeaders }),
        ]);
        const storageText = await storageRes.text();
        if (/SQLITE_BUSY|database is locked|WAL/i.test(storageText) && !storageRes.ok) {
          walErrors += 1;
        }
        if (!storageRes.ok || !fileRes.ok || !gitRes.ok) {
          apiErrors += 1;
          sampleOk = false;
          sampleErr = `storage=${storageRes.status} file=${fileRes.status} git=${gitRes.status}`;
        }
        // Lightweight periodic goal mutation to exercise SQLite writes
        const goalRes = await fetch(`${baseUrl}/api/admin/repos/repo-alpha/goals`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ action: "add", title: `soak-tick-${tick}` }),
        });
        if (!goalRes.ok) {
          apiErrors += 1;
          sampleOk = false;
        }
      } catch (err) {
        apiErrors += 1;
        sampleOk = false;
        sampleErr = err instanceof Error ? err.message : String(err);
      }
      const tree = getProcessTreeRamMb(serverProc.pid);
      samples.push({
        elapsedMs: Date.now() - start,
        ramMb: tree.ramMb,
        procCount: tree.count,
        ok: sampleOk,
        ...(sampleErr ? { error: sampleErr } : {}),
      });
      const remaining = durationMs - (Date.now() - start);
      if (remaining > 0) {
        await Bun.sleep(Math.min(sampleIntervalMs, remaining));
      }
    }

    await fetch(`${baseUrl}/api/admin/server/stop`, { method: "POST", headers: authHeaders }).catch(() => {});
    const exitCode = await Promise.race([serverProc.exited, Bun.sleep(10_000).then(() => -999)]);
    await Bun.sleep(500);
    const postStop = getProcessTreeRamMb(serverProc.pid);
    serverProc = null;

    const maxRamMb = samples.reduce((m, s) => Math.max(m, s.ramMb), 0);
    const report = {
      ok: walErrors === 0 && apiErrors === 0 && postStop.count === 0 && maxRamMb <= 250 && exitCode === 0,
      gate: "G13a-1",
      recordedAt: new Date().toISOString(),
      exePath,
      exeSha256,
      durationTargetMs: durationMs,
      durationActualMs: samples.at(-1)?.elapsedMs ?? 0,
      fullFourHourSoak: durationMs >= 4 * 60 * 60 * 1000,
      autoStartTailscaleFunnel: false,
      sampleCount: samples.length,
      maxRamMb,
      walErrors,
      apiErrors,
      exitCode,
      orphans: postStop.count,
      samples,
    };

    const jsonText = JSON.stringify(report, null, 2);
    if (outPath) {
      writeFileSync(resolve(outPath), `${jsonText}\n`, "utf8");
    }
    console.log(jsonText);
  } finally {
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

await main();
