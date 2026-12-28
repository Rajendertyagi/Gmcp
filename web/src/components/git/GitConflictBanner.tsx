import { useState } from "react";
import { AlertTriangle, Check, Save, X } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api/client";
import { gitAbortOperation, gitStageFiles, type GitRepoStatus } from "@/lib/api/git";
import { PierreConflictView } from "@/components/code/PierreCodeView";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";

interface RepoFilePayload {
  ok: boolean;
  path: string;
  content: string;
  sha256: string;
}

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
      const res = await api<RepoFilePayload>(
        `/api/admin/repos/${encodeURIComponent(repoId)}/file?path=${encodeURIComponent(filePath)}`,
      );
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

  const saveResolved = async (andStage: boolean) => {
    if (!activeConflict) return;
    setSaving(true);
    try {
      const saveRes = await api<{ ok: boolean; sha256?: string; error?: string }>(
        `/api/admin/repos/${encodeURIComponent(repoId)}/file`,
        {
          method: "POST",
          body: JSON.stringify({
            path: activeConflict.path,
            content: activeConflict.contents,
            expectedSha256: activeConflict.sha256,
          }),
        },
      );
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
    ? /^(<<<<<<<|=======|>>>>>>>)/m.test(activeConflict.contents)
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
    </>
  );
}
