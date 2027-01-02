import { useCallback, useEffect, useState } from "react";
import { Activity, Clock, Cpu, Globe, HardDrive, Server, Terminal } from "lucide-react";
import {
  fetchMonitorTelemetry,
  type HealthTier,
  type SystemTelemetrySnapshot,
  type TunnelHealth,
} from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { cn, fmtBytes } from "@/lib/utils";

const DEFAULT_POLL_INTERVAL_MS = 3_000;

function fmtUptime(totalSec: number): string {
  if (!Number.isFinite(totalSec) || totalSec < 0) return "-";
  const sec = Math.floor(totalSec);
  const days = Math.floor(sec / 86_400);
  const hours = Math.floor((sec % 86_400) / 3_600);
  const mins = Math.floor((sec % 3_600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m`;
  return `${sec}s`;
}

function tierBarClass(tier: HealthTier): string {
  if (tier === "critical") return "bg-destructive";
  if (tier === "warning") return "bg-warning";
  return "bg-primary";
}

function tierTextClass(tier: HealthTier): string {
  if (tier === "critical") return "text-destructive";
  if (tier === "warning") return "text-warning";
  return "text-foreground";
}

function tierBadgeVariant(tier: HealthTier): "success" | "warning" | "destructive" {
  if (tier === "critical") return "destructive";
  if (tier === "warning") return "warning";
  return "success";
}

export function SystemHealthStrip({
  tunnel,
  publicBaseUrl,
  liveActiveCalls,
  livePendingApprovals,
  pollIntervalMs,
}: {
  tunnel: TunnelHealth | null;
  publicBaseUrl?: string;
  liveActiveCalls?: number;
  livePendingApprovals?: number;
  pollIntervalMs?: number;
}) {
  const effectivePollIntervalMs =
    typeof pollIntervalMs === "number" && Number.isFinite(pollIntervalMs) && pollIntervalMs > 0
      ? pollIntervalMs
      : DEFAULT_POLL_INTERVAL_MS;
  const [telemetry, setTelemetry] = useState<SystemTelemetrySnapshot | null>(null);
  const [paused, setPaused] = useState(
    () => typeof document !== "undefined" && document.visibilityState !== "visible",
  );

  const loadTelemetry = useCallback(() => {
    void fetchMonitorTelemetry()
      .then((res) => {
        if (res.ok && res.telemetry) {
          setTelemetry(res.telemetry);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    let intervalId: ReturnType<typeof setInterval> | null = null;

    const startPolling = () => {
      if (intervalId !== null) return;
      loadTelemetry();
      intervalId = setInterval(loadTelemetry, effectivePollIntervalMs);
    };

    const stopPolling = () => {
      if (intervalId !== null) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };

    const syncVisibility = () => {
      const visible = document.visibilityState === "visible";
      setPaused(!visible);
      if (visible) {
        startPolling();
      } else {
        stopPolling();
      }
    };

    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);

    return () => {
      stopPolling();
      document.removeEventListener("visibilitychange", syncVisibility);
    };
  }, [loadTelemetry, effectivePollIntervalMs]);

  if (!telemetry) {
    return (
      <Card>
        <CardContent className="p-4">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        </CardContent>
      </Card>
    );
  }

  const cpuPct = telemetry.host.cpuPct;
  const ramPct = telemetry.host.ramPct;
  const activeCalls = liveActiveCalls ?? telemetry.counts.activeCalls;
  const pendingApprovals = livePendingApprovals ?? telemetry.counts.pendingApprovals;

  return (
    <Card>
      <CardContent className="p-4">
        <div className="flex items-center justify-between gap-3 flex-wrap mb-3">
          <div className="flex items-center gap-2 min-w-0">
            <Server className="h-4 w-4 text-muted-foreground shrink-0" />
            <span className="text-xs font-medium truncate">
              Host Health · {telemetry.host.hostname}
            </span>
            <Badge variant={tierBadgeVariant(telemetry.health)} className="capitalize">
              {telemetry.health}
            </Badge>
            <span className="text-xs text-muted-foreground hidden sm:inline">
              {telemetry.host.platform}/{telemetry.host.arch} · {telemetry.host.cpuCount} cores
            </span>
          </div>
          <div className="flex items-center gap-2 flex-wrap text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1 tabular-nums" title="Host uptime">
              <Clock className="h-3.5 w-3.5" />
              Host {fmtUptime(telemetry.host.uptimeSec)} · GMcp {fmtUptime(telemetry.server.uptimeSec)}
            </span>
            {paused ? <Badge variant="outline">Paused</Badge> : null}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {/* Host CPU Gauge */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <Cpu className="h-3.5 w-3.5" />
                Host CPU
              </span>
              <span className={cn("font-mono font-medium tabular-nums", tierTextClass(telemetry.cpuTier))}>
                {cpuPct !== null ? `${cpuPct.toFixed(1)}%` : "Sampling..."}
              </span>
            </div>
            <div className="h-2 w-full rounded-full bg-muted overflow-hidden">
              <div
                className={cn("h-full rounded-full transition-all", tierBarClass(telemetry.cpuTier))}
                style={{ width: `${Math.min(100, Math.max(0, cpuPct ?? 0))}%` }}
              />
            </div>
            <p className="text-xs text-muted-foreground tabular-nums">
              {telemetry.host.cpuCount} logical CPUs
            </p>
          </div>

          {/* Host RAM Gauge */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <HardDrive className="h-3.5 w-3.5" />
                Host RAM
              </span>
              <span className={cn("font-mono font-medium tabular-nums", tierTextClass(telemetry.ramTier))}>
                {ramPct.toFixed(1)}%
              </span>
            </div>
            <div className="h-2 w-full rounded-full bg-muted overflow-hidden">
              <div
                className={cn("h-full rounded-full transition-all", tierBarClass(telemetry.ramTier))}
                style={{ width: `${Math.min(100, Math.max(0, ramPct))}%` }}
              />
            </div>
            <p className="text-xs text-muted-foreground tabular-nums truncate">
              {fmtBytes(telemetry.host.ramUsedBytes)} / {fmtBytes(telemetry.host.ramTotalBytes)} · GMcp{" "}
              {fmtBytes(telemetry.server.rssBytes)}
            </p>
          </div>

          {/* Active MCP Calls & Managed Processes */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <Activity className="h-3.5 w-3.5" />
                Live Workload
              </span>
              <span className="font-mono font-medium tabular-nums">
                {activeCalls} active
              </span>
            </div>
            <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
              <Badge variant={activeCalls > 0 ? "default" : "outline"} className="tabular-nums">
                {activeCalls} MCP {activeCalls === 1 ? "call" : "calls"}
              </Badge>
              <Badge variant={telemetry.counts.runningProcesses > 0 ? "success" : "outline"} className="tabular-nums">
                <Terminal className="h-3 w-3 mr-1" />
                {telemetry.counts.runningProcesses} proc
              </Badge>
              {pendingApprovals > 0 ? (
                <Badge variant="warning" className="tabular-nums">
                  {pendingApprovals} waiting
                </Badge>
              ) : null}
            </div>
          </div>

          {/* Tunnel Status */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <Globe className="h-3.5 w-3.5" />
                Tunnel
              </span>
              <Badge
                variant={
                  !tunnel?.configured
                    ? "outline"
                    : tunnel.ok
                      ? "success"
                      : "destructive"
                }
              >
                {!tunnel?.configured ? "Local" : tunnel.ok ? "Online" : "Offline"}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground font-mono truncate">
              {publicBaseUrl || "127.0.0.1 (local only)"}
            </p>
            <p className="text-xs text-muted-foreground tabular-nums">
              {tunnel?.latencyMs !== undefined ? `${tunnel.latencyMs}ms health probe` : "No public URL set"}
            </p>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
