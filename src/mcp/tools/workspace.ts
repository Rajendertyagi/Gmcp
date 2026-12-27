import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { AppLimits, RepoContext } from "../../types.ts";
import { resolveRepoPath, toRepoRelative } from "../../security/paths.ts";
import type { ToolExecContext } from "./index.ts";
import {
  DEFAULT_IGNORED_SEGMENTS,
  asErrorMessage,
  auditTool,
  isIgnoredRelPath,
  textResult,
} from "./shared.ts";

const workspaceSpecSchema = z.object({
  path: z.string().default(".").describe("Repo-relative directory or file path to inspect (default '.')"),
  glob: z.string().optional().describe("Optional glob filter when inspecting a directory (e.g. **/*.ts)"),
  maxDepth: z.number().int().min(1).max(6).default(2).describe("Maximum directory tree depth"),
  maxEntries: z.number().int().min(1).max(1000).default(200).describe("Maximum tree entries to return"),
  includeIgnored: z.boolean().default(false).describe("Include node_modules, .git, dist, build, etc."),
});

const sidecarGuideSchema = z.object({});

interface GitMeta {
  isGit: boolean;
  kind: "directory" | "file" | null;
  gitDir?: string;
  branch?: string;
  head?: string;
}

async function detectGitMeta(repoRoot: string): Promise<GitMeta> {
  const dotGit = path.join(repoRoot, ".git");
  let st;
  try {
    st = await stat(dotGit);
  } catch {
    return { isGit: false, kind: null };
  }

  let kind: "directory" | "file";
  let gitDir = dotGit;
  if (st.isDirectory()) {
    kind = "directory";
  } else if (st.isFile()) {
    kind = "file";
    try {
      const content = (await Bun.file(dotGit).text()).trim();
      const m = content.match(/^gitdir:\s*(.+)$/i);
      if (m && m[1]) {
        gitDir = path.resolve(repoRoot, m[1].trim());
      }
    } catch {
      return { isGit: true, kind };
    }
  } else {
    return { isGit: false, kind: null };
  }

  let branch: string | undefined;
  let head: string | undefined;
  try {
    // Worktrees store shared refs in commondir.
    let commonDir = gitDir;
    const commonFile = Bun.file(path.join(gitDir, "commondir"));
    if (await commonFile.exists()) {
      const relCommon = (await commonFile.text()).trim();
      if (relCommon) commonDir = path.resolve(gitDir, relCommon);
    }

    const headRaw = (await Bun.file(path.join(gitDir, "HEAD")).text()).trim();
    if (headRaw.startsWith("ref:")) {
      const ref = headRaw.slice(4).trim();
      branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      for (const base of commonDir === gitDir ? [gitDir] : [gitDir, commonDir]) {
        const refFile = Bun.file(path.join(base, ref));
        if (await refFile.exists()) {
          head = (await refFile.text()).trim().slice(0, 12);
          break;
        }
      }
      if (!head) {
        for (const base of commonDir === gitDir ? [gitDir] : [gitDir, commonDir]) {
          const packed = Bun.file(path.join(base, "packed-refs"));
          if (!(await packed.exists())) continue;
          const packedText = await packed.text();
          for (const line of packedText.split(/\r?\n/)) {
            if (!line || line.startsWith("#") || line.startsWith("^")) continue;
            const [sha, refName] = line.trim().split(/\s+/);
            if (refName === ref && sha && /^[0-9a-f]{7,40}$/i.test(sha)) {
              head = sha.slice(0, 12);
              break;
            }
          }
          if (head) break;
        }
      }
    } else if (/^[0-9a-f]{7,40}$/i.test(headRaw)) {
      head = headRaw.slice(0, 12);
      branch = "(detached)";
    }
  } catch {
    // HEAD unreadable (e.g., unusual worktree layout)
  }

  return {
    isGit: true,
    kind,
    ...(branch ? { branch } : {}),
    ...(head ? { head } : {}),
  };
}

interface TreeEntry {
  path: string;
  name: string;
  type: "directory" | "file" | "other";
  depth: number;
  size?: number;
}

async function scanTree(
  repoRoot: string,
  startAbs: string,
  maxDepth: number,
  maxEntries: number,
  includeIgnored: boolean,
): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
  const entries: TreeEntry[] = [];
  let truncated = false;

  const walk = async (dirAbs: string, depth: number): Promise<void> => {
    if (depth > maxDepth || truncated) return;
    let dirents;
    try {
      dirents = await readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    for (const d of dirents) {
      if (entries.length >= maxEntries) {
        truncated = true;
        return;
      }
      if (!includeIgnored && DEFAULT_IGNORED_SEGMENTS.has(d.name)) continue;
      const childAbs = path.join(dirAbs, d.name);
      let safeAbs: string;
      try {
        safeAbs = await resolveRepoPath(repoRoot, path.relative(repoRoot, childAbs));
      } catch {
        continue;
      }
      const relClean = toRepoRelative(repoRoot, safeAbs).replaceAll("\\", "/");
      const type: TreeEntry["type"] = d.isDirectory() ? "directory" : d.isFile() ? "file" : "other";
      const entry: TreeEntry = { path: relClean, name: d.name, type, depth };
      if (type === "file") {
        try {
          entry.size = (await stat(safeAbs)).size;
        } catch {
          // ignore
        }
      }
      entries.push(entry);
      if (type === "directory" && depth < maxDepth) {
        await walk(safeAbs, depth + 1);
      }
    }
  };

  await walk(startAbs, 1);
  return { entries, truncated };
}

export function registerWorkspaceTools(
  server: McpServer,
  ctx: RepoContext,
  limits: AppLimits,
  exec: ToolExecContext,
): void {
  server.registerTool(
    "workspace_spec",
    {
      description:
        "Inspect the workspace root summary, bounded directory tree (optional glob filter), single-file stat metadata, Git metadata (supports .git directory or worktree/submodule file), policy flags, and active server limits. Read-only.",
      inputSchema: workspaceSpecSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ path: targetPath, glob, maxDepth, maxEntries, includeIgnored }) => {
      const started = Date.now();
      const summary = `workspace_spec ${targetPath}${glob ? ` (${glob})` : ""} depth=${maxDepth}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "workspace_spec", summary });
      try {
        const abs = await resolveRepoPath(ctx.root, targetPath);
        const st = await stat(abs);
        const basePath = toRepoRelative(ctx.root, abs).replaceAll("\\", "/");
        const git = await detectGitMeta(ctx.root);

        if (!st.isDirectory()) {
          const payload = {
            repoId: ctx.repoId,
            rootPath: path.resolve(ctx.root),
            basePath,
            platform: process.platform,
            profile: ctx.profile,
            permissions: {
              readOnly: ctx.readOnly,
              allowWrite: ctx.allowWrite,
              allowShell: ctx.allowShell,
              pausedWrites: Boolean(ctx.pausedWrites),
            },
            git,
            limits,
            target: {
              path: basePath,
              type: st.isFile() ? "file" : "other",
              size: st.size,
              mtimeMs: st.mtimeMs,
              ctimeMs: st.ctimeMs,
            },
            treeCount: 0,
            truncated: false,
            tree: [],
          };
          await auditTool(exec, ctx, "workspace_spec", started, true, summary);
          return textResult(JSON.stringify(payload, null, 2));
        }

        let tree: { entries: TreeEntry[]; truncated: boolean };
        if (glob) {
          const entries: TreeEntry[] = [];
          let truncated = false;
          const g = new Bun.Glob(glob);
          for await (const match of g.scan({ cwd: abs, dot: false, onlyFiles: false })) {
            if (!includeIgnored && isIgnoredRelPath(match)) continue;
            let safeAbs: string;
            try {
              safeAbs = await resolveRepoPath(ctx.root, path.relative(ctx.root, path.join(abs, match)));
            } catch {
              continue;
            }
            const relClean = toRepoRelative(ctx.root, safeAbs).replaceAll("\\", "/");
            if (!includeIgnored && isIgnoredRelPath(relClean)) continue;
            if (entries.length >= maxEntries) {
              truncated = true;
              break;
            }
            try {
              const childSt = await stat(safeAbs);
              entries.push({
                path: relClean,
                name: path.basename(safeAbs),
                type: childSt.isDirectory() ? "directory" : childSt.isFile() ? "file" : "other",
                depth: match.split(/[\\/]+/).length,
                ...(childSt.isFile() ? { size: childSt.size } : {}),
              });
            } catch {
              // skip disappearing entry
            }
          }
          tree = { entries, truncated };
        } else {
          tree = await scanTree(ctx.root, abs, maxDepth, maxEntries, includeIgnored);
        }

        const payload = {
          repoId: ctx.repoId,
          rootPath: path.resolve(ctx.root),
          basePath,
          platform: process.platform,
          profile: ctx.profile,
          permissions: {
            readOnly: ctx.readOnly,
            allowWrite: ctx.allowWrite,
            allowShell: ctx.allowShell,
            pausedWrites: Boolean(ctx.pausedWrites),
          },
          git,
          limits,
          target: {
            path: basePath,
            type: "directory",
            size: st.size,
            mtimeMs: st.mtimeMs,
            ctimeMs: st.ctimeMs,
          },
          treeCount: tree.entries.length,
          truncated: tree.truncated,
          tree: tree.entries,
        };
        await auditTool(exec, ctx, "workspace_spec", started, true, summary);
        return textResult(JSON.stringify(payload, null, 2));
      } catch (err) {
        const msg = asErrorMessage(err, targetPath);
        await auditTool(exec, ctx, "workspace_spec", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );

  server.registerTool(
    "sidecar_guide",
    {
      description:
        "Return active workspace capabilities, limits, permission gates, and recommended tool workflows. Read-only.",
      inputSchema: sidecarGuideSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const started = Date.now();
      const summary = "sidecar_guide";
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "sidecar_guide", summary });
      try {
        const canWrite = !ctx.readOnly && ctx.allowWrite && !ctx.pausedWrites;
        const canShell = !ctx.readOnly && ctx.allowShell && !ctx.pausedWrites;
        const guide = {
          repoId: ctx.repoId,
          profile: ctx.profile,
          capabilities: {
            read: true,
            write: canWrite,
            shell: canShell,
            readOnlyRoute: ctx.readOnly,
            pausedWrites: Boolean(ctx.pausedWrites),
          },
          limits,
          workflows: [
            "Orient: call workspace_spec (depth=2) to map the repo, Git branch, and active limits.",
            "Locate: use search_files with `query` (ripgrep content search) or `pattern` (glob filenames).",
            "Understand: call fs_outline on large files to get symbol line ranges before reading slices.",
            "Read: call fs_read_batch with startLine/endLine or cursor; keep sha256 and N:hh line IDs for safe edits.",
            "Edit: use fs_edit_file with N:hh line IDs or unique target text, expectedSha256, and dryRun:true when unsure.",
            "Verify: inspect changes with git_status / git_diff (or run_cmd / edit verify when shell is enabled).",
          ],
          notes: [
            "All paths must be repo-relative; traversal, UNC, and alternate data streams are rejected.",
            "Use workspace_spec for directory listing/glob/stat; fs_manage is the write-only tool (mkdir/copy/rename/delete/zip).",
            "fs_edit_file preserves original UTF-8 BOM and CRLF/LF line endings and saves pre-edit snapshots.",
            "fs_write_batch supports mode: overwrite | create | append, expectedExists, expectedSha256, and operationId.",
          ],
        };
        await auditTool(exec, ctx, "sidecar_guide", started, true, summary);
        return textResult(JSON.stringify(guide, null, 2));
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}
