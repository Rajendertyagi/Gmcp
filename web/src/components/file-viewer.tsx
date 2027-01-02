import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Copy,
  Check,
  WrapText,
  GitCompare,
  Table2,
  FileText,
  X,
  Save,
  RotateCcw,
  RefreshCw,
  Lock,
  Undo2,
  Redo2,
} from "lucide-react";
import { toast } from "sonner";
import {
  PierreFileEditor,
  type PierreEditorStatus,
  type PierreFileEditorHandle,
} from "@/components/code/PierreCodeView";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { fmtBytes } from "@/lib/utils";
import type { GitChangeFile } from "./file-tree";

function parseSimpleCsv(raw: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const line of lines) {
    if (!line && rows.length > 0) continue;
    rows.push(line.split(delimiter));
    if (rows.length >= 200) break;
  }
  return rows;
}


export function FileViewer({
  path,
  size,
  content,
  loadVersion = 0,
  editStateKey,
  isBinary,
  readOnlyReason,
  maxSaveBytes,
  maxJsonBodyBytes,
  gitChange,
  onSave,
  onReload,
  onViewDiff,
  onDirtyChange,
  onEditRevision,
  onClose,
}: {
  path: string;
  size?: number;
  content: string;
  loadVersion?: number;
  editStateKey?: string;
  isBinary?: boolean;
  readOnlyReason?: string | null;
  maxSaveBytes?: number;
  maxJsonBodyBytes?: number;
  gitChange?: GitChangeFile | undefined;
  onSave?: (nextContent: string, editEpoch?: number) => Promise<void>;
  onReload?: () => Promise<void>;
  onViewDiff?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onEditRevision?: () => void;
  onClose?: () => void;
}) {
  const [wrap, setWrap] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");
  const [draft, setDraft] = useState(content);
  const [saving, setSaving] = useState(false);
  const [resetGen, setResetGen] = useState(0);
  const [editorStatus, setEditorStatus] = useState<PierreEditorStatus | null>(null);
  const editorHandleRef = useRef<PierreFileEditorHandle | null>(null);
  const editEpochRef = useRef(0);
  const saveGenRef = useRef(0);
  const mountedRef = useRef(true);
  const lastLoadIdentityRef = useRef({ path, loadVersion });
  const onEditRevisionRef = useRef(onEditRevision);
  onEditRevisionRef.current = onEditRevision;

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      saveGenRef.current += 1;
    };
  }, []);

  const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
  const isCsv = ext === ".csv" || ext === ".tsv";
  const [csvMode, setCsvMode] = useState<"table" | "raw">("table");

  const effectiveReadOnlyReason = isBinary
    ? "Binary file"
    : readOnlyReason || (!onSave ? "Read-only" : null);
  const readOnly = Boolean(effectiveReadOnlyReason);
  const dirty = draft !== content;
  const jsonPayloadBytes = useMemo(() => {
    if (!dirty || !maxJsonBodyBytes) return 0;
    return new TextEncoder().encode(
      JSON.stringify({ path, content: draft, expectedSha256: "0".repeat(64) }),
    ).byteLength;
  }, [dirty, maxJsonBodyBytes, path, draft]);
  const exceedsJsonBodyLimit = Boolean(maxJsonBodyBytes && jsonPayloadBytes > maxJsonBodyBytes);
  const draftUtf8Bytes = useMemo(() => {
    if (!dirty || !maxSaveBytes) return 0;
    return new TextEncoder().encode(draft).byteLength;
  }, [dirty, maxSaveBytes, draft]);
  const exceedsSaveBytesHint = Boolean(maxSaveBytes && draftUtf8Bytes > maxSaveBytes);

  // Refs for stable callbacks inside Ctrl+S save handler
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const contentRef = useRef(content);
  contentRef.current = content;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const savingRef = useRef(saving);
  savingRef.current = saving;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;

  useEffect(() => {
    const prev = lastLoadIdentityRef.current;
    const fileOrLoadChanged = prev.path !== path || prev.loadVersion !== loadVersion;
    lastLoadIdentityRef.current = { path, loadVersion };
    if (fileOrLoadChanged) {
      saveGenRef.current += 1;
      editEpochRef.current += 1;
      setSaving(false);
      setDraft(content);
    } else if (draftRef.current === content) {
      setDraft(content);
    }
  }, [path, content, loadVersion]);


  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const csvRows = useMemo(
    () => (isCsv ? parseSimpleCsv(draft, ext === ".tsv" ? "\t" : ",") : []),
    [isCsv, draft, ext],
  );

  const handleDraftChange = (nextDraft: string) => {
    editEpochRef.current += 1;
    onEditRevisionRef.current?.();
    setDraft(nextDraft);
  };

  const triggerSave = async () => {
    if (!mountedRef.current || readOnlyRef.current || savingRef.current || !onSaveRef.current) return;
    if (draftRef.current === contentRef.current) return;
    if (exceedsJsonBodyLimit && maxJsonBodyBytes) {
      toast.error(`Save payload (${fmtBytes(jsonPayloadBytes)}) exceeds JSON body limit (${fmtBytes(maxJsonBodyBytes)}). Your draft is preserved.`);
      return;
    }
    const saveEpoch = editEpochRef.current;
    const thisSaveGen = ++saveGenRef.current;
    setSaving(true);
    try {
      await onSaveRef.current(draftRef.current, saveEpoch);
    } finally {
      if (mountedRef.current && saveGenRef.current === thisSaveGen) {
        setSaving(false);
      }
    }
  };

  const handleRevert = () => {
    editEpochRef.current += 1;
    onEditRevisionRef.current?.();
    setDraft(content);
    setResetGen((g) => g + 1);
  };

  const handleReload = async () => {
    if (!onReload) return;
    await onReload();
  };
  const copy = (text: string, key: string, label: string) => {
    void navigator.clipboard.writeText(text).then(
      () => {
        setCopiedKey(key);
        toast.success(label);
        setTimeout(() => setCopiedKey(""), 1200);
      },
      () => toast.error("Clipboard unavailable"),
    );
  };

  return (
    <div className="rounded-xl border border-border bg-background overflow-hidden flex flex-col h-full min-h-[420px]">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-secondary/40 px-3 py-2 text-xs flex-wrap shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-mono font-medium truncate">{path}</span>
          {size !== undefined ? (
            <span className="text-muted-foreground font-mono tabular-nums shrink-0">{fmtBytes(size)}</span>
          ) : null}
          {editorStatus && !(isCsv && csvMode === "table") ? (
            <span className="text-muted-foreground font-mono tabular-nums shrink-0">
              Ln {editorStatus.line}, Col {editorStatus.col}
            </span>
          ) : null}
          {gitChange ? (
            <Badge variant={gitChange.status === "D" ? "destructive" : gitChange.status === "M" ? "warning" : "success"}>
              {gitChange.status}
            </Badge>
          ) : null}
          {dirty ? (
            <Badge variant="warning" className="gap-1">
              <span className="h-1.5 w-1.5 rounded-full bg-warning" />
              Unsaved
            </Badge>
          ) : null}
          {effectiveReadOnlyReason ? (
            <Badge variant="outline" className="gap-1 text-muted-foreground">
              <Lock className="h-3 w-3" />
              {effectiveReadOnlyReason}
            </Badge>
          ) : null}
        </div>

        <div className="flex items-center gap-1 shrink-0 flex-wrap">
          {!readOnly ? (
            <>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                disabled={!editorStatus?.canUndo}
                onClick={() => editorHandleRef.current?.undo()}
                title="Undo (Ctrl+Z)"
              >
                <Undo2 className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                disabled={!editorStatus?.canRedo}
                onClick={() => editorHandleRef.current?.redo()}
                title="Redo (Ctrl+Y)"
              >
                <Redo2 className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant={dirty ? "default" : "outline"}
                size="sm"
                className="h-7 px-2.5 text-xs"
                disabled={!dirty || saving}
                onClick={() => void triggerSave()}
                title="Save changes (Ctrl+S)"
              >
                <Save className="h-3.5 w-3.5" />
                {saving ? "Saving..." : "Save"}
              </Button>
              {dirty ? (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={handleRevert}
                  title="Discard unsaved edits"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Revert
                </Button>
              ) : null}
            </>
          ) : null}
          {onReload ? (
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              onClick={() => void handleReload()}
              title="Reload from disk"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>
          ) : null}
          {isCsv ? (
            <>
              <Button
                variant={csvMode === "table" ? "secondary" : "ghost"}
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => setCsvMode("table")}
              >
                <Table2 className="h-3.5 w-3.5" /> Table
              </Button>
              <Button
                variant={csvMode === "raw" ? "secondary" : "ghost"}
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => setCsvMode("raw")}
              >
                <FileText className="h-3.5 w-3.5" /> Raw
              </Button>
            </>
          ) : null}
          {gitChange && onViewDiff ? (
            <Button variant="outline" size="sm" className="h-7 px-2 text-xs" onClick={onViewDiff}>
              <GitCompare className="h-3.5 w-3.5" /> View Diff
            </Button>
          ) : null}
          <Button
            variant={wrap ? "secondary" : "ghost"}
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => setWrap((w) => !w)}
            title="Toggle word wrap"
          >
            <WrapText className="h-3.5 w-3.5" />
          </Button>
          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => copy(path, "path", "Path copied")}>
            {copiedKey === "path" ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />} Path
          </Button>
          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => copy(draft, "body", "Content copied")}>
            {copiedKey === "body" ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />} Copy
          </Button>
          {onClose ? (
            <Button variant="ghost" size="icon" className="h-7 w-7" onClick={onClose} title="Close file">
              <X className="h-3.5 w-3.5" />
            </Button>
          ) : null}
        </div>
      </div>

      {dirty && (readOnly || exceedsJsonBodyLimit || exceedsSaveBytesHint) ? (
        <div className="flex items-center justify-between gap-2 border-b border-warning/30 bg-warning/10 px-3 py-1.5 text-xs text-warning shrink-0 flex-wrap">
          <span>
            {readOnly
              ? `Editor is now read-only (${effectiveReadOnlyReason}). Your unsaved draft is preserved.`
              : exceedsJsonBodyLimit && maxJsonBodyBytes
                ? `Draft payload (${fmtBytes(jsonPayloadBytes)}) exceeds request JSON body limit (${fmtBytes(maxJsonBodyBytes)}). Copy or trim before saving.`
                : `Draft size (${fmtBytes(draftUtf8Bytes)}) likely exceeds the ${fmtBytes(maxSaveBytes ?? 0)} save limit.`}
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              variant="outline"
              size="sm"
              className="h-6 px-2 text-xs"
              onClick={() => copy(draft, "draft", "Draft copied")}
            >
              Copy Draft
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-xs"
              onClick={handleRevert}
            >
              Discard Draft
            </Button>
          </div>
        </div>
      ) : null}

      <div className={isCsv && csvMode === "table" && csvRows.length > 0 ? "flex-1 min-h-0 overflow-auto" : "flex-1 min-h-0 overflow-hidden"}>
        {isBinary ? (
          <div className="flex h-full min-h-[260px] flex-col items-center justify-center p-6 text-center text-xs text-muted-foreground gap-1.5">
            <Lock className="h-5 w-5 text-muted-foreground/70" />
            <div className="font-medium text-foreground">Binary file</div>
            <p>Binary files cannot be edited or rendered as text here.</p>
          </div>
        ) : (
          <>
            {isCsv && csvMode === "table" && csvRows.length > 0 ? (
              <table className="w-full text-xs font-mono border-collapse">
                <thead className="sticky top-0 bg-secondary/90 backdrop-blur-xs">
                  <tr>
                    {csvRows[0]!.map((cell, i) => (
                      <th key={i} className="border-b border-r border-border px-2.5 py-1.5 text-left font-semibold">
                        {cell}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {csvRows.slice(1).map((row, ri) => (
                    <tr key={ri} className="border-b border-border/50 hover:bg-secondary/20">
                      {row.map((cell, ci) => (
                        <td key={ci} className="border-r border-border/40 px-2.5 py-1 whitespace-nowrap">
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : null}
            <PierreFileEditor
              filePath={path}
              content={dirty ? draft : content}
              readOnly={readOnly}
              wrap={wrap}
              resetKey={`${path}:${loadVersion}:${resetGen}`}
              editStateKey={editStateKey ? `${editStateKey}:${resetGen}` : undefined}
              editorRef={editorHandleRef}
              onChange={handleDraftChange}
              onSaveShortcut={() => void triggerSave()}
              onStatusChange={setEditorStatus}
              className={isCsv && csvMode === "table" && csvRows.length > 0 ? "hidden" : undefined}
            />
          </>
        )}
      </div>
    </div>
  );
}
