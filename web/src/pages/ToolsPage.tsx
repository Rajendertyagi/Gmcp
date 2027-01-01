import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "wouter";
import {
  RefreshCw,
  Search,
  Copy,
  ChevronDown,
  ChevronRight,
  CheckCircle2,
  Minus,
  FileText,
  Pencil,
  Terminal,
  GitBranch,
  Wrench,
  Target,
  History,
  Eye,
  Monitor,
} from "lucide-react";
import { toast } from "sonner";
import { api, type AdminState, type GlobalToolsResponse } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToolParamsList, extractSchemaParams } from "@/components/tool-schema";

function groupIcon(group: string) {
  if (group === "Shell") return Terminal;
  if (group === "Git") return GitBranch;
  if (group === "Goals") return Target;
  if (group === "Checkpoints") return History;
  if (group === "Panel") return Eye;
  if (group === "OS") return Monitor;
  if (group === "Search") return Search;
  if (group === "Files (Write)") return Pencil;
  if (group === "Files (Read)") return FileText;
  return Wrench;
}

export function ToolsPage({ state }: { state: AdminState | null }) {
  const [data, setData] = useState<GlobalToolsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [groupFilter, setGroupFilter] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [toggling, setToggling] = useState<Record<string, number>>({});
  const toggleQueueRef = useRef<Promise<void>>(Promise.resolve());
  const loadEpochRef = useRef(0);
  const toggleEpochRef = useRef(0);

  const load = useCallback(async () => {
    const reqEpoch = ++loadEpochRef.current;
    const startToggleEpoch = toggleEpochRef.current;
    setLoading(true);
    try {
      const res = await api<GlobalToolsResponse>("/api/admin/tools");
      if (reqEpoch !== loadEpochRef.current || startToggleEpoch !== toggleEpochRef.current) {
        return;
      }
      setData(res);
    } catch (err) {
      if (reqEpoch === loadEpochRef.current) {
        toast.error(err instanceof Error ? err.message : "Failed to load MCP tools");
      }
    } finally {
      if (reqEpoch === loadEpochRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, state?.instanceId, state?.repos.length]);

  const tools = data?.tools ?? [];
  const repos = data?.repos ?? [];

  const groups = useMemo(() => {
    return [...new Set(tools.map((t) => t.group))];
  }, [tools]);

  const filteredTools = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tools.filter((t) => {
      if (groupFilter && t.group !== groupFilter) return false;
      if (!q) return true;
      return (
        t.name.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        t.group.toLowerCase().includes(q)
      );
    });
  }, [tools, query, groupFilter]);

  const roCount = tools.filter((t) => t.availableOnRo).length;
  const writeCount = tools.filter((t) => t.group === "Files (Write)").length;
  const shellCount = tools.filter((t) => t.group === "Shell").length;

  const toggle = (name: string) => {
    setExpanded((prev) => ({ ...prev, [name]: !prev[name] }));
  };

  const handleToggleTool = (name: string, nextEnabled: boolean) => {
    if (name === "list_repos" && !nextEnabled) return;
    toggleEpochRef.current += 1;
    setToggling((prev) => ({ ...prev, [name]: (prev[name] ?? 0) + 1 }));
    const run = async () => {
      try {
        const res = await api<{ ok: boolean; disabledTools?: string[]; warning?: string }>("/api/admin/tools/toggle", {
          method: "POST",
          body: JSON.stringify({ tool: name, enabled: nextEnabled }),
        });
        toggleEpochRef.current += 1;
        if (Array.isArray(res.disabledTools)) {
          const disabledSet = new Set(res.disabledTools);
          setData((prev) =>
            prev
              ? {
                  ...prev,
                  tools: prev.tools.map((t) => ({
                    ...t,
                    enabled: t.name === "list_repos" ? true : !disabledSet.has(t.name),
                  })),
                }
              : prev,
          );
        } else {
          await load();
        }
        toast.success(`${name} ${nextEnabled ? "enabled" : "hidden"}${res.warning ? ` (${res.warning})` : ""}`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : `Failed to update ${name}`);
      } finally {
        setToggling((prev) => {
          const next = Math.max(0, (prev[name] ?? 1) - 1);
          return { ...prev, [name]: next };
        });
      }
    };
    toggleQueueRef.current = toggleQueueRef.current.then(run, run);
    return toggleQueueRef.current;
  };

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-5">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">MCP Tools</h1>
          <p className="text-xs text-muted-foreground mt-0.5">
            Live tool catalog read directly from the MCP server (<code>tools/list</code>) — never hardcoded.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Card>
          <CardHeader className="pb-1">
            <CardDescription>Total Tools</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-semibold">{tools.length}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1">
            <CardDescription>Read-Only (/ro)</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-semibold text-success">{roCount}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1">
            <CardDescription>Write &amp; Edit</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-semibold text-warning">{writeCount}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1">
            <CardDescription>Shell Execution</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-semibold">{shellCount}</div>
          </CardContent>
        </Card>
      </div>

      {/* Filters */}
      <div className="flex flex-col sm:flex-row gap-2">
        <div className="relative flex-1">
          <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search tool name, group, or description..."
            className="pl-8 text-xs"
          />
        </div>
        <Select
          value={groupFilter}
          onValueChange={setGroupFilter}
          className="sm:w-48 text-xs"
          ariaLabel="Filter by tool group"
          options={[
            { value: "", label: `All groups (${tools.length})` },
            ...groups.map((g) => ({
              value: g,
              label: `${g} (${tools.filter((t) => t.group === g).length})`,
            })),
          ]}
        />
      </div>

      {/* Tool Cards */}
      {filteredTools.length === 0 ? (
        <Card className="p-8 text-center text-xs text-muted-foreground">
          {loading ? "Loading MCP tool catalog..." : "No matching MCP tools found."}
        </Card>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {filteredTools.map((tool) => {
            const Icon = groupIcon(tool.group);
            const params = extractSchemaParams(tool.inputSchema);
            const isOpen = !!expanded[tool.name];
            const isEnabled = tool.name === "list_repos" ? true : tool.enabled !== false;
            const isLocked = tool.name === "list_repos";
            const isBusy = (toggling[tool.name] ?? 0) > 0;
            return (
              <Card key={tool.name} className={`min-w-0 p-4 space-y-2.5 ${!isEnabled ? "opacity-65" : ""}`}>
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <div className="flex h-7 w-7 items-center justify-center rounded-md border border-border bg-secondary shrink-0">
                      <Icon className="h-3.5 w-3.5 text-foreground" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <code className="font-mono text-xs font-semibold">{tool.name}</code>
                        <button
                          onClick={() => {
                            void navigator.clipboard.writeText(tool.name);
                            toast.success(`Copied ${tool.name}`);
                          }}
                          className="text-muted-foreground hover:text-foreground cursor-pointer"
                          title="Copy tool name"
                        >
                          <Copy className="h-3 w-3" />
                        </button>
                      </div>
                      <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                        <Badge variant="outline" className="text-xs">
                          {tool.group}
                        </Badge>
                        {tool.availableOnRo ? (
                          <Badge variant="success" className="text-xs">
                            /ro
                          </Badge>
                        ) : (
                          <Badge variant="warning" className="text-xs">
                            write/mutating
                          </Badge>
                        )}
                        {tool.annotations?.readOnlyHint ? (
                          <Badge variant="secondary" className="text-xs font-mono">
                            readOnly
                          </Badge>
                        ) : null}
                        {tool.annotations?.destructiveHint ? (
                          <Badge variant="destructive" className="text-xs font-mono">
                            destructive
                          </Badge>
                        ) : null}
                        {tool.annotations?.idempotentHint ? (
                          <Badge variant="outline" className="text-xs font-mono">
                            idempotent
                          </Badge>
                        ) : null}
                        {tool.annotations?.openWorldHint ? (
                          <Badge variant="outline" className="text-xs font-mono border-warning/40 text-warning">
                            openWorld
                          </Badge>
                        ) : null}
                      </div>
                    </div>
                  </div>
                  <div className="shrink-0 pt-0.5" title={isLocked ? "list_repos is always enabled" : isEnabled ? "Hide tool from MCP clients" : "Show tool to MCP clients"}>
                    <Switch
                      checked={isEnabled}
                      disabled={isLocked || isBusy}
                      onChange={(next) => void handleToggleTool(tool.name, next)}
                      ariaLabel={`Toggle ${tool.name}`}
                    />
                  </div>
                </div>

                <p className="text-xs text-muted-foreground leading-relaxed">
                  {tool.description || "No description provided."}
                </p>

                <div className="flex items-center gap-1.5 flex-wrap min-w-0 text-xs">
                  <span className="text-muted-foreground shrink-0">Enabled on:</span>
                  {tool.enabledRepos.length === 0 ? (
                    <span className="text-muted-foreground italic">no repos</span>
                  ) : (
                    tool.enabledRepos.map((r) => (
                      <Link key={r.id} href={`/admin/repos/${encodeURIComponent(r.id)}`} className="max-w-full min-w-0">
                        <Badge variant="secondary" className="hover:bg-accent cursor-pointer text-xs max-w-full">
                          <span className="truncate">{r.name}</span>
                        </Badge>
                      </Link>
                    ))
                  )}
                </div>

                <div className="pt-1 border-t border-border/60">
                  <button
                    onClick={() => toggle(tool.name)}
                    className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground cursor-pointer"
                  >
                    {isOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                    Parameters ({params.length})
                  </button>
                  {isOpen ? (
                    <div className="mt-2">
                      <ToolParamsList inputSchema={tool.inputSchema} />
                    </div>
                  ) : null}
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {/* Tool x Repo Matrix */}
      {repos.length > 0 && filteredTools.length > 0 ? (
        <Card className="overflow-hidden">
          <CardHeader className="pb-2">
            <CardTitle>Repository Tool Matrix</CardTitle>
            <CardDescription>Effective tool access per repository on its main /mcp/:repoId route</CardDescription>
          </CardHeader>
          <Table>
            <TableHeader>
              <TableRow className="border-t border-border bg-secondary/40 hover:bg-secondary/40">
                <TableHead className="sticky left-0 bg-secondary/40 whitespace-nowrap">Tool</TableHead>
                <TableHead className="whitespace-nowrap">Group</TableHead>
                {repos.map((r) => (
                  <TableHead key={r.id} className="text-center whitespace-nowrap normal-case tracking-normal">
                    <div className="flex flex-col items-center gap-0.5">
                      <div className="flex items-center gap-1">
                        <Link href={`/admin/repos/${encodeURIComponent(r.id)}`} className="font-medium text-foreground hover:underline">
                          {r.name}
                        </Link>
                        {r.pausedWrites ? (
                          <Badge variant="warning" className="text-xs">
                            paused
                          </Badge>
                        ) : null}
                        {!r.enabled ? (
                          <Badge variant="outline" className="text-xs">
                            disabled
                          </Badge>
                        ) : null}
                      </div>
                      <span className="font-mono text-xs font-normal text-muted-foreground tabular-nums">
                        {r.activeCount}/{r.totalCount}
                      </span>
                    </div>
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredTools.map((t) => {
                const isEnabled = t.name === "list_repos" ? true : t.enabled !== false;
                return (
                  <TableRow key={t.name} className={!isEnabled ? "opacity-65" : undefined}>
                    <TableCell className="sticky left-0 bg-card font-mono text-xs font-medium whitespace-nowrap">
                      {t.name}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground whitespace-nowrap">
                      {t.group}
                    </TableCell>
                    {repos.map((r) => {
                      const on = r.enabledTools.includes(t.name);
                      return (
                        <TableCell key={r.id} className="text-center">
                          {on ? (
                            <CheckCircle2 className="h-3.5 w-3.5 text-success mx-auto" />
                          ) : (
                            <Minus className="h-3.5 w-3.5 text-muted-foreground/40 mx-auto" />
                          )}
                        </TableCell>
                      );
                    })}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </Card>
      ) : null}
    </div>
  );
}
