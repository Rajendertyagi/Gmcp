import { useMemo, useState } from "react";
import { Copy, Check, WrapText, Columns2, AlignJustify } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type DiffLineKind = "hunk" | "add" | "del" | "ctx" | "meta";

interface ParsedDiffLine {
  kind: DiffLineKind;
  text: string;
  oldNo?: number;
  newNo?: number;
}

interface SplitRow {
  left?: ParsedDiffLine;
  right?: ParsedDiffLine;
  hunk?: string;
}

function parseUnifiedDiff(diff: string): { lines: ParsedDiffLine[]; additions: number; deletions: number } {
  const raw = diff.split(/\r?\n/);
  const lines: ParsedDiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  let additions = 0;
  let deletions = 0;

  for (const line of raw) {
    if (line.startsWith("@@")) {
      const m = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
      if (m) {
        oldNo = Number.parseInt(m[1]!, 10);
        newNo = Number.parseInt(m[2]!, 10);
      }
      lines.push({ kind: "hunk", text: line });
      continue;
    }
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")) {
      lines.push({ kind: "meta", text: line });
      continue;
    }
    if (line.startsWith("+")) {
      additions++;
      lines.push({ kind: "add", text: line.slice(1), newNo: newNo++ });
      continue;
    }
    if (line.startsWith("-")) {
      deletions++;
      lines.push({ kind: "del", text: line.slice(1), oldNo: oldNo++ });
      continue;
    }
    if (line.startsWith(" ")) {
      lines.push({ kind: "ctx", text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
      continue;
    }
    if (line.length > 0) {
      lines.push({ kind: "meta", text: line });
    }
  }
  return { lines, additions, deletions };
}

function toSplitRows(lines: ParsedDiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i]!;
    if (l.kind === "hunk" || l.kind === "meta") {
      rows.push({ hunk: l.text });
      i++;
      continue;
    }
    if (l.kind === "ctx") {
      rows.push({ left: l, right: l });
      i++;
      continue;
    }
    const dels: ParsedDiffLine[] = [];
    const adds: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i]!.kind === "del") {
      dels.push(lines[i]!);
      i++;
    }
    while (i < lines.length && lines[i]!.kind === "add") {
      adds.push(lines[i]!);
      i++;
    }
    const maxLen = Math.max(dels.length, adds.length);
    for (let k = 0; k < maxLen; k++) {
      rows.push({
        ...(dels[k] ? { left: dels[k] } : {}),
        ...(adds[k] ? { right: adds[k] } : {}),
      });
    }
  }
  return rows;
}

export function DiffViewer({
  diff,
  title,
  className,
  fullFile,
  onToggleFullFile,
}: {
  diff: string;
  title?: string;
  className?: string;
  fullFile?: boolean;
  onToggleFullFile?: () => void;
}) {
  const [mode, setMode] = useState<"unified" | "split">("unified");
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);

  const parsed = useMemo(() => parseUnifiedDiff(diff), [diff]);
  const splitRows = useMemo(() => (mode === "split" ? toSplitRows(parsed.lines) : []), [mode, parsed.lines]);

  const copyDiff = () => {
    void navigator.clipboard.writeText(diff).then(
      () => {
        setCopied(true);
        toast.success("Diff copied");
        setTimeout(() => setCopied(false), 1200);
      },
      () => toast.error("Clipboard unavailable"),
    );
  };

  if (!diff.trim()) {
    return (
      <div className="rounded-lg border border-border bg-background p-4 text-xs text-muted-foreground">
        No diff content.
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-border bg-background overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-secondary/40 px-3 py-1.5 text-xs flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          {title ? <span className="font-mono font-medium truncate">{title}</span> : null}
          <span className="text-success font-mono tabular-nums">+{parsed.additions}</span>
          <span className="text-destructive font-mono tabular-nums">-{parsed.deletions}</span>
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

      <div className={cn("overflow-auto max-h-[520px] font-mono text-xs leading-5", className)}>
        {mode === "unified" ? (
          <table className="w-full border-collapse">
            <tbody>
              {parsed.lines.map((line, i) => (
                <tr
                  key={i}
                  className={cn(
                    line.kind === "add" && "bg-success/10 text-success",
                    line.kind === "del" && "bg-destructive/10 text-destructive",
                    line.kind === "hunk" && "bg-primary/10 text-primary",
                    line.kind === "meta" && "bg-secondary/30 text-muted-foreground",
                  )}
                >
                  <td className="select-none w-11 px-1.5 text-right tabular-nums text-muted-foreground/70 border-r border-border/40 align-top">
                    {line.oldNo ?? ""}
                  </td>
                  <td className="select-none w-11 px-1.5 text-right tabular-nums text-muted-foreground/70 border-r border-border/40 align-top">
                    {line.newNo ?? ""}
                  </td>
                  <td className="select-none w-5 text-center align-top">
                    {line.kind === "add" ? "+" : line.kind === "del" ? "-" : line.kind === "ctx" ? " " : ""}
                  </td>
                  <td className={cn("px-2 pr-4 align-top", wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre")}>
                    {line.text}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <table className="w-full border-collapse table-fixed">
            <tbody>
              {splitRows.map((row, i) =>
                row.hunk !== undefined ? (
                  <tr key={i} className="bg-primary/10 text-primary">
                    <td colSpan={4} className="px-2 py-0.5 whitespace-pre overflow-hidden text-ellipsis">
                      {row.hunk}
                    </td>
                  </tr>
                ) : (
                  <tr key={i}>
                    <td className="select-none w-10 px-1 text-right tabular-nums text-muted-foreground/70 border-r border-border/40 align-top">
                      {row.left?.oldNo ?? ""}
                    </td>
                    <td
                      className={cn(
                        "w-[calc(50%-2.5rem)] px-2 border-r border-border align-top",
                        row.left?.kind === "del" && "bg-destructive/10 text-destructive",
                        !row.left && "bg-secondary/20",
                        wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre overflow-hidden text-ellipsis",
                      )}
                    >
                      {row.left?.text ?? ""}
                    </td>
                    <td className="select-none w-10 px-1 text-right tabular-nums text-muted-foreground/70 border-r border-border/40 align-top">
                      {row.right?.newNo ?? ""}
                    </td>
                    <td
                      className={cn(
                        "w-[calc(50%-2.5rem)] px-2 align-top",
                        row.right?.kind === "add" && "bg-success/10 text-success",
                        !row.right && "bg-secondary/20",
                        wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre overflow-hidden text-ellipsis",
                      )}
                    >
                      {row.right?.text ?? ""}
                    </td>
                  </tr>
                ),
              )}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
