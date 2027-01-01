import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Copy,
  Edit3,
  History,
  RefreshCw,
  Save,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type {
  MemoryCreatePayload,
  MemoryInspectResponse,
  MemoryKind,
  MemoryLayer,
  MemoryRecord,
  MemoryUpdatePayload,
} from "@/lib/api/memory";
import type { MemoryStaleBanner } from "../hooks/useWorkspaceMemory";

function formatFullDate(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function parseTagsCsv(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  );
}

const TEXTAREA_CLS =
  "flex w-full rounded-md border border-input bg-background px-3 py-2 text-xs leading-relaxed text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 font-sans resize-y";

export interface MemoryDetailPaneProps {
  scopeLabel: string;
  memoryGeneration?: string | null;
  createMode: { active: boolean; initialKind: MemoryKind };
  detail: MemoryInspectResponse | null;
  loading: boolean;
  error: string | null;
  editing: boolean;
  mutating: boolean;
  staleBanner: MemoryStaleBanner;
  showBackButton: boolean;
  onBack: () => void;
  onCancelCreate: () => void;
  onCreate: (
    payload: Omit<MemoryCreatePayload, "expectedGeneration">,
    capturedGeneration?: string | null,
  ) => Promise<string | null>;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSaveEdit: (
    id: string,
    payload: Omit<MemoryUpdatePayload, "expectedGeneration">,
    capturedGeneration?: string | null,
  ) => Promise<boolean>;
  onForget: (id: string, capturedGeneration?: string | null) => Promise<boolean>;
  onReload: () => Promise<void>;
  onDismissStaleBanner: () => void;
}

export function MemoryDetailPane({
  scopeLabel,
  memoryGeneration,
  createMode,
  detail,
  loading,
  error,
  editing,
  mutating,
  staleBanner,
  showBackButton,
  onBack,
  onCancelCreate,
  onCreate,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onForget,
  onReload,
  onDismissStaleBanner,
}: MemoryDetailPaneProps) {
  const [copied, setCopied] = useState(false);
  const [forgetTarget, setForgetTarget] = useState<{
    id: string;
    title: string;
    generation: string | null;
  } | null>(null);
  const [previewVersionId, setPreviewVersionId] = useState<string | null>(null);
  const [versionsOpen, setVersionsOpen] = useState(false);

  // Create / edit form state
  const [layer, setLayer] = useState<MemoryLayer>("semantic");
  const [kind, setKind] = useState<MemoryKind>("note");
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [entity, setEntity] = useState("");
  const [sourceRef, setSourceRef] = useState("");
  const draftGenerationRef = useRef<string | null>(null);
  const latestGenerationRef = useRef<string | null>(memoryGeneration ?? null);
  latestGenerationRef.current = memoryGeneration ?? null;

  // Reset version preview and pending forget confirmation when inspected entry or generation changes
  useEffect(() => {
    setPreviewVersionId(null);
    setVersionsOpen(false);
    setForgetTarget(null);
  }, [detail?.entry.id, memoryGeneration]);

  // Initialize create form when entering create mode and bind draft to current generation
  useEffect(() => {
    if (!createMode.active) return;
    draftGenerationRef.current = latestGenerationRef.current;
    const initialKind = createMode.initialKind;
    setKind(initialKind);
    setLayer(initialKind === "handoff" ? "episodic" : "semantic");
    setTitle("");
    setContent("");
    setTagsText("");
    setEntity("");
    setSourceRef("");
  }, [createMode.active, createMode.initialKind]);

  // Hydrate edit form only when entering edit mode and bind draft to the generation captured at edit start
  const hydratedEditRef = useRef(false);
  useEffect(() => {
    if (!editing) {
      hydratedEditRef.current = false;
      if (!createMode.active) draftGenerationRef.current = null;
      return;
    }
    if (hydratedEditRef.current || !detail) return;
    hydratedEditRef.current = true;
    draftGenerationRef.current = detail.memoryGeneration ?? latestGenerationRef.current;
    const e = detail.entry;
    setLayer(e.layer);
    setKind(e.kind);
    setTitle(e.title);
    setContent(e.content);
    setTagsText(e.tags.join(", "));
    setEntity(e.entity ?? "");
    setSourceRef(e.sourceRef ?? "");
  }, [editing, detail, createMode.active]);

  const handleKindChange = (nextKind: MemoryKind) => {
    setKind(nextKind);
    if (nextKind === "handoff") {
      setLayer("episodic");
    }
  };

  const handleLayerChange = (nextLayer: MemoryLayer) => {
    setLayer(nextLayer);
    if (nextLayer !== "episodic" && kind === "handoff") {
      setKind("note");
    }
  };

  const handleCopy = async (record: MemoryRecord) => {
    const text = record.title ? `${record.title}\n\n${record.content}` : record.content;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      toast.success("Copied to clipboard");
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Clipboard unavailable");
    }
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = title.trim();
    const cleanContent = content.trim();
    if (!cleanTitle || !cleanContent) {
      toast.error("Title and content are required.");
      return;
    }
    const tags = parseTagsCsv(tagsText);
    const id = await onCreate(
      {
        layer: kind === "handoff" ? "episodic" : layer,
        kind,
        title: cleanTitle,
        content: cleanContent,
        ...(tags.length > 0 ? { tags } : {}),
        ...(entity.trim() ? { entity: entity.trim() } : {}),
        ...(sourceRef.trim() ? { sourceRef: sourceRef.trim() } : {}),
      },
      draftGenerationRef.current,
    );
    if (id) {
      onCancelCreate();
    }
  };

  const handleEditSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail) return;
    const cleanTitle = title.trim();
    const cleanContent = content.trim();
    if (!cleanTitle || !cleanContent) {
      toast.error("Title and content are required.");
      return;
    }
    const tags = parseTagsCsv(tagsText);
    await onSaveEdit(
      detail.entry.id,
      {
        layer: kind === "handoff" ? "episodic" : layer,
        kind,
        title: cleanTitle,
        content: cleanContent,
        tags,
        entity: entity.trim() ? entity.trim() : null,
        sourceRef: sourceRef.trim() ? sourceRef.trim() : null,
      },
      draftGenerationRef.current,
    );
  };

  if (createMode.active) {
    return (
      <div className="flex h-full flex-col min-h-0 overflow-y-auto p-4">
        <div className="flex items-center justify-between gap-2 pb-3 border-b border-border">
          <div className="flex items-center gap-2 min-w-0">
            {showBackButton ? (
              <Button type="button" variant="ghost" size="sm" onClick={onCancelCreate} disabled={mutating} className="h-7 px-2">
                <ArrowLeft className="h-3.5 w-3.5" /> Back
              </Button>
            ) : null}
            <div>
              <h3 className="text-sm font-semibold">
                {kind === "handoff" ? "Save handoff" : "Save memory"}
              </h3>
              <p className="text-xs text-muted-foreground">
                Saved for future chats · {scopeLabel}
              </p>
            </div>
          </div>
          <Button type="button" variant="ghost" size="icon" className="h-7 w-7" onClick={onCancelCreate} aria-label="Cancel">
            <X className="h-4 w-4" />
          </Button>
        </div>

        <form onSubmit={(e) => void handleCreateSubmit(e)} className="space-y-3 pt-3">
          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <label className="text-xs font-medium">Kind</label>
              <Select
                value={kind}
                onValueChange={(v) => handleKindChange(v as MemoryKind)}
                ariaLabel="Memory kind"
                options={[
                  { value: "note", label: "Note" },
                  { value: "handoff", label: "Handoff (episodic)" },
                ]}
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">Layer</label>
              <Select
                value={layer}
                onValueChange={(v) => handleLayerChange(v as MemoryLayer)}
                ariaLabel="Memory layer"
                disabled={kind === "handoff"}
                options={[
                  { value: "semantic", label: "Semantic (durable fact)" },
                  { value: "procedural", label: "Procedural (rule / workflow)" },
                  { value: "episodic", label: "Episodic (session / event)" },
                  { value: "resource", label: "Resource (reference)" },
                ]}
              />
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="memory-create-title" className="text-xs font-medium">
              Title
            </label>
            <Input
              id="memory-create-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={kind === "handoff" ? "e.g. Auth refactor handoff" : "Short descriptive title"}
              maxLength={160}
              required
              className="text-xs"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="memory-create-content" className="text-xs font-medium">
              Content
            </label>
            <textarea
              id="memory-create-content"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              rows={7}
              required
              placeholder="Write verified facts, decisions, or next steps. Never store passwords, tokens, or secrets."
              className={TEXTAREA_CLS}
            />
          </div>

          <div className="grid sm:grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <label htmlFor="memory-create-tags" className="text-xs font-medium">
                Tags (comma-separated)
              </label>
              <Input
                id="memory-create-tags"
                value={tagsText}
                onChange={(e) => setTagsText(e.target.value)}
                placeholder="architecture, sqlite"
                className="text-xs"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="memory-create-entity" className="text-xs font-medium">
                Entity (optional)
              </label>
              <Input
                id="memory-create-entity"
                value={entity}
                onChange={(e) => setEntity(e.target.value)}
                placeholder="e.g. auth-service"
                maxLength={80}
                className="text-xs"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="memory-create-source" className="text-xs font-medium">
              Where did it come from? (optional)
            </label>
            <Input
              id="memory-create-source"
              value={sourceRef}
              onChange={(e) => setSourceRef(e.target.value)}
              placeholder="e.g. src/server.ts, PR #42, or design doc"
              maxLength={240}
              className="text-xs"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" size="sm" onClick={onCancelCreate} disabled={mutating}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={mutating}>
              <Save className="h-3.5 w-3.5" />
              {mutating ? "Saving..." : "Save memory"}
            </Button>
          </div>
        </form>
      </div>
    );
  }

  if (loading && !detail) {
    return (
      <div className="p-4 space-y-3">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-6 w-3/4" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-4 space-y-3">
        {showBackButton ? (
          <Button type="button" variant="ghost" size="sm" onClick={onBack} className="h-7 px-2">
            <ArrowLeft className="h-3.5 w-3.5" /> Back
          </Button>
        ) : null}
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs space-y-2">
          <p className="text-destructive">{error}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void onReload()}>
            <RefreshCw className="h-3.5 w-3.5" /> Reload
          </Button>
        </div>
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center">
        <div className="space-y-1 max-w-xs">
          <p className="text-xs font-medium text-foreground">Select a memory to read</p>
          <p className="text-xs text-muted-foreground">
            Full details and version history load on demand when you pick a card.
          </p>
        </div>
      </div>
    );
  }

  // Build ordered version chain: selected entry first, followed by history predecessors
  const versions: MemoryRecord[] = [detail.entry, ...detail.history];
  const totalVersions = versions.length;
  const previewIndex = previewVersionId ? versions.findIndex((v) => v.id === previewVersionId) : -1;
  const isPreviewingOlder = previewIndex > 0;
  const displayedRecord = isPreviewingOlder ? versions[previewIndex]! : detail.entry;
  const isEntryExpired =
    detail.entry.status === "active" && detail.entry.expiresMs !== null && detail.entry.expiresMs <= Date.now();
  const isEntryActive = detail.entry.status === "active" && !isEntryExpired;
  const entryStatusLabel = isEntryExpired ? "expired" : detail.entry.status;
  const formatVersionLabel = (idx: number, includeStatus = false) => {
    if (detail.historyTruncated) {
      if (idx === 0) {
        if (!includeStatus) return isEntryActive ? "Latest version" : "Selected version";
        return isEntryActive ? "Latest version, now in use" : `Selected version (${entryStatusLabel})`;
      }
      return `${idx} ${idx === 1 ? "revision" : "revisions"} ago`;
    }
    const versionNumber = totalVersions - idx;
    if (idx === 0 && includeStatus) {
      return isEntryActive
        ? `Version ${versionNumber}, now in use`
        : `Version ${versionNumber} (${entryStatusLabel})`;
    }
    return `Version ${versionNumber}`;
  };

  return (
    <div className="flex h-full flex-col min-h-0 overflow-y-auto p-4 space-y-4">
      {staleBanner ? (
        <div className="rounded-lg border border-warning/60 bg-warning/10 px-3 py-2 flex items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 min-w-0 text-warning">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span className="truncate">
              {staleBanner === "rebind"
                ? "Repository memory was reset or rebound · Reload"
                : "Updated in another chat · Reload"}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              disabled={mutating}
              onClick={() => void onReload()}
            >
              <RefreshCw className="h-3 w-3" /> Reload
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-7 w-7 text-muted-foreground"
              disabled={mutating}
              onClick={onDismissStaleBanner}
              aria-label="Dismiss notice"
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      ) : null}

      {isPreviewingOlder ? (
        <div className="rounded-lg border border-border bg-secondary/50 px-3 py-2 flex items-center justify-between gap-2 text-xs">
          <span className="text-muted-foreground">
            Viewing older version (<strong>{formatVersionLabel(previewIndex)}</strong>)
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            disabled={mutating}
            onClick={() => setPreviewVersionId(null)}
          >
            {isEntryActive ? "Back to current" : "Back to selected version"}
          </Button>
        </div>
      ) : null}

      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          {showBackButton ? (
            <Button type="button" variant="ghost" size="sm" onClick={onBack} disabled={mutating} className="h-7 px-2 -ml-1">
              <ArrowLeft className="h-3.5 w-3.5" /> Back
            </Button>
          ) : null}
          <span className="text-xs text-muted-foreground">
            {displayedRecord.layer} · {displayedRecord.kind}
            {displayedRecord.entity ? ` · ${displayedRecord.entity}` : ""}
          </span>
          {displayedRecord.status !== "active" ? (
            <Badge variant="outline" className="text-xs">
              {displayedRecord.status}
            </Badge>
          ) : null}
        </div>

        {!editing && !isPreviewingOlder ? (
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => void handleCopy(displayedRecord)}
            >
              {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              Copy
            </Button>
            {detail.entry.status === "active" ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={onStartEdit}
                  disabled={mutating}
                >
                  <Edit3 className="h-3.5 w-3.5" /> Edit
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs text-destructive hover:text-destructive"
                  onClick={() =>
                    setForgetTarget({
                      id: detail.entry.id,
                      title: detail.entry.title,
                      generation: detail.memoryGeneration ?? latestGenerationRef.current,
                    })
                  }
                  disabled={mutating}
                >
                  <Trash2 className="h-3.5 w-3.5" /> Forget
                </Button>
              </>
            ) : null}
          </div>
        ) : null}
      </div>

      {editing ? (
        <form onSubmit={(e) => void handleEditSubmit(e)} className="space-y-3">
          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <label className="text-xs font-medium">Kind</label>
              <Select
                value={kind}
                onValueChange={(v) => handleKindChange(v as MemoryKind)}
                ariaLabel="Memory kind"
                options={[
                  { value: "note", label: "Note" },
                  { value: "handoff", label: "Handoff (episodic)" },
                ]}
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">Layer</label>
              <Select
                value={layer}
                onValueChange={(v) => handleLayerChange(v as MemoryLayer)}
                ariaLabel="Memory layer"
                disabled={kind === "handoff"}
                options={[
                  { value: "semantic", label: "Semantic" },
                  { value: "procedural", label: "Procedural" },
                  { value: "episodic", label: "Episodic" },
                  { value: "resource", label: "Resource" },
                ]}
              />
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="memory-edit-title" className="text-xs font-medium">
              Title
            </label>
            <Input
              id="memory-edit-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={160}
              required
              className="text-xs"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="memory-edit-content" className="text-xs font-medium">
              Content
            </label>
            <textarea
              id="memory-edit-content"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              rows={8}
              required
              className={TEXTAREA_CLS}
            />
          </div>

          <div className="grid sm:grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <label htmlFor="memory-edit-tags" className="text-xs font-medium">
                Tags
              </label>
              <Input
                id="memory-edit-tags"
                value={tagsText}
                onChange={(e) => setTagsText(e.target.value)}
                placeholder="tag1, tag2"
                className="text-xs"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="memory-edit-entity" className="text-xs font-medium">
                Entity
              </label>
              <Input
                id="memory-edit-entity"
                value={entity}
                onChange={(e) => setEntity(e.target.value)}
                maxLength={80}
                className="text-xs"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="memory-edit-source" className="text-xs font-medium">
              Where did it come from?
            </label>
            <Input
              id="memory-edit-source"
              value={sourceRef}
              onChange={(e) => setSourceRef(e.target.value)}
              maxLength={240}
              className="text-xs"
            />
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="outline" size="sm" onClick={onCancelEdit} disabled={mutating}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={mutating}>
              <Save className="h-3.5 w-3.5" />
              {mutating ? "Saving..." : "Save changes"}
            </Button>
          </div>
        </form>
      ) : (
        <div
          className={cn(
            "space-y-4 transition-opacity",
            isPreviewingOlder && "opacity-75 rounded-lg border border-dashed border-border p-3 bg-muted/20",
          )}
        >
          <div className="space-y-2">
            <h3 className="text-base font-semibold leading-snug text-foreground">
              {displayedRecord.title}
            </h3>
            <div className="whitespace-pre-wrap text-xs leading-relaxed text-foreground/90 rounded-lg border border-border bg-background/70 p-3">
              {displayedRecord.content}
            </div>
          </div>

          {displayedRecord.tags.length > 0 ? (
            <div className="flex items-center gap-1.5 flex-wrap">
              {displayedRecord.tags.map((tag) => (
                <Badge key={tag} variant="secondary" className="text-xs font-normal">
                  {tag}
                </Badge>
              ))}
            </div>
          ) : null}

          <div className="rounded-lg border border-border bg-background/50 p-3 space-y-1.5 text-xs">
            <div className="font-medium text-foreground">Where did it come from?</div>
            <div className="text-muted-foreground space-y-1">
              <div>
                Source:{" "}
                <span className="text-foreground font-mono">
                  {displayedRecord.sourceRef || "Saved directly"}
                </span>
              </div>
              <div className="flex items-center gap-3 flex-wrap">
                <span>Created {formatFullDate(displayedRecord.createdMs)}</span>
                <span>Updated {formatFullDate(displayedRecord.updatedMs)}</span>
                {displayedRecord.expiresMs !== null ? (
                  <span>Expires {formatFullDate(displayedRecord.expiresMs)}</span>
                ) : null}
              </div>
            </div>
          </div>

          <details
            open={versionsOpen || isPreviewingOlder}
            onToggle={(e) => setVersionsOpen(e.currentTarget.open)}
            className="rounded-lg border border-border bg-background/50 px-3 py-2 text-xs"
          >
            <summary className="cursor-pointer select-none font-medium text-foreground flex items-center gap-1.5">
              <History className="h-3.5 w-3.5 text-muted-foreground" />
              Versions ({totalVersions}
              {detail.historyTruncated ? "+" : ""})
            </summary>
            <div className="mt-2.5 space-y-1.5">
              {versions.map((v, idx) => {
                const isHead = idx === 0;
                const isViewing = isHead ? !isPreviewingOlder : previewVersionId === v.id;
                return (
                  <button
                    key={v.id}
                    type="button"
                    disabled={mutating}
                    onClick={() => {
                      if (isHead) {
                        setPreviewVersionId(null);
                      } else {
                        setPreviewVersionId(v.id);
                        setVersionsOpen(true);
                      }
                    }}
                    className={cn(
                      "w-full text-left rounded-md border px-2.5 py-1.5 transition-colors cursor-pointer flex items-center justify-between gap-2 disabled:opacity-60 disabled:cursor-not-allowed",
                      isViewing
                        ? "border-primary/60 bg-primary/10 text-foreground"
                        : "border-transparent hover:border-border hover:bg-secondary/40 text-muted-foreground",
                    )}
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-foreground truncate">
                        {formatVersionLabel(idx, true)}
                      </div>
                      <div className="text-xs text-muted-foreground truncate">
                        {v.title} · {formatFullDate(v.updatedMs)}
                      </div>
                    </div>
                    {isHead ? (
                      isEntryActive ? (
                        <Badge variant="success" className="text-xs shrink-0">
                          current
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="text-xs shrink-0">
                          {entryStatusLabel}
                        </Badge>
                      )
                    ) : null}
                  </button>
                );
              })}
            </div>
          </details>
        </div>
      )}

      <ConfirmDialog
        open={forgetTarget !== null}
        title={forgetTarget ? `Forget "${forgetTarget.title}"?` : "Forget this memory?"}
        description="Agents will stop recalling this memory in future chats. You can still inspect forgotten memories using the Status filter."
        confirmLabel="Forget"
        destructive
        onConfirm={() => {
          const target = forgetTarget;
          if (!target) return;
          return onForget(target.id, target.generation).then(() => undefined);
        }}
        onClose={() => setForgetTarget(null)}
      />
    </div>
  );
}
