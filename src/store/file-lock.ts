import path from "node:path";

const fileLocks = new Map<string, Promise<void>>();

function normalizeLockKey(absPath: string): string {
  const resolved = path.resolve(absPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Per-file async mutex so concurrent reads/checks/writes/deletes/reverts on the
 * same path inside GMcp run strictly one at a time.
 */
export async function withFileLock<T>(absPath: string, fn: () => Promise<T>): Promise<T> {
  const key = normalizeLockKey(absPath);
  const prev = fileLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chain = prev.then(() => gate);
  fileLocks.set(key, chain);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (fileLocks.get(key) === chain) {
      fileLocks.delete(key);
    }
  }
}

/**
 * Acquire locks for multiple paths in deterministic sorted order to prevent deadlocks
 * during multi-path operations like copy/rename.
 */
export async function withFileLocks<T>(absPaths: string[], fn: () => Promise<T>): Promise<T> {
  const uniqueByKey = new Map<string, string>();
  for (const p of absPaths) {
    const key = normalizeLockKey(p);
    if (!uniqueByKey.has(key)) uniqueByKey.set(key, p);
  }
  const ordered = [...uniqueByKey.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, p]) => p);

  const run = async (index: number): Promise<T> => {
    if (index >= ordered.length) return fn();
    return withFileLock(ordered[index]!, () => run(index + 1));
  };
  return run(0);
}
