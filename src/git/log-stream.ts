import { killPidTreeSafe } from "../mcp/tools/proc.ts";

export interface GitLogCommitRecord {
  hash: string;
  shortHash: string;
  author: string;
  date: string;
  subject: string;
  refs?: string;
  recordTruncated?: true;
}

export interface RunGitLogPageOptions {
  gitBin: string;
  cwd: string;
  limit: number;
  offset: number;
  safeRange?: string;
  relClean?: string;
  timeoutMs: number;
  maxOutputBytes: number;
  maxRawReadBytes?: number;
  maxStderrBytes?: number;
  signal?: AbortSignal;
  shutdownSignal?: AbortSignal;
}

export type RunGitLogPageResult =
  | {
      ok: true;
      commits: GitLogCommitRecord[];
      hasMore: boolean;
      truncatedByBytes: boolean;
      nextCursor?: string;
    }
  | {
      ok: false;
      kind: "not_git" | "no_commits" | "timed_out" | "aborted" | "record_too_large" | "git_error";
      error: string;
      code?: string;
      exitCode?: number;
      maxRawReadBytes?: number;
    };

const VALID_HASH_RE = /^[0-9a-f]{7,64}$/i;
const FIXED_FIELD_CAPS = [128, 64, 4_096, 128, 16_384, 16_384] as const;
const MAX_RECORD0_TOTAL_BYTES = 36_864;
const FIELD_COUNT = 6;
const RECORD_OVERHEAD_BYTES = 32;

/**
 * Strips incomplete trailing UTF-8 multibyte bytes so truncated slices decode
 * cleanly without introducing U+FFFD replacement characters.
 */
function trimIncompleteUtf8Tail(bytes: Uint8Array): Uint8Array {
  const len = bytes.byteLength;
  if (len === 0) return bytes;

  let i = len - 1;
  let contCount = 0;
  while (i >= 0 && (bytes[i]! & 0xc0) === 0x80) {
    contCount += 1;
    i -= 1;
  }
  if (i < 0) return new Uint8Array(0);

  const lead = bytes[i]!;
  let expectedLen = 1;
  if ((lead & 0x80) === 0) expectedLen = 1;
  else if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  else return bytes.subarray(0, i);

  if (contCount + 1 < expectedLen) {
    return bytes.subarray(0, i);
  }
  return bytes;
}

class FieldBuffer {
  private chunks: Uint8Array[] = [];
  private retained = 0;
  truncated = false;
  completed = false;

  constructor(private readonly cap: number) {}

  append(slice: Uint8Array): void {
    if (slice.byteLength === 0) return;
    if (this.retained >= this.cap) {
      this.truncated = true;
      return;
    }
    const allowed = this.cap - this.retained;
    if (slice.byteLength <= allowed) {
      this.chunks.push(slice.slice());
      this.retained += slice.byteLength;
    } else {
      if (allowed > 0) {
        this.chunks.push(slice.subarray(0, allowed).slice());
        this.retained += allowed;
      }
      this.truncated = true;
    }
  }

  get retainedBytes(): number {
    return this.retained;
  }

  decode(decoder: TextDecoder): string {
    if (this.retained === 0) return "";
    const merged = new Uint8Array(this.retained);
    let pos = 0;
    for (const c of this.chunks) {
      merged.set(c, pos);
      pos += c.byteLength;
    }
    const clean = this.truncated ? trimIncompleteUtf8Tail(merged) : merged;
    return decoder.decode(clean);
  }
}

interface RecordBuilder {
  fields: FieldBuffer[];
  fieldIdx: number;
  hasAnyByte: boolean;
  leadingNewlineStripped: boolean;
  retainedBudget: number;
  retainedUsed: number;
}

function createRecordBuilder(recordBudget: number): RecordBuilder {
  const safeBudget = Math.max(0, Math.floor(recordBudget));
  // Reserve space for fixed metadata fields (hash, shortHash, date) first, then distribute remaining budget.
  const fixedReserved = FIXED_FIELD_CAPS[0] + FIXED_FIELD_CAPS[1] + FIXED_FIELD_CAPS[3];
  const variablePool = Math.max(0, safeBudget - fixedReserved);
  const authorCap = Math.min(FIXED_FIELD_CAPS[2], Math.floor(variablePool * 0.25));
  const afterAuthor = Math.max(0, variablePool - authorCap);
  const subjectCap = Math.min(FIXED_FIELD_CAPS[4], Math.floor(afterAuthor * 0.7));
  const refsCap = Math.min(FIXED_FIELD_CAPS[5], Math.max(0, afterAuthor - subjectCap));

  const caps = [
    Math.min(FIXED_FIELD_CAPS[0], safeBudget),
    Math.min(FIXED_FIELD_CAPS[1], Math.max(0, safeBudget - FIXED_FIELD_CAPS[0])),
    authorCap,
    Math.min(FIXED_FIELD_CAPS[3], Math.max(0, safeBudget - FIXED_FIELD_CAPS[0] - FIXED_FIELD_CAPS[1])),
    subjectCap,
    refsCap,
  ];

  return {
    fields: caps.map((c) => new FieldBuffer(c)),
    fieldIdx: 0,
    hasAnyByte: false,
    leadingNewlineStripped: false,
    retainedBudget: safeBudget,
    retainedUsed: 0,
  };
}

function finalizeRecord(
  rb: RecordBuilder,
  decoder: TextDecoder,
): { commit: GitLogCommitRecord; retainedBytes: number } | null {
  if (!rb.hasAnyByte) return null;
  const hash = rb.fields[0]!.decode(decoder);
  const shortHash = rb.fields[1]!.decode(decoder);
  const author = rb.fields[2]!.decode(decoder);
  const date = rb.fields[3]!.decode(decoder);
  const subject = rb.fields[4]!.decode(decoder);
  const refs = rb.fields[5]!.decode(decoder);

  if (!hash || !VALID_HASH_RE.test(hash)) return null;
  const anyTruncated = rb.fields.some((f) => f.truncated);
  const retainedBytes = rb.fields.reduce((acc, f) => acc + f.retainedBytes, 0) + RECORD_OVERHEAD_BYTES;

  return {
    commit: {
      hash,
      shortHash: shortHash || hash.slice(0, 7),
      author,
      date,
      subject,
      ...(refs ? { refs } : {}),
      ...(anyTruncated ? { recordTruncated: true } : {}),
    },
    retainedBytes,
  };
}

function hasValidCoreMetadata(rb: RecordBuilder, decoder: TextDecoder): boolean {
  // Core metadata fields are 0 (hash), 1 (shortHash), 2 (author), 3 (date).
  // All four must have hit their \x1f delimiter cleanly (fieldIdx >= 4).
  if (rb.fieldIdx < 4) return false;
  if (rb.fields[0]!.truncated || rb.fields[1]!.truncated || rb.fields[3]!.truncated) return false;
  const hash = rb.fields[0]!.decode(decoder);
  const date = rb.fields[3]!.decode(decoder);
  return VALID_HASH_RE.test(hash) && date.length > 0;
}

async function drainStderrBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let retained = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (retained < maxBytes) {
        const take = Math.min(value.byteLength, maxBytes - retained);
        chunks.push(value.subarray(0, take).slice());
        retained += take;
      }
    }
  } catch {
    // stream cancelled on early process termination
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  if (retained === 0) return "";
  const merged = new Uint8Array(retained);
  let pos = 0;
  for (const c of chunks) {
    merged.set(c, pos);
    pos += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * Streams `git log` NUL-delimited records incrementally with strict memory,
 * per-field, raw-read, stderr, timeout, and cancellation bounds.
 */
export async function runGitLogPage(opts: RunGitLogPageOptions): Promise<RunGitLogPageResult> {
  if (opts.signal?.aborted || opts.shutdownSignal?.aborted) {
    return { ok: false, kind: "aborted", error: "Request aborted" };
  }

  const maxOutputBytes = Math.max(1_024, Math.floor(opts.maxOutputBytes));
  const maxRawReadBytes = Math.max(
    maxOutputBytes * 2,
    Math.floor(opts.maxRawReadBytes ?? 1_048_576),
  );
  const maxStderrBytes = Math.max(1_024, Math.floor(opts.maxStderrBytes ?? 16_384));

  const args = [
    opts.gitBin,
    "-c",
    "core.pager=cat",
    "log",
    `--max-count=${opts.limit + 1}`,
    `--skip=${opts.offset}`,
    "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1f%D%x00",
  ];
  if (opts.safeRange) args.push(opts.safeRange);
  if (opts.relClean) args.push("--", opts.relClean);

  const proc = Bun.spawn(args, {
    cwd: opts.cwd,
    env: { ...process.env, PYTHONUTF8: "1" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });

  let timedOut = false;
  let aborted = false;
  let killed = false;
  let stopReason: "eof" | "limit_reached" | "byte_budget" | "raw_limit" | "aborted" | "timed_out" = "eof";

  const terminateChild = () => {
    if (killed) return;
    killed = true;
    void killPidTreeSafe(proc.pid);
    try {
      proc.kill();
    } catch {
      // already exited
    }
  };

  const onAbort = () => {
    aborted = true;
    stopReason = "aborted";
    terminateChild();
  };

  opts.signal?.addEventListener("abort", onAbort, { once: true });
  opts.shutdownSignal?.addEventListener("abort", onAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    stopReason = "timed_out";
    terminateChild();
  }, Math.max(100, opts.timeoutMs));

  const stderrPromise = drainStderrBounded(proc.stderr, maxStderrBytes);
  const stdoutReader = proc.stdout.getReader();
  const decoder = new TextDecoder();

  const commits: GitLogCommitRecord[] = [];
  let pageRetainedBytes = 0;
  let rawBytesRead = 0;
  let truncatedByBytes = false;
  let hasMore = false;
  let record0OversizedError = false;

  let current = createRecordBuilder(Math.min(MAX_RECORD0_TOTAL_BYTES, maxOutputBytes));

  try {
    outer: while (true) {
      const { done, value } = await stdoutReader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      let pos = 0;
      while (pos < value.byteLength) {
        // Strip leading \r?\n between \0-delimited records (matching git log output)
        if (!current.hasAnyByte && !current.leadingNewlineStripped) {
          if (value[pos] === 0x0d || value[pos] === 0x0a) {
            pos += 1;
            rawBytesRead += 1;
            continue;
          }
          current.leadingNewlineStripped = true;
        }

        // Scan for next delimiter (0x00 record end or 0x1f field separator)
        let scan = pos;
        while (scan < value.byteLength && value[scan] !== 0x00 && value[scan] !== 0x1f) {
          scan += 1;
        }

        const segLen = scan - pos;
        if (segLen > 0) {
          current.hasAnyByte = true;
          rawBytesRead += segLen;
          if (current.fieldIdx < FIELD_COUNT) {
            current.fields[current.fieldIdx]!.append(value.subarray(pos, scan));
          }
        }

        if (rawBytesRead > maxRawReadBytes) {
          if (commits.length >= 1) {
            // We already have >= 1 complete valid commits; stop cleanly without appending this incomplete one.
            hasMore = true;
            truncatedByBytes = true;
            stopReason = "byte_budget";
            terminateChild();
            break outer;
          }
          // Record 0 hit raw-read limit: emit ONLY if core metadata (hash, shortHash, author, date) is complete.
          if (hasValidCoreMetadata(current, decoder)) {
            const finalized = finalizeRecord(current, decoder);
            if (finalized) {
              finalized.commit.recordTruncated = true;
              commits.push(finalized.commit);
              hasMore = true;
              truncatedByBytes = true;
              stopReason = "raw_limit";
              terminateChild();
              break outer;
            }
          }
          record0OversizedError = true;
          stopReason = "raw_limit";
          terminateChild();
          break outer;
        }

        if (scan === value.byteLength) {
          break;
        }

        const delim = value[scan]!;
        rawBytesRead += 1;
        pos = scan + 1;

        if (delim === 0x1f) {
          if (current.fieldIdx < FIELD_COUNT) {
            current.fields[current.fieldIdx]!.completed = true;
          }
          current.fieldIdx += 1;
          continue;
        }

        // delim === 0x00: complete record boundary
        if (current.fieldIdx < FIELD_COUNT) {
          current.fields[current.fieldIdx]!.completed = true;
        }
        const finalized = finalizeRecord(current, decoder);
        if (finalized) {
          if (commits.length >= opts.limit) {
            // We already collected `limit` commits; seeing the (limit + 1)-th proves hasMore.
            hasMore = true;
            stopReason = "limit_reached";
            terminateChild();
            break outer;
          }

          if (commits.length > 0 && pageRetainedBytes + finalized.retainedBytes > maxOutputBytes) {
            hasMore = true;
            truncatedByBytes = true;
            stopReason = "byte_budget";
            terminateChild();
            break outer;
          }

          commits.push(finalized.commit);
          pageRetainedBytes += finalized.retainedBytes;

          if (commits.length === 1 && finalized.commit.recordTruncated && pageRetainedBytes >= maxOutputBytes) {
            hasMore = true;
            truncatedByBytes = true;
            stopReason = "byte_budget";
            terminateChild();
            break outer;
          }
        }

        const remainingBudget = Math.max(0, maxOutputBytes - pageRetainedBytes);
        current = createRecordBuilder(Math.min(MAX_RECORD0_TOTAL_BYTES, Math.max(1_024, remainingBudget)));
      }
    }
  } catch {
    // Stream aborted/cancelled due to early termination, timeout, or abort signal
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
    opts.shutdownSignal?.removeEventListener("abort", onAbort);
    await stdoutReader.cancel().catch(() => {});
    try {
      stdoutReader.releaseLock();
    } catch {
      // ignore
    }
    if (stopReason !== "eof") {
      terminateChild();
    }
  }

  // Wait for subprocess exit (bounded fallback) and stderr drain
  const exitCode = await Promise.race([
    proc.exited,
    new Promise<number>((resolve) => setTimeout(() => resolve(-1), 2_000)),
  ]);
  const stderr = await Promise.race([
    stderrPromise,
    new Promise<string>((resolve) => setTimeout(() => resolve(""), 500)),
  ]);

  if (aborted) {
    return { ok: false, kind: "aborted", error: "Request aborted" };
  }
  if (timedOut) {
    return { ok: false, kind: "timed_out", error: "git log timed out" };
  }
  if (record0OversizedError) {
    return {
      ok: false,
      kind: "record_too_large",
      code: "GIT_LOG_RECORD_TOO_LARGE",
      error: `Commit record at offset ${opts.offset} exceeded raw-read limit (${maxRawReadBytes} bytes) before valid metadata could be parsed.`,
      maxRawReadBytes,
    };
  }
  if (stopReason === "eof" && exitCode !== 0) {
    const low = stderr.toLowerCase();
    if (low.includes("not a git repository")) {
      return { ok: false, kind: "not_git", error: stderr.trim() };
    }
    if (low.includes("does not have any commits yet")) {
      return { ok: false, kind: "no_commits", error: stderr.trim() };
    }
    return {
      ok: false,
      kind: "git_error",
      error: stderr.trim() || `git exited ${exitCode}`,
      exitCode,
    };
  }

  return {
    ok: true,
    commits,
    hasMore,
    truncatedByBytes,
    ...(hasMore ? { nextCursor: String(opts.offset + commits.length) } : {}),
  };
}
