import { useMemo, type RefObject } from "react";
import { Filter, Search, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { MemoryKind, MemoryLayer } from "@/lib/api/memory";
import type {
  MemoryFiltersState,
  MemoryListRow,
  MemoryListStatusFilter,
} from "../hooks/useWorkspaceMemory";

const EXPIRES_SOON_MS = 7 * 24 * 60 * 60 * 1000;

function getDateBucketLabel(ms: number, now: Date): string {
  const d = new Date(ms);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ms >= startOfToday) return "Today";
  const startOfWeek = startOfToday - 6 * 24 * 60 * 60 * 1000;
  if (ms >= startOfWeek) return "This week";
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth()) {
    return "This month";
  }
  return d.toLocaleDateString(undefined, { month: "long", year: "numeric" });
}

function getPriorityStatusBadge(
  row: MemoryListRow,
  nowMs: number,
): { label: string; variant: "outline" | "warning" | "destructive" } | null {
  if (row.status === "forgotten") return { label: "forgotten", variant: "outline" };
  if (row.status === "superseded") return { label: "superseded", variant: "outline" };
  if (row.expiresMs !== null && row.expiresMs <= nowMs) {
    return { label: "expired", variant: "destructive" };
  }
  if (row.expiresMs !== null && row.expiresMs - nowMs <= EXPIRES_SOON_MS) {
    return { label: "expires soon", variant: "warning" };
  }
  return null;
}

function formatShortDate(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export interface MemoryListPaneProps {
  rows: MemoryListRow[];
  total: number;
  hasMore: boolean;
  isSearchMode: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  selectedId: string | null;
  filters: MemoryFiltersState;
  activeFilterCount: number;
  filtersOpen: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
  disabled?: boolean;
  onToggleFilters: () => void;
  onUpdateFilters: (patch: Partial<MemoryFiltersState>) => void;
  onClearFilters: () => void;
  onSelect: (id: string) => void;
  onLoadMore: () => void;
  onRetry: () => void;
  onStartCreate: () => void;
}

export function MemoryListPane({
  rows,
  total,
  hasMore,
  isSearchMode,
  loading,
  loadingMore,
  error,
  selectedId,
  filters,
  activeFilterCount,
  filtersOpen,
  searchInputRef,
  disabled = false,
  onToggleFilters,
  onUpdateFilters,
  onClearFilters,
  onSelect,
  onLoadMore,
  onRetry,
  onStartCreate,
}: MemoryListPaneProps) {
  const nowMs = Date.now();

  const grouped = useMemo(() => {
    if (isSearchMode) {
      return [{ label: null as string | null, items: rows }];
    }
    const now = new Date();
    const buckets: Array<{ label: string | null; items: MemoryListRow[] }> = [];
    for (const row of rows) {
      const label = getDateBucketLabel(row.updatedMs, now);
      const last = buckets[buckets.length - 1];
      if (last && last.label === label) {
        last.items.push(row);
      } else {
        buckets.push({ label, items: [row] });
      }
    }
    return buckets;
  }, [rows, isSearchMode]);

  return (
    <div className="flex h-full flex-col min-h-0">
      <div className="p-2.5 border-b border-border space-y-2 shrink-0">
        <div className="flex items-center gap-1.5">
          <div className="relative flex-1 min-w-0">
            <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <Input
              ref={searchInputRef}
              value={filters.query}
              onChange={(e) => onUpdateFilters({ query: e.target.value })}
              placeholder="Search memories… (/)"
              aria-label="Search memories"
              className="pl-8 pr-7 h-8 text-xs"
            />
            {filters.query ? (
              <button
                type="button"
                onClick={() => onUpdateFilters({ query: "" })}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground cursor-pointer"
                aria-label="Clear search"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            ) : null}
          </div>
          <Button
            type="button"
            size="sm"
            variant={filtersOpen || activeFilterCount > 0 ? "secondary" : "outline"}
            className="h-8 px-2.5 text-xs shrink-0"
            onClick={onToggleFilters}
            aria-expanded={filtersOpen}
          >
            <Filter className="h-3.5 w-3.5" />
            Filters{activeFilterCount > 0 ? ` (${activeFilterCount})` : ""}
          </Button>
        </div>

        {filtersOpen ? (
          <div className="rounded-lg border border-border bg-background/80 p-2.5 space-y-2">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label className="text-xs font-medium text-muted-foreground">Layer</label>
                <Select
                  value={filters.layer || "__all__"}
                  onValueChange={(v) =>
                    onUpdateFilters({ layer: v === "__all__" ? "" : (v as MemoryLayer) })
                  }
                  ariaLabel="Filter by layer"
                  options={[
                    { value: "__all__", label: "All layers" },
                    { value: "semantic", label: "Semantic (facts)" },
                    { value: "procedural", label: "Procedural (rules)" },
                    { value: "episodic", label: "Episodic (events)" },
                    { value: "resource", label: "Resource (refs)" },
                  ]}
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-muted-foreground">Kind</label>
                <Select
                  value={filters.kind || "__all__"}
                  onValueChange={(v) =>
                    onUpdateFilters({ kind: v === "__all__" ? "" : (v as MemoryKind) })
                  }
                  ariaLabel="Filter by kind"
                  options={[
                    { value: "__all__", label: "All kinds" },
                    { value: "note", label: "Note" },
                    { value: "handoff", label: "Handoff" },
                  ]}
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label className="text-xs font-medium text-muted-foreground">Status</label>
                <Select
                  value={filters.status}
                  onValueChange={(v) =>
                    onUpdateFilters({ status: v as MemoryListStatusFilter })
                  }
                  ariaLabel="Filter by status"
                  disabled={isSearchMode}
                  options={[
                    { value: "active", label: "Active" },
                    { value: "expired", label: "Expired" },
                    { value: "superseded", label: "Superseded" },
                    { value: "forgotten", label: "Forgotten" },
                    { value: "all", label: "All statuses" },
                  ]}
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-muted-foreground">Tags</label>
                <Input
                  value={filters.tagsText}
                  onChange={(e) => onUpdateFilters({ tagsText: e.target.value })}
                  placeholder="tag1, tag2"
                  aria-label="Filter by tags"
                  className="h-8 text-xs"
                />
              </div>
            </div>
            <div className="flex items-center justify-between pt-0.5">
              <span className="text-xs text-muted-foreground">
                {isSearchMode ? "Search ranks active memories by relevance." : `${total} total`}
              </span>
              {activeFilterCount > 0 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-xs text-muted-foreground"
                  onClick={onClearFilters}
                >
                  Clear filters
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-3 min-h-0">
        {error ? (
          <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs space-y-2">
            <p className="text-destructive">{error}</p>
            <Button type="button" size="sm" variant="outline" onClick={onRetry}>
              Retry
            </Button>
          </div>
        ) : loading && rows.length === 0 ? (
          <div className="space-y-2 p-1">
            <Skeleton className="h-14 w-full rounded-lg" />
            <Skeleton className="h-14 w-full rounded-lg" />
            <Skeleton className="h-14 w-full rounded-lg" />
          </div>
        ) : rows.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border p-5 text-center space-y-2">
            <p className="text-xs font-medium text-foreground">
              {isSearchMode || activeFilterCount > 0
                ? "No matching memories"
                : "Nothing saved yet for this repository"}
            </p>
            <p className="text-xs text-muted-foreground">
              {isSearchMode || activeFilterCount > 0
                ? "Try a different search term or clear active filters."
                : "Saved decisions, rules, and handoffs stay scoped to this repository for future chats."}
            </p>
            {isSearchMode || activeFilterCount > 0 ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  onUpdateFilters({ query: "" });
                  onClearFilters();
                }}
              >
                Reset search &amp; filters
              </Button>
            ) : (
              <Button type="button" size="sm" disabled={disabled} onClick={onStartCreate}>
                + Save memory
              </Button>
            )}
          </div>
        ) : (
          grouped.map((group, gIdx) => (
            <div key={group.label ?? `search-${gIdx}`} className="space-y-1">
              {group.label ? (
                <div className="px-2 py-0.5 text-xs font-medium text-muted-foreground uppercase tracking-wide">
                  {group.label}
                </div>
              ) : null}
              {group.items.map((row) => {
                const selected = row.id === selectedId;
                const statusBadge = getPriorityStatusBadge(row, nowMs);
                const hideExcerpt =
                  !row.excerpt.trim() || row.excerpt.trim() === row.title.trim();
                return (
                  <button
                    key={row.id}
                    type="button"
                    data-memory-id={row.id}
                    aria-current={selected ? "true" : undefined}
                    disabled={disabled}
                    onClick={() => onSelect(row.id)}
                    className={cn(
                      "w-full text-left rounded-lg border px-2.5 py-2 transition-colors cursor-pointer space-y-1 disabled:opacity-60 disabled:cursor-not-allowed",
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      selected
                        ? "border-primary/60 bg-primary/10 text-foreground"
                        : "border-transparent hover:border-border hover:bg-secondary/50 text-foreground",
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-xs font-medium leading-snug line-clamp-1">
                        {row.title}
                      </span>
                      <span className="text-xs text-muted-foreground shrink-0">
                        {formatShortDate(row.updatedMs)}
                      </span>
                    </div>
                    {!hideExcerpt ? (
                      <p className="text-xs text-muted-foreground line-clamp-2 leading-relaxed">
                        {row.excerpt}
                      </p>
                    ) : null}
                    <div className="flex items-center justify-between gap-1.5 pt-0.5">
                      <span className="text-xs text-muted-foreground truncate">
                        {row.layer}
                        {row.kind === "handoff" ? " · handoff" : ""}
                        {row.entity ? ` · ${row.entity}` : ""}
                      </span>
                      {statusBadge ? (
                        <Badge variant={statusBadge.variant} className="text-xs px-1.5 py-0">
                          {statusBadge.label}
                        </Badge>
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>
          ))
        )}

        {hasMore && !isSearchMode ? (
          <div className="pt-1 pb-2 flex justify-center">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loadingMore}
              onClick={onLoadMore}
              className="text-xs"
            >
              {loadingMore ? "Loading..." : `Load more (${rows.length} of ${total})`}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
