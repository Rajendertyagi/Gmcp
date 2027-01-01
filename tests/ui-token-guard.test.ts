import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const WEB_SRC = path.resolve(import.meta.dir, "..", "web", "src");
const RAW_COLOR_RE = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\boklch\(/g;
const PALETTE_COLOR_RE = /\b(?:bg|text|border)-(?:red|green|emerald|amber|yellow|blue|sky|indigo|purple|pink|zinc|gray|slate|neutral|stone|white|black)(?:\/\d+)?\b/g;
const ARBITRARY_STYLE_RE = /\b(?:z|rounded|shadow|backdrop-blur|p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|gap|text)-\[[^\]]+\]/g;
const RAW_Z_RE = /\bz-(?:0|10|20|30|40|50)\b/g;

async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFiles(full)));
    } else if (/\.(?:ts|tsx|css)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

describe("UI token guard", () => {
  test("web/src/index.css defines prefers-reduced-motion fallback and core tokens", async () => {
    const css = await readFile(path.join(WEB_SRC, "index.css"), "utf8");
    expect(css).toContain("prefers-reduced-motion: reduce");
    expect(css).toContain("--radius-2xl");
    expect(css).toContain("--scrim:");
    expect(css).toContain("--overlay-blur:");
    expect(css).toContain("--elev-xs:");
    expect(css).toContain("--elev-sm:");
    expect(css).toContain("--elev-xl:");
    expect(css).toContain("--elev-2xl:");
    expect(css).toContain("--z-overlay:");
    expect(css).toContain("--z-modal:");
    expect(css).toContain("--z-popover:");
  });

  test("components and pages contain no raw colors, palette names, arbitrary values, or raw z-index", async () => {
    const files = await listFiles(WEB_SRC);
    const violations: string[] = [];

    for (const file of files) {
      const rel = path.relative(WEB_SRC, file).replace(/\\/g, "/");
      if (rel === "index.css" || rel === "lib/theme-override.ts") continue;

      const text = await readFile(file, "utf8");
      const lines = text.split(/\r?\n/);
      lines.forEach((line, idx) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;

        for (const [label, re] of [
          ["raw-color", RAW_COLOR_RE],
          ["palette-color", PALETTE_COLOR_RE],
          ["arbitrary-value", ARBITRARY_STYLE_RE],
          ["raw-z-index", RAW_Z_RE],
        ] as const) {
          re.lastIndex = 0;
          const m = re.exec(line);
          if (m) violations.push(`${rel}:${idx + 1} [${label}] ${m[0]}`);
        }
      });
    }

    expect(violations).toEqual([]);
  });
  test("components and pages contain no native browser dialogs (alert/confirm/prompt)", async () => {
    const files = await listFiles(WEB_SRC);
    const nativeDialogRe = /\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/g;
    const violations: string[] = [];

    for (const file of files) {
      const rel = path.relative(WEB_SRC, file).replace(/\\/g, "/");
      const text = await readFile(file, "utf8");
      const lines = text.split(/\r?\n/);
      lines.forEach((line, idx) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
        nativeDialogRe.lastIndex = 0;
        const m = nativeDialogRe.exec(line);
        if (m) violations.push(`${rel}:${idx + 1} [native-dialog] ${m[0]}`);
      });
    }

    expect(violations).toEqual([]);
  });

  test("components and pages follow unified layout contract static bans", async () => {
    const files = await listFiles(WEB_SRC);
    const violations: string[] = [];

    const VIEWPORT_BAN_RE = /\b(?:w-screen|h-screen|100vw)\b/g;
    const ARBITRARY_HAIRLINE_RE = /\b(?:before:|after:)?w-\[1px\]/g;
    const LEGACY_VH_RE = /\b(?:min-|max-)?h-\[[^\]]*?(?<![dls])vh\]/g;
    const DUPLICATED_PAGE_WRAPPER_RE = /\bp-6\s+max-w-6xl\b/g;

    for (const file of files) {
      const rel = path.relative(WEB_SRC, file).replace(/\\/g, "/");
      const text = await readFile(file, "utf8");
      const lines = text.split(/\r?\n/);

      lines.forEach((line, idx) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;

        for (const [label, re] of [
          ["viewport-unit-ban", VIEWPORT_BAN_RE],
          ["arbitrary-1px-ban", ARBITRARY_HAIRLINE_RE],
          ["legacy-vh-ban", LEGACY_VH_RE],
        ] as const) {
          re.lastIndex = 0;
          const m = re.exec(line);
          if (m) violations.push(`${rel}:${idx + 1} [${label}] ${m[0]}`);
        }

        if (rel.startsWith("pages/")) {
          DUPLICATED_PAGE_WRAPPER_RE.lastIndex = 0;
          const m = DUPLICATED_PAGE_WRAPPER_RE.exec(line);
          if (m) violations.push(`${rel}:${idx + 1} [duplicated-page-wrapper] ${m[0]}`);
        }
      });

      if (rel === "components/app-shell.tsx") {
        const mainTagMatch = text.match(/<main\b[^>]*>/s);
        if (mainTagMatch && /\boverflow-x-hidden\b/.test(mainTagMatch[0])) {
          violations.push(`${rel} [main-overflow-x-hidden] <main> must not use overflow-x-hidden`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
