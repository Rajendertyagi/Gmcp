import { stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { AppLimits, RepoContext } from "../../types.ts";
import { PathAccessError, resolveRepoPath, toRepoRelative } from "../../security/paths.ts";
import { redactString } from "../../security/redact.ts";
import type { ToolExecContext } from "./index.ts";

const DEFAULT_MAX_RESULTS = 500;
const ABSOLUTE_MAX_RESULTS = 5000;
const DEFAULT_IGNORED_SEGMENTS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".turbo",
  "coverage",
  "__pycache__",
  ".venv",
]);

function isIgnoredRelPath(relPath: string): boolean {
  return relPath.split(/[\\/]+/).some((p) => DEFAULT_IGNORED_SEGMENTS.has(p));
}

const searchInputSchema = z.object({
  pattern: z.string().min(1).describe("Glob pattern to match files, e.g. **/*.ts"),
  path: z.string().default(".").describe("Repo-relative directory to search within"),
  maxResults: z
    .number()
    .int()
    .positive()
    .max(5000)
    .optional()
    .describe("Maximum number of matches to return"),
  includeIgnored: z.boolean().default(false).describe("Include node_modules, .git, dist, build, etc."),
});

type TextContent = { type: "text"; text: string };
type ToolResult = { content: TextContent[]; isError?: boolean };

function textResult(text: string, isError = false): ToolResult {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

function asErrorMessage(err: unknown): string {
  const raw =
    err instanceof PathAccessError ? err.message :
    err instanceof Error ? err.message :
    String(err);
  return redactString(raw);
}

async function auditTool(
  exec: ToolExecContext,
  ctx: RepoContext,
  tool: string,
  startedAt: number,
  ok: boolean,
  summary: string,
  error?: string,
): Promise<void> {
  const durationMs = Date.now() - startedAt;
  const safeError = error ? redactString(error) : undefined;
  const safeSummary = redactString(summary);
  exec.events?.recordTool({
    requestId: exec.requestId,
    repoId: ctx.repoId,
    tool,
    summary: safeSummary,
    ok,
    durationMs,
    ...(safeError ? { error: safeError } : {}),
  });
  try {
    await exec.audit?.append({
      ts: new Date().toISOString(),
      requestId: exec.requestId,
      event: "tool_call",
      repoId: ctx.repoId,
      tool,
      summary: safeSummary,
      ok,
      durationMs,
      ...(safeError ? { error: safeError } : {}),
    });
  } catch {
    // Audit failures must not break tool execution.
  }
}

export function registerSearchTools(server: McpServer, ctx: RepoContext, limits: AppLimits, exec: ToolExecContext): void {
  server.registerTool(
    "search_files",
    {
      description:
        "Search for files in the repo using a glob pattern. Returns repo-relative paths. Read-only.",
      inputSchema: searchInputSchema,
    },
    async ({ pattern, path: searchPath, maxResults, includeIgnored }) => {
      const started = Date.now();
      const summary = `search ${pattern} in ${searchPath}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "search_files", summary });
      try {
        const baseAbs = await resolveRepoPath(ctx.root, searchPath);
        const baseSt = await stat(baseAbs);
        if (!baseSt.isDirectory()) {
          await auditTool(exec, ctx, "search_files", started, false, summary, "Not a directory");
          return textResult(`Not a directory: ${searchPath}`, true);
        }

        const cap = Math.min(maxResults ?? DEFAULT_MAX_RESULTS, ABSOLUTE_MAX_RESULTS);
        const byteCap = limits.maxCmdOutputBytes;
        const glob = new Bun.Glob(pattern);

        const matches: Array<Record<string, unknown>> = [];
        let bytes = 0;
        let truncated = false;

        for await (const match of glob.scan({ cwd: baseAbs, dot: false, onlyFiles: false })) {
          if (!includeIgnored && isIgnoredRelPath(match)) continue;
          const absCandidate = path.resolve(baseAbs, match);
          let safeAbs: string;
          try {
            safeAbs = await resolveRepoPath(ctx.root, path.relative(ctx.root, absCandidate));
          } catch {
            continue; // skip anything escaping jail
          }
          const relClean = toRepoRelative(ctx.root, safeAbs).replaceAll("\\", "/");
          if (!includeIgnored && isIgnoredRelPath(relClean)) continue;

          let entry: Record<string, unknown>;
          try {
            const st = await stat(safeAbs);
            entry = {
              path: toRepoRelative(ctx.root, safeAbs).replaceAll("\\", "/"),
              type: st.isDirectory() ? "directory" : st.isFile() ? "file" : "other",
              size: st.size,
            };
          } catch {
            entry = {
              path: toRepoRelative(ctx.root, safeAbs).replaceAll("\\", "/"),
              type: "unknown",
            };
          }

          const lineBytes = Buffer.byteLength(JSON.stringify(entry));
          if (bytes + lineBytes > byteCap || matches.length >= cap) {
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
              basePath: toRepoRelative(ctx.root, baseAbs).replaceAll("\\", "/"),
              pattern,
              count: matches.length,
              truncated,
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
