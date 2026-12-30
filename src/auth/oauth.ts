import { createHash, timingSafeEqual } from "node:crypto";

export { SqliteOAuthStore as OAuthStore } from "../store/sqlite/auth.ts";

export type TokenEndpointAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

export interface OAuthClient {
  secret: string;
  redirectUris: string[];
  createdAt: number;
  authorizedAt?: number;
  clientName?: string;
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
}

export interface OAuthStoreData {
  schemaVersion: 1;
  clients: Record<string, OAuthClient>;
}

export interface AuthCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource: string | null;
  repoId: string | null;
  readOnly: boolean;
  expiresAt: number;
}

export interface ResourceBinding {
  repoId: string | null;
  readOnly: boolean;
  resource: string;
}

export interface OAuthClientSummary {
  clientId: string;
  redirectUris: string[];
  createdAt: number;
  authorizedAt?: number;
  clientName?: string;
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
}

export const DEFAULT_REDIRECT_HOSTS = [
  "gemini.google.com",
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
  "claude.ai",
  "claude.com",
  "chatgpt.com",
];

export function isAllowedRedirectUri(value: string, allowedHosts: string[] = DEFAULT_REDIRECT_HOSTS): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }

  const host = url.hostname.toLowerCase();
  if (url.protocol === "https:") {
    const allowed = new Set(allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean));
    return allowed.has(host);
  }

  if (url.protocol === "http:") {
    // Loopback only (localhost / 127.0.0.1). Reject any other host.
    if (host === "localhost" || host === "127.0.0.1") return true;
    return false;
  }

  return false;
}

export function pkceS256Matches(codeVerifier: string, codeChallenge: string): boolean {
  if (!codeVerifier || !codeChallenge) return false;
  const calc = createHash("sha256").update(codeVerifier).digest("base64url");
  const a = Buffer.from(calc);
  const b = Buffer.from(codeChallenge);
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function secretEquals(a: string | undefined, b: string | undefined): boolean {
  const ba = Buffer.from(String(a ?? ""));
  const bb = Buffer.from(String(b ?? ""));
  if (ba.length !== bb.length || ba.length === 0) return false;
  try {
    return timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

export function parseResourceBinding(
  resource: string | undefined | null,
  baseUrl: string,
): ResourceBinding | null {
  if (!resource) return null;
  let u: URL;
  let base: URL;
  try {
    u = new URL(resource);
    base = new URL(baseUrl);
  } catch {
    return null;
  }
  if (u.origin !== base.origin) return null;

  const universalMatch = u.pathname.match(/^\/mcp(\/ro)?\/?$/);
  if (universalMatch) {
    const readOnly = Boolean(universalMatch[1]);
    return { repoId: null, readOnly, resource: `${base.origin}/mcp${readOnly ? "/ro" : ""}` };
  }

  const m = u.pathname.match(/^\/mcp\/([a-z0-9][a-z0-9_-]{0,63})(\/ro)?\/?$/);
  if (!m) return null;
  const repoId = m[1]!;
  const readOnly = Boolean(m[2]);
  return { repoId, readOnly, resource: `${base.origin}/mcp/${repoId}${readOnly ? "/ro" : ""}` };
}

export function resourceUrlForRepo(baseUrl: string, repoId: string, readOnly: boolean): string {
  const base = new URL(baseUrl);
  return `${base.origin}/mcp/${repoId}${readOnly ? "/ro" : ""}`;
}
