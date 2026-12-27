export interface PublicHealthStatus {
  configured: boolean;
  ok: boolean;
  url?: string;
  statusCode?: number;
  matchedInstance?: boolean;
  reason?: string;
  latencyMs?: number;
}

export async function checkPublicHealth(
  publicBaseUrl: string,
  expectedInstanceId: string,
  timeoutMs: number,
): Promise<PublicHealthStatus> {
  const base = publicBaseUrl.trim().replace(/\/+$/, "");
  if (!base) {
    return { configured: false, ok: false, reason: "publicBaseUrl not set" };
  }

  const url = `${base}/health`;
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - started;
    const statusCode = res.status;
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      return {
        configured: true,
        ok: false,
        url,
        statusCode,
        reason: "Health endpoint did not return JSON",
        latencyMs,
      };
    }

    const obj = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const okShape = obj.ok === true && obj.name === "gmcp" && typeof obj.instanceId === "string";
    if (statusCode !== 200 || !okShape) {
      return {
        configured: true,
        ok: false,
        url,
        statusCode,
        ...(okShape ? { matchedInstance: obj.instanceId === expectedInstanceId } : {}),
        reason: statusCode !== 200 ? `Unexpected status ${statusCode}` : "Unexpected health response shape",
        latencyMs,
      };
    }

    const matchedInstance = obj.instanceId === expectedInstanceId;
    return {
      configured: true,
      ok: matchedInstance,
      url,
      statusCode,
      matchedInstance,
      ...(matchedInstance ? {} : { reason: "instanceId mismatch" }),
      latencyMs,
    };
  } catch (err) {
    const latencyMs = Date.now() - started;
    const message = err instanceof Error ? err.message : String(err);
    return {
      configured: true,
      ok: false,
      url,
      reason: message,
      latencyMs,
    };
  }
}
