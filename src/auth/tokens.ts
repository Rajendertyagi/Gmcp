import { createHash, randomBytes } from "node:crypto";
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

function tokenSummaryId(raw: string): string {
  return createHash("sha256").update(raw).digest("hex").slice(0, 12);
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
  return {
    schemaVersion: 1,
    adminToken:
      typeof d.adminToken === "string" && d.adminToken.trim().length > 0 ? d.adminToken : def.adminToken,
    accessTokens:
      d.accessTokens && typeof d.accessTokens === "object" && !Array.isArray(d.accessTokens)
        ? (d.accessTokens as Record<string, StoredAccessToken>)
        : {},
    refreshTokens:
      d.refreshTokens && typeof d.refreshTokens === "object" && !Array.isArray(d.refreshTokens)
        ? (d.refreshTokens as Record<string, StoredRefreshToken>)
        : {},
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
    return token === data.adminToken;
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
    const now = Date.now();
    const accessTtl = params.accessTtlMs ?? ACCESS_TTL_MS;
    const refreshTtl = params.refreshTtlMs ?? REFRESH_TTL_MS;

    await this.store.update((current) => {
      const data = prune(normalize(current), now);
      data.accessTokens[accessToken] = {
        clientId: params.clientId,
        repoId: params.repoId,
        readOnly: params.readOnly,
        resource: params.resource,
        expiresAt: now + accessTtl,
        refreshTokenId: refreshToken,
      };
      data.refreshTokens[refreshToken] = {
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
    const rec = data.refreshTokens[refreshToken];
    if (!rec) return null;
    if (rec.expiresAt <= Date.now()) return null;
    return rec;
  }

  async rotateRefreshToken(refreshToken: string, params: {
    clientId: string | null;
    repoId: string | null;
    readOnly: boolean;
    resource: string | null;
    scope?: string;
  }): Promise<TokenIssueResult | null> {
    let issued: TokenIssueResult | null = null;
    await this.store.update((current) => {
      const data = prune(normalize(current));
      const rec = data.refreshTokens[refreshToken];
      if (!rec || rec.expiresAt <= Date.now()) {
        delete data.refreshTokens[refreshToken];
        return data;
      }
      // Remove old refresh token (rotation) and any access tokens linked to it.
      delete data.refreshTokens[refreshToken];
      for (const [k, v] of Object.entries(data.accessTokens)) {
        if (v.refreshTokenId === refreshToken) delete data.accessTokens[k];
      }

      const accessToken = `at_${randomBytes(28).toString("hex")}`;
      const nextRefresh = `rt_${randomBytes(28).toString("hex")}`;
      const now = Date.now();
      data.accessTokens[accessToken] = {
        clientId: params.clientId,
        repoId: params.repoId,
        readOnly: params.readOnly,
        resource: params.resource,
        expiresAt: now + ACCESS_TTL_MS,
        refreshTokenId: nextRefresh,
      };
      data.refreshTokens[nextRefresh] = {
        clientId: params.clientId,
        repoId: params.repoId,
        readOnly: params.readOnly,
        resource: params.resource,
        expiresAt: now + REFRESH_TTL_MS,
      };
      issued = {
        accessToken,
        refreshToken: nextRefresh,
        expiresInSeconds: Math.floor(ACCESS_TTL_MS / 1000),
        scope: params.scope ?? "mcp",
        resource: params.resource,
      };
      return data;
    });
    return issued;
  }

  async validateAccessToken(
    token: string | undefined,
    expected: { repoId: string; readOnlyRoute: boolean },
  ): Promise<TokenValidationResult | TokenValidationFailure> {
    if (!token) return { ok: false, reason: "missing" };
    const data = await this.getData();
    const rec = data.accessTokens[token];
    if (!rec) return { ok: false, reason: "invalid" };
    if (rec.expiresAt <= Date.now()) return { ok: false, reason: "expired" };

    // Binding rules.
    if (rec.repoId && rec.repoId !== expected.repoId) {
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
        id: tokenSummaryId(k),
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
        id: tokenSummaryId(k),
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
      for (const k of Object.keys(data.accessTokens)) {
        if (tokenSummaryId(k) === summaryId) {
          delete data.accessTokens[k];
          removed++;
        }
      }
      for (const k of Object.keys(data.refreshTokens)) {
        if (tokenSummaryId(k) === summaryId) {
          delete data.refreshTokens[k];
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
