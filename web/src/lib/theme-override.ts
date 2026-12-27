export interface CustomTheme {
  light: Record<string, string>;
  dark: Record<string, string>;
  updatedAt?: string | null;
}

export const ALLOWED_THEME_VARS = [
  "--background",
  "--sidebar",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--destructive",
  "--destructive-foreground",
  "--success",
  "--warning",
  "--border",
  "--input",
  "--ring",
  "--radius",
] as const;

const ALLOWED_SET = new Set<string>(ALLOWED_THEME_VARS);
const UNSAFE_VALUE_RE = /[;{}<>\r\n]|url\s*\(|@import|expression\s*\(/i;
const STYLE_ID = "gmcp-custom-theme";
const CACHE_KEY = "gmcp.customTheme.cache";

function normalizeKey(raw: string): string {
  const k = raw.trim().toLowerCase();
  return k.startsWith("--") ? k : `--${k}`;
}

function isSafeValue(val: string): boolean {
  const trimmed = val.trim();
  return trimmed.length > 0 && trimmed.length <= 128 && !UNSAFE_VALUE_RE.test(trimmed);
}

function filterVars(
  input: unknown,
  target: Record<string, string>,
  counts: { ignored: number },
): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  for (const [rawKey, rawVal] of Object.entries(input as Record<string, unknown>)) {
    const key = normalizeKey(rawKey);
    if (!ALLOWED_SET.has(key)) {
      counts.ignored++;
      continue;
    }
    if (typeof rawVal !== "string" || !isSafeValue(rawVal)) {
      counts.ignored++;
      continue;
    }
    target[key] = rawVal.trim();
  }
}

function parseCssBlock(body: string, target: Record<string, string>, counts: { ignored: number }): void {
  const clean = body.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const part of clean.split(";")) {
    const idx = part.indexOf(":");
    if (idx === -1) continue;
    const rawKey = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!rawKey) continue;
    const key = normalizeKey(rawKey);
    if (!ALLOWED_SET.has(key) || !isSafeValue(rawVal)) {
      counts.ignored++;
      continue;
    }
    target[key] = rawVal;
  }
}

export interface ParsedThemeResult {
  light: Record<string, string>;
  dark: Record<string, string>;
  ignoredCount: number;
  appliedCount: number;
  format: "json" | "css";
}

export function parseThemeInput(raw: string): { ok: true; data: ParsedThemeResult } | { ok: false; error: string } {
  const text = raw.trim();
  if (!text) return { ok: false, error: "Paste tweakcn JSON or :root / .dark CSS first." };

  const light: Record<string, string> = {};
  const dark: Record<string, string> = {};
  const counts = { ignored: 0 };

  if (text.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, error: "Invalid JSON. Check for missing commas or quotes." };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Theme JSON must be an object." };
    }
    const obj = parsed as Record<string, unknown>;
    const cssVars =
      obj.cssVars && typeof obj.cssVars === "object" && !Array.isArray(obj.cssVars)
        ? (obj.cssVars as Record<string, unknown>)
        : obj;

    if (cssVars.theme) {
      filterVars(cssVars.theme, light, counts);
    }
    if (cssVars.light) {
      filterVars(cssVars.light, light, counts);
    }
    if (cssVars.dark) {
      filterVars(cssVars.dark, dark, counts);
    }
    const appliedCount = Object.keys(light).length + Object.keys(dark).length;
    if (appliedCount === 0) {
      return {
        ok: false,
        error: "No supported color or radius tokens found. Expected cssVars.light / cssVars.dark or light / dark objects.",
      };
    }
    return { ok: true, data: { light, dark, ignoredCount: counts.ignored, appliedCount, format: "json" } };
  }

  // CSS mode (:root { ... } and .dark { ... })
  const rootMatch = text.match(/:root\s*\{([\s\S]*?)\}/i);
  const darkMatch = text.match(/\.dark\s*\{([\s\S]*?)\}/i);
  if (!rootMatch && !darkMatch) {
    return { ok: false, error: "Paste tweakcn JSON or CSS containing :root { ... } and/or .dark { ... }." };
  }
  if (rootMatch?.[1]) parseCssBlock(rootMatch[1], light, counts);
  if (darkMatch?.[1]) parseCssBlock(darkMatch[1], dark, counts);

  const appliedCount = Object.keys(light).length + Object.keys(dark).length;
  if (appliedCount === 0) {
    return { ok: false, error: "No supported color or radius tokens found in CSS blocks." };
  }
  return { ok: true, data: { light, dark, ignoredCount: counts.ignored, appliedCount, format: "css" } };
}

function buildCss(theme: CustomTheme): string {
  const sections: string[] = [];
  const lightEntries = Object.entries(theme.light).filter(([k, v]) => ALLOWED_SET.has(k) && isSafeValue(v));
  const darkEntries = Object.entries(theme.dark).filter(([k, v]) => ALLOWED_SET.has(k) && isSafeValue(v));
  if (lightEntries.length > 0) {
    sections.push(`:root {\n${lightEntries.map(([k, v]) => `  ${k}: ${v};`).join("\n")}\n}`);
  }
  if (darkEntries.length > 0) {
    sections.push(`.dark {\n${darkEntries.map(([k, v]) => `  ${k}: ${v};`).join("\n")}\n}`);
  }
  return sections.join("\n\n");
}

export function applyCustomTheme(theme: CustomTheme | null): void {
  const doc = (globalThis as {
    document?: {
      getElementById(id: string): { id: string; textContent: string | null; remove(): void } | null;
      createElement(tag: string): { id: string; textContent: string | null; remove(): void };
      head: { appendChild(el: { id: string; textContent: string | null; remove(): void }): void };
    };
  }).document;
  if (!doc) return;
  const existing = doc.getElementById(STYLE_ID);
  if (!theme || (Object.keys(theme.light).length === 0 && Object.keys(theme.dark).length === 0)) {
    existing?.remove();
    return;
  }
  const css = buildCss(theme);
  if (!css) {
    existing?.remove();
    return;
  }
  const styleEl = existing ?? doc.createElement("style");
  styleEl.id = STYLE_ID;
  styleEl.textContent = css;
  if (!existing) doc.head.appendChild(styleEl);
}

export function saveCachedCustomTheme(theme: CustomTheme | null): void {
  try {
    if (!theme || (Object.keys(theme.light).length === 0 && Object.keys(theme.dark).length === 0)) {
      localStorage.removeItem(CACHE_KEY);
      return;
    }
    localStorage.setItem(CACHE_KEY, JSON.stringify(theme));
  } catch {
    // ignore storage errors
  }
}

export function loadCachedCustomTheme(): CustomTheme | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CustomTheme>;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      light: parsed.light && typeof parsed.light === "object" ? parsed.light : {},
      dark: parsed.dark && typeof parsed.dark === "object" ? parsed.dark : {},
      updatedAt: parsed.updatedAt ?? null,
    };
  } catch {
    return null;
  }
}
