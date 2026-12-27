import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import {
  ArrowLeft,
  Folder,
  FileCode2,
  FileText,
  Search,
  RefreshCw,
  Plug,
  FlaskConical,
  PauseCircle,
  PlayCircle,
  Terminal,
  Pencil,
  RotateCcw,
  StopCircle,
  Copy,
  CheckCircle2,
  XCircle,
  ChevronRight,
  ChevronDown,
  Target,
  Wrench,
  Plus,
  Trash2,
  ExternalLink,
  Eye,
  X,
} from "lucide-react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { toast } from "sonner";
import {
  api,
  subscribeRepoEvents,
  type ActiveCall,
  type AdminState,
  type DiffEvent,
  type FileEntry,
  type GoalItem,
  type OutputEvent,
  type PanelState,
  type RepoToolsResponse,
  type ToolEvent,
} from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Dialog } from "@/components/ui/dialog";
import { DiffViewer } from "@/components/diff-viewer";
import { ConnectClientModal } from "@/components/connect-client-modal";
import { ToolParamsList, extractSchemaParams } from "@/components/tool-schema";
import { cn, fmtBytes, fmtDuration, fmtTime } from "@/lib/utils";

type InspectorTab = "tools" | "active" | "outputs" | "diffs" | "goals" | "preview";

function toolIcon(tool: string) {
  if (tool === "run_cmd") return Terminal;
  if (tool === "fs_edit_file" || tool === "fs_write_batch" || tool === "fs_manage_write") return Pencil;
  if (tool === "search_files") return Search;
  return FileText;
}

export function RepoWorkspacePage({
  repoId,
  state,
  onRefresh,
}: {
  repoId: string;
  state: AdminState | null;
  onRefresh: () => void;
}) {
  const repo = state?.repos.find((r) => r.id === repoId) ?? null;
  const [tab, setTab] = useState<InspectorTab>("tools");
  const [toolsView, setToolsView] = useState<"calls" | "catalog">("calls");
  const [catalog, setCatalog] = useState<RepoToolsResponse | null>(null);
  const [expandedCatalog, setExpandedCatalog] = useState<Record<string, boolean>>({});
  const [connected, setConnected] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);

  // Files explorer state
  const [currentPath, setCurrentPath] = useState(".");
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [fileFilter, setFileFilter] = useState("");
  const [preview, setPreview] = useState<{ path: string; content: string; size: number } | null>(null);

  // Live SSE event state
  const [active, setActive] = useState<ActiveCall[]>([]);
  const [tools, setTools] = useState<ToolEvent[]>([]);
  const [outputs, setOutputs] = useState<OutputEvent[]>([]);
  const [diffs, setDiffs] = useState<DiffEvent[]>([]);
  const [goals, setGoals] = useState<GoalItem[]>([]);
  const [goalTitle, setGoalTitle] = useState("");
  const [goalNote, setGoalNote] = useState("");
  const [panelState, setPanelState] = useState<PanelState | null>(null);
  const [panelFileContent, setPanelFileContent] = useState<string>("");
  const [expandedTool, setExpandedTool] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (active.length === 0) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 250);
    return () => clearInterval(id);
  }, [active.length]);

  const loadFiles = useCallback(
    async (rel: string) => {
      try {
        const res = await api<{ path: string; entries: FileEntry[] }>(
          `/api/admin/repos/${encodeURIComponent(repoId)}/files?path=${encodeURIComponent(rel)}`,
        );
        setCurrentPath(res.path || ".");
        setFiles(res.entries);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to load files");
      }
    },
    [repoId],
  );

  const loadToolsCatalog = useCallback(async () => {
    try {
      const res = await api<RepoToolsResponse>(`/api/admin/repos/${encodeURIComponent(repoId)}/tools`);
      setCatalog(res);
    } catch {
      setCatalog(null);
    }
  }, [repoId]);

  const loadGoals = useCallback(async () => {
    try {
      const res = await api<{ goals: GoalItem[] }>(`/api/admin/repos/${encodeURIComponent(repoId)}/goals`);
      setGoals(res.goals);
    } catch {
      setGoals([]);
    }
  }, [repoId]);

  useEffect(() => {
    void loadToolsCatalog();
  }, [loadToolsCatalog, repo?.allowWrite, repo?.allowShell, repo?.pausedWrites]);

  const BINARY_PREVIEW_EXTS = new Set([
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico",
    ".pdf", ".docx", ".xlsx", ".pptx", ".zip", ".tar", ".gz",
    ".mp3", ".wav", ".mp4", ".webm", ".exe", ".dll",
  ]);

  const isBinaryPreviewPath = (p?: string): boolean => {
    if (!p) return false;
    const idx = p.lastIndexOf(".");
    if (idx === -1) return false;
    return BINARY_PREVIEW_EXTS.has(p.slice(idx).toLowerCase());
  };

  const loadPanelFile = useCallback(
    async (rel: string) => {
      if (isBinaryPreviewPath(rel)) {
        setPanelFileContent("");
        return;
      }
      try {
        const res = await api<{ content: string }>(
          `/api/admin/repos/${encodeURIComponent(repoId)}/file?path=${encodeURIComponent(rel)}`,
        );
        setPanelFileContent(res.content);
      } catch (err) {
        setPanelFileContent(err instanceof Error ? err.message : "Failed to load preview");
      }
    },
    [repoId],
  );

  const clearPanel = async () => {
    try {
      await api(`/api/admin/repos/${encodeURIComponent(repoId)}/panel/clear`, { method: "POST" });
      setPanelState(null);
      setPanelFileContent("");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to clear preview");
    }
  };

  useEffect(() => {
    setCurrentPath(".");
    setFileFilter("");
    setActive([]);
    setTools([]);
    setOutputs([]);
    setDiffs([]);
    setGoals([]);
    setGoalTitle("");
    setGoalNote("");
    setPanelState(null);
    setPanelFileContent("");
    setExpandedTool(null);
    setExpandedCatalog({});
    setPreview(null);
    void loadFiles(".");
    void loadGoals();
    return subscribeRepoEvents(
      repoId,
      (evt) => {
        if (evt.type === "snapshot") {
          setActive(evt.active);
          setTools(evt.tools);
          setOutputs(evt.outputs);
          setDiffs(evt.diffs);
          setPanelState(evt.panel ?? null);
          if (evt.panel?.mode === "file" && evt.panel.path) void loadPanelFile(evt.panel.path);
        } else if (evt.type === "active") {
          setActive(evt.active);
        } else if (evt.type === "tool") {
          setTools((prev) => [evt.item, ...prev].slice(0, 200));
        } else if (evt.type === "output") {
          setOutputs((prev) => [evt.item, ...prev].slice(0, 50));
        } else if (evt.type === "diff") {
          setDiffs((prev) => [evt.item, ...prev].slice(0, 50));
        } else if (evt.type === "goals") {
          void loadGoals();
        } else if (evt.type === "panel") {
          setPanelState(evt.panel);
          if (evt.panel?.mode === "file" && evt.panel.path) void loadPanelFile(evt.panel.path);
          else setPanelFileContent("");
        }
      },
      setConnected,
    );
  }, [repoId, loadFiles, loadGoals, loadPanelFile]);

  const filteredFiles = useMemo(() => {
    const q = fileFilter.trim().toLowerCase();
    if (!q) return files;
    return files.filter((f) => f.name.toLowerCase().includes(q));
  }, [files, fileFilter]);

  const crumbs = useMemo(() => {
    if (!currentPath || currentPath === ".") return [];
    const parts = currentPath.split("/").filter(Boolean);
    return parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join("/") }));
  }, [currentPath]);

  const openFile = async (entry: FileEntry) => {
    if (entry.type === "directory") {
      void loadFiles(entry.path);
      return;
    }
    try {
      const res = await api<{ path: string; content: string; size: number }>(
        `/api/admin/repos/${encodeURIComponent(repoId)}/file?path=${encodeURIComponent(entry.path)}`,
      );
      setPreview(res);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Preview failed");
    }
  };

  const togglePause = async () => {
    if (!repo) return;
    try {
      await api(`/api/admin/repos/${encodeURIComponent(repoId)}/pause-writes`, {
        method: "POST",
        body: JSON.stringify({ paused: !repo.pausedWrites }),
      });
      toast.success(repo.pausedWrites ? "Writes resumed" : "Writes paused (read-only clamp active)");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to toggle pause");
    }
  };

  const testRepo = async () => {
    try {
      const res = await api<{ ok: boolean; tools: string[]; latencyMs: number }>(
        `/api/admin/repos/${encodeURIComponent(repoId)}/test`,
        { method: "POST" },
      );
      if (res.ok) toast.success(`MCP OK — ${res.tools.length} tools (${res.latencyMs}ms)`);
      else toast.error("MCP test failed");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Test failed");
    }
  };

  const killPid = async (pid: number) => {
    try {
      const res = await api<{ killed: boolean }>(`/api/admin/repos/${encodeURIComponent(repoId)}/cmd/kill`, {
        method: "POST",
        body: JSON.stringify({ pid }),
      });
      if (res.killed) toast.success(`Terminated PID ${pid}`);
      else toast.error(`PID ${pid} is no longer running`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Kill failed");
    }
  };

  const addGoal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!goalTitle.trim()) return;
    try {
      await api(`/api/admin/repos/${encodeURIComponent(repoId)}/goals`, {
        method: "POST",
        body: JSON.stringify({ action: "add", title: goalTitle.trim(), note: goalNote.trim() || undefined }),
      });
      setGoalTitle("");
      setGoalNote("");
      void loadGoals();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to add goal");
    }
  };

  const toggleGoal = async (g: GoalItem) => {
    try {
      await api(`/api/admin/repos/${encodeURIComponent(repoId)}/goals`, {
        method: "POST",
        body: JSON.stringify({ action: "update", id: g.id, status: g.status === "completed" ? "open" : "completed" }),
      });
      void loadGoals();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update goal");
    }
  };

  const deleteGoal = async (g: GoalItem) => {
    try {
      await api(`/api/admin/repos/${encodeURIComponent(repoId)}/goals`, {
        method: "POST",
        body: JSON.stringify({ action: "delete", id: g.id }),
      });
      void loadGoals();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete goal");
    }
  };

  const revert = async (d: DiffEvent) => {
    if (!d.snapshotId) return;
    try {
      await api(`/api/admin/repos/${encodeURIComponent(repoId)}/snapshots/${encodeURIComponent(d.snapshotId)}/revert`, {
        method: "POST",
      });
      toast.success(`Reverted ${d.path}`);
      void loadFiles(currentPath);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Revert failed");
    }
  };

  if (!repo) {
    return (
      <div className="p-8 text-center space-y-3">
        <p className="text-sm text-muted-foreground">Repository "{repoId}" not found.</p>
        <Link href="/admin/repos">
          <Button variant="outline" size="sm">
            <ArrowLeft className="h-3.5 w-3.5" /> Back to repos
          </Button>
        </Link>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Workspace header */}
      <div className="flex items-center justify-between gap-3 border-b border-border bg-card/40 px-4 py-2.5 shrink-0 flex-wrap">
        <div className="flex items-center gap-2.5 min-w-0">
          <Link href="/admin/repos">
            <Button variant="ghost" size="icon">
              <ArrowLeft className="h-4 w-4" />
            </Button>
          </Link>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-sm font-semibold truncate">{repo.name}</h1>
              <Badge variant={!repo.enabled ? "outline" : repo.available ? "success" : "destructive"}>
                {!repo.enabled ? "disabled" : repo.available ? "online" : "degraded"}
              </Badge>
              {repo.pausedWrites ? <Badge variant="warning">Writes paused</Badge> : null}
              {catalog ? (
                <button
                  onClick={() => {
                    setTab("tools");
                    setToolsView("catalog");
                  }}
                  className="cursor-pointer"
                  title="View all MCP tools for this repository"
                >
                  <Badge variant="outline" className="gap-1 hover:bg-accent">
                    <Wrench className="h-2.5 w-2.5" />
                    {catalog.activeCount}/{catalog.totalCount} tools
                  </Badge>
                </button>
              ) : null}
              <span
                className={cn("h-1.5 w-1.5 rounded-full", connected ? "bg-success" : "bg-muted-foreground")}
                title={connected ? "Live SSE connected" : "Reconnecting..."}
              />
            </div>
            <div className="text-[11px] font-mono text-muted-foreground truncate">{repo.path}</div>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <Button variant="outline" size="sm" onClick={() => void togglePause()}>
            {repo.pausedWrites ? <PlayCircle className="h-3.5 w-3.5" /> : <PauseCircle className="h-3.5 w-3.5" />}
            {repo.pausedWrites ? "Resume writes" : "Pause writes"}
          </Button>
          <Button variant="outline" size="sm" onClick={() => void testRepo()}>
            <FlaskConical className="h-3.5 w-3.5" />
            Test
          </Button>
          <Button size="sm" onClick={() => setConnectOpen(true)}>
            <Plug className="h-3.5 w-3.5" />
            Connect client
          </Button>
        </div>
      </div>

      {/* Resizable Split-Pane Workspace */}
      <Group orientation="horizontal" className="flex-1 min-h-0">
        {/* LEFT PANE — Files Explorer */}
        <Panel defaultSize="36%" minSize="20%" className="flex flex-col min-h-0 bg-background">
          <div className="flex items-center gap-2 border-b border-border px-3 py-2 shrink-0">
            <div className="flex items-center gap-1 text-xs min-w-0 flex-1 overflow-x-auto">
              <button
                onClick={() => void loadFiles(".")}
                className="font-medium text-sky-400 hover:underline shrink-0 cursor-pointer"
              >
                Files
              </button>
              {crumbs.map((c) => (
                <span key={c.path} className="flex items-center gap-1 shrink-0">
                  <ChevronRight className="h-3 w-3 text-muted-foreground" />
                  <button onClick={() => void loadFiles(c.path)} className="hover:underline text-muted-foreground hover:text-foreground cursor-pointer">
                    {c.name}
                  </button>
                </span>
              ))}
              <span className="ml-1 text-[11px] text-muted-foreground shrink-0">{filteredFiles.length}</span>
            </div>
            <Button variant="ghost" size="icon" className="h-6 w-6" onClick={() => void loadFiles(currentPath)} title="Refresh files">
              <RefreshCw className="h-3 w-3" />
            </Button>
          </div>

          <div className="border-b border-border px-2.5 py-1.5 shrink-0">
            <div className="relative">
              <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2 top-1/2 -translate-y-1/2" />
              <Input
                value={fileFilter}
                onChange={(e) => setFileFilter(e.target.value)}
                placeholder="Filter"
                className="h-7 pl-7 text-xs bg-secondary/40 border-transparent focus-visible:border-border"
              />
            </div>
          </div>

          <div className="flex-1 overflow-y-auto px-1.5 py-1">
            {filteredFiles.length === 0 ? (
              <div className="py-8 text-center text-xs text-muted-foreground">No matching files.</div>
            ) : (
              filteredFiles.map((f) => (
                <button
                  key={f.path}
                  onClick={() => void openFile(f)}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent/70 cursor-pointer transition-colors"
                >
                  {f.type === "directory" ? (
                    <Folder className="h-3.5 w-3.5 text-amber-400 shrink-0" />
                  ) : (
                    <FileCode2 className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  )}
                  <span className="truncate flex-1">{f.name}</span>
                  {f.type === "file" && f.size !== undefined ? (
                    <span className="text-[11px] font-mono text-muted-foreground shrink-0">{fmtBytes(f.size)}</span>
                  ) : null}
                </button>
              ))
            )}
          </div>
        </Panel>

        <Separator className="w-[1px] bg-border hover:bg-primary/60 transition-colors cursor-col-resize" />

        {/* RIGHT PANE — Live Tabbed Inspector */}
        <Panel defaultSize="64%" minSize="30%" className="flex flex-col min-h-0 bg-card/20">
          {/* Tabs bar matching GemSideMCP screenshot */}
          <div className="flex items-center border-b border-border px-2 shrink-0 gap-1">
            {(
              [
                { id: "tools", label: "Tools", count: tools.length },
                { id: "active", label: "Active", count: active.length },
                { id: "outputs", label: "Outputs", count: outputs.length },
                { id: "diffs", label: "Diffs", count: diffs.length },
                { id: "goals", label: "Goals", count: goals.filter((g) => g.status === "open").length },
                { id: "preview", label: "Preview", count: panelState ? 1 : 0 },
              ] as Array<{ id: InspectorTab; label: string; count: number }>
            ).map((t) => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={cn(
                  "relative px-3 py-2.5 text-xs font-medium transition-colors cursor-pointer",
                  tab === t.id ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span>{t.label}</span>
                {t.count > 0 ? (
                  <span className="ml-1.5 text-[10px] font-mono text-muted-foreground">{t.count}</span>
                ) : null}
                {tab === t.id ? (
                  <span className="absolute bottom-0 left-2 right-2 h-[2px] rounded-full bg-primary" />
                ) : null}
              </button>
            ))}
          </div>

          <div className="flex-1 overflow-y-auto p-4">
            {/* TOOLS TIMELINE + LIVE CATALOG */}
            {tab === "tools" ? (
              <div className="space-y-3 h-full flex flex-col">
                <div className="flex items-center justify-between gap-2 shrink-0 flex-wrap">
                  <div className="inline-flex rounded-md border border-border bg-secondary/40 p-0.5 text-[11px]">
                    <button
                      onClick={() => setToolsView("calls")}
                      className={cn(
                        "rounded px-2.5 py-1 font-medium transition-colors cursor-pointer",
                        toolsView === "calls" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Live calls ({tools.length})
                    </button>
                    <button
                      onClick={() => setToolsView("catalog")}
                      className={cn(
                        "rounded px-2.5 py-1 font-medium transition-colors cursor-pointer",
                        toolsView === "catalog" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Available ({catalog ? `${catalog.activeCount}/${catalog.totalCount}` : "..."})
                    </button>
                  </div>
                  {toolsView === "catalog" ? (
                    <Button variant="ghost" size="sm" onClick={() => void loadToolsCatalog()} className="h-7 text-[11px]">
                      <RefreshCw className="h-3 w-3" />
                      Refresh
                    </Button>
                  ) : null}
                </div>

                {toolsView === "catalog" ? (
                  !catalog ? (
                    <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
                      Loading tool catalog...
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
                              "rounded-lg border p-2.5 space-y-1.5",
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
                                <Badge variant="outline" className="text-[10px]">
                                  {t.group}
                                </Badge>
                                {t.availableOnRo ? (
                                  <Badge variant="success" className="text-[10px]">
                                    /ro
                                  </Badge>
                                ) : null}
                              </div>
                              <div className="flex items-center gap-1.5">
                                {t.enabled ? (
                                  <Badge variant="success" className="text-[10px]">
                                    enabled
                                  </Badge>
                                ) : (
                                  <Badge variant="outline" className="text-[10px] text-warning border-warning/40">
                                    {t.reason ?? "disabled"}
                                  </Badge>
                                )}
                              </div>
                            </div>
                            <p className="text-[11px] text-muted-foreground leading-relaxed">
                              {t.description || "No description provided."}
                            </p>
                            <button
                              onClick={() => setExpandedCatalog((prev) => ({ ...prev, [t.name]: !prev[t.name] }))}
                              className="flex items-center gap-1 text-[10px] font-medium text-muted-foreground hover:text-foreground cursor-pointer"
                            >
                              {isOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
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
                      Every tool call from Gemini, Claude, ChatGPT, or local MCP clients adds a dot to this line: what it did, how long it took, and whether it failed.
                    </p>
                    {catalog ? (
                      <Button variant="outline" size="sm" className="mt-4" onClick={() => setToolsView("catalog")}>
                        <Wrench className="h-3.5 w-3.5" />
                        Browse all {catalog.activeCount}/{catalog.totalCount} available tools
                      </Button>
                    ) : null}
                  </div>
                ) : (
                  <div className="relative pl-6 space-y-2 before:absolute before:left-[11px] before:top-2 before:bottom-2 before:w-[1px] before:bg-border">
                    {tools.map((item) => {
                      const Icon = toolIcon(item.tool);
                      const open = expandedTool === item.id;
                      return (
                        <div key={item.id} className="relative">
                          <span
                            className={cn(
                              "absolute -left-[21px] top-2.5 flex h-4 w-4 items-center justify-center rounded-full border bg-background",
                              item.ok ? "border-success/50 text-success" : "border-destructive/60 text-destructive",
                            )}
                          >
                            <span className={cn("h-1.5 w-1.5 rounded-full", item.ok ? "bg-success" : "bg-destructive")} />
                          </span>
                          <button
                            onClick={() => setExpandedTool(open ? null : item.id)}
                            className="w-full rounded-lg border border-border bg-card p-2.5 text-left hover:bg-accent/40 transition-colors cursor-pointer"
                          >
                            <div className="flex items-center gap-2 text-xs">
                              <Icon className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                              <code className="font-mono font-medium shrink-0">{item.tool}</code>
                              <span className="text-muted-foreground truncate flex-1">{item.summary}</span>
                              <span className="font-mono text-[11px] text-muted-foreground shrink-0">
                                {fmtDuration(item.durationMs)}
                              </span>
                              <span className="font-mono text-[10px] text-muted-foreground shrink-0">
                                {fmtTime(item.ts)}
                              </span>
                            </div>
                            {open ? (
                              <div className="mt-2 pt-2 border-t border-border/60 text-[11px] space-y-1">
                                <div className="flex items-center gap-2">
                                  {item.ok ? (
                                    <span className="inline-flex items-center gap-1 text-success">
                                      <CheckCircle2 className="h-3 w-3" /> Succeeded
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center gap-1 text-destructive">
                                      <XCircle className="h-3 w-3" /> Failed
                                    </span>
                                  )}
                                  <span className="text-muted-foreground font-mono">req={item.requestId}</span>
                                </div>
                                {item.error ? (
                                  <pre className="rounded bg-destructive/10 p-2 text-destructive whitespace-pre-wrap">
                                    {item.error}
                                  </pre>
                                ) : null}
                              </div>
                            ) : null}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : null}

            {/* ACTIVE */}
            {tab === "active" ? (
              active.length === 0 ? (
                <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                  No tool calls running right now.
                </div>
              ) : (
                <div className="space-y-2">
                  {active.map((c) => (
                    <div key={c.id} className="flex items-center justify-between gap-3 rounded-lg border border-border bg-card p-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="h-2 w-2 rounded-full bg-warning animate-pulse" />
                          <code className="text-xs font-mono font-medium">{c.tool}</code>
                          <Badge variant="secondary">{fmtDuration(Math.max(0, nowMs - c.startedAt))}</Badge>
                          {c.pid ? <Badge variant="outline">PID {c.pid}</Badge> : null}
                        </div>
                        <div className="text-xs text-muted-foreground truncate mt-0.5">{c.summary}</div>
                      </div>
                      {c.pid ? (
                        <Button variant="destructive" size="sm" onClick={() => void killPid(c.pid!)}>
                          <StopCircle className="h-3.5 w-3.5" />
                          Kill
                        </Button>
                      ) : null}
                    </div>
                  ))}
                </div>
              )
            ) : null}

            {/* OUTPUTS */}
            {tab === "outputs" ? (
              outputs.length === 0 ? (
                <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                  No command outputs captured yet.
                </div>
              ) : (
                <div className="space-y-3">
                  {outputs.map((o) => (
                    <div key={o.id} className="rounded-lg border border-border bg-card p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-2 min-w-0">
                          <Terminal className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                          <code className="text-xs font-mono font-medium truncate">{o.command}</code>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Badge variant={o.exitCode === 0 && !o.timedOut && !o.overflow ? "success" : "destructive"}>
                            {o.timedOut ? "timeout" : o.overflow ? "overflow" : `exit ${o.exitCode ?? "?"}`}
                          </Badge>
                          <span className="text-[11px] font-mono text-muted-foreground">{fmtDuration(o.durationMs)}</span>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-6 w-6"
                            onClick={() => {
                              void navigator.clipboard.writeText(o.stdout + (o.stderr ? `\n${o.stderr}` : ""));
                              toast.success("Output copied");
                            }}
                          >
                            <Copy className="h-3 w-3" />
                          </Button>
                        </div>
                      </div>
                      {o.stdout ? (
                        <pre className="max-h-60 overflow-auto rounded-md border border-border bg-background p-2 text-[11px] font-mono whitespace-pre-wrap">
                          {o.stdout}
                        </pre>
                      ) : null}
                      {o.stderr ? (
                        <pre className="max-h-40 overflow-auto rounded-md border border-destructive/30 bg-destructive/10 p-2 text-[11px] font-mono text-destructive whitespace-pre-wrap">
                          {o.stderr}
                        </pre>
                      ) : null}
                    </div>
                  ))}
                </div>
              )
            ) : null}

            {/* DIFFS */}
            {tab === "diffs" ? (
              diffs.length === 0 ? (
                <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                  No file edits or diffs recorded yet.
                </div>
              ) : (
                <div className="space-y-3">
                  {diffs.map((d) => (
                    <div key={d.id} className="rounded-lg border border-border bg-card p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-2 min-w-0">
                          <Badge variant="outline">{d.action}</Badge>
                          <code className="text-xs font-mono font-medium truncate">{d.path}</code>
                          <span className="text-[11px] font-mono text-muted-foreground">{fmtTime(d.ts)}</span>
                        </div>
                        {d.snapshotId ? (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => void revert(d)}
                            title="Restore pre-edit snapshot (1-way)"
                          >
                            <RotateCcw className="h-3 w-3" />
                            Revert
                          </Button>
                        ) : null}
                      </div>
                      <DiffViewer diff={d.diff} className="max-h-72" />
                    </div>
                  ))}
                </div>
              )
            ) : null}

            {/* PREVIEW */}
            {tab === "preview" ? (
              !panelState ? (
                <div className="flex h-full flex-col items-center justify-center text-center gap-2 px-6">
                  <Eye className="h-6 w-6 text-muted-foreground" />
                  <div className="text-sm font-medium">Nothing pinned to Preview</div>
                  <p className="text-xs text-muted-foreground max-w-xs">
                    MCP clients can call <code>show_in_panel</code> with a workspace file or approved <code>localhost</code> URL to display it live here.
                  </p>
                </div>
              ) : (
                <div className="flex flex-col h-full gap-2">
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 shrink-0 flex-wrap">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <Badge variant="outline">{panelState.mode}</Badge>
                        <span className="text-xs font-medium truncate">{panelState.title}</span>
                      </div>
                      {panelState.note ? (
                        <p className="text-[11px] text-muted-foreground mt-0.5 truncate">{panelState.note}</p>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {panelState.mode === "url" && panelState.url ? (
                        <a href={panelState.url} target="_blank" rel="noreferrer">
                          <Button variant="outline" size="sm" className="h-7 text-[11px]">
                            <ExternalLink className="h-3 w-3" /> Open
                          </Button>
                        </a>
                      ) : null}
                      <Button variant="ghost" size="sm" className="h-7 text-[11px]" onClick={() => void clearPanel()}>
                        <X className="h-3 w-3" /> Clear
                      </Button>
                    </div>
                  </div>
                  {panelState.mode === "url" && panelState.url ? (
                    <iframe
                      src={panelState.url}
                      title={panelState.title}
                      sandbox="allow-scripts allow-same-origin allow-forms"
                      className="flex-1 w-full rounded-lg border border-border bg-background min-h-[360px]"
                    />
                  ) : isBinaryPreviewPath(panelState.path) ? (
                    <div className="flex flex-1 flex-col items-center justify-center rounded-lg border border-border bg-background p-6 text-center gap-2 min-h-[240px]">
                      <Eye className="h-5 w-5 text-muted-foreground" />
                      <div className="text-xs font-medium">{panelState.path}</div>
                      <p className="text-[11px] text-muted-foreground max-w-xs">
                        Binary or media file cannot be rendered as text. Use <code>open_file</code> to view it in your OS app.
                      </p>
                    </div>
                  ) : panelState.path?.toLowerCase().endsWith(".html") || panelState.path?.toLowerCase().endsWith(".htm") ? (
                    <iframe
                      srcDoc={panelFileContent}
                      title={panelState.title}
                      sandbox="allow-scripts"
                      className="flex-1 w-full rounded-lg border border-border bg-background min-h-[360px]"
                    />
                  ) : (
                    <pre className="flex-1 overflow-auto rounded-lg border border-border bg-background p-3 text-xs font-mono leading-5 whitespace-pre">
                      {panelFileContent}
                    </pre>
                  )}
                </div>
              )
            ) : null}

            {/* GOALS */}
            {tab === "goals" ? (
              <div className="space-y-4">
                <form onSubmit={(e) => void addGoal(e)} className="rounded-lg border border-border bg-card p-3 space-y-2">
                  <div className="flex gap-2">
                    <Input
                      value={goalTitle}
                      onChange={(e) => setGoalTitle(e.target.value)}
                      placeholder="Add a workspace goal..."
                      className="h-8 text-xs"
                    />
                    <Button type="submit" size="sm" className="h-8 shrink-0" disabled={!goalTitle.trim()}>
                      <Plus className="h-3.5 w-3.5" />
                      Add
                    </Button>
                  </div>
                  <Input
                    value={goalNote}
                    onChange={(e) => setGoalNote(e.target.value)}
                    placeholder="Optional note or acceptance criteria..."
                    className="h-7 text-[11px]"
                  />
                </form>

                {goals.length === 0 ? (
                  <div className="flex flex-col items-center justify-center text-center gap-2 py-10 px-6">
                    <Target className="h-6 w-6 text-muted-foreground" />
                    <div className="text-sm font-medium">No goals yet</div>
                    <p className="text-xs text-muted-foreground max-w-xs">
                      Add goals here or let MCP clients track progress via <code>add_goal</code>, <code>update_goal</code>, <code>complete_goal</code>, and <code>list_goals</code>.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {goals.map((g) => (
                      <div
                        key={g.id}
                        className={cn(
                          "flex items-start justify-between gap-3 rounded-lg border p-3 transition-colors",
                          g.status === "completed" ? "border-border/60 bg-card/40 opacity-75" : "border-border bg-card",
                        )}
                      >
                        <button
                          onClick={() => void toggleGoal(g)}
                          className="flex items-start gap-2.5 text-left min-w-0 flex-1 cursor-pointer"
                          title={g.status === "completed" ? "Reopen goal" : "Mark completed"}
                        >
                          <CheckCircle2
                            className={cn(
                              "h-4 w-4 mt-0.5 shrink-0",
                              g.status === "completed" ? "text-success" : "text-muted-foreground/60",
                            )}
                          />
                          <div className="min-w-0 space-y-0.5">
                            <div
                              className={cn(
                                "text-xs font-medium",
                                g.status === "completed" && "line-through text-muted-foreground",
                              )}
                            >
                              {g.title}
                            </div>
                            {g.note ? <p className="text-[11px] text-muted-foreground whitespace-pre-wrap">{g.note}</p> : null}
                            <div className="flex items-center gap-2 pt-0.5">
                              <Badge variant="outline" className="text-[9px] font-mono">
                                r{g.revision}
                              </Badge>
                              <span className="text-[10px] font-mono text-muted-foreground">{fmtTime(g.updatedAt)}</span>
                            </div>
                          </div>
                        </button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7 shrink-0"
                          title="Delete goal"
                          onClick={() => void deleteGoal(g)}
                        >
                          <Trash2 className="h-3.5 w-3.5 text-destructive" />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </Panel>
      </Group>

      {/* File Preview Dialog */}
      <Dialog
        open={!!preview}
        onClose={() => setPreview(null)}
        title={preview?.path ?? ""}
        description={preview ? fmtBytes(preview.size) : undefined}
        className="max-w-4xl"
      >
        <pre className="max-h-[70vh] overflow-auto rounded-md border border-border bg-background p-3 text-xs font-mono leading-5 whitespace-pre">
          {preview?.content ?? ""}
        </pre>
      </Dialog>

      <ConnectClientModal open={connectOpen} repo={repo} onClose={() => setConnectOpen(false)} />
    </div>
  );
}
