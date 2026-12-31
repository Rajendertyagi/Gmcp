import { readdir, rename, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { AppConfig } from "../types.ts";
import type { AppConfigStore } from "../config.ts";
import {
  BackupRestoreError,
  inspectStartupJournals,
  listVerifiedBackups,
  lstatOrNull,
  type MaintenanceController,
} from "../store/backup.ts";
import { inspectDataDirArtifacts } from "../store/database.ts";
import { CURRENT_SCHEMA_VERSION, GMCP_DB_FILENAME } from "../store/schema.ts";
import { EMPTY_THEME, type SqliteThemeStore, type StoredTheme } from "../store/sqlite/theme.ts";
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
import { handleMcpRequest, invalidateAllSessions } from "../mcp/transport.ts";
import { checkOAuthDiscovery, checkPublicHealth } from "../tunnel/health-check.ts";
import type { TunnelOperationCoordinator } from "../tunnel/coordinator.ts";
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
import { createAdminGitRoutes } from "./routes-git.ts";
import { createAdminMonitorRoutes } from "./routes-monitor.ts";
import { guardAdminRequest } from "./routes-admin.ts";
import type { GitService } from "../git/service.ts";
import type { GitApprovalQueue } from "../git/approvals.ts";

type BunServer = {
  timeout(req: Request, seconds: number): void;
};

export interface AdminV2Deps {
  config: AppConfig;
  configStore?: AppConfigStore;
  repos: RepoRegistryStore;
  tokens: TokenStore;
  oauth?: OAuthStore;
  audit: AuditLog;
  events: RepoEventBus;
  snapshots: SnapshotStore;
  goals?: GoalsStore;
  steer?: SteerStore;
  theme?: SqliteThemeStore;
  maintenance?: MaintenanceController;
  watchdog?: TunnelWatchdog;
  tailscale?: TailscaleFunnelController;
  tunnelCoordinator?: TunnelOperationCoordinator;
  getListeningPort?: () => number;
  getFallbackAdminToken?: () => string | null;
  onConfigReloaded?: () => Promise<void>;
  version: string;
  serverName: string;
  instanceId: string;
  dataDir: string;
  getPublicBaseUrl: () => string;
  shutdownSignal?: AbortSignal;
  requestShutdown?: (reason: string, exitCode?: number) => void;
  jobObjectAttached?: boolean;
  gitService?: GitService;
  gitApprovals?: GitApprovalQueue;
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
  const guard = (req: Request) => guardAdminRequest(req, () => deps.tokens);
  const guardWithRecoveryFallback = (req: Request) =>
    guardAdminRequest(req, () => deps.tokens, {
      fallbackAdminToken: deps.getFallbackAdminToken,
    });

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
      const maxPreview = Math.min(deps.config.limits.maxFileReadBytes, 524_288);
      const fileState = await readRepoTextFile({ root, relPath: rel, maxBytes: maxPreview });
      return json({
        ok: true,
        repoId,
        path: fileState.relClean,
        size: fileState.size,
        isBinary: fileState.isBinary,
        sha256: fileState.sha256,
        content: fileState.decoded?.content ?? "",
        ...(fileState.decoded ? { encoding: fileState.decoded.encoding, hasBom: fileState.decoded.hasBom, eol: fileState.decoded.eol } : {}),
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
      ...(deps.maintenance ? { maintenance: deps.maintenance } : {}),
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
            readOnly: ctx.readOnly,
          },
          relPath: relClean,
          content: "",
          mode: "create",
          expectedExists: false,
          computeDiff: false,
          maxFileReadBytes: deps.config.limits.maxFileReadBytes,
          maxFileWriteBytes: deps.config.limits.maxFileWriteBytes,
          snapshots: deps.snapshots,
          maintenance: deps.maintenance,
          allowEditsWithoutBackup: deps.config.allowEditsWithoutBackup,
        });
        await deps.audit.append({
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
          return json({ ok: false, code: err.code, error: `Already exists: ${targetPath}`, ...(err.conflict ? { ...err.conflict } : {}) }, 409);
        }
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
        return json({ ok: false, error: msg }, err instanceof FileOpError && err.code === "WRITE_FORBIDDEN" ? 403 : 400);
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
          return await runUnderMaintenanceLease(deps.maintenance, () =>
            withPathLocks([{ path: fromAbs, mode: "subtree" }], async () => {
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

      const res = await executeFsManage(ctx, deps.config.limits, exec, manageInput);
      const text = res.content[0]?.type === "text" ? res.content[0].text : "";
      if (res.isError) {
        if (text.toLowerCase().includes("maintenance")) {
          return Response.json(
            { ok: false, code: "MAINTENANCE_ACTIVE", error: "Server is undergoing storage maintenance. Retry shortly." },
            { status: 503, headers: { "Retry-After": "5" } },
          );
        }
        const status = text.toLowerCase().includes("not found") ? 404 : 400;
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

  const repoFileSaveSchema = z.object({
    path: z.string().min(1),
    content: z.string(),
    expectedSha256: z.string().min(1).optional(),
    expectedExists: z.boolean().optional(),
    force: z.boolean().optional(),
  });

  const repoFileSave = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);
    const ctx = toRepoContext(repo, false);
    if (repo.pausedWrites) {
      return json({ ok: false, error: "Writes are currently paused for this repository" }, 403);
    }
    if (!repo.allowWrite || ctx.readOnly) {
      return json({ ok: false, error: "Repository is read-only" }, 403);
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

    try {
      const res = await writeRepoTextFile({
        policy: {
          repoId,
          root: path.resolve(repo.path),
          allowWrite: repo.allowWrite,
          pausedWrites: repo.pausedWrites,
          readOnly: ctx.readOnly,
        },
        relPath: parsed.data.path,
        content: parsed.data.content,
        mode: "overwrite",
        ...(parsed.data.expectedSha256 !== undefined ? { expectedSha256: parsed.data.expectedSha256 } : {}),
        ...(parsed.data.expectedExists !== undefined ? { expectedExists: parsed.data.expectedExists } : {}),
        ...(parsed.data.force !== undefined ? { force: parsed.data.force } : {}),
        requireConflictGuard: true,
        maxFileReadBytes: deps.config.limits.maxFileReadBytes,
        maxFileWriteBytes: deps.config.limits.maxFileWriteBytes,
        snapshots: deps.snapshots,
        maintenance: deps.maintenance,
        allowEditsWithoutBackup: deps.config.allowEditsWithoutBackup,
      });
      if (res.diff) {
        deps.events.recordDiff({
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
        return json({ ok: false, code: err.code, error: err.message, ...(err.conflict ? { ...err.conflict } : {}) }, status);
      }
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
    let unregisterSse: (() => void) | undefined;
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
      unregisterSse?.();
      unregisterSse = undefined;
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
        unregisterSse = deps.maintenance?.registerSseStream(onAbort);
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
    if (deps.maintenance && deps.maintenance.getState() !== "idle") {
      return Response.json(
        { ok: false, code: "MAINTENANCE_ACTIVE", error: "Server is undergoing storage maintenance. Retry shortly." },
        { status: 503, headers: { "Retry-After": "5" } },
      );
    }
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
    if (deps.maintenance && deps.maintenance.getState() !== "idle") {
      return Response.json(
        { ok: false, code: "MAINTENANCE_ACTIVE", error: "Server is undergoing storage maintenance. Retry shortly." },
        { status: 503, headers: { "Retry-After": "5" } },
      );
    }
    const denied = await guard(req);
    if (denied) return denied;
    return createSseResponse(
      req,
      server,
      () => ({
        type: "snapshot",
        ...deps.events.getGlobalSnapshot(),
        ...(deps.gitApprovals ? { approvals: deps.gitApprovals.listPending() } : {}),
      }),
      (send) => {
        const unsubEvents = deps.events.subscribeAll((msg: GlobalLiveMessage) => send(msg));
        const unsubApprovals = deps.gitApprovals?.onChange((pending) => {
          send({ type: "approvals", items: pending });
        });
        return () => {
          unsubEvents();
          unsubApprovals?.();
        };
      },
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

  const repoSnapshotRevertSchema = z.object({
    expectedCurrentSha256: z.string().min(1).optional(),
    expectedCurrentExists: z.boolean().optional(),
    force: z.boolean().optional(),
  });

  const repoSnapshotRevert = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    const snapId = param(req, "id");
    if (!repoId || !snapId) return json({ ok: false, error: "Missing repoId or snapshot id" }, 400);
    const repo = await deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);
    const ctx = toRepoContext(repo, false);
    if (repo.pausedWrites) {
      return json({ ok: false, error: "Writes are currently paused for this repository" }, 403);
    }
    if (!repo.allowWrite || ctx.readOnly) {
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
          readOnly: ctx.readOnly,
        },
        snapshotId: snapId,
        ...(parsed.data.expectedCurrentSha256 !== undefined ? { expectedCurrentSha256: parsed.data.expectedCurrentSha256 } : {}),
        ...(parsed.data.expectedCurrentExists !== undefined ? { expectedCurrentExists: parsed.data.expectedCurrentExists } : {}),
        ...(parsed.data.force !== undefined ? { force: parsed.data.force } : {}),
        requireConflictGuard: true,
        snapshots: deps.snapshots,
        maintenance: deps.maintenance,
        allowEditsWithoutBackup: deps.config.allowEditsWithoutBackup,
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
    deps.watchdog?.cancelRecovery();
    const op = deps.tunnelCoordinator?.begin("manual_start");
    try {
      const result = await tsController.start(deps.getListeningPort?.() ?? deps.config.port, httpsPort, {
        ...(op ? { signal: op.signal, operationId: op.id } : {}),
      });
      if (op && !op.isCurrent()) {
        if (result.ok) {
          await tsController.stop({ skipStatus: true, onlyIfOperationId: op.id, preserveManagedIntent: true });
        }
        return json(
          {
            ok: false,
            code: "cancelled",
            error: "Tailscale Funnel start superseded by a newer tunnel operation.",
            tailscale: tsController.getCachedStatus(),
            publicBaseUrl: deps.config.publicBaseUrl,
          },
          409,
        );
      }
      if (result.ok && result.publicUrl && deps.configStore) {
        let applied = false;
        let saved: AppConfig;
        try {
          saved = await deps.configStore.update((c) => {
            if (op && !op.isCurrent()) return c;
            if (deps.maintenance && deps.maintenance.getState() !== "idle") return c;
            applied = true;
            return {
              ...c,
              tailscaleHttpsPort: httpsPort,
              publicBaseUrl: result.publicUrl!,
              autoStartTailscaleFunnel: true,
            };
          });
        } catch (err) {
          const isMaintenance = err instanceof BackupRestoreError && err.code === "MAINTENANCE_ACTIVE";
          tsController.setPendingUrlPersist(true);
          return json(
            {
              ok: false,
              code: isMaintenance ? "MAINTENANCE_ACTIVE" : "CONFIG_PERSIST_FAILED",
              pendingPersist: true,
              error: isMaintenance
                ? "Tailscale Funnel started, but settings could not be saved during maintenance. The URL will be published automatically once maintenance finishes."
                : `Tailscale Funnel started, but settings could not be saved (${err instanceof Error ? err.message : String(err)}). The watchdog will retry publishing.`,
              tailscale: result.status,
              publicBaseUrl: deps.config.publicBaseUrl,
            },
            isMaintenance ? 503 : 500,
          );
        }
        if (!applied) {
          if (op && op.isCurrent() && deps.maintenance && deps.maintenance.getState() !== "idle" && tsController.isManagedIntentActive()) {
            tsController.setPendingUrlPersist(true);
            return json(
              {
                ok: false,
                code: "MAINTENANCE_ACTIVE",
                pendingPersist: true,
                error: "Tailscale Funnel started, but settings could not be saved during maintenance. The URL will be published automatically once maintenance finishes.",
                tailscale: result.status,
                publicBaseUrl: deps.config.publicBaseUrl,
              },
              503,
            );
          }
          await tsController.stop({
            skipStatus: true,
            ...(op ? { onlyIfOperationId: op.id } : {}),
            preserveManagedIntent: true,
          });
          return json(
            {
              ok: false,
              code: "cancelled",
              error: "Tailscale Funnel start superseded before settings were saved.",
              tailscale: tsController.getCachedStatus(),
              publicBaseUrl: deps.config.publicBaseUrl,
            },
            409,
          );
        }
        tsController.setPendingUrlPersist(false);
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
              result.code === "port_in_use" ||
              result.code === "cancelled"
            ? 409
            : 500,
      );
    } finally {
      op?.finish();
    }
  };

  const tsStop = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    const op = deps.tunnelCoordinator?.begin("manual_stop");
    try {
      const prevManagedUrl = tsController.getManagedUrl();
      deps.watchdog?.cancelRecovery();
      const res = await tsController.stop();
      const norm = (s: string) => {
        try {
          return new URL(s).origin.toLowerCase();
        } catch {
          return s.trim().replace(/\/+$/, "").toLowerCase();
        }
      };
      let clearedPublic = false;
      if (deps.configStore) {
        const saved = await deps.configStore.update((c) => {
          if (op && !op.isCurrent()) return c;
          const clearPublic = Boolean(prevManagedUrl && c.publicBaseUrl && norm(c.publicBaseUrl) === norm(prevManagedUrl));
          clearedPublic = clearPublic;
          return {
            ...c,
            autoStartTailscaleFunnel: false,
            ...(clearPublic ? { publicBaseUrl: "" } : {}),
          };
        });
        if (!op || op.isCurrent()) {
          deps.config.autoStartTailscaleFunnel = saved.autoStartTailscaleFunnel;
          if (clearedPublic) deps.config.publicBaseUrl = saved.publicBaseUrl;
        }
      } else if (!op || op.isCurrent()) {
        const clearPublic = Boolean(prevManagedUrl && deps.config.publicBaseUrl && norm(deps.config.publicBaseUrl) === norm(prevManagedUrl));
        clearedPublic = clearPublic;
        deps.config.autoStartTailscaleFunnel = false;
        if (clearPublic) deps.config.publicBaseUrl = "";
      }
      if (clearedPublic && (!op || op.isCurrent())) deps.watchdog?.markIdle();
      return json({ ok: res.ok, stopped: res.stopped, tailscale: res.status, publicBaseUrl: deps.config.publicBaseUrl });
    } finally {
      op?.finish();
    }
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

    if (process.platform === "win32") {
      checks.push({
        name: "Process tree isolation",
        status: deps.jobObjectAttached === true ? "ok" : "warn",
        detail:
          deps.jobObjectAttached === true
            ? "Windows Job Object attached (KILL_ON_JOB_CLOSE active)"
            : deps.jobObjectAttached === false
              ? "Supervised without Windows Job Object (degraded fallback mode)"
              : "Running unsupervised (no Windows Job Object attached)",
      });
    }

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

  let lifecycleActionInProgress: "restart" | "stop" | null = null;

  const restartServer = async (req: Request): Promise<Response> => {
    const denied = await guardWithRecoveryFallback(req);
    if (denied) return denied;
    const supervised = process.env.GMCP_SUPERVISED === "1";
    if (lifecycleActionInProgress !== null) {
      return json({
        ok: true,
        alreadyInProgress: true,
        scheduled: lifecycleActionInProgress === "restart",
        mode: supervised ? "supervisor" : "detached",
        message:
          lifecycleActionInProgress === "restart"
            ? "Restart already in progress..."
            : "Shutdown already in progress...",
      });
    }
    lifecycleActionInProgress = "restart";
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
    if (!deps.steer) {
      return json({
        ok: true,
        repoId,
        notes: [],
        pendingCount: 0,
        shownCount: 0,
        ackedCount: 0,
        unackedCount: 0,
      });
    }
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
      z.object({ action: z.literal("clear"), scope: z.enum(["all", "pending", "shown", "acked"]).optional() }),
    ]);
    const parsed = schema.safeParse(body);
    if (!parsed.success) return json({ ok: false, error: "Invalid steer action payload" }, 400);

    const safeNotifySteer = () => {
      try {
        deps.events.notifySteerChanged(repoId);
      } catch (notifyErr) {
        console.warn("[gmcp] steer SSE notification failed:", notifyErr);
      }
    };

    const d = parsed.data;
    if (d.action === "add") {
      const res = await deps.steer.add(repoId, d.text);
      if (res.ok) safeNotifySteer();
      return json(res, res.ok ? 200 : 400);
    }
    if (d.action === "delete") {
      const res = await deps.steer.remove(repoId, d.id);
      if (res.ok) safeNotifySteer();
      return json(res, res.ok ? 200 : 404);
    }
    const res = await deps.steer.clear(repoId, d.scope ?? "all");
    if (res.removedCount > 0) safeNotifySteer();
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
    const denied = await guardWithRecoveryFallback(req);
    if (denied) return denied;
    if (lifecycleActionInProgress !== null) {
      return json({
        ok: true,
        alreadyInProgress: true,
        scheduled: lifecycleActionInProgress === "restart",
        mode: process.env.GMCP_SUPERVISED === "1" ? "supervisor" : "detached",
        message:
          lifecycleActionInProgress === "stop"
            ? "Shutdown already in progress..."
            : "Restart already in progress...",
      });
    }
    lifecycleActionInProgress = "stop";
    setTimeout(() => {
      if (deps.requestShutdown) deps.requestShutdown("stop", 0);
      else process.emit("SIGTERM", "SIGTERM");
    }, 250).unref();
    return json({ ok: true, message: "Stopping GMcp..." });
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
        await invalidateAllSessions();
      } catch (err) {
        sessionWarning = "Saved, but failed to reset active MCP sessions";
        console.warn("[gmcp] toggleTool invalidateAllSessions failed", err);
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
    const saved = deps.theme ? await deps.theme.load() : EMPTY_THEME;
    return json({ ok: true, light: saved.light ?? {}, dark: saved.dark ?? {}, updatedAt: saved.updatedAt ?? null });
  };

  const themePost = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    if (!deps.theme) {
      return json({ ok: false, error: "Theme store not available" }, 501);
    }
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
    await deps.theme.replace(next);
    return json({ ok: true, ...next, ignoredCount: counts.ignored });
  };

  const themeDelete = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    if (!deps.theme) {
      return json({ ok: false, error: "Theme store not available" }, 501);
    }
    await deps.theme.replace({ light: {}, dark: {}, updatedAt: null });
    return json({ ok: true, light: {}, dark: {}, updatedAt: null });
  };

  const mapStorageError = (err: unknown): { status: number; code: string; error: string } => {
    if (err instanceof BackupRestoreError) {
      switch (err.code) {
        case "CONFLICT_JOURNAL":
        case "JOURNAL_INVALID":
        case "MAINTENANCE_ACTIVE":
        case "LOCK_ERROR":
        case "DRAIN_TIMEOUT":
          return { status: 409, code: err.code, error: err.message };
        case "INVALID_BACKUP":
        case "INTEGRITY_FAILED":
        case "UNSAFE_ARTIFACT":
        case "CONFIG_INVALID":
          return { status: 422, code: err.code, error: err.message };
        default:
          return { status: 500, code: err.code, error: err.message };
      }
    }
    return {
      status: 500,
      code: "INTERNAL_ERROR",
      error: err instanceof Error ? err.message : String(err),
    };
  };

  const storageRestoreSchema = z.discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("backup"),
        generationId: z.string().min(1),
        revokeTokens: z.boolean().default(true),
        confirm: z.literal("RESTORE"),
      })
      .strict(),
    z
      .object({
        kind: z.literal("config_backup"),
        confirm: z.literal("RESTORE_CONFIG"),
      })
      .strict(),
  ]);

  const storageResetSchema = z
    .object({
      confirm: z.literal("FACTORY_RESET"),
    })
    .strict();

  const storageStatus = async (req: Request): Promise<Response> => {
    const denied = await guardWithRecoveryFallback(req);
    if (denied) return denied;
    const maintenance = deps.maintenance;
    const dbPath = path.join(deps.dataDir, GMCP_DB_FILENAME);
    const walPath = `${dbPath}-wal`;
    const dbStat = lstatOrNull(dbPath);
    const walStat = lstatOrNull(walPath);
    const journals = await inspectStartupJournals(deps.dataDir);
    const artifacts = inspectDataDirArtifacts(deps.dataDir);
    const telemetry = maintenance?.getMaintenanceStatus() ?? {
      state: "idle" as const,
      activeDbOps: 0,
      sseStreamCount: 0,
      lastDailyBackupMs: 0,
      lastVacuumDurationMs: null,
      hasUnresolvedJournals: false,
      dbOpen: true,
    };

    let backups: Awaited<ReturnType<typeof listVerifiedBackups>> = [];
    let backupsError: string | null = null;
    if (maintenance) {
      try {
        backups = await listVerifiedBackups(deps.dataDir, maintenance.getLock());
      } catch (err) {
        backupsError = err instanceof Error ? err.message : String(err);
      }
    }

    return json({
      ok: true,
      backend: "sqlite",
      dbPath,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      dbBytes: dbStat?.isFile() ? dbStat.size : 0,
      walBytes: walStat?.isFile() ? walStat.size : 0,
      maintenance: telemetry,
      journals: {
        migrationJournalPresent: journals.migrationJournalPresent,
        restoreJournalPresent: journals.restoreJournalPresent,
        restoreJournalState: journals.restoreJournalState,
        resetJournalPresent: journals.resetJournalPresent,
        resetJournalState: journals.resetJournalState,
      },
      artifacts,
      backups: backups.map((b) => ({
        generationId: b.generationId,
        createdAtIso: b.createdAtIso,
        reason: b.reason,
        dbBytes: b.dbBytes,
        schemaVersion: b.schemaVersion,
        verified: b.verified,
      })),
      ...(backupsError ? { backupsError } : {}),
    });
  };

  const storageBackupCreate = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    if (!deps.maintenance) {
      return json({ ok: false, error: "Maintenance controller not available" }, 501);
    }
    try {
      const result = await deps.maintenance.createBackup("manual");
      return json({
        ok: true,
        backup: {
          generationId: result.manifest.generationId,
          createdAtIso: result.manifest.createdAtIso,
          reason: result.manifest.reason,
          dbBytes: result.manifest.dbBytes,
          schemaVersion: result.manifest.schemaVersion,
          verified: true,
        },
        prunedGenerations: result.prunedGenerations,
      });
    } catch (err) {
      const mapped = mapStorageError(err);
      return json({ ok: false, code: mapped.code, error: mapped.error }, mapped.status);
    }
  };

  const storageRestore = async (req: Request): Promise<Response> => {
    const denied = await guardWithRecoveryFallback(req);
    if (denied) return denied;
    if (!deps.maintenance) {
      return json({ ok: false, error: "Maintenance controller not available" }, 501);
    }
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }
    const parsed = storageRestoreSchema.safeParse(body);
    if (!parsed.success) {
      return json({ ok: false, code: "INVALID_PAYLOAD", error: "Invalid restore request", issues: parsed.error.issues }, 400);
    }
    try {
      if (parsed.data.kind === "backup") {
        const result = await deps.maintenance.restoreFromBackup({
          generationId: parsed.data.generationId,
          revokeTokens: parsed.data.revokeTokens,
          reopenAfterCommit: true,
        });
        return json({ ok: true, kind: "backup", result });
      }
      const result = await deps.maintenance.recoverConfigFromBackup();
      await deps.onConfigReloaded?.();
      return json({ ok: true, kind: "config_backup", result });
    } catch (err) {
      const mapped = mapStorageError(err);
      return json({ ok: false, code: mapped.code, error: mapped.error }, mapped.status);
    }
  };

  const storageReset = async (req: Request): Promise<Response> => {
    const denied = await guardWithRecoveryFallback(req);
    if (denied) return denied;
    if (!deps.maintenance) {
      return json({ ok: false, error: "Maintenance controller not available" }, 501);
    }
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }
    const parsed = storageResetSchema.safeParse(body);
    if (!parsed.success) {
      return json({ ok: false, code: "INVALID_PAYLOAD", error: "Type FACTORY_RESET to confirm.", issues: parsed.error.issues }, 400);
    }
    try {
      const result = await deps.maintenance.factoryReset({ reopenAfterCommit: true });
      return json({ ok: true, result });
    } catch (err) {
      const mapped = mapStorageError(err);
      return json({ ok: false, code: mapped.code, error: mapped.error }, mapped.status);
    }
  };

  const storageVacuum = async (req: Request): Promise<Response> => {
    const denied = await guard(req);
    if (denied) return denied;
    if (!deps.maintenance) {
      return json({ ok: false, error: "Maintenance controller not available" }, 501);
    }
    try {
      const result = await deps.maintenance.runVacuum();
      return json({ ok: true, ...result });
    } catch (err) {
      const mapped = mapStorageError(err);
      return json({ ok: false, code: mapped.code, error: mapped.error }, mapped.status);
    }
  };

  return {
    "/api/admin/activity": { GET: activity },
    "/api/admin/events": { GET: globalEvents },
    "/api/admin/events/snapshot": { GET: globalEventsSnapshot },
    "/api/admin/events/page": { GET: eventsPage },
    "/api/admin/events/detail": { GET: globalEventDetail },
    "/api/admin/theme": { GET: themeGet, POST: themePost, DELETE: themeDelete },
    "/api/admin/storage/status": { GET: storageStatus },
    "/api/admin/storage/backups/create": { POST: storageBackupCreate },
    "/api/admin/storage/restore": { POST: storageRestore },
    "/api/admin/storage/reset": { POST: storageReset },
    "/api/admin/storage/vacuum": { POST: storageVacuum },
    "/api/admin/tools": { GET: globalTools },
    "/api/admin/tools/toggle": { POST: toggleTool },
    "/api/admin/fs/browse": { GET: fsBrowse },
    "/api/admin/fs/pick-native": { POST: fsPickNative },
    "/api/admin/repos/:repoId/files": { GET: repoFiles },
    "/api/admin/repos/:repoId/files/manage": { POST: repoFilesManage },
    "/api/admin/repos/:repoId/file": { GET: repoFilePreview, POST: repoFileSave },
    ...createAdminGitRoutes({
      get repos() { return deps.repos; },
      get config() { return deps.config; },
      ...(deps.configStore ? { get configStore() { return deps.configStore; } } : {}),
      get audit() { return deps.audit; },
      ...(deps.gitService ? { gitService: deps.gitService } : {}),
      ...(deps.gitApprovals ? { gitApprovals: deps.gitApprovals } : {}),
      guard,
    }),
    ...createAdminMonitorRoutes({
      get repos() { return deps.repos; },
      get events() { return deps.events; },
      get audit() { return deps.audit; },
      ...(deps.gitService ? { gitService: deps.gitService } : {}),
      ...(deps.gitApprovals ? { gitApprovals: deps.gitApprovals } : {}),
      guard,
    }),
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
