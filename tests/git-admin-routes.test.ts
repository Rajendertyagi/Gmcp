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
});
