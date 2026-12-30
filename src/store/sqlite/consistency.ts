import { createHash } from "node:crypto";
import type { OAuthClient } from "../../auth/oauth.ts";
import type { StoredAccessToken, StoredRefreshToken } from "../../auth/tokens.ts";
import type { AuditEntry } from "../../security/audit.ts";
import type { GoalItem } from "../goals.ts";
import type { SnapshotSummary } from "../snapshots.ts";
import type { GmcpDatabase } from "../database.ts";

export interface ConsistencyValidationResult {
  ok: boolean;
  errors: string[];
}

function sha256HexBytes(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Validates consistency between indexed SQLite columns and their associated JSON payloads
 * across all domain tables (repositories, OAuth clients/tokens, goals, events, audit_events,
 * and snapshots). Intended for both runtime verification and Package 34-D migration parity.
 */
export function validateStoreRecordConsistency(db: GmcpDatabase): ConsistencyValidationResult {
  const errors: string[] = [];

  // 1. repositories
  {
    using stmt = db.raw.prepare<{ id: string; record_json: string }, []>(
      "SELECT id, record_json FROM repositories",
    );
    for (const row of stmt.iterate()) {
      const parsed = JSON.parse(row.record_json) as { id?: unknown };
      if (parsed.id !== row.id) {
        errors.push(`repositories(${row.id}): record_json.id="${String(parsed.id ?? "")}" mismatch.`);
      }
    }
  }

  // 2. oauth_clients
  {
    using stmt = db.raw.prepare<
      { client_id: string; created_ms: number; authorized_ms: number | null; record_json: string },
      []
    >("SELECT client_id, created_ms, authorized_ms, record_json FROM oauth_clients");
    for (const row of stmt.iterate()) {
      const parsed = JSON.parse(row.record_json) as OAuthClient;
      if (Math.trunc(parsed.createdAt) !== row.created_ms) {
        errors.push(
          `oauth_clients(${row.client_id}): created_ms=${row.created_ms} disagrees with record_json.createdAt=${parsed.createdAt}.`,
        );
      }
      const expectedAuthMs = parsed.authorizedAt !== undefined ? Math.trunc(parsed.authorizedAt) : null;
      if (expectedAuthMs !== row.authorized_ms) {
        errors.push(
          `oauth_clients(${row.client_id}): authorized_ms=${String(row.authorized_ms)} disagrees with record_json.authorizedAt=${String(parsed.authorizedAt)}.`,
        );
      }
    }
  }

  // 3. oauth_refresh_tokens
  {
    using stmt = db.raw.prepare<
      {
        token_hash: string;
        client_id: string | null;
        repo_id: string | null;
        read_only: number;
        expires_ms: number;
        record_json: string;
      },
      []
    >(
      "SELECT token_hash, client_id, repo_id, read_only, expires_ms, record_json FROM oauth_refresh_tokens",
    );
    for (const row of stmt.iterate()) {
      const parsed = JSON.parse(row.record_json) as StoredRefreshToken;
      if (
        (parsed.clientId ?? null) !== row.client_id ||
        (parsed.repoId ?? null) !== row.repo_id ||
        (parsed.readOnly ? 1 : 0) !== row.read_only ||
        Math.trunc(parsed.expiresAt) !== row.expires_ms
      ) {
        errors.push(
          `oauth_refresh_tokens(${row.token_hash.slice(0, 12)}): indexed columns disagree with record_json.`,
        );
      }
    }
  }

  // 4. oauth_access_tokens
  {
    using stmt = db.raw.prepare<
      {
        token_hash: string;
        refresh_token_id: string;
        client_id: string | null;
        repo_id: string | null;
        read_only: number;
        expires_ms: number;
        record_json: string;
      },
      []
    >(
      "SELECT token_hash, refresh_token_id, client_id, repo_id, read_only, expires_ms, record_json FROM oauth_access_tokens",
    );
    for (const row of stmt.iterate()) {
      const parsed = JSON.parse(row.record_json) as StoredAccessToken;
      if (
        parsed.refreshTokenId !== row.refresh_token_id ||
        (parsed.clientId ?? null) !== row.client_id ||
        (parsed.repoId ?? null) !== row.repo_id ||
        (parsed.readOnly ? 1 : 0) !== row.read_only ||
        Math.trunc(parsed.expiresAt) !== row.expires_ms
      ) {
        errors.push(
          `oauth_access_tokens(${row.token_hash.slice(0, 12)}): indexed columns disagree with record_json.`,
        );
      }
    }
  }

  // 5. goals
  {
    using stmt = db.raw.prepare<{ repo_id: string; id: string; status: string; record_json: string }, []>(
      "SELECT repo_id, id, status, record_json FROM goals",
    );
    for (const row of stmt.iterate()) {
      const parsed = JSON.parse(row.record_json) as GoalItem;
      if (parsed.repoId !== row.repo_id || parsed.id !== row.id || parsed.status !== row.status) {
        errors.push(
          `goals(${row.repo_id}/${row.id}): indexed columns disagree with record_json (repoId=${parsed.repoId}, id=${parsed.id}, status=${parsed.status}).`,
        );
      }
    }
  }

  // 6. events
  {
    using stmt = db.raw.prepare<
      {
        kind: string;
        id: string;
        repo_id: string;
        summary_json: string;
        payload_json: string;
        byte_size: number;
      },
      []
    >("SELECT kind, id, repo_id, summary_json, payload_json, byte_size FROM events");
    for (const row of stmt.iterate()) {
      const sum = JSON.parse(row.summary_json) as { id?: unknown; repoId?: unknown };
      const pay = JSON.parse(row.payload_json) as { id?: unknown; repoId?: unknown };
      const actualBytes = Buffer.byteLength(row.payload_json, "utf8");
      if (
        sum.id !== row.id ||
        sum.repoId !== row.repo_id ||
        pay.id !== row.id ||
        pay.repoId !== row.repo_id ||
        actualBytes !== row.byte_size
      ) {
        errors.push(`events(${row.kind}/${row.id}): indexed columns or byte_size disagree with JSON payload.`);
      }
    }
  }

  // 7. audit_events
  {
    using stmt = db.raw.prepare<
      {
        seq: number;
        repo_id: string | null;
        tool: string | null;
        ok: number | null;
        record_json: string;
        byte_size: number;
      },
      []
    >("SELECT seq, repo_id, tool, ok, record_json, byte_size FROM audit_events");
    for (const row of stmt.iterate()) {
      const parsed = JSON.parse(row.record_json) as AuditEntry;
      const expectedRepoId = typeof parsed.repoId === "string" && parsed.repoId ? parsed.repoId : null;
      const expectedTool = typeof parsed.tool === "string" && parsed.tool ? parsed.tool : null;
      const expectedOk = parsed.ok === true ? 1 : 0;
      const expectedBytes = Buffer.byteLength(`${row.record_json}\n`, "utf8");
      if (
        expectedRepoId !== row.repo_id ||
        expectedTool !== row.tool ||
        expectedOk !== row.ok ||
        expectedBytes !== row.byte_size
      ) {
        errors.push(`audit_events(seq=${row.seq}): indexed columns or byte_size disagree with record_json.`);
      }
    }
  }

  // 8. snapshots
  {
    using stmt = db.raw.prepare<
      {
        repo_id: string;
        id: string;
        rel_path: string;
        existed: number;
        created_ms: number;
        metadata_json: string;
        content: Uint8Array | null;
      },
      []
    >("SELECT repo_id, id, rel_path, existed, created_ms, metadata_json, content FROM snapshots");
    for (const row of stmt.iterate()) {
      const meta = JSON.parse(row.metadata_json) as SnapshotSummary;
      const parsedCreatedMs = Date.parse(meta.createdAt);
      if (
        meta.repoId !== row.repo_id ||
        meta.id !== row.id ||
        meta.relPath !== row.rel_path ||
        (meta.existed ? 1 : 0) !== row.existed ||
        !Number.isFinite(parsedCreatedMs) ||
        Math.trunc(parsedCreatedMs) !== row.created_ms
      ) {
        errors.push(`snapshots(${row.repo_id}/${row.id}): indexed columns disagree with metadata_json.`);
        continue;
      }
      if (row.existed === 0) {
        if (row.content !== null || meta.bytes !== 0) {
          errors.push(`snapshots(${row.repo_id}/${row.id}): existed=0 has non-empty content or bytes.`);
        }
      } else {
        if (row.content === null || row.content.byteLength !== meta.bytes) {
          errors.push(`snapshots(${row.repo_id}/${row.id}): BLOB byte length disagrees with metadata_json.bytes.`);
        } else if (sha256HexBytes(row.content) !== meta.originalSha256) {
          errors.push(`snapshots(${row.repo_id}/${row.id}): BLOB SHA-256 disagrees with metadata_json.originalSha256.`);
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export function assertStoreRecordConsistency(db: GmcpDatabase): void {
  const res = validateStoreRecordConsistency(db);
  if (!res.ok) {
    throw new Error(`SQLite store record consistency check failed:\n- ${res.errors.join("\n- ")}`);
  }
}
