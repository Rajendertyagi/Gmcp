import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OAuthStore, loadOrCreateAuthPin } from "../src/auth/oauth.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { loadConfig } from "../src/config.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { withFileLock } from "../src/mcp/tools/fs.ts";
import { closeAllSessions } from "../src/mcp/transport.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { AuditLog } from "../src/security/audit.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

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

describe("Per-file edit serialization", () => {
  test("withFileLock runs same-file tasks one at a time in FIFO order", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-lock-"));
    tempDirs.push(dir);
    const target = path.join(dir, "same.txt");

    let active = 0;
    let maxActive = 0;
    const events: string[] = [];

    await Promise.all([1, 2, 3].map((n) =>
      withFileLock(target, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        events.push(`start-${n}`);
        await Bun.sleep(25);
        events.push(`end-${n}`);
        active -= 1;
      }),
    ));

    expect(maxActive).toBe(1);
    expect(events).toEqual(["start-1", "end-1", "start-2", "end-2", "start-3", "end-3"]);
  });

  test("withFileLock allows different files to run concurrently", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-lock-"));
    tempDirs.push(dir);
    let active = 0;
    let maxActive = 0;

    await Promise.all(["a.txt", "b.txt"].map((name) =>
      withFileLock(path.join(dir, name), async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await Bun.sleep(40);
        active -= 1;
      }),
    ));

    expect(maxActive).toBe(2);
  });

  test("concurrent fs_write_batch appends to the same file lose no writes", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-lock-http-"));
    tempDirs.push(dir);
    const dataDir = path.join(dir, "data");
    const repoRoot = path.join(dir, "repo");
    await mkdir(repoRoot, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(repoRoot, "log.txt"), "start\n");

    await Bun.write(path.join(dataDir, "config.json"), JSON.stringify({
      schemaVersion: 1, port: 8788, bindHost: "127.0.0.1", publicBaseUrl: "", adminLocalOnly: true,
      defaultProfile: "standard", mcpTransportMode: "stateless",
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
    const snapshots = new SnapshotStore(dataDir);

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createMcpRoutes({ config, registry, tokens: tokenStore, version: "test", serverName: "gmcp-test", getPublicBaseUrl: () => "", audit, snapshots }),
      },
      fetch() { return Response.json({ ok: false, error: "Not found" }, { status: 404 }); },
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");
    const token = await tokenStore.issueToken({ clientId: "test", repoId: "demo", readOnly: false, resource: `${base}/mcp/demo` });

    const lines = ["one", "two", "three", "four", "five", "six"];
    const responses = await Promise.all(lines.map((line) =>
      fetch(`${base}/mcp/demo`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token.accessToken}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "fs_write_batch", arguments: { files: [{ path: "log.txt", content: `${line}\n`, mode: "append" }] } },
        }),
      }).then(async (r) => parseSseJson(await r.text())[0]),
    ));

    for (const msg of responses) {
      const parsed = JSON.parse(msg.result.content[0].text);
      expect(parsed.results[0].ok).toBe(true);
    }

    const finalLines = (await Bun.file(path.join(repoRoot, "log.txt")).text()).trim().split("\n");
    expect(finalLines[0]).toBe("start");
    expect(finalLines.length).toBe(1 + lines.length);
    for (const line of lines) {
      expect(finalLines).toContain(line);
    }
  });
});
