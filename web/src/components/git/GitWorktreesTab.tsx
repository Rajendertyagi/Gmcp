import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import {
  AlertTriangle,
  ArrowRight,
  FolderGit2,
  FolderPlus,
  GitBranch,
  Lock,
  Plus,
  RefreshCw,
  Trash2,
  Unlock,
} from "lucide-react";
import { toast } from "sonner";
import {
  fetchRepoGitBranches,
  fetchRepoGitWorktrees,
  gitWorktreeAction,
  type GitBranchInfo,
  type GitWorktreeInfo,
} from "@/lib/api/git";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

export interface GitWorktreesTabProps {
  repoId: string;
  onMutated: () => Promise<void> | void;
}

export function GitWorktreesTab({ repoId, onMutated }: GitWorktreesTabProps) {
  const [worktrees, setWorktrees] = useState<GitWorktreeInfo[]>([]);
  const [branches, setBranches] = useState<GitBranchInfo[]>([]);
  const [defaultParentDir, setDefaultParentDir] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);

  const [mode, setMode] = useState<"new" | "existing">("new");
  const [newBranch, setNewBranch] = useState("");
  const [existingBranch, setExistingBranch] = useState("");
  const [startPoint, setStartPoint] = useState("");
  const [customPath, setCustomPath] = useState("");
  const [registerRepo, setRegisterRepo] = useState(true);

  const [removeTarget, setRemoveTarget] = useState<GitWorktreeInfo | null>(null);
  const [forceRemove, setForceRemove] = useState(false);
  const [unregisterOnRemove, setUnregisterOnRemove] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [wtRes, brRes] = await Promise.all([
        fetchRepoGitWorktrees(repoId),
        fetchRepoGitBranches(repoId).catch(() => null),
      ]);
      setWorktrees(wtRes.worktrees ?? []);
      setDefaultParentDir(wtRes.defaultParentDir ?? "");
      if (brRes?.ok) {
        setBranches(brRes.branches.filter((b) => !b.remote));
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load worktrees");
    } finally {
      setLoading(false);
    }
  }, [repoId]);

  useEffect(() => {
    void load();
  }, [load]);

  const checkedOutBranches = useMemo(
    () => new Set(worktrees.map((w) => w.branch).filter(Boolean) as string[]),
    [worktrees],
  );

  const availableExistingBranches = useMemo(
    () => branches.filter((b) => !checkedOutBranches.has(b.name)),
    [branches, checkedOutBranches],
  );

  const prunableCount = useMemo(
    () => worktrees.filter((w) => w.prunable).length,
    [worktrees],
  );

  const handleCreate = async () => {
    const isNew = mode === "new";
    const branchInput = isNew ? newBranch.trim() : existingBranch.trim();
    if (!branchInput) {
      toast.error(isNew ? "Enter a new branch name" : "Select an existing branch");
      return;
    }

    setBusy("add");
    try {
      const res = await gitWorktreeAction(repoId, {
        action: "add",
        ...(isNew ? { newBranch: branchInput } : { branch: branchInput }),
        ...(isNew && startPoint.trim() ? { startPoint: startPoint.trim() } : {}),
        ...(customPath.trim() ? { path: customPath.trim() } : {}),
        registerRepo,
      });
      if (!res.ok) throw new Error(res.error || "Failed to create worktree");
      if (res.registerError) {
        toast.warning(`${res.summary}, but repo registration failed: ${res.registerError}`);
      } else {
        toast.success(
          res.registeredRepoId
            ? `${res.summary} (registered as ${res.registeredRepoId})`
            : res.summary || "Worktree created",
        );
      }
      setNewBranch("");
      setExistingBranch("");
      setStartPoint("");
      setCustomPath("");
      await Promise.all([load(), onMutated()]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to create worktree");
    } finally {
      setBusy(null);
    }
  };

  const handleToggleLock = async (wt: GitWorktreeInfo) => {
    const action = wt.locked ? "unlock" : "lock";
    setBusy(`${action}:${wt.path}`);
    try {
      const res = await gitWorktreeAction(repoId, { action, path: wt.path });
      if (!res.ok) throw new Error(res.error || `Failed to ${action} worktree`);
      toast.success(res.summary || `Worktree ${action}ed`);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Failed to ${action} worktree`);
    } finally {
      setBusy(null);
    }
  };

  const handleRegister = async (wt: GitWorktreeInfo) => {
    setBusy(`register:${wt.path}`);
    try {
      const res = await gitWorktreeAction(repoId, { action: "register", path: wt.path });
      if (!res.ok) throw new Error(res.error || "Failed to register worktree");
      toast.success(res.summary || "Registered worktree as GMcp repo");
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to register worktree");
    } finally {
      setBusy(null);
    }
  };

  const handleRemove = async () => {
    if (!removeTarget) return;
    setBusy(`remove:${removeTarget.path}`);
    try {
      const res = await gitWorktreeAction(repoId, {
        action: "remove",
        path: removeTarget.path,
        force: forceRemove,
        unregisterRepo: Boolean(removeTarget.registeredRepoId && unregisterOnRemove),
      });
      if (!res.ok) throw new Error(res.error || "Failed to remove worktree");
      toast.success(
        res.unregisteredRepoId
          ? `${res.summary} (unregistered ${res.unregisteredRepoId})`
          : res.summary || "Worktree removed",
      );
      setRemoveTarget(null);
      setForceRemove(false);
      await Promise.all([load(), onMutated()]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to remove worktree");
    } finally {
      setBusy(null);
    }
  };

  const handlePrune = async () => {
    setBusy("prune");
    try {
      const res = await gitWorktreeAction(repoId, { action: "prune" });
      if (!res.ok) throw new Error(res.error || "Failed to prune worktrees");
      toast.success(res.summary || "Pruned stale worktrees");
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to prune worktrees");
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <div className="space-y-3">
        {/* Create Worktree Form */}
        <div className="rounded-xl border border-border bg-card p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant={mode === "new" ? "default" : "outline"}
                className="h-7 px-2.5 text-xs"
                onClick={() => setMode("new")}
              >
                New branch
              </Button>
              <Button
                size="sm"
                variant={mode === "existing" ? "default" : "outline"}
                className="h-7 px-2.5 text-xs"
                onClick={() => setMode("existing")}
              >
                Existing branch
              </Button>
            </div>

            <div className="flex items-center gap-1.5">
              {prunableCount > 0 ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 text-xs"
                  disabled={Boolean(busy)}
                  onClick={() => void handlePrune()}
                >
                  Prune stale ({prunableCount})
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs text-muted-foreground"
                  disabled={Boolean(busy)}
                  onClick={() => void handlePrune()}
                  title="Clean up stale worktree metadata"
                >
                  Prune
                </Button>
              )}
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                disabled={loading}
                onClick={() => void load()}
                title="Refresh worktrees"
              >
                <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
              </Button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
            {mode === "new" ? (
              <>
                <Input
                  value={newBranch}
                  onChange={(e) => setNewBranch(e.target.value)}
                  placeholder="New branch (e.g. feat/parallel-task)"
                  className="h-8 text-xs font-mono"
                />
                <Input
                  value={startPoint}
                  onChange={(e) => setStartPoint(e.target.value)}
                  placeholder="Base ref (optional, defaults to HEAD)"
                  className="h-8 text-xs font-mono"
                />
              </>
            ) : (
              <select
                value={existingBranch}
                onChange={(e) => setExistingBranch(e.target.value)}
                className="h-8 rounded-md border border-input bg-background px-2.5 text-xs font-mono md:col-span-2"
              >
                <option value="">
                  {availableExistingBranches.length === 0
                    ? "All local branches are already checked out"
                    : "Select an unchecked-out local branch..."}
                </option>
                {availableExistingBranches.map((b) => (
                  <option key={b.name} value={b.name}>
                    {b.name}
                  </option>
                ))}
              </select>
            )}
            <Input
              value={customPath}
              onChange={(e) => setCustomPath(e.target.value)}
              placeholder={
                defaultParentDir
                  ? `Folder path (optional; sibling in ${defaultParentDir})`
                  : "Folder path (optional)"
              }
              className="h-8 text-xs font-mono"
            />
          </div>

          <div className="flex items-center justify-between gap-3 flex-wrap pt-0.5">
            <Switch
              checked={registerRepo}
              onChange={setRegisterRepo}
              label="Also register as a GMcp repo (lets agents work in parallel)"
            />
            <Button
              size="sm"
              className="h-8 px-3 text-xs"
              disabled={Boolean(busy) || (mode === "new" ? !newBranch.trim() : !existingBranch.trim())}
              onClick={() => void handleCreate()}
            >
              <Plus className="h-3.5 w-3.5" />
              {busy === "add" ? "Creating..." : "Create Worktree"}
            </Button>
          </div>
        </div>

        {/* Worktrees List */}
        {loading && worktrees.length === 0 ? (
          <div className="space-y-2">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        ) : worktrees.length === 0 ? (
          <div className="rounded-xl border border-border bg-card p-6 text-center text-xs text-muted-foreground">
            No worktrees found for this repository.
          </div>
        ) : (
          <div className="rounded-xl border border-border bg-card divide-y divide-border/60 overflow-hidden">
            {worktrees.map((wt) => {
              const rowBusy = Boolean(busy);
              return (
                <div
                  key={wt.path}
                  className="flex items-center justify-between gap-3 px-3 py-2.5 text-xs flex-wrap"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <FolderGit2 className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                      {wt.branch ? (
                        <span className="inline-flex items-center gap-1 font-mono font-medium">
                          <GitBranch className="h-3 w-3 text-muted-foreground" />
                          {wt.branch}
                        </span>
                      ) : wt.bare ? (
                        <Badge variant="outline">bare</Badge>
                      ) : (
                        <Badge variant="warning">detached</Badge>
                      )}
                      {wt.head ? (
                        <span className="font-mono text-muted-foreground">{wt.head}</span>
                      ) : null}
                      {wt.isMain ? <Badge variant="default">Main</Badge> : null}
                      {wt.isCurrent && !wt.isMain ? <Badge variant="outline">Current</Badge> : null}
                      {wt.locked ? (
                        <Badge variant="warning" title={wt.lockedReason || "Worktree is locked"}>
                          <Lock className="h-3 w-3 mr-1" />
                          Locked
                        </Badge>
                      ) : null}
                      {wt.prunable ? (
                        <Badge variant="destructive" title={wt.prunableReason || "Directory missing"}>
                          <AlertTriangle className="h-3 w-3 mr-1" />
                          Prunable
                        </Badge>
                      ) : null}
                      {wt.registeredRepoId && !wt.isCurrent ? (
                        <Badge variant="success" className="font-mono">
                          repo: {wt.registeredRepoId}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="font-mono text-muted-foreground truncate" title={wt.path}>
                      {wt.path}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {wt.registeredRepoId && !wt.isCurrent ? (
                      <Link href={`/admin/repos/${encodeURIComponent(wt.registeredRepoId)}`}>
                        <Button variant="outline" size="sm" className="h-7 px-2 text-xs">
                          Open
                          <ArrowRight className="h-3 w-3" />
                        </Button>
                      </Link>
                    ) : !wt.isMain && !wt.isCurrent && !wt.prunable ? (
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        disabled={rowBusy}
                        onClick={() => void handleRegister(wt)}
                        title="Register this worktree as a GMcp repo"
                      >
                        <FolderPlus className="h-3 w-3" />
                        Register Repo
                      </Button>
                    ) : null}

                    {!wt.isMain ? (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        disabled={rowBusy}
                        onClick={() => void handleToggleLock(wt)}
                        title={wt.locked ? "Unlock worktree" : "Lock worktree"}
                      >
                        {wt.locked ? (
                          <Unlock className="h-3.5 w-3.5" />
                        ) : (
                          <Lock className="h-3.5 w-3.5" />
                        )}
                      </Button>
                    ) : null}

                    {!wt.isMain && !wt.isCurrent ? (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-destructive"
                        disabled={rowBusy || wt.locked}
                        onClick={() => {
                          setForceRemove(false);
                          setUnregisterOnRemove(Boolean(wt.registeredRepoId));
                          setRemoveTarget(wt);
                        }}
                        title={wt.locked ? "Unlock worktree before removing" : "Remove worktree"}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <Dialog
        open={Boolean(removeTarget)}
        onClose={() => setRemoveTarget(null)}
        title={`Remove worktree ${removeTarget?.branch || removeTarget?.path || ""}?`}
        description={
          removeTarget
            ? `This removes the linked worktree directory at ${removeTarget.path}. The branch itself is kept in Git.`
            : ""
        }
        className="max-w-md"
      >
        <div className="space-y-4">
          <div className="space-y-2">
            <Switch
              checked={forceRemove}
              onChange={setForceRemove}
              label="Force remove even if there are uncommitted changes"
            />
            {removeTarget?.registeredRepoId ? (
              <Switch
                checked={unregisterOnRemove}
                onChange={setUnregisterOnRemove}
                label={`Also unregister GMcp repo "${removeTarget.registeredRepoId}"`}
              />
            ) : null}
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={Boolean(busy)}
              onClick={() => setRemoveTarget(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={Boolean(busy)}
              onClick={() => void handleRemove()}
            >
              {forceRemove ? "Force Remove Worktree" : "Remove Worktree"}
            </Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}
