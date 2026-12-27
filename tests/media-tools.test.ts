import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { compressImage } from "../src/util/win-media.ts";
import { findNewestDownloadImage } from "../src/mcp/tools/media.ts";

// 1x1 red PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-media-"));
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

describe("Batch 4A media tools", () => {
  test("compressImage handles PNG (palette) and WebP output with metadata", async () => {
    const pngOut = await compressImage(TINY_PNG, { maxDim: 1600, format: "png" });
    expect(pngOut.mimeType).toBe("image/png");
    expect(pngOut.originalWidth).toBe(1);
    expect(pngOut.originalHeight).toBe(1);
    expect(pngOut.width).toBe(1);
    expect(pngOut.height).toBe(1);
    expect(pngOut.bytes.byteLength).toBeGreaterThan(0);

    const webpOut = await compressImage(TINY_PNG, { maxDim: 512, format: "webp", quality: 80 });
    expect(webpOut.mimeType).toBe("image/webp");
    expect(webpOut.bytes.byteLength).toBeGreaterThan(0);
  });

  test("findNewestDownloadImage picks newest image within maxAgeMinutes", async () => {
    const dlDir = await makeTempDir();
    await writeFile(path.join(dlDir, "ignore.txt"), "not an image");
    await writeFile(path.join(dlDir, "first.png"), TINY_PNG);
    await Bun.sleep(20);
    await writeFile(path.join(dlDir, "second.png"), TINY_PNG);

    const newest = await findNewestDownloadImage(dlDir, 15);
    expect(newest).not.toBeNull();
    expect(newest!.name).toBe("second.png");
  });

  test("harvest_clipboard_image and capture_screenshot register with Zod schemas, annotations, and enforce saveTo guards", async () => {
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

    // tools/list on universal /mcp confirms both tools exist with repo property injected
    const listRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: {
        tools: Array<{
          name: string;
          inputSchema: { properties?: Record<string, unknown> };
          annotations?: Record<string, unknown>;
        }>;
      };
    };
    const harvest = listJson.result.tools.find((t) => t.name === "harvest_clipboard_image");
    const shot = listJson.result.tools.find((t) => t.name === "capture_screenshot");
    expect(harvest).toBeDefined();
    expect(shot).toBeDefined();
    expect(harvest!.inputSchema.properties?.repo).toBeDefined();
    expect(shot!.inputSchema.properties?.repo).toBeDefined();
    expect(harvest!.annotations?.destructiveHint).toBe(false);
    expect(shot!.annotations?.openWorldHint).toBe(true);

    // saveTo MUST be rejected on /mcp/demo/ro
    const roSave = await fetch(`${base}/mcp/demo/ro`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "harvest_clipboard_image", arguments: { source: "downloads", saveTo: "out.png" } },
      }),
    });
    const roJson = (await roSave.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(roJson.result.isError).toBe(true);
    expect(roJson.result.content[0]!.text).toContain("read-only");

    // saveTo traversal rejected on /mcp/demo
    const travSave = await fetch(`${base}/mcp/demo`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "capture_screenshot", arguments: { mode: "primary", saveTo: "../escape.png" } },
      }),
    });
    const travJson = (await travSave.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(travJson.result.isError).toBe(true);
    expect(travJson.result.content[0]!.text.toLowerCase()).toMatch(/escapes|traversal|outside|not allowed|\.\./);
  });
});
