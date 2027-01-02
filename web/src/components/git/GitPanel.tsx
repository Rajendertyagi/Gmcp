import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  FileDiff,
  GitBranch,
  GitCompare,
  GitFork,
  History,
  Shield,
} from "lucide-react";
import {
  fetchRepoGitChanges,
  fetchRepoGitStatus,
  type GitChangeFile,
  type GitRepoStatus,
} from "@/lib/api/git";
import { createRepoRequestGuard } from "@/lib/repo-request-guard";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { GitBranchesTab } from "./GitBranchesTab";
import { GitChangesTab } from "./GitChangesTab";
import { GitCompareTab } from "./GitCompareTab";
import { GitConflictBanner } from "./GitConflictBanner";
import { GitHistoryTab } from "./GitHistoryTab";
import { GitPolicyEditor } from "./GitPolicyEditor";
import { GitStashTab } from "./GitStashTab";
import { GitSyncBar } from "./GitSyncBar";
import { GitWorktreesTab } from "./GitWorktreesTab";

export type GitPanelTab =
  | "changes"
  | "branches"
  | "worktrees"
  | "compare"
  | "history"
  | "stashes"
  | "policy";

export interface GitPanelProps {
  repoId: string;
  readOnly?: boolean;
  initialTab?: GitPanelTab;
  focusPath?: string | null;
  onClearFocusPath?: () => void;
  onOpenFile?: (path: string) => void;
  onGitStateChange?: (state: { isGit: boolean; branch: string | null; files: GitChangeFile[] }) => void;
  refreshSignal?: number;
  gitHistoryPageSize?: number;
  approvalTimeoutMinSec?: number;
  approvalTimeoutMaxSec?: number;
}

export function GitPanel({
  repoId,
  readOnly = false,
  initialTab = "changes",
  focusPath,
  onClearFocusPath,
  onOpenFile,
  onGitStateChange,
  refreshSignal,
  gitHistoryPageSize,
  approvalTimeoutMinSec,
  approvalTimeoutMaxSec,
}: GitPanelProps) {
  const [subTab, setSubTab] = useState<GitPanelTab>(initialTab);
  const [status, setStatus] = useState<GitRepoStatus | null>(null);
  const [isProtected, setIsProtected] = useState(false);
  const [changeFiles, setChangeFiles] = useState<GitChangeFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const guardRef = useRef(createRepoRequestGuard(repoId));

  useLayoutEffect(() => {
    const guard = guardRef.current;
    guard.activateRepo(repoId);
    return () => {
      guard.invalidate();
    };
  }, [repoId]);

  useEffect(() => {
    if (focusPath) setSubTab("changes");
  }, [focusPath]);

  const loadState = useCallback(async () => {
    if (!guardRef.current.canStartRequest(repoId)) return;
    const token = guardRef.current.beginChannel("gitState", repoId);
    setLoading(true);
    setError(null);
    try {
      const [statusRes, changesRes] = await Promise.all([
        fetchRepoGitStatus(token.repoId),
        fetchRepoGitChanges(token.repoId).catch(() => null),
      ]);
      if (!guardRef.current.isChannelCurrent(token)) return;
      setStatus(statusRes.status);
      setIsProtected(Boolean(statusRes.isProtected));
      const files = changesRes?.files ?? [];
      setChangeFiles(files);
      onGitStateChange?.({
        isGit: statusRes.status.isGit,
        branch: statusRes.status.branch,
        files,
      });
    } catch (err) {
      if (!guardRef.current.isChannelCurrent(token)) return;
      setError(err instanceof Error ? err.message : "Failed to load Git status");
    } finally {
      if (guardRef.current.isChannelCurrent(token)) {
        setLoading(false);
      }
    }
  }, [repoId, onGitStateChange]);

  useEffect(() => {
    void loadState();
  }, [loadState, refreshSignal]);

  const changeStats = useMemo(() => {
    const map = new Map<string, GitChangeFile>();
    for (const f of changeFiles) map.set(f.path, f);
    return map;
  }, [changeFiles]);

  if (loading && !status) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-11 w-full rounded-xl" />
        <Skeleton className="h-32 w-full rounded-xl" />
      </div>
    );
  }

  if (error && !status) {
    return (
      <div className="rounded-xl border border-border bg-card p-6 text-center text-xs text-destructive">
        {error}
      </div>
    );
  }

  if (status && !status.isGit) {
    return (
      <div className="rounded-xl border border-border bg-card p-6 text-center text-xs text-muted-foreground">
        This directory is not a Git repository.
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {status ? (
        <GitSyncBar
          repoId={repoId}
          status={status}
          isProtected={isProtected}
          loading={loading}
          onRefresh={loadState}
        />
      ) : null}

      {status ? <GitConflictBanner repoId={repoId} status={status} onRefresh={loadState} /> : null}

      <Tabs value={subTab} onValueChange={(v) => setSubTab(v as GitPanelTab)}>
        <TabsList className="flex-wrap h-auto">
          <TabsTrigger value="changes" className="tabular-nums">
            <FileDiff className="h-3.5 w-3.5" />
            Changes ({status?.counts.total ?? 0})
          </TabsTrigger>
          <TabsTrigger value="branches">
            <GitBranch className="h-3.5 w-3.5" />
            Branches
          </TabsTrigger>
          <TabsTrigger value="worktrees">
            <GitFork className="h-3.5 w-3.5" />
            Worktrees
          </TabsTrigger>
          <TabsTrigger value="compare">
            <GitCompare className="h-3.5 w-3.5" />
            Compare
          </TabsTrigger>
          <TabsTrigger value="history">
            <History className="h-3.5 w-3.5" />
            History
          </TabsTrigger>
          <TabsTrigger value="stashes">
            <Archive className="h-3.5 w-3.5" />
            Stashes
          </TabsTrigger>
          <TabsTrigger value="policy">
            <Shield className="h-3.5 w-3.5" />
            Policy
          </TabsTrigger>
        </TabsList>
      </Tabs>

      {subTab === "changes" && status ? (
        <GitChangesTab
          repoId={repoId}
          status={status}
          changeStats={changeStats}
          readOnly={readOnly}
          initialFocusPath={focusPath}
          onClearFocusPath={onClearFocusPath}
          onOpenFile={onOpenFile}
          onRefresh={loadState}
        />
      ) : subTab === "branches" ? (
        <GitBranchesTab repoId={repoId} currentBranch={status?.branch ?? null} onMutated={loadState} />
      ) : subTab === "worktrees" ? (
        <GitWorktreesTab repoId={repoId} onMutated={loadState} />
      ) : subTab === "compare" ? (
        <GitCompareTab repoId={repoId} currentBranch={status?.branch ?? null} />
      ) : subTab === "history" ? (
        <GitHistoryTab repoId={repoId} onOpenFile={onOpenFile} pageSize={gitHistoryPageSize} />
      ) : subTab === "stashes" ? (
        <GitStashTab repoId={repoId} onMutated={loadState} />
      ) : (
        <GitPolicyEditor
          mode="repo"
          repoId={repoId}
          compact
          approvalTimeoutMinSec={approvalTimeoutMinSec}
          approvalTimeoutMaxSec={approvalTimeoutMaxSec}
        />
      )}
    </div>
  );
}
