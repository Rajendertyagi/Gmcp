import { Link, useLocation } from "wouter";
import {
  LayoutDashboard,
  FolderGit2,
  Wrench,
  Activity,
  Globe,
  KeyRound,
  Palette,
  Settings,
  Sun,
  Moon,
  Monitor,
  RefreshCw,
  PanelLeftClose,
  PanelLeftOpen,
  Terminal,
  RotateCw,
  Power,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { useTheme } from "@/lib/theme";
import { api, type AdminState, type TunnelHealth } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";

const NAV_ITEMS = [
  { href: "/admin", label: "Overview", icon: LayoutDashboard, exact: true },
  { href: "/admin/repos", label: "Repos", icon: FolderGit2 },
  { href: "/admin/tools", label: "Tools", icon: Wrench },
  { href: "/admin/activity", label: "Activity", icon: Activity },
  { href: "/admin/tunnel", label: "Tunnel", icon: Globe },
  { href: "/admin/auth", label: "Clients & Auth", icon: KeyRound },
  { href: "/admin/theme", label: "Theme", icon: Palette },
  { href: "/admin/settings", label: "Settings", icon: Settings },
];

export function AppShell({
  state,
  tunnel,
  restartRequired,
  onRefresh,
  children,
}: {
  state: AdminState | null;
  tunnel: TunnelHealth | null;
  restartRequired: boolean;
  onRefresh: () => void;
  children: ReactNode;
}) {
  const [location] = useLocation();
  const { preference, toggle } = useTheme();
  const [collapsed, setCollapsed] = useState(false);
  const [stopConfirmOpen, setStopConfirmOpen] = useState(false);
  const [powerBusy, setPowerBusy] = useState<"restart" | "stop" | null>(null);

  const waitForRestart = async (previousInstanceId: string | null) => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 600));
      try {
        const res = await fetch("/health", { cache: "no-store" });
        if (!res.ok) continue;
        const data = (await res.json()) as { ok?: boolean; instanceId?: string };
        if (data.ok && (!previousInstanceId || data.instanceId !== previousInstanceId)) {
          toast.success("GMcp is back online");
          onRefresh();
          return;
        }
      } catch {
        // server restarting
      }
    }
    toast.error("Restart timed out — refresh this page once GMcp starts.");
  };

  const restartServer = async () => {
    if (powerBusy) return;
    setPowerBusy("restart");
    try {
      let prevId: string | null = null;
      try {
        const h = await fetch("/health", { cache: "no-store" });
        if (h.ok) {
          const data = (await h.json()) as { instanceId?: string };
          prevId = data.instanceId ?? null;
        }
      } catch {
        // ignore
      }
      const res = await api<{ message: string; scheduled?: boolean }>("/api/admin/server/restart", { method: "POST" });
      toast.success(res.message);
      if (res.scheduled !== false) {
        await waitForRestart(prevId);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Restart failed");
    } finally {
      setPowerBusy(null);
    }
  };

  const stopServer = async () => {
    if (powerBusy) return;
    setPowerBusy("stop");
    try {
      const res = await api<{ message: string }>("/api/admin/server/stop", { method: "POST" });
      toast.success(res.message);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Stop failed");
    } finally {
      setPowerBusy(null);
    }
  };

  const enabledRepos = state?.repos.filter((r) => r.enabled) ?? [];
  const degradedCount = enabledRepos.filter((r) => !r.available).length;

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-background text-foreground">
      {/* Sidebar */}
      <aside
        className={cn(
          "flex flex-col bg-sidebar shadow-elev-sm transition-all motion-reduce:transition-none duration-150 shrink-0",
          collapsed ? "w-14" : "w-60",
        )}
      >
        <div className="flex h-14 items-center justify-between px-4">
          {!collapsed ? (
            <div className="flex items-center gap-2 font-semibold text-sm tracking-tight">
              <div className="flex h-6 w-6 items-center justify-center rounded-md bg-primary text-primary-foreground">
                <Terminal className="h-3.5 w-3.5" />
              </div>
              <span>GMcp</span>
              {state?.version ? (
                <span className="text-xs font-mono text-muted-foreground">v{state.version}</span>
              ) : null}
            </div>
          ) : (
            <div className="mx-auto flex h-6 w-6 items-center justify-center rounded-md bg-primary text-primary-foreground">
              <Terminal className="h-3.5 w-3.5" />
            </div>
          )}
        </div>

        <nav className="flex-1 overflow-y-auto p-2 space-y-0.5">
          {NAV_ITEMS.map((item) => {
            const active = item.exact
              ? location === "/admin" || location === "/admin/" || location === "/"
              : location.startsWith(item.href);
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={cn(
                  "flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors",
                  active
                    ? "bg-primary/10 text-primary"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
                  collapsed && "justify-center px-0",
                )}
              >
                <Icon className="h-4 w-4 shrink-0" />
                {!collapsed ? <span className="truncate">{item.label}</span> : null}
              </Link>
            );
          })}

          {!collapsed && enabledRepos.length > 0 ? (
            <div className="pt-4">
              <div className="px-2.5 pb-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Workspaces
              </div>
              <div className="space-y-0.5">
                {enabledRepos.map((r) => {
                  const href = `/admin/repos/${encodeURIComponent(r.id)}`;
                  const active = location === href;
                  return (
                    <Link
                      key={r.id}
                      href={href}
                      className={cn(
                        "flex items-center gap-2.5 rounded-md px-3 py-1.5 text-sm transition-colors",
                        active
                          ? "bg-accent text-foreground font-medium"
                          : "text-muted-foreground hover:bg-accent/70 hover:text-foreground",
                      )}
                    >
                      <span
                        className={cn(
                          "h-1.5 w-1.5 rounded-full shrink-0",
                          !r.available ? "bg-destructive" : r.pausedWrites ? "bg-warning" : "bg-success",
                        )}
                      />
                      <span className="truncate">{r.name}</span>
                    </Link>
                  );
                })}
              </div>
            </div>
          ) : null}
        </nav>

        <div className="p-2">
          <button
            onClick={() => setCollapsed((c) => !c)}
            className="flex w-full items-center justify-center gap-2 rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            {collapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
            {!collapsed ? <span>Collapse</span> : null}
          </button>
        </div>
      </aside>

      {/* Main area */}
      <div className="flex flex-1 flex-col min-w-0 overflow-hidden">
        {/* Top bar */}
        <header className="flex h-14 shrink-0 items-center justify-between gap-4 bg-background/85 px-6 backdrop-blur-md">
          <div className="flex items-center gap-4 text-xs min-w-0 tabular-nums">
            <div className="flex items-center gap-1.5">
              <span className={cn("h-2 w-2 rounded-full", state ? "bg-success" : "bg-warning")} />
              <span className="text-muted-foreground">Server</span>
              <span className="font-mono font-medium">
                {state ? `${state.config.bindHost}:${state.config.port}` : "..."}
              </span>
            </div>
            <div className="hidden sm:flex items-center gap-1.5">
              <span
                className={cn(
                  "h-2 w-2 rounded-full",
                  !tunnel?.configured ? "bg-muted-foreground/50" : tunnel.ok ? "bg-success" : "bg-destructive",
                )}
              />
              <span className="text-muted-foreground">Tunnel</span>
              <span className="font-medium">
                {!tunnel?.configured ? "Local only" : tunnel.ok ? "Online" : "Offline"}
              </span>
            </div>
            <div className="hidden md:flex items-center gap-1.5">
              <span className={cn("h-2 w-2 rounded-full", degradedCount > 0 ? "bg-warning" : "bg-success")} />
              <span className="text-muted-foreground">Repos</span>
              <span className="font-medium">
                {enabledRepos.length} active{degradedCount > 0 ? ` (${degradedCount} degraded)` : ""}
              </span>
            </div>
            {(() => {
              const activeRepo =
                enabledRepos.find((r) => r.id === state?.config.activeRepoId) ?? enabledRepos[0] ?? null;
              return activeRepo ? (
                <Link
                  href="/admin/tunnel"
                  className="hidden lg:inline-flex items-center gap-1 rounded-full bg-muted/80 px-2.5 py-0.5 text-xs text-foreground hover:bg-muted"
                  title="Active repo for universal /mcp endpoint"
                >
                  <span className="text-muted-foreground">/mcp:</span>
                  <span className="font-mono font-medium">{activeRepo.name}</span>
                </Link>
              ) : null;
            })()}
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-xs"
              disabled={powerBusy !== null}
              onClick={() => void restartServer()}
              title="Restart GMcp server"
            >
              <RotateCw className={cn("h-3.5 w-3.5", powerBusy === "restart" && "animate-spin")} />
              <span className="hidden sm:inline">{powerBusy === "restart" ? "Restarting..." : "Restart"}</span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={powerBusy !== null}
              onClick={() => setStopConfirmOpen(true)}
              title="Stop GMcp server"
            >
              <Power className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{powerBusy === "stop" ? "Stopping..." : "Stop"}</span>
            </Button>
            <span className="mx-0.5 h-4 w-px bg-border" />
            <Button variant="ghost" size="icon" onClick={onRefresh} title="Refresh state">
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={toggle}
              title={`Theme: ${preference} (click to switch)`}
              aria-label={`Theme: ${preference}. Click to switch.`}
            >
              {preference === "light" ? (
                <Sun className="h-4 w-4" />
              ) : preference === "dark" ? (
                <Moon className="h-4 w-4" />
              ) : (
                <Monitor className="h-4 w-4" />
              )}
            </Button>
          </div>
        </header>

        {restartRequired ? (
          <div className="flex items-center justify-between gap-3 border-b border-warning/30 bg-warning/10 px-4 py-1.5 text-xs text-warning">
            <span>
              Port or bind host changed in <code>data/config.json</code>. Restart <code>gmcp.exe</code> for the new listener address to take effect.
            </span>
            <Button
              variant="outline"
              size="sm"
              className="h-6 gap-1 border-warning/40 px-2 text-xs text-warning hover:bg-warning/20"
              disabled={powerBusy !== null}
              onClick={() => void restartServer()}
            >
              <RotateCw className={cn("h-3 w-3", powerBusy === "restart" && "animate-spin")} />
              Restart now
            </Button>
          </div>
        ) : null}

        <main className="flex-1 overflow-auto min-h-0">{children}</main>
      </div>

      <ConfirmDialog
        open={stopConfirmOpen}
        title="Stop GMcp server?"
        description="This shuts down gmcp.exe cleanly. Connected MCP clients will disconnect until you start it again."
        confirmLabel="Stop GMcp"
        destructive
        onClose={() => setStopConfirmOpen(false)}
        onConfirm={stopServer}
      />
    </div>
  );
}
