import { readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { AppLimits, RepoContext } from "../../types.ts";
import { resolveRepoPath, toRepoRelative } from "../../security/paths.ts";
import { atomicWriteFile } from "../../store/fs-durable.ts";
import {
  captureScreenWindows,
  compressImage,
  getBunImage,
  runWinOcr,
  type ImageOutputFormat,
} from "../../util/win-media.ts";
import type { ToolExecContext } from "./index.ts";
import { asErrorMessage, auditTool, textResult, type ToolContent } from "./shared.ts";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp"]);
// Keep base64 image blocks safe for remote cloud MCP clients (Gemini/Claude).
const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;

export async function findNewestDownloadImage(
  downloadsDir: string,
  maxAgeMinutes: number,
): Promise<{ path: string; name: string; mtimeMs: number } | null> {
  const cutoff = Date.now() - maxAgeMinutes * 60_000;
  let entries: string[];
  try {
    entries = await readdir(downloadsDir);
  } catch {
    return null;
  }

  let best: { path: string; name: string; mtimeMs: number } | null = null;
  for (const name of entries) {
    const ext = path.extname(name).toLowerCase();
    if (!IMAGE_EXTS.has(ext)) continue;
    const full = path.join(downloadsDir, name);
    try {
      const st = await stat(full);
      if (!st.isFile() || st.mtimeMs < cutoff) continue;
      if (!best || st.mtimeMs > best.mtimeMs) {
        best = { path: full, name, mtimeMs: st.mtimeMs };
      }
    } catch {
      // skip unreadable entry
    }
  }
  return best;
}

const harvestSchema = z.object({
  source: z
    .enum(["clipboard", "downloads", "auto"])
    .default("auto")
    .describe("Where to get the image: clipboard only, Downloads folder only, or auto (clipboard then Downloads)"),
  maxAgeMinutes: z.number().int().min(1).max(1440).default(15).describe("Max age in minutes when scanning Downloads"),
  maxDim: z.number().int().min(256).max(4096).default(1600).describe("Max width/height after resize"),
  format: z.enum(["png", "webp", "jpeg"]).default("png").describe("Output image format (webp is faster and smaller than png)"),
  ocr: z.boolean().default(false).describe("Run Windows built-in OCR on the image"),
  ocrLanguage: z.string().optional().describe("Optional BCP-47 language tag for OCR"),
  saveTo: z.string().optional().describe("Optional repo-relative path to save the image (requires write permission)"),
  includeImage: z.boolean().default(true).describe("Include inline base64 MCP image block"),
});

const screenshotSchema = z.object({
  mode: z
    .enum(["primary", "all", "monitor", "active_window"])
    .default("primary")
    .describe("Screen capture mode"),
  monitorIndex: z.number().int().min(0).max(15).optional().describe("0-based monitor index when mode=monitor"),
  maxDim: z.number().int().min(256).max(4096).default(1600).describe("Max width/height after resize"),
  format: z.enum(["png", "webp", "jpeg"]).default("png").describe("Output image format (webp is faster and smaller than png)"),
  ocr: z.boolean().default(false).describe("Run Windows built-in OCR on the raw capture before downscaling"),
  ocrLanguage: z.string().optional().describe("Optional BCP-47 language tag for OCR"),
  saveTo: z.string().optional().describe("Optional repo-relative path to save the screenshot (requires write permission)"),
  includeImage: z.boolean().default(true).describe("Include inline base64 MCP image block"),
});

async function runOcrOnBytes(
  rawBytes: Uint8Array,
  language: string | undefined,
): Promise<{ ocrText?: string; ocrLanguage?: string; ocrWarning?: string }> {
  const tmpFile = path.join(os.tmpdir(), `gmcp-ocr-${Bun.randomUUIDv7()}.png`);
  try {
    await atomicWriteFile(tmpFile, rawBytes);
    const ocr = await runWinOcr(tmpFile, { language });
    return {
      ...(ocr.ok ? { ocrText: ocr.text } : {}),
      ...(ocr.language ? { ocrLanguage: ocr.language } : {}),
      ...(ocr.warning ? { ocrWarning: ocr.warning } : {}),
    };
  } finally {
    await rm(tmpFile, { force: true, maxRetries: 4, retryDelay: 50 }).catch(() => {});
  }
}

async function maybeSaveToRepo(
  ctx: RepoContext,
  saveTo: string | undefined,
  bytes: Uint8Array,
  limits: AppLimits,
): Promise<{ ok: true; savedPath?: string } | { ok: false; error: string }> {
  if (!saveTo) return { ok: true };
  if (ctx.readOnly || !ctx.allowWrite || ctx.pausedWrites) {
    return { ok: false, error: "saveTo is blocked on read-only, non-writable, or paused repos" };
  }
  if (bytes.byteLength > limits.maxFileWriteBytes) {
    return { ok: false, error: `Image too large to save (${bytes.byteLength} bytes > max ${limits.maxFileWriteBytes})` };
  }
  const abs = await resolveRepoPath(ctx.root, saveTo);
  await atomicWriteFile(abs, bytes);
  return { ok: true, savedPath: toRepoRelative(ctx.root, abs).replaceAll("\\", "/") };
}

function buildImageResponse(
  meta: Record<string, unknown>,
  compressed: { bytes: Uint8Array; mimeType: string },
  includeImage: boolean,
  limits: AppLimits,
): { content: ToolContent[] } {
  const inlineCap = Math.min(limits.maxFileReadBytes, MAX_INLINE_IMAGE_BYTES);
  const content: ToolContent[] = [];
  if (includeImage && compressed.bytes.byteLength <= inlineCap) {
    content.push({ type: "text", text: JSON.stringify(meta, null, 2) });
    content.push({
      type: "image",
      data: Buffer.from(compressed.bytes).toString("base64"),
      mimeType: compressed.mimeType,
    });
  } else {
    if (includeImage) {
      meta.imageOmitted = `Encoded image (${compressed.bytes.byteLength} bytes) exceeds inline cap (${inlineCap} bytes).`;
    }
    content.push({ type: "text", text: JSON.stringify(meta, null, 2) });
  }
  return { content };
}

export function registerMediaTools(
  server: McpServer,
  ctx: RepoContext,
  limits: AppLimits,
  exec: ToolExecContext,
  opts?: { downloadsDirOverride?: string },
): void {
  server.registerTool(
    "harvest_clipboard_image",
    {
      description:
        "Read an image from the clipboard (via native Bun.Image.fromClipboard) or newest image in Downloads. Read-only unless `saveTo` is passed (which requires write permissions and is rejected on /ro).",
      inputSchema: harvestSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ source, maxAgeMinutes, maxDim, format, ocr, ocrLanguage, saveTo, includeImage }) => {
      const started = Date.now();
      const summary = `harvest_clipboard_image (${source}${saveTo ? ` -> ${saveTo}` : ""})`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "harvest_clipboard_image", summary });
      try {
        if (saveTo && (ctx.readOnly || !ctx.allowWrite || ctx.pausedWrites)) {
          const msg = "saveTo is blocked on read-only, non-writable, or paused repos";
          await auditTool(exec, ctx, "harvest_clipboard_image", started, false, summary, msg);
          return textResult(msg, true);
        }

        let rawBytes: Uint8Array | null = null;
        let usedSource: "clipboard" | "downloads" | null = null;
        let sourceName: string | undefined;

        if (source === "clipboard" || source === "auto") {
          const ImageCtor = getBunImage();
          const hasClip =
            typeof ImageCtor.hasClipboardImage === "function" ? ImageCtor.hasClipboardImage() : true;
          if (hasClip && typeof ImageCtor.fromClipboard === "function") {
            const clip = await ImageCtor.fromClipboard();
            if (clip) {
              const buf = await clip.png().toBuffer();
              rawBytes = new Uint8Array(buf);
              usedSource = "clipboard";
            }
          }
        }

        if (!rawBytes && (source === "downloads" || source === "auto")) {
          const dlDir = opts?.downloadsDirOverride ?? path.join(os.homedir(), "Downloads");
          const newest = await findNewestDownloadImage(dlDir, maxAgeMinutes);
          if (newest) {
            rawBytes = new Uint8Array(await Bun.file(newest.path).arrayBuffer());
            usedSource = "downloads";
            sourceName = newest.name;
          }
        }

        if (!rawBytes || !usedSource) {
          const msg =
            source === "clipboard"
              ? "No image found on the clipboard."
              : source === "downloads"
                ? `No recent image found in Downloads (within ${maxAgeMinutes} min).`
                : `No image found on clipboard or in Downloads (within ${maxAgeMinutes} min).`;
          await auditTool(exec, ctx, "harvest_clipboard_image", started, false, summary, msg);
          return textResult(msg, true);
        }

        const ocrInfo = ocr ? await runOcrOnBytes(rawBytes, ocrLanguage) : {};
        const compressed = await compressImage(rawBytes, {
          maxDim,
          format: format as ImageOutputFormat,
        });

        const saved = await maybeSaveToRepo(ctx, saveTo, compressed.bytes, limits);
        if (!saved.ok) {
          await auditTool(exec, ctx, "harvest_clipboard_image", started, false, summary, saved.error);
          return textResult(saved.error, true);
        }

        const meta: Record<string, unknown> = {
          ok: true,
          source: usedSource,
          ...(sourceName ? { sourceName } : {}),
          mimeType: compressed.mimeType,
          format: compressed.format,
          width: compressed.width,
          height: compressed.height,
          originalWidth: compressed.originalWidth,
          originalHeight: compressed.originalHeight,
          bytes: compressed.bytes.byteLength,
          ...(saved.savedPath ? { savedPath: saved.savedPath } : {}),
          ...ocrInfo,
        };

        await auditTool(exec, ctx, "harvest_clipboard_image", started, true, summary);
        return buildImageResponse(meta, compressed, includeImage, limits);
      } catch (err) {
        const msg = asErrorMessage(err, saveTo);
        await auditTool(exec, ctx, "harvest_clipboard_image", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  server.registerTool(
    "capture_screenshot",
    {
      description:
        "Capture a Windows screenshot (primary screen, all monitors, specific monitor, or active window) with DPI awareness and optional built-in Windows OCR. Read-only unless `saveTo` is passed (rejected on /ro).",
      inputSchema: screenshotSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ mode, monitorIndex, maxDim, format, ocr, ocrLanguage, saveTo, includeImage }) => {
      const started = Date.now();
      const summary = `capture_screenshot (${mode}${saveTo ? ` -> ${saveTo}` : ""})`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "capture_screenshot", summary });
      try {
        if (saveTo && (ctx.readOnly || !ctx.allowWrite || ctx.pausedWrites)) {
          const msg = "saveTo is blocked on read-only, non-writable, or paused repos";
          await auditTool(exec, ctx, "capture_screenshot", started, false, summary, msg);
          return textResult(msg, true);
        }

        const shot = await captureScreenWindows({ mode, monitorIndex });
        if (!shot.ok || !shot.bytes) {
          const msg = shot.error ?? "Screenshot capture failed.";
          await auditTool(exec, ctx, "capture_screenshot", started, false, summary, msg);
          return textResult(msg, true);
        }

        // Run OCR on the raw capture BEFORE downscaling for maximum accuracy.
        const ocrInfo = ocr ? await runOcrOnBytes(shot.bytes, ocrLanguage) : {};
        const compressed = await compressImage(shot.bytes, {
          maxDim,
          format: format as ImageOutputFormat,
        });

        const saved = await maybeSaveToRepo(ctx, saveTo, compressed.bytes, limits);
        if (!saved.ok) {
          await auditTool(exec, ctx, "capture_screenshot", started, false, summary, saved.error);
          return textResult(saved.error, true);
        }

        const meta: Record<string, unknown> = {
          ok: true,
          mode,
          ...(shot.bounds ? { bounds: shot.bounds } : {}),
          mimeType: compressed.mimeType,
          format: compressed.format,
          width: compressed.width,
          height: compressed.height,
          originalWidth: compressed.originalWidth,
          originalHeight: compressed.originalHeight,
          bytes: compressed.bytes.byteLength,
          ...(saved.savedPath ? { savedPath: saved.savedPath } : {}),
          ...ocrInfo,
        };

        await auditTool(exec, ctx, "capture_screenshot", started, true, summary);
        return buildImageResponse(meta, compressed, includeImage, limits);
      } catch (err) {
        const msg = asErrorMessage(err, saveTo);
        await auditTool(exec, ctx, "capture_screenshot", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}
