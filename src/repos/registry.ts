import { stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { JsonStore } from "../store/json-store.ts";
import type { TokenStore } from "../auth/tokens.ts";
import type { RepoContext, RepoEntry, RepoRegistry } from "../types.ts";
import { gitPolicyPatchSchema, type GitPolicyOverride } from "../git/types.ts";
import { canonicalizePathSync } from "../security/paths.ts";
import { invalidateRepoSessions } from "../mcp/transport.ts";

export const REPO_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const repoEntrySchema = z.object({
  id: z.string().regex(REPO_ID_RE, "Repo id must match ^[a-z0-9][a-z0-9_-]{0,63}$"),
  name: z.string().min(1),
  path: z.string().min(1),
  enabled: z.boolean().default(true),
  profile: z.enum(["readonly", "standard", "power"]).default("standard"),
  allowWrite: z.boolean().default(false),
  allowShell: z.boolean().default(false),
  pausedWrites: z.boolean().optional(),
  gitPolicyOverride: gitPolicyPatchSchema.optional(),
});

const repoRegistrySchema = z.object({
  schemaVersion: z.literal(1).default(1),
  repos: z.array(repoEntrySchema).default([]),
});

export const DEFAULT_REPO_REGISTRY: RepoRegistry = repoRegistrySchema.parse({});

export type RepoAvailability = {
  available: boolean;
  reason?: string;
};

export type RepoRuntimeEntry = RepoEntry & RepoAvailability;

export function parseRepoRegistry(raw: unknown): RepoRegistry {
  const base = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const parsed = repoRegistrySchema.parse(base);
  // Enforce unique ids.
  const seen = new Set<string>();
  for (const repo of parsed.repos) {
    if (seen.has(repo.id)) {
      throw new Error(`Duplicate repo id: ${repo.id}`);
    }
    seen.add(repo.id);
  }
  return parsed;
}

export async function checkRepoAvailability(repo: RepoEntry): Promise<RepoAvailability> {
  try {
    const st = await stat(repo.path);
    if (!st.isDirectory()) {
      return { available: false, reason: "Repo path is not a directory" };
    }
    return { available: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { available: false, reason: "Repo path is missing or unmounted" };
    }
    return { available: false, reason: `Repo path unavailable (${code ?? "error"})` };
  }
}

export function resolveActiveRepo(repos: RepoEntry[], activeRepoId: string): RepoEntry | null {
  const enabled = repos.filter((r) => r.enabled);
  if (enabled.length === 0) return null;
  const target = activeRepoId.trim();
  if (target) {
    const match = enabled.find((r) => r.id === target);
    if (match) return match;
  }
  return enabled[0] ?? null;
}

export function toRepoContext(repo: RepoEntry, readOnlyRoute: boolean): RepoContext {
  const paused = Boolean(repo.pausedWrites);
  const readOnly = readOnlyRoute || paused || repo.profile === "readonly" || !repo.allowWrite;
  return {
    repoId: repo.id,
    root: canonicalizePathSync(repo.path),
    profile: repo.profile,
    readOnly,
    allowWrite: repo.allowWrite && !paused,
    allowShell: repo.allowShell && !paused,
    pausedWrites: paused,
    repoName: repo.name,
    ...(repo.gitPolicyOverride ? { gitPolicyOverride: repo.gitPolicyOverride } : {}),
  };
}

export class RepoRegistryStore {
  private readonly store: JsonStore<RepoRegistry>;
  private readonly tokenStore: TokenStore | undefined;

  constructor(dataDir: string, tokenStore?: TokenStore) {
    this.store = new JsonStore<RepoRegistry>(path.join(dataDir, "repos.json"), DEFAULT_REPO_REGISTRY);
    this.tokenStore = tokenStore;
  }

  get filePath(): string {
    return this.store.path;
  }

  async load(): Promise<RepoRegistry> {
    const exists = await Bun.file(this.store.path).exists();
    const loaded = await this.store.load();
    const parsed = parseRepoRegistry(loaded);
    if (!exists || JSON.stringify(loaded) !== JSON.stringify(parsed)) {
      await this.store.replace(parsed);
    }
    return parsed;
  }

  async get(): Promise<RepoRegistry> {
    try {
      return this.store.get();
    } catch {
      return this.load();
    }
  }

  async listRuntime(): Promise<RepoRuntimeEntry[]> {
    const reg = await this.get();
    const entries = await Promise.all(
      reg.repos.map(async (repo) => {
        const availability = await checkRepoAvailability(repo);
        return { ...repo, ...availability };
      }),
    );
    return entries;
  }

  async getById(id: string): Promise<RepoEntry | undefined> {
    const reg = await this.get();
    return reg.repos.find((r) => r.id === id);
  }

  async upsertRepo(entry: RepoEntry): Promise<RepoRegistry> {
    const parsed = repoEntrySchema.parse(entry);
    const next = await this.store.update((current) => {
      const reg = parseRepoRegistry(current);
      const idx = reg.repos.findIndex((r) => r.id === parsed.id);
      if (idx >= 0) {
        reg.repos[idx] = parsed;
      } else {
        reg.repos.push(parsed);
      }
      return parseRepoRegistry(reg);
    });
    if (!parsed.enabled) {
      await this.tokenStore?.revokeByRepo(parsed.id);
    }
    await invalidateRepoSessions(parsed.id);
    return next;
  }

  async removeRepo(id: string): Promise<{ removed: boolean; registry: RepoRegistry }> {
    let removed = false;
    const registry = await this.store.update((current) => {
      const reg = parseRepoRegistry(current);
      const before = reg.repos.length;
      reg.repos = reg.repos.filter((r) => r.id !== id);
      removed = reg.repos.length !== before;
      return reg;
    });
    if (removed) {
      await this.tokenStore?.revokeByRepo(id);
      await invalidateRepoSessions(id);
    }
    return { removed, registry };
  }

  async setRepoEnabled(id: string, enabled: boolean): Promise<{ found: boolean; registry: RepoRegistry }> {
    let found = false;
    const registry = await this.store.update((current) => {
      const reg = parseRepoRegistry(current);
      const repo = reg.repos.find((r) => r.id === id);
      if (repo) {
        repo.enabled = enabled;
        found = true;
      }
      return parseRepoRegistry(reg);
    });
    if (found && !enabled) {
      await this.tokenStore?.revokeByRepo(id);
    }
    if (found) {
      await invalidateRepoSessions(id);
    }
    return { found, registry };
  }

  async setPausedWrites(id: string, paused: boolean): Promise<{ found: boolean; registry: RepoRegistry }> {
    let found = false;
    const registry = await this.store.update((current) => {
      const reg = parseRepoRegistry(current);
      const repo = reg.repos.find((r) => r.id === id);
      if (repo) {
        repo.pausedWrites = paused;
        found = true;
      }
      return parseRepoRegistry(reg);
    });
    if (found) {
      await invalidateRepoSessions(id);
    }
    return { found, registry };
  }

  async setGitPolicyOverride(
    id: string,
    override: GitPolicyOverride | null,
  ): Promise<{ found: boolean; registry: RepoRegistry }> {
    let found = false;
    const parsedOverride = override ? gitPolicyPatchSchema.parse(override) : undefined;
    const registry = await this.store.update((current) => {
      const reg = parseRepoRegistry(current);
      const repo = reg.repos.find((r) => r.id === id);
      if (repo) {
        if (parsedOverride && Object.keys(parsedOverride).length > 0) {
          repo.gitPolicyOverride = parsedOverride;
        } else {
          delete repo.gitPolicyOverride;
        }
        found = true;
      }
      return parseRepoRegistry(reg);
    });
    if (found) {
      await invalidateRepoSessions(id);
    }
    return { found, registry };
  }
}
