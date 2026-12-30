import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { loadBootstrapConfig } from "../src/store/bootstrap-config.ts";
import { acquireDataDirLock, DataDirLockError, GmcpDatabase } from "../src/store/database.ts";
import {
  ARCHIVE_MANIFEST_FILENAME,
  type ArchiveManifest,
  LegacyMigrationError,
  MIGRATION_ARCHIVE_DIRNAME,
  MIGRATION_JOURNAL_FILENAME,
  type MigrationBoundary,
  migrateLegacyDataDir,
  recoverMigrationJournal,
} from "../src/store/migrate-legacy.ts";
import { GMCP_DB_FILENAME, validateExistingDatabaseReadonly } from "../src/store/schema.ts";
import {
  MANUAL_API_TOKEN_CLIENT_ID,
  SqliteAuditLog,
  SqliteEventBus,
  SqliteGoalsStore,
  SqliteOAuthStore,
  SqliteRepoRegistryStore,
  SqliteSecretsStore,
  SqliteSettingsStore,
  SqliteSnapshotStore,
  SqliteSteerStore,
  SqliteThemeStore,
  SqliteTokenStore,
  validateStoreRecordConsistency,
} from "../src/store/sqlite/index.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "gmcp-34c-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

interface FixtureOptions {
  port?: number;
  omitOptional?: boolean;
  steerV1?: boolean;
  steerOverflow?: boolean;
  includeExpiredEvents?: boolean;
  includeCorruptPrimaryConfig?: boolean;
  omitPrimaryConfigWithBak?: boolean;
  legacyMinimalV1Config?: boolean;
}

async function createLegacyFixture(dataDir: string, opts: FixtureOptions = {}): Promise<{
  port: number;
  adminToken: string;
  authPin: string;
  rawLegacyAccessToken: string;
  rawLegacyRefreshToken: string;
  manualApiToken: string;
  hashedAccessTokenRaw: string;
  hashedRefreshTokenRaw: string;
}> {
  const port = opts.port ?? 19876;
  const adminToken = "gmcp_admin_legacy_exact_0123456789abcdef0123456789abcdef";
  const authPin = "gmcp-pin-legacy-exact-9876543210fedcba";
  const rawLegacyRefreshToken = "rt_legacy_plaintext_refresh_001";
  const rawLegacyAccessToken = "at_legacy_plaintext_access_001";
  const manualApiToken = "at_manual_static_api_token_001";
  const hashedRefreshTokenRaw = "rt_already_hashed_refresh_002";
  const hashedAccessTokenRaw = "at_already_hashed_access_002";

  const now = Date.now();
  const futureExp = now + 7 * 24 * 60 * 60 * 1000;
  const pastExp = now - 60 * 60 * 1000;
  const recentIso = new Date(now - 60_000).toISOString();
  const expiredIso = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();

  await mkdir(dataDir, { recursive: true });

  const configObj = opts.legacyMinimalV1Config
    ? {
        schemaVersion: 1,
        bindHost: "127.0.0.1",
        port,
        activeRepoId: "alpha",
        limits: {
          maxFileReadBytes: 999_999_999, // intentionally above Settings max to prove no clamping
        },
      }
    : {
        ...DEFAULT_CONFIG,
        schemaVersion: 1,
        bindHost: "127.0.0.1",
        port,
        activeRepoId: "alpha",
        defaultProfile: "power",
        allowedRedirectHosts: ["gemini.google.com"], // missing some defaults; merged on runtime read
        limits: {
          ...DEFAULT_CONFIG.limits,
          eventRetentionDays: 7,
          maxFileReadBytes: 500_000_000,
        },
      };

  const configJson = `${JSON.stringify(configObj, null, 2)}\n`;
  if (opts.includeCorruptPrimaryConfig) {
    await writeFile(path.join(dataDir, "config.json"), "{corrupt json", "utf8");
    await writeFile(path.join(dataDir, "config.json.bak"), configJson, "utf8");
  } else if (opts.omitPrimaryConfigWithBak) {
    await writeFile(path.join(dataDir, "config.json.bak"), configJson, "utf8");
  } else {
    await writeFile(path.join(dataDir, "config.json"), configJson, "utf8");
    await writeFile(path.join(dataDir, "config.json.bak"), configJson, "utf8");
  }

  const reposObj = {
    schemaVersion: 1,
    repos: [
      {
        id: "alpha",
        name: "Alpha Repo",
        path: path.join(dataDir, "fake-alpha"),
        enabled: true,
        profile: "power",
        allowWrite: true,
        allowShell: true,
      },
      {
        id: "beta",
        name: "Beta Repo",
        path: path.join(dataDir, "fake-beta"),
        enabled: true,
        profile: "readonly",
        allowWrite: false,
        allowShell: false,
      },
    ],
  };
  await writeFile(path.join(dataDir, "repos.json"), JSON.stringify(reposObj, null, 2), "utf8");

  const oauthObj = {
    schemaVersion: 1,
    clients: {
      "client-gemini": {
        secret: "sec-gemini-001",
        redirectUris: ["https://gemini.google.com/callback"],
        createdAt: now - 10_000,
        authorizedAt: now - 5_000,
        clientName: "Gemini",
        tokenEndpointAuthMethod: "client_secret_post",
      },
      "client-public": {
        secret: "",
        redirectUris: ["http://127.0.0.1:4321/cb"],
        createdAt: now - 20_000,
        tokenEndpointAuthMethod: "none",
      },
    },
  };
  await writeFile(path.join(dataDir, "oauth.json"), JSON.stringify(oauthObj, null, 2), "utf8");

  const hashedRefreshKey = sha256Hex(hashedRefreshTokenRaw);
  const hashedAccessKey = sha256Hex(hashedAccessTokenRaw);
  const expiredAccessKey = sha256Hex("at_expired_legacy_token");

  const tokensObj = {
    schemaVersion: 1,
    adminToken,
    refreshTokens: {
      [rawLegacyRefreshToken]: {
        clientId: "client-gemini",
        repoId: null,
        readOnly: false,
        resource: "https://example.ts.net/mcp",
        expiresAt: futureExp,
      },
      [hashedRefreshKey]: {
        clientId: "client-public",
        repoId: "alpha",
        readOnly: true,
        resource: "https://example.ts.net/mcp/alpha/ro",
        expiresAt: futureExp,
      },
    },
    accessTokens: {
      [rawLegacyAccessToken]: {
        clientId: "client-gemini",
        repoId: null,
        readOnly: false,
        resource: "https://example.ts.net/mcp",
        expiresAt: futureExp,
        refreshTokenId: rawLegacyRefreshToken,
      },
      [hashedAccessKey]: {
        clientId: "client-public",
        repoId: "alpha",
        readOnly: true,
        resource: "https://example.ts.net/mcp/alpha/ro",
        expiresAt: futureExp,
        refreshTokenId: hashedRefreshKey,
      },
      [sha256Hex(manualApiToken)]: {
        clientId: MANUAL_API_TOKEN_CLIENT_ID,
        repoId: "alpha",
        readOnly: false,
        resource: null,
        expiresAt: futureExp,
        refreshTokenId: "",
      },
      [expiredAccessKey]: {
        clientId: "client-gemini",
        repoId: "beta",
        readOnly: true,
        resource: null,
        expiresAt: pastExp,
        refreshTokenId: hashedRefreshKey,
      },
    },
  };
  await writeFile(path.join(dataDir, "tokens.json"), JSON.stringify(tokensObj, null, 2), "utf8");
  await writeFile(path.join(dataDir, "auth_pin.txt"), `${authPin}\n`, "utf8");

  if (!opts.omitOptional) {
    // Goals
    const goalsObj = {
      schemaVersion: 1,
      repos: {
        alpha: [
          {
            id: "goal-2",
            repoId: "alpha",
            title: "Second goal (newest first)",
            note: "detail 2",
            status: "open",
            revision: 2,
            createdAt: recentIso,
            updatedAt: recentIso,
          },
          {
            id: "goal-1",
            repoId: "alpha",
            title: "First goal",
            note: "detail 1",
            status: "completed",
            revision: 3,
            createdAt: recentIso,
            updatedAt: recentIso,
            completedAt: recentIso,
          },
        ],
      },
    };
    await writeFile(path.join(dataDir, "goals.json"), JSON.stringify(goalsObj, null, 2), "utf8");

    // Steer (v1 or v2 with optional overflow >20 unacked and >50 total)
    if (opts.steerV1) {
      const steerV1 = {
        schemaVersion: 1,
        repos: {
          alpha: [
            {
              id: "st-v1-1",
              repoId: "alpha",
              text: "Queued legacy note",
              status: "queued",
              createdAt: recentIso,
            },
            {
              id: "st-v1-2",
              repoId: "alpha",
              text: "Delivered legacy note",
              status: "delivered",
              createdAt: recentIso,
              deliveredAt: recentIso,
              deliveredVia: "run_cmd",
            },
          ],
        },
      };
      await writeFile(path.join(dataDir, "steer.json"), JSON.stringify(steerV1, null, 2), "utf8");
    } else if (opts.steerOverflow) {
      const notes = [];
      for (let i = 0; i < 25; i++) {
        notes.push({
          id: `st-unacked-${i}`,
          repoId: "alpha",
          text: `Unacked overflow note ${i}`,
          status: i % 2 === 0 ? "pending" : "shown",
          createdAt: recentIso,
          shownCount: i % 2 === 0 ? 0 : 1,
          ...(i % 2 === 0 ? {} : { lastShownAt: recentIso, lastShownVia: "fs_read_batch" }),
        });
      }
      for (let i = 0; i < 35; i++) {
        notes.push({
          id: `st-acked-${i}`,
          repoId: "alpha",
          text: `Acked overflow note ${i}`,
          status: "acked",
          createdAt: recentIso,
          shownCount: 1,
          lastShownAt: recentIso,
          ackedAt: recentIso,
        });
      }
      await writeFile(
        path.join(dataDir, "steer.json"),
        JSON.stringify({ schemaVersion: 2, repos: { alpha: notes } }, null, 2),
        "utf8",
      );
    }

    // Theme
    await writeFile(
      path.join(dataDir, "theme.json"),
      JSON.stringify({ light: { "--accent": "#112233" }, dark: { "--accent": "#aabbcc" }, updatedAt: recentIso }),
      "utf8",
    );

    // Audit generations: audit.1.jsonl (gen 0) and audit.jsonl (gen 1)
    const audit1Lines = [
      JSON.stringify({
        ts: recentIso,
        requestId: "req-g0-1",
        event: "tool_call",
        repoId: "alpha",
        tool: "fs_read_batch",
        summary: "Read README.md",
        ok: true,
        durationMs: 12,
      }),
      JSON.stringify({
        ts: recentIso,
        requestId: "req-g0-2",
        event: "admin_action",
        ok: true,
      }),
    ];
    const audit0Lines = [
      JSON.stringify({
        ts: recentIso,
        requestId: "req-g1-1",
        event: "tool_call",
        repoId: "beta",
        tool: "git_status",
        summary: "Check status",
        ok: false,
        durationMs: 33,
        error: "not a git repo",
      }),
    ];
    await writeFile(path.join(dataDir, "audit.1.jsonl"), `${audit1Lines.join("\n")}\n`, "utf8");
    await writeFile(path.join(dataDir, "audit.jsonl"), `${audit0Lines.join("\n")}\n`, "utf8");

    // Events history (fresh + optionally expired to verify zero pruning during migration)
    const outputsAlpha = [
      {
        id: "out-fresh-1",
        requestId: "req-out-1",
        repoId: "alpha",
        command: "bun test",
        cwd: ".",
        exitCode: 0,
        timedOut: false,
        overflow: false,
        stdout: "ok",
        stderr: "",
        durationMs: 50,
        ts: recentIso,
      },
    ];
    if (opts.includeExpiredEvents) {
      outputsAlpha.push({
        id: "out-expired-1",
        requestId: "req-out-old",
        repoId: "alpha",
        command: "old cmd",
        cwd: ".",
        exitCode: 0,
        timedOut: false,
        overflow: false,
        stdout: "old output",
        stderr: "",
        durationMs: 10,
        ts: expiredIso,
      });
    }
    const diffsAlpha = [
      {
        id: "diff-fresh-1",
        requestId: "req-diff-1",
        repoId: "alpha",
        path: "src/app.ts",
        action: "edit",
        diff: "+hello",
        snapshotId: "snap_bom_crlf",
        bytes: 6,
        ts: recentIso,
      },
    ];
    await writeFile(
      path.join(dataDir, "events_history.json"),
      JSON.stringify({ outputs: { alpha: outputsAlpha }, diffs: { alpha: diffsAlpha } }, null, 2),
      "utf8",
    );

    // Snapshots: BOM+CRLF text, empty existing file, absent file (existed: false), and orphaned removed repo `gmcptest`
    await mkdir(path.join(dataDir, "snapshots", "alpha"), { recursive: true });
    await mkdir(path.join(dataDir, "snapshots", "gmcptest"), { recursive: true });
    await writeFile(
      path.join(dataDir, "snapshots", "alpha", "snap_bom_crlf.json"),
      JSON.stringify({
        id: "snap_bom_crlf",
        repoId: "alpha",
        relPath: "src/app.ts",
        existed: true,
        originalContent: "\uFEFFline1\r\nline2\r\n",
        createdAt: recentIso,
      }),
      "utf8",
    );
    await writeFile(
      path.join(dataDir, "snapshots", "alpha", "snap_empty_file.json"),
      JSON.stringify({
        id: "snap_empty_file",
        repoId: "alpha",
        relPath: "empty.txt",
        existed: true,
        originalContent: "",
        createdAt: recentIso,
      }),
      "utf8",
    );
    await writeFile(
      path.join(dataDir, "snapshots", "alpha", "snap_absent_file.json"),
      JSON.stringify({
        id: "snap_absent_file",
        repoId: "alpha",
        relPath: "new.txt",
        existed: false,
        originalContent: "",
        createdAt: recentIso,
      }),
      "utf8",
    );
    await writeFile(
      path.join(dataDir, "snapshots", "gmcptest", "snap_orphan_1.json"),
      JSON.stringify({
        id: "snap_orphan_1",
        repoId: "gmcptest",
        relPath: "orphan.md",
        existed: true,
        originalContent: "orphaned snapshot content",
        createdAt: recentIso,
      }),
      "utf8",
    );
  }

  return {
    port,
    adminToken,
    authPin,
    rawLegacyAccessToken,
    rawLegacyRefreshToken,
    manualApiToken,
    hashedAccessTokenRaw,
    hashedRefreshTokenRaw,
  };
}

describe("Package 34-C — Offline Legacy Migration", () => {
  test("quiesce & lock refusal: rejects unconfirmed quiesce, live /health server, and held .gmcp.lock", async () => {
    const dataDir = await makeTempDir();
    await createLegacyFixture(dataDir, { omitOptional: true });

    // 1. Unconfirmed quiesce
    await expect(
      migrateLegacyDataDir({
        dataDir,
        quiesceConfirmed: false,
        healthProbeFn: async () => false,
      }),
    ).rejects.toThrow(LegacyMigrationError);

    // 2. Live /health endpoint responding
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/health") {
          return Response.json({ ok: true, service: "gmcp" });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      let caught: unknown;
      try {
        await migrateLegacyDataDir({
          dataDir,
          quiesceConfirmed: true,
          healthProbeHosts: [{ host: "127.0.0.1", port: server.port! }],
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(LegacyMigrationError);
      expect((caught as LegacyMigrationError).code).toBe("LEGACY_SERVER_RUNNING");
    } finally {
      server.stop(true);
    }

    // 3. Held .gmcp.lock
    const lock = acquireDataDirLock(dataDir);
    try {
      await expect(
        migrateLegacyDataDir({
          dataDir,
          quiesceConfirmed: true,
          healthProbeFn: async () => false,
        }),
      ).rejects.toThrow(DataDirLockError);
    } finally {
      lock.release();
    }
  });

  test("strict inventory & validation: rejects missing required files, stray snapshot files, malformed audit lines, and hash collisions", async () => {
    // Missing auth_pin.txt
    const dir1 = await makeTempDir();
    await createLegacyFixture(dir1, { omitOptional: true });
    await rm(path.join(dir1, "auth_pin.txt"));
    try {
      await migrateLegacyDataDir({ dataDir: dir1, quiesceConfirmed: true, healthProbeFn: async () => false });
      expect.unreachable("should fail on missing auth_pin.txt");
    } catch (err) {
      expect(err).toBeInstanceOf(LegacyMigrationError);
      expect((err as LegacyMigrationError).code).toBe("MISSING_REQUIRED_FILE");
    }

    // Stray file in snapshots/<repoId>/
    const dir2 = await makeTempDir();
    await createLegacyFixture(dir2);
    await writeFile(path.join(dir2, "snapshots", "alpha", "stray.tmp"), "junk", "utf8");
    try {
      await migrateLegacyDataDir({ dataDir: dir2, quiesceConfirmed: true, healthProbeFn: async () => false });
      expect.unreachable("should fail on stray .tmp in snapshots/");
    } catch (err) {
      expect(err).toBeInstanceOf(LegacyMigrationError);
      expect((err as LegacyMigrationError).code).toBe("VALIDATION_FAILED");
    }

    // Malformed audit.jsonl line (zero silent skips)
    const dir3 = await makeTempDir();
    await createLegacyFixture(dir3);
    await writeFile(path.join(dir3, "audit.jsonl"), '{"ts":"2026-01-01T00:00:00.000Z","requestId":"r1"}\n{broken\n', "utf8");
    try {
      await migrateLegacyDataDir({ dataDir: dir3, quiesceConfirmed: true, healthProbeFn: async () => false });
      expect.unreachable("should fail on malformed audit.jsonl");
    } catch (err) {
      expect(err).toBeInstanceOf(LegacyMigrationError);
      expect((err as LegacyMigrationError).code).toBe("VALIDATION_FAILED");
    }

    // Token hash collision with differing payloads
    const dir4 = await makeTempDir();
    await createLegacyFixture(dir4, { omitOptional: true });
    const rawKey = "at_collision_token";
    const hashedKey = sha256Hex(rawKey);
    await writeFile(
      path.join(dir4, "tokens.json"),
      JSON.stringify({
        schemaVersion: 1,
        adminToken: "admin-ok",
        refreshTokens: {},
        accessTokens: {
          [rawKey]: {
            clientId: MANUAL_API_TOKEN_CLIENT_ID,
            repoId: "alpha",
            readOnly: false,
            resource: null,
            expiresAt: Date.now() + 10_000,
            refreshTokenId: "",
          },
          [hashedKey]: {
            clientId: MANUAL_API_TOKEN_CLIENT_ID,
            repoId: "beta",
            readOnly: true,
            resource: null,
            expiresAt: Date.now() + 10_000,
            refreshTokenId: "",
          },
        },
      }),
      "utf8",
    );
    try {
      await migrateLegacyDataDir({ dataDir: dir4, quiesceConfirmed: true, healthProbeFn: async () => false });
      expect.unreachable("should reject hash collision with differing payloads");
    } catch (err) {
      expect(err).toBeInstanceOf(LegacyMigrationError);
      expect((err as LegacyMigrationError).code).toBe("VALIDATION_FAILED");
    }
  });

  test("recovers from valid .bak when primary config.json is corrupt OR absent, and preserves older minimal v1 config without clamping", async () => {
    // Case A: primary config.json corrupt, .bak valid
    const dirCorrupt = await makeTempDir();
    await createLegacyFixture(dirCorrupt, {
      omitOptional: true,
      includeCorruptPrimaryConfig: true,
      legacyMinimalV1Config: true,
    });
    const reportA = await migrateLegacyDataDir({
      dataDir: dirCorrupt,
      quiesceConfirmed: true,
      healthProbeFn: async () => false,
    });
    expect(reportA.recoveredFromBak).toContain("config.json");
    expect(reportA.absentOptionalFiles).toContain("steer.json");
    expect(reportA.absentOptionalFiles).toContain("snapshots");

    // Verify large limit was NOT clamped in SQLite settings
    const dbA = GmcpDatabase.open({ dataDir: dirCorrupt, mode: "existing", registerMemoryPressure: false });
    try {
      const settings = new SqliteSettingsStore(dbA).getRuntimeSettings();
      expect(settings.limits.maxFileReadBytes).toBe(999_999_999);
    } finally {
      dbA.close();
    }

    // Case B: primary config.json absent (originalConfigSha256 === null), .bak valid
    const dirAbsent = await makeTempDir();
    await createLegacyFixture(dirAbsent, {
      omitOptional: true,
      omitPrimaryConfigWithBak: true,
    });
    const reportB = await migrateLegacyDataDir({
      dataDir: dirAbsent,
      quiesceConfirmed: true,
      healthProbeFn: async () => false,
    });
    expect(reportB.recoveredFromBak).toContain("config.json");
    const bootB = await loadBootstrapConfig(dirAbsent, {});
    expect(bootB.recoveredFromBackup).toBe(false);
    expect(bootB.fileConfig).toEqual({ schemaVersion: 1, bindHost: "127.0.0.1", port: 19876 });
  });

  test("full fixture migration preserves auth, unhashed tokens, steering overflow, snapshots (BOM/empty/NULL/orphan), audit generations, expired events (scratch Tier 3), and dual bootstrap config", async () => {
    const dataDir = await makeTempDir();
    const fx = await createLegacyFixture(dataDir, {
      steerOverflow: true,
      includeExpiredEvents: true,
    });

    const report = await migrateLegacyDataDir({
      dataDir,
      quiesceConfirmed: true,
      healthProbeFn: async () => false,
    });

    expect(report.recoveredFromJournal).toBe(false);
    expect(report.counts.repositories).toBe(2);
    expect(report.counts.oauthClients).toBe(2);
    expect(report.counts.refreshTokens).toBe(2);
    expect(report.counts.accessTokens).toBe(4);
    expect(report.counts.goals).toBe(2);
    expect(report.counts.steerNotes).toBe(60); // 25 unacked + 35 acked preserved with zero pruning!
    expect(report.counts.snapshots).toBe(4); // including orphaned gmcptest!
    expect(report.counts.auditEvents).toBe(3); // 2 in gen 0 + 1 in gen 1
    expect(report.counts.auditDerivedToolEvents).toBe(2); // deterministic audit:gen0:line0 + audit:gen1:line0
    expect(report.counts.events).toBe(5); // 2 outputs (1 fresh + 1 expired) + 1 diff + 2 audit-derived tool events
    expect(existsSync(path.join(dataDir, MIGRATION_JOURNAL_FILENAME))).toBe(false);

    // 1. Archive manifest & immutable archive hashes verified
    const manifestPath = path.join(dataDir, MIGRATION_ARCHIVE_DIRNAME, ARCHIVE_MANIFEST_FILENAME);
    const manifestRaw = await readFile(manifestPath, "utf8");
    expect(sha256Hex(manifestRaw)).toBe(report.archiveManifestSha256);
    const manifest = JSON.parse(manifestRaw) as ArchiveManifest;
    for (const entry of manifest.entries) {
      if (entry.status !== "present") continue;
      const archivedBytes = await readFile(path.join(dataDir, MIGRATION_ARCHIVE_DIRNAME, entry.path));
      expect(sha256Hex(archivedBytes)).toBe(entry.sha256!);
    }

    // 2. Both config.json and config.json.bak are identical strict minimal bootstrap configs
    const cfgRaw = await readFile(path.join(dataDir, "config.json"), "utf8");
    const bakRaw = await readFile(path.join(dataDir, "config.json.bak"), "utf8");
    expect(cfgRaw).toBe(bakRaw);
    expect(sha256Hex(cfgRaw)).toBe(report.bootstrapConfigSha256);
    const loadedBoot = await loadBootstrapConfig(dataDir, {});
    expect(loadedBoot.fileConfig).toEqual({ schemaVersion: 1, bindHost: "127.0.0.1", port: fx.port });

    // 3. Independent DB verification
    const dbPath = path.join(dataDir, GMCP_DB_FILENAME);
    validateExistingDatabaseReadonly(dbPath);
    const db = GmcpDatabase.open({ dataDir, mode: "existing", registerMemoryPressure: false });
    try {
      expect(validateStoreRecordConsistency(db).ok).toBe(true);

      // Expired output event MUST still be present in raw SQL `events` table
      // (proving Tier 3 runtime parity ran on a scratch DB and did not mutate staging DB!)
      const rawExpired = db.raw
        .query<{ id: string }, [string]>("SELECT id FROM events WHERE kind = 'output' AND id = ?")
        .get("out-expired-1");
      expect(rawExpired?.id).toBe("out-expired-1");

      // Deterministic audit-derived tool events
      const toolRows = db.raw
        .query<{ id: string }, []>("SELECT id FROM events WHERE kind = 'tool' ORDER BY id ASC")
        .all();
      expect(toolRows.map((r) => r.id)).toEqual(["audit:gen0:line0", "audit:gen1:line0"]);

      // Secrets exact match
      const secrets = new SqliteSecretsStore(db);
      expect(await secrets.validateAdminToken(fx.adminToken)).toBe(true);
      expect(secrets.getSecret("auth_pin")).toBe(fx.authPin);

      // Legacy unhashed access & refresh tokens work via SHA-256 lookup + non-rotating refresh!
      const tokenStore = new SqliteTokenStore(db);
      await tokenStore.load();
      const valRes = await tokenStore.validateAccessToken(fx.rawLegacyAccessToken, {
        repoId: null,
        readOnlyRoute: false,
      });
      expect(valRes.ok).toBe(true);
      if (valRes.ok) {
        expect(valRes.record.refreshTokenId).toBe(sha256Hex(fx.rawLegacyRefreshToken));
      }
      const manualRes = await tokenStore.validateAccessToken(fx.manualApiToken, {
        repoId: "alpha",
        readOnlyRoute: false,
      });
      expect(manualRes.ok).toBe(true);
      const refreshRes = await tokenStore.refreshAccessToken(fx.rawLegacyRefreshToken);
      expect(refreshRes).not.toBeNull();
      expect(refreshRes!.refreshToken).toBe(fx.rawLegacyRefreshToken); // non-rotating preserved!

      // Steering overflow >20 unacked and >50 total preserved
      const steerStore = new SqliteSteerStore(db);
      await steerStore.load();
      const steerList = await steerStore.list("alpha");
      expect(steerList.notes.length).toBe(60);
      expect(steerList.unackedCount).toBe(25);
      expect(steerList.ackedCount).toBe(35);

      // Snapshots: BOM+CRLF, empty existing BLOB, absent NULL, orphaned gmcptest
      const snapStore = new SqliteSnapshotStore(db);
      const bomSnap = await snapStore.get("alpha", "snap_bom_crlf");
      expect(bomSnap?.originalContent).toBe("\uFEFFline1\r\nline2\r\n");
      const emptySnap = await snapStore.get("alpha", "snap_empty_file");
      expect(emptySnap?.existed).toBe(true);
      expect(emptySnap?.originalContent).toBe("");
      const absentSnap = await snapStore.get("alpha", "snap_absent_file");
      expect(absentSnap?.existed).toBe(false);
      expect(absentSnap?.originalContent).toBe("");
      const orphanSnap = await snapStore.get("gmcptest", "snap_orphan_1");
      expect(orphanSnap?.originalContent).toBe("orphaned snapshot content");

      // Audit generations
      const auditLog = new SqliteAuditLog(db, () => 10 * 1024 * 1024);
      const gen1Entries = await auditLog.query({ limit: 50 });
      expect(gen1Entries.length).toBe(1);
      expect(gen1Entries[0]!.requestId).toBe("req-g1-1");
      const daily = await auditLog.dailyCounts(31, 0);
      expect(daily.days.reduce((a, d) => a + d.ok + d.fail, 0)).toBe(3);

      // Goals, Repos, Theme, OAuth, EventBus
      const goalsStore = new SqliteGoalsStore(db);
      expect((await goalsStore.list("alpha")).goals.map((g) => g.id)).toEqual(["goal-2", "goal-1"]);
      const repoStore = new SqliteRepoRegistryStore(db);
      const loadedReg = await repoStore.load();
      expect(loadedReg.repos.map((r) => r.id)).toEqual(["alpha", "beta"]);
      const themeStore = new SqliteThemeStore(db);
      expect(themeStore.get().light["--accent"]).toBe("#112233");
      const oauthStore = new SqliteOAuthStore(db);
      await oauthStore.load();
      expect((await oauthStore.listClients()).length).toBe(2);
      const eventBus = new SqliteEventBus(db);
      expect(eventBus.getGlobalSnapshot().meta.totals.outputs).toBe(1); // expired hidden from runtime DTOs
    } finally {
      db.close();
    }
  });

  test("migrates WP2 steer.json v1 (queued -> pending, delivered -> shown, never acked)", async () => {
    const dataDir = await makeTempDir();
    await createLegacyFixture(dataDir, { steerV1: true });
    await migrateLegacyDataDir({ dataDir, quiesceConfirmed: true, healthProbeFn: async () => false });

    const db = GmcpDatabase.open({ dataDir, mode: "existing", registerMemoryPressure: false });
    try {
      const steerStore = new SqliteSteerStore(db);
      await steerStore.load();
      const res = await steerStore.list("alpha");
      expect(res.notes.length).toBe(2);
      expect(res.notes[0]!.status).toBe("pending");
      expect(res.notes[0]!.shownCount).toBe(0);
      expect(res.notes[1]!.status).toBe("shown");
      expect(res.notes[1]!.shownCount).toBe(1);
      expect(res.notes[1]!.lastShownVia).toBe("run_cmd");
      expect(res.ackedCount).toBe(0);
    } finally {
      db.close();
    }
  });

  test("aborts DB publication if verified WAL TRUNCATE checkpoint reports busy !== 0 or log !== checkpointed", async () => {
    const dataDir = await makeTempDir();
    await createLegacyFixture(dataDir, { omitOptional: true });
    const origConfigHash = sha256Hex(await readFile(path.join(dataDir, "config.json")));

    let caught: unknown;
    try {
      await migrateLegacyDataDir({
        dataDir,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
        testHooks: {
          overrideCheckpoint: () => ({ busy: 1, log: 4, checkpointed: 2 }),
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(LegacyMigrationError);
    expect((caught as LegacyMigrationError).code).toBe("CHECKPOINT_FAILED");
    expect(existsSync(path.join(dataDir, GMCP_DB_FILENAME))).toBe(false);
    expect(existsSync(path.join(dataDir, MIGRATION_JOURNAL_FILENAME))).toBe(false);
    expect(sha256Hex(await readFile(path.join(dataDir, "config.json")))).toBe(origConfigHash);
  });

  test("Clarification #1: rejects unknown external changes to config.json.bak or config.json during publication/recovery without overwriting", async () => {
    // 1. Tamper with config.json.bak after db_published
    const dirBak = await makeTempDir();
    await createLegacyFixture(dirBak, { omitOptional: true });
    await expect(
      migrateLegacyDataDir({
        dataDir: dirBak,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
        testHooks: {
          onBoundary(b) {
            if (b === "after_db_published_before_config_bak_publish") {
              throw new Error("INJECTED_STOP");
            }
          },
        },
      }),
    ).rejects.toThrow("INJECTED_STOP");

    const unknownBakContent = '{"tampered":"bak"}\n';
    await writeFile(path.join(dirBak, "config.json.bak"), unknownBakContent, "utf8");

    let caughtBak: unknown;
    try {
      await recoverMigrationJournal({ dataDir: dirBak, quiesceConfirmed: true, healthProbeFn: async () => false });
    } catch (err) {
      caughtBak = err;
    }
    expect(caughtBak).toBeInstanceOf(LegacyMigrationError);
    expect((caughtBak as LegacyMigrationError).code).toBe("UNKNOWN_ARTIFACT");
    expect(await readFile(path.join(dirBak, "config.json.bak"), "utf8")).toBe(unknownBakContent);

    // 2. Tamper with config.json after config_bak_published
    const dirCfg = await makeTempDir();
    await createLegacyFixture(dirCfg, { omitOptional: true });
    await expect(
      migrateLegacyDataDir({
        dataDir: dirCfg,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
        testHooks: {
          onBoundary(b) {
            if (b === "after_config_bak_published_before_config_publish") {
              throw new Error("INJECTED_STOP");
            }
          },
        },
      }),
    ).rejects.toThrow("INJECTED_STOP");

    const unknownCfgContent = '{"tampered":"primary"}\n';
    await writeFile(path.join(dirCfg, "config.json"), unknownCfgContent, "utf8");

    let caughtCfg: unknown;
    try {
      await recoverMigrationJournal({ dataDir: dirCfg, quiesceConfirmed: true, healthProbeFn: async () => false });
    } catch (err) {
      caughtCfg = err;
    }
    expect(caughtCfg).toBeInstanceOf(LegacyMigrationError);
    expect((caughtCfg as LegacyMigrationError).code).toBe("UNKNOWN_ARTIFACT");
    expect(await readFile(path.join(dirCfg, "config.json"), "utf8")).toBe(unknownCfgContent);
  });

  test("rejects unknown pre-existing gmcp.sqlite during staging_verified recovery without overwriting", async () => {
    const dataDir = await makeTempDir();
    await createLegacyFixture(dataDir, { omitOptional: true });

    await expect(
      migrateLegacyDataDir({
        dataDir,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
        testHooks: {
          onBoundary(b) {
            if (b === "after_staging_verified_before_db_rename") {
              throw new Error("INJECTED_STOP");
            }
          },
        },
      }),
    ).rejects.toThrow("INJECTED_STOP");

    const unknownDbBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    await writeFile(path.join(dataDir, GMCP_DB_FILENAME), unknownDbBytes);

    let caught: unknown;
    try {
      await recoverMigrationJournal({ dataDir, quiesceConfirmed: true, healthProbeFn: async () => false });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LegacyMigrationError);
    expect((caught as LegacyMigrationError).code).toBe("UNKNOWN_ARTIFACT");
    expect(await readFile(path.join(dataDir, GMCP_DB_FILENAME))).toEqual(Buffer.from(unknownDbBytes));
  });

  test("real child-process termination matrix at EVERY publication boundary (including committed before journal removal) & repeated crash mid-recovery", async () => {
    const repoRoot = path.resolve(import.meta.dir, "..");
    const runnerCode = `
      import { migrateLegacyDataDir } from ${JSON.stringify(path.join(repoRoot, "src/store/migrate-legacy.ts"))};
      const dataDir = process.env.TEST_DATA_DIR;
      const killBoundary = process.env.TEST_KILL_BOUNDARY;
      await migrateLegacyDataDir({
        dataDir,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
        testHooks: {
          onBoundary(b) {
            if (b === killBoundary) {
              process.exit(99);
            }
          },
        },
      });
    `;

    const preJournalBoundaries: MigrationBoundary[] = [
      "after_archive_before_staging",
      "during_staging_import",
    ];
    for (const boundary of preJournalBoundaries) {
      const dataDir = await makeTempDir(`gmcp-kill-${boundary}-`);
      await createLegacyFixture(dataDir, { omitOptional: true });
      const origCfgHash = sha256Hex(await readFile(path.join(dataDir, "config.json")));

      const proc = Bun.spawn([process.execPath, "-e", runnerCode], {
        env: { ...process.env, TEST_DATA_DIR: dataDir, TEST_KILL_BOUNDARY: boundary },
        stdout: "pipe",
        stderr: "pipe",
      });
      const exitCode = await proc.exited;
      expect(exitCode).toBe(99);

      // Live targets untouched; no journal written
      expect(existsSync(path.join(dataDir, GMCP_DB_FILENAME))).toBe(false);
      expect(existsSync(path.join(dataDir, MIGRATION_JOURNAL_FILENAME))).toBe(false);
      expect(sha256Hex(await readFile(path.join(dataDir, "config.json")))).toBe(origCfgHash);

      // Subsequent retry detects pre-existing migration-archive without journal and aborts cleanly
      let caught: unknown;
      try {
        await migrateLegacyDataDir({ dataDir, quiesceConfirmed: true, healthProbeFn: async () => false });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(LegacyMigrationError);
      expect((caught as LegacyMigrationError).code).toBe("PREEXISTING_ARTIFACT");
    }

    // All journaled publication boundaries including Clarification #2 (after_committed_journal_before_journal_remove)
    const journalBoundaries: MigrationBoundary[] = [
      "after_staging_verified_before_db_rename",
      "after_db_rename_before_db_published_journal",
      "after_db_published_before_config_bak_publish",
      "after_config_bak_publish_before_config_bak_published_journal",
      "after_config_bak_published_before_config_publish",
      "after_config_publish_before_config_published_journal",
      "after_config_published_before_committed_journal",
      "after_committed_journal_before_journal_remove",
    ];

    for (const boundary of journalBoundaries) {
      const dataDir = await makeTempDir(`gmcp-kill-${boundary}-`);
      await createLegacyFixture(dataDir);

      const proc = Bun.spawn([process.execPath, "-e", runnerCode], {
        env: { ...process.env, TEST_DATA_DIR: dataDir, TEST_KILL_BOUNDARY: boundary },
        stdout: "pipe",
        stderr: "pipe",
      });
      const exitCode = await proc.exited;
      expect(exitCode).toBe(99);
      expect(existsSync(path.join(dataDir, MIGRATION_JOURNAL_FILENAME))).toBe(true);

      // Deterministic recovery converges to committed state
      const recovered = await migrateLegacyDataDir({
        dataDir,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
      });
      expect(recovered.recoveredFromJournal).toBe(true);
      expect(existsSync(path.join(dataDir, MIGRATION_JOURNAL_FILENAME))).toBe(false);
      validateExistingDatabaseReadonly(path.join(dataDir, GMCP_DB_FILENAME));
      const boot = await loadBootstrapConfig(dataDir, {});
      expect(boot.recoveredFromBackup).toBe(false);
      expect(boot.fileConfig.port).toBe(19876);
    }

    // Repeated crashes mid-recovery across 3 consecutive process kills
    const multiDir = await makeTempDir("gmcp-kill-multi-");
    await createLegacyFixture(multiDir);
    for (const b of [
      "after_staging_verified_before_db_rename",
      "after_config_bak_published_before_config_publish",
      "after_committed_journal_before_journal_remove",
    ] as MigrationBoundary[]) {
      const proc = Bun.spawn([process.execPath, "-e", runnerCode], {
        env: { ...process.env, TEST_DATA_DIR: multiDir, TEST_KILL_BOUNDARY: b },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await proc.exited).toBe(99);
      expect(existsSync(path.join(multiDir, MIGRATION_JOURNAL_FILENAME))).toBe(true);
    }
    const finalReport = await recoverMigrationJournal({
      dataDir: multiDir,
      quiesceConfirmed: true,
      healthProbeFn: async () => false,
    });
    expect(finalReport.recoveredFromJournal).toBe(true);
    expect(existsSync(path.join(multiDir, MIGRATION_JOURNAL_FILENAME))).toBe(false);
    validateExistingDatabaseReadonly(path.join(multiDir, GMCP_DB_FILENAME));
  }, 60_000);

  test("regression: large audit.jsonl (> 2,000 lines & > 512 KiB) passes Tier 1-3 parity without false query/tail cap failure", async () => {
    const dataDir = await makeTempDir("gmcp-large-audit-");
    await createLegacyFixture(dataDir, { omitOptional: true });

    const nowIso = new Date(Date.now() - 60_000).toISOString();
    const pad = "x".repeat(260);
    const lines: string[] = [];
    for (let i = 0; i < 2_250; i++) {
      lines.push(
        JSON.stringify({
          ts: nowIso,
          requestId: `req-large-${i}`,
          event: "tool_call",
          repoId: "alpha",
          tool: "fs_read_batch",
          summary: `entry-${i}-${pad}`,
          ok: i % 10 !== 0,
          durationMs: 5,
        }),
      );
    }
    const auditBody = `${lines.join("\n")}\n`;
    expect(Buffer.byteLength(auditBody, "utf8")).toBeGreaterThan(700_000);
    await writeFile(path.join(dataDir, "audit.jsonl"), auditBody, "utf8");

    const report = await migrateLegacyDataDir({
      dataDir,
      quiesceConfirmed: true,
      healthProbeFn: async () => false,
    });
    expect(report.counts.auditEvents).toBe(2_250);
    expect(report.counts.auditDerivedToolEvents).toBe(2_250);
  });

  test("regression: rejects duplicate goal IDs, mismatched repoId, dual-corrupt config, and orphan staging/journal artifacts", async () => {
    // 1. Duplicate goal ID
    const dirDup = await makeTempDir();
    await createLegacyFixture(dirDup, { omitOptional: true });
    const nowIso = new Date().toISOString();
    await writeFile(
      path.join(dirDup, "goals.json"),
      JSON.stringify({
        schemaVersion: 1,
        repos: {
          alpha: [
            { id: "g-dup", repoId: "alpha", title: "A", note: "", status: "open", revision: 1, createdAt: nowIso, updatedAt: nowIso },
            { id: "g-dup", repoId: "alpha", title: "B", note: "", status: "open", revision: 1, createdAt: nowIso, updatedAt: nowIso },
          ],
        },
      }),
      "utf8",
    );
    await expect(
      migrateLegacyDataDir({ dataDir: dirDup, quiesceConfirmed: true, healthProbeFn: async () => false }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });

    // 2. Mismatched repoId in events_history.json
    const dirMismatch = await makeTempDir();
    await createLegacyFixture(dirMismatch, { omitOptional: true });
    await writeFile(
      path.join(dirMismatch, "events_history.json"),
      JSON.stringify({
        outputs: {
          alpha: [
            {
              id: "out-bad",
              requestId: "r1",
              repoId: "beta",
              command: "echo hi",
              cwd: ".",
              exitCode: 0,
              timedOut: false,
              overflow: false,
              stdout: "hi",
              stderr: "",
              durationMs: 1,
              ts: nowIso,
            },
          ],
        },
        diffs: {},
      }),
      "utf8",
    );
    await expect(
      migrateLegacyDataDir({ dataDir: dirMismatch, quiesceConfirmed: true, healthProbeFn: async () => false }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });

    // 3. Dual-corrupt config.json + config.json.bak
    const dirDualCorrupt = await makeTempDir();
    await createLegacyFixture(dirDualCorrupt, { omitOptional: true });
    await writeFile(path.join(dirDualCorrupt, "config.json"), "{bad", "utf8");
    await writeFile(path.join(dirDualCorrupt, "config.json.bak"), "{also bad", "utf8");
    await expect(
      migrateLegacyDataDir({ dataDir: dirDualCorrupt, quiesceConfirmed: true, healthProbeFn: async () => false }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });

    // 4. Orphan .migration-staging-* dir without journal
    const dirOrphanStaging = await makeTempDir();
    await createLegacyFixture(dirOrphanStaging, { omitOptional: true });
    await mkdir(path.join(dirOrphanStaging, ".migration-staging-orphan"), { recursive: true });
    await expect(
      migrateLegacyDataDir({ dataDir: dirOrphanStaging, quiesceConfirmed: true, healthProbeFn: async () => false }),
    ).rejects.toMatchObject({ code: "PREEXISTING_ARTIFACT" });
  });

  test("regression: rejects unexpected -wal/-shm sidecar in db_published, tampered archive-manifest, and invalid migration.journal", async () => {
    // 1. Unexpected -wal sidecar appearing during db_published recovery must abort BEFORE touching config.json.bak
    const dirSidecar = await makeTempDir();
    await createLegacyFixture(dirSidecar, { omitOptional: true });
    const origBakHash = sha256Hex(await readFile(path.join(dirSidecar, "config.json.bak")));
    await expect(
      migrateLegacyDataDir({
        dataDir: dirSidecar,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
        testHooks: {
          onBoundary(b) {
            if (b === "after_db_published_before_config_bak_publish") {
              throw new Error("STOP_AT_DB_PUBLISHED");
            }
          },
        },
      }),
    ).rejects.toThrow("STOP_AT_DB_PUBLISHED");

    await writeFile(path.join(dirSidecar, `${GMCP_DB_FILENAME}-shm`), new Uint8Array([0, 1, 2, 3]));
    await expect(
      recoverMigrationJournal({ dataDir: dirSidecar, quiesceConfirmed: true, healthProbeFn: async () => false }),
    ).rejects.toMatchObject({ code: "UNKNOWN_ARTIFACT" });
    expect(sha256Hex(await readFile(path.join(dirSidecar, "config.json.bak")))).toBe(origBakHash);

    // 2. Tampered archive-manifest.json during recovery
    const dirArchive = await makeTempDir();
    await createLegacyFixture(dirArchive, { omitOptional: true });
    await expect(
      migrateLegacyDataDir({
        dataDir: dirArchive,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
        testHooks: {
          onBoundary(b) {
            if (b === "after_db_published_before_config_bak_publish") {
              throw new Error("STOP_FOR_ARCHIVE_TAMPER");
            }
          },
        },
      }),
    ).rejects.toThrow("STOP_FOR_ARCHIVE_TAMPER");

    await writeFile(path.join(dirArchive, MIGRATION_ARCHIVE_DIRNAME, ARCHIVE_MANIFEST_FILENAME), '{"tampered":true}\n', "utf8");
    await expect(
      recoverMigrationJournal({ dataDir: dirArchive, quiesceConfirmed: true, healthProbeFn: async () => false }),
    ).rejects.toMatchObject({ code: "ARCHIVE_HASH_MISMATCH" });

    // 3. Tampered migration.journal with invalid bootstrapConfigJson schema (even with matching SHA-256)
    const dirJournal = await makeTempDir();
    await createLegacyFixture(dirJournal, { omitOptional: true });
    await expect(
      migrateLegacyDataDir({
        dataDir: dirJournal,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
        testHooks: {
          onBoundary(b) {
            if (b === "after_db_published_before_config_bak_publish") {
              throw new Error("STOP_FOR_JOURNAL_TAMPER");
            }
          },
        },
      }),
    ).rejects.toThrow("STOP_FOR_JOURNAL_TAMPER");

    const jPath = path.join(dirJournal, MIGRATION_JOURNAL_FILENAME);
    const jObj = JSON.parse(await readFile(jPath, "utf8")) as Record<string, unknown>;
    const badBoot = '{"schemaVersion":1,"bindHost":"127.0.0.1","port":8788,"unexpected":true}\n';
    jObj.bootstrapConfigJson = badBoot;
    jObj.bootstrapConfigSha256 = sha256Hex(badBoot);
    await writeFile(jPath, JSON.stringify(jObj, null, 2), "utf8");
    await expect(
      recoverMigrationJournal({ dataDir: dirJournal, quiesceConfirmed: true, healthProbeFn: async () => false }),
    ).rejects.toMatchObject({ code: "JOURNAL_INVALID" });
  });
});
