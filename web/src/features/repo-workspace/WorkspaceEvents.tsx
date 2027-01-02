import { GitCompare } from "lucide-react";
import { ActiveCallsList, DiffEventsList, OutputEventsList } from "@/components/event-feeds";
import type { GitChangeFile } from "@/components/file-tree";
import { GitPanel, type GitPanelTab } from "@/components/git/GitPanel";
import { FileConflictDialog } from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type {
  ActiveCall,
  DiffEvent,
  DiffEventSummary,
  EventHistoryMeta,
  OutputEvent,
  OutputEventSummary,
  RepoRuntime,
} from "@/lib/api";
import { cn } from "@/lib/utils";
import type { DiffsMode, RevertConflictState } from "./types";

export interface WorkspaceActiveTabProps {
  active: ActiveCall[];
  onKillPid: (pid: number) => void;
}

export function WorkspaceActiveTab({ active, onKillPid }: WorkspaceActiveTabProps) {
  return <ActiveCallsList items={active} fullHeight onKillPid={(_targetRepoId, pid) => onKillPid(pid)} />;
}

export interface WorkspaceOutputsTabProps {
  outputs: OutputEventSummary[];
  eventsMeta: EventHistoryMeta | null;
  expandedOutputIds: Set<string>;
  outputDetails: Record<string, OutputEvent | "loading" | "missing">;
  hasMore: boolean;
  loadingMore: boolean;
  onToggleOutput: (id: string) => void;
  onCopyOutput: (id: string) => void;
  onLoadOlder: () => void;
}

export function WorkspaceOutputsTab({
  outputs,
  eventsMeta,
  expandedOutputIds,
  outputDetails,
  hasMore,
  loadingMore,
  onToggleOutput,
  onCopyOutput,
  onLoadOlder,
}: WorkspaceOutputsTabProps) {
  return (
    <div className={cn("space-y-3", outputs.length === 0 && "h-full")}>
      <OutputEventsList
        items={outputs}
        fullHeight
        expandedIds={expandedOutputIds}
        details={outputDetails}
        onToggle={onToggleOutput}
        onCopy={onCopyOutput}
        hasMore={hasMore}
        loadingMore={loadingMore}
        onLoadOlder={onLoadOlder}
      />
      {outputs.length > 0 && eventsMeta ? (
        <p className="text-xs text-muted-foreground text-center">
          History kept up to {eventsMeta.retentionDays} days, limited by size.
        </p>
      ) : null}
    </div>
  );
}

export interface WorkspaceDiffsTabProps {
  repoId: string;
  repo: RepoRuntime;
  diffsMode: DiffsMode;
  onDiffsModeChange: (mode: DiffsMode) => void;
  initialGitTab: GitPanelTab;
  gitChanges: GitChangeFile[];
  gitFocusPath: string | null;
  gitRefreshSignal: number;
  onClearGitFocusPath: () => void;
  onOpenFile: (path: string) => void;
  onGitStateChange: (state: { isGit: boolean; branch: string | null; files: GitChangeFile[] }) => void;
  diffs: DiffEventSummary[];
  expandedCheckpointDiffIds: Set<string>;
  checkpointDiffDetails: Record<string, DiffEvent | "loading" | "missing">;
  hasMoreDiffs: boolean;
  loadingMoreDiffs: boolean;
  onToggleCheckpointDiff: (id: string) => void;
  onRevert: (d: DiffEventSummary) => void;
  onLoadOlderDiffs: () => void;
  gitHistoryPageSize?: number;
  approvalTimeoutMinSec?: number;
  approvalTimeoutMaxSec?: number;
}

export function WorkspaceDiffsTab({
  repoId,
  repo,
  diffsMode,
  onDiffsModeChange,
  initialGitTab,
  gitChanges,
  gitFocusPath,
  gitRefreshSignal,
  onClearGitFocusPath,
  onOpenFile,
  onGitStateChange,
  diffs,
  expandedCheckpointDiffIds,
  checkpointDiffDetails,
  hasMoreDiffs,
  loadingMoreDiffs,
  onToggleCheckpointDiff,
  onRevert,
  onLoadOlderDiffs,
  gitHistoryPageSize,
  approvalTimeoutMinSec,
  approvalTimeoutMaxSec,
}: WorkspaceDiffsTabProps) {
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <Tabs value={diffsMode} onValueChange={(v) => onDiffsModeChange(v as DiffsMode)}>
          <TabsList>
            <TabsTrigger value="git" className="tabular-nums">
              <GitCompare className="h-3.5 w-3.5" />
              Git Manager ({gitChanges.length})
            </TabsTrigger>
            <TabsTrigger value="checkpoints" className="tabular-nums">
              Checkpoints ({diffs.length})
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {diffsMode === "git" ? (
        <GitPanel
          key={repoId}
          repoId={repoId}
          readOnly={!repo.allowWrite || repo.pausedWrites || repo.profile === "readonly"}
          initialTab={initialGitTab}
          focusPath={gitFocusPath}
          onClearFocusPath={onClearGitFocusPath}
          onOpenFile={onOpenFile}
          onGitStateChange={onGitStateChange}
          refreshSignal={gitRefreshSignal}
          gitHistoryPageSize={gitHistoryPageSize}
          approvalTimeoutMinSec={approvalTimeoutMinSec}
          approvalTimeoutMaxSec={approvalTimeoutMaxSec}
        />
      ) : (
        <DiffEventsList
          items={diffs}
          expandedIds={expandedCheckpointDiffIds}
          details={checkpointDiffDetails}
          onToggle={onToggleCheckpointDiff}
          onRevert={onRevert}
          hasMore={hasMoreDiffs}
          loadingMore={loadingMoreDiffs}
          onLoadOlder={onLoadOlderDiffs}
        />
      )}
    </div>
  );
}

export interface WorkspaceRevertDialogProps {
  revertConflict: RevertConflictState | null;
  onClose: () => void;
  onForceRevert: () => void;
}

export function WorkspaceRevertDialog({
  revertConflict,
  onClose,
  onForceRevert,
}: WorkspaceRevertDialogProps) {
  return (
    <FileConflictDialog
      open={!!revertConflict}
      title="File changed before revert"
      description={
        revertConflict
          ? `${revertConflict.diff.path} changed on disk while preparing to revert. Cancel to inspect it, or force revert to restore the snapshot anyway.`
          : ""
      }
      forceLabel="Force Revert"
      onForce={onForceRevert}
      onClose={onClose}
    />
  );
}
