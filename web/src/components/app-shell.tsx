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
import { api, fetchServerInstanceId, waitForServerRestart, type AdminState, type TunnelHealth } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import {
  SIDEBAR_STORAGE_KEY,
  SIDEBAR_WIDTH_CLASS,
  TOPBAR_HEIGHT_CLASS,
} from "@/components/layout/layout-contract";

function readInitialSidebarCollapsed(): boolean {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_STORAGE_KEY);
    if (raw === "true") return true;
    if (raw === "false") return false;
    return false;
  } catch {
    return false;
  }
}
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
  const [collapsed, setCollapsed] = useState<boolean>(readInitialSidebarCollapsed);
  const [stopConfirmOpen, setStopConfirmOpen] = useState(false);
  const [powerBusy, setPowerBusy] = useState<"restart" | "stop" | null>(null);

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(next));
      } catch {
        // Ignore storage errors (private mode / quota / blocked storage)
      }
      return next;
    });
  };
  const restartServer = async () => {
    if (powerBusy) return;
    setPowerBusy("restart");
    try {
      const prevId = await fetchServerInstanceId();
      const res = await api<{ message: string; scheduled?: boolean }>("/api/admin/server/restart", { method: "POST" });
      toast.success(res.message);
      if (res.scheduled !== false) {
        const back = await waitForServerRestart(prevId);
        if (back) {
          toast.success("GMcp is back online — reloading...");
          window.location.reload();
        } else {
          toast.error("Restart timed out — refresh this page once GMcp starts.");
        }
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
    <TooltipProvider delayDuration={250}>
      <div className="flex h-full w-full overflow-hidden bg-background text-foreground">
        {/* Sidebar */}
        <aside
          className={cn(
            "flex flex-col h-full min-h-0 shrink-0 bg-sidebar shadow-elev-sm transition-all motion-reduce:transition-none duration-150",
            collapsed ? SIDEBAR_WIDTH_CLASS.collapsed : SIDEBAR_WIDTH_CLASS.expanded,
          )}
        >
          <div className={cn("flex shrink-0 items-center justify-between px-4", TOPBAR_HEIGHT_CLASS)}>
            {!collapsed ? (
            <div className="flex items-center gap-2 min-w-0 font-semibold text-sm tracking-tight">
              <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
                <Terminal className="h-3.5 w-3.5" />
              </div>
              <span className="truncate">GMcp</span>
              {state?.version ? (
                <span className="shrink-0 text-xs font-mono text-muted-foreground">v{state.version}</span>
              ) : null}
            </div>
          ) : (
            <div className="mx-auto flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
              <Terminal className="h-3.5 w-3.5" />
            </div>
          )}
        </div>

        <nav className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-y-contain p-2 space-y-0.5">
          {NAV_ITEMS.map((item) => {
            const active = item.exact
              ? location === "/admin" || location === "/admin/" || location === "/"
              : location.startsWith(item.href);
            const Icon = item.icon;
            const linkEl = (
              <Link
                href={item.href}
                aria-current={active ? "page" : undefined}
                aria-label={collapsed ? item.label : undefined}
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
            if (collapsed) {
              return (
                <Tooltip key={item.href}>
                  <TooltipTrigger asChild>{linkEl}</TooltipTrigger>
                  <TooltipContent side="right">{item.label}</TooltipContent>
                </Tooltip>
              );
            }
            return <div key={item.href}>{linkEl}</div>;
          })}

          {enabledRepos.length > 0 ? (
            <div className={cn(collapsed ? "mt-2 border-t border-border/60 pt-2" : "pt-4")}>
              {!collapsed ? (
                <div className="px-2.5 pb-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Workspaces
                </div>
              ) : null}
              <div className="space-y-0.5">
                {enabledRepos.map((r) => {
                  const href = `/admin/repos/${encodeURIComponent(r.id)}`;
                  const active = location === href;
                  const initial = (r.name.trim().match(/[A-Za-z0-9]/)?.[0] ?? r.id.trim()[0] ?? "R").toUpperCase();
                  const statusDotClass = !r.available
                    ? "bg-destructive"
                    : r.pausedWrites
                      ? "bg-warning"
                      : "bg-success";
                  const repoLink = (
                    <Link
                      href={href}
                      aria-current={active ? "page" : undefined}
                      aria-label={collapsed ? r.name : undefined}
                      className={cn(
                        "flex items-center gap-2.5 rounded-md px-3 py-1.5 text-sm transition-colors",
                        active
                          ? "bg-accent text-foreground font-medium"
                          : "text-muted-foreground hover:bg-accent/70 hover:text-foreground",
                        collapsed && "justify-center px-0 py-1.5",
                      )}
                    >
                      {collapsed ? (
                        <span
                          className={cn(
                            "relative flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-xs font-semibold uppercase",
                            active ? "bg-primary/15 text-primary" : "bg-muted/70 text-foreground",
                          )}
                        >
                          {initial}
                          <span
                            aria-hidden="true"
                            className={cn(
                              "absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ring-2 ring-sidebar",
                              statusDotClass,
                            )}
                          />
                        </span>
                      ) : (
                        <>
                          <span className={cn("h-1.5 w-1.5 rounded-full shrink-0", statusDotClass)} />
                          <span className="truncate">{r.name}</span>
                        </>
                      )}
                    </Link>
                  );
                  if (collapsed) {
                    return (
                      <Tooltip key={r.id}>
                        <TooltipTrigger asChild>{repoLink}</TooltipTrigger>
                        <TooltipContent side="right">{r.name}</TooltipContent>
                      </Tooltip>
                    );
                  }
                  return <div key={r.id}>{repoLink}</div>;
                })}
              </div>
            </div>
          ) : null}
        </nav>

        <div className="shrink-0 p-2">
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-expanded={!collapsed}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            className="flex w-full items-center justify-center gap-2 rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            {collapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
            {!collapsed ? <span>Collapse</span> : null}
          </button>
        </div>
      </aside>

      {/* Main area */}
      <div className="flex flex-1 flex-col min-w-0 min-h-0 h-full overflow-hidden">
        {/* Top bar */}
        <header className={cn("flex shrink-0 min-w-0 items-center justify-between gap-4 bg-background/85 px-6 backdrop-blur-md", TOPBAR_HEIGHT_CLASS)}>
          <div className="flex items-center gap-4 text-xs min-w-0 flex-1 overflow-hidden tabular-nums">
            <div className="flex items-center gap-1.5 shrink-0">
              <span className={cn("h-2 w-2 rounded-full shrink-0", state ? "bg-success" : "bg-warning")} />
              <span className="text-muted-foreground">Server</span>
              <span className="font-mono font-medium">
                {state ? `${state.config.bindHost}:${state.config.port}` : "..."}
              </span>
            </div>
            <div className="hidden sm:flex items-center gap-1.5 shrink-0">
              <span
                className={cn(
                  "h-2 w-2 rounded-full shrink-0",
                  !tunnel?.configured ? "bg-muted-foreground/50" : tunnel.ok ? "bg-success" : "bg-destructive",
                )}
              />
              <span className="text-muted-foreground">Tunnel</span>
              <span className="font-medium">
                {!tunnel?.configured ? "Local only" : tunnel.ok ? "Online" : "Offline"}
              </span>
            </div>
            <div className="hidden md:flex items-center gap-1.5 shrink-0">
              <span className={cn("h-2 w-2 rounded-full shrink-0", degradedCount > 0 ? "bg-warning" : "bg-success")} />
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
                  className="hidden lg:inline-flex items-center gap-1 min-w-0 max-w-60 rounded-full bg-muted/80 px-2.5 py-0.5 text-xs text-foreground hover:bg-muted"
                  title={`Active repo for universal /mcp endpoint: ${activeRepo.name}`}
                >
                  <span className="shrink-0 text-muted-foreground">/mcp:</span>
                  <span className="min-w-0 truncate font-mono font-medium">{activeRepo.name}</span>
                </Link>
              ) : null;
            })()}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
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
          <div className="flex shrink-0 min-w-0 flex-wrap items-center justify-between gap-3 border-b border-warning/30 bg-warning/10 px-4 py-1.5 text-xs text-warning">
            <span className="min-w-0 break-words">
              One or more restart-required settings changed (listener address in <code>data/config.json</code> or restart-only limits). Restart <code>gmcp.exe</code> for all changes to take effect.
            </span>
            <Button
              variant="outline"
              size="sm"
              className="h-6 shrink-0 gap-1 border-warning/40 px-2 text-xs text-warning hover:bg-warning/20"
              disabled={powerBusy !== null}
              onClick={() => void restartServer()}
            >
              <RotateCw className={cn("h-3 w-3", powerBusy === "restart" && "animate-spin")} />
              Restart now
            </Button>
          </div>
        ) : null}

        <main className="relative flex-1 min-h-0 min-w-0 overflow-y-auto overscroll-y-contain scrollbar-gutter-stable">{children}</main>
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
    </TooltipProvider>
  );
}
