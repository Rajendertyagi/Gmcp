import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, ExternalLink, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import {
  fetchRepoGitCommit,
  fetchRepoGitLog,
  fetchRepoGitRangeDiff,
  type GitCommitFile,
  type GitLogCommit,
} from "@/lib/api/git";
import { PierreDiffView } from "@/components/code/PierreCodeView";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { gitStatusColor } from "./git-ui-utils";

export interface GitHistoryTabProps {
  repoId: string;
  onOpenFile?: (path: string) => void;
  pageSize?: number;
}

export function GitHistoryTab({ repoId, onOpenFile, pageSize = 30 }: GitHistoryTabProps) {
  const effectivePageSize = Number.isFinite(pageSize) && pageSize > 0 ? Math.floor(pageSize) : 30;
  const [commits, setCommits] = useState<GitLogCommit[]>([]);
  const [loading, setLoading] = useState(true);
  const [hasMore, setHasMore] = useState(false);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [rangeFilter, setRangeFilter] = useState("");
  const [truncatedByBytes, setTruncatedByBytes] = useState(false);
  const [recordTruncated, setRecordTruncated] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const pinnedHeadRef = useRef<string | undefined>(undefined);
  const [expandedCommits, setExpandedCommits] = useState<
    Record<string, { loading: boolean; files: GitCommitFile[]; error?: string }>
  >({});
  const [expandedDiffs, setExpandedDiffs] = useState<
    Record<string, { loading: boolean; diff: string; truncated: boolean; fullFile: boolean; error?: string }>
  >({});

  const loadLog = useCallback(
    async (opts: { append?: boolean; nextCursor?: string } = {}) => {
      setLoading(true);
      setPageError(null);
      const manualRange = rangeFilter.trim() || undefined;
      if (!opts.append) {
        pinnedHeadRef.current = undefined;
      }
      const effectiveRange = manualRange ?? (opts.append ? pinnedHeadRef.current : undefined);
      try {
        const res = await fetchRepoGitLog(repoId, {
          limit: effectivePageSize,
          cursor: opts.nextCursor,
          range: effectiveRange,
        });
        const incoming = res.commits ?? [];
        if (!opts.append && !manualRange && incoming.length > 0) {
          pinnedHeadRef.current = incoming[0]!.hash;
        }
        setCommits((prev) => {
          if (!opts.append) return incoming;
          const seen = new Set(prev.map((c) => c.hash));
          const unique = incoming.filter((c) => !seen.has(c.hash));
          return [...prev, ...unique];
        });
        setHasMore(Boolean(res.truncated && res.nextCursor));
        setCursor(res.nextCursor);
        setTruncatedByBytes(Boolean(res.truncatedByBytes));
        setRecordTruncated(Boolean(res.recordTruncated));
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Failed to load commit history";
        setPageError(msg);
        toast.error(msg);
      } finally {
        setLoading(false);
      }
    },
    [repoId, rangeFilter, effectivePageSize],
  );

  useEffect(() => {
    void loadLog();
  }, [loadLog]);

  const toggleCommit = async (sha: string) => {
    if (expandedCommits[sha]) {
      setExpandedCommits((prev) => {
        const next = { ...prev };
        delete next[sha];
        return next;
      });
      return;
    }
    setExpandedCommits((prev) => ({ ...prev, [sha]: { loading: true, files: [] } }));
    try {
      const res = await fetchRepoGitCommit(repoId, sha);
      setExpandedCommits((prev) => ({ ...prev, [sha]: { loading: false, files: res.files ?? [] } }));
    } catch (err) {
      setExpandedCommits((prev) => ({
        ...prev,
        [sha]: { loading: false, files: [], error: err instanceof Error ? err.message : "Failed to load commit" },
      }));
    }
  };

  const fetchCommitFileDiff = async (sha: string, filePath: string, fullContext = false) => {
    const key = `${sha}:${filePath}`;
    setExpandedDiffs((prev) => ({
      ...prev,
      [key]: { loading: true, diff: prev[key]?.diff ?? "", truncated: false, fullFile: fullContext },
    }));
    try {
      const res = await fetchRepoGitRangeDiff(repoId, { sha, path: filePath, fullContext });
      setExpandedDiffs((prev) => ({
        ...prev,
        [key]: { loading: false, diff: res.diff, truncated: res.truncated, fullFile: fullContext },
      }));
    } catch (err) {
      setExpandedDiffs((prev) => ({
        ...prev,
        [key]: {
          loading: false,
          diff: "",
          truncated: false,
          fullFile: fullContext,
          error: err instanceof Error ? err.message : "Failed to load diff",
        },
      }));
    }
  };

  const toggleCommitFileDiff = (sha: string, filePath: string) => {
    const key = `${sha}:${filePath}`;
    if (expandedDiffs[key]) {
      setExpandedDiffs((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      return;
    }
    void fetchCommitFileDiff(sha, filePath, false);
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 flex-wrap">
        <Input
          value={rangeFilter}
          onChange={(e) => setRangeFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void loadLog();
          }}
          placeholder="Optional ref or range (e.g. main..HEAD)"
          className="h-8 font-mono text-xs flex-1 min-w-44"
        />
        <Button variant="outline" size="sm" className="h-8 px-3 text-xs" onClick={() => void loadLog()}>
          Filter
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          disabled={loading}
          onClick={() => void loadLog()}
          title="Refresh history"
        >
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
        </Button>
      </div>

      {pageError ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {pageError}
        </div>
      ) : null}

      {truncatedByBytes || recordTruncated ? (
        <div className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
          {truncatedByBytes
            ? "This page was capped to stay within the Git output byte budget. Load more to continue." : null}
          {truncatedByBytes && recordTruncated ? " " : null}
          {recordTruncated ? "One or more long commit metadata fields were truncated for display." : null}
        </div>
      ) : null}

      {loading && commits.length === 0 ? (
        <div className="space-y-2">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : commits.length === 0 ? (
        <div className="rounded-xl border border-border bg-card p-6 text-center text-xs text-muted-foreground">
          No commits found.
        </div>
      ) : (
        <div className="space-y-2">
          <div className="rounded-xl border border-border bg-card divide-y divide-border/60 overflow-hidden">
            {commits.map((c) => {
              const detail = expandedCommits[c.hash];
              const isOpen = Boolean(detail);
              return (
                <div key={c.hash}>
                  <button
                    type="button"
                    onClick={() => void toggleCommit(c.hash)}
                    className={cn(
                      "w-full flex items-center gap-2 px-3 py-2.5 text-xs hover:bg-accent/50 transition-colors text-left cursor-pointer",
                      isOpen && "bg-accent/40",
                    )}
                  >
                    {isOpen ? (
                      <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    )}
                    <code className="font-mono text-primary font-medium shrink-0">{c.shortHash}</code>
                    <span className="truncate flex-1 font-medium">{c.subject}</span>
                    {c.refs ? (
                      <Badge variant="outline" className="hidden sm:inline-flex font-mono truncate max-w-40">
                        {c.refs}
                      </Badge>
                    ) : null}
                    <span className="text-muted-foreground shrink-0 hidden md:inline">{c.author}</span>
                    <span className="font-mono tabular-nums text-muted-foreground shrink-0">
                      {c.date.slice(0, 10)}
                    </span>
                  </button>

                  {isOpen ? (
                    <div className="border-t border-border/60 bg-background/50 divide-y divide-border/50">
                      {detail.loading ? (
                        <div className="space-y-2 p-3">
                          <Skeleton className="h-4 w-1/3" />
                          <Skeleton className="h-4 w-2/3" />
                        </div>
                      ) : detail.error ? (
                        <div className="p-3 text-xs text-destructive">{detail.error}</div>
                      ) : detail.files.length === 0 ? (
                        <div className="p-3 text-xs text-muted-foreground">No file changes in this commit.</div>
                      ) : (
                        detail.files.map((cf) => {
                          const diffKey = `${c.hash}:${cf.path}`;
                          const fileDiff = expandedDiffs[diffKey];
                          const fileOpen = Boolean(fileDiff);
                          return (
                            <div key={cf.path}>
                              <div
                                className={cn(
                                  "flex items-center gap-2 pl-7 pr-3 py-1.5 text-xs hover:bg-accent/40 transition-colors",
                                  fileOpen && "bg-accent/30",
                                )}
                              >
                                <button
                                  type="button"
                                  onClick={() => toggleCommitFileDiff(c.hash, cf.path)}
                                  className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer"
                                >
                                  {fileOpen ? (
                                    <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                                  ) : (
                                    <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                                  )}
                                  <span className={cn("font-mono font-semibold w-4 shrink-0", gitStatusColor(cf.status))}>
                                    {cf.status}
                                  </span>
                                  <span className="font-mono truncate flex-1">{cf.path}</span>
                                  <span className="font-mono tabular-nums text-success shrink-0">+{cf.additions}</span>
                                  <span className="font-mono tabular-nums text-destructive shrink-0">-{cf.deletions}</span>
                                </button>
                                {onOpenFile && cf.status !== "D" ? (
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    className="h-7 w-7 shrink-0"
                                    onClick={() => onOpenFile(cf.path)}
                                    title="Open current file in File Viewer"
                                  >
                                    <ExternalLink className="h-3.5 w-3.5" />
                                  </Button>
                                ) : null}
                              </div>

                              {fileOpen ? (
                                <div className="border-t border-border/50 bg-background/80 p-3 pl-7">
                                  {fileDiff.loading ? (
                                    <Skeleton className="h-16 w-full" />
                                  ) : fileDiff.error ? (
                                    <div className="text-xs text-destructive">{fileDiff.error}</div>
                                  ) : (
                                    <div className="space-y-1.5">
                                      <PierreDiffView
                                        diff={fileDiff.diff}
                                        title={`${c.shortHash} · ${cf.path}`}
                                        filePath={cf.path}
                                        fullFile={fileDiff.fullFile}
                                        onToggleFullFile={() =>
                                          void fetchCommitFileDiff(c.hash, cf.path, !fileDiff.fullFile)
                                        }
                                      />
                                      {fileDiff.truncated ? (
                                        <p className="text-xs text-warning">Diff truncated at 512 KiB.</p>
                                      ) : null}
                                    </div>
                                  )}
                                </div>
                              ) : null}
                            </div>
                          );
                        })
                      )}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>

          {hasMore && cursor ? (
            <div className="flex justify-center">
              <Button
                variant="outline"
                size="sm"
                disabled={loading}
                onClick={() => void loadLog({ append: true, nextCursor: cursor })}
              >
                {loading ? "Loading..." : "Load more commits"}
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
