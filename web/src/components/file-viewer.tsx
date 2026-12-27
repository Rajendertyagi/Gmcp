import { useMemo, useState } from "react";
import { Copy, Check, WrapText, GitCompare, Table2, FileText, X } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn, fmtBytes } from "@/lib/utils";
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
  gitChange,
  onViewDiff,
  onClose,
}: {
  path: string;
  size?: number;
  content: string;
  gitChange?: GitChangeFile | undefined;
  onViewDiff?: () => void;
  onClose?: () => void;
}) {
  const [wrap, setWrap] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");
  const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
  const isCsv = ext === ".csv" || ext === ".tsv";
  const [csvMode, setCsvMode] = useState<"table" | "raw">("table");

  const lines = useMemo(() => content.split(/\r?\n/), [content]);
  const csvRows = useMemo(
    () => (isCsv ? parseSimpleCsv(content, ext === ".tsv" ? "\t" : ",") : []),
    [isCsv, content, ext],
  );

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
    <div className="rounded-lg border border-border bg-background overflow-hidden flex flex-col">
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
        </div>
        <div className="flex items-center gap-1 shrink-0">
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
          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => copy(content, "body", "Content copied")}>
            {copiedKey === "body" ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />} Copy
          </Button>
          {onClose ? (
            <Button variant="ghost" size="icon" className="h-7 w-7" onClick={onClose} title="Close viewer">
              <X className="h-3.5 w-3.5" />
            </Button>
          ) : null}
        </div>
      </div>

      <div className="overflow-auto max-h-[60vh]">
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
        ) : (
          <table className="w-full border-collapse font-mono text-xs leading-5">
            <tbody>
              {lines.map((line, i) => (
                <tr key={i} className="hover:bg-secondary/20">
                  <td className="select-none w-12 px-2.5 text-right tabular-nums text-muted-foreground/70 border-r border-border/40 align-top">
                    {i + 1}
                  </td>
                  <td className={cn("px-3 pr-4 align-top", wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre")}>
                    {line}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
