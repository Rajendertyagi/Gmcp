import { useEffect, useState } from "react";
import { Link } from "wouter";
import { Plus, FolderOpen, ArrowRight, Plug, Trash2, Pencil, FlaskConical } from "lucide-react";
import { toast } from "sonner";
import { api, type AdminState, type GlobalToolsResponse, type RepoRuntime, type RepoToolSummary } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Input, Select } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { FolderPicker, type FolderPickResult } from "@/components/folder-picker";
import { ConnectClientModal } from "@/components/connect-client-modal";

type Preset = "readonly" | "readwrite" | "full";

function presetToFlags(preset: Preset): { profile: "readonly" | "standard" | "power"; allowWrite: boolean; allowShell: boolean } {
  if (preset === "readonly") return { profile: "readonly", allowWrite: false, allowShell: false };
  if (preset === "readwrite") return { profile: "standard", allowWrite: true, allowShell: false };
  return { profile: "power", allowWrite: true, allowShell: true };
}

export function ReposPage({ state, onRefresh }: { state: AdminState | null; onRefresh: () => void }) {
  const [formOpen, setFormOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [connectRepo, setConnectRepo] = useState<RepoRuntime | null>(null);
  const [removeTarget, setRemoveTarget] = useState<RepoRuntime | null>(null);
  const [editing, setEditing] = useState(false);

  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [repoPath, setRepoPath] = useState("");
  const [preset, setPreset] = useState<Preset>("readwrite");
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [toolCounts, setToolCounts] = useState<Record<string, RepoToolSummary>>({});

  const repos = state?.repos ?? [];
  const enabledRepos = repos.filter((r) => r.enabled);
  const activeRepoId =
    enabledRepos.find((r) => r.id === state?.config.activeRepoId)?.id ?? enabledRepos[0]?.id ?? "";

  const setActiveRepo = async (r: RepoRuntime) => {
    try {
      await api("/api/admin/config", {
        method: "POST",
        body: JSON.stringify({ activeRepoId: r.id }),
      });
      toast.success(`Active repo set to ${r.name}`);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to set active repo");
    }
  };

  useEffect(() => {
    void api<GlobalToolsResponse>("/api/admin/tools")
      .then((res) => {
        const map: Record<string, RepoToolSummary> = {};
        for (const r of res.repos) map[r.id] = r;
        setToolCounts(map);
      })
      .catch(() => {});
  }, [state]);

  const openAdd = () => {
    setEditing(false);
    setId("");
    setName("");
    setRepoPath("");
    setPreset("readwrite");
    setEnabled(true);
    setFormOpen(true);
  };

  const openEdit = (r: RepoRuntime) => {
    setEditing(true);
    setId(r.id);
    setName(r.name);
    setRepoPath(r.path);
    setPreset(r.allowShell ? "full" : r.allowWrite ? "readwrite" : "readonly");
    setEnabled(r.enabled);
    setFormOpen(true);
  };

  const onPicked = (res: FolderPickResult) => {
    setRepoPath(res.path);
    if (!editing || !name) setName(res.suggestedName);
    if (!editing || !id) setId(res.suggestedId);
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const flags = presetToFlags(preset);
      await api("/api/admin/repos", {
        method: "POST",
        body: JSON.stringify({
          action: "upsert",
          repo: { id: id.trim(), name: name.trim(), path: repoPath.trim(), enabled, ...flags },
        }),
      });
      toast.success(editing ? `Updated ${name}` : `Added ${name}`);
      setFormOpen(false);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save repo");
    } finally {
      setSaving(false);
    }
  };

  const toggleEnabled = async (r: RepoRuntime) => {
    try {
      await api("/api/admin/repos", {
        method: "POST",
        body: JSON.stringify({ action: "setEnabled", id: r.id, enabled: !r.enabled }),
      });
      toast.success(`${r.name} ${r.enabled ? "disabled (tokens revoked)" : "enabled"}`);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to toggle repo");
    }
  };

  const testRepo = async (r: RepoRuntime) => {
    try {
      const res = await api<{ ok: boolean; tools: string[]; latencyMs: number }>(
        `/api/admin/repos/${encodeURIComponent(r.id)}/test`,
        { method: "POST" },
      );
      if (res.ok) {
        toast.success(`${r.name}: OK (${res.tools.length} tools, ${res.latencyMs}ms)`, {
          description: res.tools.join(", "),
        });
      } else toast.error(`${r.name}: test failed`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Test failed");
    }
  };

  const remove = async (r: RepoRuntime) => {
    try {
      await api("/api/admin/repos", { method: "POST", body: JSON.stringify({ action: "remove", id: r.id }) });
      toast.success(`Removed ${r.name}`);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Remove failed");
    }
  };

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-5">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Repositories</h1>
          <p className="text-xs text-muted-foreground mt-0.5">
            Each repository gets its own isolated MCP endpoints, live workspace, file explorer, diffs, and tokens.
          </p>
        </div>
        <Button size="sm" onClick={openAdd}>
          <Plus className="h-3.5 w-3.5" />
          Add repo
        </Button>
      </div>

      {repos.length === 0 ? (
        <Card className="p-10 text-center space-y-3">
          <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-secondary">
            <FolderOpen className="h-5 w-5 text-muted-foreground" />
          </div>
          <div className="text-sm font-medium">No repositories yet</div>
          <p className="text-xs text-muted-foreground max-w-sm mx-auto">
            Pick any local folder to expose it as a dedicated MCP endpoint with live tool tracking and diffs.
          </p>
          <Button size="sm" onClick={openAdd}>
            <Plus className="h-3.5 w-3.5" />
            Add your first repo
          </Button>
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-border bg-secondary/40 text-left text-muted-foreground">
                  <th className="px-4 py-2.5 font-medium">Repository</th>
                  <th className="px-3 py-2.5 font-medium">Path</th>
                  <th className="px-3 py-2.5 font-medium">Preset</th>
                  <th className="px-3 py-2.5 font-medium">Status</th>
                  <th className="px-4 py-2.5 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {repos.map((r) => (
                  <tr key={r.id} className="hover:bg-accent/30 transition-colors">
                    <td className="px-4 py-3">
                      <Link href={`/admin/repos/${encodeURIComponent(r.id)}`} className="font-medium text-sm hover:underline">
                        {r.name}
                      </Link>
                      <div className="text-[11px] font-mono text-muted-foreground">{r.id}</div>
                    </td>
                    <td className="px-3 py-3 font-mono text-[11px] text-muted-foreground max-w-xs truncate">
                      {r.path}
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex items-center gap-1 flex-wrap">
                        <Badge variant="outline">
                          {r.allowShell ? "Full w/ Shell" : r.allowWrite ? "Read + Write" : "Read-only"}
                        </Badge>
                        {toolCounts[r.id] ? (
                          <Link href="/admin/tools" title={toolCounts[r.id]!.enabledTools.join(", ")}>
                            <Badge variant="secondary" className="font-mono text-[10px] hover:bg-accent cursor-pointer">
                              {toolCounts[r.id]!.activeCount}/{toolCounts[r.id]!.totalCount} tools
                            </Badge>
                          </Link>
                        ) : null}
                        {r.pausedWrites ? <Badge variant="warning">Paused</Badge> : null}
                        {r.enabled && r.id === activeRepoId ? <Badge variant="success">Active</Badge> : null}
                      </div>
                    </td>
                    <td className="px-3 py-3">
                      <Badge variant={!r.enabled ? "outline" : r.available ? "success" : "destructive"}>
                        {!r.enabled ? "disabled" : r.available ? "online" : "degraded"}
                      </Badge>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-end gap-1">
                        {r.enabled && r.id !== activeRepoId ? (
                          <Button variant="ghost" size="sm" onClick={() => void setActiveRepo(r)}>
                            Set Active
                          </Button>
                        ) : null}
                        <Link href={`/admin/repos/${encodeURIComponent(r.id)}`}>
                          <Button variant="outline" size="sm">
                            Workspace <ArrowRight className="h-3 w-3" />
                          </Button>
                        </Link>
                        <Button variant="ghost" size="icon" title="Connect client" onClick={() => setConnectRepo(r)}>
                          <Plug className="h-3.5 w-3.5" />
                        </Button>
                        <Button variant="ghost" size="icon" title="Test connection" onClick={() => void testRepo(r)}>
                          <FlaskConical className="h-3.5 w-3.5" />
                        </Button>
                        <Button variant="ghost" size="icon" title="Edit" onClick={() => openEdit(r)}>
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => void toggleEnabled(r)}>
                          {r.enabled ? "Disable" : "Enable"}
                        </Button>
                        <Button variant="ghost" size="icon" title="Remove" onClick={() => setRemoveTarget(r)}>
                          <Trash2 className="h-3.5 w-3.5 text-destructive" />
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* Add / Edit Dialog */}
      <Dialog
        open={formOpen}
        onClose={() => setFormOpen(false)}
        title={editing ? `Edit repo — ${id}` : "Add repository"}
        description="Browse a folder to auto-fill name and slug, then pick an access preset."
      >
        <form onSubmit={(e) => void save(e)} className="space-y-4">
          <div className="space-y-1.5">
            <label className="text-xs font-medium">Folder path</label>
            <div className="flex gap-2">
              <Input
                value={repoPath}
                onChange={(e) => setRepoPath(e.target.value)}
                placeholder="D:\Projects\MyApp"
                required
                className="font-mono text-xs"
              />
              <Button type="button" variant="outline" onClick={() => setPickerOpen(true)}>
                <FolderOpen className="h-3.5 w-3.5" />
                Browse
              </Button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="text-xs font-medium">Display name</label>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="MyApp" required />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium">ID (URL slug)</label>
              <Input
                value={id}
                onChange={(e) => setId(e.target.value)}
                placeholder="my-app"
                required
                disabled={editing}
                className="font-mono text-xs"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium">Access preset</label>
            <Select value={preset} onChange={(e) => setPreset(e.target.value as Preset)}>
              <option value="readonly">Read-only (read, list, stat, search)</option>
              <option value="readwrite">Read + Write (adds write &amp; edit w/ snapshots)</option>
              <option value="full">Full w/ Shell (adds bounded run_cmd)</option>
            </Select>
          </div>

          <Switch checked={enabled} onChange={setEnabled} label="Enabled" />

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setFormOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={saving}>
              {saving ? "Saving..." : editing ? "Save changes" : "Add repo"}
            </Button>
          </div>
        </form>
      </Dialog>

      <FolderPicker open={pickerOpen} onClose={() => setPickerOpen(false)} onPick={onPicked} />
      <ConnectClientModal open={!!connectRepo} repo={connectRepo} onClose={() => setConnectRepo(null)} />
      <ConfirmDialog
        open={!!removeTarget}
        title={`Remove "${removeTarget?.name}"?`}
        description="This removes the repository from GMcp and revokes its bound MCP tokens. Your files on disk are never touched."
        confirmLabel="Remove"
        destructive
        onClose={() => setRemoveTarget(null)}
        onConfirm={async () => {
          if (removeTarget) await remove(removeTarget);
        }}
      />
    </div>
  );
}
