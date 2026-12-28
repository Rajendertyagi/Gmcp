import { useCallback, useEffect, useState } from "react";
import { ArrowLeftRight, ChevronDown, ChevronRight, GitCompare } from "lucide-react";
import { toast } from "sonner";
import {
  fetchRepoGitBranches,
  fetchRepoGitCompare,
  fetchRepoGitRangeDiff,
  type GitBranchInfo,
  type GitCompareResponse,
} from "@/lib/api/git";
import { PierreDiffView } from "@/components/code/PierreCodeView";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

interface FileDiffCache {
  loading: boolean;
  diff: string;
  truncated: boolean;
  fullFile: boolean;
  error?: string;
}

export interface GitCompareTabProps {
  repoId: string;
  currentBranch: string | null;
}

export function GitCompareTab({ repoId, currentBranch }: GitCompareTabProps) {
  const [branches, setBranches] = useState<GitBranchInfo[]>([]);
  const [baseRef, setBaseRef] = useState("main");
  const [headRef, setHeadRef] = useState(currentBranch ?? "HEAD");
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<GitCompareResponse | null>(null);
  const [expandedFiles, setExpandedFiles] = useState<Record<string, FileDiffCache>>({});

  useEffect(() => {
    let active = true;
    void fetchRepoGitBranches(repoId)
      .then((res) => {
        if (!active) return;
        const list = res.branches ?? [];
        setBranches(list);
        const defaultBase =
          list.find((b) => !b.remote && (b.name === "main" || b.name === "master"))?.name ??
          list.find((b) => !b.remote && b.name !== currentBranch)?.name ??
          "HEAD~1";
        setBaseRef(defaultBase);
        if (currentBranch) setHeadRef(currentBranch);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [repoId, currentBranch]);

  const runCompare = useCallback(async () => {
    const base = baseRef.trim();
    const head = headRef.trim();
    if (!base || !head) return;
    setLoading(true);
    setExpandedFiles({});
    try {
      const res = await fetchRepoGitCompare(repoId, base, head);
      if (!res.ok) throw new Error(res.error || "Compare failed");
      setResult(res);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Compare failed");
      setResult(null);
    } finally {
      setLoading(false);
    }
  }, [repoId, baseRef, headRef]);

  const loadFileDiff = useCallback(
    async (filePath: string, fullContext = false) => {
      const base = result?.base ?? baseRef.trim();
      const head = result?.head ?? headRef.trim();
      setExpandedFiles((prev) => ({
        ...prev,
        [filePath]: { loading: true, diff: prev[filePath]?.diff ?? "", truncated: false, fullFile: fullContext },
      }));
      try {
        const res = await fetchRepoGitRangeDiff(repoId, { base, head, path: filePath, fullContext });
        setExpandedFiles((prev) => ({
          ...prev,
          [filePath]: { loading: false, diff: res.diff, truncated: res.truncated, fullFile: fullContext },
        }));
      } catch (err) {
        setExpandedFiles((prev) => ({
          ...prev,
          [filePath]: {
            loading: false,
            diff: "",
            truncated: false,
            fullFile: fullContext,
            error: err instanceof Error ? err.message : "Failed to load diff",
          },
        }));
      }
    },
    [repoId, result, baseRef, headRef],
  );

  const toggleFile = (filePath: string) => {
    if (expandedFiles[filePath]) {
      setExpandedFiles((prev) => {
        const next = { ...prev };
        delete next[filePath];
        return next;
      });
      return;
    }
    void loadFileDiff(filePath, false);
  };

  const localNames = branches.filter((b) => !b.remote).map((b) => b.name);

  return (
    <div className="space-y-3">
      <div className="rounded-xl border border-border bg-card p-3 space-y-2.5">
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 flex-1 min-w-36">
            <span className="text-xs text-muted-foreground shrink-0">Base</span>
            <Input
              list="gmcp-git-refs"
              value={baseRef}
              onChange={(e) => setBaseRef(e.target.value)}
              placeholder="main"
              className="h-8 font-mono text-xs"
            />
          </div>
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8 shrink-0"
            onClick={() => {
              setBaseRef(headRef);
              setHeadRef(baseRef);
            }}
            title="Swap base and head"
          >
            <ArrowLeftRight className="h-3.5 w-3.5" />
          </Button>
          <div className="flex items-center gap-1.5 flex-1 min-w-36">
            <span className="text-xs text-muted-foreground shrink-0">Head</span>
            <Input
              list="gmcp-git-refs"
              value={headRef}
              onChange={(e) => setHeadRef(e.target.value)}
              placeholder="HEAD"
              className="h-8 font-mono text-xs"
            />
          </div>
          <Button
            size="sm"
            className="h-8 px-3 text-xs"
            disabled={loading || !baseRef.trim() || !headRef.trim()}
            onClick={() => void runCompare()}
          >
            <GitCompare className="h-3.5 w-3.5" />
            {loading ? "Comparing..." : "Compare"}
          </Button>
        </div>
        <datalist id="gmcp-git-refs">
          {localNames.map((n) => (
            <option key={n} value={n} />
          ))}
        </datalist>
      </div>

      {loading ? (
        <div className="space-y-2">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : result ? (
        <div className="space-y-3">
          <div className="flex items-center gap-2 flex-wrap text-xs">
            <Badge variant="outline" className="font-mono">
              {result.base}..{result.head}
            </Badge>
            <Badge variant="secondary" className="tabular-nums">
              {result.commits?.length ?? 0} commit(s)
            </Badge>
            <Badge variant="secondary" className="tabular-nums">
              {result.files?.length ?? 0} file(s) changed
            </Badge>
          </div>

          {result.commits && result.commits.length > 0 ? (
            <div className="rounded-xl border border-border bg-card overflow-hidden">
              <div className="border-b border-border/60 bg-secondary/30 px-3 py-2 text-xs font-medium">
                Commits in range
              </div>
              <div className="divide-y divide-border/60 max-h-48 overflow-y-auto">
                {result.commits.map((c) => (
                  <div key={c.hash} className="flex items-center gap-2 px-3 py-1.5 text-xs">
                    <code className="font-mono text-primary shrink-0">{c.shortHash}</code>
                    <span className="truncate flex-1">{c.subject}</span>
                    <span className="text-muted-foreground hidden sm:inline shrink-0">{c.author}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          <div className="rounded-xl border border-border bg-card overflow-hidden">
            <div className="border-b border-border/60 bg-secondary/30 px-3 py-2 text-xs font-medium">
              Changed files
            </div>
            {!result.files || result.files.length === 0 ? (
              <div className="p-6 text-center text-xs text-muted-foreground">
                No differences between these refs.
              </div>
            ) : (
              <div className="divide-y divide-border/60">
                {result.files.map((f) => {
                  const detail = expandedFiles[f.path];
                  const isOpen = Boolean(detail);
                  return (
                    <div key={f.path}>
                      <button
                        type="button"
                        onClick={() => toggleFile(f.path)}
                        className={cn(
                          "w-full flex items-center gap-2 px-3 py-2 text-xs hover:bg-accent/50 transition-colors text-left cursor-pointer",
                          isOpen && "bg-accent/40",
                        )}
                      >
                        {isOpen ? (
                          <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        )}
                        <span className="font-mono truncate flex-1">{f.path}</span>
                        <span className="font-mono tabular-nums text-success shrink-0">+{f.insertions}</span>
                        <span className="font-mono tabular-nums text-destructive shrink-0">-{f.deletions}</span>
                      </button>
                      {isOpen ? (
                        <div className="border-t border-border/60 bg-background/60 p-3">
                          {detail.loading ? (
                            <Skeleton className="h-16 w-full" />
                          ) : detail.error ? (
                            <div className="text-xs text-destructive">{detail.error}</div>
                          ) : (
                            <div className="space-y-1.5">
                              <PierreDiffView
                                diff={detail.diff}
                                title={f.path}
                                filePath={f.path}
                                fullFile={detail.fullFile}
                                onToggleFullFile={() => void loadFileDiff(f.path, !detail.fullFile)}
                              />
                              {detail.truncated ? (
                                <p className="text-xs text-warning">Diff truncated at 512 KiB.</p>
                              ) : null}
                            </div>
                          )}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="rounded-xl border border-border bg-card p-6 text-center text-xs text-muted-foreground">
          Pick two branches or refs and click Compare to inspect commits and file diffs.
        </div>
      )}
    </div>
  );
}
