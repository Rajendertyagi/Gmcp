import path from "node:path";
import { canonicalizePathSync } from "../security/paths.ts";

export type LockMode = "file" | "subtree";

export interface PathLockSpec {
  path: string;
  mode: LockMode;
}

interface NormalizedLockSpec {
  key: string;
  mode: LockMode;
}

interface Waiter {
  specs: NormalizedLockSpec[];
  grant: () => void;
}

const activeHolders = new Set<NormalizedLockSpec[]>();
const waitQueue: Waiter[] = [];

function compareBinary(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function normalizeLockKey(absPath: string): string {
  const canonical = canonicalizePathSync(absPath);
  const parsedRoot = path.parse(canonical).root;
  let trimmed = canonical;
  while (trimmed.length > parsedRoot.length && (trimmed.endsWith("\\") || trimmed.endsWith("/"))) {
    trimmed = trimmed.slice(0, -1);
  }
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function isSameOrInsideKey(parentKey: string, childKey: string): boolean {
  if (parentKey === childKey) return true;
  const sep = path.sep;
  const prefix = parentKey.endsWith(sep) ? parentKey : parentKey + sep;
  return childKey.startsWith(prefix);
}

function specPairConflicts(a: NormalizedLockSpec, b: NormalizedLockSpec): boolean {
  if (a.mode === "file" && b.mode === "file") {
    return a.key === b.key;
  }
  if (a.mode === "file" && b.mode === "subtree") {
    return isSameOrInsideKey(b.key, a.key);
  }
  if (a.mode === "subtree" && b.mode === "file") {
    return isSameOrInsideKey(a.key, b.key);
  }
  return isSameOrInsideKey(a.key, b.key) || isSameOrInsideKey(b.key, a.key);
}

function specListsConflict(a: NormalizedLockSpec[], b: NormalizedLockSpec[]): boolean {
  for (const sa of a) {
    for (const sb of b) {
      if (specPairConflicts(sa, sb)) return true;
    }
  }
  return false;
}

function normalizeLockSpecs(specs: PathLockSpec[]): NormalizedLockSpec[] {
  const raw: NormalizedLockSpec[] = specs.map((s) => ({
    key: normalizeLockKey(s.path),
    mode: s.mode,
  }));

  // Deduplicate and collapse subtrees / files covered by an ancestor subtree in the same request.
  const subtrees: NormalizedLockSpec[] = [];
  const files: NormalizedLockSpec[] = [];
  for (const item of raw) {
    if (item.mode === "subtree") subtrees.push(item);
    else files.push(item);
  }

  subtrees.sort((a, b) => compareBinary(a.key, b.key));
  const keptSubtrees: NormalizedLockSpec[] = [];
  for (const st of subtrees) {
    if (keptSubtrees.some((parent) => isSameOrInsideKey(parent.key, st.key))) continue;
    keptSubtrees.push(st);
  }

  const seenFiles = new Set<string>();
  const keptFiles: NormalizedLockSpec[] = [];
  for (const f of files) {
    if (seenFiles.has(f.key)) continue;
    if (keptSubtrees.some((st) => isSameOrInsideKey(st.key, f.key))) continue;
    seenFiles.add(f.key);
    keptFiles.push(f);
  }

  const combined = [...keptSubtrees, ...keptFiles];
  combined.sort((a, b) => compareBinary(a.key, b.key) || compareBinary(a.mode, b.mode));
  return combined;
}

function canGrantNow(specs: NormalizedLockSpec[], earlierWaiters: Waiter[]): boolean {
  for (const active of activeHolders) {
    if (specListsConflict(specs, active)) return false;
  }
  for (const waiter of earlierWaiters) {
    if (specListsConflict(specs, waiter.specs)) return false;
  }
  return true;
}

function drainWaitQueue(): void {
  const stillWaiting: Waiter[] = [];
  for (const waiter of waitQueue) {
    if (canGrantNow(waiter.specs, stillWaiting)) {
      activeHolders.add(waiter.specs);
      waiter.grant();
    } else {
      stillWaiting.push(waiter);
    }
  }
  waitQueue.length = 0;
  waitQueue.push(...stillWaiting);
}

/**
 * Single unified canonical lock table with all-or-nothing FIFO acquisition across
 * file and directory-subtree locks. Guarantees zero AB-BA deadlocks and preserves
 * full concurrency across non-overlapping paths and unrelated repositories.
 */
export async function withPathLocks<T>(
  specs: PathLockSpec[],
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw new Error("Operation aborted");
  }
  if (specs.length === 0) return fn();
  const normalized = normalizeLockSpecs(specs);
  if (normalized.length === 0) return fn();

  if (canGrantNow(normalized, waitQueue)) {
    activeHolders.add(normalized);
  } else {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const waiter: Waiter = {
        specs: normalized,
        grant: () => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const idx = waitQueue.indexOf(waiter);
        if (idx >= 0) {
          waitQueue.splice(idx, 1);
          drainWaitQueue();
        }
        reject(new Error("Operation aborted"));
      };
      if (signal) {
        if (signal.aborted) {
          settled = true;
          reject(new Error("Operation aborted"));
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      waitQueue.push(waiter);
    });
  }

  try {
    if (signal?.aborted) {
      throw new Error("Operation aborted");
    }
    return await fn();
  } finally {
    activeHolders.delete(normalized);
    drainWaitQueue();
  }
}

/**
 * Per-file async mutex so concurrent reads/checks/writes/deletes/reverts on the
 * same canonical path inside GMcp run strictly one at a time.
 */
export async function withFileLock<T>(
  absPath: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return withPathLocks([{ path: absPath, mode: "file" }], fn, signal);
}

/**
 * Directory-subtree async mutex protecting recursive copy/rename/delete/ZIP
 * against concurrent edits to any descendant file while keeping unrelated
 * directories and repositories parallel.
 */
export async function withSubtreeLock<T>(
  absPath: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return withPathLocks([{ path: absPath, mode: "subtree" }], fn, signal);
}

/**
 * Acquire file locks for multiple paths atomically in deterministic binary code-unit order.
 */
export async function withFileLocks<T>(
  absPaths: string[],
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return withPathLocks(
    absPaths.map((p) => ({ path: p, mode: "file" as const })),
    fn,
    signal,
  );
}
