import { useCallback, useEffect, useRef, useState } from "react";
import { Shield, Plus, X, RotateCcw, Save, Lock, Terminal, AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import {
  ApiError,
  fetchGlobalGitPolicy,
  fetchRepoGitPolicy,
  subscribeGlobalEvents,
  updateGlobalGitPolicy,
  updateRepoGitPolicy,
  type ApprovalTimeoutBounds,
  type GitPolicyConfig,
  type GitPolicyDecision,
  type GitPolicyOverride,
  type RunCmdGitPolicyMode,
} from "@/lib/api";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { resolvePolicyLoadAction, shouldRevalidateOnSseStatus } from "./gitPolicySync";

interface GitPolicyEditorProps {
  mode: "global" | "repo";
  repoId?: string;
  compact?: boolean;
  approvalTimeoutMinSec?: number;
  approvalTimeoutMaxSec?: number;
}

type PolicyFieldKey =
  | "commit"
  | "localBranch"
  | "remoteSync"
  | "push"
  | "mergeAndDelete"
  | "forcePush"
  | "protectedCommit"
  | "protectedPush"
  | "protectedMergeAndDelete"
  | "protectedDeleteBranch";

const GENERAL_ROWS: Array<{ key: PolicyFieldKey; label: string; hint: string }> = [
  {
    key: "commit",
    label: "Local Commits",
    hint: "Allow AI agents to commit changes on regular feature branches.",
  },
  {
    key: "localBranch",
    label: "Branches & Stashes",
    hint: "Create/switch branches and save or apply stashes.",
  },
  {
    key: "remoteSync",
    label: "Fetch & Pull",
    hint: "Download updates from your remote repository (e.g. GitHub).",
  },
  {
    key: "push",
    label: "Push to Remote",
    hint: "Upload local commits to non-protected branches.",
  },
  {
    key: "mergeAndDelete",
    label: "Merge & Delete Branch",
    hint: "Merge one branch into another or delete non-protected branches.",
  },
  {
    key: "forcePush",
    label: "Force Push",
    hint: "Rewrite remote branch history (--force, -f, --force-with-lease). Always audit-logged when executed.",
  },
];

const PROTECTED_ROWS: Array<{ key: PolicyFieldKey; label: string; hint: string }> = [
  {
    key: "protectedCommit",
    label: "Commit on Protected Branch",
    hint: "Commits directly on branches listed below (e.g. main, master).",
  },
  {
    key: "protectedPush",
    label: "Push to Protected Branch",
    hint: "Uploading commits directly to protected branches.",
  },
  {
    key: "protectedMergeAndDelete",
    label: "Merge into Protected Branch",
    hint: "Merging into protected branches.",
  },
  {
    key: "protectedDeleteBranch",
    label: "Delete Protected Branch",
    hint: "Deleting a branch matching the protected list above. Always audit-logged when executed.",
  },
];

const DECISION_OPTIONS: Array<{ value: GitPolicyDecision; label: string }> = [
  { value: "allow", label: "Allow" },
  { value: "ask", label: "Ask Me" },
  { value: "deny", label: "Deny" },
];

const RUN_CMD_MODE_OPTIONS: Array<{ value: RunCmdGitPolicyMode; label: string }> = [
  { value: "enforce", label: "Enforce" },
  { value: "log-only", label: "Log Only" },
  { value: "off", label: "Off" },
];

function clampTimeout(raw: string, fallback: number, minSec: number, maxSec: number): number {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return Math.max(minSec, Math.min(maxSec, fallback));
  return Math.max(minSec, Math.min(maxSec, n));
}

function DecisionToggle({
  value,
  onChange,
}: {
  value: GitPolicyDecision;
  onChange: (next: GitPolicyDecision) => void;
}) {
  return (
    <div className="inline-flex rounded-md border border-border bg-muted p-0.5 shrink-0">
      {DECISION_OPTIONS.map((opt) => {
        const active = value === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            onClick={() => onChange(opt.value)}
            className={cn(
              "px-2.5 py-1 text-xs font-medium rounded-sm transition-colors",
              active
                ? opt.value === "allow"
                  ? "bg-primary text-primary-foreground"
                  : opt.value === "ask"
                    ? "bg-warning text-warning-foreground"
                    : "bg-destructive text-destructive-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

function RunCmdModeToggle({
  value,
  onChange,
}: {
  value: RunCmdGitPolicyMode;
  onChange: (next: RunCmdGitPolicyMode) => void;
}) {
  return (
    <div className="inline-flex rounded-md border border-border bg-muted p-0.5 shrink-0">
      {RUN_CMD_MODE_OPTIONS.map((opt) => {
        const active = value === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            onClick={() => onChange(opt.value)}
            className={cn(
              "px-2.5 py-1 text-xs font-medium rounded-sm transition-colors",
              active
                ? opt.value === "enforce"
                  ? "bg-primary text-primary-foreground"
                  : opt.value === "log-only"
                    ? "bg-warning text-warning-foreground"
                    : "bg-destructive text-destructive-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function GitPolicyEditor({
  mode,
  repoId,
  compact = false,
  approvalTimeoutMinSec = 15,
  approvalTimeoutMaxSec = 600,
}: GitPolicyEditorProps) {
  const normalizedMin =
    Number.isFinite(approvalTimeoutMinSec) && approvalTimeoutMinSec >= 1 ? Math.floor(approvalTimeoutMinSec) : 15;
  const normalizedMax =
    Number.isFinite(approvalTimeoutMaxSec) && approvalTimeoutMaxSec >= 1 ? Math.floor(approvalTimeoutMaxSec) : 600;
  const propMinTimeoutSec = Math.min(normalizedMin, normalizedMax);
  const propMaxTimeoutSec = Math.max(normalizedMin, normalizedMax);
  const [policy, setPolicy] = useState<GitPolicyConfig | null>(null);
  const [timeoutInput, setTimeoutInput] = useState("120");
  const [baseRevision, setBaseRevision] = useState<string | undefined>(undefined);
  const [serverBounds, setServerBounds] = useState<ApprovalTimeoutBounds | null>(null);
  const [effectiveTimeoutSec, setEffectiveTimeoutSec] = useState<number | null>(null);
  const [externalUpdatePending, setExternalUpdatePending] = useState(false);
  const [conflictPending, setConflictPending] = useState(false);
  const [hasOverride, setHasOverride] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const baseRevisionRef = useRef<string | undefined>(undefined);
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const sawSseDisconnectRef = useRef(false);
  const [newBranch, setNewBranch] = useState("");

  const minTimeoutSec = serverBounds ? serverBounds.minSec : propMinTimeoutSec;
  const maxTimeoutSec = serverBounds ? serverBounds.maxSec : propMaxTimeoutSec;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const markDirty = () => {
    dirtyRef.current = true;
    setDirty(true);
  };

  const clearDirty = () => {
    dirtyRef.current = false;
    setDirty(false);
  };

  const syncLoadedPolicy = (next: GitPolicyConfig, rev?: string, bounds?: ApprovalTimeoutBounds, effTimeout?: number) => {
    setPolicy(next);
    setTimeoutInput(String(next.approvalTimeoutSec));
    if (rev !== undefined) {
      baseRevisionRef.current = rev;
      setBaseRevision(rev);
    }
    if (bounds) setServerBounds(bounds);
    if (effTimeout !== undefined) setEffectiveTimeoutSec(effTimeout);
    setExternalUpdatePending(false);
    setConflictPending(false);
  };

  const load = useCallback(async (opts?: { silent?: boolean }) => {
    const silent = Boolean(opts?.silent);
    const seq = ++loadSeqRef.current;
    if (!silent) setLoading(true);
    try {
      if (mode === "global") {
        const res = await fetchGlobalGitPolicy();
        if (!mountedRef.current) return;
        const action = resolvePolicyLoadAction({
          silent,
          isLatestRequest: seq === loadSeqRef.current,
          isDirty: dirtyRef.current,
          baseRevision: baseRevisionRef.current,
          incomingRevision: res.revision,
        });
        if (action.kind === "ignore") return;
        if (action.kind === "preserve_draft") {
          if (action.externalUpdateChanged) {
            setExternalUpdatePending(true);
          }
          return;
        }
        syncLoadedPolicy(res.policy, res.revision, res.approvalTimeoutBounds, res.effectiveApprovalTimeoutSec);
        setHasOverride(false);
      } else if (repoId) {
        const res = await fetchRepoGitPolicy(repoId);
        if (!mountedRef.current) return;
        const action = resolvePolicyLoadAction({
          silent,
          isLatestRequest: seq === loadSeqRef.current,
          isDirty: dirtyRef.current,
          baseRevision: baseRevisionRef.current,
          incomingRevision: res.revision,
        });
        if (action.kind === "ignore") return;
        if (action.kind === "preserve_draft") {
          if (action.externalUpdateChanged) {
            setExternalUpdatePending(true);
          }
          return;
        }
        syncLoadedPolicy(res.effectivePolicy, res.revision, res.approvalTimeoutBounds, res.effectiveApprovalTimeoutSec);
        setHasOverride(Boolean(res.override && Object.keys(res.override).length > 0));
      }
      clearDirty();
    } catch (err) {
      if (!silent && mountedRef.current && seq === loadSeqRef.current) {
        toast.error(err instanceof Error ? err.message : "Failed to load Git policy");
      }
    } finally {
      if (!silent && mountedRef.current && seq === loadSeqRef.current) setLoading(false);
    }
  }, [mode, repoId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    sawSseDisconnectRef.current = false;
    const stop = subscribeGlobalEvents(
      (evt) => {
        if (evt.type !== "config") return;
        const relevant =
          evt.scope === "global" || (mode === "repo" && evt.scope === "repo_git_policy" && evt.repoId === repoId);
        if (!relevant) return;
        if (dirtyRef.current) {
          setExternalUpdatePending(true);
        } else {
          void load({ silent: true });
        }
      },
      (connected) => {
        const next = shouldRevalidateOnSseStatus(sawSseDisconnectRef.current, connected);
        sawSseDisconnectRef.current = next.nextSawDisconnect;
        if (next.revalidate) {
          void load({ silent: true });
        }
      },
    );
    return stop;
  }, [mode, repoId, load]);

  const setField = <K extends keyof GitPolicyConfig>(key: K, value: GitPolicyConfig[K]) => {
    setPolicy((prev) => (prev ? { ...prev, [key]: value } : prev));
    markDirty();
  };

  const addProtectedBranch = () => {
    const trimmed = newBranch.trim();
    if (!trimmed || !policy) return;
    if (policy.protectedBranches.includes(trimmed)) {
      setNewBranch("");
      return;
    }
    setField("protectedBranches", [...policy.protectedBranches, trimmed]);
    setNewBranch("");
  };

  const removeProtectedBranch = (branch: string) => {
    if (!policy) return;
    setField(
      "protectedBranches",
      policy.protectedBranches.filter((b) => b !== branch),
    );
  };

  const commitTimeoutInput = (): number => {
    const fallback = policy?.approvalTimeoutSec ?? 120;
    const clamped = clampTimeout(timeoutInput, fallback, minTimeoutSec, maxTimeoutSec);
    setTimeoutInput(String(clamped));
    if (policy && clamped !== policy.approvalTimeoutSec) {
      setField("approvalTimeoutSec", clamped);
    }
    return clamped;
  };

  const save = async (opts?: { forceOverwrite?: boolean }) => {
    if (!policy) return;
    const timeoutSec = commitTimeoutInput();
    loadSeqRef.current += 1;
    setSaving(true);
    try {
      const payload: GitPolicyOverride = {
        read: policy.read,
        commit: policy.commit,
        localBranch: policy.localBranch,
        remoteSync: policy.remoteSync,
        push: policy.push,
        mergeAndDelete: policy.mergeAndDelete,
        forcePush: policy.forcePush,
        protectedBranches: policy.protectedBranches,
        protectedCommit: policy.protectedCommit,
        protectedPush: policy.protectedPush,
        protectedMergeAndDelete: policy.protectedMergeAndDelete,
        protectedDeleteBranch: policy.protectedDeleteBranch,
        runCmdGitPolicyMode: policy.runCmdGitPolicyMode,
        approvalTimeoutSec: timeoutSec,
      };
      const expectedRev = opts?.forceOverwrite ? undefined : baseRevision;
      if (mode === "global") {
        const res = await updateGlobalGitPolicy(payload, expectedRev);
        syncLoadedPolicy(res.policy, res.revision, res.approvalTimeoutBounds, res.effectiveApprovalTimeoutSec);
        toast.success("Global Agent Git permissions saved");
      } else if (repoId) {
        const res = await updateRepoGitPolicy(repoId, payload, expectedRev);
        syncLoadedPolicy(res.effectivePolicy, res.revision, res.approvalTimeoutBounds, res.effectiveApprovalTimeoutSec);
        setHasOverride(true);
        toast.success("Repository Git policy override saved");
      }
      clearDirty();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === "POLICY_CONFLICT") {
        setExternalUpdatePending(true);
        setConflictPending(true);
        toast.warning(err.message);
        return;
      }
      toast.error(err instanceof Error ? err.message : "Failed to save Git policy");
    } finally {
      setSaving(false);
    }
  };

  const resetRepoOverride = async (opts?: { forceOverwrite?: boolean }) => {
    if (mode !== "repo" || !repoId) return;
    loadSeqRef.current += 1;
    setSaving(true);
    try {
      const res = await updateRepoGitPolicy(repoId, null, opts?.forceOverwrite ? undefined : baseRevision);
      syncLoadedPolicy(res.effectivePolicy, res.revision, res.approvalTimeoutBounds, res.effectiveApprovalTimeoutSec);
      setHasOverride(false);
      clearDirty();
      toast.success("Reset to global Git policy defaults");
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === "POLICY_CONFLICT") {
        setExternalUpdatePending(true);
        setConflictPending(true);
        toast.warning(err.message);
        return;
      }
      toast.error(err instanceof Error ? err.message : "Failed to reset override");
    } finally {
      setSaving(false);
    }
  };

  if (loading || !policy) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Shield className="h-4 w-4 text-primary" />
            Agent Git Permissions
          </CardTitle>
          <CardDescription>Loading Git safety rules...</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader className={cn(compact && "pb-3")}>
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Shield className="h-4 w-4 text-primary" />
              {mode === "global" ? "Agent Git Permissions (Global Defaults)" : "Agent Git Permissions (This Repo)"}
            </CardTitle>
            <CardDescription className="mt-1">
              Control what AI agents can do with Git. Choose <strong>Allow</strong> (automatic),{" "}
              <strong>Ask Me</strong> (pauses for your 1-click approval), or <strong>Deny</strong> (blocked).
              Your own buttons in the GMcp Web UI always stay available.
            </CardDescription>
          </div>
          <div className="flex items-center gap-2">
            {mode === "repo" && (
              <Badge variant={hasOverride ? "warning" : "secondary"}>
                {hasOverride ? "Custom Override" : "Inherits Global"}
              </Badge>
            )}
            {mode === "repo" && hasOverride && (
              <Button variant="outline" size="sm" onClick={() => void resetRepoOverride()} disabled={saving}>
                <RotateCcw className="h-3.5 w-3.5" />
                Reset to Global
              </Button>
            )}
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-5">
        <div className="space-y-2">
          <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            General Agent Operations
          </div>
          <div className="divide-y divide-border rounded-lg border border-border bg-card">
            <div className="flex items-center justify-between gap-4 p-3 flex-wrap">
              <div className="min-w-0">
                <div className="text-xs font-medium text-foreground">Git Read (Status, Diff, Log)</div>
                <div className="text-xs text-muted-foreground">
                  Let agents inspect changed files, diffs, and commit history.
                </div>
              </div>
              <div className="inline-flex rounded-md border border-border bg-muted p-0.5 shrink-0">
                {(["allow", "deny"] as const).map((opt) => (
                  <button
                    key={opt}
                    type="button"
                    onClick={() => setField("read", opt)}
                    className={cn(
                      "px-2.5 py-1 text-xs font-medium rounded-sm transition-colors",
                      policy.read === opt
                        ? opt === "allow"
                          ? "bg-primary text-primary-foreground"
                          : "bg-destructive text-destructive-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {opt === "allow" ? "Allow" : "Deny"}
                  </button>
                ))}
              </div>
            </div>

            {GENERAL_ROWS.map((row) => (
              <div key={row.key} className="flex items-center justify-between gap-4 p-3 flex-wrap">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-foreground">{row.label}</div>
                  <div className="text-xs text-muted-foreground">{row.hint}</div>
                </div>
                <DecisionToggle value={policy[row.key]} onChange={(next) => setField(row.key, next)} />
              </div>
            ))}
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <Lock className="h-3.5 w-3.5" />
            Protected Branches
          </div>
          <div className="rounded-lg border border-border bg-card p-3 space-y-3">
            <div className="text-xs text-muted-foreground">
              Branches listed here get stricter rules below. Supports exact names (<code>main</code>,{" "}
              <code>master</code>) or prefixes (<code>release/*</code>).
            </div>
            <div className="flex items-center gap-1.5 flex-wrap">
              {policy.protectedBranches.map((branch) => (
                <Badge key={branch} variant="secondary" className="gap-1 font-mono text-xs">
                  {branch}
                  <button
                    type="button"
                    onClick={() => removeProtectedBranch(branch)}
                    aria-label={`Remove ${branch}`}
                    className="ml-0.5 text-muted-foreground hover:text-foreground"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </Badge>
              ))}
              {policy.protectedBranches.length === 0 && (
                <span className="text-xs text-muted-foreground italic">No protected branches configured.</span>
              )}
            </div>
            <div className="flex items-center gap-2 max-w-sm">
              <Input
                value={newBranch}
                onChange={(e) => setNewBranch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addProtectedBranch();
                  }
                }}
                placeholder="Add branch or pattern (e.g. release/*)"
                className="font-mono text-xs h-8"
              />
              <Button type="button" variant="outline" size="sm" onClick={addProtectedBranch}>
                <Plus className="h-3.5 w-3.5" />
                Add
              </Button>
            </div>
          </div>

          <div className="divide-y divide-border rounded-lg border border-border bg-card">
            {PROTECTED_ROWS.map((row) => (
              <div key={row.key} className="flex items-center justify-between gap-4 p-3 flex-wrap">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-foreground">{row.label}</div>
                  <div className="text-xs text-muted-foreground">{row.hint}</div>
                </div>
                <DecisionToggle value={policy[row.key]} onChange={(next) => setField(row.key, next)} />
              </div>
            ))}
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <Terminal className="h-3.5 w-3.5" />
            Shell Command Git Policy
          </div>
          <div className="rounded-lg border border-border bg-card p-3 space-y-2.5">
            <div className="flex items-center justify-between gap-4 flex-wrap">
              <div className="min-w-0">
                <div className="text-xs font-medium text-foreground">Shell Git Command Enforcement</div>
                <div className="text-xs text-muted-foreground">
                  Apply these Git policy rules when agents run <code>git</code> inside <code>run_cmd</code>.
                </div>
              </div>
              <RunCmdModeToggle
                value={policy.runCmdGitPolicyMode}
                onChange={(next) => setField("runCmdGitPolicyMode", next)}
              />
            </div>
            <div className="rounded-md border border-border bg-muted px-3 py-2 text-xs text-muted-foreground">
              Best-effort detection for shell commands. Disabling shell access (<code>allowShell</code>) for a repo
              profile is the real boundary.
            </div>
          </div>
        </div>

        {externalUpdatePending ? (
          <div className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-1.5 min-w-0">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>
                {conflictPending
                  ? "Policy or timeout bounds changed elsewhere before saving. Reload latest or force overwrite."
                  : "Git policy or timeout bounds updated elsewhere. Your unsaved edits are preserved."}
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <Button type="button" variant="outline" size="sm" className="h-6 px-2 text-xs" onClick={() => void load()}>
                Reload Latest
              </Button>
              {conflictPending ? (
                <Button type="button" variant="destructive" size="sm" className="h-6 px-2 text-xs" disabled={saving} onClick={() => void save({ forceOverwrite: true })}>
                  Force Overwrite
                </Button>
              ) : (
                <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={() => setExternalUpdatePending(false)}>
                  Keep Editing
                </Button>
              )}
            </div>
          </div>
        ) : null}

        {effectiveTimeoutSec !== null && (policy.approvalTimeoutSec < minTimeoutSec || policy.approvalTimeoutSec > maxTimeoutSec) ? (
          <div className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
            Stored approval timeout ({policy.approvalTimeoutSec}s) is outside configured bounds ({minTimeoutSec}–{maxTimeoutSec}s); runtime enforces {effectiveTimeoutSec}s until updated.
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-4 flex-wrap pt-1">
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">Approval wait timeout:</span>
            <Input
              type="number"
              min={minTimeoutSec}
              max={maxTimeoutSec}
              value={timeoutInput}
              onChange={(e) => {
                setTimeoutInput(e.target.value);
                markDirty();
              }}
              onBlur={commitTimeoutInput}
              className="w-20 h-8 font-mono text-xs"
            />
            <span className="text-xs text-muted-foreground">
              seconds ({minTimeoutSec}–{maxTimeoutSec})
            </span>
          </div>

          <Button type="button" size="sm" onClick={() => void save()} disabled={saving || !dirty}>
            <Save className="h-3.5 w-3.5" />
            {saving ? "Saving..." : mode === "global" ? "Save Git Policy" : "Save Repo Override"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
