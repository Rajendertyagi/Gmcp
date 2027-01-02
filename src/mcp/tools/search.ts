import { stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { ToolRegistrar } from "./index.ts";
import type { AppLimits, RepoContext } from "../../types.ts";
import { resolveRepoPath, toRepoRelative } from "../../security/paths.ts";
import type { ToolExecContext } from "./index.ts";
import { resolveRgBin } from "../../ops/binaries.ts";
import {
  DEFAULT_IGNORED_SEGMENTS,
  asErrorMessage,
  auditTool,
  isIgnoredRelPath,
  textResult,
} from "./shared.ts";

const DEFAULT_MAX_RESULTS = 200;
const ABSOLUTE_MAX_RESULTS = 5000;

function getRgPath(): string | null {
  return resolveRgBin();
}

const searchInputSchema = z.object({
  pattern: z.string().min(1).optional().describe("Glob pattern to match filenames (e.g. **/*.ts)"),
  query: z.string().min(1).optional().describe("Content search query (uses ripgrep when installed)"),
  regex: z.boolean().default(false).describe("Treat `query` as regex instead of literal string"),
  caseSensitive: z.boolean().default(false).describe("Case-sensitive content search"),
  glob: z.string().optional().describe("Optional filename glob filter for content search (e.g. *.ts)"),
  context: z.number().int().min(0).max(5).default(0).describe("Context lines around content matches (0-5)"),
  path: z.string().default(".").describe("Repo-relative directory to search within"),
  maxResults: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Maximum number of matches to return per page"),
  cursor: z.string().optional().describe("Pagination offset cursor from a previous truncated search"),
  includeIgnored: z.boolean().default(false).describe("Include node_modules, .git, dist, build, etc."),
});

interface ContentMatch {
  kind: "match" | "context";
  path: string;
  line: number;
  column?: number;
  text: string;
}

const MAX_STDERR_BYTES = 16_384;

async function readStreamCapped(stream: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total < maxBytes) {
        const remain = maxBytes - total;
        const slice = value.byteLength > remain ? value.subarray(0, remain) : value;
        chunks.push(slice);
        total += slice.byteLength;
      }
      // Continue draining past maxBytes so child stderr pipe never blocks/deadlocks.
    }
  } catch {
    // Stream aborted/cancelled.
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
}

function isLikelyBinary(bytes: Uint8Array): boolean {
  const probeLen = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < probeLen; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

export async function searchContentWithRg(
  rgBin: string,
  repoRoot: string,
  baseAbs: string,
  opts: {
    query: string;
    regex: boolean;
    caseSensitive: boolean;
    glob?: string | undefined;
    context: number;
    includeIgnored: boolean;
    offset: number;
    limit: number;
    byteCap: number;
    timeoutMs: number;
    maxStderrBytes?: number;
  },
): Promise<{ engine: "ripgrep"; matches: ContentMatch[]; truncated: boolean; nextCursor?: string; error?: string }> {
  const args = ["--json", "--line-number", "--column", "--color", "never"];
  if (!opts.regex) args.push("--fixed-strings");
  if (!opts.caseSensitive) args.push("--ignore-case");
  if (opts.context > 0) args.push("--context", String(opts.context));
  if (opts.glob) args.push("--glob", opts.glob);
  if (opts.includeIgnored) {
    args.push("--no-ignore", "--hidden");
  } else {
    for (const seg of DEFAULT_IGNORED_SEGMENTS) {
      args.push("--glob", `!${seg}/**`);
    }
  }
  args.push("--", opts.query, baseAbs);

  const proc = Bun.spawn([rgBin, ...args], {
    cwd: baseAbs,
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });

  // Always drain stderr concurrently so pipe buffer can never fill and deadlock rg.
  const stderrPromise = readStreamCapped(proc.stderr, Math.max(1, opts.maxStderrBytes ?? MAX_STDERR_BYTES));

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // Process may have already exited.
    }
  }, opts.timeoutMs);

  const matches: ContentMatch[] = [];
  let seen = 0;
  let bytes = 0;
  let truncated = false;
  let remainder = "";

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const reader = proc.stdout.getReader();

  const processLine = async (rawLine: string): Promise<boolean> => {
    if (!rawLine.trim()) return true;
    let obj: {
      type?: string;
      data?: {
        path?: { text?: string };
        lines?: { text?: string };
        line_number?: number;
        submatches?: Array<{ start?: number }>;
      };
    };
    try {
      obj = JSON.parse(rawLine);
    } catch {
      return true;
    }
    if (obj.type !== "match" && !(opts.context > 0 && obj.type === "context")) return true;
    const pText = obj.data?.path?.text;
    const lNum = obj.data?.line_number;
    const lText = (obj.data?.lines?.text ?? "").replace(/\r?\n$/, "");
    if (!pText || typeof lNum !== "number") return true;

    const absCandidate = path.resolve(baseAbs, pText);
    let safeAbs: string;
    try {
      safeAbs = await resolveRepoPath(repoRoot, toRepoRelative(repoRoot, absCandidate));
    } catch {
      return true;
    }
    const relClean = toRepoRelative(repoRoot, safeAbs).replaceAll("\\", "/");
    if (!opts.includeIgnored && isIgnoredRelPath(relClean)) return true;

    if (seen < opts.offset) {
      seen++;
      return true;
    }
    seen++;

    const col = obj.type === "match" ? obj.data?.submatches?.[0]?.start : undefined;
    const entry: ContentMatch = {
      kind: obj.type === "match" ? "match" : "context",
      path: relClean,
      line: lNum,
      ...(typeof col === "number" ? { column: col + 1 } : {}),
      text: lText.length > 500 ? `${lText.slice(0, 500)}…` : lText,
    };
    const entryBytes = Buffer.byteLength(JSON.stringify(entry));
    if (matches.length >= opts.limit || (matches.length > 0 && bytes + entryBytes > opts.byteCap)) {
      truncated = true;
      await reader.cancel().catch(() => {});
      try {
        proc.kill();
      } catch {
        // Process may have already exited.
      }
      return false;
    }
    matches.push(entry);
    bytes += entryBytes;
    return true;
  };

  let exitCode: number;
  let stderrText: string;
  try {
    outer: while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      remainder += decoder.decode(value, { stream: true });
      const lines = remainder.split(/\r?\n/);
      remainder = lines.pop() ?? "";
      for (const rawLine of lines) {
        if (!(await processLine(rawLine))) break outer;
      }
    }
    if (!truncated && remainder.trim()) {
      await processLine(remainder);
    }
  } finally {
    clearTimeout(timer);
    [exitCode, stderrText] = await Promise.all([
      proc.exited.catch(() => -1),
      stderrPromise.catch(() => ""),
    ]);
  }

  if (timedOut) {
    return { engine: "ripgrep", matches, truncated: true, error: `ripgrep timed out after ${opts.timeoutMs}ms` };
  }
  // ripgrep exit codes: 0 = matches found, 1 = no matches, 2 = error.
  if (!truncated && exitCode === 2) {
    const rawErr = stderrText.trim() || "ripgrep returned an error";
    const normalizedErr =
      opts.regex && /regex|parse error|unclosed|repetition|escape/i.test(rawErr) && !/^invalid regex/i.test(rawErr)
        ? `Invalid regex pattern: ${rawErr}`
        : rawErr;
    return {
      engine: "ripgrep",
      matches: [],
      truncated: false,
      error: normalizedErr,
    };
  }

  return {
    engine: "ripgrep",
    matches,
    truncated,
    ...(truncated ? { nextCursor: String(opts.offset + matches.length) } : {}),
  };
}

export async function searchContentFallback(
  repoRoot: string,
  baseAbs: string,
  opts: {
    query: string;
    regex: boolean;
    caseSensitive: boolean;
    glob?: string | undefined;
    context: number;
    includeIgnored: boolean;
    offset: number;
    limit: number;
    byteCap: number;
    maxFileBytes: number;
  },
): Promise<{ engine: "fallback"; matches: ContentMatch[]; truncated: boolean; nextCursor?: string; error?: string }> {
  let matcher: RegExp | null = null;
  if (opts.regex) {
    try {
      // bun-ignore TS100058
      matcher = new RegExp(opts.query, opts.caseSensitive ? "" : "i");
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return {
        engine: "fallback",
        matches: [],
        truncated: false,
        error: `Invalid regex pattern: ${detail}`,
      };
    }
  }
  const needle = opts.caseSensitive ? opts.query : opts.query.toLowerCase();
  const scanGlob = new Bun.Glob(opts.glob ?? "**/*");

  const matches: ContentMatch[] = [];
  let seen = 0;
  let bytes = 0;
  let truncated = false;

  for await (const match of scanGlob.scan({ cwd: baseAbs, dot: false, onlyFiles: true })) {
    if (!opts.includeIgnored && isIgnoredRelPath(match)) continue;
    let safeAbs: string;
    try {
      safeAbs = await resolveRepoPath(repoRoot, toRepoRelative(repoRoot, path.resolve(baseAbs, match)));
    } catch {
      continue;
    }
    const relClean = toRepoRelative(repoRoot, safeAbs).replaceAll("\\", "/");
    if (!opts.includeIgnored && isIgnoredRelPath(relClean)) continue;
    let st;
    try {
      st = await stat(safeAbs);
      if (!st.isFile() || st.size > opts.maxFileBytes) continue;
    } catch {
      continue;
    }
    let rawBytes: Uint8Array;
    try {
      rawBytes = new Uint8Array(await Bun.file(safeAbs).arrayBuffer());
    } catch {
      continue;
    }
    if (isLikelyBinary(rawBytes)) continue;
    const text = new TextDecoder("utf-8", { fatal: false }).decode(rawBytes);
    const lines = text.split(/\r?\n/);

    const emitLine = (idx: number, kind: "match" | "context"): boolean => {
      if (seen < opts.offset) {
        seen++;
        return true;
      }
      seen++;
      const lineText = lines[idx] ?? "";
      const entry: ContentMatch = {
        kind,
        path: relClean,
        line: idx + 1,
        text: lineText.length > 500 ? `${lineText.slice(0, 500)}…` : lineText,
      };
      const entryBytes = Buffer.byteLength(JSON.stringify(entry));
      if (matches.length >= opts.limit || (matches.length > 0 && bytes + entryBytes > opts.byteCap)) {
        truncated = true;
        return false;
      }
      matches.push(entry);
      bytes += entryBytes;
      return true;
    };

    const emitted = new Set<number>();
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i] ?? "";
      const hit = matcher
        ? matcher.test(lineText)
        : (opts.caseSensitive ? lineText : lineText.toLowerCase()).includes(needle);
      if (!hit) continue;

      const cStart = opts.context > 0 ? Math.max(0, i - opts.context) : i;
      const cEnd = opts.context > 0 ? Math.min(lines.length - 1, i + opts.context) : i;
      for (let j = cStart; j <= cEnd; j++) {
        if (emitted.has(j)) continue;
        emitted.add(j);
        if (!emitLine(j, j === i ? "match" : "context")) {
          return {
            engine: "fallback",
            matches,
            truncated: true,
            nextCursor: String(opts.offset + matches.length),
          };
        }
      }
    }
  }

  return { engine: "fallback", matches, truncated };
}

export function registerSearchTools(registerTool: ToolRegistrar, ctx: RepoContext, limits: AppLimits, exec: ToolExecContext): void {
  registerTool(
    "search_files",
    {
      description:
        "Search repo files by filename glob (`pattern`) or content (`query`, powered by ripgrep when installed) with literal/regex, glob filter, context lines, and cursor pagination. Read-only.",
      inputSchema: searchInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ pattern, query, regex, caseSensitive, glob, context, path: searchPath, maxResults, cursor, includeIgnored }) => {
      const started = Date.now();
      const summary = query
        ? `search text "${query.slice(0, 40)}" in ${searchPath}`
        : `search glob ${pattern ?? "**/*"} in ${searchPath}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "search_files", summary });
      try {
        if (!query && !pattern) {
          const msg = "Provide either `query` (content search) or `pattern` (filename glob search)";
          await auditTool(exec, ctx, "search_files", started, false, summary, msg);
          return textResult(msg, true);
        }

        const baseAbs = await resolveRepoPath(ctx.root, searchPath);
        const baseSt = await stat(baseAbs);
        if (!baseSt.isDirectory()) {
          await auditTool(exec, ctx, "search_files", started, false, summary, "Not a directory");
          return textResult(`Not a directory: ${searchPath}`, true);
        }

        const defaultMax = Math.max(1, limits.searchDefaultMaxResults ?? DEFAULT_MAX_RESULTS);
        const absoluteMax = Math.max(1, limits.searchAbsoluteMaxResults ?? ABSOLUTE_MAX_RESULTS);
        const limit = Math.min(maxResults ?? defaultMax, absoluteMax);
        const offsetRaw = cursor ? Number.parseInt(cursor, 10) : 0;
        const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0;
        const byteCap = limits.maxCmdOutputBytes;

        if (query) {
          const rgBin = getRgPath();
          const res = rgBin
            ? await searchContentWithRg(rgBin, ctx.root, baseAbs, {
                query,
                regex,
                caseSensitive,
                glob,
                context,
                includeIgnored,
                offset,
                limit,
                byteCap,
                timeoutMs: limits.cmdTimeoutMs,
                maxStderrBytes: limits.searchMaxStderrBytes,
              })
            : await searchContentFallback(ctx.root, baseAbs, {
                query,
                regex,
                caseSensitive,
                glob,
                context,
                includeIgnored,
                offset,
                limit,
                byteCap,
                maxFileBytes: limits.maxFileReadBytes,
              });

          if ("error" in res && res.error) {
            await auditTool(exec, ctx, "search_files", started, false, summary, res.error);
            return textResult(res.error, true);
          }

          await auditTool(exec, ctx, "search_files", started, true, summary);
          return textResult(
            JSON.stringify(
              {
                root: ctx.repoId,
                mode: "content",
                engine: res.engine,
                basePath: toRepoRelative(ctx.root, baseAbs).replaceAll("\\", "/"),
                query,
                count: res.matches.length,
                truncated: res.truncated,
                ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}),
                matches: res.matches,
              },
              null,
              2,
            ),
          );
        }

        const bunGlob = new Bun.Glob(pattern!);
        const matches: Array<Record<string, unknown>> = [];
        let seen = 0;
        let bytes = 0;
        let truncated = false;

        for await (const match of bunGlob.scan({ cwd: baseAbs, dot: false, onlyFiles: false })) {
          if (!includeIgnored && isIgnoredRelPath(match)) continue;
          const absCandidate = path.resolve(baseAbs, match);
          let safeAbs: string;
          try {
            safeAbs = await resolveRepoPath(ctx.root, toRepoRelative(ctx.root, absCandidate));
          } catch {
            continue;
          }
          const relClean = toRepoRelative(ctx.root, safeAbs).replaceAll("\\", "/");
          if (!includeIgnored && isIgnoredRelPath(relClean)) continue;

          if (seen < offset) {
            seen++;
            continue;
          }
          seen++;

          let entry: Record<string, unknown>;
          try {
            const st = await stat(safeAbs);
            entry = {
              path: relClean,
              type: st.isDirectory() ? "directory" : st.isFile() ? "file" : "other",
              size: st.size,
            };
          } catch {
            entry = { path: relClean, type: "unknown" };
          }

          const lineBytes = Buffer.byteLength(JSON.stringify(entry));
          if (matches.length >= limit || (matches.length > 0 && bytes + lineBytes > byteCap)) {
            truncated = true;
            break;
          }
          matches.push(entry);
          bytes += lineBytes;
        }

        await auditTool(exec, ctx, "search_files", started, true, summary);
        return textResult(
          JSON.stringify(
            {
              root: ctx.repoId,
              mode: "glob",
              basePath: toRepoRelative(ctx.root, baseAbs).replaceAll("\\", "/"),
              pattern,
              count: matches.length,
              truncated,
              ...(truncated ? { nextCursor: String(offset + matches.length) } : {}),
              matches,
            },
            null,
            2,
          ),
        );
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "search_files", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}
