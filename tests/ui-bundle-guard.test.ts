import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import adminHtml from "../web/dist/index.html" with { type: "text" };

const MAX_BUNDLE_BYTES = 5 * 1024 * 1024;
const MIN_BUNDLE_BYTES = 100 * 1024;
const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

describe("@pierre/diffs built-bundle regression guard", () => {
  test("web/package.json pins @pierre/diffs to an exact semver version", async () => {
    const pkgPath = path.resolve(import.meta.dir, "..", "web", "package.json");
    const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as {
      dependencies?: Record<string, string>;
    };
    const version = pkg.dependencies?.["@pierre/diffs"];
    expect(typeof version).toBe("string");
    expect(version).toMatch(EXACT_SEMVER_RE);
  });

  test("web/dist/index.html stays under 5 MB, preserves @pierre/diffs highlights markers, and prunes Shiki Oniguruma payloads", () => {
    const byteLength = Buffer.byteLength(adminHtml, "utf8");
    expect(byteLength).toBeGreaterThan(MIN_BUNDLE_BYTES);
    expect(byteLength).toBeLessThan(MAX_BUNDLE_BYTES);

    for (const marker of ["pierre-dark", "pierre-light", "diffs-container", "Shiki disabled"]) {
      expect(adminHtml).toContain(marker);
    }

    for (const prunedPayload of [
      "onig.wasm",
      "vscode-oniguruma",
      "OnigScanner",
      "OnigString",
      "loadWasm",
      "bundledLanguagesInfo",
    ]) {
      expect(adminHtml).not.toContain(prunedPayload);
    }
  });
});
