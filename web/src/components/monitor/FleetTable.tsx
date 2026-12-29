import { useCallback, useEffect, useState } from "react";
import { Link } from "wouter";
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  CloudDownload,
  Download,
  GitBranch,
  Loader2,
  RefreshCw,
  Terminal,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import {
  fetchMonitorFleet,
  fetchRepoGitBranches,
  gitCheckoutBranch,
  gitFetchRemote,
  gitPullRemote,
  gitPushRemote,
  triggerMonitorFetchAll,
  type FleetRepoSnapshot,
  type FleetSummary,
  type GitBranchInfo,
} from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn, fmtTime } from "@/lib/utils";

function BranchSwitcherCell({
  repo,
  onSwitched,
}: {
  repo: FleetRepoSnapshot;
  onSwitched: () => void;
}) {
  const [branches, setBranches] = useState<GitBranchInfo[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [switching, setSwitching] = useState(false);

  const isStuck =
    repo.git.stuck.inMerge || repo.git.stuck.inRebase || repo.git.stuck.inCherryPick;
  const canSwitch = repo.enabled && repo.available && repo.git.isGit && !isStuck;

  const handleOpenChange = (open: boolean) => {
    if (!open || !canSwitch) return;
    setLoading(true);
    void fetchRepoGitBranches(repo.id)
      .then((res) => {
        if (res.ok) {
          setBranches(res.branches.filter((b) => !b.remote));
        }
      })
      .catch(() => {
        toast.error(`Failed to load branches for ${repo.name}`);
      })
      .finally(() => setLoading(false));
  };

  const handleCheckout = async (branchName: string) => {
    if (branchName === repo.git.branch) return;
    setSwitching(true);
    try {
      const res = await gitCheckoutBranch(repo.id, branchName);
      if (res.ok) {
        toast.success(`${repo.name}: switched to ${branchName}`);
        onSwitched();
      } else {
        toast.error(res.error || `Failed to switch branch on ${repo.name}`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Branch switch failed");
    } finally {
      setSwitching(false);
    }
  };

  if (!repo.git.isGit) {
    return <span className="text-xs text-muted-foreground">Not a Git repo</span>;
  }

  const label = repo.git.branch || (repo.git.stuck.detachedHead ? "(detached)" : "-");

  if (!canSwitch) {
    return (
      <span className="inline-flex items-center gap-1 text-xs font-mono text-muted-foreground">
        <GitBranch className="h-3 w-3 shrink-0" />
        <span className="truncate max-w-36">{label}</span>
      </span>
    );
  }

  return (
    <DropdownMenu onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2 font-mono text-xs gap-1 max-w-44"
          disabled={switching}
        >
          {switching ? (
            <Loader2 className="h-3 w-3 animate-spin shrink-0" />
          ) : (
            <GitBranch className="h-3 w-3 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate">{label}</span>
          <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-64 overflow-y-auto">
        {loading ? (
          <DropdownMenuItem disabled>Loading branches...</DropdownMenuItem>
        ) : !branches || branches.length === 0 ? (
          <DropdownMenuItem disabled>No local branches</DropdownMenuItem>
        ) : (
          branches.map((b) => (
            <DropdownMenuItem
              key={b.name}
              disabled={b.current}
              onSelect={() => void handleCheckout(b.name)}
              className="font-mono justify-between"
            >
              <span className="truncate">{b.name}</span>
              {b.current ? (
                <Badge variant="outline" className="ml-2">
                  current
                </Badge>
              ) : b.isProtected ? (
                <Badge variant="warning" className="ml-2">
                  protected
                </Badge>
              ) : null}
            </DropdownMenuItem>
          ))
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function FleetTable({
  refreshSignal,
}: {
  refreshSignal?: number;
}) {
  const [items, setItems] = useState<FleetRepoSnapshot[]>([]);
  const [summary, setSummary] = useState<FleetSummary | null>(null);
  const [probedAt, setProbedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [fetchingAll, setFetchingAll] = useState(false);
  const [busyAction, setBusyAction] = useState<Record<string, "fetch" | "pull" | "push">>({});

  const loadFleet = useCallback(async (forceRefresh = false) => {
    if (forceRefresh) setRefreshing(true);
    try {
      const res = await fetchMonitorFleet(forceRefresh);
      if (res.ok) {
        setItems(res.items);
        setSummary(res.summary);
        setProbedAt(res.probedAt);
      }
    } catch {
      // keep previous snapshot on transient failure
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadFleet(false);
  }, [loadFleet, refreshSignal]);

  const handleFetchAll = async () => {
    setFetchingAll(true);
    try {
      const res = await triggerMonitorFetchAll();
      if (res.failed === 0) {
        toast.success(`Fetched all ${res.succeeded} repositories`);
      } else {
        toast.warning(`Fetch all complete: ${res.succeeded} ok, ${res.failed} failed`);
      }
      await loadFleet(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Fetch all failed");
    } finally {
      setFetchingAll(false);
    }
  };

  const handleQuickGit = async (
    repo: FleetRepoSnapshot,
    action: "fetch" | "pull" | "push",
  ) => {
    setBusyAction((prev) => ({ ...prev, [repo.id]: action }));
    try {
      const res =
        action === "fetch"
          ? await gitFetchRemote(repo.id)
          : action === "pull"
            ? await gitPullRemote(repo.id)
            : await gitPushRemote(repo.id);
      if (res.ok) {
        toast.success(`${repo.name}: ${res.summary || `${action} complete`}`);
        await loadFleet(true);
      } else {
        toast.error(res.error || `${repo.name}: ${action} failed`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `${action} failed`);
    } finally {
      setBusyAction((prev) => {
        const next = { ...prev };
        delete next[repo.id];
        return next;
      });
    }
  };

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-4 flex-wrap">
        <div>
          <CardTitle>Repository Fleet</CardTitle>
          <CardDescription>
            {summary
              ? `${summary.enabledRepos}/${summary.totalRepos} enabled · ${summary.dirtyRepos} dirty`
              : "Live local Git status, agent activity, and quick sync controls"}
            {probedAt ? ` · Updated ${fmtTime(probedAt)}` : ""}
          </CardDescription>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <Button
            variant="outline"
            size="sm"
            disabled={refreshing}
            onClick={() => void loadFleet(true)}
          >
            <RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} />
            Refresh
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={fetchingAll || items.length === 0}
            onClick={() => void handleFetchAll()}
          >
            {fetchingAll ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <CloudDownload className="h-3.5 w-3.5" />
            )}
            Fetch All
          </Button>
          <Link href="/admin/repos">
            <Button variant="ghost" size="sm">
              Manage <ArrowRight className="h-3.5 w-3.5" />
            </Button>
          </Link>
        </div>
      </CardHeader>

      <CardContent className="p-0">
        {loading ? (
          <div className="p-4 space-y-2">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : items.length === 0 ? (
          <div className="m-4 rounded-md border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
            No repositories configured yet.{" "}
            <Link href="/admin/repos" className="text-foreground underline">
              Add your first repo
            </Link>
            .
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Repository</TableHead>
                <TableHead>Agent</TableHead>
                <TableHead>Branch</TableHead>
                <TableHead>Working Tree</TableHead>
                <TableHead>Sync</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((repo) => {
                const action = busyAction[repo.id];
                const canSync = repo.enabled && repo.available && repo.git.isGit;
                return (
                  <TableRow key={repo.id}>
                    {/* Repository */}
                    <TableCell>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <Link
                            href={`/admin/repos/${encodeURIComponent(repo.id)}`}
                            className="font-medium hover:underline truncate max-w-44"
                          >
                            {repo.name}
                          </Link>
                          <Badge variant="outline">{repo.profile}</Badge>
                          {!repo.enabled ? (
                            <Badge variant="outline">disabled</Badge>
                          ) : !repo.available ? (
                            <Badge variant="destructive">degraded</Badge>
                          ) : null}
                          {repo.pausedWrites ? <Badge variant="warning">paused</Badge> : null}
                        </div>
                        <div className="text-xs font-mono text-muted-foreground truncate max-w-60">
                          {repo.path}
                        </div>
                      </div>
                    </TableCell>

                    {/* Agent Status */}
                    <TableCell>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {repo.agentStatus === "waiting_approval" ? (
                          <Badge variant="warning">
                            Waiting ({repo.pendingApprovals})
                          </Badge>
                        ) : repo.agentStatus === "running" ? (
                          <Badge variant="default" title={repo.activeTool ?? undefined}>
                            Running{repo.activeTool ? ` · ${repo.activeTool}` : ""}
                          </Badge>
                        ) : (
                          <Badge variant="outline">Idle</Badge>
                        )}
                        {repo.runningProcesses > 0 ? (
                          <Badge variant="success" className="tabular-nums">
                            <Terminal className="h-3 w-3 mr-1" />
                            {repo.runningProcesses}
                          </Badge>
                        ) : null}
                      </div>
                    </TableCell>

                    {/* Branch + Quick Switcher */}
                    <TableCell>
                      <BranchSwitcherCell
                        repo={repo}
                        onSwitched={() => void loadFleet(true)}
                      />
                    </TableCell>

                    {/* Working Tree */}
                    <TableCell>
                      <div className="flex items-center gap-1.5 flex-wrap text-xs">
                        {!repo.git.isGit ? (
                          <span className="text-muted-foreground">-</span>
                        ) : repo.git.conflictedCount > 0 ? (
                          <Badge variant="destructive" className="tabular-nums">
                            <AlertTriangle className="h-3 w-3 mr-1" />
                            {repo.git.conflictedCount} conflicts
                          </Badge>
                        ) : repo.git.isClean ? (
                          <Badge variant="success">Clean</Badge>
                        ) : (
                          <>
                            <Badge variant="warning" className="tabular-nums">
                              {repo.git.dirtyCount} {repo.git.dirtyCount === 1 ? "file" : "files"}
                            </Badge>
                            {repo.git.insertions > 0 || repo.git.deletions > 0 ? (
                              <span className="font-mono tabular-nums">
                                <span className="text-success">+{repo.git.insertions}</span>{" "}
                                <span className="text-destructive">-{repo.git.deletions}</span>
                              </span>
                            ) : null}
                          </>
                        )}
                        {repo.stale ? (
                          <Badge
                            variant="outline"
                            title={repo.probeError || "Probe timed out; showing cached status"}
                          >
                            stale
                          </Badge>
                        ) : null}
                      </div>
                    </TableCell>

                    {/* Sync Ahead/Behind */}
                    <TableCell>
                      {!repo.git.isGit || !repo.git.tracking ? (
                        <span className="text-xs text-muted-foreground">-</span>
                      ) : repo.git.ahead === 0 && repo.git.behind === 0 ? (
                        <span className="text-xs text-muted-foreground">Synced</span>
                      ) : (
                        <div className="flex items-center gap-2 text-xs font-mono tabular-nums">
                          {repo.git.ahead > 0 ? (
                            <span className="inline-flex items-center gap-0.5 text-success">
                              <ArrowUp className="h-3 w-3" />
                              {repo.git.ahead}
                            </span>
                          ) : null}
                          {repo.git.behind > 0 ? (
                            <span className="inline-flex items-center gap-0.5 text-warning">
                              <ArrowDown className="h-3 w-3" />
                              {repo.git.behind}
                            </span>
                          ) : null}
                        </div>
                      )}
                    </TableCell>

                    {/* Quick Actions */}
                    <TableCell className="text-right">
                      <div className="inline-flex items-center justify-end gap-1">
                        {canSync ? (
                          <>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7"
                              title="Fetch remote"
                              disabled={Boolean(action)}
                              onClick={() => void handleQuickGit(repo, "fetch")}
                            >
                              {action === "fetch" ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <CloudDownload className="h-3.5 w-3.5" />
                              )}
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7"
                              title="Pull (fast-forward)"
                              disabled={Boolean(action) || !repo.git.tracking}
                              onClick={() => void handleQuickGit(repo, "pull")}
                            >
                              {action === "pull" ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Download className="h-3.5 w-3.5" />
                              )}
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7"
                              title="Push"
                              disabled={Boolean(action) || repo.pausedWrites}
                              onClick={() => void handleQuickGit(repo, "push")}
                            >
                              {action === "push" ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Upload className="h-3.5 w-3.5" />
                              )}
                            </Button>
                          </>
                        ) : null}
                        <Link href={`/admin/repos/${encodeURIComponent(repo.id)}`}>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            title="Open workspace"
                          >
                            <ArrowRight className="h-3.5 w-3.5" />
                          </Button>
                        </Link>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
