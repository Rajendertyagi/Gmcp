import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ChevronRight,
  ChevronDown,
  Copy,
  FileCode,
  FilePlus,
  Folder,
  FolderOpen,
  FolderOpenDot,
  FolderPlus,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { api, type FileEntry } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { createRepoRequestGuard } from "@/lib/repo-request-guard";
import { cn, fmtBytes } from "@/lib/utils";

export interface GitChangeFile {
  path: string;
  status: "M" | "A" | "D" | "R" | "?";
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
}

export interface FileTreeMutationEvent {
  action: "create" | "mkdir" | "rename" | "duplicate" | "delete";
  path: string;
  newPath?: string;
  isDir?: boolean;
}

type MenuTarget = {
  path: string;
  name: string;
  isDir: boolean;
  gitStatus?: GitChangeFile["status"];
};

type PromptState =
  | { kind: "create"; parentDir: string }
  | { kind: "mkdir"; parentDir: string }
  | { kind: "rename"; target: MenuTarget }
  | null;

type MenuItemSpec =
  | { kind: "separator"; id: string }
  | {
      kind: "action";
      id: string;
      label: string;
      icon: typeof Copy;
      disabled?: boolean;
      destructive?: boolean;
      onSelect: () => void;
    };

function statusBadgeColor(status: GitChangeFile["status"]): string {
  if (status === "M") return "text-warning";
  if (status === "A" || status === "?") return "text-success";
  if (status === "D") return "text-destructive";
  return "text-primary";
}

function parentDirOf(relPath: string): string {
  const normalized = relPath.replaceAll("\\", "/").replace(/\/+$/, "");
  const idx = normalized.lastIndexOf("/");
  return idx <= 0 ? "." : normalized.slice(0, idx);
}

function joinRelPath(dir: string, name: string): string {
  const cleanDir = dir.replaceAll("\\", "/").replace(/\/+$/, "");
  const cleanName = name.trim().replaceAll("\\", "/").replace(/^\/+/, "");
  if (!cleanDir || cleanDir === ".") return cleanName;
  return `${cleanDir}/${cleanName}`;
}

function buildFullPath(repoPath: string, relPath: string): string {
  const sep = repoPath.includes("\\") ? "\\" : "/";
  const base = repoPath.replace(/[\\/]+$/, "");
  const rel = relPath.replaceAll("/", sep).replaceAll("\\", sep);
  if (!rel || rel === ".") return base;
  return `${base}${sep}${rel}`;
}

function isSameOrInsideRel(candidate: string, target: string): boolean {
  const a = candidate.replaceAll("\\", "/").replace(/\/+$/, "");
  const b = target.replaceAll("\\", "/").replace(/\/+$/, "");
  return a === b || a.startsWith(`${b}/`);
}

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const WINDOWS_INVALID_CHARS = /[<>:"|?*\x00-\x1f]/;

function validateEntryName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "Name cannot be empty";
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

function isLocalBrowserHost(): boolean {
  if (typeof window === "undefined") return false;
  const h = window.location.hostname.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

export function FileTree({
  repoId,
  repoPath,
  gitFiles,
  selectedPath,
  selectedDirty = false,
  canWrite = true,
  isLocal,
  onSelectFile,
  onFileMutated,
  refreshKey,
}: {
  repoId: string;
  repoPath?: string;
  gitFiles: GitChangeFile[];
  selectedPath: string | null;
  selectedDirty?: boolean;
  canWrite?: boolean;
  isLocal?: boolean;
  onSelectFile: (relPath: string) => void;
  onFileMutated?: (event: FileTreeMutationEvent) => void;
  refreshKey?: number;
}) {
  const allowReveal = isLocal ?? isLocalBrowserHost();
  const [cache, setCache] = useState<Record<string, FileEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(["."]));
  const [filter, setFilter] = useState("");
  const [changedOnly, setChangedOnly] = useState(false);
  const [loadingDir, setLoadingDir] = useState<string | null>(null);
  const [prompt, setPrompt] = useState<PromptState>(null);
  const [promptValue, setPromptValue] = useState("");
  const [promptError, setPromptError] = useState<string | null>(null);
  const [promptBusy, setPromptBusy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<MenuTarget | null>(null);
  const guardRef = useRef(createRepoRequestGuard(repoId));

  useLayoutEffect(() => {
    const guard = guardRef.current;
    guard.activateRepo(repoId);
    return () => {
      guard.invalidate();
    };
  }, [repoId]);

  const loadDir = useCallback(
    async (dirPath: string) => {
      if (!guardRef.current.canStartRequest(repoId)) return;
      const token = guardRef.current.beginChannel(`dir:${dirPath}`, repoId);
      setLoadingDir(dirPath);
      try {
        const res = await api<{ entries: FileEntry[] }>(
          `/api/admin/repos/${encodeURIComponent(token.repoId)}/files?path=${encodeURIComponent(dirPath)}`,
        );
        if (!guardRef.current.isChannelCurrent(token)) return;
        setCache((prev) => ({ ...prev, [dirPath]: res.entries }));
      } catch {
        if (!guardRef.current.isChannelCurrent(token)) return;
        // leave empty on failure
      } finally {
        if (guardRef.current.isChannelCurrent(token)) {
          setLoadingDir((cur) => (cur === dirPath ? null : cur));
        }
      }
    },
    [repoId],
  );

  useEffect(() => {
    setCache({});
    setExpanded(new Set(["."]));
    void loadDir(".");
  }, [repoId, loadDir, refreshKey]);

  const statusMap = useMemo(() => {
    const m = new Map<string, GitChangeFile>();
    for (const f of gitFiles) m.set(f.path, f);
    return m;
  }, [gitFiles]);

  const dirtyDirs = useMemo(() => {
    const dirs = new Set<string>();
    for (const f of gitFiles) {
      const parts = f.path.split("/");
      let cur = "";
      for (let i = 0; i < parts.length - 1; i++) {
        cur = cur ? `${cur}/${parts[i]}` : parts[i]!;
        dirs.add(cur);
      }
    }
    return dirs;
  }, [gitFiles]);

  const toggleDir = (dirPath: string) => {
    if (!guardRef.current.canStartRequest(repoId)) return;
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) {
        next.delete(dirPath);
      } else {
        next.add(dirPath);
        if (!cache[dirPath]) void loadDir(dirPath);
      }
      return next;
    });
  };

  const refreshAll = () => {
    if (!guardRef.current.canStartRequest(repoId)) return;
    const openDirs = [...expanded];
    setCache({});
    for (const d of openDirs) void loadDir(d);
  };

  const refreshDirs = async (dirs: string[]) => {
    if (!guardRef.current.canStartRequest(repoId)) return;
    const unique = [...new Set(dirs.map((d) => d || "."))];
    await Promise.all(unique.map((d) => loadDir(d)));
  };

  const callManage = async (payload: {
    action: "create" | "mkdir" | "rename" | "duplicate" | "delete" | "reveal";
    path: string;
    newPath?: string;
    recursive?: boolean;
  }) => {
    return api<{ ok: boolean; path?: string; from?: string; to?: string; recycled?: boolean; warning?: string }>(
      `/api/admin/repos/${encodeURIComponent(repoId)}/files/manage`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`Copied ${label}`);
    } catch {
      toast.error("Clipboard copy failed");
    }
  };

  const runReveal = async (relPath: string) => {
    if (!guardRef.current.canStartRequest(repoId)) return;
    const gen = guardRef.current.currentGenerationToken();
    try {
      await callManage({ action: "reveal", path: relPath });
    } catch (err) {
      if (!guardRef.current.isGenerationCurrent(gen)) return;
      toast.error(err instanceof Error ? err.message : "Reveal in Explorer failed");
    }
  };

  const runDuplicate = async (target: MenuTarget) => {
    if (!guardRef.current.canStartRequest(repoId)) return;
    const gen = guardRef.current.currentGenerationToken();
    try {
      const res = await callManage({ action: "duplicate", path: target.path });
      if (!guardRef.current.isGenerationCurrent(gen)) return;
      const createdPath = res.to ?? target.path;
      await refreshDirs([parentDirOf(target.path)]);
      if (!guardRef.current.isGenerationCurrent(gen)) return;
      toast.success(`Duplicated to ${createdPath}`);
      if (res.warning) toast.warning(res.warning);
      onFileMutated?.({
        action: "duplicate",
        path: target.path,
        newPath: createdPath,
        isDir: target.isDir,
      });
    } catch (err) {
      if (!guardRef.current.isGenerationCurrent(gen)) return;
      toast.error(err instanceof Error ? err.message : "Duplicate failed");
    }
  };

  const runDelete = async (target: MenuTarget) => {
    if (!guardRef.current.canStartRequest(repoId)) return;
    const gen = guardRef.current.currentGenerationToken();
    try {
      const res = await callManage({ action: "delete", path: target.path, recursive: target.isDir });
      if (!guardRef.current.isGenerationCurrent(gen)) return;
      if (target.isDir) {
        setExpanded((prev) => {
          const next = new Set<string>();
          for (const d of prev) {
            if (!isSameOrInsideRel(d, target.path)) next.add(d);
          }
          return next;
        });
        setCache((prev) => {
          const next: Record<string, FileEntry[]> = {};
          for (const [k, v] of Object.entries(prev)) {
            if (!isSameOrInsideRel(k, target.path)) next[k] = v;
          }
          return next;
        });
      }
      await refreshDirs([parentDirOf(target.path)]);
      if (!guardRef.current.isGenerationCurrent(gen)) return;
      toast.success(res.recycled ? `Moved ${target.name} to Recycle Bin` : `Deleted ${target.name}`);
      if (res.warning) toast.warning(res.warning);
      onFileMutated?.({ action: "delete", path: target.path, isDir: target.isDir });
    } catch (err) {
      if (!guardRef.current.isGenerationCurrent(gen)) return;
      toast.error(err instanceof Error ? err.message : "Delete failed");
    }
  };

  const openPrompt = (next: PromptState, initialValue: string) => {
    setPrompt(next);
    setPromptValue(initialValue);
    setPromptError(null);
  };

  const submitPrompt = async () => {
    if (!prompt || !guardRef.current.canStartRequest(repoId)) return;
    const trimmed = promptValue.trim();
    const validationError = validateEntryName(trimmed);
    if (validationError) {
      setPromptError(validationError);
      return;
    }
    const gen = guardRef.current.currentGenerationToken();
    setPromptError(null);
    setPromptBusy(true);
    try {
      if (prompt.kind === "create") {
        const rel = joinRelPath(prompt.parentDir, trimmed);
        const res = await callManage({ action: "create", path: rel });
        if (!guardRef.current.isGenerationCurrent(gen)) return;
        const created = res.path ?? rel;
        setExpanded((prev) => new Set(prev).add(prompt.parentDir));
        await refreshDirs([prompt.parentDir, parentDirOf(created)]);
        if (!guardRef.current.isGenerationCurrent(gen)) return;
        toast.success(`Created ${created}`);
        onFileMutated?.({ action: "create", path: created, isDir: false });
        onSelectFile(created);
      } else if (prompt.kind === "mkdir") {
        const rel = joinRelPath(prompt.parentDir, trimmed);
        const res = await callManage({ action: "mkdir", path: rel });
        if (!guardRef.current.isGenerationCurrent(gen)) return;
        const created = res.path ?? rel;
        setExpanded((prev) => new Set(prev).add(prompt.parentDir));
        await refreshDirs([prompt.parentDir, parentDirOf(created)]);
        if (!guardRef.current.isGenerationCurrent(gen)) return;
        toast.success(`Created folder ${created}`);
        onFileMutated?.({ action: "mkdir", path: created, isDir: true });
      } else {
        const target = prompt.target;
        const rel = joinRelPath(parentDirOf(target.path), trimmed);
        if (rel === target.path) {
          setPrompt(null);
          return;
        }
        const res = await callManage({ action: "rename", path: target.path, newPath: rel });
        if (!guardRef.current.isGenerationCurrent(gen)) return;
        const renamedTo = res.to ?? rel;
        const dirsToRefresh = [parentDirOf(target.path), parentDirOf(renamedTo)];
        if (target.isDir) {
          const remapPath = (p: string) =>
            p === target.path
              ? renamedTo
              : p.startsWith(`${target.path}/`)
                ? `${renamedTo}${p.slice(target.path.length)}`
                : p;
          for (const d of expanded) {
            if (isSameOrInsideRel(d, target.path)) {
              dirsToRefresh.push(remapPath(d));
            }
          }
          setExpanded((prev) => {
            const next = new Set<string>();
            for (const d of prev) next.add(remapPath(d));
            return next;
          });
          setCache((prev) => {
            const next: Record<string, FileEntry[]> = {};
            for (const [k, v] of Object.entries(prev)) {
              if (!isSameOrInsideRel(k, target.path)) next[k] = v;
            }
            return next;
          });
        }
        await refreshDirs(dirsToRefresh);
        if (!guardRef.current.isGenerationCurrent(gen)) return;
        toast.success(`Renamed to ${renamedTo}`);
        if (res.warning) toast.warning(res.warning);
        onFileMutated?.({
          action: "rename",
          path: target.path,
          newPath: renamedTo,
          isDir: target.isDir,
        });
      }
      setPrompt(null);
    } catch (err) {
      if (!guardRef.current.isGenerationCurrent(gen)) return;
      toast.error(err instanceof Error ? err.message : "Operation failed");
    } finally {
      if (guardRef.current.isGenerationCurrent(gen)) {
        setPromptBusy(false);
      }
    }
  };

  const buildTargetItems = (target: MenuTarget): MenuItemSpec[] => {
    const isDeleted = target.gitStatus === "D";
    const items: MenuItemSpec[] = [];

    if (target.isDir) {
      items.push(
        {
          kind: "action",
          id: "new-file",
          label: "New File",
          icon: FilePlus,
          disabled: !canWrite,
          onSelect: () => openPrompt({ kind: "create", parentDir: target.path }, ""),
        },
        {
          kind: "action",
          id: "new-folder",
          label: "New Folder",
          icon: FolderPlus,
          disabled: !canWrite,
          onSelect: () => openPrompt({ kind: "mkdir", parentDir: target.path }, ""),
        },
      );
    } else if (!isDeleted) {
      items.push({
        kind: "action",
        id: "open",
        label: "Open",
        icon: FileCode,
        onSelect: () => onSelectFile(target.path),
      });
    }

    items.push({
      kind: "action",
      id: "copy-rel",
      label: "Copy Relative Path",
      icon: Copy,
      onSelect: () => void copyText(target.path, "relative path"),
    });

    if (repoPath) {
      items.push({
        kind: "action",
        id: "copy-full",
        label: "Copy Full Path",
        icon: Copy,
        onSelect: () => void copyText(buildFullPath(repoPath, target.path), "full path"),
      });
    }

    if (!isDeleted) {
      items.push(
        { kind: "separator", id: "sep-mut" },
        {
          kind: "action",
          id: "rename",
          label: "Rename",
          icon: Pencil,
          disabled: !canWrite,
          onSelect: () => openPrompt({ kind: "rename", target }, target.name),
        },
      );
      items.push({
        kind: "action",
        id: "duplicate",
        label: "Duplicate",
        icon: Copy,
        disabled: !canWrite,
        onSelect: () => void runDuplicate(target),
      });
      items.push({
        kind: "action",
        id: "delete",
        label: "Delete (Recycle Bin)",
        icon: Trash2,
        disabled: !canWrite,
        destructive: true,
        onSelect: () => setDeleteTarget(target),
      });

      if (allowReveal) {
        items.push(
          { kind: "separator", id: "sep-os" },
          {
            kind: "action",
            id: "reveal",
            label: "Reveal in Explorer",
            icon: FolderOpenDot,
            onSelect: () => void runReveal(target.path),
          },
        );
      }
    }

    return items;
  };

  const renderContextItems = (items: MenuItemSpec[]) =>
    items.map((item) => {
      if (item.kind === "separator") {
        return <ContextMenuSeparator key={item.id} />;
      }
      const Icon = item.icon;
      return (
        <ContextMenuItem
          key={item.id}
          disabled={item.disabled}
          variant={item.destructive ? "destructive" : "default"}
          onSelect={item.onSelect}
        >
          <Icon className="h-3.5 w-3.5 shrink-0" />
          <span>{item.label}</span>
        </ContextMenuItem>
      );
    });

  const renderDropdownItems = (items: MenuItemSpec[]) =>
    items.map((item) => {
      if (item.kind === "separator") {
        return <DropdownMenuSeparator key={item.id} />;
      }
      const Icon = item.icon;
      return (
        <DropdownMenuItem
          key={item.id}
          disabled={item.disabled}
          variant={item.destructive ? "destructive" : "default"}
          onSelect={item.onSelect}
        >
          <Icon className="h-3.5 w-3.5 shrink-0" />
          <span>{item.label}</span>
        </DropdownMenuItem>
      );
    });

  const renderActionButton = (target: MenuTarget) => {
    const items = buildTargetItems(target);
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`Actions for ${target.name}`}
            onClick={(e) => e.stopPropagation()}
            className="h-6 w-6 shrink-0 inline-flex items-center justify-center rounded-md text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 hover:bg-background/70 hover:text-foreground cursor-pointer transition-opacity motion-reduce:transition-none"
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">{renderDropdownItems(items)}</DropdownMenuContent>
      </DropdownMenu>
    );
  };

  const q = filter.trim().toLowerCase();

  const renderDir = (dirPath: string, depth: number) => {
    const entries = cache[dirPath];
    if (!entries && loadingDir === dirPath) {
      return (
        <div className="space-y-1.5 px-2 py-2" style={{ paddingLeft: `${12 + depth * 12}px` }}>
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
        </div>
      );
    }
    const list = entries ?? [];
    const filtered = q
      ? list.filter((e) => e.name.toLowerCase().includes(q) || e.path.toLowerCase().includes(q))
      : list;
    return filtered.map((e) => {
      const isDir = e.type === "directory";
      const isOpen = expanded.has(e.path);
      const git = !isDir ? statusMap.get(e.path) : undefined;
      const hasDirtyChild = isDir && dirtyDirs.has(e.path);
      const target: MenuTarget = { path: e.path, name: e.name, isDir, gitStatus: git?.status };
      const items = buildTargetItems(target);

      return (
        <div key={e.path}>
          <ContextMenu>
            <ContextMenuTrigger asChild>
              <div
                className={cn(
                  "group flex w-full items-center gap-0.5 rounded-md pr-1 hover:bg-accent transition-colors motion-reduce:transition-none",
                  selectedPath === e.path && "bg-accent text-foreground font-medium",
                )}
              >
                <button
                  type="button"
                  onClick={() => (isDir ? toggleDir(e.path) : onSelectFile(e.path))}
                  className="flex flex-1 min-w-0 items-center gap-1.5 py-1 text-left text-xs cursor-pointer"
                  style={{ paddingLeft: `${8 + depth * 12}px` }}
                >
                  {isDir ? (
                    isOpen ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    )
                  ) : (
                    <span className="w-3.5 shrink-0" />
                  )}
                  {isDir ? (
                    isOpen ? (
                      <FolderOpen className="h-3.5 w-3.5 shrink-0 text-warning" />
                    ) : (
                      <Folder className="h-3.5 w-3.5 shrink-0 text-warning" />
                    )
                  ) : (
                    <FileCode className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="truncate flex-1">{e.name}</span>
                  {hasDirtyChild ? <span className="h-1.5 w-1.5 rounded-full bg-warning shrink-0" /> : null}
                  {git ? (
                    <span className={cn("font-mono text-xs font-semibold tabular-nums shrink-0", statusBadgeColor(git.status))}>
                      {git.status}
                    </span>
                  ) : !isDir && e.size !== undefined ? (
                    <span className="text-xs font-mono tabular-nums text-muted-foreground shrink-0">{fmtBytes(e.size)}</span>
                  ) : null}
                </button>
                {renderActionButton(target)}
              </div>
            </ContextMenuTrigger>
            <ContextMenuContent>{renderContextItems(items)}</ContextMenuContent>
          </ContextMenu>
          {isDir && isOpen ? renderDir(e.path, depth + 1) : null}
        </div>
      );
    });
  };

  const filteredChanged = q
    ? gitFiles.filter((f) => f.path.toLowerCase().includes(q))
    : gitFiles;

  const deleteAffectsOpenFile = deleteTarget && selectedPath ? isSameOrInsideRel(selectedPath, deleteTarget.path) : false;
  const deleteDescription = deleteTarget
    ? deleteAffectsOpenFile && selectedDirty
      ? `This will move "${deleteTarget.path}" to the Windows Recycle Bin. You have unsaved changes in the currently open file — they will be discarded when it closes.`
      : deleteAffectsOpenFile
        ? `This will move "${deleteTarget.path}" to the Windows Recycle Bin and close it in the editor.`
        : `This will move "${deleteTarget.path}" to the Windows Recycle Bin.`
    : "";

  const rootItems: MenuItemSpec[] = [
    {
      kind: "action",
      id: "root-new-file",
      label: "New File",
      icon: FilePlus,
      disabled: !canWrite,
      onSelect: () => openPrompt({ kind: "create", parentDir: "." }, ""),
    },
    {
      kind: "action",
      id: "root-new-folder",
      label: "New Folder",
      icon: FolderPlus,
      disabled: !canWrite,
      onSelect: () => openPrompt({ kind: "mkdir", parentDir: "." }, ""),
    },
    { kind: "separator", id: "root-sep" },
    {
      kind: "action",
      id: "root-refresh",
      label: "Refresh Tree",
      icon: RefreshCw,
      onSelect: refreshAll,
    },
  ];

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="p-2 border-b border-border flex items-center gap-1.5 shrink-0">
        <div className="relative flex-1 min-w-0">
          <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2 top-1/2 -translate-y-1/2" />
          <Input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter files..."
            className="h-7 pl-7 text-xs bg-secondary/40 border-transparent focus-visible:border-border"
          />
        </div>
        <Button
          variant={changedOnly ? "secondary" : "outline"}
          size="sm"
          className="h-7 px-2 text-xs tabular-nums shrink-0"
          onClick={() => setChangedOnly((c) => !c)}
          title="Show changed files only"
        >
          Changed ({gitFiles.length})
        </Button>
        <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0" onClick={refreshAll} title="Refresh tree">
          <RefreshCw className={cn("h-3.5 w-3.5", loadingDir && "animate-spin")} />
        </Button>
      </div>

      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5">
            {changedOnly ? (
              filteredChanged.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-muted-foreground">No changed files.</div>
              ) : (
                filteredChanged.map((f) => {
                  const name = f.path.split("/").pop() ?? f.path;
                  const target: MenuTarget = { path: f.path, name, isDir: false, gitStatus: f.status };
                  const items = buildTargetItems(target);
                  return (
                    <ContextMenu key={f.path}>
                      <ContextMenuTrigger asChild>
                        <div
                          className={cn(
                            "group flex w-full items-center gap-0.5 rounded-md pr-1 hover:bg-accent transition-colors motion-reduce:transition-none",
                            selectedPath === f.path && "bg-accent font-medium",
                          )}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              if (f.status !== "D") onSelectFile(f.path);
                            }}
                            disabled={f.status === "D"}
                            className="flex flex-1 min-w-0 items-center gap-1.5 px-2 py-1.5 text-left text-xs cursor-pointer disabled:cursor-default disabled:opacity-70"
                          >
                            <span className={cn("font-mono text-xs font-semibold w-3.5 shrink-0", statusBadgeColor(f.status))}>
                              {f.status}
                            </span>
                            <span className="font-mono text-xs truncate flex-1">{f.path}</span>
                            <Badge variant="outline" className="font-mono text-xs tabular-nums shrink-0 px-1.5">
                              +{f.additions}/-{f.deletions}
                            </Badge>
                          </button>
                          {renderActionButton(target)}
                        </div>
                      </ContextMenuTrigger>
                      <ContextMenuContent>{renderContextItems(items)}</ContextMenuContent>
                    </ContextMenu>
                  );
                })
              )
            ) : (
              renderDir(".", 0)
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>{renderContextItems(rootItems)}</ContextMenuContent>
      </ContextMenu>

      <Dialog
        open={prompt !== null}
        onClose={() => {
          if (!promptBusy) setPrompt(null);
        }}
        title={
          prompt?.kind === "create"
            ? "New File"
            : prompt?.kind === "mkdir"
              ? "New Folder"
              : "Rename"
        }
        description={
          prompt?.kind === "rename"
            ? `Current: ${prompt.target.path}`
            : prompt
              ? `Inside: ${prompt.parentDir === "." ? "repository root" : prompt.parentDir}`
              : undefined
        }
        className="max-w-md"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitPrompt();
          }}
          className="space-y-3"
        >
          <Input
            autoFocus
            value={promptValue}
            onChange={(e) => {
              setPromptValue(e.target.value);
              if (promptError) setPromptError(null);
            }}
            placeholder={
              prompt?.kind === "mkdir"
                ? "folder-name"
                : prompt?.kind === "create"
                  ? "file.ts"
                  : "new-name"
            }
            disabled={promptBusy}
            aria-invalid={promptError ? true : undefined}
          />
          {promptError ? (
            <p className="text-xs text-destructive">{promptError}</p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setPrompt(null)} disabled={promptBusy}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={promptBusy || !promptValue.trim()}>
              {prompt?.kind === "rename" ? "Rename" : "Create"}
            </Button>
          </div>
        </form>
      </Dialog>

      <ConfirmDialog
        open={deleteTarget !== null}
        title={deleteTarget?.isDir ? "Move folder to Recycle Bin?" : "Move file to Recycle Bin?"}
        description={deleteDescription}
        confirmLabel="Move to Recycle Bin"
        destructive
        onConfirm={async () => {
          if (deleteTarget) await runDelete(deleteTarget);
        }}
        onClose={() => setDeleteTarget(null)}
      />
    </div>
  );
}
