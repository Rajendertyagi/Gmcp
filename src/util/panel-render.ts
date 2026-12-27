import path from "node:path";

export const RENDERABLE_PREVIEW_EXTS = new Set([
  ".html",
  ".htm",
  ".svg",
  ".md",
  ".markdown",
  ".jsx",
  ".tsx",
]);

export function isRenderablePreviewPath(relPath?: string): boolean {
  if (!relPath) return false;
  const ext = path.extname(relPath).toLowerCase();
  return RENDERABLE_PREVIEW_EXTS.has(ext);
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function stripYamlFrontmatter(md: string): string {
  const m = md.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
  return m ? md.slice(m[0].length) : md;
}

function wrapPage(title: string, bodyHtml: string, extraHead = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: dark light; }
  body {
    margin: 0;
    padding: 24px 28px;
    font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    line-height: 1.6;
    background: #0f172a;
    color: #e2e8f0;
  }
  @media (prefers-color-scheme: light) {
    body { background: #ffffff; color: #0f172a; }
    pre, code { background: #f1f5f9; }
    table th, table td { border-color: #cbd5e1; }
    blockquote { border-color: #94a3b8; color: #475569; }
  }
  h1, h2, h3, h4 { line-height: 1.25; margin-top: 1.4em; margin-bottom: 0.5em; }
  h1 { margin-top: 0; font-size: 1.85rem; }
  h2 { font-size: 1.35rem; }
  a { color: #38bdf8; }
  pre {
    padding: 12px 14px;
    border-radius: 8px;
    overflow: auto;
    background: #1e293b;
    font-size: 0.875rem;
  }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    background: rgba(148, 163, 184, 0.16);
    padding: 0.15em 0.35em;
    border-radius: 4px;
    font-size: 0.9em;
  }
  pre code { background: transparent; padding: 0; }
  table { border-collapse: collapse; width: 100%; margin: 1em 0; }
  th, td { border: 1px solid #334155; padding: 8px 10px; text-align: left; }
  blockquote { margin: 1em 0; padding-left: 14px; border-left: 3px solid #475569; color: #94a3b8; }
  img { max-width: 100%; height: auto; border-radius: 6px; }
  .gmcp-error {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    background: rgba(239, 68, 68, 0.12);
    border: 1px solid rgba(239, 68, 68, 0.45);
    color: #fca5a5;
    padding: 14px 16px;
    border-radius: 8px;
    white-space: pre-wrap;
    word-break: break-word;
  }
</style>
${extraHead}
</head>
<body>
${bodyHtml}
</body>
</html>`;
}

function renderMarkdownHtml(title: string, raw: string): string {
  const cleaned = stripYamlFrontmatter(raw);
  const mdApi = (Bun as unknown as {
    markdown?: { html?: (input: string, opts?: Record<string, unknown>) => string };
  }).markdown;
  const rendered = mdApi?.html
    ? mdApi.html(cleaned, {
        tables: true,
        strikethrough: true,
        tasklists: true,
        autolinks: true,
        headings: { ids: true },
      })
    : `<pre>${escapeHtml(cleaned)}</pre>`;
  return wrapPage(title, `<main style="max-width: 860px; margin: 0 auto;">${rendered}</main>`);
}

async function renderModulePreviewHtml(absPath: string, relPath: string): Promise<{ html: string; status: number }> {
  let result: Awaited<ReturnType<typeof Bun.build>>;
  try {
    result = await Bun.build({
      entrypoints: [absPath],
      target: "browser",
      format: "esm",
      minify: false,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      status: 200,
      html: wrapPage(relPath, `<h2>Preview build failed</h2><div class="gmcp-error">${escapeHtml(msg)}</div>`),
    };
  }

  if (!result.success) {
    const details = result.logs.map((l) => l.message).join("\n") || "Unknown Bun.build error";
    return {
      status: 200,
      html: wrapPage(relPath, `<h2>Preview build failed</h2><div class="gmcp-error">${escapeHtml(details)}</div>`),
    };
  }

  const jsOutputs: string[] = [];
  const cssOutputs: string[] = [];
  for (const out of result.outputs) {
    const text = await out.text();
    if (out.path.endsWith(".css")) {
      cssOutputs.push(text);
    } else {
      jsOutputs.push(text);
    }
  }

  const bundledJs = jsOutputs.join("\n").replaceAll("</script", "<\\/script");
  const bundledCss = cssOutputs.join("\n").replaceAll("</style", "<\\/style");

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(relPath)}</title>
<style>
  body { margin: 0; font-family: ui-sans-serif, system-ui, sans-serif; background: #0f172a; color: #e2e8f0; }
  #gmcp-preview-error { display: none; margin: 16px; padding: 12px 14px; border-radius: 8px; background: rgba(239,68,68,0.14); border: 1px solid rgba(239,68,68,0.5); color: #fca5a5; font-family: ui-monospace, monospace; white-space: pre-wrap; }
  ${bundledCss}
</style>
</head>
<body>
<div id="root"></div>
<div id="gmcp-preview-error"></div>
<script type="module">
  const showErr = (err) => {
    const el = document.getElementById("gmcp-preview-error");
    if (!el) return;
    el.style.display = "block";
    el.textContent = err && err.stack ? String(err.stack) : String(err);
  };
  window.addEventListener("error", (e) => showErr(e.error || e.message));
  window.addEventListener("unhandledrejection", (e) => showErr(e.reason));
  ${bundledJs}
</script>
</body>
</html>`;
  return { html, status: 200 };
}

function guessContentType(ext: string): string {
  switch (ext) {
    case ".html":
    case ".htm":
      return "text/html; charset=utf-8";
    case ".svg":
      return "image/svg+xml; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".ico":
      return "image/x-icon";
    case ".pdf":
      return "application/pdf";
    case ".md":
    case ".markdown":
    case ".txt":
    case ".log":
    case ".ts":
    case ".tsx":
    case ".jsx":
    case ".yaml":
    case ".yml":
    case ".toml":
    case ".xml":
      return "text/plain; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

export async function buildPanelRawResponse(
  absPath: string,
  relPath: string,
  download: boolean,
): Promise<Response> {
  const file = Bun.file(absPath);
  if (!(await file.exists())) {
    return new Response("File not found", { status: 404 });
  }

  const ext = path.extname(relPath).toLowerCase();
  const baseName = path.basename(relPath).replaceAll('"', "");
  const headers = new Headers({ "cache-control": "no-store" });

  if (download) {
    headers.set("content-type", guessContentType(ext));
    headers.set("content-disposition", `attachment; filename="${baseName}"`);
    return new Response(file, { status: 200, headers });
  }

  if (ext === ".html" || ext === ".htm") {
    headers.set("content-type", "text/html; charset=utf-8");
    return new Response(file, { status: 200, headers });
  }

  if (ext === ".svg") {
    headers.set("content-type", "image/svg+xml; charset=utf-8");
    return new Response(file, { status: 200, headers });
  }

  if (ext === ".md" || ext === ".markdown") {
    const raw = await file.text();
    headers.set("content-type", "text/html; charset=utf-8");
    return new Response(renderMarkdownHtml(relPath, raw), { status: 200, headers });
  }

  if (ext === ".jsx" || ext === ".tsx") {
    const { html, status } = await renderModulePreviewHtml(absPath, relPath);
    headers.set("content-type", "text/html; charset=utf-8");
    return new Response(html, { status, headers });
  }

  headers.set("content-type", guessContentType(ext));
  return new Response(file, { status: 200, headers });
}
