import path from "node:path";
import { z } from "zod";
import type { ToolRegistrar } from "./index.ts";
import type { AppLimits, RepoContext } from "../../types.ts";
import { resolveRepoPath } from "../../security/paths.ts";
import { writeRepoRawBytes } from "../../store/file-ops.ts";
import { atomicWriteFile } from "../../store/fs-durable.ts";
import {
  closeWebDebugSession,
  getOrCreateWebDebugSession,
  type DebugBrowserEngine,
} from "../../util/cdp-client.ts";
import { compressImage, runWinOcr, type ImageOutputFormat } from "../../util/win-media.ts";
import type { ToolExecContext } from "./index.ts";
import { asErrorMessage, auditTool, textResult, type ToolContent } from "./shared.ts";
import os from "node:os";
import { rm } from "node:fs/promises";

const webDebugSchema = z.object({
  action: z
    .enum(["navigate", "snapshot", "console", "network", "click", "fill", "screenshot", "close"])
    .describe("Headless browser debugging action"),
  url: z.string().optional().describe("HTTP/HTTPS URL (localhost dev server or external site; required for navigate)"),
  engine: z
    .enum(["chrome", "obscura"])
    .default("chrome")
    .describe("Browser engine (default: system Edge/Chrome; optional: obscura)"),
  selector: z.string().optional().describe("CSS selector for click or fill"),
  value: z.string().optional().describe("Input value for fill"),
  maxChars: z.number().int().min(500).max(40000).default(8000).describe("Max characters for snapshot text"),
  onlyErrors: z.boolean().default(false).describe("Filter network log to failed requests / HTTP >= 400"),
  clear: z.boolean().default(false).describe("Clear console or network buffer after reading"),
  waitMs: z.number().int().min(500).max(30000).default(10000).describe("Max wait for page load on navigate"),
  maxDim: z.number().int().min(128).max(4096).default(1600).describe("Max screenshot edge in pixels"),
  format: z.enum(["png", "webp", "jpeg"]).default("webp").describe("Screenshot output format"),
  ocr: z.boolean().default(false).describe("Run Windows OCR on the raw screenshot"),
  ocrLanguage: z.string().max(32).optional().describe("Optional BCP-47 OCR language tag"),
  saveTo: z.string().optional().describe("Optional repo-relative path to save screenshot"),
  includeImage: z.boolean().default(true).describe("Include inline base64 image block for screenshot"),
});

export function registerWebDebugTools(
  registerTool: ToolRegistrar,
  ctx: RepoContext,
  limits: AppLimits,
  exec: ToolExecContext,
): void {
  registerTool(
    "web_debug",
    {
      description:
        "Headless browser debugger over raw CDP (system Edge/Chrome by default, optional Obscura). Navigate localhost dev servers or external HTTP/HTTPS sites (set GMCP_WEB_DEBUG_LOCAL_ONLY=1 to restrict to loopback), inspect rendered text/links, console errors, failed network requests, click/fill elements, and capture screenshots. Still blocks GMcp's own loopback port, non-HTTP(S) schemes, and embedded credentials. Unavailable on read-only or paused routes.",
      inputSchema: webDebugSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({
      action,
      url,
      engine,
      selector,
      value,
      maxChars,
      onlyErrors,
      clear,
      waitMs,
      maxDim,
      format,
      ocr,
      ocrLanguage,
      saveTo,
      includeImage,
    }) => {
      const started = Date.now();
      const summary = `web_debug (${action}${url ? ` ${url.slice(0, 80)}` : ""})`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "web_debug", summary });
      try {
        if (action === "close") {
          await closeWebDebugSession();
          await auditTool(exec, ctx, "web_debug", started, true, summary);
          return textResult(JSON.stringify({ ok: true, action: "close" }, null, 2));
        }

        const session = await getOrCreateWebDebugSession(engine as DebugBrowserEngine, {
          maxLogEntries: limits.cdpMaxLogEntries,
          idleTimeoutMs: limits.cdpIdleTimeoutMs,
          cmdTimeoutMs: limits.cdpCmdTimeoutMs,
        });

        if (action === "navigate") {
          if (!url?.trim()) {
            const msg = "`url` is required for action=navigate";
            await auditTool(exec, ctx, "web_debug", started, false, summary, msg);
            return textResult(msg, true);
          }
          const loc = await session.navigate(url, exec.serverPort, waitMs);
          await auditTool(exec, ctx, "web_debug", started, true, summary);
          return textResult(JSON.stringify({ ok: true, engine: session.engine, ...loc }, null, 2));
        }

        if (action === "snapshot") {
          const snap = await session.snapshot(maxChars);
          await auditTool(exec, ctx, "web_debug", started, true, summary);
          return textResult(JSON.stringify({ ok: true, engine: session.engine, ...snap }, null, 2));
        }

        if (action === "console") {
          const entries = session.getConsole(clear);
          await auditTool(exec, ctx, "web_debug", started, true, summary);
          return textResult(JSON.stringify({ ok: true, count: entries.length, entries }, null, 2));
        }

        if (action === "network") {
          const entries = session.getNetwork(onlyErrors, clear);
          await auditTool(exec, ctx, "web_debug", started, true, summary);
          return textResult(JSON.stringify({ ok: true, count: entries.length, entries }, null, 2));
        }

        if (action === "click") {
          if (!selector?.trim()) {
            const msg = "`selector` is required for action=click";
            await auditTool(exec, ctx, "web_debug", started, false, summary, msg);
            return textResult(msg, true);
          }
          const res = await session.click(selector);
          await auditTool(exec, ctx, "web_debug", started, res.ok, summary, res.error);
          return textResult(JSON.stringify(res, null, 2), !res.ok);
        }

        if (action === "fill") {
          if (!selector?.trim()) {
            const msg = "`selector` is required for action=fill";
            await auditTool(exec, ctx, "web_debug", started, false, summary, msg);
            return textResult(msg, true);
          }
          const res = await session.fill(selector, value ?? "");
          await auditTool(exec, ctx, "web_debug", started, res.ok, summary, res.error);
          return textResult(JSON.stringify(res, null, 2), !res.ok);
        }

        // action === "screenshot"
        if (saveTo && (ctx.readOnly || !ctx.allowWrite || ctx.pausedWrites)) {
          const msg = "saveTo is blocked on read-only, non-writable, or paused repos";
          await auditTool(exec, ctx, "web_debug", started, false, summary, msg);
          return textResult(msg, true);
        }
        if (saveTo?.trim()) {
          await resolveRepoPath(ctx.root, saveTo.trim());
        }
        const rawPng = await session.screenshot();
        let ocrInfo: Record<string, unknown> = {};
        if (ocr && process.platform === "win32") {
          const tmp = path.join(os.tmpdir(), `gmcp-wdbg-ocr-${Bun.randomUUIDv7()}.png`);
          try {
            await atomicWriteFile(tmp, rawPng);
            const res = await runWinOcr(tmp, { language: ocrLanguage, timeoutMs: limits.winMediaTimeoutMs });
            ocrInfo = res.ok
              ? { ocrText: res.text, ...(res.language ? { ocrLanguage: res.language } : {}) }
              : { ocrWarning: res.warning ?? "OCR failed" };
          } finally {
            await rm(tmp, { force: true }).catch(() => {});
          }
        }
        const compressed = await compressImage(rawPng, {
          maxDim,
          format: format as ImageOutputFormat,
        });

        let savedPath: string | undefined;
        if (saveTo?.trim()) {
          const saved = await writeRepoRawBytes({
            policy: {
              repoId: ctx.repoId,
              root: ctx.root,
              allowWrite: ctx.allowWrite,
              pausedWrites: ctx.pausedWrites,
              readOnly: ctx.readOnly,
            },
            relPath: saveTo.trim(),
            bytes: compressed.bytes,
            ...(exec.signal ? { signal: exec.signal } : {}),
            maxFileWriteBytes: limits.maxFileWriteBytes,
            snapshots: exec.snapshots,
            maintenance: exec.maintenance,
            allowEditsWithoutBackup: exec.allowEditsWithoutBackup,
          });
          savedPath = saved.path;
        }

        const meta = {
          ok: true,
          engine: session.engine,
          mimeType: compressed.mimeType,
          format: compressed.format,
          width: compressed.width,
          height: compressed.height,
          originalWidth: compressed.originalWidth,
          originalHeight: compressed.originalHeight,
          bytes: compressed.bytes.byteLength,
          ...(savedPath ? { savedPath } : {}),
          ...ocrInfo,
        };

        const content: ToolContent[] = [{ type: "text", text: JSON.stringify(meta, null, 2) }];
        if (includeImage) {
          content.push({
            type: "image",
            data: Buffer.from(compressed.bytes).toString("base64"),
            mimeType: compressed.mimeType,
          });
        }
        await auditTool(exec, ctx, "web_debug", started, true, summary);
        return { content };
      } catch (err) {
        const msg = asErrorMessage(err, saveTo);
        await auditTool(exec, ctx, "web_debug", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}
