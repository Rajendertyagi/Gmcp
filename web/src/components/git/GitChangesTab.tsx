import { useCallback, useEffect, useRef, useState } from "react";
import type { FileDiffLoadedFiles, FileDiffMetadata } from "@pierre/diffs";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Minus,
  Plus,
  RotateCcw,
} from "lucide-react";
import { toast } from "sonner";
import {
  fetchRepoGitDiff,
  fetchRepoGitDiffFiles,
  gitCommitChanges,
  gitDiscardFiles,
  gitStageFiles,
  gitUnstageFiles,
  type GitChangeFile,
  type GitDiffFilesResponse,
  type GitRepoStatus,
} from "@/lib/api/git";
import { ApiError } from "@/lib/api/client";
import { isConflictError, saveRepoFile } from "@/lib/api/files";
import { PierreDiffView } from "@/components/code/PierreCodeView";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog, FileConflictDialog } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { gitStatusColor } from "./git-ui-utils";

interface ExpandedDiffState {
  loading: boolean;
  diff: string;
  truncated: boolean;
  isBinary?: boolean;
  isUntracked?: boolean;
  fullFile: boolean;
  error?: string;
}


export interface GitChangesTabProps {
  repoId: string;
  status: GitRepoStatus;
  changeStats: Map<string, GitChangeFile>;
  readOnly?: boolean;
  initialFocusPath?: string | null;
  onClearFocusPath?: () => void;
  onOpenFile?: (path: string) => void;
  onRefresh: () => Promise<void> | void;
}

export function GitChangesTab({
  repoId,
  status,
  changeStats,
  readOnly = false,
  initialFocusPath,
  onClearFocusPath,
  onOpenFile,
  onRefresh,
}: GitChangesTabProps) {
  const [expanded, setExpanded] = useState<Record<string, ExpandedDiffState>>({});
  const [commitMessage, setCommitMessage] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [discardTarget, setDiscardTarget] = useState<{ path: string; isUntracked: boolean } | null>(null);
  const diffFileShaRef = useRef<Record<string, string>>({});
  const prefetchedDiffFilesRef = useRef<Record<string, GitDiffFilesResponse>>({});
  const stagedFiles = status.files.filter((f) => f.staged);
  const unstagedFiles = status.files.filter((f) => f.unstaged || f.status === "?");

  useEffect(() => {
    setExpanded({});
    diffFileShaRef.current = {};
    prefetchedDiffFilesRef.current = {};
  }, [repoId]);

  const loadDiff = useCallback(
    async (key: string, filePath: string, scope: "staged" | "unstaged" | "all", fullContext = false) => {
      delete diffFileShaRef.current[key];
      delete prefetchedDiffFilesRef.current[key];
      setExpanded((prev) => ({
        ...prev,
        [key]: {
          loading: true,
          diff: prev[key]?.diff ?? "",
          truncated: false,
          fullFile: fullContext,
        },
      }));
      try {
        const res = await fetchRepoGitDiff(repoId, { path: filePath, scope, fullContext });
        setExpanded((prev) => ({
          ...prev,
          [key]: {
            loading: false,
            diff: res.diff,
            truncated: res.truncated,
            isBinary: res.isBinary,
            isUntracked: res.isUntracked,
            fullFile: fullContext,
          },
        }));
      } catch (err) {
        setExpanded((prev) => ({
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
    },
    [repoId],
  );

  const loadDiffFilesForRow = useCallback(
    async (
      key: string,
      filePath: string,
      scope: "staged" | "unstaged",
      origPath: string | undefined,
      fileDiff: FileDiffMetadata,
    ): Promise<FileDiffLoadedFiles> => {
      const cached = prefetchedDiffFilesRef.current[key];
      if (cached && cached.scope === scope) {
        delete prefetchedDiffFilesRef.current[key];
        if (cached.sha256) {
          diffFileShaRef.current[key] = cached.sha256;
        }
        if (fileDiff.type === "rename-pure" || cached.oldFile === null) {
          return { oldFile: null, newFile: cached.newFile };
        }
        return { oldFile: cached.oldFile, newFile: cached.newFile };
      }
      const res = await fetchRepoGitDiffFiles(repoId, {
        path: filePath,
        scope,
        oldPath: origPath,
      });
      if (!res.ok) {
        throw new Error(res.error || "Failed to load full diff files");
      }
      if (res.sha256) {
        diffFileShaRef.current[key] = res.sha256;
      }
      if (fileDiff.type === "rename-pure" || res.oldFile === null) {
        return { oldFile: null, newFile: res.newFile };
      }
      return { oldFile: res.oldFile, newFile: res.newFile };
    },
    [repoId],
  );

  const ensureEditShaForRow = useCallback(
    async (key: string, filePath: string, origPath: string | undefined) => {
      if (diffFileShaRef.current[key]) return;
      const res = await fetchRepoGitDiffFiles(repoId, {
        path: filePath,
        scope: "unstaged",
        oldPath: origPath,
      });
      if (!res.ok) {
        throw new Error(res.error || "Failed to load file snapshot for editing");
      }
      prefetchedDiffFilesRef.current[key] = res;
      if (res.sha256) {
        diffFileShaRef.current[key] = res.sha256;
      }
    },
    [repoId],
  );

  const [saveConflict, setSaveConflict] = useState<{
    key: string;
    filePath: string;
    fullFile: boolean;
    nextContent: string;
  } | null>(null);

  const saveInlineDiffEdit = useCallback(
    async (
      key: string,
      filePath: string,
      fullFile: boolean,
      nextContent: string,
      force = false,
    ): Promise<boolean> => {
      try {
        const res = await saveRepoFile(repoId, {
          path: filePath,
          content: nextContent,
          ...(force ? { force: true } : { expectedSha256: diffFileShaRef.current[key] }),
        });
        if (!res.ok) {
          toast.error(res.error || `Failed to save ${filePath}`);
          return false;
        }
        if (res.sha256) {
          diffFileShaRef.current[key] = res.sha256;
        }
        toast.success(`Saved ${filePath}`);
        await Promise.all([
          Promise.resolve(onRefresh()),
          loadDiff(key, filePath, "unstaged", fullFile),
        ]);
        return true;
      } catch (err) {
        if (isConflictError(err)) {
          setSaveConflict({ key, filePath, fullFile, nextContent });
          return false;
        }
        toast.error(err instanceof Error ? err.message : `Failed to save ${filePath}`);
        return false;
      }
    },
    [repoId, onRefresh, loadDiff],
  );

  useEffect(() => {
    if (!initialFocusPath) return;
    const match = status.files.find((f) => f.path === initialFocusPath);
    if (!match) return;
    const section: "staged" | "unstaged" = match.unstaged || match.status === "?" ? "unstaged" : "staged";
    const key = `${section}:${match.path}`;
    void loadDiff(key, match.path, section, false);
    onClearFocusPath?.();
  }, [initialFocusPath, status.files, loadDiff, onClearFocusPath]);

  const toggleRow = (section: "staged" | "unstaged", filePath: string) => {
    const key = `${section}:${filePath}`;
    if (expanded[key]) {
      delete diffFileShaRef.current[key];
      delete prefetchedDiffFilesRef.current[key];
      setExpanded((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      return;
    }
    void loadDiff(key, filePath, section, false);
  };

  const runStage = async (paths: string[] | "all", label: string) => {
    setBusyKey(label);
    try {
      const res = await gitStageFiles(repoId, paths);
      if (!res.ok) throw new Error(res.error || "Stage failed");
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Stage failed");
    } finally {
      setBusyKey(null);
    }
  };

  const runUnstage = async (paths: string[] | "all", label: string) => {
    setBusyKey(label);
    try {
      const res = await gitUnstageFiles(repoId, paths);
      if (!res.ok) throw new Error(res.error || "Unstage failed");
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Unstage failed");
    } finally {
      setBusyKey(null);
    }
  };

  const confirmDiscard = async () => {
    if (!discardTarget) return;
    setBusyKey(`discard:${discardTarget.path}`);
    try {
      const res = await gitDiscardFiles(repoId, [discardTarget.path], discardTarget.isUntracked);
      if (!res.ok) throw new Error(res.error || "Discard failed");
      toast.success(`Discarded ${discardTarget.path}`);
      setDiscardTarget(null);
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Discard failed");
    } finally {
      setBusyKey(null);
    }
  };

  const runCommit = async (stageAllFirst: boolean) => {
    const msg = commitMessage.trim();
    if (!msg) return;
    setBusyKey("commit");
    try {
      if (stageAllFirst) {
        const sRes = await gitStageFiles(repoId, "all");
        if (!sRes.ok) throw new Error(sRes.error || "Failed to stage files");
      }
      const res = await gitCommitChanges(repoId, msg);
      if (!res.ok) throw new Error(res.error || "Commit failed");
      toast.success(res.summary || "Committed changes");
      setCommitMessage("");
      setExpanded({});
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Commit failed");
    } finally {
      setBusyKey(null);
    }
  };

  const renderSection = (
    title: string,
    section: "staged" | "unstaged",
    files: GitRepoStatus["files"],
  ) => (
    <div className="rounded-xl border border-border bg-card overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-secondary/30 px-3 py-2">
        <div className="flex items-center gap-2 text-xs font-medium">
          <span>{title}</span>
          <Badge variant="outline" className="tabular-nums">
            {files.length}
          </Badge>
        </div>
        {files.length > 0 ? (
          section === "staged" ? (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={Boolean(busyKey)}
              onClick={() => void runUnstage("all", "unstage:all")}
            >
              <Minus className="h-3.5 w-3.5" />
              Unstage all
            </Button>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={Boolean(busyKey)}
              onClick={() => void runStage("all", "stage:all")}
            >
              <Plus className="h-3.5 w-3.5" />
              Stage all
            </Button>
          )
        ) : null}
      </div>

      {files.length === 0 ? (
        <div className="px-3 py-4 text-center text-xs text-muted-foreground">
          {section === "staged" ? "No staged files." : "No unstaged changes."}
        </div>
      ) : (
        <div className="divide-y divide-border/60">
          {files.map((f) => {
            const key = `${section}:${f.path}`;
            const detail = expanded[key];
            const isOpen = Boolean(detail);
            const stat = changeStats.get(f.path);
            return (
              <div key={key}>
                <div
                  className={cn(
                    "flex items-center gap-2 px-3 py-2 text-xs hover:bg-accent/50 transition-colors",
                    isOpen && "bg-accent/40",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => toggleRow(section, f.path)}
                    className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer"
                  >
                    {isOpen ? (
                      <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    )}
                    <span className={cn("font-mono font-semibold w-4 shrink-0", gitStatusColor(f.status))}>
                      {f.status}
                    </span>
                    <span className="font-mono truncate flex-1">{f.path}</span>
                    {stat ? (
                      <>
                        <span className="font-mono tabular-nums text-success shrink-0">+{stat.additions}</span>
                        <span className="font-mono tabular-nums text-destructive shrink-0">-{stat.deletions}</span>
                      </>
                    ) : null}
                  </button>

                  <div className="flex items-center gap-1 shrink-0">
                    {section === "staged" ? (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        disabled={Boolean(busyKey)}
                        onClick={() => void runUnstage([f.path], `unstage:${f.path}`)}
                        title="Unstage file"
                      >
                        <Minus className="h-3.5 w-3.5" />
                      </Button>
                    ) : (
                      <>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7"
                          disabled={Boolean(busyKey)}
                          onClick={() => void runStage([f.path], `stage:${f.path}`)}
                          title="Stage file"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7 text-destructive"
                          disabled={Boolean(busyKey)}
                          onClick={() => setDiscardTarget({ path: f.path, isUntracked: f.status === "?" })}
                          title={f.status === "?" ? "Delete untracked file" : "Discard changes"}
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                        </Button>
                      </>
                    )}
                    {onOpenFile && f.status !== "D" ? (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        onClick={() => onOpenFile(f.path)}
                        title="Open in File Viewer"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </Button>
                    ) : null}
                  </div>
                </div>

                {isOpen ? (
                  <div className="border-t border-border/60 bg-background/60 p-3">
                    {detail.loading ? (
                      <div className="space-y-2 p-2">
                        <Skeleton className="h-4 w-1/3" />
                        <Skeleton className="h-4 w-full" />
                        <Skeleton className="h-4 w-5/6" />
                      </div>
                    ) : detail.error ? (
                      <div className="text-xs text-destructive p-2">{detail.error}</div>
                    ) : detail.isBinary ? (
                      <div className="text-xs text-muted-foreground p-2">
                        Binary file changed — text diff unavailable.
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        <PierreDiffView
                          diff={detail.diff}
                          title={f.path}
                          filePath={f.path}
                          fullFile={detail.fullFile}
                          editable={
                            section === "unstaged" &&
                            !readOnly &&
                            f.status !== "D" &&
                            !detail.isBinary &&
                            !detail.truncated
                          }
                          editStateKey={`git-diff:${repoId}:${section}:${f.path}`}
                          loadDiffFiles={
                            f.status !== "D" && !detail.isBinary && !detail.truncated
                              ? (fileDiff) => loadDiffFilesForRow(key, f.path, section, f.origPath, fileDiff)
                              : undefined
                          }
                          onBeforeStartEdit={
                            section === "unstaged" && !readOnly
                              ? () => ensureEditShaForRow(key, f.path, f.origPath)
                              : undefined
                          }
                          onSaveInlineEdit={
                            section === "unstaged" && !readOnly
                              ? (nextContent) => saveInlineDiffEdit(key, f.path, detail.fullFile, nextContent)
                              : undefined
                          }
                          onToggleFullFile={
                            detail.isUntracked
                              ? undefined
                              : () => void loadDiff(key, f.path, section, !detail.fullFile)
                          }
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
  );

  return (
    <>
      <div className="space-y-3">
        {/* Commit composer */}
        <div className="rounded-xl border border-border bg-card p-3 space-y-2">
          <Textarea
            value={commitMessage}
            onChange={(e) => setCommitMessage(e.target.value)}
            placeholder="Commit message (e.g. feat: add git manager panel)"
            rows={2}
            className="min-h-14 text-xs font-mono"
          />
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-xs text-muted-foreground">
              {stagedFiles.length > 0
                ? `${stagedFiles.length} file(s) staged for commit`
                : unstagedFiles.length > 0
                  ? `${unstagedFiles.length} unstaged file(s) — stage files or click Stage all & commit`
                  : "Working tree clean"}
            </span>
            <div className="flex items-center gap-1.5">
              {stagedFiles.length === 0 && unstagedFiles.length > 0 ? (
                <Button
                  size="sm"
                  className="h-7 px-3 text-xs"
                  disabled={!commitMessage.trim() || Boolean(busyKey)}
                  onClick={() => void runCommit(true)}
                >
                  <Check className="h-3.5 w-3.5" />
                  {busyKey === "commit" ? "Committing..." : "Stage all & commit"}
                </Button>
              ) : (
                <Button
                  size="sm"
                  className="h-7 px-3 text-xs"
                  disabled={!commitMessage.trim() || stagedFiles.length === 0 || Boolean(busyKey)}
                  onClick={() => void runCommit(false)}
                >
                  <Check className="h-3.5 w-3.5" />
                  {busyKey === "commit" ? "Committing..." : `Commit (${stagedFiles.length})`}
                </Button>
              )}
            </div>
          </div>
        </div>

        {status.files.length === 0 ? (
          <div className="rounded-xl border border-border bg-card p-6 text-center text-xs text-muted-foreground">
            Working tree is clean — no uncommitted changes.
          </div>
        ) : (
          <div className="space-y-3">
            {renderSection("Staged Changes", "staged", stagedFiles)}
            {renderSection("Changes", "unstaged", unstagedFiles)}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(discardTarget)}
        onClose={() => setDiscardTarget(null)}
        title={discardTarget?.isUntracked ? "Delete untracked file?" : "Discard uncommitted changes?"}
        description={
          discardTarget?.isUntracked
            ? `This will permanently remove untracked file ${discardTarget.path} from disk.`
            : `This will permanently revert unstaged edits in ${discardTarget?.path ?? ""}. This cannot be undone.`
        }
        confirmLabel={discardTarget?.isUntracked ? "Delete file" : "Discard changes"}
        destructive
        onConfirm={confirmDiscard}
      />

      <FileConflictDialog
        open={Boolean(saveConflict)}
        title="File changed on disk"
        description={
          saveConflict
            ? `${saveConflict.filePath} changed on disk since this diff was opened. Reload the diff or force overwrite with your inline edits.`
            : ""
        }
        reloadLabel="Reload diff"
        forceLabel="Force Overwrite"
        onReload={() => {
          if (saveConflict) {
            void loadDiff(saveConflict.key, saveConflict.filePath, "unstaged", saveConflict.fullFile);
          }
        }}
        onForce={async () => {
          if (saveConflict) {
            await saveInlineDiffEdit(
              saveConflict.key,
              saveConflict.filePath,
              saveConflict.fullFile,
              saveConflict.nextContent,
              true,
            );
          }
        }}
        onClose={() => setSaveConflict(null)}
      />
    </>
  );
}
