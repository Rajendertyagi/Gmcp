import { useEffect, useMemo, useState } from "react";
import {
  Download,
  Stethoscope,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Save,
  RotateCw,
  Power,
  RotateCcw,
  FolderOpen,
  Database,
  HardDrive,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  ChevronDown,
  ChevronRight,
} from "lucide-react";
import { toast } from "sonner";
import {
  api,
  fetchServerInstanceId,
  getAdminToken,
  waitForServerRestart,
  type AdminState,
  type AppLimits,
  type DoctorCheck,
  type LimitGroup,
  type LimitSpec,
  type LimitWarningInfo,
  type PrunedCounts,
  type StorageStatusResponse,
} from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { PageContainer, PageHeader, SettingsRow, SettingsSection } from "@/components/layout/page-layout";
import { Switch } from "@/components/ui/switch";
import { ConfirmDialog } from "@/components/ui/dialog";
import { GitPolicyEditor } from "@/components/git/GitPolicyEditor";
import { MemorySettingsCard } from "@/features/memory/MemorySettingsCard";
import { GlobalMemoryDialog } from "@/features/memory/GlobalMemoryDialog";

interface AutostartStatus {
  supported: boolean;
  enabled: boolean;
  taskName: string;
  targetPath: string;
  detail?: string;
}

const GROUP_META: Array<{ id: LimitGroup; title: string; description: string }> = [
  {
    id: "Activity & History",
    title: "Activity & History",
    description:
      "Controls how long tool calls, command outputs, and diffs are kept and how much memory/disk they may use.",
  },
  {
    id: "MCP & Requests",
    title: "MCP & Requests",
    description: "Controls session idle timeouts, request/command timeouts, and payload ceilings.",
  },
  {
    id: "Files & Logs",
    title: "Files & Logs",
    description: "Controls file read/write ceilings, command output size, and audit log rotation size.",
  },
];

const PRUNING_LIMIT_KEYS: Array<keyof AppLimits> = [
  "eventRetentionDays",
  "eventMaxItemsPerRepo",
  "eventTotalByteBudgetMb",
];

function formatNumber(n: number): string {
  return n.toLocaleString();
}

export function SettingsPage({
  state,
  onSaved,
}: {
  state: AdminState | null;
  onSaved: (restartRequired: boolean) => void;
}) {
  const [publicBaseUrl, setPublicBaseUrl] = useState("");
  const [bindHost, setBindHost] = useState("127.0.0.1");
  const [port, setPort] = useState(8788);
  const [autoStartTailscaleFunnel, setAutoStartTailscaleFunnel] = useState(false);
  const [defaultProfile, setDefaultProfile] = useState<"readonly" | "standard" | "power">("standard");
  const [transportMode, setTransportMode] = useState<"stateless" | "stateful">("stateless");
  const [localAuthMode, setLocalAuthMode] = useState<"loopback_open" | "require_token">("loopback_open");
  const [allowEditsWithoutBackup, setAllowEditsWithoutBackup] = useState(false);
  const [redirectHosts, setRedirectHosts] = useState("");
  const [corsOrigins, setCorsOrigins] = useState("");
  const [limits, setLimits] = useState<Record<string, string>>({});
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pruneConfirmOpen, setPruneConfirmOpen] = useState(false);

  const [autostart, setAutostart] = useState<AutostartStatus | null>(null);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const [stopConfirmOpen, setStopConfirmOpen] = useState(false);
  const [openingDataDir, setOpeningDataDir] = useState(false);

  const [doctorChecks, setDoctorChecks] = useState<DoctorCheck[] | null>(null);
  const [doctorBusy, setDoctorBusy] = useState(false);

  const [storageStatus, setStorageStatus] = useState<StorageStatusResponse | null>(null);
  const [storageLoading, setStorageLoading] = useState(false);
  const [storageBusy, setStorageBusy] = useState<string | null>(null);
  const [restoreGenId, setRestoreGenId] = useState("");
  const [restoreRevokeTokens, setRestoreRevokeTokens] = useState(true);
  const [restoreConfirmText, setRestoreConfirmText] = useState("");
  const [configRestoreConfirmText, setConfigRestoreConfirmText] = useState("");
  const [factoryResetConfirmText, setFactoryResetConfirmText] = useState("");
  const [sharedMemoryOpen, setSharedMemoryOpen] = useState(false);

  const limitSpecs = useMemo<LimitSpec[]>(() => state?.limitSpecs ?? [], [state?.limitSpecs]);

  const commonLimitSpecs = useMemo(() => {
    const order: Array<keyof AppLimits> = [
      "statefulSessionIdleMinutes",
      "requestTimeoutMs",
      "cmdTimeoutMs",
      "maxFileReadBytes",
      "maxFileWriteBytes",
      "eventRetentionDays",
    ];
    const common = limitSpecs.filter((s) => s.tier === "common");
    return [...common].sort((a, b) => {
      const ai = order.indexOf(a.key);
      const bi = order.indexOf(b.key);
      return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
    });
  }, [limitSpecs]);

  const advancedSpecsByGroup = useMemo(() => {
    const map = new Map<LimitGroup, LimitSpec[]>();
    for (const g of GROUP_META) map.set(g.id, []);
    for (const spec of limitSpecs) {
      if (spec.tier !== "common") {
        map.get(spec.group)?.push(spec);
      }
    }
    return map;
  }, [limitSpecs]);

  const refreshStorageStatus = async () => {
    setStorageLoading(true);
    try {
      const res = await api<StorageStatusResponse>("/api/admin/storage/status");
      setStorageStatus(res);
    } catch {
      // Storage status endpoint may be unavailable during maintenance
    } finally {
      setStorageLoading(false);
    }
  };

  useEffect(() => {
    void api<{ autostart: AutostartStatus }>("/api/admin/autostart")
      .then((r) => setAutostart(r.autostart))
      .catch(() => {});
    void refreshStorageStatus();
  }, []);

  useEffect(() => {
    const c = state?.config;
    if (!c) return;
    setPublicBaseUrl(c.publicBaseUrl);
    setBindHost(c.bindHost);
    setPort(c.port);
    setAutoStartTailscaleFunnel(Boolean(c.autoStartTailscaleFunnel));
    setDefaultProfile(c.defaultProfile);
    setTransportMode(c.mcpTransportMode);
    setLocalAuthMode(c.localAuthMode ?? "loopback_open");
    setAllowEditsWithoutBackup(Boolean(c.allowEditsWithoutBackup));
    setRedirectHosts(c.allowedRedirectHosts.join(", "));
    setCorsOrigins(c.allowedCorsOrigins.join(", "));
    const nextLimits: Record<string, string> = {};
    for (const [k, v] of Object.entries(c.limits)) {
      nextLimits[k] = String(v);
    }
    setLimits(nextLimits);
  }, [state]);

  const { limitErrors, legacyOutOfRange } = useMemo(() => {
    const errs: Record<string, string> = {};
    const legacy: Record<string, boolean> = {};
    const current = state?.config.limits;
    for (const spec of limitSpecs) {
      const raw = (limits[spec.key] ?? "").trim();
      const unchanged = current !== undefined && raw === String(current[spec.key]);
      if (!raw) {
        errs[spec.key] = "Required";
        continue;
      }
      const n = Number(raw);
      if (!Number.isInteger(n)) {
        errs[spec.key] = "Must be a whole number";
        continue;
      }
      const hardMin = spec.hardMin ?? 1;
      if (n < hardMin) {
        errs[spec.key] = `Minimum allowed is ${formatNumber(hardMin)} ${spec.unit}`;
        continue;
      }
      if (spec.hardMax !== undefined && n > spec.hardMax) {
        errs[spec.key] = `Maximum allowed is ${formatNumber(spec.hardMax)} ${spec.unit}`;
        continue;
      }
      const outOfRange = n < spec.min || n > spec.max;
      if (outOfRange && unchanged) {
        legacy[spec.key] = true;
      }
    }
    return { limitErrors: errs, legacyOutOfRange: legacy };
  }, [limitSpecs, limits, state?.config.limits]);

  const hasLimitValidationErrors = Object.keys(limitErrors).length > 0;

  const advancedLimitErrorCount = useMemo(
    () => limitSpecs.filter((s) => s.tier !== "common" && Boolean(limitErrors[s.key])).length,
    [limitSpecs, limitErrors],
  );

  useEffect(() => {
    if (advancedLimitErrorCount > 0) {
      setAdvancedOpen(true);
    }
  }, [advancedLimitErrorCount]);

  const loweringPruneLimits = useMemo(() => {
    const current = state?.config.limits;
    if (!current) return [];
    const lowered: string[] = [];
    for (const key of PRUNING_LIMIT_KEYS) {
      const spec = limitSpecs.find((s) => s.key === key);
      const raw = (limits[key] ?? "").trim();
      if (raw === String(current[key])) continue;
      const nextVal = Number(raw);
      if (Number.isInteger(nextVal) && nextVal < current[key]) {
        lowered.push(`${spec?.label ?? key}: ${formatNumber(current[key])} → ${formatNumber(nextVal)}`);
      }
    }
    return lowered;
  }, [limitSpecs, limits, state?.config.limits]);

  const toggleAutostart = async (enabled: boolean) => {
    setAutostartBusy(true);
    try {
      const res = await api<{ ok: boolean; autostart: AutostartStatus }>("/api/admin/autostart", {
        method: "POST",
        body: JSON.stringify({ enabled }),
      });
      setAutostart(res.autostart);
      toast.success(enabled ? "Auto-start on Windows login enabled" : "Auto-start disabled");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update auto-start");
    } finally {
      setAutostartBusy(false);
    }
  };

  const openDataFolder = async () => {
    setOpeningDataDir(true);
    try {
      await api<{ ok: boolean; dataDir: string }>("/api/admin/data-dir/open", { method: "POST" });
      toast.success("Opened data folder in Explorer");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to open data folder");
    } finally {
      setOpeningDataDir(false);
    }
  };

  const restartServer = async () => {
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
    }
  };

  const stopServer = async () => {
    try {
      const res = await api<{ message: string }>("/api/admin/server/stop", { method: "POST" });
      toast.success(res.message);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Stop failed");
    }
  };

  const resetAllLimitsToDefaults = () => {
    const next: Record<string, string> = { ...limits };
    for (const spec of limitSpecs) {
      next[spec.key] = String(spec.defaultValue);
    }
    setLimits(next);
    toast.info("Defaults filled in — click Save settings to apply.");
  };

  const commitSave = async () => {
    setSaving(true);
    try {
      const cur = state?.config;
      const currentLimits = cur?.limits;
      const modifiedLimits: Record<string, number> = {};
      for (const [k, raw] of Object.entries(limits)) {
        const trimmed = raw.trim();
        const prev = currentLimits?.[k as keyof AppLimits];
        if (prev !== undefined && trimmed === String(prev)) continue;
        const n = Number(trimmed);
        if (Number.isInteger(n)) modifiedLimits[k] = n;
      }

      const nextRedirectHosts = redirectHosts.split(",").map((s) => s.trim()).filter(Boolean);
      const nextCorsOrigins = corsOrigins.split(",").map((s) => s.trim()).filter(Boolean);
      const patch: Record<string, unknown> = {};

      if (!cur || publicBaseUrl.trim() !== cur.publicBaseUrl) patch.publicBaseUrl = publicBaseUrl.trim();
      if (!cur || bindHost.trim() !== cur.bindHost) patch.bindHost = bindHost.trim();
      if (!cur || Number(port) !== cur.port) patch.port = Number(port);
      if (!cur || autoStartTailscaleFunnel !== Boolean(cur.autoStartTailscaleFunnel)) {
        patch.autoStartTailscaleFunnel = autoStartTailscaleFunnel;
      }
      if (!cur || defaultProfile !== cur.defaultProfile) patch.defaultProfile = defaultProfile;
      if (!cur || transportMode !== cur.mcpTransportMode) patch.mcpTransportMode = transportMode;
      if (!cur || localAuthMode !== (cur.localAuthMode ?? "loopback_open")) patch.localAuthMode = localAuthMode;
      if (!cur || allowEditsWithoutBackup !== Boolean(cur.allowEditsWithoutBackup)) {
        patch.allowEditsWithoutBackup = allowEditsWithoutBackup;
      }
      if (!cur || JSON.stringify(nextRedirectHosts) !== JSON.stringify(cur.allowedRedirectHosts)) {
        patch.allowedRedirectHosts = nextRedirectHosts;
      }
      if (!cur || JSON.stringify(nextCorsOrigins) !== JSON.stringify(cur.allowedCorsOrigins)) {
        patch.allowedCorsOrigins = nextCorsOrigins;
      }
      if (Object.keys(modifiedLimits).length > 0) {
        patch.limits = modifiedLimits;
      }

      if (Object.keys(patch).length === 0) {
        toast.info("No changes to save");
        return;
      }

      const res = await api<{
        restartRequired: boolean;
        warnings?: LimitWarningInfo[];
        pruned?: PrunedCounts;
      }>("/api/admin/config", {
        method: "POST",
        body: JSON.stringify(patch),
      });

      const notes: string[] = [];
      if (res.warnings && res.warnings.length > 0) {
        for (const w of res.warnings) {
          const spec = limitSpecs.find((s) => s.key === w.key);
          const bound = w.bound === "max" ? "above recommended" : "below recommended";
          notes.push(`${spec?.label ?? w.key} saved as ${formatNumber(w.value)} (${bound} ${formatNumber(w.recommended)})`);
        }
      }
      if (res.pruned) {
        const totalPruned = res.pruned.tools + res.pruned.outputs + res.pruned.diffs;
        if (totalPruned > 0) {
          notes.push(
            `Pruned ${res.pruned.tools} tools, ${res.pruned.outputs} outputs, ${res.pruned.diffs} diffs`,
          );
        }
      }

      const baseMsg = res.restartRequired
        ? "Settings saved (restart required for one or more changed settings)"
        : "Runtime settings saved to SQLite & applied live";
      toast.success(notes.length > 0 ? `${baseMsg}. ${notes.join("; ")}.` : baseMsg);
      onSaved(res.restartRequired);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save config");
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!bindHost.trim()) {
      toast.error("Bind Host is required.");
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      toast.error("Port must be a whole number between 1 and 65535.");
      return;
    }
    if (hasLimitValidationErrors) {
      toast.error("Fix highlighted limit values before saving.");
      return;
    }
    if (loweringPruneLimits.length > 0) {
      setPruneConfirmOpen(true);
      return;
    }
    void commitSave();
  };

  const runDoctor = async () => {
    setDoctorBusy(true);
    try {
      const res = await api<{ checks: DoctorCheck[] }>("/api/admin/doctor");
      setDoctorChecks(res.checks);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Doctor check failed");
    } finally {
      setDoctorBusy(false);
    }
  };

  const exportBackup = async () => {
    try {
      const res = await fetch("/api/admin/export", {
        headers: { authorization: `Bearer ${getAdminToken()}` },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "gmcp-backup.json";
      a.click();
      URL.revokeObjectURL(url);
      toast.success("Downloaded gmcp-backup.json (no secrets included)");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Export failed");
    }
  };
  const createStorageBackup = async () => {
    setStorageBusy("backup");
    try {
      const res = await api<{ ok: boolean; backup: { generationId: string } }>("/api/admin/storage/backups/create", {
        method: "POST",
      });
      toast.success(`Backup created: ${res.backup.generationId}`);
      await refreshStorageStatus();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Backup failed");
    } finally {
      setStorageBusy(null);
    }
  };

  const runStorageVacuum = async () => {
    setStorageBusy("vacuum");
    try {
      const res = await api<{ ok: boolean; durationMs: number }>("/api/admin/storage/vacuum", {
        method: "POST",
      });
      toast.success(`SQLite VACUUM completed in ${res.durationMs} ms`);
      await refreshStorageStatus();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "VACUUM failed");
    } finally {
      setStorageBusy(null);
    }
  };

  const runBackupRestore = async () => {
    if (!restoreGenId) {
      toast.error("Select a backup generation first.");
      return;
    }
    if (restoreConfirmText.trim() !== "RESTORE") {
      toast.error("Type RESTORE to confirm.");
      return;
    }
    setStorageBusy("restore");
    try {
      await api("/api/admin/storage/restore", {
        method: "POST",
        body: JSON.stringify({
          kind: "backup",
          generationId: restoreGenId,
          revokeTokens: restoreRevokeTokens,
          confirm: "RESTORE",
        }),
      });
      toast.success(`Restored backup ${restoreGenId}. Reloading...`);
      setRestoreConfirmText("");
      window.location.reload();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Restore failed");
    } finally {
      setStorageBusy(null);
    }
  };

  const runConfigBackupRestore = async () => {
    if (configRestoreConfirmText.trim() !== "RESTORE_CONFIG") {
      toast.error("Type RESTORE_CONFIG to confirm.");
      return;
    }
    setStorageBusy("config_restore");
    try {
      await api("/api/admin/storage/restore", {
        method: "POST",
        body: JSON.stringify({
          kind: "config_backup",
          confirm: "RESTORE_CONFIG",
        }),
      });
      toast.success("Bootstrap config.json restored from backup (restart recommended if port/bindHost changed).");
      setConfigRestoreConfirmText("");
      await refreshStorageStatus();
      onSaved(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Config restore failed");
    } finally {
      setStorageBusy(null);
    }
  };

  const runFactoryReset = async () => {
    if (factoryResetConfirmText.trim() !== "FACTORY_RESET") {
      toast.error("Type FACTORY_RESET to confirm.");
      return;
    }
    setStorageBusy("reset");
    try {
      await api("/api/admin/storage/reset", {
        method: "POST",
        body: JSON.stringify({ confirm: "FACTORY_RESET" }),
      });
      toast.success("Factory reset completed. Reloading...");
      setFactoryResetConfirmText("");
      window.location.reload();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Factory reset failed");
    } finally {
      setStorageBusy(null);
    }
  };

  const formatBytes = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  };

  const effectiveRetention = Number(limits.eventRetentionDays) || state?.config.limits.eventRetentionDays || 7;
  const effectivePerRepo = Number(limits.eventMaxItemsPerRepo) || state?.config.limits.eventMaxItemsPerRepo || 500;
  const effectiveBudgetMb = Number(limits.eventTotalByteBudgetMb) || state?.config.limits.eventTotalByteBudgetMb || 16;

  return (
    <PageContainer variant="form">
      <PageHeader
        title="Settings"
        description={
          <span className="inline-flex items-center gap-2 flex-wrap">
            <span>
              Data folder: <code className="font-mono break-all">{state?.dataDir ?? "-"}</code>
            </span>
            {state?.dataDir ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 px-2 text-xs"
                disabled={openingDataDir}
                onClick={() => void openDataFolder()}
                title="Opens this folder in Windows Explorer on the local computer"
              >
                <FolderOpen className="h-3 w-3" />
                {openingDataDir ? "Opening..." : "Open folder"}
              </Button>
            ) : null}
          </span>
        }
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => void exportBackup()}>
              <Download className="h-3.5 w-3.5" />
              Export backup
            </Button>
            <Button variant="outline" size="sm" disabled={doctorBusy} onClick={() => void runDoctor()}>
              <Stethoscope className="h-3.5 w-3.5" />
              {doctorBusy ? "Running..." : "Run Doctor"}
            </Button>
          </>
        }
      />

      {doctorChecks ? (
        <Card>
          <CardHeader>
            <CardTitle>Doctor diagnostics</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-xs">
            {doctorChecks.map((c) => (
              <div key={c.name} className="flex items-center gap-2.5 rounded-md border border-border bg-background px-3 py-2 min-w-0">
                {c.status === "ok" ? (
                  <CheckCircle2 className="h-4 w-4 text-success shrink-0" />
                ) : c.status === "warn" ? (
                  <AlertTriangle className="h-4 w-4 text-warning shrink-0" />
                ) : (
                  <XCircle className="h-4 w-4 text-destructive shrink-0" />
                )}
                <span className="font-medium w-40 shrink-0">{c.name}</span>
                <span className="text-muted-foreground truncate min-w-0">{c.detail}</span>
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}

      <form onSubmit={handleSubmit} noValidate className="space-y-5">
        <SettingsSection
          title="Common Settings"
          description="Core server, tunnel, timeout, file size, and retention controls. Badges show whether each setting applies live, on next startup, or after restarting gmcp.exe."
        >
          <div className="space-y-4">
            <SettingsRow
              htmlFor="settings-server-port"
              title={
                <span className="inline-flex items-center gap-2 flex-wrap">
                  <span>Server port</span>
                  <Badge variant="warning">Restart required</Badge>
                </span>
              }
              description="Local HTTP listener port (1–65535)."
            >
              <Input
                id="settings-server-port"
                type="number"
                min={1}
                max={65535}
                value={port}
                onChange={(e) => setPort(Number(e.target.value))}
                required
              />
            </SettingsRow>

            <SettingsRow
              htmlFor="settings-bind-host"
              title={
                <span className="inline-flex items-center gap-2 flex-wrap">
                  <span>Bind host</span>
                  <Badge variant="warning">Restart required</Badge>
                </span>
              }
              description="Loopback interface address for GMcp."
            >
              <Input
                id="settings-bind-host"
                value={bindHost}
                onChange={(e) => setBindHost(e.target.value)}
                required
                className="font-mono text-xs"
              />
            </SettingsRow>

            <SettingsRow
              htmlFor="settings-public-url"
              title={
                <span className="inline-flex items-center gap-2 flex-wrap">
                  <span>Public HTTPS URL</span>
                  <Badge variant="success">Applies live</Badge>
                </span>
              }
              description="External HTTPS base URL for cloud MCP clients."
            >
              <Input
                id="settings-public-url"
                value={publicBaseUrl}
                onChange={(e) => setPublicBaseUrl(e.target.value)}
                placeholder="https://your-host.ts.net"
                className="font-mono text-xs"
              />
            </SettingsRow>
          </div>

          <div className="space-y-4 pt-3 border-t border-border">
            <SettingsRow
              title={
                <span className="inline-flex items-center gap-2 flex-wrap">
                  <span>Tailscale auto-start</span>
                  <Badge variant="outline">On next startup</Badge>
                </span>
              }
              description="Automatically start managed Tailscale Funnel when GMcp boots."
            >
              <Switch
                checked={autoStartTailscaleFunnel}
                onChange={setAutoStartTailscaleFunnel}
                label={autoStartTailscaleFunnel ? "Enabled" : "Off"}
                ariaLabel="Tailscale auto-start"
              />
            </SettingsRow>

            <SettingsRow
              title={
                <span className="inline-flex items-center gap-2 flex-wrap">
                  <span>Allow edits without backup</span>
                  <Badge variant="success">Applies live</Badge>
                </span>
              }
              description="Off by default. Allow edits/overwrites to proceed even if a backup snapshot cannot be created."
            >
              <Switch
                checked={allowEditsWithoutBackup}
                onChange={setAllowEditsWithoutBackup}
                label={allowEditsWithoutBackup ? "Allowed" : "Blocked"}
                ariaLabel="Allow edits without backup"
              />
            </SettingsRow>
          </div>

            {commonLimitSpecs.length > 0 ? (
              <div className="grid sm:grid-cols-2 gap-3 pt-2 border-t border-border">
                {commonLimitSpecs.map((spec) => {
                  const raw = limits[spec.key] ?? "";
                  const num = Number(raw.trim());
                  const isModified = Number.isInteger(num) && num !== spec.defaultValue;
                  const err = limitErrors[spec.key];
                  const isLegacy = Boolean(legacyOutOfRange[spec.key]);
                  const inputId = `limit-${spec.key}`;
                  return (
                    <div
                      key={spec.key}
                      className="rounded-md border border-border bg-background p-3 space-y-1.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <label htmlFor={inputId} className="text-xs font-medium">
                              {spec.label}
                            </label>
                            <Badge variant={spec.applies === "live" ? "success" : "warning"}>
                              {spec.applies === "live" ? "Applies live" : "Restart required"}
                            </Badge>
                          </div>
                          <span className="text-xs font-mono text-muted-foreground">{spec.key}</span>
                        </div>
                        {isModified ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-6 px-1.5 text-xs text-muted-foreground"
                            onClick={() =>
                              setLimits((prev) => ({ ...prev, [spec.key]: String(spec.defaultValue) }))
                            }
                            title={`Reset to default (${formatNumber(spec.defaultValue)})`}
                          >
                            <RotateCcw className="h-3 w-3" />
                            Reset
                          </Button>
                        ) : null}
                      </div>
                      <p className="text-xs text-muted-foreground">{spec.description}</p>
                      <div className="flex items-center gap-2">
                        <Input
                          id={inputId}
                          type="number"
                          step={1}
                          min={spec.min}
                          max={spec.max}
                          value={raw}
                          onChange={(e) =>
                            setLimits((prev) => ({ ...prev, [spec.key]: e.target.value }))
                          }
                          className="font-mono text-xs"
                          aria-invalid={Boolean(err)}
                        />
                        <span className="text-xs text-muted-foreground shrink-0">{spec.unit}</span>
                      </div>
                      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground flex-wrap">
                        <span>
                          Min {formatNumber(spec.min)} · Max {formatNumber(spec.max)} · Default{" "}
                          {formatNumber(spec.defaultValue)}
                        </span>
                      </div>
                      {err ? (
                        <p className="text-xs text-destructive">{err}</p>
                      ) : isLegacy ? (
                        <p className="text-xs text-warning">
                          Legacy value outside Settings range (kept as-is unless you edit this field).
                        </p>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}
        </SettingsSection>

        <Card>
          <CardHeader
            className="flex-row items-center justify-between gap-3 cursor-pointer select-none"
            onClick={() => setAdvancedOpen((v) => !v)}
          >
            <div className="flex items-center gap-2 min-w-0">
              {advancedOpen ? (
                <ChevronDown className="h-4 w-4 text-muted-foreground shrink-0" />
              ) : (
                <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
              )}
              <div>
                <CardTitle className="flex items-center gap-2 flex-wrap">
                  Advanced Settings
                  {advancedLimitErrorCount > 0 ? (
                    <Badge variant="destructive">{advancedLimitErrorCount} error{advancedLimitErrorCount === 1 ? "" : "s"}</Badge>
                  ) : null}
                </CardTitle>
                <CardDescription>
                  Transport mode, local auth, OAuth redirect hosts, CORS, and granular payload/history limits.
                </CardDescription>
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={(e) => {
                e.stopPropagation();
                setAdvancedOpen((v) => !v);
              }}
            >
              {advancedOpen ? "Hide" : "Show"}
            </Button>
          </CardHeader>
          {advancedOpen ? (
            <CardContent className="space-y-6 pt-2">
              <div className="space-y-3">
                <div className="border-b border-border pb-1.5 flex items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-medium">Transport &amp; Access</h3>
                    <p className="text-xs text-muted-foreground">MCP session mode, local loopback authentication, and default repository profile.</p>
                  </div>
                  <Badge variant="success">Applies live</Badge>
                </div>
                <div className="grid sm:grid-cols-3 gap-3">
                  <div className="space-y-1">
                    <label className="text-xs font-medium">MCP Transport Mode</label>
                    <Select
                      value={transportMode}
                      onValueChange={(v) => setTransportMode(v as "stateless" | "stateful")}
                      ariaLabel="MCP Transport Mode"
                      options={[
                        { value: "stateless", label: "stateless (recommended)" },
                        { value: "stateful", label: "stateful (sessions)" },
                      ]}
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-medium">Local MCP Auth Mode</label>
                    <Select
                      value={localAuthMode}
                      onValueChange={(v) => setLocalAuthMode(v as "loopback_open" | "require_token")}
                      ariaLabel="Local MCP Auth Mode"
                      options={[
                        { value: "loopback_open", label: "loopback_open (no token on 127.0.0.1; OAuth for tunnels)" },
                        { value: "require_token", label: "require_token (strict everywhere)" },
                      ]}
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-medium">Default Profile</label>
                    <Select
                      value={defaultProfile}
                      onValueChange={(v) => setDefaultProfile(v as "readonly" | "standard" | "power")}
                      ariaLabel="Default Profile"
                      options={[
                        { value: "readonly", label: "readonly" },
                        { value: "standard", label: "standard" },
                        { value: "power", label: "power" },
                      ]}
                    />
                  </div>
                </div>
              </div>

              <div className="space-y-3">
                <div className="border-b border-border pb-1.5 flex items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-medium">OAuth Redirect Hosts &amp; CORS</h3>
                    <p className="text-xs text-muted-foreground">Comma-separated values. Loopback (127.0.0.1 / localhost) is always allowed.</p>
                  </div>
                  <Badge variant="success">Applies live</Badge>
                </div>
                <div className="grid sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="text-xs font-medium">Allowed OAuth Redirect Hosts</label>
                    <Input value={redirectHosts} onChange={(e) => setRedirectHosts(e.target.value)} className="font-mono text-xs" />
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-medium">Allowed Browser CORS Origins</label>
                    <Input value={corsOrigins} onChange={(e) => setCorsOrigins(e.target.value)} placeholder="https://inspector.example.com" className="font-mono text-xs" />
                  </div>
                </div>
              </div>

              <div className="space-y-5">
                <div className="flex items-start justify-between gap-3 flex-wrap border-b border-border pb-2">
                  <div>
                    <h3 className="text-sm font-medium">Advanced Limits &amp; Retention</h3>
                    <p className="text-xs text-muted-foreground">
                      All limits apply live when saved. Total history budget is measured in UTF-8 bytes (MB); per-item output and diff caps are measured in characters.
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={resetAllLimitsToDefaults}
                    disabled={limitSpecs.length === 0}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Reset all to defaults
                  </Button>
                </div>

                {GROUP_META.map((group) => {
                  const specs = advancedSpecsByGroup.get(group.id) ?? [];
                  if (specs.length === 0) return null;
                  return (
                    <div key={group.id} className="space-y-3">
                      <div className="border-b border-border pb-1.5">
                        <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{group.title}</h4>
                        <p className="text-xs text-muted-foreground">{group.description}</p>
                      </div>

                      {group.id === "Activity & History" ? (
                        <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                          <strong className="text-foreground">How limits interact:</strong> History keeps items for up to{" "}
                          <span className="font-mono text-foreground">{effectiveRetention}d</span> and up to{" "}
                          <span className="font-mono text-foreground">{formatNumber(effectivePerRepo)}</span> items per
                          category per repo, bounded by the{" "}
                          <span className="font-mono text-foreground">{effectiveBudgetMb} MB</span> total UTF-8 byte
                          budget across all repos (oldest items drop first if the budget is reached). Lowering output or
                          diff character limits applies only to new items.
                        </div>
                      ) : null}

                      <div className="grid sm:grid-cols-2 gap-3">
                        {specs.map((spec) => {
                          const raw = limits[spec.key] ?? "";
                          const num = Number(raw.trim());
                          const isModified = Number.isInteger(num) && num !== spec.defaultValue;
                          const err = limitErrors[spec.key];
                          const isLegacy = Boolean(legacyOutOfRange[spec.key]);
                          const inputId = `limit-${spec.key}`;
                          return (
                            <div
                              key={spec.key}
                              className="rounded-md border border-border bg-background p-3 space-y-1.5"
                            >
                              <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                  <label htmlFor={inputId} className="text-xs font-medium block">
                                    {spec.label}
                                  </label>
                                  <span className="text-xs font-mono text-muted-foreground">{spec.key}</span>
                                </div>
                                {isModified ? (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    className="h-6 px-1.5 text-xs text-muted-foreground"
                                    onClick={() =>
                                      setLimits((prev) => ({ ...prev, [spec.key]: String(spec.defaultValue) }))
                                    }
                                    title={`Reset to default (${formatNumber(spec.defaultValue)})`}
                                  >
                                    <RotateCcw className="h-3 w-3" />
                                    Reset
                                  </Button>
                                ) : null}
                              </div>
                              <p className="text-xs text-muted-foreground">{spec.description}</p>
                              <div className="flex items-center gap-2">
                                <Input
                                  id={inputId}
                                  type="number"
                                  step={1}
                                  min={spec.min}
                                  max={spec.max}
                                  value={raw}
                                  onChange={(e) =>
                                    setLimits((prev) => ({ ...prev, [spec.key]: e.target.value }))
                                  }
                                  className="font-mono text-xs"
                                  aria-invalid={Boolean(err)}
                                />
                                <span className="text-xs text-muted-foreground shrink-0">{spec.unit}</span>
                              </div>
                              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground flex-wrap">
                                <span>
                                  Min {formatNumber(spec.min)} · Max {formatNumber(spec.max)} · Default{" "}
                                  {formatNumber(spec.defaultValue)}
                                </span>
                                <span>{spec.applies === "live" ? "Applies live" : "Restart required"}</span>
                              </div>
                              {err ? (
                                <p className="text-xs text-destructive">{err}</p>
                              ) : isLegacy ? (
                                <p className="text-xs text-warning">
                                  Legacy value outside Settings range (kept as-is unless you edit this field).
                                </p>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </CardContent>
          ) : null}
        </Card>

        <div className="flex justify-end">
          <Button type="submit" disabled={saving || hasLimitValidationErrors}>
            <Save className="h-4 w-4" />
            {saving ? "Saving..." : "Save settings"}
          </Button>
        </div>
      </form>

      <GitPolicyEditor mode="global" />

      <MemorySettingsCard
        state={state}
        onSaved={onSaved}
        onOpenSharedMemory={() => setSharedMemoryOpen(true)}
      />
      <GlobalMemoryDialog open={sharedMemoryOpen} onClose={() => setSharedMemoryOpen(false)} />

      <Card>
        <CardHeader className="flex-row items-start justify-between gap-3 flex-wrap">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Database className="h-4 w-4 text-primary" />
              Storage, Backups &amp; Recovery
            </CardTitle>
            <CardDescription>
              SQLite persistence (<code>gmcp.sqlite</code>) with verified snapshot backups, maintenance telemetry, and crash-safe restore/reset.
            </CardDescription>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={storageLoading || storageBusy !== null}
              onClick={() => void refreshStorageStatus()}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${storageLoading ? "animate-spin" : ""}`} />
              Refresh
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={storageBusy !== null}
              onClick={() => void runStorageVacuum()}
            >
              <Sparkles className="h-3.5 w-3.5" />
              {storageBusy === "vacuum" ? "Optimizing..." : "Optimize (VACUUM)"}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={storageBusy !== null}
              onClick={() => void createStorageBackup()}
            >
              <HardDrive className="h-3.5 w-3.5" />
              {storageBusy === "backup" ? "Backing up..." : "Create backup"}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-4 text-xs">
          {storageStatus ? (
            <>
              <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <div className="rounded-md border border-border bg-background p-3 space-y-1">
                  <div className="text-muted-foreground">Backend &amp; Schema</div>
                  <div className="font-mono font-medium flex items-center gap-2">
                    <span>SQLite v{storageStatus.schemaVersion}</span>
                    <Badge variant={storageStatus.maintenance.state === "idle" ? "success" : "warning"}>
                      {storageStatus.maintenance.state}
                    </Badge>
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background p-3 space-y-1">
                  <div className="text-muted-foreground">Database / WAL Size</div>
                  <div className="font-mono font-medium">
                    {formatBytes(storageStatus.dbBytes)} / {formatBytes(storageStatus.walBytes)}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background p-3 space-y-1">
                  <div className="text-muted-foreground">Live Telemetry</div>
                  <div className="font-mono">
                    {storageStatus.maintenance.activeDbOps} DB ops · {storageStatus.maintenance.sseStreamCount} SSE
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background p-3 space-y-1">
                  <div className="text-muted-foreground">Last Daily Backup</div>
                  <div className="font-mono truncate">
                    {storageStatus.maintenance.lastDailyBackupMs > 0
                      ? new Date(storageStatus.maintenance.lastDailyBackupMs).toLocaleString()
                      : "None yet"}
                  </div>
                </div>
              </div>

              {storageStatus.maintenance.hasUnresolvedJournals ? (
                <div className="rounded-md border border-warning/50 bg-warning/10 px-3 py-2 flex items-center gap-2 text-warning">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>Unresolved maintenance journal detected. Review backups or restart into Safe Recovery Mode.</span>
                </div>
              ) : null}

              <div className="space-y-2">
                <div className="font-medium">Verified Backups ({storageStatus.backups.length})</div>
                {storageStatus.backups.length === 0 ? (
                  <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-muted-foreground">
                    No verified backup generations yet. Click <strong>Create backup</strong> to snapshot SQLite and bootstrap config.
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {storageStatus.backups.map((b) => (
                      <div
                        key={b.generationId}
                        className="flex items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2 flex-wrap"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="font-mono font-medium flex items-center gap-2">
                            <span>{b.generationId}</span>
                            <Badge variant={b.verified ? "success" : "destructive"}>
                              {b.verified ? b.reason : "unverified"}
                            </Badge>
                          </div>
                          <div className="text-muted-foreground">
                            {new Date(b.createdAtIso).toLocaleString()} · {formatBytes(b.dbBytes)} · schema v{b.schemaVersion}
                          </div>
                        </div>
                        <Button
                          type="button"
                          variant={restoreGenId === b.generationId ? "default" : "outline"}
                          size="sm"
                          disabled={!b.verified || storageBusy !== null}
                          onClick={() => setRestoreGenId(b.generationId)}
                        >
                          Select for restore
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="grid md:grid-cols-2 gap-3 pt-2 border-t border-border">
                <div className="rounded-md border border-border bg-background p-3 space-y-2.5">
                  <div className="font-medium">Restore Selected Backup</div>
                  <div className="text-muted-foreground">
                    Target:{" "}
                    <code className="font-mono text-foreground">{restoreGenId || "(select a backup above)"}</code>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">Revoke all OAuth/API tokens on restore</span>
                    <Switch
                      checked={restoreRevokeTokens}
                      onChange={setRestoreRevokeTokens}
                      label={restoreRevokeTokens ? "Revoke" : "Keep"}
                      ariaLabel="Revoke tokens on restore"
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <Input
                      value={restoreConfirmText}
                      onChange={(e) => setRestoreConfirmText(e.target.value)}
                      placeholder="Type RESTORE to confirm"
                      className="font-mono text-xs h-8"
                    />
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      disabled={!restoreGenId || restoreConfirmText.trim() !== "RESTORE" || storageBusy !== null}
                      onClick={() => void runBackupRestore()}
                    >
                      {storageBusy === "restore" ? "Restoring..." : "Restore"}
                    </Button>
                  </div>
                </div>

                <div className="rounded-md border border-border bg-background p-3 space-y-2.5">
                  <div className="font-medium flex items-center gap-1.5">
                    <ShieldAlert className="h-3.5 w-3.5 text-destructive" />
                    Recovery &amp; Factory Reset
                  </div>
                  <div className="flex items-center gap-2">
                    <Input
                      value={configRestoreConfirmText}
                      onChange={(e) => setConfigRestoreConfirmText(e.target.value)}
                      placeholder="Type RESTORE_CONFIG"
                      className="font-mono text-xs h-8"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={configRestoreConfirmText.trim() !== "RESTORE_CONFIG" || storageBusy !== null}
                      onClick={() => void runConfigBackupRestore()}
                    >
                      Restore config.json
                    </Button>
                  </div>
                  <div className="flex items-center gap-2">
                    <Input
                      value={factoryResetConfirmText}
                      onChange={(e) => setFactoryResetConfirmText(e.target.value)}
                      placeholder="Type FACTORY_RESET"
                      className="font-mono text-xs h-8"
                    />
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      disabled={factoryResetConfirmText.trim() !== "FACTORY_RESET" || storageBusy !== null}
                      onClick={() => void runFactoryReset()}
                    >
                      {storageBusy === "reset" ? "Resetting..." : "Factory Reset"}
                    </Button>
                  </div>
                </div>
              </div>
            </>
          ) : (
            <div className="text-muted-foreground">Loading storage status...</div>
          )}
        </CardContent>
      </Card>

      <SettingsSection
        title="Background Service & Power"
        description="Keep GMcp running independently of terminals/IDEs and auto-restart across Windows logins."
      >
        <SettingsRow
          title="Start GMcp automatically at Windows login"
          description={
            <span className="font-mono break-all">
              {autostart ? `${autostart.taskName} → ${autostart.targetPath}` : "Checking..."}
            </span>
          }
        >
          <Switch
            checked={Boolean(autostart?.enabled)}
            disabled={autostartBusy || !autostart?.supported}
            onChange={(next) => void toggleAutostart(next)}
            label={autostart?.enabled ? "Enabled" : "Disabled"}
          />
        </SettingsRow>
        <SettingsRow
          title="Server power controls"
          description="Restart or cleanly stop the local GMcp background process."
          className="pt-3 border-t border-border"
        >
          <div className="flex items-center gap-2 flex-wrap">
            <Button variant="outline" size="sm" onClick={() => void restartServer()}>
              <RotateCw className="h-3.5 w-3.5" />
              Restart GMcp
            </Button>
            <Button variant="destructive" size="sm" onClick={() => setStopConfirmOpen(true)}>
              <Power className="h-3.5 w-3.5" />
              Stop GMcp
            </Button>
          </div>
        </SettingsRow>
      </SettingsSection>

      <ConfirmDialog
        open={pruneConfirmOpen}
        title="Lower history limits?"
        description={`Lowering these limits will immediately remove older history items that no longer fit: ${loweringPruneLimits.join(", ")}. Continue?`}
        confirmLabel="Save & prune"
        destructive
        onClose={() => setPruneConfirmOpen(false)}
        onConfirm={() => {
          setPruneConfirmOpen(false);
          void commitSave();
        }}
      />

      <ConfirmDialog
        open={stopConfirmOpen}
        title="Stop GMcp server?"
        description="This shuts down gmcp.exe cleanly. Connected MCP clients will disconnect until you start it again."
        confirmLabel="Stop GMcp"
        destructive
        onClose={() => setStopConfirmOpen(false)}
        onConfirm={stopServer}
      />
    </PageContainer>
  );
}
