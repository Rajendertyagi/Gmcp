import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  createMemoryEntry,
  fetchMemoryContext,
  fetchMemoryInspect,
  fetchMemoryList,
  fetchMemorySearch,
  fetchMemoryStats,
  forgetMemoryEntry,
  formatMemoryApiError,
  isAbortError,
  isMemoryConflictError,
  isMemoryScopeRebindError,
  updateMemoryEntry,
  type MemoryContextResponse,
  type MemoryCreatePayload,
  type MemoryInspectResponse,
  type MemoryKind,
  type MemoryLayer,
  type MemoryPolicyConfig,
  type MemoryScope,
  type MemorySearchHit,
  type MemoryStats,
  type MemoryStatus,
  type MemorySummary,
  type MemoryUpdatePayload,
} from "@/lib/api/memory";
import { createRepoRequestGuard } from "@/lib/repo-request-guard";

export type MemoryListStatusFilter = "active" | "all" | "superseded" | "forgotten" | "expired";

export interface MemoryFiltersState {
  query: string;
  layer: MemoryLayer | "";
  kind: MemoryKind | "";
  status: MemoryListStatusFilter;
  tagsText: string;
}

export const DEFAULT_MEMORY_FILTERS: MemoryFiltersState = {
  query: "",
  layer: "",
  kind: "",
  status: "active",
  tagsText: "",
};

export type MemoryStaleBanner = "sse" | "conflict" | "rebind" | null;

export interface MemoryListRow {
  id: string;
  scopeKey: string;
  repoId: string | null;
  layer: MemoryLayer;
  kind: MemoryKind;
  title: string;
  excerpt: string;
  tags: string[];
  entity: string | null;
  sourceRef: string | null;
  createdMs: number;
  updatedMs: number;
  eventMs: number | null;
  expiresMs: number | null;
  status: MemoryStatus;
  stale?: boolean;
  score?: number;
}

function parseTagsInput(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  );
}

function summaryToRow(item: MemorySummary): MemoryListRow {
  return {
    id: item.id,
    scopeKey: item.scopeKey,
    repoId: item.repoId,
    layer: item.layer,
    kind: item.kind,
    title: item.title,
    excerpt: item.excerpt,
    tags: item.tags,
    entity: item.entity,
    sourceRef: item.sourceRef,
    createdMs: item.createdMs,
    updatedMs: item.updatedMs,
    eventMs: item.eventMs,
    expiresMs: item.expiresMs,
    status: item.status,
  };
}

function searchHitToRow(hit: MemorySearchHit): MemoryListRow {
  return {
    id: hit.id,
    scopeKey: hit.scopeKey,
    repoId: hit.repoId,
    layer: hit.layer,
    kind: hit.kind,
    title: hit.title,
    excerpt: hit.snippet,
    tags: hit.tags,
    entity: hit.entity,
    sourceRef: hit.sourceRef,
    createdMs: hit.createdMs,
    updatedMs: hit.updatedMs,
    eventMs: hit.eventMs,
    expiresMs: hit.expiresMs,
    status: "active",
    stale: hit.stale,
    score: hit.score,
  };
}

export function useWorkspaceMemory(repoId: string, isTabActive: boolean) {
  const guardRef = useRef(createRepoRequestGuard(repoId));
  const listAcRef = useRef<AbortController | null>(null);
  const detailAcRef = useRef<AbortController | null>(null);
  const contextAcRef = useRef<AbortController | null>(null);
  const statsAcRef = useRef<AbortController | null>(null);

  const [filters, setFilters] = useState<MemoryFiltersState>(DEFAULT_MEMORY_FILTERS);
  const [rows, setRows] = useState<MemoryListRow[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [isSearchMode, setIsSearchMode] = useState(false);
  const [listLoading, setListLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);

  const [memoryGeneration, setMemoryGeneration] = useState<string | null>(null);
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [policy, setPolicy] = useState<MemoryPolicyConfig | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<MemoryInspectResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [editing, setEditingState] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [staleBanner, setStaleBanner] = useState<MemoryStaleBanner>(null);

  const [contextPack, setContextPack] = useState<MemoryContextResponse | null>(null);
  const [contextLoading, setContextLoading] = useState(false);
  const [contextError, setContextError] = useState<string | null>(null);

  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const detailRef = useRef(detail);
  detailRef.current = detail;
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const staleBannerRef = useRef(staleBanner);
  staleBannerRef.current = staleBanner;
  const isTabActiveRef = useRef(isTabActive);
  isTabActiveRef.current = isTabActive;
  const generationRef = useRef(memoryGeneration);
  generationRef.current = memoryGeneration;
  const rowsLengthRef = useRef(0);
  rowsLengthRef.current = rows.length;

  const scope = useMemo<MemoryScope>(() => ({ kind: "repo", repoId }), [repoId]);

  const abortAll = useCallback(() => {
    listAcRef.current?.abort();
    listAcRef.current = null;
    detailAcRef.current?.abort();
    detailAcRef.current = null;
    contextAcRef.current?.abort();
    contextAcRef.current = null;
    statsAcRef.current?.abort();
    statsAcRef.current = null;
  }, []);

  useLayoutEffect(() => {
    const guard = guardRef.current;
    guard.activateRepo(repoId);
    abortAll();
    setFilters(DEFAULT_MEMORY_FILTERS);
    setRows([]);
    setTotal(0);
    setHasMore(false);
    setIsSearchMode(false);
    setListLoading(false);
    setLoadingMore(false);
    setListError(null);
    setHasLoadedOnce(false);
    setMemoryGeneration(null);
    setStats(null);
    setPolicy(null);
    setSelectedId(null);
    setDetail(null);
    setDetailLoading(false);
    setDetailError(null);
    setEditingState(false);
    setMutating(false);
    setStaleBanner(null);
    setContextPack(null);
    setContextLoading(false);
    setContextError(null);
    return () => {
      abortAll();
      guard.invalidate();
    };
  }, [repoId, abortAll]);

  const setCapturedGeneration = useCallback((nextGen?: string | null) => {
    generationRef.current = nextGen ?? null;
    setMemoryGeneration(nextGen ?? null);
  }, []);

  const applyBackgroundGeneration = useCallback((nextGen?: string) => {
    if (!nextGen || editingRef.current) return;
    generationRef.current = nextGen;
    setMemoryGeneration(nextGen);
  }, []);

  const refreshStats = useCallback(async () => {
    if (!guardRef.current.canStartRequest(repoId)) return;
    statsAcRef.current?.abort();
    const ac = new AbortController();
    statsAcRef.current = ac;
    const token = guardRef.current.beginChannel("memory:stats", repoId);
    try {
      const res = await fetchMemoryStats(scope, ac.signal);
      if (!guardRef.current.isChannelCurrent(token)) return;
      setStats(res.stats);
      if (res.policy) setPolicy(res.policy);
      applyBackgroundGeneration(res.memoryGeneration);
    } catch (err) {
      if (isAbortError(err) || !guardRef.current.isChannelCurrent(token)) return;
      // Stats badge failures stay non-blocking
    }
  }, [repoId, scope, applyBackgroundGeneration]);


  // Fetch active count once on repo mount/switch for the tab badge
  useEffect(() => {
    void refreshStats();
  }, [refreshStats]);

  const loadList = useCallback(
    async (opts: { append?: boolean; overrideFilters?: MemoryFiltersState } = {}) => {
      if (!guardRef.current.canStartRequest(repoId)) return;
      const f = opts.overrideFilters ?? filtersRef.current;
      const trimmedQuery = f.query.trim();
      const searching = trimmedQuery.length > 0;
      const append = Boolean(opts.append) && !searching;

      listAcRef.current?.abort();
      const ac = new AbortController();
      listAcRef.current = ac;
      const token = guardRef.current.beginChannel("memory:list", repoId);

      if (append) setLoadingMore(true);
      else setListLoading(true);
      setListError(null);

      try {
        const tags = parseTagsInput(f.tagsText);
        if (searching) {
          const res = await fetchMemorySearch(
            scope,
            {
              query: trimmedQuery,
              ...(f.layer ? { layer: f.layer } : {}),
              ...(f.kind ? { kind: f.kind } : {}),
              ...(tags.length > 0 ? { tags } : {}),
              includeStats: true,
              limit: 20,
            },
            ac.signal,
          );
          if (!guardRef.current.isChannelCurrent(token)) return;
          setIsSearchMode(true);
          setRows(res.hits.map(searchHitToRow));
          setTotal(res.count);
          setHasMore(false);
          applyBackgroundGeneration(res.memoryGeneration);
          if (res.stats) setStats(res.stats);
          setHasLoadedOnce(true);
        } else {
          const offset = append ? rowsLengthRef.current : 0;
          const res = await fetchMemoryList(
            scope,
            {
              status: f.status,
              ...(f.layer ? { layer: f.layer } : {}),
              ...(f.kind ? { kind: f.kind } : {}),
              ...(tags.length > 0 ? { tags } : {}),
              includeExpired: f.status === "all",
              includeStats: !append,
              limit: 25,
              offset,
            },
            ac.signal,
          );
          if (!guardRef.current.isChannelCurrent(token)) return;
          const mapped = res.items.map(summaryToRow);
          setIsSearchMode(false);
          setRows((prev) => (append ? [...prev, ...mapped] : mapped));
          setTotal(res.total);
          setHasMore(res.hasMore);
          applyBackgroundGeneration(res.memoryGeneration);
          if (res.stats) setStats(res.stats);
          setHasLoadedOnce(true);
        }
      } catch (err) {
        if (isAbortError(err) || !guardRef.current.isChannelCurrent(token)) return;
        setListError(formatMemoryApiError(err, "Failed to load memories."));
      } finally {
        if (guardRef.current.isChannelCurrent(token)) {
          setListLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [repoId, scope, applyBackgroundGeneration],
  );

  // Load list when the Memory tab becomes active or filters change
  useEffect(() => {
    if (!isTabActive) return;
    const delay = filters.query.trim().length > 0 ? 180 : 0;
    const timer = setTimeout(() => {
      void loadList();
    }, delay);
    return () => clearTimeout(timer);
  }, [isTabActive, filters, loadList]);

  const inspectItem = useCallback(
    async (id: string) => {
      if (!guardRef.current.canStartRequest(repoId)) return;
      detailAcRef.current?.abort();
      const ac = new AbortController();
      detailAcRef.current = ac;
      const token = guardRef.current.beginChannel("memory:detail", repoId);
      setDetailLoading(true);
      setDetailError(null);
      try {
        const res = await fetchMemoryInspect(scope, id, { includeHistory: true, historyLimit: 20 }, ac.signal);
        if (!guardRef.current.isChannelCurrent(token)) return;
        setDetail(res);
        applyBackgroundGeneration(res.memoryGeneration);
      } catch (err) {
        if (isAbortError(err) || !guardRef.current.isChannelCurrent(token)) return;
        setDetail(null);
        setDetailError(formatMemoryApiError(err, "Failed to load memory details."));
      } finally {
        if (guardRef.current.isChannelCurrent(token)) {
          setDetailLoading(false);
        }
      }
    },
    [repoId, scope, applyBackgroundGeneration],
  );

  const setEditing = useCallback(
    (next: boolean, opts?: { skipRefresh?: boolean }) => {
      const wasEditing = editingRef.current;
      editingRef.current = next;
      setEditingState(next);
      if (wasEditing && !next && !opts?.skipRefresh) {
        void refreshStats();
        if (staleBannerRef.current === "sse" && selectedIdRef.current) {
          setStaleBanner(null);
          void inspectItem(selectedIdRef.current);
        }
      }
    },
    [refreshStats, inspectItem],
  );

  const selectItem = useCallback(
    (id: string | null) => {
      setSelectedId(id);
      setStaleBanner(null);
      setEditing(false, { skipRefresh: Boolean(id) });
      if (!id) {
        detailAcRef.current?.abort();
        guardRef.current.invalidateChannel("memory:detail");
        setDetail(null);
        setDetailError(null);
        setDetailLoading(false);
        return;
      }
      if (detailRef.current?.entry.id !== id) {
        setDetail(null);
        setDetailError(null);
      }
      void inspectItem(id);
    },
    [inspectItem, setEditing],
  );

  const reloadSelected = useCallback(async () => {
    setStaleBanner(null);
    setEditing(false, { skipRefresh: true });
    await loadList();
    const id = selectedIdRef.current;
    if (id) {
      await inspectItem(id);
    }
  }, [inspectItem, loadList, setEditing]);

  const clearContext = useCallback(() => {
    contextAcRef.current?.abort();
    guardRef.current.invalidateChannel("memory:context");
    setContextPack(null);
    setContextError(null);
    setContextLoading(false);
  }, []);

  const loadContext = useCallback(
    async (opts: { query?: string; maxChars?: number; includeGlobal?: boolean }) => {
      if (!guardRef.current.canStartRequest(repoId)) return;
      contextAcRef.current?.abort();
      const ac = new AbortController();
      contextAcRef.current = ac;
      const token = guardRef.current.beginChannel("memory:context", repoId);
      setContextLoading(true);
      setContextError(null);
      try {
        const res = await fetchMemoryContext(scope, opts, ac.signal);
        if (!guardRef.current.isChannelCurrent(token)) return;
        setContextPack(res);
        applyBackgroundGeneration(res.memoryGeneration);
      } catch (err) {
        if (isAbortError(err) || !guardRef.current.isChannelCurrent(token)) return;
        setContextError(formatMemoryApiError(err, "Failed to load context preview."));
      } finally {
        if (guardRef.current.isChannelCurrent(token)) {
          setContextLoading(false);
        }
      }
    },
    [repoId, scope, applyBackgroundGeneration],
  );

  const ensureGeneration = useCallback(async (): Promise<string | undefined> => {
    if (generationRef.current) return generationRef.current;
    const res = await fetchMemoryStats(scope);
    if (res.memoryGeneration) {
      setCapturedGeneration(res.memoryGeneration);
      return res.memoryGeneration;
    }
    return undefined;
  }, [scope, setCapturedGeneration]);

  const createEntry = useCallback(
    async (payload: Omit<MemoryCreatePayload, "expectedGeneration">): Promise<string | null> => {
      if (!guardRef.current.canStartRequest(repoId)) return null;
      const gen = guardRef.current.currentGenerationToken();
      setMutating(true);
      try {
        const expectedGeneration = await ensureGeneration();
        if (!guardRef.current.isGenerationCurrent(gen)) return null;
        const res = await createMemoryEntry(scope, {
          ...payload,
          ...(expectedGeneration ? { expectedGeneration } : {}),
        });
        if (!guardRef.current.isGenerationCurrent(gen)) return null;
        if (res.memoryGeneration) setCapturedGeneration(res.memoryGeneration);
        clearContext();
        toast.success(res.deduplicated ? "Already saved (matching memory exists)" : "Saved for future chats");
        setSelectedId(res.entry.id);
        setEditing(false, { skipRefresh: true });
        setStaleBanner(null);
        await Promise.all([loadList(), inspectItem(res.entry.id), refreshStats()]);
        return res.entry.id;
      } catch (err) {
        if (!guardRef.current.isGenerationCurrent(gen)) return null;
        if (isMemoryScopeRebindError(err)) {
          setStaleBanner("rebind");
        }
        toast.error(formatMemoryApiError(err, "Failed to save memory."));
        return null;
      } finally {
        if (guardRef.current.isGenerationCurrent(gen)) {
          setMutating(false);
        }
      }
    },
    [repoId, scope, ensureGeneration, setCapturedGeneration, clearContext, loadList, inspectItem, refreshStats, setEditing],
  );

  const updateEntry = useCallback(
    async (id: string, payload: Omit<MemoryUpdatePayload, "expectedGeneration">): Promise<boolean> => {
      if (!guardRef.current.canStartRequest(repoId)) return false;
      const gen = guardRef.current.currentGenerationToken();
      setMutating(true);
      try {
        const expectedGeneration = await ensureGeneration();
        if (!guardRef.current.isGenerationCurrent(gen)) return false;
        const res = await updateMemoryEntry(scope, id, {
          ...payload,
          ...(expectedGeneration ? { expectedGeneration } : {}),
        });
        if (!guardRef.current.isGenerationCurrent(gen)) return false;
        if (res.memoryGeneration) setCapturedGeneration(res.memoryGeneration);
        clearContext();
        setEditing(false, { skipRefresh: true });
        setStaleBanner(null);
        setSelectedId(res.entry.id);
        toast.success(res.unchanged ? "No changes to save" : "Memory updated");
        await Promise.all([loadList(), inspectItem(res.entry.id), refreshStats()]);
        return true;
      } catch (err) {
        if (!guardRef.current.isGenerationCurrent(gen)) return false;
        if (isMemoryConflictError(err)) {
          setStaleBanner("conflict");
        } else if (isMemoryScopeRebindError(err)) {
          setStaleBanner("rebind");
        }
        toast.error(formatMemoryApiError(err, "Failed to update memory."));
        return false;
      } finally {
        if (guardRef.current.isGenerationCurrent(gen)) {
          setMutating(false);
        }
      }
    },
    [repoId, scope, ensureGeneration, setCapturedGeneration, clearContext, loadList, inspectItem, refreshStats, setEditing],
  );

  const forgetEntry = useCallback(
    async (id: string): Promise<boolean> => {
      if (!guardRef.current.canStartRequest(repoId)) return false;
      const gen = guardRef.current.currentGenerationToken();
      setMutating(true);
      try {
        const expectedGeneration = await ensureGeneration();
        if (!guardRef.current.isGenerationCurrent(gen)) return false;
        const res = await forgetMemoryEntry(scope, id, expectedGeneration);
        if (!guardRef.current.isGenerationCurrent(gen)) return false;
        if (res.memoryGeneration) setCapturedGeneration(res.memoryGeneration);
        clearContext();
        setEditing(false, { skipRefresh: true });
        setStaleBanner(null);
        toast.success(res.alreadyForgotten ? "Already forgotten" : "Memory forgotten");
        await Promise.all([loadList(), inspectItem(res.entry.id), refreshStats()]);
        return true;
      } catch (err) {
        if (!guardRef.current.isGenerationCurrent(gen)) return false;
        if (isMemoryConflictError(err)) {
          setStaleBanner("conflict");
        } else if (isMemoryScopeRebindError(err)) {
          setStaleBanner("rebind");
        }
        toast.error(formatMemoryApiError(err, "Failed to forget memory."));
        return false;
      } finally {
        if (guardRef.current.isGenerationCurrent(gen)) {
          setMutating(false);
        }
      }
    },
    [repoId, scope, ensureGeneration, setCapturedGeneration, clearContext, loadList, inspectItem, refreshStats, setEditing],
  );

  const handleMemorySignal = useCallback(() => {
    if (!guardRef.current.isActiveRepo(repoId)) return;
    clearContext();
    void refreshStats();
    if (!isTabActiveRef.current) return;
    void loadList();
    if (editingRef.current) {
      // Active-draft protection: keep typed draft intact, surface reload banner
      setStaleBanner("sse");
      return;
    }
    const currentSelected = selectedIdRef.current;
    if (currentSelected) {
      void inspectItem(currentSelected);
    }
  }, [repoId, clearContext, refreshStats, loadList, inspectItem]);

  const updateFilters = useCallback((patch: Partial<MemoryFiltersState>) => {
    setFilters((prev) => ({ ...prev, ...patch }));
  }, []);

  const clearFilters = useCallback(() => {
    setFilters((prev) => ({
      ...DEFAULT_MEMORY_FILTERS,
      query: prev.query,
    }));
  }, []);

  const activeFilterCount = useMemo(() => {
    let count = 0;
    if (filters.layer) count += 1;
    if (filters.kind) count += 1;
    if (filters.status !== "active") count += 1;
    if (parseTagsInput(filters.tagsText).length > 0) count += 1;
    return count;
  }, [filters]);

  return {
    filters,
    updateFilters,
    clearFilters,
    activeFilterCount,
    rows,
    total,
    hasMore,
    isSearchMode,
    listLoading,
    loadingMore,
    listError,
    hasLoadedOnce,
    memoryGeneration,
    stats,
    policy,
    selectedId,
    detail,
    detailLoading,
    detailError,
    editing,
    setEditing,
    mutating,
    staleBanner,
    dismissStaleBanner: () => setStaleBanner(null),
    contextPack,
    contextLoading,
    contextError,
    loadList,
    loadMore: () => loadList({ append: true }),
    selectItem,
    reloadSelected,
    createEntry,
    updateEntry,
    forgetEntry,
    loadContext,
    clearContext,
    refreshStats,
    handleMemorySignal,
  };
}
