import { open, rm, stat } from "node:fs/promises";
import path from "node:path";
import { resolveRepoPath, toRepoRelative } from "../security/paths.ts";
import type { MaintenanceController } from "./backup.ts";
import { ensureBackupBeforeMutate } from "./file-guard.ts";
import { type LockMode, type PathLockSpec, withFileLock, withPathLocks } from "./file-lock.ts";
import { atomicWriteFile, withWindowsRetry } from "./fs-durable.ts";
import type { SnapshotRecord, SnapshotStore } from "./snapshots.ts";

export type TextEncoding = "utf-8" | "utf-16le" | "utf-16be";
export type LineEndingStyle = "lf" | "crlf" | "mixed" | "none";

export interface DecodedText {
  encoding: TextEncoding;
  hasBom: boolean;
  eol: LineEndingStyle;
  /** Text normalized to LF (`\n`) for editing/display. */
  content: string;
  /** Decoded text with original line endings intact. */
  rawText: string;
  /** Original raw file bytes on disk. */
  rawBytes: Uint8Array;
  /** Lowercase hex SHA-256 of `rawBytes`. */
  sha256: string;
}

export type FileOpErrorCode =
  | "SHA_CONFLICT"
  | "WRITE_FORBIDDEN"
  | "INVALID_REQUEST"
  | "INVALID_TEXT_ENCODING"
  | "BINARY_FILE"
  | "FILE_TOO_LARGE"
  | "NOT_FOUND"
  | "BACKUP_FAILED"
  | "ROLLBACK_CONFLICT"
  | "IDEMPOTENCY_MISMATCH";

export interface FileConflictDetails {
  path: string;
  currentExists: boolean;
  currentSha256: string;
  expectedExists?: boolean;
  expectedSha256?: string;
}

export class FileOpError extends Error {
  readonly code: FileOpErrorCode;
  readonly status: number;
  readonly conflict?: FileConflictDetails;

  constructor(
    code: FileOpErrorCode,
    message: string,
    status: number,
    conflict?: FileConflictDetails,
  ) {
    super(message);
    this.name = "FileOpError";
    this.code = code;
    this.status = status;
    if (conflict) this.conflict = conflict;
  }
}

export interface WritePolicyContext {
  repoId: string;
  root: string;
  allowWrite: boolean;
  pausedWrites?: boolean | undefined;
  readOnly: boolean;
}

export interface RawFileState {
  exists: boolean;
  rawBytes: Uint8Array | null;
  sha256: string;
  size: number;
}

export interface WriteTextOptions {
  policy: WritePolicyContext;
  relPath: string;
  content: string;
  mode?: "overwrite" | "create" | "append";
  expectedExists?: boolean;
  expectedSha256?: string;
  /** Never bypasses write policy (`readOnly`, `allowWrite`, `pausedWrites`). */
  force?: boolean;
  /** Require at least one of expectedSha256, expectedExists:false, or force:true. */
  requireConflictGuard?: boolean;
  preserveEncoding?: boolean;
  maxFileReadBytes: number;
  maxFileWriteBytes: number;
  snapshots?: SnapshotStore | undefined;
  maintenance?: MaintenanceController | undefined;
  allowEditsWithoutBackup?: boolean | undefined;
}

export interface WriteTextResult {
  ok: true;
  path: string;
  changed: boolean;
  existedBefore: boolean;
  bytes: number;
  sha256: string;
  encoding: TextEncoding;
  hasBom: boolean;
  eol: LineEndingStyle;
  snapshotId?: string;
  warning?: string;
  diff?: string;
}

export interface WriteRawBytesOptions {
  policy: WritePolicyContext;
  relPath: string;
  bytes: Uint8Array;
  mode?: "overwrite" | "create";
  expectedExists?: boolean;
  expectedSha256?: string;
  force?: boolean;
  maxFileWriteBytes: number;
  snapshots?: SnapshotStore | undefined;
  maintenance?: MaintenanceController | undefined;
  allowEditsWithoutBackup?: boolean | undefined;
}

export interface WriteRawBytesResult {
  ok: true;
  path: string;
  changed: boolean;
  existedBefore: boolean;
  bytes: number;
  sha256: string;
  snapshotId?: string;
  warning?: string;
}

export interface RevertSnapshotOptions {
  policy: WritePolicyContext;
  snapshotId: string;
  expectedCurrentExists?: boolean;
  expectedCurrentSha256?: string;
  /** Never bypasses write policy (`readOnly`, `allowWrite`, `pausedWrites`). */
  force?: boolean;
  requireConflictGuard?: boolean;
  snapshots: SnapshotStore;
  maintenance?: MaintenanceController | undefined;
  allowEditsWithoutBackup?: boolean | undefined;
}

export interface RevertSnapshotResult {
  ok: true;
  path: string;
  restoredExisted: boolean;
  restoredSha256: string;
  preRevertSnapshotId?: string;
  warning?: string;
}

export interface DiffSnapshotResult {
  ok: boolean;
  path?: string;
  currentExists?: boolean;
  currentSha256?: string;
  originalSha256?: string;
  isBinary?: boolean;
  diff?: string;
  error?: string;
}

export const DEFAULT_STAT_CONCURRENCY = 16;
export const EMPTY_BYTES_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const UTF8_BOM = new Uint8Array([0xef, 0xbb, 0xbf]);
const UTF16LE_BOM = new Uint8Array([0xff, 0xfe]);
const UTF16BE_BOM = new Uint8Array([0xfe, 0xff]);

// Stateless module-level codecs (Bun 1.5.0 native).
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const utf16LeFatalDecoder = new TextDecoder("utf-16le", { fatal: true, ignoreBOM: true });
const utf16BeFatalDecoder = new TextDecoder("utf-16be", { fatal: true, ignoreBOM: true });
const utf8Encoder = new TextEncoder();

export function sha256HexBytes(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

export function sha256HexText(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  return Buffer.compare(a, b) === 0;
}

export function isLikelyBinaryBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength >= 2) {
    if (
      (bytes[0] === 0xff && bytes[1] === 0xfe) ||
      (bytes[0] === 0xfe && bytes[1] === 0xff)
    ) {
      return false;
    }
  }
  const sampleLen = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

export function detectEolStyle(text: string): LineEndingStyle {
  let crlfCount = 0;
  let bareLfCount = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      if (i > 0 && text.charCodeAt(i - 1) === 13) crlfCount += 1;
      else bareLfCount += 1;
    }
  }
  if (crlfCount === 0 && bareLfCount === 0) return "none";
  if (crlfCount > 0 && bareLfCount === 0) return "crlf";
  if (bareLfCount > 0 && crlfCount === 0) return "lf";
  return "mixed";
}

export function detectDominantEol(text: string): "\r\n" | "\n" {
  let crlfCount = 0;
  let bareLfCount = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      if (i > 0 && text.charCodeAt(i - 1) === 13) crlfCount += 1;
      else bareLfCount += 1;
    }
  }
  if (crlfCount === 0 && bareLfCount === 0) {
    return process.platform === "win32" ? "\r\n" : "\n";
  }
  if (crlfCount === bareLfCount) {
    return process.platform === "win32" ? "\r\n" : "\n";
  }
  return crlfCount > bareLfCount ? "\r\n" : "\n";
}

export function applyEol(
  normalizedLfText: string,
  eol: LineEndingStyle,
  fallbackDominant?: "\r\n" | "\n",
): string {
  const lf = normalizedLfText.replaceAll("\r\n", "\n");
  if (eol === "crlf") return lf.replaceAll("\n", "\r\n");
  if (eol === "lf") return lf;
  if (eol === "mixed") {
    const dom = fallbackDominant ?? (process.platform === "win32" ? "\r\n" : "\n");
    return dom === "\r\n" ? lf.replaceAll("\n", "\r\n") : lf;
  }
  // "none" — single-line file: preserve caller's newlines or default LF if none.
  return normalizedLfText;
}

/**
 * Strictly decodes UTF-8, UTF-8 BOM, UTF-16LE (BOM), or UTF-16BE (BOM) raw bytes.
 * Rejects binary NUL payloads, odd-length UTF-16 payloads, and malformed byte sequences
 * without silently substituting U+FFFD.
 */
export function decodeTextBytes(
  rawBytes: Uint8Array,
): { ok: true; data: DecodedText } | { ok: false; code: "BINARY_FILE" | "INVALID_TEXT_ENCODING"; error: string } {
  const sha256 = sha256HexBytes(rawBytes);

  // 1. UTF-8 BOM: EF BB BF
  if (
    rawBytes.byteLength >= 3 &&
    rawBytes[0] === 0xef &&
    rawBytes[1] === 0xbb &&
    rawBytes[2] === 0xbf
  ) {
    const payload = rawBytes.subarray(3);
    if (isLikelyBinaryBytes(payload)) {
      return { ok: false, code: "BINARY_FILE", error: "Binary file cannot be read/edited as text" };
    }
    try {
      const rawText = utf8FatalDecoder.decode(payload);
      return {
        ok: true,
        data: {
          encoding: "utf-8",
          hasBom: true,
          eol: detectEolStyle(rawText),
          content: rawText.replaceAll("\r\n", "\n"),
          rawText,
          rawBytes,
          sha256,
        },
      };
    } catch {
      return { ok: false, code: "INVALID_TEXT_ENCODING", error: "Malformed UTF-8 byte sequence" };
    }
  }

  // 2. UTF-16LE BOM: FF FE
  if (rawBytes.byteLength >= 2 && rawBytes[0] === 0xff && rawBytes[1] === 0xfe) {
    const payload = rawBytes.subarray(2);
    if (payload.byteLength % 2 !== 0) {
      return { ok: false, code: "INVALID_TEXT_ENCODING", error: "Malformed UTF-16LE payload (odd byte length)" };
    }
    try {
      const rawText = utf16LeFatalDecoder.decode(payload);
      return {
        ok: true,
        data: {
          encoding: "utf-16le",
          hasBom: true,
          eol: detectEolStyle(rawText),
          content: rawText.replaceAll("\r\n", "\n"),
          rawText,
          rawBytes,
          sha256,
        },
      };
    } catch {
      return { ok: false, code: "INVALID_TEXT_ENCODING", error: "Malformed UTF-16LE byte sequence" };
    }
  }

  // 3. UTF-16BE BOM: FE FF
  if (rawBytes.byteLength >= 2 && rawBytes[0] === 0xfe && rawBytes[1] === 0xff) {
    const payload = rawBytes.subarray(2);
    if (payload.byteLength % 2 !== 0) {
      return { ok: false, code: "INVALID_TEXT_ENCODING", error: "Malformed UTF-16BE payload (odd byte length)" };
    }
    try {
      const rawText = utf16BeFatalDecoder.decode(payload);
      return {
        ok: true,
        data: {
          encoding: "utf-16be",
          hasBom: true,
          eol: detectEolStyle(rawText),
          content: rawText.replaceAll("\r\n", "\n"),
          rawText,
          rawBytes,
          sha256,
        },
      };
    } catch {
      return { ok: false, code: "INVALID_TEXT_ENCODING", error: "Malformed UTF-16BE byte sequence" };
    }
  }

  // 4. Plain UTF-8 (no BOM)
  if (isLikelyBinaryBytes(rawBytes)) {
    return { ok: false, code: "BINARY_FILE", error: "Binary file cannot be read/edited as text" };
  }
  try {
    const rawText = utf8FatalDecoder.decode(rawBytes);
    return {
      ok: true,
      data: {
        encoding: "utf-8",
        hasBom: false,
        eol: detectEolStyle(rawText),
        content: rawText.replaceAll("\r\n", "\n"),
        rawText,
        rawBytes,
        sha256,
      },
    };
  } catch {
    return { ok: false, code: "INVALID_TEXT_ENCODING", error: "Malformed UTF-8 byte sequence" };
  }
}

/**
 * Strictly encodes JS string to UTF-8, UTF-8 BOM, UTF-16LE, or UTF-16BE bytes.
 * Rejects lone UTF-16 surrogates natively via ES2024 `String.prototype.isWellFormed()`.
 */
export function encodeTextBytes(
  text: string,
  meta: { encoding: TextEncoding; hasBom: boolean },
): Uint8Array {
  if (!text.isWellFormed()) {
    throw new FileOpError(
      "INVALID_TEXT_ENCODING",
      "Text contains lone UTF-16 surrogate code units and cannot be encoded safely.",
      400,
    );
  }
  if (meta.encoding === "utf-16le") {
    const body = Buffer.from(text, "utf16le");
    if (!meta.hasBom) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    const out = new Uint8Array(2 + body.byteLength);
    out.set(UTF16LE_BOM, 0);
    out.set(body, 2);
    return out;
  }
  if (meta.encoding === "utf-16be") {
    const body = Buffer.from(text, "utf16le");
    body.swap16();
    if (!meta.hasBom) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    const out = new Uint8Array(2 + body.byteLength);
    out.set(UTF16BE_BOM, 0);
    out.set(body, 2);
    return out;
  }
  const body = utf8Encoder.encode(text);
  if (!meta.hasBom) return body;
  const out = new Uint8Array(3 + body.byteLength);
  out.set(UTF8_BOM, 0);
  out.set(body, 3);
  return out;
}

/**
 * Bounded concurrency mapper (used for directory `stat` listings capped at 16).
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const cap = Math.max(1, Math.min(limit, items.length));
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: cap }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx]!, idx);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * OS-enforced exclusive file creation (`open(abs, "wx")` + `fsync`).
 * Never overwrites an existing file even if an external process creates it concurrently.
 */
export async function writeFileExclusive(absPath: string, data: Uint8Array): Promise<void> {
  const handle = await open(absPath, "wx");
  let wroteOk = false;
  try {
    await handle.writeFile(data);
    await handle.sync();
    wroteOk = true;
  } finally {
    await handle.close().catch(() => {});
    if (!wroteOk) {
      await rm(absPath, { force: true }).catch(() => {});
    }
  }
}

export function enforceWritePolicy(policy: WritePolicyContext): void {
  if (policy.readOnly) {
    throw new FileOpError("WRITE_FORBIDDEN", "Repository is read-only", 403);
  }
  if (!policy.allowWrite) {
    throw new FileOpError("WRITE_FORBIDDEN", "Repository writes are disabled (allowWrite=false)", 403);
  }
  if (policy.pausedWrites) {
    throw new FileOpError("WRITE_FORBIDDEN", "Repository writes are paused", 403);
  }
}

/**
 * Reads raw file state (`exists`, `rawBytes`, `sha256`, `size`) without throwing on `ENOENT`.
 */
export async function readRawFileState(absPath: string, maxBytes?: number): Promise<RawFileState> {
  let st;
  try {
    st = await stat(absPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return { exists: false, rawBytes: null, sha256: "", size: 0 };
    }
    throw err;
  }
  if (!st.isFile()) {
    throw new FileOpError("INVALID_REQUEST", "Target path is not a regular file", 400);
  }
  if (maxBytes !== undefined && st.size > maxBytes) {
    throw new FileOpError(
      "FILE_TOO_LARGE",
      `File exceeds maximum allowed size (${st.size} bytes > ${maxBytes} bytes)`,
      413,
    );
  }
  const rawBytes = await Bun.file(absPath).bytes();
  return {
    exists: true,
    rawBytes,
    sha256: sha256HexBytes(rawBytes),
    size: rawBytes.byteLength,
  };
}

export async function runUnderMaintenanceLease<T>(
  maintenance: MaintenanceController | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!maintenance) return fn();
  return maintenance.runWithDbOpLease(() => fn());
}

export function validateConflictGuards(
  relPath: string,
  state: RawFileState,
  opts: {
    expectedExists?: boolean | undefined;
    expectedSha256?: string | undefined;
    force?: boolean | undefined;
    requireConflictGuard?: boolean | undefined;
    mode?: "overwrite" | "create" | "append" | undefined;
  },
): void {
  const mode = opts.mode ?? "overwrite";
  const isCreate = mode === "create";

  if (
    opts.requireConflictGuard &&
    opts.force !== true &&
    opts.expectedSha256 === undefined &&
    opts.expectedExists === undefined &&
    !isCreate
  ) {
    throw new FileOpError(
      "INVALID_REQUEST",
      "Conflict guard required: supply expectedSha256, expectedExists, or explicit force: true.",
      400,
    );
  }

  // Exclusive create never silently overwrites, even if force is absent.
  if (isCreate && state.exists) {
    throw new FileOpError(
      "SHA_CONFLICT",
      `File already exists (${relPath})`,
      409,
      {
        path: relPath,
        currentExists: true,
        currentSha256: state.sha256,
        expectedExists: false,
      },
    );
  }

  if (opts.force === true) return;

  if (opts.expectedExists !== undefined && opts.expectedExists !== state.exists) {
    throw new FileOpError(
      "SHA_CONFLICT",
      state.exists
        ? `File already exists (${relPath})`
        : `File no longer exists on disk (${relPath})`,
      409,
      {
        path: relPath,
        currentExists: state.exists,
        currentSha256: state.sha256,
        expectedExists: opts.expectedExists,
      },
    );
  }

  if (opts.expectedSha256 !== undefined) {
    const expected = opts.expectedSha256.trim().toLowerCase();
    if (!state.exists) {
      throw new FileOpError(
        "SHA_CONFLICT",
        `File no longer exists on disk (${relPath})`,
        409,
        {
          path: relPath,
          currentExists: false,
          currentSha256: "",
          expectedSha256: expected,
        },
      );
    }
    if (state.sha256 !== expected) {
      throw new FileOpError(
        "SHA_CONFLICT",
        `File changed on disk (expected ${expected.slice(0, 12)}, got ${state.sha256.slice(0, 12)})`,
        409,
        {
          path: relPath,
          currentExists: true,
          currentSha256: state.sha256,
          expectedSha256: expected,
        },
      );
    }
  }
}

/**
 * Shared read of a repo text file returning strict decoding + raw-byte SHA-256.
 */
export async function readRepoTextFile(opts: {
  root: string;
  relPath: string;
  maxBytes?: number;
}): Promise<{
  abs: string;
  relClean: string;
  exists: true;
  size: number;
  sha256: string;
  isBinary: boolean;
  decoded?: DecodedText;
  decodeError?: string;
}> {
  const abs = await resolveRepoPath(opts.root, opts.relPath);
  const relClean = toRepoRelative(opts.root, abs).replaceAll("\\", "/");
  const state = await readRawFileState(abs, opts.maxBytes);
  if (!state.exists || !state.rawBytes) {
    throw new FileOpError("NOT_FOUND", `File not found: ${relClean}`, 404);
  }
  const dec = decodeTextBytes(state.rawBytes);
  if (!dec.ok) {
    return {
      abs,
      relClean,
      exists: true,
      size: state.size,
      sha256: state.sha256,
      isBinary: dec.code === "BINARY_FILE",
      decodeError: dec.error,
    };
  }
  return {
    abs,
    relClean,
    exists: true,
    size: state.size,
    sha256: state.sha256,
    isBinary: false,
    decoded: dec.data,
  };
}

/**
 * Unified 8-step text write shared by MCP (`fs_write_batch`) and WebUI (`POST /file`, `create_file`).
 */
export async function writeRepoTextFile(opts: WriteTextOptions): Promise<WriteTextResult> {
  return runUnderMaintenanceLease(opts.maintenance, async () => {
    enforceWritePolicy(opts.policy);
    const abs = await resolveRepoPath(opts.policy.root, opts.relPath);
    const relClean = toRepoRelative(opts.policy.root, abs).replaceAll("\\", "/");
    const mode = opts.mode ?? "overwrite";
    const preserveEncoding = opts.preserveEncoding !== false;

    return withFileLock(abs, async () => {
      const state = await readRawFileState(abs);
      validateConflictGuards(relClean, state, {
        expectedExists: opts.expectedExists,
        expectedSha256: opts.expectedSha256,
        force: opts.force,
        requireConflictGuard: opts.requireConflictGuard,
        mode,
      });

      let encoding: TextEncoding = "utf-8";
      let hasBom = false;
      let eol: LineEndingStyle = detectEolStyle(opts.content);
      let originalDecoded: DecodedText | undefined;
      let originalRawText: string | undefined;

      if (state.exists && state.rawBytes) {
        const dec = decodeTextBytes(state.rawBytes);
        if (dec.ok) {
          originalDecoded = dec.data;
          if (preserveEncoding) {
            encoding = dec.data.encoding;
            hasBom = dec.data.hasBom;
            eol = dec.data.eol;
          }
          if (dec.data.eol === "mixed") {
            const payload =
              dec.data.encoding === "utf-8" && dec.data.hasBom
                ? state.rawBytes.subarray(3)
                : dec.data.encoding !== "utf-8" && dec.data.hasBom
                  ? state.rawBytes.subarray(2)
                  : state.rawBytes;
            originalRawText =
              dec.data.encoding === "utf-16le"
                ? utf16LeFatalDecoder.decode(payload)
                : dec.data.encoding === "utf-16be"
                  ? utf16BeFatalDecoder.decode(payload)
                  : utf8FatalDecoder.decode(payload);
          }
        } else if (mode === "append") {
          throw new FileOpError(dec.code, dec.error, 400);
        }
      }

      // Unchanged mixed-EOL protection: short-circuit before re-encoding or writing disk.
      if (
        mode === "overwrite" &&
        state.exists &&
        state.rawBytes &&
        originalDecoded &&
        originalDecoded.eol === "mixed" &&
        opts.content.replaceAll("\r\n", "\n") === originalDecoded.content
      ) {
        return {
          ok: true,
          path: relClean,
          changed: false,
          existedBefore: true,
          bytes: state.rawBytes.byteLength,
          sha256: state.sha256,
          encoding: originalDecoded.encoding,
          hasBom: originalDecoded.hasBom,
          eol: originalDecoded.eol,
        };
      }

      let nextBytes: Uint8Array;
      let nextNormalizedForDiff: string;

      if (mode === "append" && state.exists && state.rawBytes) {
        // Append preserves existing bytes verbatim (no re-encoding of prefix).
        const suffixEolApplied =
          eol === "crlf" || eol === "lf"
            ? applyEol(opts.content, eol)
            : opts.content;
        const suffixBytes = encodeTextBytes(suffixEolApplied, { encoding, hasBom: false });
        nextBytes = new Uint8Array(state.rawBytes.byteLength + suffixBytes.byteLength);
        nextBytes.set(state.rawBytes, 0);
        nextBytes.set(suffixBytes, state.rawBytes.byteLength);
        nextNormalizedForDiff =
          (originalDecoded?.content ?? "") + opts.content.replaceAll("\r\n", "\n");
      } else {
        const dominant = originalRawText ? detectDominantEol(originalRawText) : undefined;
        const textWithEol =
          state.exists && preserveEncoding
            ? applyEol(opts.content, eol, dominant)
            : opts.content;
        nextBytes = encodeTextBytes(textWithEol, { encoding, hasBom });
        nextNormalizedForDiff = opts.content.replaceAll("\r\n", "\n");
      }

      if (nextBytes.byteLength > opts.maxFileWriteBytes) {
        throw new FileOpError(
          "FILE_TOO_LARGE",
          `Content too large (${nextBytes.byteLength} bytes > max ${opts.maxFileWriteBytes})`,
          413,
        );
      }

      // Fast byte-equality no-op short-circuit before snapshotting or disk I/O.
      if (state.exists && state.rawBytes && bytesEqual(state.rawBytes, nextBytes)) {
        return {
          ok: true,
          path: relClean,
          changed: false,
          existedBefore: true,
          bytes: state.rawBytes.byteLength,
          sha256: state.sha256,
          encoding,
          hasBom,
          eol,
        };
      }

      const guardRes = await ensureBackupBeforeMutate({
        snapshots: opts.snapshots,
        repoId: opts.policy.repoId,
        relPath: relClean,
        existed: state.exists,
        originalLoaded: true,
        originalBytes: state.rawBytes,
        allowEditsWithoutBackup: opts.allowEditsWithoutBackup,
      });
      if (!guardRes.ok) {
        throw new FileOpError("BACKUP_FAILED", guardRes.error ?? "Backup snapshot failed", 400);
      }

      try {
        const useExclusive = mode === "create" || opts.expectedExists === false;
        if (useExclusive) {
          try {
            await writeFileExclusive(abs, nextBytes);
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
              const latest = await readRawFileState(abs).catch(() => ({
                exists: true,
                rawBytes: null,
                sha256: "",
                size: 0,
              }));
              throw new FileOpError("SHA_CONFLICT", `File already exists (${relClean})`, 409, {
                path: relClean,
                currentExists: latest.exists,
                currentSha256: latest.sha256,
                expectedExists: false,
              });
            }
            throw err;
          }
        } else {
          await atomicWriteFile(abs, nextBytes);
        }

        const nextSha256 = sha256HexBytes(nextBytes);
        let diff: string | undefined;
        if (originalDecoded) {
          try {
            diff = Bun.diff.createPatch(originalDecoded.content, nextNormalizedForDiff);
          } catch {
            // Display-only diff; ignore errors.
          }
        }

        return {
          ok: true,
          path: relClean,
          changed: true,
          existedBefore: state.exists,
          bytes: nextBytes.byteLength,
          sha256: nextSha256,
          encoding,
          hasBom,
          eol,
          ...(guardRes.snapshot ? { snapshotId: guardRes.snapshot.id } : {}),
          ...(guardRes.warning ? { warning: guardRes.warning } : {}),
          ...(diff !== undefined ? { diff } : {}),
        };
      } finally {
        await guardRes.release?.();
      }
    });
  });
}

/**
 * Unified 8-step raw-byte write (used by `media.ts`, `web-debug.ts`, and binary writers).
 */
export async function writeRepoRawBytes(opts: WriteRawBytesOptions): Promise<WriteRawBytesResult> {
  return runUnderMaintenanceLease(opts.maintenance, async () => {
    enforceWritePolicy(opts.policy);
    if (opts.bytes.byteLength > opts.maxFileWriteBytes) {
      throw new FileOpError(
        "FILE_TOO_LARGE",
        `File exceeds maxFileWriteBytes (${opts.bytes.byteLength} bytes > max ${opts.maxFileWriteBytes})`,
        413,
      );
    }
    const abs = await resolveRepoPath(opts.policy.root, opts.relPath);
    const relClean = toRepoRelative(opts.policy.root, abs).replaceAll("\\", "/");
    const mode = opts.mode ?? "overwrite";

    return withFileLock(abs, async () => {
      const state = await readRawFileState(abs);
      validateConflictGuards(relClean, state, {
        expectedExists: opts.expectedExists,
        expectedSha256: opts.expectedSha256,
        force: opts.force,
        mode,
      });

      if (state.exists && state.rawBytes && bytesEqual(state.rawBytes, opts.bytes)) {
        return {
          ok: true,
          path: relClean,
          changed: false,
          existedBefore: true,
          bytes: state.rawBytes.byteLength,
          sha256: state.sha256,
        };
      }

      const guardRes = await ensureBackupBeforeMutate({
        snapshots: opts.snapshots,
        repoId: opts.policy.repoId,
        relPath: relClean,
        existed: state.exists,
        originalLoaded: true,
        originalBytes: state.rawBytes,
        allowEditsWithoutBackup: opts.allowEditsWithoutBackup,
      });
      if (!guardRes.ok) {
        throw new FileOpError("BACKUP_FAILED", guardRes.error ?? "Backup snapshot failed", 400);
      }

      try {
        const useExclusive = mode === "create" || opts.expectedExists === false;
        if (useExclusive) {
          try {
            await writeFileExclusive(abs, opts.bytes);
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
              const latest = await readRawFileState(abs).catch(() => ({
                exists: true,
                rawBytes: null,
                sha256: "",
                size: 0,
              }));
              throw new FileOpError("SHA_CONFLICT", `File already exists (${relClean})`, 409, {
                path: relClean,
                currentExists: latest.exists,
                currentSha256: latest.sha256,
                expectedExists: false,
              });
            }
            throw err;
          }
        } else {
          await atomicWriteFile(abs, opts.bytes);
        }

        return {
          ok: true,
          path: relClean,
          changed: true,
          existedBefore: state.exists,
          bytes: opts.bytes.byteLength,
          sha256: sha256HexBytes(opts.bytes),
          ...(guardRes.snapshot ? { snapshotId: guardRes.snapshot.id } : {}),
          ...(guardRes.warning ? { warning: guardRes.warning } : {}),
        };
      } finally {
        await guardRes.release?.();
      }
    });
  });
}

/**
 * Display-only diff between current file on disk and a stored raw-byte snapshot.
 * Always returns raw-byte `currentSha256` (including for binary files) and `originalSha256`.
 */
export async function diffRepoSnapshot(opts: {
  snapshots: SnapshotStore;
  root: string;
  repoId: string;
  snapshotId: string;
}): Promise<DiffSnapshotResult> {
  const rec = await opts.snapshots.get(opts.repoId, opts.snapshotId);
  if (!rec) return { ok: false, error: "Snapshot not found" };

  const abs = await resolveRepoPath(opts.root, rec.relPath);
  const state = await readRawFileState(abs);
  const origBytes = rec.existed ? (rec.originalBytes ?? new Uint8Array(0)) : new Uint8Array(0);
  const origDec = rec.existed ? decodeTextBytes(origBytes) : { ok: true as const, data: { content: "" } };
  const curDec =
    state.exists && state.rawBytes
      ? decodeTextBytes(state.rawBytes)
      : { ok: true as const, data: { content: "" } };

  const isBinary = !origDec.ok || !curDec.ok;
  let patch = "";
  if (!isBinary) {
    try {
      patch = Bun.diff.createPatch(curDec.data.content, origDec.data.content);
    } catch {
      patch = "";
    }
  }

  return {
    ok: true,
    path: rec.relPath,
    currentExists: state.exists,
    currentSha256: state.sha256,
    originalSha256: rec.originalSha256,
    isBinary,
    diff: patch,
  };
}

/**
 * Unified snapshot revert enforcing write policy (even with `force`), conflict guard,
 * pre-revert pinned safety snapshot, and byte-exact restoration without nested-lock deadlocks.
 */
export async function revertRepoSnapshot(opts: RevertSnapshotOptions): Promise<RevertSnapshotResult> {
  return runUnderMaintenanceLease(opts.maintenance, async () => {
    enforceWritePolicy(opts.policy);
    const record: SnapshotRecord | null = await opts.snapshots.get(opts.policy.repoId, opts.snapshotId);
    if (!record) {
      throw new FileOpError("NOT_FOUND", `Snapshot not found: ${opts.snapshotId}`, 404);
    }
    const abs = await resolveRepoPath(opts.policy.root, record.relPath);
    const relClean = toRepoRelative(opts.policy.root, abs).replaceAll("\\", "/");

    return withFileLock(abs, async () => {
      const state = await readRawFileState(abs);
      validateConflictGuards(relClean, state, {
        expectedExists: opts.expectedCurrentExists,
        expectedSha256: opts.expectedCurrentSha256,
        force: opts.force,
        requireConflictGuard: opts.requireConflictGuard,
        mode: "overwrite",
      });

      // Commit & pin pre-revert safety snapshot so the revert itself is reversible.
      const preRevertGuard = await ensureBackupBeforeMutate({
        snapshots: opts.snapshots,
        repoId: opts.policy.repoId,
        relPath: relClean,
        existed: state.exists,
        originalLoaded: true,
        originalBytes: state.rawBytes,
        allowEditsWithoutBackup: opts.allowEditsWithoutBackup,
      });
      if (!preRevertGuard.ok) {
        throw new FileOpError(
          "BACKUP_FAILED",
          preRevertGuard.error ?? "Pre-revert safety snapshot could not be created",
          400,
        );
      }

      try {
        if (record.existed) {
          const restoreBytes = record.originalBytes ?? new Uint8Array(0);
          await atomicWriteFile(abs, restoreBytes);
          return {
            ok: true,
            path: relClean,
            restoredExisted: true,
            restoredSha256: sha256HexBytes(restoreBytes),
            ...(preRevertGuard.snapshot ? { preRevertSnapshotId: preRevertGuard.snapshot.id } : {}),
            ...(preRevertGuard.warning ? { warning: preRevertGuard.warning } : {}),
          };
        } else {
          await withWindowsRetry(() => rm(abs, { force: true, maxRetries: 4, retryDelay: 50 }));
          return {
            ok: true,
            path: relClean,
            restoredExisted: false,
            restoredSha256: "",
            ...(preRevertGuard.snapshot ? { preRevertSnapshotId: preRevertGuard.snapshot.id } : {}),
            ...(preRevertGuard.warning ? { warning: preRevertGuard.warning } : {}),
          };
        }
      } finally {
        await preRevertGuard.release?.();
      }
    });
  });
}

export type { LockMode, PathLockSpec };
export { withFileLock, withPathLocks };
