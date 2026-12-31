import { EMPTY_THEME, type StoredTheme } from "../store/sqlite/theme.ts";
import { ALLOWED_THEME_VARS } from "../../web/src/lib/theme-override.ts";
import { json, type AdminV2Context, type RouteMap } from "./admin-v2-shared.ts";

const ALLOWED_THEME_VAR_SET = new Set<string>(ALLOWED_THEME_VARS);
const UNSAFE_THEME_VALUE_RE = /[;{}<>\r\n]|url\s*\(|@import|expression\s*\(/i;

const filterThemeMap = (input: unknown, target: Record<string, string>, counts: { ignored: number }) => {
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
};

export function createAdminConfigRoutes(ctx: AdminV2Context): RouteMap {
  const themeGet = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const saved = ctx.deps.theme ? await ctx.deps.theme.load() : EMPTY_THEME;
    return json({ ok: true, light: saved.light ?? {}, dark: saved.dark ?? {}, updatedAt: saved.updatedAt ?? null });
  };

  const themePost = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    if (!ctx.deps.theme) {
      return json({ ok: false, error: "Theme store not available" }, 501);
    }
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ ok: false, error: "Theme payload must be a JSON object" }, 400);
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

    const next: StoredTheme = {
      light,
      dark,
      updatedAt: new Date().toISOString(),
    };
    await ctx.deps.theme.replace(next);
    return json({ ok: true, ...next, ignoredCount: counts.ignored });
  };

  const themeDelete = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    if (!ctx.deps.theme) {
      return json({ ok: false, error: "Theme store not available" }, 501);
    }
    await ctx.deps.theme.replace({ light: {}, dark: {}, updatedAt: null });
    return json({ ok: true, light: {}, dark: {}, updatedAt: null });
  };

  const exportConfig = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const repos = await ctx.deps.repos.get();
    return new Response(
      JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          version: ctx.deps.version,
          config: ctx.deps.config,
          repos,
        },
        null,
        2,
      ) + "\n",
      {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "content-disposition": 'attachment; filename="gmcp-backup.json"',
        },
      },
    );
  };

  const pairingCode = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    if (!ctx.deps.oauth) return json({ ok: false, error: "OAuth store not available" }, 501);
    const created = ctx.deps.oauth.createPairingCode();
    return json({ ok: true, ...created });
  };

  return {
    "/api/admin/theme": { GET: themeGet, POST: themePost, DELETE: themeDelete },
    "/api/admin/export": { GET: exportConfig },
    "/api/admin/pin/pairing-code": { POST: pairingCode },
  };
}
