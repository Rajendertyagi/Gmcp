import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "wouter";
import {
  ArrowLeft,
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
  Download,
  Eye,
  X,
  GitBranch,
  GitCompare,
  History,
} from "lucide-react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { toast } from "sonner";
import {
  api,
  ApiError,
  subscribeRepoEvents,
  type ActiveCall,
  type AdminState,
  type DiffEvent,
  type DiffEventSummary,
  type EventHistoryMeta,
  type EventPageResult,
  type GoalItem,
  type SteerNote,
  type OutputEvent,
  type OutputEventSummary,
  type PanelState,
  type RepoToolsResponse,
  type ToolEvent,
} from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { FileTree, type FileTreeMutationEvent, type GitChangeFile } from "@/components/file-tree";
import { FileViewer } from "@/components/file-viewer";
import { DiffViewer } from "@/components/diff-viewer";
import { ConnectClientModal } from "@/components/connect-client-modal";
import { ToolParamsList, extractSchemaParams } from "@/components/tool-schema";
import { cn, fmtBytes, fmtDuration, fmtTime } from "@/lib/utils";

type InspectorTab = "file" | "tools" | "active" | "outputs" | "diffs" | "goals" | "preview";
type DiffsMode = "git" | "commits" | "checkpoints";

function ElapsedBadge({ startedAt }: { startedAt: number }) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 250);
    return () => clearInterval(id);
  }, []);
  return <Badge variant="secondary">{fmtDuration(Math.max(0, nowMs - startedAt))}</Badge>;
}

function prependUniqueEvent<T extends { id: string }>(prev: T[], item: T, cap: number): T[] {
  const deduped = prev.filter((x) => x.id !== item.id);
  return [item, ...deduped].slice(0, Math.max(1, cap));
}

function appendUniqueEvents<T extends { id: string }>(prev: T[], items: T[]): T[] {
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

const VALID_TABS = new Set<InspectorTab>(["file", "tools", "active", "outputs", "diffs", "goals", "preview"]);
const VALID_DIFFS_MODES = new Set<DiffsMode>(["git", "commits", "checkpoints"]);

function readInitialTab(): InspectorTab {
  if (typeof window === "undefined") return "tools";
  const raw = new URLSearchParams(window.location.search).get("tab") as InspectorTab | null;
  return raw && VALID_TABS.has(raw) ? raw : "tools";
}

function readInitialDiffsMode(): DiffsMode {
  if (typeof window === "undefined") return "git";
  const raw = new URLSearchParams(window.location.search).get("diffs") as DiffsMode | null;
  return raw && VALID_DIFFS_MODES.has(raw) ? raw : "git";
}

const MUTATING_TOOLS = new Set([
  "fs_write_batch",
  "fs_edit_file",
  "fs_manage",
  "checkpoint_undo",
  "run_cmd",
  "git_commit",
]);

interface GitChangesResponse {
  ok: boolean;
  isGit: boolean;
  branch?: string;
  counts?: { total: number; modified: number; added: number; deleted: number; untracked: number };
  files: GitChangeFile[];
}

interface GitDiffResponse {
  ok: boolean;
  path: string;
  scope: "all" | "unstaged" | "staged";
  diff: string;
  truncated?: boolean;
  isUntracked?: boolean;
  isBinary?: boolean;
}

interface GitCommitSummary {
  hash: string;
  shortHash: string;
  author: string;
  date: string;
  subject: string;
  refs?: string;
}

interface GitLogResponse {
  ok: boolean;
  isGit: boolean;
  count: number;
  truncated: boolean;
  nextCursor?: string;
  commits: GitCommitSummary[];
}

interface GitCommitFile {
  path: string;
  status: "M" | "A" | "D" | "R" | "C";
  additions: number;
  deletions: number;
}

interface GitCommitResponse {
  ok: boolean;
  commit: GitCommitSummary & { parents: string[] };
  files: GitCommitFile[];
}

interface GitRangeDiffResponse {
  ok: boolean;
  sha?: string;
  base?: string;
  head?: string;
  path: string;
  diff: string;
  truncated?: boolean;
}

const BINARY_PREVIEW_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico",
  ".pdf", ".docx", ".xlsx", ".pptx", ".zip", ".tar", ".gz",
  ".mp3", ".wav", ".mp4", ".webm", ".exe", ".dll",
]);

const RENDERABLE_PREVIEW_EXTS = new Set([
  ".html", ".htm", ".svg", ".md", ".markdown", ".jsx", ".tsx",
]);

function isRenderablePreviewPath(p?: string): boolean {
  if (!p) return false;
  const idx = p.lastIndexOf(".");
  if (idx === -1) return false;
  return RENDERABLE_PREVIEW_EXTS.has(p.slice(idx).toLowerCase());
}

function isBinaryPreviewPath(p?: string): boolean {
  if (!p) return false;
  const idx = p.lastIndexOf(".");
  if (idx === -1) return false;
  return BINARY_PREVIEW_EXTS.has(p.slice(idx).toLowerCase());
}

function toolIcon(tool: string) {
  if (tool === "run_cmd") return Terminal;
  if (tool === "fs_edit_file" || tool === "fs_write_batch" || tool === "fs_manage") return Pencil;
  if (tool === "search_files") return Search;
  return FileText;
}

function gitStatusColor(status: GitChangeFile["status"]): string {
  if (status === "M") return "text-warning";
  if (status === "A" || status === "?") return "text-success";
  if (status === "D") return "text-destructive";
  return "text-primary";
}

function commitStatusColor(status: GitCommitFile["status"]): string {
  if (status === "M") return "text-warning";
  if (status === "A") return "text-success";
  if (status === "D") return "text-destructive";
  return "text-primary";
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
  const [tab, setTab] = useState<InspectorTab>(readInitialTab);
  const [toolsView, setToolsView] = useState<"calls" | "catalog">("calls");
  const [catalog, setCatalog] = useState<RepoToolsResponse | null>(null);
  const [expandedCatalog, setExpandedCatalog] = useState<Record<string, boolean>>({});
  const [connected, setConnected] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);

  // FileTree, FileViewer & Git Changes state
  const [treeRefreshKey, setTreeRefreshKey] = useState(0);
  const [selectedFile, setSelectedFile] = useState<{
    path: string;
    content: string;
    size: number;
    sha256: string;
    isBinary?: boolean;
  } | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileDirty, setFileDirty] = useState(false);
  const [gitChanges, setGitChanges] = useState<GitChangeFile[]>([]);
  const [gitBranch, setGitBranch] = useState<string | null>(null);
  const [gitIsRepo, setGitIsRepo] = useState(true);
  const [diffsMode, setDiffsMode] = useState<DiffsMode>(readInitialDiffsMode);
  const [diffScope, setDiffScope] = useState<"all" | "unstaged" | "staged">("all");
  const [commits, setCommits] = useState<GitCommitSummary[]>([]);
  const [commitsLoaded, setCommitsLoaded] = useState(false);
  const [commitsLoading, setCommitsLoading] = useState(false);
  const [commitsIsGit, setCommitsIsGit] = useState(true);
  const [commitsHasMore, setCommitsHasMore] = useState(false);
  const [commitsCursor, setCommitsCursor] = useState<string | undefined>(undefined);
  const [expandedCommits, setExpandedCommits] = useState<
    Record<string, { loading: boolean; files: GitCommitFile[]; error?: string }>
  >({});
  const [expandedCommitDiffs, setExpandedCommitDiffs] = useState<
    Record<string, { loading: boolean; diff: string; fullFile: boolean; truncated?: boolean }>
  >({});
  const [compareBase, setCompareBase] = useState("origin/master");
  const [compareHead, setCompareHead] = useState("HEAD");
  const [compareState, setCompareState] = useState<{
    open: boolean;
    loading: boolean;
    diff: string;
    fullFile: boolean;
    truncated?: boolean;
    error?: string;
    label?: string;
  }>({ open: false, loading: false, diff: "", fullFile: false });
  const [expandedDiffs, setExpandedDiffs] = useState<
    Record<
      string,
      {
        loading: boolean;
        diff: string;
        fullFile: boolean;
        meta: { truncated?: boolean; isUntracked?: boolean; isBinary?: boolean };
      }
    >
  >({});

  // Live SSE event state (summaries for outputs/diffs; full payloads loaded on demand)
  const [active, setActive] = useState<ActiveCall[]>([]);
  const [tools, setTools] = useState<ToolEvent[]>([]);
  const [outputs, setOutputs] = useState<OutputEventSummary[]>([]);
  const [diffs, setDiffs] = useState<DiffEventSummary[]>([]);
  const [eventsMeta, setEventsMeta] = useState<EventHistoryMeta | null>(null);
  const [eventsHasMore, setEventsHasMore] = useState<{ tools: boolean; outputs: boolean; diffs: boolean }>({
    tools: false,
    outputs: false,
    diffs: false,
  });
  const [loadingMoreEvents, setLoadingMoreEvents] = useState<"tool" | "output" | "diff" | null>(null);
  const [expandedOutputIds, setExpandedOutputIds] = useState<Set<string>>(() => new Set());
  const [outputDetails, setOutputDetails] = useState<Record<string, OutputEvent | "loading" | "missing">>({});
  const [expandedCheckpointDiffIds, setExpandedCheckpointDiffIds] = useState<Set<string>>(() => new Set());
  const [checkpointDiffDetails, setCheckpointDiffDetails] = useState<
    Record<string, DiffEvent | "loading" | "missing">
  >({});
  const maxItemsPerRepoRef = useRef(state?.config.limits.eventMaxItemsPerRepo ?? 500);
  maxItemsPerRepoRef.current = eventsMeta?.maxItemsPerRepo ?? state?.config.limits.eventMaxItemsPerRepo ?? 500;
  const [goals, setGoals] = useState<GoalItem[]>([]);
  const [goalTitle, setGoalTitle] = useState("");
  const [goalNote, setGoalNote] = useState("");
  const [steerNotes, setSteerNotes] = useState<SteerNote[]>([]);
  const [steerText, setSteerText] = useState("");
  const [panelState, setPanelState] = useState<PanelState | null>(null);
  const [panelFileContent, setPanelFileContent] = useState<string>("");
  const [panelViewMode, setPanelViewMode] = useState<"page" | "source">("page");
  const [panelAddress, setPanelAddress] = useState<string>("");
  const [panelReloadKey, setPanelReloadKey] = useState<number>(0);
  const [expandedTool, setExpandedTool] = useState<string | null>(null);

  const loadGitChanges = useCallback(async () => {
    try {
      const res = await api<GitChangesResponse>(
        `/api/admin/repos/${encodeURIComponent(repoId)}/git/changes`,
      );
      setGitIsRepo(res.isGit);
      setGitBranch(res.branch ?? null);
      setGitChanges(res.files ?? []);
    } catch {
      setGitChanges([]);
    }
  }, [repoId]);

  const fetchInlineDiff = useCallback(
    async (relPath: string, scope: "all" | "unstaged" | "staged", full: boolean) => {
      setExpandedDiffs((prev) => ({
        ...prev,
        [relPath]: {
          loading: true,
          diff: prev[relPath]?.diff ?? "",
          fullFile: full,
          meta: prev[relPath]?.meta ?? {},
        },
      }));
      try {
        const qs = new URLSearchParams({ scope, path: relPath });
        if (full) qs.set("context", "full");
        const res = await api<GitDiffResponse>(
          `/api/admin/repos/${encodeURIComponent(repoId)}/git/diff?${qs.toString()}`,
        );
        setExpandedDiffs((prev) => {
          if (!(relPath in prev)) return prev;
          return {
            ...prev,
            [relPath]: {
              loading: false,
              diff: res.diff ?? "",
              fullFile: full,
              meta: {
                truncated: res.truncated,
                isUntracked: res.isUntracked,
                isBinary: res.isBinary,
              },
            },
          };
        });
      } catch (err) {
        setExpandedDiffs((prev) => {
          if (!(relPath in prev)) return prev;
          return {
            ...prev,
            [relPath]: { loading: false, diff: "", fullFile: full, meta: {} },
          };
        });
        toast.error(err instanceof Error ? err.message : "Failed to load git diff");
      }
    },
    [repoId],
  );

  const toggleInlineDiff = useCallback(
    (relPath: string) => {
      if (relPath in expandedDiffs) {
        setExpandedDiffs((prev) => {
          const next = { ...prev };
          delete next[relPath];
          return next;
        });
      } else {
        void fetchInlineDiff(relPath, diffScope, false);
      }
    },
    [expandedDiffs, fetchInlineDiff, diffScope],
  );

  const loadGitLog = useCallback(
    async (opts?: { append?: boolean; cursor?: string }) => {
      const append = Boolean(opts?.append && opts?.cursor);
      setCommitsLoading(true);
      try {
        const qs = new URLSearchParams({ limit: "25" });
        if (append && opts?.cursor) qs.set("cursor", opts.cursor);
        const res = await api<GitLogResponse>(
          `/api/admin/repos/${encodeURIComponent(repoId)}/git/log?${qs.toString()}`,
        );
        setCommitsIsGit(res.isGit);
        setCommits((prev) => (append ? [...prev, ...(res.commits ?? [])] : (res.commits ?? [])));
        setCommitsHasMore(Boolean(res.truncated));
        setCommitsCursor(res.nextCursor);
        setCommitsLoaded(true);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to load git log");
        setCommitsLoaded(true);
      } finally {
        setCommitsLoading(false);
      }
    },
    [repoId],
  );

  const toggleCommit = useCallback(
    async (sha: string) => {
      if (sha in expandedCommits) {
        setExpandedCommits((prev) => {
          const next = { ...prev };
          delete next[sha];
          return next;
        });
        return;
      }
      setExpandedCommits((prev) => ({ ...prev, [sha]: { loading: true, files: [] } }));
      try {
        const res = await api<GitCommitResponse>(
          `/api/admin/repos/${encodeURIComponent(repoId)}/git/commit?sha=${encodeURIComponent(sha)}`,
        );
        setExpandedCommits((prev) => {
          if (!(sha in prev)) return prev;
          return { ...prev, [sha]: { loading: false, files: res.files ?? [] } };
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Failed to load commit files";
        setExpandedCommits((prev) => {
          if (!(sha in prev)) return prev;
          return { ...prev, [sha]: { loading: false, files: [], error: msg } };
        });
      }
    },
    [expandedCommits, repoId],
  );

  const fetchCommitFileDiff = useCallback(
    async (sha: string, relPath: string, full: boolean) => {
      const key = `${sha}:${relPath}`;
      setExpandedCommitDiffs((prev) => ({
        ...prev,
        [key]: { loading: true, diff: prev[key]?.diff ?? "", fullFile: full },
      }));
      try {
        const qs = new URLSearchParams({ sha, path: relPath });
        if (full) qs.set("context", "full");
        const res = await api<GitRangeDiffResponse>(
          `/api/admin/repos/${encodeURIComponent(repoId)}/git/range-diff?${qs.toString()}`,
        );
        setExpandedCommitDiffs((prev) => {
          if (!(key in prev)) return prev;
          return {
            ...prev,
            [key]: { loading: false, diff: res.diff ?? "", fullFile: full, truncated: res.truncated },
          };
        });
      } catch (err) {
        setExpandedCommitDiffs((prev) => {
          if (!(key in prev)) return prev;
          return { ...prev, [key]: { loading: false, diff: "", fullFile: full } };
        });
        toast.error(err instanceof Error ? err.message : "Failed to load commit diff");
      }
    },
    [repoId],
  );

  const toggleCommitFileDiff = useCallback(
    (sha: string, relPath: string) => {
      const key = `${sha}:${relPath}`;
      if (key in expandedCommitDiffs) {
        setExpandedCommitDiffs((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      } else {
        void fetchCommitFileDiff(sha, relPath, false);
      }
    },
    [expandedCommitDiffs, fetchCommitFileDiff],
  );

  const runRangeCompare = useCallback(
    async (full = false) => {
      const base = compareBase.trim();
      const head = compareHead.trim();
      if (!base || !head) {
        toast.error("Enter both base and head refs");
        return;
      }
      setCompareState({
        open: true,
        loading: true,
        diff: "",
        fullFile: full,
        label: `${base}..${head}`,
      });
      try {
        const qs = new URLSearchParams({ base, head });
        if (full) qs.set("context", "full");
        const res = await api<GitRangeDiffResponse>(
          `/api/admin/repos/${encodeURIComponent(repoId)}/git/range-diff?${qs.toString()}`,
        );
        setCompareState({
          open: true,
          loading: false,
          diff: res.diff ?? "",
          fullFile: full,
          truncated: res.truncated,
          label: `${base}..${head}`,
        });
      } catch (err) {
        setCompareState({
          open: true,
          loading: false,
          diff: "",
          fullFile: full,
          error: err instanceof Error ? err.message : "Failed to compare refs",
          label: `${base}..${head}`,
        });
      }
    },
    [compareBase, compareHead, repoId],
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    url.searchParams.set("tab", tab);
    if (tab === "diffs") {
      url.searchParams.set("diffs", diffsMode);
    } else {
      url.searchParams.delete("diffs");
    }
    const next = `${url.pathname}${url.search}${url.hash}`;
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (next !== current) {
      window.history.replaceState(null, "", next);
    }
  }, [tab, diffsMode]);

  useEffect(() => {
    if (tab === "diffs" && diffsMode === "commits" && !commitsLoaded && !commitsLoading) {
      void loadGitLog();
    }
  }, [tab, diffsMode, commitsLoaded, commitsLoading, loadGitLog]);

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

  const loadSteerNotes = useCallback(async () => {
    try {
      const res = await api<{ notes: SteerNote[] }>(`/api/admin/repos/${encodeURIComponent(repoId)}/steer`);
      setSteerNotes(res.notes);
    } catch {
      setSteerNotes([]);
    }
  }, [repoId]);

  useEffect(() => {
    void loadToolsCatalog();
  }, [loadToolsCatalog, repo?.allowWrite, repo?.allowShell, repo?.pausedWrites]);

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
      setPanelViewMode("page");
      setPanelAddress("");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to clear preview");
    }
  };

  const navigatePanel = async (rawTarget?: string) => {
    const target = (rawTarget ?? panelAddress).trim();
    if (!target) {
      toast.error("Enter a file path or http:// URL");
      return;
    }
    try {
      const res = await api<{ ok: boolean; panel: PanelState }>(
        `/api/admin/repos/${encodeURIComponent(repoId)}/panel/set`,
        { method: "POST", body: JSON.stringify({ target }) },
      );
      setPanelState(res.panel);
      setPanelAddress(res.panel.mode === "url" ? (res.panel.url ?? "") : (res.panel.path ?? ""));
      setPanelViewMode("page");
      setPanelReloadKey((k) => k + 1);
      if (res.panel.mode === "file" && res.panel.path) {
        void loadPanelFile(res.panel.path);
      } else {
        setPanelFileContent("");
      }
      setTab("preview");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to open preview");
    }
  };

  const reloadPanel = () => {
    setPanelReloadKey((k) => k + 1);
    if (panelState?.mode === "file" && panelState.path) {
      void loadPanelFile(panelState.path);
    }
  };

  useEffect(() => {
    setSelectedFile(null);
    setFileDirty(false);
    setGitChanges([]);
    setGitBranch(null);
    setGitIsRepo(true);
    setExpandedDiffs({});
    setCommits([]);
    setCommitsLoaded(false);
    setCommitsIsGit(true);
    setCommitsHasMore(false);
    setCommitsCursor(undefined);
    setExpandedCommits({});
    setExpandedCommitDiffs({});
    setCompareState({ open: false, loading: false, diff: "", fullFile: false });
    setActive([]);
    setTools([]);
    setOutputs([]);
    setDiffs([]);
    setEventsMeta(null);
    setEventsHasMore({ tools: false, outputs: false, diffs: false });
    setExpandedOutputIds(new Set());
    setOutputDetails({});
    setExpandedCheckpointDiffIds(new Set());
    setCheckpointDiffDetails({});
    setGoals([]);
    setGoalTitle("");
    setGoalNote("");
    setSteerNotes([]);
    setSteerText("");
    setPanelState(null);
    setPanelFileContent("");
    setPanelViewMode("page");
    setPanelAddress("");
    setExpandedTool(null);
    setExpandedCatalog({});
    void loadGitChanges();
    void loadGoals();
    void loadSteerNotes();

    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        setTreeRefreshKey((k) => k + 1);
        void loadGitChanges();
      }, 350);
    };

    const unsub = subscribeRepoEvents(
      repoId,
      (evt) => {
        if (evt.type === "snapshot") {
          setActive(evt.active);
          setTools(evt.tools);
          setOutputs(evt.outputs);
          setDiffs(evt.diffs);
          if (evt.meta) {
            setEventsMeta(evt.meta);
            setEventsHasMore(evt.meta.hasMore);
          }
          setPanelState(evt.panel ?? null);
          if (evt.panel) {
            setPanelAddress(evt.panel.mode === "url" ? (evt.panel.url ?? "") : (evt.panel.path ?? ""));
          } else {
            setPanelAddress("");
          }
          if (evt.panel?.mode === "file" && evt.panel.path) void loadPanelFile(evt.panel.path);
        } else if (evt.type === "active") {
          setActive(evt.active);
        } else if (evt.type === "tool") {
          setTools((prev) => prependUniqueEvent(prev, evt.item, maxItemsPerRepoRef.current));
          if (MUTATING_TOOLS.has(evt.item.tool)) scheduleRefresh();
        } else if (evt.type === "output") {
          setOutputs((prev) => prependUniqueEvent(prev, evt.item, maxItemsPerRepoRef.current));
        } else if (evt.type === "diff") {
          setDiffs((prev) => prependUniqueEvent(prev, evt.item, maxItemsPerRepoRef.current));
          scheduleRefresh();
        } else if (evt.type === "goals") {
          void loadGoals();
        } else if (evt.type === "steer") {
          void loadSteerNotes();
        } else if (evt.type === "panel") {
          setPanelState(evt.panel);
          if (evt.panel) {
            setPanelAddress(evt.panel.mode === "url" ? (evt.panel.url ?? "") : (evt.panel.path ?? ""));
            setPanelViewMode("page");
            setPanelReloadKey((k) => k + 1);
            setTab("preview");
            try {
              window.focus();
            } catch {
              // ignore browser focus restriction
            }
          } else {
            setPanelAddress("");
          }
          if (evt.panel?.mode === "file" && evt.panel.path) void loadPanelFile(evt.panel.path);
          else setPanelFileContent("");
        }
      },
      setConnected,
    );

    return () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      unsub();
    };
  }, [repoId, loadGitChanges, loadGoals, loadSteerNotes, loadPanelFile]);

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
    setCheckpointDiffDetails((prev) => {
      let changed = false;
      const next: typeof prev = {};
      for (const [k, v] of Object.entries(prev)) {
        if (keep.has(k)) next[k] = v;
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [diffs]);

  const openFilePath = useCallback(
    async (relPath: string, opts?: { force?: boolean }) => {
      if (fileDirty && !opts?.force && selectedFile?.path !== relPath) {
        const ok = window.confirm("You have unsaved changes. Discard them and open the new file?");
        if (!ok) return;
      }
      setFileLoading(true);
      setTab("file");
      try {
        const res = await api<{
          path: string;
          content: string;
          size: number;
          sha256?: string;
          isBinary?: boolean;
        }>(`/api/admin/repos/${encodeURIComponent(repoId)}/file?path=${encodeURIComponent(relPath)}`);
        setSelectedFile({
          path: res.path,
          content: res.content,
          size: res.size,
          sha256: res.sha256 ?? "",
          isBinary: res.isBinary,
        });
        setFileDirty(false);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to open file");
      } finally {
        setFileLoading(false);
      }
    },
    [repoId, fileDirty, selectedFile?.path],
  );

  const saveSelectedFile = useCallback(
    async (nextContent: string) => {
      if (!selectedFile) return;
      try {
        const res = await api<{ ok: boolean; path: string; size: number; sha256: string }>(
          `/api/admin/repos/${encodeURIComponent(repoId)}/file`,
          {
            method: "POST",
            body: JSON.stringify({
              path: selectedFile.path,
              content: nextContent,
              expectedSha256: selectedFile.sha256 || undefined,
            }),
          },
        );
        setSelectedFile((prev) =>
          prev && prev.path === selectedFile.path
            ? { ...prev, content: nextContent, size: res.size, sha256: res.sha256 }
            : prev,
        );
        setFileDirty(false);
        toast.success(`Saved ${selectedFile.path}`);
        setTreeRefreshKey((k) => k + 1);
        void loadGitChanges();
        if (selectedFile.path in expandedDiffs) {
          void fetchInlineDiff(
            selectedFile.path,
            diffScope,
            expandedDiffs[selectedFile.path]?.fullFile ?? false,
          );
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          toast.error("File changed on disk since it was opened.", {
            action: {
              label: "Reload",
              onClick: () => void openFilePath(selectedFile.path, { force: true }),
            },
          });
          return;
        }
        toast.error(err instanceof Error ? err.message : "Failed to save file");
      }
    },
    [selectedFile, repoId, loadGitChanges, expandedDiffs, fetchInlineDiff, diffScope, openFilePath],
  );

  const selectedGitChange = useMemo(
    () => (selectedFile ? gitChanges.find((f) => f.path === selectedFile.path) : undefined),
    [selectedFile, gitChanges],
  );

  const openGitDiffFor = useCallback(
    (relPath: string, scope: "all" | "unstaged" | "staged" = diffScope) => {
      setTab("diffs");
      setDiffsMode("git");
      void fetchInlineDiff(relPath, scope, expandedDiffs[relPath]?.fullFile ?? false);
    },
    [fetchInlineDiff, diffScope, expandedDiffs],
  );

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

  const addSteerNote = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = steerText.trim();
    if (!text) return;
    try {
      await api(`/api/admin/repos/${encodeURIComponent(repoId)}/steer`, {
        method: "POST",
        body: JSON.stringify({ action: "add", text }),
      });
      setSteerText("");
      void loadSteerNotes();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to queue note");
    }
  };

  const deleteSteerNote = async (id: string) => {
    try {
      await api(`/api/admin/repos/${encodeURIComponent(repoId)}/steer`, {
        method: "POST",
        body: JSON.stringify({ action: "delete", id }),
      });
      void loadSteerNotes();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete note");
    }
  };

  const clearDeliveredSteer = async () => {
    try {
      await api(`/api/admin/repos/${encodeURIComponent(repoId)}/steer`, {
        method: "POST",
        body: JSON.stringify({ action: "clear", scope: "delivered" }),
      });
      void loadSteerNotes();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to clear delivered notes");
    }
  };

  const toggleOutputDetail = async (id: string) => {
    setExpandedOutputIds((prev) => {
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

  const copyOutputDetail = async (id: string) => {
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

  const toggleCheckpointDiffDetail = async (id: string) => {
    setExpandedCheckpointDiffIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    if (checkpointDiffDetails[id]) return;
    setCheckpointDiffDetails((prev) => ({ ...prev, [id]: "loading" }));
    try {
      const res = await api<{ ok: boolean; item: DiffEvent }>(
        `/api/admin/events/detail?type=diff&id=${encodeURIComponent(id)}`,
      );
      setCheckpointDiffDetails((prev) => ({ ...prev, [id]: res.item }));
    } catch {
      setCheckpointDiffDetails((prev) => ({ ...prev, [id]: "missing" }));
    }
  };

  const loadOlderRepoEvents = async (kind: "tool" | "output" | "diff") => {
    if (loadingMoreEvents) return;
    const list = kind === "tool" ? tools : kind === "output" ? outputs : diffs;
    const last = list[list.length - 1];
    if (!last) return;
    setLoadingMoreEvents(kind);
    try {
      const qs = new URLSearchParams({
        type: kind,
        repoId,
        beforeTs: last.ts,
        beforeId: last.id,
      });
      if (kind === "tool") {
        const res = await api<EventPageResult<ToolEvent>>(`/api/admin/events/page?${qs.toString()}`);
        setTools((prev) => appendUniqueEvents(prev, res.items));
        setEventsHasMore((prev) => ({ ...prev, tools: res.hasMore }));
      } else if (kind === "output") {
        const res = await api<EventPageResult<OutputEventSummary>>(`/api/admin/events/page?${qs.toString()}`);
        setOutputs((prev) => appendUniqueEvents(prev, res.items));
        setEventsHasMore((prev) => ({ ...prev, outputs: res.hasMore }));
      } else {
        const res = await api<EventPageResult<DiffEventSummary>>(`/api/admin/events/page?${qs.toString()}`);
        setDiffs((prev) => appendUniqueEvents(prev, res.items));
        setEventsHasMore((prev) => ({ ...prev, diffs: res.hasMore }));
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load older items");
    } finally {
      setLoadingMoreEvents(null);
    }
  };

  const revert = async (d: DiffEventSummary) => {
    if (!d.snapshotId) return;
    try {
      await api(`/api/admin/repos/${encodeURIComponent(repoId)}/snapshots/${encodeURIComponent(d.snapshotId)}/revert`, {
        method: "POST",
      });
      toast.success(`Reverted ${d.path}`);
      setTreeRefreshKey((k) => k + 1);
      void loadGitChanges();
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

  const totalDiffCount = gitChanges.length;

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
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-sm font-semibold truncate">{repo.name}</h1>
              <Badge variant={!repo.enabled ? "outline" : repo.available ? "success" : "destructive"}>
                {!repo.enabled ? "disabled" : repo.available ? "online" : "degraded"}
              </Badge>
              {gitBranch ? (
                <Badge variant="outline" className="gap-1 font-mono">
                  <GitBranch className="h-3 w-3" />
                  {gitBranch}
                </Badge>
              ) : null}
              {repo.pausedWrites ? <Badge variant="warning">Writes paused</Badge> : null}
              {catalog ? (
                <button
                  type="button"
                  onClick={() => {
                    setTab("tools");
                    setToolsView("catalog");
                  }}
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
        {/* LEFT PANE — Expandable FileTree with Git status badges */}
        <Panel defaultSize="32%" minSize="18%" className="flex flex-col min-h-0 bg-background">
          <FileTree
            repoId={repoId}
            repoPath={repo.path}
            gitFiles={gitChanges}
            selectedPath={selectedFile?.path ?? null}
            selectedDirty={fileDirty}
            canWrite={Boolean(repo.allowWrite && !repo.pausedWrites && repo.profile !== "readonly")}
            onSelectFile={(rel) => void openFilePath(rel)}
            onFileMutated={(ev: FileTreeMutationEvent) => {
              if (ev.action === "rename" && ev.newPath) {
                setSelectedFile((cur) => {
                  if (!cur) return cur;
                  if (cur.path === ev.path) return { ...cur, path: ev.newPath! };
                  if (cur.path.startsWith(`${ev.path}/`)) {
                    return { ...cur, path: `${ev.newPath!}${cur.path.slice(ev.path.length)}` };
                  }
                  return cur;
                });
              } else if (ev.action === "delete") {
                if (selectedFile && (selectedFile.path === ev.path || selectedFile.path.startsWith(`${ev.path}/`))) {
                  setFileDirty(false);
                  setSelectedFile(null);
                }
              }
              void loadGitChanges();
            }}
            refreshKey={treeRefreshKey}
          />
        </Panel>

        <Separator className="w-[1px] bg-border hover:bg-primary/60 transition-colors cursor-col-resize" />

        {/* RIGHT PANE — Live Tabbed Inspector */}
        <Panel defaultSize="68%" minSize="30%" className="flex flex-col min-h-0 bg-card/20">
          <div className="flex items-center border-b border-border px-2 shrink-0 gap-1 overflow-x-auto">
            {(
              [
                { id: "file", label: "File", count: 0 },
                { id: "tools", label: "Tools", count: tools.length },
                { id: "active", label: "Active", count: active.length },
                { id: "outputs", label: "Outputs", count: outputs.length },
                { id: "diffs", label: "Diffs", count: totalDiffCount },
                { id: "goals", label: "Goals", count: goals.filter((g) => g.status === "open").length + steerNotes.filter((n) => n.status === "queued").length },
                { id: "preview", label: "Preview", count: panelState ? 1 : 0 },
              ] as Array<{ id: InspectorTab; label: string; count: number }>
            ).map((t) => (
              <button
                type="button"
                key={t.id}
                onClick={() => setTab(t.id)}
                className={cn(
                  "relative px-3 py-2.5 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer inline-flex items-center gap-1.5",
                  tab === t.id ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span>{t.label}</span>
                {t.id === "file" && fileDirty ? (
                  <span className="h-1.5 w-1.5 rounded-full bg-warning" title="Unsaved changes" />
                ) : null}
                {t.count > 0 ? (
                  <span className="text-xs font-mono tabular-nums text-muted-foreground">{t.count}</span>
                ) : null}
                {tab === t.id ? (
                  <span className="absolute bottom-0 left-2 right-2 h-[2px] rounded-full bg-primary" />
                ) : null}
              </button>
            ))}
          </div>

          <div className="flex-1 overflow-y-auto p-4">
            {/* FILE VIEWER */}
            {tab === "file" ? (
              fileLoading ? (
                <div className="space-y-2 rounded-lg border border-border bg-background p-4">
                  <Skeleton className="h-5 w-1/3" />
                  <Skeleton className="h-4 w-full" />
                  <Skeleton className="h-4 w-5/6" />
                  <Skeleton className="h-4 w-4/5" />
                  <Skeleton className="h-4 w-2/3" />
                </div>
              ) : selectedFile ? (
                <FileViewer
                  path={selectedFile.path}
                  size={selectedFile.size}
                  content={selectedFile.content}
                  isBinary={selectedFile.isBinary}
                  readOnlyReason={
                    repo.pausedWrites
                      ? "Writes paused"
                      : !repo.allowWrite
                        ? "Read-only repo"
                        : selectedFile.size > 524_288
                          ? "File > 512 KB"
                          : null
                  }
                  gitChange={selectedGitChange}
                  onSave={saveSelectedFile}
                  onReload={() => openFilePath(selectedFile.path, { force: true })}
                  onDirtyChange={setFileDirty}
                  onViewDiff={selectedGitChange ? () => openGitDiffFor(selectedFile.path) : undefined}
                  onClose={() => {
                    if (fileDirty && !window.confirm("You have unsaved changes. Discard and close?")) return;
                    setSelectedFile(null);
                    setFileDirty(false);
                  }}
                />
              ) : (
                <div className="flex h-full flex-col items-center justify-center text-center gap-2 text-xs text-muted-foreground">
                  <FileCode2 className="h-6 w-6 text-muted-foreground/70" />
                  <span>Select a file from the tree to preview or edit it.</span>
                </div>
              )
            ) : null}

            {/* TOOLS TIMELINE + LIVE CATALOG */}
            {tab === "tools" ? (
              <div className="space-y-3 h-full flex flex-col">
                <div className="flex items-center justify-between gap-2 shrink-0 flex-wrap">
                  <Tabs value={toolsView} onValueChange={(v) => setToolsView(v as "calls" | "catalog")}>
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
                    <Button variant="ghost" size="sm" onClick={() => void loadToolsCatalog()} className="h-7 text-xs">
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
                              onClick={() => setExpandedCatalog((prev) => ({ ...prev, [t.name]: !prev[t.name] }))}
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
                            type="button"
                            onClick={() => setExpandedTool(open ? null : item.id)}
                            className="w-full rounded-lg border border-border bg-card p-2.5 text-left hover:bg-accent/40 transition-colors cursor-pointer"
                          >
                            <div className="flex items-center gap-2 text-xs">
                              <Icon className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                              <code className="font-mono font-medium shrink-0">{item.tool}</code>
                              <span className="text-muted-foreground truncate flex-1">{item.summary}</span>
                              <span className="font-mono text-xs tabular-nums text-muted-foreground shrink-0">
                                {fmtDuration(item.durationMs)}
                              </span>
                              <span className="font-mono text-xs tabular-nums text-muted-foreground shrink-0">
                                {fmtTime(item.ts)}
                              </span>
                            </div>
                            {open ? (
                              <div className="mt-2 pt-2 border-t border-border/60 text-xs space-y-1">
                                <div className="flex items-center gap-2">
                                  {item.ok ? (
                                    <span className="inline-flex items-center gap-1 text-success">
                                      <CheckCircle2 className="h-3.5 w-3.5" /> Succeeded
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center gap-1 text-destructive">
                                      <XCircle className="h-3.5 w-3.5" /> Failed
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
                    {eventsHasMore.tools ? (
                      <div className="flex justify-center pt-1">
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={loadingMoreEvents === "tool"}
                          onClick={() => void loadOlderRepoEvents("tool")}
                        >
                          {loadingMoreEvents === "tool" ? "Loading..." : "Load older tool calls"}
                        </Button>
                      </div>
                    ) : null}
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
                          <ElapsedBadge startedAt={c.startedAt} />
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
                  {outputs.map((o) => {
                    const isOpen = expandedOutputIds.has(o.id);
                    const detail = outputDetails[o.id];
                    return (
                      <div key={o.id} className="rounded-lg border border-border bg-card p-3 space-y-2">
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <button
                            type="button"
                            className="flex items-center gap-2 min-w-0 text-left flex-1"
                            onClick={() => void toggleOutputDetail(o.id)}
                          >
                            {isOpen ? (
                              <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                            )}
                            <Terminal className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                            <code className="text-xs font-mono font-medium truncate">{o.command}</code>
                          </button>
                          <div className="flex items-center gap-1.5">
                            <Badge variant={o.exitCode === 0 && !o.timedOut && !o.overflow ? "success" : "destructive"}>
                              {o.timedOut ? "timeout" : o.overflow ? "overflow" : `exit ${o.exitCode ?? "?"}`}
                            </Badge>
                            <span className="text-xs font-mono tabular-nums text-muted-foreground">
                              {fmtBytes(o.stdoutBytes + o.stderrBytes)}
                            </span>
                            <span className="text-xs font-mono tabular-nums text-muted-foreground">
                              {fmtDuration(o.durationMs)}
                            </span>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7"
                              onClick={() => void copyOutputDetail(o.id)}
                            >
                              <Copy className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </div>
                        {isOpen ? (
                          detail === "loading" || !detail ? (
                            <div className="text-xs text-muted-foreground">Loading output...</div>
                          ) : detail === "missing" ? (
                            <div className="text-xs text-muted-foreground">
                              Output detail is no longer available (aged out or trimmed by size limit).
                            </div>
                          ) : (
                            <>
                              {detail.stdout ? (
                                <pre className="max-h-60 overflow-auto rounded-md border border-border bg-background p-2.5 text-xs font-mono whitespace-pre-wrap">
                                  {detail.stdout}
                                </pre>
                              ) : null}
                              {detail.stderr ? (
                                <pre className="max-h-40 overflow-auto rounded-md border border-destructive/30 bg-destructive/10 p-2.5 text-xs font-mono text-destructive whitespace-pre-wrap">
                                  {detail.stderr}
                                </pre>
                              ) : null}
                              {!detail.stdout && !detail.stderr ? (
                                <div className="text-xs text-muted-foreground">(no output)</div>
                              ) : null}
                            </>
                          )
                        ) : null}
                      </div>
                    );
                  })}
                  {eventsHasMore.outputs ? (
                    <div className="flex justify-center pt-1">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={loadingMoreEvents === "output"}
                        onClick={() => void loadOlderRepoEvents("output")}
                      >
                        {loadingMoreEvents === "output" ? "Loading..." : "Load older outputs"}
                      </Button>
                    </div>
                  ) : null}
                  {eventsMeta ? (
                    <p className="text-xs text-muted-foreground text-center">
                      History kept up to {eventsMeta.retentionDays} days, limited by size.
                    </p>
                  ) : null}
                </div>
              )
            ) : null}

            {/* DIFFS — Git Changes + Commits + Checkpoints */}
            {tab === "diffs" ? (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <Tabs value={diffsMode} onValueChange={(v) => setDiffsMode(v as "git" | "commits" | "checkpoints")}>
                    <TabsList>
                      <TabsTrigger value="git" className="tabular-nums">
                        <GitCompare className="h-3.5 w-3.5" />
                        Git Changes ({gitChanges.length})
                      </TabsTrigger>
                      <TabsTrigger value="commits" className="tabular-nums">
                        <History className="h-3.5 w-3.5" />
                        Commits{commitsLoaded ? ` (${commits.length}${commitsHasMore ? "+" : ""})` : ""}
                      </TabsTrigger>
                      <TabsTrigger value="checkpoints" className="tabular-nums">
                        Checkpoints ({diffs.length})
                      </TabsTrigger>
                    </TabsList>
                  </Tabs>
                  {diffsMode === "git" ? (
                    <div className="flex items-center gap-1.5">
                      <Tabs
                        value={diffScope}
                        onValueChange={(v) => {
                          const next = v as "all" | "unstaged" | "staged";
                          setDiffScope(next);
                          for (const [p, entry] of Object.entries(expandedDiffs)) {
                            void fetchInlineDiff(p, next, entry.fullFile);
                          }
                        }}
                      >
                        <TabsList>
                          <TabsTrigger value="all">All</TabsTrigger>
                          <TabsTrigger value="unstaged">Unstaged</TabsTrigger>
                          <TabsTrigger value="staged">Staged</TabsTrigger>
                        </TabsList>
                      </Tabs>
                      <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => void loadGitChanges()} title="Refresh git status">
                        <RefreshCw className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  ) : diffsMode === "commits" ? (
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      onClick={() => void loadGitLog()}
                      disabled={commitsLoading}
                      title="Refresh commit history"
                    >
                      <RefreshCw className={cn("h-3.5 w-3.5", commitsLoading && "animate-spin")} />
                    </Button>
                  ) : null}
                </div>

                {diffsMode === "git" ? (
                  !gitIsRepo ? (
                    <div className="rounded-lg border border-border bg-card p-6 text-center text-xs text-muted-foreground">
                      This directory is not a Git repository.
                    </div>
                  ) : gitChanges.length === 0 ? (
                    <div className="rounded-lg border border-border bg-card p-6 text-center text-xs text-muted-foreground">
                      Working tree is clean — no uncommitted changes.
                    </div>
                  ) : (
                    <div className="rounded-xl border border-border bg-card divide-y divide-border/60 overflow-hidden">
                      {gitChanges.map((f) => {
                        const expanded = expandedDiffs[f.path];
                        const isOpen = Boolean(expanded);
                        return (
                          <div key={f.path}>
                            <div
                              className={cn(
                                "flex items-center gap-2 px-3 py-2 text-xs hover:bg-accent/50 transition-colors",
                                isOpen && "bg-accent/40",
                              )}
                            >
                              <button
                                type="button"
                                onClick={() => toggleInlineDiff(f.path)}
                                className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer"
                              >
                                {isOpen ? (
                                  <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                                ) : (
                                  <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                                )}
                                <span className={cn("font-mono font-semibold w-4 shrink-0", gitStatusColor(f.status))}>
                                  {f.status}
                                </span>
                                <span className="font-mono truncate flex-1">{f.path}</span>
                                {f.staged ? <Badge variant="outline">staged</Badge> : null}
                                <span className="font-mono tabular-nums text-success shrink-0">+{f.additions}</span>
                                <span className="font-mono tabular-nums text-destructive shrink-0">-{f.deletions}</span>
                              </button>
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-7 px-2 text-xs shrink-0"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void openFilePath(f.path);
                                }}
                                title="Open full file in File tab"
                              >
                                View
                              </Button>
                            </div>
                            {isOpen ? (
                              <div className="border-t border-border/60 bg-background/70 p-3">
                                {expanded.loading ? (
                                  <div className="space-y-2 p-2">
                                    <Skeleton className="h-4 w-1/3" />
                                    <Skeleton className="h-4 w-full" />
                                    <Skeleton className="h-4 w-5/6" />
                                  </div>
                                ) : expanded.meta.isBinary ? (
                                  <div className="text-xs text-muted-foreground p-2">
                                    Binary file — diff preview unavailable.
                                  </div>
                                ) : (
                                  <div className="space-y-1.5">
                                    <DiffViewer
                                      diff={expanded.diff}
                                      title={f.path}
                                      fullFile={expanded.fullFile}
                                      onToggleFullFile={() => {
                                        const nextFull = !expanded.fullFile;
                                        void fetchInlineDiff(f.path, diffScope, nextFull);
                                      }}
                                    />
                                    {expanded.meta.truncated ? (
                                      <p className="text-xs text-warning">Diff truncated at 512 KiB.</p>
                                    ) : null}
                                  </div>
                                )}
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  )
                ) : diffsMode === "commits" ? (
                  <div className="space-y-3">
                    {/* Quick range compare bar */}
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void runRangeCompare(false);
                      }}
                      className="flex items-center gap-2 flex-wrap rounded-lg border border-border bg-card p-2.5"
                    >
                      <span className="text-xs font-medium text-muted-foreground shrink-0">Compare</span>
                      <Input
                        value={compareBase}
                        onChange={(e) => setCompareBase(e.target.value)}
                        placeholder="base (e.g. origin/master)"
                        className="h-7 text-xs font-mono w-40 flex-1 min-w-[120px]"
                      />
                      <span className="text-xs font-mono text-muted-foreground">..</span>
                      <Input
                        value={compareHead}
                        onChange={(e) => setCompareHead(e.target.value)}
                        placeholder="head (e.g. HEAD)"
                        className="h-7 text-xs font-mono w-32 flex-1 min-w-[100px]"
                      />
                      <Button type="submit" size="sm" variant="outline" className="h-7 text-xs shrink-0" disabled={compareState.loading}>
                        Diff range
                      </Button>
                      {compareState.open ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-7 w-7 p-0 shrink-0"
                          onClick={() => setCompareState({ open: false, loading: false, diff: "", fullFile: false })}
                          title="Close range diff"
                        >
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      ) : null}
                    </form>

                    {compareState.open ? (
                      <div className="rounded-lg border border-border bg-background/70 p-3 space-y-2">
                        {compareState.loading ? (
                          <div className="space-y-2 p-2">
                            <Skeleton className="h-4 w-1/3" />
                            <Skeleton className="h-4 w-full" />
                            <Skeleton className="h-4 w-5/6" />
                          </div>
                        ) : compareState.error ? (
                          <div className="text-xs text-destructive p-2">{compareState.error}</div>
                        ) : (
                          <>
                            <DiffViewer
                              diff={compareState.diff}
                              title={compareState.label}
                              fullFile={compareState.fullFile}
                              onToggleFullFile={() => void runRangeCompare(!compareState.fullFile)}
                            />
                            {compareState.truncated ? (
                              <p className="text-xs text-warning">Diff truncated at 512 KiB.</p>
                            ) : null}
                          </>
                        )}
                      </div>
                    ) : null}

                    {!commitsIsGit ? (
                      <div className="rounded-lg border border-border bg-card p-6 text-center text-xs text-muted-foreground">
                        This directory is not a Git repository.
                      </div>
                    ) : commitsLoading && commits.length === 0 ? (
                      <div className="space-y-2">
                        <Skeleton className="h-12 w-full" />
                        <Skeleton className="h-12 w-full" />
                        <Skeleton className="h-12 w-full" />
                      </div>
                    ) : commits.length === 0 ? (
                      <div className="rounded-lg border border-border bg-card p-6 text-center text-xs text-muted-foreground">
                        No commits found in this repository.
                      </div>
                    ) : (
                      <div className="space-y-2">
                        <div className="rounded-xl border border-border bg-card divide-y divide-border/60 overflow-hidden">
                          {commits.map((c) => {
                            const detail = expandedCommits[c.hash];
                            const isOpen = Boolean(detail);
                            return (
                              <div key={c.hash}>
                                <button
                                  type="button"
                                  onClick={() => void toggleCommit(c.hash)}
                                  className={cn(
                                    "w-full flex items-center gap-2 px-3 py-2.5 text-xs hover:bg-accent/50 transition-colors text-left cursor-pointer",
                                    isOpen && "bg-accent/40",
                                  )}
                                >
                                  {isOpen ? (
                                    <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                                  ) : (
                                    <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                                  )}
                                  <code className="font-mono text-primary font-medium shrink-0">{c.shortHash}</code>
                                  <span className="truncate flex-1 font-medium">{c.subject}</span>
                                  {c.refs ? (
                                    <Badge variant="outline" className="hidden sm:inline-flex font-mono truncate max-w-[160px]">
                                      {c.refs}
                                    </Badge>
                                  ) : null}
                                  <span className="text-muted-foreground shrink-0 hidden md:inline">{c.author}</span>
                                  <span className="font-mono tabular-nums text-muted-foreground shrink-0">
                                    {c.date.slice(0, 10)}
                                  </span>
                                </button>
                                {isOpen ? (
                                  <div className="border-t border-border/60 bg-background/50 divide-y divide-border/50">
                                    {detail.loading ? (
                                      <div className="space-y-2 p-3">
                                        <Skeleton className="h-4 w-1/3" />
                                        <Skeleton className="h-4 w-2/3" />
                                      </div>
                                    ) : detail.error ? (
                                      <div className="p-3 text-xs text-destructive">{detail.error}</div>
                                    ) : detail.files.length === 0 ? (
                                      <div className="p-3 text-xs text-muted-foreground">No file changes in this commit.</div>
                                    ) : (
                                      detail.files.map((cf) => {
                                        const diffKey = `${c.hash}:${cf.path}`;
                                        const fileDiff = expandedCommitDiffs[diffKey];
                                        const fileOpen = Boolean(fileDiff);
                                        return (
                                          <div key={cf.path}>
                                            <div
                                              className={cn(
                                                "flex items-center gap-2 pl-7 pr-3 py-1.5 text-xs hover:bg-accent/40 transition-colors",
                                                fileOpen && "bg-accent/30",
                                              )}
                                            >
                                              <button
                                                type="button"
                                                onClick={() => toggleCommitFileDiff(c.hash, cf.path)}
                                                className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer"
                                              >
                                                {fileOpen ? (
                                                  <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                                                ) : (
                                                  <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                                                )}
                                                <span className={cn("font-mono font-semibold w-4 shrink-0", commitStatusColor(cf.status))}>
                                                  {cf.status}
                                                </span>
                                                <span className="font-mono truncate flex-1">{cf.path}</span>
                                                <span className="font-mono tabular-nums text-success shrink-0">+{cf.additions}</span>
                                                <span className="font-mono tabular-nums text-destructive shrink-0">-{cf.deletions}</span>
                                              </button>
                                              {cf.status !== "D" ? (
                                                <Button
                                                  variant="ghost"
                                                  size="sm"
                                                  className="h-7 px-2 text-xs shrink-0"
                                                  onClick={(e) => {
                                                    e.stopPropagation();
                                                    void openFilePath(cf.path);
                                                  }}
                                                  title="Open current file in File tab"
                                                >
                                                  View
                                                </Button>
                                              ) : null}
                                            </div>
                                            {fileOpen ? (
                                              <div className="border-t border-border/50 bg-background/80 p-3 pl-7">
                                                {fileDiff.loading ? (
                                                  <div className="space-y-2 p-2">
                                                    <Skeleton className="h-4 w-1/3" />
                                                    <Skeleton className="h-4 w-full" />
                                                    <Skeleton className="h-4 w-5/6" />
                                                  </div>
                                                ) : (
                                                  <div className="space-y-1.5">
                                                    <DiffViewer
                                                      diff={fileDiff.diff}
                                                      title={`${c.shortHash} · ${cf.path}`}
                                                      fullFile={fileDiff.fullFile}
                                                      onToggleFullFile={() =>
                                                        void fetchCommitFileDiff(c.hash, cf.path, !fileDiff.fullFile)
                                                      }
                                                    />
                                                    {fileDiff.truncated ? (
                                                      <p className="text-xs text-warning">Diff truncated at 512 KiB.</p>
                                                    ) : null}
                                                  </div>
                                                )}
                                              </div>
                                            ) : null}
                                          </div>
                                        );
                                      })
                                    )}
                                  </div>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                        {commitsHasMore && commitsCursor ? (
                          <div className="flex justify-center">
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={commitsLoading}
                              onClick={() => void loadGitLog({ append: true, cursor: commitsCursor })}
                            >
                              {commitsLoading ? "Loading..." : "Load more commits"}
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    )}
                  </div>
                ) : diffs.length === 0 ? (
                  <div className="rounded-lg border border-border bg-card p-6 text-center text-xs text-muted-foreground">
                    No MCP file edits or checkpoint diffs recorded yet.
                  </div>
                ) : (
                  <div className="space-y-3">
                    {diffs.map((d) => {
                      const isOpen = expandedCheckpointDiffIds.has(d.id);
                      const detail = checkpointDiffDetails[d.id];
                      return (
                        <div key={d.id} className="rounded-lg border border-border bg-card p-3 space-y-2">
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <button
                              type="button"
                              className="flex items-center gap-2 min-w-0 text-left flex-1"
                              onClick={() => void toggleCheckpointDiffDetail(d.id)}
                            >
                              {isOpen ? (
                                <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                              ) : (
                                <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                              )}
                              <Badge variant="outline">{d.action}</Badge>
                              <code className="text-xs font-mono font-medium truncate">{d.path}</code>
                              <span className="text-xs font-mono tabular-nums text-muted-foreground">
                                {fmtBytes(d.diffBytes)}
                              </span>
                              <span className="text-xs font-mono tabular-nums text-muted-foreground">
                                {fmtTime(d.ts)}
                              </span>
                            </button>
                            {d.snapshotId ? (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => void revert(d)}
                                title="Restore pre-edit snapshot (1-way)"
                              >
                                <RotateCcw className="h-3.5 w-3.5" />
                                Revert
                              </Button>
                            ) : null}
                          </div>
                          {isOpen ? (
                            detail === "loading" || !detail ? (
                              <div className="text-xs text-muted-foreground">Loading diff...</div>
                            ) : detail === "missing" ? (
                              <div className="text-xs text-muted-foreground">
                                Diff detail is no longer available (aged out or trimmed by size limit).
                              </div>
                            ) : (
                              <DiffViewer diff={detail.diff} className="max-h-72" />
                            )
                          ) : null}
                        </div>
                      );
                    })}
                    {eventsHasMore.diffs ? (
                      <div className="flex justify-center pt-1">
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={loadingMoreEvents === "diff"}
                          onClick={() => void loadOlderRepoEvents("diff")}
                        >
                          {loadingMoreEvents === "diff" ? "Loading..." : "Load older diffs"}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                )}
              </div>
            ) : null}

            {/* PREVIEW */}
            {tab === "preview" ? (
              (() => {
                const isUrl = panelState?.mode === "url" && Boolean(panelState.url);
                const isFile = panelState?.mode === "file" && Boolean(panelState.path);
                const isRenderable = isFile && !isBinaryPreviewPath(panelState?.path) && isRenderablePreviewPath(panelState?.path);
                const rawUrl = isFile && panelState?.path
                  ? `/api/admin/repos/${encodeURIComponent(repoId)}/panel/raw?path=${encodeURIComponent(panelState.path)}&v=${panelReloadKey}`
                  : "";
                const downloadUrl = isFile && panelState?.path
                  ? `/api/admin/repos/${encodeURIComponent(repoId)}/panel/raw?path=${encodeURIComponent(panelState.path)}&download=1`
                  : "";
                const openUrl = isUrl ? (panelState?.url ?? "") : rawUrl;
                return (
                  <div className="flex flex-col h-full gap-2">
                    {/* Browser-style address bar */}
                    <form
                      className="flex items-center gap-1.5 rounded-lg border border-border bg-card px-2 py-1.5 shrink-0 flex-wrap"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void navigatePanel();
                      }}
                    >
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        title="Reload preview"
                        disabled={!panelState}
                        onClick={reloadPanel}
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                      </Button>
                      <Input
                        value={panelAddress}
                        onChange={(e) => setPanelAddress(e.target.value)}
                        placeholder="path/to/file.html, .md, .tsx, .svg or http://localhost:5173"
                        className="h-7 flex-1 min-w-[180px] text-xs font-mono"
                      />
                      <Button type="submit" variant="secondary" size="sm" className="h-7 px-2.5 text-xs">
                        Go
                      </Button>
                      {isRenderable ? (
                        <div className="flex items-center rounded-md border border-border bg-muted/40 p-0.5">
                          <Button
                            type="button"
                            variant={panelViewMode === "page" ? "secondary" : "ghost"}
                            size="sm"
                            className="h-6 px-2 text-xs"
                            onClick={() => setPanelViewMode("page")}
                          >
                            <Eye className="h-3.5 w-3.5" /> Page
                          </Button>
                          <Button
                            type="button"
                            variant={panelViewMode === "source" ? "secondary" : "ghost"}
                            size="sm"
                            className="h-6 px-2 text-xs"
                            onClick={() => setPanelViewMode("source")}
                          >
                            <FileCode2 className="h-3.5 w-3.5" /> Source
                          </Button>
                        </div>
                      ) : null}
                      {downloadUrl ? (
                        <a href={downloadUrl} download>
                          <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-xs" title="Save / download file">
                            <Download className="h-3.5 w-3.5" /> Save
                          </Button>
                        </a>
                      ) : null}
                      {openUrl ? (
                        <a href={openUrl} target="_blank" rel="noreferrer">
                          <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-xs" title="Open in external browser">
                            <ExternalLink className="h-3.5 w-3.5" /> Open
                          </Button>
                        </a>
                      ) : null}
                      {panelState ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-xs"
                          onClick={() => void clearPanel()}
                        >
                          <X className="h-3.5 w-3.5" /> Clear
                        </Button>
                      ) : null}
                    </form>

                    {!panelState ? (
                      <div className="flex flex-1 flex-col items-center justify-center text-center gap-2 px-6 min-h-[240px]">
                        <Eye className="h-6 w-6 text-muted-foreground" />
                        <div className="text-sm font-medium">Nothing pinned to Preview</div>
                        <p className="text-xs text-muted-foreground max-w-sm">
                          Enter a repo file (<code>.html</code>, <code>.md</code>, <code>.svg</code>, <code>.jsx</code>, <code>.tsx</code>) or URL in the address bar above, or let an MCP client call <code>show_in_panel</code>.
                        </p>
                      </div>
                    ) : (
                      <>
                        {panelState.note ? (
                          <div className="flex items-center gap-2 rounded-md border border-border/60 bg-muted/30 px-2.5 py-1 text-xs text-muted-foreground shrink-0">
                            <Badge variant="outline" className="text-xs">{panelState.mode}</Badge>
                            <span className="truncate">{panelState.note}</span>
                          </div>
                        ) : null}
                        {isUrl ? (
                          <iframe
                            key={`url-${panelReloadKey}-${panelState.url}`}
                            src={panelState.url}
                            title={panelState.title}
                            sandbox="allow-scripts allow-same-origin allow-forms"
                            className="flex-1 w-full rounded-lg border border-border bg-background min-h-[360px]"
                          />
                        ) : isBinaryPreviewPath(panelState.path) ? (
                          <div className="flex flex-1 flex-col items-center justify-center rounded-lg border border-border bg-background p-6 text-center gap-2 min-h-[240px]">
                            <Eye className="h-5 w-5 text-muted-foreground" />
                            <div className="text-xs font-medium">{panelState.path}</div>
                            <p className="text-xs text-muted-foreground max-w-xs">
                              Binary or media file cannot be rendered as text. Use <strong>Save</strong> or <strong>Open</strong> above.
                            </p>
                          </div>
                        ) : isRenderable && panelViewMode === "page" ? (
                          <iframe
                            key={`raw-${panelReloadKey}-${panelState.path}`}
                            src={rawUrl}
                            title={panelState.title}
                            sandbox="allow-scripts"
                            className="flex-1 w-full rounded-lg border border-border bg-background min-h-[360px]"
                          />
                        ) : (
                          <pre className="flex-1 overflow-auto rounded-lg border border-border bg-background p-3 text-xs font-mono leading-5 whitespace-pre">
                            {panelFileContent}
                          </pre>
                        )}
                      </>
                    )}
                  </div>
                );
              })()
            ) : null}

            {/* GOALS */}
            {tab === "goals" ? (
              <div className="space-y-4">
                <div className="rounded-lg border border-border bg-card p-3 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold">Mid-run Notes</span>
                      {steerNotes.filter((n) => n.status === "queued").length > 0 ? (
                        <Badge variant="warning" className="text-xs">
                          {steerNotes.filter((n) => n.status === "queued").length} queued
                        </Badge>
                      ) : null}
                    </div>
                    {steerNotes.some((n) => n.status === "delivered") ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-xs text-muted-foreground"
                        onClick={() => void clearDeliveredSteer()}
                      >
                        Clear delivered
                      </Button>
                    ) : null}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Queue a note for the agent mid-run. Delivered automatically on its next tool response (or via <code>check_notes</code>).
                  </p>
                  <form onSubmit={(e) => void addSteerNote(e)} className="flex gap-2">
                    <Input
                      value={steerText}
                      onChange={(e) => setSteerText(e.target.value)}
                      placeholder="Steer the running agent (e.g. skip tests for now, check routes.ts)..."
                      className="h-8 text-xs"
                    />
                    <Button type="submit" size="sm" className="h-8 shrink-0" disabled={!steerText.trim()}>
                      <Plus className="h-3.5 w-3.5" />
                      Queue
                    </Button>
                  </form>
                  {steerNotes.length > 0 ? (
                    <div className="space-y-1.5 pt-1">
                      {steerNotes.map((n) => (
                        <div
                          key={n.id}
                          className={cn(
                            "flex items-start justify-between gap-2 rounded-md border px-2.5 py-2 text-xs",
                            n.status === "queued"
                              ? "border-warning/40 bg-warning/5"
                              : "border-border/60 bg-background/40 opacity-75",
                          )}
                        >
                          <div className="min-w-0 space-y-1">
                            <div className="whitespace-pre-wrap break-words">{n.text}</div>
                            <div className="flex items-center gap-2 text-xs text-muted-foreground font-mono">
                              <Badge variant={n.status === "queued" ? "warning" : "outline"} className="text-xs px-1.5 py-0">
                                {n.status}
                              </Badge>
                              <span>{fmtTime(n.createdAt)}</span>
                              {n.deliveredVia ? <span>via {n.deliveredVia}</span> : null}
                            </div>
                          </div>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-6 w-6 shrink-0 text-muted-foreground hover:text-destructive"
                            onClick={() => void deleteSteerNote(n.id)}
                            title="Delete note"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>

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
                    className="h-8 text-xs"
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
                          type="button"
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
                            {g.note ? <p className="text-xs text-muted-foreground whitespace-pre-wrap">{g.note}</p> : null}
                            <div className="flex items-center gap-2 pt-0.5">
                              <Badge variant="outline" className="font-mono">
                                r{g.revision}
                              </Badge>
                              <span className="text-xs font-mono tabular-nums text-muted-foreground">{fmtTime(g.updatedAt)}</span>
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

      <ConnectClientModal open={connectOpen} repo={repo} onClose={() => setConnectOpen(false)} />
    </div>
  );
}
