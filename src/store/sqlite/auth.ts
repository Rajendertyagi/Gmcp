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
import type { AppLimits } from "../../types.ts";
import type { GmcpDatabase } from "../database.ts";
import { SqliteSecretsStore } from "./settings.ts";

const DEFAULT_ACCESS_TTL_HOURS = 24;
const DEFAULT_REFRESH_TTL_DAYS = 90;
const DEFAULT_AUTH_CODE_TTL_MIN = 10;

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

export type AuthGrantErrorCode = "CLIENT_NOT_FOUND" | "REPO_NOT_FOUND" | "REPO_DISABLED";

export class AuthGrantError extends Error {
  readonly code: AuthGrantErrorCode;

  constructor(code: AuthGrantErrorCode, message: string) {
    super(message);
    this.name = "AuthGrantError";
    this.code = code;
  }
}

interface RefreshTokenRow {
  token_hash: string;
  client_id: string | null;
  repo_id: string | null;
  read_only: number;
  expires_ms: number;
  record_json: string;
}

interface AccessTokenRow {
  token_hash: string;
  refresh_token_id: string;
  client_id: string | null;
  repo_id: string | null;
  read_only: number;
  expires_ms: number;
  record_json: string;
}

function assertRefreshTokenConsistency(row: RefreshTokenRow, rec: StoredRefreshToken): void {
  if (
    (rec.clientId ?? null) !== row.client_id ||
    (rec.repoId ?? null) !== row.repo_id ||
    (rec.readOnly ? 1 : 0) !== row.read_only ||
    Math.trunc(rec.expiresAt) !== row.expires_ms
  ) {
    throw new Error(
      `OAuth refresh token consistency mismatch for ${row.token_hash.slice(0, 12)}: indexed columns disagree with record_json.`,
    );
  }
}

function assertAccessTokenConsistency(row: AccessTokenRow, rec: StoredAccessToken): void {
  if (
    rec.refreshTokenId !== row.refresh_token_id ||
    (rec.clientId ?? null) !== row.client_id ||
    (rec.repoId ?? null) !== row.repo_id ||
    (rec.readOnly ? 1 : 0) !== row.read_only ||
    Math.trunc(rec.expiresAt) !== row.expires_ms
  ) {
    throw new Error(
      `OAuth access token consistency mismatch for ${row.token_hash.slice(0, 12)}: indexed columns disagree with record_json.`,
    );
  }
}

function isClientActiveInTx(db: GmcpDatabase, clientId: string): boolean {
  const row = db.raw
    .query<{ hit: number }, [string]>("SELECT 1 AS hit FROM oauth_clients WHERE client_id = ?")
    .get(clientId);
  return row !== null;
}

function checkRepoEnabledInTx(db: GmcpDatabase, repoId: string): "ok" | "not_found" | "disabled" {
  const row = db.raw
    .query<{ id: string; record_json: string }, [string]>(
      "SELECT id, record_json FROM repositories WHERE id = ?",
    )
    .get(repoId);
  if (!row) return "not_found";
  const parsed = JSON.parse(row.record_json) as { id?: unknown; enabled?: unknown };
  if (parsed.id !== row.id) {
    throw new Error(
      `Repository record consistency mismatch for "${row.id}": record_json.id="${String(parsed.id ?? "")}".`,
    );
  }
  return parsed.enabled === true ? "ok" : "disabled";
}

export const MANUAL_API_TOKEN_CLIENT_ID = "manual-api-token";

function assertGrantPrincipalsActiveInTx(
  db: GmcpDatabase,
  clientId: string | null,
  repoId: string | null,
): void {
  if (
    clientId !== null &&
    clientId !== MANUAL_API_TOKEN_CLIENT_ID &&
    !isClientActiveInTx(db, clientId)
  ) {
    throw new AuthGrantError("CLIENT_NOT_FOUND", `OAuth client "${clientId}" does not exist or was deleted.`);
  }
  if (repoId !== null) {
    const repoState = checkRepoEnabledInTx(db, repoId);
    if (repoState === "not_found") {
      throw new AuthGrantError("REPO_NOT_FOUND", `Repository "${repoId}" does not exist or was removed.`);
    }
    if (repoState === "disabled") {
      throw new AuthGrantError("REPO_DISABLED", `Repository "${repoId}" is disabled.`);
    }
  }
}

export type TokenTtlLimitsProvider = () => Pick<AppLimits, "oauthAccessTtlHours" | "oauthRefreshTtlDays">;

export class SqliteTokenStore {
  private readonly db: GmcpDatabase;
  private readonly secrets: SqliteSecretsStore;
  private readonly getLimits: TokenTtlLimitsProvider | undefined;

  constructor(db: GmcpDatabase, getLimits?: TokenTtlLimitsProvider) {
    this.db = db;
    this.secrets = new SqliteSecretsStore(db);
    this.getLimits = getLimits;
  }

  private getDefaultAccessTtlMs(): number {
    return Math.max(1, this.getLimits?.().oauthAccessTtlHours ?? DEFAULT_ACCESS_TTL_HOURS) * 60 * 60 * 1000;
  }

  private getDefaultRefreshTtlMs(): number {
    return Math.max(1, this.getLimits?.().oauthRefreshTtlDays ?? DEFAULT_REFRESH_TTL_DAYS) * 24 * 60 * 60 * 1000;
  }

  async load(): Promise<TokenStoreData> {
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        const now = Date.now();
        pruneExpiredTokensInTx(this.db, now);
        const adminToken = this.secrets.ensureAdminTokenInTx(now);
        return this.readDataSync(adminToken, now);
      }),
    );
  }

  private readDataSync(adminToken: string, nowMs: number): TokenStoreData {
    const accessTokens: Record<string, StoredAccessToken> = {};
    const refreshTokens: Record<string, StoredRefreshToken> = {};

    const accessRows = this.db.raw
      .query<AccessTokenRow, [number]>(
        "SELECT token_hash, refresh_token_id, client_id, repo_id, read_only, expires_ms, record_json FROM oauth_access_tokens WHERE expires_ms > ?",
      )
      .all(nowMs);
    for (const row of accessRows) {
      const rec = JSON.parse(row.record_json) as StoredAccessToken;
      assertAccessTokenConsistency(row, rec);
      accessTokens[row.token_hash] = rec;
    }

    const refreshRows = this.db.raw
      .query<RefreshTokenRow, [number]>(
        "SELECT token_hash, client_id, repo_id, read_only, expires_ms, record_json FROM oauth_refresh_tokens WHERE expires_ms > ?",
      )
      .all(nowMs);
    for (const row of refreshRows) {
      const rec = JSON.parse(row.record_json) as StoredRefreshToken;
      assertRefreshTokenConsistency(row, rec);
      refreshTokens[row.token_hash] = rec;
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
    const accessTtl = params.accessTtlMs ?? this.getDefaultAccessTtlMs();
    const refreshTtl = params.refreshTtlMs ?? this.getDefaultRefreshTtlMs();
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
        assertGrantPrincipalsActiveInTx(this.db, params.clientId, params.repoId);

        this.db.raw
          .query(
            "INSERT INTO oauth_refresh_tokens (token_hash, client_id, repo_id, read_only, expires_ms, record_json) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(
            refreshHash,
            params.clientId,
            params.repoId,
            params.readOnly ? 1 : 0,
            Math.max(0, Math.trunc(refreshExpires)),
            JSON.stringify(refreshRecord),
          );

        this.db.raw
          .query(
            "INSERT INTO oauth_access_tokens (token_hash, refresh_token_id, client_id, repo_id, read_only, expires_ms, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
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
    const row = this.db.raw
      .query<RefreshTokenRow, [string]>(
        "SELECT token_hash, client_id, repo_id, read_only, expires_ms, record_json FROM oauth_refresh_tokens WHERE token_hash = ?",
      )
      .get(refreshHash);
    if (!row) return null;
    if (row.expires_ms <= Date.now()) return null;
    const rec = JSON.parse(row.record_json) as StoredRefreshToken;
    assertRefreshTokenConsistency(row, rec);
    return rec;
  }

  /**
   * Non-rotating refresh flow (for Google Gemini Persistent Linking):
   * keeps the exact same refresh_token active with sliding 90-day expiry and issues
   * a fresh access_token linked via refresh_token_id inside one IMMEDIATE transaction.
   * Enforces the authoritative grant binding stored on the refresh token and verifies
   * the client and repository are still active inside the same transaction.
   */
  async refreshAccessToken(
    refreshToken: string,
    params?: {
      clientId?: string | null;
      repoId?: string | null;
      readOnly?: boolean;
      resource?: string | null;
      scope?: string;
    },
  ): Promise<TokenIssueResult | null> {
    const refreshHash = hashToken(refreshToken);
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        const now = Date.now();
        pruneExpiredTokensInTx(this.db, now);

        const row = this.db.raw
          .query<RefreshTokenRow, [string]>(
            "SELECT token_hash, client_id, repo_id, read_only, expires_ms, record_json FROM oauth_refresh_tokens WHERE token_hash = ?",
          )
          .get(refreshHash);
        if (!row || row.expires_ms <= now) {
          if (row) {
            this.db.raw.query("DELETE FROM oauth_refresh_tokens WHERE token_hash = ?").run(refreshHash);
            this.db.raw.query("DELETE FROM oauth_access_tokens WHERE refresh_token_id = ?").run(refreshHash);
          }
          return null;
        }

        const existing = JSON.parse(row.record_json) as StoredRefreshToken;
        assertRefreshTokenConsistency(row, existing);

        // Enforce authoritative grant binding: caller params must never alter clientId, repoId, readOnly, or resource.
        if (params) {
          if (params.clientId !== undefined && params.clientId !== existing.clientId) return null;
          if (params.repoId !== undefined && params.repoId !== existing.repoId) return null;
          if (params.readOnly !== undefined && params.readOnly !== existing.readOnly) return null;
          if (params.resource !== undefined && params.resource !== existing.resource) return null;
        }

        // Verify client still exists and repo is still registered & enabled in the SAME transaction.
        const clientOk = existing.clientId === null || isClientActiveInTx(this.db, existing.clientId);
        const repoOk = existing.repoId === null || checkRepoEnabledInTx(this.db, existing.repoId) === "ok";
        if (!clientOk || !repoOk) {
          this.db.raw.query("DELETE FROM oauth_refresh_tokens WHERE token_hash = ?").run(refreshHash);
          this.db.raw.query("DELETE FROM oauth_access_tokens WHERE refresh_token_id = ?").run(refreshHash);
          return null;
        }

        const refreshTtlMs = this.getDefaultRefreshTtlMs();
        const accessTtlMs = this.getDefaultAccessTtlMs();
        const nextRefreshExpires = now + refreshTtlMs;
        const updatedRefresh: StoredRefreshToken = {
          ...existing,
          expiresAt: nextRefreshExpires,
        };

        this.db.raw
          .query("UPDATE oauth_refresh_tokens SET expires_ms = ?, record_json = ? WHERE token_hash = ?")
          .run(Math.trunc(nextRefreshExpires), JSON.stringify(updatedRefresh), refreshHash);

        const accessToken = `at_${randomBytes(28).toString("hex")}`;
        const accessHash = hashToken(accessToken);
        const accessExpires = now + accessTtlMs;
        const accessRecord: StoredAccessToken = {
          clientId: existing.clientId,
          repoId: existing.repoId,
          readOnly: existing.readOnly,
          resource: existing.resource,
          expiresAt: accessExpires,
          refreshTokenId: refreshHash,
        };

        this.db.raw
          .query(
            "INSERT INTO oauth_access_tokens (token_hash, refresh_token_id, client_id, repo_id, read_only, expires_ms, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            accessHash,
            refreshHash,
            existing.clientId,
            existing.repoId,
            existing.readOnly ? 1 : 0,
            Math.trunc(accessExpires),
            JSON.stringify(accessRecord),
          );

        return {
          accessToken,
          refreshToken,
          expiresInSeconds: Math.floor(accessTtlMs / 1000),
          scope: params?.scope ?? "mcp",
          resource: existing.resource,
        };
      }),
    );
  }

  async revokeRefreshToken(refreshToken: string): Promise<number> {
    const refreshHash = hashToken(refreshToken);
    return this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        pruneExpiredTokensInTx(this.db, Date.now());
        const r = this.db.raw
          .query("DELETE FROM oauth_refresh_tokens WHERE token_hash = ?")
          .run(refreshHash).changes;
        const a = this.db.raw
          .query("DELETE FROM oauth_access_tokens WHERE refresh_token_id = ?")
          .run(refreshHash).changes;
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
      .query<AccessTokenRow, [string]>(
        "SELECT token_hash, refresh_token_id, client_id, repo_id, read_only, expires_ms, record_json FROM oauth_access_tokens WHERE token_hash = ?",
      )
      .get(tokenHash);
    if (!row) return { ok: false, reason: "invalid" };
    if (row.expires_ms <= Date.now()) return { ok: false, reason: "expired" };

    const rec = JSON.parse(row.record_json) as StoredAccessToken;
    assertAccessTokenConsistency(row, rec);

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

    const accessRows = this.db.raw
      .query<AccessTokenRow, [number]>(
        "SELECT token_hash, refresh_token_id, client_id, repo_id, read_only, expires_ms, record_json FROM oauth_access_tokens WHERE expires_ms > ?",
      )
      .all(now);
    for (const row of accessRows) {
      const v = JSON.parse(row.record_json) as StoredAccessToken;
      assertAccessTokenConsistency(row, v);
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

    const refreshRows = this.db.raw
      .query<RefreshTokenRow, [number]>(
        "SELECT token_hash, client_id, repo_id, read_only, expires_ms, record_json FROM oauth_refresh_tokens WHERE expires_ms > ?",
      )
      .all(now);
    for (const row of refreshRows) {
      const v = JSON.parse(row.record_json) as StoredRefreshToken;
      assertRefreshTokenConsistency(row, v);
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

export type OAuthCodeLimitsProvider = () => Pick<AppLimits, "oauthAuthCodeTtlMin">;

export class SqliteOAuthStore {
  private readonly db: GmcpDatabase;
  private readonly secrets: SqliteSecretsStore;
  private readonly getLimits: OAuthCodeLimitsProvider | undefined;
  // PKCE auth codes and 2-minute pairing codes remain ephemeral in memory only.
  private readonly codes = new Map<string, AuthCodeRecord>();
  private readonly pairingCodes = new Map<string, number>();

  constructor(db: GmcpDatabase, getLimits?: OAuthCodeLimitsProvider) {
    this.db = db;
    this.secrets = new SqliteSecretsStore(db);
    this.getLimits = getLimits;
  }

  private getAuthCodeTtlMs(): number {
    return Math.max(1, this.getLimits?.().oauthAuthCodeTtlMin ?? DEFAULT_AUTH_CODE_TTL_MIN) * 60 * 1000;
  }

  async load(): Promise<OAuthStoreData> {
    return this.getData();
  }

  private parseAndAssertClientRow(row: {
    client_id: string;
    created_ms: number;
    authorized_ms: number | null;
    record_json: string;
  }): OAuthClient {
    const parsed = JSON.parse(row.record_json) as OAuthClient;
    const expectedAuthMs = parsed.authorizedAt !== undefined ? Math.trunc(parsed.authorizedAt) : null;
    if (Math.trunc(parsed.createdAt) !== row.created_ms || expectedAuthMs !== row.authorized_ms) {
      throw new Error(
        `OAuth client consistency mismatch for "${row.client_id}": indexed columns disagree with record_json.`,
      );
    }
    return parsed;
  }

  async getData(): Promise<OAuthStoreData> {
    using stmt = this.db.raw.prepare<
      { client_id: string; created_ms: number; authorized_ms: number | null; record_json: string },
      []
    >("SELECT client_id, created_ms, authorized_ms, record_json FROM oauth_clients");
    const clients: Record<string, OAuthClient> = {};
    for (const row of stmt.all()) {
      clients[row.client_id] = this.parseAndAssertClientRow(row);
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
    using stmt = this.db.raw.prepare<
      { client_id: string; created_ms: number; authorized_ms: number | null; record_json: string },
      [string]
    >("SELECT client_id, created_ms, authorized_ms, record_json FROM oauth_clients WHERE client_id = ?");
    const row = stmt.get(clientId);
    if (!row) return null;
    return this.parseAndAssertClientRow(row);
  }

  async isRedirectAllowedForClient(clientId: string, redirectUri: string): Promise<boolean> {
    const client = await this.getClient(clientId);
    if (!client) return false;
    return client.redirectUris.includes(redirectUri);
  }

  async markClientAuthorized(clientId: string): Promise<void> {
    await this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        using selectStmt = this.db.raw.prepare<
          { client_id: string; created_ms: number; authorized_ms: number | null; record_json: string },
          [string]
        >("SELECT client_id, created_ms, authorized_ms, record_json FROM oauth_clients WHERE client_id = ?");
        const row = selectStmt.get(clientId);
        if (!row) return;
        const client = this.parseAndAssertClientRow(row);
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
    using stmt = this.db.raw.prepare<
      { client_id: string; created_ms: number; authorized_ms: number | null; record_json: string },
      []
    >(
      "SELECT client_id, created_ms, authorized_ms, record_json FROM oauth_clients ORDER BY created_ms DESC, client_id ASC",
    );
    return stmt.all().map((row) => {
      const c = this.parseAndAssertClientRow(row);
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
   * tokens in one IMMEDIATE transaction, returning both `removed` and the exact
   * `revokedTokens` count required by the admin API. Clears matching in-memory auth
   * codes ONLY after the transaction commits.
   */
  async removeClientWithRevocationCount(
    clientId: string,
  ): Promise<{ removed: boolean; revokedTokens: number }> {
    const result = await this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        const changes = this.db.raw
          .query("DELETE FROM oauth_clients WHERE client_id = ?")
          .run(clientId).changes;
        // Always revoke any tokens tied to clientId in the same transaction.
        const revokedTokens = revokeTokensByClientInTx(this.db, clientId);
        return { removed: changes > 0, revokedTokens };
      }),
    );

    // Clear in-memory PKCE codes ONLY after commit.
    for (const [code, rec] of this.codes) {
      if (rec.clientId === clientId) this.codes.delete(code);
    }
    return result;
  }

  /**
   * Drop-in parity wrapper returning `boolean`. Admin callers needing the atomic
   * revocation count should use `removeClientWithRevocationCount()`.
   */
  async removeClient(clientId: string): Promise<boolean> {
    const res = await this.removeClientWithRevocationCount(clientId);
    return res.removed;
  }

  createAuthCode(params: Omit<AuthCodeRecord, "code" | "expiresAt">): AuthCodeRecord {
    this.pruneCodes();
    const record: AuthCodeRecord = {
      ...params,
      code: `code_${randomBytes(24).toString("hex")}`,
      expiresAt: Date.now() + this.getAuthCodeTtlMs(),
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
