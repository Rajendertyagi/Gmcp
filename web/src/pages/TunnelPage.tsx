import { useCallback, useEffect, useState } from "react";
import {
  Globe,
  Play,
  Square,
  RefreshCw,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Copy,
  ExternalLink,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { api, getAdminToken, type AdminState, type TailscaleStatus, type TunnelHealth } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { PageContainer, PageHeader } from "@/components/layout/page-layout";
const HTTPS_PORTS: Array<{ value: 443 | 8443 | 10000; label: string }> = [
  { value: 443, label: "443 (Default)" },
  { value: 8443, label: "8443" },
  { value: 10000, label: "10000" },
];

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
  const [savingUrl, setSavingUrl] = useState(false);
  const [customUrl, setCustomUrl] = useState(state?.config.publicBaseUrl ?? "");
  const [httpsPort, setHttpsPort] = useState<443 | 8443 | 10000>(state?.config.tailscaleHttpsPort ?? 443);
  const [autoStart, setAutoStart] = useState<boolean>(state?.config.autoStartTailscaleFunnel ?? false);

  useEffect(() => {
    setCustomUrl(state?.config.publicBaseUrl ?? "");
  }, [state?.config.publicBaseUrl]);

  useEffect(() => {
    if (state?.config.tailscaleHttpsPort) setHttpsPort(state.config.tailscaleHttpsPort);
  }, [state?.config.tailscaleHttpsPort]);

  useEffect(() => {
    if (state?.config.autoStartTailscaleFunnel !== undefined) {
      setAutoStart(state.config.autoStartTailscaleFunnel);
    }
  }, [state?.config.autoStartTailscaleFunnel]);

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
      const token = getAdminToken();
      const raw = await fetch("/api/admin/tunnel/tailscale/start", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ httpsPort }),
      });
      const res = (await raw.json()) as {
        ok: boolean;
        code?: string;
        approvalUrl?: string;
        operatorCommand?: string;
        dnsAdminUrl?: string;
        error?: string;
        tailscale: TailscaleStatus;
        publicBaseUrl: string;
      };
      setTs(res.tailscale);
      if (res.ok) {
        toast.success(`Tailscale Funnel started: ${res.publicBaseUrl || "ready"}`);
        onRefresh();
      } else if (
        raw.status === 409 &&
        (res.code === "approval_required" ||
          res.code === "operator_required" ||
          res.code === "https_certs_disabled" ||
          res.code === "port_in_use")
      ) {
        // Rendered cleanly in the actionable card below — no duplicate red error toast.
      } else {
        toast.error(res.error || res.tailscale?.error || "Failed to start Tailscale Funnel");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Start failed");
      void loadTs();
    } finally {
      setBusy(false);
    }
  };

  const stopFunnel = async () => {
    setBusy(true);
    try {
      const res = await api<{ ok: boolean; stopped: boolean; tailscale: TailscaleStatus }>("/api/admin/tunnel/tailscale/stop", {
        method: "POST",
      });
      setTs(res.tailscale);
      toast.success(res.stopped ? "Tailscale Funnel stopped" : "No active managed Funnel to stop");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Stop failed");
    } finally {
      setBusy(false);
    }
  };

  const toggleAutoStart = async (checked: boolean) => {
    setAutoStart(checked);
    try {
      await api("/api/admin/config", {
        method: "POST",
        body: JSON.stringify({ autoStartTailscaleFunnel: checked }),
      });
      toast.success(checked ? "Auto-start Funnel enabled" : "Auto-start Funnel disabled");
      onRefresh();
    } catch (err) {
      setAutoStart(!checked);
      toast.error(err instanceof Error ? err.message : "Failed to save setting");
    }
  };

  const saveCustomUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingUrl(true);
    try {
      await api("/api/admin/config", {
        method: "POST",
        body: JSON.stringify({ publicBaseUrl: customUrl.trim() }),
      });
      toast.success(customUrl.trim() ? "Public HTTPS URL saved" : "Cleared public URL (local-only mode)");
      void loadTs();
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save URL");
    } finally {
      setSavingUrl(false);
    }
  };

  const clearCustomUrl = async () => {
    setSavingUrl(true);
    try {
      await api("/api/admin/config", {
        method: "POST",
        body: JSON.stringify({ publicBaseUrl: "" }),
      });
      setCustomUrl("");
      toast.success("Returned to local-only mode");
      void loadTs();
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to clear URL");
    } finally {
      setSavingUrl(false);
    }
  };

  const copyText = (text: string, label = "Copied") => {
    void navigator.clipboard.writeText(text).then(
      () => toast.success(label),
      () => toast.error("Clipboard unavailable"),
    );
  };

  const localTarget = state ? `http://${state.config.bindHost}:${state.config.port}` : "http://127.0.0.1:8788";
  const activeUrl = state?.config.publicBaseUrl || "";
  const wd = tunnel?.watchdog;
  const overallLabel = !tunnel?.configured
    ? "Local only"
    : tunnel.ok
      ? "Online"
      : wd?.state === "degraded"
        ? "Degraded"
        : "Offline";
  const overallVariant = !tunnel?.configured
    ? "secondary"
    : tunnel.ok
      ? "success"
      : wd?.state === "degraded"
        ? "warning"
        : "destructive";

  return (
    <PageContainer variant="form">
      <PageHeader
        title="Tunnel"
        description={
          <>
            Expose your single local GMcp port (<code>{localTarget}</code>) over HTTPS for remote cloud clients.
          </>
        }
        actions={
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
        }
      />

      {/* Top Status & Diagnostics Card */}
      <Card>
        <CardHeader className="flex-row items-center justify-between pb-3">
          <div>
            <CardTitle className="text-sm">Public Endpoint & Diagnostics</CardTitle>
            <CardDescription>Live health, OAuth discovery, and 60s watchdog status</CardDescription>
          </div>
          <Badge variant={overallVariant}>{overallLabel}</Badge>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          <div className="grid sm:grid-cols-2 gap-3 rounded-md border border-border bg-background p-3">
            <div className="min-w-0">
              <div className="text-xs text-muted-foreground">Active Public URL</div>
              <div className="font-mono flex items-center gap-1.5 mt-0.5 min-w-0">
                <span className="truncate min-w-0">{activeUrl || "(local-only mode)"}</span>
                {activeUrl ? (
                  <>
                    <button
                      className="text-muted-foreground hover:text-foreground cursor-pointer"
                      title="Copy public URL"
                      onClick={() => copyText(activeUrl, "Public URL copied")}
                    >
                      <Copy className="h-3 w-3" />
                    </button>
                    <a
                      href={`${activeUrl.replace(/\/+$/, "")}/health`}
                      target="_blank"
                      rel="noreferrer"
                      className="text-muted-foreground hover:text-foreground"
                      title="Open public /health"
                    >
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </>
                ) : null}
              </div>
            </div>
            <div className="min-w-0">
              <div className="text-xs text-muted-foreground">Public /health Probe</div>
              <div className="flex items-center gap-1.5 mt-0.5">
                {!tunnel?.configured ? (
                  <span className="text-muted-foreground">Not configured</span>
                ) : tunnel.ok ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5 text-success" />
                    <span>Reachable ({tunnel.latencyMs ?? 0}ms)</span>
                  </>
                ) : (
                  <>
                    <XCircle className="h-3.5 w-3.5 text-destructive" />
                    <span className="text-destructive truncate">{tunnel.reason || "Unreachable"}</span>
                  </>
                )}
              </div>
            </div>
            <div className="min-w-0">
              <div className="text-xs text-muted-foreground">OAuth Discovery (Gemini / Claude)</div>
              <div className="flex items-center gap-1.5 mt-0.5">
                {!tunnel?.configured || !tunnel.ok ? (
                  <span className="text-muted-foreground">Waiting for healthy HTTPS URL</span>
                ) : tunnel.oauthDiscovery?.ok ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5 text-success" />
                    <span>Ready</span>
                  </>
                ) : (
                  <>
                    <XCircle className="h-3.5 w-3.5 text-destructive" />
                    <span className="text-destructive truncate">{tunnel.oauthDiscovery?.detail || "Check failed"}</span>
                  </>
                )}
              </div>
            </div>
            <div className="min-w-0">
              <div className="text-xs text-muted-foreground">Watchdog</div>
              <div className="mt-0.5 font-mono text-xs space-y-0.5">
                {wd ? (
                  <>
                    <div>
                      state={wd.state} · retries={wd.healAttempts}
                      {wd.lastCheckAt ? ` · ${new Date(wd.lastCheckAt).toLocaleTimeString()}` : ""}
                    </div>
                    {wd.nextRetryAt ? (
                      <div className="text-xs text-warning">
                        nextRetry: {new Date(wd.nextRetryAt).toLocaleTimeString()}
                        {wd.nextRetryDelayMs ? ` (${Math.round(wd.nextRetryDelayMs / 1000)}s)` : ""}
                      </div>
                    ) : null}
                    {wd.state === "healthy" && wd.healAttempts > 0 && wd.stableResetRemainingMs !== undefined ? (
                      <div className="text-xs text-muted-foreground">
                        stabilizing: backoff resets in {Math.ceil(wd.stableResetRemainingMs / 1000)}s
                      </div>
                    ) : null}
                    {wd.lastOkAt ? (
                      <div className="text-xs text-muted-foreground">
                        lastOk: {new Date(wd.lastOkAt).toLocaleTimeString()}
                      </div>
                    ) : null}
                    {wd.lastError ? (
                      <div className="text-xs text-destructive truncate" title={wd.lastError}>
                        lastErr: {wd.lastError}
                      </div>
                    ) : null}
                    {wd.lastHealResult ? (
                      <div className="text-xs text-warning truncate" title={wd.lastHealResult}>
                        lastHeal: {wd.lastHealResult}
                      </div>
                    ) : null}
                  </>
                ) : (
                  "initializing..."
                )}
              </div>
            </div>
          </div>

          {wd?.zombieFunnelSuspected ? (
            <div className="rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-warning flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>
                  Tailscale Funnel reports ON, but public <code>/health</code> is unreachable — toggle Tailscale or check internet.
                </span>
              </div>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void startFunnel()}>
                <RefreshCw className="h-3.5 w-3.5" />
                Restart Funnel
              </Button>
            </div>
          ) : null}
        </CardContent>
      </Card>

      {/* Managed Tailscale Funnel Card */}
      <Card>
        <CardHeader className="flex-row items-center justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Globe className="h-4 w-4" /> Tailscale Funnel
            </CardTitle>
            <CardDescription>Managed foreground HTTPS session — no manual CLI setup required</CardDescription>
          </div>
          <Badge
            variant={
              !ts?.installed
                ? "warning"
                : ts.running
                  ? "success"
                  : ts.ready
                    ? "secondary"
                    : "warning"
            }
          >
            {!ts ? "checking..." : ts.running ? "running" : ts.backendState}
          </Badge>
        </CardHeader>
        <CardContent className="space-y-4 text-xs">
          {!ts?.installed ? (
            <div className="rounded-md border border-warning/30 bg-warning/10 p-3 text-warning flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>Tailscale CLI not found. Install Tailscale or use a custom HTTPS URL below.</span>
              </div>
              <a href="https://tailscale.com/download" target="_blank" rel="noreferrer">
                <Button size="sm" variant="outline">
                  <ExternalLink className="h-3.5 w-3.5" /> Download Tailscale
                </Button>
              </a>
            </div>
          ) : (
            <>
              <div className={`rounded-md border p-3 ${ts.ready ? "border-border bg-background" : "border-warning/30 bg-warning/10 text-warning"}`}>
                <div className="font-medium">{ts.detail}</div>
                {ts.binPath ? (
                  <div className="text-xs text-muted-foreground font-mono mt-1 truncate">{ts.binPath}</div>
                ) : null}
              </div>

              <div className="grid sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="text-xs text-muted-foreground font-medium">HTTPS Port</label>
                  <Select
                    value={String(httpsPort)}
                    onValueChange={(v) => setHttpsPort(Number(v) as 443 | 8443 | 10000)}
                    disabled={busy}
                    className="text-xs"
                    ariaLabel="HTTPS Port"
                    options={HTTPS_PORTS.map((p) => ({ value: String(p.value), label: p.label }))}
                  />
                </div>

                <div className="flex items-center justify-between rounded-md border border-border bg-background px-3 py-2">
                  <div>
                    <div className="text-xs font-medium">Auto-start Funnel with GMcp</div>
                    <div className="text-xs text-muted-foreground">Start automatically on boot</div>
                  </div>
                  <Switch
                    checked={autoStart}
                    onChange={(v) => void toggleAutoStart(v)}
                    ariaLabel="Auto-start Funnel with GMcp"
                  />
                </div>
              </div>

              {ts.approvalUrl ? (
                <div className="rounded-md border border-warning/40 bg-warning/10 p-3 space-y-2">
                  <div className="text-warning font-medium">Tailnet Funnel approval required</div>
                  <p className="text-xs text-muted-foreground">
                    Enable Funnel for your tailnet using the link below, then click <strong>Start Funnel</strong> again.
                  </p>
                  <a href={ts.approvalUrl} target="_blank" rel="noreferrer">
                    <Button size="sm">
                      <ExternalLink className="h-3.5 w-3.5" /> Enable Funnel on Tailscale
                    </Button>
                  </a>
                </div>
              ) : null}

              {ts.errorCode === "https_certs_disabled" && ts.dnsAdminUrl ? (
                <div className="rounded-md border border-warning/40 bg-warning/10 p-3 space-y-2">
                  <div className="text-warning font-medium">HTTPS Certificates required</div>
                  <p className="text-xs text-muted-foreground">{ts.error}</p>
                  <a href={ts.dnsAdminUrl} target="_blank" rel="noreferrer">
                    <Button size="sm">
                      <ExternalLink className="h-3.5 w-3.5" /> Open Tailscale DNS Settings
                    </Button>
                  </a>
                </div>
              ) : null}

              {ts.errorCode === "port_in_use" ? (
                <div className="rounded-md border border-warning/40 bg-warning/10 p-3 space-y-1">
                  <div className="text-warning font-medium">HTTPS port already in use</div>
                  <p className="text-xs text-muted-foreground">{ts.error}</p>
                </div>
              ) : null}

              {ts.errorCode === "operator_required" && !ts.operatorCommand ? (
                <div className="rounded-md border border-warning/40 bg-warning/10 p-3 space-y-1">
                  <div className="text-warning font-medium">Administrator permission required</div>
                  <p className="text-xs text-muted-foreground">{ts.error}</p>
                </div>
              ) : null}

              {ts.operatorCommand ? (
                <div className="rounded-md border border-warning/40 bg-warning/10 p-3 space-y-2">
                  <div className="text-warning font-medium">Tailscale denied Funnel permission</div>
                  <p className="text-xs text-muted-foreground">
                    Run this command once in a terminal, then click <strong>Start Funnel</strong> again:
                  </p>
                  <div className="flex items-center gap-2 rounded border border-border bg-background px-2.5 py-1.5 font-mono text-xs">
                    <span className="truncate flex-1">{ts.operatorCommand}</span>
                    <button
                      className="text-muted-foreground hover:text-foreground cursor-pointer"
                      onClick={() => copyText(ts.operatorCommand!, "Command copied")}
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ) : null}

              {ts.error &&
              !ts.approvalUrl &&
              !ts.operatorCommand &&
              ts.errorCode !== "https_certs_disabled" &&
              ts.errorCode !== "port_in_use" &&
              ts.errorCode !== "operator_required" ? (
                <pre className="rounded-md border border-destructive/30 bg-destructive/10 p-2 text-destructive whitespace-pre-wrap break-words overflow-x-auto">
                  {ts.error}
                </pre>
              ) : null}

              <div className="flex gap-2">
                <Button size="sm" disabled={busy || !ts.ready} onClick={() => void startFunnel()}>
                  <Play className="h-3.5 w-3.5" />
                  {ts.running ? "Restart Funnel" : "Start Funnel"}
                </Button>
                <Button variant="outline" size="sm" disabled={busy || !ts.running} onClick={() => void stopFunnel()}>
                  <Square className="h-3.5 w-3.5" />
                  Stop Funnel
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                Runs as a managed foreground session — stopping GMcp or clicking Stop cleans up automatically without touching your other Tailscale Serve/Funnel rules.
              </p>
            </>
          )}
        </CardContent>
      </Card>

      {/* Per-Repo Remote MCP URLs Card */}
      {activeUrl ? (
        <Card>
          <CardHeader className="flex-row items-center justify-between gap-3 flex-wrap pb-3">
            <div>
              <CardTitle className="text-sm">Remote MCP URLs</CardTitle>
              <CardDescription>1-click copy URLs for enabled repositories</CardDescription>
            </div>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                void (async () => {
                  try {
                    const res = await api<{ code: string; expiresAt: number }>("/api/admin/pin/pairing-code", {
                      method: "POST",
                    });
                    copyText(res.code, `Pairing code ${res.code} copied (valid 2m)`);
                  } catch (err) {
                    toast.error(err instanceof Error ? err.message : "Failed to create pairing code");
                  }
                })();
              }}
            >
              <Copy className="h-3.5 w-3.5" /> Copy 2m Pairing Code
            </Button>
          </CardHeader>
          <CardContent className="space-y-4 text-xs">
            {/* Universal MCP URL (All Repos — Register Once) */}
            {(() => {
              const enabledRepos = state?.repos.filter((r) => r.enabled) ?? [];
              const activeRepo =
                enabledRepos.find((r) => r.id === state?.config.activeRepoId) ?? enabledRepos[0] ?? null;
              const base = activeUrl.replace(/\/+$/, "");
              const universalRw = `${base}/mcp`;
              const universalRo = `${base}/mcp/ro`;
              const changeActiveRepo = async (nextId: string) => {
                try {
                  await api("/api/admin/config", {
                    method: "POST",
                    body: JSON.stringify({ activeRepoId: nextId }),
                  });
                  toast.success(`Active repo set to ${nextId || "auto"}`);
                  onRefresh();
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : "Failed to switch active repo");
                }
              };
              return (
                <div className="rounded-md border border-primary/30 bg-primary/5 p-3 space-y-2.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="font-medium text-foreground">
                      Universal MCP URL <span className="text-muted-foreground font-normal">(All Repos — Register Once)</span>
                    </div>
                    {enabledRepos.length > 0 ? (
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs text-muted-foreground">Active Repo:</span>
                        <Select
                          value={activeRepo?.id ?? ""}
                          onValueChange={(v) => void changeActiveRepo(v)}
                          className="h-7 text-xs w-40"
                          ariaLabel="Active repository"
                          options={enabledRepos.map((r) => ({ value: r.id, label: r.name }))}
                        />
                      </div>
                    ) : null}
                  </div>
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <code className="font-mono text-xs truncate">{universalRw}</code>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <Button size="sm" onClick={() => copyText(universalRw, "Copied Universal RW URL")}>
                        <Copy className="h-3 w-3" /> Copy RW URL
                      </Button>
                      <Button size="sm" variant="outline" onClick={() => copyText(universalRo, "Copied Universal RO URL")}>
                        <Copy className="h-3 w-3" /> Copy RO URL
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })()}

            <div className="space-y-2">
              <div className="text-xs font-medium text-muted-foreground">Per-repo pinned URLs (optional)</div>
              {(state?.repos.filter((r) => r.enabled) ?? []).length === 0 ? (
                <div className="text-muted-foreground">No enabled repositories yet.</div>
              ) : (
                state?.repos
                  .filter((r) => r.enabled)
                  .map((repo) => {
                    const base = activeUrl.replace(/\/+$/, "");
                    const rwUrl = `${base}/mcp/${repo.id}`;
                    const roUrl = `${base}/mcp/${repo.id}/ro`;
                    return (
                      <div
                        key={repo.id}
                        className="flex items-center justify-between gap-3 rounded-md border border-border bg-background px-3 py-2 flex-wrap"
                      >
                        <div className="min-w-0">
                          <div className="font-medium">{repo.name}</div>
                          <div className="font-mono text-xs text-muted-foreground truncate">{rwUrl}</div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <Button size="sm" variant="outline" onClick={() => copyText(rwUrl, `Copied ${repo.name} RW URL`)}>
                            <Copy className="h-3 w-3" /> Copy RW URL
                          </Button>
                          <Button size="sm" variant="outline" onClick={() => copyText(roUrl, `Copied ${repo.name} RO URL`)}>
                            <Copy className="h-3 w-3" /> Copy RO URL
                          </Button>
                        </div>
                      </div>
                    );
                  })
              )}
            </div>
          </CardContent>
        </Card>
      ) : null}

      {/* Generic Custom HTTPS URL Card */}
      <Card>
        <CardHeader>
          <CardTitle>Custom HTTPS URL (Generic)</CardTitle>
          <CardDescription>
            Works with Cloudflare Tunnel, ngrok, Caddy, nginx, or any reverse proxy pointing to <code>{localTarget}</code>.
            Cloud MCP clients (Gemini, Claude, ChatGPT) require <code>https://</code>.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <form onSubmit={(e) => void saveCustomUrl(e)} className="flex gap-2 flex-wrap sm:flex-nowrap">
            <Input
              value={customUrl}
              onChange={(e) => setCustomUrl(e.target.value)}
              placeholder="https://your-tunnel.example.com"
              className="font-mono text-xs"
            />
            <Button type="submit" size="sm" disabled={savingUrl}>
              Save URL
            </Button>
            {activeUrl ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={savingUrl}
                onClick={() => void clearCustomUrl()}
              >
                <Trash2 className="h-3.5 w-3.5" />
                Clear
              </Button>
            ) : null}
          </form>
        </CardContent>
      </Card>
    </PageContainer>
  );
}
