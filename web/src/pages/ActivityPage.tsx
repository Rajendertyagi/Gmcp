import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  Radio,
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
  type ActivityQueryResponse,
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
import { PAGE_GRID_CLASS } from "@/components/layout/layout-contract";
import { PageContainer, PageHeader } from "@/components/layout/page-layout";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ConfirmDialog, FileConflictDialog } from "@/components/ui/dialog";
import { isConflictError, probeRepoFileState, revertRepoSnapshotApi } from "@/lib/api/files";
import {
  ActiveCallsList,
  appendUniqueEvents,
  DiffEventsList,
  OutputEventsList,
  prependUniqueEvent,
  RepoBadgeLink,
  ToolCallsList,
  UnderlineTabBar,
  type UnderlineTabItem,
} from "@/components/event-feeds";
import { fmtBytes, fmtDateTime, fmtDuration, fmtTime } from "@/lib/utils";

type ActivityTab = "tools" | "active" | "outputs" | "diffs" | "history";

export function ActivityPage({ state }: { state: AdminState | null }) {
  const [tab, setTab] = useState<ActivityTab>("tools");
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
  const [repoHasMore, setRepoHasMore] = useState<
    Record<string, { tools?: boolean; outputs?: boolean; diffs?: boolean }>
  >({});
  const [loadingMore, setLoadingMore] = useState<"tool" | "output" | "diff" | null>(null);
  const historyReqSeqRef = useRef(0);

  const liveGlobalCapRef = useRef(500);
  const repoCount = Math.max(1, state?.repos.length ?? 1);
  liveGlobalCapRef.current =
    (meta?.maxItemsPerRepo ?? state?.config.limits.eventMaxItemsPerRepo ?? 500) * repoCount;

  // On-demand expanded details (all inline, collapsed by default)
  const [expandedToolId, setExpandedToolId] = useState<string | null>(null);
  const [expandedHistoryKey, setExpandedHistoryKey] = useState<string | null>(null);
  const [expandedOutputs, setExpandedOutputs] = useState<Set<string>>(() => new Set());
  const [expandedDiffs, setExpandedDiffs] = useState<Set<string>>(() => new Set());
  const [outputDetails, setOutputDetails] = useState<Record<string, OutputEvent | "loading" | "missing">>({});
  const [diffDetails, setDiffDetails] = useState<Record<string, DiffEvent | "loading" | "missing">>({});

  // Persistent audit.jsonl history tab
  const [historyItems, setHistoryItems] = useState<AuditItem[]>([]);
  const [historyMeta, setHistoryMeta] = useState<{
    hasMore: boolean;
    truncatedByBytes: boolean;
    oversizedSkippedCount: number;
    searchIncomplete: boolean;
    scanTruncated: boolean;
  }>({
    hasMore: false,
    truncatedByBytes: false,
    oversizedSkippedCount: 0,
    searchIncomplete: false,
    scanTruncated: false,
  });
  const [rawLog, setRawLog] = useState("");
  const [clearOpen, setClearOpen] = useState(false);
  const [revertTarget, setRevertTarget] = useState<DiffEventSummary | null>(null);
  const [revertConflict, setRevertConflict] = useState<DiffEventSummary | null>(null);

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
      setRepoHasMore({});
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

  const activityPageLimit = state?.config.limits.uiActivityPageLimit ?? 300;

  const loadHistory = useCallback(async () => {
    const seq = ++historyReqSeqRef.current;
    try {
      const qs = new URLSearchParams();
      if (repoFilter) qs.set("repoId", repoFilter);
      if (toolFilter) qs.set("tool", toolFilter);
      if (statusFilter) qs.set("ok", statusFilter);
      if (query.trim()) qs.set("q", query.trim());
      qs.set("limit", String(activityPageLimit));
      const [act, raw] = await Promise.all([
        api<ActivityQueryResponse>(`/api/admin/activity?${qs.toString()}`),
        api<{ tail: string }>("/api/admin/logs"),
      ]);
      if (seq !== historyReqSeqRef.current) return;
      setHistoryItems(act.items);
      setHistoryMeta({
        hasMore: Boolean(act.hasMore),
        truncatedByBytes: Boolean(act.truncatedByBytes),
        oversizedSkippedCount: act.oversizedSkippedCount ?? 0,
        searchIncomplete: Boolean(act.searchIncomplete),
        scanTruncated: Boolean(act.scanTruncated),
      });
      setRawLog(raw.tail);
    } catch (err) {
      if (seq !== historyReqSeqRef.current) return;
      toast.error(err instanceof Error ? err.message : "Failed to load activity");
    }
  }, [repoFilter, toolFilter, statusFilter, query, activityPageLimit]);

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
          setLiveTools((prev) => prependUniqueEvent(prev, evt.item, liveGlobalCapRef.current));
        } else if (evt.type === "output") {
          setOutputs((prev) => prependUniqueEvent(prev, evt.item, liveGlobalCapRef.current));
        } else if (evt.type === "diff") {
          setDiffs((prev) => prependUniqueEvent(prev, evt.item, liveGlobalCapRef.current));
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

  // Prune cached full details once rows age out of the live lists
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

  const copyOutput = async (id: string) => {
    const existing = outputDetails[id];
    if (existing && existing !== "loading" && existing !== "missing") {
      void navigator.clipboard.writeText(existing.stdout + (existing.stderr ? `\n${existing.stderr}` : ""));
      toast.success("Output copied");
      return;
    }
    try {
      const res = await api<{ ok: boolean; item: OutputEvent }>(
        `/api/admin/events/detail?type=output&id=${encodeURIComponent(id)}`,
      );
      setOutputDetails((prev) => ({ ...prev, [id]: res.item }));
      void navigator.clipboard.writeText(res.item.stdout + (res.item.stderr ? `\n${res.item.stderr}` : ""));
      toast.success("Output copied");
    } catch {
      toast.error("Output detail is no longer available");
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

  const killPid = async (targetRepoId: string, pid: number) => {
    try {
      const res = await api<{ killed: boolean }>(
        `/api/admin/repos/${encodeURIComponent(targetRepoId)}/cmd/kill`,
        {
          method: "POST",
          body: JSON.stringify({ pid }),
        },
      );
      if (res.killed) toast.success(`Terminated PID ${pid}`);
      else toast.error(`PID ${pid} is no longer running`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Kill failed");
    }
  };

  const executeRevertDiff = async (target: DiffEventSummary, force = false) => {
    if (!target.snapshotId) return;
    try {
      const payload = force
        ? { force: true }
        : await (async () => {
            const state = await probeRepoFileState(target.repoId, target.path);
            return state.exists
              ? { expectedCurrentExists: true, expectedCurrentSha256: state.sha256 }
              : { expectedCurrentExists: false };
          })();
      await revertRepoSnapshotApi(target.repoId, target.snapshotId, payload);
      toast.success(`Reverted ${target.path} in ${target.repoId}`);
    } catch (err) {
      if (isConflictError(err)) {
        setRevertConflict(target);
        return;
      }
      toast.error(err instanceof Error ? err.message : "Revert failed");
    }
  };

  const confirmRevertDiff = async () => {
    const target = revertTarget;
    if (!target?.snapshotId) return;
    await executeRevertDiff(target, false);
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
        if (statusFilter === "true" && (o.exitCode !== 0 || o.timedOut || o.overflow)) return false;
        if (statusFilter === "false" && o.exitCode === 0 && !o.timedOut && !o.overflow) return false;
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

  const activeHasMore = {
    tools: repoFilter ? (repoHasMore[repoFilter]?.tools ?? hasMore.tools) : hasMore.tools,
    outputs: repoFilter ? (repoHasMore[repoFilter]?.outputs ?? hasMore.outputs) : hasMore.outputs,
    diffs: repoFilter ? (repoHasMore[repoFilter]?.diffs ?? hasMore.diffs) : hasMore.diffs,
  };

  const loadOlder = async (kind: "tool" | "output" | "diff") => {
    if (loadingMore) return;
    const targetRepo = repoFilter;
    const baseList = kind === "tool" ? liveTools : kind === "output" ? outputs : diffs;
    const scopedList = targetRepo ? baseList.filter((item) => item.repoId === targetRepo) : baseList;
    const last = scopedList[scopedList.length - 1];
    if (!targetRepo && !last) return;
    setLoadingMore(kind);
    try {
      const qs = new URLSearchParams({ type: kind });
      if (targetRepo) qs.set("repoId", targetRepo);
      if (last) {
        qs.set("beforeTs", last.ts);
        qs.set("beforeId", last.id);
      }
      const key = kind === "tool" ? "tools" : kind === "output" ? "outputs" : "diffs";
      const updateHasMore = (nextMore: boolean) => {
        if (targetRepo) {
          setRepoHasMore((prev) => ({
            ...prev,
            [targetRepo]: { ...prev[targetRepo], [key]: nextMore },
          }));
        } else {
          setHasMore((prev) => ({ ...prev, [key]: nextMore }));
        }
      };
      if (kind === "tool") {
        const res = await api<EventPageResult<ToolEvent>>(`/api/admin/events/page?${qs.toString()}`);
        setLiveTools((prev) => appendUniqueEvents(prev, res.items));
        updateHasMore(res.hasMore);
      } else if (kind === "output") {
        const res = await api<EventPageResult<OutputEventSummary>>(`/api/admin/events/page?${qs.toString()}`);
        setOutputs((prev) => appendUniqueEvents(prev, res.items));
        updateHasMore(res.hasMore);
      } else {
        const res = await api<EventPageResult<DiffEventSummary>>(`/api/admin/events/page?${qs.toString()}`);
        setDiffs((prev) => appendUniqueEvents(prev, res.items));
        updateHasMore(res.hasMore);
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

  // Tab-aware KPI cards so stats always match the currently viewed tab
  const kpiCards = useMemo<
    Array<{ label: string; value: string | number; tone?: "default" | "success" | "destructive" }>
  >(() => {
    if (tab === "active") {
      const withPid = filteredActive.filter((c) => typeof c.pid === "number").length;
      const activeRepos = new Set(filteredActive.map((c) => c.repoId)).size;
      return [
        { label: "Running now", value: filteredActive.length },
        { label: "With PID", value: withPid },
        { label: "Active repos", value: activeRepos },
        { label: "Live tools", value: filteredTools.length },
      ];
    }
    if (tab === "outputs") {
      const okCount = filteredOutputs.filter((o) => o.exitCode === 0 && !o.timedOut && !o.overflow).length;
      const failCount = filteredOutputs.length - okCount;
      const avgMs =
        filteredOutputs.length > 0
          ? Math.round(filteredOutputs.reduce((a, b) => a + (b.durationMs ?? 0), 0) / filteredOutputs.length)
          : 0;
      return [
        { label: "Showing", value: filteredOutputs.length },
        { label: "Exit 0", value: okCount, tone: "success" },
        { label: "Errors / Timeouts", value: failCount, tone: "destructive" },
        { label: "Avg duration", value: fmtDuration(avgMs) },
      ];
    }
    if (tab === "diffs") {
      const edits = filteredDiffs.filter((d) => d.action === "edit").length;
      const writes = filteredDiffs.length - edits;
      const totalBytes = filteredDiffs.reduce((a, b) => a + (b.diffBytes ?? 0), 0);
      return [
        { label: "Showing", value: filteredDiffs.length },
        { label: "Edits", value: edits },
        { label: "Writes", value: writes },
        { label: "Total diff size", value: fmtBytes(totalBytes) },
      ];
    }
    const source = tab === "history" ? historyItems : filteredTools;
    const okCount = source.filter((i) => i.ok).length;
    const failCount = source.length - okCount;
    const avgMs =
      source.length > 0
        ? Math.round(source.reduce((a, b) => a + (b.durationMs ?? 0), 0) / source.length)
        : 0;
    return [
      { label: "Showing", value: source.length },
      { label: "Succeeded", value: okCount, tone: "success" },
      { label: "Failed", value: failCount, tone: "destructive" },
      { label: "Avg latency", value: fmtDuration(avgMs) },
    ];
  }, [tab, filteredActive, filteredTools, filteredOutputs, filteredDiffs, historyItems]);

  const showToolFilter = tab === "tools" || tab === "active" || tab === "history";
  const showStatusFilter = tab === "tools" || tab === "outputs" || tab === "history";

  const tabs: Array<UnderlineTabItem<ActivityTab>> = [
    { id: "tools", label: "Tools", count: filteredTools.length, icon: Activity },
    {
      id: "active",
      label: "Active",
      count: filteredActive.length,
      icon: Radio,
      pulse: filteredActive.length > 0,
    },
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
    <PageContainer variant="fluid">
      <PageHeader
        title="Activity"
        badge={feedStatusBadge}
        description={
          <>
            Live tool calls, active runs, outputs, MCP edit diffs, and persisted history across all repositories (up to{" "}
            {meta?.retentionDays ?? state?.config.limits.eventRetentionDays ?? 7} days, limited by size
            {meta?.evictedBySize ? " — oldest items trimmed to stay within budget" : ""}).
          </>
        }
        actions={
          <>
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
          </>
        }
      />

      {/* Tab-aware KPIs */}
      <div className={PAGE_GRID_CLASS.kpiStrip}>
        {kpiCards.map((kpi) => (
          <Card key={kpi.label}>
            <CardHeader className="pb-1">
              <CardDescription>{kpi.label}</CardDescription>
            </CardHeader>
            <CardContent>
              <div
                className={
                  kpi.tone === "success"
                    ? "text-2xl font-semibold text-success tabular-nums"
                    : kpi.tone === "destructive"
                      ? "text-2xl font-semibold text-destructive tabular-nums"
                      : "text-2xl font-semibold tabular-nums"
                }
              >
                {kpi.value}
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Tab-aware Filters */}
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
        {showToolFilter || showStatusFilter ? (
          <div className="flex gap-2">
            {showToolFilter ? (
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
            ) : null}
            {showStatusFilter ? (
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
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Unified Tabs */}
      <UnderlineTabBar tabs={tabs} activeTab={tab} onSelect={setTab} />

      {/* TOOLS TAB (inline expandable, shared with Repo Workspace) */}
      {tab === "tools" ? (
        <ToolCallsList
          items={filteredTools}
          showRepo
          expandedId={expandedToolId}
          onToggle={(id) => setExpandedToolId((prev) => (prev === id ? null : id))}
          hasMore={activeHasMore.tools}
          loadingMore={loadingMore === "tool"}
          onLoadOlder={() => void loadOlder("tool")}
        />
      ) : null}

      {/* ACTIVE TAB (shared with Repo Workspace, with live ElapsedBadge + PID + Kill) */}
      {tab === "active" ? (
        <ActiveCallsList
          items={filteredActive}
          showRepo
          onKillPid={(targetRepoId, pid) => void killPid(targetRepoId, pid)}
          emptyMessage="No active tool calls across repositories."
        />
      ) : null}

      {/* OUTPUTS TAB (shared with Repo Workspace, inline expandable + Copy) */}
      {tab === "outputs" ? (
        <OutputEventsList
          items={filteredOutputs}
          showRepo
          expandedIds={expandedOutputs}
          details={outputDetails}
          onToggle={(id) => void toggleOutput(id)}
          onCopy={(id) => void copyOutput(id)}
          hasMore={activeHasMore.outputs}
          loadingMore={loadingMore === "output"}
          onLoadOlder={() => void loadOlder("output")}
          emptyMessage="No command outputs recorded yet."
        />
      ) : null}

      {/* DIFFS TAB (shared with Repo Workspace, color DiffViewer + Revert) */}
      {tab === "diffs" ? (
        <DiffEventsList
          items={filteredDiffs}
          showRepo
          expandedIds={expandedDiffs}
          details={diffDetails}
          onToggle={(id) => void toggleDiff(id)}
          onRevert={(d) => setRevertTarget(d)}
          hasMore={activeHasMore.diffs}
          loadingMore={loadingMore === "diff"}
          onLoadOlder={() => void loadOlder("diff")}
          emptyMessage="No MCP file edits or checkpoint diffs recorded yet."
        />
      ) : null}

      {/* HISTORY TAB (persisted audit.jsonl, inline expandable rows) */}
      {tab === "history" ? (
        historyMode === "raw" ? (
          <Card className="p-3">
            <pre className="max-h-96 overflow-auto text-xs font-mono whitespace-pre-wrap break-words">
              {rawLog || "(empty)"}
            </pre>
          </Card>
        ) : (
          <div className="space-y-2">
            {historyMeta.searchIncomplete || historyMeta.oversizedSkippedCount > 0 || historyMeta.truncatedByBytes || historyMeta.scanTruncated ? (
              <div className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
                {[ 
                  historyMeta.searchIncomplete
                    ? `Search results may be incomplete because ${historyMeta.oversizedSkippedCount} oversized audit record(s) could not be scanned.`
                    : historyMeta.oversizedSkippedCount > 0
                      ? `Skipped ${historyMeta.oversizedSkippedCount} oversized audit record(s) that exceeded the byte budget.`
                      : null,
                  historyMeta.truncatedByBytes
                    ? "Results were truncated to stay within the audit byte budget."
                    : null,
                  historyMeta.scanTruncated
                    ? "Scan limit reached while filtering history; narrow filters to see older matches."
                    : null,
                ].filter(Boolean).join(" ")}
              </div>
            ) : null}
          <Card className="overflow-hidden">
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow className="bg-secondary/40 hover:bg-secondary/40">
                    <TableHead className="w-8" />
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
                      <TableCell colSpan={7} className="px-4 py-10 text-center text-muted-foreground">
                        No matching tool calls found.
                      </TableCell>
                    </TableRow>
                  ) : (
                    historyItems.map((item, idx) => {
                      const rowKey = `${item.requestId}-${idx}`;
                      const isOpen = expandedHistoryKey === rowKey;
                      return (
                        <Fragment key={rowKey}>
                          <TableRow
                            onClick={() => setExpandedHistoryKey(isOpen ? null : rowKey)}
                            className="cursor-pointer"
                          >
                            <TableCell className="pr-0">
                              {isOpen ? (
                                <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                              ) : (
                                <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                              )}
                            </TableCell>
                            <TableCell className="font-mono text-xs text-muted-foreground whitespace-nowrap tabular-nums">
                              {fmtTime(item.ts)}
                            </TableCell>
                            <TableCell>
                              {item.repoId ? (
                                <RepoBadgeLink repoId={item.repoId} />
                              ) : (
                                <Badge variant="outline">-</Badge>
                              )}
                            </TableCell>
                            <TableCell className="font-mono text-xs font-medium">{item.tool ?? item.event}</TableCell>
                            <TableCell>
                              {item.ok ? (
                                <Badge variant="success">
                                  <CheckCircle2 className="h-3 w-3" /> ok
                                </Badge>
                              ) : (
                                <Badge variant="destructive">
                                  <XCircle className="h-3 w-3" /> fail
                                </Badge>
                              )}
                            </TableCell>
                            <TableCell
                              className="text-muted-foreground min-w-[16rem] max-w-2xl truncate"
                              title={item.summary || item.error || undefined}
                            >
                              {item.summary || item.error || "-"}
                            </TableCell>
                            <TableCell className="font-mono text-xs text-muted-foreground text-right whitespace-nowrap tabular-nums">
                              {fmtDuration(item.durationMs)}
                            </TableCell>
                          </TableRow>
                          {isOpen ? (
                            <TableRow className="bg-secondary/20 hover:bg-secondary/20">
                              <TableCell colSpan={7} className="p-3">
                                <div className="space-y-2 text-xs">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <Badge variant={item.ok ? "success" : "destructive"}>
                                      {item.ok ? "Succeeded" : "Failed"}
                                    </Badge>
                                    <span className="font-mono text-muted-foreground">{fmtDateTime(item.ts)}</span>
                                    <span className="font-mono text-muted-foreground tabular-nums">
                                      {fmtDuration(item.durationMs)}
                                    </span>
                                    <span className="font-mono text-muted-foreground ml-auto">
                                      req={item.requestId}
                                    </span>
                                  </div>
                                  {item.summary ? (
                                    <pre className="rounded-md border border-border bg-background p-2 font-mono whitespace-pre-wrap break-words">
                                      {item.summary}
                                    </pre>
                                  ) : null}
                                  {item.error ? (
                                    <pre className="rounded-md border border-destructive/30 bg-destructive/10 p-2 font-mono text-destructive whitespace-pre-wrap break-words">
                                      {item.error}
                                    </pre>
                                  ) : null}
                                  <pre className="max-h-60 overflow-auto rounded-md border border-border bg-background p-2 text-xs font-mono">
                                    {JSON.stringify(item, null, 2)}
                                  </pre>
                                </div>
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
          </Card>
          </div>
        )
      ) : null}

      <ConfirmDialog
        open={clearOpen}
        title="Rotate & clear audit log?"
        description="Current audit generation will be rotated in SQLite and a fresh audit generation will be started."
        confirmLabel="Clear log"
        destructive
        onClose={() => setClearOpen(false)}
        onConfirm={clearLogs}
      />

      <ConfirmDialog
        open={!!revertTarget}
        title={revertTarget ? `Revert ${revertTarget.path}?` : "Revert file?"}
        description={
          revertTarget
            ? `This will restore the pre-edit snapshot in repository "${revertTarget.repoId}". This action is 1-way.`
            : ""
        }
        confirmLabel="Revert file"
        destructive
        onClose={() => setRevertTarget(null)}
        onConfirm={confirmRevertDiff}
      />

      <FileConflictDialog
        open={!!revertConflict}
        title="File changed before revert"
        description={
          revertConflict
            ? `${revertConflict.path} in "${revertConflict.repoId}" changed on disk while preparing to revert. Cancel to inspect it, or force revert to restore the snapshot anyway.`
            : ""
        }
        forceLabel="Force Revert"
        onForce={async () => {
          if (revertConflict) await executeRevertDiff(revertConflict, true);
        }}
        onClose={() => setRevertConflict(null)}
      />
    </PageContainer>
  );
}
