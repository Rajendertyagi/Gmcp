import { cp, lstat, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { ToolRegistrar } from "./index.ts";
import type { AppLimits, RepoContext } from "../../types.ts";
import { resolveRepoPath, toRepoRelative } from "../../security/paths.ts";
import { checkBlockedCommand } from "../../security/command-guard.ts";
import { atomicWriteFile, withWindowsRetry } from "../../store/fs-durable.ts";
import { withFileLock, withPathLocks } from "../../store/file-lock.ts";
import { ensureBackupBeforeMutate } from "../../store/file-guard.ts";
import {
  FileOpError,
  applyEol,
  decodeTextBytes,
  detectDominantEol,
  encodeTextBytes,
  readRawFileState,
  runUnderMaintenanceLease,
  sha256HexBytes,
  sha256HexText,
  throwIfAborted,
  writeRepoTextFile,
} from "../../store/file-ops.ts";

export { withFileLock };
import type { ToolExecContext } from "./index.ts";
import { trackActivePid, untrackActivePid } from "./cmd.ts";
import { buildShellArgv, detectShell, runOneShotCommand } from "./proc.ts";
import {
  asErrorMessage,
  auditTool,
  formatLineId,
  lineHash2,
  textResult,
} from "./shared.ts";

// Bounded per-item idempotency cache + in-flight singleflight map for fs_write_batch operationId (per repo).
const OP_CACHE_MAX = 128;
const OP_CACHE_TTL_MS = 10 * 60 * 1000;

interface CachedWriteItem {
  fingerprint: string;
  result: Record<string, unknown>;
}

interface CachedWriteOp {
  ts: number;
  items: Map<string, CachedWriteItem>;
}

const opCache = new Map<string, CachedWriteOp>();
const inFlightOps = new Map<string, { fingerprint: string; promise: Promise<{ ok: boolean; replayedAll: boolean; results: Record<string, unknown>[] }> }>();

function getCachedOp(key: string, ttlMs = OP_CACHE_TTL_MS): CachedWriteOp | null {
  const entry = opCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > Math.max(1, ttlMs)) {
    opCache.delete(key);
    return null;
  }
  return entry;
}

function getOrCreateCachedOp(key: string, maxEntries = OP_CACHE_MAX, ttlMs = OP_CACHE_TTL_MS): CachedWriteOp {
  const existing = getCachedOp(key, ttlMs);
  if (existing) return existing;
  const cap = Math.max(1, maxEntries);
  while (opCache.size >= cap) {
    const oldest = opCache.keys().next().value;
    if (oldest === undefined) break;
    opCache.delete(oldest);
  }
  const created: CachedWriteOp = { ts: Date.now(), items: new Map() };
  opCache.set(key, created);
  return created;
}

function writeItemFingerprint(file: {
  mode: string;
  content: string;
  expectedExists?: boolean | undefined;
  expectedSha256?: string | undefined;
}): string {
  return sha256HexText(
    JSON.stringify({
      mode: file.mode,
      content: file.content,
      expectedExists: file.expectedExists ?? null,
      expectedSha256: file.expectedSha256?.trim().toLowerCase() ?? null,
    }),
  );
}

function splitLinesWithEol(rawText: string): Array<{ text: string; eol: string }> {
  const out: Array<{ text: string; eol: string }> = [];
  let start = 0;
  for (let i = 0; i < rawText.length; i++) {
    const ch = rawText[i];
    if (ch === "\r" && rawText[i + 1] === "\n") {
      out.push({ text: rawText.slice(start, i), eol: "\r\n" });
      i++;
      start = i + 1;
    } else if (ch === "\n") {
      out.push({ text: rawText.slice(start, i), eol: "\n" });
      start = i + 1;
    }
  }
  out.push({ text: rawText.slice(start), eol: "" });
  return out;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

function findNearMissHint(fileTextLf: string, target: string): string {
  const lines = fileTextLf.split("\n");
  if (lines.length === 0 || lines.length > 5000) return "";

  const firstNeedleRaw = target.replaceAll("\r\n", "\n").split("\n").find((l) => l.trim().length > 0);
  if (!firstNeedleRaw) return "";
  const needleTrim = firstNeedleRaw.trim();
  const needleNorm = needleTrim.replace(/\s+/g, " ").toLowerCase();
  const needleTokens = new Set(needleNorm.split(/[^a-z0-9_]+/).filter((t) => t.length >= 2));

  let bestIdx = -1;
  let bestScore = 0;

  for (let i = 0; i < lines.length; i++) {
    const lineRaw = lines[i] ?? "";
    const lineTrim = lineRaw.trim();
    if (!lineTrim) continue;
    const lineNorm = lineTrim.replace(/\s+/g, " ").toLowerCase();

    let score = 0;
    if (lineNorm === needleNorm) {
      score = 1000;
    } else if (lineNorm.includes(needleNorm) || needleNorm.includes(lineNorm)) {
      score = 500 + Math.min(lineNorm.length, needleNorm.length);
    } else if (needleTokens.size > 0) {
      const lineTokens = lineNorm.split(/[^a-z0-9_]+/).filter((t) => t.length >= 2);
      let hits = 0;
      for (const tok of lineTokens) {
        if (needleTokens.has(tok)) hits++;
      }
      if (hits > 0) {
        score = (hits / needleTokens.size) * 100;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  if (bestIdx < 0 || bestScore < 40) return "";
  const start = Math.max(0, bestIdx - 1);
  const end = Math.min(lines.length - 1, bestIdx + 1);
  const snippet: string[] = [];
  for (let i = start; i <= end; i++) {
    const ln = i + 1;
    const raw = lines[i] ?? "";
    const shown = raw.length > 160 ? `${raw.slice(0, 160)}...` : raw;
    snippet.push(`${formatLineId(ln, raw)}|${shown}`);
  }
  return `\nClosest match near line ${bestIdx + 1}:\n${snippet.join("\n")}\nRetry with exact target or startLineId/endLineId.`;
}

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

    const rawBytes = await Bun.file(abs).bytes();
    const decoded = decodeTextBytes(rawBytes);
    if (!decoded.ok) {
      return { path: relativePath, ok: false, error: decoded.error, size: st.size };
    }
    const { encoding, hasBom, eol: eolStyle, rawText, content: normalized, sha256 } = decoded.data;
    const eol = eolStyle === "crlf" ? "\r\n" : eolStyle === "mixed" ? detectDominantEol(rawText) : "\n";
    const allLines = normalized.split("\n");
    const totalLines = allLines.length;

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
        encoding,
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
      encoding,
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

export function registerFsTools(registerTool: ToolRegistrar, ctx: RepoContext, limits: AppLimits, exec: ToolExecContext): void {
  registerTool(
    "fs_read_batch",
    {
      description:
        "Read one or more text files from the repo with optional line/byte ranges, head/tail, cursor pagination, SHA-256 hash, and deterministic N:hh line IDs for exact edits. Read-only.",
      inputSchema: readBatchInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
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
}

export function registerFsWriteTools(registerTool: ToolRegistrar, ctx: RepoContext, limits: AppLimits, exec: ToolExecContext): void {
  registerTool(
    "fs_write_batch",
    {
      description:
        "Batch create, overwrite, or append text files with optional expectedExists, expectedSha256 concurrency guard, and operationId idempotency. Mutating; unavailable on read-only routes.",
      inputSchema: writeBatchInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ operationId, files }) => {
      const started = Date.now();
      const summary = `write ${files.slice(0, 3).map((f) => f.path).join(", ")}${files.length > 3 ? ` (+${files.length - 3})` : ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "fs_write_batch", summary });
      try {
        const opKey = operationId ? `${ctx.repoId}:${operationId}` : null;
        const batchFingerprint = opKey
          ? files
              .map((f) => {
                const normPath = path.posix.normalize(f.path.replaceAll("\\", "/")).replace(/^\.\/+/, "");
                const cmpPath = process.platform === "win32" ? normPath.toLowerCase() : normPath;
                return `${cmpPath}:${writeItemFingerprint(f)}`;
              })
              .join("\n")
          : "";
        if (opKey) {
          const inflight = inFlightOps.get(opKey);
          if (inflight) {
            if (inflight.fingerprint !== batchFingerprint) {
              const results = files.map((f) => ({
                path: f.path,
                ok: false,
                code: "IDEMPOTENCY_MISMATCH",
                error: `operationId "${operationId}" is already in flight with a different payload`,
              }));
              await auditTool(exec, ctx, "fs_write_batch", started, false, `${summary} (idempotency mismatch)`);
              return textResult(JSON.stringify({ operationId, results }, null, 2), true);
            }
            const shared = await inflight.promise;
            await auditTool(exec, ctx, "fs_write_batch", started, shared.ok, `${summary} (idempotent coalesced)`);
            return textResult(JSON.stringify({ replayed: true, operationId, results: shared.results }, null, 2), !shared.ok);
          }
        }

        const executeBatch = async (): Promise<{ ok: boolean; replayedAll: boolean; results: Array<Record<string, unknown>> }> => {
          const results: Array<Record<string, unknown>> = [];
          const existingOp = opKey ? getCachedOp(opKey, limits.fsOpCacheTtlMs) : null;
          const pathCounts = new Map<string, number>();
          let replayedCount = 0;

          for (const file of files) {
            if (exec.signal?.aborted) {
              throw new Error("Operation aborted: MCP request timed out");
            }
            try {
              const abs = await resolveRepoPath(ctx.root, file.path);
              const relClean = toRepoRelative(ctx.root, abs).replaceAll("\\", "/");
              const occ = pathCounts.get(relClean) ?? 0;
              pathCounts.set(relClean, occ + 1);
              const itemKey = `${relClean}#${occ}`;
              const fp = opKey ? writeItemFingerprint(file) : "";

              if (existingOp) {
                const prev = existingOp.items.get(itemKey);
                if (prev) {
                  if (prev.fingerprint !== fp) {
                    results.push({
                      path: relClean,
                      ok: false,
                      code: "IDEMPOTENCY_MISMATCH",
                      error: `operationId "${operationId}" already committed a different payload for ${relClean}`,
                    });
                    continue;
                  }
                  replayedCount += 1;
                  results.push({ ...prev.result, replayed: true });
                  continue;
                }
              }

              const res = await writeRepoTextFile({
                policy: {
                  repoId: ctx.repoId,
                  root: ctx.root,
                  allowWrite: ctx.allowWrite,
                  pausedWrites: ctx.pausedWrites,
                  readOnly: ctx.readOnly,
                },
                relPath: relClean,
                content: file.content,
                mode: file.mode,
                ...(file.expectedExists !== undefined ? { expectedExists: file.expectedExists } : {}),
                ...(file.expectedSha256 !== undefined ? { expectedSha256: file.expectedSha256 } : {}),
                computeDiff: Boolean(exec.events),
                maxFileReadBytes: limits.maxFileReadBytes,
                maxFileWriteBytes: limits.maxFileWriteBytes,
                snapshots: exec.snapshots,
                maintenance: exec.maintenance,
                allowEditsWithoutBackup: exec.allowEditsWithoutBackup,
                ...(exec.signal ? { signal: exec.signal } : {}),
              });
              if (exec.events && res.diff) {
                exec.events.recordDiff({
                  requestId: exec.requestId,
                  repoId: ctx.repoId,
                  path: res.path,
                  action: "write",
                  diff: res.diff,
                  ...(res.snapshotId ? { snapshotId: res.snapshotId } : {}),
                  bytes: res.bytes,
                });
              }
              const itemResult: Record<string, unknown> = {
                path: res.path,
                ok: true,
                mode: file.mode,
                bytes: res.bytes,
                sha256: res.sha256,
                ...(res.snapshotId ? { snapshotId: res.snapshotId } : {}),
                ...(res.warning ? { warning: res.warning } : {}),
              };
              if (opKey) {
                const opEntry = getOrCreateCachedOp(opKey, limits.fsOpCacheMax, limits.fsOpCacheTtlMs);
                opEntry.ts = Date.now();
                opEntry.items.set(itemKey, { fingerprint: fp, result: itemResult });
              }
              results.push(itemResult);
            } catch (err) {
              if (err instanceof FileOpError) {
                results.push({
                  path: file.path,
                  ok: false,
                  code: err.code,
                  ...(err.conflict ? { ...err.conflict } : {}),
                  error: err.message,
                });
              } else {
                results.push({ path: file.path, ok: false, error: asErrorMessage(err, file.path) });
              }
            }
          }

          const ok = results.every((r) => r.ok === true);
          const replayedAll = ok && files.length > 0 && replayedCount === files.length;
          return { ok, replayedAll, results };
        };

        const batchPromise = executeBatch();
        if (opKey) {
          inFlightOps.set(opKey, { fingerprint: batchFingerprint, promise: batchPromise });
        }
        let batchOutcome: { ok: boolean; replayedAll: boolean; results: Array<Record<string, unknown>> };
        try {
          batchOutcome = await batchPromise;
        } finally {
          if (opKey && inFlightOps.get(opKey)?.promise === batchPromise) {
            inFlightOps.delete(opKey);
          }
        }
        const { ok, replayedAll, results } = batchOutcome;
        await auditTool(
          exec,
          ctx,
          "fs_write_batch",
          started,
          ok,
          replayedAll ? `${summary} (idempotent hit)` : summary,
          ok ? undefined : "one or more writes failed",
        );
        return textResult(
          JSON.stringify({ ...(replayedAll ? { replayed: true } : {}), ...(operationId ? { operationId } : {}), results }, null, 2),
          !ok,
        );
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "fs_write_batch", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  registerTool(
    "fs_edit_file",
    {
      description:
        "Edit a file atomically using exact N:hh line-ID ranges or unique text replacement (single edit or multi-edit `edits[]`). Supports expectedSha256, dryRun, BOM/CRLF preservation, and optional verify + rollbackOnFail (verify requires allowShell). Mutating.",
      inputSchema: editFileInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ path: relPath, target, replacement, replaceAll, edits, expectedSha256, dryRun, verify, rollbackOnFail }) => {
      const started = Date.now();
      const summary = `edit ${relPath}${dryRun ? " (dryRun)" : ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "fs_edit_file", summary });
      try {
        // Pre-validate verify command BEFORE acquiring lock or mutating the file.
        let prevalidatedVerifyArgv: string[] | undefined;
        if (verify) {
          if (!ctx.allowShell || ctx.readOnly || ctx.pausedWrites) {
            const msg = "verify command requires allowShell and active write permissions";
            await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
            return textResult(msg, true);
          }
          if (!verify.cmd && !verify.command) {
            const msg = "verify requires either `cmd` (arg array) or `command` (shell string)";
            await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
            return textResult(msg, true);
          }
          const verifyText = verify.cmd ? verify.cmd.join(" ") : (verify.command ?? "");
          const blocked = checkBlockedCommand(verifyText);
          if (blocked.blocked) {
            const msg = `Verify command blocked by safety rule: ${blocked.matched}`;
            await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
            return textResult(msg, true);
          }
          if (verify.cmd) {
            prevalidatedVerifyArgv = verify.cmd;
          } else {
            const shell = detectShell();
            if (!shell) {
              const msg = "No supported shell (pwsh/powershell/cmd/sh) found in PATH";
              await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
              return textResult(msg, true);
            }
            prevalidatedVerifyArgv = buildShellArgv(shell, verify.command!);
          }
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
        return await runUnderMaintenanceLease(exec.maintenance, () => withFileLock(abs, async () => {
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

        const originalRawBytes = await Bun.file(abs).bytes();
        const decodedOriginal = decodeTextBytes(originalRawBytes);
        if (!decodedOriginal.ok) {
          await auditTool(exec, ctx, "fs_edit_file", started, false, summary, decodedOriginal.error);
          return textResult(decodedOriginal.error, true);
        }
        const { encoding, hasBom, eol, content: originalLf, rawText: originalRawText, sha256: originalSha256 } = decodedOriginal.data;
        if (expectedSha256) {
          if (originalSha256.toLowerCase() !== expectedSha256.trim().toLowerCase()) {
            const msg = `SHA-256 mismatch (expected ${expectedSha256.slice(0, 12)}, got ${originalSha256.slice(0, 12)})`;
            await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
            return textResult(msg, true);
          }
        }

        const lineOps = ops.filter((o) => o.startLineId !== undefined);
        const textOps = ops.filter((o) => o.startLineId === undefined);
        if (lineOps.length > 0 && textOps.length > 0) {
          const msg = "Do not mix N:hh line-ID edits and text-match edits in the same call";
          await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
          return textResult(msg, true);
        }

        let nextLf = originalLf;
        let nextRawTextForMixed = originalRawText;
        let totalReplacements = 0;
        let lastMatchCount = 0;
        const warnings: string[] = [];
        const dominantEol = eol === "mixed" ? detectDominantEol(originalRawText) : (eol === "crlf" ? "\r\n" : "\n");

        if (lineOps.length > 0) {
          const lines = originalLf.split("\n");
          const rawLineParts = eol === "mixed" ? splitLinesWithEol(originalRawText) : null;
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
            if (rawLineParts) {
              const trailingEol = rawLineParts[r.end - 1]?.eol ?? "";
              const repParts = repLines.map((t, idx) => ({
                text: t,
                eol: idx === repLines.length - 1 ? trailingEol : dominantEol,
              }));
              rawLineParts.splice(r.start - 1, r.end - r.start + 1, ...repParts);
            }
            totalReplacements++;
          }
          nextLf = lines.join("\n");
          if (rawLineParts) {
            nextRawTextForMixed = rawLineParts.map((p) => p.text + p.eol).join("");
          }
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
              const hint = findNearMissHint(nextLf, normTarget);
              const msg = `Target not found${hint}`;
              await auditTool(exec, ctx, "fs_edit_file", started, false, summary, "Target not found");
              return textResult(msg, true);
            }
            lastMatchCount = matchCount;
            if (op.replaceAll) {
              nextLf = nextLf.replaceAll(normTarget, () => normRep);
              if (eol === "mixed") {
                const rx = new RegExp(normTarget.split("\n").map(escapeRegex).join("\\r?\\n"), "g");
                const repWithDom = normRep.replaceAll("\n", dominantEol);
                nextRawTextForMixed = nextRawTextForMixed.replace(rx, () => repWithDom);
              }
              totalReplacements += matchCount;
            } else {
              nextLf = nextLf.replace(normTarget, () => normRep);
              if (eol === "mixed") {
                const rx = new RegExp(normTarget.split("\n").map(escapeRegex).join("\\r?\\n"));
                const repWithDom = normRep.replaceAll("\n", dominantEol);
                nextRawTextForMixed = nextRawTextForMixed.replace(rx, () => repWithDom);
              }
              totalReplacements += 1;
              if (matchCount > 1) {
                warnings.push(`Target matched ${matchCount} times; only first replaced.`);
              }
            }
          }
        }

        const nextRawBytes = nextLf === originalLf
          ? originalRawBytes
          : eol === "mixed"
            ? encodeTextBytes(nextRawTextForMixed, { encoding, hasBom })
            : encodeTextBytes(applyEol(nextLf, eol), { encoding, hasBom });
        const nextBytes = nextRawBytes.byteLength;
        const nextSha256 = sha256HexBytes(nextRawBytes);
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
                encoding,
                hasBom,
                eol: dominantEol,
                matchCount: lastMatchCount,
                replacements: totalReplacements,
                sha256: nextSha256,
                ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
                ...(diff ? { diff } : {}),
              },
              null,
              2,
            ),
          );
        }

        if (nextLf === originalLf && !verify) {
          await auditTool(exec, ctx, "fs_edit_file", started, true, `${summary} (no-op)`);
          return textResult(
            JSON.stringify(
              {
                ok: true,
                changed: false,
                path: relClean,
                bytes: originalRawBytes.byteLength,
                encoding,
                hasBom,
                eol: dominantEol,
                matchCount: lastMatchCount,
                replacements: totalReplacements,
                sha256: originalSha256,
                ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
              },
              null,
              2,
            ),
          );
        }

        const guardRes =
          nextLf === originalLf
            ? { ok: true as const, snapshot: null, warning: undefined, release: undefined }
            : await ensureBackupBeforeMutate({
          snapshots: exec.snapshots,
          repoId: ctx.repoId,
          relPath: relClean,
          existed: true,
          originalLoaded: true,
          originalBytes: originalRawBytes,
          allowEditsWithoutBackup: exec.allowEditsWithoutBackup,
        });
        if (!guardRes.ok) {
          const msg = guardRes.error ?? "Backup snapshot could not be created.";
          await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
          return textResult(msg, true);
        }
        const snap = guardRes.snapshot;
        if (guardRes.warning) {
          warnings.push(guardRes.warning);
        }

        let verifyResult: { ok: boolean; exitCode: number | null; timedOut: boolean; output: string } | undefined;
        let rolledBack = false;
        let rollbackConflict = false;
        let currentStateAfterConflict: { exists: boolean; sha256: string | null } | undefined;

        try {
          throwIfAborted(exec.signal);
          if (nextLf !== originalLf) {
            await atomicWriteFile(abs, nextRawBytes);
          }

          if (verify && prevalidatedVerifyArgv) {
            const tMs = Math.min(verify.timeoutMs ?? limits.cmdTimeoutMs, limits.cmdTimeoutMs);
            try {
              const vr = await runOneShotCommand({
                cmd: prevalidatedVerifyArgv,
                cwd: path.resolve(ctx.root),
                timeoutMs: tMs,
                maxStdoutBytes: limits.maxCmdOutputBytes,
                maxStderrBytes: limits.maxCmdOutputBytes,
                redact: true,
                onSpawn: (pid) => trackActivePid(pid, ctx.repoId),
                onExit: (pid) => untrackActivePid(pid),
              });
              verifyResult = {
                ok: !vr.timedOut && vr.exitCode === 0,
                exitCode: vr.exitCode,
                timedOut: vr.timedOut,
                output: vr.combined,
              };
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
            if (!verifyResult.ok && rollbackOnFail && nextLf !== originalLf) {
              const current = await readRawFileState(abs);
              if (!current.exists || current.sha256 !== nextSha256) {
                rollbackConflict = true;
                currentStateAfterConflict = { exists: current.exists, sha256: current.sha256 };
                warnings.push("Rollback aborted (ROLLBACK_CONFLICT): file was modified externally during verify.");
              } else {
                await atomicWriteFile(abs, originalRawBytes);
                rolledBack = true;
              }
            }
          }
        } finally {
          await guardRes.release?.();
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
        await auditTool(
          exec,
          ctx,
          "fs_edit_file",
          started,
          ok,
          summary,
          ok ? undefined : (rollbackConflict ? "verify failed (rollback conflict)" : rolledBack ? "verify failed (rolled back)" : "verify failed"),
        );
        return textResult(
          JSON.stringify(
            {
              ok,
              ...(rollbackConflict ? { code: "ROLLBACK_CONFLICT", rollbackConflict: true, currentExists: currentStateAfterConflict?.exists, currentSha256: currentStateAfterConflict?.sha256 } : {}),
              path: relClean,
              bytes: rolledBack ? originalRawBytes.byteLength : nextBytes,
              encoding,
              hasBom,
              eol: dominantEol,
              matchCount: lastMatchCount,
              replacements: totalReplacements,
              sha256: rollbackConflict ? (currentStateAfterConflict?.sha256 ?? nextSha256) : (rolledBack ? originalSha256 : nextSha256),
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
        }, exec.signal));
      } catch (err) {
        const msg = asErrorMessage(err, relPath);
        await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
  registerFsManageTool(registerTool, ctx, limits, exec);
}

export const MAX_DUPLICATE_DIR_ENTRIES = 1000;
export const MAX_DUPLICATE_DIR_BYTES = 100 * 1024 * 1024; // 100 MiB

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const WINDOWS_INVALID_CHARS = /[<>:"|?*\x00-\x1f]/;

/**
 * Validate a single file or folder name (not a path).
 * Returns a human-readable error message, or null if valid.
 */
export function validateEntryName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "Name cannot be empty";
  if (name !== trimmed) return "Name cannot start or end with a space";
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    return "Name cannot contain path separators (/ or \\)";
  }
  if (trimmed === "." || trimmed === "..") {
    return "Name cannot be '.' or '..'";
  }
  if (WINDOWS_INVALID_CHARS.test(trimmed)) {
    return 'Name contains invalid characters (< > : " | ? * or control characters)';
  }
  if (/[. ]$/.test(trimmed)) {
    return "Name cannot end with a dot or space";
  }
  if (WINDOWS_RESERVED_NAMES.test(trimmed)) {
    return `"${trimmed}" is a reserved Windows device name`;
  }
  return null;
}

export async function checkDirectoryCopyLimit(
  dirAbs: string,
  maxEntries = MAX_DUPLICATE_DIR_ENTRIES,
  maxBytes = MAX_DUPLICATE_DIR_BYTES,
): Promise<{ ok: boolean; error?: string; entries: number; bytes: number }> {
  const stack: string[] = [dirAbs];
  let entries = 0;
  let bytes = 0;
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const dirents = await readdir(cur, { withFileTypes: true });
    for (const d of dirents) {
      entries += 1;
      if (entries > maxEntries) {
        return {
          ok: false,
          entries,
          bytes,
          error: `Folder is too large to duplicate (exceeds ${maxEntries} items).`,
        };
      }
      const full = path.join(cur, d.name);
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        stack.push(full);
      } else if (d.isFile()) {
        const st = await lstat(full);
        bytes += st.size;
        if (bytes > maxBytes) {
          const limitLabel =
            maxBytes >= 1024 * 1024 ? `${Math.round(maxBytes / (1024 * 1024))} MB` : `${maxBytes} bytes`;
          return {
            ok: false,
            entries,
            bytes,
            error: `Folder is too large to duplicate (exceeds ${limitLabel}).`,
          };
        }
      }
    }
  }
  return { ok: true, entries, bytes };
}

export async function findUniqueDuplicatePath(root: string, relPath: string): Promise<string> {
  const abs = await resolveRepoPath(root, relPath);
  const relClean = toRepoRelative(root, abs).replaceAll("\\", "/");
  const dir = path.posix.dirname(relClean);
  const base = path.posix.basename(relClean);
  const st = await stat(abs);
  const isDir = st.isDirectory();

  let stem = base;
  let ext = "";
  if (!isDir) {
    const dot = base.lastIndexOf(".");
    if (dot > 0) {
      stem = base.slice(0, dot);
      ext = base.slice(dot);
    }
  }

  for (let i = 1; i <= 1000; i++) {
    const suffix = i === 1 ? ".copy" : `.copy${i}`;
    const candidateName = `${stem}${suffix}${ext}`;
    const candidateRel = dir === "." ? candidateName : `${dir}/${candidateName}`;
    const candidateAbs = await resolveRepoPath(root, candidateRel);
    try {
      await stat(candidateAbs);
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") {
        return candidateRel;
      }
      throw err;
    }
  }
  throw new Error(`Could not find an unused duplicate name for ${relClean}`);
}

export type FsManageInput = z.infer<typeof manageWriteInputSchema>;

export async function executeFsManage(
  ctx: RepoContext,
  limits: AppLimits,
  exec: ToolExecContext,
  input: FsManageInput,
): Promise<ReturnType<typeof textResult>> {
  const { action, path: rawTargetPath, newPath: rawNewPath, destination, archivePath, paths: rawMultiPaths, sources, recursive, permanent } = input;
      const started = Date.now();
      const targetPath = action === "zip_extract" ? (archivePath ?? rawTargetPath) : rawTargetPath;
      const newPath = action === "zip_create" ? (archivePath ?? rawNewPath) : (destination ?? rawNewPath);
      const multiPaths = sources ?? rawMultiPaths;
      const primarySource = targetPath ?? multiPaths?.[0];
      const summary = `${action} ${primarySource ?? ""}${newPath ? ` -> ${newPath}` : ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "fs_manage", summary });
      try {
        if (!primarySource) {
          const msg = action === "zip_create"
            ? "Provide `sources[]` (or `path`) and `archivePath` (or `newPath`) ending in .zip"
            : action === "zip_extract"
              ? "Provide `archivePath` (or `path`) and `destination` (or `newPath`)"
              : "`path` is required";
          await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
          return textResult(msg, true);
        }
        const abs = await resolveRepoPath(ctx.root, primarySource);
        const relClean = toRepoRelative(ctx.root, abs).replaceAll("\\", "/");
        if (relClean === "." && (action === "rename" || action === "delete" || action === "copy")) {
          const msg = `Cannot ${action} repo root`;
          await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
          return textResult(msg, true);
        }

        if (action === "mkdir") {
          return await runUnderMaintenanceLease(exec.maintenance, () =>
            withPathLocks([{ path: abs, mode: "subtree" }], async () => {
              throwIfAborted(exec.signal);
              await mkdir(abs, { recursive: true });
              await auditTool(exec, ctx, "fs_manage", started, true, summary);
              return textResult(JSON.stringify({ ok: true, action, path: relClean }, null, 2));
            }, exec.signal),
          );
        }

        const backupExistingFileRaw = async (
          targetAbs: string,
          targetRel: string,
        ): Promise<{
          ok: boolean;
          error?: string;
          snapshotId?: string;
          warning?: string;
          release?: () => Promise<void>;
          rawBytes?: Uint8Array;
        }> => {
          const targetFile = Bun.file(targetAbs);
          if (!(await targetFile.exists())) return { ok: true };
          let targetStat;
          try {
            targetStat = await stat(targetAbs);
          } catch {
            return { ok: true };
          }
          if (!targetStat.isFile()) return { ok: true };
          let originalLoaded = false;
          let rawBytes: Uint8Array | undefined;
          if (targetStat.size <= limits.maxFileReadBytes) {
            try {
              rawBytes = await targetFile.bytes();
              originalLoaded = true;
            } catch {
              originalLoaded = false;
            }
          }
          const guardRes = await ensureBackupBeforeMutate({
            snapshots: exec.snapshots,
            repoId: ctx.repoId,
            relPath: targetRel,
            existed: true,
            originalLoaded,
            originalBytes: rawBytes ?? null,
            allowEditsWithoutBackup: exec.allowEditsWithoutBackup,
          });
          if (!guardRes.ok) {
            return { ok: false, error: guardRes.error ?? "Backup snapshot could not be created." };
          }
          return {
            ok: true,
            ...(guardRes.snapshot ? { snapshotId: guardRes.snapshot.id } : {}),
            ...(guardRes.warning ? { warning: guardRes.warning } : {}),
            ...(guardRes.release ? { release: guardRes.release } : {}),
            ...(rawBytes ? { rawBytes } : {}),
          };
        };

        const backupDirectoryDescendants = async (
          dirAbs: string,
          rootRel: string,
        ): Promise<{ ok: boolean; error?: string; warning?: string; releases: Array<() => Promise<void>>; snapshotCount: number }> => {
          const releases: Array<() => Promise<void>> = [];
          const warnings: string[] = [];
          let snapshotCount = 0;
          const stack: string[] = [dirAbs];
          let visited = 0;
          while (stack.length > 0) {
            const cur = stack.pop()!;
            let entries;
            try {
              entries = await readdir(cur, { withFileTypes: true });
            } catch (err) {
              for (const rel of releases) await rel();
              const curRel = path.posix.join(rootRel, path.relative(dirAbs, cur).replaceAll("\\", "/")).replace(/\/+$/, "") || rootRel;
              return {
                ok: false,
                error: `Cannot read directory for backup snapshot (${curRel}): ${err instanceof Error ? err.message : String(err)}`,
                releases: [],
                snapshotCount: 0,
              };
            }
            const maxDirEntries = Math.max(1, limits.duplicateMaxDirEntries ?? MAX_DUPLICATE_DIR_ENTRIES);
            for (const ent of entries) {
              if (++visited > maxDirEntries) {
                for (const rel of releases) await rel();
                return { ok: false, error: `Directory has more than ${maxDirEntries} entries for safe snapshot backup`, releases: [], snapshotCount: 0 };
              }
              const full = path.join(cur, ent.name);
              const entryRel = path.posix.join(rootRel, path.relative(dirAbs, full).replaceAll("\\", "/"));
              if (ent.isDirectory()) {
                stack.push(full);
              } else if (ent.isFile()) {
                const bk = await backupExistingFileRaw(full, entryRel);
                if (!bk.ok) {
                  for (const rel of releases) await rel();
                  return { ok: false, error: bk.error ?? `Backup snapshot failed for ${entryRel}`, releases: [], snapshotCount: 0 };
                }
                if (bk.snapshotId) snapshotCount += 1;
                if (bk.release) releases.push(bk.release);
                if (bk.warning && !warnings.includes(bk.warning)) warnings.push(bk.warning);
              }
            }
          }
          return { ok: true, releases, snapshotCount, ...(warnings.length > 0 ? { warning: warnings.join("; ") } : {}) };
        };

        if (action === "copy") {
          if (!newPath) {
            const msg = "newPath is required for copy";
            await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
            return textResult(msg, true);
          }
          const destAbs = await resolveRepoPath(ctx.root, newPath);
          const destRel = toRepoRelative(ctx.root, destAbs).replaceAll("\\", "/");
          if (destRel === ".") {
            const msg = "Cannot copy onto repo root";
            await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
            return textResult(msg, true);
          }
          return await runUnderMaintenanceLease(exec.maintenance, () =>
            withPathLocks(
              [
                { path: abs, mode: "subtree" },
                { path: destAbs, mode: "subtree" },
              ],
              async () => {
                const srcSt = await stat(abs);
                if (srcSt.isDirectory() && !recursive) {
                  const msg = "Set recursive:true to copy a directory";
                  await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
                  return textResult(msg, true);
                }
                if (srcSt.isDirectory() && isSameOrInside(abs, destAbs)) {
                  const msg = "Cannot copy a directory into itself or a subdirectory of itself";
                  await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
                  return textResult(msg, true);
                }
                if (srcSt.isDirectory()) {
                  const limitRes = await checkDirectoryCopyLimit(
                    abs,
                    limits.duplicateMaxDirEntries,
                    limits.duplicateMaxDirBytes,
                  );
                  if (!limitRes.ok) {
                    const msg = limitRes.error ?? "Folder is too large to duplicate.";
                    await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
                    return textResult(msg, true);
                  }
                }
                const copyReleases: Array<() => Promise<void>> = [];
                let copySnapshotId: string | undefined;
                let copyWarning: string | undefined;
                if (srcSt.isDirectory()) {
                  const destSt = await stat(destAbs).catch(() => null);
                  if (destSt?.isDirectory()) {
                    const dbk = await backupDirectoryDescendants(destAbs, destRel);
                    if (!dbk.ok) {
                      const msg = dbk.error ?? "Backup snapshot required before overwriting destination directory";
                      await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
                      return textResult(msg, true);
                    }
                    copyReleases.push(...dbk.releases);
                    copyWarning = dbk.warning;
                  } else {
                    const bk = await backupExistingFileRaw(destAbs, destRel);
                    if (!bk.ok) {
                      const msg = bk.error ?? "Backup snapshot required before overwriting destination";
                      await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
                      return textResult(msg, true);
                    }
                    copySnapshotId = bk.snapshotId;
                    copyWarning = bk.warning;
                    if (bk.release) copyReleases.push(bk.release);
                  }
                } else {
                  const bk = await backupExistingFileRaw(destAbs, destRel);
                  if (!bk.ok) {
                    const msg = bk.error ?? "Backup snapshot required before overwriting destination";
                    await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
                    return textResult(msg, true);
                  }
                  copySnapshotId = bk.snapshotId;
                  copyWarning = bk.warning;
                  if (bk.release) copyReleases.push(bk.release);
                }
                const bk = { snapshotId: copySnapshotId, warning: copyWarning };
                try {
                  throwIfAborted(exec.signal);
                  await mkdir(path.dirname(destAbs), { recursive: true });
                  await cp(abs, destAbs, { recursive: srcSt.isDirectory() });
                } finally {
                  for (const rel of copyReleases) await rel();
                }
                await auditTool(exec, ctx, "fs_manage", started, true, summary);
                return textResult(
                  JSON.stringify(
                    {
                      ok: true,
                      action,
                      from: relClean,
                      to: destRel,
                      ...(bk.snapshotId ? { snapshotId: bk.snapshotId } : {}),
                      ...(bk.warning ? { warning: bk.warning } : {}),
                    },
                    null,
                    2,
                  ),
                );
              },
              exec.signal,
            ),
          );
        }

        if (action === "rename") {
          if (!newPath) {
            const msg = "newPath is required for rename";
            await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
            return textResult(msg, true);
          }
          const destAbs = await resolveRepoPath(ctx.root, newPath);
          const destRel = toRepoRelative(ctx.root, destAbs).replaceAll("\\", "/");
          if (destRel === ".") {
            const msg = "Cannot rename onto repo root";
            await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
            return textResult(msg, true);
          }
          return await runUnderMaintenanceLease(exec.maintenance, () =>
            withPathLocks(
              [
                { path: abs, mode: "subtree" },
                { path: destAbs, mode: "subtree" },
              ],
              async () => {
                const bk = await backupExistingFileRaw(destAbs, destRel);
                if (!bk.ok) {
                  const msg = bk.error ?? "Backup snapshot required before overwriting destination";
                  await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
                  return textResult(msg, true);
                }
                try {
                  throwIfAborted(exec.signal);
                  await mkdir(path.dirname(destAbs), { recursive: true });
                  await withWindowsRetry(() => rename(abs, destAbs));
                } finally {
                  await bk.release?.();
                }
                await auditTool(exec, ctx, "fs_manage", started, true, summary);
                return textResult(
                  JSON.stringify(
                    {
                      ok: true,
                      action,
                      from: relClean,
                      to: destRel,
                      ...(bk.snapshotId ? { snapshotId: bk.snapshotId } : {}),
                      ...(bk.warning ? { warning: bk.warning } : {}),
                    },
                    null,
                    2,
                  ),
                );
              },
              exec.signal,
            ),
          );
        }

        if (action === "zip_create") {
          if (!newPath) {
            const msg = "newPath (output .zip path) is required for zip_create";
            await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
            return textResult(msg, true);
          }
          const tarBin = Bun.which("tar");
          if (!tarBin) {
            const msg = "tar binary not found in PATH";
            await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
            return textResult(msg, true);
          }
          const outAbs = await resolveRepoPath(ctx.root, newPath);
          const outRel = toRepoRelative(ctx.root, outAbs).replaceAll("\\", "/");
          if (!outRel.toLowerCase().endsWith(".zip")) {
            const msg = "newPath must end with .zip for zip_create";
            await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
            return textResult(msg, true);
          }
          const inputs = multiPaths ?? [primarySource];
          const safeInputs: string[] = [];
          const lockSpecs: Array<{ path: string; mode: "file" | "subtree" }> = [{ path: outAbs, mode: "file" }];
          for (const p of inputs) {
            const inAbs = await resolveRepoPath(ctx.root, p);
            if (isSameOrInside(inAbs, outAbs)) {
              const msg = `Output archive cannot be inside source path: ${p}`;
              await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
              return textResult(msg, true);
            }
            lockSpecs.push({ path: inAbs, mode: "subtree" });
            safeInputs.push(toRepoRelative(ctx.root, inAbs).replaceAll("\\", "/"));
          }
          return await runUnderMaintenanceLease(exec.maintenance, () =>
            withPathLocks(lockSpecs, async () => {
              const bk = await backupExistingFileRaw(outAbs, outRel);
              if (!bk.ok) {
                const msg = bk.error ?? "Backup snapshot required before overwriting existing archive";
                await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
                return textResult(msg, true);
              }
              try {
                throwIfAborted(exec.signal);
                await mkdir(path.dirname(outAbs), { recursive: true });
                throwIfAborted(exec.signal);
                const zRes = await runOneShotCommand({
                  cmd: [tarBin, "-a", "-cf", outAbs, "-C", path.resolve(ctx.root), ...safeInputs],
                  timeoutMs: limits.cmdTimeoutMs,
                  maxStdoutBytes: 16_384,
                  maxStderrBytes: 16_384,
                  ...(exec.signal ? { signal: exec.signal } : {}),
                });
                if (zRes.aborted || zRes.timedOut || zRes.exitCode !== 0) {
                  const msg = zRes.aborted
                    ? "tar aborted: MCP request timed out"
                    : zRes.timedOut
                      ? "tar timed out"
                      : (zRes.stderr.trim() || `tar exited ${zRes.exitCode}`);
                  await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
                  return textResult(msg, true);
                }
              } finally {
                await bk.release?.();
              }
              const zSt = await stat(outAbs);
              await auditTool(exec, ctx, "fs_manage", started, true, summary);
              return textResult(
                JSON.stringify(
                  {
                    ok: true,
                    action,
                    archive: outRel,
                    bytes: zSt.size,
                    sources: safeInputs,
                    ...(bk.snapshotId ? { snapshotId: bk.snapshotId } : {}),
                    ...(bk.warning ? { warning: bk.warning } : {}),
                  },
                  null,
                  2,
                ),
              );
            }, exec.signal),
          );
        }

        if (action === "zip_extract") {
          if (!newPath) {
            const msg = "newPath (destination directory) is required for zip_extract";
            await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
            return textResult(msg, true);
          }
          const tarBin = Bun.which("tar");
          if (!tarBin) {
            const msg = "tar binary not found in PATH";
            await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
            return textResult(msg, true);
          }
          const destAbs = await resolveRepoPath(ctx.root, newPath);
          const destRel = toRepoRelative(ctx.root, destAbs).replaceAll("\\", "/");
          return await runUnderMaintenanceLease(exec.maintenance, () =>
            withPathLocks(
              [
                { path: abs, mode: "file" },
                { path: destAbs, mode: "subtree" },
              ],
              async () => {
                throwIfAborted(exec.signal);
                const zFileSt = await stat(abs);
                const zipMaxListBytes = Math.max(1, limits.zipMaxListBytes ?? ZIP_MAX_LIST_BYTES);
                const zipMaxEntries = Math.max(1, limits.zipMaxEntries ?? ZIP_MAX_ENTRIES);
                const zipMaxUncompressedBytes = Math.max(1, limits.zipMaxUncompressedBytes ?? ZIP_MAX_UNCOMPRESSED_BYTES);
                // Inspect archive entries first to block zip-slip, ADS, drive letters, symlinks/hardlinks, and zip bombs.
                const listRes = await runOneShotCommand({
                  cmd: [tarBin, "-tvf", abs],
                  timeoutMs: limits.cmdTimeoutMs,
                  maxStdoutBytes: zipMaxListBytes,
                  maxStderrBytes: 16_384,
                  ...(exec.signal ? { signal: exec.signal } : {}),
                });
                if (listRes.aborted || listRes.timedOut || listRes.stdoutTruncated || listRes.exitCode !== 0) {
                  const msg = listRes.aborted
                    ? "tar -tvf aborted: MCP request timed out"
                    : listRes.timedOut
                      ? "tar -tvf timed out"
                      : listRes.stdoutTruncated
                        ? "Archive listing exceeded safety cap"
                        : (listRes.stderr.trim() || `tar -tvf exited ${listRes.exitCode}`);
                  await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
                  return textResult(msg, true);
                }
                const lines = listRes.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
                if (lines.length > zipMaxEntries) {
                  const msg = `Archive has too many entries (${lines.length} > ${zipMaxEntries})`;
                  await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
                  return textResult(msg, true);
                }
                const entryNames: string[] = [];
                let totalUncompressed = 0;
                for (const line of lines) {
                  const modeChar = line[0];
                  if (modeChar === "l" || modeChar === "h") {
                    const msg = `Archive contains disallowed link entry: ${line.slice(0, 120)}`;
                    await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
                    return textResult(msg, true);
                  }
                  const parts = line.trim().split(/\s+/);
                  const sizeField = Number.parseInt(parts[4] ?? "0", 10);
                  if (Number.isFinite(sizeField) && sizeField > 0) {
                    totalUncompressed += sizeField;
                    if (totalUncompressed > zipMaxUncompressedBytes) {
                      const msg = `Archive uncompressed size exceeds cap (${totalUncompressed} > ${zipMaxUncompressedBytes})`;
                      await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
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
                    await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
                    return textResult(msg, true);
                  }
                  entryNames.push(norm);
                }
                if (zFileSt.size > 0 && totalUncompressed > 10 * 1024 * 1024 && totalUncompressed / zFileSt.size > 100) {
                  const msg = "Archive compression ratio exceeds 100:1 safety cap (possible zip bomb)";
                  await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
                  return textResult(msg, true);
                }
                throwIfAborted(exec.signal);
                await mkdir(destAbs, { recursive: true });
                const resolvedTargets: Array<{ targetAbs: string; targetRel: string }> = [];
                for (const entryName of entryNames) {
                  const targetAbs = await resolveRepoPath(ctx.root, path.posix.join(destRel === "." ? "" : destRel, entryName));
                  const targetRel = toRepoRelative(ctx.root, targetAbs).replaceAll("\\", "/");
                  resolvedTargets.push({ targetAbs, targetRel });
                }
                const releases: Array<() => Promise<void>> = [];
                const zipWarnings: string[] = [];
                try {
                  for (const { targetAbs, targetRel } of resolvedTargets) {
                    throwIfAborted(exec.signal);
                    const bk = await backupExistingFileRaw(targetAbs, targetRel);
                    if (!bk.ok) {
                      const msg = bk.error ?? `Backup snapshot required before extracting over ${targetRel}`;
                      await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
                      return textResult(msg, true);
                    }
                    if (bk.release) releases.push(bk.release);
                    if (bk.warning && !zipWarnings.includes(bk.warning)) {
                      zipWarnings.push(bk.warning);
                    }
                  }
                  throwIfAborted(exec.signal);
                  const exRes = await runOneShotCommand({
                    cmd: [tarBin, "-xf", abs, "-C", destAbs],
                    timeoutMs: limits.cmdTimeoutMs,
                    maxStdoutBytes: 16_384,
                    maxStderrBytes: 16_384,
                    ...(exec.signal ? { signal: exec.signal } : {}),
                  });
                  if (exRes.aborted || exRes.timedOut || exRes.exitCode !== 0) {
                    const msg = exRes.aborted
                      ? "tar -xf aborted: MCP request timed out"
                      : exRes.timedOut
                        ? "tar -xf timed out"
                        : (exRes.stderr.trim() || `tar -xf exited ${exRes.exitCode}`);
                    await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
                    return textResult(msg, true);
                  }
                } finally {
                  for (const rel of releases) await rel();
                }
                await auditTool(exec, ctx, "fs_manage", started, true, summary);
                return textResult(
                  JSON.stringify(
                    {
                      ok: true,
                      action,
                      archive: relClean,
                      destination: destRel,
                      entries: entryNames.length,
                      ...(zipWarnings.length > 0 ? { warning: zipWarnings.join("; ") } : {}),
                    },
                    null,
                    2,
                  ),
                );
              },
              exec.signal,
            ),
          );
        }

        // delete (Windows Recycle Bin by default unless permanent:true)
        return await runUnderMaintenanceLease(exec.maintenance, () =>
          withPathLocks([{ path: abs, mode: "subtree" }], async () => {
            const st = await stat(abs);
            let snapId: string | undefined;
            let deleteWarning: string | undefined;
            const deleteReleases: Array<() => Promise<void>> = [];
            if (st.isFile()) {
              const bk = await backupExistingFileRaw(abs, relClean);
              if (!bk.ok) {
                const msg = bk.error ?? "Backup snapshot required before deleting file";
                await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
                return textResult(msg, true);
              }
              snapId = bk.snapshotId;
              deleteWarning = bk.warning;
              if (bk.release) deleteReleases.push(bk.release);
              if (bk.rawBytes) {
                const dec = decodeTextBytes(bk.rawBytes);
                if (dec.ok && dec.data.content) {
                  let diff = "";
                  try {
                    diff = Bun.diff.createPatch(dec.data.content, "");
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
            } else if (st.isDirectory()) {
              const dbk = await backupDirectoryDescendants(abs, relClean);
              if (!dbk.ok) {
                const msg = dbk.error ?? "Backup snapshot required before deleting directory";
                await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
                return textResult(msg, true);
              }
              deleteWarning = dbk.warning;
              deleteReleases.push(...dbk.releases);
            }
            const releasePin = deleteReleases.length > 0 ? async () => { for (const rel of deleteReleases) await rel(); } : undefined;

            let recycled = false;
            try {
              throwIfAborted(exec.signal);
              if (!permanent && process.platform === "win32") {
                const ps = Bun.which("powershell") ?? Bun.which("pwsh");
                if (ps) {
                  const method = st.isDirectory() ? "DeleteDirectory" : "DeleteFile";
                  const script = [
                    "Add-Type -AssemblyName Microsoft.VisualBasic",
                    `[Microsoft.VisualBasic.FileIO.FileSystem]::${method}($env:GMCP_RECYCLE_PATH, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin, [Microsoft.VisualBasic.FileIO.UICancelOption]::ThrowException)`,
                  ].join("; ");
                  const psRes = await runOneShotCommand({
                    cmd: [ps, "-NoProfile", "-NonInteractive", "-Command", script],
                    env: { ...process.env, GMCP_RECYCLE_PATH: abs },
                    timeoutMs: limits.cmdTimeoutMs,
                    maxStdoutBytes: 8192,
                    maxStderrBytes: 16_384,
                  });
                  if (psRes.timedOut || psRes.exitCode !== 0) {
                    const msg = psRes.timedOut
                      ? "Recycle Bin delete timed out (pass permanent:true to permanently delete)"
                      : `Recycle Bin delete failed (pass permanent:true to permanently delete): ${psRes.stderr.trim() || `exit ${psRes.exitCode}`}`;
                    await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
                    return textResult(msg, true);
                  }
                  recycled = true;
                }
              }
              if (!recycled) {
                await rm(abs, { recursive: st.isDirectory() ? recursive : false });
              }
            } finally {
              await releasePin?.();
            }

            await auditTool(exec, ctx, "fs_manage", started, true, summary);
            return textResult(
              JSON.stringify(
                {
                  ok: true,
                  action,
                  path: relClean,
                  recycled,
                  ...(snapId ? { snapshotId: snapId } : {}),
                  ...(deleteWarning ? { warning: deleteWarning } : {}),
                },
                null,
                2,
              ),
            );
          }, exec.signal),
        );
      } catch (err) {
        const msg = asErrorMessage(err, rawTargetPath ?? archivePath ?? rawMultiPaths?.[0] ?? sources?.[0]);
        await auditTool(exec, ctx, "fs_manage", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
}

export function registerFsManageTool(
  registerTool: ToolRegistrar,
  ctx: RepoContext,
  limits: AppLimits,
  exec: ToolExecContext,
): void {
  registerTool(
    "fs_manage",
    {
      description:
        "Mutating filesystem operations: mkdir, copy, rename/move, delete (Windows Recycle Bin by default; permanent:true to skip), zip_create (use archivePath + sources/path), and zip_extract (use archivePath/path + destination/newPath; zip-slip & ADS safe). Unavailable on /ro.",
      inputSchema: manageWriteInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => executeFsManage(ctx, limits, exec, input),
  );
}
