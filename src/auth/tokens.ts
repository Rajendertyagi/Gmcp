import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { JsonStore } from "../store/json-store.ts";

export interface TokenSummary {
  id: string;
  kind: "access" | "refresh";
  clientId: string | null;
  repoId: string | null;
  readOnly: boolean;
  resource: string | null;
  expiresAt: number;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function hashToken(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

function isHashedKey(key: string): boolean {
  return SHA256_HEX_RE.test(key);
}

function summaryIdFromHash(hashHex: string): string {
  return hashHex.slice(0, 12);
}

export interface StoredAccessToken {
  clientId: string | null;
  repoId: string | null;
  readOnly: boolean;
  resource: string | null;
  expiresAt: number;
  refreshTokenId: string;
}

export interface StoredRefreshToken {
  clientId: string | null;
  repoId: string | null;
  readOnly: boolean;
  resource: string | null;
  expiresAt: number;
}

export interface TokenStoreData {
  schemaVersion: 1;
  adminToken: string;
  accessTokens: Record<string, StoredAccessToken>;
  refreshTokens: Record<string, StoredRefreshToken>;
}

export interface TokenIssueResult {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
  scope: string;
  resource: string | null;
}

export interface TokenValidationResult {
  ok: true;
  token: string;
  record: StoredAccessToken;
}

export type TokenValidationFailureReason =
  | "missing"
  | "invalid"
  | "expired"
  | "repo_mismatch"
  | "write_forbidden";

export interface TokenValidationFailure {
  ok: false;
  reason: TokenValidationFailureReason;
}

const ACCESS_TTL_MS = 24 * 60 * 60 * 1000;
const REFRESH_TTL_MS = 90 * 24 * 60 * 60 * 1000;

function makeDefault(): TokenStoreData {
  return {
    schemaVersion: 1,
    adminToken: `gmcp_admin_${randomBytes(24).toString("hex")}`,
    accessTokens: {},
    refreshTokens: {},
  };
}

function normalize(data: unknown): TokenStoreData {
  const d = (data && typeof data === "object" ? data : {}) as Partial<TokenStoreData>;
  const def = makeDefault();
  const rawAccess =
    d.accessTokens && typeof d.accessTokens === "object" && !Array.isArray(d.accessTokens)
      ? (d.accessTokens as Record<string, StoredAccessToken>)
      : {};
  const rawRefresh =
    d.refreshTokens && typeof d.refreshTokens === "object" && !Array.isArray(d.refreshTokens)
      ? (d.refreshTokens as Record<string, StoredRefreshToken>)
      : {};

  // Migrate any legacy plaintext at_/rt_ keys to SHA-256 hex digests at rest.
  const refreshTokens: Record<string, StoredRefreshToken> = {};
  for (const [k, v] of Object.entries(rawRefresh)) {
    if (!v || typeof v !== "object") continue;
    const key = isHashedKey(k) ? k : hashToken(k);
    refreshTokens[key] = v;
  }
  const accessTokens: Record<string, StoredAccessToken> = {};
  for (const [k, v] of Object.entries(rawAccess)) {
    if (!v || typeof v !== "object") continue;
    const key = isHashedKey(k) ? k : hashToken(k);
    const refreshTokenId =
      typeof v.refreshTokenId === "string" && v.refreshTokenId.length > 0
        ? (isHashedKey(v.refreshTokenId) ? v.refreshTokenId : hashToken(v.refreshTokenId))
        : "";
    accessTokens[key] = { ...v, refreshTokenId };
  }

  return {
    schemaVersion: 1,
    adminToken:
      typeof d.adminToken === "string" && d.adminToken.trim().length > 0 ? d.adminToken : def.adminToken,
    accessTokens,
    refreshTokens,
  };
}

function prune(data: TokenStoreData, now = Date.now()): TokenStoreData {
  const accessTokens: Record<string, StoredAccessToken> = {};
  for (const [k, v] of Object.entries(data.accessTokens)) {
    if (v && typeof v.expiresAt === "number" && v.expiresAt > now) accessTokens[k] = v;
  }
  const refreshTokens: Record<string, StoredRefreshToken> = {};
  for (const [k, v] of Object.entries(data.refreshTokens)) {
    if (v && typeof v.expiresAt === "number" && v.expiresAt > now) refreshTokens[k] = v;
  }
  return { ...data, accessTokens, refreshTokens };
}

export class TokenStore {
  private readonly store: JsonStore<TokenStoreData>;

  constructor(dataDir: string) {
    this.store = new JsonStore<TokenStoreData>(path.join(dataDir, "tokens.json"), makeDefault());
  }

  async load(): Promise<TokenStoreData> {
    const exists = await Bun.file(this.store.path).exists();
    const loaded = await this.store.load();
    const normalized = prune(normalize(loaded));
    if (!exists || JSON.stringify(loaded) !== JSON.stringify(normalized)) {
      await this.store.replace(normalized);
    }
    return normalized;
  }

  async getData(): Promise<TokenStoreData> {
    try {
      return prune(normalize(this.store.get()));
    } catch {
      return this.load();
    }
  }

  async getAdminToken(): Promise<string> {
    const data = await this.getData();
    return data.adminToken;
  }

  async validateAdminToken(token: string | undefined): Promise<boolean> {
    if (!token) return false;
    const data = await this.getData();
    const a = Buffer.from(token, "utf8");
    const b = Buffer.from(data.adminToken, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  async issueToken(params: {
    clientId: string | null;
    repoId: string | null;
    readOnly: boolean;
    resource: string | null;
    scope?: string;
    accessTtlMs?: number;
    refreshTtlMs?: number;
  }): Promise<TokenIssueResult> {
    const accessToken = `at_${randomBytes(28).toString("hex")}`;
    const refreshToken = `rt_${randomBytes(28).toString("hex")}`;
    const accessHash = hashToken(accessToken);
    const refreshHash = hashToken(refreshToken);
    const now = Date.now();
    const accessTtl = params.accessTtlMs ?? ACCESS_TTL_MS;
    const refreshTtl = params.refreshTtlMs ?? REFRESH_TTL_MS;

    await this.store.update((current) => {
      const data = prune(normalize(current), now);
      data.accessTokens[accessHash] = {
        clientId: params.clientId,
        repoId: params.repoId,
        readOnly: params.readOnly,
        resource: params.resource,
        expiresAt: now + accessTtl,
        refreshTokenId: refreshHash,
      };
      data.refreshTokens[refreshHash] = {
        clientId: params.clientId,
        repoId: params.repoId,
        readOnly: params.readOnly,
        resource: params.resource,
        expiresAt: now + refreshTtl,
      };
      return data;
    });

    return {
      accessToken,
      refreshToken,
      expiresInSeconds: Math.floor(accessTtl / 1000),
      scope: params.scope ?? "mcp",
      resource: params.resource,
    };
  }

  async getRefreshToken(refreshToken: string): Promise<StoredRefreshToken | null> {
    const data = await this.getData();
    const rec = data.refreshTokens[hashToken(refreshToken)];
    if (!rec) return null;
    if (rec.expiresAt <= Date.now()) return null;
    return rec;
  }

  /**
   * Non-rotating refresh flow (for Google Gemini Persistent Linking):
   * issues a fresh access_token linked to the same refresh token and returns
   * the exact same refresh_token while extending its sliding expiry.
   */
  async refreshAccessToken(
    refreshToken: string,
    params: {
      clientId: string | null;
      repoId: string | null;
      readOnly: boolean;
      resource: string | null;
      scope?: string;
    },
  ): Promise<TokenIssueResult | null> {
    const refreshHash = hashToken(refreshToken);
    let issued: TokenIssueResult | null = null;
    await this.store.update((current) => {
      const now = Date.now();
      const data = prune(normalize(current), now);
      const rec = data.refreshTokens[refreshHash];
      if (!rec || rec.expiresAt <= now) {
        delete data.refreshTokens[refreshHash];
        return data;
      }

      // Keep the same refresh token active (sliding expiry) for persistent linking.
      data.refreshTokens[refreshHash] = {
        ...rec,
        expiresAt: now + REFRESH_TTL_MS,
      };

      const accessToken = `at_${randomBytes(28).toString("hex")}`;
      const accessHash = hashToken(accessToken);
      data.accessTokens[accessHash] = {
        clientId: params.clientId,
        repoId: params.repoId,
        readOnly: params.readOnly,
        resource: params.resource,
        expiresAt: now + ACCESS_TTL_MS,
        refreshTokenId: refreshHash,
      };

      issued = {
        accessToken,
        refreshToken,
        expiresInSeconds: Math.floor(ACCESS_TTL_MS / 1000),
        scope: params.scope ?? "mcp",
        resource: params.resource,
      };
      return data;
    });
    return issued;
  }

  async revokeRefreshToken(refreshToken: string): Promise<number> {
    const refreshHash = hashToken(refreshToken);
    let removed = 0;
    await this.store.update((current) => {
      const data = prune(normalize(current));
      if (refreshHash in data.refreshTokens) {
        delete data.refreshTokens[refreshHash];
        removed++;
      }
      for (const [k, v] of Object.entries(data.accessTokens)) {
        if (v.refreshTokenId === refreshHash) {
          delete data.accessTokens[k];
          removed++;
        }
      }
      return data;
    });
    return removed;
  }

  async validateAccessToken(
    token: string | undefined,
    expected: { repoId: string | null; readOnlyRoute: boolean },
  ): Promise<TokenValidationResult | TokenValidationFailure> {
    if (!token) return { ok: false, reason: "missing" };
    const data = await this.getData();
    const rec = data.accessTokens[hashToken(token)];
    if (!rec) return { ok: false, reason: "invalid" };
    if (rec.expiresAt <= Date.now()) return { ok: false, reason: "expired" };

    // Binding rules:
    // - On universal route (expected.repoId === null), reject repo-pinned tokens.
    // - On repo-pinned route, allow matching repoId OR universal tokens (rec.repoId === null).
    if (expected.repoId === null) {
      if (rec.repoId !== null) {
        return { ok: false, reason: "repo_mismatch" };
      }
    } else if (rec.repoId !== null && rec.repoId !== expected.repoId) {
      return { ok: false, reason: "repo_mismatch" };
    }
    // A read-only token must not be usable on the write route.
    if (rec.readOnly && !expected.readOnlyRoute) {
      return { ok: false, reason: "write_forbidden" };
    }

    return { ok: true, token, record: rec };
  }

  async revokeByRepo(repoId: string): Promise<number> {
    let removed = 0;
    await this.store.update((current) => {
      const data = prune(normalize(current));
      for (const [k, v] of Object.entries(data.accessTokens)) {
        if (v.repoId === repoId) {
          delete data.accessTokens[k];
          removed++;
        }
      }
      for (const [k, v] of Object.entries(data.refreshTokens)) {
        if (v.repoId === repoId) {
          delete data.refreshTokens[k];
          removed++;
        }
      }
      return data;
    });
    return removed;
  }

  async listSummaries(): Promise<TokenSummary[]> {
    const data = await this.getData();
    const out: TokenSummary[] = [];
    for (const [k, v] of Object.entries(data.accessTokens)) {
      out.push({
        id: summaryIdFromHash(k),
        kind: "access",
        clientId: v.clientId,
        repoId: v.repoId,
        readOnly: v.readOnly,
        resource: v.resource,
        expiresAt: v.expiresAt,
      });
    }
    for (const [k, v] of Object.entries(data.refreshTokens)) {
      out.push({
        id: summaryIdFromHash(k),
        kind: "refresh",
        clientId: v.clientId,
        repoId: v.repoId,
        readOnly: v.readOnly,
        resource: v.resource,
        expiresAt: v.expiresAt,
      });
    }
    out.sort((a, b) => a.expiresAt - b.expiresAt);
    return out;
  }

  async revokeByClient(clientId: string): Promise<number> {
    let removed = 0;
    await this.store.update((current) => {
      const data = prune(normalize(current));
      for (const [k, v] of Object.entries(data.accessTokens)) {
        if (v.clientId === clientId) {
          delete data.accessTokens[k];
          removed++;
        }
      }
      for (const [k, v] of Object.entries(data.refreshTokens)) {
        if (v.clientId === clientId) {
          delete data.refreshTokens[k];
          removed++;
        }
      }
      return data;
    });
    return removed;
  }

  async revokeById(summaryId: string): Promise<number> {
    let removed = 0;
    await this.store.update((current) => {
      const data = prune(normalize(current));
      const revokedRefreshHashes = new Set<string>();
      for (const k of Object.keys(data.refreshTokens)) {
        if (summaryIdFromHash(k) === summaryId) {
          delete data.refreshTokens[k];
          revokedRefreshHashes.add(k);
          removed++;
        }
      }
      for (const [k, v] of Object.entries(data.accessTokens)) {
        if (summaryIdFromHash(k) === summaryId || revokedRefreshHashes.has(v.refreshTokenId)) {
          delete data.accessTokens[k];
          removed++;
        }
      }
      return data;
    });
    return removed;
  }

  async revokeAllMcpTokens(): Promise<number> {
    let removed = 0;
    await this.store.update((current) => {
      const data = prune(normalize(current));
      removed = Object.keys(data.accessTokens).length + Object.keys(data.refreshTokens).length;
      data.accessTokens = {};
      data.refreshTokens = {};
      return data;
    });
    return removed;
  }

  async rotateAdminToken(): Promise<string> {
    const nextToken = `gmcp_admin_${randomBytes(24).toString("hex")}`;
    await this.store.update((current) => {
      const data = prune(normalize(current));
      data.adminToken = nextToken;
      return data;
    });
    return nextToken;
  }
}
