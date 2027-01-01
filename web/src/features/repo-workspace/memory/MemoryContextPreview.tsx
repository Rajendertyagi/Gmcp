import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Eye, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import type { MemoryContextResponse } from "@/lib/api/memory";

export interface MemoryContextPreviewProps {
  defaultMaxChars: number;
  allowSharedGlobal: boolean;
  contextPack: MemoryContextResponse | null;
  loading: boolean;
  error: string | null;
  onFetchContext: (opts: { query?: string; maxChars?: number; includeGlobal?: boolean }) => void;
  onOpenMemoryId: (id: string) => void;
}

export function MemoryContextPreview({
  defaultMaxChars,
  allowSharedGlobal,
  contextPack,
  loading,
  error,
  onFetchContext,
  onOpenMemoryId,
}: MemoryContextPreviewProps) {
  const [query, setQuery] = useState("");
  const [maxChars, setMaxChars] = useState(defaultMaxChars || 8_000);
  const userAdjustedMaxCharsRef = useRef(false);
  const [includeGlobal, setIncludeGlobal] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!userAdjustedMaxCharsRef.current && defaultMaxChars > 0) {
      setMaxChars(defaultMaxChars);
    }
  }, [defaultMaxChars]);

  useEffect(() => {
    if (!allowSharedGlobal && includeGlobal) {
      setIncludeGlobal(false);
    }
  }, [allowSharedGlobal, includeGlobal]);

  // Auto-load preview on first open or when cleared by mutation/SSE
  useEffect(() => {
    if (contextPack !== null || loading || error) return;
    onFetchContext({
      ...(query.trim() ? { query: query.trim() } : {}),
      maxChars,
      includeGlobal: allowSharedGlobal && includeGlobal,
    });
  }, [contextPack, loading, error, onFetchContext, query, maxChars, allowSharedGlobal, includeGlobal]);

  const formattedPayload = useMemo(() => {
    if (!contextPack) return "";
    if (contextPack.mcpPayload) {
      try {
        return JSON.stringify(JSON.parse(contextPack.mcpPayload), null, 2);
      } catch {
        return contextPack.mcpPayload;
      }
    }
    return JSON.stringify(
      {
        ok: true,
        repoId: contextPack.repoId,
        scopeKey: contextPack.scopeKey,
        includeGlobal: contextPack.includeGlobal,
        truncated: contextPack.truncated,
        items: contextPack.items,
      },
      null,
      2,
    );
  }, [contextPack]);

  const handlePreview = (e: React.FormEvent) => {
    e.preventDefault();
    onFetchContext({
      ...(query.trim() ? { query: query.trim() } : {}),
      maxChars,
      includeGlobal: allowSharedGlobal && includeGlobal,
    });
  };

  const handleCopy = async () => {
    if (!formattedPayload) return;
    try {
      await navigator.clipboard.writeText(formattedPayload);
      setCopied(true);
      toast.success("Context preview copied");
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Clipboard unavailable");
    }
  };

  return (
    <div className="grid lg:grid-cols-[minmax(240px,320px)_1fr] gap-4 h-full min-h-0 overflow-y-auto p-3">
      <form onSubmit={handlePreview} className="space-y-3">
        <div className="rounded-lg border border-border bg-background/70 p-3 space-y-3">
          <div>
            <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
              <Eye className="h-3.5 w-3.5 text-primary" />
              What agents see
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Preview the exact context pack returned by <code>memory_context</code> at the start of a chat.
            </p>
          </div>

          <div className="space-y-1">
            <label htmlFor="memory-context-query" className="text-xs font-medium">
              Question or task
            </label>
            <Input
              id="memory-context-query"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Optional: e.g. auth token refresh"
              className="text-xs"
            />
          </div>

          <details className="rounded-md border border-border bg-background px-2.5 py-2 text-xs">
            <summary className="cursor-pointer select-none font-medium text-foreground">
              Length limit
            </summary>
            <div className="mt-2 space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <label htmlFor="memory-context-max-chars">Max characters</label>
                <output htmlFor="memory-context-max-chars" className="font-mono text-foreground">
                  {maxChars.toLocaleString()} chars
                </output>
              </div>
              <input
                id="memory-context-max-chars"
                type="range"
                min={500}
                max={16000}
                step={500}
                value={maxChars}
                onChange={(e) => {
                  userAdjustedMaxCharsRef.current = true;
                  setMaxChars(Number(e.target.value));
                }}
                className="w-full accent-primary cursor-pointer"
              />
            </div>
          </details>

          {allowSharedGlobal ? (
            <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-background px-2.5 py-2">
              <span className="text-xs text-muted-foreground">Include Shared memory</span>
              <Switch
                checked={includeGlobal}
                onChange={setIncludeGlobal}
                label={includeGlobal ? "On" : "Off"}
                ariaLabel="Include shared memory in context preview"
              />
            </div>
          ) : null}

          <Button type="submit" size="sm" className="w-full" disabled={loading}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            {loading ? "Loading preview..." : "Refresh preview"}
          </Button>
        </div>
      </form>

      <div className="rounded-lg border border-border bg-background/70 p-3 flex flex-col gap-3 min-w-0">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 text-xs text-muted-foreground flex-wrap">
            {contextPack ? (
              <>
                <span className="font-mono text-foreground">
                  {contextPack.items.length} item{contextPack.items.length === 1 ? "" : "s"}
                </span>
                <span>·</span>
                <span className="font-mono">
                  {contextPack.charCount.toLocaleString()} chars · {contextPack.byteCount.toLocaleString()} bytes
                </span>
                {contextPack.truncated ? <Badge variant="warning">Truncated</Badge> : null}
              </>
            ) : (
              <span>Context payload</span>
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            disabled={!contextPack}
            onClick={() => void handleCopy()}
          >
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            Copy
          </Button>
        </div>

        {error ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
            {error}
          </div>
        ) : loading && !contextPack ? (
          <div className="space-y-2">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        ) : contextPack && contextPack.items.length === 0 ? (
          <div className="rounded-md border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
            No active memories matched this context preview yet.
          </div>
        ) : contextPack ? (
          <>
            <div className="space-y-1.5">
              {contextPack.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onOpenMemoryId(item.id)}
                  disabled={item.repoId === null}
                  title={
                    item.repoId === null
                      ? "Shared memory item (manage in Settings → Shared memory)"
                      : "Open memory card"
                  }
                  className="w-full text-left rounded-md border border-border bg-background hover:bg-secondary/40 disabled:opacity-80 disabled:cursor-default cursor-pointer px-2.5 py-2 transition-colors space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground truncate">{item.title}</span>
                    <div className="flex items-center gap-1 shrink-0">
                      <Badge variant="outline" className="text-xs">
                        {item.section}
                      </Badge>
                      {item.repoId === null ? (
                        <Badge variant="secondary" className="text-xs">
                          Shared memory
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground line-clamp-2">{item.snippet}</p>
                </button>
              ))}
            </div>

            <details className="rounded-md border border-border bg-background px-2.5 py-2 text-xs">
              <summary className="cursor-pointer select-none font-medium text-muted-foreground">
                Exact JSON payload
              </summary>
              <pre className="mt-2 max-h-64 overflow-auto text-xs font-mono leading-relaxed text-foreground/90">
                {formattedPayload}
              </pre>
            </details>
          </>
        ) : null}
      </div>
    </div>
  );
}
