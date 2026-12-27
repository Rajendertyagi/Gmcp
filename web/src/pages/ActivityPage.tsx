import { useCallback, useEffect, useState } from "react";
import { RefreshCw, Search, Trash2, CheckCircle2, XCircle, FileText, ListFilter } from "lucide-react";
import { toast } from "sonner";
import { api, type AdminState, type AuditItem } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Input, Select } from "@/components/ui/input";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { fmtDateTime, fmtDuration, fmtTime } from "@/lib/utils";

export function ActivityPage({ state }: { state: AdminState | null }) {
  const [mode, setMode] = useState<"table" | "raw">("table");
  const [items, setItems] = useState<AuditItem[]>([]);
  const [rawLog, setRawLog] = useState("");
  const [repoFilter, setRepoFilter] = useState("");
  const [toolFilter, setToolFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [query, setQuery] = useState("");
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [selected, setSelected] = useState<AuditItem | null>(null);
  const [clearOpen, setClearOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      const qs = new URLSearchParams();
      if (repoFilter) qs.set("repoId", repoFilter);
      if (toolFilter) qs.set("tool", toolFilter);
      if (statusFilter) qs.set("ok", statusFilter);
      if (query.trim()) qs.set("q", query.trim());
      qs.set("limit", "300");
      const [act, raw] = await Promise.all([
        api<{ items: AuditItem[] }>(`/api/admin/activity?${qs.toString()}`),
        api<{ tail: string }>("/api/admin/logs"),
      ]);
      setItems(act.items);
      setRawLog(raw.tail);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load activity");
    }
  }, [repoFilter, toolFilter, statusFilter, query]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = setInterval(() => void load(), 3000);
    return () => clearInterval(id);
  }, [autoRefresh, load]);

  const clearLogs = async () => {
    try {
      await api("/api/admin/logs/clear", { method: "POST" });
      toast.success("Audit log rotated to audit.1.jsonl");
      void load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Clear failed");
    }
  };

  const okCount = items.filter((i) => i.ok).length;
  const failCount = items.length - okCount;
  const avgMs =
    items.length > 0 ? Math.round(items.reduce((a, b) => a + (b.durationMs ?? 0), 0) / items.length) : 0;

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-5">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Activity</h1>
          <p className="text-xs text-muted-foreground mt-0.5">
            Structured tool-call history across all repositories (persisted in <code>audit.jsonl</code>).
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Switch checked={autoRefresh} onChange={setAutoRefresh} label="Live (3s)" />
          <Button variant="outline" size="sm" onClick={() => setMode(mode === "table" ? "raw" : "table")}>
            {mode === "table" ? <FileText className="h-3.5 w-3.5" /> : <ListFilter className="h-3.5 w-3.5" />}
            {mode === "table" ? "Raw JSONL" : "Table"}
          </Button>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
          <Button variant="destructive" size="sm" onClick={() => setClearOpen(true)}>
            <Trash2 className="h-3.5 w-3.5" />
            Clear
          </Button>
        </div>
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Card>
          <CardHeader className="pb-1"><CardDescription>Showing</CardDescription></CardHeader>
          <CardContent><div className="text-2xl font-semibold">{items.length}</div></CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1"><CardDescription>Succeeded</CardDescription></CardHeader>
          <CardContent><div className="text-2xl font-semibold text-success">{okCount}</div></CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1"><CardDescription>Failed</CardDescription></CardHeader>
          <CardContent><div className="text-2xl font-semibold text-destructive">{failCount}</div></CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1"><CardDescription>Avg latency</CardDescription></CardHeader>
          <CardContent><div className="text-2xl font-semibold">{fmtDuration(avgMs)}</div></CardContent>
        </Card>
      </div>

      {/* Filters */}
      <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
        <div className="relative sm:col-span-2">
          <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search summary, error, requestId..."
            className="pl-8 text-xs"
          />
        </div>
        <Select value={repoFilter} onChange={(e) => setRepoFilter(e.target.value)} className="text-xs">
          <option value="">All repos</option>
          {(state?.repos ?? []).map((r) => (
            <option key={r.id} value={r.id}>{r.name} ({r.id})</option>
          ))}
        </Select>
        <div className="flex gap-2">
          <Select value={toolFilter} onChange={(e) => setToolFilter(e.target.value)} className="text-xs">
            <option value="">All tools</option>
            {[
              "fs_read_batch",
              "fs_write_batch",
              "fs_edit_file",
              "fs_manage",
              "fs_manage_write",
              "search_files",
              "git_status",
              "git_diff",
              "git_log",
              "run_cmd",
            ].map((t) => (
              <option key={t} value={t}>{t}</option>
            ))}
          </Select>
          <Select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="text-xs">
            <option value="">All</option>
            <option value="true">OK</option>
            <option value="false">Fail</option>
          </Select>
        </div>
      </div>

      {mode === "raw" ? (
        <Card className="p-3">
          <pre className="max-h-[60vh] overflow-auto text-[11px] font-mono whitespace-pre-wrap break-words">
            {rawLog || "(empty)"}
          </pre>
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-border bg-secondary/40 text-left text-muted-foreground">
                  <th className="px-3 py-2 font-medium">Time</th>
                  <th className="px-3 py-2 font-medium">Repo</th>
                  <th className="px-3 py-2 font-medium">Tool</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium">Summary</th>
                  <th className="px-3 py-2 font-medium text-right">Duration</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {items.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-10 text-center text-muted-foreground">
                      No matching tool calls found.
                    </td>
                  </tr>
                ) : (
                  items.map((item, idx) => (
                    <tr
                      key={`${item.requestId}-${idx}`}
                      onClick={() => setSelected(item)}
                      className="hover:bg-accent/40 cursor-pointer transition-colors"
                    >
                      <td className="px-3 py-2 font-mono text-muted-foreground whitespace-nowrap">{fmtTime(item.ts)}</td>
                      <td className="px-3 py-2">
                        <Badge variant="outline">{item.repoId ?? "-"}</Badge>
                      </td>
                      <td className="px-3 py-2 font-mono font-medium">{item.tool ?? item.event}</td>
                      <td className="px-3 py-2">
                        {item.ok ? (
                          <Badge variant="success"><CheckCircle2 className="h-3 w-3" /> ok</Badge>
                        ) : (
                          <Badge variant="destructive"><XCircle className="h-3 w-3" /> fail</Badge>
                        )}
                      </td>
                      <td className="px-3 py-2 text-muted-foreground max-w-md truncate">
                        {item.summary || item.error || "-"}
                      </td>
                      <td className="px-3 py-2 font-mono text-muted-foreground text-right whitespace-nowrap">
                        {fmtDuration(item.durationMs)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <Dialog
        open={!!selected}
        onClose={() => setSelected(null)}
        title={selected ? `${selected.tool ?? selected.event} — ${selected.repoId ?? ""}` : ""}
        description={selected ? fmtDateTime(selected.ts) : undefined}
      >
        {selected ? (
          <div className="space-y-3 text-xs">
            <div className="flex items-center gap-2">
              <Badge variant={selected.ok ? "success" : "destructive"}>{selected.ok ? "Succeeded" : "Failed"}</Badge>
              <span className="font-mono text-muted-foreground">{fmtDuration(selected.durationMs)}</span>
              <span className="font-mono text-muted-foreground ml-auto">{selected.requestId}</span>
            </div>
            {selected.summary ? (
              <div>
                <div className="text-[11px] font-medium text-muted-foreground mb-1">Summary</div>
                <pre className="rounded-md border border-border bg-background p-2 font-mono whitespace-pre-wrap">{selected.summary}</pre>
              </div>
            ) : null}
            {selected.error ? (
              <div>
                <div className="text-[11px] font-medium text-destructive mb-1">Error</div>
                <pre className="rounded-md border border-destructive/30 bg-destructive/10 p-2 font-mono text-destructive whitespace-pre-wrap">{selected.error}</pre>
              </div>
            ) : null}
            <pre className="rounded-md border border-border bg-background p-2 text-[11px] font-mono overflow-auto">
              {JSON.stringify(selected, null, 2)}
            </pre>
          </div>
        ) : null}
      </Dialog>

      <ConfirmDialog
        open={clearOpen}
        title="Rotate & clear audit log?"
        description="Current audit.jsonl will be rotated to audit.1.jsonl and a fresh empty audit.jsonl will be created."
        confirmLabel="Clear log"
        destructive
        onClose={() => setClearOpen(false)}
        onConfirm={clearLogs}
      />
    </div>
  );
}
