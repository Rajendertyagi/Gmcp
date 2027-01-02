import { useEffect, useMemo, useRef, useState } from "react";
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
  Search,
  X,
} from "lucide-react";
import { toast } from "sonner";
import {
  api,
  ApiError,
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

const GROUP_ORDER: readonly LimitGroup[] = [
  "Activity & History",
  "Processes & Shell",
  "Git & Approvals",
  "MCP & Requests",
  "Auth & Security",
  "Live Monitor",
  "Server & Ops",
  "Files & Logs",
  "Media & Browser",
] as const;

const GROUP_META: Record<LimitGroup, { title: string; description: string }> = {
  "Activity & History": {
    title: "Activity & History",
    description:
      "Controls event retention, snapshots, goals, steer notes, and default Web UI history page sizes.",
  },
  "Processes & Shell": {
    title: "Processes & Shell",
    description:
      "Controls concurrent managed background processes, run_cmd auto-handoff waits, and ring buffer caps.",
  },
  "Git & Approvals": {
    title: "Git & Approvals",
    description:
      "Controls Git approval timeouts, queue/history caps, Git command timeouts, concurrency, and diff payload limits.",
  },
  "MCP & Requests": {
    title: "MCP & Requests",
    description:
      "Controls MCP session idle/sweep timers, request and command timeouts, payload ceilings, and SSE stall detection.",
  },
  "Auth & Security": {
    title: "Auth & Security",
    description:
      "Controls OAuth access/refresh/code lifetimes and PIN brute-force lockout thresholds.",
  },
  "Live Monitor": {
    title: "Live Monitor",
    description:
      "Controls fleet telemetry probe timeouts, cache TTLs, concurrency caps, and Web UI health polling interval.",
  },
  "Server & Ops": {
    title: "Server & Ops",
    description:
      "Controls crash-restart supervisor thresholds, HTTP idle/slow/gzip thresholds, and tunnel watchdog probe timers.",
  },
  "Files & Logs": {
    title: "Files & Logs",
    description:
      "Controls file read/write/inline-edit ceilings, search caps, archive/copy safety bounds, and audit log rotation.",
  },
  "Media & Browser": {
    title: "Media & Browser",
    description:
      "Controls Office/PDF extraction, OCR/screenshot timeouts, inline image caps, and headless CDP browser limits.",
  },
};

const PAIRED_LIMIT_BOUNDS: ReadonlyArray<readonly [keyof AppLimits, keyof AppLimits]> = [
  ["approvalTimeoutMinSec", "approvalTimeoutMaxSec"],
  ["runCmdWaitMs", "runCmdMaxWaitMs"],
  ["searchDefaultMaxResults", "searchAbsoluteMaxResults"],
];

function formatNumber(n: number): string {
  return n.toLocaleString();
}

function parseSafeLimitInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}

function matchesLimitSearch(spec: LimitSpec, query: string): boolean {
  if (!query) return true;
  return (
    spec.label.toLowerCase().includes(query) ||
    spec.key.toLowerCase().includes(query) ||
    spec.description.toLowerCase().includes(query) ||
    spec.group.toLowerCase().includes(query)
  );
}

function LimitField({
  spec,
  raw,
  err,
  warning,
  onChange,
  onReset,
}: {
  spec: LimitSpec;
  raw: string;
  err?: string;
  warning?: string;
  onChange: (next: string) => void;
  onReset: () => void;
}) {
  const parsed = parseSafeLimitInt(raw);
  const isModified = parsed !== null && parsed !== spec.defaultValue;
  const inputId = `limit-${spec.key}`;

  return (
    <div className="rounded-md border border-border bg-background p-3 space-y-1.5">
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
            className="h-6 px-1.5 text-xs text-muted-foreground shrink-0"
            onClick={onReset}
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
          min={spec.hardMin ?? 1}
          max={spec.hardMax}
          value={raw}
          onChange={(e) => onChange(e.target.value)}
          className="font-mono text-xs"
          aria-invalid={Boolean(err)}
        />
        <span className="text-xs text-muted-foreground shrink-0">{spec.unit}</span>
      </div>
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground flex-wrap">
        <span>
          Recommended: {formatNumber(spec.min)}–{formatNumber(spec.max)} {spec.unit} · Default{" "}
          {formatNumber(spec.defaultValue)}
        </span>
      </div>
      {err ? (
        <p className="text-xs text-destructive">{err}</p>
      ) : warning ? (
        <p className="rounded border border-warning/30 bg-warning/10 px-2 py-1 text-xs text-warning">{warning}</p>
      ) : null}
    </div>
  );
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
  const [limitSearch, setLimitSearch] = useState("");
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

  const normalizedSearch = limitSearch.trim().toLowerCase();

  const filteredCommonLimitSpecs = useMemo(
    () => commonLimitSpecs.filter((spec) => matchesLimitSearch(spec, normalizedSearch)),
    [commonLimitSpecs, normalizedSearch],
  );

  const advancedSpecsByGroup = useMemo(() => {
    const map = new Map<LimitGroup, LimitSpec[]>();
    for (const g of GROUP_ORDER) map.set(g, []);
    for (const spec of limitSpecs) {
      if (spec.tier !== "common") {
        map.get(spec.group)?.push(spec);
      }
    }
    return map;
  }, [limitSpecs]);

  const filteredAdvancedSpecsByGroup = useMemo(() => {
    const map = new Map<LimitGroup, LimitSpec[]>();
    for (const g of GROUP_ORDER) {
      const specs = advancedSpecsByGroup.get(g) ?? [];
      map.set(
        g,
        specs.filter((spec) => matchesLimitSearch(spec, normalizedSearch)),
      );
    }
    return map;
  }, [advancedSpecsByGroup, normalizedSearch]);

  const totalAdvancedCount = useMemo(
    () => limitSpecs.filter((s) => s.tier !== "common").length,
    [limitSpecs],
  );

  const filteredAdvancedCount = useMemo(() => {
    let count = 0;
    for (const specs of filteredAdvancedSpecsByGroup.values()) count += specs.length;
    return count;
  }, [filteredAdvancedSpecsByGroup]);

  const isFiltering = normalizedSearch.length > 0;
  const isAdvancedExpanded = advancedOpen || isFiltering;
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

  const [baseConfigRevision, setBaseConfigRevision] = useState<string | null>(null);
  const [staleExternalUpdate, setStaleExternalUpdate] = useState(false);
  const [conflictConfirmOpen, setConflictConfirmOpen] = useState(false);
  const [liveApplyFailure, setLiveApplyFailure] = useState<string | null>(null);
  const [reloadingLatest, setReloadingLatest] = useState(false);
  const lastSyncedConfigRef = useRef<AdminState["config"] | null>(null);

  const isDraftDirtyAgainst = (base: AdminState["config"] | null): boolean => {
    if (!base) return false;
    if (publicBaseUrl.trim() !== base.publicBaseUrl) return true;
    if (bindHost.trim() !== base.bindHost) return true;
    if (Number(port) !== base.port) return true;
    if (autoStartTailscaleFunnel !== Boolean(base.autoStartTailscaleFunnel)) return true;
    if (defaultProfile !== base.defaultProfile) return true;
    if (transportMode !== base.mcpTransportMode) return true;
    if (localAuthMode !== (base.localAuthMode ?? "loopback_open")) return true;
    if (allowEditsWithoutBackup !== Boolean(base.allowEditsWithoutBackup)) return true;
    const nextRedirect = redirectHosts.split(",").map((s) => s.trim()).filter(Boolean);
    if (JSON.stringify(nextRedirect) !== JSON.stringify(base.allowedRedirectHosts)) return true;
    const nextCors = corsOrigins.split(",").map((s) => s.trim()).filter(Boolean);
    if (JSON.stringify(nextCors) !== JSON.stringify(base.allowedCorsOrigins)) return true;
    for (const [k, v] of Object.entries(base.limits)) {
      if ((limits[k] ?? String(v)).trim() !== String(v)) return true;
    }
    return false;
  };

  const syncFormFromState = (s: AdminState) => {
    const c = s.config;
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
    lastSyncedConfigRef.current = c;
    setBaseConfigRevision(s.configRevision ?? null);
    setStaleExternalUpdate(false);
    setConflictConfirmOpen(false);
  };

  const reloadLatest = async () => {
    setReloadingLatest(true);
    try {
      const fresh = await api<AdminState>("/api/admin/state");
      if (!fresh?.config) {
        throw new Error("Invalid settings response from server");
      }
      syncFormFromState(fresh);
      onSaved(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to reload latest settings");
    } finally {
      setReloadingLatest(false);
    }
  };

  useEffect(() => {
    if (!state?.config) return;
    if (!lastSyncedConfigRef.current) {
      syncFormFromState(state);
      return;
    }
    const incomingRev = state.configRevision ?? null;
    const changed = incomingRev !== baseConfigRevision;
    if (!changed) return;
    if (isDraftDirtyAgainst(lastSyncedConfigRef.current)) {
      setStaleExternalUpdate(true);
    } else {
      syncFormFromState(state);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  const { limitErrors, limitWarnings } = useMemo(() => {
    const errs: Record<string, string> = {};
    const warns: Record<string, string> = {};
    const parsedValues: Partial<Record<keyof AppLimits, number>> = {};
    const specByKey = new Map<keyof AppLimits, LimitSpec>();
    for (const spec of limitSpecs) {
      specByKey.set(spec.key, spec);
      const raw = (limits[spec.key] ?? "").trim();
      if (raw === "") {
        errs[spec.key] = "Required";
        continue;
      }
      const n = parseSafeLimitInt(raw);
      if (n === null) {
        errs[spec.key] = "Must be a safe whole number";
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
      parsedValues[spec.key] = n;
      if (n < spec.min) {
        warns[spec.key] = `Below recommended minimum (${formatNumber(spec.min)} ${spec.unit}). Saves unclamped.`;
      } else if (n > spec.max) {
        warns[spec.key] = `Above recommended maximum (${formatNumber(spec.max)} ${spec.unit}). Saves unclamped.`;
      }
    }
    for (const [lowerKey, upperKey] of PAIRED_LIMIT_BOUNDS) {
      const lowerVal = parsedValues[lowerKey];
      const upperVal = parsedValues[upperKey];
      if (lowerVal !== undefined && upperVal !== undefined && lowerVal > upperVal) {
        const lowerLabel = specByKey.get(lowerKey)?.label ?? lowerKey;
        const upperLabel = specByKey.get(upperKey)?.label ?? upperKey;
        errs[lowerKey] = `Must be <= ${upperLabel} (${formatNumber(upperVal)})`;
        errs[upperKey] = `Must be >= ${lowerLabel} (${formatNumber(lowerVal)})`;
      }
    }
    const editableVal = parsedValues.maxEditableFileBytes;
    const writeVal = parsedValues.maxFileWriteBytes;
    const readVal = parsedValues.maxFileReadBytes;
    const jsonVal = parsedValues.maxJsonBodyBytes;
    if (editableVal !== undefined) {
      const conflicts: string[] = [];
      if (writeVal !== undefined && editableVal > writeVal) {
        conflicts.push(`Max File Write (${formatNumber(writeVal)} B)`);
      }
      if (readVal !== undefined && editableVal > readVal) {
        conflicts.push(`Max File Read (${formatNumber(readVal)} B)`);
      }
      if (jsonVal !== undefined && editableVal > jsonVal) {
        conflicts.push(`Max JSON Body (${formatNumber(jsonVal)} B)`);
      }
      if (conflicts.length > 0 && !errs.maxEditableFileBytes) {
        const note = `Effective inline editing is additionally capped by ${conflicts.join(", ")}.`;
        warns.maxEditableFileBytes = warns.maxEditableFileBytes ? `${warns.maxEditableFileBytes} ${note}` : note;
      }
    }
    return { limitErrors: errs, limitWarnings: warns };
  }, [limitSpecs, limits]);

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
    for (const spec of limitSpecs) {
      if (!spec.destructiveOnLower) continue;
      const nextVal = parseSafeLimitInt(limits[spec.key] ?? "");
      if (nextVal !== null && nextVal < current[spec.key]) {
        lowered.push(`${spec.label}: ${formatNumber(current[spec.key])} → ${formatNumber(nextVal)}`);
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

  const resetGroupLimitsToDefaults = (group: LimitGroup) => {
    const groupSpecs = advancedSpecsByGroup.get(group) ?? [];
    if (groupSpecs.length === 0) return;
    setLimits((prev) => {
      const next = { ...prev };
      for (const spec of groupSpecs) {
        next[spec.key] = String(spec.defaultValue);
      }
      return next;
    });
    toast.info(`${GROUP_META[group].title} defaults filled in — click Save settings to apply.`);
  };

  const resetAllLimitsToDefaults = () => {
    const next: Record<string, string> = { ...limits };
    for (const spec of limitSpecs) {
      next[spec.key] = String(spec.defaultValue);
    }
    setLimits(next);
    toast.info("Defaults filled in — click Save settings to apply.");
  };

  const commitSave = async (opts?: { forceOverwrite?: boolean }) => {
    setSaving(true);
    try {
      const cur = lastSyncedConfigRef.current ?? state?.config;
      const currentLimits = cur?.limits;
      const modifiedLimits: Record<string, number> = {};
      for (const [k, raw] of Object.entries(limits)) {
        const n = parseSafeLimitInt(raw);
        if (n === null) continue;
        const prev = currentLimits?.[k as keyof AppLimits];
        if (prev !== undefined && n === prev) continue;
        modifiedLimits[k] = n;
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
      if (!opts?.forceOverwrite && baseConfigRevision) {
        patch.expectedConfigRevision = baseConfigRevision;
      }

      const res = await api<{
        restartRequired: boolean;
        configRevision?: string;
        config?: AdminState["config"];
        warnings?: LimitWarningInfo[];
        pruned?: PrunedCounts;
        pruneWarnings?: string[];
      }>("/api/admin/config", {
        method: "POST",
        body: JSON.stringify(patch),
      });

      setLiveApplyFailure(null);
      setStaleExternalUpdate(false);
      setConflictConfirmOpen(false);
      if (res.config) {
        lastSyncedConfigRef.current = res.config;
      }
      if (res.configRevision) {
        setBaseConfigRevision(res.configRevision);
      }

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
      if (res.pruneWarnings && res.pruneWarnings.length > 0) {
        notes.push(...res.pruneWarnings);
      }

      const baseMsg = res.restartRequired
        ? "Settings saved (restart required for one or more changed settings)"
        : "Runtime settings saved to SQLite & applied live";
      const fullMsg = notes.length > 0 ? `${baseMsg}. ${notes.join("; ")}.` : baseMsg;
      if ((res.warnings && res.warnings.length > 0) || (res.pruneWarnings && res.pruneWarnings.length > 0)) {
        toast.warning(fullMsg);
      } else {
        toast.success(fullMsg);
      }
      onSaved(res.restartRequired);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === "CONFIG_CONFLICT") {
        setStaleExternalUpdate(true);
        setConflictConfirmOpen(true);
        toast.warning(err.message);
        return;
      }
      if (err instanceof ApiError && err.data?.persisted === true) {
        const nextRev = typeof err.data.configRevision === "string" ? err.data.configRevision : null;
        if (nextRev) setBaseConfigRevision(nextRev);
        if (err.data.config && typeof err.data.config === "object") {
          lastSyncedConfigRef.current = err.data.config as AdminState["config"];
        }
        setLiveApplyFailure(err.message);
        toast.error(err.message);
        onSaved(err.data.restartRequired !== false);
        return;
      }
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

      {liveApplyFailure ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 min-w-0">
            <ShieldAlert className="h-4 w-4 shrink-0" />
            <span>{liveApplyFailure}</span>
          </div>
          <Button type="button" variant="destructive" size="sm" onClick={() => void restartServer()}>
            <RotateCw className="h-3.5 w-3.5" />
            Restart Server
          </Button>
        </div>
      ) : null}

      {staleExternalUpdate ? (
        <div className="rounded-lg border border-warning/30 bg-warning/10 px-4 py-3 text-xs text-warning flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              {conflictConfirmOpen
                ? "Settings were updated elsewhere before your save. Reload the latest settings or force overwrite with your current draft."
                : "Settings were updated in another tab or API client. Your unsaved edits are preserved."}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving || reloadingLatest}
              onClick={() => void reloadLatest()}
            >
              {reloadingLatest ? "Reloading..." : "Reload Latest"}
            </Button>
            {conflictConfirmOpen ? (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={saving || reloadingLatest}
                onClick={() => void commitSave({ forceOverwrite: true })}
              >
                Force Overwrite
              </Button>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setStaleExternalUpdate(false)}
              >
                Keep Editing
              </Button>
            )}
          </div>
        </div>
      ) : null}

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

          {limitSpecs.length > 0 ? (
            <div className="space-y-3 pt-2 border-t border-border">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="relative flex-1 min-w-52 max-w-md">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    type="search"
                    value={limitSearch}
                    onChange={(e) => setLimitSearch(e.target.value)}
                    placeholder={`Filter all ${limitSpecs.length} limits by name, key, description, or group...`}
                    aria-label="Filter limits"
                    className="h-8 pl-8 pr-8 text-xs"
                  />
                  {limitSearch ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="absolute right-1 top-1/2 h-6 w-6 -translate-y-1/2 text-muted-foreground"
                      onClick={() => setLimitSearch("")}
                      aria-label="Clear limit filter"
                    >
                      <X className="h-3 w-3" />
                    </Button>
                  ) : null}
                </div>
                {normalizedSearch ? (
                  <span className="text-xs text-muted-foreground tabular-nums">
                    Showing {filteredCommonLimitSpecs.length + filteredAdvancedCount} of {limitSpecs.length} limits
                  </span>
                ) : null}
              </div>

              {filteredCommonLimitSpecs.length > 0 ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {filteredCommonLimitSpecs.map((spec) => (
                    <LimitField
                      key={spec.key}
                      spec={spec}
                      raw={limits[spec.key] ?? ""}
                      err={limitErrors[spec.key]}
                      warning={limitWarnings[spec.key]}
                      onChange={(next) => setLimits((prev) => ({ ...prev, [spec.key]: next }))}
                      onReset={() => setLimits((prev) => ({ ...prev, [spec.key]: String(spec.defaultValue) }))}
                    />
                  ))}
                </div>
              ) : normalizedSearch ? (
                <p className="text-xs text-muted-foreground">No basic limits match "{limitSearch.trim()}".</p>
              ) : null}
            </div>
          ) : null}
        </SettingsSection>

        <Card>
          <CardHeader
            className={isFiltering ? "flex-row items-center justify-between gap-3 select-none" : "flex-row items-center justify-between gap-3 cursor-pointer select-none"}
            onClick={() => {
              if (!isFiltering) setAdvancedOpen((v) => !v);
            }}
          >
            <div className="flex items-center gap-2 min-w-0">
              {isAdvancedExpanded ? (
                <ChevronDown className="h-4 w-4 text-muted-foreground shrink-0" />
              ) : (
                <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
              )}
              <div>
                <CardTitle className="flex items-center gap-2 flex-wrap">
                  Advanced Settings ({totalAdvancedCount})
                  {normalizedSearch ? (
                    <Badge variant="outline" className="tabular-nums">
                      {filteredAdvancedCount} matching
                    </Badge>
                  ) : null}
                  {advancedLimitErrorCount > 0 ? (
                    <Badge variant="destructive">
                      {advancedLimitErrorCount} error{advancedLimitErrorCount === 1 ? "" : "s"}
                    </Badge>
                  ) : null}
                </CardTitle>
                <CardDescription>
                  Transport mode, local auth, OAuth redirect hosts, CORS, and granular limits across all 9 groups.
                </CardDescription>
              </div>
            </div>
            {isFiltering ? (
              <Badge variant="outline" className="shrink-0">
                Auto-expanded
              </Badge>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={(e) => {
                  e.stopPropagation();
                  setAdvancedOpen((v) => !v);
                }}
              >
                {isAdvancedExpanded ? "Hide" : "Show"}
              </Button>
            )}
          </CardHeader>
          {isAdvancedExpanded ? (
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
                      Most limits apply live when saved; fields marked Restart required take effect after restarting{" "}
                      <code>gmcp.exe</code>. Total history budget is measured in UTF-8 bytes (MB); per-item output and
                      diff caps are measured in characters.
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

                {normalizedSearch && filteredAdvancedCount === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    No advanced limits match "{limitSearch.trim()}".
                  </p>
                ) : null}

                {GROUP_ORDER.map((groupId) => {
                  const group = GROUP_META[groupId];
                  const specs = filteredAdvancedSpecsByGroup.get(groupId) ?? [];
                  if (specs.length === 0) return null;
                  return (
                    <div key={groupId} className="space-y-3">
                      <div className="border-b border-border pb-1.5 flex items-start justify-between gap-2 flex-wrap">
                        <div className="min-w-0">
                          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                            {group.title}
                          </h4>
                          <p className="text-xs text-muted-foreground">{group.description}</p>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-6 px-2 text-xs text-muted-foreground shrink-0"
                          onClick={() => resetGroupLimitsToDefaults(groupId)}
                          title={`Reset ${group.title} advanced limits to defaults`}
                        >
                          <RotateCcw className="h-3 w-3" />
                          Reset group
                        </Button>
                      </div>

                      {groupId === "Activity & History" ? (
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

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        {specs.map((spec) => (
                          <LimitField
                            key={spec.key}
                            spec={spec}
                            raw={limits[spec.key] ?? ""}
                            err={limitErrors[spec.key]}
                            warning={limitWarnings[spec.key]}
                            onChange={(next) => setLimits((prev) => ({ ...prev, [spec.key]: next }))}
                            onReset={() => setLimits((prev) => ({ ...prev, [spec.key]: String(spec.defaultValue) }))}
                          />
                        ))}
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

      <GitPolicyEditor
        mode="global"
        approvalTimeoutMinSec={state?.config.limits.approvalTimeoutMinSec}
        approvalTimeoutMaxSec={state?.config.limits.approvalTimeoutMaxSec}
      />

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
