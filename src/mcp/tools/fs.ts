import { createHash } from "node:crypto";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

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
  const parts = relPath.split(/[\\/]+/);
  return parts.some((p) => DEFAULT_IGNORED_SEGMENTS.has(p));
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { AppLimits, RepoContext } from "../../types.ts";
import { PathAccessError, resolveRepoPath, toRepoRelative } from "../../security/paths.ts";
import type { ToolExecContext } from "./index.ts";
import { redactString } from "../../security/redact.ts";

const readBatchInputSchema = z.object({
  paths: z
    .array(z.string().min(1))
    .min(1)
    .max(64)
    .describe("Repo-relative file paths to read"),
});

const manageInputSchema = z.object({
  action: z.enum(["list", "stat"]).describe("Read-only filesystem action"),
  path: z.string().default(".").describe("Repo-relative path"),
  glob: z.string().optional().describe("Optional glob filter for list action (e.g. **/*.ts)"),
  maxEntries: z.number().int().positive().max(5000).optional().describe("Max entries to return for list"),
  includeIgnored: z.boolean().default(false).describe("Include node_modules, .git, dist, build, etc."),
});

const manageWriteInputSchema = z.object({
  action: z.enum(["mkdir", "rename", "delete"]).describe("Mutating filesystem action"),
  path: z.string().min(1).describe("Repo-relative path"),
  newPath: z.string().optional().describe("Target repo-relative path for rename"),
  recursive: z.boolean().default(false).describe("Allow recursive delete for non-empty directories"),
});

const writeBatchInputSchema = z.object({
  files: z
    .array(
      z.object({
        path: z.string().min(1).describe("Repo-relative file path"),
        content: z.string().describe("File content to write"),
      }),
    )
    .min(1)
    .max(64)
    .describe("Files to write"),
});

const editFileInputSchema = z.object({
  path: z.string().min(1).describe("Repo-relative file path"),
  target: z.string().min(1).describe("Exact text to find"),
  replacement: z.string().describe("Replacement text"),
  replaceAll: z.boolean().default(false).describe("Replace all occurrences instead of only the first"),
  expectedSha256: z.string().optional().describe("Optional SHA-256 hex guard to prevent overwriting concurrent edits"),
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

async function readOneFile(
  root: string,
  relativePath: string,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  try {
    const abs = await resolveRepoPath(root, relativePath);
    const st = await stat(abs);
    if (!st.isFile()) {
      return { path: relativePath, ok: false, error: "Not a file" };
    }
    if (st.size > maxBytes) {
      return {
        path: relativePath,
        ok: false,
        error: `File too large (${st.size} bytes > max ${maxBytes})`,
        size: st.size,
      };
    }
    const text = await Bun.file(abs).text();
    return { path: relativePath, ok: true, size: st.size, content: text };
  } catch (err) {
    return { path: relativePath, ok: false, error: asErrorMessage(err) };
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
      // Jail each matched path (glob could return weird segments).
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

export function registerFsTools(server: McpServer, ctx: RepoContext, limits: AppLimits, exec: ToolExecContext): void {
  server.registerTool(
    "fs_read_batch",
    {
      description:
        "Read one or more text files from the repo (read-only). Paths are relative to the repo root.",
      inputSchema: readBatchInputSchema,
    },
    async ({ paths }) => {
      const started = Date.now();
      const summary = `read ${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ` (+${paths.length - 3})` : ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "fs_read_batch", summary });
      try {
        const results = await Promise.all(
          paths.map((p) => readOneFile(ctx.root, p, limits.maxFileReadBytes)),
        );
        const ok = results.every((r) => r.ok === true);
        await auditTool(exec, ctx, "fs_read_batch", started, ok, summary, ok ? undefined : "one or more reads failed");
        return textResult(JSON.stringify({ results }, null, 2));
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
        const msg = asErrorMessage(err);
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
        "Write one or more text files in the repo. Paths are relative to the repo root. Mutating; unavailable on read-only routes.",
      inputSchema: writeBatchInputSchema,
    },
    async ({ files }) => {
      const started = Date.now();
      const summary = `write ${files.slice(0, 3).map((f) => f.path).join(", ")}${files.length > 3 ? ` (+${files.length - 3})` : ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "fs_write_batch", summary });
      const results: Array<Record<string, unknown>> = [];
      try {
        for (const file of files) {
          try {
            const size = Buffer.byteLength(file.content, "utf8");
            if (size > limits.maxFileWriteBytes) {
              results.push({ path: file.path, ok: false, error: `Content too large (${size} bytes > max ${limits.maxFileWriteBytes})` });
              continue;
            }
            const abs = await resolveRepoPath(ctx.root, file.path);
            const relClean = toRepoRelative(ctx.root, abs).replaceAll("\\", "/");
            const existingFile = Bun.file(abs);
            const existed = await existingFile.exists();
            let originalContent = "";
            if (existed) {
              try {
                if (existingFile.size <= limits.maxFileReadBytes) {
                  originalContent = await existingFile.text();
                }
              } catch {
                // ignore snapshot read error
              }
            }
            const snap = exec.snapshots
              ? await exec.snapshots.save({ repoId: ctx.repoId, relPath: relClean, existed, originalContent })
              : undefined;
            await Bun.write(abs, file.content);
            if (exec.events) {
              let diff = "";
              try {
                diff = Bun.diff.createPatch(originalContent, file.content);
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
            results.push({ path: relClean, ok: true, bytes: size });
          } catch (err) {
            results.push({ path: file.path, ok: false, error: asErrorMessage(err) });
          }
        }
        const ok = results.every((r) => r.ok === true);
        await auditTool(exec, ctx, "fs_write_batch", started, ok, summary, ok ? undefined : "one or more writes failed");
        return textResult(JSON.stringify({ results }, null, 2), !ok);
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
        "Replace an exact target string in a file (first match by default, or all with replaceAll:true). Supports optional expectedSha256 concurrency check. Mutating; unavailable on read-only routes.",
      inputSchema: editFileInputSchema,
    },
    async ({ path: relPath, target, replacement, replaceAll, expectedSha256 }) => {
      const started = Date.now();
      const summary = `edit ${relPath}${replaceAll ? " (all)" : ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "fs_edit_file", summary });
      try {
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
        const original = await Bun.file(abs).text();
        if (expectedSha256) {
          const actualHash = sha256Hex(original);
          if (actualHash.toLowerCase() !== expectedSha256.trim().toLowerCase()) {
            const msg = `SHA-256 mismatch (expected ${expectedSha256.slice(0, 12)}, got ${actualHash.slice(0, 12)})`;
            await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
            return textResult(msg, true);
          }
        }
        const matchCount = original.split(target).length - 1;
        if (matchCount === 0) {
          await auditTool(exec, ctx, "fs_edit_file", started, false, summary, "Target not found");
          return textResult("Target not found", true);
        }
        const next = replaceAll
          ? original.replaceAll(target, () => replacement)
          : original.replace(target, () => replacement);
        const replacements = replaceAll ? matchCount : 1;
        const nextBytes = Buffer.byteLength(next, "utf8");
        if (nextBytes > limits.maxFileWriteBytes) {
          const msg = `Edited content too large (${nextBytes} bytes > max ${limits.maxFileWriteBytes})`;
          await auditTool(exec, ctx, "fs_edit_file", started, false, summary, msg);
          return textResult(msg, true);
        }
        const relClean = toRepoRelative(ctx.root, abs).replaceAll("\\", "/");
        const snap = exec.snapshots
          ? await exec.snapshots.save({ repoId: ctx.repoId, relPath: relClean, existed: true, originalContent: original })
          : undefined;
        await Bun.write(abs, next);

        let diff = "";
        try {
          diff = Bun.diff.createPatch(original, next);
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
            ...(snap ? { snapshotId: snap.id } : {}),
            bytes: nextBytes,
          });
        }

        await auditTool(exec, ctx, "fs_edit_file", started, true, summary);
        return textResult(
          JSON.stringify(
            {
              ok: true,
              path: relClean,
              bytes: nextBytes,
              matchCount,
              replacements,
              sha256: sha256Hex(next),
              ...(matchCount > 1 && !replaceAll ? { warning: `Target matched ${matchCount} times; only first replaced.` } : {}),
              ...(diff ? { diff } : {}),
            },
            null,
            2,
          ),
        );
      } catch (err) {
        const msg = asErrorMessage(err);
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
        "Mutating filesystem operations for the repo: mkdir, rename, or delete. Paths are relative to the repo root. Unavailable on read-only routes.",
      inputSchema: manageWriteInputSchema,
    },
    async ({ action, path: targetPath, newPath, recursive }) => {
      const started = Date.now();
      const summary = `${action} ${targetPath}${newPath ? ` -> ${newPath}` : ""}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "fs_manage_write", summary });
      try {
        const abs = await resolveRepoPath(ctx.root, targetPath);
        const relClean = toRepoRelative(ctx.root, abs).replaceAll("\\", "/");
        if (relClean === "." && action !== "mkdir") {
          const msg = `Cannot ${action} repo root`;
          await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
          return textResult(msg, true);
        }

        if (action === "mkdir") {
          await mkdir(abs, { recursive: true });
          await auditTool(exec, ctx, "fs_manage_write", started, true, summary);
          return textResult(JSON.stringify({ ok: true, action, path: relClean }, null, 2));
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

        // delete
        const st = await stat(abs);
        let snapId: string | undefined;
        if (st.isFile() && st.size <= limits.maxFileReadBytes && exec.snapshots) {
          const original = await Bun.file(abs).text().catch(() => "");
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
        await rm(abs, { recursive: st.isDirectory() ? recursive : false });
        await auditTool(exec, ctx, "fs_manage_write", started, true, summary);
        return textResult(JSON.stringify({ ok: true, action, path: relClean, ...(snapId ? { snapshotId: snapId } : {}) }, null, 2));
      } catch (err) {
        const msg = asErrorMessage(err);
        await auditTool(exec, ctx, "fs_manage_write", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}
