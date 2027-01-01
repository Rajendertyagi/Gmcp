import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import { Link } from "wouter";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  Pencil,
  RotateCcw,
  Search,
  StopCircle,
  Terminal,
  XCircle,
} from "lucide-react";
import type {
  ActiveCall,
  DiffEvent,
  DiffEventSummary,
  OutputEvent,
  OutputEventSummary,
  ToolEvent,
} from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PierreDiffView } from "@/components/code/PierreCodeView";
import { cn, fmtBytes, fmtDateTime, fmtDuration, fmtTime } from "@/lib/utils";

const LOAD_OLDER_SAFETY_CEILING = 5000;

export function prependUniqueEvent<T extends { id: string }>(prev: T[], item: T, cap: number): T[] {
  const deduped = prev.filter((x) => x.id !== item.id);
  // Preserve rows loaded via "Load older" instead of truncating them back to the live cap.
  const effectiveCap = Math.min(
    LOAD_OLDER_SAFETY_CEILING,
    Math.max(1, cap, prev.length > cap ? prev.length + 1 : cap),
  );
  return [item, ...deduped].slice(0, effectiveCap);
}

export function appendUniqueEvents<T extends { id: string }>(prev: T[], items: T[]): T[] {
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

export function toolIcon(tool: string) {
  if (tool === "run_cmd") return Terminal;
  if (tool === "fs_edit_file" || tool === "fs_write_batch" || tool === "fs_manage") return Pencil;
  if (tool === "search_files") return Search;
  return FileText;
}

export function ElapsedBadge({ startedAt }: { startedAt: number }) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 250);
    return () => clearInterval(id);
  }, []);
  return <Badge variant="secondary" className="tabular-nums">{fmtDuration(Math.max(0, nowMs - startedAt))}</Badge>;
}

export function RepoBadgeLink({ repoId }: { repoId: string }) {
  return (
    <Link
      href={`/admin/repos/${encodeURIComponent(repoId)}`}
      onClick={(e) => e.stopPropagation()}
      className="shrink-0 max-w-40 min-w-0"
      title={`Open ${repoId} workspace`}
    >
      <Badge variant="outline" className="hover:bg-accent transition-colors max-w-full">
        <span className="truncate">{repoId}</span>
      </Badge>
    </Link>
  );
}

export interface UnderlineTabItem<T extends string> {
  id: T;
  label: string;
  count?: number;
  icon?: ComponentType<{ className?: string }>;
  dirty?: boolean;
  pulse?: boolean;
}

export function UnderlineTabBar<T extends string>({
  tabs,
  activeTab,
  onSelect,
  className,
}: {
  tabs: Array<UnderlineTabItem<T>>;
  activeTab: T;
  onSelect: (id: T) => void;
  className?: string;
}) {
  return (
    <div className={cn("flex items-center border-b border-border gap-1 overflow-x-auto", className)}>
      {tabs.map((t) => {
        const Icon = t.icon;
        const active = activeTab === t.id;
        return (
          <button
            type="button"
            key={t.id}
            onClick={() => onSelect(t.id)}
            className={cn(
              "relative px-3 py-2.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer inline-flex items-center gap-1.5",
              active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {Icon ? <Icon className="h-3.5 w-3.5 shrink-0" /> : null}
            <span>{t.label}</span>
            {t.dirty ? (
              <span className="h-1.5 w-1.5 rounded-full bg-warning" title="Unsaved changes" />
            ) : null}
            {t.pulse ? (
              <span className="h-1.5 w-1.5 rounded-full bg-success animate-pulse" />
            ) : null}
            {typeof t.count === "number" && t.count > 0 ? (
              <span className="text-xs font-mono tabular-nums text-muted-foreground">{t.count}</span>
            ) : null}
            {active ? (
              <span className="absolute bottom-0 left-2 right-2 h-0.5 rounded-full bg-primary" />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export function ActiveCallsList({
  items,
  showRepo = false,
  onKillPid,
  emptyMessage = "No tool calls running right now.",
  fullHeight = false,
}: {
  items: ActiveCall[];
  showRepo?: boolean;
  onKillPid?: (repoId: string, pid: number) => void;
  emptyMessage?: string;
  fullHeight?: boolean;
}) {
  if (items.length === 0) {
    return (
      <div
        className={cn(
          "flex items-center justify-center text-xs text-muted-foreground",
          fullHeight ? "h-full" : "rounded-lg border border-border bg-card p-8 text-center",
        )}
      >
        {emptyMessage}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {items.map((c) => (
        <div
          key={c.id}
          className="flex items-center justify-between gap-3 rounded-lg border border-border bg-card p-3"
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="h-2 w-2 rounded-full bg-warning animate-pulse shrink-0" />
              {showRepo ? <RepoBadgeLink repoId={c.repoId} /> : null}
              <code className="text-xs font-mono font-medium">{c.tool}</code>
              <ElapsedBadge startedAt={c.startedAt} />
              {c.pid ? <Badge variant="outline">PID {c.pid}</Badge> : null}
            </div>
            {c.summary ? (
              <div className="text-xs text-muted-foreground truncate mt-1">{c.summary}</div>
            ) : null}
          </div>
          {c.pid && onKillPid ? (
            <Button
              variant="destructive"
              size="sm"
              className="shrink-0"
              onClick={() => onKillPid(c.repoId, c.pid!)}
            >
              <StopCircle className="h-3.5 w-3.5" />
              Kill
            </Button>
          ) : null}
        </div>
      ))}
    </div>
  );
}

export function ToolCallsList({
  items,
  showRepo = false,
  expandedId,
  onToggle,
  hasMore = false,
  loadingMore = false,
  onLoadOlder,
  empty,
}: {
  items: ToolEvent[];
  showRepo?: boolean;
  expandedId: string | null;
  onToggle: (id: string) => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadOlder?: () => void;
  empty?: ReactNode;
}) {
  if (items.length === 0) {
    return (
      <>
        {empty ?? (
          <div className="rounded-lg border border-border bg-card p-8 text-center text-xs text-muted-foreground">
            No live tool calls yet.
          </div>
        )}
      </>
    );
  }

  return (
    <div className="relative pl-6 space-y-2 before:absolute before:left-[11px] before:top-2 before:bottom-2 before:w-[1px] before:bg-border">
      {items.map((item) => {
        const Icon = toolIcon(item.tool);
        const open = expandedId === item.id;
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
            <div className="w-full rounded-lg border border-border bg-card hover:bg-accent/40 transition-colors">
              <div className="flex items-center gap-2 p-2.5 text-xs">
                {showRepo ? <RepoBadgeLink repoId={item.repoId} /> : null}
                <button
                  type="button"
                  onClick={() => onToggle(item.id)}
                  className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer"
                >
                  {open ? (
                    <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  )}
                  <Icon className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <code className="font-mono font-medium shrink-0">{item.tool}</code>
                  <span className="text-muted-foreground truncate flex-1">
                    {item.summary || item.error || "-"}
                  </span>
                  <span className="font-mono text-xs tabular-nums text-muted-foreground shrink-0">
                    {fmtDuration(item.durationMs)}
                  </span>
                  <span className="font-mono text-xs tabular-nums text-muted-foreground shrink-0">
                    {fmtTime(item.ts)}
                  </span>
                </button>
              </div>
              {open ? (
                <div className="px-3 pb-3 pt-2 border-t border-border/60 text-xs space-y-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    {item.ok ? (
                      <span className="inline-flex items-center gap-1 text-success">
                        <CheckCircle2 className="h-3.5 w-3.5" /> Succeeded
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-destructive">
                        <XCircle className="h-3.5 w-3.5" /> Failed
                      </span>
                    )}
                    <span className="text-muted-foreground font-mono">{fmtDateTime(item.ts)}</span>
                    <span className="text-muted-foreground font-mono ml-auto">req={item.requestId}</span>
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
                </div>
              ) : null}
            </div>
          </div>
        );
      })}
      {hasMore && onLoadOlder ? (
        <div className="flex justify-center pt-1">
          <Button variant="outline" size="sm" disabled={loadingMore} onClick={onLoadOlder}>
            {loadingMore ? "Loading..." : "Load older tool calls"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function OutputEventsList({
  items,
  showRepo = false,
  expandedIds,
  details,
  onToggle,
  onCopy,
  hasMore = false,
  loadingMore = false,
  onLoadOlder,
  emptyMessage = "No command outputs captured yet.",
  fullHeight = false,
}: {
  items: OutputEventSummary[];
  showRepo?: boolean;
  expandedIds: Set<string>;
  details: Record<string, OutputEvent | "loading" | "missing">;
  onToggle: (id: string) => void;
  onCopy: (id: string) => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadOlder?: () => void;
  emptyMessage?: string;
  fullHeight?: boolean;
}) {
  if (items.length === 0) {
    return (
      <div
        className={cn(
          "flex items-center justify-center text-xs text-muted-foreground",
          fullHeight ? "h-full" : "rounded-lg border border-border bg-card p-8 text-center",
        )}
      >
        {emptyMessage}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {items.map((o) => {
        const isOpen = expandedIds.has(o.id);
        const detail = details[o.id];
        return (
          <div key={o.id} className="rounded-lg border border-border bg-card p-3 space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                {showRepo ? <RepoBadgeLink repoId={o.repoId} /> : null}
                <button
                  type="button"
                  className="flex items-center gap-2 min-w-0 text-left flex-1 cursor-pointer"
                  onClick={() => onToggle(o.id)}
                >
                  {isOpen ? (
                    <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  )}
                  <Terminal className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <code className="text-xs font-mono font-medium truncate">{o.command}</code>
                </button>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <Badge variant={o.exitCode === 0 && !o.timedOut && !o.overflow ? "success" : "destructive"}>
                  {o.timedOut ? "timeout" : o.overflow ? "overflow" : `exit ${o.exitCode ?? "?"}`}
                </Badge>
                <span className="text-xs font-mono tabular-nums text-muted-foreground">
                  {fmtBytes(o.stdoutBytes + o.stderrBytes)}
                </span>
                <span className="text-xs font-mono tabular-nums text-muted-foreground">
                  {fmtDuration(o.durationMs)}
                </span>
                <span className="text-xs font-mono tabular-nums text-muted-foreground">
                  {fmtTime(o.ts)}
                </span>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  title="Copy output"
                  onClick={() => onCopy(o.id)}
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
                <div className="space-y-2 text-xs">
                  <div className="flex items-center gap-2 flex-wrap text-muted-foreground">
                    <span className="font-mono">cwd: {detail.cwd || "."}</span>
                    <span className="font-mono tabular-nums">{fmtDuration(detail.durationMs)}</span>
                    {detail.overflow ? <Badge variant="warning">truncated</Badge> : null}
                  </div>
                  {detail.stdout ? (
                    <pre className="max-h-60 overflow-auto rounded-md border border-border bg-background p-2.5 text-xs font-mono whitespace-pre-wrap break-words">
                      {detail.stdout}
                    </pre>
                  ) : null}
                  {detail.stderr ? (
                    <pre className="max-h-40 overflow-auto rounded-md border border-destructive/30 bg-destructive/10 p-2.5 text-xs font-mono text-destructive whitespace-pre-wrap break-words">
                      {detail.stderr}
                    </pre>
                  ) : null}
                  {!detail.stdout && !detail.stderr ? (
                    <div className="text-xs text-muted-foreground">(no output)</div>
                  ) : null}
                </div>
              )
            ) : null}
          </div>
        );
      })}
      {hasMore && onLoadOlder ? (
        <div className="flex justify-center pt-1">
          <Button variant="outline" size="sm" disabled={loadingMore} onClick={onLoadOlder}>
            {loadingMore ? "Loading..." : "Load older outputs"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function DiffEventsList({
  items,
  showRepo = false,
  expandedIds,
  details,
  onToggle,
  onRevert,
  hasMore = false,
  loadingMore = false,
  onLoadOlder,
  emptyMessage = "No MCP file edits or checkpoint diffs recorded yet.",
}: {
  items: DiffEventSummary[];
  showRepo?: boolean;
  expandedIds: Set<string>;
  details: Record<string, DiffEvent | "loading" | "missing">;
  onToggle: (id: string) => void;
  onRevert?: (item: DiffEventSummary) => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadOlder?: () => void;
  emptyMessage?: string;
}) {
  if (items.length === 0) {
    return (
      <div className="rounded-lg border border-border bg-card p-6 text-center text-xs text-muted-foreground">
        {emptyMessage}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {items.map((d) => {
        const isOpen = expandedIds.has(d.id);
        const detail = details[d.id];
        return (
          <div key={d.id} className="rounded-lg border border-border bg-card p-3 space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                {showRepo ? <RepoBadgeLink repoId={d.repoId} /> : null}
                <button
                  type="button"
                  className="flex items-center gap-2 min-w-0 text-left flex-1 cursor-pointer"
                  onClick={() => onToggle(d.id)}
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
              </div>
              {d.snapshotId && onRevert ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onRevert(d)}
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
                <PierreDiffView diff={detail.diff} className="max-h-72" />
              )
            ) : null}
          </div>
        );
      })}
      {hasMore && onLoadOlder ? (
        <div className="flex justify-center pt-1">
          <Button variant="outline" size="sm" disabled={loadingMore} onClick={onLoadOlder}>
            {loadingMore ? "Loading..." : "Load older diffs"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
