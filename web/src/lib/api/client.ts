const TOKEN_KEY = "gmcp_admin_token";

let cachedToken = "";

function readBootToken(): string {
  if (cachedToken) return cachedToken;
  const meta = document.querySelector('meta[name="gmcp-admin-token"]');
  const fromMeta = meta?.getAttribute("content")?.trim() ?? "";
  if (fromMeta) {
    cachedToken = fromMeta;
    sessionStorage.setItem(TOKEN_KEY, fromMeta);
    meta?.remove();
    return cachedToken;
  }
  const saved = sessionStorage.getItem(TOKEN_KEY)?.trim() ?? "";
  if (saved) cachedToken = saved;
  return cachedToken;
}

export function getAdminToken(): string {
  return readBootToken();
}

export function setAdminToken(token: string): void {
  cachedToken = token.trim();
  if (cachedToken) sessionStorage.setItem(TOKEN_KEY, cachedToken);
  else sessionStorage.removeItem(TOKEN_KEY);
}

export class ApiError extends Error {
  status: number;
  code?: string;
  data?: Record<string, unknown>;

  constructor(message: string, status: number, data?: Record<string, unknown>) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = typeof data?.code === "string" ? data.code : undefined;
    this.data = data;
  }
}

export async function api<T>(path: string, opts: RequestInit = {}): Promise<T> {
  const headers = new Headers(opts.headers);
  headers.set("accept", "application/json");
  const tok = getAdminToken();
  if (tok) headers.set("authorization", `Bearer ${tok}`);
  if (opts.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const res = await fetch(path, { ...opts, headers });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON
  }
  if (!res.ok) {
    const obj = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
    const msg = String(obj.error ?? obj.message ?? (text || `HTTP ${res.status}`));
    throw new ApiError(msg, res.status, obj);
  }
  return json as T;
}

export async function fetchServerInstanceId(): Promise<string | null> {
  try {
    const res = await fetch("/health", { cache: "no-store" });
    if (!res.ok) return null;
    const data = (await res.json()) as { instanceId?: string };
    return data.instanceId ?? null;
  } catch {
    return null;
  }
}

export async function waitForServerRestart(
  previousInstanceId: string | null,
  timeoutMs = 15_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 600));
    try {
      const res = await fetch("/health", { cache: "no-store" });
      if (!res.ok) continue;
      const data = (await res.json()) as { ok?: boolean; instanceId?: string };
      if (data.ok && (!previousInstanceId || data.instanceId !== previousInstanceId)) {
        return true;
      }
    } catch {
      // server restarting
    }
  }
  return false;
}
