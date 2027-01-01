import { useCallback, useEffect, useRef, useState } from "react";
import { Brain, ChevronDown, Eye, Plus, ShieldAlert } from "lucide-react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { MemoryKind, MemoryPolicyConfig } from "@/lib/api/memory";
import type { useWorkspaceMemory } from "./hooks/useWorkspaceMemory";
import { MemoryListPane } from "./memory/MemoryListPane";
import { MemoryDetailPane } from "./memory/MemoryDetailPane";
import { MemoryContextPreview } from "./memory/MemoryContextPreview";

const TWO_PANE_MIN_WIDTH = 760;

export interface WorkspaceMemoryProps {
  memory: ReturnType<typeof useWorkspaceMemory>;
  configPolicy?: MemoryPolicyConfig;
}

export function WorkspaceMemory({ memory, configPolicy }: WorkspaceMemoryProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const lastClickedRowIdRef = useRef<string | null>(null);

  const [isTwoPane, setIsTwoPane] = useState(true);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [showContextPreview, setShowContextPreview] = useState(false);
  const [createMode, setCreateMode] = useState<{ active: boolean; initialKind: MemoryKind }>({
    active: false,
    initialKind: "note",
  });

  const effectivePolicy = memory.policy ?? configPolicy;
  const mcpMemoryDisabled = effectivePolicy ? !effectivePolicy.enabled : false;

  // Invalidate context preview whenever effective memory policy changes
  const policyKey = effectivePolicy
    ? `${effectivePolicy.enabled}:${effectivePolicy.allowSharedGlobal}:${effectivePolicy.defaultMaxChars}`
    : "";
  const prevPolicyKeyRef = useRef(policyKey);
  const { clearContext } = memory;
  useEffect(() => {
    if (prevPolicyKeyRef.current !== policyKey) {
      prevPolicyKeyRef.current = policyKey;
      clearContext();
    }
  }, [policyKey, clearContext]);

  // Container-width responsive split (>= 760px container width, NOT window.innerWidth)
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const updateWidth = (width: number) => {
      if (width > 0) setIsTwoPane(width >= TWO_PANE_MIN_WIDTH);
    };
    updateWidth(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) updateWidth(entry.contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const { selectedId, rows, listLoading, selectItem } = memory;

  // Auto-open the first item when 2-pane is active and nothing is selected
  useEffect(() => {
    if (!isTwoPane || showContextPreview || createMode.active) return;
    if (!selectedId && rows.length > 0 && !listLoading) {
      selectItem(rows[0]!.id);
    }
  }, [isTwoPane, showContextPreview, createMode.active, selectedId, rows, listLoading, selectItem]);

  const restoreFocusToRow = useCallback((id: string | null) => {
    if (!id) return;
    requestAnimationFrame(() => {
      const btn = rootRef.current?.querySelector<HTMLButtonElement>(
        `button[data-memory-id="${CSS.escape(id)}"]`,
      );
      btn?.focus();
    });
  }, []);

  const { loadContext } = memory;
  const handleFetchContext = useCallback(
    (opts: { query?: string; maxChars?: number; includeGlobal?: boolean }) => {
      void loadContext(opts);
    },
    [loadContext],
  );

  const handleSelectRow = useCallback(
    (id: string) => {
      if (memory.mutating) return;
      lastClickedRowIdRef.current = id;
      setCreateMode({ active: false, initialKind: "note" });
      setShowContextPreview(false);
      memory.selectItem(id);
    },
    [memory],
  );

  const handleBackToList = useCallback(() => {
    if (memory.mutating) return;
    const prevId = lastClickedRowIdRef.current ?? memory.selectedId;
    setCreateMode({ active: false, initialKind: "note" });
    memory.setCreating(false);
    memory.selectItem(null);
    restoreFocusToRow(prevId);
  }, [memory, restoreFocusToRow]);

  const handleCancelCreate = useCallback(() => {
    if (memory.mutating) return;
    setCreateMode({ active: false, initialKind: "note" });
    memory.setCreating(false);
  }, [memory]);

  const startCreate = useCallback(
    (kind: MemoryKind) => {
      if (memory.mutating) return;
      setShowContextPreview(false);
      memory.setCreating(true);
      setCreateMode({ active: true, initialKind: kind });
    },
    [memory],
  );

  // Keyboard shortcuts scoped to the Memory tab: `/` focuses search, `Escape` closes Filters or returns from single-pane detail
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditableTarget =
        target !== null &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);

      if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey && !isEditableTarget) {
        if (showContextPreview) return;
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }

      if (e.key === "Escape") {
        if (filtersOpen) {
          e.preventDefault();
          setFiltersOpen(false);
          return;
        }
        if (!isTwoPane && (memory.selectedId || createMode.active) && !memory.editing && !memory.mutating) {
          e.preventDefault();
          handleBackToList();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [filtersOpen, isTwoPane, memory.selectedId, memory.editing, memory.mutating, createMode.active, showContextPreview, handleBackToList]);

  const showingSinglePaneDetail = !isTwoPane && (Boolean(memory.selectedId) || createMode.active);

  return (
    <div ref={rootRef} className="flex h-full min-h-[420px] flex-col rounded-xl border border-border bg-card overflow-hidden">
      <div className="flex items-center justify-between gap-2 flex-wrap px-3 py-2.5 border-b border-border bg-background/60 shrink-0">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <Brain className="h-4 w-4 text-primary shrink-0" />
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-sm font-semibold text-foreground">What your agents remember</h2>
              <Badge variant="outline" className="text-xs font-normal">
                This repository only
              </Badge>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <Button
            type="button"
            size="sm"
            variant={showContextPreview ? "secondary" : "outline"}
            className="h-7 text-xs"
            disabled={memory.mutating}
            onClick={() => setShowContextPreview((v) => !v)}
          >
            <Eye className="h-3.5 w-3.5" />
            What agents see
          </Button>

          <div className="flex items-center">
            <Button
              type="button"
              size="sm"
              className="h-7 text-xs rounded-r-none pr-2"
              disabled={memory.mutating}
              onClick={() => startCreate("note")}
            >
              <Plus className="h-3.5 w-3.5" />
              Save memory
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  size="sm"
                  className="h-7 px-1.5 rounded-l-none border-l border-primary-foreground/20"
                  aria-label="More save memory options"
                  disabled={memory.mutating}
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem disabled={memory.mutating} onSelect={() => startCreate("note")}>
                  Save memory note
                </DropdownMenuItem>
                <DropdownMenuItem disabled={memory.mutating} onSelect={() => startCreate("handoff")}>
                  Save session handoff
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </div>

      {mcpMemoryDisabled ? (
        <div className="px-3 py-2 border-b border-border bg-warning/10 text-xs text-warning flex items-center gap-2 shrink-0">
          <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
          <span>
            AI Memory is currently paused for MCP agents in Settings. You can still inspect, edit, or forget saved memories here.
          </span>
        </div>
      ) : null}

      <div className="flex-1 min-h-0">
        {showContextPreview ? (
          <MemoryContextPreview
            defaultMaxChars={effectivePolicy?.defaultMaxChars ?? 8_000}
            allowSharedGlobal={Boolean(effectivePolicy?.allowSharedGlobal)}
            contextPack={memory.contextPack}
            loading={memory.contextLoading}
            error={memory.contextError}
            onFetchContext={handleFetchContext}
            onOpenMemoryId={(id) => {
              setShowContextPreview(false);
              handleSelectRow(id);
            }}
          />
        ) : isTwoPane ? (
          <Group orientation="horizontal" className="h-full min-h-0">
            <Panel defaultSize="42%" minSize="30%" className="flex flex-col min-h-0 bg-background/40">
              <MemoryListPane
                rows={memory.rows}
                total={memory.total}
                hasMore={memory.hasMore}
                isSearchMode={memory.isSearchMode}
                loading={memory.listLoading}
                loadingMore={memory.loadingMore}
                error={memory.listError}
                selectedId={createMode.active ? null : memory.selectedId}
                filters={memory.filters}
                activeFilterCount={memory.activeFilterCount}
                filtersOpen={filtersOpen}
                searchInputRef={searchInputRef}
                onToggleFilters={() => setFiltersOpen((v) => !v)}
                onUpdateFilters={memory.updateFilters}
                disabled={memory.mutating}
                onClearFilters={memory.clearFilters}
                onSelect={handleSelectRow}
                onLoadMore={() => void memory.loadMore()}
                onRetry={() => void memory.loadList()}
                onStartCreate={() => startCreate("note")}
              />
            </Panel>
            <Separator className="w-[1px] bg-border hover:bg-primary/60 transition-colors cursor-col-resize" />
            <Panel defaultSize="58%" minSize="38%" className="flex flex-col min-h-0 bg-card">
              <MemoryDetailPane
                scopeLabel="This repository only"
                memoryGeneration={memory.memoryGeneration}
                createMode={createMode}
                detail={memory.detail}
                loading={memory.detailLoading}
                error={memory.detailError}
                editing={memory.editing}
                mutating={memory.mutating}
                staleBanner={memory.staleBanner}
                showBackButton={false}
                onBack={handleBackToList}
                onCancelCreate={handleCancelCreate}
                onCreate={memory.createEntry}
                onStartEdit={() => memory.setEditing(true)}
                onCancelEdit={() => memory.setEditing(false)}
                onSaveEdit={memory.updateEntry}
                onForget={memory.forgetEntry}
                onReload={memory.reloadSelected}
                onDismissStaleBanner={memory.dismissStaleBanner}
              />
            </Panel>
          </Group>
        ) : showingSinglePaneDetail ? (
          <MemoryDetailPane
            scopeLabel="This repository only"
            memoryGeneration={memory.memoryGeneration}
            createMode={createMode}
            detail={memory.detail}
            loading={memory.detailLoading}
            error={memory.detailError}
            editing={memory.editing}
            mutating={memory.mutating}
            staleBanner={memory.staleBanner}
            showBackButton={true}
            onBack={handleBackToList}
            onCancelCreate={handleBackToList}
            onCreate={memory.createEntry}
            onStartEdit={() => memory.setEditing(true)}
            onCancelEdit={() => memory.setEditing(false)}
            onSaveEdit={memory.updateEntry}
            onForget={memory.forgetEntry}
            onReload={memory.reloadSelected}
            onDismissStaleBanner={memory.dismissStaleBanner}
          />
        ) : (
          <MemoryListPane
            rows={memory.rows}
            total={memory.total}
            hasMore={memory.hasMore}
            isSearchMode={memory.isSearchMode}
            loading={memory.listLoading}
            loadingMore={memory.loadingMore}
            error={memory.listError}
            selectedId={memory.selectedId}
            filters={memory.filters}
            activeFilterCount={memory.activeFilterCount}
            filtersOpen={filtersOpen}
            searchInputRef={searchInputRef}
            disabled={memory.mutating}
            onToggleFilters={() => setFiltersOpen((v) => !v)}
            onUpdateFilters={memory.updateFilters}
            onClearFilters={memory.clearFilters}
            onSelect={handleSelectRow}
            onLoadMore={() => void memory.loadMore()}
            onRetry={() => void memory.loadList()}
            onStartCreate={() => startCreate("note")}
          />
        )}
      </div>
    </div>
  );
}
