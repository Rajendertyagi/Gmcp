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
} from "lucide-react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { toast } from "sonner";
import { createSteerLoadGuard, summarizeSteerNotes } from "../lib/steer-state";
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
import { ConnectClientModal } from "@/components/connect-client-modal";
import { ToolParamsList, extractSchemaParams } from "@/components/tool-schema";
import { ConfirmDialog, FileConflictDialog } from "@/components/ui/dialog";
import { GitPanel, type GitPanelTab } from "@/components/git/GitPanel";
import { isConflictError, probeRepoFileState, revertRepoSnapshotApi } from "@/lib/api/files";
import { fetchRepoGitChanges } from "@/lib/api/git";
import {
  ActiveCallsList,
  appendUniqueEvents,
  DiffEventsList,
  OutputEventsList,
  prependUniqueEvent,
  toolIcon,
  ToolCallsList,
  UnderlineTabBar,
} from "@/components/event-feeds";
import { cn, fmtTime } from "@/lib/utils";

type InspectorTab = "file" | "tools" | "active" | "outputs" | "diffs" | "goals" | "preview";
type DiffsMode = "git" | "checkpoints";

const VALID_TABS = new Set<InspectorTab>(["file", "tools", "active", "outputs", "diffs", "goals", "preview"]);

function readInitialTab(): InspectorTab {
  if (typeof window === "undefined") return "tools";
  const raw = new URLSearchParams(window.location.search).get("tab") as InspectorTab | null;
  return raw && VALID_TABS.has(raw) ? raw : "tools";
}

function readInitialDiffsMode(): { mode: DiffsMode; gitTab: GitPanelTab } {
  if (typeof window === "undefined") return { mode: "git", gitTab: "changes" };
  const raw = new URLSearchParams(window.location.search).get("diffs");
  if (raw === "checkpoints") return { mode: "checkpoints", gitTab: "changes" };
  if (raw === "commits") return { mode: "git", gitTab: "history" };
  if (raw === "policy") return { mode: "git", gitTab: "policy" };
  return { mode: "git", gitTab: "changes" };
}

const MUTATING_TOOLS = new Set([
  "fs_write_batch",
  "fs_edit_file",
  "fs_manage",
  "checkpoint_undo",
  "run_cmd",
  "git_commit",
]);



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
    loadVersion: number;
  } | null>(null);
  const fileLoadVersionRef = useRef(0);
  const fileResetGenRef = useRef<Record<string, number>>({});
  const openFileSeqRef = useRef(0);
  const activeRepoIdRef = useRef(repoId);
  activeRepoIdRef.current = repoId;
  const activeFilePathRef = useRef<string | null>(selectedFile?.path ?? null);
  activeFilePathRef.current = selectedFile?.path ?? null;
  const [fileLoading, setFileLoading] = useState(false);
  const [fileDirty, setFileDirty] = useState(false);
  const [discardConfirm, setDiscardConfirm] = useState<{ kind: "open"; path: string } | { kind: "close" } | null>(
    null,
  );
  const [gitChanges, setGitChanges] = useState<GitChangeFile[]>([]);
  const [gitBranch, setGitBranch] = useState<string | null>(null);
  const initialDiffs = useMemo(() => readInitialDiffsMode(), []);
  const [diffsMode, setDiffsMode] = useState<DiffsMode>(initialDiffs.mode);
  const [gitFocusPath, setGitFocusPath] = useState<string | null>(null);
  const [gitRefreshSignal, setGitRefreshSignal] = useState(0);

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
  const steerLoadGuardRef = useRef(createSteerLoadGuard(repoId));
  const steerSummary = useMemo(() => summarizeSteerNotes(steerNotes), [steerNotes]);
  const [panelState, setPanelState] = useState<PanelState | null>(null);
  const [panelFileContent, setPanelFileContent] = useState<string>("");
  const [panelViewMode, setPanelViewMode] = useState<"page" | "source">("page");
  const [panelAddress, setPanelAddress] = useState<string>("");
  const [panelReloadKey, setPanelReloadKey] = useState<number>(0);
  const [expandedTool, setExpandedTool] = useState<string | null>(null);

  const loadGitChanges = useCallback(async () => {
    try {
      const res = await fetchRepoGitChanges(repoId);
      setGitBranch(res.branch ?? null);
      setGitChanges(res.files ?? []);
    } catch {
      setGitChanges([]);
    }
    setGitRefreshSignal((n) => n + 1);
  }, [repoId]);

  const handleGitStateChange = useCallback(
    (next: { isGit: boolean; branch: string | null; files: GitChangeFile[] }) => {
      setGitBranch(next.branch);
      setGitChanges(next.files);
    },
    [],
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
    const token = steerLoadGuardRef.current.beginLoad(repoId);
    try {
      const res = await api<{ notes: SteerNote[] }>(`/api/admin/repos/${encodeURIComponent(token.repoId)}/steer`);
      if (!steerLoadGuardRef.current.isCurrent(token)) return;
      setSteerNotes(res.notes);
    } catch {
      if (!steerLoadGuardRef.current.isCurrent(token)) return;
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
    openFileSeqRef.current += 1;
    setSelectedFile(null);
    setFileDirty(false);
    setSaveConflict(null);
    setRevertConflict(null);
    setGitChanges([]);
    setGitBranch(null);
    setGitFocusPath(null);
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
    steerLoadGuardRef.current.setActiveRepo(repoId);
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
      steerLoadGuardRef.current.invalidate();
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
        setDiscardConfirm({ kind: "open", path: relPath });
        return;
      }
      const reqSeq = ++openFileSeqRef.current;
      const reqRepoId = repoId;
      setFileLoading(true);
      setTab("file");
      try {
        const res = await api<{
          path: string;
          content: string;
          size: number;
          sha256?: string;
          isBinary?: boolean;
          decodeError?: string;
        }>(`/api/admin/repos/${encodeURIComponent(reqRepoId)}/file?path=${encodeURIComponent(relPath)}`);
        if (openFileSeqRef.current !== reqSeq || activeRepoIdRef.current !== reqRepoId) return;
        if (opts?.force) {
          fileResetGenRef.current[res.path] = (fileResetGenRef.current[res.path] ?? 0) + 1;
        }
        fileLoadVersionRef.current += 1;
        setSelectedFile({
          path: res.path,
          content: res.content,
          size: res.size,
          sha256: res.sha256 ?? "",
          isBinary: res.isBinary || Boolean(res.decodeError),
          loadVersion: fileLoadVersionRef.current,
        });
        setFileDirty(false);
      } catch (err) {
        if (openFileSeqRef.current !== reqSeq || activeRepoIdRef.current !== reqRepoId) return;
        toast.error(err instanceof Error ? err.message : "Failed to open file");
      } finally {
        if (openFileSeqRef.current === reqSeq && activeRepoIdRef.current === reqRepoId) {
          setFileLoading(false);
        }
      }
    },
    [repoId, fileDirty, selectedFile?.path],
  );

  const [saveConflict, setSaveConflict] = useState<{ repoId: string; path: string; content: string } | null>(null);
  const [revertConflict, setRevertConflict] = useState<DiffEventSummary | null>(null);

  const saveSelectedFile = useCallback(
    async (nextContent: string, force = false, targetOverride?: { repoId: string; path: string }) => {
      const reqRepoId = targetOverride?.repoId ?? repoId;
      const reqPath = targetOverride?.path ?? selectedFile?.path;
      if (!reqPath) return;
      const reqSha256 = targetOverride ? undefined : (selectedFile?.sha256 || undefined);
      try {
        const res = await api<{ ok: boolean; path: string; size: number; sha256: string }>(
          `/api/admin/repos/${encodeURIComponent(reqRepoId)}/file`,
          {
            method: "POST",
            body: JSON.stringify({
              path: reqPath,
              content: nextContent,
              ...(force ? { force: true } : { expectedSha256: reqSha256 }),
            }),
          },
        );
        const stillSameRepo = activeRepoIdRef.current === reqRepoId;
        const stillSameFile = stillSameRepo && activeFilePathRef.current === reqPath;
        if (stillSameFile) {
          setSelectedFile((prev) =>
            prev && prev.path === reqPath
              ? { ...prev, content: nextContent, size: res.size, sha256: res.sha256 }
              : prev,
          );
          setFileDirty(false);
        }
        toast.success(`Saved ${reqPath}`);
        if (stillSameRepo) {
          setTreeRefreshKey((k) => k + 1);
          void loadGitChanges();
        }
      } catch (err) {
        if (isConflictError(err)) {
          if (activeRepoIdRef.current === reqRepoId) {
            setSaveConflict({ repoId: reqRepoId, path: reqPath, content: nextContent });
          }
          return;
        }
        toast.error(err instanceof Error ? err.message : "Failed to save file");
      }
    },
    [selectedFile, repoId, loadGitChanges],
  );

  const selectedGitChange = useMemo(
    () => (selectedFile ? gitChanges.find((f) => f.path === selectedFile.path) : undefined),
    [selectedFile, gitChanges],
  );

  const openGitDiffFor = useCallback((relPath: string) => {
    setTab("diffs");
    setDiffsMode("git");
    setGitFocusPath(relPath);
  }, []);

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
    const targetRepoId = repoId;
    try {
      await api(`/api/admin/repos/${encodeURIComponent(targetRepoId)}/steer`, {
        method: "POST",
        body: JSON.stringify({ action: "add", text }),
      });
      if (steerLoadGuardRef.current.isActiveRepo(targetRepoId)) {
        setSteerText("");
        void loadSteerNotes();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to queue note");
    }
  };

  const deleteSteerNote = async (id: string) => {
    const targetRepoId = repoId;
    try {
      await api(`/api/admin/repos/${encodeURIComponent(targetRepoId)}/steer`, {
        method: "POST",
        body: JSON.stringify({ action: "delete", id }),
      });
      if (steerLoadGuardRef.current.isActiveRepo(targetRepoId)) {
        void loadSteerNotes();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete note");
    }
  };

  const clearAckedSteer = async () => {
    const targetRepoId = repoId;
    try {
      await api(`/api/admin/repos/${encodeURIComponent(targetRepoId)}/steer`, {
        method: "POST",
        body: JSON.stringify({ action: "clear", scope: "acked" }),
      });
      if (steerLoadGuardRef.current.isActiveRepo(targetRepoId)) {
        void loadSteerNotes();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to clear acknowledged notes");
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

  const revert = async (d: DiffEventSummary, force = false) => {
    if (!d.snapshotId) return;
    try {
      const payload = force
        ? { force: true }
        : await (async () => {
            const state = await probeRepoFileState(repoId, d.path);
            return state.exists
              ? { expectedCurrentExists: true, expectedCurrentSha256: state.sha256 }
              : { expectedCurrentExists: false };
          })();
      await revertRepoSnapshotApi(repoId, d.snapshotId, payload);
      toast.success(`Reverted ${d.path}`);
      setTreeRefreshKey((k) => k + 1);
      void loadGitChanges();
    } catch (err) {
      if (isConflictError(err)) {
        setRevertConflict(d);
        return;
      }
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

  const totalDiffCount = diffsMode === "checkpoints" ? diffs.length : gitChanges.length || diffs.length;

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
          <UnderlineTabBar
            className="px-2 shrink-0"
            activeTab={tab}
            onSelect={setTab}
            tabs={[
              { id: "file", label: "File", count: 0, dirty: fileDirty },
              { id: "tools", label: "Tools", count: tools.length },
              { id: "active", label: "Active", count: active.length, pulse: active.length > 0 },
              { id: "outputs", label: "Outputs", count: outputs.length },
              { id: "diffs", label: "Diffs", count: totalDiffCount },
              {
                id: "goals",
                label: "Goals",
                count:
                  goals.filter((g) => g.status === "open").length +
                  steerSummary.unackedCount,
              },
              { id: "preview", label: "Preview", count: panelState ? 1 : 0 },
            ]}
          />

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
                  loadVersion={selectedFile.loadVersion}
                  editStateKey={`${repoId}:${selectedFile.path}:${selectedFile.sha256}:${fileResetGenRef.current[selectedFile.path] ?? 0}`}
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
                    if (fileDirty) {
                      setDiscardConfirm({ kind: "close" });
                      return;
                    }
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
                  <ToolCallsList
                    items={tools}
                    expandedId={expandedTool}
                    onToggle={(id) => setExpandedTool((prev) => (prev === id ? null : id))}
                    hasMore={eventsHasMore.tools}
                    loadingMore={loadingMoreEvents === "tool"}
                    onLoadOlder={() => void loadOlderRepoEvents("tool")}
                  />
                )}
              </div>
            ) : null}

            {/* ACTIVE */}
            {tab === "active" ? (
              <ActiveCallsList
                items={active}
                fullHeight
                onKillPid={(_targetRepoId, pid) => void killPid(pid)}
              />
            ) : null}

            {/* OUTPUTS */}
            {tab === "outputs" ? (
              <div className={cn("space-y-3", outputs.length === 0 && "h-full")}>
                <OutputEventsList
                  items={outputs}
                  fullHeight
                  expandedIds={expandedOutputIds}
                  details={outputDetails}
                  onToggle={(id) => void toggleOutputDetail(id)}
                  onCopy={(id) => void copyOutputDetail(id)}
                  hasMore={eventsHasMore.outputs}
                  loadingMore={loadingMoreEvents === "output"}
                  onLoadOlder={() => void loadOlderRepoEvents("output")}
                />
                {outputs.length > 0 && eventsMeta ? (
                  <p className="text-xs text-muted-foreground text-center">
                    History kept up to {eventsMeta.retentionDays} days, limited by size.
                  </p>
                ) : null}
              </div>
            ) : null}

            {/* GIT MANAGER & CHECKPOINTS */}
            {tab === "diffs" ? (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <Tabs value={diffsMode} onValueChange={(v) => setDiffsMode(v as DiffsMode)}>
                    <TabsList>
                      <TabsTrigger value="git" className="tabular-nums">
                        <GitCompare className="h-3.5 w-3.5" />
                        Git Manager ({gitChanges.length})
                      </TabsTrigger>
                      <TabsTrigger value="checkpoints" className="tabular-nums">
                        Checkpoints ({diffs.length})
                      </TabsTrigger>
                    </TabsList>
                  </Tabs>
                </div>

                {diffsMode === "git" ? (
                  <GitPanel
                    repoId={repoId}
                    readOnly={!repo.allowWrite || repo.pausedWrites || repo.profile === "readonly"}
                    initialTab={initialDiffs.gitTab}
                    focusPath={gitFocusPath}
                    onClearFocusPath={() => setGitFocusPath(null)}
                    onOpenFile={(p) => void openFilePath(p)}
                    onGitStateChange={handleGitStateChange}
                    refreshSignal={gitRefreshSignal}
                  />
                ) : (
                  <DiffEventsList
                    items={diffs}
                    expandedIds={expandedCheckpointDiffIds}
                    details={checkpointDiffDetails}
                    onToggle={(id) => void toggleCheckpointDiffDetail(id)}
                    onRevert={(d) => void revert(d)}
                    hasMore={eventsHasMore.diffs}
                    loadingMore={loadingMoreEvents === "diff"}
                    onLoadOlder={() => void loadOlderRepoEvents("diff")}
                  />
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
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-semibold">Mid-run Notes</span>
                      {steerSummary.unackedCount > 0 ? (
                        <Badge variant="warning" className="text-xs">
                          {steerSummary.unackedCount} unacknowledged
                        </Badge>
                      ) : null}
                    </div>
                    {steerSummary.ackedCount > 0 ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-xs text-muted-foreground"
                        onClick={() => void clearAckedSteer()}
                      >
                        Clear acknowledged
                      </Button>
                    ) : null}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Queue a note for the agent mid-run. Pending notes are shown on the next successful tool response
                    (receipt unconfirmed) and remain unacknowledged until explicitly acknowledged via{" "}
                    <code>check_notes</code> (acknowledgement does not independently verify task completion).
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
                            n.status === "pending"
                              ? "border-warning/40 bg-warning/5"
                              : n.status === "shown"
                                ? "border-primary/40 bg-primary/5"
                                : "border-border/60 bg-background/40 opacity-75",
                          )}
                        >
                          <div className="min-w-0 space-y-1">
                            <div className="whitespace-pre-wrap break-words">{n.text}</div>
                            <div className="flex items-center gap-2 flex-wrap text-xs text-muted-foreground font-mono">
                              <Badge
                                variant={
                                  n.status === "pending"
                                    ? "warning"
                                    : n.status === "shown"
                                      ? "secondary"
                                      : "outline"
                                }
                                className="text-xs px-1.5 py-0"
                              >
                                {n.status === "pending"
                                  ? "Pending"
                                  : n.status === "shown"
                                    ? "Shown (unconfirmed)"
                                    : "Acknowledged"}
                              </Badge>
                              <span>{fmtTime(n.createdAt)}</span>
                              {n.shownCount > 0 ? <span>shown {n.shownCount}x</span> : null}
                              {n.lastShownVia ? <span>via {n.lastShownVia}</span> : null}
                              {n.ackedAt ? <span>acked {fmtTime(n.ackedAt)}</span> : null}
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
      <ConfirmDialog
        open={!!discardConfirm}
        title="Discard unsaved changes?"
        description={
          discardConfirm?.kind === "open"
            ? `You have unsaved edits in ${selectedFile?.path ?? "this file"}. Discard them and open ${discardConfirm.path}?`
            : `You have unsaved edits in ${selectedFile?.path ?? "this file"}. Discard them and close?`
        }
        confirmLabel="Discard"
        destructive
        onClose={() => setDiscardConfirm(null)}
        onConfirm={() => {
          const action = discardConfirm;
          setDiscardConfirm(null);
          if (!action) return;
          if (selectedFile) {
            fileResetGenRef.current[selectedFile.path] = (fileResetGenRef.current[selectedFile.path] ?? 0) + 1;
          }
          if (action.kind === "open") {
            void openFilePath(action.path, { force: true });
          } else {
            setSelectedFile(null);
            setFileDirty(false);
          }
        }}
      />
      <FileConflictDialog
        open={!!saveConflict}
        title="File changed on disk"
        description={
          saveConflict
            ? `${saveConflict.path} was modified on disk after you opened it. Reload the latest version from disk or force overwrite it with your edits.`
            : ""
        }
        reloadLabel="Reload from disk"
        forceLabel="Force Overwrite"
        onReload={() => {
          if (saveConflict && activeRepoIdRef.current === saveConflict.repoId) {
            void openFilePath(saveConflict.path, { force: true });
          }
        }}
        onForce={async () => {
          if (saveConflict) {
            await saveSelectedFile(saveConflict.content, true, {
              repoId: saveConflict.repoId,
              path: saveConflict.path,
            });
          }
        }}
        onClose={() => setSaveConflict(null)}
      />
      <FileConflictDialog
        open={!!revertConflict}
        title="File changed before revert"
        description={
          revertConflict
            ? `${revertConflict.path} changed on disk while preparing to revert. Cancel to inspect it, or force revert to restore the snapshot anyway.`
            : ""
        }
        forceLabel="Force Revert"
        onForce={async () => {
          if (revertConflict) await revert(revertConflict, true);
        }}
        onClose={() => setRevertConflict(null)}
      />
    </div>
  );
}
