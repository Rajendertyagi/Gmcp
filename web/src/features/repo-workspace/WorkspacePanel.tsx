import { Download, ExternalLink, Eye, FileCode2, RefreshCw, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { PanelState } from "@/lib/api";
import { isBinaryPreviewPath, isRenderablePreviewPath } from "./types";

export interface WorkspacePanelProps {
  repoId: string;
  panelState: PanelState | null;
  panelFileContent: string;
  panelViewMode: "page" | "source";
  panelAddress: string;
  panelReloadKey: number;
  onPanelAddressChange: (value: string) => void;
  onPanelViewModeChange: (mode: "page" | "source") => void;
  onNavigatePanel: () => void;
  onReloadPanel: () => void;
  onClearPanel: () => void;
}

export function WorkspacePanel({
  repoId,
  panelState,
  panelFileContent,
  panelViewMode,
  panelAddress,
  panelReloadKey,
  onPanelAddressChange,
  onPanelViewModeChange,
  onNavigatePanel,
  onReloadPanel,
  onClearPanel,
}: WorkspacePanelProps) {
  const isUrl = panelState?.mode === "url" && Boolean(panelState.url);
  const isFile = panelState?.mode === "file" && Boolean(panelState.path);
  const isRenderable =
    isFile && !isBinaryPreviewPath(panelState?.path) && isRenderablePreviewPath(panelState?.path);
  const rawUrl =
    isFile && panelState?.path
      ? `/api/admin/repos/${encodeURIComponent(repoId)}/panel/raw?path=${encodeURIComponent(panelState.path)}&v=${panelReloadKey}`
      : "";
  const downloadUrl =
    isFile && panelState?.path
      ? `/api/admin/repos/${encodeURIComponent(repoId)}/panel/raw?path=${encodeURIComponent(panelState.path)}&download=1`
      : "";
  const openUrl = isUrl ? (panelState?.url ?? "") : rawUrl;

  return (
    <div className="flex flex-col h-full gap-2">
      {/* Browser-style address bar */}
      <form
        className="flex items-center gap-1.5 rounded-lg border border-border bg-card px-2 py-1.5 shrink-0 flex-wrap"
        onSubmit={(e) => {
          e.preventDefault();
          onNavigatePanel();
        }}
      >
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-xs"
          title="Reload preview"
          disabled={!panelState}
          onClick={onReloadPanel}
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
        <Input
          value={panelAddress}
          onChange={(e) => onPanelAddressChange(e.target.value)}
          placeholder="path/to/file.html, .md, .tsx, .svg or http://localhost:5173"
          className="h-7 flex-1 min-w-[180px] text-xs font-mono"
        />
        <Button type="submit" variant="secondary" size="sm" className="h-7 px-2.5 text-xs">
          Go
        </Button>
        {isRenderable ? (
          <div className="flex items-center rounded-md border border-border bg-muted/40 p-0.5">
            <Button
              type="button"
              variant={panelViewMode === "page" ? "secondary" : "ghost"}
              size="sm"
              className="h-6 px-2 text-xs"
              onClick={() => onPanelViewModeChange("page")}
            >
              <Eye className="h-3.5 w-3.5" /> Page
            </Button>
            <Button
              type="button"
              variant={panelViewMode === "source" ? "secondary" : "ghost"}
              size="sm"
              className="h-6 px-2 text-xs"
              onClick={() => onPanelViewModeChange("source")}
            >
              <FileCode2 className="h-3.5 w-3.5" /> Source
            </Button>
          </div>
        ) : null}
        {downloadUrl ? (
          <a href={downloadUrl} download>
            <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-xs" title="Save / download file">
              <Download className="h-3.5 w-3.5" /> Save
            </Button>
          </a>
        ) : null}
        {openUrl ? (
          <a href={openUrl} target="_blank" rel="noreferrer">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs"
              title="Open in external browser"
            >
              <ExternalLink className="h-3.5 w-3.5" /> Open
            </Button>
          </a>
        ) : null}
        {panelState ? (
          <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={onClearPanel}>
            <X className="h-3.5 w-3.5" /> Clear
          </Button>
        ) : null}
      </form>

      {!panelState ? (
        <div className="flex flex-1 flex-col items-center justify-center text-center gap-2 px-6 min-h-[240px]">
          <Eye className="h-6 w-6 text-muted-foreground" />
          <div className="text-sm font-medium">Nothing pinned to Preview</div>
          <p className="text-xs text-muted-foreground max-w-sm">
            Enter a repo file (<code>.html</code>, <code>.md</code>, <code>.svg</code>, <code>.jsx</code>,{" "}
            <code>.tsx</code>) or URL in the address bar above, or let an MCP client call <code>show_in_panel</code>.
          </p>
        </div>
      ) : (
        <>
          {panelState.note ? (
            <div className="flex items-center gap-2 rounded-md border border-border/60 bg-muted/30 px-2.5 py-1 text-xs text-muted-foreground shrink-0">
              <Badge variant="outline" className="text-xs">
                {panelState.mode}
              </Badge>
              <span className="truncate">{panelState.note}</span>
            </div>
          ) : null}
          {isUrl ? (
            <iframe
              key={`url-${panelReloadKey}-${panelState.url}`}
              src={panelState.url}
              title={panelState.title}
              sandbox="allow-scripts allow-same-origin allow-forms"
              className="flex-1 w-full rounded-lg border border-border bg-background min-h-[360px]"
            />
          ) : isBinaryPreviewPath(panelState.path) ? (
            <div className="flex flex-1 flex-col items-center justify-center rounded-lg border border-border bg-background p-6 text-center gap-2 min-h-[240px]">
              <Eye className="h-5 w-5 text-muted-foreground" />
              <div className="text-xs font-medium">{panelState.path}</div>
              <p className="text-xs text-muted-foreground max-w-xs">
                Binary or media file cannot be rendered as text. Use <strong>Save</strong> or <strong>Open</strong>{" "}
                above.
              </p>
            </div>
          ) : isRenderable && panelViewMode === "page" ? (
            <iframe
              key={`raw-${panelReloadKey}-${panelState.path}`}
              src={rawUrl}
              title={panelState.title}
              sandbox="allow-scripts"
              className="flex-1 w-full rounded-lg border border-border bg-background min-h-[360px]"
            />
          ) : (
            <pre className="flex-1 overflow-auto rounded-lg border border-border bg-background p-3 text-xs font-mono leading-5 whitespace-pre">
              {panelFileContent}
            </pre>
          )}
        </>
      )}
    </div>
  );
}
