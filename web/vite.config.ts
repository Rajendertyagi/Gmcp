import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { viteSingleFile } from "vite-plugin-singlefile";

/**
 * GMcp compiles the entire Web UI into a single embedded HTML file via vite-plugin-singlefile.
 * PierreCodeView uses @pierre/diffs with `preferredHighlighter: "highlights"` (190 languages in
 * a single compact WASM lexer) and only the `pierre-dark` / `pierre-light` themes.
 * Without this plugin, Vite eagerly inlines every unused Shiki grammar (~200+ languages),
 * Shiki's Oniguruma WASM, and 75+ unused themes (+12 MB).
 */
function pruneUnusedHighlighterAssets(): Plugin {
  const STUB_PREFIX = "\0gmcp-stub:";
  const THEMES_LOADER_ID = "\0gmcp-highlights-themes-loader";
  const STUBBED_IMPORTS = new Set([
    "shiki/langs",
    "shiki/wasm",
    "shiki/core",
    "shiki/engine/oniguruma",
    "shiki/engine/javascript",
    "@pierre/theming/themes",
  ]);

  return {
    name: "gmcp-prune-unused-highlighter-assets",
    enforce: "pre",
    resolveId(source) {
      if (source === "@pierre/highlights/themes/loader") {
        return THEMES_LOADER_ID;
      }
      if (STUBBED_IMPORTS.has(source)) {
        return `${STUB_PREFIX}${source}`;
      }
      return null;
    },
    load(id) {
      if (id === THEMES_LOADER_ID) {
        return [
          `export const themes = {`,
          `  "pierre-dark": () => import("@pierre/highlights/themes/pierre-dark"),`,
          `  "pierre-light": () => import("@pierre/highlights/themes/pierre-light"),`,
          `};`,
        ].join("\n");
      }
      if (id.startsWith(STUB_PREFIX)) {
        const mod = id.slice(STUB_PREFIX.length);
        if (mod === "shiki/langs") return "export const bundledLanguages = {};";
        if (mod === "@pierre/theming/themes") return "export const themes = { getTheme: () => undefined };";
        if (mod === "shiki/core") {
          return "export const createHighlighterCore = async () => { throw new Error('Shiki disabled'); }; export const createCssVariablesTheme = () => ({}); export const normalizeTheme = (t) => t;";
        }
        if (mod === "shiki/engine/oniguruma") return "export const createOnigurumaEngine = async () => null;";
        if (mod === "shiki/engine/javascript") return "export const createJavaScriptRegexEngine = () => null;";
        return "export default {};";
      }
      return null;
    },
  };
}

export default defineConfig({
  plugins: [pruneUnusedHighlighterAssets(), react(), tailwindcss(), viteSingleFile()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    assetsInlineLimit: 100_000_000,
  },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:8788",
      "/health": "http://127.0.0.1:8788",
    },
  },
});
