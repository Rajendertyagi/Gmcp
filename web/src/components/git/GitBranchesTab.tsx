import { useCallback, useEffect, useState } from "react";
import {
  Check,
  GitBranch,
  GitMerge,
  Pencil,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import {
  fetchRepoGitBranches,
  gitCheckoutBranch,
  gitCreateBranch,
  gitDeleteBranch,
  gitMergeBranch,
  gitRenameBranch,
  type GitBranchInfo,
} from "@/lib/api/git";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

export interface GitBranchesTabProps {
  repoId: string;
  currentBranch: string | null;
  onMutated: () => Promise<void> | void;
}

export function GitBranchesTab({ repoId, currentBranch, onMutated }: GitBranchesTabProps) {
  const [branches, setBranches] = useState<GitBranchInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  // Create branch dialog
  const [createOpen, setCreateOpen] = useState(false);
  const [newBranchName, setNewBranchName] = useState("");
  const [startPoint, setStartPoint] = useState("");
  const [checkoutNew, setCheckoutNew] = useState(true);

  // Rename dialog
  const [renameTarget, setRenameTarget] = useState<GitBranchInfo | null>(null);
  const [renameValue, setRenameValue] = useState("");

  // Merge dialog
  const [mergeTarget, setMergeTarget] = useState<GitBranchInfo | null>(null);
  const [mergeNoFf, setMergeNoFf] = useState(false);
  const [mergeSquash, setMergeSquash] = useState(false);

  // Delete dialog
  const [deleteTarget, setDeleteTarget] = useState<GitBranchInfo | null>(null);
  const [forceDelete, setForceDelete] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchRepoGitBranches(repoId);
      setBranches(res.branches ?? []);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load branches");
    } finally {
      setLoading(false);
    }
  }, [repoId]);

  useEffect(() => {
    void load();
  }, [load]);

  const query = filter.trim().toLowerCase();
  const filtered = query ? branches.filter((b) => b.name.toLowerCase().includes(query)) : branches;
  const localBranches = filtered.filter((b) => !b.remote);
  const remoteBranches = filtered.filter((b) => b.remote);

  const handleCheckout = async (name: string) => {
    setBusy(`checkout:${name}`);
    try {
      const res = await gitCheckoutBranch(repoId, name);
      if (!res.ok) throw new Error(res.error || "Checkout failed");
      toast.success(res.summary || `Switched to ${name}`);
      await Promise.all([load(), onMutated()]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Checkout failed");
    } finally {
      setBusy(null);
    }
  };

  const handleCreate = async () => {
    const name = newBranchName.trim();
    if (!name) return;
    setBusy("create");
    try {
      const res = await gitCreateBranch(repoId, name, startPoint.trim() || undefined, checkoutNew);
      if (!res.ok) throw new Error(res.error || "Create branch failed");
      toast.success(res.summary || `Created branch ${name}`);
      setCreateOpen(false);
      setNewBranchName("");
      setStartPoint("");
      await Promise.all([load(), onMutated()]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Create branch failed");
    } finally {
      setBusy(null);
    }
  };

  const handleRename = async () => {
    if (!renameTarget) return;
    const next = renameValue.trim();
    if (!next || next === renameTarget.name) return;
    setBusy("rename");
    try {
      const res = await gitRenameBranch(repoId, renameTarget.name, next);
      if (!res.ok) throw new Error(res.error || "Rename failed");
      toast.success(res.summary || `Renamed to ${next}`);
      setRenameTarget(null);
      await Promise.all([load(), onMutated()]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Rename failed");
    } finally {
      setBusy(null);
    }
  };

  const handleMerge = async () => {
    if (!mergeTarget) return;
    setBusy("merge");
    try {
      const res = await gitMergeBranch(repoId, mergeTarget.name, {
        noFf: mergeNoFf,
        squash: mergeSquash,
      });
      if (!res.ok) {
        if (res.conflicts && res.conflicts.length > 0) {
          toast.warning(`Merge paused with ${res.conflicts.length} conflict(s) — resolve in Changes tab`);
        } else {
          throw new Error(res.error || "Merge failed");
        }
      } else {
        toast.success(res.summary || `Merged ${mergeTarget.name}`);
      }
      setMergeTarget(null);
      await Promise.all([load(), onMutated()]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Merge failed");
    } finally {
      setBusy(null);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setBusy("delete");
    try {
      const res = await gitDeleteBranch(repoId, deleteTarget.name, forceDelete);
      if (!res.ok) throw new Error(res.error || "Delete branch failed");
      toast.success(res.summary || `Deleted ${deleteTarget.name}`);
      setDeleteTarget(null);
      setForceDelete(false);
      await Promise.all([load(), onMutated()]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Delete branch failed");
    } finally {
      setBusy(null);
    }
  };

  const renderList = (title: string, items: GitBranchInfo[], isRemote: boolean) => (
    <div className="rounded-xl border border-border bg-card overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-secondary/30 px-3 py-2 text-xs font-medium">
        <span>{title}</span>
        <Badge variant="outline" className="tabular-nums">
          {items.length}
        </Badge>
      </div>
      {items.length === 0 ? (
        <div className="px-3 py-4 text-center text-xs text-muted-foreground">No matching branches.</div>
      ) : (
        <div className="divide-y divide-border/60">
          {items.map((b) => (
            <div key={b.name} className="flex items-center justify-between gap-2 px-3 py-2 text-xs flex-wrap">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <GitBranch className={cn("h-3.5 w-3.5 shrink-0", b.current ? "text-success" : "text-muted-foreground")} />
                <span className={cn("font-mono truncate", b.current && "font-semibold text-foreground")}>
                  {b.name}
                </span>
                {b.current ? (
                  <Badge variant="secondary" className="text-xs gap-1">
                    <Check className="h-3 w-3 text-success" />
                    current
                  </Badge>
                ) : null}
                {b.isProtected ? (
                  <Badge variant="outline" className="text-xs gap-1">
                    <ShieldAlert className="h-3 w-3 text-warning" />
                    protected
                  </Badge>
                ) : null}
                {b.commit ? (
                  <code className="font-mono text-muted-foreground hidden sm:inline shrink-0">
                    {b.commit.slice(0, 7)}
                  </code>
                ) : null}
                {b.label ? (
                  <span className="text-muted-foreground truncate hidden md:inline">{b.label}</span>
                ) : null}
              </div>

              <div className="flex items-center gap-1 shrink-0">
                {!b.current ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    disabled={Boolean(busy)}
                    onClick={() => void handleCheckout(b.name)}
                  >
                    Switch
                  </Button>
                ) : null}
                {!b.current && currentBranch ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    disabled={Boolean(busy)}
                    onClick={() => {
                      setMergeNoFf(false);
                      setMergeSquash(false);
                      setMergeTarget(b);
                    }}
                    title={`Merge ${b.name} into ${currentBranch}`}
                  >
                    <GitMerge className="h-3.5 w-3.5" />
                    Merge
                  </Button>
                ) : null}
                {!isRemote ? (
                  <>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      disabled={Boolean(busy)}
                      onClick={() => {
                        setRenameTarget(b);
                        setRenameValue(b.name);
                      }}
                      title="Rename branch"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    {!b.current ? (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-destructive"
                        disabled={Boolean(busy)}
                        onClick={() => {
                          setForceDelete(false);
                          setDeleteTarget(b);
                        }}
                        title="Delete branch"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    ) : null}
                  </>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  return (
    <>
      <div className="space-y-3">
        <div className="flex items-center gap-2 flex-wrap">
          <Input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter branches..."
            className="h-8 text-xs flex-1 min-w-44"
          />
          <Button size="sm" className="h-8 px-3 text-xs" onClick={() => setCreateOpen(true)}>
            <Plus className="h-3.5 w-3.5" />
            New branch
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            disabled={loading}
            onClick={() => void load()}
            title="Refresh branches"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </Button>
        </div>

        {loading && branches.length === 0 ? (
          <div className="space-y-2">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        ) : (
          <div className="space-y-3">
            {renderList("Local Branches", localBranches, false)}
            {remoteBranches.length > 0 ? renderList("Remote Branches", remoteBranches, true) : null}
          </div>
        )}
      </div>

      {/* Create branch dialog */}
      <Dialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Create branch"
        description={`Create a new local branch from ${currentBranch ?? "HEAD"} or a custom start point.`}
        className="max-w-md"
      >
        <div className="space-y-3">
          <div className="space-y-1">
            <label className="text-xs font-medium">Branch name</label>
            <Input
              value={newBranchName}
              onChange={(e) => setNewBranchName(e.target.value)}
              placeholder="feat/my-feature"
              className="font-mono text-xs"
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium">Start point (optional)</label>
            <Input
              value={startPoint}
              onChange={(e) => setStartPoint(e.target.value)}
              placeholder={currentBranch ?? "HEAD"}
              className="font-mono text-xs"
            />
          </div>
          <Switch checked={checkoutNew} onChange={setCheckoutNew} label="Switch to new branch immediately" />
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="outline" size="sm" onClick={() => setCreateOpen(false)} disabled={busy === "create"}>
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={() => void handleCreate()}
              disabled={!newBranchName.trim() || busy === "create"}
            >
              {busy === "create" ? "Creating..." : "Create branch"}
            </Button>
          </div>
        </div>
      </Dialog>

      {/* Rename branch dialog */}
      <Dialog
        open={Boolean(renameTarget)}
        onClose={() => setRenameTarget(null)}
        title="Rename branch"
        description={`Rename local branch ${renameTarget?.name ?? ""}.`}
        className="max-w-md"
      >
        <div className="space-y-3">
          <Input
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            className="font-mono text-xs"
          />
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="outline" size="sm" onClick={() => setRenameTarget(null)} disabled={busy === "rename"}>
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={() => void handleRename()}
              disabled={!renameValue.trim() || renameValue.trim() === renameTarget?.name || busy === "rename"}
            >
              {busy === "rename" ? "Renaming..." : "Rename"}
            </Button>
          </div>
        </div>
      </Dialog>

      {/* Merge branch dialog */}
      <Dialog
        open={Boolean(mergeTarget)}
        onClose={() => setMergeTarget(null)}
        title="Merge branch"
        description={`Merge ${mergeTarget?.name ?? ""} into ${currentBranch ?? "current branch"}.`}
        className="max-w-md"
      >
        <div className="space-y-3">
          <div className="space-y-2">
            <Switch
              checked={mergeNoFf}
              onChange={(v) => {
                setMergeNoFf(v);
                if (v) setMergeSquash(false);
              }}
              label="Create merge commit (--no-ff)"
            />
            <Switch
              checked={mergeSquash}
              onChange={(v) => {
                setMergeSquash(v);
                if (v) setMergeNoFf(false);
              }}
              label="Squash commits (--squash)"
            />
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="outline" size="sm" onClick={() => setMergeTarget(null)} disabled={busy === "merge"}>
              Cancel
            </Button>
            <Button size="sm" onClick={() => void handleMerge()} disabled={busy === "merge"}>
              {busy === "merge" ? "Merging..." : "Merge"}
            </Button>
          </div>
        </div>
      </Dialog>

      {/* Delete branch dialog */}
      <Dialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        title={`Delete branch ${deleteTarget?.name ?? ""}?`}
        description={
          deleteTarget?.isProtected
            ? "Warning: This branch matches your protected branch rules."
            : "This deletes the local branch reference. Unmerged commits may require force delete."
        }
        className="max-w-md"
      >
        <div className="space-y-3">
          <Switch checked={forceDelete} onChange={setForceDelete} label="Force delete (-D) even if unmerged" />
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="outline" size="sm" onClick={() => setDeleteTarget(null)} disabled={busy === "delete"}>
              Cancel
            </Button>
            <Button variant="destructive" size="sm" onClick={() => void handleDelete()} disabled={busy === "delete"}>
              {busy === "delete" ? "Deleting..." : "Delete branch"}
            </Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}
