import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { AuditLog } from "../src/security/audit.ts";
import { RepoEventBus } from "../src/mcp/events.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-win-"));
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

describe("Exact window targeting (list_windows + window_screenshot)", () => {
  test("list_windows returns structured non-cloaked entries and window_screenshot validates target and /ro saveTo", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });

    const { config } = await loadConfig(dataDir, {
      GMCP_BIND_HOST: "127.0.0.1",
      GMCP_LOCAL_AUTH_MODE: "loopback_open",
    });
    const tokens = new TokenStore(dataDir);
    await tokens.load();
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

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createMcpRoutes({
          config,
          registry: repos,
          tokens,
          version: "0.1.0",
          serverName: "gmcp",
          getPublicBaseUrl: () => "",
          audit: new AuditLog(dataDir, () => 1_000_000),
          events: new RepoEventBus(),
          snapshots: new SnapshotStore(dataDir),
        }),
      },
    });
    servers.push(server);

    const base = `http://127.0.0.1:${server.port}`;
    const callTool = async (route: string, name: string, args: Record<string, unknown> = {}) => {
      const res = await fetch(`${base}${route}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> };
      };
    };

    // 1. list_windows works on /ro
    const lw = await callTool("/mcp/demo/ro", "list_windows", { includeMinimized: true });
    if (process.platform === "win32") {
      expect(lw.result?.isError).not.toBe(true);
      const payload = JSON.parse(lw.result?.content?.[0]?.text ?? "{}") as {
        ok: boolean;
        count: number;
        windows: Array<{ hwnd: string; pid: number; processName: string; title: string; minimized: boolean; bounds: { width: number; height: number } }>;
      };
      expect(payload.ok).toBe(true);
      expect(Array.isArray(payload.windows)).toBe(true);
      expect(payload.count).toBe(payload.windows.length);
      for (const w of payload.windows) {
        expect(typeof w.hwnd).toBe("string");
        expect(w.title.trim().length).toBeGreaterThan(0);
        expect(typeof w.minimized).toBe("boolean");
      }
    }

    // 2. window_screenshot rejects missing target cleanly
    const missing = await callTool("/mcp/demo", "window_screenshot", {});
    expect(missing.result?.isError).toBe(true);
    expect(missing.result?.content?.[0]?.text ?? "").toContain("hwnd");

    // 3. window_screenshot rejects invalid/non-existent hwnd
    const badHwnd = await callTool("/mcp/demo", "window_screenshot", { hwnd: "999999999999" });
    expect(badHwnd.result?.isError).toBe(true);

    // 4. window_screenshot blocks saveTo on /ro
    const roSave = await callTool("/mcp/demo/ro", "window_screenshot", {
      title: "Anything",
      saveTo: "shot.webp",
    });
    expect(roSave.result?.isError).toBe(true);
    expect(roSave.result?.content?.[0]?.text ?? "").toContain("read-only");
  });
});
