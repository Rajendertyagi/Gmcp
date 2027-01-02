import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG, LIMIT_SPECS, parseConfigFile, validateLimitsPatch } from "../src/config.ts";
import { createAdminRoutes } from "../src/http/routes-admin.ts";
import { createAdminGitRoutes } from "../src/http/routes-git.ts";
import { GitApprovalQueue } from "../src/git/approvals.ts";
import { GitService } from "../src/git/service.ts";
import {
  readSupervisorLimitsFromSqlite,
  runSupervised,
  RESTART_EXIT_CODE,
  DEFAULT_MAX_CRASH_RESTARTS,
  DEFAULT_RESTART_DELAY_MS,
  DEFAULT_STABLE_UPTIME_MS,
  type CrashLogEntry,
} from "../src/ops/supervisor.ts";
import { withMcpDiagnostics } from "../src/http/routes-mcp.ts";
import { registerGitWriteTools } from "../src/mcp/tools/git.ts";
import type { ToolExecContext, ToolRegistrar } from "../src/mcp/tools/index.ts";
import { runOneShotCommand } from "../src/mcp/tools/proc.ts";
import { GmcpDatabase } from "../src/store/database.ts";
import { GMCP_DB_FILENAME } from "../src/store/schema.ts";
import { withFileLock } from "../src/store/file-lock.ts";
import { revertRepoSnapshot, writeRepoRawBytes, writeRepoTextFile } from "../src/store/file-ops.ts";
import type { SnapshotStore } from "../src/store/snapshots.ts";
import { startGmcpServer, type GmcpServerHandle } from "../src/server.ts";
import { closeAllTestStores, openTestStoresInDir } from "./helpers/sqlite-test-env.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const startedServers: GmcpServerHandle[] = [];

async function makeTempDir(prefix = "gmcp-batch2-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (startedServers.length > 0) {
    const srv = startedServers.pop()!;
    await srv.stop("test_cleanup");
  }
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await srv.stop(true);
  }
  closeAllTestStores();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }).catch(() => {});
  }
});

describe("Batch 2: Configurable limits schema, warn-don't-block contract, live apply, and supervisor boot read", () => {
  test("LIMIT_SPECS covers all 9 groups with exact default parity and legacy config.json + SQLite settings fill missing keys", async () => {
    const groups = new Set(LIMIT_SPECS.map((s) => s.group));
    expect(groups.size).toBe(9);
    expect(LIMIT_SPECS.every((s) => s.tier === "common" || s.tier === "advanced")).toBe(true);
    expect(LIMIT_SPECS.some((s) => (s.key as string) === "eventPersistMinIntervalMs")).toBe(false);
    expect(LIMIT_SPECS.some((s) => (s.key as string) === "tunnelMaxHealAttempts")).toBe(false);

    // Every LIMIT_SPECS key matches DEFAULT_CONFIG.limits defaultValue
    for (const spec of LIMIT_SPECS) {
      expect(DEFAULT_CONFIG.limits[spec.key]).toBe(spec.defaultValue);
    }

    // Legacy config.json missing all new Batch 2 keys loads cleanly with exact defaults
    const parsedLegacy = parseConfigFile({
      schemaVersion: 1,
      port: 8788,
      limits: {
        maxJsonBodyBytes: 1_048_576,
      },
    });
    expect(parsedLegacy.limits.maxJsonBodyBytes).toBe(1_048_576);
    expect(parsedLegacy.limits.maxSnapshotsPerRepo).toBe(50);
    expect(parsedLegacy.limits.gitMaxDiffBytes).toBe(524_288);
    expect(parsedLegacy.limits.httpIdleTimeoutSec).toBe(120);
    expect(parsedLegacy.limits.supervisorMaxCrashRestarts).toBe(3);

    // SQLite settings row missing new Batch 2 keys loads cleanly with exact defaults
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    await mkdir(dataDir, { recursive: true });
    const initial = await openTestStoresInDir(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    initial.db.raw
      .prepare("INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)")
      .run("limits", JSON.stringify({ eventRetentionDays: 21 }));
    closeAllTestStores();

    const stores = await openTestStoresInDir(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    expect(stores.config.limits.eventRetentionDays).toBe(21);
    expect(stores.config.limits.maxGoalsPerRepo).toBe(500);
    expect(stores.config.limits.tunnelIntervalMs).toBe(60_000);
    expect(stores.config.limits.cdpMaxLogEntries).toBe(100);
  });

  test("POST /api/admin/config enforces warn-don't-block, hardMin/hardMax 400s, 0-allowed keys, and restartRequired", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    await mkdir(dataDir, { recursive: true });

    const { config, configStore, tokens, audit, events, repos } = await openTestStoresInDir(dataDir, {
      GMCP_BIND_HOST: "127.0.0.1",
    });
    const adminToken = await tokens.getAdminToken();

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: createAdminRoutes({
        config,
        configStore,
        tokens,
        repos,
        audit,
        events,
        version: "0.1.0",
        instanceId: "inst-b2",
        dataDir,
        getPublicBaseUrl: () => config.publicBaseUrl,
      }),
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    // 1. Hard rejections -> HTTP 400: <= 0 for hardMin:1, negative, NaN (null/string), non-integer, > hardMax
    const invalidPayloads = [
      { limits: { maxSnapshotsPerRepo: 0 } },
      { limits: { maxSnapshotsPerRepo: -5 } },
      { limits: { supervisorMaxCrashRestarts: -1 } },
      { limits: { tunnelInitialDelayMs: -10 } },
      { limits: { gitMaxDiffBytes: 12.5 } },
      { limits: { gitMaxDiffBytes: "NaN" } },
      { limits: { httpIdleTimeoutSec: 300 } }, // exceeds Bun 255s hardMax
      { limits: { approvalTimeoutMinSec: 300, approvalTimeoutMaxSec: 120 } }, // min > max
      { limits: { approvalTimeoutMinSec: 700 } }, // exceeds default approvalTimeoutMaxSec (600)
      { limits: { approvalTimeoutMaxSec: 10 } }, // below default approvalTimeoutMinSec (15)
    ];
    for (const payload of invalidPayloads) {
      const res = await fetch(`${base}/api/admin/config`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
    }

    // Direct unit checks for NaN and contradictory approval timeout bounds
    expect(() => validateLimitsPatch({ maxSnapshotsPerRepo: Number.NaN })).toThrow();
    expect(() => validateLimitsPatch({ approvalTimeoutMinSec: 60, approvalTimeoutMaxSec: 30 })).toThrow();
    expect(() => validateLimitsPatch({ approvalTimeoutMinSec: 100 }, { approvalTimeoutMaxSec: 50 })).toThrow();
    expect(() => validateLimitsPatch({ approvalTimeoutMaxSec: 20 }, { approvalTimeoutMinSec: 30 })).toThrow();
    expect(validateLimitsPatch({ approvalTimeoutMinSec: 30, approvalTimeoutMaxSec: 30 }).limits).toEqual({
      approvalTimeoutMinSec: 30,
      approvalTimeoutMaxSec: 30,
    });

    // 2. Out-of-recommended values save unclamped with warnings[]; applies:"live" -> restartRequired: false
    const liveRes = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        limits: {
          gitMaxDiffBytes: 20_000_000, // above recommended 10_485_760
          maxGoalsPerRepo: 2, // below recommended 20
        },
      }),
    });
    expect(liveRes.status).toBe(200);
    const liveJson = (await liveRes.json()) as {
      ok: boolean;
      restartRequired: boolean;
      config: { limits: typeof config.limits };
      warnings: Array<{ key: string; value: number; bound: string; recommended: number }>;
    };
    expect(liveJson.ok).toBe(true);
    expect(liveJson.restartRequired).toBe(false);
    expect(liveJson.config.limits.gitMaxDiffBytes).toBe(20_000_000);
    expect(liveJson.config.limits.maxGoalsPerRepo).toBe(2);
    expect(liveJson.warnings).toContainEqual({
      key: "gitMaxDiffBytes",
      value: 20_000_000,
      bound: "max",
      recommended: 10_485_760,
    });
    expect(liveJson.warnings).toContainEqual({
      key: "maxGoalsPerRepo",
      value: 2,
      bound: "min",
      recommended: 20,
    });

    // 3. Zero is accepted for supervisorMaxCrashRestarts and tunnelInitialDelayMs;
    //    both are applies:"restart" -> restartRequired: true
    const zeroRes = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        limits: {
          supervisorMaxCrashRestarts: 0,
          tunnelInitialDelayMs: 0,
        },
      }),
    });
    expect(zeroRes.status).toBe(200);
    const zeroJson = (await zeroRes.json()) as {
      ok: boolean;
      restartRequired: boolean;
      config: { limits: typeof config.limits };
      warnings: Array<{ key: string; value: number; bound: string; recommended: number }>;
    };
    expect(zeroJson.ok).toBe(true);
    expect(zeroJson.restartRequired).toBe(true);
    expect(zeroJson.config.limits.supervisorMaxCrashRestarts).toBe(0);
    expect(zeroJson.config.limits.tunnelInitialDelayMs).toBe(0);
    expect(zeroJson.warnings.length).toBe(0);

    // 4. Changing httpIdleTimeoutSec (applies:"restart") within 1..255 sets restartRequired: true
    const idleRes = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ limits: { httpIdleTimeoutSec: 200 } }),
    });
    expect(idleRes.status).toBe(200);
    const idleJson = (await idleRes.json()) as { ok: boolean; restartRequired: boolean };
    expect(idleJson.restartRequired).toBe(true);
  });

  test("live-apply without restart: snapshot pruning, approval caps, and gitMaxDiffBytes", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });

    // Initialize a real git repo with a committed file and a ~2 KB unstaged diff
    const init = Bun.spawnSync(["git", "init"], { cwd: repoDir });
    expect(init.exitCode).toBe(0);
    Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: repoDir });
    Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: repoDir });
    await writeFile(path.join(repoDir, "big.txt"), "line0\n", "utf8");
    Bun.spawnSync(["git", "add", "big.txt"], { cwd: repoDir });
    Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: repoDir });
    await writeFile(path.join(repoDir, "big.txt"), `${"A".repeat(3000)}\n`, "utf8");

    const started = await startGmcpServer({
      dataDir,
      env: { GMCP_BIND_HOST: "127.0.0.1" },
      portOverride: 0,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      disableBackgroundServices: true,
      logger: () => {},
    });
    expect(started).not.toBeNull();
    const srv = started!;
    startedServers.push(srv);
    const rt = srv.runtime!;

    const adminToken = await rt.stores.tokens.getAdminToken();
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    // Register repo
    const regRes = await fetch(`${srv.url}/api/admin/repos`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "upsert", repo: { id: "r1", name: "Repo 1", path: repoDir, profile: "power" } }),
    });
    expect(regRes.status).toBe(200);

    // 1. Seed 5 snapshots (1 pinned + 4 unpinned), then lower maxSnapshotsPerRepo to 2 via POST /api/admin/config
    const s1 = await rt.stores.snapshots.save({ repoId: "r1", relPath: "a.txt", existed: true, originalContent: "1" });
    expect(s1).not.toBeNull();
    const releasePin = rt.stores.snapshots.pin("r1", s1!.id);
    await rt.stores.snapshots.save({ repoId: "r1", relPath: "a.txt", existed: true, originalContent: "2" });
    await rt.stores.snapshots.save({ repoId: "r1", relPath: "a.txt", existed: true, originalContent: "3" });
    await rt.stores.snapshots.save({ repoId: "r1", relPath: "a.txt", existed: true, originalContent: "4" });
    await rt.stores.snapshots.save({ repoId: "r1", relPath: "a.txt", existed: true, originalContent: "5" });
    expect((await rt.stores.snapshots.list("r1")).length).toBe(5);

    const lowerSnapRes = await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ limits: { maxSnapshotsPerRepo: 2 } }),
    });
    expect(lowerSnapRes.status).toBe(200);
    const remainingSnaps = await rt.stores.snapshots.list("r1");
    // Capped at maxSnapshotsPerRepo = 2 while preserving the pinned snapshot s1
    expect(remainingSnaps.length).toBe(2);
    expect(remainingSnaps.some((s) => s.id === s1!.id)).toBe(true);
    expect(rt.stores.snapshots.isPinned("r1", s1!.id)).toBe(true);
    releasePin();

    // 2. Live-apply gitMaxDiffBytes without restart: lower to 1024 and verify /git/diff truncates
    const lowerDiffRes = await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ limits: { gitMaxDiffBytes: 1024 } }),
    });
    expect(lowerDiffRes.status).toBe(200);

    const diffRes = await fetch(`${srv.url}/api/admin/repos/r1/git/diff?scope=unstaged&path=big.txt`, {
      headers,
    });
    expect(diffRes.status).toBe(200);
    const diffJson = (await diffRes.json()) as { ok: boolean; truncated: boolean; diff: string };
    expect(diffJson.ok).toBe(true);
    expect(diffJson.truncated).toBe(true);

    // Raise gitMaxDiffBytes back to 65536 without restart -> diff is no longer truncated
    await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ limits: { gitMaxDiffBytes: 65_536 } }),
    });
    const diffRes2 = await fetch(`${srv.url}/api/admin/repos/r1/git/diff?scope=unstaged&path=big.txt`, {
      headers,
    });
    const diffJson2 = (await diffRes2.json()) as { ok: boolean; truncated: boolean };
    expect(diffJson2.truncated).toBe(false);

    // 3. Live-apply GitApprovalQueue caps via updateLimits()
    const queue = new GitApprovalQueue({ maxPending: 5, maxHistory: 5, timeoutMinSec: 15, timeoutMaxSec: 600 });
    queue.updateLimits({ maxPending: 1, maxHistory: 2, timeoutMinSec: 5, timeoutMaxSec: 10 });
    const p1 = queue.requestApproval({
      repoId: "r1",
      repoName: "Repo 1",
      operation: "push",
      group: "push",
      summary: "push 1",
      timeoutSec: 30, // clamped to updated timeoutMaxSec=10
      execute: async () => ({ summary: "ok", data: {} }),
    });
    const pending1 = queue.listPending("r1");
    expect(pending1.length).toBe(1);
    const ttlMs = new Date(pending1[0]!.expiresAt).getTime() - new Date(pending1[0]!.createdAt).getTime();
    expect(ttlMs).toBe(10_000);

    // Second concurrent pending request rejected because maxPending was lowered to 1
    const p2 = await queue.requestApproval({
      repoId: "r1",
      repoName: "Repo 1",
      operation: "push",
      group: "push",
      summary: "push 2",
      timeoutSec: 30,
      execute: async () => ({ summary: "ok", data: {} }),
    });
    expect(p2.approved).toBe(false);
    expect(p2.error).toContain("max 1 pending");

    await queue.reject(pending1[0]!.id);
    await p1;

    // Also verify GitService accepts dynamic limits provider without throwing
    const gitSvc = new GitService(() => rt.config.limits);
    const st = await gitSvc.getStatus(repoDir);
    expect(st.isGit).toBe(true);
    // Keep createAdminGitRoutes imported/referenced cleanly
    expect(typeof createAdminGitRoutes).toBe("function");
  });

  test("supervisor readSupervisorLimitsFromSqlite reads settings.limits, closes DB cleanly, and falls back when missing", async () => {
    // 1. Missing DB falls back to defaults
    const emptyDir = await makeTempDir();
    const fallback = readSupervisorLimitsFromSqlite(emptyDir);
    expect(fallback.maxRestarts).toBe(DEFAULT_MAX_CRASH_RESTARTS);
    expect(fallback.restartDelayMs).toBe(DEFAULT_RESTART_DELAY_MS);
    expect(fallback.stableUptimeMs).toBe(DEFAULT_STABLE_UPTIME_MS);
    expect(fallback.maxCrashLogBytes).toBe(1_048_576);

    // 2. Existing SQLite DB with custom supervisor limits reads them and closes DB cleanly
    const dbDir = await makeTempDir();
    const db = GmcpDatabase.open({ dataDir: dbDir, mode: "create_fresh" });
    db.raw.prepare("INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)").run(
      "limits",
      JSON.stringify({
        supervisorMaxCrashRestarts: 0,
        supervisorRestartDelayMs: 2_500,
        supervisorStableUptimeMs: 120_000,
        supervisorMaxCrashLogBytes: 2_097_152,
      }),
    );
    db.close();

    const loaded = readSupervisorLimitsFromSqlite(dbDir);
    expect(loaded.maxRestarts).toBe(0);
    expect(loaded.restartDelayMs).toBe(2_500);
    expect(loaded.stableUptimeMs).toBe(120_000);
    expect(loaded.maxCrashLogBytes).toBe(2_097_152);

    // Verify DB handle was closed cleanly by immediately removing gmcp.sqlite (fails on Windows if still open)
    await rm(path.join(dbDir, GMCP_DB_FILENAME));
  });

  test("MCP enforces maxToolArgBytes (413), requestTimeoutMs (504), fs_manage directory copy caps, and run_cmd maxCmdOutputBytes > 48 KiB", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(path.join(repoDir, "src-dir"), { recursive: true });
    await writeFile(path.join(repoDir, "src-dir", "a.txt"), "A".repeat(400), "utf8");
    await writeFile(path.join(repoDir, "src-dir", "b.txt"), "B".repeat(400), "utf8");
    await writeFile(path.join(repoDir, "src-dir", "c.txt"), "C".repeat(400), "utf8");

    const started = await startGmcpServer({
      dataDir,
      env: { GMCP_BIND_HOST: "127.0.0.1" },
      portOverride: 0,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      disableBackgroundServices: true,
      logger: () => {},
    });
    expect(started).not.toBeNull();
    const srv = started!;
    startedServers.push(srv);
    const rt = srv.runtime!;
    const adminToken = await rt.stores.tokens.getAdminToken();
    const adminHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    await fetch(`${srv.url}/api/admin/repos`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        action: "upsert",
        repo: { id: "r1", name: "Repo 1", path: repoDir, profile: "power", allowWrite: true, allowShell: true },
      }),
    });

    const mcpHeaders = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const callMcp = (body: unknown) =>
      fetch(`${srv.url}/mcp/r1`, {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify(body),
      });

    // 1. maxToolArgBytes: lower to 128 bytes (while maxJsonBodyBytes stays 2 MiB) -> 413 on oversized tool args
    const argLimitRes = await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ limits: { maxToolArgBytes: 128 } }),
    });
    expect(argLimitRes.status).toBe(200);
    const oversizedArgRes = await callMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "fs_read_batch",
        arguments: { files: [{ path: "x".repeat(300) }] },
      },
    });
    expect(oversizedArgRes.status).toBe(413);
    const oversizedArgJson = (await oversizedArgRes.json()) as { error?: { message?: string }; id?: number };
    expect(oversizedArgJson.error?.message).toContain("maxToolArgBytes");
    expect(oversizedArgJson.id).toBe(1);

    // Restore maxToolArgBytes
    await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ limits: { maxToolArgBytes: 1_048_576 } }),
    });

    // 2. fs_manage directory copy enforces duplicateMaxDirEntries and duplicateMaxDirBytes
    await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ limits: { duplicateMaxDirEntries: 2, duplicateMaxDirBytes: 100_000 } }),
    });
    const copyEntriesRes = await callMcp({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "fs_manage",
        arguments: { action: "copy", path: "src-dir", newPath: "dst-entries", recursive: true },
      },
    });
    expect(copyEntriesRes.status).toBe(200);
    const copyEntriesText = await copyEntriesRes.text();
    expect(copyEntriesText).toContain("exceeds 2 items");

    await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ limits: { duplicateMaxDirEntries: 100, duplicateMaxDirBytes: 500 } }),
    });
    const copyBytesRes = await callMcp({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "fs_manage",
        arguments: { action: "copy", path: "src-dir", newPath: "dst-bytes", recursive: true },
      },
    });
    expect(copyBytesRes.status).toBe(200);
    const copyBytesText = await copyBytesRes.text();
    expect(copyBytesText).toContain("exceeds 500 bytes");

    // 2b. WebUI duplicate returns 413 on limit exceeded (and scans only once via executeFsManage)
    await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ limits: { duplicateMaxDirEntries: 2, duplicateMaxDirBytes: 100_000 } }),
    });
    const webDup413 = await fetch(`${srv.url}/api/admin/repos/r1/files/manage`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ action: "duplicate", path: "src-dir" }),
    });
    expect(webDup413.status).toBe(413);
    const webDup413Json = (await webDup413.json()) as { ok: boolean; error?: string };
    expect(webDup413Json.ok).toBe(false);
    expect(webDup413Json.error).toContain("exceeds 2 items");
    const routesAdminFilesSrc = await readFile(path.join(process.cwd(), "src/http/routes-admin-files.ts"), "utf8");
    expect(routesAdminFilesSrc).not.toContain("checkDirectoryCopyLimit");

    // 3. run_cmd caps stdout + stderr combined at maxCmdOutputBytes even when > 48 KiB default
    await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        limits: {
          procHeadBytes: 40_000,
          procTailBytes: 40_000,
          maxCmdOutputBytes: 55_000,
        },
      }),
    });
    const cmdRes = await callMcp({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "run_cmd",
        arguments: {
          cmd: [
            process.execPath,
            "-e",
            "process.stdout.write('X'.repeat(50000)); process.stderr.write('E'.repeat(50000));",
          ],
          autoHandoff: false,
        },
      },
    });
    expect(cmdRes.status).toBe(200);
    const cmdText = await cmdRes.text();
    // Parse JSON-RPC result payload (may be SSE or JSON)
    const dataLine = cmdText.split("\n").find((l) => l.startsWith("data: "));
    const rpcPayload = JSON.parse(dataLine ? dataLine.slice(6) : cmdText) as {
      result?: { content?: Array<{ text?: string }> };
    };
    const toolPayload = JSON.parse(rpcPayload.result!.content![0]!.text!) as {
      stdout: string;
      stderr: string;
      outputTruncated: boolean;
    };
    expect(toolPayload.outputTruncated).toBe(true);
    const combinedBytes =
      Buffer.byteLength(toolPayload.stdout, "utf8") + Buffer.byteLength(toolPayload.stderr, "utf8");
    // Combined payload across stdout + stderr is bounded by maxCmdOutputBytes (55_000) plus omission markers.
    expect(combinedBytes).toBeLessThan(56_000);
    expect(toolPayload.stdout).toContain("X");
    expect(toolPayload.stderr).toContain("E");

    // 4. requestTimeoutMs: 504 actually kills a timed-out command so it cannot write after timeout
    await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ limits: { requestTimeoutMs: 150 } }),
    });
    const sentinelPath = path.join(repoDir, "after-timeout.txt");
    const timeoutRes = await callMcp({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "run_cmd",
        arguments: {
          cmd: [
            process.execPath,
            "-e",
            `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(sentinelPath)}, 'LATE'), 1500)`,
          ],
          waitMs: 3000,
          autoHandoff: false,
        },
      },
    });
    expect(timeoutRes.status).toBe(504);
    const timeoutJson = (await timeoutRes.json()) as {
      error?: { message?: string; data?: { timedOut?: boolean; cancelled?: boolean; retrySafe?: boolean } };
      id?: number;
    };
    expect(timeoutJson.error?.message).toContain("timed out after 150ms");
    expect(timeoutJson.error?.data).toEqual({ timedOut: true, cancelled: true, retrySafe: false });
    expect(timeoutJson.id).toBe(5);
    await Bun.sleep(1650);
    expect(existsSync(sentinelPath)).toBe(false);

    // 4b. requestTimeoutMs: 504 cancels a queued fs_write_batch waiting on a file lock so it cannot write after timeout
    const lockedPath = path.join(repoDir, "locked-after-timeout.txt");
    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockAcquired!: () => void;
    const acquiredPromise = new Promise<void>((resolve) => {
      lockAcquired = resolve;
    });
    const holder = withFileLock(lockedPath, async () => {
      lockAcquired();
      await lockHeld;
    });
    await acquiredPromise;
    const writeTimeoutRes = await callMcp({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "fs_write_batch",
        arguments: {
          files: [{ path: "locked-after-timeout.txt", content: "SHOULD_NOT_WRITE", mode: "overwrite" }],
        },
      },
    });
    expect(writeTimeoutRes.status).toBe(504);
    releaseLock();
    await holder;
    await Bun.sleep(100);
    expect(existsSync(lockedPath)).toBe(false);

    // 5. Concurrent POST /api/admin/config updates cannot merge into approvalTimeoutMinSec > approvalTimeoutMaxSec
    await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ limits: { approvalTimeoutMinSec: 15, approvalTimeoutMaxSec: 300 } }),
    });
    const [rMin, rMax] = await Promise.all([
      fetch(`${srv.url}/api/admin/config`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ limits: { approvalTimeoutMinSec: 200 } }),
      }),
      fetch(`${srv.url}/api/admin/config`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ limits: { approvalTimeoutMaxSec: 100 } }),
      }),
    ]);
    const statuses = [rMin.status, rMax.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 400]);
    const stateRes = await fetch(`${srv.url}/api/admin/state`, { headers: adminHeaders });
    const stateJson = (await stateRes.json()) as {
      config: { limits: { approvalTimeoutMinSec: number; approvalTimeoutMaxSec: number } };
    };
    expect(stateJson.config.limits.approvalTimeoutMinSec).toBeLessThanOrEqual(
      stateJson.config.limits.approvalTimeoutMaxSec,
    );
  });

  test("runSupervised reloads supervisor limits from SQLite on RESTART_EXIT_CODE (75)", async () => {
    const dbDir = await makeTempDir("gmcp-sup-reload-");
    const markerPath = path.join(dbDir, "run-count.txt");
    const db = GmcpDatabase.open({ dataDir: dbDir, mode: "create_fresh" });
    db.raw.prepare("INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)").run(
      "limits",
      JSON.stringify({ supervisorMaxCrashRestarts: 2, supervisorRestartDelayMs: 50 }),
    );
    db.close();

    // Run 1: update SQLite supervisorMaxCrashRestarts from 2 -> 0 and exit with RESTART_EXIT_CODE (75).
    // Run 2: crash with exit code 1. Supervisor must reload maxRestarts=0 and stop immediately without restarting.
    const workerScript = `
      import { readFileSync, writeFileSync, existsSync } from "node:fs";
      import { Database } from "bun:sqlite";
      const marker = ${JSON.stringify(markerPath)};
      const dbPath = ${JSON.stringify(path.join(dbDir, GMCP_DB_FILENAME))};
      const count = existsSync(marker) ? Number(readFileSync(marker, "utf8")) + 1 : 1;
      writeFileSync(marker, String(count), "utf8");
      if (count === 1) {
        const db = new Database(dbPath);
        db.prepare("INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)").run(
          "limits",
          JSON.stringify({ supervisorMaxCrashRestarts: 0, supervisorRestartDelayMs: 50 }),
        );
        db.close();
        process.exit(${RESTART_EXIT_CODE});
      }
      process.exit(1);
    `;

    const events: CrashLogEntry[] = [];
    const code = await runSupervised({
      dataDir: dbDir,
      argv: [process.execPath, "-e", workerScript],
      enableJobBarrier: false,
      skipPortCheck: true,
      stdio: "ignore",
      onEvent: (e) => events.push(e),
    });

    expect(code).toBe(1);
    expect(events.length).toBe(1);
    expect(events[0]!.action).toBe("restart_limit_reached");
    expect(events[0]!.maxRestarts).toBe(0);
  });

  test("in-flight mutation cancellation: active text/raw-byte writes, git_commit, and uninterruptible 504 reporting", async () => {
    const repoDir = await makeTempDir("gmcp-inflight-cancel-");
    const textPath = path.join(repoDir, "active.txt");
    const binPath = path.join(repoDir, "capture.bin");
    await writeFile(textPath, "ORIGINAL_TEXT", "utf8");
    await writeFile(binPath, new Uint8Array([1, 2, 3]));

    const makeFakePostReq = (): Request =>
      ({
        method: "POST",
        headers: new Headers(),
        signal: new AbortController().signal,
      }) as unknown as Request;

    const makeSlowSnapshots = (delayMs: number) => {
      let releaseCount = 0;
      const stub = {
        savePinned: async () => {
          await Bun.sleep(delayMs);
          return {
            record: {
              id: "snap_test",
              repoId: "r1",
              relPath: "active.txt",
              existed: true,
              createdAt: new Date().toISOString(),
              originalSha256: "0".repeat(64),
              bytes: 13,
            },
            release: async () => {
              releaseCount += 1;
            },
          };
        },
      } as unknown as SnapshotStore;
      return { stub, getReleaseCount: () => releaseCount };
    };

    // 1. Active in-flight writeRepoTextFile (already holding the file lock when timeout fires)
    const textSnaps = makeSlowSnapshots(120);
    const textRes = await withMcpDiagnostics(
      makeFakePostReq(),
      { requestId: "req-inflight-text", repoId: "r1", method: "tools/call", tool: "fs_write_batch", requestTimeoutMs: 40, cancelGraceMs: 500, jsonRpcId: 11 },
      async (signal) => {
        await writeRepoTextFile({
          policy: { repoId: "r1", root: repoDir, allowWrite: true, readOnly: false },
          relPath: "active.txt",
          content: "SHOULD_NOT_COMMIT",
          mode: "overwrite",
          signal,
          maxFileReadBytes: 1_048_576,
          maxFileWriteBytes: 1_048_576,
          snapshots: textSnaps.stub,
        });
        return Response.json({ ok: true });
      },
    );
    expect(textRes.status).toBe(504);
    const textBody = (await textRes.json()) as { error?: { data?: Record<string, unknown> } };
    expect(textBody.error?.data).toEqual({ timedOut: true, cancelled: true, retrySafe: false });
    expect(textSnaps.getReleaseCount()).toBe(1);
    expect(await readFile(textPath, "utf8")).toBe("ORIGINAL_TEXT");

    // 2. Active in-flight writeRepoRawBytes (used by media.ts and web-debug.ts)
    const binSnaps = makeSlowSnapshots(120);
    const binRes = await withMcpDiagnostics(
      makeFakePostReq(),
      { requestId: "req-inflight-raw", repoId: "r1", method: "tools/call", tool: "capture_screenshot", requestTimeoutMs: 40, cancelGraceMs: 500, jsonRpcId: 12 },
      async (signal) => {
        await writeRepoRawBytes({
          policy: { repoId: "r1", root: repoDir, allowWrite: true, readOnly: false },
          relPath: "capture.bin",
          bytes: new Uint8Array([9, 9, 9, 9]),
          signal,
          maxFileWriteBytes: 1_048_576,
          snapshots: binSnaps.stub,
        });
        return Response.json({ ok: true });
      },
    );
    expect(binRes.status).toBe(504);
    const binBody = (await binRes.json()) as { error?: { data?: Record<string, unknown> } };
    expect(binBody.error?.data).toEqual({ timedOut: true, cancelled: true, retrySafe: false });
    expect(binSnaps.getReleaseCount()).toBe(1);
    expect(Array.from(await Bun.file(binPath).bytes())).toEqual([1, 2, 3]);

    // 3. In-flight git_commit respects exec.signal and does not create a commit after abort
    const gitRepo = await makeTempDir("gmcp-inflight-git-");
    const runGitInit = (args: string[]) => Bun.spawnSync(["git", ...args], { cwd: gitRepo });
    runGitInit(["init"]);
    runGitInit(["config", "user.name", "Test"]);
    runGitInit(["config", "user.email", "test@example.com"]);
    await writeFile(path.join(gitRepo, "f.txt"), "v1\n", "utf8");
    runGitInit(["add", "f.txt"]);
    runGitInit(["commit", "-m", "initial"]);
    await writeFile(path.join(gitRepo, "f.txt"), "v2\n", "utf8");

    let commitHandler: ((args: { paths: string[]; message: string }) => Promise<unknown>) | undefined;
    const registrar = ((name: string, _meta: unknown, handler: unknown) => {
      if (name === "git_commit") commitHandler = handler as typeof commitHandler;
      return {};
    }) as unknown as ToolRegistrar;
    const ac = new AbortController();
    const gitExec: ToolExecContext = {
      requestId: "req-git-cancel",
      get signal() {
        return ac.signal;
      },
      getGitPolicy: async () => {
        await Bun.sleep(100);
        return DEFAULT_CONFIG.gitPolicy;
      },
    };
    registerGitWriteTools(
      registrar,
      { repoId: "g1", root: gitRepo, allowWrite: true, allowShell: false, readOnly: false, profile: "standard" },
      DEFAULT_CONFIG.limits,
      gitExec,
    );
    const abortTimer = setTimeout(() => ac.abort(new Error("timeout")), 30);
    const commitOut = (await commitHandler!({ paths: ["f.txt"], message: "should abort" })) as { isError?: boolean };
    clearTimeout(abortTimer);
    expect(commitOut.isError).toBe(true);
    const revCount = Bun.spawnSync(["git", "rev-list", "--count", "HEAD"], { cwd: gitRepo }).stdout.toString().trim();
    expect(revCount).toBe("1");

    // 4. Uninterruptible operation past cancelGraceMs reports cancellationPending: true, retrySafe: false
    let finishUninterruptible!: () => void;
    const pendingWork = new Promise<void>((resolve) => {
      finishUninterruptible = resolve;
    });
    const pendingRes = await withMcpDiagnostics(
      makeFakePostReq(),
      { requestId: "req-uninterruptible", repoId: "r1", method: "tools/call", tool: "slow_tool", requestTimeoutMs: 30, cancelGraceMs: 50, jsonRpcId: 13 },
      async () => {
        await pendingWork;
        return Response.json({ ok: true });
      },
    );
    expect(pendingRes.status).toBe(504);
    const pendingBody = (await pendingRes.json()) as { error?: { message?: string; data?: Record<string, unknown> } };
    expect(pendingBody.error?.message).toContain("did not finish cancelling");
    expect(pendingBody.error?.data).toEqual({
      timedOut: true,
      cancelled: false,
      cancellationPending: true,
      retrySafe: false,
    });
    finishUninterruptible();

    // 5. Operation ignoring signal that completes with HTTP 200 inside cancelGraceMs reports completedAfterTimeout
    const completedRes = await withMcpDiagnostics(
      makeFakePostReq(),
      { requestId: "req-completed-after-timeout", repoId: "r1", method: "tools/call", tool: "non_cancellable", requestTimeoutMs: 30, cancelGraceMs: 400, jsonRpcId: 14 },
      async () => {
        await Bun.sleep(80);
        return Response.json({ jsonrpc: "2.0", id: 14, result: { content: [{ type: "text", text: "ok" }] } });
      },
    );
    expect(completedRes.status).toBe(504);
    const completedBody = (await completedRes.json()) as { error?: { message?: string; data?: Record<string, unknown> } };
    expect(completedBody.error?.message).toContain("completed after timeout");
    expect(completedBody.error?.data).toEqual({
      timedOut: true,
      cancelled: false,
      completedAfterTimeout: true,
      retrySafe: false,
    });

    // 6. In-flight revertRepoSnapshot aborts before disk commit and releases pre-revert pin
    const revertPath = path.join(repoDir, "revert-target.txt");
    await writeFile(revertPath, "CURRENT_STATE", "utf8");
    const revertSnapsBase = makeSlowSnapshots(120);
    const revertSnapsStub = {
      ...revertSnapsBase.stub,
      async get() {
        return {
          id: "snap-1",
          repoId: "r1",
          relPath: "revert-target.txt",
          existed: true,
          originalBytes: new TextEncoder().encode("OLD_STATE"),
        };
      },
    } as unknown as SnapshotStore;
    const revertRes = await withMcpDiagnostics(
      makeFakePostReq(),
      { requestId: "req-revert-cancel", repoId: "r1", method: "tools/call", tool: "checkpoint_undo", requestTimeoutMs: 40, cancelGraceMs: 500, jsonRpcId: 15 },
      async (signal) => {
        await revertRepoSnapshot({
          policy: { repoId: "r1", root: repoDir, allowWrite: true, readOnly: false },
          snapshotId: "snap-1",
          force: true,
          snapshots: revertSnapsStub,
          signal,
        });
        return Response.json({ ok: true });
      },
    );
    expect(revertRes.status).toBe(504);
    expect(revertSnapsBase.getReleaseCount()).toBe(1);
    expect(await readFile(revertPath, "utf8")).toBe("CURRENT_STATE");

    // 7. In-flight runOneShotCommand kills spawned child process on abort
    const oneShotSentinel = path.join(repoDir, "oneshot-after-abort.txt");
    const oneShotAc = new AbortController();
    const oneShotTimer = setTimeout(() => oneShotAc.abort(new Error("abort")), 120);
    const oneShotRes = await runOneShotCommand({
      cmd: [
        process.execPath,
        "-e",
        `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(oneShotSentinel)}, 'LATE'), 1500)`,
      ],
      timeoutMs: 5000,
      signal: oneShotAc.signal,
    });
    clearTimeout(oneShotTimer);
    expect(oneShotRes.aborted).toBe(true);
    await Bun.sleep(1650);
    expect(existsSync(oneShotSentinel)).toBe(false);

    // 8. GitApprovalQueue abort cancels pending approval and cannot race once approve() takes ownership
    const queue = new GitApprovalQueue();
    const pendingAc = new AbortController();
    const pendingApproval = queue.requestApproval({
      repoId: "r1",
      repoName: "Repo 1",
      operation: "git_commit",
      group: "commit",
      summary: "Commit test",
      timeoutSec: 60,
      signal: pendingAc.signal,
      execute: async () => ({ summary: "done", data: { ok: true } }),
    });
    expect(queue.listPending("r1").length).toBe(1);
    pendingAc.abort(new Error("timed out"));
    const abortedResolution = await pendingApproval;
    expect(abortedResolution.approved).toBe(false);
    expect(abortedResolution.status).toBe("expired");
    expect(queue.listPending("r1").length).toBe(0);

    // Race test: approve() moves entry to inFlight, then signal aborts while execute() is running
    const raceAc = new AbortController();
    let finishExec!: () => void;
    const execBarrier = new Promise<void>((resolve) => {
      finishExec = resolve;
    });
    const raceApproval = queue.requestApproval({
      repoId: "r1",
      repoName: "Repo 1",
      operation: "git_commit",
      group: "commit",
      summary: "Race test",
      timeoutSec: 60,
      signal: raceAc.signal,
      execute: async () => {
        await execBarrier;
        return { summary: "executed", data: { ran: true } };
      },
    });
    const raceId = queue.listPending("r1")[0]!.id;
    const approvePromise = queue.approve(raceId);
    raceAc.abort(new Error("late abort after approve"));
    finishExec();
    const [approveOut, raceResolution] = await Promise.all([approvePromise, raceApproval]);
    expect(approveOut.ok).toBe(true);
    expect(raceResolution.approved).toBe(true);
    expect(raceResolution.status).toBe("executed");

    // 9. git_commit under ask policy does not queue a dangling approval when aborted
    let askCommitHandler: ((args: { paths: string[]; message: string }) => Promise<unknown>) | undefined;
    const askRegistrar = ((name: string, _meta: unknown, handler: unknown) => {
      if (name === "git_commit") askCommitHandler = handler as typeof askCommitHandler;
      return {};
    }) as unknown as ToolRegistrar;
    const askAc = new AbortController();
    askAc.abort(new Error("already aborted"));
    const askQueue = new GitApprovalQueue();
    registerGitWriteTools(
      askRegistrar,
      { repoId: "g2", root: gitRepo, allowWrite: true, allowShell: false, readOnly: false, profile: "standard" },
      DEFAULT_CONFIG.limits,
      {
        requestId: "req-git-ask-abort",
        signal: askAc.signal,
        gitApprovals: askQueue,
        getGitPolicy: async () => ({
          ...DEFAULT_CONFIG.gitPolicy,
          commit: "ask" as const,
        }),
      },
    );
    const askOut = (await askCommitHandler!({ paths: ["f.txt"], message: "aborted ask" })) as { isError?: boolean };
    expect(askOut.isError).toBe(true);
    expect(askQueue.listPending("g2").length).toBe(0);

    // 10. Narrowed paired-limit validation and Number.isSafeInteger enforcement
    expect(() => validateLimitsPatch({ runCmdWaitMs: 30_000, runCmdMaxWaitMs: 5_000 })).toThrow(/runCmdWaitMs/);
    expect(() => validateLimitsPatch({ searchDefaultMaxResults: 6_000, searchAbsoluteMaxResults: 500 })).toThrow(/searchDefaultMaxResults/);
    expect(() => validateLimitsPatch({ maxFileReadBytes: 1e20 })).toThrow(/safe integer/);
    // Layered caps remain allowed per product rules:
    expect(validateLimitsPatch({ maxManagedProcsPerRepo: 16, maxManagedProcsTotal: 8 }).limits.maxManagedProcsPerRepo).toBe(16);
    expect(validateLimitsPatch({ steerMaxQueuedPerRepo: 30, steerMaxNotesPerRepo: 10 }).limits.steerMaxQueuedPerRepo).toBe(30);
  });
});
