import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { AuditLog } from "../src/security/audit.ts";
import { createAdminRoutes } from "../src/http/routes-admin.ts";
import { createAdminV2Routes } from "../src/http/routes-admin-v2.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { RepoEventBus } from "../src/mcp/events.ts";
import { GoalsStore } from "../src/store/goals.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-b2-"));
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

function parseSseJson(text: string): unknown[] {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { return [JSON.parse(trimmed)]; } catch {}
  }
  const messages: unknown[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n")
      .trim();
    if (!data) continue;
    try {
      messages.push(JSON.parse(data));
    } catch {}
  }
  return messages;
}

async function mcpCall(base: string, route: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  const msgs = parseSseJson(text) as Array<{ result?: { content?: Array<{ text?: string }>; isError?: boolean } }>;
  const contentText = msgs[0]?.result?.content?.[0]?.text ?? "";
  let json: unknown = null;
  try {
    json = JSON.parse(contentText);
  } catch {}
  return { status: res.status, isError: Boolean(msgs[0]?.result?.isError), text: contentText, json };
}

async function startEnv() {
  const dir = await makeTempDir();
  const dataDir = path.join(dir, "data");
  const repoDir = path.join(dir, "repo");
  await mkdir(dataDir, { recursive: true });
  await mkdir(repoDir, { recursive: true });
  await writeFile(path.join(repoDir, "a.txt"), "hello world\n");

  const { config, store: configStore } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
  const tokens = new TokenStore(dataDir);
  await tokens.load();
  const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
  const events = new RepoEventBus();
  const snapshots = new SnapshotStore(dataDir);
  const goals = new GoalsStore(dataDir);
  await goals.load();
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

  const instanceId = Bun.randomUUIDv7();
  const getPublicBaseUrl = () => "";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: {
      ...createMcpRoutes({ config, registry: repos, tokens, version: "test", serverName: "gmcp-test", getPublicBaseUrl, audit, events, snapshots, goals }),
      ...createAdminRoutes({ config, configStore, tokens, repos, audit, version: "test", instanceId, dataDir, getPublicBaseUrl }),
      ...createAdminV2Routes({ config, configStore, repos, tokens, audit, events, snapshots, goals, version: "test", serverName: "gmcp-test", instanceId, dataDir, getPublicBaseUrl }),
    },
    fetch() {
      return new Response("no", { status: 404 });
    },
  });
  servers.push(server);
  return { base: server.url.toString().replace(/\/$/, ""), repoDir, adminToken: await tokens.getAdminToken() };
}

describe("Batch 2 MCP tools", () => {
  test("checkpoint_undo lists, diffs, gates restore on /ro, checks hash, and restores", async () => {
    const { base, repoDir } = await startEnv();
    const edit = await mcpCall(base, "/mcp/demo", "fs_edit_file", {
      path: "a.txt",
      target: "world",
      replacement: "GMcp",
    });
    expect(edit.isError).toBe(false);
    const snapId = (edit.json as { snapshotId: string }).snapshotId;
    const editedSha = (edit.json as { sha256: string }).sha256;

    const list = await mcpCall(base, "/mcp/demo/ro", "checkpoint_undo", { action: "list" });
    expect(list.isError).toBe(false);
    expect((list.json as { snapshots: Array<{ id: string }> }).snapshots[0]?.id).toBe(snapId);

    const diff = await mcpCall(base, "/mcp/demo/ro", "checkpoint_undo", { action: "diff", id: snapId });
    expect(diff.isError).toBe(false);
    expect((diff.json as { diff: string }).diff).toContain("-hello GMcp");
    expect((diff.json as { diff: string }).diff).toContain("+hello world");

    // restore blocked on /ro
    const roRestore = await mcpCall(base, "/mcp/demo/ro", "checkpoint_undo", { action: "restore", id: snapId });
    expect(roRestore.isError).toBe(true);

    // wrong current hash blocked
    const badHash = await mcpCall(base, "/mcp/demo", "checkpoint_undo", {
      action: "restore",
      id: snapId,
      expectedCurrentSha256: "0000",
    });
    expect(badHash.isError).toBe(true);

    // valid hash restores file
    const okRestore = await mcpCall(base, "/mcp/demo", "checkpoint_undo", {
      action: "restore",
      id: snapId,
      expectedCurrentSha256: editedSha,
    });
    expect(okRestore.isError).toBe(false);
    expect(await Bun.file(path.join(repoDir, "a.txt")).text()).toBe("hello world\n");
  });

  test("fs_manage copy, zip_create, and zip_extract roundtrip safely", async () => {
    const { base, repoDir } = await startEnv();
    await mkdir(path.join(repoDir, "dir"), { recursive: true });
    await writeFile(path.join(repoDir, "dir", "x.txt"), "zip payload");

    const cpRes = await mcpCall(base, "/mcp/demo", "fs_manage", {
      action: "copy",
      path: "dir",
      newPath: "dir-copy",
      recursive: true,
    });
    expect(cpRes.isError).toBe(false);
    expect(await Bun.file(path.join(repoDir, "dir-copy", "x.txt")).text()).toBe("zip payload");

    if (!Bun.which("tar")) return;
    const zc = await mcpCall(base, "/mcp/demo", "fs_manage", {
      action: "zip_create",
      path: "dir",
      newPath: "bundle.zip",
    });
    expect(zc.isError).toBe(false);

    const zx = await mcpCall(base, "/mcp/demo", "fs_manage", {
      action: "zip_extract",
      path: "bundle.zip",
      newPath: "extracted",
    });
    expect(zx.isError).toBe(false);
    expect(await Bun.file(path.join(repoDir, "extracted", "dir", "x.txt")).text()).toBe("zip payload");
  });

  test("git_status non-git, porcelain v2, git_diff summary/pagination, git_log pagination, and git_commit --only", async () => {
    const { base, repoDir } = await startEnv();
    if (!Bun.which("git")) return;

    // Clean non-git response
    const nonGit = await mcpCall(base, "/mcp/demo/ro", "git_status", {});
    expect(nonGit.isError).toBe(false);
    expect((nonGit.json as { isGit: boolean }).isGit).toBe(false);

    const run = async (args: string[]) => {
      const p = Bun.spawn(["git", ...args], { cwd: repoDir, stdout: "ignore", stderr: "ignore" });
      await p.exited;
    };
    await run(["init"]);
    await run(["config", "user.email", "t@example.com"]);
    await run(["config", "user.name", "Test"]);
    await writeFile(path.join(repoDir, "b.txt"), "file b\n");
    await writeFile(path.join(repoDir, "c.txt"), "file c\n");
    await run(["add", "a.txt"]);
    await run(["commit", "-m", "first"]);

    // Stage b.txt unrelated, commit only c.txt via git_commit
    await run(["add", "b.txt"]);
    const commitRes = await mcpCall(base, "/mcp/demo", "git_commit", {
      paths: ["c.txt"],
      message: "only c",
    });
    expect(commitRes.isError).toBe(false);

    const st = await mcpCall(base, "/mcp/demo/ro", "git_status", {});
    const stJson = st.json as { isGit: boolean; staged: Array<{ path: string }>; dirtyCount: number };
    expect(stJson.isGit).toBe(true);
    expect(stJson.staged.map((f) => f.path)).toEqual(["b.txt"]);

    // git_log pagination
    const log1 = await mcpCall(base, "/mcp/demo/ro", "git_log", { limit: 1 });
    const l1Json = log1.json as { count: number; truncated: boolean; nextCursor: string; commits: Array<{ subject: string }> };
    expect(l1Json.count).toBe(1);
    expect(l1Json.truncated).toBe(true);
    expect(l1Json.commits[0]?.subject).toBe("only c");

    const log2 = await mcpCall(base, "/mcp/demo/ro", "git_log", { limit: 1, cursor: l1Json.nextCursor });
    expect((log2.json as { commits: Array<{ subject: string }> }).commits[0]?.subject).toBe("first");

    // git_diff summaryOnly + range
    const diffStat = await mcpCall(base, "/mcp/demo/ro", "git_diff", { range: "HEAD~1..HEAD", summaryOnly: true });
    expect(diffStat.isError).toBe(false);
    expect((diffStat.json as { stdout: string }).stdout).toContain("c.txt");
  });

  test("Goals tools + revision tracking + admin API", async () => {
    const { base, adminToken } = await startEnv();
    const added = await mcpCall(base, "/mcp/demo", "add_goal", { title: "Ship Batch 2", note: "verify tests" });
    expect(added.isError).toBe(false);
    const goal = (added.json as { goal: { id: string; revision: number; status: string } }).goal;
    expect(goal.revision).toBe(1);
    expect(goal.status).toBe("open");

    // Stale revision fails
    const stale = await mcpCall(base, "/mcp/demo", "update_goal", {
      id: goal.id,
      note: "bad",
      expectedRevision: 99,
    });
    expect(stale.isError).toBe(true);

    // Valid update increments revision
    const upd = await mcpCall(base, "/mcp/demo", "update_goal", {
      id: goal.id,
      note: "all tests green",
      expectedRevision: 1,
    });
    expect(upd.isError).toBe(false);
    expect((upd.json as { goal: { revision: number } }).goal.revision).toBe(2);

    // Complete by title keyword
    const done = await mcpCall(base, "/mcp/demo", "complete_goal", { title: "Batch 2" });
    expect(done.isError).toBe(false);
    expect((done.json as { goal: { status: string; revision: number } }).goal.status).toBe("completed");
    expect((done.json as { goal: { revision: number } }).goal.revision).toBe(3);

    // list_goals read-only filter
    const listOpen = await mcpCall(base, "/mcp/demo/ro", "list_goals", { status: "open" });
    expect((listOpen.json as { total: number }).total).toBe(0);
    const listDone = await mcpCall(base, "/mcp/demo/ro", "list_goals", { status: "completed" });
    expect((listDone.json as { total: number }).total).toBe(1);

    // Admin API returns goal and supports delete
    const h = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };
    const aGet = await (await fetch(`${base}/api/admin/repos/demo/goals`, { headers: h })).json() as { goals: Array<{ id: string }> };
    expect(aGet.goals.length).toBe(1);
    const aDel = await fetch(`${base}/api/admin/repos/demo/goals`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ action: "delete", id: goal.id }),
    });
    expect(aDel.status).toBe(200);
  });

  test("audit regressions: zip-slip/ADS, self-copy, self-zip, binary delete snapshot skip, empty git_log, unknown repo goals", async () => {
    const { base, repoDir, adminToken } = await startEnv();

    // 1. copy directory into itself rejected
    await mkdir(path.join(repoDir, "selfdir"), { recursive: true });
    const selfCopy = await mcpCall(base, "/mcp/demo", "fs_manage", {
      action: "copy",
      path: "selfdir",
      newPath: "selfdir/child",
      recursive: true,
    });
    expect(selfCopy.isError).toBe(true);

    // 2. zip_create output inside source rejected
    const selfZip = await mcpCall(base, "/mcp/demo", "fs_manage", {
      action: "zip_create",
      path: "selfdir",
      newPath: "selfdir/out.zip",
    });
    expect(selfZip.isError).toBe(true);

    // 3. zip_extract rejects zip-slip and ADS ':' entries
    if (Bun.which("tar") && Bun.which("python")) {
      const slipZip = path.join(repoDir, "slip.zip");
      const p1 = Bun.spawn(["python", "-c", "import zipfile,sys; zf=zipfile.ZipFile(sys.argv[1],'w'); zf.writestr('../evil.txt','x'); zf.close()", slipZip]);
      await p1.exited;
      const r1 = await mcpCall(base, "/mcp/demo", "fs_manage", { action: "zip_extract", path: "slip.zip", newPath: "out1" });
      expect(r1.isError).toBe(true);
      expect(r1.text.toLowerCase()).toContain("zip-slip");

      const adsZip = path.join(repoDir, "ads.zip");
      const p2 = Bun.spawn(["python", "-c", "import zipfile,sys; zf=zipfile.ZipFile(sys.argv[1],'w'); zf.writestr('sub/file.txt:stream','x'); zf.close()", adsZip]);
      await p2.exited;
      const r2 = await mcpCall(base, "/mcp/demo", "fs_manage", { action: "zip_extract", path: "ads.zip", newPath: "out2" });
      expect(r2.isError).toBe(true);
      expect(r2.text.toLowerCase()).toContain("ads");
    }

    // 4. deleting a binary file skips snapshot creation
    await Bun.write(path.join(repoDir, "bin.dat"), new Uint8Array([1, 2, 0, 3, 4]));
    const delBin = await mcpCall(base, "/mcp/demo", "fs_manage", { action: "delete", path: "bin.dat", permanent: true });
    expect(delBin.isError).toBe(false);
    expect((delBin.json as { snapshotId?: string }).snapshotId).toBeUndefined();

    // 5. git_log on empty repo with 0 commits returns clean empty list
    if (Bun.which("git")) {
      const gi = Bun.spawn(["git", "init"], { cwd: repoDir, stdout: "ignore", stderr: "ignore" });
      await gi.exited;
      const gl = await mcpCall(base, "/mcp/demo/ro", "git_log", { limit: 5 });
      expect(gl.isError).toBe(false);
      expect((gl.json as { count: number; commits: unknown[] }).count).toBe(0);
    }

    // 6. Goals admin endpoint rejects nonexistent repo and whitespace-only title
    const h = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };
    expect((await fetch(`${base}/api/admin/repos/nope/goals`, { headers: h })).status).toBe(404);
    expect((await fetch(`${base}/api/admin/repos/demo/goals`, { method: "POST", headers: h, body: JSON.stringify({ action: "add", title: "   " }) })).status).toBe(400);
    const wsGoal = await mcpCall(base, "/mcp/demo", "add_goal", { title: "   " });
    expect(wsGoal.isError).toBe(true);
  });

  test("stress-test polish: clean Not found errors, non-git diff/log, zip aliases, delete_goal", async () => {
    const { base, repoDir } = await startEnv();

    // 1. Clean Not found errors (no raw ENOENT or absolute host path leak)
    for (const [tool, args] of [
      ["workspace_spec", { path: "missing-dir" }],
      ["fs_outline", { path: "missing.ts" }],
      ["workspace_spec", { path: "missing.txt" }],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await mcpCall(base, "/mcp/demo/ro", tool, args);
      expect(res.isError).toBe(true);
      expect(res.text).toContain("Not found:");
      expect(res.text).not.toContain("ENOENT:");
      expect(res.text).not.toContain(repoDir);
    }

    // 2. Non-git git_diff and git_log return clean isGit:false
    if (Bun.which("git")) {
      const gd = await mcpCall(base, "/mcp/demo/ro", "git_diff", {});
      expect(gd.isError).toBe(false);
      expect((gd.json as { isGit: boolean }).isGit).toBe(false);
      const gl = await mcpCall(base, "/mcp/demo/ro", "git_log", {});
      expect(gl.isError).toBe(false);
      expect((gl.json as { isGit: boolean }).isGit).toBe(false);
    }

    // 3. zip_create / zip_extract aliases (sources, archivePath, destination)
    if (Bun.which("tar")) {
      const zc = await mcpCall(base, "/mcp/demo", "fs_manage", {
        action: "zip_create",
        sources: ["a.txt"],
        archivePath: "aliased.zip",
      });
      expect(zc.isError).toBe(false);
      const zx = await mcpCall(base, "/mcp/demo", "fs_manage", {
        action: "zip_extract",
        archivePath: "aliased.zip",
        destination: "aliased-out",
      });
      expect(zx.isError).toBe(false);
      expect(await Bun.file(path.join(repoDir, "aliased-out", "a.txt")).text()).toBe("hello world\n");
    }

    // 4. delete_goal cleans up goals
    const created = await mcpCall(base, "/mcp/demo", "add_goal", { title: "Temp goal" });
    const gid = (created.json as { goal: { id: string } }).goal.id;
    const delOk = await mcpCall(base, "/mcp/demo", "delete_goal", { id: gid });
    expect(delOk.isError).toBe(false);
    const delMiss = await mcpCall(base, "/mcp/demo", "delete_goal", { id: gid });
    expect(delMiss.isError).toBe(true);
  });
});
