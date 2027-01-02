import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { FileTreeMutationEvent, GitChangeFile } from "@/components/file-tree";
import { api } from "@/lib/api";
import { isConflictError } from "@/lib/api/files";
import { createRepoRequestGuard } from "@/lib/repo-request-guard";
import type { DiscardConfirmState, SaveConflictState, SelectedFileState } from "../types";

export interface UseWorkspaceFilesOptions {
  repoId: string;
  gitChanges: GitChangeFile[];
  onOpenFileTab: () => void;
  onFilesMutated: () => void;
}

export function useWorkspaceFiles({
  repoId,
  gitChanges,
  onOpenFileTab,
  onFilesMutated,
}: UseWorkspaceFilesOptions) {
  const guardRef = useRef(createRepoRequestGuard(repoId));
  const [selectedFile, setSelectedFile] = useState<SelectedFileState | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileDirty, setFileDirty] = useState(false);
  const [discardConfirm, setDiscardConfirm] = useState<DiscardConfirmState>(null);
  const [saveConflict, setSaveConflict] = useState<SaveConflictState | null>(null);

  const fileLoadVersionRef = useRef(0);
  const fileResetGenRef = useRef<Record<string, number>>({});
  const selectedFileRef = useRef<SelectedFileState | null>(null);
  selectedFileRef.current = selectedFile;
  const fileDirtyRef = useRef(false);
  fileDirtyRef.current = fileDirty;

  useLayoutEffect(() => {
    const guard = guardRef.current;
    guard.activateRepo(repoId);
    setSelectedFile(null);
    setFileLoading(false);
    setFileDirty(false);
    setDiscardConfirm(null);
    setSaveConflict(null);
    return () => {
      guard.invalidate();
    };
  }, [repoId]);

  const handleEditRevision = useCallback(() => {
    guardRef.current.advanceEditEpoch();
  }, []);

  const openFilePath = useCallback(
    async (relPath: string, opts?: { force?: boolean }) => {
      if (!guardRef.current.canStartRequest(repoId)) return;
      const currentFile = selectedFileRef.current;
      if (fileDirtyRef.current && !opts?.force) {
        const selToken = guardRef.current.currentFileSelectionToken();
        setDiscardConfirm({
          kind: currentFile?.path === relPath ? "reload" : "open",
          path: relPath,
          ...selToken,
        });
        return;
      }
      const selToken = guardRef.current.advanceFileSelection();
      const startEditEpoch = guardRef.current.currentEditEpoch();
      const reqToken = guardRef.current.beginChannel("openFile", repoId);
      setSaveConflict(null);
      setDiscardConfirm(null);
      setFileLoading(true);
      onOpenFileTab();
      try {
        const res = await api<{
          path: string;
          content: string;
          size: number;
          sha256?: string;
          isBinary?: boolean;
          decodeError?: string;
        }>(`/api/admin/repos/${encodeURIComponent(reqToken.repoId)}/file?path=${encodeURIComponent(relPath)}`);
        if (!guardRef.current.isChannelCurrent(reqToken) || !guardRef.current.isFileSelectionCurrent(selToken)) {
          return;
        }
        const hasNewerEdits = !guardRef.current.isEditEpochUnchanged({ editEpoch: startEditEpoch });
        const shouldProtectDraft = opts?.force ? hasNewerEdits : (fileDirtyRef.current || hasNewerEdits);
        if (shouldProtectDraft) {
          const latestFile = selectedFileRef.current;
          const latestSelToken = guardRef.current.currentFileSelectionToken();
          setDiscardConfirm({
            kind: latestFile?.path === relPath ? "reload" : "open",
            path: relPath,
            ...latestSelToken,
          });
          return;
        }
        if (opts?.force) {
          fileResetGenRef.current[res.path] = (fileResetGenRef.current[res.path] ?? 0) + 1;
        }
        fileLoadVersionRef.current += 1;
        const sha = res.sha256 ?? "";
        setSelectedFile({
          path: res.path,
          content: res.content,
          size: res.size,
          sha256: sha,
          editorKeySha256: sha,
          isBinary: res.isBinary || Boolean(res.decodeError),
          loadVersion: fileLoadVersionRef.current,
        });
        setFileDirty(false);
      } catch (err) {
        if (!guardRef.current.isChannelCurrent(reqToken) || !guardRef.current.isFileSelectionCurrent(selToken)) {
          return;
        }
        toast.error(err instanceof Error ? err.message : "Failed to open file");
      } finally {
        if (guardRef.current.isChannelCurrent(reqToken) && guardRef.current.isFileSelectionCurrent(selToken)) {
          setFileLoading(false);
        }
      }
    },
    [repoId, onOpenFileTab],
  );

  const saveSelectedFile = useCallback(
    async (
      nextContent: string,
      _viewerEditEpoch?: number,
      force = false,
      conflictOverride?: SaveConflictState,
    ) => {
      const reqRepoId = conflictOverride?.repoId ?? repoId;
      if (!guardRef.current.canStartRequest(reqRepoId)) return;
      if (conflictOverride && !guardRef.current.isFileSelectionCurrent(conflictOverride)) {
        return;
      }
      const currentFile = selectedFileRef.current;
      const reqPath = conflictOverride?.path ?? currentFile?.path;
      if (!reqPath) return;
      const reqSha256 = conflictOverride ? undefined : (currentFile?.sha256 || undefined);
      const saveToken = guardRef.current.beginFileSave(conflictOverride?.editEpoch);

      try {
        const res = await api<{ ok: boolean; path: string; size: number; sha256: string }>(
          `/api/admin/repos/${encodeURIComponent(reqRepoId)}/file`,
          {
            method: "POST",
            body: JSON.stringify({
              path: reqPath,
              content: nextContent,
              ...(force ? { force: true } : { expectedSha256: reqSha256 }),
            }),
          },
        );
        if (!guardRef.current.isGenerationCurrent(saveToken)) return;

        if (guardRef.current.isLatestFileSave(saveToken)) {
          const noNewerEdits = guardRef.current.isEditEpochUnchanged(saveToken);
          if (noNewerEdits) {
            setSelectedFile((prev) =>
              prev && prev.path === reqPath
                ? {
                    ...prev,
                    content: nextContent,
                    size: res.size,
                    sha256: res.sha256,
                    editorKeySha256: res.sha256,
                  }
                : prev,
            );
            setFileDirty(false);
          } else {
            // Advance saved disk baseline (content, size, sha256) while keeping editorKeySha256
            // unchanged so FileViewer preserves newer unsaved edits.
            setSelectedFile((prev) =>
              prev && prev.path === reqPath
                ? {
                    ...prev,
                    content: nextContent,
                    size: res.size,
                    sha256: res.sha256,
                  }
                : prev,
            );
          }
          toast.success(`Saved ${reqPath}`);
        }
        onFilesMutated();
      } catch (err) {
        if (!guardRef.current.isLatestFileSave(saveToken)) return;
        if (isConflictError(err)) {
          setSaveConflict({
            repoId: saveToken.repoId,
            generation: saveToken.generation,
            fileSelectionGen: saveToken.fileSelectionGen,
            editEpoch: saveToken.editEpoch,
            path: reqPath,
            content: nextContent,
          });
          return;
        }
        toast.error(err instanceof Error ? err.message : "Failed to save file");
      }
    },
    [repoId, onFilesMutated],
  );

  const invalidateSelection = useCallback(() => {
    guardRef.current.advanceFileSelection();
    setFileLoading(false);
    setSaveConflict(null);
    setDiscardConfirm(null);
  }, []);

  const closeSelectedFile = useCallback(() => {
    if (!guardRef.current.canStartRequest(repoId)) return;
    if (fileDirtyRef.current) {
      const selToken = guardRef.current.currentFileSelectionToken();
      setDiscardConfirm({ kind: "close", ...selToken });
      return;
    }
    invalidateSelection();
    setSelectedFile(null);
    setFileDirty(false);
  }, [repoId, invalidateSelection]);

  const confirmDiscard = useCallback(() => {
    const action = discardConfirm;
    setDiscardConfirm(null);
    if (!action || !guardRef.current.isFileSelectionCurrent(action)) return;
    if (action.kind === "open" || action.kind === "reload") {
      void openFilePath(action.path, { force: true });
    } else {
      const currentFile = selectedFileRef.current;
      if (currentFile) {
        fileResetGenRef.current[currentFile.path] = (fileResetGenRef.current[currentFile.path] ?? 0) + 1;
      }
      invalidateSelection();
      setSelectedFile(null);
      setFileDirty(false);
    }
  }, [discardConfirm, openFilePath, invalidateSelection]);

  const reloadSaveConflict = useCallback(() => {
    const conflict = saveConflict;
    setSaveConflict(null);
    if (!conflict || !guardRef.current.isFileSelectionCurrent(conflict)) return;
    void openFilePath(conflict.path, { force: true });
  }, [saveConflict, openFilePath]);

  const forceSaveConflict = useCallback(() => {
    const conflict = saveConflict;
    setSaveConflict(null);
    if (!conflict || !guardRef.current.isFileSelectionCurrent(conflict)) return;
    void saveSelectedFile(conflict.content, undefined, true, conflict);
  }, [saveConflict, saveSelectedFile]);

  const handleFileMutated = useCallback(
    (ev: FileTreeMutationEvent) => {
      if (!guardRef.current.isActiveRepo(repoId)) return;
      const currentFile = selectedFileRef.current;
      if (ev.action === "rename" && ev.newPath) {
        if (currentFile && (currentFile.path === ev.path || currentFile.path.startsWith(`${ev.path}/`))) {
          invalidateSelection();
          setSelectedFile((cur) => {
            if (!cur) return cur;
            if (cur.path === ev.path) return { ...cur, path: ev.newPath! };
            if (cur.path.startsWith(`${ev.path}/`)) {
              return { ...cur, path: `${ev.newPath!}${cur.path.slice(ev.path.length)}` };
            }
            return cur;
          });
        }
      } else if (ev.action === "delete") {
        if (currentFile && (currentFile.path === ev.path || currentFile.path.startsWith(`${ev.path}/`))) {
          invalidateSelection();
          setFileDirty(false);
          setSelectedFile(null);
        }
      }
      onFilesMutated();
    },
    [repoId, onFilesMutated, invalidateSelection],
  );

  const selectedGitChange = useMemo(
    () => (selectedFile ? gitChanges.find((f) => f.path === selectedFile.path) : undefined),
    [selectedFile, gitChanges],
  );

  const getEditStateKey = useCallback(
    (file: SelectedFileState) =>
      `${repoId}:${file.path}:${file.editorKeySha256}:${fileResetGenRef.current[file.path] ?? 0}`,
    [repoId],
  );

  return {
    selectedFile,
    fileLoading,
    fileDirty,
    setFileDirty,
    discardConfirm,
    setDiscardConfirm,
    saveConflict,
    setSaveConflict,
    selectedGitChange,
    getEditStateKey,
    openFilePath,
    saveSelectedFile,
    closeSelectedFile,
    confirmDiscard,
    reloadSaveConflict,
    forceSaveConflict,
    handleFileMutated,
    handleEditRevision,
  };
}
