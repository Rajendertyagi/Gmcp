import {
  computeRepoGitPolicyRevision,
  DEFAULT_CONFIG,
  GitPolicyValidationError,
  PolicyConflictError,
} from "../../config.ts";
import { mergeGitPolicy } from "../../git/policy.ts";
import { gitPolicyPatchSchema, gitPolicySchema, type GitPolicyOverride } from "../../git/types.ts";
import { invalidateRepoSessions } from "../../mcp/transport.ts";
import {
  checkRepoAvailability,
  repoEntrySchema,
  type RepoRuntimeEntry,
} from "../../repos/registry.ts";
import type { RepoEntry, RepoRegistry } from "../../types.ts";
import { canonicalizePath, type GmcpDatabase } from "../database.ts";
import { MemoryError } from "../memory.ts";
import { revokeTokensByRepoInTx } from "./auth.ts";

function normalizeRepoRootForCompare(rawPath: string): string {
  return canonicalizePath(rawPath).replace(/[\\/]+$/, "");
}

export interface SqliteRepoRegistryOptions {
  /**
   * Optional override for post-commit session invalidation (defaults to WP1
   * `invalidateRepoSessions`). Always called strictly AFTER transaction commit.
   */
  invalidateSessions?: (repoId: string) => Promise<unknown> | unknown;
}

export class SqliteRepoRegistryStore {
  private readonly db: GmcpDatabase;
  private readonly invalidateSessionsFn: (repoId: string) => Promise<unknown> | unknown;

  constructor(db: GmcpDatabase, options?: SqliteRepoRegistryOptions) {
    this.db = db;
    this.invalidateSessionsFn = options?.invalidateSessions ?? invalidateRepoSessions;
  }

  private parseAndAssertRow(row: { id: string; record_json: string }): RepoEntry {
    const parsed = repoEntrySchema.parse(JSON.parse(row.record_json));
    if (parsed.id !== row.id) {
      throw new Error(
        `Repository consistency mismatch: indexed id="${row.id}" disagrees with record_json.id="${parsed.id}".`,
      );
    }
    return parsed;
  }

  private readAllSync(): RepoRegistry {
    const rows = this.db.raw
      .query<{ id: string; record_json: string }, []>(
        "SELECT id, record_json FROM repositories ORDER BY sort_order ASC, id ASC",
      )
      .all();
    const repos: RepoEntry[] = rows.map((row) => this.parseAndAssertRow(row));
    return { schemaVersion: 1, repos };
  }

  async load(): Promise<RepoRegistry> {
    return this.readAllSync();
  }

  async get(): Promise<RepoRegistry> {
    return this.readAllSync();
  }

  async listRuntime(): Promise<RepoRuntimeEntry[]> {
    const reg = await this.get();
    return Promise.all(
      reg.repos.map(async (repo) => {
        const availability = await checkRepoAvailability(repo);
        return { ...repo, ...availability };
      }),
    );
  }

  async getById(id: string): Promise<RepoEntry | undefined> {
    const row = this.db.raw
      .query<{ id: string; record_json: string }, [string]>(
        "SELECT id, record_json FROM repositories WHERE id = ?",
      )
      .get(id);
    if (!row) return undefined;
    return this.parseAndAssertRow(row);
  }

  /**
   * Synchronously resolves a repository entry and its current `memory_repo_scopes.generation`
   * in a single SQLite JOIN query (safe to invoke inside synchronous `BEGIN IMMEDIATE` transactions).
   */
  getByIdWithMemoryGenerationSync(
    id: string,
  ): { repo: RepoEntry; memoryGeneration: string | null } | undefined {
    const row = this.db.raw
      .query<{ id: string; record_json: string; memory_generation: string | null }, [string]>(
        `SELECT r.id, r.record_json, s.generation AS memory_generation
         FROM repositories r
         LEFT JOIN memory_repo_scopes s ON s.repo_id = r.id
         WHERE r.id = ?`,
      )
      .get(id);
    if (!row) return undefined;
    return {
      repo: this.parseAndAssertRow(row),
      memoryGeneration: row.memory_generation ?? null,
    };
  }

  /**
   * Resolves a repository entry and its current `memory_repo_scopes.generation`
   * atomically in a single SQLite JOIN query.
   */
  async getByIdWithMemoryGeneration(
    id: string,
  ): Promise<{ repo: RepoEntry; memoryGeneration: string | null } | undefined> {
    return this.getByIdWithMemoryGenerationSync(id);
  }

  /**
   * Upserts a repository entry. If `!entry.enabled`, revokes all tokens pinned to
   * that repo in the SAME IMMEDIATE transaction. Invalidates live MCP sessions ONLY
   * after commit.
   */
  async upsertRepo(entry: RepoEntry): Promise<RepoRegistry> {
    const parsed = repoEntrySchema.parse(entry);
    const registry = await this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        const existing = this.db.raw
          .query<{ sort_order: number; record_json: string }, [string]>(
            "SELECT sort_order, record_json FROM repositories WHERE id = ?",
          )
          .get(parsed.id);
        if (existing) {
          const prev = this.parseAndAssertRow({ id: parsed.id, record_json: existing.record_json });
          const rootChanged =
            normalizeRepoRootForCompare(prev.path) !== normalizeRepoRootForCompare(parsed.path);
          if (rootChanged) {
            const memCount =
              this.db.raw
                .query<{ c: number }, [string]>(
                  "SELECT COUNT(*) AS c FROM memory_entries WHERE repo_id = ?",
                )
                .get(parsed.id)?.c ?? 0;
            if (memCount > 0) {
              throw new MemoryError(
                "MEMORY_SCOPE_REBIND",
                `Cannot repoint repository "${parsed.id}" to a different root while ${memCount} scoped memory entries exist; clear scoped memory first or create a new repository ID.`,
                { repoId: parsed.id, memoryCount: memCount },
              );
            }
            this.db.raw
              .query(
                "INSERT INTO memory_repo_scopes (repo_id, generation) VALUES (?, ?) ON CONFLICT(repo_id) DO UPDATE SET generation = excluded.generation",
              )
              .run(parsed.id, Bun.randomUUIDv7());
          } else {
            this.db.raw
              .query("INSERT OR IGNORE INTO memory_repo_scopes (repo_id, generation) VALUES (?, ?)")
              .run(parsed.id, Bun.randomUUIDv7());
          }
          this.db.raw
            .query("UPDATE repositories SET record_json = ? WHERE id = ?")
            .run(JSON.stringify(parsed), parsed.id);
        } else {
          const nextOrder =
            this.db.raw
              .query<{ next_order: number }, []>(
                "SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM repositories",
              )
              .get()?.next_order ?? 0;
          this.db.raw
            .query("INSERT INTO repositories (id, sort_order, record_json) VALUES (?, ?, ?)")
            .run(parsed.id, nextOrder, JSON.stringify(parsed));
          this.db.raw
            .query("INSERT INTO memory_repo_scopes (repo_id, generation) VALUES (?, ?)")
            .run(parsed.id, Bun.randomUUIDv7());
        }

        if (!parsed.enabled) {
          revokeTokensByRepoInTx(this.db, parsed.id);
        }

        return this.readAllSync();
      }),
    );

    await this.invalidateSessionsFn(parsed.id);
    return registry;
  }

  /**
   * Removes a repository entry, explicitly deletes its scoped memory entries, and revokes
   * all tokens pinned to it in the SAME IMMEDIATE transaction. Invalidates live MCP sessions
   * ONLY after commit.
   */
  async removeRepo(
    id: string,
  ): Promise<{ removed: boolean; revokedTokens: number; registry: RepoRegistry }> {
    const result = await this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        this.db.raw.query("DELETE FROM memory_entries WHERE repo_id = ?").run(id);
        const removed =
          this.db.raw.query("DELETE FROM repositories WHERE id = ?").run(id).changes > 0;
        const revokedTokens = removed ? revokeTokensByRepoInTx(this.db, id) : 0;
        return { removed, revokedTokens, registry: this.readAllSync() };
      }),
    );

    if (result.removed) {
      await this.invalidateSessionsFn(id);
    }
    return result;
  }

  /**
   * Enables or disables a repository. When disabling (`enabled === false`), revokes
   * all tokens pinned to it in the SAME IMMEDIATE transaction. Invalidates live MCP
   * sessions ONLY after commit.
   */
  async setRepoEnabled(
    id: string,
    enabled: boolean,
  ): Promise<{ found: boolean; revokedTokens: number; registry: RepoRegistry }> {
    const result = await this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        const row = this.db.raw
          .query<{ id: string; record_json: string }, [string]>(
            "SELECT id, record_json FROM repositories WHERE id = ?",
          )
          .get(id);
        if (!row) {
          return { found: false, revokedTokens: 0, registry: this.readAllSync() };
        }
        const current = this.parseAndAssertRow(row);
        const updated = repoEntrySchema.parse({ ...current, enabled });
        this.db.raw
          .query("UPDATE repositories SET record_json = ? WHERE id = ?")
          .run(JSON.stringify(updated), id);
        const revokedTokens = !enabled ? revokeTokensByRepoInTx(this.db, id) : 0;
        return { found: true, revokedTokens, registry: this.readAllSync() };
      }),
    );

    if (result.found) {
      await this.invalidateSessionsFn(id);
    }
    return result;
  }
  async setPausedWrites(id: string, paused: boolean): Promise<{ found: boolean; registry: RepoRegistry }> {
    const result = await this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        using findStmt = this.db.raw.prepare<{ id: string; record_json: string }, [string]>(
          "SELECT id, record_json FROM repositories WHERE id = ?",
        );
        const row = findStmt.get(id);
        if (!row) {
          return { found: false, registry: this.readAllSync() };
        }
        const current = this.parseAndAssertRow(row);
        const updated = repoEntrySchema.parse({ ...current, pausedWrites: paused });
        using updateStmt = this.db.raw.prepare(
          "UPDATE repositories SET record_json = ? WHERE id = ?",
        );
        updateStmt.run(JSON.stringify(updated), id);
        return { found: true, registry: this.readAllSync() };
      }),
    );

    if (result.found) {
      await this.invalidateSessionsFn(id);
    }
    return result;
  }

  async setGitPolicyOverride(
    id: string,
    override: GitPolicyOverride | null,
    opts?: { expectedRevision?: string; validateBounds?: boolean },
  ): Promise<{ found: boolean; registry: RepoRegistry; revision?: string }> {
    const parsedOverride = override ? gitPolicyPatchSchema.parse(override) : undefined;
    const result = await this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        using findStmt = this.db.raw.prepare<{ id: string; record_json: string }, [string]>(
          "SELECT id, record_json FROM repositories WHERE id = ?",
        );
        const row = findStmt.get(id);
        if (!row) {
          return { found: false, registry: this.readAllSync() };
        }

        // Read authoritative global limits & gitPolicy inside the SAME BEGIN IMMEDIATE transaction
        // for ACID serializability with concurrent POST /api/admin/config updates.
        using settingsStmt = this.db.raw.prepare<{ key: string; value_json: string }, []>(
          "SELECT key, value_json FROM settings WHERE key IN ('limits', 'gitPolicy')",
        );
        let minSec = DEFAULT_CONFIG.limits.approvalTimeoutMinSec;
        let maxSec = DEFAULT_CONFIG.limits.approvalTimeoutMaxSec;
        let globalPolicy = DEFAULT_CONFIG.gitPolicy;
        for (const sRow of settingsStmt.all()) {
          try {
            const val = JSON.parse(sRow.value_json) as Record<string, unknown>;
            if (sRow.key === "limits" && val && typeof val === "object") {
              if (typeof val.approvalTimeoutMinSec === "number" && Number.isFinite(val.approvalTimeoutMinSec)) {
                minSec = Math.max(1, Math.floor(val.approvalTimeoutMinSec));
              }
              if (typeof val.approvalTimeoutMaxSec === "number" && Number.isFinite(val.approvalTimeoutMaxSec)) {
                maxSec = Math.max(minSec, Math.floor(val.approvalTimeoutMaxSec));
              }
            } else if (sRow.key === "gitPolicy") {
              const parsedGlobal = gitPolicySchema.safeParse(val);
              if (parsedGlobal.success) globalPolicy = parsedGlobal.data;
            }
          } catch {
            // fall back to defaults if malformed
          }
        }
        const bounds = { minSec, maxSec };

        if (
          opts?.validateBounds !== false &&
          parsedOverride?.approvalTimeoutSec !== undefined &&
          (parsedOverride.approvalTimeoutSec < minSec || parsedOverride.approvalTimeoutSec > maxSec)
        ) {
          throw new GitPolicyValidationError(
            `approvalTimeoutSec (${parsedOverride.approvalTimeoutSec}s) must be between ${minSec} and ${maxSec} seconds.`,
          );
        }

        const current = this.parseAndAssertRow(row);
        const currentRevision = computeRepoGitPolicyRevision(
          current.gitPolicyOverride ?? null,
          mergeGitPolicy(globalPolicy, current.gitPolicyOverride),
          bounds,
        );
        if (opts?.expectedRevision !== undefined && opts.expectedRevision !== currentRevision) {
          throw new PolicyConflictError(currentRevision);
        }

        const nextEntry: RepoEntry = { ...current };
        if (parsedOverride && Object.keys(parsedOverride).length > 0) {
          nextEntry.gitPolicyOverride = parsedOverride;
        } else {
          delete nextEntry.gitPolicyOverride;
        }
        const updated = repoEntrySchema.parse(nextEntry);
        using updateStmt = this.db.raw.prepare(
          "UPDATE repositories SET record_json = ? WHERE id = ?",
        );
        updateStmt.run(JSON.stringify(updated), id);
        const nextRevision = computeRepoGitPolicyRevision(
          updated.gitPolicyOverride ?? null,
          mergeGitPolicy(globalPolicy, updated.gitPolicyOverride),
          bounds,
        );
        return { found: true, registry: this.readAllSync(), revision: nextRevision };
      }),
    );

    if (result.found) {
      await this.invalidateSessionsFn(id);
    }
    return result;
  }
}
