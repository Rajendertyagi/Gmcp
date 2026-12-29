import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { AuditLog } from "../src/security/audit.ts";
import { RepoEventBus } from "../src/mcp/events.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { createAdminV2Routes } from "../src/http/routes-admin-v2.ts";
import { runOneShotCommand } from "../src/mcp/tools/proc.ts";
import { resolveGitBin } from "../src/ops/binaries.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-git-admin-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.stop(true);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Pass 3: Read-only Git admin endpoints", () => {
  test("git/changes and git/diff handle Git repo (modified/staged/untracked), non-Git repo, and path traversal", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const gitRepo = path.join(dir, "gitrepo");
    const plainRepo = path.join(dir, "plainrepo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(gitRepo, { recursive: true });
    await mkdir(plainRepo, { recursive: true });

    const gitBin = resolveGitBin()!;
    await writeFile(path.join(gitRepo, "a.txt"), "line1\nline2\n");
    await writeFile(path.join(gitRepo, "b.txt"), "old\n");
    await runOneShotCommand({ cmd: [gitBin, "init"], cwd: gitRepo, timeoutMs: 5_000 });
    await runOneShotCommand({ cmd: [gitBin, "config", "user.email", "t@t.local"], cwd: gitRepo, timeoutMs: 5_000 });
    await runOneShotCommand({ cmd: [gitBin, "config", "user.name", "T"], cwd: gitRepo, timeoutMs: 5_000 });
    await runOneShotCommand({ cmd: [gitBin, "add", "."], cwd: gitRepo, timeoutMs: 5_000 });
    await runOneShotCommand({ cmd: [gitBin, "commit", "-m", "init"], cwd: gitRepo, timeoutMs: 5_000 });

    // Modified unstaged a.txt, staged b.txt, untracked new.txt
    await writeFile(path.join(gitRepo, "a.txt"), "line1\nchanged\n");
    await writeFile(path.join(gitRepo, "b.txt"), "new\n");
    await runOneShotCommand({ cmd: [gitBin, "add", "b.txt"], cwd: gitRepo, timeoutMs: 5_000 });
    await writeFile(path.join(gitRepo, "new.txt"), "hello world\n");

    const { config, store: configStore } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    const tokens = new TokenStore(dataDir);
    await tokens.load();
    const adminToken = await tokens.getAdminToken();
    const repos = new RepoRegistryStore(dataDir, tokens);
    await repos.load();
    await repos.upsertRepo({ id: "gitr", name: "GitR", path: gitRepo, enabled: true, profile: "power", allowWrite: true, allowShell: true });
    await repos.upsertRepo({ id: "plain", name: "Plain", path: plainRepo, enabled: true, profile: "standard", allowWrite: true, allowShell: false });

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createAdminV2Routes({
          config,
          configStore,
          repos,
          tokens,
          audit: new AuditLog(dataDir, () => config.limits.maxAuditFileBytes),
          events: new RepoEventBus(),
          snapshots: new SnapshotStore(dataDir),
          version: "test",
          serverName: "gmcp",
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
    const headers = { authorization: `Bearer ${adminToken}` };

    // Non-Git repo returns isGit: false with HTTP 200
    const nonGit = await fetch(`${base}/api/admin/repos/plain/git/changes`, { headers });
    expect(nonGit.status).toBe(200);
    const nonGitJson = (await nonGit.json()) as { ok: boolean; isGit: boolean };
    expect(nonGitJson.ok).toBe(true);
    expect(nonGitJson.isGit).toBe(false);

    // Git repo returns modified + staged + untracked counts
    const ch = (await (await fetch(`${base}/api/admin/repos/gitr/git/changes`, { headers })).json()) as {
      ok: boolean;
      isGit: boolean;
      counts: { total: number; modified: number; untracked: number };
      files: Array<{ path: string; status: string; staged: boolean; unstaged: boolean }>;
    };
    expect(ch.ok).toBe(true);
    expect(ch.isGit).toBe(true);
    expect(ch.counts.total).toBe(3);
    expect(ch.counts.modified).toBe(2);
    expect(ch.counts.untracked).toBe(1);

    // Modified diff
    const dMod = (await (await fetch(`${base}/api/admin/repos/gitr/git/diff?path=a.txt&scope=unstaged`, { headers })).json()) as {
      ok: boolean;
      diff: string;
    };
    expect(dMod.ok).toBe(true);
    expect(dMod.diff).toContain("-line2");
    expect(dMod.diff).toContain("+changed");

    // Staged diff
    const dStaged = (await (await fetch(`${base}/api/admin/repos/gitr/git/diff?path=b.txt&scope=staged`, { headers })).json()) as {
      ok: boolean;
      diff: string;
    };
    expect(dStaged.diff).toContain("-old");
    expect(dStaged.diff).toContain("+new");

    // Untracked synthetic diff
    const dNew = (await (await fetch(`${base}/api/admin/repos/gitr/git/diff?path=new.txt`, { headers })).json()) as {
      ok: boolean;
      diff: string;
      isUntracked?: boolean;
    };
    expect(dNew.isUntracked).toBe(true);
    expect(dNew.diff).toContain("+++ b/new.txt");
    expect(dNew.diff).toContain("+hello world");

    // Path traversal rejected
    const trav = await fetch(`${base}/api/admin/repos/gitr/git/diff?path=../secret.txt`, { headers });
    expect(trav.status).toBe(403);
  });

  test("POST /api/admin/repos/:repoId/file saves with expectedSha256 guard, detects 409 conflict, and enforces read-only/paused 403", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const rwRepo = path.join(dir, "rw");
    const roRepo = path.join(dir, "ro");
    await mkdir(dataDir, { recursive: true });
    await mkdir(rwRepo, { recursive: true });
    await mkdir(roRepo, { recursive: true });
    await writeFile(path.join(rwRepo, "hello.ts"), "export const x = 1;\n");
    await writeFile(path.join(roRepo, "note.txt"), "readonly\n");

    const { config, store: configStore } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    const tokens = new TokenStore(dataDir);
    await tokens.load();
    const adminToken = await tokens.getAdminToken();
    const repos = new RepoRegistryStore(dataDir, tokens);
    await repos.load();
    await repos.upsertRepo({ id: "rw", name: "RW", path: rwRepo, enabled: true, profile: "power", allowWrite: true, allowShell: false });
    await repos.upsertRepo({ id: "ro", name: "RO", path: roRepo, enabled: true, profile: "readonly", allowWrite: false, allowShell: false });

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createAdminV2Routes({
          config,
          configStore,
          repos,
          tokens,
          audit: new AuditLog(dataDir, () => config.limits.maxAuditFileBytes),
          events: new RepoEventBus(),
          snapshots: new SnapshotStore(dataDir),
          version: "test",
          serverName: "gmcp",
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
    const headers = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    // GET returns sha256
    const getRes = await fetch(`${base}/api/admin/repos/rw/file?path=hello.ts`, { headers });
    expect(getRes.status).toBe(200);
    const initial = (await getRes.json()) as { ok: boolean; sha256: string; content: string };
    expect(initial.ok).toBe(true);
    expect(initial.sha256.length).toBe(64);

    // Happy-path save with matching expectedSha256
    const saveRes = await fetch(`${base}/api/admin/repos/rw/file`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: "hello.ts", content: "export const x = 2;\n", expectedSha256: initial.sha256 }),
    });
    expect(saveRes.status).toBe(200);
    const saved = (await saveRes.json()) as { ok: boolean; sha256: string };
    expect(saved.ok).toBe(true);
    expect(saved.sha256).not.toBe(initial.sha256);

    // Stale expectedSha256 returns 409 Conflict
    const conflictRes = await fetch(`${base}/api/admin/repos/rw/file`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: "hello.ts", content: "export const x = 3;\n", expectedSha256: initial.sha256 }),
    });
    expect(conflictRes.status).toBe(409);

    // Read-only repo returns 403
    const roRes = await fetch(`${base}/api/admin/repos/ro/file`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: "note.txt", content: "hacked\n" }),
    });
    expect(roRes.status).toBe(403);

    // Paused writes returns 403
    await repos.setPausedWrites("rw", true);
    const pausedRes = await fetch(`${base}/api/admin/repos/rw/file`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: "hello.ts", content: "export const x = 4;\n", expectedSha256: saved.sha256 }),
    });
    expect(pausedRes.status).toBe(403);
  });

  test("git/log, git/commit, and git/range-diff inspect pushed/root commits, ref ranges, and reject invalid input", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const gitRepo = path.join(dir, "gitrepo");
    const plainRepo = path.join(dir, "plainrepo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(gitRepo, { recursive: true });
    await mkdir(plainRepo, { recursive: true });

    const gitBin = resolveGitBin()!;
    await runOneShotCommand({ cmd: [gitBin, "init"], cwd: gitRepo, timeoutMs: 5_000 });
    await runOneShotCommand({ cmd: [gitBin, "config", "user.email", "t@t.local"], cwd: gitRepo, timeoutMs: 5_000 });
    await runOneShotCommand({ cmd: [gitBin, "config", "user.name", "T"], cwd: gitRepo, timeoutMs: 5_000 });

    // Root commit
    await writeFile(path.join(gitRepo, "app.ts"), "export const v = 1;\n");
    await runOneShotCommand({ cmd: [gitBin, "add", "app.ts"], cwd: gitRepo, timeoutMs: 5_000 });
    await runOneShotCommand({ cmd: [gitBin, "commit", "-m", "root commit"], cwd: gitRepo, timeoutMs: 5_000 });

    // Second commit
    await writeFile(path.join(gitRepo, "app.ts"), "export const v = 2;\n");
    await writeFile(path.join(gitRepo, "extra.ts"), "export const e = true;\n");
    await runOneShotCommand({ cmd: [gitBin, "add", "."], cwd: gitRepo, timeoutMs: 5_000 });
    await runOneShotCommand({ cmd: [gitBin, "commit", "-m", "second commit"], cwd: gitRepo, timeoutMs: 5_000 });

    const { config, store: configStore } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    const tokens = new TokenStore(dataDir);
    await tokens.load();
    const adminToken = await tokens.getAdminToken();
    const repos = new RepoRegistryStore(dataDir, tokens);
    await repos.load();
    await repos.upsertRepo({ id: "gitr", name: "GitR", path: gitRepo, enabled: true, profile: "power", allowWrite: true, allowShell: true });
    await repos.upsertRepo({ id: "plain", name: "Plain", path: plainRepo, enabled: true, profile: "standard", allowWrite: true, allowShell: false });

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createAdminV2Routes({
          config,
          configStore,
          repos,
          tokens,
          audit: new AuditLog(dataDir, () => config.limits.maxAuditFileBytes),
          events: new RepoEventBus(),
          snapshots: new SnapshotStore(dataDir),
          version: "test",
          serverName: "gmcp",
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
    const headers = { authorization: `Bearer ${adminToken}` };

    // Non-Git repo returns isGit: false cleanly
    const plainRes = (await (await fetch(`${base}/api/admin/repos/plain/git/log`, { headers })).json()) as {
      ok: boolean;
      isGit: boolean;
      commits: unknown[];
    };
    expect(plainRes.ok).toBe(true);
    expect(plainRes.isGit).toBe(false);
    expect(plainRes.commits.length).toBe(0);

    // Log returns 2 commits newest first
    const logRes = (await (await fetch(`${base}/api/admin/repos/gitr/git/log?limit=1`, { headers })).json()) as {
      ok: boolean;
      isGit: boolean;
      count: number;
      truncated: boolean;
      nextCursor?: string;
      commits: Array<{ hash: string; subject: string }>;
    };
    expect(logRes.ok).toBe(true);
    expect(logRes.isGit).toBe(true);
    expect(logRes.count).toBe(1);
    expect(logRes.truncated).toBe(true);
    expect(logRes.nextCursor).toBe("1");
    expect(logRes.commits[0]?.subject).toBe("second commit");
    const secondSha = logRes.commits[0]!.hash;

    // Next page gives root commit
    const page2 = (await (await fetch(`${base}/api/admin/repos/gitr/git/log?limit=1&cursor=1`, { headers })).json()) as {
      commits: Array<{ hash: string; subject: string }>;
    };
    expect(page2.commits[0]?.subject).toBe("root commit");
    const rootSha = page2.commits[0]!.hash;

    // Commit detail handles root commit
    const rootDetail = (await (await fetch(`${base}/api/admin/repos/gitr/git/commit?sha=${rootSha}`, { headers })).json()) as {
      ok: boolean;
      commit: { parents: string[] };
      files: Array<{ path: string; status: string; additions: number }>;
    };
    expect(rootDetail.ok).toBe(true);
    expect(rootDetail.commit.parents.length).toBe(0);
    expect(rootDetail.files.length).toBe(1);
    expect(rootDetail.files[0]?.path).toBe("app.ts");
    expect(rootDetail.files[0]?.status).toBe("A");
    expect(rootDetail.files[0]?.additions).toBe(1);

    // Single-commit diff via range-diff?sha=
    const singleDiff = (await (await fetch(`${base}/api/admin/repos/gitr/git/range-diff?sha=${secondSha}&path=app.ts`, { headers })).json()) as {
      ok: boolean;
      diff: string;
    };
    expect(singleDiff.ok).toBe(true);
    expect(singleDiff.diff).toContain("-export const v = 1;");
    expect(singleDiff.diff).toContain("+export const v = 2;");

    // Range diff via base & head
    const rangeDiff = (await (await fetch(`${base}/api/admin/repos/gitr/git/range-diff?base=${rootSha}&head=${secondSha}&path=extra.ts`, { headers })).json()) as {
      ok: boolean;
      diff: string;
    };
    expect(rangeDiff.ok).toBe(true);
    expect(rangeDiff.diff).toContain("+export const e = true;");

    // Invalid ref/range rejected with 400
    const badRange = await fetch(`${base}/api/admin/repos/gitr/git/log?range=--evil`, { headers });
    expect(badRange.status).toBe(400);
    const badSha = await fetch(`${base}/api/admin/repos/gitr/git/range-diff?sha=abc..def`, { headers });
    expect(badSha.status).toBe(400);

    // Path traversal rejected with 403
    const trav = await fetch(`${base}/api/admin/repos/gitr/git/range-diff?sha=${secondSha}&path=../secret.txt`, { headers });
    expect(trav.status).toBe(403);
  });

  test("git/diff-files hydrates unstaged/staged/untracked pairs with sha256 lock and rejects binary/traversal", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const gitRepo = path.join(dir, "gitrepo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(gitRepo, { recursive: true });

    const gitBin = resolveGitBin()!;
    await writeFile(path.join(gitRepo, "a.txt"), "line1\nline2\n");
    await writeFile(path.join(gitRepo, "b.txt"), "base-b\n");
    await runOneShotCommand({ cmd: [gitBin, "init"], cwd: gitRepo, timeoutMs: 5_000 });
    await runOneShotCommand({ cmd: [gitBin, "config", "user.email", "t@t.local"], cwd: gitRepo, timeoutMs: 5_000 });
    await runOneShotCommand({ cmd: [gitBin, "config", "user.name", "T"], cwd: gitRepo, timeoutMs: 5_000 });
    await runOneShotCommand({ cmd: [gitBin, "add", "."], cwd: gitRepo, timeoutMs: 5_000 });
    await runOneShotCommand({ cmd: [gitBin, "commit", "-m", "init"], cwd: gitRepo, timeoutMs: 5_000 });

    // Unstaged modification on a.txt, staged modification on b.txt, untracked c.txt, binary bin.dat
    await writeFile(path.join(gitRepo, "a.txt"), "line1\nedited\n");
    await writeFile(path.join(gitRepo, "b.txt"), "staged-b\n");
    await runOneShotCommand({ cmd: [gitBin, "add", "b.txt"], cwd: gitRepo, timeoutMs: 5_000 });
    await writeFile(path.join(gitRepo, "c.txt"), "untracked-c\n");
    await writeFile(path.join(gitRepo, "bin.dat"), new Uint8Array([0, 1, 2, 3]));

    const { config, store: configStore } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    const tokens = new TokenStore(dataDir);
    await tokens.load();
    const adminToken = await tokens.getAdminToken();
    const repos = new RepoRegistryStore(dataDir, tokens);
    await repos.load();
    await repos.upsertRepo({ id: "gitr", name: "GitR", path: gitRepo, enabled: true, profile: "power", allowWrite: true, allowShell: true });

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createAdminV2Routes({
          config,
          configStore,
          repos,
          tokens,
          audit: new AuditLog(dataDir, () => config.limits.maxAuditFileBytes),
          events: new RepoEventBus(),
          snapshots: new SnapshotStore(dataDir),
          version: "test",
          serverName: "gmcp",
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

    const base = `http://127.0.0.1:${server.port}`;
    const headers = { authorization: `Bearer ${adminToken}` };

    // 1. Unstaged modified file returns index oldFile, working tree newFile, and matching sha256
    const unstaged = (await (await fetch(`${base}/api/admin/repos/gitr/git/diff-files?path=a.txt&scope=unstaged`, { headers })).json()) as {
      ok: boolean;
      oldFile: { name: string; contents: string } | null;
      newFile: { name: string; contents: string };
      sha256?: string;
    };
    expect(unstaged.ok).toBe(true);
    expect(unstaged.oldFile?.contents).toBe("line1\nline2\n");
    expect(unstaged.newFile.contents).toBe("line1\nedited\n");
    expect(typeof unstaged.sha256).toBe("string");

    // 2. Saving inline edit with returned expectedSha256 succeeds, and reusing stale sha256 returns 409
    const saveOk = await fetch(`${base}/api/admin/repos/gitr/file`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ path: "a.txt", content: "line1\ninline-saved\n", expectedSha256: unstaged.sha256 }),
    });
    expect(saveOk.status).toBe(200);

    const saveStale = await fetch(`${base}/api/admin/repos/gitr/file`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ path: "a.txt", content: "line1\nstale\n", expectedSha256: unstaged.sha256 }),
    });
    expect(saveStale.status).toBe(409);

    // 3. Staged scope returns HEAD oldFile and index newFile
    const staged = (await (await fetch(`${base}/api/admin/repos/gitr/git/diff-files?path=b.txt&scope=staged`, { headers })).json()) as {
      ok: boolean;
      oldFile: { name: string; contents: string } | null;
      newFile: { name: string; contents: string };
    };
    expect(staged.ok).toBe(true);
    expect(staged.oldFile?.contents).toBe("base-b\n");
    expect(staged.newFile.contents).toBe("staged-b\n");

    // 4. Untracked file returns oldFile: null and working tree newFile + sha256
    const untracked = (await (await fetch(`${base}/api/admin/repos/gitr/git/diff-files?path=c.txt&scope=unstaged`, { headers })).json()) as {
      ok: boolean;
      oldFile: { name: string; contents: string } | null;
      newFile: { name: string; contents: string };
      sha256?: string;
    };
    expect(untracked.ok).toBe(true);
    expect(untracked.oldFile).toBeNull();
    expect(untracked.newFile.contents).toBe("untracked-c\n");
    expect(typeof untracked.sha256).toBe("string");

    // 5. Binary file rejected with 400
    const binRes = await fetch(`${base}/api/admin/repos/gitr/git/diff-files?path=bin.dat&scope=unstaged`, { headers });
    expect(binRes.status).toBe(400);

    // 6. Path traversal rejected with 403
    const travRes = await fetch(`${base}/api/admin/repos/gitr/git/diff-files?path=../escape.txt&scope=unstaged`, { headers });
    expect(travRes.status).toBe(403);

    // 7. Renamed-then-edited (RM): unstaged reads index baseline at new path, staged reads HEAD at old path
    await runOneShotCommand({ cmd: [gitBin, "mv", "b.txt", "b-renamed.txt"], cwd: gitRepo, timeoutMs: 5_000 });
    await writeFile(path.join(gitRepo, "b-renamed.txt"), "renamed-and-edited-b\n");
    const rmUnstaged = (await (
      await fetch(`${base}/api/admin/repos/gitr/git/diff-files?path=b-renamed.txt&oldPath=b.txt&scope=unstaged`, { headers })
    ).json()) as {
      ok: boolean;
      oldFile: { name: string; contents: string } | null;
      newFile: { name: string; contents: string };
    };
    expect(rmUnstaged.ok).toBe(true);
    expect(rmUnstaged.oldFile?.name).toBe("b-renamed.txt");
    expect(rmUnstaged.oldFile?.contents).toBe("staged-b\n");
    expect(rmUnstaged.newFile.contents).toBe("renamed-and-edited-b\n");

    const rmStaged = (await (
      await fetch(`${base}/api/admin/repos/gitr/git/diff-files?path=b-renamed.txt&oldPath=b.txt&scope=staged`, { headers })
    ).json()) as {
      ok: boolean;
      oldFile: { name: string; contents: string } | null;
      newFile: { name: string; contents: string };
    };
    expect(rmStaged.ok).toBe(true);
    expect(rmStaged.oldFile?.name).toBe("b.txt");
    expect(rmStaged.oldFile?.contents).toBe("base-b\n");
    expect(rmStaged.newFile.contents).toBe("staged-b\n");
  });
});
