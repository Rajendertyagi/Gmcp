import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link } from "wouter";
import { ArrowLeft } from "lucide-react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { toast } from "sonner";
import { api, type AdminState } from "@/lib/api";
import { fetchRepoGitChanges } from "@/lib/api/git";
import { createRepoRequestGuard } from "@/lib/repo-request-guard";
import { Button } from "@/components/ui/button";
import { ConnectClientModal } from "@/components/connect-client-modal";
import { UnderlineTabBar } from "@/components/event-feeds";
import type { GitChangeFile } from "@/components/file-tree";
import {
  readInitialDiffsMode,
  readInitialTab,
  type DiffsMode,
  type InspectorTab,
} from "@/features/repo-workspace/types";
import { useWorkspaceEvents } from "@/features/repo-workspace/hooks/useWorkspaceEvents";
import { useWorkspaceFiles } from "@/features/repo-workspace/hooks/useWorkspaceFiles";
import { useWorkspaceMemory } from "@/features/repo-workspace/hooks/useWorkspaceMemory";
import { useWorkspaceMeta } from "@/features/repo-workspace/hooks/useWorkspaceMeta";
import { useWorkspacePanel } from "@/features/repo-workspace/hooks/useWorkspacePanel";
import { WorkspaceHeader } from "@/features/repo-workspace/WorkspaceHeader";
import {
  WorkspaceFileDialogs,
  WorkspaceFiles,
  WorkspaceFileTreePane,
} from "@/features/repo-workspace/WorkspaceFiles";
import { WorkspaceTools } from "@/features/repo-workspace/WorkspaceTools";
import {
  WorkspaceActiveTab,
  WorkspaceDiffsTab,
  WorkspaceOutputsTab,
  WorkspaceRevertDialog,
} from "@/features/repo-workspace/WorkspaceEvents";
import { WorkspaceSteering } from "@/features/repo-workspace/WorkspaceSteering";
import { WorkspaceGoals } from "@/features/repo-workspace/WorkspaceGoals";
import { WorkspacePanel } from "@/features/repo-workspace/WorkspacePanel";
import { WorkspaceMemory } from "@/features/repo-workspace/WorkspaceMemory";
import { PageContainer } from "@/components/layout/page-layout";
export function RepoWorkspacePage({
  repoId,
  state,
  onRefresh,
}: {
  repoId: string;
  state: AdminState | null;
  onRefresh: () => void;
}) {
  const repo = state?.repos.find((r) => r.id === repoId) ?? null;
  const pageGuardRef = useRef(createRepoRequestGuard(repoId));

  const [tab, setTab] = useState<InspectorTab>(readInitialTab);
  const initialDiffs = useMemo(() => readInitialDiffsMode(), []);
  const [diffsMode, setDiffsMode] = useState<DiffsMode>(initialDiffs.mode);
  const [connectOpen, setConnectOpen] = useState(false);

  // Shared Git & Tree refresh state (common parent for FileTree, WorkspaceHeader, WorkspaceFiles, GitPanel)
  const [treeRefreshKey, setTreeRefreshKey] = useState(0);
  const [gitChanges, setGitChanges] = useState<GitChangeFile[]>([]);
  const [gitBranch, setGitBranch] = useState<string | null>(null);
  const [gitFocusPath, setGitFocusPath] = useState<string | null>(null);
  const [gitRefreshSignal, setGitRefreshSignal] = useState(0);

  useLayoutEffect(() => {
    const guard = pageGuardRef.current;
    guard.activateRepo(repoId);
    setGitChanges([]);
    setGitBranch(null);
    setGitFocusPath(null);
    return () => {
      guard.invalidate();
    };
  }, [repoId]);

  const loadGitChanges = useCallback(async () => {
    if (!pageGuardRef.current.canStartRequest(repoId)) return;
    const token = pageGuardRef.current.beginChannel("gitChanges", repoId);
    try {
      const res = await fetchRepoGitChanges(token.repoId);
      if (!pageGuardRef.current.isChannelCurrent(token)) return;
      setGitBranch(res.branch ?? null);
      setGitChanges(res.files ?? []);
    } catch {
      if (!pageGuardRef.current.isChannelCurrent(token)) return;
      setGitChanges([]);
    } finally {
      if (pageGuardRef.current.isChannelCurrent(token)) {
        setGitRefreshSignal((n) => n + 1);
      }
    }
  }, [repoId]);

  useEffect(() => {
    void loadGitChanges();
  }, [loadGitChanges]);

  const handleGitStateChange = useCallback(
    (next: { isGit: boolean; branch: string | null; files: GitChangeFile[] }) => {
      if (!pageGuardRef.current.isActiveRepo(repoId)) return;
      setGitBranch(next.branch);
      setGitChanges(next.files);
    },
    [repoId],
  );

  const handleMutatingRefresh = useCallback(() => {
    if (!pageGuardRef.current.isActiveRepo(repoId)) return;
    setTreeRefreshKey((k) => k + 1);
    void loadGitChanges();
  }, [repoId, loadGitChanges]);

  const activateFileTab = useCallback(() => setTab("file"), []);
  const activatePreviewTab = useCallback(() => setTab("preview"), []);

  const meta = useWorkspaceMeta({ repoId, repo });
  const panel = useWorkspacePanel({ repoId, onActivatePreviewTab: activatePreviewTab });
  const memory = useWorkspaceMemory(repoId, tab === "memory");
  const files = useWorkspaceFiles({
    repoId,
    gitChanges,
    onOpenFileTab: activateFileTab,
    onFilesMutated: handleMutatingRefresh,
  });
  const events = useWorkspaceEvents({
    repoId,
    defaultMaxItemsPerRepo: state?.config.limits.eventMaxItemsPerRepo ?? 500,
    onGoalsSignal: () => void meta.loadGoals(),
    onSteerSignal: () => void meta.loadSteerNotes(),
    onMemorySignal: memory.handleMemorySignal,
    onPanelSignal: panel.applyPanelFromSse,
    onMutatingToolRefresh: handleMutatingRefresh,
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    url.searchParams.set("tab", tab);
    if (tab === "diffs") {
      url.searchParams.set("diffs", diffsMode);
    } else {
      url.searchParams.delete("diffs");
    }
    const next = `${url.pathname}${url.search}${url.hash}`;
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (next !== current) {
      window.history.replaceState(null, "", next);
    }
  }, [tab, diffsMode]);

  const openGitDiffFor = useCallback((relPath: string) => {
    setTab("diffs");
    setDiffsMode("git");
    setGitFocusPath(relPath);
  }, []);

  const togglePause = useCallback(async () => {
    if (!repo || !pageGuardRef.current.canStartRequest(repoId)) return;
    const gen = pageGuardRef.current.currentGenerationToken();
    try {
      await api(`/api/admin/repos/${encodeURIComponent(gen.repoId)}/pause-writes`, {
        method: "POST",
        body: JSON.stringify({ paused: !repo.pausedWrites }),
      });
      if (!pageGuardRef.current.isGenerationCurrent(gen)) return;
      toast.success(repo.pausedWrites ? "Writes resumed" : "Writes paused (read-only clamp active)");
      onRefresh();
    } catch (err) {
      if (!pageGuardRef.current.isGenerationCurrent(gen)) return;
      toast.error(err instanceof Error ? err.message : "Failed to toggle pause");
    }
  }, [repo, repoId, onRefresh]);

  const testRepo = useCallback(async () => {
    if (!pageGuardRef.current.canStartRequest(repoId)) return;
    const gen = pageGuardRef.current.currentGenerationToken();
    try {
      const res = await api<{ ok: boolean; tools: string[]; latencyMs: number }>(
        `/api/admin/repos/${encodeURIComponent(gen.repoId)}/test`,
        { method: "POST" },
      );
      if (!pageGuardRef.current.isGenerationCurrent(gen)) return;
      if (res.ok) toast.success(`MCP OK — ${res.tools.length} tools (${res.latencyMs}ms)`);
      else toast.error("MCP test failed");
    } catch (err) {
      if (!pageGuardRef.current.isGenerationCurrent(gen)) return;
      toast.error(err instanceof Error ? err.message : "Test failed");
    }
  }, [repoId]);

  if (!repo) {
    return (
      <div className="p-8 text-center space-y-3">
        <p className="text-sm text-muted-foreground">Repository "{repoId}" not found.</p>
        <Link href="/admin/repos">
          <Button variant="outline" size="sm">
            <ArrowLeft className="h-3.5 w-3.5" /> Back to repos
          </Button>
        </Link>
      </div>
    );
  }

  const totalDiffCount = diffsMode === "checkpoints" ? events.diffs.length : gitChanges.length || events.diffs.length;

  return (
    <PageContainer variant="full">
      <WorkspaceHeader
        repo={repo}
        gitBranch={gitBranch}
        catalog={meta.catalog}
        connected={events.connected}
        onOpenCatalog={() => {
          setTab("tools");
          meta.setToolsView("catalog");
        }}
        onTogglePause={() => void togglePause()}
        onTestRepo={() => void testRepo()}
        onOpenConnect={() => setConnectOpen(true)}
      />

      <Group orientation="horizontal" className="flex-1 min-h-0 min-w-0">
        <Panel defaultSize="32%" minSize="18%" className="flex flex-col min-h-0 min-w-0 bg-background">
          <WorkspaceFileTreePane
            repoId={repoId}
            repo={repo}
            gitChanges={gitChanges}
            selectedPath={files.selectedFile?.path ?? null}
            fileDirty={files.fileDirty}
            treeRefreshKey={treeRefreshKey}
            onSelectFile={(rel) => void files.openFilePath(rel)}
            onFileMutated={files.handleFileMutated}
          />
        </Panel>

        <Separator className="w-px bg-border hover:bg-primary/60 transition-colors cursor-col-resize" />

        <Panel defaultSize="68%" minSize="30%" className="flex flex-col min-h-0 min-w-0 bg-card/20">
          <UnderlineTabBar
            className="px-2 shrink-0"
            activeTab={tab}
            onSelect={setTab}
            tabs={[
              { id: "file", label: "File", count: 0, dirty: files.fileDirty },
              { id: "tools", label: "Tools", count: events.tools.length },
              { id: "active", label: "Active", count: events.active.length, pulse: events.active.length > 0 },
              { id: "outputs", label: "Outputs", count: events.outputs.length },
              { id: "diffs", label: "Diffs", count: totalDiffCount },
              {
                id: "goals",
                label: "Goals",
                count: meta.goals.filter((g) => g.status === "open").length + meta.steerSummary.unackedCount,
              },
              { id: "preview", label: "Preview", count: panel.panelState ? 1 : 0 },
              { id: "memory", label: "Memory", count: memory.stats?.activeCount ?? 0 },
            ]}
          />

          <div className="flex-1 min-h-0 min-w-0 overflow-y-auto overscroll-y-contain p-4">
            {tab === "file" ? (
              <WorkspaceFiles
                repo={repo}
                fileLoading={files.fileLoading}
                selectedFile={files.selectedFile}
                selectedGitChange={files.selectedGitChange}
                editStateKey={files.selectedFile ? files.getEditStateKey(files.selectedFile) : undefined}
                onSave={(nextContent, editEpoch) => files.saveSelectedFile(nextContent, editEpoch)}
                onReload={(relPath) => files.openFilePath(relPath)}
                onDirtyChange={files.setFileDirty}
                onEditRevision={files.handleEditRevision}
                onViewDiff={openGitDiffFor}
                onCloseFile={files.closeSelectedFile}
                maxEditableFileBytes={state?.config.limits.maxEditableFileBytes}
                maxFileWriteBytes={state?.config.limits.maxFileWriteBytes}
                maxJsonBodyBytes={state?.config.limits.maxJsonBodyBytes}
              />
            ) : null}

            {tab === "tools" ? (
              <WorkspaceTools
                toolsView={meta.toolsView}
                onToolsViewChange={meta.setToolsView}
                tools={events.tools}
                catalog={meta.catalog}
                expandedCatalog={meta.expandedCatalog}
                onToggleCatalogItem={meta.toggleCatalogItem}
                onRefreshCatalog={() => void meta.loadToolsCatalog()}
                expandedTool={events.expandedTool}
                onToggleTool={(id) => events.setExpandedTool((prev) => (prev === id ? null : id))}
                hasMoreTools={events.eventsHasMore.tools}
                loadingMoreTools={events.loadingMoreEvents === "tool"}
                onLoadOlderTools={() => void events.loadOlderRepoEvents("tool")}
              />
            ) : null}

            {tab === "active" ? (
              <WorkspaceActiveTab active={events.active} onKillPid={(pid) => void events.killPid(pid)} />
            ) : null}

            {tab === "outputs" ? (
              <WorkspaceOutputsTab
                outputs={events.outputs}
                eventsMeta={events.eventsMeta}
                expandedOutputIds={events.expandedOutputIds}
                outputDetails={events.outputDetails}
                hasMore={events.eventsHasMore.outputs}
                loadingMore={events.loadingMoreEvents === "output"}
                onToggleOutput={(id) => void events.toggleOutputDetail(id)}
                onCopyOutput={(id) => void events.copyOutputDetail(id)}
                onLoadOlder={() => void events.loadOlderRepoEvents("output")}
              />
            ) : null}

            {tab === "diffs" ? (
              <WorkspaceDiffsTab
                repoId={repoId}
                repo={repo}
                diffsMode={diffsMode}
                onDiffsModeChange={setDiffsMode}
                initialGitTab={initialDiffs.gitTab}
                gitChanges={gitChanges}
                gitFocusPath={gitFocusPath}
                gitRefreshSignal={gitRefreshSignal}
                onClearGitFocusPath={() => setGitFocusPath(null)}
                onOpenFile={(p) => void files.openFilePath(p)}
                onGitStateChange={handleGitStateChange}
                diffs={events.diffs}
                expandedCheckpointDiffIds={events.expandedCheckpointDiffIds}
                checkpointDiffDetails={events.checkpointDiffDetails}
                hasMoreDiffs={events.eventsHasMore.diffs}
                loadingMoreDiffs={events.loadingMoreEvents === "diff"}
                onToggleCheckpointDiff={(id) => void events.toggleCheckpointDiffDetail(id)}
                onRevert={(d) => void events.revert(d)}
                onLoadOlderDiffs={() => void events.loadOlderRepoEvents("diff")}
                gitHistoryPageSize={state?.config.limits.uiGitHistoryPageSize}
                approvalTimeoutMinSec={state?.config.limits.approvalTimeoutMinSec}
                approvalTimeoutMaxSec={state?.config.limits.approvalTimeoutMaxSec}
              />
            ) : null}

            {tab === "preview" ? (
              <WorkspacePanel
                repoId={repoId}
                panelState={panel.panelState}
                panelFileContent={panel.panelFileContent}
                panelViewMode={panel.panelViewMode}
                panelAddress={panel.panelAddress}
                panelReloadKey={panel.panelReloadKey}
                onPanelAddressChange={panel.setPanelAddress}
                onPanelViewModeChange={panel.setPanelViewMode}
                onNavigatePanel={() => void panel.navigatePanel()}
                onReloadPanel={panel.reloadPanel}
                onClearPanel={() => void panel.clearPanel()}
              />
            ) : null}

            {tab === "goals" ? (
              <div className="space-y-4">
                <WorkspaceSteering
                  steerNotes={meta.steerNotes}
                  steerSummary={meta.steerSummary}
                  steerText={meta.steerText}
                  onSteerTextChange={meta.setSteerText}
                  onAddSteerNote={(e) => void meta.addSteerNote(e)}
                  onDeleteSteerNote={(id) => void meta.deleteSteerNote(id)}
                  onClearAckedSteer={() => void meta.clearAckedSteer()}
                />
                <WorkspaceGoals
                  goals={meta.goals}
                  goalTitle={meta.goalTitle}
                  goalNote={meta.goalNote}
                  onGoalTitleChange={meta.setGoalTitle}
                  onGoalNoteChange={meta.setGoalNote}
                  onAddGoal={(e) => void meta.addGoal(e)}
                  onToggleGoal={(g) => void meta.toggleGoal(g)}
                  onDeleteGoal={(g) => void meta.deleteGoal(g)}
                />
              </div>
            ) : null}

            {tab === "memory" ? (
              <WorkspaceMemory key={repoId} memory={memory} configPolicy={state?.config.memory} />
            ) : null}
          </div>
        </Panel>
      </Group>

      <ConnectClientModal open={connectOpen} repo={repo} onClose={() => setConnectOpen(false)} />
      <WorkspaceFileDialogs
        selectedPath={files.selectedFile?.path ?? null}
        discardConfirm={files.discardConfirm}
        saveConflict={files.saveConflict}
        onCloseDiscard={() => files.setDiscardConfirm(null)}
        onConfirmDiscard={files.confirmDiscard}
        onCloseSaveConflict={() => files.setSaveConflict(null)}
        onReloadSaveConflict={files.reloadSaveConflict}
        onForceSaveConflict={files.forceSaveConflict}
      />
      <WorkspaceRevertDialog
        revertConflict={events.revertConflict}
        onClose={() => events.setRevertConflict(null)}
        onForceRevert={events.forceRevertConflict}
      />
    </PageContainer>
  );
}
