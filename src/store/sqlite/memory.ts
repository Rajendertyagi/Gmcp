import {
  DEFAULT_MEMORY_POLICY,
  MemoryError,
  repoScopeKey,
  type MemoryContextPack,
  type MemoryPolicyConfig,
  type MemoryRecord,
  type MemoryRememberInput,
  type MemorySearchHit,
  type MemoryStats,
  type MemoryUpdatePatch,
} from "../memory.ts";
import type { GmcpDatabase } from "../database.ts";
import { purgeMemories } from "./memory/maintenance.ts";
import {
  buildMemoryContext,
  getMemoryStats,
  inspectMemory,
  listMemories,
  searchMemories,
} from "./memory/reads.ts";
import {
  type MemoryContextOptions,
  type MemoryForgetResult,
  type MemoryInspectResult,
  type MemoryListOptions,
  type MemoryRememberResult,
  type MemoryScopeTarget,
  type MemorySearchOptions,
  type MemoryStoreContext,
  type MemoryUpdateResult,
} from "./memory/types.ts";
import { forgetMemory, rememberMemory, updateMemory } from "./memory/writes.ts";

export type {
  MemoryContextOptions,
  MemoryForgetResult,
  MemoryInspectResult,
  MemoryListOptions,
  MemoryRememberResult,
  MemoryScopeTarget,
  MemorySearchOptions,
  MemoryUpdateResult,
} from "./memory/types.ts";

export class SqliteMemoryStore {
  private readonly db: GmcpDatabase;
  private readonly getPolicy: () => MemoryPolicyConfig;
  private readonly ctx: MemoryStoreContext;

  constructor(db: GmcpDatabase, getPolicy?: () => MemoryPolicyConfig) {
    this.db = db;
    this.getPolicy = getPolicy ?? (() => DEFAULT_MEMORY_POLICY);
    this.ctx = {
      db: this.db,
      policy: () => this.policy(),
      assertScopeValidInTx: (target) => this.assertScopeValidInTx(target),
    };
  }

  private policy(): MemoryPolicyConfig {
    return this.getPolicy() ?? DEFAULT_MEMORY_POLICY;
  }

  /**
   * Returns the current UUIDv7 incarnation generation for a repository scope,
   * or null if the repo does not exist.
   */
  getRepoGeneration(repoId: string): string | null {
    const row = this.db.raw
      .query<{ generation: string }, [string]>(
        "SELECT generation FROM memory_repo_scopes WHERE repo_id = ?",
      )
      .get(repoId);
    return row?.generation ?? null;
  }

  private assertScopeValidInTx(target: MemoryScopeTarget): void {
    const rawScopeKey = String(target.scopeKey);
    if (target.repoId === null) {
      if (rawScopeKey !== "global") {
        throw new MemoryError("MEMORY_VALIDATION", `Invalid global scopeKey "${rawScopeKey}".`);
      }
      return;
    }
    const expectedKey = repoScopeKey(target.repoId);
    if (rawScopeKey !== expectedKey) {
      throw new MemoryError("MEMORY_VALIDATION", `Scope mismatch for repo "${target.repoId}".`);
    }
    const row = this.db.raw
      .query<{ generation: string }, [string]>(
        "SELECT generation FROM memory_repo_scopes WHERE repo_id = ?",
      )
      .get(target.repoId);
    if (!row) {
      throw new MemoryError("MEMORY_NOT_FOUND", `Repository scope "${target.repoId}" does not exist.`);
    }
    if (!target.expectedGeneration || target.expectedGeneration.trim().length === 0) {
      throw new MemoryError(
        "MEMORY_VALIDATION",
        `Repository "${target.repoId}" memory operation requires a captured expectedGeneration.`,
      );
    }
    if (row.generation !== target.expectedGeneration) {
      throw new MemoryError(
        "MEMORY_SCOPE_REBIND",
        `Repository "${target.repoId}" memory scope generation changed; retry with fresh repo context.`,
      );
    }
  }

  async remember(
    target: MemoryScopeTarget,
    rawInput: MemoryRememberInput,
    nowMs = Date.now(),
    options?: { beforeWrite?: () => void },
  ): Promise<MemoryRememberResult> {
    return rememberMemory(this.ctx, target, rawInput, nowMs, options);
  }

  async update(
    target: MemoryScopeTarget,
    expectedCurrentId: string,
    rawPatch: MemoryUpdatePatch,
    nowMs = Date.now(),
    options?: { beforeWrite?: () => void },
  ): Promise<MemoryUpdateResult> {
    return updateMemory(this.ctx, target, expectedCurrentId, rawPatch, nowMs, options);
  }

  async forget(
    target: MemoryScopeTarget,
    expectedCurrentId: string,
    nowMs = Date.now(),
    options?: { beforeWrite?: () => void },
  ): Promise<MemoryForgetResult> {
    return forgetMemory(this.ctx, target, expectedCurrentId, nowMs, options);
  }

  inspect(
    target: MemoryScopeTarget,
    id: string,
    options?: {
      includeHistory?: boolean;
      historyLimit?: number;
      includeGlobal?: boolean;
      includeInactive?: boolean;
    },
    nowMs = Date.now(),
  ): MemoryInspectResult {
    return inspectMemory(this.ctx, target, id, options, nowMs);
  }

  list(
    target: MemoryScopeTarget,
    options: MemoryListOptions = {},
    nowMs = Date.now(),
  ): { items: MemoryRecord[]; total: number } {
    return listMemories(this.ctx, target, options, nowMs);
  }

  search(
    target: MemoryScopeTarget,
    options: MemorySearchOptions = {},
    nowMs = Date.now(),
  ): MemorySearchHit[] {
    return searchMemories(this.ctx, target, options, nowMs);
  }

  context(
    target: MemoryScopeTarget,
    options: MemoryContextOptions = {},
    nowMs = Date.now(),
  ): MemoryContextPack {
    return buildMemoryContext(this.ctx, target, options, nowMs);
  }

  async purge(
    target: MemoryScopeTarget,
    mode: "reset_scope" | "forgotten_expired",
    nowMs = Date.now(),
  ): Promise<{ deletedCount: number; newGeneration: string | null }> {
    return purgeMemories(this.ctx, target, mode, nowMs);
  }

  getStats(target: MemoryScopeTarget | null, nowMs = Date.now()): MemoryStats {
    return getMemoryStats(this.ctx, target, nowMs);
  }
}
