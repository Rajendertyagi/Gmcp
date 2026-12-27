import { useCallback, useEffect, useState } from "react";
import { RefreshCw, Search, Trash2, CheckCircle2, XCircle, FileText, ListFilter } from "lucide-react";
import { toast } from "sonner";
import { api, type AdminState, type AuditItem, type GlobalToolsResponse } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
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
  const [toolNames, setToolNames] = useState<string[]>([]);

  useEffect(() => {
    void api<GlobalToolsResponse>("/api/admin/tools")
      .then((res) => setToolNames(res.tools.map((t) => t.name)))
      .catch(() => {});
  }, [state?.instanceId]);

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
        <Select
          value={repoFilter}
          onValueChange={setRepoFilter}
          className="text-xs"
          ariaLabel="Filter by repository"
          options={[
            { value: "", label: "All repos" },
            ...(state?.repos ?? []).map((r) => ({ value: r.id, label: `${r.name} (${r.id})` })),
          ]}
        />
        <div className="flex gap-2">
          <Select
            value={toolFilter}
            onValueChange={setToolFilter}
            className="text-xs"
            ariaLabel="Filter by tool"
            options={[
              { value: "", label: "All tools" },
              ...toolNames.map((t) => ({ value: t, label: t })),
            ]}
          />
          <Select
            value={statusFilter}
            onValueChange={setStatusFilter}
            className="text-xs"
            ariaLabel="Filter by status"
            options={[
              { value: "", label: "All" },
              { value: "true", label: "OK" },
              { value: "false", label: "Fail" },
            ]}
          />
        </div>
      </div>

      {mode === "raw" ? (
        <Card className="p-3">
          <pre className="max-h-[60vh] overflow-auto text-xs font-mono whitespace-pre-wrap break-words">
            {rawLog || "(empty)"}
          </pre>
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <Table>
            <TableHeader>
              <TableRow className="bg-secondary/40 hover:bg-secondary/40">
                <TableHead>Time</TableHead>
                <TableHead>Repo</TableHead>
                <TableHead>Tool</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Summary</TableHead>
                <TableHead className="text-right">Duration</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6} className="px-4 py-10 text-center text-muted-foreground">
                    No matching tool calls found.
                  </TableCell>
                </TableRow>
              ) : (
                items.map((item, idx) => (
                  <TableRow
                    key={`${item.requestId}-${idx}`}
                    onClick={() => setSelected(item)}
                    className="cursor-pointer"
                  >
                    <TableCell className="font-mono text-xs text-muted-foreground whitespace-nowrap tabular-nums">
                      {fmtTime(item.ts)}
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline">{item.repoId ?? "-"}</Badge>
                    </TableCell>
                    <TableCell className="font-mono text-xs font-medium">{item.tool ?? item.event}</TableCell>
                    <TableCell>
                      {item.ok ? (
                        <Badge variant="success"><CheckCircle2 className="h-3 w-3" /> ok</Badge>
                      ) : (
                        <Badge variant="destructive"><XCircle className="h-3 w-3" /> fail</Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-muted-foreground max-w-md truncate">
                      {item.summary || item.error || "-"}
                    </TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground text-right whitespace-nowrap tabular-nums">
                      {fmtDuration(item.durationMs)}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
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
                <div className="text-xs font-medium text-muted-foreground mb-1">Summary</div>
                <pre className="rounded-md border border-border bg-background p-2 font-mono whitespace-pre-wrap">{selected.summary}</pre>
              </div>
            ) : null}
            {selected.error ? (
              <div>
                <div className="text-xs font-medium text-destructive mb-1">Error</div>
                <pre className="rounded-md border border-destructive/30 bg-destructive/10 p-2 font-mono text-destructive whitespace-pre-wrap">{selected.error}</pre>
              </div>
            ) : null}
            <pre className="rounded-md border border-border bg-background p-2 text-xs font-mono overflow-auto">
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
