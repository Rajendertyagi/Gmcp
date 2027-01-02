import { readdir, rename, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { BackupRestoreError } from "../store/backup.ts";
import { toRepoContext } from "../repos/registry.ts";
import { PathAccessError, resolveRepoPath, toRepoRelative } from "../security/paths.ts";
import { BodyTooLargeError, readJsonCapped } from "./request-body.ts";
import { withWindowsRetry } from "../store/fs-durable.ts";
import { withPathLocks } from "../store/file-lock.ts";
import {
  DEFAULT_STAT_CONCURRENCY,
  FileOpError,
  mapWithConcurrency,
  readRepoTextFile,
  revertRepoSnapshot,
  runUnderMaintenanceLease,
  writeRepoTextFile,
} from "../store/file-ops.ts";
import {
  executeFsManage,
  findUniqueDuplicatePath,
  validateEntryName,
} from "../mcp/tools/fs.ts";
import { revealPathInExplorer } from "../mcp/tools/panel.ts";
import { isDirectLoopback } from "./loopback.ts";
import { json, param, type AdminV2Context, type RouteMap } from "./admin-v2-shared.ts";

async function listWindowsDrives(): Promise<string[]> {
  if (process.platform !== "win32") return ["/"];
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const found: string[] = [];
  for (const ch of letters) {
    const drive = `${ch}:\\`;
    try {
      const st = await stat(drive);
      if (st.isDirectory()) found.push(drive);
    } catch {
      // drive not present
    }
  }
  return found;
}

function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return s || "repo";
}

async function detectRepoHints(dir: string): Promise<{ isGit: boolean; hasPackageJson: boolean; hasPyproject: boolean }> {
  const check = async (name: string) => {
    try {
      await stat(path.join(dir, name));
      return true;
    } catch {
      return false;
    }
  };
  const [isGit, hasPackageJson, hasPyproject] = await Promise.all([
    check(".git"),
    check("package.json"),
    check("pyproject.toml"),
  ]);
  return { isGit, hasPackageJson, hasPyproject };
}

const repoFilesManageSchema = z.object({
  action: z.enum(["create", "mkdir", "rename", "duplicate", "delete", "reveal"]),
  path: z.string().min(1),
  newPath: z.string().min(1).optional(),
  recursive: z.boolean().optional(),
});

const repoFileSaveSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  expectedSha256: z.string().min(1).optional(),
  expectedExists: z.boolean().optional(),
  force: z.boolean().optional(),
});

const repoSnapshotRevertSchema = z.object({
  expectedCurrentSha256: z.string().min(1).optional(),
  expectedCurrentExists: z.boolean().optional(),
  force: z.boolean().optional(),
});

export function createAdminFilesRoutes(ctx: AdminV2Context): RouteMap {
  const fsBrowse = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const url = new URL(req.url);
    const rawPath = url.searchParams.get("path")?.trim() ?? "";

    if (!rawPath) {
      const drives = await listWindowsDrives();
      return json({
        ok: true,
        current: "",
        parent: null,
        entries: drives.map((d) => ({ name: d, path: d, type: "drive" })),
      });
    }

    const resolved = path.resolve(rawPath);
    try {
      const st = await stat(resolved);
      if (!st.isDirectory()) return json({ ok: false, error: "Not a directory" }, 400);
      const dirents = await readdir(resolved, { withFileTypes: true });
      const entries = dirents
        .filter((d) => d.isDirectory())
        .map((d) => ({
          name: d.name,
          path: path.join(resolved, d.name),
          type: "directory" as const,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));

      const parentDir = path.dirname(resolved);
      const parent = parentDir === resolved ? "" : parentDir;
      const hints = await detectRepoHints(resolved);
      const baseName = path.basename(resolved) || resolved;
      return json({
        ok: true,
        current: resolved,
        parent,
        suggestedName: baseName,
        suggestedId: slugify(baseName),
        hints,
        entries,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return json({ ok: false, error: msg }, 400);
    }
  };

  const fsPickNative = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    if (process.platform !== "win32") {
      return json({ ok: false, error: "Native folder dialog is only supported on Windows" }, 501);
    }
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms;",
      "$owner = New-Object System.Windows.Forms.Form;",
      "$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.Opacity = 0;",
      "$d = New-Object System.Windows.Forms.FolderBrowserDialog;",
      "$d.Description = 'Select a repository folder for GMcp';",
      "try { if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath } } finally { $d.Dispose(); $owner.Dispose() }",
    ].join(" ");
    try {
      const proc = Bun.spawn(["powershell", "-NoProfile", "-STA", "-Command", script], {
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // ignore
        }
      }, 60_000);
      const [stdout, exitCode] = await Promise.all([
        new Response(proc.stdout).text().catch(() => ""),
        proc.exited.catch(() => -1),
      ]);
      clearTimeout(timer);
      const selected = stdout.trim();
      if (exitCode !== 0 || !selected) {
        return json({ ok: true, cancelled: true });
      }
      const resolved = path.resolve(selected);
      const hints = await detectRepoHints(resolved);
      const baseName = path.basename(resolved) || resolved;
      return json({
        ok: true,
        cancelled: false,
        path: resolved,
        suggestedName: baseName,
        suggestedId: slugify(baseName),
        hints,
      });
    } catch (err) {
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  };

  const repoFiles = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await ctx.deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);

    const url = new URL(req.url);
    const rel = url.searchParams.get("path")?.trim() || ".";
    try {
      const root = path.resolve(repo.path);
      const abs = await resolveRepoPath(root, rel);
      const st = await stat(abs);
      if (!st.isDirectory()) return json({ ok: false, error: "Not a directory" }, 400);
      const dirents = await readdir(abs, { withFileTypes: true });
      const entries = await mapWithConcurrency(
        dirents.slice(0, 500),
        DEFAULT_STAT_CONCURRENCY,
        async (d) => {
          const childAbs = path.join(abs, d.name);
          const relPath = toRepoRelative(root, childAbs).replaceAll("\\", "/");
          let size = 0;
          let mtimeMs = 0;
          try {
            const cst = await stat(childAbs);
            size = cst.size;
            mtimeMs = cst.mtimeMs;
          } catch {
            // ignore vanishing entries
          }
          return {
            name: d.name,
            path: relPath,
            type: d.isDirectory() ? "directory" : d.isFile() ? "file" : "other",
            size,
            mtimeMs,
          };
        },
      );
      entries.sort((a, b) => {
        if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      return json({
        ok: true,
        repoId,
        path: toRepoRelative(root, abs).replaceAll("\\", "/"),
        entries,
      });
    } catch (err) {
      if (err instanceof PathAccessError) return json({ ok: false, error: err.message }, 403);
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  };

  const repoFilePreview = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await ctx.deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);

    const url = new URL(req.url);
    const rel = url.searchParams.get("path")?.trim();
    if (!rel) return json({ ok: false, error: "Missing path query param" }, 400);
    try {
      const root = path.resolve(repo.path);
      const maxPreview = Math.min(
        ctx.deps.config.limits.maxFileReadBytes,
        Math.max(524_288, ctx.deps.config.limits.maxEditableFileBytes),
      );
      const fileState = await readRepoTextFile({ root, relPath: rel, maxBytes: maxPreview });
      return json({
        ok: true,
        repoId,
        path: fileState.relClean,
        size: fileState.size,
        isBinary: fileState.isBinary,
        sha256: fileState.sha256,
        content: fileState.decoded?.content ?? "",
        ...(fileState.decoded
          ? { encoding: fileState.decoded.encoding, hasBom: fileState.decoded.hasBom, eol: fileState.decoded.eol }
          : {}),
        ...(fileState.decodeError ? { decodeError: fileState.decodeError } : {}),
      });
    } catch (err) {
      if (err instanceof PathAccessError) return json({ ok: false, error: err.message }, 403);
      if (err instanceof FileOpError) {
        const status = err.code === "FILE_TOO_LARGE" ? 413 : err.code === "NOT_FOUND" ? 404 : 400;
        return json({ ok: false, code: err.code, error: err.message, ...(err.conflict ? { ...err.conflict } : {}) }, status);
      }
      const code = (err as { code?: string }).code;
      if (code === "ENOENT") return json({ ok: false, exists: false, error: `Not found: ${rel}` }, 404);
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  };

  const repoFilesManage = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await ctx.deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);

    let rawBody: unknown;
    try {
      rawBody = await readJsonCapped(req, ctx.deps.config.limits.maxJsonBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return json({ ok: false, code: "BODY_TOO_LARGE", error: "Request body too large" }, 413);
      }
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const parsed = repoFilesManageSchema.safeParse(rawBody);
    if (!parsed.success) {
      return json({ ok: false, error: parsed.error.issues[0]?.message ?? "Invalid file manage payload" }, 400);
    }
    const { action, path: targetPath, newPath, recursive } = parsed.data;
    const root = path.resolve(repo.path);

    if (action === "reveal") {
      if (!isDirectLoopback(req)) {
        return json({ ok: false, error: "Reveal in Explorer is only allowed from localhost" }, 403);
      }
      try {
        const abs = await resolveRepoPath(root, targetPath);
        const relClean = toRepoRelative(root, abs).replaceAll("\\", "/");
        await stat(abs);
        const res = await revealPathInExplorer(abs);
        await ctx.deps.audit.append({
          ts: new Date().toISOString(),
          requestId: Bun.randomUUIDv7(),
          event: "admin_file_manage",
          repoId: repo.id,
          tool: "admin_file_manage",
          readOnly: true,
          ok: res.ok,
          durationMs: 0,
          summary: `reveal ${relClean}`,
          ...(res.error ? { error: res.error } : {}),
        });
        if (!res.ok) return json({ ok: false, error: res.error ?? "Failed to reveal path" }, 500);
        return json({ ok: true, action, path: relClean });
      } catch (err) {
        if (err instanceof PathAccessError) return json({ ok: false, error: err.message }, 403);
        const code = (err as { code?: string }).code;
        if (code === "ENOENT") return json({ ok: false, error: `Not found: ${targetPath}` }, 404);
        return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    if (repo.pausedWrites) {
      return json({ ok: false, error: "Writes are currently paused for this repository" }, 403);
    }
    if (!repo.allowWrite) {
      return json({ ok: false, error: "Repository is read-only (allowWrite is disabled)" }, 403);
    }

    const requestId = Bun.randomUUIDv7();
    const repoCtx = toRepoContext(repo, false);
    if (repoCtx.readOnly) {
      return json({ ok: false, error: "Repository is read-only (profile is readonly)" }, 403);
    }
    const exec = {
      audit: ctx.deps.audit,
      events: ctx.deps.events,
      snapshots: ctx.deps.snapshots,
      requestId,
      allowEditsWithoutBackup: ctx.deps.config.allowEditsWithoutBackup,
      ...(ctx.deps.maintenance ? { maintenance: ctx.deps.maintenance } : {}),
    };

    const validateRelSegments = (rel: string): string | null => {
      const clean = rel.replaceAll("\\", "/");
      const parts = clean.split("/").filter((p) => p.length > 0 && p !== ".");
      if (parts.length === 0) return "Name cannot be empty";
      for (const seg of parts) {
        const err = validateEntryName(seg);
        if (err) return err;
      }
      return null;
    };

    if (action === "create") {
      const started = Date.now();
      try {
        const abs = await resolveRepoPath(root, targetPath);
        const relClean = toRepoRelative(root, abs).replaceAll("\\", "/");
        if (relClean === ".") return json({ ok: false, error: "Cannot create file at repo root" }, 400);
        const nameErr = validateRelSegments(relClean);
        if (nameErr) return json({ ok: false, error: nameErr }, 400);
        const created = await writeRepoTextFile({
          policy: {
            repoId: repo.id,
            root,
            allowWrite: repo.allowWrite,
            pausedWrites: repo.pausedWrites,
            readOnly: repoCtx.readOnly,
          },
          relPath: relClean,
          content: "",
          mode: "create",
          expectedExists: false,
          computeDiff: false,
          maxFileReadBytes: ctx.deps.config.limits.maxFileReadBytes,
          maxFileWriteBytes: ctx.deps.config.limits.maxFileWriteBytes,
          snapshots: ctx.deps.snapshots,
          maintenance: ctx.deps.maintenance,
          allowEditsWithoutBackup: ctx.deps.config.allowEditsWithoutBackup,
        });
        await ctx.deps.audit.append({
          ts: new Date().toISOString(),
          requestId,
          event: "admin_file_manage",
          repoId: repo.id,
          tool: "admin_file_manage",
          readOnly: false,
          ok: true,
          durationMs: Date.now() - started,
          summary: `create ${created.path}`,
        });
        return json({ ok: true, action: "create", path: created.path, sha256: created.sha256 });
      } catch (err) {
        if (err instanceof PathAccessError) return json({ ok: false, error: err.message }, 403);
        if (err instanceof BackupRestoreError && err.code === "MAINTENANCE_ACTIVE") {
          return Response.json(
            { ok: false, code: "MAINTENANCE_ACTIVE", error: "Server is undergoing storage maintenance. Retry shortly." },
            { status: 503, headers: { "Retry-After": "5" } },
          );
        }
        if (err instanceof FileOpError && err.code === "SHA_CONFLICT") {
          return json(
            { ok: false, code: err.code, error: `Already exists: ${targetPath}`, ...(err.conflict ? { ...err.conflict } : {}) },
            409,
          );
        }
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.deps.audit.append({
          ts: new Date().toISOString(),
          requestId,
          event: "admin_file_manage",
          repoId: repo.id,
          tool: "admin_file_manage",
          readOnly: false,
          ok: false,
          durationMs: Date.now() - started,
          summary: `create ${targetPath}`,
          error: msg,
        });
        return json({ ok: false, error: msg }, err instanceof FileOpError && err.code === "WRITE_FORBIDDEN" ? 403 : 400);
      }
    }

    try {
      let manageInput: Parameters<typeof executeFsManage>[3];
      if (action === "duplicate") {
        const srcAbs = await resolveRepoPath(root, targetPath);
        const srcRel = toRepoRelative(root, srcAbs).replaceAll("\\", "/");
        if (srcRel === ".") return json({ ok: false, error: "Cannot duplicate repository root" }, 400);
        // Directory copy size/entry limits are enforced once inside executeFsManage under path locks.
        const dupRel = await findUniqueDuplicatePath(root, targetPath);
        manageInput = {
          action: "copy",
          path: targetPath,
          newPath: dupRel,
          recursive: true,
          permanent: false,
        };
      } else if (action === "delete") {
        // Always send to Recycle Bin from Web UI (never permanent delete).
        manageInput = {
          action: "delete",
          path: targetPath,
          recursive: recursive ?? true,
          permanent: false,
        };
      } else if (action === "rename") {
        if (!newPath) return json({ ok: false, error: "newPath is required for rename" }, 400);
        const fromAbs = await resolveRepoPath(root, targetPath);
        const toAbs = await resolveRepoPath(root, newPath);
        const fromRel = toRepoRelative(root, fromAbs).replaceAll("\\", "/");
        const destRel = toRepoRelative(root, toAbs).replaceAll("\\", "/");
        const reqNewRel = path.posix
          .normalize(newPath.replaceAll("\\", "/"))
          .replace(/^\.\/+/, "")
          .replace(/\/+$/, "");
        if (fromRel === ".") return json({ ok: false, error: "Cannot rename repository root" }, 400);
        if (destRel === ".") return json({ ok: false, error: "Cannot rename onto repo root" }, 400);
        const nameErr = validateRelSegments(reqNewRel);
        if (nameErr) return json({ ok: false, error: nameErr }, 400);
        // Compare against requested casing because realpath() on Windows returns existing on-disk casing.
        const sameIgnoreCase = fromRel !== reqNewRel && fromRel.toLowerCase() === reqNewRel.toLowerCase();
        const sameParent = path.posix.dirname(fromRel) === path.posix.dirname(reqNewRel);
        if (sameIgnoreCase && !sameParent) {
          return json(
            { ok: false, error: "To change a parent folder's casing, rename that folder directly." },
            400,
          );
        }
        if (sameIgnoreCase && sameParent) {
          const started = Date.now();
          const destExactAbs = path.join(path.dirname(fromAbs), path.posix.basename(reqNewRel));
          return await runUnderMaintenanceLease(ctx.deps.maintenance, () =>
            withPathLocks([{ path: fromAbs, mode: "subtree" }], async () => {
              await withWindowsRetry(() => rename(fromAbs, destExactAbs));
              await ctx.deps.audit.append({
                ts: new Date().toISOString(),
                requestId,
                event: "admin_file_manage",
                repoId: repo.id,
                tool: "admin_file_manage",
                readOnly: false,
                ok: true,
                durationMs: Date.now() - started,
                summary: `rename ${fromRel} -> ${reqNewRel}`,
              });
              return json({ ok: true, action: "rename", from: fromRel, to: reqNewRel });
            }),
          );
        }
        let destExists = false;
        try {
          await stat(toAbs);
          destExists = true;
        } catch (err) {
          if ((err as { code?: string }).code !== "ENOENT") throw err;
        }
        if (destExists) {
          return json({ ok: false, error: `Already exists: ${destRel}` }, 409);
        }
        manageInput = {
          action: "rename",
          path: targetPath,
          newPath: destRel,
          recursive: false,
          permanent: false,
        };
      } else {
        const abs = await resolveRepoPath(root, targetPath);
        const relClean = toRepoRelative(root, abs).replaceAll("\\", "/");
        if (relClean === ".") return json({ ok: false, error: "Cannot create folder at repo root" }, 400);
        const nameErr = validateRelSegments(relClean);
        if (nameErr) return json({ ok: false, error: nameErr }, 400);
        manageInput = {
          action: "mkdir",
          path: targetPath,
          recursive: false,
          permanent: false,
        };
      }

      const res = await executeFsManage(repoCtx, ctx.deps.config.limits, exec, manageInput);
      const text = res.content[0]?.type === "text" ? res.content[0].text : "";
      if (res.isError) {
        const lower = text.toLowerCase();
        if (lower.includes("maintenance")) {
          return Response.json(
            { ok: false, code: "MAINTENANCE_ACTIVE", error: "Server is undergoing storage maintenance. Retry shortly." },
            { status: 503, headers: { "Retry-After": "5" } },
          );
        }
        const status = lower.includes("too large to duplicate")
          ? 413
          : lower.includes("not found")
            ? 404
            : 400;
        return json({ ok: false, error: text || "File operation failed" }, status);
      }
      const data = JSON.parse(text) as Record<string, unknown>;
      return json({ ...data, action });
    } catch (err) {
      if (err instanceof PathAccessError) return json({ ok: false, error: err.message }, 403);
      if (err instanceof BackupRestoreError && err.code === "MAINTENANCE_ACTIVE") {
        return Response.json(
          { ok: false, code: "MAINTENANCE_ACTIVE", error: "Server is undergoing storage maintenance. Retry shortly." },
          { status: 503, headers: { "Retry-After": "5" } },
        );
      }
      const code = (err as { code?: string }).code;
      if (code === "ENOENT") return json({ ok: false, error: `Not found: ${targetPath}` }, 404);
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  };

  const repoFileSave = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await ctx.deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);
    const repoCtx = toRepoContext(repo, false);
    if (repo.pausedWrites) {
      return json({ ok: false, error: "Writes are currently paused for this repository" }, 403);
    }
    if (!repo.allowWrite || repoCtx.readOnly) {
      return json({ ok: false, error: "Repository is read-only" }, 403);
    }

    let rawBody: unknown;
    try {
      rawBody = await readJsonCapped(req, ctx.deps.config.limits.maxJsonBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return json({ ok: false, code: "BODY_TOO_LARGE", error: "Request body too large" }, 413);
      }
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const parsed = repoFileSaveSchema.safeParse(rawBody);
    if (!parsed.success) {
      return json({ ok: false, error: parsed.error.issues[0]?.message ?? "Invalid save payload" }, 400);
    }

    const { maxFileReadBytes, maxFileWriteBytes, maxEditableFileBytes } = ctx.deps.config.limits;
    const effectiveWriteLimit = Math.min(maxFileWriteBytes, maxEditableFileBytes);
    const bindingLimitName = maxEditableFileBytes < maxFileWriteBytes ? "maxEditableFileBytes" : "maxFileWriteBytes";

    try {
      const res = await writeRepoTextFile({
        policy: {
          repoId,
          root: path.resolve(repo.path),
          allowWrite: repo.allowWrite,
          pausedWrites: repo.pausedWrites,
          readOnly: repoCtx.readOnly,
        },
        relPath: parsed.data.path,
        content: parsed.data.content,
        mode: "overwrite",
        ...(parsed.data.expectedSha256 !== undefined ? { expectedSha256: parsed.data.expectedSha256 } : {}),
        ...(parsed.data.expectedExists !== undefined ? { expectedExists: parsed.data.expectedExists } : {}),
        ...(parsed.data.force !== undefined ? { force: parsed.data.force } : {}),
        requireConflictGuard: true,
        maxFileReadBytes,
        maxFileWriteBytes: effectiveWriteLimit,
        snapshots: ctx.deps.snapshots,
        maintenance: ctx.deps.maintenance,
        allowEditsWithoutBackup: ctx.deps.config.allowEditsWithoutBackup,
      });
      if (res.diff) {
        ctx.deps.events.recordDiff({
          requestId: Bun.randomUUIDv7(),
          repoId,
          path: res.path,
          action: "edit",
          diff: res.diff,
          ...(res.snapshotId ? { snapshotId: res.snapshotId } : {}),
          bytes: res.bytes,
        });
      }
      return json({
        ok: true,
        repoId,
        path: res.path,
        size: res.bytes,
        sha256: res.sha256,
        encoding: res.encoding,
        hasBom: res.hasBom,
        eol: res.eol,
        ...(res.snapshotId ? { snapshotId: res.snapshotId } : {}),
        ...(res.warning ? { warning: res.warning } : {}),
      });
    } catch (err) {
      if (err instanceof PathAccessError) return json({ ok: false, error: err.message }, 403);
      if (err instanceof BackupRestoreError && err.code === "MAINTENANCE_ACTIVE") {
        return Response.json(
          { ok: false, code: "MAINTENANCE_ACTIVE", error: "Server is undergoing storage maintenance. Retry shortly." },
          { status: 503, headers: { "Retry-After": "5" } },
        );
      }
      if (err instanceof FileOpError) {
        const status =
          err.code === "SHA_CONFLICT"
            ? 409
            : err.code === "BACKUP_FAILED"
              ? 503
              : err.code === "FILE_TOO_LARGE"
                ? 413
                : err.code === "WRITE_FORBIDDEN"
                  ? 403
                  : err.code === "NOT_FOUND"
                    ? 404
                    : 400;
        const message =
          err.code === "FILE_TOO_LARGE"
            ? `${err.message} (limited by ${bindingLimitName})`
            : err.message;
        return json({ ok: false, code: err.code, error: message, ...(err.conflict ? { ...err.conflict } : {}) }, status);
      }
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  };

  const repoSnapshotRevert = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    const snapId = param(req, "id");
    if (!repoId || !snapId) return json({ ok: false, error: "Missing repoId or snapshot id" }, 400);
    const repo = await ctx.deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);
    const repoCtx = toRepoContext(repo, false);
    if (repo.pausedWrites) {
      return json({ ok: false, error: "Writes are currently paused for this repository" }, 403);
    }
    if (!repo.allowWrite || repoCtx.readOnly) {
      return json({ ok: false, error: "Repository is read-only" }, 403);
    }

    let bodyObj: Record<string, unknown> = {};
    const rawText = await req.text().catch(() => "");
    if (rawText.trim().length > 0) {
      try {
        bodyObj = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        return json({ ok: false, error: "Invalid JSON body" }, 400);
      }
    }
    const parsed = repoSnapshotRevertSchema.safeParse(bodyObj);
    if (!parsed.success) {
      return json({ ok: false, error: parsed.error.issues[0]?.message ?? "Invalid revert payload" }, 400);
    }

    try {
      const res = await revertRepoSnapshot({
        policy: {
          repoId,
          root: path.resolve(repo.path),
          allowWrite: repo.allowWrite,
          pausedWrites: repo.pausedWrites,
          readOnly: repoCtx.readOnly,
        },
        snapshotId: snapId,
        ...(parsed.data.expectedCurrentSha256 !== undefined ? { expectedCurrentSha256: parsed.data.expectedCurrentSha256 } : {}),
        ...(parsed.data.expectedCurrentExists !== undefined ? { expectedCurrentExists: parsed.data.expectedCurrentExists } : {}),
        ...(parsed.data.force !== undefined ? { force: parsed.data.force } : {}),
        requireConflictGuard: true,
        snapshots: ctx.deps.snapshots,
        maintenance: ctx.deps.maintenance,
        allowEditsWithoutBackup: ctx.deps.config.allowEditsWithoutBackup,
      });
      return json({
        ok: true,
        repoId,
        path: res.path,
        snapshotId: snapId,
        restoredExisted: res.restoredExisted,
        sha256: res.restoredSha256,
        ...(res.preRevertSnapshotId ? { preRevertSnapshotId: res.preRevertSnapshotId } : {}),
        ...(res.warning ? { warning: res.warning } : {}),
      });
    } catch (err) {
      if (err instanceof PathAccessError) return json({ ok: false, error: err.message }, 403);
      if (err instanceof BackupRestoreError && err.code === "MAINTENANCE_ACTIVE") {
        return Response.json(
          { ok: false, code: "MAINTENANCE_ACTIVE", error: "Server is undergoing storage maintenance. Retry shortly." },
          { status: 503, headers: { "Retry-After": "5" } },
        );
      }
      if (err instanceof FileOpError) {
        const status =
          err.code === "SHA_CONFLICT"
            ? 409
            : err.code === "BACKUP_FAILED"
              ? 503
              : err.code === "WRITE_FORBIDDEN"
                ? 403
                : err.code === "NOT_FOUND"
                  ? 404
                  : 400;
        return json({ ok: false, code: err.code, error: err.message, ...(err.conflict ? { ...err.conflict } : {}) }, status);
      }
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  };

  return {
    "/api/admin/fs/browse": { GET: fsBrowse },
    "/api/admin/fs/pick-native": { POST: fsPickNative },
    "/api/admin/repos/:repoId/files": { GET: repoFiles },
    "/api/admin/repos/:repoId/files/manage": { POST: repoFilesManage },
    "/api/admin/repos/:repoId/file": { GET: repoFilePreview, POST: repoFileSave },
    "/api/admin/repos/:repoId/snapshots/:id/revert": { POST: repoSnapshotRevert },
  };
}
