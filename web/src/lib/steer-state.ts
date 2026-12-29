import type { SteerNote } from "./api/types";

export interface SteerLoadToken {
  repoId: string;
  seq: number;
}

export interface SteerLoadGuard {
  setActiveRepo: (repoId: string) => void;
  beginLoad: (repoId: string) => SteerLoadToken;
  invalidate: () => void;
  isCurrent: (token: SteerLoadToken) => boolean;
  isActiveRepo: (repoId: string) => boolean;
}

/**
 * Guards async steering note fetches so delayed responses from a previously
 * selected repository (or an older request for the same repository) can never
 * overwrite the currently selected repository's notes.
 */
export function createSteerLoadGuard(initialRepoId: string): SteerLoadGuard {
  let activeRepoId = initialRepoId;
  let seq = 0;
  return {
    setActiveRepo(repoId: string) {
      if (repoId !== activeRepoId) {
        activeRepoId = repoId;
        seq += 1;
      }
    },
    beginLoad(repoId: string): SteerLoadToken {
      seq += 1;
      return { repoId, seq };
    },
    invalidate() {
      seq += 1;
    },
    isCurrent(token: SteerLoadToken): boolean {
      return token.repoId === activeRepoId && token.seq === seq;
    },
    isActiveRepo(repoId: string): boolean {
      return repoId === activeRepoId;
    },
  };
}

export interface SteerSummary {
  pendingCount: number;
  shownCount: number;
  ackedCount: number;
  unackedCount: number;
}

export function summarizeSteerNotes(notes: readonly SteerNote[]): SteerSummary {
  let pendingCount = 0;
  let shownCount = 0;
  let ackedCount = 0;
  for (const n of notes) {
    if (n.status === "pending") pendingCount += 1;
    else if (n.status === "shown") shownCount += 1;
    else if (n.status === "acked") ackedCount += 1;
  }
  return {
    pendingCount,
    shownCount,
    ackedCount,
    unackedCount: pendingCount + shownCount,
  };
}
