import { useCallback, useEffect, useState } from "react";
import { Archive, Play, RefreshCw, Trash2, Upload } from "lucide-react";
import { toast } from "sonner";
import { fetchRepoGitStashes, gitStashAction, type GitStashEntry } from "@/lib/api/git";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

export interface GitStashTabProps {
  repoId: string;
  onMutated: () => Promise<void> | void;
}

export function GitStashTab({ repoId, onMutated }: GitStashTabProps) {
  const [stashes, setStashes] = useState<GitStashEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [includeUntracked, setIncludeUntracked] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<GitStashEntry | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchRepoGitStashes(repoId);
      setStashes(res.stashes ?? []);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load stashes");
    } finally {
      setLoading(false);
    }
  }, [repoId]);

  useEffect(() => {
    void load();
  }, [load]);

  const createStash = async () => {
    setBusy("push");
    try {
      const res = await gitStashAction(repoId, {
        action: "push",
        message: message.trim() || undefined,
        includeUntracked,
      });
      if (!res.ok) throw new Error(res.error || "Failed to create stash");
      toast.success(res.summary || "Changes stashed");
      setMessage("");
      await Promise.all([load(), onMutated()]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to create stash");
    } finally {
      setBusy(null);
    }
  };

  const runEntryAction = async (action: "apply" | "pop" | "drop", entry: GitStashEntry) => {
    setBusy(`${action}:${entry.ref}`);
    try {
      const res = await gitStashAction(repoId, { action, ref: entry.ref });
      if (!res.ok) throw new Error(res.error || `Stash ${action} failed`);
      toast.success(res.summary || `Stash ${action} complete`);
      if (action === "drop") setDropTarget(null);
      await Promise.all([load(), onMutated()]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Stash ${action} failed`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <div className="space-y-3">
        <div className="rounded-xl border border-border bg-card p-3 space-y-2.5">
          <div className="flex items-center gap-2 flex-wrap">
            <Input
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder="Optional stash message..."
              className="h-8 text-xs flex-1 min-w-44"
            />
            <Switch checked={includeUntracked} onChange={setIncludeUntracked} label="Include untracked" />
            <Button
              size="sm"
              className="h-8 px-3 text-xs"
              disabled={Boolean(busy)}
              onClick={() => void createStash()}
            >
              <Archive className="h-3.5 w-3.5" />
              {busy === "push" ? "Stashing..." : "Stash changes"}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8"
              disabled={loading}
              onClick={() => void load()}
              title="Refresh stashes"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
            </Button>
          </div>
        </div>

        {loading && stashes.length === 0 ? (
          <div className="space-y-2">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        ) : stashes.length === 0 ? (
          <div className="rounded-xl border border-border bg-card p-6 text-center text-xs text-muted-foreground">
            No stashes saved in this repository.
          </div>
        ) : (
          <div className="rounded-xl border border-border bg-card divide-y divide-border/60 overflow-hidden">
            {stashes.map((s) => (
              <div key={s.ref} className="flex items-center justify-between gap-2 px-3 py-2.5 text-xs flex-wrap">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-2">
                    <Badge variant="outline" className="font-mono shrink-0">
                      {s.ref}
                    </Badge>
                    <span className="font-medium truncate">{s.message || "(no message)"}</span>
                  </div>
                  {s.date ? <div className="text-muted-foreground font-mono">{s.date}</div> : null}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    disabled={Boolean(busy)}
                    onClick={() => void runEntryAction("apply", s)}
                  >
                    <Play className="h-3 w-3" />
                    Apply
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    disabled={Boolean(busy)}
                    onClick={() => void runEntryAction("pop", s)}
                  >
                    <Upload className="h-3 w-3" />
                    Pop
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 text-destructive"
                    disabled={Boolean(busy)}
                    onClick={() => setDropTarget(s)}
                    title="Drop stash"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(dropTarget)}
        onClose={() => setDropTarget(null)}
        title={`Drop stash ${dropTarget?.ref ?? ""}?`}
        description={`This permanently removes ${dropTarget?.ref ?? ""} (${dropTarget?.message ?? "no message"}).`}
        confirmLabel="Drop stash"
        destructive
        onConfirm={() => (dropTarget ? runEntryAction("drop", dropTarget) : undefined)}
      />
    </>
  );
}
