import { mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { atomicWriteFile, withWindowsRetry } from "./fs-durable.ts";

async function fileExists(filePath: string): Promise<boolean> {
  return Bun.file(filePath).exists();
}

async function ensureDir(filePath: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
}

/**
 * Durable JSON store for a single file.
 * - In-memory authoritative cache
 * - Serialized per-file write queue (prevents lost updates)
 * - Atomic write: unique tmp -> fsync -> rename, previous target kept as .bak
 * - Crash/corruption recovery: preserves .corrupt.<ts> and falls back to .bak
 */
export class JsonStore<T> {
  private readonly filePath: string;
  private readonly bakPath: string;
  private readonly defaultValue: T;
  private cache: T;
  private loaded = false;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath: string, defaultValue: T) {
    this.filePath = filePath;
    this.bakPath = `${filePath}.bak`;
    this.defaultValue = structuredClone(defaultValue);
    this.cache = structuredClone(defaultValue);
  }

  get path(): string {
    return this.filePath;
  }

  async load(): Promise<T> {
    if (await fileExists(this.filePath)) {
      const text = await Bun.file(this.filePath).text();
      try {
        this.cache = JSON.parse(text) as T;
        this.loaded = true;
        return structuredClone(this.cache);
      } catch (primaryErr) {
        const corruptPath = `${this.filePath}.corrupt.${Date.now()}`;
        try {
          await withWindowsRetry(() => rename(this.filePath, corruptPath));
          console.warn(`[gmcp] JsonStore preserved corrupt file: ${corruptPath}`);
        } catch (moveErr) {
          console.warn(`[gmcp] JsonStore failed to preserve corrupt file ${this.filePath}:`, moveErr);
        }

        if (await fileExists(this.bakPath)) {
          try {
            const bakText = await Bun.file(this.bakPath).text();
            const parsedBak = JSON.parse(bakText) as T;
            // Write directly without overwriting .bak in case corrupt primary could not be moved away.
            await atomicWriteFile(this.filePath, JSON.stringify(parsedBak, null, 2) + "\n");
            this.cache = parsedBak;
            this.loaded = true;
            console.warn(`[gmcp] JsonStore recovered ${this.filePath} from backup ${this.bakPath}`);
            return structuredClone(this.cache);
          } catch (bakErr) {
            console.error(`[gmcp] JsonStore backup ${this.bakPath} is also corrupt/unreadable:`, bakErr);
          }
        }
        throw primaryErr;
      }
    }

    // If primary is missing (e.g. crash mid-swap) but .bak exists, recover from .bak.
    if (await fileExists(this.bakPath)) {
      try {
        const bakText = await Bun.file(this.bakPath).text();
        const parsedBak = JSON.parse(bakText) as T;
        await this.persist(parsedBak);
        this.cache = parsedBak;
        this.loaded = true;
        console.warn(`[gmcp] JsonStore restored missing ${this.filePath} from backup ${this.bakPath}`);
        return structuredClone(this.cache);
      } catch {
        // fall through to default
      }
    }

    this.cache = structuredClone(this.defaultValue);
    this.loaded = true;
    return structuredClone(this.cache);
  }

  get(): T {
    if (!this.loaded) {
      throw new Error(`JsonStore not loaded: ${this.filePath}`);
    }
    return structuredClone(this.cache);
  }

  /**
   * Serialized read-modify-write update.
   *
   * Updater contract (immutable semantics):
   * - `fn` receives a defensive `structuredClone` snapshot of the current cached value.
   * - To persist a change, `fn` MUST return a new object/value reference (never mutate
   *   `current` in place and return the same `current` reference).
   * - Returning the exact `current` reference signals an intentional no-op: disk persistence
   *   is skipped and a fresh defensive clone of the cached value is returned.
   */
  async update(fn: (current: T) => T | Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      if (!this.loaded) {
        await this.load();
      }
      const snapshot = structuredClone(this.cache);
      const next = await fn(snapshot);
      if (next === snapshot) {
        return structuredClone(this.cache);
      }
      await this.persist(next);
      this.cache = structuredClone(next);
      return structuredClone(this.cache);
    };

    const result = this.writeQueue.then(run, run);
    this.writeQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async replace(value: T): Promise<T> {
    return this.update(() => value);
  }

  private async persist(value: T): Promise<void> {
    await ensureDir(this.filePath);
    const tmpPath = `${this.filePath}.${Bun.randomUUIDv7()}.tmp`;
    const payload = new TextEncoder().encode(JSON.stringify(value, null, 2) + "\n");

    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(tmpPath, "w");
      await handle.writeFile(payload);
      await handle.sync();
      await handle.close();
      handle = undefined;
    } catch (err) {
      if (handle) {
        try {
          await handle.close();
        } catch {
          // ignore
        }
      }
      await rm(tmpPath, { force: true, maxRetries: 4, retryDelay: 50 }).catch(() => {});
      throw err;
    }

    // Keep previous known-good file as .bak, then atomically move tmp into place.
    let movedToBak = false;
    if (await fileExists(this.filePath)) {
      await rm(this.bakPath, { force: true, maxRetries: 4, retryDelay: 50 });
      await withWindowsRetry(() => rename(this.filePath, this.bakPath));
      movedToBak = true;
    }

    try {
      await withWindowsRetry(() => rename(tmpPath, this.filePath));
    } catch (err) {
      await rm(tmpPath, { force: true, maxRetries: 4, retryDelay: 50 }).catch(() => {});
      // Best-effort recovery: restore previous file if swap failed.
      if (movedToBak && (await fileExists(this.bakPath)) && !(await fileExists(this.filePath))) {
        try {
          await withWindowsRetry(() => rename(this.bakPath, this.filePath));
        } catch {
          // ignore recovery failure; original error is more useful
        }
      }
      throw err;
    }
  }
}
