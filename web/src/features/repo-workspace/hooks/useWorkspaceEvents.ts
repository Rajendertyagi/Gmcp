import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { appendUniqueEvents, prependUniqueEvent } from "@/components/event-feeds";
import {
  api,
  subscribeRepoEvents,
  type ActiveCall,
  type DiffEvent,
  type DiffEventSummary,
  type EventHistoryMeta,
  type EventPageResult,
  type LiveRepoEvent,
  type OutputEvent,
  type OutputEventSummary,
  type PanelState,
  type ToolEvent,
} from "@/lib/api";
import { isConflictError, probeRepoFileState, revertRepoSnapshotApi } from "@/lib/api/files";
import { createRepoRequestGuard, type RepoGenerationToken } from "@/lib/repo-request-guard";
import { MUTATING_TOOLS, type RevertConflictState } from "../types";

export interface UseWorkspaceEventsOptions {
  repoId: string;
  defaultMaxItemsPerRepo: number;
  onGoalsSignal: () => void;
  onSteerSignal: () => void;
  onMemorySignal: () => void;
  onPanelSignal: (panel: PanelState | null, opts: { fromLiveEvent: boolean }) => void;
  onMutatingToolRefresh: () => void;
}

export function useWorkspaceEvents({
  repoId,
  defaultMaxItemsPerRepo,
  onGoalsSignal,
  onSteerSignal,
  onMemorySignal,
  onPanelSignal,
  onMutatingToolRefresh,
}: UseWorkspaceEventsOptions) {
  const guardRef = useRef(createRepoRequestGuard(repoId));
  const [connected, setConnected] = useState(false);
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
  const [expandedTool, setExpandedTool] = useState<string | null>(null);
  const [revertConflict, setRevertConflict] = useState<RevertConflictState | null>(null);

  const maxItemsPerRepoRef = useRef(defaultMaxItemsPerRepo);
  maxItemsPerRepoRef.current = eventsMeta?.maxItemsPerRepo ?? defaultMaxItemsPerRepo;

  const outputIdSetRef = useRef<Set<string>>(new Set());
  const diffIdSetRef = useRef<Set<string>>(new Set());
  const toolsRef = useRef(tools);
  toolsRef.current = tools;
  const outputsRef = useRef(outputs);
  outputsRef.current = outputs;
  const diffsRef = useRef(diffs);
  diffsRef.current = diffs;
  const outputDetailsRef = useRef(outputDetails);
  outputDetailsRef.current = outputDetails;
  const checkpointDiffDetailsRef = useRef(checkpointDiffDetails);
  checkpointDiffDetailsRef.current = checkpointDiffDetails;

  useLayoutEffect(() => {
    const guard = guardRef.current;
    guard.activateRepo(repoId);
    setConnected(false);
    setActive([]);
    setTools([]);
    setOutputs([]);
    setDiffs([]);
    outputIdSetRef.current = new Set();
    diffIdSetRef.current = new Set();
    setEventsMeta(null);
    setEventsHasMore({ tools: false, outputs: false, diffs: false });
    setLoadingMoreEvents(null);
    setExpandedOutputIds(new Set());
    setOutputDetails({});
    setExpandedCheckpointDiffIds(new Set());
    setCheckpointDiffDetails({});
    setExpandedTool(null);
    setRevertConflict(null);
    return () => {
      guard.invalidate();
    };
  }, [repoId]);

  // Prune cached full details once rows age out of the capped live lists
  useEffect(() => {
    const keep = new Set(outputs.map((o) => o.id));
    outputIdSetRef.current = keep;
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
    diffIdSetRef.current = keep;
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

  const onDebouncedRefresh = useEffectEvent((token: RepoGenerationToken) => {
    if (!guardRef.current.isGenerationCurrent(token)) return;
    onMutatingToolRefresh();
  });

  const onDebouncedMemorySignal = useEffectEvent((token: RepoGenerationToken) => {
    if (!guardRef.current.isGenerationCurrent(token)) return;
    onMemorySignal();
  });

  const onSseStatus = useEffectEvent((isConnected: boolean, token: RepoGenerationToken) => {
    if (!guardRef.current.isGenerationCurrent(token)) return;
    setConnected(isConnected);
  });

  const onSseEvent = useEffectEvent(
    (
      evt: LiveRepoEvent,
      token: RepoGenerationToken,
      scheduleRefresh: () => void,
      scheduleMemoryRefresh: () => void,
      isReconnectSnapshot: () => boolean,
    ) => {
      if (!guardRef.current.isGenerationCurrent(token)) return;
      if (evt.type === "snapshot") {
        const reconnected = isReconnectSnapshot();
        guardRef.current.invalidateChannel("page:tool");
        guardRef.current.invalidateChannel("page:output");
        guardRef.current.invalidateChannel("page:diff");
        setLoadingMoreEvents(null);
        setActive(evt.active);
        setTools(evt.tools);
        outputIdSetRef.current = new Set(evt.outputs.map((o) => o.id));
        diffIdSetRef.current = new Set(evt.diffs.map((d) => d.id));
        setOutputs(evt.outputs);
        setDiffs(evt.diffs);
        if (evt.meta) {
          setEventsMeta(evt.meta);
          setEventsHasMore(evt.meta.hasMore);
        }
        onPanelSignal(evt.panel ?? null, { fromLiveEvent: false });
        if (reconnected) {
          scheduleMemoryRefresh();
        }
      } else if (evt.type === "active") {
        setActive(evt.active);
      } else if (evt.type === "tool") {
        setTools((prev) => prependUniqueEvent(prev, evt.item, maxItemsPerRepoRef.current));
        if (MUTATING_TOOLS.has(evt.item.tool)) scheduleRefresh();
      } else if (evt.type === "output") {
        setOutputs((prev) => {
          const next = prependUniqueEvent(prev, evt.item, maxItemsPerRepoRef.current);
          outputIdSetRef.current = new Set(next.map((o) => o.id));
          return next;
        });
      } else if (evt.type === "diff") {
        setDiffs((prev) => {
          const next = prependUniqueEvent(prev, evt.item, maxItemsPerRepoRef.current);
          diffIdSetRef.current = new Set(next.map((d) => d.id));
          return next;
        });
        scheduleRefresh();
      } else if (evt.type === "goals") {
        onGoalsSignal();
      } else if (evt.type === "steer") {
        onSteerSignal();
      } else if (evt.type === "memory") {
        scheduleMemoryRefresh();
      } else if (evt.type === "panel") {
        onPanelSignal(evt.panel, { fromLiveEvent: true });
      }
    },
  );

  useEffect(() => {
    const token = guardRef.current.currentGenerationToken();
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let memoryRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    let hasSeenSnapshot = false;
    const isReconnectSnapshot = () => {
      const wasSeen = hasSeenSnapshot;
      hasSeenSnapshot = true;
      return wasSeen;
    };
    const scheduleRefresh = () => {
      if (!guardRef.current.isGenerationCurrent(token)) return;
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        onDebouncedRefresh(token);
      }, 350);
    };
    const scheduleMemoryRefresh = () => {
      if (!guardRef.current.isGenerationCurrent(token)) return;
      if (memoryRefreshTimer) clearTimeout(memoryRefreshTimer);
      memoryRefreshTimer = setTimeout(() => {
        memoryRefreshTimer = null;
        onDebouncedMemorySignal(token);
      }, 350);
    };

    const unsub = subscribeRepoEvents(
      repoId,
      (evt) => onSseEvent(evt, token, scheduleRefresh, scheduleMemoryRefresh, isReconnectSnapshot),
      (isConnected) => onSseStatus(isConnected, token),
    );

    return () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      if (memoryRefreshTimer) clearTimeout(memoryRefreshTimer);
      unsub();
    };
  }, [repoId]);

  const killPid = useCallback(
    async (pid: number) => {
      if (!guardRef.current.canStartRequest(repoId)) return;
      const gen = guardRef.current.currentGenerationToken();
      try {
        const res = await api<{ killed: boolean }>(`/api/admin/repos/${encodeURIComponent(gen.repoId)}/cmd/kill`, {
          method: "POST",
          body: JSON.stringify({ pid }),
        });
        if (!guardRef.current.isGenerationCurrent(gen)) return;
        if (res.killed) toast.success(`Terminated PID ${pid}`);
        else toast.error(`PID ${pid} is no longer running`);
      } catch (err) {
        if (!guardRef.current.isGenerationCurrent(gen)) return;
        toast.error(err instanceof Error ? err.message : "Kill failed");
      }
    },
    [repoId],
  );

  const toggleOutputDetail = useCallback(
    async (id: string) => {
      if (!guardRef.current.canStartRequest(repoId)) return;
      setExpandedOutputIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
      if (outputDetailsRef.current[id]) return;
      const token = guardRef.current.beginChannel(`outputDetail:${id}`, repoId);
      setOutputDetails((prev) => ({ ...prev, [id]: "loading" }));
      try {
        const res = await api<{ ok: boolean; item: OutputEvent }>(
          `/api/admin/events/detail?type=output&id=${encodeURIComponent(id)}`,
        );
        if (!guardRef.current.isChannelCurrent(token) || !outputIdSetRef.current.has(id)) return;
        setOutputDetails((prev) => ({ ...prev, [id]: res.item }));
      } catch {
        if (!guardRef.current.isChannelCurrent(token) || !outputIdSetRef.current.has(id)) return;
        setOutputDetails((prev) => ({ ...prev, [id]: "missing" }));
      }
    },
    [repoId],
  );

  const copyOutputDetail = useCallback(
    async (id: string) => {
      if (!guardRef.current.canStartRequest(repoId)) return;
      const existing = outputDetailsRef.current[id];
      if (existing && existing !== "loading" && existing !== "missing") {
        void navigator.clipboard.writeText(existing.stdout + (existing.stderr ? `\n${existing.stderr}` : ""));
        toast.success("Output copied");
        return;
      }
      const token = guardRef.current.beginChannel(`outputCopy:${id}`, repoId);
      try {
        const res = await api<{ ok: boolean; item: OutputEvent }>(
          `/api/admin/events/detail?type=output&id=${encodeURIComponent(id)}`,
        );
        if (!guardRef.current.isChannelCurrent(token)) return;
        if (outputIdSetRef.current.has(id)) {
          setOutputDetails((prev) => ({ ...prev, [id]: res.item }));
        }
        void navigator.clipboard.writeText(res.item.stdout + (res.item.stderr ? `\n${res.item.stderr}` : ""));
        toast.success("Output copied");
      } catch {
        if (!guardRef.current.isChannelCurrent(token)) return;
        toast.error("Output detail is no longer available");
      }
    },
    [repoId],
  );

  const toggleCheckpointDiffDetail = useCallback(
    async (id: string) => {
      if (!guardRef.current.canStartRequest(repoId)) return;
      setExpandedCheckpointDiffIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
      if (checkpointDiffDetailsRef.current[id]) return;
      const token = guardRef.current.beginChannel(`diffDetail:${id}`, repoId);
      setCheckpointDiffDetails((prev) => ({ ...prev, [id]: "loading" }));
      try {
        const res = await api<{ ok: boolean; item: DiffEvent }>(
          `/api/admin/events/detail?type=diff&id=${encodeURIComponent(id)}`,
        );
        if (!guardRef.current.isChannelCurrent(token) || !diffIdSetRef.current.has(id)) return;
        setCheckpointDiffDetails((prev) => ({ ...prev, [id]: res.item }));
      } catch {
        if (!guardRef.current.isChannelCurrent(token) || !diffIdSetRef.current.has(id)) return;
        setCheckpointDiffDetails((prev) => ({ ...prev, [id]: "missing" }));
      }
    },
    [repoId],
  );

  const loadOlderRepoEvents = useCallback(
    async (kind: "tool" | "output" | "diff") => {
      if (loadingMoreEvents || !guardRef.current.canStartRequest(repoId)) return;
      const list = kind === "tool" ? toolsRef.current : kind === "output" ? outputsRef.current : diffsRef.current;
      const last = list[list.length - 1];
      if (!last) return;
      const token = guardRef.current.beginChannel(`page:${kind}`, repoId);
      setLoadingMoreEvents(kind);
      try {
        const qs = new URLSearchParams({
          type: kind,
          repoId: token.repoId,
          beforeTs: last.ts,
          beforeId: last.id,
        });
        if (kind === "tool") {
          const res = await api<EventPageResult<ToolEvent>>(`/api/admin/events/page?${qs.toString()}`);
          if (!guardRef.current.isChannelCurrent(token)) return;
          setTools((prev) => appendUniqueEvents(prev, res.items));
          setEventsHasMore((prev) => ({ ...prev, tools: res.hasMore }));
        } else if (kind === "output") {
          const res = await api<EventPageResult<OutputEventSummary>>(`/api/admin/events/page?${qs.toString()}`);
          if (!guardRef.current.isChannelCurrent(token)) return;
          setOutputs((prev) => {
            const next = appendUniqueEvents(prev, res.items);
            outputIdSetRef.current = new Set(next.map((o) => o.id));
            return next;
          });
          setEventsHasMore((prev) => ({ ...prev, outputs: res.hasMore }));
        } else {
          const res = await api<EventPageResult<DiffEventSummary>>(`/api/admin/events/page?${qs.toString()}`);
          if (!guardRef.current.isChannelCurrent(token)) return;
          setDiffs((prev) => {
            const next = appendUniqueEvents(prev, res.items);
            diffIdSetRef.current = new Set(next.map((d) => d.id));
            return next;
          });
          setEventsHasMore((prev) => ({ ...prev, diffs: res.hasMore }));
        }
      } catch (err) {
        if (!guardRef.current.isChannelCurrent(token)) return;
        toast.error(err instanceof Error ? err.message : "Failed to load older items");
      } finally {
        if (guardRef.current.isChannelCurrent(token)) {
          setLoadingMoreEvents(null);
        }
      }
    },
    [loadingMoreEvents, repoId],
  );

  const revert = useCallback(
    async (d: DiffEventSummary, force = false, conflictToken?: RepoGenerationToken) => {
      if (!d.snapshotId) return;
      if (!guardRef.current.canStartRequest(repoId)) return;
      if (conflictToken && !guardRef.current.isGenerationCurrent(conflictToken)) return;
      const token = guardRef.current.beginChannel("revert", repoId);
      try {
        const payload = force
          ? { force: true }
          : await (async () => {
              const state = await probeRepoFileState(token.repoId, d.path);
              return state.exists
                ? { expectedCurrentExists: true, expectedCurrentSha256: state.sha256 }
                : { expectedCurrentExists: false };
            })();
        if (!guardRef.current.isChannelCurrent(token)) return;
        await revertRepoSnapshotApi(token.repoId, d.snapshotId, payload);
        if (!guardRef.current.isChannelCurrent(token)) return;
        toast.success(`Reverted ${d.path}`);
        onMutatingToolRefresh();
      } catch (err) {
        if (!guardRef.current.isChannelCurrent(token)) return;
        if (isConflictError(err)) {
          setRevertConflict({ repoId: token.repoId, generation: token.generation, diff: d });
          return;
        }
        toast.error(err instanceof Error ? err.message : "Revert failed");
      }
    },
    [repoId, onMutatingToolRefresh],
  );

  const forceRevertConflict = useCallback(() => {
    const conflict = revertConflict;
    setRevertConflict(null);
    if (!conflict || !guardRef.current.isGenerationCurrent(conflict)) return;
    void revert(conflict.diff, true, conflict);
  }, [revertConflict, revert]);

  return {
    connected,
    active,
    tools,
    outputs,
    diffs,
    eventsMeta,
    eventsHasMore,
    loadingMoreEvents,
    expandedOutputIds,
    outputDetails,
    expandedCheckpointDiffIds,
    checkpointDiffDetails,
    expandedTool,
    setExpandedTool,
    revertConflict,
    setRevertConflict,
    killPid,
    toggleOutputDetail,
    copyOutputDetail,
    toggleCheckpointDiffDetail,
    loadOlderRepoEvents,
    revert,
    forceRevertConflict,
  };
}
