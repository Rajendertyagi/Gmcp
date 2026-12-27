import { useCallback, useEffect, useState } from "react";
import { Globe, Play, Square, RefreshCw, CheckCircle2, XCircle, AlertTriangle, Copy } from "lucide-react";
import { toast } from "sonner";
import { api, type AdminState, type TailscaleStatus, type TunnelHealth } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

export function TunnelPage({
  state,
  tunnel,
  onRefresh,
}: {
  state: AdminState | null;
  tunnel: TunnelHealth | null;
  onRefresh: () => void;
}) {
  const [ts, setTs] = useState<TailscaleStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [customUrl, setCustomUrl] = useState(state?.config.publicBaseUrl ?? "");

  useEffect(() => {
    setCustomUrl(state?.config.publicBaseUrl ?? "");
  }, [state?.config.publicBaseUrl]);

  const loadTs = useCallback(async () => {
    try {
      const res = await api<{ tailscale: TailscaleStatus }>("/api/admin/tunnel/tailscale/status");
      setTs(res.tailscale);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to check Tailscale");
    }
  }, []);

  useEffect(() => {
    void loadTs();
  }, [loadTs]);

  const startFunnel = async () => {
    setBusy(true);
    try {
      const res = await api<{ ok: boolean; tailscale: TailscaleStatus; publicBaseUrl: string }>(
        "/api/admin/tunnel/tailscale/start",
        { method: "POST" },
      );
      setTs(res.tailscale);
      if (res.ok) {
        toast.success(`Tailscale Funnel started: ${res.publicBaseUrl || "ready"}`);
        onRefresh();
      } else {
        toast.error(res.tailscale.error || "Failed to start Tailscale Funnel");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Start failed");
    } finally {
      setBusy(false);
    }
  };

  const stopFunnel = async () => {
    setBusy(true);
    try {
      const res = await api<{ ok: boolean; removed: number; tailscale: TailscaleStatus; error?: string }>(
        "/api/admin/tunnel/tailscale/stop",
        { method: "POST" },
      );
      setTs(res.tailscale);
      if (res.ok) {
        toast.success(`Stopped Funnel (${res.removed} rule removed)`);
        onRefresh();
      } else {
        toast.error(res.error || "Failed to stop Funnel");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Stop failed");
    } finally {
      setBusy(false);
    }
  };

  const saveCustomUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api("/api/admin/config", {
        method: "POST",
        body: JSON.stringify({ publicBaseUrl: customUrl.trim() }),
      });
      toast.success("Public base URL saved");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save URL");
    }
  };

  const localTarget = state ? `http://${state.config.bindHost}:${state.config.port}` : "http://127.0.0.1:8788";
  const isOurs = ts?.state === "ours" || ts?.state === "ours_foreground";

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-5">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Tunnel</h1>
          <p className="text-xs text-muted-foreground mt-0.5">
            Expose your single local GMcp port (<code>{localTarget}</code>) over HTTPS for remote cloud clients.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            void loadTs();
            onRefresh();
          }}
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Check now
        </Button>
      </div>

      {tunnel?.watchdog?.zombieFunnelSuspected ? (
        <div className="rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-warning flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>
            Tailscale Funnel reports ON, but public <code>/health</code> is unreachable — toggle Tailscale or check internet.
          </span>
        </div>
      ) : null}

      {/* Tailscale Funnel card */}
      <Card>
        <CardHeader className="flex-row items-center justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Globe className="h-4 w-4" /> Tailscale Funnel
            </CardTitle>
            <CardDescription>One-click managed HTTPS endpoint via your local Tailscale CLI</CardDescription>
          </div>
          <Badge
            variant={
              !ts?.installed
                ? "warning"
                : isOurs
                  ? "success"
                  : ts.state === "other"
                    ? "destructive"
                    : "secondary"
            }
          >
            {ts ? ts.state : "checking..."}
          </Badge>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          {!ts?.installed ? (
            <div className="rounded-md border border-warning/30 bg-warning/10 p-3 text-warning flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>Tailscale CLI not found in PATH. Install Tailscale or use a custom HTTPS tunnel URL below.</span>
            </div>
          ) : (
            <>
              <div className="grid sm:grid-cols-2 gap-3 rounded-md border border-border bg-background p-3">
                <div>
                  <div className="text-[11px] text-muted-foreground">Binary</div>
                  <div className="font-mono truncate">{ts.binPath}</div>
                </div>
                <div>
                  <div className="text-[11px] text-muted-foreground">Detected Funnel URL</div>
                  <div className="font-mono flex items-center gap-1.5">
                    <span className="truncate">{ts.publicUrl || "(not active)"}</span>
                    {ts.publicUrl ? (
                      <button
                        className="text-muted-foreground hover:text-foreground cursor-pointer"
                        onClick={() => {
                          void navigator.clipboard.writeText(ts.publicUrl!);
                          toast.success("URL copied");
                        }}
                      >
                        <Copy className="h-3 w-3" />
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
              {ts.error ? (
                <pre className="rounded-md border border-destructive/30 bg-destructive/10 p-2 text-destructive whitespace-pre-wrap">
                  {ts.error}
                </pre>
              ) : null}
              <div className="flex gap-2">
                <Button size="sm" disabled={busy} onClick={() => void startFunnel()}>
                  <Play className="h-3.5 w-3.5" />
                  {isOurs ? "Restart / Refresh Funnel" : "Start Funnel"}
                </Button>
                <Button variant="outline" size="sm" disabled={busy || !isOurs} onClick={() => void stopFunnel()}>
                  <Square className="h-3.5 w-3.5" />
                  Stop Funnel
                </Button>
              </div>
              <p className="text-[11px] text-muted-foreground">
                Note: Stopping removes only GMcp's port rule — never resets your other Tailscale Serve/Funnel entries. On Windows, starting Funnel may require running GMcp with Tailscale CLI permission.
              </p>
            </>
          )}
        </CardContent>
      </Card>

      {/* Generic Custom URL card */}
      <Card>
        <CardHeader>
          <CardTitle>Custom HTTPS URL (Generic)</CardTitle>
          <CardDescription>
            Works with Cloudflare Tunnel, ngrok, Caddy, nginx, or any reverse proxy pointing to <code>{localTarget}</code>.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <form onSubmit={(e) => void saveCustomUrl(e)} className="flex gap-2">
            <Input
              value={customUrl}
              onChange={(e) => setCustomUrl(e.target.value)}
              placeholder="https://your-host.example.com"
              className="font-mono text-xs"
            />
            <Button type="submit" size="sm">
              Save URL
            </Button>
          </form>

          <div className="rounded-md border border-border bg-background p-3 text-xs space-y-1.5">
            <div className="flex items-center gap-2 font-medium">
              {!tunnel?.configured ? (
                <AlertTriangle className="h-4 w-4 text-warning" />
              ) : tunnel.ok ? (
                <CheckCircle2 className="h-4 w-4 text-success" />
              ) : (
                <XCircle className="h-4 w-4 text-destructive" />
              )}
              <span>
                {!tunnel?.configured
                  ? "No publicBaseUrl configured"
                  : tunnel.ok
                    ? "Public /health probe matched this GMcp instance"
                    : `Public /health check failed: ${tunnel.reason || "unreachable"}`}
              </span>
            </div>
            {tunnel?.url ? <div className="font-mono text-muted-foreground">{tunnel.url}</div> : null}
            {tunnel?.latencyMs !== undefined ? (
              <div className="text-muted-foreground">
                Status: {tunnel.statusCode ?? "-"} · Latency: {tunnel.latencyMs}ms · Instance match:{" "}
                {String(tunnel.matchedInstance ?? false)}
              </div>
            ) : null}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
