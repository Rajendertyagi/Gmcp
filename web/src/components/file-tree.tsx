import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronRight, ChevronDown, FileCode, Folder, FolderOpen, RefreshCw, Search } from "lucide-react";
import { api, type FileEntry } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { cn, fmtBytes } from "@/lib/utils";

export interface GitChangeFile {
  path: string;
  status: "M" | "A" | "D" | "R" | "?";
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
}

function statusBadgeColor(status: GitChangeFile["status"]): string {
  if (status === "M") return "text-warning";
  if (status === "A" || status === "?") return "text-success";
  if (status === "D") return "text-destructive";
  return "text-primary";
}

export function FileTree({
  repoId,
  gitFiles,
  selectedPath,
  onSelectFile,
  refreshKey,
}: {
  repoId: string;
  gitFiles: GitChangeFile[];
  selectedPath: string | null;
  onSelectFile: (relPath: string) => void;
  refreshKey?: number;
}) {
  const [cache, setCache] = useState<Record<string, FileEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(["."]));
  const [filter, setFilter] = useState("");
  const [changedOnly, setChangedOnly] = useState(false);
  const [loadingDir, setLoadingDir] = useState<string | null>(null);

  const loadDir = useCallback(
    async (dirPath: string) => {
      setLoadingDir(dirPath);
      try {
        const res = await api<{ entries: FileEntry[] }>(
          `/api/admin/repos/${encodeURIComponent(repoId)}/files?path=${encodeURIComponent(dirPath)}`,
        );
        setCache((prev) => ({ ...prev, [dirPath]: res.entries }));
      } catch {
        // leave empty on failure
      } finally {
        setLoadingDir((cur) => (cur === dirPath ? null : cur));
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
    const openDirs = [...expanded];
    setCache({});
    for (const d of openDirs) void loadDir(d);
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

      return (
        <div key={e.path}>
          <button
            type="button"
            onClick={() => (isDir ? toggleDir(e.path) : onSelectFile(e.path))}
            className={cn(
              "flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs hover:bg-accent cursor-pointer transition-colors",
              selectedPath === e.path && "bg-accent text-foreground font-medium",
            )}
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
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-400" />
              ) : (
                <Folder className="h-3.5 w-3.5 shrink-0 text-amber-400" />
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
          {isDir && isOpen ? renderDir(e.path, depth + 1) : null}
        </div>
      );
    });
  };

  const filteredChanged = q
    ? gitFiles.filter((f) => f.path.toLowerCase().includes(q))
    : gitFiles;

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

      <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5">
        {changedOnly ? (
          filteredChanged.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-muted-foreground">No changed files.</div>
          ) : (
            filteredChanged.map((f) => (
              <button
                type="button"
                key={f.path}
                onClick={() => onSelectFile(f.path)}
                className={cn(
                  "flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent cursor-pointer transition-colors",
                  selectedPath === f.path && "bg-accent font-medium",
                )}
              >
                <span className={cn("font-mono text-xs font-semibold w-3.5 shrink-0", statusBadgeColor(f.status))}>
                  {f.status}
                </span>
                <span className="font-mono text-xs truncate flex-1">{f.path}</span>
                <Badge variant="outline" className="font-mono text-xs tabular-nums shrink-0 px-1.5">
                  +{f.additions}/-{f.deletions}
                </Badge>
              </button>
            ))
          )
        ) : (
          renderDir(".", 0)
        )}
      </div>
    </div>
  );
}
