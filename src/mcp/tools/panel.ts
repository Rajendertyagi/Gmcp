import { stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { RepoContext } from "../../types.ts";
import { resolveRepoPath, toRepoRelative } from "../../security/paths.ts";
import type { ToolExecContext } from "./index.ts";
import { asErrorMessage, auditTool, textResult } from "./shared.ts";
import { killPidTreeSafe } from "./proc.ts";

const SAFE_OPEN_EXTENSIONS = new Set([
  ".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico",
  ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".yaml", ".yml", ".toml", ".xml", ".log",
  ".html", ".htm",
  ".docx", ".xlsx", ".pptx", ".odt", ".ods", ".odp",
  ".mp3", ".wav", ".ogg", ".m4a", ".mp4", ".webm",
]);

function validateLocalhostUrl(
  rawUrl: string,
  ownPort?: number,
): { ok: true; normalized: string } | { ok: false; error: string } {
  let u: URL;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: `Invalid URL: ${rawUrl}` };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, error: `Only http/https localhost URLs are allowed (got ${u.protocol})` };
  }
  if (u.username || u.password) {
    return { ok: false, error: "Embedded credentials in preview URL are not allowed" };
  }
  const host = u.hostname.toLowerCase();
  if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "[::1]") {
    return { ok: false, error: `Only loopback localhost URLs are allowed (got ${u.hostname})` };
  }
  const portNum = u.port ? Number.parseInt(u.port, 10) : (u.protocol === "https:" ? 443 : 80);
  if (ownPort !== undefined && portNum === ownPort) {
    return { ok: false, error: `Embedding GMcp's own port (${ownPort}) inside Preview is blocked` };
  }
  return { ok: true, normalized: u.toString() };
}

const showInPanelSchema = z.object({
  path: z.string().min(1).optional().describe("Repo-relative file path to display in the Workspace Preview tab"),
  url: z.string().min(1).optional().describe("Approved loopback localhost URL (http://127.0.0.1:... or http://localhost:...)"),
  title: z.string().max(120).optional().describe("Optional display title"),
  note: z.string().max(500).optional().describe("Optional short note shown above the preview"),
  clear: z.boolean().default(false).describe("Clear the active panel preview"),
});

const getPanelStateSchema = z.object({});

const openFileSchema = z.object({
  path: z.string().min(1).describe("Repo-relative file or directory path"),
  action: z.enum(["reveal", "open"]).default("reveal").describe("reveal in Windows Explorer or open safe file in default OS app"),
});

export async function revealPathInExplorer(absPath: string): Promise<{ ok: boolean; error?: string }> {
  if (process.platform !== "win32") {
    return { ok: false, error: "Reveal in Explorer is only supported on Windows" };
  }
  const ps = Bun.which("powershell") ?? Bun.which("pwsh");
  if (!ps) {
    return { ok: false, error: "PowerShell not found in PATH" };
  }
  const proc = Bun.spawn(
    [
      ps,
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Start-Process explorer.exe -ArgumentList ('/select,"' + $env:GMCP_OPEN_PATH + '"')`,
    ],
    {
      env: { ...process.env, GMCP_OPEN_PATH: absPath },
      stdout: "ignore",
      stderr: "pipe",
      windowsHide: true,
    },
  );
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void killPidTreeSafe(proc.pid);
  }, 10_000);
  const exitCode = await proc.exited.catch(() => -1);
  clearTimeout(timer);
  if (timedOut) return { ok: false, error: "Reveal in Explorer timed out" };
  if (exitCode !== 0) return { ok: false, error: `Reveal in Explorer exited with code ${exitCode}` };
  return { ok: true };
}

export async function openFolderInExplorer(absDir: string): Promise<{ ok: boolean; error?: string }> {
  if (process.platform !== "win32") {
    return { ok: false, error: "Open folder in Explorer is only supported on Windows" };
  }
  const ps = Bun.which("powershell") ?? Bun.which("pwsh");
  if (!ps) {
    return { ok: false, error: "PowerShell not found in PATH" };
  }
  const proc = Bun.spawn(
    [
      ps,
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Start-Process explorer.exe -ArgumentList ('"' + $env:GMCP_OPEN_PATH + '"')`,
    ],
    {
      env: { ...process.env, GMCP_OPEN_PATH: absDir },
      stdout: "ignore",
      stderr: "pipe",
      windowsHide: true,
    },
  );
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void killPidTreeSafe(proc.pid);
  }, 10_000);
  const exitCode = await proc.exited.catch(() => -1);
  clearTimeout(timer);
  if (timedOut) return { ok: false, error: "Open folder in Explorer timed out" };
  if (exitCode !== 0) return { ok: false, error: `Open folder in Explorer exited with code ${exitCode}` };
  return { ok: true };
}

export function registerPanelReadTools(
  server: McpServer,
  ctx: RepoContext,
  exec: ToolExecContext,
): void {
  server.registerTool(
    "get_panel_state",
    {
      description: "Read the currently displayed workspace Preview panel state (file/localhost URL/title/note). Read-only, local state only.",
      inputSchema: getPanelStateSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const started = Date.now();
      const summary = "get_panel_state";
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "get_panel_state", summary });
      try {
        const panel = exec.events?.getPanelState(ctx.repoId) ?? null;
        await auditTool(exec, ctx, "get_panel_state", started, true, summary);
        return textResult(
          JSON.stringify(
            {
              ok: true,
              repoId: ctx.repoId,
              active: panel !== null,
              panel,
            },
            null,
            2,
          ),
        );
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}

export function registerShowInPanelTool(
  server: McpServer,
  ctx: RepoContext,
  exec: ToolExecContext,
): void {
  server.registerTool(
    "show_in_panel",
    {
      description: "Display a workspace file or approved loopback localhost URL in GMcp's live Workspace Preview tab (via SSE). Unavailable on read-only routes.",
      inputSchema: showInPanelSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ path: relPath, url, title, note, clear }) => {
      const started = Date.now();
      const summary = clear ? "show_in_panel (clear)" : `show_in_panel ${relPath ?? url ?? ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "show_in_panel", summary });
      try {
        if (clear) {
          exec.events?.setPanelState(ctx.repoId, null);
          await auditTool(exec, ctx, "show_in_panel", started, true, summary);
          return textResult(JSON.stringify({ ok: true, active: false }, null, 2));
        }

        if (!relPath && !url) {
          const msg = "Provide either `path` (workspace file) or `url` (localhost URL), or set `clear:true`";
          await auditTool(exec, ctx, "show_in_panel", started, false, summary, msg);
          return textResult(msg, true);
        }

        if (relPath && url) {
          const msg = "Provide only one of `path` or `url`, not both";
          await auditTool(exec, ctx, "show_in_panel", started, false, summary, msg);
          return textResult(msg, true);
        }

        if (url) {
          const check = validateLocalhostUrl(url, exec.serverPort);
          if (!check.ok) {
            await auditTool(exec, ctx, "show_in_panel", started, false, summary, check.error);
            return textResult(check.error, true);
          }
          const state = {
            repoId: ctx.repoId,
            mode: "url" as const,
            url: check.normalized,
            title: title?.trim() || check.normalized,
            ...(note?.trim() ? { note: note.trim() } : {}),
            updatedAt: new Date().toISOString(),
          };
          exec.events?.setPanelState(ctx.repoId, state);
          await auditTool(exec, ctx, "show_in_panel", started, true, summary);
          return textResult(JSON.stringify({ ok: true, active: true, panel: state }, null, 2));
        }

        const abs = await resolveRepoPath(ctx.root, relPath!);
        const st = await stat(abs);
        if (!st.isFile()) {
          const msg = `Not a file: ${relPath}`;
          await auditTool(exec, ctx, "show_in_panel", started, false, summary, msg);
          return textResult(msg, true);
        }
        const relClean = toRepoRelative(ctx.root, abs).replaceAll("\\", "/");
        const state = {
          repoId: ctx.repoId,
          mode: "file" as const,
          path: relClean,
          title: title?.trim() || path.basename(relClean),
          ...(note?.trim() ? { note: note.trim() } : {}),
          updatedAt: new Date().toISOString(),
        };
        exec.events?.setPanelState(ctx.repoId, state);
        await auditTool(exec, ctx, "show_in_panel", started, true, summary);
        return textResult(JSON.stringify({ ok: true, active: true, panel: state }, null, 2));
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "show_in_panel", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}

export function registerOpenFileTool(
  server: McpServer,
  ctx: RepoContext,
  exec: ToolExecContext,
): void {
  server.registerTool(
    "open_file",
    {
      description:
        "Reveal a workspace file/folder in Windows Explorer (`action:'reveal'`) or open a safe allowlisted file in its default OS app (`action:'open'`). Blocks scripts/executables. Requires allowShell.",
      inputSchema: openFileSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ path: relPath, action }) => {
      const started = Date.now();
      const summary = `open_file ${action} ${relPath}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "open_file", summary });
      try {
        const abs = await resolveRepoPath(ctx.root, relPath);
        const st = await stat(abs);
        const relClean = toRepoRelative(ctx.root, abs).replaceAll("\\", "/");

        if (action === "open") {
          if (!st.isFile()) {
            const msg = "action='open' requires a file (use action='reveal' for directories)";
            await auditTool(exec, ctx, "open_file", started, false, summary, msg);
            return textResult(msg, true);
          }
          const ext = path.extname(abs).toLowerCase();
          if (!SAFE_OPEN_EXTENSIONS.has(ext)) {
            const msg = `Opening files with extension '${ext || "(none)"}' is blocked for safety. Use action='reveal' instead.`;
            await auditTool(exec, ctx, "open_file", started, false, summary, msg);
            return textResult(msg, true);
          }
        }

        if (process.platform === "win32") {
          const ps = Bun.which("powershell") ?? Bun.which("pwsh");
          if (!ps) {
            const msg = "PowerShell not found in PATH";
            await auditTool(exec, ctx, "open_file", started, false, summary, msg);
            return textResult(msg, true);
          }
          // Pass target via env var to prevent quoting, comma, and injection bugs.
          const script =
            action === "reveal"
              ? `Start-Process explorer.exe -ArgumentList ('/select,"' + $env:GMCP_OPEN_PATH + '"')`
              : `Start-Process -FilePath $env:GMCP_OPEN_PATH`;
          const proc = Bun.spawn([ps, "-NoProfile", "-NonInteractive", "-Command", script], {
            env: { ...process.env, GMCP_OPEN_PATH: abs },
            stdout: "ignore",
            stderr: "pipe",
            windowsHide: true,
          });
          let timedOut = false;
          const timer = setTimeout(() => {
            timedOut = true;
            void killPidTreeSafe(proc.pid);
          }, 10_000);
          const readStderrCapped = async (stream: ReadableStream<Uint8Array> | null): Promise<string> => {
            if (!stream) return "";
            const reader = stream.getReader();
            const chunks: Uint8Array[] = [];
            let used = 0;
            const cap = 16_384;
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value) continue;
                if (used < cap) {
                  const remain = cap - used;
                  chunks.push(value.byteLength > remain ? value.subarray(0, remain) : value);
                  used += Math.min(value.byteLength, remain);
                }
              }
            } catch {
              // stream cancelled/closed
            }
            return new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
          };
          const [stderrText, exitCode] = await Promise.all([
            readStderrCapped(proc.stderr),
            proc.exited.catch(() => -1),
          ]);
          clearTimeout(timer);
          if (timedOut || exitCode !== 0) {
            const msg = timedOut ? "open_file timed out after 10000ms" : (stderrText.trim() || `PowerShell exited ${exitCode}`);
            await auditTool(exec, ctx, "open_file", started, false, summary, msg);
            return textResult(msg, true);
          }
        } else {
          const opener = process.platform === "darwin" ? "open" : "xdg-open";
          const target = action === "reveal" ? path.dirname(abs) : abs;
          const proc = Bun.spawn([opener, target], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
          proc.unref();
        }

        await auditTool(exec, ctx, "open_file", started, true, summary);
        return textResult(JSON.stringify({ ok: true, action, path: relClean }, null, 2));
      } catch (err) {
        const msg = asErrorMessage(err, relPath);
        await auditTool(exec, ctx, "open_file", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}
