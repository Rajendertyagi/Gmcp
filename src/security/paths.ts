import { realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";

export class PathAccessError extends Error {
  readonly code = "PATH_ACCESS_DENIED";

  constructor(message: string) {
    super(message);
    this.name = "PathAccessError";
  }
}

function isWindows(): boolean {
  return process.platform === "win32";
}

function normalizeForCompare(p: string): string {
  const normalized = path.normalize(p);
  return isWindows() ? normalized.toLowerCase() : normalized;
}

function assertNoExtendedOrUncPrefix(input: string): void {
  // Reject extended-length and device paths (\\?\ , \\.\ , //?/ , //./)
  if (/^(\\\\[?.]\\|\/\/[?.]\x2f)/.test(input)) {
    throw new PathAccessError("Extended/UNC device paths are not allowed");
  }
  // Reject UNC paths (\\server\share or //server/share)
  if (/^(\\\\|\/\/)[^?./\\]/.test(input)) {
    throw new PathAccessError("UNC paths are not allowed");
  }
}

function assertNoAdsOrInvalidColon(input: string): void {
  // For relative target paths, any colon is suspicious (ADS like file.txt:stream or drive prefixes).
  // We reject all colons in the user-supplied target path.
  if (input.includes(":")) {
    throw new PathAccessError("Alternate data streams / colon paths are not allowed");
  }
}

function assertNoTraversalSegments(input: string): void {
  // Check raw segments before normalization so ".." can't be smuggled.
  const segments = input.split(/[\\/]+/);
  if (segments.some((s) => s === "..")) {
    throw new PathAccessError("Path traversal is not allowed");
  }
}

function isWithinRoot(root: string, candidate: string): boolean {
  const r = normalizeForCompare(root);
  const c = normalizeForCompare(candidate);
  if (c === r) return true;
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return c.startsWith(prefix);
}

function nativeRealpathSync(target: string): string {
  return typeof realpathSync.native === "function" ? realpathSync.native(target) : realpathSync(target);
}

/**
 * Canonicalize an absolute or relative path using native realpath (resolving Windows 8.3 short
 * names, case differences, symlinks, and junctions). If the target does not exist yet, walks up
 * to the nearest existing ancestor, canonicalizes it, and re-appends the non-existent tail.
 */
export function canonicalizePathSync(target: string): string {
  const resolved = path.resolve(target);
  let current = resolved;
  const tail: string[] = [];
  for (let i = 0; i < 4096; i++) {
    try {
      const real = nativeRealpathSync(current);
      if (tail.length === 0) return real;
      return path.join(real, ...tail.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return path.normalize(resolved);
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return path.normalize(resolved);
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
  return path.normalize(resolved);
}

async function realpathNearestExisting(target: string): Promise<string> {
  // Walk up until we find an existing ancestor, realpath it, then re-append the missing tail.
  let current = target;
  const tail: string[] = [];
  // Limit iterations to avoid infinite loops on weird inputs.
  for (let i = 0; i < 4096; i++) {
    try {
      const real = await realpath(current);
      if (tail.length === 0) return real;
      return path.join(real, ...tail.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        // For other errors (permission etc.) fall back to lexical check only.
        throw err;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        // Reached filesystem root without finding existing ancestor; return normalized target.
        return path.normalize(target);
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
  return path.normalize(target);
}

export async function resolveRepoPath(root: string, targetPath: string): Promise<string> {
  if (typeof targetPath !== "string" || targetPath.trim() === "") {
    throw new PathAccessError("Path is required");
  }
  if (targetPath.includes("\0")) {
    throw new PathAccessError("Invalid path");
  }

  assertNoExtendedOrUncPrefix(targetPath);
  assertNoAdsOrInvalidColon(targetPath);
  assertNoTraversalSegments(targetPath);

  if (path.isAbsolute(targetPath)) {
    throw new PathAccessError("Absolute paths are not allowed; use a path relative to the repo root");
  }

  const normalizedRoot = path.resolve(root);
  let realRoot: string;
  try {
    realRoot = await realpath(normalizedRoot);
  } catch {
    // Root may be missing (degraded repo) - still do lexical jail against normalized root.
    realRoot = normalizedRoot;
  }

  const resolved = path.resolve(realRoot, targetPath);

  // Lexical jail check (catches sibling-prefix collisions).
  if (!isWithinRoot(realRoot, resolved)) {
    throw new PathAccessError("Path escapes the repo root");
  }

  // Realpath check to prevent symlink/junction escape.
  const realResolved = await realpathNearestExisting(resolved);
  if (!isWithinRoot(realRoot, realResolved)) {
    throw new PathAccessError("Path escapes the repo root via link");
  }

  return realResolved;
}

export function toRepoRelative(root: string, absolutePath: string): string {
  const canonicalRoot = canonicalizePathSync(root);
  const canonicalTarget = canonicalizePathSync(absolutePath);
  const rel = path.relative(canonicalRoot, canonicalTarget);
  return rel === "" ? "." : rel;
}
