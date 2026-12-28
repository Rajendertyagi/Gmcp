import { Component, type ReactNode, useCallback, useMemo, useState } from "react";
import { PatchDiff, UnresolvedFile, type FileDiffOptions, type UnresolvedFileReactOptions } from "@pierre/diffs/react";
import { AlignJustify, Check, Columns2, Copy, WrapText } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

function countDiffStats(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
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

export interface PierreDiffViewProps {
  diff: string;
  title?: string;
  filePath?: string;
  className?: string;
  fullFile?: boolean;
  onToggleFullFile?: () => void;
  defaultMode?: "unified" | "split";
}

export function PierreDiffView({
  diff,
  title,
  filePath,
  className,
  fullFile,
  onToggleFullFile,
  defaultMode = "unified",
}: PierreDiffViewProps) {
  const { theme } = useTheme();
  const [mode, setMode] = useState<"unified" | "split">(defaultMode);
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);

  const stats = useMemo(() => countDiffStats(diff), [diff]);
  const normalizedPatch = useMemo(() => normalizePatch(diff, filePath ?? title), [diff, filePath, title]);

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
    }),
    [theme, mode, wrap],
  );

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

  return (
    <div className="rounded-lg border border-border bg-background overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-secondary/40 px-3 py-1.5 text-xs flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          {title ? <span className="font-mono font-medium truncate">{title}</span> : null}
          <span className="text-success font-mono tabular-nums">+{stats.additions}</span>
          <span className="text-destructive font-mono tabular-nums">-{stats.deletions}</span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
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
          {onToggleFullFile ? (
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

      <div className={cn("pierre-host overflow-auto max-h-130", className)}>
        {normalizedPatch ? (
          <PierreErrorBoundary fallback={plainFallback} resetKey={`${normalizedPatch.length}:${mode}:${theme}`}>
            <PatchDiff patch={normalizedPatch} options={options} disableWorkerPool />
          </PierreErrorBoundary>
        ) : (
          plainFallback
        )}
      </div>
    </div>
  );
}

export interface PierreConflictViewProps {
  filePath: string;
  contents: string;
  onResolved: (nextContents: string) => void;
  className?: string;
}

export function PierreConflictView({
  filePath,
  contents,
  onResolved,
  className,
}: PierreConflictViewProps) {
  const { theme } = useTheme();

  const file = useMemo(() => ({ name: filePath, contents }), [filePath, contents]);

  const options = useMemo<UnresolvedFileReactOptions<undefined>>(
    () => ({
      preferredHighlighter: "highlights",
      theme: { dark: "pierre-dark", light: "pierre-light" },
      themeType: theme,
      overflow: "scroll",
      disableFileHeader: true,
      mergeConflictActionsType: "custom",
    }),
    [theme],
  );

  const renderMergeConflictUtility = useCallback(
    (
      action: { conflictIndex: number },
      getInstance: () => { resolveConflict: (idx: number, res: "current" | "incoming" | "both") => { file: { contents: string } } | undefined } | undefined,
    ) => {
      const apply = (choice: "current" | "incoming" | "both") => {
        const res = getInstance()?.resolveConflict(action.conflictIndex, choice);
        if (res?.file?.contents !== undefined) {
          onResolved(res.file.contents);
        }
      };
      return (
        <div className="flex items-center gap-1.5 py-1 px-2 text-xs">
          <Button variant="secondary" size="sm" className="h-6 px-2 text-xs" onClick={() => apply("current")}>
            Accept Current
          </Button>
          <Button variant="secondary" size="sm" className="h-6 px-2 text-xs" onClick={() => apply("incoming")}>
            Accept Incoming
          </Button>
          <Button variant="outline" size="sm" className="h-6 px-2 text-xs" onClick={() => apply("both")}>
            Accept Both
          </Button>
        </div>
      );
    },
    [onResolved],
  );

  return (
    <div className={cn("pierre-host rounded-lg border border-border bg-background overflow-auto max-h-130", className)}>
      <PierreErrorBoundary
        resetKey={`${filePath}:${contents.length}:${theme}`}
        fallback={<pre className="p-3 font-mono text-xs whitespace-pre">{contents}</pre>}
      >
        <UnresolvedFile
          file={file}
          options={options}
          renderMergeConflictUtility={renderMergeConflictUtility}
          disableWorkerPool
        />
      </PierreErrorBoundary>
    </div>
  );
}
