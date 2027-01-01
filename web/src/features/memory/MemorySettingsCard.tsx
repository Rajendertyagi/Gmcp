import { useCallback, useEffect, useRef, useState } from "react";
import { Brain, Globe, RefreshCw, Save, ShieldAlert, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  api,
  fetchMemoryStats,
  formatMemoryApiError,
  isAbortError,
  purgeMemoryScope,
  type AdminState,
  type MemoryPolicyConfig,
  type MemoryScope,
  type MemoryStats,
} from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";

const DEFAULT_POLICY: MemoryPolicyConfig = {
  enabled: true,
  allowSharedGlobal: false,
  maxActivePerScope: 2_000,
  maxTotalVersions: 20_000,
  maxTotalBytes: 67_108_864,
  defaultMaxChars: 8_000,
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export interface MemorySettingsCardProps {
  state: AdminState | null;
  onSaved: (restartRequired: boolean) => void;
  onOpenSharedMemory: () => void;
}

export function MemorySettingsCard({
  state,
  onSaved,
  onOpenSharedMemory,
}: MemorySettingsCardProps) {
  const current = state?.config.memory ?? DEFAULT_POLICY;

  const [enabled, setEnabled] = useState(current.enabled);
  const [allowSharedGlobal, setAllowSharedGlobal] = useState(current.allowSharedGlobal);
  const [maxActivePerScope, setMaxActivePerScope] = useState(String(current.maxActivePerScope));
  const [maxTotalVersions, setMaxTotalVersions] = useState(String(current.maxTotalVersions));
  const [maxTotalBytes, setMaxTotalBytes] = useState(String(current.maxTotalBytes));
  const [defaultMaxChars, setDefaultMaxChars] = useState(String(current.defaultMaxChars));
  const [saving, setSaving] = useState(false);

  const [targetScopeKey, setTargetScopeKey] = useState<string>("global");
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [statsGeneration, setStatsGeneration] = useState<string | undefined>(undefined);
  const [statsLoading, setStatsLoading] = useState(false);
  const [statsError, setStatsError] = useState<string | null>(null);

  const [purgeBusy, setPurgeBusy] = useState<"forgotten_expired" | "reset_scope" | null>(null);
  const [resetConfirmText, setResetConfirmText] = useState("");
  const [pendingPurge, setPendingPurge] = useState<{
    scopeKey: string;
    scope: MemoryScope;
    label: string;
    mode: "forgotten_expired" | "reset_scope";
    expectedGeneration?: string;
  } | null>(null);
  const statsAcRef = useRef<AbortController | null>(null);
  const scopeSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      statsAcRef.current?.abort();
    };
  }, []);

  // Clear any pending cleanup confirmation whenever the selected scope or its generation changes
  useEffect(() => {
    setResetConfirmText("");
    setPendingPurge(null);
  }, [targetScopeKey, statsGeneration]);

  useEffect(() => {
    const m = state?.config.memory;
    if (!m) return;
    setEnabled(m.enabled);
    setAllowSharedGlobal(m.allowSharedGlobal);
    setMaxActivePerScope(String(m.maxActivePerScope));
    setMaxTotalVersions(String(m.maxTotalVersions));
    setMaxTotalBytes(String(m.maxTotalBytes));
    setDefaultMaxChars(String(m.defaultMaxChars));
  }, [state?.config.memory]);

  const resolveScope = useCallback((key: string): MemoryScope => {
    if (key === "global") return { kind: "global" };
    const repoId = key.startsWith("repo:") ? key.slice("repo:".length) : key;
    return { kind: "repo", repoId };
  }, []);

  const loadStats = useCallback(
    async (scopeKey = targetScopeKey) => {
      statsAcRef.current?.abort();
      const ac = new AbortController();
      statsAcRef.current = ac;
      const seq = ++scopeSeqRef.current;
      setStatsLoading(true);
      setStatsError(null);
      try {
        const res = await fetchMemoryStats(resolveScope(scopeKey), ac.signal);
        if (ac.signal.aborted || scopeSeqRef.current !== seq) return;
        setStats(res.stats);
        setStatsGeneration(res.memoryGeneration);
      } catch (err) {
        if (ac.signal.aborted || isAbortError(err) || scopeSeqRef.current !== seq) return;
        setStatsError(formatMemoryApiError(err, "Failed to load memory usage."));
      } finally {
        if (scopeSeqRef.current === seq) {
          setStatsLoading(false);
        }
      }
    },
    [resolveScope, targetScopeKey],
  );

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    const patch: Partial<MemoryPolicyConfig> = {};
    if (enabled !== current.enabled) patch.enabled = enabled;
    if (allowSharedGlobal !== current.allowSharedGlobal) {
      patch.allowSharedGlobal = allowSharedGlobal;
    }

    const parsedMaxActive = Number(maxActivePerScope.trim());
    const parsedMaxVersions = Number(maxTotalVersions.trim());
    const parsedMaxBytes = Number(maxTotalBytes.trim());
    const parsedMaxChars = Number(defaultMaxChars.trim());

    if (!Number.isInteger(parsedMaxActive) || parsedMaxActive < 10 || parsedMaxActive > 50_000) {
      toast.error("Max active per scope must be an integer between 10 and 50,000.");
      return;
    }
    if (!Number.isInteger(parsedMaxVersions) || parsedMaxVersions < 50 || parsedMaxVersions > 200_000) {
      toast.error("Max total versions must be an integer between 50 and 200,000.");
      return;
    }
    if (!Number.isInteger(parsedMaxBytes) || parsedMaxBytes < 1_048_576 || parsedMaxBytes > 536_870_912) {
      toast.error("Max total bytes must be an integer between 1,048,576 (1 MiB) and 536,870,912 (512 MiB).");
      return;
    }
    if (!Number.isInteger(parsedMaxChars) || parsedMaxChars < 1_000 || parsedMaxChars > 16_000) {
      toast.error("Default context length must be an integer between 1,000 and 16,000.");
      return;
    }

    if (parsedMaxActive !== current.maxActivePerScope) patch.maxActivePerScope = parsedMaxActive;
    if (parsedMaxVersions !== current.maxTotalVersions) patch.maxTotalVersions = parsedMaxVersions;
    if (parsedMaxBytes !== current.maxTotalBytes) patch.maxTotalBytes = parsedMaxBytes;
    if (parsedMaxChars !== current.defaultMaxChars) patch.defaultMaxChars = parsedMaxChars;

    if (Object.keys(patch).length === 0) {
      toast.success("No memory setting changes to save.");
      return;
    }

    setSaving(true);
    try {
      const res = await api<{ ok: boolean; restartRequired?: boolean }>("/api/admin/config", {
        method: "POST",
        body: JSON.stringify({ memory: patch }),
      });
      toast.success("Memory settings saved");
      onSaved(Boolean(res.restartRequired));
    } catch (err) {
      toast.error(formatMemoryApiError(err, "Failed to save memory settings."));
    } finally {
      setSaving(false);
    }
  };

  const scopeOptions = [
    { value: "global", label: "Shared memory (global)" },
    ...(state?.repos ?? []).map((r) => ({ value: `repo:${r.id}`, label: `Repo: ${r.name} (${r.id})` })),
  ];

  const selectedScopeLabel =
    scopeOptions.find((o) => o.value === targetScopeKey)?.label ??
    (targetScopeKey === "global" ? "Shared memory (global)" : targetScopeKey);
  const selectedScope = resolveScope(targetScopeKey);
  const repoGenerationReady = selectedScope.kind === "global" || Boolean(statsGeneration);

  const requestPurgeConfirmation = (mode: "forgotten_expired" | "reset_scope") => {
    if (selectedScope.kind === "repo" && !statsGeneration) {
      toast.error("Click Check usage first so the repository memory generation is verified before cleanup.");
      return;
    }
    setPendingPurge({
      scopeKey: targetScopeKey,
      scope: selectedScope,
      label: selectedScopeLabel,
      mode,
      ...(selectedScope.kind === "repo" && statsGeneration ? { expectedGeneration: statsGeneration } : {}),
    });
  };

  const runPurge = async (target: NonNullable<typeof pendingPurge>) => {
    const seq = scopeSeqRef.current;
    setPurgeBusy(target.mode);
    try {
      const res = await purgeMemoryScope(target.scope, {
        mode: target.mode,
        confirm: "PURGE_MEMORY",
        ...(target.expectedGeneration ? { expectedGeneration: target.expectedGeneration } : {}),
      });
      if (scopeSeqRef.current === seq && res.memoryGeneration) {
        setStatsGeneration(res.memoryGeneration);
      }
      setResetConfirmText("");
      setPendingPurge(null);
      toast.success(
        target.mode === "reset_scope"
          ? `Cleared ${res.deletedCount} memory version${res.deletedCount === 1 ? "" : "s"} permanently`
          : `Removed ${res.deletedCount} expired/forgotten version${res.deletedCount === 1 ? "" : "s"}`,
      );
      if (scopeSeqRef.current === seq) {
        await loadStats(target.scopeKey);
      }
    } catch (err) {
      toast.error(formatMemoryApiError(err, "Memory cleanup failed."));
    } finally {
      setPurgeBusy(null);
    }
  };

  const resetReady = resetConfirmText.trim() === "PURGE_MEMORY" && repoGenerationReady;

  return (
    <Card>
      <CardHeader className="flex-row items-start justify-between gap-3 flex-wrap">
        <div>
          <CardTitle className="flex items-center gap-2">
            <Brain className="h-4 w-4 text-primary" />
            AI Memory
          </CardTitle>
          <CardDescription>
            Control what agents can remember across chats, manage Shared memory, and inspect or clean up storage.
          </CardDescription>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={onOpenSharedMemory}>
          <Globe className="h-3.5 w-3.5" />
          Shared memory
        </Button>
      </CardHeader>

      <CardContent className="space-y-5 text-xs">
        <form onSubmit={(e) => void handleSavePolicy(e)} className="space-y-4">
          <div className="grid sm:grid-cols-2 gap-3">
            <div className="flex items-center justify-between gap-4 rounded-md border border-border bg-background p-3">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-medium">Enable AI Memory for MCP</span>
                  <Badge variant="success">Applies live</Badge>
                </div>
                <div className="text-muted-foreground">
                  Allow agents to call memory tools. Admin inspection stays available even when paused.
                </div>
              </div>
              <Switch
                checked={enabled}
                onChange={setEnabled}
                label={enabled ? "Enabled" : "Paused"}
                ariaLabel="Enable AI Memory for MCP"
              />
            </div>

            <div className="flex items-center justify-between gap-4 rounded-md border border-border bg-background p-3">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-medium">Allow Shared memory opt-in</span>
                  <Badge variant="success">Applies live</Badge>
                </div>
                <div className="text-muted-foreground">
                  Off by default. Lets agents opt in to reading Shared memory alongside repository memory.
                </div>
              </div>
              <Switch
                checked={allowSharedGlobal}
                onChange={setAllowSharedGlobal}
                label={allowSharedGlobal ? "Allowed" : "Off"}
                ariaLabel="Allow Shared memory opt-in"
              />
            </div>
          </div>

          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="space-y-1 rounded-md border border-border bg-background p-2.5">
              <label htmlFor="mem-max-active" className="font-medium">
                Max active / scope
              </label>
              <Input
                id="mem-max-active"
                type="number"
                min={10}
                max={50_000}
                value={maxActivePerScope}
                onChange={(e) => setMaxActivePerScope(e.target.value)}
                className="font-mono text-xs"
              />
              <div className="text-xs text-muted-foreground">10 – 50,000</div>
            </div>

            <div className="space-y-1 rounded-md border border-border bg-background p-2.5">
              <label htmlFor="mem-max-versions" className="font-medium">
                Max total versions
              </label>
              <Input
                id="mem-max-versions"
                type="number"
                min={50}
                max={200_000}
                value={maxTotalVersions}
                onChange={(e) => setMaxTotalVersions(e.target.value)}
                className="font-mono text-xs"
              />
              <div className="text-xs text-muted-foreground">50 – 200,000</div>
            </div>

            <div className="space-y-1 rounded-md border border-border bg-background p-2.5">
              <label htmlFor="mem-max-bytes" className="font-medium">
                Max total bytes
              </label>
              <Input
                id="mem-max-bytes"
                type="number"
                min={1_048_576}
                max={536_870_912}
                value={maxTotalBytes}
                onChange={(e) => setMaxTotalBytes(e.target.value)}
                className="font-mono text-xs"
              />
              <div className="text-xs text-muted-foreground">1 MiB – 512 MiB</div>
            </div>

            <div className="space-y-1 rounded-md border border-border bg-background p-2.5">
              <label htmlFor="mem-default-chars" className="font-medium">
                Default context chars
              </label>
              <Input
                id="mem-default-chars"
                type="number"
                min={1_000}
                max={16_000}
                value={defaultMaxChars}
                onChange={(e) => setDefaultMaxChars(e.target.value)}
                className="font-mono text-xs"
              />
              <div className="text-xs text-muted-foreground">1,000 – 16,000</div>
            </div>
          </div>

          <div className="flex justify-end">
            <Button type="submit" size="sm" disabled={saving}>
              <Save className="h-3.5 w-3.5" />
              {saving ? "Saving..." : "Save memory policy"}
            </Button>
          </div>
        </form>

        <div className="space-y-3 pt-3 border-t border-border">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="font-medium text-foreground">Usage &amp; Cleanup (on demand)</div>
            <div className="flex items-center gap-2">
              <div className="w-56">
                <Select
                  value={targetScopeKey}
                  onValueChange={(next) => {
                    statsAcRef.current?.abort();
                    scopeSeqRef.current += 1;
                    setTargetScopeKey(next);
                    setStats(null);
                    setStatsGeneration(undefined);
                    setStatsError(null);
                    void loadStats(next);
                  }}
                  ariaLabel="Memory usage scope"
                  options={scopeOptions}
                />
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={statsLoading}
                onClick={() => void loadStats(targetScopeKey)}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${statsLoading ? "animate-spin" : ""}`} />
                {stats ? "Refresh usage" : "Check usage"}
              </Button>
            </div>
          </div>

          {statsError ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
              {statsError}
            </div>
          ) : stats ? (
            <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
              <div className="rounded-md border border-border bg-background p-2.5 space-y-0.5">
                <div className="text-muted-foreground">Active / Expired</div>
                <div className="font-mono font-medium">
                  {stats.activeCount.toLocaleString()} / {stats.expiredCount.toLocaleString()}
                </div>
              </div>
              <div className="rounded-md border border-border bg-background p-2.5 space-y-0.5">
                <div className="text-muted-foreground">History (Superseded / Forgotten)</div>
                <div className="font-mono font-medium">
                  {stats.supersededCount.toLocaleString()} / {stats.forgottenCount.toLocaleString()}
                </div>
              </div>
              <div className="rounded-md border border-border bg-background p-2.5 space-y-0.5">
                <div className="text-muted-foreground">Scope Size</div>
                <div className="font-mono font-medium">
                  {formatBytes(stats.totalBytes)} ({stats.totalVersions.toLocaleString()} versions)
                </div>
              </div>
              <div className="rounded-md border border-border bg-background p-2.5 space-y-0.5">
                <div className="text-muted-foreground">All Scopes Total</div>
                <div className="font-mono font-medium">
                  {formatBytes(stats.systemTotalBytes)} ({stats.systemTotalVersions.toLocaleString()} versions)
                </div>
              </div>
            </div>
          ) : (
            <p className="text-muted-foreground">
              Click <strong>Check usage</strong> to inspect active counts and logical memory size on demand.
            </p>
          )}

          <div className="grid md:grid-cols-2 gap-3">
            <details className="rounded-md border border-border bg-background p-3 space-y-2.5">
              <summary className="cursor-pointer select-none font-medium text-foreground">
                Everyday cleanup (forgotten &amp; expired)
              </summary>
              <p className="text-muted-foreground pt-1.5">
                Removes forgotten and expired versions for the selected scope while keeping all active memories intact.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={purgeBusy !== null || !repoGenerationReady}
                onClick={() => requestPurgeConfirmation("forgotten_expired")}
              >
                <Trash2 className="h-3.5 w-3.5" />
                {purgeBusy === "forgotten_expired" ? "Cleaning up..." : "Remove forgotten & expired"}
              </Button>
            </details>

            <details className="rounded-md border border-destructive/40 bg-background p-3 space-y-2.5">
              <summary className="cursor-pointer select-none font-medium text-destructive flex items-center gap-1.5">
                <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                Clear memory permanently
              </summary>
              <p className="text-muted-foreground pt-1.5">
                Permanently wipes all active and historical memories in{" "}
                <strong className="text-foreground">{selectedScopeLabel}</strong>{" "}
                and rotates the scope generation. Type <code>PURGE_MEMORY</code> to enable.
              </p>
              <Input
                value={resetConfirmText}
                onChange={(e) => setResetConfirmText(e.target.value)}
                placeholder="Type PURGE_MEMORY"
                autoComplete="off"
                spellCheck={false}
                className="font-mono text-xs"
              />
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={!resetReady || purgeBusy !== null}
                onClick={() => requestPurgeConfirmation("reset_scope")}
              >
                <Trash2 className="h-3.5 w-3.5" />
                {purgeBusy === "reset_scope" ? "Clearing..." : "Clear memory permanently"}
              </Button>
            </details>
          </div>
        </div>
      </CardContent>
      <ConfirmDialog
        open={pendingPurge !== null}
        title={
          pendingPurge?.mode === "reset_scope"
            ? `Clear all memory in ${pendingPurge.label}?`
            : `Remove forgotten & expired memory in ${pendingPurge?.label ?? "this scope"}?`
        }
        description={
          pendingPurge?.mode === "reset_scope"
            ? `This permanently deletes every active and historical memory in ${pendingPurge.label} and rotates its generation.`
            : `This permanently deletes forgotten and expired memory versions in ${pendingPurge?.label ?? "this scope"} while keeping active memories intact.`
        }
        confirmLabel={pendingPurge?.mode === "reset_scope" ? "Clear permanently" : "Remove versions"}
        destructive
        onClose={() => setPendingPurge(null)}
        onConfirm={() => {
          const target = pendingPurge;
          if (!target) return;
          return runPurge(target);
        }}
      />
    </Card>
  );
}
