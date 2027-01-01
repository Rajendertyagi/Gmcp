import { useCallback, useEffect, useRef, useState } from "react";
import { Globe, Plus } from "lucide-react";
import { toast } from "sonner";
import { Group, Panel, Separator } from "react-resizable-panels";
import {
  createMemoryEntry,
  fetchMemoryInspect,
  fetchMemoryList,
  fetchMemorySearch,
  forgetMemoryEntry,
  formatMemoryApiError,
  isAbortError,
  isMemoryConflictError,
  updateMemoryEntry,
  type MemoryCreatePayload,
  type MemoryInspectResponse,
  type MemoryKind,
  type MemoryScope,
  type MemoryUpdatePayload,
} from "@/lib/api/memory";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import {
  DEFAULT_MEMORY_FILTERS,
  type MemoryFiltersState,
  type MemoryListRow,
  type MemoryStaleBanner,
} from "@/features/repo-workspace/hooks/useWorkspaceMemory";
import { MemoryListPane } from "@/features/repo-workspace/memory/MemoryListPane";
import { MemoryDetailPane } from "@/features/repo-workspace/memory/MemoryDetailPane";

const GLOBAL_SCOPE: MemoryScope = { kind: "global" };

function parseTagsCsv(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  );
}

export interface GlobalMemoryDialogProps {
  open: boolean;
  onClose: () => void;
}

export function GlobalMemoryDialog({ open, onClose }: GlobalMemoryDialogProps) {
  const listAcRef = useRef<AbortController | null>(null);
  const detailAcRef = useRef<AbortController | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [filters, setFilters] = useState<MemoryFiltersState>(DEFAULT_MEMORY_FILTERS);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [rows, setRows] = useState<MemoryListRow[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [isSearchMode, setIsSearchMode] = useState(false);
  const [listLoading, setListLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<MemoryInspectResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [staleBanner, setStaleBanner] = useState<MemoryStaleBanner>(null);
  const [createMode, setCreateMode] = useState<{ active: boolean; initialKind: MemoryKind }>({
    active: false,
    initialKind: "note",
  });

  const rowsLengthRef = useRef(0);
  rowsLengthRef.current = rows.length;
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const openRef = useRef(open);
  openRef.current = open;
  const mutatingRef = useRef(mutating);
  mutatingRef.current = mutating;
  const selectionTokenRef = useRef(0);

  const loadList = useCallback(async (append = false) => {
    const f = filtersRef.current;
    const trimmed = f.query.trim();
    const searching = trimmed.length > 0;
    listAcRef.current?.abort();
    const ac = new AbortController();
    listAcRef.current = ac;

    if (append && !searching) setLoadingMore(true);
    else setListLoading(true);
    setListError(null);

    try {
      const tags = parseTagsCsv(f.tagsText);
      if (searching) {
        const res = await fetchMemorySearch(
          GLOBAL_SCOPE,
          {
            query: trimmed,
            ...(f.layer ? { layer: f.layer } : {}),
            ...(f.kind ? { kind: f.kind } : {}),
            ...(tags.length > 0 ? { tags } : {}),
            limit: 20,
          },
          ac.signal,
        );
        if (ac.signal.aborted) return;
        setIsSearchMode(true);
        setRows(
          res.hits.map((h) => ({
            id: h.id,
            scopeKey: h.scopeKey,
            repoId: h.repoId,
            layer: h.layer,
            kind: h.kind,
            title: h.title,
            excerpt: h.snippet,
            tags: h.tags,
            entity: h.entity,
            sourceRef: h.sourceRef,
            createdMs: h.createdMs,
            updatedMs: h.updatedMs,
            eventMs: h.eventMs,
            expiresMs: h.expiresMs,
            status: "active",
            stale: h.stale,
            score: h.score,
          })),
        );
        setTotal(res.count);
        setHasMore(false);
      } else {
        const res = await fetchMemoryList(
          GLOBAL_SCOPE,
          {
            status: f.status,
            ...(f.layer ? { layer: f.layer } : {}),
            ...(f.kind ? { kind: f.kind } : {}),
            ...(tags.length > 0 ? { tags } : {}),
            includeExpired: f.status === "all",
            limit: 25,
            offset: append ? rowsLengthRef.current : 0,
          },
          ac.signal,
        );
        if (ac.signal.aborted) return;
        const mapped: MemoryListRow[] = res.items.map((item) => ({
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
        }));
        setIsSearchMode(false);
        setRows((prev) => (append ? [...prev, ...mapped] : mapped));
        setTotal(res.total);
        setHasMore(res.hasMore);
      }
    } catch (err) {
      if (isAbortError(err) || ac.signal.aborted) return;
      setListError(formatMemoryApiError(err, "Failed to load shared memory."));
    } finally {
      if (!ac.signal.aborted) {
        setListLoading(false);
        setLoadingMore(false);
      }
    }
  }, []);

  const inspectItem = useCallback(async (id: string) => {
    detailAcRef.current?.abort();
    const ac = new AbortController();
    detailAcRef.current = ac;
    setDetailLoading(true);
    setDetailError(null);
    try {
      const res = await fetchMemoryInspect(GLOBAL_SCOPE, id, { includeHistory: true, historyLimit: 20 }, ac.signal);
      if (ac.signal.aborted) return;
      setDetail(res);
    } catch (err) {
      if (isAbortError(err) || ac.signal.aborted) return;
      setDetail(null);
      setDetailError(formatMemoryApiError(err, "Failed to load shared memory entry."));
    } finally {
      if (!ac.signal.aborted) setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) {
      listAcRef.current?.abort();
      detailAcRef.current?.abort();
      setEditing(false);
      setCreateMode({ active: false, initialKind: "note" });
      setStaleBanner(null);
      setSelectedId(null);
      setDetail(null);
      setDetailError(null);
      return;
    }
    const delay = filters.query.trim().length > 0 ? 180 : 0;
    const timer = setTimeout(() => {
      void loadList(false);
    }, delay);
    return () => clearTimeout(timer);
  }, [open, filters, loadList]);

  useEffect(() => {
    if (!open || createMode.active) return;
    if (!selectedId && rows.length > 0 && !listLoading) {
      const firstId = rows[0]!.id;
      setSelectedId(firstId);
      void inspectItem(firstId);
    }
  }, [open, createMode.active, selectedId, rows, listLoading, inspectItem]);

  const handleSelect = (id: string) => {
    if (mutatingRef.current) return;
    selectionTokenRef.current += 1;
    setCreateMode({ active: false, initialKind: "note" });
    setEditing(false);
    setStaleBanner(null);
    setSelectedId(id);
    if (detail?.entry.id !== id) {
      setDetail(null);
      setDetailError(null);
    }
    void inspectItem(id);
  };

  const handleCreate = async (payload: Omit<MemoryCreatePayload, "expectedGeneration">): Promise<string | null> => {
    if (mutatingRef.current) return null;
    const token = selectionTokenRef.current;
    setMutating(true);
    try {
      const res = await createMemoryEntry(GLOBAL_SCOPE, payload);
      toast.success(res.deduplicated ? "Already saved in Shared memory" : "Saved to Shared memory");
      if (!openRef.current) return res.entry.id;
      const isCurrent = selectionTokenRef.current === token;
      if (isCurrent) {
        setSelectedId(res.entry.id);
        await Promise.all([loadList(false), inspectItem(res.entry.id)]);
      } else {
        await loadList(false);
      }
      return res.entry.id;
    } catch (err) {
      toast.error(formatMemoryApiError(err, "Failed to save shared memory."));
      return null;
    } finally {
      setMutating(false);
    }
  };

  const handleUpdate = async (
    id: string,
    payload: Omit<MemoryUpdatePayload, "expectedGeneration">,
  ): Promise<boolean> => {
    if (mutatingRef.current) return false;
    const token = selectionTokenRef.current;
    setMutating(true);
    try {
      const res = await updateMemoryEntry(GLOBAL_SCOPE, id, payload);
      toast.success(res.unchanged ? "No changes to save" : "Shared memory updated");
      if (!openRef.current) return true;
      const isCurrent = selectionTokenRef.current === token;
      if (isCurrent) {
        setEditing(false);
        setStaleBanner(null);
        setSelectedId(res.entry.id);
        await Promise.all([loadList(false), inspectItem(res.entry.id)]);
      } else {
        await loadList(false);
      }
      return true;
    } catch (err) {
      if (openRef.current && selectionTokenRef.current === token && isMemoryConflictError(err)) {
        setStaleBanner("conflict");
      }
      toast.error(formatMemoryApiError(err, "Failed to update shared memory."));
      return false;
    } finally {
      setMutating(false);
    }
  };

  const handleForget = async (id: string): Promise<boolean> => {
    if (mutatingRef.current) return false;
    const token = selectionTokenRef.current;
    setMutating(true);
    try {
      const res = await forgetMemoryEntry(GLOBAL_SCOPE, id);
      toast.success(res.alreadyForgotten ? "Already forgotten" : "Shared memory forgotten");
      if (!openRef.current) return true;
      const isCurrent = selectionTokenRef.current === token;
      if (isCurrent) {
        setEditing(false);
        setStaleBanner(null);
        await Promise.all([loadList(false), inspectItem(res.entry.id)]);
      } else {
        await loadList(false);
      }
      return true;
    } catch (err) {
      if (openRef.current && selectionTokenRef.current === token && isMemoryConflictError(err)) {
        setStaleBanner("conflict");
      }
      toast.error(formatMemoryApiError(err, "Failed to forget shared memory."));
      return false;
    } finally {
      setMutating(false);
    }
  };

  const activeFilterCount =
    (filters.layer ? 1 : 0) +
    (filters.kind ? 1 : 0) +
    (filters.status !== "active" ? 1 : 0) +
    (parseTagsCsv(filters.tagsText).length > 0 ? 1 : 0);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Shared memory"
      description="Global cross-repository memories stored under /api/admin/memory. Only read by agents when Shared memory opt-in is enabled."
      className="max-w-5xl"
    >
      <div className="flex flex-col gap-3 h-[70vh] min-h-[420px]">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Globe className="h-3.5 w-3.5 text-primary" />
            <Badge variant="secondary">Shared memory (global)</Badge>
            <span>Never mixed into a repository&apos;s default list.</span>
          </div>
          <Button
            type="button"
            size="sm"
            className="h-7 text-xs"
            disabled={mutating}
            onClick={() => {
              selectionTokenRef.current += 1;
              setEditing(false);
              setCreateMode({ active: true, initialKind: "note" });
            }}
          >
            <Plus className="h-3.5 w-3.5" />
            Save memory
          </Button>
        </div>

        <div className="flex-1 min-h-0 rounded-lg border border-border overflow-hidden">
          <Group orientation="horizontal" className="h-full min-h-0">
            <Panel defaultSize="42%" minSize="30%" className="flex flex-col min-h-0 bg-background/40">
              <MemoryListPane
                rows={rows}
                total={total}
                hasMore={hasMore}
                isSearchMode={isSearchMode}
                loading={listLoading}
                loadingMore={loadingMore}
                disabled={mutating}
                error={listError}
                selectedId={createMode.active ? null : selectedId}
                filters={filters}
                activeFilterCount={activeFilterCount}
                filtersOpen={filtersOpen}
                searchInputRef={searchInputRef}
                onToggleFilters={() => setFiltersOpen((v) => !v)}
                onUpdateFilters={(patch) => setFilters((prev) => ({ ...prev, ...patch }))}
                onClearFilters={() => setFilters((prev) => ({ ...DEFAULT_MEMORY_FILTERS, query: prev.query }))}
                onSelect={handleSelect}
                onLoadMore={() => void loadList(true)}
                onRetry={() => void loadList(false)}
                onStartCreate={() => {
                  selectionTokenRef.current += 1;
                  setCreateMode({ active: true, initialKind: "note" });
                }}
              />
            </Panel>
            <Separator className="w-[1px] bg-border hover:bg-primary/60 transition-colors cursor-col-resize" />
            <Panel defaultSize="58%" minSize="38%" className="flex flex-col min-h-0 bg-card">
              <MemoryDetailPane
                scopeLabel="Shared memory"
                createMode={createMode}
                detail={detail}
                loading={detailLoading}
                error={detailError}
                editing={editing}
                mutating={mutating}
                staleBanner={staleBanner}
                showBackButton={false}
                onBack={() => setSelectedId(null)}
                onCancelCreate={() => setCreateMode({ active: false, initialKind: "note" })}
                onCreate={handleCreate}
                onStartEdit={() => setEditing(true)}
                onCancelEdit={() => setEditing(false)}
                onSaveEdit={handleUpdate}
                onForget={handleForget}
                onReload={async () => {
                  setStaleBanner(null);
                  setEditing(false);
                  await loadList(false);
                  if (selectedId) await inspectItem(selectedId);
                }}
                onDismissStaleBanner={() => setStaleBanner(null)}
              />
            </Panel>
          </Group>
        </div>
      </div>
    </Dialog>
  );
}
