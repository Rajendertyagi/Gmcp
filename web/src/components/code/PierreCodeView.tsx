import { Component, type MutableRefObject, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  parsePatchFiles,
  UnresolvedFile,
  type FileDiffContentsLoader,
  type UnresolvedFileOptions,
} from "@pierre/diffs";
import { Editor, type EditorKeymap, type EditorOptions } from "@pierre/diffs/edit";
import {
  EditProvider,
  File,
  PatchDiff,
  Virtualizer,
  type EditorFactory,
  type FileDiffEditChangeHandler,
  type FileDiffEditCompleteHandler,
  type FileDiffOptions,
  type FileEditChangeHandler,
  type FileEditCompleteHandler,
  type FileOptions,
} from "@pierre/diffs/react";
import { AlignJustify, Check, Columns2, Copy, Pencil, Redo2, Save, Undo2, WrapText, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

function countDiffStats(patch: string): { additions: number; deletions: number } {
  if (!patch) return { additions: 0, deletions: 0 };
  try {
    let additions = 0;
    let deletions = 0;
    for (const parsed of parsePatchFiles(patch)) {
      for (const file of parsed.files) {
        for (const hunk of file.hunks) {
          additions += hunk.additionLines;
          deletions += hunk.deletionLines;
        }
      }
    }
    return { additions, deletions };
  } catch {
    return { additions: 0, deletions: 0 };
  }
}

function normalizePatch(diff: string, fileName?: string): string {
  const trimmed = diff.trim();
  if (!trimmed) return "";
  if (/^diff --git /m.test(trimmed)) return diff;
  const safeName = (fileName || "file.txt").replace(/[\r\n]/g, "").trim() || "file.txt";
  if (/^--- /m.test(trimmed) && /^\+\+\+ /m.test(trimmed)) {
    return `diff --git a/${safeName} b/${safeName}\n${diff}`;
  }
  if (/^@@ /m.test(trimmed)) {
    return `diff --git a/${safeName} b/${safeName}\n--- a/${safeName}\n+++ b/${safeName}\n${diff}`;
  }
  return "";
}

class PierreErrorBoundary extends Component<
  { fallback: ReactNode; resetKey: string; children: ReactNode },
  { hasError: boolean }
> {
  override state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  override componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }

  override render() {
    if (this.state.hasError) return this.props.fallback;
    return this.props.children;
  }
}

const createPierreEditor: EditorFactory<undefined, undefined> = (editorType, options, editStateKey) =>
  new Editor(editorType, options, editStateKey);

const PIERRE_WINDOWS_KEYMAP: EditorKeymap = [
  {
    platform: "windows",
    bindings: {
      "ctrl+h": "openSearchReplacePanel",
    },
  },
];

const PIERRE_THEME_BLEND_CSS = ":host { --diffs-bg: var(--background); --diffs-fg: var(--foreground); }";

export interface PierreEditorStatus {
  canUndo: boolean;
  canRedo: boolean;
  line: number;
  col: number;
}

export interface PierreDiffViewProps {
  diff: string;
  title?: string;
  filePath?: string;
  className?: string;
  fullFile?: boolean;
  onToggleFullFile?: () => void;
  defaultMode?: "unified" | "split";
  editable?: boolean;
  loadDiffFiles?: FileDiffContentsLoader;
  editStateKey?: string;
  onBeforeStartEdit?: () => Promise<void> | void;
  onSaveInlineEdit?: (nextContent: string) => Promise<boolean>;
}

export function PierreDiffView({
  diff,
  title,
  filePath,
  className,
  fullFile,
  onToggleFullFile,
  defaultMode = "unified",
  editable = false,
  loadDiffFiles,
  editStateKey,
  onBeforeStartEdit,
  onSaveInlineEdit,
}: PierreDiffViewProps) {
  const { theme } = useTheme();
  const [mode, setMode] = useState<"unified" | "split">(defaultMode);
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [preparingEdit, setPreparingEdit] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [sessionGen, setSessionGen] = useState(0);
  const [editorStatus, setEditorStatus] = useState<PierreEditorStatus | null>(null);

  const activeEditorRef = useRef<Editor<"file-diff", undefined, undefined> | null>(null);
  const draftContentRef = useRef<string | null>(null);
  const acceptNextCompleteRef = useRef(false);
  const lastStatusRef = useRef<PierreEditorStatus | null>(null);
  const loadDiffFilesRef = useRef(loadDiffFiles);
  loadDiffFilesRef.current = loadDiffFiles;
  const onBeforeStartEditRef = useRef(onBeforeStartEdit);
  onBeforeStartEditRef.current = onBeforeStartEdit;
  const onSaveInlineEditRef = useRef(onSaveInlineEdit);
  onSaveInlineEditRef.current = onSaveInlineEdit;

  const normalizedPatch = useMemo(() => normalizePatch(diff, filePath ?? title), [diff, filePath, title]);
  const stats = useMemo(() => countDiffStats(normalizedPatch), [normalizedPatch]);

  const emitStatus = useCallback((editor: Editor<"file-diff", undefined, undefined> | null) => {
    if (!editor) {
      if (lastStatusRef.current !== null) {
        lastStatusRef.current = null;
        setEditorStatus(null);
      }
      return;
    }
    const sel = editor.getViewState().selections?.[0];
    const next: PierreEditorStatus = {
      canUndo: editor.canUndo,
      canRedo: editor.canRedo,
      line: (sel?.end.line ?? 0) + 1,
      col: (sel?.end.character ?? 0) + 1,
    };
    const prev = lastStatusRef.current;
    if (
      prev &&
      prev.canUndo === next.canUndo &&
      prev.canRedo === next.canRedo &&
      prev.line === next.line &&
      prev.col === next.col
    ) {
      return;
    }
    lastStatusRef.current = next;
    setEditorStatus(next);
  }, []);

  useEffect(() => {
    if (!editable && isEditing) {
      acceptNextCompleteRef.current = false;
      setIsEditing(false);
      setIsDirty(false);
      draftContentRef.current = null;
      activeEditorRef.current = null;
      emitStatus(null);
    }
  }, [editable, isEditing, emitStatus]);

  useEffect(() => {
    if (!isEditing) {
      activeEditorRef.current = null;
      emitStatus(null);
    }
  }, [isEditing, emitStatus]);

  const stableLoadDiffFiles = useMemo<FileDiffContentsLoader | undefined>(
    () => (loadDiffFiles ? (fd) => loadDiffFilesRef.current!(fd) : undefined),
    [Boolean(loadDiffFiles)],
  );

  const options = useMemo<FileDiffOptions<undefined, undefined>>(
    () => ({
      preferredHighlighter: "highlights",
      theme: { dark: "pierre-dark", light: "pierre-light" },
      themeType: theme,
      diffStyle: mode,
      overflow: wrap ? "wrap" : "scroll",
      disableFileHeader: true,
      hunkSeparators: "line-info",
      lineDiffType: "word-alt",
      diffIndicators: "bars",
      unsafeCSS: PIERRE_THEME_BLEND_CSS,
      ...(stableLoadDiffFiles ? { loadDiffFiles: stableLoadDiffFiles } : {}),
    }),
    [theme, mode, wrap, stableLoadDiffFiles],
  );

  const editorOptions = useMemo<EditorOptions<"file-diff", undefined, undefined>>(
    () => ({
      matchBrackets: true,
      autoSurround: "default",
      roundedSelection: true,
      searchPanel: "editor",
      ownsVerticalViewport: true,
      keymap: PIERRE_WINDOWS_KEYMAP,
      onAttach: (editor) => {
        activeEditorRef.current = editor;
        emitStatus(editor);
      },
      onRender: () => {
        if (activeEditorRef.current) emitStatus(activeEditorRef.current);
      },
    }),
    [emitStatus],
  );

  const handleEditChange = useCallback<FileDiffEditChangeHandler<undefined, undefined>>(
    (event) => {
      activeEditorRef.current = event.editor;
      draftContentRef.current = event.file.contents;
      setIsDirty(true);
      emitStatus(event.editor);
    },
    [emitStatus],
  );

  const handleEditComplete = useCallback<FileDiffEditCompleteHandler<undefined, undefined>>(() => {
    if (acceptNextCompleteRef.current) {
      acceptNextCompleteRef.current = false;
      return "accept";
    }
    return "reject";
  }, []);

  const syncCursorStatus = useCallback(() => {
    if (activeEditorRef.current) emitStatus(activeEditorRef.current);
  }, [emitStatus]);

  const startEditing = useCallback(async () => {
    if (!editable || isEditing || preparingEdit) return;
    setPreparingEdit(true);
    try {
      await onBeforeStartEditRef.current?.();
      draftContentRef.current = null;
      setIsDirty(false);
      setIsEditing(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Unable to start inline edit");
    } finally {
      setPreparingEdit(false);
    }
  }, [editable, isEditing, preparingEdit]);

  const cancelEditing = useCallback(() => {
    acceptNextCompleteRef.current = false;
    draftContentRef.current = null;
    setIsDirty(false);
    setIsEditing(false);
    setSessionGen((g) => g + 1);
    activeEditorRef.current = null;
    emitStatus(null);
  }, [emitStatus]);

  const saveEditing = useCallback(async () => {
    if (!isEditing || !isDirty || saving || draftContentRef.current === null || !onSaveInlineEditRef.current) {
      return;
    }
    setSaving(true);
    try {
      const ok = await onSaveInlineEditRef.current(draftContentRef.current);
      if (ok) {
        acceptNextCompleteRef.current = true;
        draftContentRef.current = null;
        setIsDirty(false);
        setIsEditing(false);
        setSessionGen((g) => g + 1);
        activeEditorRef.current = null;
        emitStatus(null);
      }
    } finally {
      setSaving(false);
    }
  }, [isEditing, isDirty, saving, emitStatus]);

  const copyDiff = useCallback(() => {
    void navigator.clipboard.writeText(diff).then(
      () => {
        setCopied(true);
        toast.success("Diff copied");
        setTimeout(() => setCopied(false), 1200);
      },
      () => toast.error("Clipboard unavailable"),
    );
  }, [diff]);

  if (!diff.trim()) {
    return (
      <div className="rounded-lg border border-border bg-background p-4 text-xs text-muted-foreground">
        No diff content.
      </div>
    );
  }

  const plainFallback = (
    <pre
      className={cn(
        "p-3 font-mono text-xs leading-5 text-foreground",
        wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre",
      )}
    >
      {diff}
    </pre>
  );

  const patchElement = (
    <PatchDiff
      patch={normalizedPatch}
      options={options}
      editorOptions={editable ? editorOptions : undefined}
      editStateKey={editable && editStateKey ? `${editStateKey}:${sessionGen}` : undefined}
      edit={editable && isEditing}
      onEditChange={editable ? handleEditChange : undefined}
      onEditComplete={editable ? handleEditComplete : undefined}
      disableWorkerPool
    />
  );

  return (
    <div
      className="rounded-lg border border-border bg-background overflow-hidden"
      onKeyDown={(e) => {
        if (isEditing && (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "s") {
          e.preventDefault();
          void saveEditing();
        }
      }}
      onKeyUp={isEditing ? syncCursorStatus : undefined}
      onMouseUp={isEditing ? syncCursorStatus : undefined}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border bg-secondary/40 px-3 py-1.5 text-xs flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          {title ? <span className="font-mono font-medium truncate">{title}</span> : null}
          <span className="text-success font-mono tabular-nums">+{stats.additions}</span>
          <span className="text-destructive font-mono tabular-nums">-{stats.deletions}</span>
          {isEditing && editorStatus ? (
            <span className="font-mono text-muted-foreground tabular-nums">
              Ln {editorStatus.line}, Col {editorStatus.col}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1 shrink-0 flex-wrap">
          {editable ? (
            isEditing ? (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-1.5 text-xs"
                  disabled={!editorStatus?.canUndo || saving}
                  onClick={() => {
                    const ed = activeEditorRef.current;
                    if (!ed) return;
                    ed.undo();
                    emitStatus(ed);
                  }}
                  title="Undo (Ctrl+Z)"
                >
                  <Undo2 className="h-3.5 w-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-1.5 text-xs"
                  disabled={!editorStatus?.canRedo || saving}
                  onClick={() => {
                    const ed = activeEditorRef.current;
                    if (!ed) return;
                    ed.redo();
                    emitStatus(ed);
                  }}
                  title="Redo (Ctrl+Shift+Z)"
                >
                  <Redo2 className="h-3.5 w-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  disabled={saving}
                  onClick={cancelEditing}
                  title="Cancel inline edits"
                >
                  <X className="h-3.5 w-3.5" /> Cancel
                </Button>
                <Button
                  variant="default"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  disabled={!isDirty || saving}
                  onClick={() => void saveEditing()}
                  title="Save changes to disk (Ctrl+S)"
                >
                  <Save className="h-3.5 w-3.5" /> {saving ? "Saving..." : "Save"}
                </Button>
              </>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                className="h-7 px-2 text-xs"
                disabled={preparingEdit}
                onClick={() => void startEditing()}
                title="Edit this file directly inside the diff"
              >
                <Pencil className="h-3.5 w-3.5" /> {preparingEdit ? "Loading..." : "Edit inline"}
              </Button>
            )
          ) : null}
          <Button
            variant={mode === "unified" ? "secondary" : "ghost"}
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => setMode("unified")}
          >
            <AlignJustify className="h-3.5 w-3.5" /> Unified
          </Button>
          <Button
            variant={mode === "split" ? "secondary" : "ghost"}
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => setMode("split")}
          >
            <Columns2 className="h-3.5 w-3.5" /> Split
          </Button>
          {onToggleFullFile && !isEditing ? (
            <Button
              variant={fullFile ? "secondary" : "ghost"}
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={onToggleFullFile}
              title={fullFile ? "Show changed hunks only" : "Expand full file context"}
            >
              {fullFile ? "Changes only" : "Full file"}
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
          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={copyDiff} title="Copy diff">
            {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
          </Button>
        </div>
      </div>

      {normalizedPatch ? (
        editable ? (
          <PierreErrorBoundary
            fallback={plainFallback}
            resetKey={`${normalizedPatch.length}:${mode}:${theme}:${isEditing ? "edit" : "view"}:${sessionGen}`}
          >
            <EditProvider createEditor={createPierreEditor}>
              <Virtualizer className={cn("pierre-host overflow-auto max-h-130", className)} contentClassName="min-h-full">
                {patchElement}
              </Virtualizer>
            </EditProvider>
          </PierreErrorBoundary>
        ) : (
          <div className={cn("pierre-host overflow-auto max-h-130", className)}>
            <PierreErrorBoundary fallback={plainFallback} resetKey={`${normalizedPatch.length}:${mode}:${theme}`}>
              {patchElement}
            </PierreErrorBoundary>
          </div>
        )
      ) : (
        <div className={cn("pierre-host overflow-auto max-h-130", className)}>{plainFallback}</div>
      )}
    </div>
  );
}

export interface PierreConflictViewProps {
  filePath: string;
  contents: string;
  resetKey?: string;
  onResolved: (nextContents: string) => void;
  className?: string;
}

export function PierreConflictView({
  filePath,
  contents,
  resetKey,
  onResolved,
  className,
}: PierreConflictViewProps) {
  const { theme } = useTheme();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const instanceRef = useRef<UnresolvedFile | null>(null);
  const onResolvedRef = useRef(onResolved);
  const contentsRef = useRef(contents);
  const themeRef = useRef(theme);
  const [renderFailed, setRenderFailed] = useState(false);

  onResolvedRef.current = onResolved;
  contentsRef.current = contents;
  themeRef.current = theme;

  const buildOptions = useCallback(
    (themeType: "dark" | "light"): UnresolvedFileOptions<undefined> => ({
      preferredHighlighter: "highlights",
      theme: { dark: "pierre-dark", light: "pierre-light" },
      themeType,
      overflow: "scroll",
      disableFileHeader: true,
      mergeConflictActionsType: "default",
      onMergeConflictResolve: (resolvedFile) => {
        onResolvedRef.current(resolvedFile.contents);
      },
    }),
    [],
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    setRenderFailed(false);
    let instance: UnresolvedFile | null = null;
    try {
      instance = new UnresolvedFile(buildOptions(themeRef.current));
      instance.render({
        file: { name: filePath, contents: contentsRef.current },
        containerWrapper: container,
      });
      instanceRef.current = instance;
    } catch {
      setRenderFailed(true);
    }
    return () => {
      instance?.cleanUp();
      instanceRef.current = null;
    };
  }, [filePath, resetKey, buildOptions]);

  useEffect(() => {
    const instance = instanceRef.current;
    if (!instance || instance.options.themeType === theme) return;
    instance.setOptions(buildOptions(theme));
    instance.rerender();
  }, [theme, buildOptions]);

  return (
    <div className={cn("pierre-host rounded-lg border border-border bg-background overflow-auto max-h-130", className)}>
      {renderFailed ? (
        <pre className="p-3 font-mono text-xs whitespace-pre">{contents}</pre>
      ) : (
        <div ref={containerRef} />
      )}
    </div>
  );
}



export interface PierreFileEditorHandle {
  undo: () => void;
  redo: () => void;
  focus: () => void;
}

export interface PierreFileEditorProps {
  filePath: string;
  content: string;
  readOnly?: boolean;
  wrap?: boolean;
  resetKey?: string;
  editStateKey?: string;
  editorRef?: MutableRefObject<PierreFileEditorHandle | null>;
  onChange?: (nextContent: string) => void;
  onSaveShortcut?: () => void;
  onStatusChange?: (status: PierreEditorStatus | null) => void;
  className?: string;
}

export function PierreFileEditor({
  filePath,
  content,
  readOnly = false,
  wrap = false,
  resetKey,
  editStateKey,
  editorRef,
  onChange,
  onSaveShortcut,
  onStatusChange,
  className,
}: PierreFileEditorProps) {
  const { theme } = useTheme();
  const activeEditorRef = useRef<Editor<"file", undefined, undefined> | null>(null);
  const lastStatusRef = useRef<PierreEditorStatus | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveShortcutRef = useRef(onSaveShortcut);
  onSaveShortcutRef.current = onSaveShortcut;
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  const emitStatus = useCallback((editor: Editor<"file", undefined, undefined> | null) => {
    if (!editor) {
      if (lastStatusRef.current !== null) {
        lastStatusRef.current = null;
        onStatusChangeRef.current?.(null);
      }
      return;
    }
    const sel = editor.getViewState().selections?.[0];
    const next: PierreEditorStatus = {
      canUndo: editor.canUndo,
      canRedo: editor.canRedo,
      line: (sel?.end.line ?? 0) + 1,
      col: (sel?.end.character ?? 0) + 1,
    };
    const prev = lastStatusRef.current;
    if (
      prev &&
      prev.canUndo === next.canUndo &&
      prev.canRedo === next.canRedo &&
      prev.line === next.line &&
      prev.col === next.col
    ) {
      return;
    }
    lastStatusRef.current = next;
    onStatusChangeRef.current?.(next);
  }, []);

  useEffect(() => {
    if (!editorRef) return;
    editorRef.current = {
      undo: () => {
        const ed = activeEditorRef.current;
        if (!ed) return;
        ed.undo();
        emitStatus(ed);
      },
      redo: () => {
        const ed = activeEditorRef.current;
        if (!ed) return;
        ed.redo();
        emitStatus(ed);
      },
      focus: () => {
        activeEditorRef.current?.focus();
      },
    };
    return () => {
      editorRef.current = null;
    };
  }, [editorRef, emitStatus]);

  useEffect(() => {
    if (readOnly) {
      activeEditorRef.current = null;
      emitStatus(null);
    }
  }, [readOnly, emitStatus]);

  useEffect(() => {
    activeEditorRef.current = null;
    emitStatus(null);
  }, [resetKey, filePath, emitStatus]);

  const file = useMemo(() => ({ name: filePath, contents: content }), [filePath, content]);

  const options = useMemo<FileOptions<undefined, undefined>>(
    () => ({
      preferredHighlighter: "highlights",
      theme: { dark: "pierre-dark", light: "pierre-light" },
      themeType: theme,
      overflow: wrap ? "wrap" : "scroll",
      disableFileHeader: true,
      disableLineNumbers: false,
      unsafeCSS: PIERRE_THEME_BLEND_CSS,
    }),
    [theme, wrap],
  );

  const editorOptions = useMemo<EditorOptions<"file", undefined, undefined>>(
    () => ({
      matchBrackets: true,
      autoSurround: "default",
      roundedSelection: true,
      searchPanel: "editor",
      ownsVerticalViewport: true,
      keymap: PIERRE_WINDOWS_KEYMAP,
      onAttach: (editor) => {
        activeEditorRef.current = editor;
        emitStatus(editor);
      },
      onRender: () => {
        if (activeEditorRef.current) emitStatus(activeEditorRef.current);
      },
    }),
    [emitStatus],
  );

  const handleEditChange = useCallback<FileEditChangeHandler<undefined, undefined>>(
    (event) => {
      activeEditorRef.current = event.editor;
      onChangeRef.current?.(event.file.contents);
      emitStatus(event.editor);
    },
    [emitStatus],
  );

  const handleEditComplete = useCallback<FileEditCompleteHandler<undefined, undefined>>(() => "reject", []);

  const syncCursorStatus = useCallback(() => {
    if (activeEditorRef.current) emitStatus(activeEditorRef.current);
  }, [emitStatus]);

  const instanceKey = resetKey ?? filePath;

  const fallback = readOnly ? (
    <pre
      className={cn(
        "h-full overflow-auto p-3 font-mono text-xs leading-5 text-foreground",
        wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre",
      )}
    >
      {content}
    </pre>
  ) : (
    <textarea
      key={instanceKey}
      className="h-full min-h-96 w-full resize-none bg-background p-3 font-mono text-xs leading-5 text-foreground focus:outline-none"
      defaultValue={content}
      onChange={(e) => onChangeRef.current?.(e.target.value)}
      spellCheck={false}
    />
  );

  return (
    <div
      className={cn("pierre-editor-host h-full min-h-96 overflow-hidden", className)}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "s") {
          e.preventDefault();
          onSaveShortcutRef.current?.();
        }
      }}
      onKeyUp={syncCursorStatus}
      onMouseUp={syncCursorStatus}
    >
      <PierreErrorBoundary
        fallback={fallback}
        resetKey={`${filePath}:${resetKey ?? ""}:${readOnly ? "ro" : "rw"}:${theme}`}
      >
        <EditProvider createEditor={createPierreEditor}>
          <Virtualizer className="h-full overflow-auto" contentClassName="min-h-full">
            <File
              key={instanceKey}
              file={file}
              options={options}
              editorOptions={editorOptions}
              editStateKey={editStateKey}
              edit={!readOnly}
              disableWorkerPool
              onEditChange={handleEditChange}
              onEditComplete={handleEditComplete}
            />
          </Virtualizer>
        </EditProvider>
      </PierreErrorBoundary>
    </div>
  );
}
