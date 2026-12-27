import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";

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
 * - Atomic write: tmp -> target, previous target kept as .bak
 */
export class JsonStore<T> {
  private readonly filePath: string;
  private readonly tmpPath: string;
  private readonly bakPath: string;
  private readonly defaultValue: T;
  private cache: T;
  private loaded = false;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath: string, defaultValue: T) {
    this.filePath = filePath;
    this.tmpPath = `${filePath}.tmp`;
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
      this.cache = JSON.parse(text) as T;
      this.loaded = true;
      return structuredClone(this.cache);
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

  async update(fn: (current: T) => T | Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      if (!this.loaded) {
        await this.load();
      }
      const next = await fn(structuredClone(this.cache));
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
    const payload = JSON.stringify(value, null, 2) + "\n";
    await Bun.write(this.tmpPath, payload);

    // Keep previous known-good file as .bak, then atomically move tmp into place.
    if (await fileExists(this.filePath)) {
      await rm(this.bakPath, { force: true });
      await rename(this.filePath, this.bakPath);
    }

    try {
      await rename(this.tmpPath, this.filePath);
    } catch (err) {
      // Best-effort recovery: restore previous file if swap failed.
      if ((await fileExists(this.bakPath)) && !(await fileExists(this.filePath))) {
        try {
          await rename(this.bakPath, this.filePath);
        } catch {
          // ignore recovery failure; original error is more useful
        }
      }
      throw err;
    }
  }
}
