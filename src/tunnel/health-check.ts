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
  signal?: AbortSignal,
): Promise<PublicHealthStatus> {
  const base = publicBaseUrl.trim().replace(/\/+$/, "");
  if (!base) {
    return { configured: false, ok: false, reason: "publicBaseUrl not set" };
  }

  if (signal?.aborted) {
    return { configured: true, ok: false, url: `${base}/health`, reason: "Health probe aborted" };
  }

  const url = `${base}/health`;
  const started = Date.now();
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;

  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: combinedSignal,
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

export interface OAuthDiscoveryStatus {
  ok: boolean;
  statusCode?: number;
  url: string;
  detail: string;
}

export async function checkOAuthDiscovery(
  publicBaseUrl: string,
  timeoutMs = 4_000,
): Promise<OAuthDiscoveryStatus> {
  const base = publicBaseUrl.trim().replace(/\/+$/, "");
  const url = `${base}/.well-known/oauth-authorization-server`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      return { ok: false, statusCode: res.status, url, detail: `HTTP ${res.status} from ${url}` };
    }
    const meta = (await res.json()) as Record<string, unknown>;
    const missing = ["issuer", "authorization_endpoint", "token_endpoint"].filter(
      (k) => typeof meta[k] !== "string" || !(meta[k] as string).trim(),
    );
    if (missing.length > 0) {
      return { ok: false, statusCode: res.status, url, detail: `Missing fields: ${missing.join(", ")}` };
    }
    return { ok: true, statusCode: res.status, url, detail: "OAuth discovery ready" };
  } catch (err) {
    return { ok: false, url, detail: err instanceof Error ? err.message : String(err) };
  }
}
