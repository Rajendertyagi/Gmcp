import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { AuditLog } from "../src/security/audit.ts";
import { RepoEventBus } from "../src/mcp/events.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-p12-"));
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

function parseSse(text: string): Array<{ result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean } }> {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { return [JSON.parse(trimmed)]; } catch {}
  }
  const out = [];
  for (const b of text.split(/\r?\n\r?\n/)) {
    const d = b.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n").trim();
    if (d) {
      try {
        out.push(JSON.parse(d));
      } catch {
        // ignore
      }
    }
  }
  return out;
}

async function startServer() {
  const dir = await makeTempDir();
  const dataDir = path.join(dir, "data");
  const repoDir = path.join(dir, "repo");
  await mkdir(dataDir, { recursive: true });
  await mkdir(path.join(repoDir, "node_modules", "pkg"), { recursive: true });
  await mkdir(path.join(repoDir, "src"), { recursive: true });
  await Bun.write(path.join(repoDir, "node_modules", "pkg", "index.js"), "ignored");
  await Bun.write(path.join(repoDir, "src", "main.ts"), "foo bar foo\n");

  const { config } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
  const tokens = new TokenStore(dataDir);
  await tokens.load();
  const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
  const events = new RepoEventBus();
  const snapshots = new SnapshotStore(dataDir);
  const repos = new RepoRegistryStore(dataDir, tokens);
  await repos.load();
  await repos.upsertRepo({
    id: "demo",
    name: "Demo",
    path: repoDir,
    enabled: true,
    profile: "power",
    allowWrite: true,
    allowShell: true,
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
        getPublicBaseUrl: () => config.publicBaseUrl,
        audit,
        events,
        snapshots,
      }),
    },
    fetch() {
      return Response.json({ ok: false }, { status: 404 });
    },
  });
  servers.push(server);
  const base = server.url.toString().replace(/\/$/, "");
  const tok = (await tokens.issueToken({ clientId: "t", repoId: "demo", readOnly: false, resource: null })).accessToken;
  const tokRo = (await tokens.issueToken({ clientId: "t", repoId: "demo", readOnly: true, resource: null })).accessToken;

  const call = async (route: string, token: string, name: string, args: Record<string, unknown> = {}) => {
    const r = await fetch(`${base}${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const msg = parseSse(await r.text())[0];
    const text = msg?.result?.content?.[0]?.text ?? "";
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: r.status, isError: !!msg?.result?.isError, data };
  };

  const list = async (route: string, token: string) => {
    const r = await fetch(`${base}${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const msg = parseSse(await r.text())[0];
    return (msg?.result?.tools ?? []).map((t) => t.name);
  };

  return { repoDir, tok, tokRo, call, list, snapshots };
}

describe("Phase 12 daily-use tool completeness", () => {
  test("default ignore patterns skip node_modules unless includeIgnored:true", async () => {
    const { tok, call } = await startServer();

    const filtered = (await call("/mcp/demo", tok, "search_files", { pattern: "**/*" })).data as {
      matches: Array<{ path: string }>;
    };
    expect(filtered.matches.some((m) => m.path.includes("node_modules"))).toBe(false);
    expect(filtered.matches.some((m) => m.path === "src/main.ts")).toBe(true);

    const included = (await call("/mcp/demo", tok, "search_files", { pattern: "**/*", includeIgnored: true })).data as {
      matches: Array<{ path: string }>;
    };
    expect(included.matches.some((m) => m.path.includes("node_modules"))).toBe(true);
  });

  test("fs_edit_file reports matchCount, supports replaceAll, and enforces expectedSha256", async () => {
    const { repoDir, tok, call } = await startServer();
    const orig = "foo bar foo\n";
    const hash = createHash("sha256").update(orig).digest("hex");

    const badHash = await call("/mcp/demo", tok, "fs_edit_file", {
      path: "src/main.ts",
      target: "foo",
      replacement: "baz",
      expectedSha256: "0000",
    });
    expect(badHash.isError).toBe(true);

    const single = (await call("/mcp/demo", tok, "fs_edit_file", {
      path: "src/main.ts",
      target: "foo",
      replacement: "one",
      expectedSha256: hash,
    })).data as { matchCount: number; replacements: number; warning?: string; sha256: string };
    expect(single.matchCount).toBe(2);
    expect(single.replacements).toBe(1);
    expect(single.warning).toContain("matched 2 times");
    expect(await Bun.file(path.join(repoDir, "src", "main.ts")).text()).toBe("one bar foo\n");

    const all = (await call("/mcp/demo", tok, "fs_edit_file", {
      path: "src/main.ts",
      target: "e",
      replacement: "E",
      replaceAll: true,
      expectedSha256: single.sha256,
    })).data as { ok: boolean; replacements: number };
    expect(all.ok).toBe(true);
    expect(all.replacements).toBe(1);
  });

  test("fs_manage mkdir/rename/delete gated off /ro and snapshots deleted file", async () => {
    const { repoDir, tok, tokRo, call, list, snapshots } = await startServer();

    expect(await list("/mcp/demo", tok)).toContain("fs_manage");
    expect(await list("/mcp/demo", tok)).not.toContain("fs_manage_write");
    expect(await list("/mcp/demo/ro", tokRo)).not.toContain("fs_manage");
    expect(await list("/mcp/demo/ro", tokRo)).not.toContain("fs_manage_write");

    const mk = await call("/mcp/demo", tok, "fs_manage", { action: "mkdir", path: "sub/dir" });
    expect(mk.isError).toBe(false);

    const rn = await call("/mcp/demo", tok, "fs_manage", { action: "rename", path: "src/main.ts", newPath: "sub/dir/moved.ts" });
    expect(rn.isError).toBe(false);
    expect(await Bun.file(path.join(repoDir, "sub", "dir", "moved.ts")).exists()).toBe(true);

    const rootDel = await call("/mcp/demo", tok, "fs_manage", { action: "delete", path: "." });
    expect(rootDel.isError).toBe(true);

    const del = (await call("/mcp/demo", tok, "fs_manage", { action: "delete", path: "sub/dir/moved.ts", permanent: true })).data as {
      ok: boolean;
      snapshotId: string;
    };
    expect(del.ok).toBe(true);
    expect(await Bun.file(path.join(repoDir, "sub", "dir", "moved.ts")).exists()).toBe(false);

    // Snapshot revert brings the deleted file right back!
    const rev = await snapshots.revert(repoDir, "demo", del.snapshotId);
    expect(rev.ok).toBe(true);
    expect(await Bun.file(path.join(repoDir, "sub", "dir", "moved.ts")).exists()).toBe(true);
  });

  test("git_status, git_diff, git_log work on /ro and return clean read-only output", async () => {
    const { repoDir, tokRo, call, list } = await startServer();
    if (!Bun.which("git")) return;

    const run = async (args: string[]) => {
      const p = Bun.spawn(["git", ...args], { cwd: repoDir, stdout: "ignore", stderr: "ignore" });
      await p.exited;
    };
    await run(["init"]);
    await run(["config", "user.email", "t@example.com"]);
    await run(["config", "user.name", "Test"]);
    await run(["add", "src/main.ts"]);
    await run(["commit", "-m", "init"]);
    await Bun.write(path.join(repoDir, "src", "main.ts"), "modified\n");

    const roTools = await list("/mcp/demo/ro", tokRo);
    expect(roTools).toContain("git_status");
    expect(roTools).toContain("git_diff");
    expect(roTools).toContain("git_log");

    const st = (await call("/mcp/demo/ro", tokRo, "git_status")).data as { ok: boolean; isGit: boolean; unstaged: Array<{ path: string }> };
    expect(st.ok).toBe(true);
    expect(st.isGit).toBe(true);
    expect(st.unstaged.some((f) => f.path === "src/main.ts")).toBe(true);

    const diff = (await call("/mcp/demo/ro", tokRo, "git_diff")).data as { ok: boolean; stdout: string };
    expect(diff.ok).toBe(true);
    expect(diff.stdout).toContain("modified");

    const log = (await call("/mcp/demo/ro", tokRo, "git_log", { limit: 5 })).data as { ok: boolean; commits: Array<{ subject: string }> };
    expect(log.ok).toBe(true);
    expect(log.commits.some((c) => c.subject === "init")).toBe(true);
  });
});
