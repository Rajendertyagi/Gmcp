import { useCallback, useEffect, useState } from "react";
import { Folder, FolderOpen, HardDrive, ArrowUp, Check, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";

export interface FolderPickResult {
  path: string;
  suggestedName: string;
  suggestedId: string;
  hints: { isGit: boolean; hasPackageJson: boolean; hasPyproject: boolean };
}

interface BrowseResp {
  ok: boolean;
  current: string;
  parent: string | null;
  suggestedName?: string;
  suggestedId?: string;
  hints?: { isGit: boolean; hasPackageJson: boolean; hasPyproject: boolean };
  entries: Array<{ name: string; path: string; type: "drive" | "directory" }>;
}

export function FolderPicker({
  open,
  onClose,
  onPick,
}: {
  open: boolean;
  onClose: () => void;
  onPick: (result: FolderPickResult) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [nativeLoading, setNativeLoading] = useState(false);
  const [data, setData] = useState<BrowseResp | null>(null);

  const load = useCallback(async (target: string) => {
    setLoading(true);
    try {
      const qs = target ? `?path=${encodeURIComponent(target)}` : "";
      const resp = await api<BrowseResp>(`/api/admin/fs/browse${qs}`);
      setData(resp);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to browse folder");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void load("");
  }, [open, load]);

  const pickNative = async () => {
    setNativeLoading(true);
    try {
      const res = await api<{
        ok: boolean;
        cancelled: boolean;
        path?: string;
        suggestedName?: string;
        suggestedId?: string;
        hints?: { isGit: boolean; hasPackageJson: boolean; hasPyproject: boolean };
      }>("/api/admin/fs/pick-native", { method: "POST" });
      if (!res.cancelled && res.path) {
        onPick({
          path: res.path,
          suggestedName: res.suggestedName ?? res.path,
          suggestedId: res.suggestedId ?? "repo",
          hints: res.hints ?? { isGit: false, hasPackageJson: false, hasPyproject: false },
        });
        onClose();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Native dialog failed");
    } finally {
      setNativeLoading(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Browse repository folder"
      description="Navigate drives and folders, or open the native Windows dialog."
      className="max-w-2xl"
    >
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={loading || data?.parent === null}
            onClick={() => void load(data?.parent ?? "")}
          >
            <ArrowUp className="h-3.5 w-3.5" />
            Up
          </Button>
          <div className="flex-1 truncate rounded-md border border-border bg-background px-2.5 py-1.5 text-xs font-mono text-muted-foreground">
            {data?.current || "This PC (drives)"}
          </div>
          <Button variant="outline" size="sm" disabled={nativeLoading} onClick={() => void pickNative()}>
            {nativeLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FolderOpen className="h-3.5 w-3.5" />}
            Windows dialog
          </Button>
        </div>

        {data?.current && data.hints ? (
          <div className="flex items-center gap-2 flex-wrap">
            {data.hints.isGit ? <Badge variant="success">.git</Badge> : null}
            {data.hints.hasPackageJson ? <Badge variant="secondary">package.json</Badge> : null}
            {data.hints.hasPyproject ? <Badge variant="secondary">pyproject.toml</Badge> : null}
            <span className="text-[11px] text-muted-foreground ml-auto">
              Slug: <code className="font-mono">{data.suggestedId}</code>
            </span>
          </div>
        ) : null}

        <div className="h-72 overflow-y-auto rounded-lg border border-border bg-background divide-y divide-border/50">
          {loading ? (
            <div className="flex h-full items-center justify-center text-xs text-muted-foreground gap-2">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading...
            </div>
          ) : (data?.entries.length ?? 0) === 0 ? (
            <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
              No subdirectories here.
            </div>
          ) : (
            data?.entries.map((entry) => (
              <button
                key={entry.path}
                onClick={() => void load(entry.path)}
                className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-xs hover:bg-accent cursor-pointer transition-colors"
              >
                {entry.type === "drive" ? (
                  <HardDrive className="h-4 w-4 text-muted-foreground shrink-0" />
                ) : (
                  <Folder className="h-4 w-4 text-muted-foreground shrink-0" />
                )}
                <span className="truncate font-medium">{entry.name}</span>
              </button>
            ))
          )}
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <Button variant="outline" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={!data?.current}
            onClick={() => {
              if (!data?.current) return;
              onPick({
                path: data.current,
                suggestedName: data.suggestedName ?? data.current,
                suggestedId: data.suggestedId ?? "repo",
                hints: data.hints ?? { isGit: false, hasPackageJson: false, hasPyproject: false },
              });
              onClose();
            }}
          >
            <Check className="h-3.5 w-3.5" />
            Select this folder
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
