import { useCallback, useEffect, useState } from "react";
import { Link } from "wouter";
import { ArrowRight, CheckCircle2, XCircle, Globe, FolderGit2, Activity, Zap, AlertTriangle } from "lucide-react";
import {
  api,
  fetchGitApprovals,
  subscribeGlobalEvents,
  type AdminState,
  type AuditCoverage,
  type AuditItem,
  type DailyAuditCount,
  type GitApprovalRecord,
  type TunnelHealth,
} from "@/lib/api";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { RepoBadgeLink } from "@/components/event-feeds";
import { ApprovalQueueBar } from "@/components/monitor/ApprovalQueueBar";
import { FleetTable } from "@/components/monitor/FleetTable";
import { SystemHealthStrip } from "@/components/monitor/SystemHealthStrip";
import { fmtDuration, fmtTime } from "@/lib/utils";
import { PAGE_GRID_CLASS } from "@/components/layout/layout-contract";
import { PageContainer, PageHeader } from "@/components/layout/page-layout";
function formatLocalWeekday(dateKey: string): string {
  // Use local noon to avoid timezone/DST midnight shifts when formatting YYYY-MM-DD.
  const d = new Date(`${dateKey}T12:00:00`);
  if (Number.isNaN(d.getTime())) return dateKey.slice(5);
  return d.toLocaleDateString([], { weekday: "short" });
}

function TrendChart({
  dailyCounts,
  coverage,
}: {
  dailyCounts: DailyAuditCount[];
  coverage: AuditCoverage | null;
}) {
  const days = dailyCounts.map((d) => ({
    key: d.date,
    label: formatLocalWeekday(d.date),
    ok: d.ok,
    fail: d.fail,
  }));
  const max = Math.max(1, ...days.map((d) => d.ok + d.fail));

  return (
    <div className="space-y-2">
      <div className="flex items-end justify-between gap-2 h-24 pt-2">
        {days.map((d) => {
          const total = d.ok + d.fail;
          const hPct = total === 0 ? 4 : Math.max(12, Math.round((total / max) * 100));
          const failPct = total === 0 ? 0 : Math.round((d.fail / total) * 100);
          return (
            <div key={d.key} className="flex-1 flex flex-col items-center gap-1.5 h-full justify-end">
              <div className="w-full max-w-8 flex flex-col justify-end rounded-sm overflow-hidden bg-muted h-full">
                <div
                  style={{ height: `${hPct}%` }}
                  className="w-full flex flex-col justify-end transition-all"
                  title={`${d.key} (${d.label}): ${d.ok} ok, ${d.fail} failed`}
                >
                  {failPct > 0 ? <div style={{ height: `${failPct}%` }} className="bg-destructive" /> : null}
                  <div className="flex-1 bg-primary/80" />
                </div>
              </div>
              <span className="text-xs text-muted-foreground">{d.label}</span>
            </div>
          );
        })}
      </div>
      {coverage && !coverage.hasFullCoverage ? (
        <p className="text-xs text-muted-foreground">
          {coverage.coverageDays === 0 || !coverage.earliestTs
            ? "No audit history recorded yet — daily totals will appear as tool calls run."
            : `Audit files cover ${coverage.coverageDays} of 7 days (since ${new Date(coverage.earliestTs).toLocaleDateString()}).`}
        </p>
      ) : null}
    </div>
  );
}

export function OverviewPage({
  state,
  tunnel,
}: {
  state: AdminState | null;
  tunnel: TunnelHealth | null;
}) {
  const [activity, setActivity] = useState<AuditItem[]>([]);
  const [dailyCounts, setDailyCounts] = useState<DailyAuditCount[]>([]);
  const [auditCoverage, setAuditCoverage] = useState<AuditCoverage | null>(null);
  const [approvals, setApprovals] = useState<GitApprovalRecord[]>([]);
  const [activeCallsCount, setActiveCallsCount] = useState<number | undefined>(undefined);
  const [fleetRefreshSignal, setFleetRefreshSignal] = useState(0);

  const overviewActivityLimit = state?.config.limits.uiOverviewActivityLimit ?? 200;

  const loadOverviewActivity = useCallback(() => {
    const tzOffsetMinutes = new Date().getTimezoneOffset();
    void api<{
      items: AuditItem[];
      dailyCounts?: DailyAuditCount[];
      auditCoverage?: AuditCoverage;
    }>(
      `/api/admin/activity?limit=${encodeURIComponent(String(overviewActivityLimit))}&tzOffsetMinutes=${encodeURIComponent(String(tzOffsetMinutes))}`,
    )
      .then((r) => {
        setActivity(r.items);
        if (Array.isArray(r.dailyCounts)) setDailyCounts(r.dailyCounts);
        if (r.auditCoverage) setAuditCoverage(r.auditCoverage);
      })
      .catch(() => {});
  }, [overviewActivityLimit]);

  const loadApprovals = useCallback(() => {
    void fetchGitApprovals()
      .then((res) => {
        if (res.ok && Array.isArray(res.items)) {
          setApprovals(res.items);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadOverviewActivity();
    loadApprovals();
  }, [state?.instanceId, loadOverviewActivity, loadApprovals]);

  useEffect(() => {
    let activityTimer: ReturnType<typeof setTimeout> | null = null;
    let fleetTimer: ReturnType<typeof setTimeout> | null = null;
    let dirtyWhileHidden = false;

    const scheduleFleetRefresh = () => {
      if (fleetTimer) clearTimeout(fleetTimer);
      fleetTimer = setTimeout(() => {
        setFleetRefreshSignal((n) => n + 1);
      }, 450);
    };

    const stop = subscribeGlobalEvents((evt) => {
      if (evt.type === "snapshot") {
        setActiveCallsCount(evt.active.length);
        if (Array.isArray(evt.approvals)) {
          setApprovals(evt.approvals);
        }
        return;
      }
      if (evt.type === "approvals") {
        setApprovals(evt.items);
        if (document.visibilityState === "visible") {
          scheduleFleetRefresh();
        } else {
          dirtyWhileHidden = true;
        }
        return;
      }
      if (evt.type === "active") {
        setActiveCallsCount(evt.active.length);
        if (document.visibilityState === "visible") {
          scheduleFleetRefresh();
        } else {
          dirtyWhileHidden = true;
        }
        return;
      }
      if (evt.type !== "tool") return;
      if (document.visibilityState !== "visible") {
        dirtyWhileHidden = true;
        return;
      }
      if (activityTimer) clearTimeout(activityTimer);
      activityTimer = setTimeout(() => {
        loadOverviewActivity();
      }, 600);
      scheduleFleetRefresh();
    });

    const onVisibility = () => {
      if (document.visibilityState === "visible" && dirtyWhileHidden) {
        dirtyWhileHidden = false;
        loadOverviewActivity();
        loadApprovals();
        setFleetRefreshSignal((n) => n + 1);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      if (activityTimer) clearTimeout(activityTimer);
      if (fleetTimer) clearTimeout(fleetTimer);
      document.removeEventListener("visibilitychange", onVisibility);
      stop();
    };
  }, [loadOverviewActivity, loadApprovals]);

  const repos = state?.repos ?? [];
  const enabled = repos.filter((r) => r.enabled);
  const degraded = enabled.filter((r) => !r.available);
  const okCount = activity.filter((a) => a.ok).length;
  const failCount = activity.length - okCount;
  const avgMs =
    activity.length > 0
      ? Math.round(activity.reduce((acc, a) => acc + (a.durationMs ?? 0), 0) / activity.length)
      : 0;

  return (
    <PageContainer variant="fluid">
      <PageHeader
        title="Overview"
        description="Live host telemetry, repository fleet status, Git approvals, public tunnel, and recent MCP tool calls."
        actions={
          <Link href="/admin/repos">
            <Button size="sm">
              <FolderGit2 className="h-3.5 w-3.5" />
              Manage repos
            </Button>
          </Link>
        }
      />

      {/* Pending Git Approvals Bar (visible only when approvals are queued) */}
      <ApprovalQueueBar
        approvals={approvals}
        onResolved={() => {
          loadApprovals();
          setFleetRefreshSignal((n) => n + 1);
        }}
      />

      {/* Tunnel banner when not configured or offline */}
      {!tunnel?.configured ? (
        <div className="flex flex-wrap min-w-0 items-center justify-between gap-3 rounded-lg border border-warning/30 bg-warning/10 px-4 py-3 text-xs">
          <div className="flex items-center gap-2 min-w-0 text-warning">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              <strong>Local-only mode.</strong> Configure Tailscale Funnel or a public HTTPS URL to connect cloud clients (Gemini, Claude, ChatGPT).
            </span>
          </div>
          <Link href="/admin/tunnel">
            <Button variant="outline" size="sm">
              Configure tunnel
            </Button>
          </Link>
        </div>
      ) : tunnel?.watchdog?.zombieFunnelSuspected ? (
        <div className="flex flex-wrap min-w-0 items-center justify-between gap-3 rounded-lg border border-warning/40 bg-warning/10 px-4 py-3 text-xs">
          <div className="flex items-center gap-2 min-w-0 text-warning">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              Tailscale Funnel reports ON, but public <code>/health</code> is unreachable — toggle Tailscale or check internet.
            </span>
          </div>
          <Link href="/admin/tunnel">
            <Button variant="outline" size="sm">
              Inspect tunnel
            </Button>
          </Link>
        </div>
      ) : !tunnel.ok ? (
        <div className="flex flex-wrap min-w-0 items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs">
          <div className="flex items-center gap-2 min-w-0 text-destructive">
            <XCircle className="h-4 w-4 shrink-0" />
            <span>Public tunnel check failed: {tunnel.reason || "unreachable"}</span>
          </div>
          <Link href="/admin/tunnel">
            <Button variant="outline" size="sm">
              Inspect tunnel
            </Button>
          </Link>
        </div>
      ) : null}

      {/* Live Host & Server Health Strip */}
      <SystemHealthStrip
        tunnel={tunnel}
        publicBaseUrl={state?.config.publicBaseUrl}
        liveActiveCalls={activeCallsCount}
        livePendingApprovals={approvals.length}
        pollIntervalMs={state?.config.limits.monitorPollIntervalMs}
      />

      {/* KPI Cards */}
      <div className={PAGE_GRID_CLASS.kpiStrip}>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5 text-xs font-medium">
              <FolderGit2 className="h-3.5 w-3.5" /> Active Repos
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-semibold tracking-tight tabular-nums">{enabled.length}</div>
            <p className="text-xs text-muted-foreground mt-1 tabular-nums">
              {degraded.length > 0 ? `${degraded.length} degraded` : `${repos.length} total configured`}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5 text-xs font-medium">
              <Globe className="h-3.5 w-3.5" /> Public Tunnel
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-semibold tracking-tight">
              {!tunnel?.configured ? "Local" : tunnel.ok ? "Online" : "Offline"}
            </div>
            <p className="text-xs text-muted-foreground mt-1 truncate tabular-nums">
              {tunnel?.latencyMs !== undefined ? `${tunnel.latencyMs}ms latency` : state?.config.mcpTransportMode}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5 text-xs font-medium">
              <Activity className="h-3.5 w-3.5" /> Recent Tool Calls
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-semibold tracking-tight tabular-nums">
              {activity.length >= overviewActivityLimit ? `${overviewActivityLimit}+` : activity.length}
            </div>
            <p className="text-xs text-muted-foreground mt-1 tabular-nums">
              {activity.length >= overviewActivityLimit ? `last ${overviewActivityLimit} · ` : ""}
              {okCount} ok · {failCount} failed
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5 text-xs font-medium">
              <Zap className="h-3.5 w-3.5" /> Avg Latency
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-semibold tracking-tight tabular-nums">{fmtDuration(avgMs)}</div>
            <p className="text-xs text-muted-foreground mt-1">
              Transport: {state?.mcpTransportMode ?? "-"}
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Live Repository Fleet Table */}
      <FleetTable refreshSignal={fleetRefreshSignal} />

      <div className={PAGE_GRID_CLASS.overviewSplit}>
        {/* 7-day trend */}
        <Card className="@4xl/page:col-span-2 min-w-0">
          <CardHeader>
            <CardTitle>7-day activity</CardTitle>
            <CardDescription>Tool calls (failed shown in red)</CardDescription>
          </CardHeader>
          <CardContent>
            <TrendChart dailyCounts={dailyCounts} coverage={auditCoverage} />
          </CardContent>
        </Card>

        {/* Recent tool calls */}
        <Card className="@4xl/page:col-span-3 min-w-0">
          <CardHeader className="flex-row items-center justify-between gap-2">
            <div className="min-w-0">
              <CardTitle>Recent tool calls</CardTitle>
              <CardDescription>Latest 8 calls across all repos</CardDescription>
            </div>
            <Link href="/admin/activity" className="shrink-0">
              <Button variant="ghost" size="sm">
                Full activity <ArrowRight className="h-3.5 w-3.5" />
              </Button>
            </Link>
          </CardHeader>
          <CardContent>
            {activity.length === 0 ? (
              <div className="py-6 text-center text-xs text-muted-foreground">
                Nothing yet — tool calls from Gemini, Claude, ChatGPT, Cursor, or VS Code will appear here.
              </div>
            ) : (
              <div className="divide-y divide-border/60">
                {activity.slice(0, 8).map((item, i) => (
                  <div key={`${item.requestId}-${i}`} className="flex items-center gap-3 py-2 text-xs min-w-0">
                    {item.ok ? (
                      <CheckCircle2 className="h-3.5 w-3.5 text-success shrink-0" />
                    ) : (
                      <XCircle className="h-3.5 w-3.5 text-destructive shrink-0" />
                    )}
                    <span className="font-mono text-muted-foreground w-16 shrink-0">{fmtTime(item.ts)}</span>
                    {item.repoId ? (
                      <RepoBadgeLink repoId={item.repoId} />
                    ) : (
                      <Badge variant="outline" className="shrink-0">-</Badge>
                    )}
                    <code className="font-mono font-medium shrink-0">{item.tool ?? item.event}</code>
                    <span className="text-muted-foreground truncate flex-1 min-w-0">{item.summary || item.error || ""}</span>
                    <span className="font-mono text-muted-foreground shrink-0">{fmtDuration(item.durationMs)}</span>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </PageContainer>
  );
}
