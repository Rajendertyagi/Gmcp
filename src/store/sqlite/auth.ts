import { createHash, randomBytes } from "node:crypto";
import type {
  AuthCodeRecord,
  OAuthClient,
  OAuthClientSummary,
  OAuthStoreData,
  TokenEndpointAuthMethod,
} from "../../auth/oauth.ts";
import { secretEquals } from "../../auth/oauth.ts";
import type {
  StoredAccessToken,
  StoredRefreshToken,
  TokenIssueResult,
  TokenStoreData,
  TokenSummary,
  TokenValidationFailure,
  TokenValidationResult,
} from "../../auth/tokens.ts";
import type { GmcpDatabase } from "../database.ts";
import { SqliteSecretsStore } from "./settings.ts";

const ACCESS_TTL_MS = 24 * 60 * 60 * 1000;
const REFRESH_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const AUTH_CODE_TTL_MS = 10 * 60 * 1000;

function hashToken(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

function summaryIdFromHash(hashHex: string): string {
  return hashHex.slice(0, 12);
}

/**
 * Shared synchronous helper for atomic cross-table token revocation by repo.
 * Must only be invoked inside an active IMMEDIATE transaction on the shared DB.
 */
export function revokeTokensByRepoInTx(db: GmcpDatabase, repoId: string): number {
  if (!db.raw.inTransaction) {
    throw new Error("revokeTokensByRepoInTx requires an active IMMEDIATE transaction.");
  }
  using delAccess = db.raw.prepare("DELETE FROM oauth_access_tokens WHERE repo_id = ?");
  using delRefresh = db.raw.prepare("DELETE FROM oauth_refresh_tokens WHERE repo_id = ?");
  const accessRes = delAccess.run(repoId);
  const refreshRes = delRefresh.run(repoId);
  return accessRes.changes + refreshRes.changes;
}

/**
 * Shared synchronous helper for atomic cross-table token revocation by client.
 * Must only be invoked inside an active IMMEDIATE transaction on the shared DB.
 */
export function revokeTokensByClientInTx(db: GmcpDatabase, clientId: string): number {
  if (!db.raw.inTransaction) {
    throw new Error("revokeTokensByClientInTx requires an active IMMEDIATE transaction.");
  }
  using delAccess = db.raw.prepare("DELETE FROM oauth_access_tokens WHERE client_id = ?");
  using delRefresh = db.raw.prepare("DELETE FROM oauth_refresh_tokens WHERE client_id = ?");
  const accessRes = delAccess.run(clientId);
  const refreshRes = delRefresh.run(clientId);
  return accessRes.changes + refreshRes.changes;
}

function pruneExpiredTokensInTx(db: GmcpDatabase, nowMs: number): void {
  using pruneAccess = db.raw.prepare("DELETE FROM oauth_access_tokens WHERE expires_ms <= ?");
  using pruneRefresh = db.raw.prepare("DELETE FROM oauth_refresh_tokens WHERE expires_ms <= ?");
  pruneAccess.run(nowMs);
  pruneRefresh.run(nowMs);
}

export class SqliteTokenStore {
  private readonly db: GmcpDatabase;
  private readonly secrets: SqliteSecretsStore;

  constructor(db: GmcpDatabase) {
    this.db = db;
    this.secrets = new SqliteSecretsStore(db);
  }

  async load(): Promise<TokenStoreData> {
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        const now = Date.now();
        pruneExpiredTokensInTx(this.db, now);
        let adminToken = this.secrets.getSecret("admin_token");
        if (!adminToken) {
          adminToken = `gmcp_admin_${randomBytes(24).toString("hex")}`;
          this.secrets.setSecretInTx("admin_token", adminToken, now);
        }
        return this.readDataSync(adminToken, now);
      }),
    );
  }

  private readDataSync(adminToken: string, nowMs: number): TokenStoreData {
    const accessTokens: Record<string, StoredAccessToken> = {};
    const refreshTokens: Record<string, StoredRefreshToken> = {};

    using accessStmt = this.db.raw.prepare<{ token_hash: string; record_json: string }, [number]>(
      "SELECT token_hash, record_json FROM oauth_access_tokens WHERE expires_ms > ?",
    );
    for (const row of accessStmt.all(nowMs)) {
      accessTokens[row.token_hash] = JSON.parse(row.record_json) as StoredAccessToken;
    }

    using refreshStmt = this.db.raw.prepare<{ token_hash: string; record_json: string }, [number]>(
      "SELECT token_hash, record_json FROM oauth_refresh_tokens WHERE expires_ms > ?",
    );
    for (const row of refreshStmt.all(nowMs)) {
      refreshTokens[row.token_hash] = JSON.parse(row.record_json) as StoredRefreshToken;
    }

    return {
      schemaVersion: 1,
      adminToken,
      accessTokens,
      refreshTokens,
    };
  }

  async getData(): Promise<TokenStoreData> {
    const adminToken = await this.secrets.loadOrCreateAdminToken();
    return this.readDataSync(adminToken, Date.now());
  }

  async getAdminToken(): Promise<string> {
    return this.secrets.loadOrCreateAdminToken();
  }

  async validateAdminToken(token: string | undefined): Promise<boolean> {
    return this.secrets.validateAdminToken(token);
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
    const accessExpires = now + accessTtl;
    const refreshExpires = now + refreshTtl;

    const accessRecord: StoredAccessToken = {
      clientId: params.clientId,
      repoId: params.repoId,
      readOnly: params.readOnly,
      resource: params.resource,
      expiresAt: accessExpires,
      refreshTokenId: refreshHash,
    };
    const refreshRecord: StoredRefreshToken = {
      clientId: params.clientId,
      repoId: params.repoId,
      readOnly: params.readOnly,
      resource: params.resource,
      expiresAt: refreshExpires,
    };

    await this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        pruneExpiredTokensInTx(this.db, now);
        using insertRefresh = this.db.raw.prepare(
          "INSERT INTO oauth_refresh_tokens (token_hash, client_id, repo_id, read_only, expires_ms, record_json) VALUES (?, ?, ?, ?, ?, ?)",
        );
        insertRefresh.run(
          refreshHash,
          params.clientId,
          params.repoId,
          params.readOnly ? 1 : 0,
          Math.max(0, Math.trunc(refreshExpires)),
          JSON.stringify(refreshRecord),
        );

        using insertAccess = this.db.raw.prepare(
          "INSERT INTO oauth_access_tokens (token_hash, refresh_token_id, client_id, repo_id, read_only, expires_ms, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
        );
        insertAccess.run(
          accessHash,
          refreshHash,
          params.clientId,
          params.repoId,
          params.readOnly ? 1 : 0,
          Math.max(0, Math.trunc(accessExpires)),
          JSON.stringify(accessRecord),
        );
      }),
    );

    return {
      accessToken,
      refreshToken,
      expiresInSeconds: Math.floor(accessTtl / 1000),
      scope: params.scope ?? "mcp",
      resource: params.resource,
    };
  }

  async getRefreshToken(refreshToken: string): Promise<StoredRefreshToken | null> {
    const refreshHash = hashToken(refreshToken);
    using stmt = this.db.raw.prepare<{ expires_ms: number; record_json: string }, [string]>(
      "SELECT expires_ms, record_json FROM oauth_refresh_tokens WHERE token_hash = ?",
    );
    const row = stmt.get(refreshHash);
    if (!row) return null;
    if (row.expires_ms <= Date.now()) return null;
    return JSON.parse(row.record_json) as StoredRefreshToken;
  }

  /**
   * Non-rotating refresh flow (for Google Gemini Persistent Linking):
   * keeps the exact same refresh_token active with sliding 90-day expiry and issues
   * a fresh access_token linked via refresh_token_id inside one IMMEDIATE transaction.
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
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        const now = Date.now();
        pruneExpiredTokensInTx(this.db, now);

        using findStmt = this.db.raw.prepare<{ expires_ms: number; record_json: string }, [string]>(
          "SELECT expires_ms, record_json FROM oauth_refresh_tokens WHERE token_hash = ?",
        );
        const row = findStmt.get(refreshHash);
        if (!row || row.expires_ms <= now) {
          if (row) {
            using delExpired = this.db.raw.prepare("DELETE FROM oauth_refresh_tokens WHERE token_hash = ?");
            delExpired.run(refreshHash);
          }
          return null;
        }

        const existing = JSON.parse(row.record_json) as StoredRefreshToken;
        const nextRefreshExpires = now + REFRESH_TTL_MS;
        const updatedRefresh: StoredRefreshToken = {
          ...existing,
          expiresAt: nextRefreshExpires,
        };

        using updateRefresh = this.db.raw.prepare(
          "UPDATE oauth_refresh_tokens SET expires_ms = ?, record_json = ? WHERE token_hash = ?",
        );
        updateRefresh.run(Math.trunc(nextRefreshExpires), JSON.stringify(updatedRefresh), refreshHash);

        const accessToken = `at_${randomBytes(28).toString("hex")}`;
        const accessHash = hashToken(accessToken);
        const accessExpires = now + ACCESS_TTL_MS;
        const accessRecord: StoredAccessToken = {
          clientId: params.clientId,
          repoId: params.repoId,
          readOnly: params.readOnly,
          resource: params.resource,
          expiresAt: accessExpires,
          refreshTokenId: refreshHash,
        };

        using insertAccess = this.db.raw.prepare(
          "INSERT INTO oauth_access_tokens (token_hash, refresh_token_id, client_id, repo_id, read_only, expires_ms, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
        );
        insertAccess.run(
          accessHash,
          refreshHash,
          params.clientId,
          params.repoId,
          params.readOnly ? 1 : 0,
          Math.trunc(accessExpires),
          JSON.stringify(accessRecord),
        );

        return {
          accessToken,
          refreshToken,
          expiresInSeconds: Math.floor(ACCESS_TTL_MS / 1000),
          scope: params.scope ?? "mcp",
          resource: params.resource,
        };
      }),
    );
  }

  async revokeRefreshToken(refreshToken: string): Promise<number> {
    const refreshHash = hashToken(refreshToken);
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        pruneExpiredTokensInTx(this.db, Date.now());
        using delRefresh = this.db.raw.prepare("DELETE FROM oauth_refresh_tokens WHERE token_hash = ?");
        using delAccess = this.db.raw.prepare("DELETE FROM oauth_access_tokens WHERE refresh_token_id = ?");
        const r = delRefresh.run(refreshHash).changes;
        const a = delAccess.run(refreshHash).changes;
        return r + a;
      }),
    );
  }

  async validateAccessToken(
    token: string | undefined,
    expected: { repoId: string | null; readOnlyRoute: boolean },
  ): Promise<TokenValidationResult | TokenValidationFailure> {
    if (!token) return { ok: false, reason: "missing" };
    const tokenHash = hashToken(token);
    const row = this.db.raw
      .query<{ expires_ms: number; record_json: string }, [string]>(
        "SELECT expires_ms, record_json FROM oauth_access_tokens WHERE token_hash = ?",
      )
      .get(tokenHash);
    if (!row) return { ok: false, reason: "invalid" };
    if (row.expires_ms <= Date.now()) return { ok: false, reason: "expired" };

    const rec = JSON.parse(row.record_json) as StoredAccessToken;

    // Binding rules (exact parity with TokenStore):
    // - On universal route (expected.repoId === null), reject repo-pinned tokens.
    // - On repo-pinned route, allow matching repoId OR universal tokens (rec.repoId === null).
    if (expected.repoId === null) {
      if (rec.repoId !== null) {
        return { ok: false, reason: "repo_mismatch" };
      }
    } else if (rec.repoId !== null && rec.repoId !== expected.repoId) {
      return { ok: false, reason: "repo_mismatch" };
    }
    if (rec.readOnly && !expected.readOnlyRoute) {
      return { ok: false, reason: "write_forbidden" };
    }

    return { ok: true, token, record: rec };
  }

  async revokeByRepo(repoId: string): Promise<number> {
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        pruneExpiredTokensInTx(this.db, Date.now());
        return revokeTokensByRepoInTx(this.db, repoId);
      }),
    );
  }

  async listSummaries(): Promise<TokenSummary[]> {
    const now = Date.now();
    const out: TokenSummary[] = [];

    using accessStmt = this.db.raw.prepare<{ token_hash: string; record_json: string }, [number]>(
      "SELECT token_hash, record_json FROM oauth_access_tokens WHERE expires_ms > ?",
    );
    for (const row of accessStmt.all(now)) {
      const v = JSON.parse(row.record_json) as StoredAccessToken;
      out.push({
        id: summaryIdFromHash(row.token_hash),
        kind: "access",
        clientId: v.clientId,
        repoId: v.repoId,
        readOnly: v.readOnly,
        resource: v.resource,
        expiresAt: v.expiresAt,
      });
    }

    using refreshStmt = this.db.raw.prepare<{ token_hash: string; record_json: string }, [number]>(
      "SELECT token_hash, record_json FROM oauth_refresh_tokens WHERE expires_ms > ?",
    );
    for (const row of refreshStmt.all(now)) {
      const v = JSON.parse(row.record_json) as StoredRefreshToken;
      out.push({
        id: summaryIdFromHash(row.token_hash),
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
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        pruneExpiredTokensInTx(this.db, Date.now());
        return revokeTokensByClientInTx(this.db, clientId);
      }),
    );
  }

  async revokeById(summaryId: string): Promise<number> {
    const prefix = summaryId.trim();
    if (!prefix) return 0;
    const upperBound = `${prefix}\uffff`;
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        pruneExpiredTokensInTx(this.db, Date.now());
        let removed = 0;
        const revokedRefreshHashes: string[] = [];

        const refreshMatches = this.db.raw
          .query<{ token_hash: string }, [string, string]>(
            "SELECT token_hash FROM oauth_refresh_tokens WHERE token_hash >= ? AND token_hash < ?",
          )
          .all(prefix, upperBound);
        for (const row of refreshMatches) {
          if (summaryIdFromHash(row.token_hash) === prefix) {
            revokedRefreshHashes.push(row.token_hash);
          }
        }

        if (revokedRefreshHashes.length > 0) {
          const delRefresh = this.db.raw.query("DELETE FROM oauth_refresh_tokens WHERE token_hash = ?");
          const delLinkedAccess = this.db.raw.query(
            "DELETE FROM oauth_access_tokens WHERE refresh_token_id = ?",
          );
          for (const h of revokedRefreshHashes) {
            removed += delRefresh.run(h).changes;
            removed += delLinkedAccess.run(h).changes;
          }
        }

        const accessMatches = this.db.raw
          .query<{ token_hash: string }, [string, string]>(
            "SELECT token_hash FROM oauth_access_tokens WHERE token_hash >= ? AND token_hash < ?",
          )
          .all(prefix, upperBound);
        const directAccessHashes: string[] = [];
        for (const row of accessMatches) {
          if (summaryIdFromHash(row.token_hash) === prefix) {
            directAccessHashes.push(row.token_hash);
          }
        }
        if (directAccessHashes.length > 0) {
          const delAccess = this.db.raw.query("DELETE FROM oauth_access_tokens WHERE token_hash = ?");
          for (const h of directAccessHashes) {
            removed += delAccess.run(h).changes;
          }
        }

        return removed;
      }),
    );
  }

  async revokeAllMcpTokens(): Promise<number> {
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        pruneExpiredTokensInTx(this.db, Date.now());
        using delAccess = this.db.raw.prepare("DELETE FROM oauth_access_tokens");
        using delRefresh = this.db.raw.prepare("DELETE FROM oauth_refresh_tokens");
        return delAccess.run().changes + delRefresh.run().changes;
      }),
    );
  }

  async rotateAdminToken(): Promise<string> {
    return this.secrets.rotateAdminToken();
  }
}

export class SqliteOAuthStore {
  private readonly db: GmcpDatabase;
  private readonly secrets: SqliteSecretsStore;
  // PKCE auth codes and 2-minute pairing codes remain ephemeral in memory only.
  private readonly codes = new Map<string, AuthCodeRecord>();
  private readonly pairingCodes = new Map<string, number>();

  constructor(db: GmcpDatabase) {
    this.db = db;
    this.secrets = new SqliteSecretsStore(db);
  }

  async load(): Promise<OAuthStoreData> {
    return this.getData();
  }

  async getData(): Promise<OAuthStoreData> {
    using stmt = this.db.raw.prepare<{ client_id: string; record_json: string }, []>(
      "SELECT client_id, record_json FROM oauth_clients",
    );
    const clients: Record<string, OAuthClient> = {};
    for (const row of stmt.all()) {
      clients[row.client_id] = JSON.parse(row.record_json) as OAuthClient;
    }
    return { schemaVersion: 1, clients };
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
    const record: OAuthClient = {
      secret: clientSecret,
      redirectUris: [...redirectUris],
      createdAt,
      tokenEndpointAuthMethod: authMethod,
      ...(clientName ? { clientName } : {}),
    };

    await this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        using stmt = this.db.raw.prepare(
          "INSERT INTO oauth_clients (client_id, created_ms, authorized_ms, record_json) VALUES (?, ?, ?, ?)",
        );
        stmt.run(clientId, Math.trunc(createdAt), null, JSON.stringify(record));
      }),
    );

    return {
      clientId,
      ...(isPublic ? {} : { clientSecret }),
      redirectUris: [...redirectUris],
      ...(clientName ? { clientName } : {}),
      tokenEndpointAuthMethod: authMethod,
    };
  }

  async getClient(clientId: string): Promise<OAuthClient | null> {
    using stmt = this.db.raw.prepare<{ record_json: string }, [string]>(
      "SELECT record_json FROM oauth_clients WHERE client_id = ?",
    );
    const row = stmt.get(clientId);
    if (!row) return null;
    return JSON.parse(row.record_json) as OAuthClient;
  }

  async isRedirectAllowedForClient(clientId: string, redirectUri: string): Promise<boolean> {
    const client = await this.getClient(clientId);
    if (!client) return false;
    return client.redirectUris.includes(redirectUri);
  }

  async markClientAuthorized(clientId: string): Promise<void> {
    await this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        using selectStmt = this.db.raw.prepare<{ record_json: string }, [string]>(
          "SELECT record_json FROM oauth_clients WHERE client_id = ?",
        );
        const row = selectStmt.get(clientId);
        if (!row) return;
        const client = JSON.parse(row.record_json) as OAuthClient;
        const now = Date.now();
        client.authorizedAt = now;
        using updateStmt = this.db.raw.prepare(
          "UPDATE oauth_clients SET authorized_ms = ?, record_json = ? WHERE client_id = ?",
        );
        updateStmt.run(Math.trunc(now), JSON.stringify(client), clientId);
      }),
    );
  }

  async verifyClientSecret(clientId: string, secret: string | undefined): Promise<boolean> {
    const client = await this.getClient(clientId);
    if (!client) return false;
    return secretEquals(secret, client.secret);
  }

  async listClients(): Promise<OAuthClientSummary[]> {
    using stmt = this.db.raw.prepare<{ client_id: string; record_json: string }, []>(
      "SELECT client_id, record_json FROM oauth_clients ORDER BY created_ms DESC, client_id ASC",
    );
    return stmt.all().map((row) => {
      const c = JSON.parse(row.record_json) as OAuthClient;
      return {
        clientId: row.client_id,
        redirectUris: [...c.redirectUris],
        createdAt: c.createdAt,
        ...(c.authorizedAt !== undefined ? { authorizedAt: c.authorizedAt } : {}),
        ...(c.clientName ? { clientName: c.clientName } : {}),
        ...(c.tokenEndpointAuthMethod ? { tokenEndpointAuthMethod: c.tokenEndpointAuthMethod } : {}),
      };
    });
  }

  /**
   * Atomically deletes the OAuth client AND revokes all associated access and refresh
   * tokens in one IMMEDIATE transaction. Clears matching in-memory auth codes ONLY
   * after the transaction commits.
   */
  async removeClient(clientId: string): Promise<boolean> {
    const removed = await this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        using delClient = this.db.raw.prepare("DELETE FROM oauth_clients WHERE client_id = ?");
        const changes = delClient.run(clientId).changes;
        // Always revoke any tokens tied to clientId in the same transaction.
        revokeTokensByClientInTx(this.db, clientId);
        return changes > 0;
      }),
    );

    // Clear in-memory PKCE codes ONLY after commit.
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

  async loadOrCreateAuthPin(): Promise<string> {
    return this.secrets.loadOrCreateAuthPin();
  }

  async rotateAuthPin(): Promise<string> {
    return this.secrets.rotateAuthPin();
  }
}
