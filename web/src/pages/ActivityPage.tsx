import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "wouter";
import {
  Activity,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileDiff,
  FileText,
  ListFilter,
  Pause,
  Play,
  RefreshCw,
  Search,
  Terminal,
  Trash2,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";
import {
  api,
  subscribeGlobalEvents,
  type ActiveCall,
  type AdminState,
  type AuditItem,
  type DiffEvent,
  type DiffEventSummary,
  type EventHistoryMeta,
  type EventPageResult,
  type GlobalEventsSnapshot,
  type GlobalToolsResponse,
  type OutputEvent,
  type OutputEventSummary,
  type ToolEvent,
} from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { cn, fmtBytes, fmtDateTime, fmtDuration, fmtTime } from "@/lib/utils";

type ActivityTab = "live" | "outputs" | "diffs" | "history";

function prependUnique<T extends { id: string }>(prev: T[], item: T, cap: number): T[] {
  const deduped = prev.filter((x) => x.id !== item.id);
  const effectiveCap = Math.max(cap, prev.length + 1);
  return [item, ...deduped].slice(0, effectiveCap);
}

function appendUnique<T extends { id: string }>(prev: T[], items: T[]): T[] {
  const seen = new Set(prev.map((x) => x.id));
  const out = [...prev];
  for (const item of items) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

export function ActivityPage({ state }: { state: AdminState | null }) {
  const [tab, setTab] = useState<ActivityTab>("live");
  const [historyMode, setHistoryMode] = useState<"table" | "raw">("table");
  const [paused, setPaused] = useState(false);
  const pausedRef = useRef(false);
  pausedRef.current = paused;

  // Live global state (summaries only for outputs/diffs)
  const [sseConnected, setSseConnected] = useState(false);
  const [activeCalls, setActiveCalls] = useState<ActiveCall[]>([]);
  const [liveTools, setLiveTools] = useState<ToolEvent[]>([]);
  const [outputs, setOutputs] = useState<OutputEventSummary[]>([]);
  const [diffs, setDiffs] = useState<DiffEventSummary[]>([]);
  const [meta, setMeta] = useState<EventHistoryMeta | null>(null);
  const [hasMore, setHasMore] = useState<{ tools: boolean; outputs: boolean; diffs: boolean }>({
    tools: false,
    outputs: false,
    diffs: false,
  });
  const [loadingMore, setLoadingMore] = useState<"tool" | "output" | "diff" | null>(null);
  const maxItemsPerRepoRef = useRef(state?.config.limits.eventMaxItemsPerRepo ?? 500);
  maxItemsPerRepoRef.current = meta?.maxItemsPerRepo ?? state?.config.limits.eventMaxItemsPerRepo ?? 500;

  // On-demand expanded details (collapsed by default)
  const [expandedOutputs, setExpandedOutputs] = useState<Set<string>>(() => new Set());
  const [expandedDiffs, setExpandedDiffs] = useState<Set<string>>(() => new Set());
  const [outputDetails, setOutputDetails] = useState<Record<string, OutputEvent | "loading" | "missing">>({});
  const [diffDetails, setDiffDetails] = useState<Record<string, DiffEvent | "loading" | "missing">>({});

  // Persistent audit.jsonl history tab
  const [historyItems, setHistoryItems] = useState<AuditItem[]>([]);
  const [rawLog, setRawLog] = useState("");
  const [selectedHistory, setSelectedHistory] = useState<AuditItem | null>(null);
  const [selectedTool, setSelectedTool] = useState<ToolEvent | null>(null);
  const [clearOpen, setClearOpen] = useState(false);

  // Shared filters
  const [repoFilter, setRepoFilter] = useState("");
  const [toolFilter, setToolFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [query, setQuery] = useState("");
  const [toolNames, setToolNames] = useState<string[]>([]);

  useEffect(() => {
    void api<GlobalToolsResponse>("/api/admin/tools")
      .then((res) => setToolNames(res.tools.map((t) => t.name)))
      .catch(() => {});
  }, [state?.instanceId]);

  const applySnapshot = useCallback((snap: GlobalEventsSnapshot) => {
    setActiveCalls(snap.active ?? []);
    setLiveTools(snap.tools ?? []);
    setOutputs(snap.outputs ?? []);
    setDiffs(snap.diffs ?? []);
    if (snap.meta) {
      setMeta(snap.meta);
      setHasMore(snap.meta.hasMore);
    }
  }, []);

  const loadSnapshot = useCallback(async () => {
    try {
      const snap = await api<GlobalEventsSnapshot & { ok?: boolean }>("/api/admin/events/snapshot");
      applySnapshot(snap);
    } catch {
      // keep previous snapshot on transient failure
    }
  }, [applySnapshot]);

  const loadHistory = useCallback(async () => {
    try {
      const qs = new URLSearchParams();
      if (repoFilter) qs.set("repoId", repoFilter);
      if (toolFilter) qs.set("tool", toolFilter);
      if (statusFilter) qs.set("ok", statusFilter);
      if (query.trim()) qs.set("q", query.trim());
      qs.set("limit", "300");
      const [act, raw] = await Promise.all([
        api<{ items: AuditItem[] }>(`/api/admin/activity?${qs.toString()}`),
        api<{ tail: string }>("/api/admin/logs"),
      ]);
      setHistoryItems(act.items);
      setRawLog(raw.tail);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load activity");
    }
  }, [repoFilter, toolFilter, statusFilter, query]);

  // Global SSE live feed (auto-reconnects with backoff inside subscribeGlobalEvents)
  useEffect(() => {
    if (paused) {
      setSseConnected(false);
      return;
    }
    const stop = subscribeGlobalEvents(
      (evt) => {
        if (pausedRef.current) return;
        if (evt.type === "snapshot") {
          applySnapshot(evt);
        } else if (evt.type === "active") {
          setActiveCalls(evt.active);
        } else if (evt.type === "tool") {
          setLiveTools((prev) => prependUnique(prev, evt.item, maxItemsPerRepoRef.current));
        } else if (evt.type === "output") {
          setOutputs((prev) => prependUnique(prev, evt.item, maxItemsPerRepoRef.current));
        } else if (evt.type === "diff") {
          setDiffs((prev) => prependUnique(prev, evt.item, maxItemsPerRepoRef.current));
        }
      },
      (connected) => {
        setSseConnected(connected);
      },
    );
    return () => {
      stop();
      setSseConnected(false);
    };
  }, [paused, applySnapshot]);

  // 3-second polling fallback whenever live feed is active but SSE is disconnected
  useEffect(() => {
    if (paused || sseConnected) return;
    const id = setInterval(() => {
      if (document.visibilityState === "visible") {
        void loadSnapshot();
      }
    }, 3000);
    return () => clearInterval(id);
  }, [paused, sseConnected, loadSnapshot]);

  // Prune cached full details once rows age out of the capped live lists
  useEffect(() => {
    const keep = new Set(outputs.map((o) => o.id));
    setOutputDetails((prev) => {
      let changed = false;
      const next: typeof prev = {};
      for (const [k, v] of Object.entries(prev)) {
        if (keep.has(k)) next[k] = v;
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [outputs]);

  useEffect(() => {
    const keep = new Set(diffs.map((d) => d.id));
    setDiffDetails((prev) => {
      let changed = false;
      const next: typeof prev = {};
      for (const [k, v] of Object.entries(prev)) {
        if (keep.has(k)) next[k] = v;
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [diffs]);

  // Load persisted history lazily only when History tab is active
  useEffect(() => {
    if (tab !== "history") return;
    void loadHistory();
  }, [tab, loadHistory]);

  const toggleOutput = async (id: string) => {
    setExpandedOutputs((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    if (outputDetails[id]) return;
    setOutputDetails((prev) => ({ ...prev, [id]: "loading" }));
    try {
      const res = await api<{ ok: boolean; item: OutputEvent }>(
        `/api/admin/events/detail?type=output&id=${encodeURIComponent(id)}`,
      );
      setOutputDetails((prev) => ({ ...prev, [id]: res.item }));
    } catch {
      setOutputDetails((prev) => ({ ...prev, [id]: "missing" }));
    }
  };

  const toggleDiff = async (id: string) => {
    setExpandedDiffs((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    if (diffDetails[id]) return;
    setDiffDetails((prev) => ({ ...prev, [id]: "loading" }));
    try {
      const res = await api<{ ok: boolean; item: DiffEvent }>(
        `/api/admin/events/detail?type=diff&id=${encodeURIComponent(id)}`,
      );
      setDiffDetails((prev) => ({ ...prev, [id]: res.item }));
    } catch {
      setDiffDetails((prev) => ({ ...prev, [id]: "missing" }));
    }
  };

  const loadOlder = async (kind: "tool" | "output" | "diff") => {
    if (loadingMore) return;
    const list = kind === "tool" ? liveTools : kind === "output" ? outputs : diffs;
    const last = list[list.length - 1];
    if (!last) return;
    setLoadingMore(kind);
    try {
      const qs = new URLSearchParams({
        type: kind,
        beforeTs: last.ts,
        beforeId: last.id,
      });
      if (kind === "tool") {
        const res = await api<EventPageResult<ToolEvent>>(`/api/admin/events/page?${qs.toString()}`);
        setLiveTools((prev) => appendUnique(prev, res.items));
        setHasMore((prev) => ({ ...prev, tools: res.hasMore }));
      } else if (kind === "output") {
        const res = await api<EventPageResult<OutputEventSummary>>(`/api/admin/events/page?${qs.toString()}`);
        setOutputs((prev) => appendUnique(prev, res.items));
        setHasMore((prev) => ({ ...prev, outputs: res.hasMore }));
      } else {
        const res = await api<EventPageResult<DiffEventSummary>>(`/api/admin/events/page?${qs.toString()}`);
        setDiffs((prev) => appendUnique(prev, res.items));
        setHasMore((prev) => ({ ...prev, diffs: res.hasMore }));
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load older items");
    } finally {
      setLoadingMore(null);
    }
  };

  const clearLogs = async () => {
    try {
      await api("/api/admin/logs/clear", { method: "POST" });
      toast.success("Audit log rotated to audit.1.jsonl");
      void loadHistory();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Clear failed");
    }
  };

  const qLower = query.trim().toLowerCase();

  const filteredActive = useMemo(
    () =>
      activeCalls.filter((c) => {
        if (repoFilter && c.repoId !== repoFilter) return false;
        if (toolFilter && c.tool !== toolFilter) return false;
        if (qLower && !`${c.repoId} ${c.tool} ${c.summary}`.toLowerCase().includes(qLower)) return false;
        return true;
      }),
    [activeCalls, repoFilter, toolFilter, qLower],
  );

  const filteredTools = useMemo(
    () =>
      liveTools.filter((item) => {
        if (repoFilter && item.repoId !== repoFilter) return false;
        if (toolFilter && item.tool !== toolFilter) return false;
        if (statusFilter === "true" && !item.ok) return false;
        if (statusFilter === "false" && item.ok) return false;
        if (qLower) {
          const hay = `${item.repoId} ${item.tool} ${item.summary} ${item.error ?? ""} ${item.requestId}`.toLowerCase();
          if (!hay.includes(qLower)) return false;
        }
        return true;
      }),
    [liveTools, repoFilter, toolFilter, statusFilter, qLower],
  );

  const filteredOutputs = useMemo(
    () =>
      outputs.filter((o) => {
        if (repoFilter && o.repoId !== repoFilter) return false;
        if (statusFilter === "true" && (o.exitCode !== 0 || o.timedOut)) return false;
        if (statusFilter === "false" && o.exitCode === 0 && !o.timedOut) return false;
        if (qLower && !`${o.repoId} ${o.command} ${o.cwd}`.toLowerCase().includes(qLower)) return false;
        return true;
      }),
    [outputs, repoFilter, statusFilter, qLower],
  );

  const filteredDiffs = useMemo(
    () =>
      diffs.filter((d) => {
        if (repoFilter && d.repoId !== repoFilter) return false;
        if (qLower && !`${d.repoId} ${d.path} ${d.action}`.toLowerCase().includes(qLower)) return false;
        return true;
      }),
    [diffs, repoFilter, qLower],
  );

  const kpiSource = tab === "history" ? historyItems : filteredTools;
  const okCount = kpiSource.filter((i) => i.ok).length;
  const failCount = kpiSource.length - okCount;
  const avgMs =
    kpiSource.length > 0
      ? Math.round(kpiSource.reduce((a, b) => a + (b.durationMs ?? 0), 0) / kpiSource.length)
      : 0;

  const tabs: Array<{ id: ActivityTab; label: string; count: number; icon: typeof Activity }> = [
    { id: "live", label: "Live Tools", count: filteredTools.length, icon: Activity },
    { id: "outputs", label: "Outputs", count: filteredOutputs.length, icon: Terminal },
    { id: "diffs", label: "Diffs", count: filteredDiffs.length, icon: FileDiff },
    { id: "history", label: "History", count: historyItems.length, icon: FileText },
  ];

  const feedStatusBadge = paused ? (
    <Badge variant="outline">Paused</Badge>
  ) : sseConnected ? (
    <Badge variant="success">Live (SSE)</Badge>
  ) : (
    <Badge variant="warning">Polling (3s)</Badge>
  );

  return (
    <div className="p-4 sm:p-6 max-w-6xl mx-auto space-y-4">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h1 className="text-xl font-semibold tracking-tight">Activity</h1>
            {feedStatusBadge}
          </div>
          <p className="text-xs text-muted-foreground mt-0.5">
            Live tool calls, outputs, diffs, and persisted history across all repositories (up to{" "}
            {meta?.retentionDays ?? state?.config.limits.eventRetentionDays ?? 7} days, limited by size
            {meta?.evictedBySize ? " — oldest items trimmed to stay within budget" : ""}).
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <Button variant={paused ? "default" : "outline"} size="sm" onClick={() => setPaused((p) => !p)}>
            {paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
            {paused ? "Resume" : "Pause"}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void loadSnapshot();
              if (tab === "history") void loadHistory();
            }}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
          {tab === "history" ? (
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setHistoryMode(historyMode === "table" ? "raw" : "table")}
              >
                {historyMode === "table" ? <FileText className="h-3.5 w-3.5" /> : <ListFilter className="h-3.5 w-3.5" />}
                {historyMode === "table" ? "Raw JSONL" : "Table"}
              </Button>
              <Button variant="destructive" size="sm" onClick={() => setClearOpen(true)}>
                <Trash2 className="h-3.5 w-3.5" />
                Clear
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {/* Running now strip (responsive down to ~400px) */}
      <Card className="p-3">
        <div className="flex items-center justify-between gap-2 mb-2">
          <div className="flex items-center gap-2 text-xs font-medium">
            <span
              className={cn(
                "h-2 w-2 rounded-full shrink-0",
                filteredActive.length > 0 ? "bg-success animate-pulse" : "bg-muted-foreground/40",
              )}
            />
            <span>Running now</span>
            <Badge variant="outline" className="tabular-nums">
              {filteredActive.length}
            </Badge>
          </div>
        </div>
        {filteredActive.length === 0 ? (
          <div className="text-xs text-muted-foreground">No active tool calls across repositories.</div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {filteredActive.map((call) => (
              <Link
                key={call.id}
                href={`/admin/repos/${encodeURIComponent(call.repoId)}`}
                className="flex items-center gap-1.5 rounded-md border border-border bg-secondary/40 px-2 py-1 text-xs hover:bg-accent transition-colors min-w-0 max-w-full"
              >
                <Badge variant="outline" className="shrink-0">
                  {call.repoId}
                </Badge>
                <span className="font-mono font-medium shrink-0">{call.tool}</span>
                {call.summary ? (
                  <span className="text-muted-foreground truncate min-w-0">{call.summary}</span>
                ) : null}
              </Link>
            ))}
          </div>
        )}
      </Card>

      {/* KPIs */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Card>
          <CardHeader className="pb-1"><CardDescription>Showing</CardDescription></CardHeader>
          <CardContent><div className="text-2xl font-semibold tabular-nums">{kpiSource.length}</div></CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1"><CardDescription>Succeeded</CardDescription></CardHeader>
          <CardContent><div className="text-2xl font-semibold text-success tabular-nums">{okCount}</div></CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1"><CardDescription>Failed</CardDescription></CardHeader>
          <CardContent><div className="text-2xl font-semibold text-destructive tabular-nums">{failCount}</div></CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1"><CardDescription>Avg latency</CardDescription></CardHeader>
          <CardContent><div className="text-2xl font-semibold tabular-nums">{fmtDuration(avgMs)}</div></CardContent>
        </Card>
      </div>

      {/* Filters */}
      <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
        <div className="relative sm:col-span-2">
          <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search summary, command, path, error..."
            className="pl-8 text-xs"
          />
        </div>
        <Select
          value={repoFilter}
          onValueChange={setRepoFilter}
          className="text-xs"
          ariaLabel="Filter by repository"
          options={[
            { value: "", label: "All repos" },
            ...(state?.repos ?? []).map((r) => ({ value: r.id, label: `${r.name} (${r.id})` })),
          ]}
        />
        <div className="flex gap-2">
          <Select
            value={toolFilter}
            onValueChange={setToolFilter}
            className="text-xs"
            ariaLabel="Filter by tool"
            options={[
              { value: "", label: "All tools" },
              ...toolNames.map((t) => ({ value: t, label: t })),
            ]}
          />
          <Select
            value={statusFilter}
            onValueChange={setStatusFilter}
            className="text-xs"
            ariaLabel="Filter by status"
            options={[
              { value: "", label: "All" },
              { value: "true", label: "OK" },
              { value: "false", label: "Fail" },
            ]}
          />
        </div>
      </div>

      {/* Scrollable Tabs (works cleanly down to ~400px) */}
      <div className="flex items-center gap-1 border-b border-border overflow-x-auto">
        {tabs.map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={cn(
                "relative inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer",
                active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" />
              <span>{t.label}</span>
              <span className="text-xs font-mono tabular-nums text-muted-foreground">({t.count})</span>
              {active ? <span className="absolute inset-x-0 bottom-0 h-0.5 bg-primary" /> : null}
            </button>
          );
        })}
      </div>

      {/* LIVE TOOLS TAB */}
      {tab === "live" ? (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="bg-secondary/40 hover:bg-secondary/40">
                  <TableHead>Time</TableHead>
                  <TableHead>Repo</TableHead>
                  <TableHead>Tool</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Summary</TableHead>
                  <TableHead className="text-right">Duration</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredTools.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6} className="px-4 py-10 text-center text-muted-foreground">
                      No live tool calls yet.
                    </TableCell>
                  </TableRow>
                ) : (
                  filteredTools.map((item) => (
                    <TableRow key={item.id} onClick={() => setSelectedTool(item)} className="cursor-pointer">
                      <TableCell className="font-mono text-xs text-muted-foreground whitespace-nowrap tabular-nums">
                        {fmtTime(item.ts)}
                      </TableCell>
                      <TableCell>
                        <Link
                          href={`/admin/repos/${encodeURIComponent(item.repoId)}`}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <Badge variant="outline">{item.repoId}</Badge>
                        </Link>
                      </TableCell>
                      <TableCell className="font-mono text-xs font-medium whitespace-nowrap">{item.tool}</TableCell>
                      <TableCell>
                        {item.ok ? (
                          <Badge variant="success"><CheckCircle2 className="h-3 w-3" /> ok</Badge>
                        ) : (
                          <Badge variant="destructive"><XCircle className="h-3 w-3" /> fail</Badge>
                        )}
                      </TableCell>
                      <TableCell className="text-muted-foreground max-w-md truncate">
                        {item.summary || item.error || "-"}
                      </TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground text-right whitespace-nowrap tabular-nums">
                        {fmtDuration(item.durationMs)}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
          {hasMore.tools ? (
            <div className="border-t border-border p-2.5 flex justify-center">
              <Button
                variant="outline"
                size="sm"
                disabled={loadingMore === "tool"}
                onClick={() => void loadOlder("tool")}
              >
                {loadingMore === "tool" ? "Loading..." : "Load older tool calls"}
              </Button>
            </div>
          ) : null}
        </Card>
      ) : null}

      {/* OUTPUTS TAB (collapsed by default, loads full output on demand) */}
      {tab === "outputs" ? (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="bg-secondary/40 hover:bg-secondary/40">
                  <TableHead className="w-8" />
                  <TableHead>Time</TableHead>
                  <TableHead>Repo</TableHead>
                  <TableHead>Command</TableHead>
                  <TableHead>Exit</TableHead>
                  <TableHead className="text-right">Size</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredOutputs.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6} className="px-4 py-10 text-center text-muted-foreground">
                      No command outputs recorded yet.
                    </TableCell>
                  </TableRow>
                ) : (
                  filteredOutputs.map((out) => {
                    const isOpen = expandedOutputs.has(out.id);
                    const detail = outputDetails[out.id];
                    const ok = out.exitCode === 0 && !out.timedOut;
                    return (
                      <Fragment key={out.id}>
                        <TableRow onClick={() => void toggleOutput(out.id)} className="cursor-pointer">
                          <TableCell className="pr-0">
                            {isOpen ? (
                              <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                            )}
                          </TableCell>
                          <TableCell className="font-mono text-xs text-muted-foreground whitespace-nowrap tabular-nums">
                            {fmtTime(out.ts)}
                          </TableCell>
                          <TableCell>
                            <Badge variant="outline">{out.repoId}</Badge>
                          </TableCell>
                          <TableCell className="font-mono text-xs max-w-md truncate">{out.command}</TableCell>
                          <TableCell>
                            <Badge variant={ok ? "success" : "destructive"}>
                              {out.timedOut ? "timeout" : out.exitCode === null ? "-" : `exit ${out.exitCode}`}
                            </Badge>
                          </TableCell>
                          <TableCell className="font-mono text-xs text-muted-foreground text-right whitespace-nowrap tabular-nums">
                            {fmtBytes(out.stdoutBytes + out.stderrBytes)}
                          </TableCell>
                        </TableRow>
                        {isOpen ? (
                          <TableRow className="bg-secondary/20 hover:bg-secondary/20">
                            <TableCell colSpan={6} className="p-3">
                              {detail === "loading" || !detail ? (
                                <div className="text-xs text-muted-foreground">Loading output...</div>
                              ) : detail === "missing" ? (
                                <div className="text-xs text-muted-foreground">
                                  Output detail is no longer available (aged out or trimmed by size limit).
                                </div>
                              ) : (
                                <div className="space-y-2 text-xs">
                                  <div className="flex items-center gap-2 flex-wrap text-muted-foreground">
                                    <span className="font-mono">cwd: {detail.cwd || "."}</span>
                                    <span className="font-mono tabular-nums">{fmtDuration(detail.durationMs)}</span>
                                    {detail.overflow ? <Badge variant="warning">truncated</Badge> : null}
                                  </div>
                                  {detail.stdout ? (
                                    <pre className="max-h-72 overflow-auto rounded-md border border-border bg-background p-2 font-mono whitespace-pre-wrap break-words">
                                      {detail.stdout}
                                    </pre>
                                  ) : null}
                                  {detail.stderr ? (
                                    <pre className="max-h-72 overflow-auto rounded-md border border-destructive/30 bg-destructive/10 p-2 font-mono text-destructive whitespace-pre-wrap break-words">
                                      {detail.stderr}
                                    </pre>
                                  ) : null}
                                  {!detail.stdout && !detail.stderr ? (
                                    <div className="text-muted-foreground">(no output)</div>
                                  ) : null}
                                </div>
                              )}
                            </TableCell>
                          </TableRow>
                        ) : null}
                      </Fragment>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </div>
          {hasMore.outputs ? (
            <div className="border-t border-border p-2.5 flex justify-center">
              <Button
                variant="outline"
                size="sm"
                disabled={loadingMore === "output"}
                onClick={() => void loadOlder("output")}
              >
                {loadingMore === "output" ? "Loading..." : "Load older outputs"}
              </Button>
            </div>
          ) : null}
        </Card>
      ) : null}

      {/* DIFFS TAB (collapsed by default, loads full diff on demand) */}
      {tab === "diffs" ? (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="bg-secondary/40 hover:bg-secondary/40">
                  <TableHead className="w-8" />
                  <TableHead>Time</TableHead>
                  <TableHead>Repo</TableHead>
                  <TableHead>File</TableHead>
                  <TableHead>Action</TableHead>
                  <TableHead className="text-right">Diff Size</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredDiffs.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6} className="px-4 py-10 text-center text-muted-foreground">
                      No file diffs recorded yet.
                    </TableCell>
                  </TableRow>
                ) : (
                  filteredDiffs.map((d) => {
                    const isOpen = expandedDiffs.has(d.id);
                    const detail = diffDetails[d.id];
                    return (
                      <Fragment key={d.id}>
                        <TableRow onClick={() => void toggleDiff(d.id)} className="cursor-pointer">
                          <TableCell className="pr-0">
                            {isOpen ? (
                              <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                            )}
                          </TableCell>
                          <TableCell className="font-mono text-xs text-muted-foreground whitespace-nowrap tabular-nums">
                            {fmtTime(d.ts)}
                          </TableCell>
                          <TableCell>
                            <Badge variant="outline">{d.repoId}</Badge>
                          </TableCell>
                          <TableCell className="font-mono text-xs max-w-md truncate">{d.path}</TableCell>
                          <TableCell>
                            <Badge variant="outline">{d.action}</Badge>
                          </TableCell>
                          <TableCell className="font-mono text-xs text-muted-foreground text-right whitespace-nowrap tabular-nums">
                            {fmtBytes(d.diffBytes)}
                          </TableCell>
                        </TableRow>
                        {isOpen ? (
                          <TableRow className="bg-secondary/20 hover:bg-secondary/20">
                            <TableCell colSpan={6} className="p-3">
                              {detail === "loading" || !detail ? (
                                <div className="text-xs text-muted-foreground">Loading diff...</div>
                              ) : detail === "missing" ? (
                                <div className="text-xs text-muted-foreground">
                                  Diff detail is no longer available (aged out or trimmed by size limit).
                                </div>
                              ) : (
                                <pre className="max-h-96 overflow-auto rounded-md border border-border bg-background p-2 text-xs font-mono whitespace-pre-wrap break-words">
                                  {detail.diff || "(empty diff)"}
                                </pre>
                              )}
                            </TableCell>
                          </TableRow>
                        ) : null}
                      </Fragment>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </div>
          {hasMore.diffs ? (
            <div className="border-t border-border p-2.5 flex justify-center">
              <Button
                variant="outline"
                size="sm"
                disabled={loadingMore === "diff"}
                onClick={() => void loadOlder("diff")}
              >
                {loadingMore === "diff" ? "Loading..." : "Load older diffs"}
              </Button>
            </div>
          ) : null}
        </Card>
      ) : null}

      {/* HISTORY TAB (persisted audit.jsonl) */}
      {tab === "history" ? (
        historyMode === "raw" ? (
          <Card className="p-3">
            <pre className="max-h-96 overflow-auto text-xs font-mono whitespace-pre-wrap break-words">
              {rawLog || "(empty)"}
            </pre>
          </Card>
        ) : (
          <Card className="overflow-hidden">
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow className="bg-secondary/40 hover:bg-secondary/40">
                    <TableHead>Time</TableHead>
                    <TableHead>Repo</TableHead>
                    <TableHead>Tool</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Summary</TableHead>
                    <TableHead className="text-right">Duration</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {historyItems.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={6} className="px-4 py-10 text-center text-muted-foreground">
                        No matching tool calls found.
                      </TableCell>
                    </TableRow>
                  ) : (
                    historyItems.map((item, idx) => (
                      <TableRow
                        key={`${item.requestId}-${idx}`}
                        onClick={() => setSelectedHistory(item)}
                        className="cursor-pointer"
                      >
                        <TableCell className="font-mono text-xs text-muted-foreground whitespace-nowrap tabular-nums">
                          {fmtTime(item.ts)}
                        </TableCell>
                        <TableCell>
                          <Badge variant="outline">{item.repoId ?? "-"}</Badge>
                        </TableCell>
                        <TableCell className="font-mono text-xs font-medium">{item.tool ?? item.event}</TableCell>
                        <TableCell>
                          {item.ok ? (
                            <Badge variant="success"><CheckCircle2 className="h-3 w-3" /> ok</Badge>
                          ) : (
                            <Badge variant="destructive"><XCircle className="h-3 w-3" /> fail</Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-muted-foreground max-w-md truncate">
                          {item.summary || item.error || "-"}
                        </TableCell>
                        <TableCell className="font-mono text-xs text-muted-foreground text-right whitespace-nowrap tabular-nums">
                          {fmtDuration(item.durationMs)}
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
          </Card>
        )
      ) : null}

      <Dialog
        open={!!selectedTool}
        onClose={() => setSelectedTool(null)}
        title={selectedTool ? `${selectedTool.tool} — ${selectedTool.repoId}` : ""}
        description={selectedTool ? fmtDateTime(selectedTool.ts) : undefined}
      >
        {selectedTool ? (
          <div className="space-y-3 text-xs">
            <div className="flex items-center gap-2 flex-wrap">
              <Badge variant={selectedTool.ok ? "success" : "destructive"}>
                {selectedTool.ok ? "Succeeded" : "Failed"}
              </Badge>
              <span className="font-mono text-muted-foreground">{fmtDuration(selectedTool.durationMs)}</span>
              <span className="font-mono text-muted-foreground ml-auto">{selectedTool.requestId}</span>
            </div>
            {selectedTool.summary ? (
              <div>
                <div className="text-xs font-medium text-muted-foreground mb-1">Summary</div>
                <pre className="rounded-md border border-border bg-background p-2 font-mono whitespace-pre-wrap">
                  {selectedTool.summary}
                </pre>
              </div>
            ) : null}
            {selectedTool.error ? (
              <div>
                <div className="text-xs font-medium text-destructive mb-1">Error</div>
                <pre className="rounded-md border border-destructive/30 bg-destructive/10 p-2 font-mono text-destructive whitespace-pre-wrap">
                  {selectedTool.error}
                </pre>
              </div>
            ) : null}
          </div>
        ) : null}
      </Dialog>

      <Dialog
        open={!!selectedHistory}
        onClose={() => setSelectedHistory(null)}
        title={selectedHistory ? `${selectedHistory.tool ?? selectedHistory.event} — ${selectedHistory.repoId ?? ""}` : ""}
        description={selectedHistory ? fmtDateTime(selectedHistory.ts) : undefined}
      >
        {selectedHistory ? (
          <div className="space-y-3 text-xs">
            <div className="flex items-center gap-2 flex-wrap">
              <Badge variant={selectedHistory.ok ? "success" : "destructive"}>
                {selectedHistory.ok ? "Succeeded" : "Failed"}
              </Badge>
              <span className="font-mono text-muted-foreground">{fmtDuration(selectedHistory.durationMs)}</span>
              <span className="font-mono text-muted-foreground ml-auto">{selectedHistory.requestId}</span>
            </div>
            {selectedHistory.summary ? (
              <div>
                <div className="text-xs font-medium text-muted-foreground mb-1">Summary</div>
                <pre className="rounded-md border border-border bg-background p-2 font-mono whitespace-pre-wrap">
                  {selectedHistory.summary}
                </pre>
              </div>
            ) : null}
            {selectedHistory.error ? (
              <div>
                <div className="text-xs font-medium text-destructive mb-1">Error</div>
                <pre className="rounded-md border border-destructive/30 bg-destructive/10 p-2 font-mono text-destructive whitespace-pre-wrap">
                  {selectedHistory.error}
                </pre>
              </div>
            ) : null}
            <pre className="rounded-md border border-border bg-background p-2 text-xs font-mono overflow-auto">
              {JSON.stringify(selectedHistory, null, 2)}
            </pre>
          </div>
        ) : null}
      </Dialog>

      <ConfirmDialog
        open={clearOpen}
        title="Rotate & clear audit log?"
        description="Current audit.jsonl will be rotated to audit.1.jsonl and a fresh empty audit.jsonl will be created."
        confirmLabel="Clear log"
        destructive
        onClose={() => setClearOpen(false)}
        onConfirm={clearLogs}
      />
    </div>
  );
}
