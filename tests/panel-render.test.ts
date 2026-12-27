import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildPanelRawResponse, isRenderablePreviewPath } from "../src/util/panel-render.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-panel-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Bun-powered Preview rendering (panel-render)", () => {
  test("isRenderablePreviewPath matches html, svg, md, jsx, tsx", () => {
    expect(isRenderablePreviewPath("index.html")).toBe(true);
    expect(isRenderablePreviewPath("chart.SVG")).toBe(true);
    expect(isRenderablePreviewPath("README.md")).toBe(true);
    expect(isRenderablePreviewPath("Widget.tsx")).toBe(true);
    expect(isRenderablePreviewPath("Widget.jsx")).toBe(true);
    expect(isRenderablePreviewPath("image.png")).toBe(false);
    expect(isRenderablePreviewPath("data.json")).toBe(false);
  });

  test("renders Markdown with YAML frontmatter stripped via Bun.markdown.html", async () => {
    const dir = await makeTempDir();
    const mdPath = path.join(dir, "doc.md");
    await writeFile(mdPath, "---\ntitle: Hidden\n---\n# Hello Panel\n\n| A | B |\n| - | - |\n| 1 | 2 |\n", "utf-8");

    const res = await buildPanelRawResponse(mdPath, "doc.md", false);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const body = await res.text();
    expect(body).toContain("Hello Panel");
    expect(body).toContain("<table>");
    expect(body).not.toContain("title: Hidden");
  });

  test("bundles standalone TSX via Bun.build and sets download header when download=true", async () => {
    const dir = await makeTempDir();
    const tsxPath = path.join(dir, "demo.tsx");
    await writeFile(
      tsxPath,
      'const msg: string = "BUN_TSX_OK";\nconst el = document.getElementById("root");\nif (el) el.textContent = msg;\n',
      "utf-8",
    );

    const rendered = await buildPanelRawResponse(tsxPath, "demo.tsx", false);
    expect(rendered.status).toBe(200);
    const html = await rendered.text();
    expect(html).toContain("BUN_TSX_OK");
    expect(html).toContain('id="root"');

    const dl = await buildPanelRawResponse(tsxPath, "demo.tsx", true);
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-disposition")).toContain('attachment; filename="demo.tsx"');
  });

  test("serves HTML and SVG with correct content types", async () => {
    const dir = await makeTempDir();
    const htmlPath = path.join(dir, "page.html");
    const svgPath = path.join(dir, "icon.svg");
    await writeFile(htmlPath, "<h1>Hi</h1>", "utf-8");
    await writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', "utf-8");

    const htmlRes = await buildPanelRawResponse(htmlPath, "page.html", false);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    expect(await htmlRes.text()).toBe("<h1>Hi</h1>");

    const svgRes = await buildPanelRawResponse(svgPath, "icon.svg", false);
    expect(svgRes.headers.get("content-type")).toContain("image/svg+xml");
  });
});
