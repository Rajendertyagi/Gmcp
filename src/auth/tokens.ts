export { SqliteTokenStore as TokenStore } from "../store/sqlite/auth.ts";

export interface TokenSummary {
  id: string;
  kind: "access" | "refresh";
  clientId: string | null;
  repoId: string | null;
  readOnly: boolean;
  resource: string | null;
  expiresAt: number;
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
