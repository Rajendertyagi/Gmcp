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

  const [stateRepoId, setStateRepoId] = useState(repoId);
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
  const [creating, setCreatingState] = useState(false);
  const detailRef = useRef(detail);
  detailRef.current = detail;
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const creatingRef = useRef(creating);
  creatingRef.current = creating;
  const staleBannerRef = useRef(staleBanner);
  staleBannerRef.current = staleBanner;
  const isTabActiveRef = useRef(isTabActive);
  isTabActiveRef.current = isTabActive;
  const generationRef = useRef(memoryGeneration);
  generationRef.current = memoryGeneration;
  const draftGenerationRef = useRef<string | null>(null);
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
    setStateRepoId(repoId);
    filtersRef.current = DEFAULT_MEMORY_FILTERS;
    selectedIdRef.current = null;
    detailRef.current = null;
    generationRef.current = null;
    staleBannerRef.current = null;
    rowsLengthRef.current = 0;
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
    setCreatingState(false);
    editingRef.current = false;
    creatingRef.current = false;
    draftGenerationRef.current = null;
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
    if (!nextGen || editingRef.current || creatingRef.current) return;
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


  // Fetch active count once on repo mount/switch when the Memory tab is inactive (active tab gets stats via loadList)
  useEffect(() => {
    if (isTabActiveRef.current) return;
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
          if (res.policy) setPolicy(res.policy);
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
          if (res.policy) setPolicy(res.policy);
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
      if (next) {
        creatingRef.current = false;
        setCreatingState(false);
        draftGenerationRef.current = generationRef.current;
        guardRef.current.advanceFileSelection();
      } else if (wasEditing) {
        draftGenerationRef.current = null;
        if (!opts?.skipRefresh) {
          guardRef.current.advanceFileSelection();
          void refreshStats();
          if (staleBannerRef.current === "sse" && selectedIdRef.current) {
            setStaleBanner(null);
            void inspectItem(selectedIdRef.current);
          }
        }
      }
    },
    [refreshStats, inspectItem],
  );

  const setCreating = useCallback(
    (next: boolean, opts?: { skipRefresh?: boolean }) => {
      const wasCreating = creatingRef.current;
      creatingRef.current = next;
      setCreatingState(next);
      if (next) {
        editingRef.current = false;
        setEditingState(false);
        draftGenerationRef.current = generationRef.current;
        guardRef.current.advanceFileSelection();
      } else if (wasCreating) {
        draftGenerationRef.current = null;
        if (!opts?.skipRefresh) {
          guardRef.current.advanceFileSelection();
          void refreshStats();
        }
      }
    },
    [refreshStats],
  );

  const selectItem = useCallback(
    (id: string | null) => {
      guardRef.current.advanceFileSelection();
      setSelectedId(id);
      setStaleBanner(null);
      setEditing(false, { skipRefresh: true });
      setCreating(false, { skipRefresh: true });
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
    [inspectItem, setEditing, setCreating],
  );

  const reloadSelected = useCallback(async () => {
    guardRef.current.advanceFileSelection();
    setStaleBanner(null);
    setEditing(false, { skipRefresh: true });
    setCreating(false, { skipRefresh: true });
    await loadList();
    const id = selectedIdRef.current;
    if (id) {
      await inspectItem(id);
    }
  }, [inspectItem, loadList, setEditing, setCreating]);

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

  const createEntry = useCallback(
    async (
      payload: Omit<MemoryCreatePayload, "expectedGeneration">,
      capturedGeneration?: string | null,
    ): Promise<string | null> => {
      if (!guardRef.current.canStartRequest(repoId)) return null;
      const expectedGeneration = capturedGeneration ?? draftGenerationRef.current ?? generationRef.current;
      if (!expectedGeneration) {
        toast.error("Repository memory state is still loading. Reload and try again.");
        return null;
      }
      const mutToken = guardRef.current.beginChannel("memory:mutation", repoId);
      const selToken = guardRef.current.currentFileSelectionToken();
      setMutating(true);
      try {
        const res = await createMemoryEntry(scope, {
          ...payload,
          expectedGeneration,
        });
        if (!guardRef.current.isGenerationCurrent(mutToken)) return null;
        clearContext();
        toast.success(res.deduplicated ? "Already saved (matching memory exists)" : "Saved for future chats");
        const stillOnDraft = guardRef.current.isChannelCurrent(mutToken) && guardRef.current.isFileSelectionCurrent(selToken);
        if (stillOnDraft) {
          if (res.memoryGeneration) setCapturedGeneration(res.memoryGeneration);
          setCreating(false, { skipRefresh: true });
          setEditing(false, { skipRefresh: true });
          setStaleBanner(null);
          setSelectedId(res.entry.id);
          await Promise.all([loadList(), inspectItem(res.entry.id)]);
          return res.entry.id;
        }
        await loadList();
        return null;
      } catch (err) {
        if (!guardRef.current.isGenerationCurrent(mutToken)) return null;
        if (guardRef.current.isFileSelectionCurrent(selToken) && isMemoryScopeRebindError(err)) {
          setStaleBanner("rebind");
        }
        toast.error(formatMemoryApiError(err, "Failed to save memory."));
        return null;
      } finally {
        if (guardRef.current.isChannelCurrent(mutToken)) {
          setMutating(false);
        }
      }
    },
    [repoId, scope, setCapturedGeneration, clearContext, loadList, inspectItem, setEditing, setCreating],
  );

  const updateEntry = useCallback(
    async (
      id: string,
      payload: Omit<MemoryUpdatePayload, "expectedGeneration">,
      capturedGeneration?: string | null,
    ): Promise<boolean> => {
      if (!guardRef.current.canStartRequest(repoId)) return false;
      const expectedGeneration = capturedGeneration ?? draftGenerationRef.current ?? generationRef.current;
      if (!expectedGeneration) {
        toast.error("Repository memory state is still loading. Reload and try again.");
        return false;
      }
      const mutToken = guardRef.current.beginChannel("memory:mutation", repoId);
      const selToken = guardRef.current.currentFileSelectionToken();
      setMutating(true);
      try {
        const res = await updateMemoryEntry(scope, id, {
          ...payload,
          expectedGeneration,
        });
        if (!guardRef.current.isGenerationCurrent(mutToken)) return false;
        clearContext();
        toast.success(res.unchanged ? "No changes to save" : "Memory updated");
        const stillOnDraft = guardRef.current.isChannelCurrent(mutToken) && guardRef.current.isFileSelectionCurrent(selToken);
        if (stillOnDraft) {
          if (res.memoryGeneration) setCapturedGeneration(res.memoryGeneration);
          setEditing(false, { skipRefresh: true });
          setStaleBanner(null);
          setSelectedId(res.entry.id);
          await Promise.all([loadList(), inspectItem(res.entry.id)]);
          return true;
        }
        await loadList();
        return false;
      } catch (err) {
        if (!guardRef.current.isGenerationCurrent(mutToken)) return false;
        if (guardRef.current.isFileSelectionCurrent(selToken)) {
          if (isMemoryConflictError(err)) {
            setStaleBanner("conflict");
          } else if (isMemoryScopeRebindError(err)) {
            setStaleBanner("rebind");
          }
        }
        toast.error(formatMemoryApiError(err, "Failed to update memory."));
        return false;
      } finally {
        if (guardRef.current.isChannelCurrent(mutToken)) {
          setMutating(false);
        }
      }
    },
    [repoId, scope, setCapturedGeneration, clearContext, loadList, inspectItem, setEditing],
  );

  const forgetEntry = useCallback(
    async (id: string, capturedGeneration?: string | null): Promise<boolean> => {
      if (!guardRef.current.canStartRequest(repoId)) return false;
      const expectedGeneration = capturedGeneration ?? generationRef.current;
      if (!expectedGeneration) {
        toast.error("Repository memory state is still loading. Reload and try again.");
        return false;
      }
      const mutToken = guardRef.current.beginChannel("memory:mutation", repoId);
      const selToken = guardRef.current.currentFileSelectionToken();
      setMutating(true);
      try {
        const res = await forgetMemoryEntry(scope, id, expectedGeneration);
        if (!guardRef.current.isGenerationCurrent(mutToken)) return false;
        clearContext();
        toast.success(res.alreadyForgotten ? "Already forgotten" : "Memory forgotten");
        const stillOnTarget = guardRef.current.isChannelCurrent(mutToken) && guardRef.current.isFileSelectionCurrent(selToken);
        if (stillOnTarget) {
          if (res.memoryGeneration) setCapturedGeneration(res.memoryGeneration);
          setEditing(false, { skipRefresh: true });
          setStaleBanner(null);
          await Promise.all([loadList(), inspectItem(res.entry.id)]);
          return true;
        }
        await loadList();
        return false;
      } catch (err) {
        if (!guardRef.current.isGenerationCurrent(mutToken)) return false;
        if (guardRef.current.isFileSelectionCurrent(selToken)) {
          if (isMemoryConflictError(err)) {
            setStaleBanner("conflict");
          } else if (isMemoryScopeRebindError(err)) {
            setStaleBanner("rebind");
          }
        }
        toast.error(formatMemoryApiError(err, "Failed to forget memory."));
        return false;
      } finally {
        if (guardRef.current.isChannelCurrent(mutToken)) {
          setMutating(false);
        }
      }
    },
    [repoId, scope, setCapturedGeneration, clearContext, loadList, inspectItem, setEditing],
  );

  const handleMemorySignal = useCallback(() => {
    if (!guardRef.current.isActiveRepo(repoId)) return;
    clearContext();
    if (!isTabActiveRef.current) {
      void refreshStats();
      return;
    }
    void loadList();
    if (editingRef.current || creatingRef.current) {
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

  const isCurrentRepoState = stateRepoId === repoId;

  return {
    filters: isCurrentRepoState ? filters : DEFAULT_MEMORY_FILTERS,
    updateFilters,
    clearFilters,
    activeFilterCount: isCurrentRepoState ? activeFilterCount : 0,
    rows: isCurrentRepoState ? rows : [],
    total: isCurrentRepoState ? total : 0,
    hasMore: isCurrentRepoState ? hasMore : false,
    isSearchMode: isCurrentRepoState ? isSearchMode : false,
    listLoading: isCurrentRepoState ? listLoading : false,
    loadingMore: isCurrentRepoState ? loadingMore : false,
    listError: isCurrentRepoState ? listError : null,
    hasLoadedOnce: isCurrentRepoState ? hasLoadedOnce : false,
    memoryGeneration: isCurrentRepoState ? memoryGeneration : null,
    stats: isCurrentRepoState ? stats : null,
    policy: isCurrentRepoState ? policy : null,
    selectedId: isCurrentRepoState ? selectedId : null,
    detail: isCurrentRepoState ? detail : null,
    detailLoading: isCurrentRepoState ? detailLoading : false,
    detailError: isCurrentRepoState ? detailError : null,
    editing: isCurrentRepoState ? editing : false,
    setEditing,
    creating: isCurrentRepoState ? creating : false,
    setCreating,
    mutating: isCurrentRepoState ? mutating : false,
    staleBanner: isCurrentRepoState ? staleBanner : null,
    dismissStaleBanner: () => setStaleBanner(null),
    contextPack: isCurrentRepoState ? contextPack : null,
    contextLoading: isCurrentRepoState ? contextLoading : false,
    contextError: isCurrentRepoState ? contextError : null,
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
