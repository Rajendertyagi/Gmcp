import { FileCode2 } from "lucide-react";
import { FileTree, type FileTreeMutationEvent, type GitChangeFile } from "@/components/file-tree";
import { FileViewer } from "@/components/file-viewer";
import { ConfirmDialog, FileConflictDialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import type { RepoRuntime } from "@/lib/api";
import { fmtBytes } from "@/lib/utils";
import type { DiscardConfirmState, SaveConflictState, SelectedFileState } from "./types";

export interface WorkspaceFileTreePaneProps {
  repoId: string;
  repo: RepoRuntime;
  gitChanges: GitChangeFile[];
  selectedPath: string | null;
  fileDirty: boolean;
  treeRefreshKey: number;
  onSelectFile: (relPath: string) => void;
  onFileMutated: (ev: FileTreeMutationEvent) => void;
}

export function WorkspaceFileTreePane({
  repoId,
  repo,
  gitChanges,
  selectedPath,
  fileDirty,
  treeRefreshKey,
  onSelectFile,
  onFileMutated,
}: WorkspaceFileTreePaneProps) {
  return (
    <FileTree
      key={repoId}
      repoId={repoId}
      repoPath={repo.path}
      gitFiles={gitChanges}
      selectedPath={selectedPath}
      selectedDirty={fileDirty}
      canWrite={Boolean(repo.allowWrite && !repo.pausedWrites && repo.profile !== "readonly")}
      onSelectFile={onSelectFile}
      onFileMutated={onFileMutated}
      refreshKey={treeRefreshKey}
    />
  );
}

export interface WorkspaceFilesProps {
  repo: RepoRuntime;
  fileLoading: boolean;
  selectedFile: SelectedFileState | null;
  selectedGitChange: GitChangeFile | undefined;
  editStateKey: string | undefined;
  onSave: (nextContent: string, editEpoch?: number) => Promise<void>;
  onReload: (relPath: string) => Promise<void>;
  onDirtyChange: (dirty: boolean) => void;
  onEditRevision: () => void;
  onViewDiff: (relPath: string) => void;
  onCloseFile: () => void;
  maxEditableFileBytes?: number;
  maxFileWriteBytes?: number;
  maxJsonBodyBytes?: number;
}

export function WorkspaceFiles({
  repo,
  fileLoading,
  selectedFile,
  selectedGitChange,
  editStateKey,
  onSave,
  onReload,
  onDirtyChange,
  onEditRevision,
  onViewDiff,
  onCloseFile,
  maxEditableFileBytes = 524_288,
  maxFileWriteBytes,
  maxJsonBodyBytes,
}: WorkspaceFilesProps) {
  const effectiveMaxEditableBytes =
    Number.isFinite(maxEditableFileBytes) && maxEditableFileBytes > 0 ? maxEditableFileBytes : 524_288;
  const effectiveSaveLimitBytes =
    typeof maxFileWriteBytes === "number" && Number.isFinite(maxFileWriteBytes) && maxFileWriteBytes > 0
      ? Math.min(effectiveMaxEditableBytes, maxFileWriteBytes)
      : effectiveMaxEditableBytes;

  if (!selectedFile && fileLoading) {
    return (
      <div className="space-y-2 rounded-lg border border-border bg-background p-4">
        <Skeleton className="h-5 w-1/3" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-5/6" />
        <Skeleton className="h-4 w-4/5" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    );
  }

  if (!selectedFile) {
    return (
      <div className="flex h-full flex-col items-center justify-center text-center gap-2 text-xs text-muted-foreground">
        <FileCode2 className="h-6 w-6 text-muted-foreground/70" />
        <span>Select a file from the tree to preview or edit it.</span>
      </div>
    );
  }

  return (
    <div className="relative h-full">
      <FileViewer
        path={selectedFile.path}
        size={selectedFile.size}
        content={selectedFile.content}
        loadVersion={selectedFile.loadVersion}
        editStateKey={editStateKey}
        isBinary={selectedFile.isBinary}
        maxSaveBytes={effectiveSaveLimitBytes}
        maxJsonBodyBytes={maxJsonBodyBytes}
        readOnlyReason={
          repo.pausedWrites
            ? "Writes paused"
            : !repo.allowWrite
              ? "Read-only repo"
              : selectedFile.size > effectiveSaveLimitBytes
                ? `File > ${fmtBytes(effectiveSaveLimitBytes)}`
                : null
        }
        gitChange={selectedGitChange}
        onSave={onSave}
        onReload={() => onReload(selectedFile.path)}
        onDirtyChange={onDirtyChange}
        onEditRevision={onEditRevision}
        onViewDiff={selectedGitChange ? () => onViewDiff(selectedFile.path) : undefined}
        onClose={onCloseFile}
      />
      {fileLoading ? (
        <div
          className="pointer-events-none absolute top-11 right-3 rounded-md border border-border bg-background/90 px-2.5 py-1 text-xs text-muted-foreground shadow-sm backdrop-blur-xs"
          role="status"
          aria-live="polite"
        >
          Loading file…
        </div>
      ) : null}
    </div>
  );
}

export interface WorkspaceFileDialogsProps {
  selectedPath: string | null;
  discardConfirm: DiscardConfirmState;
  saveConflict: SaveConflictState | null;
  onCloseDiscard: () => void;
  onConfirmDiscard: () => void;
  onCloseSaveConflict: () => void;
  onReloadSaveConflict: () => void;
  onForceSaveConflict: () => void;
}

export function WorkspaceFileDialogs({
  selectedPath,
  discardConfirm,
  saveConflict,
  onCloseDiscard,
  onConfirmDiscard,
  onCloseSaveConflict,
  onReloadSaveConflict,
  onForceSaveConflict,
}: WorkspaceFileDialogsProps) {
  return (
    <>
      <ConfirmDialog
        open={!!discardConfirm}
        title="Discard unsaved changes?"
        description={
          discardConfirm?.kind === "open"
            ? `You have unsaved edits in ${selectedPath ?? "this file"}. Discard them and open ${discardConfirm.path}?`
            : discardConfirm?.kind === "reload"
              ? `You have unsaved edits in ${selectedPath ?? "this file"}. Discard them and reload from disk?`
              : `You have unsaved edits in ${selectedPath ?? "this file"}. Discard them and close?`
        }
        confirmLabel="Discard"
        destructive
        onClose={onCloseDiscard}
        onConfirm={onConfirmDiscard}
      />
      <FileConflictDialog
        open={!!saveConflict}
        title="File changed on disk"
        description={
          saveConflict
            ? `${saveConflict.path} was modified on disk after you opened it. Reload the latest version from disk or force overwrite it with your edits.`
            : ""
        }
        reloadLabel="Reload from disk"
        forceLabel="Force Overwrite"
        onReload={onReloadSaveConflict}
        onForce={onForceSaveConflict}
        onClose={onCloseSaveConflict}
      />
    </>
  );
}
