import { mkdir, readdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { AppConfig } from "../types.ts";
import type { JsonStore } from "../store/json-store.ts";
import { JsonStore as JsonStoreClass } from "../store/json-store.ts";
import type { RepoRegistryStore } from "../repos/registry.ts";
import { checkRepoAvailability, toRepoContext } from "../repos/registry.ts";
import type { TokenStore } from "../auth/tokens.ts";
import type { OAuthStore } from "../auth/oauth.ts";
import type { AuditLog } from "../security/audit.ts";
import type { RepoEventBus, RepoLiveSummaryMessage, GlobalLiveMessage } from "../mcp/events.ts";
import type { SnapshotStore } from "../store/snapshots.ts";
import type { GoalsStore } from "../store/goals.ts";
import type { SteerStore } from "../store/steer.ts";
import { PathAccessError, resolveRepoPath, toRepoRelative } from "../security/paths.ts";
import { atomicWriteFile, withWindowsRetry } from "../store/fs-durable.ts";
import { withFileLock } from "../store/file-lock.ts";
import { ensureBackupBeforeMutate } from "../store/file-guard.ts";
import { sha256Hex } from "../mcp/tools/shared.ts";
import { killRepoPid } from "../mcp/tools/cmd.ts";
import {
  checkDirectoryCopyLimit,
  executeFsManage,
  findUniqueDuplicatePath,
  validateEntryName,
} from "../mcp/tools/fs.ts";
import { revealPathInExplorer } from "../mcp/tools/panel.ts";
import { isDirectLoopback } from "./loopback.ts";
import { buildPanelRawResponse } from "../util/panel-render.ts";
import { closeAllSessions, handleMcpRequest } from "../mcp/transport.ts";
import { checkOAuthDiscovery, checkPublicHealth } from "../tunnel/health-check.ts";
import type { TunnelWatchdog } from "../tunnel/watchdog.ts";
import {
  checkTailscaleBackend,
  TailscaleFunnelController,
} from "../tunnel/tailscale.ts";
import type { TailscaleHttpsPort } from "../types.ts";
import { getAutostartStatus, setAutostartEnabled, scheduleSelfRestart } from "../ops/autostart.ts";
import { RESTART_EXIT_CODE } from "../ops/supervisor.ts";
import { resolveGitBin, resolveRgBin, resolveShell } from "../ops/binaries.ts";
import { ALLOWED_THEME_VARS } from "../../web/src/lib/theme-override.ts";
import { runOneShotCommand } from "../mcp/tools/proc.ts";
import { validateGitRange, validateGitRef } from "../mcp/tools/git.ts";
import { guardAdminRequest } from "./routes-admin.ts";

type BunServer = {
  timeout(req: Request, seconds: number): void;
};

export interface AdminV2Deps {
  config: AppConfig;
  configStore?: JsonStore<AppConfig>;
  repos: RepoRegistryStore;
  tokens: TokenStore;
  oauth?: OAuthStore;
  audit: AuditLog;
  events: RepoEventBus;
  snapshots: SnapshotStore;
  goals?: GoalsStore;
  steer?: SteerStore;
  watchdog?: TunnelWatchdog;
  tailscale?: TailscaleFunnelController;
  version: string;
  serverName: string;
  instanceId: string;
  dataDir: string;
  getPublicBaseUrl: () => string;
  shutdownSignal?: AbortSignal;
  requestShutdown?: (reason: string, exitCode?: number) => void;
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

function param(req: Request, key: string): string | undefined {
  const anyReq = req as Request & { params?: Record<string, string> };
  const val = anyReq.params?.[key];
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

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

function classifyToolGroup(name: string, availableOnRo: boolean): string {
  if (name === "repo_info" || name === "repo_guide" || name === "list_repos") return "Workspace";
  if (name === "checkpoint_undo") return "Checkpoints";
  if (name.endsWith("_goal") || name.endsWith("_goals")) return "Goals";
  if (name === "check_notes") return "Notes";
  if (name === "show_in_panel" || name === "get_panel_state" || name === "web_debug") return "Panel";
  if (name === "open_file") return "OS";
  if (
    name === "harvest_clipboard_image" ||
    name === "capture_screenshot" ||
    name === "list_windows" ||
    name === "window_screenshot" ||
    name === "preview_grid" ||
    name === "read_media_file"
  ) {
    return "Media";
  }
  if (name === "run_cmd" || name === "proc_manage") return "Shell";
  if (name.startsWith("git_")) return "Git";
  if (name.startsWith("search_")) return "Search";
  if (name.startsWith("fs_")) return availableOnRo ? "Files (Read)" : "Files (Write)";
  return "Other";
}

function gateReason(
  name: string,
  repo: { allowWrite: boolean; allowShell: boolean; pausedWrites?: boolean | undefined },
  enabled: boolean,
  availableOnRo: boolean,
): string | undefined {
  if (enabled) return undefined;
  if (repo.pausedWrites && !availableOnRo) return "Writes paused on this repo";
  if ((name === "run_cmd" || name === "proc_manage" || name === "open_file") && !repo.allowShell) {
    return "Shell disabled (allowShell is off)";
  }
  if (!repo.allowWrite && !availableOnRo) return "Write disabled (allowWrite is off)";
  return "Disabled by repo policy";
}

type McpToolDef = {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
};

const pauseSchema = z.object({ paused: z.boolean() });
const killSchema = z.object({ pid: z.number().int().positive() });

export function createAdminV2Routes(deps: AdminV2Deps) {
  const guard = (req: Request) => guardAdminRequest(req, deps.tokens);

  const activity = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const url = new URL(req.url);
    const repoId = url.searchParams.get("repoId")?.trim() || undefined;
    const tool = url.searchParams.get("tool")?.trim() || undefined;
    const okParam = url.searchParams.get("ok")?.trim();
    const ok = okParam === "true" ? true : okParam === "false" ? false : undefined;
    const q = url.searchParams.get("q")?.trim() || undefined;
    const limitRaw = Number(url.searchParams.get("limit") ?? "200");
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 1000) : 200;

    const tzRaw = Number(url.searchParams.get("tzOffsetMinutes") ?? "0");
    const tzOffsetMinutes = Number.isFinite(tzRaw) ? tzRaw : 0;
    const daysRaw = Number(url.searchParams.get("days") ?? "7");
    const days = Number.isFinite(daysRaw) && daysRaw > 0 ? Math.min(31, Math.trunc(daysRaw)) : 7;

    const [items, daily] = await Promise.all([
      deps.audit.query(
        {
          ...(repoId ? { repoId } : {}),
          ...(tool ? { tool } : {}),
          ...(ok !== undefined ? { ok } : {}),
          ...(q ? { q } : {}),
          limit,
        },
        Math.max(deps.config.limits.maxLogTailBytes, 524_288),
      ),
      deps.audit.dailyCounts(days, tzOffsetMinutes),
    ]);
    return json({
      ok: true,
      items,
      recentLive: deps.events.getGlobalRecentTools(10),
      dailyCounts: daily.days,
      auditCoverage: {
        earliestTs: daily.earliestTs,
        coverageDays: daily.coverageDays,
        hasFullCoverage: daily.hasFullCoverage,
      },
    });
  };

  const fsBrowse = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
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
    const denied = await guard(req);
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
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);

    const url = new URL(req.url);
    const rel = url.searchParams.get("path")?.trim() || ".";
    try {
      const root = path.resolve(repo.path);
      const abs = await resolveRepoPath(root, rel);
      const st = await stat(abs);
      if (!st.isDirectory()) return json({ ok: false, error: "Not a directory" }, 400);
      const dirents = await readdir(abs, { withFileTypes: true });
      const entries = await Promise.all(
        dirents.slice(0, 500).map(async (d) => {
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
        }),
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
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);

    const url = new URL(req.url);
    const rel = url.searchParams.get("path")?.trim();
    if (!rel) return json({ ok: false, error: "Missing path query param" }, 400);
    try {
      const root = path.resolve(repo.path);
      const abs = await resolveRepoPath(root, rel);
      const st = await stat(abs);
      if (!st.isFile()) return json({ ok: false, error: "Not a file" }, 400);
      const maxPreview = Math.min(deps.config.limits.maxFileReadBytes, 524_288);
      if (st.size > maxPreview) {
        return json({ ok: false, error: `File too large for preview (${st.size} bytes > ${maxPreview})` }, 413);
      }
      const bytes = new Uint8Array(await Bun.file(abs).arrayBuffer());
      const isBinary = bytes.subarray(0, 8192).some((b) => b === 0);
      const content = isBinary ? "" : new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      return json({
        ok: true,
        repoId,
        path: toRepoRelative(root, abs).replaceAll("\\", "/"),
        size: st.size,
        isBinary,
        sha256: isBinary ? "" : sha256Hex(content),
        content,
      });
    } catch (err) {
      if (err instanceof PathAccessError) return json({ ok: false, error: err.message }, 403);
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  };

  const repoFilesManageSchema = z.object({
    action: z.enum(["create", "mkdir", "rename", "duplicate", "delete", "reveal"]),
    path: z.string().min(1),
    newPath: z.string().min(1).optional(),
    recursive: z.boolean().optional(),
  });

  const repoFilesManage = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);

    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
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
        await deps.audit.append({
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
    const ctx = toRepoContext(repo, false);
    if (ctx.readOnly) {
      return json({ ok: false, error: "Repository is read-only (profile is readonly)" }, 403);
    }
    const exec = {
      audit: deps.audit,
      events: deps.events,
      snapshots: deps.snapshots,
      requestId,
      allowEditsWithoutBackup: deps.config.allowEditsWithoutBackup,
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
        return await withFileLock(abs, async () => {
          await mkdir(path.dirname(abs), { recursive: true });
          try {
            await writeFile(abs, "", { encoding: "utf-8", flag: "wx" });
          } catch (err) {
            if ((err as { code?: string }).code === "EEXIST") {
              return json({ ok: false, error: `Already exists: ${relClean}` }, 409);
            }
            throw err;
          }
          await deps.audit.append({
            ts: new Date().toISOString(),
            requestId,
            event: "admin_file_manage",
            repoId: repo.id,
            tool: "admin_file_manage",
            readOnly: false,
            ok: true,
            durationMs: Date.now() - started,
            summary: `create ${relClean}`,
          });
          return json({ ok: true, action: "create", path: relClean });
        });
      } catch (err) {
        if (err instanceof PathAccessError) return json({ ok: false, error: err.message }, 403);
        const msg = err instanceof Error ? err.message : String(err);
        await deps.audit.append({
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
        return json({ ok: false, error: msg }, 400);
      }
    }

    try {
      let manageInput: Parameters<typeof executeFsManage>[3];
      if (action === "duplicate") {
        const srcAbs = await resolveRepoPath(root, targetPath);
        const srcRel = toRepoRelative(root, srcAbs).replaceAll("\\", "/");
        if (srcRel === ".") return json({ ok: false, error: "Cannot duplicate repository root" }, 400);
        const srcSt = await stat(srcAbs);
        if (srcSt.isDirectory()) {
          const limitRes = await checkDirectoryCopyLimit(srcAbs);
          if (!limitRes.ok) {
            return json({ ok: false, error: limitRes.error ?? "Folder is too large to duplicate." }, 413);
          }
        }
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
          return await withFileLock(fromAbs, async () => {
            await withWindowsRetry(() => rename(fromAbs, destExactAbs));
            await deps.audit.append({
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
          });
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

      const res = await executeFsManage(ctx, deps.config.limits, exec, manageInput);
      const text = res.content[0]?.type === "text" ? res.content[0].text : "";
      if (res.isError) {
        const status = text.toLowerCase().includes("not found") ? 404 : 400;
        return json({ ok: false, error: text || "File operation failed" }, status);
      }
      const data = JSON.parse(text) as Record<string, unknown>;
      return json({ ...data, action });
    } catch (err) {
      if (err instanceof PathAccessError) return json({ ok: false, error: err.message }, 403);
      const code = (err as { code?: string }).code;
      if (code === "ENOENT") return json({ ok: false, error: `Not found: ${targetPath}` }, 404);
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  };

  const repoFileSaveSchema = z.object({
    path: z.string().min(1),
    content: z.string(),
    expectedSha256: z.string().min(1).optional(),
  });

  const repoFileSave = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);
    if (repo.pausedWrites) {
      return json({ ok: false, error: "Writes are currently paused for this repository" }, 403);
    }
    if (!repo.allowWrite) {
      return json({ ok: false, error: "Repository is read-only (allowWrite is disabled)" }, 403);
    }

    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const parsed = repoFileSaveSchema.safeParse(rawBody);
    if (!parsed.success) {
      return json({ ok: false, error: parsed.error.issues[0]?.message ?? "Invalid save payload" }, 400);
    }

    const byteLen = Buffer.byteLength(parsed.data.content, "utf-8");
    if (byteLen > deps.config.limits.maxFileWriteBytes) {
      return json(
        { ok: false, error: `File too large to save (${byteLen} bytes > ${deps.config.limits.maxFileWriteBytes})` },
        413,
      );
    }

    try {
      const root = path.resolve(repo.path);
      const abs = await resolveRepoPath(root, parsed.data.path);
      const relClean = toRepoRelative(root, abs).replaceAll("\\", "/");
      return await withFileLock(abs, async () => {
        const st = await stat(abs);
        if (!st.isFile()) return json({ ok: false, error: "Not a file" }, 400);

        const currentBytes = new Uint8Array(await Bun.file(abs).arrayBuffer());
        if (currentBytes.subarray(0, 8192).some((b) => b === 0)) {
          return json({ ok: false, error: "Cannot edit binary file as text" }, 400);
        }
        const currentText = new TextDecoder("utf-8", { fatal: false }).decode(currentBytes);
        const currentSha256 = sha256Hex(currentText);
        if (parsed.data.expectedSha256 && parsed.data.expectedSha256 !== currentSha256) {
          return json(
            {
              ok: false,
              code: "SHA_CONFLICT",
              error: "File changed on disk since it was opened",
              currentSha256,
            },
            409,
          );
        }

        const guardRes = await ensureBackupBeforeMutate({
          snapshots: deps.snapshots,
          repoId,
          relPath: relClean,
          existed: true,
          originalLoaded: currentBytes.byteLength <= deps.config.limits.maxFileReadBytes,
          originalContent: currentText,
          allowEditsWithoutBackup: deps.config.allowEditsWithoutBackup,
        });
        if (!guardRes.ok) {
          return json({ ok: false, error: guardRes.error ?? "Backup snapshot required" }, 409);
        }

        await atomicWriteFile(abs, parsed.data.content);
        const nextSha256 = sha256Hex(parsed.data.content);
        return json({
          ok: true,
          repoId,
          path: relClean,
          size: byteLen,
          sha256: nextSha256,
          ...(guardRes.snapshot ? { snapshotId: guardRes.snapshot.id } : {}),
          ...(guardRes.warning ? { warning: guardRes.warning } : {}),
        });
      });
    } catch (err) {
      if (err instanceof PathAccessError) return json({ ok: false, error: err.message }, 403);
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  };

  const createSseResponse = (
    req: Request,
    server: BunServer,
    getInitial: () => unknown,
    subscribe: (send: (payload: unknown) => void) => () => void,
  ): Response => {
    try {
      server.timeout(req, 0);
    } catch {
      // ignore in mocks/tests
    }

    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let cleaned = false;
    const onAbort = () => {
      cleanup();
      try {
        streamController?.close();
      } catch {
        // stream already closed
      }
    };
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      req.signal.removeEventListener("abort", onAbort);
      deps.shutdownSignal?.removeEventListener("abort", onAbort);
      unsubscribe?.();
      unsubscribe = undefined;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        if (req.signal.aborted || deps.shutdownSignal?.aborted) {
          onAbort();
          return;
        }
        req.signal.addEventListener("abort", onAbort, { once: true });
        deps.shutdownSignal?.addEventListener("abort", onAbort, { once: true });
        const send = (payload: unknown) => {
          if (cleaned) return;
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
          } catch {
            cleanup();
          }
        };
        send(getInitial());
        unsubscribe = subscribe(send);
        heartbeat = setInterval(() => {
          if (cleaned) return;
          try {
            controller.enqueue(encoder.encode(": ping\n\n"));
          } catch {
            cleanup();
          }
        }, 15_000);
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      },
    });
  };

  const repoEvents = async (req: Request, server: BunServer): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    return createSseResponse(
      req,
      server,
      () => ({ type: "snapshot", ...deps.events.getRepoSummarySnapshot(repoId) }),
      (send) => deps.events.subscribeSummary(repoId, (msg: RepoLiveSummaryMessage) => send(msg)),
    );
  };

  const globalEvents = async (req: Request, server: BunServer): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    return createSseResponse(
      req,
      server,
      () => ({ type: "snapshot", ...deps.events.getGlobalSnapshot() }),
      (send) => deps.events.subscribeAll((msg: GlobalLiveMessage) => send(msg)),
    );
  };

  const globalEventsSnapshot = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    return json({ ok: true, ...deps.events.getGlobalSnapshot() });
  };

  const globalEventDetail = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const url = new URL(req.url);
    const kind = url.searchParams.get("type");
    const id = url.searchParams.get("id")?.trim() ?? "";
    if (!id) return json({ ok: false, error: "Missing id" }, 400);
    if (kind === "output") {
      const item = deps.events.getOutputById(id);
      if (!item) return json({ ok: false, error: "Output event not found" }, 404);
      return json({ ok: true, type: "output", item });
    }
    if (kind === "diff") {
      const item = deps.events.getDiffById(id);
      if (!item) return json({ ok: false, error: "Diff event not found" }, 404);
      return json({ ok: true, type: "diff", item });
    }
    return json({ ok: false, error: "type must be 'output' or 'diff'" }, 400);
  };

  const eventsPage = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const url = new URL(req.url);
    const kind = url.searchParams.get("type");
    if (kind !== "tool" && kind !== "output" && kind !== "diff") {
      return json({ ok: false, error: "type must be 'tool', 'output', or 'diff'" }, 400);
    }
    const repoId = url.searchParams.get("repoId")?.trim() || undefined;
    const beforeTs = url.searchParams.get("beforeTs")?.trim() || undefined;
    const beforeId = url.searchParams.get("beforeId")?.trim() || undefined;
    const limitRaw = url.searchParams.get("limit");
    const limitNum = limitRaw !== null ? Number(limitRaw) : undefined;
    const limit =
      limitNum !== undefined && Number.isFinite(limitNum) && limitNum > 0
        ? Math.min(200, Math.trunc(limitNum))
        : undefined;
    const page = deps.events.getPage({
      kind,
      ...(repoId ? { repoId } : {}),
      ...(beforeTs ? { beforeTs } : {}),
      ...(beforeId ? { beforeId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return json({ ok: true, type: kind, ...page });
  };

  const repoKillCmd = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const parsed = killSchema.safeParse(body);
    if (!parsed.success) return json({ ok: false, error: "Invalid pid" }, 400);
    const killed = await killRepoPid(repoId, parsed.data.pid);
    return json({ ok: true, killed, pid: parsed.data.pid });
  };

  const repoPauseWrites = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const parsed = pauseSchema.safeParse(body);
    if (!parsed.success) return json({ ok: false, error: "Invalid paused flag" }, 400);
    const res = await deps.repos.setPausedWrites(repoId, parsed.data.paused);
    if (!res.found) return json({ ok: false, error: "Repo not found" }, 404);
    return json({ ok: true, repoId, pausedWrites: parsed.data.paused });
  };

  const repoSnapshotRevert = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    const snapId = param(req, "id");
    if (!repoId || !snapId) return json({ ok: false, error: "Missing repoId or snapshot id" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);
    try {
      const res = await deps.snapshots.revert(path.resolve(repo.path), repoId, snapId);
      if (!res.ok) return json({ ok: false, error: res.error ?? "Revert failed" }, 404);
      return json({ ok: true, repoId, path: res.path, snapshotId: snapId });
    } catch (err) {
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  };

  const listToolsForContext = async (
    ctx: ReturnType<typeof toRepoContext>,
    opts?: { ignoreDisabledTools?: boolean },
  ): Promise<{ status: number; latencyMs: number; tools: McpToolDef[] }> => {
    const mockReq = new Request(`http://127.0.0.1:${deps.config.port}/mcp/${ctx.repoId}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const started = Date.now();
    const res = await handleMcpRequest({
      config: { ...deps.config, mcpTransportMode: "stateless" },
      repo: ctx,
      request: mockReq,
      serverName: deps.serverName,
      serverVersion: deps.version,
      requestId: Bun.randomUUIDv7(),
      ...(opts?.ignoreDisabledTools ? { ignoreDisabledTools: true } : {}),
    });
    const text = await res.text();
    const contentType = res.headers.get("content-type") ?? "";
    const tools: McpToolDef[] = [];
    const pushTools = (parsed: {
      result?: {
        tools?: Array<{
          name?: string;
          title?: string;
          description?: string;
          inputSchema?: Record<string, unknown>;
          annotations?: Record<string, unknown>;
        }>;
      };
    }) => {
      for (const t of parsed.result?.tools ?? []) {
        if (typeof t.name === "string") {
          tools.push({
            name: t.name,
            ...(typeof t.title === "string" ? { title: t.title } : {}),
            description: typeof t.description === "string" ? t.description : "",
            inputSchema: t.inputSchema && typeof t.inputSchema === "object" ? t.inputSchema : {},
            ...(t.annotations && typeof t.annotations === "object" ? { annotations: t.annotations } : {}),
          });
        }
      }
    };

    if (contentType.includes("application/json")) {
      try {
        pushTools(JSON.parse(text));
      } catch {
        // ignore
      }
    } else {
      for (const block of text.split(/\r?\n\r?\n/)) {
        const dataLine = block
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n")
          .trim();
        if (!dataLine) continue;
        try {
          pushTools(JSON.parse(dataLine));
        } catch {
          // ignore
        }
      }
    }
    return { status: res.status, latencyMs: Date.now() - started, tools };
  };

  const getCatalogPair = async () => {
    const [full, ro] = await Promise.all([
      listToolsForContext(
        {
          repoId: "__catalog__",
          root: deps.dataDir,
          profile: "power",
          allowWrite: true,
          allowShell: true,
          readOnly: false,
        },
        { ignoreDisabledTools: true },
      ),
      listToolsForContext(
        {
          repoId: "__catalog_ro__",
          root: deps.dataDir,
          profile: "readonly",
          allowWrite: false,
          allowShell: false,
          readOnly: true,
        },
        { ignoreDisabledTools: true },
      ),
    ]);
    const roSet = new Set(ro.tools.map((t) => t.name));
    return { fullTools: full.tools, roSet };
  };

  const globalTools = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    try {
      const [{ fullTools, roSet }, repos] = await Promise.all([
        getCatalogPair(),
        deps.repos.listRuntime(),
      ]);
      const repoResults = await Promise.all(
        repos.map(async (repo) => {
          const [rwRes, roRes] = await Promise.all([
            listToolsForContext(toRepoContext(repo, false)),
            listToolsForContext(toRepoContext(repo, true)),
          ]);
          const enabledTools = rwRes.tools.map((t) => t.name);
          const roTools = roRes.tools.map((t) => t.name);
          return {
            id: repo.id,
            name: repo.name,
            enabled: repo.enabled,
            profile: repo.profile,
            allowWrite: repo.allowWrite,
            allowShell: repo.allowShell,
            pausedWrites: Boolean(repo.pausedWrites),
            activeCount: enabledTools.length,
            roCount: roTools.length,
            totalCount: fullTools.length,
            enabledTools,
            roTools,
          };
        }),
      );

      const disabledTools = [...(deps.config.disabledTools ?? [])];
      const disabledSet = new Set(disabledTools);
      const tools = fullTools.map((t) => {
        const availableOnRo = roSet.has(t.name);
        const enabled = t.name === "list_repos" ? true : !disabledSet.has(t.name);
        return {
          name: t.name,
          ...(t.title ? { title: t.title } : {}),
          description: t.description,
          group: classifyToolGroup(t.name, availableOnRo),
          enabled,
          availableOnRo,
          inputSchema: t.inputSchema,
          ...(t.annotations ? { annotations: t.annotations } : {}),
          enabledRepos: repoResults
            .filter((r) => r.enabledTools.includes(t.name))
            .map((r) => ({ id: r.id, name: r.name })),
        };
      });

      return json({
        ok: true,
        totalCount: tools.length,
        disabledTools,
        tools,
        repos: repoResults,
      });
    } catch (err) {
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  };

  const repoTools = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);
    try {
      const [{ fullTools, roSet }, rwRes, roRes] = await Promise.all([
        getCatalogPair(),
        listToolsForContext(toRepoContext(repo, false)),
        listToolsForContext(toRepoContext(repo, true)),
      ]);
      const rwSet = new Set(rwRes.tools.map((t) => t.name));
      const tools = fullTools.map((t) => {
        const availableOnRo = roSet.has(t.name);
        const enabled = rwSet.has(t.name);
        const reason = gateReason(t.name, repo, enabled, availableOnRo);
        return {
          name: t.name,
          ...(t.title ? { title: t.title } : {}),
          description: t.description,
          group: classifyToolGroup(t.name, availableOnRo),
          enabled,
          availableOnRo,
          ...(reason ? { reason } : {}),
          inputSchema: t.inputSchema,
          ...(t.annotations ? { annotations: t.annotations } : {}),
        };
      });
      return json({
        ok: true,
        repoId: repo.id,
        repoName: repo.name,
        profile: repo.profile,
        allowWrite: repo.allowWrite,
        allowShell: repo.allowShell,
        pausedWrites: Boolean(repo.pausedWrites),
        totalCount: tools.length,
        activeCount: rwSet.size,
        roCount: roRes.tools.length,
        tools,
      });
    } catch (err) {
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  };

  const repoTest = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);
    const avail = await checkRepoAvailability(repo);
    if (!avail.available) return json({ ok: false, error: avail.reason ?? "Repo unavailable" }, 503);

    const ctx = toRepoContext(repo, false);
    try {
      const res = await listToolsForContext(ctx);
      return json({
        ok: res.status === 200,
        statusCode: res.status,
        latencyMs: res.latencyMs,
        tools: res.tools.map((t) => t.name),
        readOnly: ctx.readOnly,
      });
    } catch (err) {
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  };

  const tsController = deps.tailscale ?? new TailscaleFunnelController({ defaultHttpsPort: deps.config.tailscaleHttpsPort });

  const tsStatus = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const status = await tsController.getStatus();
    return json({ ok: true, tailscale: status });
  };

  const tsStart = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    let body: { httpsPort?: unknown } = {};
    try {
      body = (await req.json()) as { httpsPort?: unknown };
    } catch {
      // empty body is valid
    }
    const rawPort = body.httpsPort ?? deps.config.tailscaleHttpsPort;
    if (rawPort !== 443 && rawPort !== 8443 && rawPort !== 10000) {
      return json({ ok: false, error: "httpsPort must be 443, 8443, or 10000" }, 400);
    }
    const httpsPort = rawPort as TailscaleHttpsPort;
    const result = await tsController.start(deps.config.port, httpsPort);
    if (result.ok && result.publicUrl && deps.configStore) {
      const saved = await deps.configStore.update((c) => ({
        ...c,
        tailscaleHttpsPort: httpsPort,
        publicBaseUrl: result.publicUrl!,
        autoStartTailscaleFunnel: true,
      }));
      deps.config.tailscaleHttpsPort = saved.tailscaleHttpsPort;
      deps.config.publicBaseUrl = saved.publicBaseUrl;
      deps.config.autoStartTailscaleFunnel = saved.autoStartTailscaleFunnel;
      void deps.watchdog?.resetAndProbe();
    }
    return json(
      {
        ok: result.ok,
        ...(result.code ? { code: result.code } : {}),
        ...(result.approvalUrl ? { approvalUrl: result.approvalUrl } : {}),
        ...(result.operatorCommand ? { operatorCommand: result.operatorCommand } : {}),
        ...(result.dnsAdminUrl ? { dnsAdminUrl: result.dnsAdminUrl } : {}),
        ...(result.error ? { error: result.error } : {}),
        tailscale: result.status,
        publicBaseUrl: deps.config.publicBaseUrl,
      },
      result.ok
        ? 200
        : result.code === "approval_required" ||
            result.code === "operator_required" ||
            result.code === "https_certs_disabled" ||
            result.code === "port_in_use"
          ? 409
          : 500,
    );
  };

  const tsStop = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const prevManagedUrl = tsController.getPublicUrl();
    const res = await tsController.stop();
    const clearPublic = (() => {
      if (!prevManagedUrl || !deps.config.publicBaseUrl) return false;
      const norm = (s: string) => {
        try {
          return new URL(s).origin.toLowerCase();
        } catch {
          return s.trim().replace(/\/+$/, "").toLowerCase();
        }
      };
      return norm(deps.config.publicBaseUrl) === norm(prevManagedUrl);
    })();
    if (deps.configStore) {
      const saved = await deps.configStore.update((c) => ({
        ...c,
        autoStartTailscaleFunnel: false,
        ...(clearPublic ? { publicBaseUrl: "" } : {}),
      }));
      deps.config.autoStartTailscaleFunnel = saved.autoStartTailscaleFunnel;
      if (clearPublic) deps.config.publicBaseUrl = saved.publicBaseUrl;
    } else {
      deps.config.autoStartTailscaleFunnel = false;
      if (clearPublic) deps.config.publicBaseUrl = "";
    }
    if (clearPublic) deps.watchdog?.markIdle();
    return json({ ok: res.ok, stopped: res.stopped, tailscale: res.status, publicBaseUrl: deps.config.publicBaseUrl });
  };

  const doctor = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const checks: Array<{ name: string; status: "ok" | "warn" | "error"; detail: string }> = [];

    checks.push({
      name: "Server listener",
      status: "ok",
      detail: `Listening on ${deps.config.bindHost}:${deps.config.port} (${deps.config.mcpTransportMode})`,
    });

    try {
      const probe = path.join(deps.dataDir, `.doctor-${Bun.randomUUIDv7()}.tmp`);
      await Bun.write(probe, "ok");
      await Bun.file(probe).delete();
      checks.push({ name: "Data directory", status: "ok", detail: `Writable: ${deps.dataDir}` });
    } catch (err) {
      checks.push({ name: "Data directory", status: "error", detail: err instanceof Error ? err.message : String(err) });
    }

    const repos = await deps.repos.listRuntime();
    const enabled = repos.filter((r) => r.enabled);
    const degraded = enabled.filter((r) => !r.available);
    checks.push({
      name: "Repositories",
      status: degraded.length > 0 ? "warn" : enabled.length > 0 ? "ok" : "warn",
      detail: `${enabled.length} enabled, ${degraded.length} degraded (${repos.length} total)`,
    });

    const ts = deps.tailscale ? await deps.tailscale.getStatus() : await checkTailscaleBackend();
    const tsRunning = "running" in ts ? ts.running : false;
    checks.push({
      name: "Tailscale CLI",
      status: !ts.installed ? "warn" : tsRunning ? "ok" : ts.ready ? "ok" : "warn",
      detail: ts.installed ? `${ts.backendState}${tsRunning ? " (Funnel running)" : ""} — ${ts.detail}` : "Not installed",
    });

    const gitBin = resolveGitBin();
    const rgBin = resolveRgBin();
    const shell = resolveShell();
    const binParts = [
      `git=${gitBin ? "ok" : "missing"}`,
      `rg=${rgBin ? "ok" : "missing (search_files falls back to built-in scanner)"}`,
      `shell=${shell ? shell.kind : "missing"}`,
    ];
    checks.push({
      name: "Tool binaries",
      status: !shell || !gitBin || !rgBin ? "warn" : "ok",
      detail: binParts.join(", "),
    });

    const pubUrl = deps.getPublicBaseUrl().trim().replace(/\/+$/, "");
    const pub = await checkPublicHealth(pubUrl, deps.instanceId, 4000);
    checks.push({
      name: "Public HTTPS tunnel",
      status: !pub.configured ? "warn" : pub.ok ? "ok" : "error",
      detail: pub.configured ? (pub.ok ? `Reachable (${pub.latencyMs}ms)` : pub.reason ?? "Unreachable") : "publicBaseUrl not set",
    });

    if (deps.watchdog) {
      const wd = deps.watchdog.getStatus();
      const wdDetail = wd.zombieFunnelSuspected
        ? `state=${wd.state}, zombie funnel suspected (failures=${wd.consecutiveFailures}, heals=${wd.healAttempts}/${wd.maxHealAttempts})`
        : `state=${wd.state}, failures=${wd.consecutiveFailures}, heals=${wd.healAttempts}/${wd.maxHealAttempts}${wd.lastError ? ` (${wd.lastError})` : ""}`;
      checks.push({
        name: "Tunnel watchdog",
        status:
          wd.state === "offline"
            ? "error"
            : wd.state === "degraded" || wd.zombieFunnelSuspected
              ? "warn"
              : "ok",
        detail: wdDetail,
      });
    }

    if (pub.configured && pub.ok && pubUrl) {
      const oauthMeta = await checkOAuthDiscovery(pubUrl, 4_000);
      checks.push({
        name: "OAuth discovery",
        status: oauthMeta.ok ? "ok" : "error",
        detail: oauthMeta.ok ? `Valid metadata at ${oauthMeta.url}` : oauthMeta.detail,
      });
    }

    const tokenCount = (await deps.tokens.listSummaries()).length;
    checks.push({
      name: "Active MCP tokens",
      status: "ok",
      detail: `${tokenCount} active token entries`,
    });

    return json({ ok: true, checks, checkedAt: new Date().toISOString() });
  };

  const exportConfig = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repos = await deps.repos.get();
    return new Response(
      JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          version: deps.version,
          config: deps.config,
          repos,
        },
        null,
        2,
      ) + "\n",
      {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "content-disposition": 'attachment; filename="gmcp-backup.json"',
        },
      },
    );
  };

  const pairingCode = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    if (!deps.oauth) return json({ ok: false, error: "OAuth store not available" }, 501);
    const created = deps.oauth.createPairingCode();
    return json({ ok: true, ...created });
  };

  const autostartGet = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const status = await getAutostartStatus();
    return json({ ok: true, autostart: status });
  };

  const autostartPost = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const parsed = z.object({ enabled: z.boolean() }).safeParse(body);
    if (!parsed.success) return json({ ok: false, error: "Invalid enabled flag" }, 400);
    const res = await setAutostartEnabled(parsed.data.enabled);
    return json({ ok: res.ok, autostart: res.status, ...(res.error ? { error: res.error } : {}) }, res.ok ? 200 : 500);
  };

  const restartServer = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const supervised = process.env.GMCP_SUPERVISED === "1";
    const scheduled = supervised ? true : scheduleSelfRestart();
    const exitCode = supervised ? RESTART_EXIT_CODE : 0;
    setTimeout(() => {
      if (deps.requestShutdown) deps.requestShutdown("restart", exitCode);
      else if (supervised) process.exit(RESTART_EXIT_CODE);
      else process.emit("SIGTERM", "SIGTERM");
    }, 250).unref();
    return json({
      ok: true,
      scheduled,
      mode: supervised ? "supervisor" : "detached",
      message: scheduled ? "Restarting GMcp..." : "Stopping GMcp (manual restart needed)",
    });
  };

  const repoGoalsGet = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    if (!(await deps.repos.getById(repoId))) return json({ ok: false, error: "Repo not found" }, 404);
    if (!deps.goals) return json({ ok: true, repoId, goals: [], total: 0, truncated: false });
    const res = await deps.goals.list(repoId, { status: "all", limit: 200 });
    return json({ ok: true, repoId, ...res });
  };

  const repoGoalsPost = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    if (!(await deps.repos.getById(repoId))) return json({ ok: false, error: "Repo not found" }, 404);
    if (!deps.goals) return json({ ok: false, error: "Goals store not available" }, 501);
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const schema = z.discriminatedUnion("action", [
      z.object({ action: z.literal("add"), title: z.string().trim().min(1).max(200), note: z.string().max(4000).optional() }),
      z.object({
        action: z.literal("update"),
        id: z.string().min(1),
        title: z.string().trim().min(1).max(200).optional(),
        note: z.string().max(4000).optional(),
        status: z.enum(["open", "completed"]).optional(),
      }),
      z.object({ action: z.literal("complete"), id: z.string().min(1) }),
      z.object({ action: z.literal("delete"), id: z.string().min(1) }),
    ]);
    const parsed = schema.safeParse(body);
    if (!parsed.success) return json({ ok: false, error: "Invalid goal action payload" }, 400);

    const d = parsed.data;
    if (d.action === "add") {
      const goal = await deps.goals.add(repoId, { title: d.title, note: d.note });
      deps.events.notifyGoalsChanged(repoId);
      return json({ ok: true, goal });
    }
    if (d.action === "update") {
      const res = await deps.goals.update(repoId, { id: d.id, title: d.title, note: d.note, status: d.status });
      if (res.ok) deps.events.notifyGoalsChanged(repoId);
      return json(res, res.ok ? 200 : 404);
    }
    if (d.action === "complete") {
      const res = await deps.goals.complete(repoId, { id: d.id });
      if (res.ok) deps.events.notifyGoalsChanged(repoId);
      return json(res, res.ok ? 200 : 404);
    }
    const res = await deps.goals.remove(repoId, d.id);
    if (res.ok) deps.events.notifyGoalsChanged(repoId);
    return json(res, res.ok ? 200 : 404);
  };

  const repoSteerGet = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    if (!(await deps.repos.getById(repoId))) return json({ ok: false, error: "Repo not found" }, 404);
    if (!deps.steer) return json({ ok: true, repoId, notes: [], queuedCount: 0, deliveredCount: 0 });
    const res = await deps.steer.list(repoId);
    return json({ ok: true, repoId, ...res });
  };

  const repoSteerPost = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    if (!(await deps.repos.getById(repoId))) return json({ ok: false, error: "Repo not found" }, 404);
    if (!deps.steer) return json({ ok: false, error: "Steer store not available" }, 501);
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const schema = z.discriminatedUnion("action", [
      z.object({ action: z.literal("add"), text: z.string().trim().min(1).max(2000) }),
      z.object({ action: z.literal("delete"), id: z.string().min(1) }),
      z.object({ action: z.literal("clear"), scope: z.enum(["all", "queued", "delivered"]).optional() }),
    ]);
    const parsed = schema.safeParse(body);
    if (!parsed.success) return json({ ok: false, error: "Invalid steer action payload" }, 400);

    const d = parsed.data;
    if (d.action === "add") {
      const res = await deps.steer.add(repoId, d.text);
      if (res.ok) deps.events.notifySteerChanged(repoId);
      return json(res, res.ok ? 200 : 400);
    }
    if (d.action === "delete") {
      const res = await deps.steer.remove(repoId, d.id);
      if (res.ok) deps.events.notifySteerChanged(repoId);
      return json(res, res.ok ? 200 : 404);
    }
    const res = await deps.steer.clear(repoId, d.scope ?? "all");
    deps.events.notifySteerChanged(repoId);
    return json(res);
  };

  const repoPanelClear = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    if (!(await deps.repos.getById(repoId))) return json({ ok: false, error: "Repo not found" }, 404);
    deps.events.setPanelState(repoId, null);
    return json({ ok: true, repoId, active: false });
  };

  const repoPanelSet = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);

    let body: { target?: string; title?: string; note?: string };
    try {
      body = (await req.json()) as { target?: string; title?: string; note?: string };
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const raw = (body.target ?? "").trim();
    if (!raw) return json({ ok: false, error: "Enter a file path or http:// URL" }, 400);

    const updatedAt = new Date().toISOString();
    if (/^https?:\/\//i.test(raw)) {
      let parsed: URL;
      try {
        parsed = new URL(raw);
      } catch {
        return json({ ok: false, error: `Invalid URL: ${raw}` }, 400);
      }
      const state = {
        repoId,
        mode: "url" as const,
        url: parsed.toString(),
        title: (body.title ?? parsed.toString()).slice(0, 120),
        ...(body.note ? { note: body.note.slice(0, 500) } : {}),
        updatedAt,
      };
      deps.events.setPanelState(repoId, state);
      return json({ ok: true, active: true, panel: state });
    }

    try {
      const abs = await resolveRepoPath(repo.path, raw);
      const rel = toRepoRelative(repo.path, abs).replaceAll("\\", "/");
      const st = await stat(abs);
      if (!st.isFile()) return json({ ok: false, error: `Not a file: ${rel}` }, 400);
      const state = {
        repoId,
        mode: "file" as const,
        path: rel,
        title: (body.title ?? rel).slice(0, 120),
        ...(body.note ? { note: body.note.slice(0, 500) } : {}),
        updatedAt,
      };
      deps.events.setPanelState(repoId, state);
      return json({ ok: true, active: true, panel: state });
    } catch (err) {
      if (err instanceof PathAccessError) {
        return json({ ok: false, error: err.message }, 403);
      }
      return json({ ok: false, error: err instanceof Error ? err.message : "File not found" }, 404);
    }
  };

  const repoPanelRaw = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return new Response("Missing repoId", { status: 400 });
    const repo = await deps.repos.getById(repoId);
    if (!repo) return new Response("Repo not found", { status: 404 });

    const u = new URL(req.url);
    const relInput = (u.searchParams.get("path") ?? "").trim();
    if (!relInput) return new Response("Missing path", { status: 400 });
    const download = u.searchParams.get("download") === "1";

    try {
      const abs = await resolveRepoPath(repo.path, relInput);
      const rel = toRepoRelative(repo.path, abs).replaceAll("\\", "/");
      return await buildPanelRawResponse(abs, rel, download);
    } catch (err) {
      if (err instanceof PathAccessError) {
        return new Response(err.message, { status: 403 });
      }
      return new Response(err instanceof Error ? err.message : "Failed to render preview", { status: 404 });
    }
  };

  const stopServer = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    setTimeout(() => {
      if (deps.requestShutdown) deps.requestShutdown("stop", 0);
      else process.emit("SIGTERM", "SIGTERM");
    }, 250).unref();
    return json({ ok: true, message: "Stopping GMcp..." });
  };

  const repoGitChanges = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);

    const empty = {
      ok: true,
      isGit: false,
      counts: { total: 0, modified: 0, added: 0, deleted: 0, untracked: 0 },
      files: [] as Array<{
        path: string;
        status: "M" | "A" | "D" | "R" | "?";
        staged: boolean;
        unstaged: boolean;
        additions: number;
        deletions: number;
      }>,
    };

    const gitBin = resolveGitBin();
    if (!gitBin) return json(empty);

    const statusRes = await runOneShotCommand({
      cmd: [gitBin, "-c", "core.pager=cat", "status", "--porcelain=v1", "-uall", "--branch"],
      cwd: repo.path,
      timeoutMs: 5_000,
      maxStdoutBytes: 262_144,
      maxStderrBytes: 16_384,
    });
    if (statusRes.timedOut || statusRes.exitCode !== 0) {
      return json(empty);
    }

    const [unstagedStat, stagedStat] = await Promise.all([
      runOneShotCommand({
        cmd: [gitBin, "-c", "core.pager=cat", "diff", "--numstat"],
        cwd: repo.path,
        timeoutMs: 5_000,
        maxStdoutBytes: 262_144,
        maxStderrBytes: 16_384,
      }),
      runOneShotCommand({
        cmd: [gitBin, "-c", "core.pager=cat", "diff", "--cached", "--numstat"],
        cwd: repo.path,
        timeoutMs: 5_000,
        maxStdoutBytes: 262_144,
        maxStderrBytes: 16_384,
      }),
    ]);

    const addMap = new Map<string, number>();
    const delMap = new Map<string, number>();
    const parseNumstat = (raw: string) => {
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parts = line.split("\t");
        if (parts.length < 3) continue;
        const a = parts[0] === "-" ? 0 : Number.parseInt(parts[0]!, 10) || 0;
        const d = parts[1] === "-" ? 0 : Number.parseInt(parts[1]!, 10) || 0;
        const p = parts.slice(2).join("\t").replaceAll("\\", "/");
        addMap.set(p, (addMap.get(p) ?? 0) + a);
        delMap.set(p, (delMap.get(p) ?? 0) + d);
      }
    };
    if (unstagedStat.exitCode === 0) parseNumstat(unstagedStat.stdout);
    if (stagedStat.exitCode === 0) parseNumstat(stagedStat.stdout);

    let branch: string | undefined;
    const files: typeof empty.files = [];
    const counts = { total: 0, modified: 0, added: 0, deleted: 0, untracked: 0 };

    for (const line of statusRes.stdout.split(/\r?\n/)) {
      if (!line) continue;
      if (line.startsWith("## ")) {
        const b = line.slice(3).split("...")[0]?.trim();
        if (b && !b.startsWith("No commits yet")) branch = b;
        continue;
      }
      if (line.length < 4) continue;
      const x = line[0]!;
      const y = line[1]!;
      let p = line.slice(3).trim();
      if (p.includes(" -> ")) p = p.split(" -> ").pop()!.trim();
      p = p.replace(/^"|"$/g, "").replaceAll("\\", "/");

      const isUntracked = x === "?" && y === "?";
      const staged = !isUntracked && x !== " ";
      const unstaged = !isUntracked && y !== " ";
      let status: "M" | "A" | "D" | "R" | "?" = "M";
      if (isUntracked) status = "?";
      else if (x === "D" || y === "D") status = "D";
      else if (x === "A" || y === "A") status = "A";
      else if (x === "R" || y === "R") status = "R";

      counts.total++;
      if (status === "?") counts.untracked++;
      else if (status === "A") counts.added++;
      else if (status === "D") counts.deleted++;
      else counts.modified++;

      files.push({
        path: p,
        status,
        staged,
        unstaged,
        additions: addMap.get(p) ?? 0,
        deletions: delMap.get(p) ?? 0,
      });
    }

    return json({ ok: true, isGit: true, ...(branch ? { branch } : {}), counts, files });
  };

  const repoGitDiff = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);

    const url = new URL(req.url);
    const rawRel = url.searchParams.get("path")?.trim() ?? "";
    const scopeRaw = url.searchParams.get("scope")?.trim() ?? "all";
    const scope: "all" | "unstaged" | "staged" =
      scopeRaw === "staged" || scopeRaw === "unstaged" ? scopeRaw : "all";
    const fullContext = url.searchParams.get("context")?.trim() === "full";
    const contextArgs = fullContext ? ["-U99999"] : [];

    let relClean = "";
    let absPath = "";
    if (rawRel) {
      try {
        absPath = await resolveRepoPath(repo.path, rawRel);
        relClean = toRepoRelative(repo.path, absPath).replaceAll("\\", "/");
      } catch (err) {
        if (err instanceof PathAccessError) {
          return json({ ok: false, error: err.message }, 403);
        }
        // Deleted files fail realpath/stat with ENOENT; allow lexical repo-relative path so git diff still works.
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT") {
          const normalized = rawRel.replaceAll("\\", "/").replace(/^\.\//, "");
          if (
            !normalized ||
            normalized.includes("\0") ||
            normalized.startsWith("/") ||
            /^[a-zA-Z]:/.test(normalized) ||
            normalized.split("/").some((seg) => seg === "..")
          ) {
            return json({ ok: false, error: "Invalid path" }, 403);
          }
          relClean = normalized;
          absPath = "";
        } else {
          return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }
    }

    const gitBin = resolveGitBin();
    if (!gitBin) return json({ ok: true, path: relClean, scope, diff: "", truncated: false });

    const MAX_DIFF_BYTES = 512 * 1024;
    const pathArgs = relClean ? ["--", relClean] : [];
    const args =
      scope === "staged"
        ? ["diff", "--cached", ...contextArgs, ...pathArgs]
        : scope === "unstaged"
          ? ["diff", ...contextArgs, ...pathArgs]
          : ["diff", "HEAD", ...contextArgs, ...pathArgs];

    let diffRes = await runOneShotCommand({
      cmd: [gitBin, "-c", "core.pager=cat", ...args],
      cwd: repo.path,
      timeoutMs: 8_000,
      maxStdoutBytes: MAX_DIFF_BYTES,
      maxStderrBytes: 16_384,
    });

    // Repos with no commits yet fail `git diff HEAD`; fall back to `git diff`.
    if (scope === "all" && diffRes.exitCode !== 0 && !diffRes.timedOut) {
      diffRes = await runOneShotCommand({
        cmd: [gitBin, "-c", "core.pager=cat", "diff", ...contextArgs, ...pathArgs],
        cwd: repo.path,
        timeoutMs: 8_000,
        maxStdoutBytes: MAX_DIFF_BYTES,
        maxStderrBytes: 16_384,
      });
    }

    // Synthetic unified diff for untracked text files (<= 256 KiB).
    if (!diffRes.stdout.trim() && relClean && absPath && scope !== "staged") {
      try {
        const st = await stat(absPath);
        if (st.isFile() && st.size <= 256 * 1024) {
          const checkTracked = await runOneShotCommand({
            cmd: [gitBin, "ls-files", "--error-unmatch", "--", relClean],
            cwd: repo.path,
            timeoutMs: 4_000,
            maxStdoutBytes: 4_096,
            maxStderrBytes: 4_096,
          });
          if (checkTracked.exitCode !== 0) {
            const bytes = new Uint8Array(await Bun.file(absPath).arrayBuffer());
            const isBinary = bytes.subarray(0, 8192).some((b) => b === 0);
            if (isBinary) {
              return json({ ok: true, path: relClean, scope, diff: "", truncated: false, isUntracked: true, isBinary: true });
            }
            const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
            const lines = text.split(/\r?\n/);
            if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
            const synth = [
              `--- /dev/null`,
              `+++ b/${relClean}`,
              `@@ -0,0 +1,${lines.length} @@`,
              ...lines.map((l) => `+${l}`),
            ].join("\n");
            return json({
              ok: true,
              path: relClean,
              scope,
              diff: synth,
              truncated: synth.length > MAX_DIFF_BYTES,
              isUntracked: true,
            });
          }
        }
      } catch {
        // ignore synthetic diff fallback failure
      }
    }

    return json({
      ok: true,
      path: relClean,
      scope,
      diff: diffRes.stdout,
      truncated: diffRes.stdoutTruncated,
    });
  };

function normalizeRepoRelPath(raw: string): string | null {
  const normalized = raw.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  if (
    !normalized ||
    normalized.includes("\0") ||
    normalized.startsWith("/") ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.split("/").some((seg) => seg === "..")
  ) {
    return null;
  }
  return normalized;
}

function parseNumstatMap(raw: string): { addMap: Map<string, number>; delMap: Map<string, number> } {
  const addMap = new Map<string, number>();
  const delMap = new Map<string, number>();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const a = parts[0] === "-" ? 0 : Number.parseInt(parts[0]!, 10) || 0;
    const d = parts[1] === "-" ? 0 : Number.parseInt(parts[1]!, 10) || 0;
    const p = parts.slice(2).join("\t").replaceAll("\\", "/");
    addMap.set(p, (addMap.get(p) ?? 0) + a);
    delMap.set(p, (delMap.get(p) ?? 0) + d);
  }
  return { addMap, delMap };
}

  const repoGitLog = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);

    const url = new URL(req.url);
    const limitRaw = Number(url.searchParams.get("limit") ?? "25");
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 100) : 25;
    const cursorRaw = Number(url.searchParams.get("cursor") ?? "0");
    const offset = Number.isFinite(cursorRaw) && cursorRaw > 0 ? Math.floor(cursorRaw) : 0;
    const rawRange = url.searchParams.get("range")?.trim() ?? "";
    const rawRel = url.searchParams.get("path")?.trim() ?? "";

    let safeRange = "";
    if (rawRange) {
      const checked = validateGitRange(rawRange);
      if (!checked) return json({ ok: false, error: `Invalid git range: ${rawRange}` }, 400);
      safeRange = checked;
    }

    let relClean = "";
    if (rawRel) {
      const checked = normalizeRepoRelPath(rawRel);
      if (!checked) return json({ ok: false, error: "Invalid path" }, 403);
      relClean = checked;
    }

    const gitBin = resolveGitBin();
    if (!gitBin) return json({ ok: true, isGit: false, count: 0, truncated: false, commits: [] });

    const args = [
      gitBin,
      "-c",
      "core.pager=cat",
      "log",
      `--max-count=${limit + 1}`,
      `--skip=${offset}`,
      "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1f%D%x00",
    ];
    if (safeRange) args.push(safeRange);
    if (relClean) args.push("--", relClean);

    const res = await runOneShotCommand({
      cmd: args,
      cwd: repo.path,
      timeoutMs: 8_000,
      maxStdoutBytes: 262_144,
      maxStderrBytes: 16_384,
    });
    if (res.exitCode !== 0 && !res.timedOut) {
      const low = res.stderr.toLowerCase();
      if (low.includes("not a git repository")) {
        return json({ ok: true, isGit: false, count: 0, truncated: false, commits: [] });
      }
      if (low.includes("does not have any commits yet")) {
        return json({ ok: true, isGit: true, count: 0, truncated: false, commits: [] });
      }
      return json({ ok: false, error: res.stderr.trim() || `git exited ${res.exitCode}` }, 400);
    }
    if (res.timedOut) return json({ ok: false, error: "git log timed out" }, 504);

    const commits: Array<{
      hash: string;
      shortHash: string;
      author: string;
      date: string;
      subject: string;
      refs?: string;
    }> = [];
    for (const rec of res.stdout.split("\0")) {
      const trimmed = rec.replace(/^\r?\n/, "");
      if (!trimmed) continue;
      const [hash, shortHash, author, date, subject, refs] = trimmed.split("\x1f");
      if (!hash) continue;
      commits.push({
        hash,
        shortHash: shortHash ?? hash.slice(0, 7),
        author: author ?? "",
        date: date ?? "",
        subject: subject ?? "",
        ...(refs ? { refs } : {}),
      });
    }
    const hasMore = commits.length > limit;
    const page = hasMore ? commits.slice(0, limit) : commits;
    return json({
      ok: true,
      isGit: true,
      count: page.length,
      truncated: hasMore,
      ...(hasMore ? { nextCursor: String(offset + page.length) } : {}),
      commits: page,
    });
  };

  const repoGitCommit = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);

    const url = new URL(req.url);
    const rawSha = url.searchParams.get("sha")?.trim() ?? "";
    const safeSha = validateGitRef(rawSha);
    if (!safeSha) return json({ ok: false, error: "Missing or invalid sha" }, 400);

    const gitBin = resolveGitBin();
    if (!gitBin) return json({ ok: false, error: "git binary not found" }, 500);

    const [metaRes, numstatRes, statusRes] = await Promise.all([
      runOneShotCommand({
        cmd: [gitBin, "-c", "core.pager=cat", "show", "--no-patch", "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1f%P", safeSha],
        cwd: repo.path,
        timeoutMs: 6_000,
        maxStdoutBytes: 32_768,
        maxStderrBytes: 16_384,
      }),
      runOneShotCommand({
        cmd: [gitBin, "-c", "core.pager=cat", "diff-tree", "--root", "--no-commit-id", "--numstat", "-r", "-m", "--first-parent", safeSha],
        cwd: repo.path,
        timeoutMs: 8_000,
        maxStdoutBytes: 262_144,
        maxStderrBytes: 16_384,
      }),
      runOneShotCommand({
        cmd: [gitBin, "-c", "core.pager=cat", "diff-tree", "--root", "--no-commit-id", "--name-status", "-r", "-m", "--first-parent", safeSha],
        cwd: repo.path,
        timeoutMs: 8_000,
        maxStdoutBytes: 262_144,
        maxStderrBytes: 16_384,
      }),
    ]);

    if (metaRes.timedOut || metaRes.exitCode !== 0) {
      return json({ ok: false, error: metaRes.stderr.trim() || `Commit not found: ${safeSha}` }, 404);
    }

    const [hash, shortHash, author, date, subject, parentsRaw] = metaRes.stdout.trim().split("\x1f");
    const parents = (parentsRaw ?? "").trim() ? (parentsRaw ?? "").trim().split(/\s+/) : [];

    const { addMap, delMap } = numstatRes.exitCode === 0
      ? parseNumstatMap(numstatRes.stdout)
      : { addMap: new Map<string, number>(), delMap: new Map<string, number>() };

    const files: Array<{ path: string; status: "M" | "A" | "D" | "R" | "C"; additions: number; deletions: number }> = [];
    if (statusRes.exitCode === 0) {
      for (const line of statusRes.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parts = line.split("\t");
        const code = (parts[0] ?? "M")[0] as "M" | "A" | "D" | "R" | "C";
        const filePath = (parts.length >= 3 ? (parts[2] ?? "") : (parts[1] ?? "")).replaceAll("\\", "/");
        if (!filePath) continue;
        files.push({
          path: filePath,
          status: code === "A" || code === "D" || code === "R" || code === "C" ? code : "M",
          additions: addMap.get(filePath) ?? 0,
          deletions: delMap.get(filePath) ?? 0,
        });
      }
    }

    return json({
      ok: true,
      commit: {
        hash: hash ?? safeSha,
        shortHash: shortHash ?? safeSha.slice(0, 7),
        author: author ?? "",
        date: date ?? "",
        subject: subject ?? "",
        parents,
      },
      files,
    });
  };

  const repoGitRangeDiff = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);

    const url = new URL(req.url);
    const rawSha = url.searchParams.get("sha")?.trim() ?? "";
    const rawBase = url.searchParams.get("base")?.trim() ?? "";
    const rawHead = url.searchParams.get("head")?.trim() ?? "";
    const rawRel = url.searchParams.get("path")?.trim() ?? "";
    const fullContext = url.searchParams.get("context")?.trim() === "full";
    const contextArgs = fullContext ? ["-U99999"] : [];

    let relClean = "";
    if (rawRel) {
      const checked = normalizeRepoRelPath(rawRel);
      if (!checked) return json({ ok: false, error: "Invalid path" }, 403);
      relClean = checked;
    }

    const gitBin = resolveGitBin();
    if (!gitBin) return json({ ok: true, path: relClean, diff: "", truncated: false });

    const MAX_DIFF_BYTES = 512 * 1024;
    const pathArgs = relClean ? ["--", relClean] : [];
    let cmd: string[];
    let meta: { sha?: string; base?: string; head?: string };

    if (rawSha) {
      const safeSha = validateGitRef(rawSha);
      if (!safeSha) return json({ ok: false, error: `Invalid git ref: ${rawSha}` }, 400);
      cmd = [gitBin, "-c", "core.pager=cat", "show", "--no-color", "--no-ext-diff", "--format=", "--root", "--first-parent", ...contextArgs, safeSha, ...pathArgs];
      meta = { sha: safeSha };
    } else if (rawBase && rawHead) {
      const safeBase = validateGitRef(rawBase);
      const safeHead = validateGitRef(rawHead);
      if (!safeBase || !safeHead) {
        return json({ ok: false, error: "Invalid base or head git ref" }, 400);
      }
      cmd = [gitBin, "-c", "core.pager=cat", "diff", "--no-color", "--no-ext-diff", ...contextArgs, `${safeBase}..${safeHead}`, ...pathArgs];
      meta = { base: safeBase, head: safeHead };
    } else {
      return json({ ok: false, error: "Provide either sha or both base and head refs" }, 400);
    }

    const res = await runOneShotCommand({
      cmd,
      cwd: repo.path,
      timeoutMs: 8_000,
      maxStdoutBytes: MAX_DIFF_BYTES,
      maxStderrBytes: 16_384,
    });
    if (res.timedOut) return json({ ok: false, error: "git diff timed out" }, 504);
    if (res.exitCode !== 0) {
      return json({ ok: false, error: res.stderr.trim() || `git exited ${res.exitCode}` }, 400);
    }

    return json({
      ok: true,
      ...meta,
      path: relClean,
      diff: res.stdout,
      truncated: res.stdoutTruncated,
    });
  };

  const toggleToolSchema = z.object({
    tool: z.string().min(1),
    enabled: z.boolean(),
  });

  let toggleQueue: Promise<void> = Promise.resolve();

  const toggleTool = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const parsed = toggleToolSchema.safeParse(body);
    if (!parsed.success) {
      return json({ ok: false, error: "Invalid tool toggle payload" }, 400);
    }
    const toolName = parsed.data.tool.trim();
    if (!toolName) {
      return json({ ok: false, error: "Tool name is required" }, 400);
    }
    if (toolName === "list_repos" && !parsed.data.enabled) {
      return json({ ok: false, error: "list_repos cannot be disabled" }, 400);
    }

    let nextDisabled: string[] = [];
    let sessionWarning: string | undefined;
    const run = async () => {
      const computeNext = (existing: string[] | undefined): string[] => {
        const current = new Set(existing ?? []);
        if (parsed.data.enabled) {
          current.delete(toolName);
        } else {
          current.add(toolName);
        }
        return [...current].filter((name) => name !== "list_repos").sort();
      };
      if (deps.configStore) {
        await deps.configStore.update((cfg) => {
          nextDisabled = computeNext(cfg.disabledTools);
          return { ...cfg, disabledTools: nextDisabled };
        });
      } else {
        nextDisabled = computeNext(deps.config.disabledTools);
      }
      deps.config.disabledTools = nextDisabled;
      try {
        await closeAllSessions();
      } catch (err) {
        sessionWarning = "Saved, but failed to reset active MCP sessions";
        console.warn("[gmcp] toggleTool closeAllSessions failed", err);
      }
    };
    const task = toggleQueue.then(run, run);
    toggleQueue = task.catch(() => {});
    await task;
    return json({
      ok: true,
      tool: toolName,
      enabled: parsed.data.enabled,
      disabledTools: nextDisabled,
      ...(sessionWarning ? { warning: sessionWarning } : {}),
    });
  };

  const ALLOWED_THEME_VAR_SET = new Set<string>(ALLOWED_THEME_VARS);
  const UNSAFE_THEME_VALUE_RE = /[;{}<>\r\n]|url\s*\(|@import|expression\s*\(/i;

  type StoredTheme = {
    light: Record<string, string>;
    dark: Record<string, string>;
    updatedAt: string | null;
  };
  const EMPTY_THEME: StoredTheme = { light: {}, dark: {}, updatedAt: null };
  const themeStore = new JsonStoreClass<StoredTheme>(path.join(deps.dataDir, "theme.json"), EMPTY_THEME);

  const filterThemeMap = (input: unknown, target: Record<string, string>, counts: { ignored: number }) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) return;
    for (const [rawKey, rawVal] of Object.entries(input as Record<string, unknown>)) {
      const k = rawKey.trim().toLowerCase();
      const key = k.startsWith("--") ? k : `--${k}`;
      if (!ALLOWED_THEME_VAR_SET.has(key) || typeof rawVal !== "string") {
        counts.ignored++;
        continue;
      }
      const val = rawVal.trim();
      if (!val || val.length > 128 || UNSAFE_THEME_VALUE_RE.test(val)) {
        counts.ignored++;
        continue;
      }
      target[key] = val;
    }
  };

  const themeGet = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const saved = await themeStore.load();
    return json({ ok: true, light: saved.light ?? {}, dark: saved.dark ?? {}, updatedAt: saved.updatedAt ?? null });
  };

  const themePost = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ ok: false, error: "Theme payload must be a JSON object" }, 400);
    }
    const obj = body as Record<string, unknown>;
    const cssVars =
      obj.cssVars && typeof obj.cssVars === "object" && !Array.isArray(obj.cssVars)
        ? (obj.cssVars as Record<string, unknown>)
        : obj;

    const light: Record<string, string> = {};
    const dark: Record<string, string> = {};
    const counts = { ignored: 0 };
    if (cssVars.theme) filterThemeMap(cssVars.theme, light, counts);
    if (cssVars.light) filterThemeMap(cssVars.light, light, counts);
    if (cssVars.dark) filterThemeMap(cssVars.dark, dark, counts);

    const next: StoredTheme = {
      light,
      dark,
      updatedAt: new Date().toISOString(),
    };
    await themeStore.replace(next);
    return json({ ok: true, ...next, ignoredCount: counts.ignored });
  };

  const themeDelete = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    await themeStore.replace({ light: {}, dark: {}, updatedAt: null });
    return json({ ok: true, light: {}, dark: {}, updatedAt: null });
  };

  return {
    "/api/admin/activity": { GET: activity },
    "/api/admin/events": { GET: globalEvents },
    "/api/admin/events/snapshot": { GET: globalEventsSnapshot },
    "/api/admin/events/page": { GET: eventsPage },
    "/api/admin/events/detail": { GET: globalEventDetail },
    "/api/admin/theme": { GET: themeGet, POST: themePost, DELETE: themeDelete },
    "/api/admin/tools": { GET: globalTools },
    "/api/admin/tools/toggle": { POST: toggleTool },
    "/api/admin/fs/browse": { GET: fsBrowse },
    "/api/admin/fs/pick-native": { POST: fsPickNative },
    "/api/admin/repos/:repoId/files": { GET: repoFiles },
    "/api/admin/repos/:repoId/files/manage": { POST: repoFilesManage },
    "/api/admin/repos/:repoId/file": { GET: repoFilePreview, POST: repoFileSave },
    "/api/admin/repos/:repoId/git/changes": { GET: repoGitChanges },
    "/api/admin/repos/:repoId/git/diff": { GET: repoGitDiff },
    "/api/admin/repos/:repoId/git/log": { GET: repoGitLog },
    "/api/admin/repos/:repoId/git/commit": { GET: repoGitCommit },
    "/api/admin/repos/:repoId/git/range-diff": { GET: repoGitRangeDiff },
    "/api/admin/repos/:repoId/events": { GET: repoEvents },
    "/api/admin/repos/:repoId/tools": { GET: repoTools },
    "/api/admin/repos/:repoId/goals": { GET: repoGoalsGet, POST: repoGoalsPost },
    "/api/admin/repos/:repoId/steer": { GET: repoSteerGet, POST: repoSteerPost },
    "/api/admin/repos/:repoId/panel/clear": { POST: repoPanelClear },
    "/api/admin/repos/:repoId/panel/set": { POST: repoPanelSet },
    "/api/admin/repos/:repoId/panel/raw": { GET: repoPanelRaw },
    "/api/admin/repos/:repoId/cmd/kill": { POST: repoKillCmd },
    "/api/admin/repos/:repoId/pause-writes": { POST: repoPauseWrites },
    "/api/admin/repos/:repoId/snapshots/:id/revert": { POST: repoSnapshotRevert },
    "/api/admin/repos/:repoId/test": { POST: repoTest },
    "/api/admin/tunnel/tailscale/status": { GET: tsStatus },
    "/api/admin/tunnel/tailscale/start": { POST: tsStart },
    "/api/admin/tunnel/tailscale/stop": { POST: tsStop },
    "/api/admin/doctor": { GET: doctor },
    "/api/admin/export": { GET: exportConfig },
    "/api/admin/pin/pairing-code": { POST: pairingCode },
    "/api/admin/autostart": { GET: autostartGet, POST: autostartPost },
    "/api/admin/server/restart": { POST: restartServer },
    "/api/admin/server/stop": { POST: stopServer },
  };
}
