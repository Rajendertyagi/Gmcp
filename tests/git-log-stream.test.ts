import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runGitLogPage } from "../src/git/log-stream.ts";
import { startGmcpServer, type GmcpServerHandle } from "../src/server.ts";

const tempDirs: string[] = [];
const startedServers: GmcpServerHandle[] = [];

async function makeTempDir(prefix = "gmcp-git-stream-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedFastImportRepo(
  repoDir: string,
  commits: Array<{ author?: string; subject: string }>,
): void {
  const init = Bun.spawnSync(["git", "init", "-b", "main"], { cwd: repoDir });
  expect(init.exitCode).toBe(0);
  const lines: string[] = [];
  for (let i = 0; i < commits.length; i++) {
    const c = commits[i]!;
    const mark = i + 1;
    const author = c.author ?? "Test Author";
    const msgBuf = Buffer.from(c.subject, "utf8");
    lines.push(
      "commit refs/heads/main",
      `mark :${mark}`,
      `author ${author} <test@example.com> ${1_700_000_000 + mark} +0000`,
      `committer ${author} <test@example.com> ${1_700_000_000 + mark} +0000`,
      `data ${msgBuf.byteLength}`,
      c.subject,
      ...(mark > 1 ? [`from :${mark - 1}`] : []),
      "",
    );
  }
  const res = Bun.spawnSync(["git", "fast-import", "--quiet"], {
    cwd: repoDir,
    stdin: Buffer.from(lines.join("\n"), "utf8"),
  });
  expect(res.exitCode).toBe(0);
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

describe("Bounded streaming Git log parser and route", () => {
  test("stops cleanly at maxOutputBytes with accurate cursor progress and zero corrupted records", async () => {
    const dir = await makeTempDir();
    const repoDir = path.join(dir, "repo");
    await mkdir(repoDir, { recursive: true });
    const total = 40;
    seedFastImportRepo(
      repoDir,
      Array.from({ length: total }, (_, i) => ({
        subject: `commit-${String(i + 1).padStart(3, "0")} ${"x".repeat(120)}`,
      })),
    );

    const seen: string[] = [];
    let offset = 0;
    let pages = 0;
    let sawByteTruncation = false;
    while (pages < 25) {
      pages += 1;
      const page = await runGitLogPage({
        gitBin: "git",
        cwd: repoDir,
        limit: 40,
        offset,
        maxOutputBytes: 2_500,
        timeoutMs: 10_000,
      });
      expect(page.ok).toBe(true);
      if (!page.ok) break;
      if (page.truncatedByBytes) sawByteTruncation = true;
      for (const c of page.commits) {
        expect(c.hash.length).toBe(40);
        seen.push(c.hash);
      }
      if (!page.hasMore) break;
      expect(page.nextCursor).toBeDefined();
      const next = Number(page.nextCursor);
      expect(next).toBeGreaterThan(offset);
      offset = next;
    }

    expect(sawByteTruncation).toBe(true);
    expect(seen.length).toBe(total);
    expect(new Set(seen).size).toBe(total);
  });

  test("caps oversized author and subject metadata within maxOutputBytes and sets recordTruncated", async () => {
    const dir = await makeTempDir();
    const repoDir = path.join(dir, "repo");
    await mkdir(repoDir, { recursive: true });
    seedFastImportRepo(repoDir, [
      {
        author: `Author_${"A".repeat(4_000)}`,
        subject: `Subject_${"S".repeat(8_000)}`,
      },
    ]);

    const page = await runGitLogPage({
      gitBin: "git",
      cwd: repoDir,
      limit: 5,
      offset: 0,
      maxOutputBytes: 4_096,
      maxRawReadBytes: 65_536,
      timeoutMs: 10_000,
    });
    expect(page.ok).toBe(true);
    if (!page.ok) return;
    expect(page.commits.length).toBe(1);
    expect(page.commits[0]!.recordTruncated).toBe(true);
    expect(page.commits[0]!.hash.length).toBe(40);
    expect(page.commits[0]!.author.length).toBeLessThanOrEqual(944);
    expect(page.commits[0]!.subject.length).toBeLessThanOrEqual(1_982);
  });

  test("returns record_too_large without fabricating incomplete records when exceeding maxRawReadBytes", async () => {
    const dir = await makeTempDir();
    const repoDir = path.join(dir, "repo");
    await mkdir(repoDir, { recursive: true });
    // Put oversized text in author so core metadata (field 3: date) cannot be reached within maxRawReadBytes.
    seedFastImportRepo(repoDir, [
      {
        author: `Author_${"Z".repeat(20_000)}`,
        subject: "Normal subject",
      },
    ]);

    const page = await runGitLogPage({
      gitBin: "git",
      cwd: repoDir,
      limit: 5,
      offset: 0,
      maxOutputBytes: 4_096,
      maxRawReadBytes: 8_192,
      timeoutMs: 10_000,
    });
    expect(page.ok).toBe(false);
    if (page.ok) return;
    expect(page.kind).toBe("record_too_large");
    expect(page.code).toBe("GIT_LOG_RECORD_TOO_LARGE");
  });

  test("supports AbortSignal cancellation and validates integer limit/cursor on HTTP route", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    seedFastImportRepo(repoDir, [{ subject: "initial commit" }]);

    const ac = new AbortController();
    ac.abort(new Error("cancelled"));
    const aborted = await runGitLogPage({
      gitBin: "git",
      cwd: repoDir,
      limit: 5,
      offset: 0,
      maxOutputBytes: 65_536,
      signal: ac.signal,
      timeoutMs: 10_000,
    });
    expect(aborted.ok).toBe(false);
    if (!aborted.ok) {
      expect(aborted.kind).toBe("aborted");
    }

    const started = await startGmcpServer({
      dataDir,
      env: { GMCP_BIND_HOST: "127.0.0.1" },
      portOverride: 0,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      disableBackgroundServices: true,
      logger: () => {},
    });
    const srv = started!;
    startedServers.push(srv);
    const token = await srv.runtime!.stores.tokens.getAdminToken();
    const headers = { "content-type": "application/json", authorization: `Bearer ${token}` };

    await fetch(`${srv.url}/api/admin/repos`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "upsert", repo: { id: "r1", name: "R1", path: repoDir, profile: "power" } }),
    });

    const fracLimit = await fetch(`${srv.url}/api/admin/repos/r1/git/log?limit=0.5`, { headers });
    expect(fracLimit.status).toBe(400);

    const negCursor = await fetch(`${srv.url}/api/admin/repos/r1/git/log?cursor=-1`, { headers });
    expect(negCursor.status).toBe(400);

    const badCursor = await fetch(`${srv.url}/api/admin/repos/r1/git/log?cursor=1.5`, { headers });
    expect(badCursor.status).toBe(400);
  });
});
