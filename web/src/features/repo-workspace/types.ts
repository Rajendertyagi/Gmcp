import type { GitPanelTab } from "@/components/git/GitPanel";
import type { DiffEventSummary } from "@/lib/api";
import type { FileSelectionToken, RepoGenerationToken } from "@/lib/repo-request-guard";

export type InspectorTab =
  | "file"
  | "tools"
  | "active"
  | "outputs"
  | "diffs"
  | "goals"
  | "preview"
  | "memory";
export type DiffsMode = "git" | "checkpoints";

export const VALID_TABS = new Set<InspectorTab>([
  "file",
  "tools",
  "active",
  "outputs",
  "diffs",
  "goals",
  "preview",
  "memory",
]);

export function readInitialTab(): InspectorTab {
  if (typeof window === "undefined") return "tools";
  const raw = new URLSearchParams(window.location.search).get("tab") as InspectorTab | null;
  return raw && VALID_TABS.has(raw) ? raw : "tools";
}

export function readInitialDiffsMode(): { mode: DiffsMode; gitTab: GitPanelTab } {
  if (typeof window === "undefined") return { mode: "git", gitTab: "changes" };
  const raw = new URLSearchParams(window.location.search).get("diffs");
  if (raw === "checkpoints") return { mode: "checkpoints", gitTab: "changes" };
  if (raw === "commits") return { mode: "git", gitTab: "history" };
  if (raw === "policy") return { mode: "git", gitTab: "policy" };
  return { mode: "git", gitTab: "changes" };
}

export const MUTATING_TOOLS = new Set([
  "fs_write_batch",
  "fs_edit_file",
  "fs_manage",
  "checkpoint_undo",
  "run_cmd",
  "git_commit",
]);

export const BINARY_PREVIEW_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".pdf",
  ".docx",
  ".xlsx",
  ".pptx",
  ".zip",
  ".tar",
  ".gz",
  ".mp3",
  ".wav",
  ".mp4",
  ".webm",
  ".exe",
  ".dll",
]);

export const RENDERABLE_PREVIEW_EXTS = new Set([
  ".html",
  ".htm",
  ".svg",
  ".md",
  ".markdown",
  ".jsx",
  ".tsx",
]);

export function isRenderablePreviewPath(p?: string): boolean {
  if (!p) return false;
  const idx = p.lastIndexOf(".");
  if (idx === -1) return false;
  return RENDERABLE_PREVIEW_EXTS.has(p.slice(idx).toLowerCase());
}

export function isBinaryPreviewPath(p?: string): boolean {
  if (!p) return false;
  const idx = p.lastIndexOf(".");
  if (idx === -1) return false;
  return BINARY_PREVIEW_EXTS.has(p.slice(idx).toLowerCase());
}

export interface SelectedFileState {
  path: string;
  content: string;
  size: number;
  sha256: string;
  editorKeySha256: string;
  isBinary?: boolean;
  loadVersion: number;
}

export type DiscardConfirmState =
  | ({ kind: "open"; path: string } & FileSelectionToken)
  | ({ kind: "reload"; path: string } & FileSelectionToken)
  | ({ kind: "close" } & FileSelectionToken)
  | null;

export interface SaveConflictState extends FileSelectionToken {
  path: string;
  content: string;
  editEpoch: number;
}

export interface RevertConflictState extends RepoGenerationToken {
  diff: DiffEventSummary;
}
