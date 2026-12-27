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
import {
  closeWebDebugSession,
  findDebugBrowserBinary,
  validateLocalDebugUrl,
} from "../src/util/cdp-client.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-wdbg-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await closeWebDebugSession();
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.stop(true);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Localhost headless web debugger (#4, raw CDP)", () => {
  test("validateLocalDebugUrl allows loopback & external HTTP/HTTPS URLs while blocking non-HTTP, credentials, own loopback port, and opt-out local-only", () => {
    expect(validateLocalDebugUrl("http://127.0.0.1:3000/app", 8788).ok).toBe(true);
    expect(validateLocalDebugUrl("http://localhost:5173", 8788).ok).toBe(true);
    expect(validateLocalDebugUrl("http://[::1]:4000/test", 8788).ok).toBe(true);
    expect(validateLocalDebugUrl("https://example.com", 8788).ok).toBe(true);
    expect(validateLocalDebugUrl("https://example.com:8788/docs", 8788).ok).toBe(true);

    expect(validateLocalDebugUrl("https://example.com", 8788, { allowExternal: false }).ok).toBe(false);
    expect(validateLocalDebugUrl("file:///C:/Windows/win.ini", 8788).ok).toBe(false);
    expect(validateLocalDebugUrl("http://user:pass@127.0.0.1:3000", 8788).ok).toBe(false);
    expect(validateLocalDebugUrl("http://127.0.0.1:8788/admin", 8788).ok).toBe(false);
    expect(validateLocalDebugUrl("   ", 8788).ok).toBe(false);
  });

  test("web_debug navigates localhost fixture, captures console/network errors, fills/clicks, screenshots, and closes", async () => {
    if (!findDebugBrowserBinary("chrome")) {
      return;
    }

    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });

    const targetApp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/missing") {
          return new Response("Not found", { status: 404 });
        }
        return new Response(
          `<!doctype html>
          <html>
            <head><title>GMcp CDP Test</title></head>
            <body>
              <h1 id="heading">Initial</h1>
              <input id="name" value="" />
              <button id="go" onclick="document.getElementById('heading').textContent = 'Hello ' + document.getElementById('name').value">Go</button>
              <a href="/docs">Docs</a>
              <script>
                console.error("TEST_CONSOLE_ERR");
                fetch("/missing");
              </script>
            </body>
          </html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    servers.push(targetApp);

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
    const callTool = async (args: Record<string, unknown>) => {
      const res = await fetch(`${base}/mcp/demo`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "web_debug", arguments: args },
        }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };
      };
    };

    // 1. Reject non-HTTP scheme and GMcp own loopback port
    const blockedScheme = await callTool({ action: "navigate", url: "file:///C:/Windows/win.ini" });
    expect(blockedScheme.result?.isError).toBe(true);

    // 2. Navigate to local fixture
    const nav = await callTool({ action: "navigate", url: `http://127.0.0.1:${targetApp.port}/` });
    expect(nav.result?.isError).not.toBe(true);
    expect(nav.result?.content?.[0]?.text ?? "").toContain("GMcp CDP Test");

    // 3. Snapshot
    const snap = await callTool({ action: "snapshot" });
    const snapData = JSON.parse(snap.result?.content?.[0]?.text ?? "{}") as { text: string; links: Array<{ href: string }> };
    expect(snapData.text).toContain("Initial");
    expect(snapData.links.some((l) => l.href === "/docs")).toBe(true);

    // 4. Fill + Click
    const filled = await callTool({ action: "fill", selector: "#name", value: "GMcp" });
    expect(filled.result?.isError).not.toBe(true);
    const clicked = await callTool({ action: "click", selector: "#go" });
    expect(clicked.result?.isError).not.toBe(true);
    const snap2 = await callTool({ action: "snapshot" });
    expect(snap2.result?.content?.[0]?.text ?? "").toContain("Hello GMcp");

    // 5. Console & Network errors
    await Bun.sleep(150);
    const con = await callTool({ action: "console" });
    expect(con.result?.content?.[0]?.text ?? "").toContain("TEST_CONSOLE_ERR");

    const net = await callTool({ action: "network", onlyErrors: true });
    expect(net.result?.content?.[0]?.text ?? "").toContain("404");

    // 6. Screenshot
    const shot = await callTool({ action: "screenshot", format: "webp", maxDim: 640 });
    expect(shot.result?.isError).not.toBe(true);
    const imgBlock = (shot.result?.content ?? []).find((c) => c.type === "image");
    expect(imgBlock?.data?.length).toBeGreaterThan(100);

    // 7. Close
    const closed = await callTool({ action: "close" });
    expect(closed.result?.isError).not.toBe(true);
  }, 30_000);
});
