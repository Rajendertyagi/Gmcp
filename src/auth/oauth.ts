import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { atomicWriteFile } from "../store/fs-durable.ts";
import { JsonStore } from "../store/json-store.ts";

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

const AUTH_CODE_TTL_MS = 10 * 60 * 1000;

function makeDefault(): OAuthStoreData {
  return { schemaVersion: 1, clients: {} };
}

function normalize(data: unknown): OAuthStoreData {
  const d = (data && typeof data === "object" ? data : {}) as Partial<OAuthStoreData>;
  return {
    schemaVersion: 1,
    clients:
      d.clients && typeof d.clients === "object" && !Array.isArray(d.clients)
        ? (d.clients as Record<string, OAuthClient>)
        : {},
  };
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

export interface OAuthClientSummary {
  clientId: string;
  redirectUris: string[];
  createdAt: number;
  authorizedAt?: number;
  clientName?: string;
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
}

export class OAuthStore {
  private readonly store: JsonStore<OAuthStoreData>;
  private readonly codes = new Map<string, AuthCodeRecord>();
  private readonly pairingCodes = new Map<string, number>();

  constructor(dataDir: string) {
    this.store = new JsonStore<OAuthStoreData>(path.join(dataDir, "oauth.json"), makeDefault());
  }

  async load(): Promise<OAuthStoreData> {
    const exists = await Bun.file(this.store.path).exists();
    const loaded = await this.store.load();
    const normalized = normalize(loaded);
    if (!exists || JSON.stringify(loaded) !== JSON.stringify(normalized)) {
      await this.store.replace(normalized);
    }
    return normalized;
  }

  async getData(): Promise<OAuthStoreData> {
    try {
      return normalize(this.store.get());
    } catch {
      return this.load();
    }
  }

  async createClient(
    redirectUris: string[],
    opts?: { clientName?: string; tokenEndpointAuthMethod?: TokenEndpointAuthMethod },
  ): Promise<{
    clientId: string;
    clientSecret?: string;
    redirectUris: string[];
    clientName?: string;
    tokenEndpointAuthMethod: TokenEndpointAuthMethod;
  }> {
    const clientId = `gmcp_${randomBytes(8).toString("hex")}`;
    const authMethod: TokenEndpointAuthMethod = opts?.tokenEndpointAuthMethod ?? "client_secret_post";
    const isPublic = authMethod === "none";
    const clientSecret = isPublic ? "" : `sec_${randomBytes(24).toString("hex")}`;
    const clientName = opts?.clientName?.trim().slice(0, 120) || undefined;
    const createdAt = Date.now();
    await this.store.update((current) => {
      const data = normalize(current);
      data.clients[clientId] = {
        secret: clientSecret,
        redirectUris: [...redirectUris],
        createdAt,
        tokenEndpointAuthMethod: authMethod,
        ...(clientName ? { clientName } : {}),
      };
      return data;
    });
    return {
      clientId,
      ...(isPublic ? {} : { clientSecret }),
      redirectUris: [...redirectUris],
      ...(clientName ? { clientName } : {}),
      tokenEndpointAuthMethod: authMethod,
    };
  }

  async getClient(clientId: string): Promise<OAuthClient | null> {
    const data = await this.getData();
    return data.clients[clientId] ?? null;
  }

  async isRedirectAllowedForClient(clientId: string, redirectUri: string): Promise<boolean> {
    const client = await this.getClient(clientId);
    if (!client) return false;
    return client.redirectUris.includes(redirectUri);
  }

  async markClientAuthorized(clientId: string): Promise<void> {
    await this.store.update((current) => {
      const data = normalize(current);
      const c = data.clients[clientId];
      if (c) c.authorizedAt = Date.now();
      return data;
    });
  }

  async verifyClientSecret(clientId: string, secret: string | undefined): Promise<boolean> {
    const client = await this.getClient(clientId);
    if (!client) return false;
    return secretEquals(secret, client.secret);
  }

  async listClients(): Promise<OAuthClientSummary[]> {
    const data = await this.getData();
    return Object.entries(data.clients)
      .map(([clientId, c]) => ({
        clientId,
        redirectUris: [...c.redirectUris],
        createdAt: c.createdAt,
        ...(c.authorizedAt !== undefined ? { authorizedAt: c.authorizedAt } : {}),
        ...(c.clientName ? { clientName: c.clientName } : {}),
        ...(c.tokenEndpointAuthMethod ? { tokenEndpointAuthMethod: c.tokenEndpointAuthMethod } : {}),
      }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  async removeClient(clientId: string): Promise<boolean> {
    let removed = false;
    await this.store.update((current) => {
      const data = normalize(current);
      if (clientId in data.clients) {
        delete data.clients[clientId];
        removed = true;
      }
      return data;
    });
    for (const [code, rec] of this.codes) {
      if (rec.clientId === clientId) this.codes.delete(code);
    }
    return removed;
  }

  createAuthCode(params: Omit<AuthCodeRecord, "code" | "expiresAt">): AuthCodeRecord {
    this.pruneCodes();
    const record: AuthCodeRecord = {
      ...params,
      code: `code_${randomBytes(24).toString("hex")}`,
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    };
    this.codes.set(record.code, record);
    return record;
  }

  consumeAuthCode(code: string): AuthCodeRecord | null {
    this.pruneCodes();
    const rec = this.codes.get(code);
    if (!rec) return null;
    this.codes.delete(code); // single-use
    if (rec.expiresAt <= Date.now()) return null;
    return rec;
  }

  private pruneCodes(): void {
    const now = Date.now();
    for (const [k, v] of this.codes) {
      if (v.expiresAt <= now) this.codes.delete(k);
    }
    for (const [k, exp] of this.pairingCodes) {
      if (exp <= now) this.pairingCodes.delete(k);
    }
  }

  createPairingCode(ttlMs = 2 * 60 * 1000): { code: string; expiresAt: number } {
    this.pruneCodes();
    const num = String(randomBytes(4).readUInt32BE(0) % 1_000_000).padStart(6, "0");
    const code = `${num.slice(0, 3)}-${num.slice(3)}`;
    const expiresAt = Date.now() + ttlMs;
    this.pairingCodes.set(code, expiresAt);
    return { code, expiresAt };
  }

  consumePairingCode(input: string): boolean {
    this.pruneCodes();
    const norm = input.trim();
    const exp = this.pairingCodes.get(norm);
    if (!exp || exp <= Date.now()) {
      this.pairingCodes.delete(norm);
      return false;
    }
    this.pairingCodes.delete(norm);
    return true;
  }
}

export async function rotateAuthPin(dataDir: string): Promise<string> {
  await mkdir(dataDir, { recursive: true });
  const pinPath = path.join(dataDir, "auth_pin.txt");
  const pin = `gmcp-pin-${randomBytes(18).toString("hex")}`;
  await atomicWriteFile(pinPath, pin + "\n");
  return pin;
}

export async function loadOrCreateAuthPin(dataDir: string): Promise<string> {
  await mkdir(dataDir, { recursive: true });
  const pinPath = path.join(dataDir, "auth_pin.txt");
  const file = Bun.file(pinPath);
  if (await file.exists()) {
    const existing = (await file.text()).trim();
    if (existing) return existing;
  }
  const pin = `gmcp-pin-${randomBytes(18).toString("hex")}`;
  await atomicWriteFile(pinPath, pin + "\n");
  return pin;
}
