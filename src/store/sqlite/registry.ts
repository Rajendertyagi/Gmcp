import { gitPolicyPatchSchema, type GitPolicyOverride } from "../../git/types.ts";
import { invalidateRepoSessions } from "../../mcp/transport.ts";
import {
  checkRepoAvailability,
  repoEntrySchema,
  type RepoRuntimeEntry,
} from "../../repos/registry.ts";
import type { RepoEntry, RepoRegistry } from "../../types.ts";
import type { GmcpDatabase } from "../database.ts";
import { revokeTokensByRepoInTx } from "./auth.ts";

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

  private readAllSync(): RepoRegistry {
    using stmt = this.db.raw.prepare<{ record_json: string }, []>(
      "SELECT record_json FROM repositories ORDER BY sort_order ASC, id ASC",
    );
    const repos: RepoEntry[] = stmt.all().map((row) => repoEntrySchema.parse(JSON.parse(row.record_json)));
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
    using stmt = this.db.raw.prepare<{ record_json: string }, [string]>(
      "SELECT record_json FROM repositories WHERE id = ?",
    );
    const row = stmt.get(id);
    if (!row) return undefined;
    return repoEntrySchema.parse(JSON.parse(row.record_json));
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
        using existingStmt = this.db.raw.prepare<{ sort_order: number }, [string]>(
          "SELECT sort_order FROM repositories WHERE id = ?",
        );
        const existing = existingStmt.get(parsed.id);
        if (existing) {
          using updateStmt = this.db.raw.prepare(
            "UPDATE repositories SET record_json = ? WHERE id = ?",
          );
          updateStmt.run(JSON.stringify(parsed), parsed.id);
        } else {
          using maxStmt = this.db.raw.prepare<{ next_order: number }, []>(
            "SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM repositories",
          );
          const nextOrder = maxStmt.get()?.next_order ?? 0;
          using insertStmt = this.db.raw.prepare(
            "INSERT INTO repositories (id, sort_order, record_json) VALUES (?, ?, ?)",
          );
          insertStmt.run(parsed.id, nextOrder, JSON.stringify(parsed));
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
   * Removes a repository entry and revokes all tokens pinned to it in the SAME
   * IMMEDIATE transaction. Invalidates live MCP sessions ONLY after commit.
   */
  async removeRepo(id: string): Promise<{ removed: boolean; registry: RepoRegistry }> {
    const result = await this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        using delStmt = this.db.raw.prepare("DELETE FROM repositories WHERE id = ?");
        const removed = delStmt.run(id).changes > 0;
        if (removed) {
          revokeTokensByRepoInTx(this.db, id);
        }
        return { removed, registry: this.readAllSync() };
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
  async setRepoEnabled(id: string, enabled: boolean): Promise<{ found: boolean; registry: RepoRegistry }> {
    const result = await this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        using findStmt = this.db.raw.prepare<{ record_json: string }, [string]>(
          "SELECT record_json FROM repositories WHERE id = ?",
        );
        const row = findStmt.get(id);
        if (!row) {
          return { found: false, registry: this.readAllSync() };
        }
        const current = repoEntrySchema.parse(JSON.parse(row.record_json));
        const updated = repoEntrySchema.parse({ ...current, enabled });
        using updateStmt = this.db.raw.prepare(
          "UPDATE repositories SET record_json = ? WHERE id = ?",
        );
        updateStmt.run(JSON.stringify(updated), id);
        if (!enabled) {
          revokeTokensByRepoInTx(this.db, id);
        }
        return { found: true, registry: this.readAllSync() };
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
        using findStmt = this.db.raw.prepare<{ record_json: string }, [string]>(
          "SELECT record_json FROM repositories WHERE id = ?",
        );
        const row = findStmt.get(id);
        if (!row) {
          return { found: false, registry: this.readAllSync() };
        }
        const current = repoEntrySchema.parse(JSON.parse(row.record_json));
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
  ): Promise<{ found: boolean; registry: RepoRegistry }> {
    const parsedOverride = override ? gitPolicyPatchSchema.parse(override) : undefined;
    const result = await this.db.withBusyRetry(() =>
      this.db.immediate(() => {
        using findStmt = this.db.raw.prepare<{ record_json: string }, [string]>(
          "SELECT record_json FROM repositories WHERE id = ?",
        );
        const row = findStmt.get(id);
        if (!row) {
          return { found: false, registry: this.readAllSync() };
        }
        const current = repoEntrySchema.parse(JSON.parse(row.record_json));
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
        return { found: true, registry: this.readAllSync() };
      }),
    );

    if (result.found) {
      await this.invalidateSessionsFn(id);
    }
    return result;
  }
}
