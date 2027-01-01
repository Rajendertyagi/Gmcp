import { stat } from "node:fs/promises";
import { z } from "zod";
import type { RepoContext, RepoEntry, RepoRegistry } from "../types.ts";
import { gitPolicyPatchSchema } from "../git/types.ts";
import { canonicalizePathSync } from "../security/paths.ts";

export { SqliteRepoRegistryStore as RepoRegistryStore } from "../store/sqlite/registry.ts";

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

export function toRepoContext(
  repo: RepoEntry,
  readOnlyRoute: boolean,
  memoryGeneration?: string | null,
): RepoContext {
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
    ...(memoryGeneration ? { memoryGeneration } : {}),
  };
}
