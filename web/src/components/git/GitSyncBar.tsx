import { useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Download,
  GitBranch,
  RefreshCw,
  ShieldAlert,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import {
  gitFetchRemote,
  gitPullRemote,
  gitPushRemote,
  type GitPolicyConfig,
  type GitRepoStatus,
} from "@/lib/api/git";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

function isBranchProtected(branch: string | null, patterns: string[]): boolean {
  if (!branch) return false;
  for (const pat of patterns) {
    if (pat.endsWith("/*")) {
      if (branch.startsWith(pat.slice(0, -1))) return true;
    } else if (branch === pat) {
      return true;
    }
  }
  return false;
}

export interface GitSyncBarProps {
  repoId: string;
  status: GitRepoStatus;
  effectivePolicy: GitPolicyConfig | null;
  loading: boolean;
  onRefresh: () => Promise<void> | void;
}

export function GitSyncBar({
  repoId,
  status,
  effectivePolicy,
  loading,
  onRefresh,
}: GitSyncBarProps) {
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmPushOpen, setConfirmPushOpen] = useState(false);

  const isProtected = isBranchProtected(status.branch, effectivePolicy?.protectedBranches ?? ["main", "master"]);
  const hasUpstream = Boolean(status.tracking);

  const runFetch = async () => {
    setBusy("fetch");
    try {
      const res = await gitFetchRemote(repoId, undefined, true);
      if (!res.ok) throw new Error(res.error || "Fetch failed");
      toast.success(res.summary || "Fetched from remote");
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Fetch failed");
    } finally {
      setBusy(null);
    }
  };

  const runPull = async (mode: "ff-only" | "merge" | "rebase") => {
    setBusy("pull");
    try {
      const res = await gitPullRemote(repoId, { mode });
      if (!res.ok) throw new Error(res.error || "Pull failed");
      toast.success(res.summary || `Pulled (${mode})`);
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Pull failed");
      await onRefresh();
    } finally {
      setBusy(null);
    }
  };

  const executePush = async () => {
    setConfirmPushOpen(false);
    setBusy("push");
    try {
      const res = await gitPushRemote(repoId, {
        branch: status.branch ?? undefined,
        setUpstream: !hasUpstream,
      });
      if (!res.ok) throw new Error(res.error || "Push failed");
      toast.success(res.summary || "Pushed to remote");
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Push failed");
    } finally {
      setBusy(null);
    }
  };

  const handlePushClick = () => {
    if (isProtected) {
      setConfirmPushOpen(true);
      return;
    }
    void executePush();
  };

  return (
    <>
      <div className="flex items-center justify-between gap-2 flex-wrap rounded-xl border border-border bg-card px-3 py-2">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <Badge variant="outline" className="font-mono gap-1.5">
            <GitBranch className="h-3 w-3" />
            {status.branch ?? (status.oid ? `detached @ ${status.oid.slice(0, 7)}` : "unborn HEAD")}
          </Badge>
          {isProtected ? (
            <Badge variant="secondary" className="gap-1 text-xs">
              <ShieldAlert className="h-3 w-3 text-warning" />
              protected
            </Badge>
          ) : null}
          {status.tracking ? (
            <span className="text-xs font-mono text-muted-foreground truncate">
              → {status.tracking}
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">no upstream</span>
          )}
          {status.ahead > 0 ? (
            <Badge variant="outline" className="font-mono tabular-nums text-success gap-0.5">
              <ArrowUp className="h-3 w-3" />
              {status.ahead}
            </Badge>
          ) : null}
          {status.behind > 0 ? (
            <Badge variant="outline" className="font-mono tabular-nums text-warning gap-0.5">
              <ArrowDown className="h-3 w-3" />
              {status.behind}
            </Badge>
          ) : null}
        </div>

        <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-xs"
            disabled={Boolean(busy)}
            onClick={() => void runFetch()}
          >
            <Download className="h-3.5 w-3.5" />
            {busy === "fetch" ? "Fetching..." : "Fetch"}
          </Button>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-xs"
                disabled={Boolean(busy) || status.stuck.detachedHead}
              >
                <ArrowDown className="h-3.5 w-3.5" />
                {busy === "pull" ? "Pulling..." : "Pull"}
                <ChevronDown className="h-3 w-3 opacity-70" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => void runPull("ff-only")}>
                Pull (fast-forward only — safe default)
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void runPull("merge")}>
                Pull (merge)
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void runPull("rebase")}>
                Pull (rebase)
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <Button
            variant={status.ahead > 0 ? "default" : "outline"}
            size="sm"
            className="h-7 px-2.5 text-xs"
            disabled={Boolean(busy) || !status.branch}
            onClick={handlePushClick}
          >
            <Upload className="h-3.5 w-3.5" />
            {busy === "push" ? "Pushing..." : hasUpstream ? "Push" : "Publish"}
          </Button>

          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            disabled={loading || Boolean(busy)}
            onClick={() => void onRefresh()}
            title="Refresh Git status"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </Button>
        </div>
      </div>

      <ConfirmDialog
        open={confirmPushOpen}
        onClose={() => setConfirmPushOpen(false)}
        title="Push to protected branch?"
        description={`${status.branch ?? "This branch"} is marked as a protected branch. Push ${status.ahead > 0 ? `${status.ahead} commit(s)` : "local changes"} to remote?`}
        confirmLabel={`Push to ${status.branch ?? "remote"}`}
        onConfirm={executePush}
      />
    </>
  );
}
