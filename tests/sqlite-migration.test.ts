import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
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

  test("regression (P1 #1): rejects forged stagingDir, conflicting restore.journal, staging sidecars, and Windows junction aliases without touching archive", async () => {
    // 1a. Journal stagingDir pointing at migration-archive must be rejected and archive preserved
    const dirForged = await makeTempDir();
    await createLegacyFixture(dirForged, { omitOptional: true });
    await expect(
      migrateLegacyDataDir({
        dataDir: dirForged,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
        testHooks: {
          onBoundary(b) {
            if (b === "after_db_published_before_config_bak_publish") {
              throw new Error("STOP_FOR_FORGED_STAGING");
            }
          },
        },
      }),
    ).rejects.toThrow("STOP_FOR_FORGED_STAGING");

    const forgedJournalPath = path.join(dirForged, MIGRATION_JOURNAL_FILENAME);
    const forgedJournal = JSON.parse(await readFile(forgedJournalPath, "utf8")) as Record<string, unknown>;
    const archiveDirForged = path.join(dirForged, MIGRATION_ARCHIVE_DIRNAME);
    const origManifestText = await readFile(path.join(archiveDirForged, ARCHIVE_MANIFEST_FILENAME), "utf8");
    forgedJournal.stagingDir = archiveDirForged;
    forgedJournal.stagingDbPath = path.join(archiveDirForged, "gmcp.sqlite.staging");
    await writeFile(forgedJournalPath, JSON.stringify(forgedJournal, null, 2), "utf8");

    await expect(
      recoverMigrationJournal({ dataDir: dirForged, quiesceConfirmed: true, healthProbeFn: async () => false }),
    ).rejects.toMatchObject({ code: "JOURNAL_INVALID" });
    expect(existsSync(path.join(archiveDirForged, ARCHIVE_MANIFEST_FILENAME))).toBe(true);
    expect(await readFile(path.join(archiveDirForged, ARCHIVE_MANIFEST_FILENAME), "utf8")).toBe(origManifestText);

    // 1b. Conflicting restore.journal present during recovery must be rejected before any mutation
    const dirConflict = await makeTempDir();
    await createLegacyFixture(dirConflict, { omitOptional: true });
    await expect(
      migrateLegacyDataDir({
        dataDir: dirConflict,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
        testHooks: {
          onBoundary(b) {
            if (b === "after_db_published_before_config_bak_publish") {
              throw new Error("STOP_FOR_CONFLICTING_JOURNAL");
            }
          },
        },
      }),
    ).rejects.toThrow("STOP_FOR_CONFLICTING_JOURNAL");

    const conflictBakHash = sha256Hex(await readFile(path.join(dirConflict, "config.json.bak")));
    await writeFile(path.join(dirConflict, "restore.journal"), '{"state":"in_progress"}\n', "utf8");
    await expect(
      recoverMigrationJournal({ dataDir: dirConflict, quiesceConfirmed: true, healthProbeFn: async () => false }),
    ).rejects.toMatchObject({ code: "PREEXISTING_ARTIFACT" });
    expect(sha256Hex(await readFile(path.join(dirConflict, "config.json.bak")))).toBe(conflictBakHash);

    // 1c. Unexpected staging DB -wal sidecar inside derived staging dir must be rejected
    const dirStagingSidecar = await makeTempDir();
    await createLegacyFixture(dirStagingSidecar, { omitOptional: true });
    await expect(
      migrateLegacyDataDir({
        dataDir: dirStagingSidecar,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
        testHooks: {
          onBoundary(b) {
            if (b === "after_staging_verified_before_db_rename") {
              throw new Error("STOP_FOR_STAGING_SIDECAR");
            }
          },
        },
      }),
    ).rejects.toThrow("STOP_FOR_STAGING_SIDECAR");

    const sidecarJournal = JSON.parse(
      await readFile(path.join(dirStagingSidecar, MIGRATION_JOURNAL_FILENAME), "utf8"),
    ) as { migrationId: string };
    const derivedStagingDir = path.join(dirStagingSidecar, `.migration-staging-${sidecarJournal.migrationId}`);
    await writeFile(path.join(derivedStagingDir, "gmcp.sqlite.staging-wal"), new Uint8Array([1, 2, 3, 4]));
    await expect(
      recoverMigrationJournal({ dataDir: dirStagingSidecar, quiesceConfirmed: true, healthProbeFn: async () => false }),
    ).rejects.toMatchObject({ code: "UNKNOWN_ARTIFACT" });
    expect(existsSync(path.join(dirStagingSidecar, GMCP_DB_FILENAME))).toBe(false);

    // 1d. Junction / symlink replacing derived staging dir pointing to migration-archive must be rejected without deleting archive
    const dirJunction = await makeTempDir();
    await createLegacyFixture(dirJunction, { omitOptional: true });
    await expect(
      migrateLegacyDataDir({
        dataDir: dirJunction,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
        testHooks: {
          onBoundary(b) {
            if (b === "after_db_published_before_config_bak_publish") {
              throw new Error("STOP_FOR_JUNCTION");
            }
          },
        },
      }),
    ).rejects.toThrow("STOP_FOR_JUNCTION");

    const junctionJournal = JSON.parse(
      await readFile(path.join(dirJunction, MIGRATION_JOURNAL_FILENAME), "utf8"),
    ) as { migrationId: string };
    const junctionStagingDir = path.join(dirJunction, `.migration-staging-${junctionJournal.migrationId}`);
    const junctionArchiveDir = path.join(dirJunction, MIGRATION_ARCHIVE_DIRNAME);
    await rm(junctionStagingDir, { recursive: true, force: true });
    await symlink(junctionArchiveDir, junctionStagingDir, process.platform === "win32" ? "junction" : "dir");

    await expect(
      recoverMigrationJournal({ dataDir: dirJunction, quiesceConfirmed: true, healthProbeFn: async () => false }),
    ).rejects.toMatchObject({ code: "JOURNAL_INVALID" });
    expect(existsSync(path.join(junctionArchiveDir, ARCHIVE_MANIFEST_FILENAME))).toBe(true);
    expect(existsSync(path.join(junctionArchiveDir, "tokens.json"))).toBe(true);
  });

  test("regression (P1 #2): recovery revalidates every archived file on disk and binds journal identity and config hashes to manifest", async () => {
    const dir = await makeTempDir();
    await createLegacyFixture(dir, { omitOptional: true });
    await expect(
      migrateLegacyDataDir({
        dataDir: dir,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
        testHooks: {
          onBoundary(b) {
            if (b === "after_db_published_before_config_bak_publish") {
              throw new Error("STOP_FOR_ARCHIVE_REVAL");
            }
          },
        },
      }),
    ).rejects.toThrow("STOP_FOR_ARCHIVE_REVAL");

    const archiveTokensPath = path.join(dir, MIGRATION_ARCHIVE_DIRNAME, "tokens.json");
    const origArchiveTokens = await readFile(archiveTokensPath);
    const origBakHash = sha256Hex(await readFile(path.join(dir, "config.json.bak")));

    // 2a. Tampered archived file with intact archive-manifest.json must fail with ARCHIVE_HASH_MISMATCH
    await writeFile(archiveTokensPath, '{"tampered":"tokens"}\n', "utf8");
    await expect(
      recoverMigrationJournal({ dataDir: dir, quiesceConfirmed: true, healthProbeFn: async () => false }),
    ).rejects.toMatchObject({ code: "ARCHIVE_HASH_MISMATCH" });
    expect(sha256Hex(await readFile(path.join(dir, "config.json.bak")))).toBe(origBakHash);

    // Restore archived tokens.json
    await writeFile(archiveTokensPath, origArchiveTokens);

    // 2b. Journal originalConfigSha256 mismatch against manifest must fail with JOURNAL_INVALID
    const jPath = path.join(dir, MIGRATION_JOURNAL_FILENAME);
    const origJournalRaw = await readFile(jPath, "utf8");
    const jObj = JSON.parse(origJournalRaw) as Record<string, unknown>;
    jObj.originalConfigSha256 = "0".repeat(64);
    await writeFile(jPath, JSON.stringify(jObj, null, 2), "utf8");
    await expect(
      recoverMigrationJournal({ dataDir: dir, quiesceConfirmed: true, healthProbeFn: async () => false }),
    ).rejects.toMatchObject({ code: "JOURNAL_INVALID" });

    // 2c. Journal migrationId mismatch against manifest.migrationId must fail with JOURNAL_INVALID
    const jObj2 = JSON.parse(origJournalRaw) as Record<string, unknown>;
    const fakeId = "11111111-2222-4333-8444-555555555555";
    jObj2.migrationId = fakeId;
    jObj2.stagingDir = path.join(dir, `.migration-staging-${fakeId}`);
    jObj2.stagingDbPath = path.join(dir, `.migration-staging-${fakeId}`, "gmcp.sqlite.staging");
    await writeFile(jPath, JSON.stringify(jObj2, null, 2), "utf8");
    await expect(
      recoverMigrationJournal({ dataDir: dir, quiesceConfirmed: true, healthProbeFn: async () => false }),
    ).rejects.toMatchObject({ code: "JOURNAL_INVALID" });

    // Restoring original journal allows clean recovery to complete
    await writeFile(jPath, origJournalRaw, "utf8");
    const recovered = await recoverMigrationJournal({
      dataDir: dir,
      quiesceConfirmed: true,
      healthProbeFn: async () => false,
    });
    expect(recovered?.recoveredFromJournal).toBe(true);
    expect(existsSync(jPath)).toBe(false);
  });

  test("regression (P1 #3): preserves adminToken with leading and trailing whitespace verbatim", async () => {
    const dir = await makeTempDir();
    await createLegacyFixture(dir, { omitOptional: true });
    const spacedAdminToken = "  gmcp_admin_spaced_verbatim_0123456789abcdef  ";
    const tokensPath = path.join(dir, "tokens.json");
    const tokensObj = JSON.parse(await readFile(tokensPath, "utf8")) as Record<string, unknown>;
    tokensObj.adminToken = spacedAdminToken;
    await writeFile(tokensPath, JSON.stringify(tokensObj, null, 2), "utf8");

    const res = await migrateLegacyDataDir({
      dataDir: dir,
      quiesceConfirmed: true,
      healthProbeFn: async () => false,
    });
    expect(res.migrationId.length).toBeGreaterThan(0);

    const db = GmcpDatabase.open({ dataDir: dir, mode: "existing", registerMemoryPressure: false });
    try {
      const secrets = new SqliteSecretsStore(db);
      expect(secrets.getSecret("admin_token")).toBe(spacedAdminToken);
      expect(await secrets.validateAdminToken(spacedAdminToken)).toBe(true);
      expect(await secrets.validateAdminToken(spacedAdminToken.trim())).toBe(false);
    } finally {
      db.close();
    }
  });

  test("regression (P1 #4): SQLite BINARY ordering parity for repo IDs with hyphens and underscores", async () => {
    const dir = await makeTempDir();
    await createLegacyFixture(dir, { omitOptional: true });
    const now = Date.now();
    const iso = new Date(now - 30_000).toISOString();

    // Update repos.json with 4 repos mixing '-' (ASCII 45) and '_' (ASCII 95)
    const repoIds = ["repo_beta", "repo-alpha", "repo_alpha", "repo-beta"];
    await writeFile(
      path.join(dir, "repos.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          repos: repoIds.map((id) => ({
            id,
            name: `Repo ${id}`,
            path: path.join(dir, "repos", id),
            enabled: true,
            profile: "power",
            allowWrite: true,
            allowShell: true,
          })),
        },
        null,
        2,
      ),
      "utf8",
    );

    const goalsRepos: Record<string, unknown[]> = {};
    const steerRepos: Record<string, unknown[]> = {};
    const outputsByRepo: Record<string, unknown[]> = {};
    const diffsByRepo: Record<string, unknown[]> = {};

    for (let i = 0; i < repoIds.length; i++) {
      const id = repoIds[i]!;
      goalsRepos[id] = [
        {
          id: `goal-${id}`,
          repoId: id,
          title: `Goal for ${id}`,
          note: `detail ${id}`,
          status: "open",
          revision: 1,
          createdAt: iso,
          updatedAt: iso,
        },
      ];
      steerRepos[id] = [
        {
          id: `note-${id}`,
          repoId: id,
          text: `Steer for ${id}`,
          status: "pending",
          createdAt: iso,
          shownCount: 0,
        },
      ];
      outputsByRepo[id] = [
        {
          id: `out-${id}`,
          requestId: `req-out-${id}`,
          repoId: id,
          command: `echo ${id}`,
          cwd: ".",
          exitCode: 0,
          timedOut: false,
          overflow: false,
          stdout: id,
          stderr: "",
          durationMs: 5 + i,
          ts: iso,
        },
      ];
      diffsByRepo[id] = [];

      await mkdir(path.join(dir, "snapshots", id), { recursive: true });
      await writeFile(
        path.join(dir, "snapshots", id, `snap_${id}.json`),
        JSON.stringify({
          id: `snap_${id}`,
          repoId: id,
          relPath: "src/index.ts",
          existed: true,
          originalContent: "a",
          createdAt: iso,
        }),
        "utf8",
      );
    }

    await writeFile(path.join(dir, "goals.json"), JSON.stringify({ schemaVersion: 1, repos: goalsRepos }, null, 2), "utf8");
    await writeFile(path.join(dir, "steer.json"), JSON.stringify({ schemaVersion: 2, repos: steerRepos }, null, 2), "utf8");
    await writeFile(
      path.join(dir, "events_history.json"),
      JSON.stringify({ outputs: outputsByRepo, diffs: diffsByRepo }, null, 2),
      "utf8",
    );

    const res = await migrateLegacyDataDir({
      dataDir: dir,
      quiesceConfirmed: true,
      healthProbeFn: async () => false,
    });
    expect(res.migrationId.length).toBeGreaterThan(0);
    expect(res.counts.repositories).toBe(4);
    expect(res.counts.goals).toBe(4);
    expect(res.counts.steerNotes).toBe(4);
    expect(res.counts.snapshots).toBe(4);
    expect(res.counts.events).toBe(4);
  });

  test("regression (P1 #5 & P2 #6): preserves >50 snapshots per repo, verifies multi-page goals/events (>200), live OAuth/token behavior, and full migration_manifest", async () => {
    const dir = await makeTempDir();
    const fixture = await createLegacyFixture(dir);
    const now = Date.now();

    // 65 snapshots in alpha (exceeds SqliteSnapshotStore.list() cap of 50)
    await mkdir(path.join(dir, "snapshots", "alpha"), { recursive: true });
    for (let i = 0; i < 65; i++) {
      const snapId = `snap_bulk_${String(i).padStart(3, "0")}`;
      const createdAt = new Date(now - (65 - i) * 1000).toISOString();
      const orig = `orig-${i}`;
      await writeFile(
        path.join(dir, "snapshots", "alpha", `${snapId}.json`),
        JSON.stringify({
          id: snapId,
          repoId: "alpha",
          relPath: `src/file-${i}.ts`,
          existed: true,
          originalContent: orig,
          createdAt,
        }),
        "utf8",
      );
    }

    // 210 goals in alpha (forces multi-page pagination > 200)
    const goals = Array.from({ length: 210 }, (_, i) => {
      const ts = new Date(now - (210 - i) * 1000).toISOString();
      const isCompleted = i % 3 === 0;
      return {
        id: `goal-bulk-${String(i).padStart(3, "0")}`,
        repoId: "alpha",
        title: `Bulk Goal ${i}`,
        note: `note ${i}`,
        status: isCompleted ? "completed" : "open",
        revision: 1,
        createdAt: ts,
        updatedAt: ts,
        ...(isCompleted ? { completedAt: ts } : {}),
      };
    });
    await writeFile(
      path.join(dir, "goals.json"),
      JSON.stringify({ schemaVersion: 1, repos: { alpha: goals } }, null, 2),
      "utf8",
    );

    // 210 events in events_history.json (forces multi-page pagination > 200)
    const outputsAlpha = Array.from({ length: 210 }, (_, i) => {
      const ts = new Date(now - (210 - i) * 1000).toISOString();
      return {
        id: `out-bulk-${String(i).padStart(3, "0")}`,
        requestId: `req-bulk-${i}`,
        repoId: "alpha",
        command: `echo ${i}`,
        cwd: ".",
        exitCode: 0,
        timedOut: false,
        overflow: false,
        stdout: `output-${i}`,
        stderr: "",
        durationMs: 10 + (i % 50),
        ts,
      };
    });
    await writeFile(
      path.join(dir, "events_history.json"),
      JSON.stringify({ outputs: { alpha: outputsAlpha }, diffs: {} }, null, 2),
      "utf8",
    );

    const res = await migrateLegacyDataDir({
      dataDir: dir,
      quiesceConfirmed: true,
      healthProbeFn: async () => false,
    });
    expect(res.migrationId.length).toBeGreaterThan(0);
    // 65 bulk + 3 fixture snapshots in alpha + 1 orphan in gmcptest = 69 total
    expect(res.counts.snapshots).toBe(69);
    expect(res.counts.goals).toBe(210);
    // 210 output events + 2 audit-derived tool events from audit.1.jsonl & audit.jsonl
    expect(res.counts.events).toBe(212);

    const db = GmcpDatabase.open({ dataDir: dir, mode: "existing", registerMemoryPressure: false });
    try {
      // Unlimited snapshots preserved in SQLite while list() respects 50-item cap
      const rawCount = (
        db.raw.query("SELECT COUNT(*) AS cnt FROM snapshots WHERE repo_id = 'alpha'").get() as { cnt: number }
      ).cnt;
      expect(rawCount).toBe(68);

      const snapshotStore = new SqliteSnapshotStore(db);
      const listed = await snapshotStore.list("alpha", { limit: 100 });
      expect(listed.length).toBe(50);
      expect(listed[0]?.id).toBe("snap_bulk_064");
      // Oldest snapshot beyond the 50-item listing cap is still retrievable via get()
      const oldest = await snapshotStore.get("alpha", "snap_bulk_000");
      expect(oldest).not.toBeNull();
      expect(oldest?.originalContent).toBe("orig-0");

      // Verify migration_manifest populated with exact record counts
      const manifestRows = db.raw
        .query("SELECT source_path, record_count FROM migration_manifest ORDER BY source_path ASC")
        .all() as Array<{ source_path: string; record_count: number }>;
      const byPath = new Map(manifestRows.map((r) => [r.source_path, r.record_count]));
      expect(byPath.get("goals.json")).toBe(210);
      expect(byPath.get("events_history.json")).toBe(210);
      expect(byPath.get("snapshots/alpha/snap_bulk_000.json")).toBe(1);

      // Verify live legacy token validation and refresh on published DB
      const tokenStore = new SqliteTokenStore(db);
      await tokenStore.load();
      const valRes = await tokenStore.validateAccessToken(fixture.rawLegacyAccessToken, {
        repoId: null,
        readOnlyRoute: false,
      });
      expect(valRes.ok).toBe(true);
      const refreshed = await tokenStore.refreshAccessToken(fixture.rawLegacyRefreshToken);
      expect(refreshed).not.toBeNull();
    } finally {
      db.close();
    }
  });

  test("regression (self-audit P2/P3): rejects dangling staging junction and archive-manifest missing required entries", async () => {
    // 1. Dangling junction at derived staging dir must be caught via lstat (existsSync returns false on broken junctions)
    const dirDangling = await makeTempDir();
    await createLegacyFixture(dirDangling, { omitOptional: true });
    await expect(
      migrateLegacyDataDir({
        dataDir: dirDangling,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
        testHooks: {
          onBoundary(b) {
            if (b === "after_db_published_before_config_bak_publish") {
              throw new Error("STOP_FOR_DANGLING_JUNCTION");
            }
          },
        },
      }),
    ).rejects.toThrow("STOP_FOR_DANGLING_JUNCTION");

    const jObj = JSON.parse(await readFile(path.join(dirDangling, MIGRATION_JOURNAL_FILENAME), "utf8")) as {
      migrationId: string;
    };
    const stagingPath = path.join(dirDangling, `.migration-staging-${jObj.migrationId}`);
    const nonexistentTarget = path.join(dirDangling, "does-not-exist-target");
    await rm(stagingPath, { recursive: true, force: true });
    await symlink(nonexistentTarget, stagingPath, process.platform === "win32" ? "junction" : "dir");

    await expect(
      recoverMigrationJournal({ dataDir: dirDangling, quiesceConfirmed: true, healthProbeFn: async () => false }),
    ).rejects.toMatchObject({ code: "JOURNAL_INVALID" });

    // 2. Archive manifest missing a required inventory entry (even with matching journal manifest SHA-256) must fail
    const dirReq = await makeTempDir();
    await createLegacyFixture(dirReq, { omitOptional: true });
    await expect(
      migrateLegacyDataDir({
        dataDir: dirReq,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
        testHooks: {
          onBoundary(b) {
            if (b === "after_db_published_before_config_bak_publish") {
              throw new Error("STOP_FOR_MANIFEST_REQ");
            }
          },
        },
      }),
    ).rejects.toThrow("STOP_FOR_MANIFEST_REQ");

    const manifestPath = path.join(dirReq, MIGRATION_ARCHIVE_DIRNAME, ARCHIVE_MANIFEST_FILENAME);
    const manifestObj = JSON.parse(await readFile(manifestPath, "utf8")) as ArchiveManifest;
    manifestObj.entries = manifestObj.entries.filter((e) => e.path !== "tokens.json");
    const newManifestRaw = `${JSON.stringify(manifestObj, null, 2)}\n`;
    await writeFile(manifestPath, newManifestRaw, "utf8");

    const jPath = path.join(dirReq, MIGRATION_JOURNAL_FILENAME);
    const reqJournal = JSON.parse(await readFile(jPath, "utf8")) as Record<string, unknown>;
    reqJournal.archiveManifestSha256 = sha256Hex(newManifestRaw);
    await writeFile(jPath, JSON.stringify(reqJournal, null, 2), "utf8");

    await expect(
      recoverMigrationJournal({ dataDir: dirReq, quiesceConfirmed: true, healthProbeFn: async () => false }),
    ).rejects.toMatchObject({ code: "ARCHIVE_HASH_MISMATCH" });
  });
  test("regression (re-audit P1): preserves primary-or-.bak recovery for repos.json, tokens.json, and oauth.json across fresh migration and journal recovery", async () => {
    const dir = await makeTempDir();
    const fixture = await createLegacyFixture(dir, { omitOptional: true });

    // Remove primary repos.json, tokens.json, and oauth.json, leaving only valid .bak files (§8.2)
    for (const name of ["repos.json", "tokens.json", "oauth.json"] as const) {
      const primaryPath = path.join(dir, name);
      const bakPath = path.join(dir, `${name}.bak`);
      await writeFile(bakPath, await readFile(primaryPath));
      await rm(primaryPath, { force: true });
    }

    await expect(
      migrateLegacyDataDir({
        dataDir: dir,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
        testHooks: {
          onBoundary(b) {
            if (b === "after_staging_verified_before_db_rename") {
              throw new Error("STOP_FOR_BAK_RECOVERY");
            }
          },
        },
      }),
    ).rejects.toThrow("STOP_FOR_BAK_RECOVERY");

    const res = await recoverMigrationJournal({
      dataDir: dir,
      quiesceConfirmed: true,
      healthProbeFn: async () => false,
    });

    expect(res.recoveredFromJournal).toBe(true);
    expect(res.recoveredFromBak).toContain("repos.json");
    expect(res.recoveredFromBak).toContain("tokens.json");
    expect(res.recoveredFromBak).toContain("oauth.json");
    expect(res.counts.repositories).toBe(2);
    expect(res.counts.oauthClients).toBeGreaterThanOrEqual(1);
    expect(res.counts.accessTokens).toBeGreaterThanOrEqual(1);

    const db = GmcpDatabase.open({ dataDir: dir, mode: "existing", registerMemoryPressure: false });
    try {
      const tokenStore = new SqliteTokenStore(db);
      await tokenStore.load();
      const val = await tokenStore.validateAccessToken(fixture.rawLegacyAccessToken, {
        repoId: null,
        readOnlyRoute: false,
      });
      expect(val.ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("regression (re-audit P2): rejects dangling symlinks/junctions in fresh migration pre-existing artifact guard and live DB publication", async () => {
    // 1. Fresh migration must reject a dangling junction at gmcp.sqlite before creating archive
    const dirFresh = await makeTempDir();
    await createLegacyFixture(dirFresh, { omitOptional: true });
    const freshDbPath = path.join(dirFresh, GMCP_DB_FILENAME);
    await symlink(
      path.join(dirFresh, "missing-db-target"),
      freshDbPath,
      process.platform === "win32" ? "junction" : "file",
    );

    await expect(
      migrateLegacyDataDir({
        dataDir: dirFresh,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
      }),
    ).rejects.toMatchObject({ code: "PREEXISTING_ARTIFACT" });
    expect(existsSync(path.join(dirFresh, MIGRATION_ARCHIVE_DIRNAME))).toBe(false);

    // 2. Live DB publication (staging_verified -> db_published) must reject a dangling junction at gmcp.sqlite
    const dirPub = await makeTempDir();
    await createLegacyFixture(dirPub, { omitOptional: true });
    await expect(
      migrateLegacyDataDir({
        dataDir: dirPub,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
        testHooks: {
          onBoundary(b) {
            if (b === "after_staging_verified_before_db_rename") {
              throw new Error("STOP_FOR_LIVE_DB_DANGLING");
            }
          },
        },
      }),
    ).rejects.toThrow("STOP_FOR_LIVE_DB_DANGLING");

    const pubDbPath = path.join(dirPub, GMCP_DB_FILENAME);
    await symlink(
      path.join(dirPub, "missing-live-db-target"),
      pubDbPath,
      process.platform === "win32" ? "junction" : "file",
    );

    await expect(
      recoverMigrationJournal({
        dataDir: dirPub,
        quiesceConfirmed: true,
        healthProbeFn: async () => false,
      }),
    ).rejects.toMatchObject({ code: "UNKNOWN_ARTIFACT" });
  });
});
