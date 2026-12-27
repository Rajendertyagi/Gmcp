import { useEffect, useMemo, useRef, useState } from "react";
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
} from "lucide-react";
import { toast } from "sonner";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
  dropCursor,
  highlightSpecialChars,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  bracketMatching,
  defaultHighlightStyle,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { oneDark } from "@codemirror/theme-one-dark";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { sql } from "@codemirror/lang-sql";
import { yaml } from "@codemirror/lang-yaml";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useTheme } from "@/lib/theme";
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

function languageExtensionForPath(filePath: string): Extension {
  const lower = filePath.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const ext = dot >= 0 ? lower.slice(dot) : "";
  switch (ext) {
    case ".ts":
    case ".mts":
    case ".cts":
      return javascript({ typescript: true });
    case ".tsx":
      return javascript({ typescript: true, jsx: true });
    case ".js":
    case ".mjs":
    case ".cjs":
      return javascript();
    case ".jsx":
      return javascript({ jsx: true });
    case ".json":
    case ".jsonc":
      return json();
    case ".html":
    case ".htm":
    case ".svg":
    case ".xml":
      return html();
    case ".css":
    case ".scss":
      return css();
    case ".md":
    case ".mdx":
      return markdown();
    case ".py":
    case ".pyw":
      return python();
    case ".rs":
      return rust();
    case ".sql":
      return sql();
    case ".yml":
    case ".yaml":
      return yaml();
    default:
      return [];
  }
}

const baseEditorTheme = EditorView.theme({
  "&": {
    height: "100%",
    fontSize: "13px",
    fontFamily: "var(--font-mono)",
    backgroundColor: "transparent",
  },
  ".cm-scroller": {
    overflow: "auto",
    fontFamily: "var(--font-mono)",
    lineHeight: "1.55",
  },
  ".cm-gutters": {
    borderRight: "1px solid var(--border)",
    backgroundColor: "color-mix(in oklch, var(--secondary) 45%, transparent)",
    color: "var(--muted-foreground)",
    fontVariantNumeric: "tabular-nums",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "color-mix(in oklch, var(--accent) 70%, transparent)",
  },
  ".cm-content": {
    padding: "8px 0",
  },
  "&.cm-focused": {
    outline: "none",
  },
});

const darkThemeExtension: Extension = [
  oneDark,
  EditorView.theme(
    {
      "&": { color: "var(--foreground)", backgroundColor: "var(--background)" },
      ".cm-gutters": {
        borderRight: "1px solid var(--border)",
        backgroundColor: "color-mix(in oklch, var(--secondary) 45%, transparent)",
        color: "var(--muted-foreground)",
      },
      ".cm-activeLine": { backgroundColor: "color-mix(in oklch, var(--accent) 45%, transparent)" },
      ".cm-activeLineGutter": { backgroundColor: "color-mix(in oklch, var(--accent) 70%, transparent)" },
      ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
        backgroundColor: "color-mix(in oklch, var(--primary) 25%, transparent)",
      },
    },
    { dark: true },
  ),
];

const lightThemeExtension: Extension = [
  syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
  EditorView.theme(
    {
      "&": { color: "var(--foreground)", backgroundColor: "var(--background)" },
      ".cm-activeLine": { backgroundColor: "color-mix(in oklch, var(--accent) 45%, transparent)" },
    },
    { dark: false },
  ),
];

export function FileViewer({
  path,
  size,
  content,
  isBinary,
  readOnlyReason,
  gitChange,
  onSave,
  onReload,
  onViewDiff,
  onDirtyChange,
  onClose,
}: {
  path: string;
  size?: number;
  content: string;
  isBinary?: boolean;
  readOnlyReason?: string | null;
  gitChange?: GitChangeFile | undefined;
  onSave?: (nextContent: string) => Promise<void>;
  onReload?: () => Promise<void>;
  onViewDiff?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onClose?: () => void;
}) {
  const { theme } = useTheme();
  const [wrap, setWrap] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");
  const [draft, setDraft] = useState(content);
  const [saving, setSaving] = useState(false);

  const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
  const isCsv = ext === ".csv" || ext === ".tsv";
  const [csvMode, setCsvMode] = useState<"table" | "raw">("table");

  const effectiveReadOnlyReason = isBinary
    ? "Binary file"
    : readOnlyReason || (!onSave ? "Read-only" : null);
  const readOnly = Boolean(effectiveReadOnlyReason);
  const dirty = !readOnly && draft !== content;

  useEffect(() => {
    setDraft(content);
  }, [path, content]);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const csvRows = useMemo(
    () => (isCsv ? parseSimpleCsv(draft, ext === ".tsv" ? "\t" : ",") : []),
    [isCsv, draft, ext],
  );

  // Refs for stable callbacks inside CodeMirror keymap/listener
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

  const triggerSave = async () => {
    if (readOnlyRef.current || savingRef.current || !onSaveRef.current) return;
    if (draftRef.current === contentRef.current) return;
    setSaving(true);
    try {
      await onSaveRef.current(draftRef.current);
    } finally {
      setSaving(false);
    }
  };

  const triggerSaveRef = useRef(triggerSave);
  triggerSaveRef.current = triggerSave;

  // CodeMirror 6 instance & compartments
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const langComp = useRef(new Compartment());
  const themeComp = useRef(new Compartment());
  const wrapComp = useRef(new Compartment());
  const readOnlyComp = useRef(new Compartment());

  const showEditor = !isBinary && !(isCsv && csvMode === "table");

  useEffect(() => {
    if (!showEditor || !hostRef.current) return;

    const state = EditorState.create({
      doc: draftRef.current,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        history(),
        foldGutter(),
        drawSelection(),
        dropCursor(),
        indentOnInput(),
        bracketMatching(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              void triggerSaveRef.current();
              return true;
            },
          },
          indentWithTab,
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
          ...foldKeymap,
        ]),
        baseEditorTheme,
        langComp.current.of(languageExtensionForPath(path)),
        themeComp.current.of(theme === "dark" ? darkThemeExtension : lightThemeExtension),
        wrapComp.current.of(wrap ? EditorView.lineWrapping : []),
        readOnlyComp.current.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            setDraft(update.state.doc.toString());
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Recreate cleanly only when switching files or toggling table/raw view
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, showEditor]);

  // Keep external reloads / reverts synced into the editor
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const cur = view.state.doc.toString();
    if (cur !== draft) {
      view.dispatch({
        changes: { from: 0, to: cur.length, insert: draft },
      });
    }
  }, [draft]);

  // Reconfigure theme, wrap, language, readOnly live without losing cursor/scroll
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: [
        themeComp.current.reconfigure(theme === "dark" ? darkThemeExtension : lightThemeExtension),
        wrapComp.current.reconfigure(wrap ? EditorView.lineWrapping : []),
        langComp.current.reconfigure(languageExtensionForPath(path)),
        readOnlyComp.current.reconfigure([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
      ],
    });
  }, [theme, wrap, path, readOnly]);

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
                  onClick={() => setDraft(content)}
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
              onClick={() => void onReload()}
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

      <div className="flex-1 min-h-0 overflow-auto">
        {isBinary ? (
          <div className="flex h-full min-h-[260px] flex-col items-center justify-center p-6 text-center text-xs text-muted-foreground gap-1.5">
            <Lock className="h-5 w-5 text-muted-foreground/70" />
            <div className="font-medium text-foreground">Binary file</div>
            <p>Binary files cannot be edited or rendered as text here.</p>
          </div>
        ) : isCsv && csvMode === "table" && csvRows.length > 0 ? (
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
        ) : (
          <div ref={hostRef} className="h-full min-h-[380px]" />
        )}
      </div>
    </div>
  );
}
