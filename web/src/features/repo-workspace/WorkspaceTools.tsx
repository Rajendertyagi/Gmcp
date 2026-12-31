import { ChevronDown, ChevronRight, FileText, Pencil, RefreshCw, Terminal, Wrench } from "lucide-react";
import { ToolCallsList, toolIcon } from "@/components/event-feeds";
import { extractSchemaParams, ToolParamsList } from "@/components/tool-schema";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { RepoToolsResponse, ToolEvent } from "@/lib/api";
import { cn } from "@/lib/utils";

export interface WorkspaceToolsProps {
  toolsView: "calls" | "catalog";
  onToolsViewChange: (view: "calls" | "catalog") => void;
  tools: ToolEvent[];
  catalog: RepoToolsResponse | null;
  expandedCatalog: Record<string, boolean>;
  onToggleCatalogItem: (name: string) => void;
  onRefreshCatalog: () => void;
  expandedTool: string | null;
  onToggleTool: (id: string) => void;
  hasMoreTools: boolean;
  loadingMoreTools: boolean;
  onLoadOlderTools: () => void;
}

export function WorkspaceTools({
  toolsView,
  onToolsViewChange,
  tools,
  catalog,
  expandedCatalog,
  onToggleCatalogItem,
  onRefreshCatalog,
  expandedTool,
  onToggleTool,
  hasMoreTools,
  loadingMoreTools,
  onLoadOlderTools,
}: WorkspaceToolsProps) {
  return (
    <div className="space-y-3 h-full flex flex-col">
      <div className="flex items-center justify-between gap-2 shrink-0 flex-wrap">
        <Tabs value={toolsView} onValueChange={(v) => onToolsViewChange(v as "calls" | "catalog")}>
          <TabsList>
            <TabsTrigger value="calls" className="tabular-nums">
              Live calls ({tools.length})
            </TabsTrigger>
            <TabsTrigger value="catalog" className="tabular-nums">
              Available ({catalog ? `${catalog.activeCount}/${catalog.totalCount}` : "..."})
            </TabsTrigger>
          </TabsList>
        </Tabs>
        {toolsView === "catalog" ? (
          <Button variant="ghost" size="sm" onClick={onRefreshCatalog} className="h-7 text-xs">
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
        ) : null}
      </div>

      {toolsView === "catalog" ? (
        !catalog ? (
          <div className="space-y-2">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : (
          <div className="space-y-2 pb-2">
            {catalog.tools.map((t) => {
              const Icon = toolIcon(t.name);
              const params = extractSchemaParams(t.inputSchema);
              const isOpen = !!expandedCatalog[t.name];
              return (
                <div
                  key={t.name}
                  className={cn(
                    "rounded-lg border p-3 space-y-1.5",
                    t.enabled ? "border-border bg-card" : "border-border/60 bg-card/40 opacity-80",
                  )}
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={cn(
                          "h-2 w-2 rounded-full shrink-0",
                          t.enabled ? "bg-success" : "bg-muted-foreground/50",
                        )}
                      />
                      <Icon className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                      <code className="font-mono text-xs font-semibold">{t.name}</code>
                      <Badge variant="outline">{t.group}</Badge>
                      {t.availableOnRo ? <Badge variant="success">/ro</Badge> : null}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {t.enabled ? (
                        <Badge variant="success">enabled</Badge>
                      ) : (
                        <Badge variant="outline" className="text-warning border-warning/40">
                          {t.reason ?? "disabled"}
                        </Badge>
                      )}
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    {t.description || "No description provided."}
                  </p>
                  <button
                    type="button"
                    onClick={() => onToggleCatalogItem(t.name)}
                    className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground cursor-pointer tabular-nums"
                  >
                    {isOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                    Parameters ({params.length})
                  </button>
                  {isOpen ? (
                    <div className="pt-1">
                      <ToolParamsList inputSchema={t.inputSchema} />
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )
      ) : tools.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center text-center px-6">
          <div className="flex flex-col items-center gap-3 mb-4 opacity-70">
            <div className="flex items-center gap-3">
              <div className="flex h-8 w-8 items-center justify-center rounded-full border border-border bg-secondary">
                <FileText className="h-3.5 w-3.5 text-muted-foreground" />
              </div>
              <div className="h-1.5 w-24 rounded-full bg-muted" />
            </div>
            <div className="flex items-center gap-3">
              <div className="flex h-8 w-8 items-center justify-center rounded-full border border-border bg-secondary">
                <Pencil className="h-3.5 w-3.5 text-muted-foreground" />
              </div>
              <div className="h-1.5 w-32 rounded-full bg-muted" />
            </div>
            <div className="flex items-center gap-3">
              <div className="flex h-8 w-8 items-center justify-center rounded-full border border-border bg-secondary">
                <Terminal className="h-3.5 w-3.5 text-muted-foreground" />
              </div>
              <div className="h-1.5 w-20 rounded-full bg-muted" />
            </div>
          </div>
          <div className="text-sm font-semibold">Nothing yet</div>
          <p className="text-xs text-muted-foreground max-w-xs mt-1">
            Every tool call from Gemini, Claude, ChatGPT, or local MCP clients adds a dot to this line: what it did, how
            long it took, and whether it failed.
          </p>
          {catalog ? (
            <Button variant="outline" size="sm" className="mt-4" onClick={() => onToolsViewChange("catalog")}>
              <Wrench className="h-3.5 w-3.5" />
              Browse all {catalog.activeCount}/{catalog.totalCount} available tools
            </Button>
          ) : null}
        </div>
      ) : (
        <ToolCallsList
          items={tools}
          expandedId={expandedTool}
          onToggle={onToggleTool}
          hasMore={hasMoreTools}
          loadingMore={loadingMoreTools}
          onLoadOlder={onLoadOlderTools}
        />
      )}
    </div>
  );
}
