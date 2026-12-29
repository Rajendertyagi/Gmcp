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

    // saveTo traversal rejected upfront on /mcp/demo across media tools without invoking desktop capture
    const traversalCases = [
      { id: 3, name: "capture_screenshot", arguments: { mode: "primary", saveTo: "../escape.png" } },
      { id: 4, name: "harvest_clipboard_image", arguments: { source: "clipboard", saveTo: "../escape.png" } },
      { id: 5, name: "window_screenshot", arguments: { title: "NonExistentWindow", saveTo: "../escape.png" } },
      { id: 6, name: "preview_grid", arguments: { dir: ".", saveTo: "../escape.png" } },
    ];
    for (const tc of traversalCases) {
      const travSave = await fetch(`${base}/mcp/demo`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: tc.id,
          method: "tools/call",
          params: { name: tc.name, arguments: tc.arguments },
        }),
      });
      const travJson = (await travSave.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      expect(travJson.result.isError).toBe(true);
      expect(travJson.result.content[0]!.text.toLowerCase()).toMatch(/escapes|traversal|outside|not allowed|\.\./);
    }
  });

  test("preview_grid stitches 4 images, supports dir + maxTiles cap, saveTo, /ro reject, and universal repo param", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });

    const webpBytes = (await compressImage(TINY_PNG, { maxDim: 64, format: "webp" })).bytes;
    await writeFile(path.join(repoDir, "img1.png"), TINY_PNG);
    await writeFile(path.join(repoDir, "img2.png"), TINY_PNG);
    await writeFile(path.join(repoDir, "img3.webp"), webpBytes);
    await writeFile(path.join(repoDir, "img4.png"), TINY_PNG);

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

    // Registration check on universal /mcp
    const listRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const listJson = (await listRes.json()) as {
      result: {
        tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> }; annotations?: Record<string, unknown> }>;
      };
    };
    const gridTool = listJson.result.tools.find((t) => t.name === "preview_grid");
    expect(gridTool).toBeDefined();
    expect(gridTool!.inputSchema.properties?.repo).toBeDefined();
    expect(gridTool!.annotations?.idempotentHint).toBe(true);

    // Explicit 4 images + saveTo
    const gridRes = await fetch(`${base}/mcp/demo`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "preview_grid",
          arguments: {
            paths: ["img1.png", "img2.png", "img3.webp", "img4.png"],
            cols: 2,
            tileSize: 160,
            format: "webp",
            saveTo: "sheet.webp",
          },
        },
      }),
    });
    const gridJson = (await gridRes.json()) as {
      result: { isError?: boolean; content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };
    };
    expect(gridJson.result.isError).toBeFalsy();
    const meta = JSON.parse(gridJson.result.content[0]!.text!) as {
      ok: boolean;
      tileCount: number;
      width: number;
      height: number;
      savedPath: string;
      tiles: Array<{ index: number; label: string; sourcePath: string }>;
    };
    expect(meta.ok).toBe(true);
    expect(meta.tileCount).toBe(4);
    expect(meta.width).toBeGreaterThan(100);
    expect(meta.height).toBeGreaterThan(100);
    expect(meta.savedPath).toBe("sheet.webp");
    expect(meta.tiles.map((t) => t.index)).toEqual([1, 2, 3, 4]);
    expect(gridJson.result.content[1]?.type).toBe("image");
    expect(gridJson.result.content[1]?.mimeType).toBe("image/webp");
    expect(await Bun.file(path.join(repoDir, "sheet.webp")).exists()).toBe(true);

    // dir scan + maxTiles=2 cap
    const dirRes = await fetch(`${base}/mcp/demo/ro`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "preview_grid", arguments: { dir: ".", maxTiles: 2, tileSize: 160 } },
      }),
    });
    const dirJson = (await dirRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(dirJson.result.isError).toBeFalsy();
    const dirMeta = JSON.parse(dirJson.result.content[0]!.text) as { tileCount: number };
    expect(dirMeta.tileCount).toBe(2);

    // saveTo blocked on /ro
    const roSave = await fetch(`${base}/mcp/demo/ro`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "preview_grid", arguments: { dir: ".", saveTo: "nope.webp" } },
      }),
    });
    const roJson = (await roSave.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(roJson.result.isError).toBe(true);
    expect(roJson.result.content[0]!.text).toContain("read-only");

    // saveTo path traversal blocked
    const travSave = await fetch(`${base}/mcp/demo`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "preview_grid", arguments: { paths: ["img1.png"], saveTo: "../escape.webp" } },
      }),
    });
    const travJson2 = (await travSave.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(travJson2.result.isError).toBe(true);
    expect(travJson2.result.content[0]!.text.toLowerCase()).toMatch(/escapes|traversal|outside|not allowed|\.\./);
  }, 15_000);
});
