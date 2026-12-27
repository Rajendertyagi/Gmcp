import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { convert } from "@p10node/convert";
import { loadConfig } from "../src/config.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { extractCsv, extractOffice, extractPdf } from "../src/util/media-extract.ts";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function makeMinimalTextPdf(text: string): Uint8Array {
  const safe = text.replace(/[()\\]/g, "\\$&");
  const content = `BT /F1 12 Tf 50 100 Td (${safe}) Tj ET`;
  const objs = [
    "1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n",
    "2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n",
    "3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>endobj\n",
    "4 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj\n",
    `5 0 obj<< /Length ${content.length} >>stream\n${content}\nendstream\nendobj\n`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const o of objs) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += o;
  }
  const xrefOffset = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    pdf += `${String(offsets[i]!).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-extract-"));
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

describe("Batch 4C read_media_file extractors", () => {
  test("extractCsv handles BOM, CRLF, quoted commas/newlines, escaped quotes, and pagination", () => {
    const raw = '\uFEFFName,Note,Score\r\n"Alice, A.","line1\nline2",10\r\n"Bob ""B""",simple,20\r\nCarol,third,30\r\n';
    const r = extractCsv(raw, { startRow: 2, maxRows: 2 });
    expect(r.totalRows).toBe(4);
    expect(r.returnedRows).toBe(2);
    expect(r.truncated).toBe(true);
    expect(r.headers).toEqual(["Name", "Note", "Score"]);
    expect(r.rows[0]).toEqual(["Alice, A.", "line1\nline2", "10"]);
    expect(r.rows[1]).toEqual(['Bob "B"', "simple", "20"]);
  });

  test("extractOffice round-trips real .docx and .xlsx via @p10node/convert", async () => {
    const docx = await convert(Buffer.from("# Hello GMcp\n\nParagraph content here.\n"), {
      name: "doc.md",
      to: "docx",
    });
    const docRes = await extractOffice(docx.data, "doc.docx", { outputFormat: "md" });
    expect(docRes.ok).toBe(true);
    expect(docRes.text).toContain("Hello GMcp");
    expect(docRes.text).toContain("Paragraph content here.");

    const xlsx = await convert(Buffer.from("Item,Qty,Price\nApple,2,5\nBanana,3,4\nCherry,1,9\n"), {
      name: "sheet.csv",
      to: "xlsx",
    });
    const sheetRes = await extractOffice(xlsx.data, "sheet.xlsx", { startRow: 1, maxRows: 2 });
    expect(sheetRes.ok).toBe(true);
    expect(sheetRes.csv?.totalRows).toBe(4);
    expect(sheetRes.csv?.returnedRows).toBe(2);
    expect(sheetRes.csv?.truncated).toBe(true);
    expect(sheetRes.text).toContain("Apple");
  });

  test("extractPdf extracts text and metadata from a real PDF via unpdf", async () => {
    const pdfBytes = makeMinimalTextPdf("Hello GMcp PDF");
    const res = await extractPdf(pdfBytes, { startPage: 1, maxPages: 5 });
    expect(res.ok).toBe(true);
    expect(res.totalPages).toBe(1);
    expect(res.selectedPages).toEqual([1]);
    expect(res.text).toContain("Hello GMcp PDF");
  });

  test("read_media_file works on /ro for .docx, .pdf, .csv, image, and rejects traversal/unsupported", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });

    const docx = await convert(Buffer.from("# Report\n\nQuarterly numbers.\n"), { name: "r.md", to: "docx" });
    await writeFile(path.join(repoDir, "report.docx"), docx.data);
    await writeFile(path.join(repoDir, "sample.pdf"), makeMinimalTextPdf("PDF Live Test"));
    await writeFile(path.join(repoDir, "data.tsv"), "A\tB\n1\t2\n");
    await writeFile(path.join(repoDir, "pic.png"), TINY_PNG);
    await writeFile(path.join(repoDir, "unknown.xyz"), "hello");

    const { config } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    const tokens = new TokenStore(dataDir);
    await tokens.load();
    const registry = new RepoRegistryStore(dataDir, tokens);
    await registry.load();
    await registry.upsertRepo({
      id: "demo",
      name: "Demo",
      path: repoDir,
      enabled: true,
      profile: "readonly",
      allowWrite: false,
      allowShell: false,
    });

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createMcpRoutes({
          config,
          registry,
          tokens,
          version: "test",
          serverName: "gmcp-test",
          getPublicBaseUrl: () => "",
        }),
      },
      fetch() {
        return new Response("no", { status: 404 });
      },
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");

    const callTool = async (args: Record<string, unknown>) => {
      const res = await fetch(`${base}/mcp/demo/ro`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "read_media_file", arguments: args },
        }),
      });
      return (await res.json()) as {
        result: { isError?: boolean; content: Array<{ type: string; text?: string; mimeType?: string }> };
      };
    };

    const docRes = await callTool({ path: "report.docx" });
    expect(docRes.result.isError).toBeFalsy();
    expect(docRes.result.content[0]!.text).toContain("Quarterly numbers.");

    const pdfRes = await callTool({ path: "sample.pdf" });
    expect(pdfRes.result.isError).toBeFalsy();
    expect(pdfRes.result.content[0]!.text).toContain("PDF Live Test");

    const tsvRes = await callTool({ path: "data.tsv" });
    expect(tsvRes.result.isError).toBeFalsy();
    expect(tsvRes.result.content[0]!.text).toContain('"kind": "tsv"');

    const imgRes = await callTool({ path: "pic.png" });
    expect(imgRes.result.isError).toBeFalsy();
    expect(imgRes.result.content[1]?.type).toBe("image");

    const badExt = await callTool({ path: "unknown.xyz" });
    expect(badExt.result.isError).toBe(true);
    expect(badExt.result.content[0]!.text).toContain("Unsupported media extension");

    const trav = await callTool({ path: "../secret.pdf" });
    expect(trav.result.isError).toBe(true);
  });
});
