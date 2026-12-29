import { canonicalizePathSync } from "../security/paths.ts";

const SAFE_REF_RE = /^[A-Za-z0-9._/~^@:+-]+$/;
const SAFE_BRANCH_RE = /^[A-Za-z0-9._/-]+$/;

export function sanitizeGitRef(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-") || trimmed.includes("..") || trimmed.includes("@{")) return null;
  if (!SAFE_REF_RE.test(trimmed)) return null;
  return trimmed;
}

export function sanitizeGitRange(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-")) return null;
  if (!SAFE_REF_RE.test(trimmed)) return null;
  return trimmed;
}

export function sanitizeBranchName(raw: string): string | null {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith("-") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".lock") ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.includes("@{")
  ) {
    return null;
  }
  if (!SAFE_BRANCH_RE.test(trimmed)) return null;
  return trimmed;
}

export function sanitizeRepoRelPath(raw: string): string | null {
  const normalized = raw.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  if (
    !normalized ||
    normalized.includes("\0") ||
    normalized.startsWith("/") ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.split("/").some((seg) => seg === "..")
  ) {
    return null;
  }
  return normalized;
}

export function parseNumstatMap(raw: string): { addMap: Map<string, number>; delMap: Map<string, number> } {
  const addMap = new Map<string, number>();
  const delMap = new Map<string, number>();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const a = parts[0] === "-" ? 0 : Number.parseInt(parts[0]!, 10) || 0;
    const d = parts[1] === "-" ? 0 : Number.parseInt(parts[1]!, 10) || 0;
    const p = parts.slice(2).join("\t").replaceAll("\\", "/");
    addMap.set(p, (addMap.get(p) ?? 0) + a);
    delMap.set(p, (delMap.get(p) ?? 0) + d);
  }
  return { addMap, delMap };
}

export function normalizeFsPath(p: string): string {
  const resolved = canonicalizePathSync(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
