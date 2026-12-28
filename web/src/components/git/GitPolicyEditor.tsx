import { useCallback, useEffect, useState } from "react";
import { Shield, Plus, X, RotateCcw, Save, Lock } from "lucide-react";
import { toast } from "sonner";
import {
  fetchGlobalGitPolicy,
  fetchRepoGitPolicy,
  updateGlobalGitPolicy,
  updateRepoGitPolicy,
  type GitPolicyConfig,
  type GitPolicyDecision,
  type GitPolicyOverride,
} from "@/lib/api";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

interface GitPolicyEditorProps {
  mode: "global" | "repo";
  repoId?: string;
  compact?: boolean;
}

type PolicyFieldKey =
  | "commit"
  | "localBranch"
  | "remoteSync"
  | "push"
  | "mergeAndDelete"
  | "protectedCommit"
  | "protectedPush"
  | "protectedMergeAndDelete";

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
    hint: "Upload local commits to non-protected branches. Force push is always blocked.",
  },
  {
    key: "mergeAndDelete",
    label: "Merge & Delete Branch",
    hint: "Merge one branch into another or delete non-protected branches.",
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
    hint: "Merging into protected branches (deleting them is always blocked).",
  },
];

const DECISION_OPTIONS: Array<{ value: GitPolicyDecision; label: string }> = [
  { value: "allow", label: "Allow" },
  { value: "ask", label: "Ask Me" },
  { value: "deny", label: "Deny" },
];

export function GitPolicyEditor({ mode, repoId, compact = false }: GitPolicyEditorProps) {
  const [policy, setPolicy] = useState<GitPolicyConfig | null>(null);
  const [hasOverride, setHasOverride] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [newBranch, setNewBranch] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      if (mode === "global") {
        const res = await fetchGlobalGitPolicy();
        setPolicy(res.policy);
        setHasOverride(false);
      } else if (repoId) {
        const res = await fetchRepoGitPolicy(repoId);
        setPolicy(res.effective);
        setHasOverride(Boolean(res.override && Object.keys(res.override).length > 0));
      }
      setDirty(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load Git policy");
    } finally {
      setLoading(false);
    }
  }, [mode, repoId]);

  useEffect(() => {
    void load();
  }, [load]);

  const setField = <K extends keyof GitPolicyConfig>(key: K, value: GitPolicyConfig[K]) => {
    setPolicy((prev) => (prev ? { ...prev, [key]: value } : prev));
    setDirty(true);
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

  const save = async () => {
    if (!policy) return;
    setSaving(true);
    try {
      const payload: GitPolicyOverride = {
        read: policy.read,
        commit: policy.commit,
        localBranch: policy.localBranch,
        remoteSync: policy.remoteSync,
        push: policy.push,
        mergeAndDelete: policy.mergeAndDelete,
        protectedBranches: policy.protectedBranches,
        protectedCommit: policy.protectedCommit,
        protectedPush: policy.protectedPush,
        protectedMergeAndDelete: policy.protectedMergeAndDelete,
        approvalTimeoutSec: policy.approvalTimeoutSec,
      };
      if (mode === "global") {
        const res = await updateGlobalGitPolicy(payload);
        setPolicy(res.policy);
        toast.success("Global Agent Git permissions saved");
      } else if (repoId) {
        const res = await updateRepoGitPolicy(repoId, payload);
        setPolicy(res.effective);
        setHasOverride(true);
        toast.success("Repository Git policy override saved");
      }
      setDirty(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save Git policy");
    } finally {
      setSaving(false);
    }
  };

  const resetRepoOverride = async () => {
    if (mode !== "repo" || !repoId) return;
    setSaving(true);
    try {
      const res = await updateRepoGitPolicy(repoId, null);
      setPolicy(res.effective);
      setHasOverride(false);
      setDirty(false);
      toast.success("Reset to global Git policy defaults");
    } catch (err) {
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
                <div className="inline-flex rounded-md border border-border bg-muted p-0.5 shrink-0">
                  {DECISION_OPTIONS.map((opt) => {
                    const active = policy[row.key] === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setField(row.key, opt.value)}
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
                <div className="inline-flex rounded-md border border-border bg-muted p-0.5 shrink-0">
                  {DECISION_OPTIONS.map((opt) => {
                    const active = policy[row.key] === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setField(row.key, opt.value)}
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
              </div>
            ))}
          </div>
        </div>

        <div className="flex items-center justify-between gap-4 flex-wrap pt-1">
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">Approval wait timeout:</span>
            <Input
              type="number"
              min={15}
              max={600}
              value={policy.approvalTimeoutSec}
              onChange={(e) => {
                const n = Number.parseInt(e.target.value, 10);
                if (Number.isFinite(n)) setField("approvalTimeoutSec", Math.max(15, Math.min(600, n)));
              }}
              className="w-20 h-8 font-mono text-xs"
            />
            <span className="text-xs text-muted-foreground">seconds (15–600)</span>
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
