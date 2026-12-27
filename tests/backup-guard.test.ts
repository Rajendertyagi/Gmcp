import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OAuthStore, loadOrCreateAuthPin } from "../src/auth/oauth.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { loadConfig } from "../src/config.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { closeAllSessions } from "../src/mcp/transport.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { AuditLog } from "../src/security/audit.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-backup-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await closeAllSessions();
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.stop(true);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function parseSseJson(text: string): any[] {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { return [JSON.parse(trimmed)]; } catch {}
  }
  const msgs: any[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n").trim();
    if (!data) continue;
    try { msgs.push(JSON.parse(data)); } catch {}
  }
  return msgs;
}

async function mcpCall(base: string, route: string, token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  return { status: res.status, msg: parseSseJson(text)[0] };
}

async function startServer(opts?: { withSnapshots?: boolean; allowEditsWithoutBackup?: boolean }) {
  const dir = await makeTempDir();
  const dataDir = path.join(dir, "data");
  const repoRoot = path.join(dir, "repo");
  await mkdir(repoRoot, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  await Bun.write(path.join(dataDir, "config.json"), JSON.stringify({
    schemaVersion: 1, port: 8788, bindHost: "127.0.0.1", publicBaseUrl: "", adminLocalOnly: true,
    defaultProfile: "standard", mcpTransportMode: "stateless",
    ...(opts?.allowEditsWithoutBackup !== undefined ? { allowEditsWithoutBackup: opts.allowEditsWithoutBackup } : {}),
    limits: { maxFileReadBytes: 4 * 1024 * 1024, maxFileWriteBytes: 4 * 1024 * 1024 },
  }, null, 2));
  await Bun.write(path.join(dataDir, "repos.json"), JSON.stringify({
    schemaVersion: 1,
    repos: [{ id: "demo", name: "Demo", path: repoRoot, enabled: true, profile: "standard", allowWrite: true, allowShell: false }],
  }, null, 2));

  const { config } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
  const tokenStore = new TokenStore(dataDir); await tokenStore.load();
  const oauthStore = new OAuthStore(dataDir); await oauthStore.load();
  await loadOrCreateAuthPin(dataDir);
  const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
  const registry = new RepoRegistryStore(dataDir, tokenStore); await registry.load();
  const snapshots = opts?.withSnapshots === false ? undefined : new SnapshotStore(dataDir);

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: {
      ...createMcpRoutes({
        config,
        registry,
        tokens: tokenStore,
        version: "test",
        serverName: "gmcp-test",
        getPublicBaseUrl: () => "",
        audit,
        ...(snapshots ? { snapshots } : {}),
      }),
    },
    fetch() { return Response.json({ ok: false, error: "Not found" }, { status: 404 }); },
  });
  servers.push(server);
  const base = server.url.toString().replace(/\/$/, "");
  const token = await tokenStore.issueToken({ clientId: "test", repoId: "demo", readOnly: false, resource: `${base}/mcp/demo` });
  return { base, repoRoot, token: token.accessToken, config };
}

describe("Backup-before-edit safety guard (server-owner config only)", () => {
  test("refuses edit and overwrite on >1 MB file even if AI passes allowWithoutBackup:true; allows when server config enables it", async () => {
    const { base, repoRoot, token, config } = await startServer({ withSnapshots: true });
    expect(config.allowEditsWithoutBackup).toBe(false);

    const bigPath = path.join(repoRoot, "big.txt");
    const original = `HEAD\n${"x".repeat(1_050_000)}\n`;
    await writeFile(bigPath, original);

    const blockedEdit = await mcpCall(base, "/mcp/demo", token, "fs_edit_file", {
      path: "big.txt",
      target: "HEAD",
      replacement: "NEXT",
      allowWithoutBackup: true,
    });
    expect(blockedEdit.msg.result.isError).toBe(true);
    expect(blockedEdit.msg.result.content[0].text).toContain("allowEditsWithoutBackup");
    expect(await Bun.file(bigPath).text()).toStartWith("HEAD\n");

    const blockedWrite = await mcpCall(base, "/mcp/demo", token, "fs_write_batch", {
      files: [{ path: "big.txt", content: "replaced\n", mode: "overwrite", allowWithoutBackup: true }],
    });
    const bwJson = JSON.parse(blockedWrite.msg.result.content[0].text);
    expect(bwJson.results[0].ok).toBe(false);
    expect(bwJson.results[0].error).toContain("allowEditsWithoutBackup");
    expect(await Bun.file(bigPath).text()).toStartWith("HEAD\n");

    // Creating a new file still works when allowEditsWithoutBackup is false.
    const createNew = await mcpCall(base, "/mcp/demo", token, "fs_write_batch", {
      files: [{ path: "brand-new.txt", content: "hi\n", mode: "create" }],
    });
    expect(JSON.parse(createNew.msg.result.content[0].text).results[0].ok).toBe(true);

    // Server-owner config setting allows edit and overwrite.
    const allowed = await startServer({ withSnapshots: true, allowEditsWithoutBackup: true });
    const bigPath2 = path.join(allowed.repoRoot, "big.txt");
    await writeFile(bigPath2, original);

    const allowedEdit = await mcpCall(allowed.base, "/mcp/demo", allowed.token, "fs_edit_file", {
      path: "big.txt",
      target: "HEAD",
      replacement: "NEXT",
    });
    expect(JSON.parse(allowedEdit.msg.result.content[0].text).ok).toBe(true);
    expect(await Bun.file(bigPath2).text()).toStartWith("NEXT\n");

    const allowedWrite = await mcpCall(allowed.base, "/mcp/demo", allowed.token, "fs_write_batch", {
      files: [{ path: "big.txt", content: "replaced\n", mode: "overwrite" }],
    });
    const awJson = JSON.parse(allowedWrite.msg.result.content[0].text);
    expect(awJson.results[0].ok).toBe(true);
    expect(awJson.results[0].warning).toContain("allowEditsWithoutBackup");
    expect(await Bun.file(bigPath2).text()).toBe("replaced\n");
  });

  test("refuses edit when snapshot store is unavailable unless server config enables allowEditsWithoutBackup", async () => {
    const { base, repoRoot, token } = await startServer({ withSnapshots: false });
    const filePath = path.join(repoRoot, "note.txt");
    await writeFile(filePath, "original\n");

    const blockedEdit = await mcpCall(base, "/mcp/demo", token, "fs_edit_file", {
      path: "note.txt",
      target: "original",
      replacement: "updated",
    });
    expect(blockedEdit.msg.result.isError).toBe(true);
    expect(blockedEdit.msg.result.content[0].text).toContain("allowEditsWithoutBackup");
    expect(await Bun.file(filePath).text()).toBe("original\n");

    const allowed = await startServer({ withSnapshots: false, allowEditsWithoutBackup: true });
    const filePath2 = path.join(allowed.repoRoot, "note.txt");
    await writeFile(filePath2, "original\n");
    const allowedEdit = await mcpCall(allowed.base, "/mcp/demo", allowed.token, "fs_edit_file", {
      path: "note.txt",
      target: "original",
      replacement: "updated",
    });
    expect(JSON.parse(allowedEdit.msg.result.content[0].text).ok).toBe(true);
    expect(await Bun.file(filePath2).text()).toBe("updated\n");
  });
});
