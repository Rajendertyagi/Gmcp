import { cp, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { AppLimits, RepoContext } from "../../types.ts";
import { resolveRepoPath, toRepoRelative } from "../../security/paths.ts";
import { redactString } from "../../security/redact.ts";
import type { ToolExecContext } from "./index.ts";
import { killPidTree, trackActivePid, untrackActivePid } from "./cmd.ts";
import { buildShellArgv, detectShell } from "./proc.ts";
import {
  DEFAULT_IGNORED_SEGMENTS,
  asErrorMessage,
  auditTool,
  detectBomAndEol,
  formatLineId,
  isIgnoredRelPath,
  lineHash2,
  readTextPreserveBom,
  restoreBomAndEol,
  sha256Hex,
  textResult,
  type ToolResult,
} from "./shared.ts";

// Bounded idempotency cache for fs_write_batch operationId (per repo).
const OP_CACHE_MAX = 128;
const OP_CACHE_TTL_MS = 10 * 60 * 1000;
const opCache = new Map<string, { ts: number; result: Record<string, unknown>[] }>();

function getCachedOp(key: string): Record<string, unknown>[] | null {
  const entry = opCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > OP_CACHE_TTL_MS) {
    opCache.delete(key);
    return null;
  }
  return entry.result;
}

function setCachedOp(key: string, result: Record<string, unknown>[]): void {
  if (opCache.size >= OP_CACHE_MAX) {
    const oldest = opCache.keys().next().value;
    if (oldest !== undefined) opCache.delete(oldest);
  }
  opCache.set(key, { ts: Date.now(), result });
}

const readBatchInputSchema = z.object({
  paths: z
    .array(z.string().min(1))
    .min(1)
    .max(64)
    .describe("Repo-relative file paths to read"),
  startLine: z.number().int().positive().optional().describe("1-based inclusive start line (applies per file)"),
  endLine: z.number().int().positive().optional().describe("1-based inclusive end line (applies per file)"),
  head: z.number().int().positive().optional().describe("Read only the first N lines"),
  tail: z.number().int().positive().optional().describe("Read only the last N lines"),
  byteOffset: z.number().int().nonnegative().optional().describe("Byte offset for large-file slicing"),
  maxBytes: z.number().int().positive().optional().describe("Max bytes to return per file (capped by server maxFileReadBytes)"),
  cursor: z.string().optional().describe("Opaque cursor returned by a previous truncated read (line or byte offset)"),
  includeLineIds: z.boolean().default(true).describe("Prefix returned lines with deterministic N:hh line IDs for exact fs_edit_file edits"),
});

const manageInputSchema = z.object({
  action: z.enum(["list", "stat"]).describe("Read-only filesystem action"),
  path: z.string().default(".").describe("Repo-relative path"),
  glob: z.string().optional().describe("Optional glob filter for list action (e.g. **/*.ts)"),
  maxEntries: z.number().int().positive().max(5000).optional().describe("Max entries to return for list"),
  includeIgnored: z.boolean().default(false).describe("Include node_modules, .git, dist, build, etc."),
});

const manageWriteInputSchema = z.object({
  action: z
    .enum(["mkdir", "copy", "rename", "delete", "zip_create", "zip_extract"])
    .describe("Mutating filesystem action"),
  path: z.string().min(1).optional().describe("Repo-relative source/target path (or archive path for zip_extract)"),
  newPath: z.string().optional().describe("Destination repo-relative path (alias for destination / archivePath)"),
  destination: z.string().optional().describe("Preferred destination path for copy, rename, or zip_extract"),
  archivePath: z.string().optional().describe("Preferred .zip archive path for zip_create (output) or zip_extract (input)"),
  paths: z.array(z.string().min(1)).min(1).max(200).optional().describe("Multiple repo-relative source paths for zip_create (alias for sources)"),
  sources: z.array(z.string().min(1)).min(1).max(200).optional().describe("Preferred multiple repo-relative source paths for zip_create"),
  recursive: z.boolean().default(false).describe("Allow recursive copy/delete for directories"),
  permanent: z.boolean().default(false).describe("For delete: permanently delete instead of sending to Windows Recycle Bin"),
});

const writeBatchInputSchema = z.object({
  operationId: z.string().min(1).max(128).optional().describe("Optional idempotency key to prevent duplicate writes/appends on retry"),
  files: z
    .array(
      z.object({
        path: z.string().min(1).describe("Repo-relative file path"),
        content: z.string().describe("File content to write or append"),
        mode: z.enum(["overwrite", "create", "append"]).default("overwrite").describe("Write mode (default overwrite)"),
        expectedExists: z.boolean().optional().describe("Fail if file existence does not match"),
        expectedSha256: z.string().optional().describe("Optimistic concurrency guard when file exists"),
      }),
    )
    .min(1)
    .max(64)
    .describe("Files to write"),
});

const editOpSchema = z.object({
  target: z.string().min(1).optional().describe("Exact text to find (for text-match edit)"),
  replacement: z.string().describe("Replacement text"),
  replaceAll: z.boolean().default(false).describe("Replace all occurrences when using target"),
  startLineId: z.string().optional().describe("Start N:hh line ID (for exact line-range edit)"),
  endLineId: z.string().optional().describe("End N:hh line ID inclusive (defaults to startLineId)"),
});

const editFileInputSchema = z.object({
  path: z.string().min(1).describe("Repo-relative file path"),
  target: z.string().min(1).optional().describe("Exact text to find (legacy single edit)"),
  replacement: z.string().optional().describe("Replacement text (legacy single edit)"),
  replaceAll: z.boolean().default(false).describe("Replace all occurrences (legacy single edit)"),
  edits: z.array(editOpSchema).min(1).max(64).optional().describe("Batch of text or N:hh line-ID edits applied atomically"),
  expectedSha256: z.string().optional().describe("Optional SHA-256 hex guard to prevent overwriting concurrent edits"),
  dryRun: z.boolean().default(false).describe("Preview patch and validation without writing to disk"),
  verify: z
    .object({
      cmd: z.array(z.string().min(1)).min(1).max(64).optional().describe("Arg-array command to verify the edit (requires allowShell)"),
      command: z.string().min(1).max(8000).optional().describe("Shell command string to verify the edit (auto-detects pwsh -> powershell -> cmd; requires allowShell)"),
      timeoutMs: z.number().int().positive().max(120_000).optional().describe("Optional timeout in ms"),
    })
    .optional()
    .describe("Optional verification command run after writing (requires allowShell)"),
  rollbackOnFail: z.boolean().default(true).describe("Automatically restore original file if verify command fails"),
});

function parseLineId(id: string): { line: number; hash: string } | null {
  const m = id.trim().match(/^(\d+):([0-9a-fA-F]{2})$/);
  if (!m || !m[1] || !m[2]) return null;
  const line = Number.parseInt(m[1], 10);
  if (!Number.isFinite(line) || line < 1) return null;
  return { line, hash: m[2].toLowerCase() };
}

function parseCursor(cursor: string | undefined): { kind: "line" | "byte"; offset: number } | null {
  if (!cursor) return null;
  const m = cursor.trim().match(/^(L|B):(\d+)$/);
  if (!m || !m[1] || !m[2]) return null;
  const offset = Number.parseInt(m[2], 10);
  if (!Number.isFinite(offset) || offset < 0) return null;
  return { kind: m[1] === "L" ? "line" : "byte", offset };
}

async function readOneFile(
  root: string,
  relativePath: string,
  maxBytesLimit: number,
  opts: {
    startLine?: number | undefined;
    endLine?: number | undefined;
    head?: number | undefined;
    tail?: number | undefined;
    byteOffset?: number | undefined;
    maxBytes?: number | undefined;
    cursor?: string | undefined;
    includeLineIds: boolean;
  },
): Promise<Record<string, unknown>> {
  try {
    const abs = await resolveRepoPath(root, relativePath);
    const st = await stat(abs);
    if (!st.isFile()) {
      return { path: relativePath, ok: false, error: "Not a file" };
    }
    const maxBytes = Math.min(opts.maxBytes ?? maxBytesLimit, maxBytesLimit);
    const cur = parseCursor(opts.cursor);

    // Byte-slice mode (also works on files larger than maxFileReadBytes).
    if (opts.byteOffset !== undefined || cur?.kind === "byte") {
      const rawOffset = cur?.kind === "byte" ? cur.offset : (opts.byteOffset ?? 0);
      const offset = Math.min(Math.max(0, rawOffset), st.size);
      const end = Math.min(offset + maxBytes, st.size);
      const sliceBuf = await Bun.file(abs).slice(offset, end).arrayBuffer();
      const text = new TextDecoder("utf-8", { fatal: false }).decode(sliceBuf);
      const truncated = end < st.size;
      return {
        path: relativePath,
        ok: true,
        size: st.size,
        byteOffset: offset,
        bytesRead: Math.max(0, end - offset),
        truncated,
        ...(truncated ? { nextCursor: `B:${end}` } : {}),
        content: text,
      };
    }

    const hasLineWindow =
      opts.startLine !== undefined ||
      opts.endLine !== undefined ||
      opts.head !== undefined ||
      opts.tail !== undefined ||
      cur?.kind === "line";

    if (!hasLineWindow && st.size > maxBytes) {
      return {
        path: relativePath,
        ok: false,
        error: `File too large (${st.size} bytes > max ${maxBytes}). Use startLine/endLine, head/tail, or byteOffset.`,
        size: st.size,
      };
    }

    // Even for line slicing, cap hard read at 8x maxFileReadBytes (min 4 MB) to prevent OOM.
    const hardCap = Math.max(maxBytesLimit * 8, 4_194_304);
    if (st.size > hardCap) {
      return {
        path: relativePath,
        ok: false,
        error: `File too large for line mode (${st.size} bytes). Use byteOffset/maxBytes.`,
        size: st.size,
      };
    }

    const raw = await readTextPreserveBom(abs);
    const { hasBom, eol, content: normalized } = detectBomAndEol(raw);
    const allLines = normalized.split("\n");
    const totalLines = allLines.length;
    const sha256 = sha256Hex(raw);

    let sLine = 1;
    let eLine = totalLines;
    if (opts.head !== undefined) {
      sLine = 1;
      eLine = Math.min(totalLines, opts.head);
    } else if (opts.tail !== undefined) {
      sLine = Math.max(1, totalLines - opts.tail + 1);
      eLine = totalLines;
    } else {
      sLine = cur?.kind === "line" ? Math.max(1, cur.offset) : (opts.startLine ?? 1);
      eLine = opts.endLine !== undefined ? Math.min(totalLines, opts.endLine) : totalLines;
    }

    if (eLine < sLine) {
      return {
        path: relativePath,
        ok: false,
        error: `Invalid line range: endLine (${eLine}) must be >= startLine (${sLine})`,
        totalLines,
      };
    }

    if (sLine > totalLines && totalLines > 0) {
      return {
        path: relativePath,
        ok: true,
        size: st.size,
        totalLines,
        sha256,
        hasBom,
        eol,
        startLine: sLine,
        endLine: totalLines,
        truncated: false,
        content: "",
      };
    }

    const outLines: string[] = [];
    let bytes = 0;
    let lastIncluded = sLine - 1;
    let truncated = eLine < totalLines;

    for (let ln = sLine; ln <= eLine; ln++) {
      const lineText = allLines[ln - 1] ?? "";
      const formatted = opts.includeLineIds ? `${formatLineId(ln, lineText)}|${lineText}` : lineText;
      const lineBytes = Buffer.byteLength(formatted, "utf8") + (outLines.length > 0 ? 1 : 0);
      if (outLines.length > 0 && bytes + lineBytes > maxBytes) {
        truncated = true;
        break;
      }
      outLines.push(formatted);
      bytes += lineBytes;
      lastIncluded = ln;
    }

    const nextCursor = truncated && lastIncluded < totalLines ? `L:${lastIncluded + 1}` : undefined;

    return {
      path: relativePath,
      ok: true,
      size: st.size,
      totalLines,
      sha256,
      hasBom,
      eol,
      startLine: sLine,
      endLine: Math.max(sLine, lastIncluded),
      truncated,
      ...(nextCursor ? { nextCursor } : {}),
      content: outLines.join("\n"),
    };
  } catch (err) {
    return { path: relativePath, ok: false, error: asErrorMessage(err, relativePath) };
  }
}

async function listDir(
  ctx: RepoContext,
  relativePath: string,
  globPattern: string | undefined,
  maxEntries: number,
  includeIgnored: boolean,
): Promise<ToolResult> {
  const abs = await resolveRepoPath(ctx.root, relativePath);
  const st = await stat(abs);
  if (!st.isDirectory()) {
    return textResult(`Not a directory: ${relativePath}`, true);
  }

  const entries: Array<Record<string, unknown>> = [];
  if (globPattern) {
    const g = new Bun.Glob(globPattern);
    for await (const match of g.scan({ cwd: abs, dot: false, onlyFiles: false })) {
      if (!includeIgnored && isIgnoredRelPath(match)) continue;
      const childAbs = path.join(abs, match);
      let safeAbs: string;
      try {
        safeAbs = await resolveRepoPath(ctx.root, path.relative(ctx.root, childAbs));
      } catch {
        continue;
      }
      const relClean = toRepoRelative(ctx.root, safeAbs).replaceAll("\\", "/");
      if (!includeIgnored && isIgnoredRelPath(relClean)) continue;
      try {
        const childSt = await stat(safeAbs);
        entries.push({
          path: relClean,
          type: childSt.isDirectory() ? "directory" : childSt.isFile() ? "file" : "other",
          size: childSt.size,
        });
      } catch {
        // skip disappearing entries
      }
      if (entries.length >= maxEntries) break;
    }
  } else {
    const dirents = await readdir(abs, { withFileTypes: true });
    for (const d of dirents) {
      if (entries.length >= maxEntries) break;
      if (!includeIgnored && DEFAULT_IGNORED_SEGMENTS.has(d.name)) continue;
      const childAbs = path.join(abs, d.name);
      let safeAbs: string;
      try {
        safeAbs = await resolveRepoPath(ctx.root, path.relative(ctx.root, childAbs));
      } catch {
        continue;
      }
      try {
        const childSt = await stat(safeAbs);
        entries.push({
          name: d.name,
          path: toRepoRelative(ctx.root, safeAbs).replaceAll("\\", "/"),
          type: d.isDirectory() ? "directory" : d.isFile() ? "file" : "other",
          size: childSt.size,
        });
      } catch {
        entries.push({
          name: d.name,
          path: toRepoRelative(ctx.root, safeAbs).replaceAll("\\", "/"),
          type: d.isDirectory() ? "directory" : d.isFile() ? "file" : "other",
        });
      }
    }
  }

  return textResult(JSON.stringify({ root: ctx.repoId, path: relativePath, count: entries.length, entries }, null, 2));
}

async function statPath(ctx: RepoContext, relativePath: string): Promise<ToolResult> {
  const abs = await resolveRepoPath(ctx.root, relativePath);
  const st = await stat(abs);
  return textResult(
    JSON.stringify(
      {
        path: toRepoRelative(ctx.root, abs).replaceAll("\\", "/"),
        type: st.isDirectory() ? "directory" : st.isFile() ? "file" : "other",
        size: st.size,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
      },
      null,
      2,
    ),
  );
}

const ZIP_MAX_ENTRIES = 5000;
const ZIP_MAX_UNCOMPRESSED_BYTES = 512 * 1024 * 1024; // 512 MiB cap
const ZIP_MAX_LIST_BYTES = 2 * 1024 * 1024;

function isSameOrInside(parent: string, child: string): boolean {
  const norm = (p: string) => {
    const r = path.resolve(p);
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  const p = norm(parent);
  const c = norm(child);
  if (p === c) return true;
  const sep = path.sep;
  return c.startsWith(p.endsWith(sep) ? p : p + sep);
}

function isLikelyBinaryBytes(bytes: Uint8Array): boolean {
  const len = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < len; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

async function runBoundedProc(
  cmd: string[],
  opts: { env?: Record<string, string | undefined>; timeoutMs: number; maxStdoutBytes: number; maxStderrBytes: number },
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean; stdoutOverflow: boolean }> {
  const proc = Bun.spawn(cmd, {
    ...(opts.env ? { env: opts.env } : {}),
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void killPidTree(proc.pid);
  }, opts.timeoutMs);

  const readCapped = async (stream: ReadableStream<Uint8Array> | null, cap: number): Promise<{ text: string; overflow: boolean }> => {
    if (!stream) return { text: "", overflow: false };
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let used = 0;
    let overflow = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        if (used < cap) {
          const remain = cap - used;
          const slice = value.byteLength > remain ? value.subarray(0, remain) : value;
          chunks.push(slice);
          used += slice.byteLength;
          if (value.byteLength > remain) overflow = true;
        } else {
          overflow = true;
        }
      }
    } catch {
      // stream aborted/cancelled
    }
    return {
      text: new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks)),
      overflow,
    };
  };

  try {
    const [out, err, exitCode] = await Promise.all([
      readCapped(proc.stdout, opts.maxStdoutBytes),
      readCapped(proc.stderr, opts.maxStderrBytes),
      proc.exited.catch(() => -1),
    ]);
    return { exitCode, stdout: out.text, stderr: err.text, timedOut, stdoutOverflow: out.overflow };
  } finally {
    clearTimeout(timer);
  }
}

async function runVerifyCommand(
  cmd: string[],
  cwd: string,
  repoId: string,
  timeoutMs: number,
  maxBytes: number,
): Promise<{ ok: boolean; exitCode: number | null; timedOut: boolean; output: string }> {
  const proc = Bun.spawn(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  trackActivePid(proc.pid, repoId);
  let timedOut = false;
  let totalBytes = 0;
  const timer = setTimeout(() => {
    timedOut = true;
    void killPidTree(proc.pid);
  }, timeoutMs);

  const readCapped = async (stream: ReadableStream<Uint8Array> | null): Promise<string> => {
    if (!stream) return "";
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const remain = Math.max(0, maxBytes - totalBytes);
        if (remain <= 0) {
          await reader.cancel().catch(() => {});
          break;
        }
        const slice = value.byteLength > remain ? value.subarray(0, remain) : value;
        chunks.push(slice);
        totalBytes += slice.byteLength;
      }
    } catch {
      // stream aborted/cancelled
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
  };

  try {
    const [out, err, exitCode] = await Promise.all([
      readCapped(proc.stdout),
      readCapped(proc.stderr),
      proc.exited,
    ]);
    const combined = redactString([out, err].filter(Boolean).join("\n").trim());
    return {
      ok: !timedOut && exitCode === 0,
      exitCode,
      timedOut,
      output: combined,
    };
  } finally {
    clearTimeout(timer);
    untrackActivePid(proc.pid);
  }
}

export function registerFsTools(server: McpServer, ctx: RepoContext, limits: AppLimits, exec: ToolExecContext): void {
  server.registerTool(
    "fs_read_batch",
    {
      description:
        "Read one or more text files from the repo with optional line/byte ranges, head/tail, cursor pagination, SHA-256 hash, and deterministic N:hh line IDs for exact edits. Read-only.",
      inputSchema: readBatchInputSchema,
    },
    async ({ paths, startLine, endLine, head, tail, byteOffset, maxBytes, cursor, includeLineIds }) => {
      const started = Date.now();
      const summary = `read ${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ` (+${paths.length - 3})` : ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "fs_read_batch", summary });
      try {
        const results = await Promise.all(
          paths.map((p) =>
            readOneFile(ctx.root, p, limits.maxFileReadBytes, {
              startLine,
              endLine,
              head,
              tail,
              byteOffset,
              maxBytes,
              cursor,
              includeLineIds,
            }),
          ),
        );
        const anyOk = results.some((r) => r.ok === true);
        const allOk = results.every((r) => r.ok === true);
        await auditTool(exec, ctx, "fs_read_batch", started, allOk, summary, allOk ? undefined : "one or more reads failed");
        return textResult(JSON.stringify({ results }, null, 2), !anyOk);
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "fs_read_batch", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  server.registerTool(
    "fs_manage",
    {
      description:
        "Read-only filesystem operations for the repo: list directory entries or stat a path. Paths are relative to the repo root.",
      inputSchema: manageInputSchema,
    },
    async ({ action, path: targetPath, glob, maxEntries, includeIgnored }) => {
      const started = Date.now();
      const summary = `${action} ${targetPath}${glob ? ` (${glob})` : ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "fs_manage", summary });
      try {
        const cap = maxEntries ?? 500;
        const result = action === "list"
          ? await listDir(ctx, targetPath, glob, cap, includeIgnored)
          : await statPath(ctx, targetPath);
        await auditTool(exec, ctx, "fs_manage", started, !result.isError, summary);
        return result;
      } catch (err) {
        const msg = asErrorMessage(err, targetPath);
        await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}

export function registerFsWriteTools(server: McpServer, ctx: RepoContext, limits: AppLimits, exec: ToolExecContext): void {
  server.registerTool(
    "fs_write_batch",
    {
      description:
        "Batch create, overwrite, or append text files with optional expectedExists, expectedSha256 concurrency guard, and operationId idempotency. Mutating; unavailable on read-only routes.",
      inputSchema: writeBatchInputSchema,
    },
    async ({ operationId, files }) => {
      const started = Date.now();
      const summary = `write ${files.slice(0, 3).map((f) => f.path).join(", ")}${files.length > 3 ? ` (+${files.length - 3})` : ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "fs_write_batch", summary });
      try {
        if (operationId) {
          const cached = getCachedOp(`${ctx.repoId}:${operationId}`);
          if (cached) {
            await auditTool(exec, ctx, "fs_write_batch", started, true, `${summary} (idempotent hit)`);
            return textResult(JSON.stringify({ replayed: true, operationId, results: cached }, null, 2));
          }
        }

        const results: Array<Record<string, unknown>> = [];
        for (const file of files) {
          try {
            const abs = await resolveRepoPath(ctx.root, file.path);
            const relClean = toRepoRelative(ctx.root, abs).replaceAll("\\", "/");
            const existingFile = Bun.file(abs);
            const existed = await existingFile.exists();

            if (file.expectedExists !== undefined && file.expectedExists !== existed) {
              results.push({
                path: relClean,
                ok: false,
                error: `Existence check failed (expectedExists=${file.expectedExists}, actual=${existed})`,
              });
              continue;
            }
            if (file.mode === "create" && existed) {
              results.push({ path: relClean, ok: false, error: "File already exists (mode=create)" });
              continue;
            }

            let originalContent = "";
            let originalLoaded = !existed;
            if (existed) {
              try {
                if (existingFile.size <= limits.maxFileReadBytes) {
                  originalContent = await readTextPreserveBom(abs);
                  originalLoaded = true;
                } else if (file.expectedSha256 || file.mode === "append") {
                  results.push({ path: relClean, ok: false, error: `Existing file too large (${existingFile.size} bytes)` });
                  continue;
                }
              } catch {
                if (file.expectedSha256 || file.mode === "append") {
                  results.push({ path: relClean, ok: false, error: "Failed to read existing file" });
                  continue;
                }
              }
            }

            if (file.expectedSha256) {
              if (!existed) {
                results.push({ path: relClean, ok: false, error: "expectedSha256 provided but file does not exist" });
                continue;
              }
              const actualHash = sha256Hex(originalContent);
              if (actualHash.toLowerCase() !== file.expectedSha256.trim().toLowerCase()) {
                results.push({
                  path: relClean,
                  ok: false,
                  error: `SHA-256 mismatch (expected ${file.expectedSha256.slice(0, 12)}, got ${actualHash.slice(0, 12)})`,
                });
                continue;
              }
            }

            const nextContent = file.mode === "append" ? originalContent + file.content : file.content;
            const size = Buffer.byteLength(nextContent, "utf8");
            if (size > limits.maxFileWriteBytes) {
              results.push({ path: relClean, ok: false, error: `Content too large (${size} bytes > max ${limits.maxFileWriteBytes})` });
              continue;
            }

            // Never save a snapshot with empty originalContent when an oversized existing file couldn't be loaded.
            const snap = exec.snapshots && originalLoaded
              ? await exec.snapshots.save({ repoId: ctx.repoId, relPath: relClean, existed, originalContent })
              : undefined;
            await Bun.write(abs, nextContent);
            if (exec.events && originalLoaded) {
              let diff = "";
              try {
                diff = Bun.diff.createPatch(originalContent, nextContent);
              } catch {
                diff = "";
              }
              if (diff) {
                exec.events.recordDiff({
                  requestId: exec.requestId,
                  repoId: ctx.repoId,
                  path: relClean,
                  action: "write",
                  diff,
                  ...(snap ? { snapshotId: snap.id } : {}),
                  bytes: size,
                });
              }
            }
            results.push({
              path: relClean,
              ok: true,
              mode: file.mode,
              bytes: size,
              sha256: sha256Hex(nextContent),
              ...(!originalLoaded ? { warning: "Existing file exceeded maxFileReadBytes; snapshot and diff skipped." } : {}),
            });
          } catch (err) {
            results.push({ path: file.path, ok: false, error: asErrorMessage(err, file.path) });
          }
        }

        const ok = results.every((r) => r.ok === true);
        if (operationId && ok) {
          setCachedOp(`${ctx.repoId}:${operationId}`, results);
        }
        await auditTool(exec, ctx, "fs_write_batch", started, ok, summary, ok ? undefined : "one or more writes failed");
        return textResult(JSON.stringify({ ...(operationId ? { operationId } : {}), results }, null, 2), !ok);
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "fs_write_batch", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  server.registerTool(
    "fs_edit_file",
    {
      description:
        "Edit a file atomically using exact N:hh line-ID ranges or unique text replacement (single edit or multi-edit `edits[]`). Supports expectedSha256, dryRun, BOM/CRLF preservation, and optional verify + rollbackOnFail (verify requires allowShell). Mutating.",
      inputSchema: editFileInputSchema,
    },
    async ({ path: relPath, target, replacement, replaceAll, edits, expectedSha256, dryRun, verify, rollbackOnFail }) => {
      const started = Date.now();
      const summary = `edit ${relPath}${dryRun ? " (dryRun)" : ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "fs_edit_file", summary });
      try {
        if (verify && (!ctx.allowShell || ctx.readOnly || ctx.pausedWrites)) {
          const msg = "verify command requires allowShell and active write permissions";
          await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
          return textResult(msg, true);
        }

        if (verify && !verify.cmd && !verify.command) {
          const msg = "verify requires either `cmd` (arg array) or `command` (shell string)";
          await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
          return textResult(msg, true);
        }

        const ops = edits ?? (target !== undefined && replacement !== undefined
          ? [{ target, replacement, replaceAll }]
          : null);
        if (!ops || ops.length === 0) {
          const msg = "Provide either `edits[]` or both `target` and `replacement`";
          await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
          return textResult(msg, true);
        }

        const abs = await resolveRepoPath(ctx.root, relPath);
        const st = await stat(abs);
        if (!st.isFile()) {
          await auditTool(exec, ctx, "fs_edit_file", started, false, summary, "Not a file");
          return textResult("Not a file", true);
        }
        if (st.size > limits.maxFileReadBytes) {
          const msg = `File too large (${st.size} bytes > max ${limits.maxFileReadBytes})`;
          await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
          return textResult(msg, true);
        }

        const originalRaw = await readTextPreserveBom(abs);
        if (expectedSha256) {
          const actualHash = sha256Hex(originalRaw);
          if (actualHash.toLowerCase() !== expectedSha256.trim().toLowerCase()) {
            const msg = `SHA-256 mismatch (expected ${expectedSha256.slice(0, 12)}, got ${actualHash.slice(0, 12)})`;
            await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
            return textResult(msg, true);
          }
        }

        const { hasBom, eol, content: originalLf } = detectBomAndEol(originalRaw);

        const lineOps = ops.filter((o) => o.startLineId !== undefined);
        const textOps = ops.filter((o) => o.startLineId === undefined);
        if (lineOps.length > 0 && textOps.length > 0) {
          const msg = "Do not mix N:hh line-ID edits and text-match edits in the same call";
          await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
          return textResult(msg, true);
        }

        let nextLf = originalLf;
        let totalReplacements = 0;
        let lastMatchCount = 0;
        const warnings: string[] = [];

        if (lineOps.length > 0) {
          const lines = originalLf.split("\n");
          const resolved: Array<{ start: number; end: number; replacement: string }> = [];
          for (const op of lineOps) {
            const start = parseLineId(op.startLineId!);
            const end = parseLineId(op.endLineId ?? op.startLineId!);
            if (!start || !end) {
              const msg = `Invalid line ID format (expected N:hh): ${op.startLineId}`;
              await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
              return textResult(msg, true);
            }
            if (start.line > lines.length || end.line > lines.length || end.line < start.line) {
              const msg = `Line range out of bounds: ${start.line}-${end.line} (file has ${lines.length} lines)`;
              await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
              return textResult(msg, true);
            }
            const actualStartHash = lineHash2(lines[start.line - 1] ?? "");
            if (actualStartHash !== start.hash) {
              const msg = `Stale line ID ${op.startLineId} (current is ${start.line}:${actualStartHash}). Re-read file first.`;
              await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
              return textResult(msg, true);
            }
            const actualEndHash = lineHash2(lines[end.line - 1] ?? "");
            if (actualEndHash !== end.hash) {
              const msg = `Stale line ID ${op.endLineId ?? op.startLineId} (current is ${end.line}:${actualEndHash}). Re-read file first.`;
              await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
              return textResult(msg, true);
            }
            resolved.push({ start: start.line, end: end.line, replacement: op.replacement.replaceAll("\r\n", "\n") });
          }

          resolved.sort((a, b) => a.start - b.start);
          for (let i = 1; i < resolved.length; i++) {
            if (resolved[i]!.start <= resolved[i - 1]!.end) {
              const msg = `Overlapping line-ID edits: ${resolved[i - 1]!.start}-${resolved[i - 1]!.end} and ${resolved[i]!.start}-${resolved[i]!.end}`;
              await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
              return textResult(msg, true);
            }
          }

          for (let i = resolved.length - 1; i >= 0; i--) {
            const r = resolved[i]!;
            const repLines = r.replacement.split("\n");
            lines.splice(r.start - 1, r.end - r.start + 1, ...repLines);
            totalReplacements++;
          }
          nextLf = lines.join("\n");
          lastMatchCount = totalReplacements;
        } else {
          for (const op of textOps) {
            if (!op.target) {
              const msg = "Each text edit requires a non-empty `target`";
              await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
              return textResult(msg, true);
            }
            const normTarget = op.target.replaceAll("\r\n", "\n");
            const normRep = op.replacement.replaceAll("\r\n", "\n");
            const matchCount = nextLf.split(normTarget).length - 1;
            if (matchCount === 0) {
              await auditTool(exec, ctx, "fs_edit_file", started, false, summary, "Target not found");
              return textResult("Target not found", true);
            }
            lastMatchCount = matchCount;
            if (op.replaceAll) {
              nextLf = nextLf.replaceAll(normTarget, () => normRep);
              totalReplacements += matchCount;
            } else {
              nextLf = nextLf.replace(normTarget, () => normRep);
              totalReplacements += 1;
              if (matchCount > 1) {
                warnings.push(`Target matched ${matchCount} times; only first replaced.`);
              }
            }
          }
        }

        const nextRaw = restoreBomAndEol(nextLf, hasBom, eol);
        const nextBytes = Buffer.byteLength(nextRaw, "utf8");
        if (nextBytes > limits.maxFileWriteBytes) {
          const msg = `Edited content too large (${nextBytes} bytes > max ${limits.maxFileWriteBytes})`;
          await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
          return textResult(msg, true);
        }

        let diff = "";
        try {
          diff = Bun.diff.createPatch(originalLf, nextLf);
        } catch {
          diff = "";
        }
        const relClean = toRepoRelative(ctx.root, abs).replaceAll("\\", "/");

        if (dryRun) {
          await auditTool(exec, ctx, "fs_edit_file", started, true, summary);
          return textResult(
            JSON.stringify(
              {
                ok: true,
                dryRun: true,
                path: relClean,
                bytes: nextBytes,
                hasBom,
                eol,
                matchCount: lastMatchCount,
                replacements: totalReplacements,
                sha256: sha256Hex(nextRaw),
                ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
                ...(diff ? { diff } : {}),
              },
              null,
              2,
            ),
          );
        }

        const snap = exec.snapshots
          ? await exec.snapshots.save({ repoId: ctx.repoId, relPath: relClean, existed: true, originalContent: originalRaw })
          : undefined;
        await Bun.write(abs, nextRaw);

        let verifyResult: { ok: boolean; exitCode: number | null; timedOut: boolean; output: string } | undefined;
        let rolledBack = false;
        if (verify) {
          const tMs = Math.min(verify.timeoutMs ?? limits.cmdTimeoutMs, limits.cmdTimeoutMs);
          try {
            let verifyArgv: string[];
            if (verify.cmd) {
              verifyArgv = verify.cmd;
            } else {
              const shell = detectShell();
              if (!shell) throw new Error("No supported shell (pwsh/powershell/cmd/sh) found in PATH");
              verifyArgv = buildShellArgv(shell, verify.command!);
            }
            verifyResult = await runVerifyCommand(verifyArgv, path.resolve(ctx.root), ctx.repoId, tMs, limits.maxCmdOutputBytes);
          } catch (err) {
            const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
            const baseMsg = asErrorMessage(err, verify.cmd?.[0] ?? "verify");
            const hint =
              code === "ENOENT" && verify.cmd
                ? " (binary not found in PATH — pass `verify.command` instead if using shell syntax)"
                : "";
            verifyResult = {
              ok: false,
              exitCode: null,
              timedOut: false,
              output: `${baseMsg}${hint}`,
            };
          }
          if (!verifyResult.ok && rollbackOnFail) {
            await Bun.write(abs, originalRaw);
            rolledBack = true;
          }
        }

        if (diff && !rolledBack) {
          exec.events?.recordDiff({
            requestId: exec.requestId,
            repoId: ctx.repoId,
            path: relClean,
            action: "edit",
            diff,
            ...(snap ? { snapshotId: snap.id } : {}),
            bytes: nextBytes,
          });
        }

        const ok = verifyResult ? verifyResult.ok : true;
        await auditTool(exec, ctx, "fs_edit_file", started, ok, summary, ok ? undefined : (rolledBack ? "verify failed (rolled back)" : "verify failed"));
        return textResult(
          JSON.stringify(
            {
              ok,
              path: relClean,
              bytes: rolledBack ? Buffer.byteLength(originalRaw, "utf8") : nextBytes,
              hasBom,
              eol,
              matchCount: lastMatchCount,
              replacements: totalReplacements,
              sha256: sha256Hex(rolledBack ? originalRaw : nextRaw),
              ...(snap ? { snapshotId: snap.id } : {}),
              ...(rolledBack ? { rolledBack: true } : {}),
              ...(verifyResult ? { verify: verifyResult } : {}),
              ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
              ...(diff ? { diff } : {}),
            },
            null,
            2,
          ),
          !ok,
        );
      } catch (err) {
        const msg = asErrorMessage(err, relPath);
        await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  server.registerTool(
    "fs_manage_write",
    {
      description:
        "Mutating filesystem operations: mkdir, copy, rename/move, delete (Windows Recycle Bin by default; permanent:true to skip), zip_create (use archivePath + sources/path), and zip_extract (use archivePath/path + destination/newPath; zip-slip & ADS safe). Unavailable on /ro.",
      inputSchema: manageWriteInputSchema,
    },
    async ({ action, path: rawTargetPath, newPath: rawNewPath, destination, archivePath, paths: rawMultiPaths, sources, recursive, permanent }) => {
      const started = Date.now();
      const targetPath = action === "zip_extract" ? (archivePath ?? rawTargetPath) : rawTargetPath;
      const newPath = action === "zip_create" ? (archivePath ?? rawNewPath) : (destination ?? rawNewPath);
      const multiPaths = sources ?? rawMultiPaths;
      const primarySource = targetPath ?? multiPaths?.[0];
      const summary = `${action} ${primarySource ?? ""}${newPath ? ` -> ${newPath}` : ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "fs_manage_write", summary });
      try {
        if (!primarySource) {
          const msg = action === "zip_create"
            ? "Provide `sources[]` (or `path`) and `archivePath` (or `newPath`) ending in .zip"
            : action === "zip_extract"
              ? "Provide `archivePath` (or `path`) and `destination` (or `newPath`)"
              : "`path` is required";
          await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
          return textResult(msg, true);
        }
        const abs = await resolveRepoPath(ctx.root, primarySource);
        const relClean = toRepoRelative(ctx.root, abs).replaceAll("\\", "/");
        if (relClean === "." && (action === "rename" || action === "delete" || action === "copy")) {
          const msg = `Cannot ${action} repo root`;
          await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
          return textResult(msg, true);
        }

        if (action === "mkdir") {
          await mkdir(abs, { recursive: true });
          await auditTool(exec, ctx, "fs_manage_write", started, true, summary);
          return textResult(JSON.stringify({ ok: true, action, path: relClean }, null, 2));
        }

        if (action === "copy") {
          if (!newPath) {
            const msg = "newPath is required for copy";
            await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
            return textResult(msg, true);
          }
          const destAbs = await resolveRepoPath(ctx.root, newPath);
          const destRel = toRepoRelative(ctx.root, destAbs).replaceAll("\\", "/");
          if (destRel === ".") {
            const msg = "Cannot copy onto repo root";
            await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
            return textResult(msg, true);
          }
          const srcSt = await stat(abs);
          if (srcSt.isDirectory() && !recursive) {
            const msg = "Set recursive:true to copy a directory";
            await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
            return textResult(msg, true);
          }
          if (srcSt.isDirectory() && isSameOrInside(abs, destAbs)) {
            const msg = "Cannot copy a directory into itself or a subdirectory of itself";
            await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
            return textResult(msg, true);
          }
          await mkdir(path.dirname(destAbs), { recursive: true });
          await cp(abs, destAbs, { recursive: srcSt.isDirectory() });
          await auditTool(exec, ctx, "fs_manage_write", started, true, summary);
          return textResult(JSON.stringify({ ok: true, action, from: relClean, to: destRel }, null, 2));
        }

        if (action === "rename") {
          if (!newPath) {
            const msg = "newPath is required for rename";
            await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
            return textResult(msg, true);
          }
          const destAbs = await resolveRepoPath(ctx.root, newPath);
          const destRel = toRepoRelative(ctx.root, destAbs).replaceAll("\\", "/");
          if (destRel === ".") {
            const msg = "Cannot rename onto repo root";
            await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
            return textResult(msg, true);
          }
          await mkdir(path.dirname(destAbs), { recursive: true });
          await rename(abs, destAbs);
          await auditTool(exec, ctx, "fs_manage_write", started, true, summary);
          return textResult(JSON.stringify({ ok: true, action, from: relClean, to: destRel }, null, 2));
        }

        if (action === "zip_create") {
          if (!newPath) {
            const msg = "newPath (output .zip path) is required for zip_create";
            await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
            return textResult(msg, true);
          }
          const tarBin = Bun.which("tar");
          if (!tarBin) {
            const msg = "tar binary not found in PATH";
            await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
            return textResult(msg, true);
          }
          const outAbs = await resolveRepoPath(ctx.root, newPath);
          const outRel = toRepoRelative(ctx.root, outAbs).replaceAll("\\", "/");
          if (!outRel.toLowerCase().endsWith(".zip")) {
            const msg = "newPath must end with .zip for zip_create";
            await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
            return textResult(msg, true);
          }
          const inputs = multiPaths ?? [primarySource];
          const safeInputs: string[] = [];
          for (const p of inputs) {
            const inAbs = await resolveRepoPath(ctx.root, p);
            if (isSameOrInside(inAbs, outAbs)) {
              const msg = `Output archive cannot be inside source path: ${p}`;
              await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
              return textResult(msg, true);
            }
            safeInputs.push(toRepoRelative(ctx.root, inAbs).replaceAll("\\", "/"));
          }
          await mkdir(path.dirname(outAbs), { recursive: true });
          const zRes = await runBoundedProc([tarBin, "-a", "-cf", outAbs, "-C", path.resolve(ctx.root), ...safeInputs], {
            timeoutMs: limits.cmdTimeoutMs,
            maxStdoutBytes: 16_384,
            maxStderrBytes: 16_384,
          });
          if (zRes.timedOut || zRes.exitCode !== 0) {
            const msg = zRes.timedOut ? "tar timed out" : (zRes.stderr.trim() || `tar exited ${zRes.exitCode}`);
            await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
            return textResult(msg, true);
          }
          const zSt = await stat(outAbs);
          await auditTool(exec, ctx, "fs_manage_write", started, true, summary);
          return textResult(JSON.stringify({ ok: true, action, archive: outRel, bytes: zSt.size, sources: safeInputs }, null, 2));
        }

        if (action === "zip_extract") {
          if (!newPath) {
            const msg = "newPath (destination directory) is required for zip_extract";
            await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
            return textResult(msg, true);
          }
          const tarBin = Bun.which("tar");
          if (!tarBin) {
            const msg = "tar binary not found in PATH";
            await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
            return textResult(msg, true);
          }
          const zFileSt = await stat(abs);
          const destAbs = await resolveRepoPath(ctx.root, newPath);
          const destRel = toRepoRelative(ctx.root, destAbs).replaceAll("\\", "/");
          // Inspect archive entries first to block zip-slip, ADS, drive letters, symlinks/hardlinks, and zip bombs.
          const listRes = await runBoundedProc([tarBin, "-tvf", abs], {
            timeoutMs: limits.cmdTimeoutMs,
            maxStdoutBytes: ZIP_MAX_LIST_BYTES,
            maxStderrBytes: 16_384,
          });
          if (listRes.timedOut || listRes.stdoutOverflow || listRes.exitCode !== 0) {
            const msg = listRes.timedOut
              ? "tar -tvf timed out"
              : listRes.stdoutOverflow
                ? "Archive listing exceeded safety cap"
                : (listRes.stderr.trim() || `tar -tvf exited ${listRes.exitCode}`);
            await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
            return textResult(msg, true);
          }
          const lines = listRes.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
          if (lines.length > ZIP_MAX_ENTRIES) {
            const msg = `Archive has too many entries (${lines.length} > ${ZIP_MAX_ENTRIES})`;
            await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
            return textResult(msg, true);
          }
          const entryNames: string[] = [];
          let totalUncompressed = 0;
          for (const line of lines) {
            const modeChar = line[0];
            if (modeChar === "l" || modeChar === "h") {
              const msg = `Archive contains disallowed link entry: ${line.slice(0, 120)}`;
              await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
              return textResult(msg, true);
            }
            const parts = line.trim().split(/\s+/);
            const sizeField = Number.parseInt(parts[4] ?? "0", 10);
            if (Number.isFinite(sizeField) && sizeField > 0) {
              totalUncompressed += sizeField;
              if (totalUncompressed > ZIP_MAX_UNCOMPRESSED_BYTES) {
                const msg = `Archive uncompressed size exceeds cap (${totalUncompressed} > ${ZIP_MAX_UNCOMPRESSED_BYTES})`;
                await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
                return textResult(msg, true);
              }
            }
            const name = parts.length >= 9 ? parts.slice(8).join(" ") : parts[parts.length - 1] ?? "";
            const norm = name.replaceAll("\\", "/");
            if (
              !norm ||
              norm.startsWith("/") ||
              norm.includes(":") ||
              norm.split("/").includes("..")
            ) {
              const msg = `Unsafe archive entry rejected (zip-slip/ADS guard): ${name}`;
              await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
              return textResult(msg, true);
            }
            entryNames.push(norm);
          }
          if (zFileSt.size > 0 && totalUncompressed > 10 * 1024 * 1024 && totalUncompressed / zFileSt.size > 100) {
            const msg = "Archive compression ratio exceeds 100:1 safety cap (possible zip bomb)";
            await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
            return textResult(msg, true);
          }
          await mkdir(destAbs, { recursive: true });
          const exRes = await runBoundedProc([tarBin, "-xf", abs, "-C", destAbs], {
            timeoutMs: limits.cmdTimeoutMs,
            maxStdoutBytes: 16_384,
            maxStderrBytes: 16_384,
          });
          if (exRes.timedOut || exRes.exitCode !== 0) {
            const msg = exRes.timedOut ? "tar -xf timed out" : (exRes.stderr.trim() || `tar -xf exited ${exRes.exitCode}`);
            await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
            return textResult(msg, true);
          }
          await auditTool(exec, ctx, "fs_manage_write", started, true, summary);
          return textResult(JSON.stringify({ ok: true, action, archive: relClean, destination: destRel, entries: entryNames.length }, null, 2));
        }

        // delete (Windows Recycle Bin by default unless permanent:true)
        const st = await stat(abs);
        let snapId: string | undefined;
        if (st.isFile() && st.size <= limits.maxFileReadBytes && exec.snapshots) {
          try {
            const rawBytes = new Uint8Array(await Bun.file(abs).arrayBuffer());
            if (!isLikelyBinaryBytes(rawBytes)) {
              const original = new TextDecoder("utf-8", { ignoreBOM: true }).decode(rawBytes);
              const snap = await exec.snapshots.save({ repoId: ctx.repoId, relPath: relClean, existed: true, originalContent: original });
              snapId = snap?.id;
              if (original) {
                let diff = "";
                try {
                  diff = Bun.diff.createPatch(original, "");
                } catch {
                  diff = "";
                }
                if (diff) {
                  exec.events?.recordDiff({
                    requestId: exec.requestId,
                    repoId: ctx.repoId,
                    path: relClean,
                    action: "edit",
                    diff,
                    ...(snapId ? { snapshotId: snapId } : {}),
                    bytes: 0,
                  });
                }
              }
            }
          } catch {
            // Skip snapshot if file cannot be read cleanly.
          }
        }

        let recycled = false;
        if (!permanent && process.platform === "win32") {
          const ps = Bun.which("powershell") ?? Bun.which("pwsh");
          if (ps) {
            const method = st.isDirectory() ? "DeleteDirectory" : "DeleteFile";
            const script = [
              "Add-Type -AssemblyName Microsoft.VisualBasic",
              `[Microsoft.VisualBasic.FileIO.FileSystem]::${method}($env:GMCP_RECYCLE_PATH, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin, [Microsoft.VisualBasic.FileIO.UICancelOption]::ThrowException)`,
            ].join("; ");
            const psRes = await runBoundedProc([ps, "-NoProfile", "-NonInteractive", "-Command", script], {
              env: { ...process.env, GMCP_RECYCLE_PATH: abs },
              timeoutMs: limits.cmdTimeoutMs,
              maxStdoutBytes: 8192,
              maxStderrBytes: 16_384,
            });
            if (psRes.timedOut || psRes.exitCode !== 0) {
              const msg = psRes.timedOut
                ? "Recycle Bin delete timed out (pass permanent:true to permanently delete)"
                : `Recycle Bin delete failed (pass permanent:true to permanently delete): ${psRes.stderr.trim() || `exit ${psRes.exitCode}`}`;
              await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
              return textResult(msg, true);
            }
            recycled = true;
          }
        }
        if (!recycled) {
          await rm(abs, { recursive: st.isDirectory() ? recursive : false });
        }

        await auditTool(exec, ctx, "fs_manage_write", started, true, summary);
        return textResult(JSON.stringify({ ok: true, action, path: relClean, recycled, ...(snapId ? { snapshotId: snapId } : {}) }, null, 2));
      } catch (err) {
        const msg = asErrorMessage(err, rawTargetPath ?? archivePath ?? rawMultiPaths?.[0] ?? sources?.[0]);
        await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}
