import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, type PanelState } from "@/lib/api";
import { createRepoRequestGuard, type PanelTargetToken } from "@/lib/repo-request-guard";
import { isBinaryPreviewPath } from "../types";

export interface UseWorkspacePanelOptions {
  repoId: string;
  onActivatePreviewTab: () => void;
}

export function useWorkspacePanel({ repoId, onActivatePreviewTab }: UseWorkspacePanelOptions) {
  const guardRef = useRef(createRepoRequestGuard(repoId));
  const [panelState, setPanelState] = useState<PanelState | null>(null);
  const [panelFileContent, setPanelFileContent] = useState<string>("");
  const [panelViewMode, setPanelViewMode] = useState<"page" | "source">("page");
  const [panelAddress, setPanelAddress] = useState<string>("");
  const [panelReloadKey, setPanelReloadKey] = useState<number>(0);

  useLayoutEffect(() => {
    const guard = guardRef.current;
    guard.activateRepo(repoId);
    setPanelState(null);
    setPanelFileContent("");
    setPanelViewMode("page");
    setPanelAddress("");
    return () => {
      guard.invalidate();
    };
  }, [repoId]);

  const loadPanelFile = useCallback(
    async (rel: string, targetToken?: PanelTargetToken) => {
      if (!guardRef.current.canStartRequest(repoId)) return;
      const token = targetToken ?? guardRef.current.currentPanelTargetToken();
      if (!guardRef.current.isPanelTargetCurrent(token)) return;
      if (isBinaryPreviewPath(rel)) {
        setPanelFileContent("");
        return;
      }
      try {
        const res = await api<{ content: string }>(
          `/api/admin/repos/${encodeURIComponent(token.repoId)}/file?path=${encodeURIComponent(rel)}`,
        );
        if (!guardRef.current.isPanelTargetCurrent(token)) return;
        setPanelFileContent(res.content);
      } catch (err) {
        if (!guardRef.current.isPanelTargetCurrent(token)) return;
        setPanelFileContent(err instanceof Error ? err.message : "Failed to load preview");
      }
    },
    [repoId],
  );

  const applyPanelFromSse = useCallback(
    (nextPanel: PanelState | null, opts: { fromLiveEvent: boolean }) => {
      if (!guardRef.current.isActiveRepo(repoId)) return;
      const targetToken = guardRef.current.advancePanelTarget();
      setPanelState(nextPanel);
      if (nextPanel) {
        setPanelAddress(nextPanel.mode === "url" ? (nextPanel.url ?? "") : (nextPanel.path ?? ""));
        if (opts.fromLiveEvent) {
          setPanelViewMode("page");
          setPanelReloadKey((k) => k + 1);
          onActivatePreviewTab();
          try {
            window.focus();
          } catch {
            // ignore browser focus restriction
          }
        }
      } else {
        setPanelAddress("");
      }
      if (nextPanel?.mode === "file" && nextPanel.path) {
        void loadPanelFile(nextPanel.path, targetToken);
      } else if (opts.fromLiveEvent || !nextPanel) {
        setPanelFileContent("");
      }
    },
    [repoId, loadPanelFile, onActivatePreviewTab],
  );

  const clearPanel = useCallback(async () => {
    if (!guardRef.current.canStartRequest(repoId)) return;
    const targetToken = guardRef.current.advancePanelTarget();
    try {
      await api(`/api/admin/repos/${encodeURIComponent(targetToken.repoId)}/panel/clear`, {
        method: "POST",
      });
      if (!guardRef.current.isPanelTargetCurrent(targetToken)) return;
      setPanelState(null);
      setPanelFileContent("");
      setPanelViewMode("page");
      setPanelAddress("");
    } catch (err) {
      if (!guardRef.current.isPanelTargetCurrent(targetToken)) return;
      toast.error(err instanceof Error ? err.message : "Failed to clear preview");
    }
  }, [repoId]);

  const navigatePanel = useCallback(
    async (rawTarget?: string) => {
      if (!guardRef.current.canStartRequest(repoId)) return;
      const target = (rawTarget ?? panelAddress).trim();
      if (!target) {
        toast.error("Enter a file path or http:// URL");
        return;
      }
      const targetToken = guardRef.current.advancePanelTarget();
      try {
        const res = await api<{ ok: boolean; panel: PanelState }>(
          `/api/admin/repos/${encodeURIComponent(targetToken.repoId)}/panel/set`,
          { method: "POST", body: JSON.stringify({ target }) },
        );
        if (!guardRef.current.isPanelTargetCurrent(targetToken)) return;
        setPanelState(res.panel);
        setPanelAddress(res.panel.mode === "url" ? (res.panel.url ?? "") : (res.panel.path ?? ""));
        setPanelViewMode("page");
        setPanelReloadKey((k) => k + 1);
        if (res.panel.mode === "file" && res.panel.path) {
          void loadPanelFile(res.panel.path, targetToken);
        } else {
          setPanelFileContent("");
        }
        onActivatePreviewTab();
      } catch (err) {
        if (!guardRef.current.isPanelTargetCurrent(targetToken)) return;
        toast.error(err instanceof Error ? err.message : "Failed to open preview");
      }
    },
    [repoId, panelAddress, loadPanelFile, onActivatePreviewTab],
  );

  const reloadPanel = useCallback(() => {
    if (!guardRef.current.canStartRequest(repoId)) return;
    const targetToken = guardRef.current.advancePanelTarget();
    setPanelReloadKey((k) => k + 1);
    if (panelState?.mode === "file" && panelState.path) {
      void loadPanelFile(panelState.path, targetToken);
    }
  }, [repoId, panelState, loadPanelFile]);

  return {
    panelState,
    panelFileContent,
    panelViewMode,
    setPanelViewMode,
    panelAddress,
    setPanelAddress,
    panelReloadKey,
    applyPanelFromSse,
    clearPanel,
    navigatePanel,
    reloadPanel,
  };
}
