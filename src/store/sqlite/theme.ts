import { ALLOWED_THEME_VARS } from "../../../web/src/lib/theme-override.ts";
import type { GmcpDatabase } from "../database.ts";

export interface StoredTheme {
  light: Record<string, string>;
  dark: Record<string, string>;
  updatedAt: string | null;
}

export const EMPTY_THEME: StoredTheme = {
  light: {},
  dark: {},
  updatedAt: null,
};

const ALLOWED_THEME_VAR_SET = new Set<string>(ALLOWED_THEME_VARS);
const UNSAFE_THEME_VALUE_RE = /[;{}<>\r\n]|url\s*\(|@import|expression\s*\(/i;

function filterThemeMap(input: unknown, target: Record<string, string>, counts: { ignored: number }): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  for (const [rawKey, rawVal] of Object.entries(input as Record<string, unknown>)) {
    const k = rawKey.trim().toLowerCase();
    const key = k.startsWith("--") ? k : `--${k}`;
    if (!ALLOWED_THEME_VAR_SET.has(key) || typeof rawVal !== "string") {
      counts.ignored++;
      continue;
    }
    const val = rawVal.trim();
    if (!val || val.length > 128 || UNSAFE_THEME_VALUE_RE.test(val)) {
      counts.ignored++;
      continue;
    }
    target[key] = val;
  }
}

export function parseThemePayload(
  body: unknown,
  nowIso = new Date().toISOString(),
): { ok: true; theme: StoredTheme; ignoredCount: number } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Theme payload must be a JSON object" };
  }
  const obj = body as Record<string, unknown>;
  const cssVars =
    obj.cssVars && typeof obj.cssVars === "object" && !Array.isArray(obj.cssVars)
      ? (obj.cssVars as Record<string, unknown>)
      : obj;

  const light: Record<string, string> = {};
  const dark: Record<string, string> = {};
  const counts = { ignored: 0 };
  if (cssVars.theme) filterThemeMap(cssVars.theme, light, counts);
  if (cssVars.light) filterThemeMap(cssVars.light, light, counts);
  if (cssVars.dark) filterThemeMap(cssVars.dark, dark, counts);

  return {
    ok: true,
    theme: {
      light,
      dark,
      updatedAt: nowIso,
    },
    ignoredCount: counts.ignored,
  };
}

function normalizeStoredTheme(raw: unknown): StoredTheme {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { light: {}, dark: {}, updatedAt: null };
  }
  const obj = raw as Partial<StoredTheme>;
  return {
    light: obj.light && typeof obj.light === "object" && !Array.isArray(obj.light) ? { ...obj.light } : {},
    dark: obj.dark && typeof obj.dark === "object" && !Array.isArray(obj.dark) ? { ...obj.dark } : {},
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : null,
  };
}

export class SqliteThemeStore {
  private readonly db: GmcpDatabase;

  constructor(db: GmcpDatabase) {
    this.db = db;
  }

  async load(): Promise<StoredTheme> {
    return this.get();
  }

  get(): StoredTheme {
    using stmt = this.db.raw.prepare<{ record_json: string }, []>(
      "SELECT record_json FROM theme WHERE singleton = 1",
    );
    const row = stmt.get();
    if (!row) {
      return { light: {}, dark: {}, updatedAt: null };
    }
    return normalizeStoredTheme(JSON.parse(row.record_json));
  }

  async replace(next: StoredTheme): Promise<StoredTheme> {
    const normalized = normalizeStoredTheme(next);
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        using stmt = this.db.raw.prepare(
          "INSERT INTO theme (singleton, record_json) VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET record_json = excluded.record_json",
        );
        stmt.run(JSON.stringify(normalized));
        return normalized;
      }),
    );
  }

  async reset(): Promise<StoredTheme> {
    return this.replace({ light: {}, dark: {}, updatedAt: null });
  }

  async applyPayload(
    body: unknown,
  ): Promise<{ ok: true; theme: StoredTheme; ignoredCount: number } | { ok: false; error: string }> {
    const parsed = parseThemePayload(body);
    if (!parsed.ok) return parsed;
    const saved = await this.replace(parsed.theme);
    return { ok: true, theme: saved, ignoredCount: parsed.ignoredCount };
  }
}
