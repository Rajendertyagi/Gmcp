import { mkdir, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { ToolRegistrar } from "./index.ts";
import type { AppLimits, RepoContext } from "../../types.ts";
import { resolveRepoPath, toRepoRelative } from "../../security/paths.ts";
import { atomicWriteFile } from "../../store/fs-durable.ts";
import { FileOpError, writeRepoRawBytes } from "../../store/file-ops.ts";
import {
  CSV_EXTS,
  DOC_EXTS,
  extractCsv,
  extractOffice,
  extractPdf,
  MEDIA_IMAGE_EXTS,
  SHEET_EXTS,
  SLIDE_EXTS,
  truncateText,
} from "../../util/media-extract.ts";
import {
  captureScreenWindows,
  captureWindowWindows,
  compressImage,
  getBunImage,
  listWindowsWindows,
  renderPdfPagesWindows,
  runWinOcr,
  stitchContactSheetWindows,
  type GridTileInput,
  type ImageOutputFormat,
} from "../../util/win-media.ts";
import type { ToolExecContext } from "./index.ts";
import { asErrorMessage, auditTool, isIgnoredRelPath, textResult, type ToolContent } from "./shared.ts";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp"]);
const GRID_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".heic", ".avif"]);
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
  timeoutMs?: number,
): Promise<{ ocrText?: string; ocrLanguage?: string; ocrWarning?: string }> {
  const tmpFile = path.join(os.tmpdir(), `gmcp-ocr-${Bun.randomUUIDv7()}.png`);
  try {
    await atomicWriteFile(tmpFile, rawBytes);
    const ocr = await runWinOcr(tmpFile, { language, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
    return {
      ...(ocr.ok ? { ocrText: ocr.text } : {}),
      ...(ocr.language ? { ocrLanguage: ocr.language } : {}),
      ...(ocr.warning ? { ocrWarning: ocr.warning } : {}),
    };
  } finally {
    await rm(tmpFile, { force: true, maxRetries: 4, retryDelay: 50 }).catch(() => {});
  }
}

async function validateSaveTo(
  ctx: RepoContext,
  saveTo: string | undefined,
): Promise<{ ok: true; absPath?: string } | { ok: false; error: string }> {
  if (!saveTo) return { ok: true };
  if (ctx.readOnly || !ctx.allowWrite || ctx.pausedWrites) {
    return { ok: false, error: "saveTo is blocked on read-only, non-writable, or paused repos" };
  }
  const absPath = await resolveRepoPath(ctx.root, saveTo);
  return { ok: true, absPath };
}

async function maybeSaveToRepo(
  ctx: RepoContext,
  saveTo: string | undefined,
  bytes: Uint8Array,
  limits: AppLimits,
  exec: ToolExecContext,
): Promise<{ ok: true; savedPath?: string; snapshotId?: string } | { ok: false; error: string }> {
  if (!saveTo) return { ok: true };
  try {
    const res = await writeRepoRawBytes({
      policy: {
        repoId: ctx.repoId,
        root: ctx.root,
        allowWrite: ctx.allowWrite,
        pausedWrites: ctx.pausedWrites,
        readOnly: ctx.readOnly,
      },
      relPath: saveTo,
      bytes,
      ...(exec.signal ? { signal: exec.signal } : {}),
      maxFileWriteBytes: limits.maxFileWriteBytes,
      snapshots: exec.snapshots,
      maintenance: exec.maintenance,
      allowEditsWithoutBackup: exec.allowEditsWithoutBackup,
    });
    return { ok: true, savedPath: res.path, ...(res.snapshotId ? { snapshotId: res.snapshotId } : {}) };
  } catch (err) {
    if (err instanceof FileOpError) return { ok: false, error: err.message };
    return { ok: false, error: asErrorMessage(err, saveTo) };
  }
}

function buildImageResponse(
  meta: Record<string, unknown>,
  compressed: { bytes: Uint8Array; mimeType: string },
  includeImage: boolean,
  limits: AppLimits,
): { content: ToolContent[] } {
  const inlineCap = Math.min(limits.maxFileReadBytes, limits.mediaMaxInlineImageBytes ?? MAX_INLINE_IMAGE_BYTES);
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
  registerTool: ToolRegistrar,
  ctx: RepoContext,
  limits: AppLimits,
  exec: ToolExecContext,
  opts?: { downloadsDirOverride?: string },
): void {
  registerTool(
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
        const saveCheck = await validateSaveTo(ctx, saveTo);
        if (!saveCheck.ok) {
          await auditTool(exec, ctx, "harvest_clipboard_image", started, false, summary, saveCheck.error);
          return textResult(saveCheck.error, true);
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

        const ocrInfo = ocr ? await runOcrOnBytes(rawBytes, ocrLanguage, limits.winMediaTimeoutMs) : {};
        const compressed = await compressImage(rawBytes, {
          maxDim,
          format: format as ImageOutputFormat,
        });

        const saved = await maybeSaveToRepo(ctx, saveTo, compressed.bytes, limits, exec);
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

  registerTool(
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
        const saveCheck = await validateSaveTo(ctx, saveTo);
        if (!saveCheck.ok) {
          await auditTool(exec, ctx, "capture_screenshot", started, false, summary, saveCheck.error);
          return textResult(saveCheck.error, true);
        }

        const shot = await captureScreenWindows({ mode, monitorIndex, timeoutMs: limits.winMediaTimeoutMs });
        if (!shot.ok || !shot.bytes) {
          const msg = shot.error ?? "Screenshot capture failed.";
          await auditTool(exec, ctx, "capture_screenshot", started, false, summary, msg);
          return textResult(msg, true);
        }

        // Run OCR on the raw capture BEFORE downscaling for maximum accuracy.
        const ocrInfo = ocr ? await runOcrOnBytes(shot.bytes, ocrLanguage, limits.winMediaTimeoutMs) : {};
        const compressed = await compressImage(shot.bytes, {
          maxDim,
          format: format as ImageOutputFormat,
        });

        const saved = await maybeSaveToRepo(ctx, saveTo, compressed.bytes, limits, exec);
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

  const listWindowsSchema = z.object({
    query: z.string().max(200).optional().describe("Optional case-insensitive filter matching window title or process name"),
    includeMinimized: z.boolean().default(true).describe("Include minimized windows (default true)"),
  });

  registerTool(
    "list_windows",
    {
      description:
        "List visible, non-cloaked top-level Windows 11 application windows (hwnd, pid, processName, exact title, minimized, DPI-aware bounds). Read-only.",
      inputSchema: listWindowsSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ query, includeMinimized }) => {
      const started = Date.now();
      const summary = `list_windows${query ? ` (${query.slice(0, 40)})` : ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "list_windows", summary });
      try {
        const res = await listWindowsWindows({ query, includeMinimized, timeoutMs: limits.winMediaTimeoutMs });
        if (!res.ok) {
          const msg = res.error ?? "list_windows failed.";
          await auditTool(exec, ctx, "list_windows", started, false, summary, msg);
          return textResult(msg, true);
        }
        await auditTool(exec, ctx, "list_windows", started, true, `${summary} (${res.windows.length})`);
        return textResult(JSON.stringify({ ok: true, count: res.windows.length, windows: res.windows }, null, 2));
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "list_windows", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  const windowShotSchema = z.object({
    hwnd: z.string().trim().min(1).optional().describe("Exact window handle (hwnd) returned by list_windows"),
    title: z.string().trim().min(1).max(500).optional().describe("Exact window title (case-insensitive) when hwnd is omitted"),
    pid: z.number().int().positive().optional().describe("Optional PID guard to prevent handle/title collisions"),
    processName: z.string().trim().min(1).max(200).optional().describe("Optional process name filter (without .exe)"),
    maxDim: z.number().int().min(128).max(4096).default(1600).describe("Resize longest edge to at most maxDim pixels"),
    format: z.enum(["png", "webp", "jpeg"]).default("webp").describe("Output image format (default webp)"),
    ocr: z.boolean().default(false).describe("Run built-in Windows OCR on the raw capture before downscaling"),
    ocrLanguage: z.string().max(32).optional().describe("Optional BCP-47 language tag for OCR (e.g. en-US)"),
    saveTo: z.string().optional().describe("Optional repo-relative output path to save the image (rejected on /ro)"),
    includeImage: z.boolean().default(true).describe("Include inline base64 image block in response"),
  });

  registerTool(
    "window_screenshot",
    {
      description:
        "Capture a specific Windows 11 window by hwnd or exact title (works on background/occluded apps via PrintWindow PW_RENDERFULLCONTENT) with before/after swap protection and optional Windows OCR. Read-only unless `saveTo` is passed (rejected on /ro).",
      inputSchema: windowShotSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ hwnd, title, pid, processName, maxDim, format, ocr, ocrLanguage, saveTo, includeImage }) => {
      const started = Date.now();
      const targetLabel = hwnd ? `hwnd=${hwnd}` : `title=${title ?? "(none)"}`;
      const summary = `window_screenshot (${targetLabel}${saveTo ? ` -> ${saveTo}` : ""})`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "window_screenshot", summary });
      try {
        const saveCheck = await validateSaveTo(ctx, saveTo);
        if (!saveCheck.ok) {
          await auditTool(exec, ctx, "window_screenshot", started, false, summary, saveCheck.error);
          return textResult(saveCheck.error, true);
        }
        const shot = await captureWindowWindows({ hwnd, title, pid, processName, timeoutMs: limits.winMediaTimeoutMs });
        if (!shot.ok || !shot.bytes || !shot.window) {
          const msg = shot.error ?? "Window screenshot failed.";
          await auditTool(exec, ctx, "window_screenshot", started, false, summary, msg);
          if (shot.candidates && shot.candidates.length > 0) {
            return textResult(JSON.stringify({ ok: false, error: msg, candidates: shot.candidates }, null, 2), true);
          }
          return textResult(msg, true);
        }

        const ocrInfo = ocr ? await runOcrOnBytes(shot.bytes, ocrLanguage, limits.winMediaTimeoutMs) : {};
        const compressed = await compressImage(shot.bytes, {
          maxDim,
          format: format as ImageOutputFormat,
        });

        const saved = await maybeSaveToRepo(ctx, saveTo, compressed.bytes, limits, exec);
        if (!saved.ok) {
          await auditTool(exec, ctx, "window_screenshot", started, false, summary, saved.error);
          return textResult(saved.error, true);
        }

        const meta: Record<string, unknown> = {
          ok: true,
          window: shot.window,
          method: shot.method ?? "print_window",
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

        await auditTool(exec, ctx, "window_screenshot", started, true, summary);
        return buildImageResponse(meta, compressed, includeImage, limits);
      } catch (err) {
        const msg = asErrorMessage(err, saveTo);
        await auditTool(exec, ctx, "window_screenshot", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  const previewGridSchema = z.object({
    paths: z
      .array(z.string().min(1))
      .max(24)
      .optional()
      .describe("Explicit repo-relative image files (.png/.jpg/.webp/.gif/.bmp/.heic/.avif) or a single .pdf file"),
    dir: z.string().optional().describe("Repo-relative directory to scan for images when paths is omitted"),
    pdfPages: z
      .array(z.number().int().min(1).max(2000))
      .max(24)
      .optional()
      .describe("Optional 1-based PDF page numbers (defaults to 1..min(totalPages, maxTiles))"),
    cols: z.number().int().min(1).max(6).default(3).describe("Columns per contact sheet"),
    tileSize: z.number().int().min(160).max(800).default(400).describe("Max width/height per tile in pixels"),
    maxTiles: z.number().int().min(1).max(24).default(12).describe("Hard cap on tiles per contact sheet"),
    maxDim: z.number().int().min(512).max(2400).default(2000).describe("Max final sheet dimension before compression"),
    format: z.enum(["webp", "png", "jpeg"]).default("webp").describe("Output image format (default webp)"),
    saveTo: z.string().optional().describe("Optional repo-relative path to save the contact sheet (requires write permission)"),
    includeImage: z.boolean().default(true).describe("Include inline base64 MCP image block"),
  });

  registerTool(
    "preview_grid",
    {
      description:
        "Generate a numbered contact sheet PNG/WebP from repo images or PDF pages (via native Bun.Image + Windows WinRT PDF). Read-only unless `saveTo` is passed (rejected on /ro).",
      inputSchema: previewGridSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ paths: rawPaths, dir, pdfPages, cols, tileSize, maxTiles, maxDim, format, saveTo, includeImage }) => {
      const started = Date.now();
      const summary = `preview_grid (${rawPaths ? `${rawPaths.length} paths` : dir ?? "."}${saveTo ? ` -> ${saveTo}` : ""})`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "preview_grid", summary });
      const workDir = path.join(os.tmpdir(), `gmcp-grid-${Bun.randomUUIDv7()}`);

      try {
        const saveCheck = await validateSaveTo(ctx, saveTo);
        if (!saveCheck.ok) {
          await auditTool(exec, ctx, "preview_grid", started, false, summary, saveCheck.error);
          return textResult(saveCheck.error, true);
        }

        let inputRelPaths: string[] = [];
        if (rawPaths && rawPaths.length > 0) {
          inputRelPaths = rawPaths;
        } else {
          const scanDirRel = dir?.trim() || ".";
          const scanAbs = await resolveRepoPath(ctx.root, scanDirRel);
          const scanSt = await stat(scanAbs);
          if (!scanSt.isDirectory()) {
            const msg = `Not a directory: ${scanDirRel}`;
            await auditTool(exec, ctx, "preview_grid", started, false, summary, msg);
            return textResult(msg, true);
          }
          const entries = (await readdir(scanAbs)).sort();
          for (const entry of entries) {
            if (inputRelPaths.length >= maxTiles) break;
            const ext = path.extname(entry).toLowerCase();
            if (!GRID_IMAGE_EXTS.has(ext)) continue;
            const relCandidate = path.posix.join(scanDirRel === "." ? "" : scanDirRel.replaceAll("\\", "/"), entry);
            if (isIgnoredRelPath(relCandidate)) continue;
            const st = await stat(path.join(scanAbs, entry)).catch(() => null);
            if (st?.isFile()) inputRelPaths.push(relCandidate);
          }
        }

        if (inputRelPaths.length === 0) {
          const msg = "No matching images or PDF found to build preview grid.";
          await auditTool(exec, ctx, "preview_grid", started, false, summary, msg);
          return textResult(msg, true);
        }

        await mkdir(workDir, { recursive: true });

        const stitchTiles: GridTileInput[] = [];
        const metaTiles: Array<{ index: number; label: string; sourcePath: string; page?: number; error?: string }> = [];
        let totalPdfPages: number | undefined;

        const isSinglePdf =
          inputRelPaths.length === 1 && path.extname(inputRelPaths[0]!).toLowerCase() === ".pdf";

        if (isSinglePdf) {
          const pdfRel = inputRelPaths[0]!;
          const pdfAbs = await resolveRepoPath(ctx.root, pdfRel);
          const pdfRelClean = toRepoRelative(ctx.root, pdfAbs).replaceAll("\\", "/");
          const pdfName = path.basename(pdfRelClean);
          const requestedPages = pdfPages && pdfPages.length > 0 ? pdfPages.slice(0, maxTiles) : undefined;
          const renderRes = await renderPdfPagesWindows(pdfAbs, workDir, {
            pages: requestedPages,
            maxPages: maxTiles,
            tileWidth: tileSize,
            timeoutMs: limits.winPdfRenderTimeoutMs,
          });
          if (!renderRes.ok) {
            const msg = renderRes.error ?? "PDF rendering failed.";
            await auditTool(exec, ctx, "preview_grid", started, false, summary, msg);
            return textResult(msg, true);
          }
          totalPdfPages = renderRes.totalPages;
          for (const item of renderRes.rendered) {
            const idx = stitchTiles.length + 1;
            const label = `${pdfName} p.${item.page}`;
            stitchTiles.push({
              ...(item.path ? { imagePath: item.path } : {}),
              label,
              badge: `#${idx}`,
              ...(item.error ? { error: item.error } : {}),
            });
            metaTiles.push({
              index: idx,
              label,
              sourcePath: pdfRelClean,
              page: item.page,
              ...(item.error ? { error: item.error } : {}),
            });
          }
        } else {
          const capped = inputRelPaths.slice(0, maxTiles);
          const ImageCtor = getBunImage();
          // Bounded concurrency of 4 for native Bun.Image tile decoding.
          const decodedResults: Array<{
            relClean: string;
            label: string;
            tmpPath?: string;
            error?: string;
          }> = new Array(capped.length);

          for (let start = 0; start < capped.length; start += 4) {
            const slice = capped.slice(start, start + 4);
            await Promise.all(
              slice.map(async (rel, offset) => {
                const i = start + offset;
                try {
                  const abs = await resolveRepoPath(ctx.root, rel);
                  const relClean = toRepoRelative(ctx.root, abs).replaceAll("\\", "/");
                  const raw = new Uint8Array(await Bun.file(abs).arrayBuffer());
                  const tileBuf = await new ImageCtor(raw, { maxPixels: 64_000_000 })
                    .resize(tileSize, tileSize, { fit: "inside", withoutEnlargement: true })
                    .png()
                    .toBuffer();
                  const tmpTile = path.join(workDir, `tile-${i + 1}.png`);
                  await Bun.write(tmpTile, tileBuf);
                  decodedResults[i] = { relClean, label: path.basename(relClean), tmpPath: tmpTile };
                } catch (err) {
                  decodedResults[i] = {
                    relClean: rel.replaceAll("\\", "/"),
                    label: path.basename(rel),
                    error: asErrorMessage(err, rel),
                  };
                }
              }),
            );
          }

          for (const d of decodedResults) {
            const idx = stitchTiles.length + 1;
            stitchTiles.push({
              ...(d.tmpPath ? { imagePath: d.tmpPath } : {}),
              label: d.label,
              badge: `#${idx}`,
              ...(d.error ? { error: d.error } : {}),
            });
            metaTiles.push({
              index: idx,
              label: d.label,
              sourcePath: d.relClean,
              ...(d.error ? { error: d.error } : {}),
            });
          }
        }

        if (stitchTiles.length === 0) {
          const msg = "No renderable tiles produced.";
          await auditTool(exec, ctx, "preview_grid", started, false, summary, msg);
          return textResult(msg, true);
        }

        const stitched = await stitchContactSheetWindows({
          tiles: stitchTiles,
          cols,
          tileSize,
          maxSheetDim: maxDim,
          timeoutMs: limits.winMediaTimeoutMs,
        });
        if (!stitched.ok || !stitched.bytes) {
          const msg = stitched.error ?? "Contact sheet stitching failed.";
          await auditTool(exec, ctx, "preview_grid", started, false, summary, msg);
          return textResult(msg, true);
        }

        const compressed = await compressImage(stitched.bytes, {
          maxDim,
          format: format as ImageOutputFormat,
        });

        const saved = await maybeSaveToRepo(ctx, saveTo, compressed.bytes, limits, exec);
        if (!saved.ok) {
          await auditTool(exec, ctx, "preview_grid", started, false, summary, saved.error);
          return textResult(saved.error, true);
        }

        const meta: Record<string, unknown> = {
          ok: true,
          tileCount: metaTiles.length,
          cols: Math.min(cols, metaTiles.length),
          ...(totalPdfPages !== undefined ? { totalPdfPages } : {}),
          mimeType: compressed.mimeType,
          format: compressed.format,
          width: compressed.width,
          height: compressed.height,
          bytes: compressed.bytes.byteLength,
          ...(saved.savedPath ? { savedPath: saved.savedPath } : {}),
          tiles: metaTiles,
        };

        await auditTool(exec, ctx, "preview_grid", started, true, summary);
        return buildImageResponse(meta, compressed, includeImage, limits);
      } catch (err) {
        const msg = asErrorMessage(err, saveTo ?? dir ?? rawPaths?.[0]);
        await auditTool(exec, ctx, "preview_grid", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        await rm(workDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }).catch(() => {});
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  const readMediaSchema = z.object({
    path: z.string().min(1).describe("Repo-relative path to PDF, Office/document/spreadsheet/presentation, CSV/TSV, or image file"),
    pages: z.array(z.number().int().min(1).max(5000)).max(50).optional().describe("Explicit 1-based page numbers (PDF)"),
    startPage: z.number().int().min(1).default(1).describe("1-based start page (PDF)"),
    maxPages: z.number().int().min(1).max(50).default(20).describe("Max pages to extract (PDF)"),
    includeOutline: z.boolean().default(false).describe("Include PDF bookmarks/outline tree"),
    sheet: z.string().optional().describe("Sheet name or 1-based sheet number (spreadsheets)"),
    startRow: z.number().int().min(1).default(1).describe("1-based start row (spreadsheets & CSV/TSV)"),
    maxRows: z.number().int().min(1).max(2000).default(200).describe("Max rows to return (spreadsheets & CSV/TSV)"),
    outputFormat: z.enum(["md", "txt"]).default("md").describe("Text format for document files (.docx/.doc/.rtf/.odt/etc.)"),
    maxChars: z.number().int().min(500).max(200000).default(60000).describe("Character cap for extracted text"),
    ocr: z.boolean().default(false).describe("Run Windows WinRT OCR on images or sparse/scanned PDF pages"),
    ocrLanguage: z.string().optional().describe("Optional BCP-47 language tag for OCR"),
    password: z.string().optional().describe("Optional password for encrypted PDF files"),
    includeImage: z.boolean().default(true).describe("For images only: include compressed inline MCP image block"),
    maxDim: z.number().int().min(256).max(4096).default(1600).describe("For images only: max width/height"),
    format: z.enum(["webp", "png", "jpeg"]).default("webp").describe("For images only: output format"),
  });

  registerTool(
    "read_media_file",
    {
      description:
        "Read-only extractor for PDFs (unpdf + optional Windows OCR), Office documents/spreadsheets/presentations (.docx/.xlsx/.pptx/.rtf/.odt/.ods/.odp/etc.), CSV/TSV (paginated), and images (metadata + optional OCR + inline preview). Available on /ro.",
      inputSchema: readMediaSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({
      path: relPath,
      pages,
      startPage,
      maxPages,
      includeOutline,
      sheet,
      startRow,
      maxRows,
      outputFormat,
      maxChars,
      ocr,
      ocrLanguage,
      password,
      includeImage,
      maxDim,
      format,
    }) => {
      const started = Date.now();
      const summary = `read_media_file ${relPath}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "read_media_file", summary });
      try {
        const abs = await resolveRepoPath(ctx.root, relPath);
        const relClean = toRepoRelative(ctx.root, abs).replaceAll("\\", "/");
        const st = await stat(abs);
        if (!st.isFile()) {
          const msg = `Not a file: ${relClean}`;
          await auditTool(exec, ctx, "read_media_file", started, false, summary, msg);
          return textResult(msg, true);
        }
        if (st.size > limits.maxFileReadBytes) {
          const msg = `File too large (${st.size} bytes > max ${limits.maxFileReadBytes})`;
          await auditTool(exec, ctx, "read_media_file", started, false, summary, msg);
          return textResult(msg, true);
        }

        const ext = path.extname(relClean).toLowerCase();
        const bytes = new Uint8Array(await Bun.file(abs).arrayBuffer());

        // 1. Images
        if (MEDIA_IMAGE_EXTS.has(ext)) {
          const ocrInfo = ocr ? await runOcrOnBytes(bytes, ocrLanguage, limits.winMediaTimeoutMs) : {};
          const compressed = await compressImage(bytes, { maxDim, format: format as ImageOutputFormat });
          const meta: Record<string, unknown> = {
            ok: true,
            path: relClean,
            kind: "image",
            mimeType: compressed.mimeType,
            format: compressed.format,
            width: compressed.width,
            height: compressed.height,
            originalWidth: compressed.originalWidth,
            originalHeight: compressed.originalHeight,
            bytes: compressed.bytes.byteLength,
            ...ocrInfo,
          };
          await auditTool(exec, ctx, "read_media_file", started, true, summary);
          return buildImageResponse(meta, compressed, includeImage, limits);
        }

        // 2. CSV / TSV
        if (CSV_EXTS.has(ext)) {
          const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
          const csv = extractCsv(decoded, {
            delimiter: ext === ".tsv" ? "\t" : ",",
            startRow,
            maxRows,
          });
          const cap = truncateText(csv.text, maxChars);
          await auditTool(exec, ctx, "read_media_file", started, true, summary);
          return textResult(
            JSON.stringify(
              {
                ok: true,
                path: relClean,
                kind: ext === ".tsv" ? "tsv" : "csv",
                totalRows: csv.totalRows,
                startRow: csv.startRow,
                returnedRows: csv.returnedRows,
                headers: csv.headers,
                truncated: csv.truncated || cap.truncated,
                totalChars: cap.totalChars,
                text: cap.text,
              },
              null,
              2,
            ),
          );
        }

        // 3. PDF
        if (ext === ".pdf") {
          const pdfRes = await extractPdf(bytes, {
            pages,
            startPage,
            maxPages,
            includeOutline,
            ocr,
            ocrLanguage,
            pdfPath: abs,
            password,
            maxScannedOcrPages: limits.mediaMaxScannedOcrPages,
            ocrTimeoutMs: limits.winMediaTimeoutMs,
            pdfRenderTimeoutMs: limits.winPdfRenderTimeoutMs,
          });
          if (!pdfRes.ok) {
            const msg = pdfRes.error ?? "PDF extraction failed.";
            await auditTool(exec, ctx, "read_media_file", started, false, summary, msg);
            return textResult(msg, true);
          }
          const cap = truncateText(pdfRes.text ?? "", maxChars);
          await auditTool(exec, ctx, "read_media_file", started, true, summary);
          return textResult(
            JSON.stringify(
              {
                ok: true,
                path: relClean,
                kind: "pdf",
                totalPages: pdfRes.totalPages,
                selectedPages: pdfRes.selectedPages,
                ...(pdfRes.meta ? { meta: pdfRes.meta } : {}),
                ...(pdfRes.outline ? { outline: pdfRes.outline } : {}),
                ...(pdfRes.formFields ? { formFields: pdfRes.formFields } : {}),
                ...(pdfRes.ocrUsedPages ? { ocrUsedPages: pdfRes.ocrUsedPages } : {}),
                truncated: cap.truncated || (pdfRes.selectedPages?.length ?? 0) < (pdfRes.totalPages ?? 0),
                totalChars: cap.totalChars,
                text: cap.text,
              },
              null,
              2,
            ),
          );
        }

        // 4. Office & document formats via @p10node/convert
        if (DOC_EXTS.has(ext) || SHEET_EXTS.has(ext) || SLIDE_EXTS.has(ext)) {
          const offRes = await extractOffice(bytes, path.basename(relClean), {
            outputFormat,
            sheet,
            startRow,
            maxRows,
            maxOutputBytes: limits.mediaMaxOfficeOutputBytes,
          });
          if (!offRes.ok) {
            const msg = offRes.error ?? "Office extraction failed.";
            await auditTool(exec, ctx, "read_media_file", started, false, summary, msg);
            return textResult(msg, true);
          }
          const cap = truncateText(offRes.text ?? "", maxChars);
          await auditTool(exec, ctx, "read_media_file", started, true, summary);
          return textResult(
            JSON.stringify(
              {
                ok: true,
                path: relClean,
                kind: offRes.kind,
                ...(offRes.from ? { from: offRes.from } : {}),
                ...(offRes.warnings ? { warnings: offRes.warnings } : {}),
                ...(offRes.csv
                  ? {
                      totalRows: offRes.csv.totalRows,
                      startRow: offRes.csv.startRow,
                      returnedRows: offRes.csv.returnedRows,
                      headers: offRes.csv.headers,
                    }
                  : {}),
                truncated: cap.truncated || Boolean(offRes.csv?.truncated),
                totalChars: cap.totalChars,
                text: cap.text,
              },
              null,
              2,
            ),
          );
        }

        const msg = `Unsupported media extension: ${ext || "(none)"}`;
        await auditTool(exec, ctx, "read_media_file", started, false, summary, msg);
        return textResult(msg, true);
      } catch (err) {
        const msg = asErrorMessage(err, relPath);
        await auditTool(exec, ctx, "read_media_file", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}
