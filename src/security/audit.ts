import { appendFile, mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { redactValue } from "./redact.ts";

export interface AuditEntry {
  ts: string;
  requestId: string;
  event: string;
  repoId?: string;
  tool?: string;
  summary?: string;
  ok: boolean;
  durationMs?: number;
  error?: string;
  [key: string]: unknown;
}

export interface AuditQueryFilter {
  repoId?: string;
  tool?: string;
  ok?: boolean;
  q?: string;
  limit?: number;
}

async function fileSize(filePath: string): Promise<number> {
  try {
    const s = await stat(filePath);
    return s.isFile() ? s.size : 0;
  } catch {
    return 0;
  }
}

export class AuditLog {
  private readonly filePath: string;
  private readonly rotatedPath: string;
  private readonly maxBytes: () => number;
  private queue: Promise<void> = Promise.resolve();
  private dirReady = false;
  private approxSize: number | null = null;

  constructor(dataDir: string, maxBytes: () => number) {
    this.filePath = path.join(dataDir, "audit.jsonl");
    this.rotatedPath = path.join(dataDir, "audit.1.jsonl");
    this.maxBytes = maxBytes;
  }

  get path(): string {
    return this.filePath;
  }

  async flush(): Promise<void> {
    await this.queue;
  }

  async append(entry: AuditEntry): Promise<void> {
    const run = async () => {
      if (!this.dirReady) {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        this.dirReady = true;
      }
      if (this.approxSize === null) {
        this.approxSize = await fileSize(this.filePath);
      }

      const redacted = redactValue(entry) as AuditEntry;
      const line = JSON.stringify(redacted) + "\n";
      const lineBytes = Buffer.byteLength(line, "utf8");

      const limit = Math.max(1, this.maxBytes());
      if (this.approxSize > limit) {
        await rm(this.rotatedPath, { force: true });
        try {
          await rename(this.filePath, this.rotatedPath);
        } catch {
          // If rename fails, continue and append (best effort).
        }
        this.approxSize = 0;
      }

      await appendFile(this.filePath, line, "utf8");
      this.approxSize += lineBytes;
    };

    const result = this.queue.then(run, run);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async tail(maxBytes: number): Promise<string> {
    const limit = Math.max(0, maxBytes);
    try {
      const file = Bun.file(this.filePath);
      if (!(await file.exists())) return "";
      const size = file.size;
      if (size <= limit) return await file.text();
      const slice = file.slice(size - limit, size);
      return await slice.text();
    } catch {
      return "";
    }
  }

  async clear(): Promise<void> {
    const run = async () => {
      if (!this.dirReady) {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        this.dirReady = true;
      }
      if ((await Bun.file(this.filePath).exists())) {
        await rm(this.rotatedPath, { force: true });
        try {
          await rename(this.filePath, this.rotatedPath);
        } catch {
          // If rename fails, truncate in place below.
        }
      }
      await Bun.write(this.filePath, "");
      this.approxSize = 0;
    };

    const result = this.queue.then(run, run);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async query(filter: AuditQueryFilter = {}, maxReadBytes = 524_288): Promise<AuditEntry[]> {
    const raw = await this.tail(maxReadBytes);
    if (!raw.trim()) return [];
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const items: AuditEntry[] = [];
    const q = filter.q?.trim().toLowerCase() ?? "";
    const limit = Math.max(1, Math.min(filter.limit ?? 200, 1000));

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      let parsed: AuditEntry;
      try {
        parsed = JSON.parse(line) as AuditEntry;
      } catch {
        continue;
      }
      if (filter.repoId && parsed.repoId !== filter.repoId) continue;
      if (filter.tool && parsed.tool !== filter.tool) continue;
      if (filter.ok !== undefined && parsed.ok !== filter.ok) continue;
      if (q) {
        const hay = `${parsed.tool ?? ""} ${parsed.repoId ?? ""} ${parsed.summary ?? ""} ${parsed.error ?? ""} ${parsed.requestId ?? ""}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      items.push(parsed);
      if (items.length >= limit) break;
    }
    return items;
  }
}
