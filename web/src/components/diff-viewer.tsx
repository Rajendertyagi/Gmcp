import { cn } from "@/lib/utils";

export function DiffViewer({ diff, className }: { diff: string; className?: string }) {
  const lines = diff.split(/\r?\n/);
  return (
    <pre
      className={cn(
        "overflow-auto rounded-md border border-border bg-background p-2.5 text-[11px] leading-5 font-mono",
        className,
      )}
    >
      {lines.map((line, i) => {
        const isAdd = line.startsWith("+") && !line.startsWith("+++");
        const isDel = line.startsWith("-") && !line.startsWith("---");
        const isHunk = line.startsWith("@@");
        const isMeta = line.startsWith("---") || line.startsWith("+++") || line.startsWith("Index:") || line.startsWith("===");
        return (
          <div
            key={i}
            className={cn(
              "px-1.5 whitespace-pre",
              isAdd && "bg-success/12 text-success",
              isDel && "bg-destructive/12 text-destructive",
              isHunk && "bg-accent/60 text-muted-foreground font-semibold",
              isMeta && "text-muted-foreground",
            )}
          >
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}
