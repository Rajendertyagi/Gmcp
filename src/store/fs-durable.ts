import { mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";

const WINDOWS_RETRY_DELAYS_MS = [25, 50, 100, 150];
const TRANSIENT_WIN_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function getErrorCode(err: unknown): string {
  if (err && typeof err === "object" && "code" in err) {
    return String((err as { code?: unknown }).code ?? "");
  }
  return "";
}

/**
 * Retries transient Windows file-sharing/lock errors (EPERM/EBUSY/EACCES)
 * with short bounded backoff (25, 50, 100, 150 ms). Fails immediately on
 * non-Windows platforms or any other error code.
 */
export async function withWindowsRetry<T>(fn: () => Promise<T>): Promise<T> {
  if (process.platform !== "win32") {
    return fn();
  }
  let lastErr: unknown;
  for (let attempt = 0; attempt <= WINDOWS_RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const code = getErrorCode(err);
      if (!TRANSIENT_WIN_CODES.has(code) || attempt >= WINDOWS_RETRY_DELAYS_MS.length) {
        throw err;
      }
      await Bun.sleep(WINDOWS_RETRY_DELAYS_MS[attempt]!);
    }
  }
  throw lastErr;
}

/**
 * Atomically writes data to targetPath via a unique same-directory temp file:
 * write -> fsync -> close -> rename (with Windows lock retry).
 * Cleans up the temp file on failure so orphan .tmp files are never left behind.
 */
export async function atomicWriteFile(targetPath: string, data: string | Uint8Array): Promise<void> {
  await mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${Bun.randomUUIDv7()}.tmp`;
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tmpPath, "w");
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await withWindowsRetry(() => rename(tmpPath, targetPath));
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // ignore close error during cleanup
      }
    }
    try {
      await rm(tmpPath, { force: true, maxRetries: 4, retryDelay: 50 });
    } catch {
      // best effort cleanup
    }
    throw err;
  }
}
