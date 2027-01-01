import { Link } from "wouter";
import { ArrowLeft, FlaskConical, GitBranch, PauseCircle, PlayCircle, Plug, Wrench } from "lucide-react";
import type { RepoRuntime, RepoToolsResponse } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface WorkspaceHeaderProps {
  repo: RepoRuntime;
  gitBranch: string | null;
  catalog: RepoToolsResponse | null;
  connected: boolean;
  onOpenCatalog: () => void;
  onTogglePause: () => void;
  onTestRepo: () => void;
  onOpenConnect: () => void;
}

export function WorkspaceHeader({
  repo,
  gitBranch,
  catalog,
  connected,
  onOpenCatalog,
  onTogglePause,
  onTestRepo,
  onOpenConnect,
}: WorkspaceHeaderProps) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-border bg-card/40 px-4 py-2.5 shrink-0 min-w-0 flex-wrap">
      <div className="flex items-center gap-2.5 min-w-0 flex-1">
        <Link href="/admin/repos" className="shrink-0">
          <Button variant="ghost" size="icon">
            <ArrowLeft className="h-4 w-4" />
          </Button>
        </Link>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 min-w-0 flex-wrap">
            <h1 className="text-sm font-semibold truncate max-w-full min-w-0">{repo.name}</h1>
            <Badge variant={!repo.enabled ? "outline" : repo.available ? "success" : "destructive"}>
              {!repo.enabled ? "disabled" : repo.available ? "online" : "degraded"}
            </Badge>
            {gitBranch ? (
              <Badge variant="outline" className="gap-1 font-mono max-w-48 truncate">
                <GitBranch className="h-3 w-3 shrink-0" />
                <span className="truncate">{gitBranch}</span>
              </Badge>
            ) : null}
            {repo.pausedWrites ? <Badge variant="warning">Writes paused</Badge> : null}
            {catalog ? (
              <button
                type="button"
                onClick={onOpenCatalog}
                className="cursor-pointer"
                title="View all MCP tools for this repository"
              >
                <Badge variant="outline" className="gap-1 hover:bg-accent tabular-nums">
                  <Wrench className="h-3 w-3" />
                  {catalog.activeCount}/{catalog.totalCount} tools
                </Badge>
              </button>
            ) : null}
            <span
              className={cn("h-1.5 w-1.5 rounded-full shrink-0", connected ? "bg-success" : "bg-muted-foreground")}
              title={connected ? "Live SSE connected" : "Reconnecting..."}
            />
          </div>
          <div className="text-xs font-mono text-muted-foreground truncate">{repo.path}</div>
        </div>
      </div>

      <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
        <Button variant="outline" size="sm" onClick={onTogglePause}>
          {repo.pausedWrites ? <PlayCircle className="h-3.5 w-3.5" /> : <PauseCircle className="h-3.5 w-3.5" />}
          {repo.pausedWrites ? "Resume writes" : "Pause writes"}
        </Button>
        <Button variant="outline" size="sm" onClick={onTestRepo}>
          <FlaskConical className="h-3.5 w-3.5" />
          Test
        </Button>
        <Button size="sm" onClick={onOpenConnect}>
          <Plug className="h-3.5 w-3.5" />
          Connect client
        </Button>
      </div>
    </div>
  );
}
