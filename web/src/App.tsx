import { useCallback, useEffect, useState } from "react";
import { Route, Switch } from "wouter";
import { Toaster, toast } from "sonner";
import { api, type AdminState, type TunnelHealth } from "@/lib/api";
import { ThemeProvider, useTheme } from "@/lib/theme";
import { AppShell } from "@/components/app-shell";
import { OverviewPage } from "@/pages/OverviewPage";
import { ReposPage } from "@/pages/ReposPage";
import { RepoWorkspacePage } from "@/pages/RepoWorkspacePage";
import { ToolsPage } from "@/pages/ToolsPage";
import { ActivityPage } from "@/pages/ActivityPage";
import { TunnelPage } from "@/pages/TunnelPage";
import { ClientsAuthPage } from "@/pages/ClientsAuthPage";
import { SettingsPage } from "@/pages/SettingsPage";

function AdminApp() {
  const { theme } = useTheme();
  const [state, setState] = useState<AdminState | null>(null);
  const [tunnel, setTunnel] = useState<TunnelHealth | null>(null);
  const [restartRequired, setRestartRequired] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const [s, t] = await Promise.all([
        api<AdminState>("/api/admin/state"),
        api<{ tunnel: TunnelHealth }>("/api/admin/tunnel/status"),
      ]);
      setState(s);
      setTunnel(t.tunnel);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load GMcp state");
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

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
            {() => <ClientsAuthPage state={state} />}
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
