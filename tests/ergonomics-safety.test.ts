import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { checkBlockedCommand } from "../src/security/command-guard.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-ergo-"));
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

describe("Pass 2: Ergonomics & safety upgrades", () => {
  test("checkBlockedCommand blocks catastrophic commands and allows normal dev commands", () => {
    expect(checkBlockedCommand("format C:").blocked).toBe(true);
    expect(checkBlockedCommand("diskpart").blocked).toBe(true);
    expect(checkBlockedCommand("shutdown /s /t 0").blocked).toBe(true);
    expect(checkBlockedCommand("rm -rf /").blocked).toBe(true);
    expect(checkBlockedCommand("Remove-Item -Recurse C:\\").blocked).toBe(true);

    expect(checkBlockedCommand("bun test").blocked).toBe(false);
    expect(checkBlockedCommand("git status").blocked).toBe(false);
    expect(checkBlockedCommand("Remove-Item -Recurse stress_test").blocked).toBe(false);
    expect(checkBlockedCommand("npm run format").blocked).toBe(false);
    expect(checkBlockedCommand("bun test", ["[invalid-regex"]).blocked).toBe(false);
  });

  test("fs_edit_file near-miss error returns N:hh line-ID hint without mutating file", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    const filePath = path.join(repoDir, "sample.ts");
    const original = "const alpha = 1;\nexport function greet(name: string) {\n  return 'hello ' + name;\n}\n";
    await writeFile(filePath, original);

    const { config } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    const tokens = new TokenStore(dataDir);
    await tokens.load();
    const registry = new RepoRegistryStore(dataDir, tokens);
    await registry.load();
    await registry.upsertRepo({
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
          registry,
          tokens,
          version: "test",
          serverName: "gmcp-test",
          getPublicBaseUrl: () => "",
        }),
      },
      fetch() {
        return new Response("no", { status: 404 });
      },
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");

    const res = await fetch(`${base}/mcp/demo`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "fs_edit_file",
          arguments: { path: "sample.ts", target: "export function greet(username: string) {", replacement: "noop" },
        },
      }),
    });
    const body = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(body.result.isError).toBe(true);
    const errText = body.result.content[0]!.text;
    expect(errText).toContain("Closest match near line 2");
    expect(errText).toMatch(/2:[0-9a-f]{2}\|/);
    expect(await Bun.file(filePath).text()).toBe(original);
  });

  test("proc_manage(action: input, waitMs) returns echoed stdoutDelta in the same call", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });

    const { config } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    const tokens = new TokenStore(dataDir);
    await tokens.load();
    const registry = new RepoRegistryStore(dataDir, tokens);
    await registry.load();
    await registry.upsertRepo({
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
          registry,
          tokens,
          version: "test",
          serverName: "gmcp-test",
          getPublicBaseUrl: () => "",
        }),
      },
      fetch() {
        return new Response("no", { status: 404 });
      },
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");

    const startRes = (await (
      await fetch(`${base}/mcp/demo`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "proc_manage",
            arguments: {
              action: "start",
              cmd: [process.execPath, "-e", "process.stdin.on('data', d => console.log('ECHO:' + d.toString().trim()));"],
            },
          },
        }),
      })
    ).json()) as { result: { content: Array<{ text: string }> } };
    const pid = (JSON.parse(startRes.result.content[0]!.text) as { processId: string }).processId;

    const inpRes = (await (
      await fetch(`${base}/mcp/demo`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "proc_manage",
            arguments: { action: "input", processId: pid, input: "ping123", appendNewline: true, waitMs: 2000 },
          },
        }),
      })
    ).json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(inpRes.result.isError).toBeFalsy();
    const inpJson = JSON.parse(inpRes.result.content[0]!.text) as { stdoutDelta: string; status: string };
    expect(inpJson.stdoutDelta).toContain("ECHO:ping123");

    await fetch(`${base}/mcp/demo`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "proc_manage", arguments: { action: "stop", processId: pid } },
      }),
    });
  });
});
