import { stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { AppLimits, RepoContext } from "../../types.ts";
import { resolveRepoPath, toRepoRelative } from "../../security/paths.ts";
import type { ToolExecContext } from "./index.ts";
import { asErrorMessage, auditTool, detectBomAndEol, readTextPreserveBom, textResult } from "./shared.ts";

const outlineInputSchema = z.object({
  path: z.string().min(1).describe("Repo-relative file path to outline"),
  maxSymbols: z.number().int().min(1).max(500).default(200).describe("Maximum symbols to return"),
});

export interface OutlineSymbol {
  name: string;
  kind: string;
  line: number;
  endLine?: number;
  detail?: string;
}

function detectLanguage(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if ([".ts", ".tsx", ".mts", ".cts"].includes(ext)) return "typescript";
  if ([".js", ".jsx", ".mjs", ".cjs"].includes(ext)) return "javascript";
  if (ext === ".py") return "python";
  if (ext === ".go") return "go";
  if (ext === ".rs") return "rust";
  if (ext === ".cs") return "csharp";
  if (ext === ".java") return "java";
  if ([".md", ".mdx", ".markdown"].includes(ext)) return "markdown";
  return "generic";
}

function extractTsJs(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  const patterns: Array<{ re: RegExp; kind: string; nameIdx: number }> = [
    { re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)\s*[<(]/, kind: "function", nameIdx: 1 },
    { re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: "class", nameIdx: 1 },
    { re: /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: "interface", nameIdx: 1 },
    { re: /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*[<=]/, kind: "type", nameIdx: 1 },
    { re: /^\s*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/, kind: "enum", nameIdx: 1 },
    { re: /^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\(.*\)|[A-Za-z_$][\w$]*)\s*=>/, kind: "function", nameIdx: 1 },
    { re: /^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?function\b/, kind: "function", nameIdx: 1 },
  ];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    for (const p of patterns) {
      const m = line.match(p.re);
      if (m && m[p.nameIdx]) {
        symbols.push({ name: m[p.nameIdx]!, kind: p.kind, line: i + 1 });
        break;
      }
    }
  }
  return symbols;
}

function extractPython(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  const stack: Array<{ indent: number; sym: OutlineSymbol }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;

    while (stack.length > 0 && indent <= stack[stack.length - 1]!.indent) {
      const closed = stack.pop()!;
      let end = i;
      while (end > closed.sym.line && !(lines[end - 1] ?? "").trim()) end--;
      closed.sym.endLine = end;
    }

    const mClass = line.match(/^(\s*)class\s+([A-Za-z_]\w*)/);
    if (mClass && mClass[2]) {
      const sym: OutlineSymbol = { name: mClass[2], kind: "class", line: i + 1 };
      symbols.push(sym);
      stack.push({ indent, sym });
      continue;
    }
    const mDef = line.match(/^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
    if (mDef && mDef[2]) {
      const sym: OutlineSymbol = { name: mDef[2], kind: "function", line: i + 1 };
      symbols.push(sym);
      stack.push({ indent, sym });
    }
  }
  while (stack.length > 0) {
    stack.pop()!.sym.endLine = lines.length;
  }
  return symbols;
}

function extractGo(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const mFunc = line.match(/^func\s+(?:\([^)]+\)\s+)?([A-Za-z_]\w*)\s*[([]/);
    if (mFunc && mFunc[1]) {
      symbols.push({ name: mFunc[1], kind: "function", line: i + 1 });
      continue;
    }
    const mType = line.match(/^type\s+([A-Za-z_]\w*)\s+(struct|interface|[\w[\]*]+)/);
    if (mType && mType[1]) {
      symbols.push({ name: mType[1], kind: mType[2] === "struct" || mType[2] === "interface" ? mType[2] : "type", line: i + 1 });
    }
  }
  return symbols;
}

function extractRust(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const m = line.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(fn|struct|enum|trait|mod)\s+([A-Za-z_]\w*)/);
    if (m && m[1] && m[2]) {
      symbols.push({ name: m[2], kind: m[1] === "fn" ? "function" : m[1], line: i + 1 });
      continue;
    }
    const mImpl = line.match(/^\s*impl(?:<[^>]+>)?\s+([A-Za-z_][\w:<>]*(?:\s+for\s+[A-Za-z_][\w:<>]*)?)/);
    if (mImpl && mImpl[1]) {
      symbols.push({ name: mImpl[1].trim(), kind: "impl", line: i + 1 });
    }
  }
  return symbols;
}

function extractCStyle(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const mType = line.match(/^\s*(?:public|private|protected|internal|sealed|abstract|static|\s)*(class|interface|struct|enum|record)\s+([A-Za-z_]\w*)/);
    if (mType && mType[1] && mType[2]) {
      symbols.push({ name: mType[2], kind: mType[1], line: i + 1 });
    }
  }
  return symbols;
}

function extractHeadings(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  let fenceChar: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const fence = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence && fence[1]) {
      const ch = fence[1][0]!;
      if (fenceChar === null) fenceChar = ch;
      else if (fenceChar === ch) fenceChar = null;
      continue;
    }
    if (fenceChar !== null) continue;
    const mMd = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (mMd && mMd[1] && mMd[2]) {
      symbols.push({ name: mMd[2], kind: `h${mMd[1].length}`, line: i + 1 });
      continue;
    }
    const mIni = line.match(/^\s*\[([^[\]]+)\]\s*$/);
    if (mIni && mIni[1]) {
      symbols.push({ name: mIni[1].trim(), kind: "section", line: i + 1 });
    }
  }
  return symbols;
}

export function extractOutline(
  filePath: string,
  text: string,
): { language: string; mode: "symbols" | "headings"; totalLines: number; symbols: OutlineSymbol[] } {
  const language = detectLanguage(filePath);
  const { content } = detectBomAndEol(text);
  const lines = content.split("\n");
  const totalLines = lines.length;

  if (language === "typescript" || language === "javascript") {
    return { language, mode: "symbols", totalLines, symbols: extractTsJs(lines) };
  }
  if (language === "python") {
    return { language, mode: "symbols", totalLines, symbols: extractPython(lines) };
  }
  if (language === "go") {
    return { language, mode: "symbols", totalLines, symbols: extractGo(lines) };
  }
  if (language === "rust") {
    return { language, mode: "symbols", totalLines, symbols: extractRust(lines) };
  }
  if (language === "csharp" || language === "java") {
    return { language, mode: "symbols", totalLines, symbols: extractCStyle(lines) };
  }
  return { language, mode: "headings", totalLines, symbols: extractHeadings(lines) };
}

export function registerOutlineTools(
  server: McpServer,
  ctx: RepoContext,
  limits: AppLimits,
  exec: ToolExecContext,
): void {
  server.registerTool(
    "fs_outline",
    {
      description:
        "Extract structural symbols and line ranges for supported languages (TS/JS, Python, Go, Rust, C#/Java), or labeled headings/sections fallback for Markdown and other text files. Read-only.",
      inputSchema: outlineInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ path: relPath, maxSymbols }) => {
      const started = Date.now();
      const summary = `outline ${relPath}`;
      const callId = exec.events?.startCall({ repoId: ctx.repoId, tool: "fs_outline", summary });
      try {
        const abs = await resolveRepoPath(ctx.root, relPath);
        const st = await stat(abs);
        if (!st.isFile()) {
          await auditTool(exec, ctx, "fs_outline", started, false, summary, "Not a file");
          return textResult(`Not a file: ${relPath}`, true);
        }
        if (st.size > limits.maxFileReadBytes) {
          const msg = `File too large (${st.size} bytes > max ${limits.maxFileReadBytes})`;
          await auditTool(exec, ctx, "fs_outline", started, false, summary, msg);
          return textResult(msg, true);
        }

        const raw = await readTextPreserveBom(abs);
        const { language, mode, totalLines, symbols } = extractOutline(relPath, raw);
        const truncated = symbols.length > maxSymbols;
        const clipped = truncated ? symbols.slice(0, maxSymbols) : symbols;

        await auditTool(exec, ctx, "fs_outline", started, true, summary);
        return textResult(
          JSON.stringify(
            {
              path: toRepoRelative(ctx.root, abs).replaceAll("\\", "/"),
              language,
              mode,
              totalLines,
              count: clipped.length,
              truncated,
              symbols: clipped,
            },
            null,
            2,
          ),
        );
      } catch (err) {
        const msg = asErrorMessage(err, relPath);
        await auditTool(exec, ctx, "fs_outline", started, false, summary, msg);
        return textResult(msg, true);
      } finally {
        if (callId) exec.events?.endCall(callId);
      }
    },
  );
}
