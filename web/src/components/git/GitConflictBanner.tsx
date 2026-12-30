import { useState } from "react";
import {
  MERGE_CONFLICT_BASE_MARKER_REGEX,
  MERGE_CONFLICT_END_MARKER_REGEX,
  MERGE_CONFLICT_SEPARATOR_MARKER_REGEX,
  MERGE_CONFLICT_START_MARKER_REGEX,
} from "@pierre/diffs";
import { AlertTriangle, Check, Save, X } from "lucide-react";
import { toast } from "sonner";
import { fetchRepoFile, isConflictError, saveRepoFile } from "@/lib/api/files";
import { gitAbortOperation, gitStageFiles, type GitRepoStatus } from "@/lib/api/git";
import { PierreConflictView } from "@/components/code/PierreCodeView";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog, FileConflictDialog } from "@/components/ui/dialog";

export interface GitConflictBannerProps {
  repoId: string;
  status: GitRepoStatus;
  onRefresh: () => Promise<void> | void;
}

export function GitConflictBanner({ repoId, status, onRefresh }: GitConflictBannerProps) {
  const [abortDialogKind, setAbortDialogKind] = useState<"merge" | "rebase" | "cherry-pick" | null>(null);
  const [aborting, setAborting] = useState(false);
  const [activeConflict, setActiveConflict] = useState<{
    path: string;
    contents: string;
    sha256: string;
    dirty: boolean;
  } | null>(null);
  const [loadingFile, setLoadingFile] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveConflict, setSaveConflict] = useState<{
    path: string;
    contents: string;
    andStage: boolean;
  } | null>(null);

  const { stuck, conflicted } = status;
  const hasBanner =
    stuck.inMerge || stuck.inRebase || stuck.inCherryPick || stuck.detachedHead || conflicted.length > 0;

  if (!hasBanner) return null;

  const activeOp: "merge" | "rebase" | "cherry-pick" | null = stuck.inMerge
    ? "merge"
    : stuck.inRebase
      ? "rebase"
      : stuck.inCherryPick
        ? "cherry-pick"
        : null;

  const openConflictFile = async (filePath: string) => {
    setLoadingFile(filePath);
    try {
      const res = await fetchRepoFile(repoId, filePath);
      setActiveConflict({
        path: filePath,
        contents: res.content,
        sha256: res.sha256,
        dirty: false,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load conflicted file");
    } finally {
      setLoadingFile(null);
    }
  };

  const saveResolved = async (andStage: boolean, force = false) => {
    if (!activeConflict) return;
    setSaving(true);
    try {
      const saveRes = await saveRepoFile(repoId, {
        path: activeConflict.path,
        content: activeConflict.contents,
        ...(force ? { force: true } : { expectedSha256: activeConflict.sha256 }),
      });
      if (!saveRes.ok) throw new Error(saveRes.error || "Failed to save file");

      if (andStage) {
        const stageRes = await gitStageFiles(repoId, [activeConflict.path]);
        if (!stageRes.ok) throw new Error(stageRes.error || "Saved, but failed to stage");
        toast.success(`Resolved & staged ${activeConflict.path}`);
        setActiveConflict(null);
      } else {
        toast.success(`Saved ${activeConflict.path}`);
        setActiveConflict((cur) =>
          cur ? { ...cur, sha256: saveRes.sha256 ?? cur.sha256, dirty: false } : null,
        );
      }
      await onRefresh();
    } catch (err) {
      if (isConflictError(err)) {
        setSaveConflict({
          path: activeConflict.path,
          contents: activeConflict.contents,
          andStage,
        });
        return;
      }
      toast.error(err instanceof Error ? err.message : "Failed to save resolved file");
    } finally {
      setSaving(false);
    }
  };

  const confirmAbort = async () => {
    if (!abortDialogKind) return;
    setAborting(true);
    try {
      const res = await gitAbortOperation(repoId, abortDialogKind);
      if (!res.ok) throw new Error(res.error || `Failed to abort ${abortDialogKind}`);
      toast.success(res.summary || `Aborted ${abortDialogKind}`);
      setAbortDialogKind(null);
      setActiveConflict(null);
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Abort failed");
    } finally {
      setAborting(false);
    }
  };

  const hasRemainingMarkers = activeConflict
    ? activeConflict.contents
        .split(/\r?\n/)
        .some(
          (line) =>
            MERGE_CONFLICT_START_MARKER_REGEX.test(line) ||
            MERGE_CONFLICT_BASE_MARKER_REGEX.test(line) ||
            MERGE_CONFLICT_SEPARATOR_MARKER_REGEX.test(line) ||
            MERGE_CONFLICT_END_MARKER_REGEX.test(line),
        )
    : false;

  return (
    <>
      <div className="rounded-xl border border-warning/40 bg-warning/10 p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 text-xs font-medium text-foreground">
            <AlertTriangle className="h-4 w-4 text-warning shrink-0" />
            <span>
              {activeOp
                ? `Git ${activeOp} in progress${conflicted.length > 0 ? ` — ${conflicted.length} conflicted file(s)` : ""}`
                : stuck.detachedHead
                  ? "Detached HEAD — switch to or create a branch before committing"
                  : `${conflicted.length} merge conflict(s) detected`}
            </span>
          </div>
          {activeOp ? (
            <Button
              variant="destructive"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={() => setAbortDialogKind(activeOp)}
            >
              Abort {activeOp}
            </Button>
          ) : null}
        </div>

        {conflicted.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {conflicted.map((filePath) => (
              <Button
                key={filePath}
                variant={activeConflict?.path === filePath ? "default" : "outline"}
                size="sm"
                className="h-7 px-2 text-xs font-mono"
                disabled={loadingFile === filePath}
                onClick={() => void openConflictFile(filePath)}
              >
                {loadingFile === filePath ? "Loading..." : `Resolve ${filePath}`}
              </Button>
            ))}
          </div>
        ) : null}

        {activeConflict ? (
          <div className="space-y-2 pt-1">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-mono text-xs font-medium truncate">{activeConflict.path}</span>
                {hasRemainingMarkers ? (
                  <Badge variant="outline" className="text-warning text-xs">
                    Unresolved markers remain
                  </Badge>
                ) : (
                  <Badge variant="outline" className="text-success text-xs">
                    All conflicts resolved
                  </Badge>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  disabled={saving || !activeConflict.dirty}
                  onClick={() => void saveResolved(false)}
                >
                  <Save className="h-3.5 w-3.5" />
                  Save
                </Button>
                <Button
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  disabled={saving || hasRemainingMarkers}
                  onClick={() => void saveResolved(true)}
                >
                  <Check className="h-3.5 w-3.5" />
                  Save & Stage
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  onClick={() => setActiveConflict(null)}
                  title="Close resolver"
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
            <PierreConflictView
              filePath={activeConflict.path}
              contents={activeConflict.contents}
              resetKey={activeConflict.sha256}
              onResolved={(nextContents) =>
                setActiveConflict((cur) => (cur ? { ...cur, contents: nextContents, dirty: true } : null))
              }
            />
          </div>
        ) : null}
      </div>

      <ConfirmDialog
        open={Boolean(abortDialogKind)}
        onClose={() => setAbortDialogKind(null)}
        title={`Abort ${abortDialogKind ?? "operation"}?`}
        description={`This cancels the in-progress ${abortDialogKind ?? "operation"} and restores your working tree to its previous state.`}
        confirmLabel={aborting ? "Aborting..." : `Abort ${abortDialogKind ?? ""}`}
        destructive
        onConfirm={confirmAbort}
      />

      <FileConflictDialog
        open={Boolean(saveConflict)}
        title="Conflicted file changed on disk"
        description={
          saveConflict
            ? `${saveConflict.path} changed on disk since it was opened in the conflict resolver. Reload from disk or force overwrite with your resolved version.`
            : ""
        }
        reloadLabel="Reload"
        forceLabel="Force Overwrite"
        onReload={() => {
          if (saveConflict) void openConflictFile(saveConflict.path);
        }}
        onForce={async () => {
          if (saveConflict) await saveResolved(saveConflict.andStage, true);
        }}
        onClose={() => setSaveConflict(null)}
      />
    </>
  );
}
