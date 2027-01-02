import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startGmcpServer, type GmcpServerHandle } from "../src/server.ts";

const tempDirs: string[] = [];
const startedServers: GmcpServerHandle[] = [];

async function makeTempDir(prefix = "gmcp-b3a-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (startedServers.length > 0) {
    const srv = startedServers.pop()!;
    await srv.stop("test_cleanup");
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }).catch(() => {});
  }
});

describe("Batch 3A: Backend routes honor live UI-consumed limits without hardcoded ceilings", () => {
  test("GET and POST /api/admin/repos/:repoId/file honor live maxEditableFileBytes above 512 KiB and preserve read-only preview below", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });

    const bigContent = "a".repeat(700 * 1024);
    const mediumContent = "m".repeat(200 * 1024);
    await writeFile(path.join(repoDir, "big.txt"), bigContent, "utf8");
    await writeFile(path.join(repoDir, "medium.txt"), mediumContent, "utf8");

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

    const adminToken = await srv.runtime!.stores.tokens.getAdminToken();
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    const regRes = await fetch(`${srv.url}/api/admin/repos`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "upsert",
        repo: { id: "r1", name: "Edit Limit Repo", path: repoDir, profile: "power", allowWrite: true },
      }),
    });
    expect(regRes.status).toBe(200);

    // 1. Default maxEditableFileBytes (512 KiB): 700 KiB file returns 413 FILE_TOO_LARGE
    const blockedGet = await fetch(`${srv.url}/api/admin/repos/r1/file?path=big.txt`, { headers });
    expect(blockedGet.status).toBe(413);

    // 2. Raise maxEditableFileBytes to 1 MiB live (even with a smaller maxFileWriteBytes of 256 KiB)
    const patchRes = await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        limits: {
          maxEditableFileBytes: 1_048_576,
          maxFileWriteBytes: 262_144,
        },
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as { ok: boolean; restartRequired: boolean };
    expect(patchJson.ok).toBe(true);
    expect(patchJson.restartRequired).toBe(false);

    // 3. GET /file now loads the 700 KiB file cleanly
    const okGet = await fetch(`${srv.url}/api/admin/repos/r1/file?path=big.txt`, { headers });
    expect(okGet.status).toBe(200);
    const okGetJson = (await okGet.json()) as { ok: boolean; sha256: string; content: string; size: number };
    expect(okGetJson.ok).toBe(true);
    expect(okGetJson.size).toBe(700 * 1024);
    expect(okGetJson.content.length).toBe(700 * 1024);

    // 4. POST /file saves the 700 KiB file cleanly (honoring maxEditableFileBytes even when > maxFileWriteBytes)
    const updatedContent = `updated:${"b".repeat(700 * 1024)}`;
    const saveRes = await fetch(`${srv.url}/api/admin/repos/r1/file`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        path: "big.txt",
        content: updatedContent,
        expectedSha256: okGetJson.sha256,
      }),
    });
    expect(saveRes.status).toBe(200);
    expect(await readFile(path.join(repoDir, "big.txt"), "utf8")).toBe(updatedContent);

    // 5. Lowering maxEditableFileBytes to 64 KiB still preserves 512 KiB read-only preview on GET /file
    const lowerRes = await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ limits: { maxEditableFileBytes: 65_536 } }),
    });
    expect(lowerRes.status).toBe(200);
    const mediumGet = await fetch(`${srv.url}/api/admin/repos/r1/file?path=medium.txt`, { headers });
    expect(mediumGet.status).toBe(200);
    const mediumJson = (await mediumGet.json()) as { ok: boolean; size: number };
    expect(mediumJson.ok).toBe(true);
    expect(mediumJson.size).toBe(200 * 1024);
  });

  test("GET /api/admin/activity honors live uiActivityPageLimit and uiOverviewActivityLimit above 1,000", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    await mkdir(dataDir, { recursive: true });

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

    // Seed 1,050 audit rows in a single fast SQLite transaction
    const now = Date.now();
    const gen = rt.stores.audit.getCurrentGeneration();
    rt.stores.db.immediate(() => {
      const stmt = rt.stores.db.raw.prepare(
        "INSERT INTO audit_events (generation, repo_id, ts_ms, tool, ok, record_json, byte_size) VALUES (?, 'r1', ?, 'fs_read_batch', 1, ?, ?)",
      );
      for (let i = 0; i < 1_050; i++) {
        const tsMs = now - (1_050 - i);
        const rec = JSON.stringify({
          ts: new Date(tsMs).toISOString(),
          repoId: "r1",
          tool: "fs_read_batch",
          ok: true,
          durationMs: 1,
        });
        stmt.run(gen, tsMs, rec, Buffer.byteLength(`${rec}\n`, "utf8"));
      }
    });

    const adminToken = await rt.stores.tokens.getAdminToken();
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    // 1. Default limits (ceiling 1,000): requesting limit=1050 caps at 1,000
    const cappedRes = await fetch(`${srv.url}/api/admin/activity?limit=1050`, { headers });
    expect(cappedRes.status).toBe(200);
    const cappedJson = (await cappedRes.json()) as { ok: boolean; items: unknown[] };
    expect(cappedJson.items.length).toBe(1_000);

    // 2. Raise uiActivityPageLimit to 1,500 live
    const patchRes = await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ limits: { uiActivityPageLimit: 1_500 } }),
    });
    expect(patchRes.status).toBe(200);

    // 3. Requesting limit=1500 now returns all 1,050 seeded entries
    const raisedRes = await fetch(`${srv.url}/api/admin/activity?limit=1500`, { headers });
    expect(raisedRes.status).toBe(200);
    const raisedJson = (await raisedRes.json()) as { ok: boolean; items: unknown[] };
    expect(raisedJson.items.length).toBe(1_050);

    // 4. Omitting ?limit uses live uiOverviewActivityLimit
    const patchOverviewRes = await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ limits: { uiOverviewActivityLimit: 120 } }),
    });
    expect(patchOverviewRes.status).toBe(200);
    const defaultRes = await fetch(`${srv.url}/api/admin/activity`, { headers });
    expect(defaultRes.status).toBe(200);
    const defaultJson = (await defaultRes.json()) as { ok: boolean; items: unknown[] };
    expect(defaultJson.items.length).toBe(120);
  });

  test("GET /api/admin/repos/:repoId/git/log honors live uiGitHistoryPageSize above 100", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });

    // Create a real git repo with 115 commits quickly via git fast-import
    const init = Bun.spawnSync(["git", "init", "-b", "main"], { cwd: repoDir });
    expect(init.exitCode).toBe(0);
    const lines: string[] = [];
    for (let i = 1; i <= 115; i++) {
      const msg = `commit ${i}`;
      lines.push(
        "commit refs/heads/main",
        `mark :${i}`,
        `committer Test <test@example.com> ${1_700_000_000 + i} +0000`,
        `data ${msg.length}`,
        msg,
        ...(i > 1 ? [`from :${i - 1}`] : []),
        "",
      );
    }
    const fastImport = Bun.spawnSync(["git", "fast-import", "--quiet"], {
      cwd: repoDir,
      stdin: Buffer.from(lines.join("\n"), "utf8"),
    });
    expect(fastImport.exitCode).toBe(0);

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

    const adminToken = await srv.runtime!.stores.tokens.getAdminToken();
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    const regRes = await fetch(`${srv.url}/api/admin/repos`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "upsert", repo: { id: "r1", name: "Git Limit Repo", path: repoDir, profile: "power" } }),
    });
    expect(regRes.status).toBe(200);

    // 1. Default uiGitHistoryPageSize (30, ceiling 100): requesting limit=115 caps at 100
    const cappedRes = await fetch(`${srv.url}/api/admin/repos/r1/git/log?limit=115`, { headers });
    expect(cappedRes.status).toBe(200);
    const cappedJson = (await cappedRes.json()) as {
      ok: boolean;
      count: number;
      truncated: boolean;
      commits: unknown[];
    };
    expect(cappedJson.ok).toBe(true);
    expect(cappedJson.count).toBe(100);
    expect(cappedJson.truncated).toBe(true);

    // 2. Raise uiGitHistoryPageSize to 150 live
    const patchRes = await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ limits: { uiGitHistoryPageSize: 150 } }),
    });
    expect(patchRes.status).toBe(200);

    // 3. Explicit limit=115 and omitted limit both return all 115 commits cleanly
    const explicitRes = await fetch(`${srv.url}/api/admin/repos/r1/git/log?limit=115`, { headers });
    expect(explicitRes.status).toBe(200);
    const explicitJson = (await explicitRes.json()) as {
      ok: boolean;
      count: number;
      truncated: boolean;
      commits: unknown[];
    };
    expect(explicitJson.ok).toBe(true);
    expect(explicitJson.count).toBe(115);
    expect(explicitJson.truncated).toBe(false);

    const defaultRes = await fetch(`${srv.url}/api/admin/repos/r1/git/log`, { headers });
    expect(defaultRes.status).toBe(200);
    const defaultJson = (await defaultRes.json()) as {
      ok: boolean;
      count: number;
      truncated: boolean;
      commits: unknown[];
    };
    expect(defaultJson.ok).toBe(true);
    expect(defaultJson.count).toBe(115);
    expect(defaultJson.truncated).toBe(false);
  });
});
