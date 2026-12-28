import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluateRestartBudget, waitForRestartDelay } from "../src/ops/restart-policy.ts";
import { getCrashLogPath, logCrashCause } from "../src/ops/supervisor.ts";
import { withFileLocks } from "../src/store/file-lock.ts";
import { ensureBackupBeforeMutate } from "../src/store/file-guard.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";

import { mkdirSync } from "node:fs";
import { loadConfig } from "../src/config.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { AuditLog } from "../src/security/audit.ts";
import { createAdminRoutes } from "../src/http/routes-admin.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { getManagedProcess, killAllManagedProcesses, listManagedProcesses, spawnManagedProcess, stopManagedProcess } from "../src/mcp/tools/proc.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gmcp-mod-rel-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await killAllManagedProcesses();
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.stop(true);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("restart-policy", () => {
  test("enforces maxRestarts and resets counter after stable uptime", () => {
    const d1 = evaluateRestartBudget({ restarts: 0, maxRestarts: 2, uptimeMs: 100, stableUptimeMs: 5_000 });
    expect(d1).toEqual({ shouldRestart: true, restarts: 1, attempt: 1, resetForStability: false });

    const d2 = evaluateRestartBudget({ restarts: 2, maxRestarts: 2, uptimeMs: 100, stableUptimeMs: 5_000 });
    expect(d2).toEqual({ shouldRestart: false, restarts: 2, attempt: 2, resetForStability: false });

    const dReset = evaluateRestartBudget({ restarts: 2, maxRestarts: 2, uptimeMs: 10_000, stableUptimeMs: 5_000 });
    expect(dReset).toEqual({ shouldRestart: true, restarts: 1, attempt: 1, resetForStability: true });
  });

  test("waitForRestartDelay cancels immediately when aborted", async () => {
    const ac = new AbortController();
    const start = Date.now();
    setTimeout(() => ac.abort("stop"), 25);
    const keepGoing = await waitForRestartDelay(10_000, ac.signal);
    const elapsed = Date.now() - start;
    expect(keepGoing).toBe(false);
    expect(elapsed).toBeLessThan(1_500);
  });
});

describe("file-lock withFileLocks", () => {
  test("serializes reversed multi-path locks without deadlocking", async () => {
    const dir = makeTempDir();
    const a = path.join(dir, "a.txt");
    const b = path.join(dir, "b.txt");
    const events: string[] = [];

    await Promise.all([
      withFileLocks([a, b], async () => {
        events.push("start-1");
        await Bun.sleep(25);
        events.push("end-1");
      }),
      withFileLocks([b, a], async () => {
        events.push("start-2");
        await Bun.sleep(10);
        events.push("end-2");
      }),
    ]);

    expect(events).toEqual(["start-1", "end-1", "start-2", "end-2"]);
  });
});

describe("file-guard ensureBackupBeforeMutate", () => {
  test("refuses overwrite without snapshot unless allowEditsWithoutBackup is true", async () => {
    const blocked = await ensureBackupBeforeMutate({
      snapshots: undefined,
      repoId: "repo1",
      relPath: "a.txt",
      existed: true,
      originalLoaded: true,
      originalContent: "hello",
      allowEditsWithoutBackup: false,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain("allowEditsWithoutBackup");

    const allowed = await ensureBackupBeforeMutate({
      snapshots: undefined,
      repoId: "repo1",
      relPath: "a.txt",
      existed: true,
      originalLoaded: true,
      originalContent: "hello",
      allowEditsWithoutBackup: true,
    });
    expect(allowed.ok).toBe(true);
    expect(allowed.warning).toBeTruthy();

    const dir = makeTempDir();
    const store = new SnapshotStore(dir);
    const saved = await ensureBackupBeforeMutate({
      snapshots: store,
      repoId: "repo1",
      relPath: "a.txt",
      existed: true,
      originalLoaded: true,
      originalContent: "hello",
      allowEditsWithoutBackup: false,
    });
    expect(saved.ok).toBe(true);
    expect(saved.snapshot?.id).toBeTruthy();
  });
});

describe("supervisor crash.log rotation", () => {
  test("rotates crash.log to crash.log.1 when exceeding 1 MB", () => {
    const dir = makeTempDir();
    const logPath = getCrashLogPath(dir);
    writeFileSync(logPath, "x".repeat(1_048_600), "utf8");

    logCrashCause(dir, {
      source: "supervisor",
      action: "restarting",
      exitCode: 1,
      attempt: 1,
      maxRestarts: 3,
      error: "boom",
    });

    expect(existsSync(`${logPath}.1`)).toBe(true);
    const rotated = readFileSync(logPath, "utf8");
    expect(rotated.length).toBeLessThan(1_000);
    expect(rotated).toContain('"error":"boom"');
  });
});

describe("end-to-end reliability regressions", () => {
  test("POST /api/admin/config -> GET /api/admin/state preserves allowEditsWithoutBackup across partial updates", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    const { config, store: configStore } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    const tokens = new TokenStore(dataDir);
    await tokens.load();
    const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
    const repos = new RepoRegistryStore(dataDir, tokens);
    await repos.load();

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createAdminRoutes({
          config,
          configStore,
          tokens,
          repos,
          audit,
          version: "test",
          instanceId: Bun.randomUUIDv7(),
          dataDir,
          getPublicBaseUrl: () => "",
        }),
      },
      fetch() {
        return new Response("no", { status: 404 });
      },
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");
    const adminToken = await tokens.getAdminToken();
    const headers = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    const setRes = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ allowEditsWithoutBackup: true }),
    });
    expect(setRes.status).toBe(200);

    const state1 = (await (await fetch(`${base}/api/admin/state`, { headers })).json()) as {
      config: { allowEditsWithoutBackup?: boolean };
    };
    expect(state1.config.allowEditsWithoutBackup).toBe(true);

    // Partial update of an unrelated field must not reset allowEditsWithoutBackup back to default false.
    const patchRes = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ autoStartTailscaleFunnel: false }),
    });
    expect(patchRes.status).toBe(200);

    const state2 = (await (await fetch(`${base}/api/admin/state`, { headers })).json()) as {
      config: { allowEditsWithoutBackup?: boolean };
    };
    expect(state2.config.allowEditsWithoutBackup).toBe(true);
  });

  test("concurrent fs_write_batch calls with the same operationId coalesce into a single append", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(path.join(repoDir, "log.txt"), "start:", "utf8");

    const { config } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    const tokens = new TokenStore(dataDir);
    await tokens.load();
    const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
    const snapshots = new SnapshotStore(dataDir);
    const repos = new RepoRegistryStore(dataDir, tokens);
    await repos.load();
    await repos.upsertRepo({
      id: "demo",
      name: "Demo",
      path: repoDir,
      enabled: true,
      profile: "standard",
      allowWrite: true,
      allowShell: false,
    });

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createMcpRoutes({
          config,
          registry: repos,
          tokens,
          version: "test",
          serverName: "gmcp-test",
          getPublicBaseUrl: () => "",
          audit,
          snapshots,
        }),
      },
      fetch() {
        return new Response("no", { status: 404 });
      },
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");

    const callAppend = () =>
      fetch(`${base}/mcp/demo`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "fs_write_batch",
            arguments: {
              operationId: "op-coalesce-1",
              files: [{ path: "log.txt", mode: "append", content: "ONCE" }],
            },
          },
        }),
      });

    const [r1, r2] = await Promise.all([callAppend(), callAppend()]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(readFileSync(path.join(repoDir, "log.txt"), "utf8")).toBe("start:ONCE");
  });

  test("killAllManagedProcesses cancels a crashed process waiting in backoff and moves it to exited", async () => {
    const dir = makeTempDir();
    const entry = spawnManagedProcess({
      repoId: "demo-cancel",
      label: "crash-backoff",
      argv: [process.execPath, "-e", "process.exit(1)"],
      cwdAbs: dir,
      cwdRel: ".",
      shell: null,
      restartOnCrash: true,
      maxRestarts: 3,
      restartDelayMs: 5_000,
    });

    expect(entry.spec.restartOnCrash).toBe(true);
    expect(entry.spec.maxRestarts).toBe(3);
    expect(entry.spec.restartDelayMs).toBe(5_000);

    const deadline = Date.now() + 3_000;
    while (entry.status !== "backoff" && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    expect(entry.status).toBe("backoff");

    await killAllManagedProcesses();
    expect(entry.stopRequested).toBe(true);
    expect(entry.status).toBe("exited");
    expect(entry.restartPending).toBe(false);
    expect(entry.restartHistory.length).toBe(0);
  });

  test("stopping a running process moves it to exited so cleanup can remove it", async () => {
    const dir = makeTempDir();
    const entry = spawnManagedProcess({
      repoId: "demo-stop",
      label: "long-sleep",
      argv: [process.execPath, "-e", "setTimeout(() => {}, 30000)"],
      cwdAbs: dir,
      cwdRel: ".",
      shell: null,
      restartOnCrash: true,
      maxRestarts: 2,
      restartDelayMs: 50,
    });

    expect(entry.status).toBe("running");
    await stopManagedProcess(entry);
    expect(entry.status).toBe("exited");
    expect(entry.endedAt).toBeDefined();
  });

  test("pruneExited preserves backoff processes and failed respawn reports fatal via onCrash", async () => {
    const dir = makeTempDir();
    const backoffEntry = spawnManagedProcess({
      repoId: "demo-prune",
      label: "stays-in-backoff",
      argv: [process.execPath, "-e", "process.exit(1)"],
      cwdAbs: dir,
      cwdRel: ".",
      shell: null,
      restartOnCrash: true,
      maxRestarts: 2,
      restartDelayMs: 10_000,
    });
    const bDeadline = Date.now() + 3_000;
    while (backoffEntry.status !== "backoff" && Date.now() < bDeadline) {
      await Bun.sleep(20);
    }
    expect(backoffEntry.status).toBe("backoff");

    // Spawn > 24 short-lived clean processes across unique repo IDs to trigger pruneExited().
    const spawned: ReturnType<typeof spawnManagedProcess>[] = [];
    for (let i = 0; i < 26; i++) {
      const p = spawnManagedProcess({
        repoId: `demo-fill-${i}`,
        label: `exit-${i}`,
        argv: [process.execPath, "-e", "process.exit(0)"],
        cwdAbs: dir,
        cwdRel: ".",
        shell: null,
      });
      spawned.push(p);
    }
    await Promise.all(spawned.map((p) => p.drainPromise));
    // Trigger one more prune now that fill entries are "exited".
    spawnManagedProcess({
      repoId: "demo-fill-final",
      label: "exit-final",
      argv: [process.execPath, "-e", "process.exit(0)"],
      cwdAbs: dir,
      cwdRel: ".",
      shell: null,
    });

    expect(getManagedProcess("demo-prune", backoffEntry.id)?.status).toBe("backoff");
    expect(listManagedProcesses("demo-prune").some((p) => p.id === backoffEntry.id)).toBe(true);
    await stopManagedProcess(backoffEntry);
    expect(backoffEntry.status).toBe("exited");

    // Failed respawn test (Windows-reliable): delete cwdAbs inside onCrash before the respawn runs.
    const crashDir = makeTempDir();
    const crashEvents: Array<{ exhausted: boolean; reason: string }> = [];
    const fatalEntry = spawnManagedProcess({
      repoId: "demo-fatal",
      label: "fatal-respawn",
      argv: [process.execPath, "-e", "process.exit(2)"],
      cwdAbs: crashDir,
      cwdRel: ".",
      shell: null,
      restartOnCrash: true,
      maxRestarts: 2,
      restartDelayMs: 60,
      onCrash: (info) => {
        crashEvents.push({ exhausted: info.exhausted, reason: info.reason });
        if (!info.exhausted) {
          rmSync(crashDir, { recursive: true, force: true });
        }
      },
    });

    const fDeadline = Date.now() + 4_000;
    while (fatalEntry.status !== "fatal" && Date.now() < fDeadline) {
      await Bun.sleep(20);
    }
    expect(fatalEntry.status).toBe("fatal");
    expect(crashEvents.length).toBe(2);
    expect(crashEvents[0]?.exhausted).toBe(false);
    expect(crashEvents[1]?.exhausted).toBe(true);
    expect(crashEvents[1]?.reason).toContain("restart failed");
  });

  test("fs_edit_file and fs_manage return singular warning when backup is skipped", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(path.join(repoDir, "big.txt"), "a".repeat(1_100_000) + "\nTARGET\n", "utf8");
    writeFileSync(path.join(repoDir, "src.txt"), "new content", "utf8");
    writeFileSync(path.join(repoDir, "bin.dat"), Buffer.from([0, 1, 2, 3, 255]));
    writeFileSync(path.join(repoDir, "bin2.dat"), Buffer.from([0, 9, 8, 7, 255]));
    writeFileSync(path.join(repoDir, "bin3.dat"), Buffer.from([0, 5, 4, 3, 255]));
    writeFileSync(path.join(repoDir, "bin4.dat"), Buffer.from([0, 6, 6, 6, 255]));
    const zipPath = path.join(repoDir, "archive.zip");
    await Bun.Archive.write(zipPath, { "bin4.dat": new Uint8Array([0, 1, 2, 3]) }, { format: "zip" });

    const { config } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    config.allowEditsWithoutBackup = true;
    const tokens = new TokenStore(dataDir);
    await tokens.load();
    const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
    const snapshots = new SnapshotStore(dataDir);
    const repos = new RepoRegistryStore(dataDir, tokens);
    await repos.load();
    await repos.upsertRepo({
      id: "demo",
      name: "Demo",
      path: repoDir,
      enabled: true,
      profile: "standard",
      allowWrite: true,
      allowShell: false,
    });

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createMcpRoutes({
          config,
          registry: repos,
          tokens,
          version: "test",
          serverName: "gmcp-test",
          getPublicBaseUrl: () => "",
          audit,
          snapshots,
        }),
      },
      fetch() {
        return new Response("no", { status: 404 });
      },
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(`${base}/mcp/demo`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      const text = await res.text();
      const line = text.split(/\r?\n/).find((l) => l.startsWith("data:"))?.slice(5).trim() ?? text;
      const msg = JSON.parse(line) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
      return {
        isError: Boolean(msg.result?.isError),
        json: JSON.parse(msg.result?.content?.[0]?.text ?? "{}") as { ok?: boolean; warning?: string },
      };
    };

    const editRes = await callTool("fs_edit_file", { path: "big.txt", target: "TARGET", replacement: "DONE" });
    expect(editRes.isError).toBe(false);
    expect(editRes.json.warning).toContain("allowEditsWithoutBackup");

    const copyRes = await callTool("fs_manage", { action: "copy", path: "src.txt", newPath: "bin.dat" });
    expect(copyRes.isError).toBe(false);
    expect(copyRes.json.warning).toContain("binary file");

    const renameRes = await callTool("fs_manage", { action: "rename", path: "src.txt", newPath: "bin2.dat" });
    expect(renameRes.isError).toBe(false);
    expect(renameRes.json.warning).toContain("binary file");

    const zipRes = await callTool("fs_manage", { action: "zip_extract", archivePath: "archive.zip", destination: "." });
    expect(zipRes.isError).toBe(false);
    expect(zipRes.json.warning).toContain("binary file");

    const deleteRes = await callTool("fs_manage", { action: "delete", path: "bin3.dat", permanent: true });
    expect(deleteRes.isError).toBe(false);
    expect(deleteRes.json.warning).toContain("binary file");
  });
});
