import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { convert, ConvertError } from "@p10node/convert";
import {
  extractFormFields,
  extractOutline,
  extractText,
  getDocumentProxy,
  getMeta,
} from "unpdf";
import { renderPdfPagesWindows, runWinOcr } from "./win-media.ts";

export const DOC_EXTS = new Set([
  ".docx",
  ".docm",
  ".dotx",
  ".doc",
  ".rtf",
  ".odt",
  ".ott",
  ".fodt",
  ".pages",
  ".eml",
  ".msg",
]);

export const SHEET_EXTS = new Set([
  ".xlsx",
  ".xlsm",
  ".xltx",
  ".xls",
  ".ods",
  ".ots",
  ".fods",
  ".numbers",
]);

export const SLIDE_EXTS = new Set([
  ".pptx",
  ".pptm",
  ".potx",
  ".ppsx",
  ".ppt",
  ".odp",
  ".otp",
  ".fodp",
  ".key",
  ".vsdx",
]);

export const CSV_EXTS = new Set([".csv", ".tsv"]);

export const MEDIA_IMAGE_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".heic",
  ".avif",
]);

const MAX_OFFICE_OUTPUT_BYTES = 20 * 1024 * 1024;
const MAX_SCANNED_OCR_PAGES = 10;

export function truncateText(
  text: string,
  maxChars: number,
): { text: string; totalChars: number; truncated: boolean } {
  const totalChars = text.length;
  if (totalChars <= maxChars) {
    return { text, totalChars, truncated: false };
  }
  return {
    text: text.slice(0, maxChars),
    totalChars,
    truncated: true,
  };
}

/**
 * Pure-TS RFC 4180 CSV/TSV parser supporting UTF-8 BOM, CRLF/LF, quoted fields, escaped "",
 * and embedded commas/newlines, with 1-based startRow / maxRows pagination.
 */
export function extractCsv(
  rawText: string,
  opts?: { delimiter?: "," | "\t"; startRow?: number; maxRows?: number },
): {
  delimiter: "," | "\t";
  totalRows: number;
  startRow: number;
  returnedRows: number;
  truncated: boolean;
  headers: string[];
  rows: string[][];
  text: string;
} {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const delim: "," | "\t" = opts?.delimiter ?? ",";
  const parsed: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      parsed.push(row);
      row = [];
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      parsed.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    parsed.push(row);
  }

  // Drop trailing completely empty line if present.
  while (parsed.length > 0 && parsed[parsed.length - 1]!.length === 1 && parsed[parsed.length - 1]![0] === "") {
    parsed.pop();
  }

  const totalRows = parsed.length;
  const headers = parsed[0] ?? [];
  const startRow = Math.max(1, opts?.startRow ?? 1);
  const maxRows = Math.max(1, Math.min(2000, opts?.maxRows ?? 200));
  const sliceStart = Math.min(totalRows, startRow - 1);
  const sliceEnd = Math.min(totalRows, sliceStart + maxRows);
  const rows = parsed.slice(sliceStart, sliceEnd);
  const truncated = sliceEnd < totalRows;

  const formatted = rows
    .map((r, idx) => `${startRow + idx}: ${r.join(delim === "\t" ? "\t" : " | ")}`)
    .join("\n");

  return {
    delimiter: delim,
    totalRows,
    startRow,
    returnedRows: rows.length,
    truncated,
    headers,
    rows,
    text: formatted,
  };
}

export interface ExtractPdfOptions {
  pages?: number[] | undefined;
  startPage?: number;
  maxPages?: number;
  includeOutline?: boolean;
  ocr?: boolean;
  ocrLanguage?: string | undefined;
  pdfPath?: string | undefined;
  password?: string | undefined;
  maxScannedOcrPages?: number;
  ocrTimeoutMs?: number;
  pdfRenderTimeoutMs?: number;
}

export interface ExtractPdfResult {
  ok: boolean;
  error?: string;
  totalPages?: number;
  selectedPages?: number[];
  text?: string;
  meta?: Record<string, unknown>;
  outline?: unknown[];
  formFields?: Array<{ name: string; type: string; value: string | null; pageNumber: number | null }>;
  ocrUsedPages?: number[];
}

export async function extractPdf(
  bytes: Uint8Array,
  opts: ExtractPdfOptions = {},
): Promise<ExtractPdfResult> {
  // Always copy buffer because PDF.js transfers/detaches the input Uint8Array.
  const freshCopy = new Uint8Array(bytes);
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
  try {
    pdf = await getDocumentProxy(freshCopy, {
      verbosity: 0,
      ...(opts.password ? { password: opts.password } : {}),
    });

    const totalPages = pdf.numPages;
    let selectedPages: number[];
    if (opts.pages && opts.pages.length > 0) {
      selectedPages = opts.pages.filter((p) => p >= 1 && p <= totalPages).slice(0, 50);
    } else {
      const start = Math.max(1, opts.startPage ?? 1);
      const count = Math.max(1, Math.min(50, opts.maxPages ?? 20));
      selectedPages = [];
      for (let p = start; p <= totalPages && selectedPages.length < count; p++) {
        selectedPages.push(p);
      }
    }

    const extracted = await extractText(pdf, { pages: selectedPages, mergePages: false });
    const pageTexts = [...extracted.text];

    // Optional OCR fallback for scanned/sparse PDF pages (Windows only).
    const maxScannedOcrPages = Math.max(1, opts.maxScannedOcrPages ?? MAX_SCANNED_OCR_PAGES);
    const ocrUsedPages: number[] = [];
    if (opts.ocr && opts.pdfPath && process.platform === "win32") {
      const sparsePages: Array<{ page: number; idx: number }> = [];
      for (let i = 0; i < selectedPages.length; i++) {
        const t = (pageTexts[i] ?? "").trim();
        if (t.length < 20 && sparsePages.length < maxScannedOcrPages) {
          sparsePages.push({ page: selectedPages[i]!, idx: i });
        }
      }
      if (sparsePages.length > 0) {
        const workDir = await mkdtemp(path.join(os.tmpdir(), "gmcp-pdfocr-"));
        try {
          const rendered = await renderPdfPagesWindows(opts.pdfPath, workDir, {
            pages: sparsePages.map((s) => s.page),
            maxPages: maxScannedOcrPages,
            tileWidth: 1400,
            ...(opts.pdfRenderTimeoutMs !== undefined ? { timeoutMs: opts.pdfRenderTimeoutMs } : {}),
          });
          if (rendered.ok) {
            for (const sp of sparsePages) {
              const r = rendered.rendered.find((x) => x.page === sp.page);
              if (r?.path) {
                const ocrRes = await runWinOcr(r.path, {
                  language: opts.ocrLanguage,
                  ...(opts.ocrTimeoutMs !== undefined ? { timeoutMs: opts.ocrTimeoutMs } : {}),
                });
                if (ocrRes.ok && ocrRes.text.trim()) {
                  pageTexts[sp.idx] = ocrRes.text.trim();
                  ocrUsedPages.push(sp.page);
                }
              }
            }
          }
        } finally {
          await rm(workDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }).catch(() => {});
        }
      }
    }

    const metaRaw = await getMeta(pdf).catch(() => null);
    const meta: Record<string, unknown> = {};
    if (metaRaw?.info) {
      for (const k of ["Title", "Author", "Subject", "Keywords", "Creator", "Producer", "CreationDate", "ModDate", "PDFFormatVersion"] as const) {
        const v = metaRaw.info[k];
        if (v !== undefined && v !== null && v !== "") meta[k] = v;
      }
    }

    const outline = opts.includeOutline ? await extractOutline(pdf).catch(() => []) : undefined;
    const rawFields = await extractFormFields(pdf).catch(() => []);
    const filledFields = rawFields.filter((f) => f.value !== null && f.value !== "");

    const combinedText = selectedPages
      .map((p, i) => `--- Page ${p} ---\n${pageTexts[i] ?? ""}`)
      .join("\n\n");

    return {
      ok: true,
      totalPages,
      selectedPages,
      text: combinedText,
      ...(Object.keys(meta).length > 0 ? { meta } : {}),
      ...(outline && outline.length > 0 ? { outline } : {}),
      ...(filledFields.length > 0 ? { formFields: filledFields } : {}),
      ...(ocrUsedPages.length > 0 ? { ocrUsedPages } : {}),
    };
  } catch (err) {
    const name = err && typeof err === "object" && "name" in err ? String((err as { name?: unknown }).name) : "";
    const msg = err instanceof Error ? err.message : String(err);
    if (name === "PasswordException" || /password/i.test(msg)) {
      return {
        ok: false,
        error: opts.password
          ? "Incorrect PDF password. Check the password and retry."
          : "PDF is password-protected. Pass the `password` parameter to unlock it.",
      };
    }
    return { ok: false, error: msg };
  } finally {
    if (pdf) {
      await pdf.loadingTask.destroy().catch(() => {});
    }
  }
}

export interface ExtractOfficeOptions {
  outputFormat?: "md" | "txt";
  sheet?: string | undefined;
  startRow?: number;
  maxRows?: number;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface ExtractOfficeResult {
  ok: boolean;
  error?: string;
  kind?: string;
  from?: string;
  warnings?: string[];
  text?: string;
  csv?: ReturnType<typeof extractCsv>;
}

export async function extractOffice(
  bytes: Uint8Array,
  fileName: string,
  opts: ExtractOfficeOptions = {},
): Promise<ExtractOfficeResult> {
  const ext = path.extname(fileName).toLowerCase();
  const isSheet = SHEET_EXTS.has(ext);
  const isSlide = SLIDE_EXTS.has(ext);
  const isDoc = DOC_EXTS.has(ext);

  if (!isSheet && !isSlide && !isDoc) {
    return { ok: false, error: `Unsupported Office/document extension: ${ext || "(none)"}` };
  }

  let parsedSheet: number | string | undefined;
  if (isSheet && opts.sheet && opts.sheet.trim()) {
    const raw = opts.sheet.trim();
    if (/^\d+$/.test(raw)) {
      parsedSheet = Math.max(0, Number.parseInt(raw, 10) - 1);
    } else {
      parsedSheet = raw;
    }
  }

  const target = isSheet ? "csv" : isSlide ? "txt" : opts.outputFormat === "txt" ? "txt" : "md";
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? 30_000);

  const maxOutputBytes = Math.max(1, opts.maxOutputBytes ?? MAX_OFFICE_OUTPUT_BYTES);
  try {
    const converted = await convert(bytes, {
      name: fileName,
      to: target,
      ...(parsedSheet !== undefined ? { sheet: parsedSheet } : {}),
      maxOutput: maxOutputBytes,
      signal: ac.signal,
    });
    const decodedRaw = new TextDecoder("utf-8", { fatal: false }).decode(converted.data);
    const decoded = decodedRaw.charCodeAt(0) === 0xfeff ? decodedRaw.slice(1) : decodedRaw;

    if (isSheet) {
      const csv = extractCsv(decoded, {
        delimiter: ",",
        startRow: opts.startRow ?? 1,
        maxRows: opts.maxRows ?? 200,
      });
      return {
        ok: true,
        kind: converted.kind,
        ...(converted.from ? { from: converted.from } : {}),
        ...(converted.warnings.length > 0 ? { warnings: converted.warnings } : {}),
        csv,
        text: csv.text,
      };
    }

    return {
      ok: true,
      kind: converted.kind,
      ...(converted.from ? { from: converted.from } : {}),
      ...(converted.warnings.length > 0 ? { warnings: converted.warnings } : {}),
      text: decoded,
    };
  } catch (err) {
    if (err instanceof ConvertError) {
      if (err.code === "too-large") {
        return { ok: false, error: `Converted output exceeded 20 MiB cap: ${err.message}` };
      }
      if (err.code === "unsupported") {
        return { ok: false, error: `Unsupported format or conversion: ${err.message}` };
      }
      return { ok: false, error: err.message };
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (/password|encrypt/i.test(msg)) {
      return { ok: false, error: `Encrypted/password-protected Office file cannot be opened: ${msg}` };
    }
    if (ac.signal.aborted) {
      return { ok: false, error: "Document conversion timed out." };
    }
    return { ok: false, error: msg };
  } finally {
    clearTimeout(timer);
  }
}
