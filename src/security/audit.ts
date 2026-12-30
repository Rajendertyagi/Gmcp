export { SqliteAuditLog as AuditLog } from "../store/sqlite/audit.ts";

export interface AuditEntry {
  ts: string;
  requestId: string;
  event: string;
  repoId?: string;
  tool?: string;
  summary?: string;
  ok: boolean;
  durationMs?: number;
  error?: string;
  [key: string]: unknown;
}

export interface AuditQueryFilter {
  repoId?: string;
  tool?: string;
  ok?: boolean;
  q?: string;
  limit?: number;
}

export interface DailyAuditCount {
  date: string;
  ok: number;
  fail: number;
}

export interface DailyAuditCountsResult {
  days: DailyAuditCount[];
  earliestTs: string | null;
  coverageDays: number;
  hasFullCoverage: boolean;
}
