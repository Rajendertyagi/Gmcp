export class BodyTooLargeError extends Error {
  readonly code = "BODY_TOO_LARGE";

  constructor(message = "BODY_TOO_LARGE") {
    super(message);
    this.name = "BodyTooLargeError";
  }
}

export class InvalidJsonBodyError extends Error {
  readonly code = "INVALID_JSON";

  constructor(message = "Invalid JSON body") {
    super(message);
    this.name = "InvalidJsonBodyError";
  }
}

/**
 * Reads and parses a JSON request body with a strict upper byte bound.
 * Streams `req.body` chunk-by-chunk and rejects BEFORE retaining any chunk
 * that would push total bytes over `maxBytes`, preventing unbounded memory
 * growth on chunked/streaming requests without a `Content-Length` header.
 */
export async function readJsonCapped(req: Request, maxBytes: number): Promise<unknown> {
  const limit = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : 0;

  const contentLength = req.headers.get("content-length");
  if (contentLength !== null && contentLength.trim() !== "") {
    const parsedLength = Number(contentLength);
    if (Number.isFinite(parsedLength) && parsedLength > limit) {
      throw new BodyTooLargeError();
    }
  }

  if (!req.body) {
    return {};
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      if (totalBytes + value.byteLength > limit) {
        await reader.cancel().catch(() => {});
        throw new BodyTooLargeError();
      }

      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // reader already released or cancelled
    }
  }

  if (totalBytes === 0) {
    return {};
  }

  const assembled = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    assembled.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const text = new TextDecoder().decode(assembled);
  if (!text.trim()) {
    return {};
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new InvalidJsonBodyError();
  }
}
