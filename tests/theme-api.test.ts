import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { AuditLog } from "../src/security/audit.ts";
import { createAdminRoutes } from "../src/http/routes-admin.ts";
import { createAdminV2Routes } from "../src/http/routes-admin-v2.ts";
import { RepoEventBus } from "../src/mcp/events.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { parseThemeInput } from "../web/src/lib/theme-override.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-theme-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.stop(true);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

// Real tweakcn Catppuccin-style theme JSON (unprefixed keys, fonts, shadows, charts, no success/warning)
const REAL_TWEAKCN_CATPPUCCIN = {
  name: "catppuccin",
  type: "registry:style",
  cssVars: {
    theme: {
      "font-sans": "Montserrat, sans-serif",
      "font-mono": "Fira Code, monospace",
      radius: "0.35rem",
      "shadow-2xs": "0px 4px 6px 0px hsl(240 30% 25% / 0.06)",
    },
    light: {
      background: "oklch(0.9578 0.0058 264.5321)",
      foreground: "oklch(0.4355 0.0430 279.3250)",
      card: "oklch(1.0000 0 0)",
      "card-foreground": "oklch(0.4355 0.0430 279.3250)",
      popover: "oklch(0.8575 0.0145 268.4756)",
      "popover-foreground": "oklch(0.4355 0.0430 279.3250)",
      primary: "oklch(0.5547 0.2503 297.0156)",
      "primary-foreground": "oklch(1.0000 0 0)",
      secondary: "oklch(0.8575 0.0145 268.4756)",
      "secondary-foreground": "oklch(0.4355 0.0430 279.3250)",
      muted: "oklch(0.9060 0.0117 264.5071)",
      "muted-foreground": "oklch(0.5471 0.0343 279.0837)",
      accent: "oklch(0.6820 0.1448 235.3822)",
      "accent-foreground": "oklch(1.0000 0 0)",
      destructive: "oklch(0.5505 0.2155 19.8095)",
      "destructive-foreground": "oklch(1.0000 0 0)",
      border: "oklch(0.8083 0.0174 271.1982)",
      input: "oklch(0.8575 0.0145 268.4756)",
      ring: "oklch(0.5547 0.2503 297.0156)",
      sidebar: "oklch(0.9335 0.0087 264.5206)",
      "chart-1": "oklch(0.5547 0.2503 297.0156)",
      "sidebar-ring": "oklch(0.5547 0.2503 297.0156)",
      "font-serif": "Georgia, serif",
      "shadow-md": "0px 4px 6px 0px hsl(240 30% 25% / 0.12)",
    },
    dark: {
      background: "oklch(0.2155 0.0254 284.0647)",
      foreground: "oklch(0.8787 0.0426 272.2767)",
      card: "oklch(0.2429 0.0304 283.9110)",
      "card-foreground": "oklch(0.8787 0.0426 272.2767)",
      popover: "oklch(0.4037 0.0320 280.1520)",
      "popover-foreground": "oklch(0.8787 0.0426 272.2767)",
      primary: "oklch(0.7871 0.1187 304.7693)",
      "primary-foreground": "oklch(0.2429 0.0304 283.9110)",
      secondary: "oklch(0.4765 0.0340 278.6430)",
      "secondary-foreground": "oklch(0.8787 0.0426 272.2767)",
      muted: "oklch(0.2973 0.0294 276.2144)",
      "muted-foreground": "oklch(0.7510 0.0396 273.9320)",
      accent: "oklch(0.8467 0.0833 210.2545)",
      "accent-foreground": "oklch(0.2429 0.0304 283.9110)",
      destructive: "oklch(0.7556 0.1297 2.7642)",
      "destructive-foreground": "oklch(0.2429 0.0304 283.9110)",
      border: "oklch(0.3240 0.0319 281.9784)",
      input: "oklch(0.3240 0.0319 281.9784)",
      ring: "oklch(0.7871 0.1187 304.7693)",
      sidebar: "oklch(0.1828 0.0204 284.2039)",
      "chart-1": "oklch(0.7871 0.1187 304.7693)",
      "font-sans": "Montserrat, sans-serif",
      "shadow-lg": "0px 4px 6px 0px hsl(240 30% 25% / 0.12)",
      // Unsafe value should be ignored, not reject the whole theme
      success: "red; background-image: url(https://evil.example)",
    },
  },
};

describe("Custom theme API & tweakcn parser", () => {
  test("parseThemeInput handles real tweakcn JSON (light & dark), adds -- prefix, ignores fonts/shadows/charts, keeps defaults for missing colors", () => {
    const out = parseThemeInput(JSON.stringify(REAL_TWEAKCN_CATPPUCCIN));
    expect(out.ok).toBe(true);
    if (!out.ok) return;

    expect(out.data.format).toBe("json");
    // Unprefixed keys normalized with --
    expect(out.data.light["--background"]).toBe("oklch(0.9578 0.0058 264.5321)");
    expect(out.data.light["--primary"]).toBe("oklch(0.5547 0.2503 297.0156)");
    expect(out.data.light["--radius"]).toBe("0.35rem");
    expect(out.data.dark["--background"]).toBe("oklch(0.2155 0.0254 284.0647)");
    expect(out.data.dark["--primary"]).toBe("oklch(0.7871 0.1187 304.7693)");
    expect(out.data.dark["--sidebar"]).toBe("oklch(0.1828 0.0204 284.2039)");

    // Missing / unsafe colors omitted so defaults stay active
    expect(out.data.light["--success"]).toBeUndefined();
    expect(out.data.light["--warning"]).toBeUndefined();
    expect(out.data.dark["--success"]).toBeUndefined();
    expect(out.data.dark["--warning"]).toBeUndefined();

    // Fonts, shadows, charts ignored
    expect(out.data.light["--font-sans"]).toBeUndefined();
    expect(out.data.light["--shadow-md"]).toBeUndefined();
    expect(out.data.light["--chart-1"]).toBeUndefined();
    expect(out.data.dark["--font-sans"]).toBeUndefined();
    expect(out.data.dark["--shadow-lg"]).toBeUndefined();
    expect(out.data.ignoredCount).toBeGreaterThanOrEqual(10);
  });

  test("parseThemeInput handles CSS :root and .dark blocks", () => {
    const css = `
      :root {
        --background: #ffffff;
        --primary: #2563eb;
        --font-sans: Inter, sans-serif;
        --radius: 0.5rem;
      }
      .dark {
        --background: #09090b;
        --card: #18181b;
        --shadow-sm: 0 1px 2px rgba(0,0,0,0.5);
      }
    `;
    const out = parseThemeInput(css);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.data.format).toBe("css");
    expect(out.data.light["--background"]).toBe("#ffffff");
    expect(out.data.light["--radius"]).toBe("0.5rem");
    expect(out.data.light["--font-sans"]).toBeUndefined();
    expect(out.data.dark["--background"]).toBe("#09090b");
    expect(out.data.dark["--card"]).toBe("#18181b");
    expect(out.data.dark["--shadow-sm"]).toBeUndefined();
    expect(out.data.ignoredCount).toBe(2);
  });

  test("GET / POST / DELETE /api/admin/theme enforce auth, persist real tweakcn JSON to data/theme.json, and reset cleanly", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    await mkdir(dataDir, { recursive: true });

    const { config, store: configStore } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    const tokens = new TokenStore(dataDir);
    await tokens.load();
    const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
    const events = new RepoEventBus();
    const snapshots = new SnapshotStore(dataDir);
    const repos = new RepoRegistryStore(dataDir, tokens);
    await repos.load();

    const instanceId = Bun.randomUUIDv7();
    const getPublicBaseUrl = () => config.publicBaseUrl;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createAdminRoutes({ config, configStore, tokens, repos, audit, version: "test", instanceId, dataDir, getPublicBaseUrl }),
        ...createAdminV2Routes({ config, configStore, repos, tokens, audit, events, snapshots, version: "test", serverName: "gmcp-test", instanceId, dataDir, getPublicBaseUrl }),
      },
      fetch() {
        return Response.json({ ok: false, error: "Not found" }, { status: 404 });
      },
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");
    const adminToken = await tokens.getAdminToken();
    const auth = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    // Auth required
    expect((await fetch(`${base}/api/admin/theme`)).status).toBe(401);
    expect((await fetch(`${base}/api/admin/theme`, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await fetch(`${base}/api/admin/theme`, { method: "DELETE" })).status).toBe(401);

    // Save real tweakcn JSON directly
    const saveRes = await fetch(`${base}/api/admin/theme`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify(REAL_TWEAKCN_CATPPUCCIN),
    });
    expect(saveRes.status).toBe(200);
    const saved = (await saveRes.json()) as {
      ok: boolean;
      light: Record<string, string>;
      dark: Record<string, string>;
      updatedAt: string | null;
      ignoredCount: number;
    };
    expect(saved.ok).toBe(true);
    expect(saved.updatedAt).toBeTruthy();
    expect(saved.light["--primary"]).toBe("oklch(0.5547 0.2503 297.0156)");
    expect(saved.light["--radius"]).toBe("0.35rem");
    expect(saved.dark["--background"]).toBe("oklch(0.2155 0.0254 284.0647)");
    expect(saved.dark["--success"]).toBeUndefined();
    expect(saved.light["--font-sans"]).toBeUndefined();
    expect(saved.ignoredCount).toBeGreaterThanOrEqual(10);

    // Persisted on disk in data/theme.json
    const disk = JSON.parse(await Bun.file(path.join(dataDir, "theme.json")).text()) as {
      light: Record<string, string>;
      dark: Record<string, string>;
    };
    expect(disk.light["--background"]).toBe("oklch(0.9578 0.0058 264.5321)");
    expect(disk.dark["--sidebar"]).toBe("oklch(0.1828 0.0204 284.2039)");

    // GET returns persisted theme
    const getRes = await fetch(`${base}/api/admin/theme`, { headers: { authorization: `Bearer ${adminToken}` } });
    expect(getRes.status).toBe(200);
    const fetched = (await getRes.json()) as { light: Record<string, string>; dark: Record<string, string> };
    expect(fetched.light["--primary"]).toBe("oklch(0.5547 0.2503 297.0156)");
    expect(fetched.dark["--primary"]).toBe("oklch(0.7871 0.1187 304.7693)");

    // DELETE resets back to empty
    const delRes = await fetch(`${base}/api/admin/theme`, { method: "DELETE", headers: { authorization: `Bearer ${adminToken}` } });
    expect(delRes.status).toBe(200);
    const afterReset = (await (await fetch(`${base}/api/admin/theme`, { headers: { authorization: `Bearer ${adminToken}` } })).json()) as {
      light: Record<string, string>;
      dark: Record<string, string>;
      updatedAt: string | null;
    };
    expect(afterReset.light).toEqual({});
    expect(afterReset.dark).toEqual({});
    expect(afterReset.updatedAt).toBeNull();
  });
});
