import type { RepoContext } from "../../types.ts";
import { PathAccessError } from "../../security/paths.ts";
import { redactString } from "../../security/redact.ts";
import {
  applyEol,
  decodeTextBytes,
  encodeTextBytes,
  isLikelyBinaryBytes,
  sha256HexBytes,
  sha256HexText,
  type DecodedText,
  type LineEndingStyle,
  type TextEncoding,
} from "../../store/file-ops.ts";
import type { ToolExecContext } from "./index.ts";

export { isLikelyBinaryBytes, sha256HexBytes };
export type { DecodedText, LineEndingStyle, TextEncoding };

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
export type ImageContent = { type: "image"; data: string; mimeType: string };
export type ToolContent = TextContent | ImageContent;
export type ToolResult = { content: ToolContent[]; isError?: boolean };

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
  return sha256HexText(text);
}

export async function readTextPreserveBom(absPath: string): Promise<string> {
  const bytes = await Bun.file(absPath).bytes();
  const decoded = decodeTextBytes(bytes);
  if (!decoded.ok) throw new Error(decoded.error);
  return decoded.data.hasBom ? `\uFEFF${decoded.data.rawText}` : decoded.data.rawText;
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

export type TextFileEncoding = TextEncoding;
export type DecodedTextFile = DecodedText;

export function decodeTextFile(
  bytes: Uint8Array,
): { ok: true; data: DecodedText } | { ok: false; error: string } {
  const res = decodeTextBytes(bytes);
  if (res.ok) return res;
  return { ok: false, error: res.error };
}

export function encodeTextFile(
  normalizedLf: string,
  meta: { encoding: TextEncoding; hasBom: boolean; eol: LineEndingStyle | "\r\n" | "\n" },
): Uint8Array {
  const style: LineEndingStyle =
    meta.eol === "\r\n" ? "crlf" : meta.eol === "\n" ? "lf" : meta.eol;
  const withEol = applyEol(normalizedLf, style);
  return encodeTextBytes(withEol, { encoding: meta.encoding, hasBom: meta.hasBom });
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
  if (exec.audit) {
    // Fire-and-forget so disk I/O never blocks MCP HTTP responses.
    void exec.audit
      .append({
        ts: new Date().toISOString(),
        requestId: exec.requestId,
        event: "tool_call",
        repoId: ctx.repoId,
        tool,
        summary: safeSummary,
        ok,
        durationMs,
        ...(safeError ? { error: safeError } : {}),
      })
      .catch(() => {
        // Audit failures must not break tool execution.
      });
  }
}
