import { createHash } from "node:crypto";
import type { RepoContext } from "../../types.ts";
import { PathAccessError } from "../../security/paths.ts";
import { redactString } from "../../security/redact.ts";
import type { ToolExecContext } from "./index.ts";

export const DEFAULT_IGNORED_SEGMENTS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".turbo",
  "coverage",
  "__pycache__",
  ".venv",
]);

export function isIgnoredRelPath(relPath: string): boolean {
  return relPath.split(/[\\/]+/).some((p) => DEFAULT_IGNORED_SEGMENTS.has(p));
}

export type TextContent = { type: "text"; text: string };
export type ToolResult = { content: TextContent[]; isError?: boolean };

export function textResult(text: string, isError = false): ToolResult {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

export function asErrorMessage(err: unknown, relPath?: string): string {
  if (err instanceof PathAccessError) return redactString(err.message);
  if (err && typeof err === "object" && "code" in err) {
    const code = String((err as { code?: unknown }).code ?? "");
    const label = relPath ? redactString(relPath.replaceAll("\\", "/")) : "path";
    if (code === "ENOENT") return `Not found: ${label}`;
    if (code === "ENOTDIR") return `Not a directory: ${label}`;
    if (code === "EISDIR") return `Is a directory: ${label}`;
    if (code === "EACCES" || code === "EPERM") return `Permission denied: ${label}`;
  }
  const raw = err instanceof Error ? err.message : String(err);
  return redactString(raw);
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Deterministic 2-hex-char line fingerprint for N:hh line IDs (FNV-1a 32-bit folded to 8 bits). */
export function lineHash2(lineText: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < lineText.length; i++) {
    h ^= lineText.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const folded = ((h >>> 0) ^ ((h >>> 8) & 0xff) ^ ((h >>> 16) & 0xff) ^ ((h >>> 24) & 0xff)) & 0xff;
  return folded.toString(16).padStart(2, "0");
}

export function formatLineId(lineNumber1Based: number, lineText: string): string {
  return `${lineNumber1Based}:${lineHash2(lineText)}`;
}

const utf8PreserveBom = new TextDecoder("utf-8", { ignoreBOM: true });

/** Read UTF-8 text without stripping a leading BOM (unlike Bun.file().text()). */
export async function readTextPreserveBom(absPath: string): Promise<string> {
  const buf = await Bun.file(absPath).arrayBuffer();
  return utf8PreserveBom.decode(buf);
}

export function detectBomAndEol(raw: string): { hasBom: boolean; eol: "\r\n" | "\n"; content: string } {
  const hasBom = raw.charCodeAt(0) === 0xfeff;
  const withoutBom = hasBom ? raw.slice(1) : raw;
  const crlfCount = (withoutBom.match(/\r\n/g) ?? []).length;
  const lfCount = (withoutBom.match(/(?<!\r)\n/g) ?? []).length;
  const eol: "\r\n" | "\n" = crlfCount > 0 && crlfCount >= lfCount ? "\r\n" : "\n";
  const normalized = withoutBom.replaceAll("\r\n", "\n");
  return { hasBom, eol, content: normalized };
}

export function restoreBomAndEol(normalizedLf: string, hasBom: boolean, eol: "\r\n" | "\n"): string {
  const withEol = eol === "\r\n" ? normalizedLf.replaceAll("\n", "\r\n") : normalizedLf;
  return hasBom ? `\uFEFF${withEol}` : withEol;
}

export async function auditTool(
  exec: ToolExecContext,
  ctx: RepoContext,
  tool: string,
  startedAt: number,
  ok: boolean,
  summary: string,
  error?: string,
): Promise<void> {
  const durationMs = Date.now() - startedAt;
  const safeError = error ? redactString(error) : undefined;
  const safeSummary = redactString(summary);
  exec.events?.recordTool({
    requestId: exec.requestId,
    repoId: ctx.repoId,
    tool,
    summary: safeSummary,
    ok,
    durationMs,
    ...(safeError ? { error: safeError } : {}),
  });
  try {
    await exec.audit?.append({
      ts: new Date().toISOString(),
      requestId: exec.requestId,
      event: "tool_call",
      repoId: ctx.repoId,
      tool,
      summary: safeSummary,
      ok,
      durationMs,
      ...(safeError ? { error: safeError } : {}),
    });
  } catch {
    // Audit failures must not break tool execution.
  }
}
