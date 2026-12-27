import { existsSync } from "node:fs";
import path from "node:path";

export type ShellKind = "pwsh" | "powershell" | "cmd" | "sh";
export interface DetectedShell {
  kind: ShellKind;
  bin: string;
}

const binCache = new Map<string, string>();
let shellCache: DetectedShell | null = null;

function getWindowsFallbackDirs(env: Record<string, string | undefined>): string[] {
  const dirs: string[] = [
    "C:\\Program Files\\Git\\cmd",
    "C:\\Program Files\\PowerShell\\7",
    "C:\\Program Files\\Tailscale",
  ];
  const localAppData = env.LOCALAPPDATA?.trim();
  if (localAppData) {
    dirs.push(path.join(localAppData, "Microsoft", "WinGet", "Links"));
  }
  const userProfile = env.USERPROFILE?.trim();
  if (userProfile) {
    dirs.push(path.join(userProfile, ".cargo", "bin"));
    dirs.push(path.join(userProfile, "scoop", "shims"));
  }
  return dirs;
}

export function buildSearchPath(env: Record<string, string | undefined> = process.env): string {
  const basePath = env.PATH ?? env.Path ?? "";
  if (process.platform !== "win32") return basePath;

  const sep = path.delimiter;
  const seen = new Set<string>();
  const parts: string[] = [];

  for (const entry of basePath.split(sep)) {
    const trimmed = entry.trim().replace(/[\\/]+$/, "");
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      parts.push(trimmed);
    }
  }

  for (const dir of getWindowsFallbackDirs(env)) {
    const normalized = dir.replace(/[\\/]+$/, "");
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    if (existsSync(normalized)) {
      seen.add(key);
      parts.push(normalized);
    }
  }

  return parts.join(sep);
}

/**
 * Resolve an executable using Bun.which with Windows fallback directories.
 * Caches ONLY non-null hits so newly installed binaries are picked up without restart.
 */
export function resolveBinary(name: string, env?: Record<string, string | undefined>): string | null {
  const useDefaultCache = env === undefined;
  if (useDefaultCache) {
    const cached = binCache.get(name);
    if (cached) {
      if (existsSync(cached)) return cached;
      binCache.delete(name);
    }
  }

  const searchPath = buildSearchPath(env ?? process.env);
  const found = Bun.which(name, { PATH: searchPath }) ?? null;
  if (found && useDefaultCache) {
    binCache.set(name, found);
  }
  return found;
}

export function resolveGitBin(env?: Record<string, string | undefined>): string | null {
  return resolveBinary("git", env);
}

export function resolveRgBin(env?: Record<string, string | undefined>): string | null {
  return resolveBinary("rg", env);
}

export function resolveTailscaleBin(env?: Record<string, string | undefined>): string | null {
  const e = env ?? process.env;
  const override = e.GMCP_TAILSCALE_BIN?.trim();
  if (override) return override;
  return resolveBinary("tailscale", env);
}

export function resolveShell(env?: Record<string, string | undefined>): DetectedShell | null {
  const useDefaultCache = env === undefined;
  if (useDefaultCache && shellCache) {
    const isTopPriority = process.platform !== "win32" || shellCache.kind === "pwsh";
    if (isTopPriority && existsSync(shellCache.bin)) return shellCache;
    if (!existsSync(shellCache.bin)) shellCache = null;
  }

  let detected: DetectedShell | null = null;
  if (process.platform === "win32") {
    const pwsh = resolveBinary("pwsh", env);
    if (pwsh) detected = { kind: "pwsh", bin: pwsh };
    else {
      const ps = resolveBinary("powershell", env);
      if (ps) detected = { kind: "powershell", bin: ps };
      else {
        const cmd = resolveBinary("cmd", env);
        if (cmd) detected = { kind: "cmd", bin: cmd };
      }
    }
  } else {
    const sh = resolveBinary("bash", env) ?? resolveBinary("sh", env);
    if (sh) detected = { kind: "sh", bin: sh };
  }

  if (detected && useDefaultCache) {
    shellCache = detected;
  }
  return detected;
}

export function resetBinaryCacheForTest(): void {
  binCache.clear();
  shellCache = null;
}
