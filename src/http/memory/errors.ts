import { BackupRestoreError } from "../../store/backup.ts";
import { MemoryError } from "../../store/memory.ts";
import { json } from "../admin-v2-shared.ts";

export class MemoryUnavailableError extends Error {
  readonly code = "MEMORY_UNAVAILABLE";

  constructor(message = "Memory store is temporarily unavailable.") {
    super(message);
    this.name = "MemoryUnavailableError";
  }
}

export function methodNotAllowed(allowed: string): Response {
  return Response.json(
    { ok: false, code: "METHOD_NOT_ALLOWED", error: "Method not allowed." },
    { status: 405, headers: { Allow: allowed } },
  );
}

export function mapMemoryHttpError(err: unknown): Response {
  if (err instanceof BackupRestoreError && err.code === "MAINTENANCE_ACTIVE") {
    return Response.json(
      { ok: false, code: "MAINTENANCE_ACTIVE", error: "Server is undergoing storage maintenance. Retry shortly." },
      { status: 503, headers: { "Retry-After": "5" } },
    );
  }
  if (err instanceof MemoryUnavailableError) {
    return Response.json(
      { ok: false, code: err.code, error: err.message },
      { status: 503, headers: { "Retry-After": "5" } },
    );
  }
  if (err instanceof Error && err.message === "BODY_TOO_LARGE") {
    return json({ ok: false, code: "BODY_TOO_LARGE", error: "Request body too large." }, 413);
  }
  if (err instanceof MemoryError) {
    switch (err.code) {
      case "MEMORY_VALIDATION":
      case "MEMORY_SECRET_DETECTED":
        return json({ ok: false, code: err.code, error: err.message }, 400);
      case "MEMORY_NOT_FOUND":
        return json({ ok: false, code: err.code, error: err.message }, 404);
      case "MEMORY_QUOTA":
      case "MEMORY_CONFLICT":
      case "MEMORY_SCOPE_REBIND":
        return json({ ok: false, code: err.code, error: err.message }, 409);
      case "MEMORY_DISABLED":
        return json({ ok: false, code: err.code, error: err.message }, 403);
    }
  }
  const errorType = err instanceof Error ? err.name : typeof err;
  const errorCode =
    err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : undefined;
  console.error(
    `[gmcp] admin memory unexpected error type=${errorType}${errorCode ? ` code=${errorCode}` : ""}`,
  );
  return json({ ok: false, code: "INTERNAL_ERROR", error: "Internal memory error." }, 500);
}

export async function readMemoryJsonBody(req: Request, maxBytes: number): Promise<unknown> {
  const contentLength = req.headers.get("content-length");
  if (contentLength) {
    const n = Number(contentLength);
    if (Number.isFinite(n) && n > maxBytes) {
      throw new Error("BODY_TOO_LARGE");
    }
  }
  const buf = await req.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new Error("BODY_TOO_LARGE");
  }
  const text = new TextDecoder().decode(buf);
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new MemoryError("MEMORY_VALIDATION", "Invalid JSON body.");
  }
}
