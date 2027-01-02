import { useCallback, useEffect, useState } from "react";
import { Route, Switch } from "wouter";
import { Toaster, toast } from "sonner";
import { api, setSseStallTimeoutMs, type AdminState, type TunnelHealth } from "@/lib/api";
import { ThemeProvider, useTheme } from "@/lib/theme";
import { applyCustomTheme, loadCachedCustomTheme, saveCachedCustomTheme } from "@/lib/theme-override";
import { AppShell } from "@/components/app-shell";
import { OverviewPage } from "@/pages/OverviewPage";
import { ReposPage } from "@/pages/ReposPage";
import { RepoWorkspacePage } from "@/pages/RepoWorkspacePage";
import { ToolsPage } from "@/pages/ToolsPage";
import { ActivityPage } from "@/pages/ActivityPage";
import { TunnelPage } from "@/pages/TunnelPage";
import { ClientsAuthPage } from "@/pages/ClientsAuthPage";
import { SettingsPage } from "@/pages/SettingsPage";
import { ThemePage } from "@/pages/ThemePage";

function AdminApp() {
  const { theme } = useTheme();
  const [state, setState] = useState<AdminState | null>(null);
  const [tunnel, setTunnel] = useState<TunnelHealth | null>(null);
  const [restartRequired, setRestartRequired] = useState(false);

  const refreshState = useCallback(async () => {
    try {
      const s = await api<AdminState>("/api/admin/state");
      setState(s);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load GMcp state");
    }
  }, []);

  const refreshTunnel = useCallback(async () => {
    try {
      const t = await api<{ tunnel: TunnelHealth }>("/api/admin/tunnel/status");
      setTunnel(t.tunnel);
    } catch {
      // keep previous tunnel status on transient poll failure
    }
  }, []);

  const refresh = useCallback(async () => {
    void refreshState();
    void refreshTunnel();
  }, [refreshState, refreshTunnel]);

  useEffect(() => {
    const cached = loadCachedCustomTheme();
    if (cached) applyCustomTheme(cached);
    void api<{ ok: boolean; light: Record<string, string>; dark: Record<string, string>; updatedAt: string | null }>("/api/admin/theme")
      .then((res) => {
        const next = { light: res.light ?? {}, dark: res.dark ?? {}, updatedAt: res.updatedAt ?? null };
        applyCustomTheme(next);
        saveCachedCustomTheme(next);
      })
      .catch(() => {
        // ignore if unavailable
      });
  }, []);

  useEffect(() => {
    void refreshState();
    void refreshTunnel();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") {
        void refreshTunnel();
      }
    }, 30_000);
    return () => clearInterval(timer);
  }, [refreshState, refreshTunnel]);

  useEffect(() => {
    const ms = state?.config.limits.sseStallTimeoutMs;
    if (typeof ms === "number") {
      setSseStallTimeoutMs(ms);
    }
  }, [state?.config.limits.sseStallTimeoutMs]);

  return (
    <>
      <AppShell state={state} tunnel={tunnel} restartRequired={restartRequired} onRefresh={() => void refresh()}>
        <Switch>
          <Route path="/admin/repos/:repoId">
            {(params) => (
              <RepoWorkspacePage repoId={decodeURIComponent(params.repoId)} state={state} onRefresh={() => void refresh()} />
            )}
          </Route>
          <Route path="/admin/repos">
            {() => <ReposPage state={state} onRefresh={() => void refresh()} />}
          </Route>
          <Route path="/admin/tools">
            {() => <ToolsPage state={state} />}
          </Route>
          <Route path="/admin/activity">
            {() => <ActivityPage state={state} />}
          </Route>
          <Route path="/admin/tunnel">
            {() => <TunnelPage state={state} tunnel={tunnel} onRefresh={() => void refresh()} />}
          </Route>
          <Route path="/admin/auth">
            {() => <ClientsAuthPage state={state} tunnel={tunnel} />}
          </Route>
          <Route path="/admin/theme">
            {() => <ThemePage />}
          </Route>
          <Route path="/admin/settings">
            {() => (
              <SettingsPage
                state={state}
                onSaved={(restart) => {
                  if (restart) setRestartRequired(true);
                  void refresh();
                }}
              />
            )}
          </Route>
          <Route>
            {() => <OverviewPage state={state} tunnel={tunnel} />}
          </Route>
        </Switch>
      </AppShell>
      <Toaster theme={theme} position="bottom-right" richColors />
    </>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <AdminApp />
    </ThemeProvider>
  );
}
