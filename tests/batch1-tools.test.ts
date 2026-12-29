import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { loadConfig } from "../src/config.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { AuditLog } from "../src/security/audit.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { RepoEventBus } from "../src/mcp/events.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";
import { readTextPreserveBom } from "../src/mcp/tools/shared.ts";
import { searchContentFallback, searchContentWithRg } from "../src/mcp/tools/search.ts";
import { resolveRgBin } from "../src/ops/binaries.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-b1-"));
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

async function startEnv(opts?: { allowShell?: boolean; gitFile?: boolean }) {
  const dir = await makeTempDir();
  const dataDir = path.join(dir, "data");
  const repoDir = path.join(dir, "repo");
  await mkdir(dataDir, { recursive: true });
  await mkdir(path.join(repoDir, "src"), { recursive: true });

  if (opts?.gitFile) {
    const gitTarget = path.join(dir, "real-git-dir");
    await mkdir(path.join(gitTarget, "refs", "heads"), { recursive: true });
    await writeFile(path.join(gitTarget, "HEAD"), "ref: refs/heads/feat/worktree\n");
    await writeFile(path.join(gitTarget, "refs", "heads", "feat/worktree").replace("feat/worktree", "main"), "abc\n").catch(() => {});
    await writeFile(path.join(repoDir, ".git"), `gitdir: ${gitTarget}\n`);
  } else {
    await mkdir(path.join(repoDir, ".git", "refs", "heads"), { recursive: true });
    await writeFile(path.join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n");
    await writeFile(path.join(repoDir, ".git", "refs", "heads", "main"), "0123456789abcdef0123456789abcdef01234567\n");
  }

  await writeFile(
    path.join(repoDir, "src", "app.ts"),
    [
      "export interface User { id: string; }",
      "export class UserService {",
      "  greet(name: string) { return `hi ${name}`; }",
      "}",
      "export function helper(x: number): number {",
      "  return x * 2;",
      "}",
      "export const double = (n: number) => n * 2;",
    ].join("\n") + "\n",
  );
  await writeFile(
    path.join(repoDir, "src", "script.py"),
    ["class Greeter:", "    def hello(self):", "        return 'hi'", "", "def standalone():", "    return 42"].join("\n") + "\n",
  );
  await writeFile(
    path.join(repoDir, "README.md"),
    ["# Title", "intro", "## Usage", "run it", "```md", "# not a heading", "```"].join("\n") + "\n",
  );
  // CRLF + BOM file for line-ending preservation test
  await writeFile(path.join(repoDir, "win.txt"), "\uFEFFalpha\r\nbeta\r\ngamma\r\ndelta\r\n");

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
    profile: opts?.allowShell ? "power" : "standard",
    allowWrite: true,
    allowShell: Boolean(opts?.allowShell),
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
        events,
        snapshots,
      }),
    },
    fetch() {
      return new Response("no", { status: 404 });
    },
  });
  servers.push(server);
  return { base: server.url.toString().replace(/\/$/, ""), repoDir };
}

describe("Batch 1 MCP tools", () => {
  test("repo_info handles .git directory and .git file + repo_guide reports live limits", async () => {
    const dirEnv = await startEnv({ gitFile: false });
    const spec = await mcpCall(dirEnv.base, "/mcp/demo/ro", "repo_info", { maxDepth: 2 });
    expect(spec.isError).toBe(false);
    const sJson = spec.json as { git: { isGit: boolean; kind: string; branch: string; head: string }; tree: Array<{ path: string }>; limits: { maxFileReadBytes: number } };
    expect(sJson.git.isGit).toBe(true);
    expect(sJson.git.kind).toBe("directory");
    expect(sJson.git.branch).toBe("main");
    expect(sJson.git.head).toBe("0123456789ab");
    expect(sJson.tree.some((e) => e.path === "src/app.ts")).toBe(true);
    expect(sJson.limits.maxFileReadBytes).toBeGreaterThan(0);

    const wtEnv = await startEnv({ gitFile: true });
    const wtSpec = await mcpCall(wtEnv.base, "/mcp/demo/ro", "repo_info", { maxDepth: 1 });
    const wJson = wtSpec.json as { git: { isGit: boolean; kind: string; branch: string } };
    expect(wJson.git.isGit).toBe(true);
    expect(wJson.git.kind).toBe("file");
    expect(wJson.git.branch).toBe("feat/worktree");

    const guide = await mcpCall(dirEnv.base, "/mcp/demo/ro", "repo_guide", {});
    expect(guide.isError).toBe(false);
    const gJson = guide.json as { capabilities: { read: boolean; write: boolean }; workflows: string[] };
    expect(gJson.capabilities.read).toBe(true);
    expect(gJson.capabilities.write).toBe(false);
    expect(gJson.workflows.length).toBeGreaterThan(3);
  });

  test("fs_outline extracts TS, Python, and Markdown symbols cleanly", async () => {
    const { base } = await startEnv();
    const ts = await mcpCall(base, "/mcp/demo/ro", "fs_outline", { path: "src/app.ts" });
    const tsJson = ts.json as { mode: string; language: string; symbols: Array<{ name: string; kind: string; line: number }> };
    expect(tsJson.language).toBe("typescript");
    expect(tsJson.mode).toBe("symbols");
    expect(tsJson.symbols.map((s) => s.name)).toEqual(["User", "UserService", "helper", "double"]);

    const py = await mcpCall(base, "/mcp/demo/ro", "fs_outline", { path: "src/script.py" });
    const pyJson = py.json as { symbols: Array<{ name: string; endLine?: number }> };
    expect(pyJson.symbols.map((s) => s.name)).toEqual(["Greeter", "hello", "standalone"]);
    expect(pyJson.symbols[0]?.endLine).toBe(3);

    const md = await mcpCall(base, "/mcp/demo/ro", "fs_outline", { path: "README.md" });
    const mdJson = md.json as { mode: string; symbols: Array<{ name: string; kind: string }> };
    expect(mdJson.mode).toBe("headings");
    expect(mdJson.symbols.map((s) => s.name)).toEqual(["Title", "Usage"]);
  });

  test("fs_read_batch supports line windows, head/tail, byteOffset, sha256, and N:hh IDs", async () => {
    const { base } = await startEnv();
    const r = await mcpCall(base, "/mcp/demo/ro", "fs_read_batch", {
      paths: ["win.txt"],
      startLine: 2,
      endLine: 3,
    });
    const f = (r.json as { results: Array<{ ok: boolean; hasBom: boolean; eol: string; sha256: string; totalLines: number; nextCursor?: string; content: string }> }).results[0]!;
    expect(f.ok).toBe(true);
    expect(f.hasBom).toBe(true);
    expect(f.eol).toBe("\r\n");
    expect(f.sha256.length).toBe(64);
    expect(f.nextCursor).toBe("L:4");
    const lines = f.content.split("\n");
    expect(lines.length).toBe(2);
    expect(lines[0]).toMatch(/^2:[0-9a-f]{2}\|beta$/);
    expect(lines[1]).toMatch(/^3:[0-9a-f]{2}\|gamma$/);

    const b = await mcpCall(base, "/mcp/demo/ro", "fs_read_batch", {
      paths: ["src/app.ts"],
      byteOffset: 0,
      maxBytes: 16,
    });
    const bf = (b.json as { results: Array<{ ok: boolean; bytesRead: number; truncated: boolean; nextCursor: string }> }).results[0]!;
    expect(bf.bytesRead).toBe(16);
    expect(bf.truncated).toBe(true);
    expect(bf.nextCursor).toBe("B:16");
  });

  test("fs_write_batch supports create, append, expectedExists, expectedSha256, and operationId", async () => {
    const { base } = await startEnv();
    const w1 = await mcpCall(base, "/mcp/demo", "fs_write_batch", {
      operationId: "op-1",
      files: [{ path: "log.txt", content: "one\n", mode: "create", expectedExists: false }],
    });
    expect(w1.isError).toBe(false);
    const sha1 = (w1.json as { results: Array<{ sha256: string }> }).results[0]!.sha256;

    // Duplicate create fails
    const dup = await mcpCall(base, "/mcp/demo", "fs_write_batch", {
      files: [{ path: "log.txt", content: "x", mode: "create" }],
    });
    expect(dup.isError).toBe(true);

    // Append with operationId replays idempotently without double-appending
    const a1 = await mcpCall(base, "/mcp/demo", "fs_write_batch", {
      operationId: "op-append",
      files: [{ path: "log.txt", content: "two\n", mode: "append", expectedSha256: sha1 }],
    });
    expect(a1.isError).toBe(false);
    const a2 = await mcpCall(base, "/mcp/demo", "fs_write_batch", {
      operationId: "op-append",
      files: [{ path: "log.txt", content: "two\n", mode: "append", expectedSha256: sha1 }],
    });
    expect((a2.json as { replayed?: boolean }).replayed).toBe(true);

    const read = await mcpCall(base, "/mcp/demo/ro", "fs_read_batch", { paths: ["log.txt"], includeLineIds: false });
    expect((read.json as { results: Array<{ content: string }> }).results[0]!.content).toBe("one\ntwo\n");
  });

  test("fs_edit_file supports N:hh edits, stale ID rejection, BOM/CRLF preservation, dryRun, and verify rollback", async () => {
    const { base, repoDir } = await startEnv({ allowShell: true });
    const read = await mcpCall(base, "/mcp/demo/ro", "fs_read_batch", { paths: ["win.txt"] });
    const lines = (read.json as { results: Array<{ content: string }> }).results[0]!.content.split("\n");
    const line2Id = lines[1]!.split("|")[0]!;
    const line3Id = lines[2]!.split("|")[0]!;

    // Dry run does not modify file
    const dry = await mcpCall(base, "/mcp/demo", "fs_edit_file", {
      path: "win.txt",
      dryRun: true,
      edits: [{ startLineId: line2Id, endLineId: line3Id, replacement: "BETA\nGAMMA" }],
    });
    expect(dry.isError).toBe(false);
    expect((dry.json as { dryRun: boolean; hasBom: boolean; eol: string }).dryRun).toBe(true);
    expect(await readTextPreserveBom(path.join(repoDir, "win.txt"))).toBe("\uFEFFalpha\r\nbeta\r\ngamma\r\ndelta\r\n");

    // Stale line ID is rejected
    const stale = await mcpCall(base, "/mcp/demo", "fs_edit_file", {
      path: "win.txt",
      edits: [{ startLineId: "2:00", replacement: "BAD" }],
    });
    expect(stale.isError).toBe(true);
    expect(stale.text).toContain("Stale line ID");

    // Failing verify rolls back automatically
    const badVerify = await mcpCall(base, "/mcp/demo", "fs_edit_file", {
      path: "win.txt",
      edits: [{ startLineId: line2Id, endLineId: line3Id, replacement: "BETA\nGAMMA" }],
      verify: { cmd: [process.execPath, "-e", "process.exit(1)"] },
      rollbackOnFail: true,
    });
    expect(badVerify.isError).toBe(true);
    expect((badVerify.json as { rolledBack: boolean }).rolledBack).toBe(true);
    expect(await readTextPreserveBom(path.join(repoDir, "win.txt"))).toBe("\uFEFFalpha\r\nbeta\r\ngamma\r\ndelta\r\n");

    // Real N:hh edit preserves BOM + CRLF
    const okEdit = await mcpCall(base, "/mcp/demo", "fs_edit_file", {
      path: "win.txt",
      edits: [{ startLineId: line2Id, endLineId: line3Id, replacement: "BETA\nGAMMA" }],
      verify: { cmd: [process.execPath, "-e", "process.exit(0)"] },
    });
    expect(okEdit.isError).toBe(false);
    expect(await readTextPreserveBom(path.join(repoDir, "win.txt"))).toBe("\uFEFFalpha\r\nBETA\r\nGAMMA\r\ndelta\r\n");
  });

  test("search_files supports ripgrep content search with pagination and glob mode", async () => {
    const { base } = await startEnv();
    const content = await mcpCall(base, "/mcp/demo/ro", "search_files", {
      query: "return",
      maxResults: 2,
    });
    expect(content.isError).toBe(false);
    const cJson = content.json as { mode: string; count: number; truncated: boolean; nextCursor?: string; matches: Array<{ path: string; line: number; text: string }> };
    expect(cJson.mode).toBe("content");
    expect(cJson.count).toBe(2);
    expect(cJson.truncated).toBe(true);
    expect(cJson.nextCursor).toBe("2");

    const page2 = await mcpCall(base, "/mcp/demo/ro", "search_files", {
      query: "return",
      maxResults: 10,
      cursor: cJson.nextCursor,
    });
    expect((page2.json as { count: number }).count).toBeGreaterThanOrEqual(1);

    const glob = await mcpCall(base, "/mcp/demo/ro", "search_files", { pattern: "**/*.ts" });
    expect((glob.json as { mode: string; matches: Array<{ path: string }> }).matches.map((m) => m.path)).toEqual(["src/app.ts"]);
  });

  test("audit regressions: rg invalid regex error, context kind, byteOffset clamp, endLine<startLine, verify ENOENT rollback, all-fail isError", async () => {
    const { base, repoDir } = await startEnv({ allowShell: true });

    // 1. rg exit code 2 returns error instead of silent empty results
    const badRe = await mcpCall(base, "/mcp/demo/ro", "search_files", { query: "[unclosed", regex: true });
    expect(badRe.isError).toBe(true);
    expect(badRe.text.toLowerCase()).toContain("regex");

    // 2. rg context returns kind: "match" and kind: "context"
    const ctxRes = await mcpCall(base, "/mcp/demo/ro", "search_files", { query: "return x * 2", context: 1 });
    expect(ctxRes.isError).toBe(false);
    const matches = (ctxRes.json as { matches: Array<{ kind: string; text: string }> }).matches;
    expect(matches.some((m) => m.kind === "match" && m.text.includes("return x * 2"))).toBe(true);
    expect(matches.some((m) => m.kind === "context")).toBe(true);

    // 3. byteOffset past EOF clamps cleanly (never negative bytesRead)
    const pastEof = await mcpCall(base, "/mcp/demo/ro", "fs_read_batch", {
      paths: ["README.md"],
      byteOffset: 99999,
      maxBytes: 100,
    });
    const pf = (pastEof.json as { results: Array<{ ok: boolean; bytesRead: number; truncated: boolean }> }).results[0]!;
    expect(pf.ok).toBe(true);
    expect(pf.bytesRead).toBe(0);
    expect(pf.truncated).toBe(false);

    // 4. endLine < startLine rejected cleanly
    const badRange = await mcpCall(base, "/mcp/demo/ro", "fs_read_batch", {
      paths: ["src/app.ts"],
      startLine: 5,
      endLine: 2,
    });
    expect(badRange.isError).toBe(true);
    expect((badRange.json as { results: Array<{ ok: boolean; error: string }> }).results[0]!.error).toContain("endLine");

    // 5. verify command ENOENT rolls back original file
    const before = await readTextPreserveBom(path.join(repoDir, "win.txt"));
    const enoentVerify = await mcpCall(base, "/mcp/demo", "fs_edit_file", {
      path: "win.txt",
      target: "beta",
      replacement: "BROKEN",
      verify: { cmd: ["__gmcp_nonexistent_verify_bin__"] },
      rollbackOnFail: true,
    });
    expect(enoentVerify.isError).toBe(true);
    expect((enoentVerify.json as { rolledBack: boolean }).rolledBack).toBe(true);
    expect(await readTextPreserveBom(path.join(repoDir, "win.txt"))).toBe(before);

    // 6. fs_read_batch sets isError:true when all reads fail
    const allMissing = await mcpCall(base, "/mcp/demo/ro", "fs_read_batch", { paths: ["does-not-exist.txt"] });
    expect(allMissing.isError).toBe(true);
  });

  test("UTF-16 LE BOM round-trip preservation and binary file rejection", async () => {
    const { base, repoDir } = await startEnv();

    // Write UTF-16 LE BOM file
    const text = "hello utf16\r\nsecond line\r\n";
    const u16 = new Uint8Array(2 + text.length * 2);
    u16[0] = 0xff;
    u16[1] = 0xfe;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      u16[2 + i * 2] = code & 0xff;
      u16[2 + i * 2 + 1] = (code >>> 8) & 0xff;
    }
    await writeFile(path.join(repoDir, "utf16.txt"), u16);

    const readRes = await mcpCall(base, "/mcp/demo/ro", "fs_read_batch", {
      paths: ["utf16.txt"],
      includeLineIds: false,
    });
    expect(readRes.isError).toBe(false);
    const rf = (readRes.json as { results: Array<{ ok: boolean; encoding: string; hasBom: boolean; eol: string; content: string }> }).results[0]!;
    expect(rf.ok).toBe(true);
    expect(rf.encoding).toBe("utf-16le");
    expect(rf.hasBom).toBe(true);
    expect(rf.eol).toBe("\r\n");
    expect(rf.content).toContain("hello utf16");

    const editRes = await mcpCall(base, "/mcp/demo", "fs_edit_file", {
      path: "utf16.txt",
      target: "second line",
      replacement: "updated line",
    });
    expect(editRes.isError).toBe(false);
    const ej = editRes.json as { encoding: string; hasBom: boolean; eol: string };
    expect(ej.encoding).toBe("utf-16le");
    expect(ej.hasBom).toBe(true);
    expect(ej.eol).toBe("\r\n");

    const savedBytes = new Uint8Array(await Bun.file(path.join(repoDir, "utf16.txt")).arrayBuffer());
    expect(savedBytes[0]).toBe(0xff);
    expect(savedBytes[1]).toBe(0xfe);
    const decoded = new TextDecoder("utf-16le", { ignoreBOM: true }).decode(savedBytes.subarray(2));
    expect(decoded).toBe("hello utf16\r\nupdated line\r\n");

    // Binary file with NUL bytes rejected cleanly by both fs_read_batch and fs_edit_file
    await writeFile(path.join(repoDir, "blob.bin"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01, 0x02]));
    const binRead = await mcpCall(base, "/mcp/demo/ro", "fs_read_batch", { paths: ["blob.bin"] });
    expect(binRead.isError).toBe(true);
    expect((binRead.json as { results: Array<{ ok: boolean; error: string }> }).results[0]!.error).toBe(
      "Binary file cannot be read/edited as text",
    );
    const binEdit = await mcpCall(base, "/mcp/demo", "fs_edit_file", {
      path: "blob.bin",
      target: "PNG",
      replacement: "JPG",
    });
    expect(binEdit.isError).toBe(true);
    expect(binEdit.text).toBe("Binary file cannot be read/edited as text");

    // Regression: fs_read_batch sha256 matches fs_edit_file expectedSha256 on CRLF + BOM files
    const crlfRead = await mcpCall(base, "/mcp/demo/ro", "fs_read_batch", { paths: ["win.txt"], includeLineIds: false });
    const crlfSha = (crlfRead.json as { results: Array<{ sha256: string }> }).results[0]!.sha256;
    const crlfEdit = await mcpCall(base, "/mcp/demo", "fs_edit_file", {
      path: "win.txt",
      target: "beta",
      replacement: "BETA2",
      expectedSha256: crlfSha,
    });
    expect(crlfEdit.isError).toBe(false);

    // Regression: fs_write_batch mode=append preserves UTF-16 LE BOM encoding
    const appendRes = await mcpCall(base, "/mcp/demo", "fs_write_batch", {
      files: [{ path: "utf16.txt", content: "third line\n", mode: "append" }],
    });
    expect(appendRes.isError).toBe(false);
    const appendedBytes = new Uint8Array(await Bun.file(path.join(repoDir, "utf16.txt")).arrayBuffer());
    expect(appendedBytes[0]).toBe(0xff);
    expect(appendedBytes[1]).toBe(0xfe);
    const appendedDecoded = new TextDecoder("utf-16le", { ignoreBOM: true }).decode(appendedBytes.subarray(2));
    expect(appendedDecoded).toBe("hello utf16\r\nupdated line\r\nthird line\r\n");
  });

  test("searchContentFallback and searchContentWithRg normalize invalid regex errors independently", async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, "src"), { recursive: true });
    await writeFile(path.join(dir, "src", "sample.ts"), "const alpha = 1;\nexport function demo() {\n  return alpha * 2;\n}\n");

    const baseOpts = {
      caseSensitive: false,
      context: 1,
      includeIgnored: false,
      offset: 0,
      limit: 50,
      byteCap: 64 * 1024,
    };

    // Always test JS fallback directly (even when rg is installed)
    const fbOk = await searchContentFallback(dir, dir, {
      ...baseOpts,
      query: "return\\s+alpha",
      regex: true,
      maxFileBytes: 1024 * 1024,
    });
    expect(fbOk.engine).toBe("fallback");
    expect(fbOk.error).toBeUndefined();
    expect(fbOk.matches.some((m) => m.kind === "match" && m.path === "src/sample.ts" && m.line === 3)).toBe(true);
    expect(fbOk.matches.some((m) => m.kind === "context")).toBe(true);

    const fbBad = await searchContentFallback(dir, dir, {
      ...baseOpts,
      query: "[unclosed",
      regex: true,
      maxFileBytes: 1024 * 1024,
    });
    expect(fbBad.engine).toBe("fallback");
    expect(fbBad.matches).toEqual([]);
    expect(fbBad.error?.toLowerCase()).toContain("invalid regex");

    // Independently test ripgrep engine when installed
    const rgBin = resolveRgBin();
    if (rgBin) {
      const rgOk = await searchContentWithRg(rgBin, dir, dir, {
        ...baseOpts,
        query: "return\\s+alpha",
        regex: true,
        timeoutMs: 10_000,
      });
      expect(rgOk.engine).toBe("ripgrep");
      expect(rgOk.error).toBeUndefined();
      expect(rgOk.matches.some((m) => m.kind === "match" && m.path === "src/sample.ts" && m.line === 3)).toBe(true);
      expect(rgOk.matches.some((m) => m.kind === "context")).toBe(true);

      const rgBad = await searchContentWithRg(rgBin, dir, dir, {
        ...baseOpts,
        query: "[unclosed",
        regex: true,
        timeoutMs: 10_000,
      });
      expect(rgBad.engine).toBe("ripgrep");
      expect(rgBad.matches).toEqual([]);
      expect(rgBad.error?.toLowerCase()).toContain("invalid regex");
    }
  });
});
