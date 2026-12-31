export interface RepoGenerationToken {
  readonly repoId: string;
  readonly generation: number;
}

export interface ChannelRequestToken extends RepoGenerationToken {
  readonly channel: string;
  readonly seq: number;
}

export interface FileSelectionToken extends RepoGenerationToken {
  readonly fileSelectionGen: number;
}

export interface FileSaveToken extends FileSelectionToken {
  readonly editEpoch: number;
  readonly seq: number;
}

export interface PanelTargetToken extends RepoGenerationToken {
  readonly panelTargetGen: number;
}

export interface RepoRequestGuard {
  /** Synchronously activate or switch the active repository at React commit time (`useLayoutEffect`). */
  activateRepo(repoId: string): RepoGenerationToken;
  /** Synchronously invalidate the active generation and mark unmounted at React commit time (`useLayoutEffect` cleanup). */
  invalidate(): void;
  /** True only while mounted and not invalidated. */
  isMounted(): boolean;
  /** True only while mounted and `repoId` matches the active repository. */
  isActiveRepo(repoId: string): boolean;
  /** True if a new async request is allowed to start (mounted, and matches active repo if specified). */
  canStartRequest(targetRepoId?: string): boolean;
  /** Current repo generation token snapshot. */
  currentGenerationToken(): RepoGenerationToken;
  /** True only while mounted and both `repoId` and `generation` still match. */
  isGenerationCurrent(token: RepoGenerationToken): boolean;
  /** Begin a sequenced request on a named channel (supersedes only older requests on the same channel). */
  beginChannel(channel: string, targetRepoId?: string): ChannelRequestToken;
  /** True only while mounted, repo generation matches, and no newer request started on the same channel. */
  isChannelCurrent(token: ChannelRequestToken): boolean;
  /** Supersede any in-flight request on a named channel without starting a new request (e.g., SSE snapshot invalidating pagination). */
  invalidateChannel(channel: string): void;
  /** Increment the intra-repo file selection generation (open, close, rename, delete, or repo switch). */
  advanceFileSelection(): FileSelectionToken;
  /** Current intra-repo file selection token snapshot. */
  currentFileSelectionToken(): FileSelectionToken;
  /** True only while mounted, repo generation matches, and `fileSelectionGen` matches. */
  isFileSelectionCurrent(token: FileSelectionToken): boolean;
  /** Increment the user-edit revision epoch (called on every user edit in FileViewer). */
  advanceEditEpoch(): number;
  /** Current user-edit revision epoch. */
  currentEditEpoch(): number;
  /** Capture a file-save token combining repo generation, file selection generation, edit epoch, and save sequence. */
  beginFileSave(editEpochSnapshot?: number): FileSaveToken;
  /** True if the saved repo and file selection are still active. */
  isFileSaveCurrent(token: FileSaveToken): boolean;
  /** True if the save token is both still on the same file selection and the latest save started. */
  isLatestFileSave(token: FileSaveToken): boolean;
  /** True if no newer user edits occurred since the save token was captured. */
  isEditEpochUnchanged(token: Pick<FileSaveToken, "editEpoch">): boolean;
  /** Increment the intra-repo preview panel target generation (navigate, clear, reload, SSE panel event, or repo switch). */
  advancePanelTarget(): PanelTargetToken;
  /** Current preview panel target token snapshot. */
  currentPanelTargetToken(): PanelTargetToken;
  /** True only while mounted, repo generation matches, and `panelTargetGen` matches. */
  isPanelTargetCurrent(token: PanelTargetToken): boolean;
}

export function createRepoRequestGuard(initialRepoId: string): RepoRequestGuard {
  let activeRepoId = initialRepoId;
  let mounted = true;
  let repoGeneration = 1;
  let fileSelectionGen = 1;
  let editEpoch = 0;
  let panelTargetGen = 1;
  const channelSeq = new Map<string, number>();

  const nextChannelSeq = (channel: string): number => {
    const next = (channelSeq.get(channel) ?? 0) + 1;
    channelSeq.set(channel, next);
    return next;
  };

  return {
    activateRepo(repoId: string): RepoGenerationToken {
      if (!mounted || activeRepoId !== repoId) {
        activeRepoId = repoId;
        repoGeneration += 1;
        fileSelectionGen += 1;
        editEpoch += 1;
        panelTargetGen += 1;
      }
      mounted = true;
      return { repoId: activeRepoId, generation: repoGeneration };
    },

    invalidate(): void {
      mounted = false;
      repoGeneration += 1;
      fileSelectionGen += 1;
      editEpoch += 1;
      panelTargetGen += 1;
    },

    isMounted(): boolean {
      return mounted;
    },

    isActiveRepo(repoId: string): boolean {
      return mounted && activeRepoId === repoId;
    },

    canStartRequest(targetRepoId?: string): boolean {
      if (!mounted) return false;
      if (targetRepoId !== undefined && activeRepoId !== targetRepoId) return false;
      return true;
    },

    currentGenerationToken(): RepoGenerationToken {
      return { repoId: activeRepoId, generation: repoGeneration };
    },

    isGenerationCurrent(token: RepoGenerationToken): boolean {
      return mounted && activeRepoId === token.repoId && repoGeneration === token.generation;
    },

    beginChannel(channel: string, targetRepoId?: string): ChannelRequestToken {
      const seq = nextChannelSeq(channel);
      return {
        channel,
        repoId: targetRepoId ?? activeRepoId,
        generation: repoGeneration,
        seq,
      };
    },

    isChannelCurrent(token: ChannelRequestToken): boolean {
      return (
        mounted &&
        activeRepoId === token.repoId &&
        repoGeneration === token.generation &&
        channelSeq.get(token.channel) === token.seq
      );
    },

    invalidateChannel(channel: string): void {
      nextChannelSeq(channel);
    },

    advanceFileSelection(): FileSelectionToken {
      fileSelectionGen += 1;
      editEpoch += 1;
      return {
        repoId: activeRepoId,
        generation: repoGeneration,
        fileSelectionGen,
      };
    },

    currentFileSelectionToken(): FileSelectionToken {
      return {
        repoId: activeRepoId,
        generation: repoGeneration,
        fileSelectionGen,
      };
    },

    isFileSelectionCurrent(token: FileSelectionToken): boolean {
      return (
        mounted &&
        activeRepoId === token.repoId &&
        repoGeneration === token.generation &&
        fileSelectionGen === token.fileSelectionGen
      );
    },

    advanceEditEpoch(): number {
      editEpoch += 1;
      return editEpoch;
    },

    currentEditEpoch(): number {
      return editEpoch;
    },

    beginFileSave(editEpochSnapshot?: number): FileSaveToken {
      const seq = nextChannelSeq("__file_save__");
      return {
        repoId: activeRepoId,
        generation: repoGeneration,
        fileSelectionGen,
        editEpoch: editEpochSnapshot ?? editEpoch,
        seq,
      };
    },

    isFileSaveCurrent(token: FileSaveToken): boolean {
      return (
        mounted &&
        activeRepoId === token.repoId &&
        repoGeneration === token.generation &&
        fileSelectionGen === token.fileSelectionGen
      );
    },

    isLatestFileSave(token: FileSaveToken): boolean {
      return (
        mounted &&
        activeRepoId === token.repoId &&
        repoGeneration === token.generation &&
        fileSelectionGen === token.fileSelectionGen &&
        channelSeq.get("__file_save__") === token.seq
      );
    },

    isEditEpochUnchanged(token: Pick<FileSaveToken, "editEpoch">): boolean {
      return editEpoch === token.editEpoch;
    },

    advancePanelTarget(): PanelTargetToken {
      panelTargetGen += 1;
      return {
        repoId: activeRepoId,
        generation: repoGeneration,
        panelTargetGen,
      };
    },

    currentPanelTargetToken(): PanelTargetToken {
      return {
        repoId: activeRepoId,
        generation: repoGeneration,
        panelTargetGen,
      };
    },

    isPanelTargetCurrent(token: PanelTargetToken): boolean {
      return (
        mounted &&
        activeRepoId === token.repoId &&
        repoGeneration === token.generation &&
        panelTargetGen === token.panelTargetGen
      );
    },
  };
}
