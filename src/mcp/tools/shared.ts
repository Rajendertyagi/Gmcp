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
const utf16leDecoder = new TextDecoder("utf-16le", { ignoreBOM: true });
const utf8Encoder = new TextEncoder();

export type TextFileEncoding = "utf-8" | "utf-16le";

export interface DecodedTextFile {
  encoding: TextFileEncoding;
  hasBom: boolean;
  eol: "\r\n" | "\n";
  content: string;
}

export function isLikelyBinaryBytes(bytes: Uint8Array): boolean {
  const probeLen = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < probeLen; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

export function decodeTextFile(
  bytes: Uint8Array,
): { ok: true; data: DecodedTextFile } | { ok: false; error: string } {
  let encoding: TextFileEncoding = "utf-8";
  let hasBom = false;
  let decoded: string;

  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    encoding = "utf-16le";
    hasBom = true;
    decoded = utf16leDecoder.decode(bytes.subarray(2));
  } else if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    encoding = "utf-8";
    hasBom = true;
    if (isLikelyBinaryBytes(bytes.subarray(3))) {
      return { ok: false, error: "Binary file cannot be read/edited as text" };
    }
    decoded = utf8PreserveBom.decode(bytes.subarray(3));
  } else {
    if (isLikelyBinaryBytes(bytes)) {
      return { ok: false, error: "Binary file cannot be read/edited as text" };
    }
    decoded = utf8PreserveBom.decode(bytes);
  }

  const crlfCount = (decoded.match(/\r\n/g) ?? []).length;
  const lfCount = (decoded.match(/(?<!\r)\n/g) ?? []).length;
  const eol: "\r\n" | "\n" = crlfCount > 0 && crlfCount >= lfCount ? "\r\n" : "\n";
  const content = decoded.replaceAll("\r\n", "\n");
  return { ok: true, data: { encoding, hasBom, eol, content } };
}

export function encodeTextFile(
  normalizedLf: string,
  meta: { encoding: TextFileEncoding; hasBom: boolean; eol: "\r\n" | "\n" },
): Uint8Array {
  const withEol = meta.eol === "\r\n" ? normalizedLf.replaceAll("\n", "\r\n") : normalizedLf;
  if (meta.encoding === "utf-16le") {
    const offset = meta.hasBom ? 2 : 0;
    const out = new Uint8Array(offset + withEol.length * 2);
    if (meta.hasBom) {
      out[0] = 0xff;
      out[1] = 0xfe;
    }
    for (let i = 0; i < withEol.length; i++) {
      const code = withEol.charCodeAt(i);
      out[offset + i * 2] = code & 0xff;
      out[offset + i * 2 + 1] = (code >>> 8) & 0xff;
    }
    return out;
  }
  const body = meta.hasBom ? `\uFEFF${withEol}` : withEol;
  return utf8Encoder.encode(body);
}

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

/** Canonical text representation used for SHA-256 guards across read/write/edit tools. */
export function toHashableText(meta: {
  encoding: TextFileEncoding;
  hasBom: boolean;
  eol: "\r\n" | "\n";
  content: string;
}): string {
  const withEol = meta.eol === "\r\n" ? meta.content.replaceAll("\n", "\r\n") : meta.content;
  return meta.encoding === "utf-8" && meta.hasBom ? `\uFEFF${withEol}` : withEol;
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
