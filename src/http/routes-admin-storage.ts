import path from "node:path";
import { z } from "zod";
import {
  BackupRestoreError,
  inspectStartupJournals,
  listVerifiedBackups,
  lstatOrNull,
} from "../store/backup.ts";
import { inspectDataDirArtifacts } from "../store/database.ts";
import { CURRENT_SCHEMA_VERSION, GMCP_DB_FILENAME } from "../store/schema.ts";
import { json, type AdminV2Context, type RouteMap } from "./admin-v2-shared.ts";
import { BodyTooLargeError, readJsonCapped } from "./request-body.ts";

const mapStorageError = (err: unknown): { status: number; code: string; error: string; retryAfter?: string } => {
  if (err instanceof BackupRestoreError) {
    switch (err.code) {
      case "MAINTENANCE_ACTIVE":
        return { status: 503, code: err.code, error: err.message, retryAfter: "5" };
      case "CONFLICT_JOURNAL":
      case "JOURNAL_INVALID":
      case "LOCK_ERROR":
      case "DRAIN_TIMEOUT":
        return { status: 409, code: err.code, error: err.message };
      case "INVALID_BACKUP":
      case "INTEGRITY_FAILED":
      case "UNSAFE_ARTIFACT":
      case "CONFIG_INVALID":
        return { status: 422, code: err.code, error: err.message };
      default:
        return { status: 500, code: err.code, error: err.message };
    }
  }
  return {
    status: 500,
    code: "INTERNAL_ERROR",
    error: err instanceof Error ? err.message : String(err),
  };
};

const storageErrorResponse = (err: unknown): Response => {
  const mapped = mapStorageError(err);
  return Response.json(
    { ok: false, code: mapped.code, error: mapped.error },
    {
      status: mapped.status,
      ...(mapped.retryAfter ? { headers: { "Retry-After": mapped.retryAfter } } : {}),
    },
  );
};

const storageRestoreSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("backup"),
      generationId: z.string().min(1),
      revokeTokens: z.boolean().default(true),
      confirm: z.literal("RESTORE"),
    })
    .strict(),
  z
    .object({
      kind: z.literal("config_backup"),
      confirm: z.literal("RESTORE_CONFIG"),
    })
    .strict(),
]);

const storageResetSchema = z
  .object({
    confirm: z.literal("FACTORY_RESET"),
  })
  .strict();

export function createAdminStorageRoutes(ctx: AdminV2Context): RouteMap {
  const storageStatus = async (req: Request): Promise<Response> => {
    const denied = await ctx.guardWithRecoveryFallback(req);
    if (denied) return denied;
    const maintenance = ctx.deps.maintenance;
    const dbPath = path.join(ctx.deps.dataDir, GMCP_DB_FILENAME);
    const walPath = `${dbPath}-wal`;
    const dbStat = lstatOrNull(dbPath);
    const walStat = lstatOrNull(walPath);
    const journals = await inspectStartupJournals(ctx.deps.dataDir);
    const artifacts = inspectDataDirArtifacts(ctx.deps.dataDir);
    const telemetry = maintenance?.getMaintenanceStatus() ?? {
      state: "idle" as const,
      activeDbOps: 0,
      sseStreamCount: 0,
      lastDailyBackupMs: 0,
      lastVacuumDurationMs: null,
      hasUnresolvedJournals: false,
      dbOpen: true,
    };

    let backups: Awaited<ReturnType<typeof listVerifiedBackups>> = [];
    let backupsError: string | null = null;
    if (maintenance) {
      try {
        backups = await listVerifiedBackups(ctx.deps.dataDir, maintenance.getLock());
      } catch (err) {
        backupsError = err instanceof Error ? err.message : String(err);
      }
    }

    const openedDb = maintenance?.getDatabase();
    const schemaVersion = openedDb && !openedDb.isClosed ? openedDb.identity.userVersion : null;

    return json({
      ok: true,
      backend: "sqlite",
      dbPath,
      schemaVersion,
      supportedSchemaVersion: CURRENT_SCHEMA_VERSION,
      dbBytes: dbStat?.isFile() ? dbStat.size : 0,
      walBytes: walStat?.isFile() ? walStat.size : 0,
      maintenance: telemetry,
      journals: {
        migrationJournalPresent: journals.migrationJournalPresent,
        restoreJournalPresent: journals.restoreJournalPresent,
        restoreJournalState: journals.restoreJournalState,
        resetJournalPresent: journals.resetJournalPresent,
        resetJournalState: journals.resetJournalState,
      },
      artifacts,
      backups: backups.map((b) => ({
        generationId: b.generationId,
        createdAtIso: b.createdAtIso,
        reason: b.reason,
        dbBytes: b.dbBytes,
        schemaVersion: b.schemaVersion,
        verified: b.verified,
      })),
      ...(backupsError ? { backupsError } : {}),
    });
  };

  const storageBackupCreate = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    if (!ctx.deps.maintenance) {
      return json({ ok: false, error: "Maintenance controller not available" }, 501);
    }
    try {
      const result = await ctx.deps.maintenance.createBackup("manual");
      return json({
        ok: true,
        backup: {
          generationId: result.manifest.generationId,
          createdAtIso: result.manifest.createdAtIso,
          reason: result.manifest.reason,
          dbBytes: result.manifest.dbBytes,
          schemaVersion: result.manifest.schemaVersion,
          verified: true,
        },
        prunedGenerations: result.prunedGenerations,
      });
    } catch (err) {
      return storageErrorResponse(err);
    }
  };

  const storageRestore = async (req: Request): Promise<Response> => {
    const denied = await ctx.guardWithRecoveryFallback(req);
    if (denied) return denied;
    if (!ctx.deps.maintenance) {
      return json({ ok: false, error: "Maintenance controller not available" }, 501);
    }
    let body: unknown;
    try {
      body = await readJsonCapped(req, ctx.deps.config.limits.maxJsonBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return json({ ok: false, code: "BODY_TOO_LARGE", error: "Request body too large" }, 413);
      }
      return json({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }
    const parsed = storageRestoreSchema.safeParse(body);
    if (!parsed.success) {
      return json({ ok: false, code: "INVALID_PAYLOAD", error: "Invalid restore request", issues: parsed.error.issues }, 400);
    }
    try {
      if (parsed.data.kind === "backup") {
        const result = await ctx.deps.maintenance.restoreFromBackup({
          generationId: parsed.data.generationId,
          revokeTokens: parsed.data.revokeTokens,
          reopenAfterCommit: true,
        });
        const rev = ctx.deps.configStore?.getRevision?.();
        if (rev) ctx.deps.events.notifyConfigChanged({ scope: "global", configRevision: rev });
        return json({ ok: true, kind: "backup", result });
      }
      const result = await ctx.deps.maintenance.recoverConfigFromBackup();
      await ctx.deps.onConfigReloaded?.();
      return json({ ok: true, kind: "config_backup", result });
    } catch (err) {
      return storageErrorResponse(err);
    }
  };

  const storageReset = async (req: Request): Promise<Response> => {
    const denied = await ctx.guardWithRecoveryFallback(req);
    if (denied) return denied;
    if (!ctx.deps.maintenance) {
      return json({ ok: false, error: "Maintenance controller not available" }, 501);
    }
    let body: unknown;
    try {
      body = await readJsonCapped(req, ctx.deps.config.limits.maxJsonBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return json({ ok: false, code: "BODY_TOO_LARGE", error: "Request body too large" }, 413);
      }
      return json({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }
    const parsed = storageResetSchema.safeParse(body);
    if (!parsed.success) {
      return json({ ok: false, code: "INVALID_PAYLOAD", error: "Type FACTORY_RESET to confirm.", issues: parsed.error.issues }, 400);
    }
    try {
      const result = await ctx.deps.maintenance.factoryReset({ reopenAfterCommit: true });
      const rev = ctx.deps.configStore?.getRevision?.();
      if (rev) ctx.deps.events.notifyConfigChanged({ scope: "global", configRevision: rev });
      return json({ ok: true, result });
    } catch (err) {
      return storageErrorResponse(err);
    }
  };

  const storageVacuum = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    if (!ctx.deps.maintenance) {
      return json({ ok: false, error: "Maintenance controller not available" }, 501);
    }
    try {
      const result = await ctx.deps.maintenance.runVacuum();
      return json({ ok: true, ...result });
    } catch (err) {
      return storageErrorResponse(err);
    }
  };

  return {
    "/api/admin/storage/status": { GET: storageStatus },
    "/api/admin/storage/backups/create": { POST: storageBackupCreate },
    "/api/admin/storage/restore": { POST: storageRestore },
    "/api/admin/storage/reset": { POST: storageReset },
    "/api/admin/storage/vacuum": { POST: storageVacuum },
  };
}
