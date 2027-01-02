export type IntQueryParamResult =
  | { ok: true; value: number }
  | { ok: false; error: string };

const UNSIGNED_INT_RE = /^\d+$/;

export function parsePositiveIntQueryParam(
  raw: string | null,
  opts: { name: string; defaultValue: number; max?: number },
): IntQueryParamResult {
  if (raw === null || raw.trim() === "") {
    const fallback = opts.max !== undefined ? Math.min(opts.defaultValue, opts.max) : opts.defaultValue;
    return { ok: true, value: Math.max(1, Math.floor(fallback)) };
  }
  const trimmed = raw.trim();
  if (!UNSIGNED_INT_RE.test(trimmed)) {
    return { ok: false, error: `${opts.name} must be a positive integer` };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return { ok: false, error: `${opts.name} must be a positive integer` };
  }
  const value = opts.max !== undefined ? Math.min(parsed, opts.max) : parsed;
  return { ok: true, value };
}

export function parseNonNegativeIntQueryParam(
  raw: string | null,
  opts: { name: string; defaultValue?: number; max?: number },
): IntQueryParamResult {
  if (raw === null || raw.trim() === "") {
    return { ok: true, value: Math.max(0, Math.floor(opts.defaultValue ?? 0)) };
  }
  const trimmed = raw.trim();
  if (!UNSIGNED_INT_RE.test(trimmed)) {
    return { ok: false, error: `${opts.name} must be a non-negative integer` };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return { ok: false, error: `${opts.name} must be a non-negative integer` };
  }
  const value = opts.max !== undefined ? Math.min(parsed, opts.max) : parsed;
  return { ok: true, value };
}
