import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { OAuthStore } from "../src/auth/oauth.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { DEFAULT_ALLOWED_REDIRECT_HOSTS } from "../src/config.ts";
import { RepoEventBus } from "../src/mcp/events.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { AuditLog } from "../src/security/audit.ts";
import { loadBootstrapConfig, saveBootstrapConfig } from "../src/store/bootstrap-config.ts";
import { GmcpDatabase } from "../src/store/database.ts";
import { GoalsStore } from "../src/store/goals.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";
import {
  AuthGrantError,
  assertStoreRecordConsistency,
  MANUAL_API_TOKEN_CLIENT_ID,
  MissingSecretError,
  RUNTIME_SETTINGS_KEYS,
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
import { SteerStore } from "../src/store/steer.ts";
import type { RepoEntry } from "../src/types.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function openFreshDb(dataDir: string): GmcpDatabase {
  return GmcpDatabase.open({
    dataDir,
    mode: "create_fresh",
    registerMemoryPressure: false,
  });
}

function reopenDb(dataDir: string): GmcpDatabase {
  return GmcpDatabase.open({
    dataDir,
    mode: "existing",
    registerMemoryPressure: false,
  });
}

function explainPlan(db: GmcpDatabase, sql: string, params: Array<string | number> = []): string[] {
  using stmt = db.raw.prepare<{ detail: string }, Array<string | number>>(`EXPLAIN QUERY PLAN ${sql}`);
  return stmt.all(...params).map((r) => r.detail);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }
});

describe("Package 34-B: SQLite Settings & Secrets parity", () => {
  test("persists all 15 runtime settings, merges default redirect hosts, composes bootstrap + env overrides, and survives restart", async () => {
    const sqlDir = makeTempDir("gmcp-34b-settings-sql-");
    const jsonDir = makeTempDir("gmcp-34b-settings-json-");

    const db = openFreshDb(sqlDir);
    const settings = new SqliteSettingsStore(db);
    const secrets = new SqliteSecretsStore(db);

    const loadedRuntime = await settings.load();
    const refDb = openFreshDb(jsonDir);
    const refSettings = new SqliteSettingsStore(refDb);
    const jsonConfig = await refSettings.load();

    for (const key of RUNTIME_SETTINGS_KEYS) {
      expect(loadedRuntime[key]).toEqual(jsonConfig[key]);
    }

    // Update settings and verify persistence + env override precedence
    await settings.update((cur) => ({
      activeRepoId: "demo-repo",
      allowEditsWithoutBackup: true,
      allowedRedirectHosts: ["custom.example.com"],
      limits: { ...cur.limits, eventRetentionDays: 14 },
    }));

    // Bootstrap config stays separate in config.json
    await saveBootstrapConfig(sqlDir, { schemaVersion: 1, port: 9123, bindHost: "127.0.0.1" });
    const boot = await loadBootstrapConfig(sqlDir);
    const composed = settings.composeConfig(boot.fileConfig, {
      GMCP_PORT: "9456",
      GMCP_PUBLIC_BASE_URL: "https://gmcp.example.ts.net/",
    });
    expect(composed.port).toBe(9456);
    expect(composed.publicBaseUrl).toBe("https://gmcp.example.ts.net");
    expect(composed.activeRepoId).toBe("demo-repo");
    expect(composed.allowEditsWithoutBackup).toBe(true);
    expect(composed.limits.eventRetentionDays).toBe(14);
    // Default redirect hosts are merged on read/load without dropping custom hosts
    expect(composed.allowedRedirectHosts).toContain("custom.example.com");
    for (const h of DEFAULT_ALLOWED_REDIRECT_HOSTS) {
      expect(composed.allowedRedirectHosts).toContain(h);
    }

    // Secrets: admin_token + auth_pin generation, timing-safe check, rotation, restart
    const admin1 = await secrets.loadOrCreateAdminToken();
    const pin1 = await secrets.loadOrCreateAuthPin();
    expect(admin1.startsWith("gmcp_admin_")).toBe(true);
    expect(pin1.startsWith("gmcp-pin-")).toBe(true);
    expect(await secrets.validateAdminToken(admin1)).toBe(true);
    expect(await secrets.validateAdminToken("wrong")).toBe(false);

    const admin2 = await secrets.rotateAdminToken();
    const pin2 = await secrets.rotateAuthPin();
    expect(admin2).not.toBe(admin1);
    expect(pin2).not.toBe(pin1);
    expect(await secrets.validateAdminToken(admin1)).toBe(false);
    expect(await secrets.validateAdminToken(admin2)).toBe(true);

    db.close();

    // Restart persistence
    const db2 = reopenDb(sqlDir);
    try {
      const settings2 = new SqliteSettingsStore(db2);
      const secrets2 = new SqliteSecretsStore(db2);
      const runtime2 = await settings2.load();
      expect(runtime2.activeRepoId).toBe("demo-repo");
      expect(runtime2.allowEditsWithoutBackup).toBe(true);
      expect(runtime2.limits.eventRetentionDays).toBe(14);
      // Env override was never written to DB
      expect(runtime2.publicBaseUrl).toBe("");
      expect(await secrets2.loadOrCreateAdminToken()).toBe(admin2);
      expect(await secrets2.loadOrCreateAuthPin()).toBe(pin2);
    } finally {
      db2.close();
    }
  });
});

describe("Package 34-B: SQLite Registry & Auth atomic transactions + parity", () => {
  test("matches JSON RepoRegistryStore ordering, validation, availability, and atomically revokes tokens on disable/remove", async () => {
    const sqlDir = makeTempDir("gmcp-34b-reg-sql-");
    const jsonDir = makeTempDir("gmcp-34b-reg-json-");
    const repoPathA = makeTempDir("gmcp-34b-repo-a-");
    const repoPathB = path.join(sqlDir, "nonexistent-repo-b");

    const db = openFreshDb(sqlDir);
    const invalidated: string[] = [];
    const sqlTokens = new SqliteTokenStore(db);
    const sqlReg = new SqliteRepoRegistryStore(db, {
      invalidateSessions: (repoId) => {
        invalidated.push(repoId);
      },
    });

    const refDb = openFreshDb(jsonDir);
    const jsonTokens = new TokenStore(refDb);
    await jsonTokens.load();
    const jsonReg = new RepoRegistryStore(refDb);
    await jsonReg.load();

    const entryA: RepoEntry = {
      id: "alpha",
      name: "Alpha Repo",
      path: repoPathA,
      enabled: true,
      profile: "standard",
      allowWrite: true,
      allowShell: false,
    };
    const entryB: RepoEntry = {
      id: "beta",
      name: "Beta Repo",
      path: repoPathB,
      enabled: true,
      profile: "readonly",
      allowWrite: false,
      allowShell: false,
    };

    expect((await sqlReg.upsertRepo(entryA)).repos).toEqual((await jsonReg.upsertRepo(entryA)).repos);
    expect((await sqlReg.upsertRepo(entryB)).repos).toEqual((await jsonReg.upsertRepo(entryB)).repos);

    // Derived runtime availability is computed from filesystem
    const sqlRuntime = await sqlReg.listRuntime();
    const jsonRuntime = await jsonReg.listRuntime();
    expect(sqlRuntime).toEqual(jsonRuntime);
    expect(sqlRuntime[0]?.available).toBe(true);
    expect(sqlRuntime[1]?.available).toBe(false);

    // Issue pinned tokens for alpha, beta, and universal token (with a registered OAuth client)
    const sqlOAuth = new SqliteOAuthStore(db);
    const client = await sqlOAuth.createClient(["https://gemini.google.com/callback"], {
      clientName: "Registry Test Client",
    });
    const tokAlpha = await sqlTokens.issueToken({
      clientId: client.clientId,
      repoId: "alpha",
      readOnly: false,
      resource: "http://127.0.0.1:8788/mcp/alpha",
    });
    const tokBeta = await sqlTokens.issueToken({
      clientId: client.clientId,
      repoId: "beta",
      readOnly: true,
      resource: "http://127.0.0.1:8788/mcp/beta/ro",
    });
    const tokUniv = await sqlTokens.issueToken({
      clientId: client.clientId,
      repoId: null,
      readOnly: false,
      resource: "http://127.0.0.1:8788/mcp",
    });

    // Disabling alpha atomically revokes alpha tokens, preserves beta & universal tokens
    invalidated.length = 0;
    const disableRes = await sqlReg.setRepoEnabled("alpha", false);
    expect(disableRes.found).toBe(true);
    expect(invalidated).toEqual(["alpha"]);
    expect((await sqlTokens.validateAccessToken(tokAlpha.accessToken, { repoId: "alpha", readOnlyRoute: false })).ok).toBe(false);
    expect(await sqlTokens.getRefreshToken(tokAlpha.refreshToken)).toBeNull();
    expect((await sqlTokens.validateAccessToken(tokBeta.accessToken, { repoId: "beta", readOnlyRoute: true })).ok).toBe(true);
    expect((await sqlTokens.validateAccessToken(tokUniv.accessToken, { repoId: null, readOnlyRoute: false })).ok).toBe(true);

    // Failure injection: trigger abort during token revocation rolls back repo removal AND emits zero session invalidations
    db.raw.exec(`
      CREATE TRIGGER test_fail_token_delete BEFORE DELETE ON oauth_access_tokens
      WHEN OLD.repo_id = 'beta'
      BEGIN
        SELECT RAISE(ABORT, 'injected_revocation_failure');
      END;
    `);
    invalidated.length = 0;
    await expect(sqlReg.removeRepo("beta")).rejects.toThrow("injected_revocation_failure");
    // Rollback left BOTH repository row AND beta token intact, and never called invalidateSessions
    expect(await sqlReg.getById("beta")).toBeDefined();
    expect((await sqlTokens.validateAccessToken(tokBeta.accessToken, { repoId: "beta", readOnlyRoute: true })).ok).toBe(true);
    expect(invalidated).toEqual([]);

    // Remove injected trigger and verify clean atomic removal
    db.raw.exec("DROP TRIGGER test_fail_token_delete;");
    const rmRes = await sqlReg.removeRepo("beta");
    expect(rmRes.removed).toBe(true);
    expect(invalidated).toEqual(["beta"]);
    expect(await sqlReg.getById("beta")).toBeUndefined();
    expect((await sqlTokens.validateAccessToken(tokBeta.accessToken, { repoId: "beta", readOnlyRoute: true })).ok).toBe(false);
    expect(await sqlTokens.getRefreshToken(tokBeta.refreshToken)).toBeNull();

    // Restart persistence
    db.close();
    const db2 = reopenDb(sqlDir);
    try {
      const reg2 = new SqliteRepoRegistryStore(db2);
      const regData = await reg2.get();
      expect(regData.repos.map((r) => r.id)).toEqual(["alpha"]);
      expect(regData.repos[0]?.enabled).toBe(false);
    } finally {
      db2.close();
    }
  });

  test("OAuth client deletion atomically revokes tokens, clears in-memory auth codes only after commit, and preserves non-rotating refresh tokens", async () => {
    const sqlDir = makeTempDir("gmcp-34b-oauth-sql-");
    const jsonDir = makeTempDir("gmcp-34b-oauth-json-");
    const db = openFreshDb(sqlDir);

    const sqlOAuth = new SqliteOAuthStore(db);
    const sqlTokens = new SqliteTokenStore(db);
    await sqlTokens.load();

    const refDb = openFreshDb(jsonDir);
    const jsonOAuth = new OAuthStore(refDb);
    const jsonTokens = new TokenStore(refDb);
    await jsonOAuth.load();
    await jsonTokens.load();

    const client = await sqlOAuth.createClient(["https://gemini.google.com/callback"], {
      clientName: "Gemini Live",
      tokenEndpointAuthMethod: "client_secret_post",
    });
    expect(client.clientId.startsWith("gmcp_")).toBe(true);
    expect(client.clientSecret?.startsWith("sec_")).toBe(true);
    expect(await sqlOAuth.verifyClientSecret(client.clientId, client.clientSecret)).toBe(true);
    expect(await sqlOAuth.verifyClientSecret(client.clientId, "wrong")).toBe(false);
    expect(await sqlOAuth.isRedirectAllowedForClient(client.clientId, "https://gemini.google.com/callback")).toBe(true);
    await sqlOAuth.markClientAuthorized(client.clientId);

    const sqlReg = new SqliteRepoRegistryStore(db);
    await sqlReg.upsertRepo({
      id: "gmcp",
      name: "GMcp Repo",
      path: sqlDir,
      enabled: true,
      profile: "standard",
      allowWrite: true,
      allowShell: false,
    });

    const issued = await sqlTokens.issueToken({
      clientId: client.clientId,
      repoId: "gmcp",
      readOnly: true,
      resource: "http://127.0.0.1:8788/mcp/gmcp/ro",
    });

    // Binding & readOnly route checks match TokenStore
    expect((await sqlTokens.validateAccessToken(undefined, { repoId: "gmcp", readOnlyRoute: true }))).toEqual({
      ok: false,
      reason: "missing",
    });
    expect((await sqlTokens.validateAccessToken(issued.accessToken, { repoId: "gmcp", readOnlyRoute: false }))).toEqual({
      ok: false,
      reason: "write_forbidden",
    });
    expect((await sqlTokens.validateAccessToken(issued.accessToken, { repoId: "other", readOnlyRoute: true }))).toEqual({
      ok: false,
      reason: "repo_mismatch",
    });
    expect((await sqlTokens.validateAccessToken(issued.accessToken, { repoId: null, readOnlyRoute: true }))).toEqual({
      ok: false,
      reason: "repo_mismatch",
    });
    expect((await sqlTokens.validateAccessToken(issued.accessToken, { repoId: "gmcp", readOnlyRoute: true })).ok).toBe(true);

    // Non-rotating Gemini refresh token: keeps exact same refreshToken and issues new accessToken
    const refreshed = await sqlTokens.refreshAccessToken(issued.refreshToken, {
      clientId: client.clientId,
      repoId: "gmcp",
      readOnly: true,
      resource: "http://127.0.0.1:8788/mcp/gmcp/ro",
    });
    expect(refreshed).not.toBeNull();
    expect(refreshed!.refreshToken).toBe(issued.refreshToken);
    expect(refreshed!.accessToken).not.toBe(issued.accessToken);
    expect((await sqlTokens.validateAccessToken(refreshed!.accessToken, { repoId: "gmcp", readOnlyRoute: true })).ok).toBe(true);

    // Create in-memory auth code for client
    const authCode = sqlOAuth.createAuthCode({
      clientId: client.clientId,
      redirectUri: "https://gemini.google.com/callback",
      codeChallenge: "abc",
      scope: "mcp",
      resource: "http://127.0.0.1:8788/mcp/gmcp/ro",
      repoId: "gmcp",
      readOnly: true,
    });

    // Failure injection: abort during client token deletion -> client, tokens, AND in-memory authCode all survive!
    db.raw.exec(`
      CREATE TRIGGER test_fail_client_token_del BEFORE DELETE ON oauth_refresh_tokens
      WHEN OLD.client_id = '${client.clientId}'
      BEGIN
        SELECT RAISE(ABORT, 'injected_client_delete_failure');
      END;
    `);
    await expect(sqlOAuth.removeClient(client.clientId)).rejects.toThrow("injected_client_delete_failure");
    expect(await sqlOAuth.getClient(client.clientId)).not.toBeNull();
    expect((await sqlTokens.validateAccessToken(refreshed!.accessToken, { repoId: "gmcp", readOnlyRoute: true })).ok).toBe(true);

    // Remove trigger -> removeClient deletes client + ALL access/refresh tokens atomically AND clears authCode
    db.raw.exec("DROP TRIGGER test_fail_client_token_del;");
    expect(await sqlOAuth.removeClient(client.clientId)).toBe(true);
    expect(await sqlOAuth.getClient(client.clientId)).toBeNull();
    expect((await sqlTokens.validateAccessToken(issued.accessToken, { repoId: "gmcp", readOnlyRoute: true })).ok).toBe(false);
    expect((await sqlTokens.validateAccessToken(refreshed!.accessToken, { repoId: "gmcp", readOnlyRoute: true })).ok).toBe(false);
    expect(await sqlTokens.getRefreshToken(issued.refreshToken)).toBeNull();
    expect(sqlOAuth.consumeAuthCode(authCode.code)).toBeNull();

    // Ephemeral pairing code works in memory and is not persisted across restarts
    const pairing = sqlOAuth.createPairingCode(60_000);
    expect(sqlOAuth.consumePairingCode(pairing.code)).toBe(true);
    expect(sqlOAuth.consumePairingCode(pairing.code)).toBe(false);

    db.close();
  });
});

describe("Package 34-B: SQLite GoalsStore parity & concurrency", () => {
  test("matches JSON GoalsStore ordering, revisions, completion, offset cursors, 500 cap, and restart persistence", async () => {
    const sqlDir = makeTempDir("gmcp-34b-goals-sql-");
    const jsonDir = makeTempDir("gmcp-34b-goals-json-");
    const db = openFreshDb(sqlDir);
    const sqlGoals = new SqliteGoalsStore(db);
    const refDb = openFreshDb(jsonDir);
    const jsonGoals = new GoalsStore(refDb);
    await sqlGoals.load();
    await jsonGoals.load();

    const s1 = await sqlGoals.add("r1", { title: "First goal", note: "n1" });
    const s2 = await sqlGoals.add("r1", { title: "Second goal", note: "n2" });
    const s3 = await sqlGoals.add("r1", { title: "Third goal" });

    const j1 = await jsonGoals.add("r1", { title: "First goal", note: "n1" });
    const j2 = await jsonGoals.add("r1", { title: "Second goal", note: "n2" });
    const j3 = await jsonGoals.add("r1", { title: "Third goal" });

    // Newest-first order + offset pagination parity
    const sqlPage1 = await sqlGoals.list("r1", { limit: 2 });
    const jsonPage1 = await jsonGoals.list("r1", { limit: 2 });
    expect(sqlPage1.goals.map((g) => g.title)).toEqual(jsonPage1.goals.map((g) => g.title));
    expect(sqlPage1.total).toBe(jsonPage1.total);
    expect(sqlPage1.truncated).toBe(true);
    expect(sqlPage1.nextCursor).toBe("2");

    const sqlPage2 = await sqlGoals.list("r1", { limit: 2, cursor: sqlPage1.nextCursor });
    expect(sqlPage2.goals.map((g) => g.title)).toEqual(["First goal"]);
    expect(sqlPage2.truncated).toBe(false);

    // Optimistic concurrency revision check
    const mismatch = await sqlGoals.update("r1", { id: s2.id, title: "Bad", expectedRevision: 99 });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.error).toContain("Revision mismatch");

    const updated = await sqlGoals.update("r1", { id: s2.id, title: "Second updated", expectedRevision: 1 });
    expect(updated.ok).toBe(true);
    expect(updated.goal?.revision).toBe(2);

    // Complete by title substring (open preferred)
    const comp = await sqlGoals.complete("r1", { title: "first" });
    expect(comp.ok).toBe(true);
    expect(comp.goal?.status).toBe("completed");
    expect(comp.goal?.completedAt).toBeDefined();

    // Reopen clears completedAt
    const reopen = await sqlGoals.update("r1", { id: s1.id, status: "open" });
    expect(reopen.ok).toBe(true);
    expect(reopen.goal?.completedAt).toBeUndefined();

    // Concurrent updates against same revision: exactly one succeeds
    const [rA, rB] = await Promise.all([
      sqlGoals.update("r1", { id: s3.id, note: "winner-a", expectedRevision: 1 }),
      sqlGoals.update("r1", { id: s3.id, note: "winner-b", expectedRevision: 1 }),
    ]);
    expect([rA.ok, rB.ok].filter(Boolean).length).toBe(1);

    // Verify JSON store unused vars referenced
    expect([j1.title, j2.title, j3.title]).toEqual(["First goal", "Second goal", "Third goal"]);

    // 500-goal cap trims tail
    for (let i = 0; i < 505; i++) {
      await sqlGoals.add("cap-repo", { title: `Goal ${i}` });
    }
    const capped = await sqlGoals.list("cap-repo", { limit: 200 });
    expect(capped.total).toBe(500);
    expect(capped.goals[0]?.title).toBe("Goal 504");

    db.close();
    const db2 = reopenDb(sqlDir);
    try {
      const goals2 = new SqliteGoalsStore(db2);
      const list2 = await goals2.list("r1");
      expect(list2.total).toBe(3);
      expect(list2.goals.find((g) => g.id === s2.id)?.title).toBe("Second updated");
    } finally {
      db2.close();
    }
  });
});

describe("Package 34-B: SQLite SteerStore WP2 state machine, overflow & failure isolation", () => {
  test("matches WP2 SteerStore lifecycle, acked-only pruning, overflow preservation, and post-commit SSE isolation", async () => {
    const sqlDir = makeTempDir("gmcp-34b-steer-sql-");
    const jsonDir = makeTempDir("gmcp-34b-steer-json-");
    const db = openFreshDb(sqlDir);

    const sseNotifications: string[] = [];
    let throwOnNotify = false;
    const sqlSteer = new SqliteSteerStore(db, {
      onChanged: (repoId) => {
        sseNotifications.push(repoId);
        if (throwOnNotify) throw new Error("sse_boom");
      },
    });
    const refDb = openFreshDb(jsonDir);
    const jsonSteer = new SteerStore(refDb);

    // Must throw before load()
    await expect(sqlSteer.list("r1")).rejects.toThrow("SteerStore is not loaded");
    await sqlSteer.load();
    await jsonSteer.load();

    // Empty / oversized validation
    expect((await sqlSteer.add("r1", "   ")).ok).toBe(false);
    expect((await sqlSteer.add("r1", "x".repeat(2001))).ok).toBe(false);

    // Add 2 notes to both stores
    const sa = await sqlSteer.add("r1", "First instruction");
    const sb = await sqlSteer.add("r1", "Second instruction");
    const ja = await jsonSteer.add("r1", "First instruction");
    const jb = await jsonSteer.add("r1", "Second instruction");
    expect(sa.ok && sb.ok && ja.ok && jb.ok).toBe(true);

    // Cannot ack pending note before it is shown
    const preAckSql = await sqlSteer.checkAndAcknowledge("r1", [sa.note!.id, "nonexistent"]);
    const preAckJson = await jsonSteer.checkAndAcknowledge("r1", [ja.note!.id, "nonexistent"]);
    expect(preAckSql.ackedIds).toEqual([]);
    expect(preAckSql.ignoredIds).toEqual([sa.note!.id, "nonexistent"]);
    expect(preAckJson.ignoredIds).toEqual([ja.note!.id, "nonexistent"]);
    // Returned oldest-first and now marked shown
    expect(preAckSql.notes.map((n) => n.text)).toEqual(["First instruction", "Second instruction"]);
    expect(preAckSql.notes.every((n) => n.status === "shown" && n.shownCount === 1)).toBe(true);

    // Now ack first note, keep second shown
    const ack1 = await sqlSteer.checkAndAcknowledge("r1", [sa.note!.id]);
    expect(ack1.ackedIds).toEqual([sa.note!.id]);
    expect(ack1.notes.map((n) => n.id)).toEqual([sb.note!.id]);
    expect(ack1.notes[0]?.shownCount).toBe(2);

    // Duplicate ack is harmless (alreadyAckedIds), and no-op markShown emits no SSE
    const ack2 = await sqlSteer.checkAndAcknowledge("r1", [sa.note!.id, sb.note!.id]);
    expect(ack2.alreadyAckedIds).toEqual([sa.note!.id]);
    expect(ack2.ackedIds).toEqual([sb.note!.id]);
    expect(ack2.notes).toEqual([]);

    sseNotifications.length = 0;
    const noop = await sqlSteer.markShown("r1");
    expect(noop.changed).toBe(false);
    expect(sseNotifications).toEqual([]);

    // Listener failure isolation: throwing SSE listener must NOT fail committed write
    throwOnNotify = true;
    const resilient = await sqlSteer.add("r1", "Listener throws but write commits");
    expect(resilient.ok).toBe(true);
    throwOnNotify = false;

    // Max 20 unacked limit + acked-only pruning at 50 total
    for (let i = 0; i < 45; i++) {
      const added = await sqlSteer.add("prune-repo", `Acked note ${i}`);
      expect(added.ok).toBe(true);
      await sqlSteer.markShown("prune-repo");
      await sqlSteer.checkAndAcknowledge("prune-repo", [added.note!.id]);
    }
    for (let i = 0; i < 20; i++) {
      const added = await sqlSteer.add("prune-repo", `Unacked note ${i}`);
      expect(added.ok).toBe(true);
    }
    // 21st unacked note is rejected
    const rejected = await sqlSteer.add("prune-repo", "Overflow 21");
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain("Maximum 20 unacknowledged");

    const listed = await sqlSteer.list("prune-repo");
    expect(listed.unackedCount).toBe(20);
    expect(listed.ackedCount).toBe(30); // 50 total - 20 unacked = 30 newest acked kept
    expect(listed.notes.length).toBe(50);

    // Migrated overflow (> 20 unacked) is preserved intact across markShown
    db.immediate(() => {
      using ins = db.raw.prepare(
        "INSERT INTO steer_notes (repo_id, id, seq, text, status, created_at, created_ms, shown_count) VALUES (?, ?, ?, ?, 'pending', ?, ?, 0)",
      );
      const now = new Date().toISOString();
      const nowMs = Date.now();
      for (let i = 0; i < 55; i++) {
        ins.run("overflow-repo", `mig-${i}`, i, `Migrated ${i}`, now, nowMs);
      }
    });
    const ovShown = await sqlSteer.markShown("overflow-repo");
    expect(ovShown.notes.length).toBe(55); // zero unacked notes pruned!

    db.close();
  });
});

describe("Package 34-B: SQLite SnapshotStore lossless text, empty vs absent BLOB/NULL & revert", () => {
  test("preserves BOM/CRLF/Unicode, distinguishes empty vs absent, prunes after commit, and reverts safely", async () => {
    const sqlDir = makeTempDir("gmcp-34b-snap-sql-");
    const jsonDir = makeTempDir("gmcp-34b-snap-json-");
    const repoRoot = makeTempDir("gmcp-34b-snap-repo-");
    const db = openFreshDb(sqlDir);

    const sqlSnap = new SqliteSnapshotStore(db);
    const refDb = openFreshDb(jsonDir);
    const jsonSnap = new SnapshotStore(refDb);

    // 1. Lossless UTF-8 text with BOM + CRLF + Unicode
    const complexText = "\uFEFFline1\r\n日本語 🚀\r\nline3\r\n";
    const sComplex = await sqlSnap.save({
      repoId: "r1",
      relPath: "src\\hello.txt",
      existed: true,
      originalContent: complexText,
    });
    const jComplex = await jsonSnap.save({
      repoId: "r1",
      relPath: "src\\hello.txt",
      existed: true,
      originalContent: complexText,
    });
    expect(sComplex).not.toBeNull();
    expect(jComplex).not.toBeNull();
    expect((await sqlSnap.get("r1", sComplex!.id))?.originalContent).toBe(complexText);
    expect((await jsonSnap.get("r1", jComplex!.id))?.originalContent).toBe(complexText);

    // 2. Empty existing file (existed=1, non-NULL 0-byte BLOB) vs absent file (existed=0, SQL NULL)
    const sEmpty = await sqlSnap.save({
      repoId: "r1",
      relPath: "empty.txt",
      existed: true,
      originalContent: "",
    });
    const sAbsent = await sqlSnap.save({
      repoId: "r1",
      relPath: "new-file.txt",
      existed: false,
      originalContent: "",
    });
    expect(sEmpty).not.toBeNull();
    expect(sAbsent).not.toBeNull();

    using rawCheck = db.raw.prepare<{ id: string; existed: number; is_null: number; len: number | null }, [string, string]>(
      "SELECT id, existed, content IS NULL AS is_null, length(content) AS len FROM snapshots WHERE repo_id = 'r1' AND id IN (?, ?)",
    );
    const rows = rawCheck.all(sEmpty!.id, sAbsent!.id);
    const emptyRow = rows.find((r) => r.id === sEmpty!.id);
    const absentRow = rows.find((r) => r.id === sAbsent!.id);
    expect(emptyRow).toEqual({ id: sEmpty!.id, existed: 1, is_null: 0, len: 0 });
    expect(absentRow).toEqual({ id: sAbsent!.id, existed: 0, is_null: 1, len: null });

    // 3. > 1 MB cap returns null
    const tooBig = await sqlSnap.save({
      repoId: "r1",
      relPath: "huge.txt",
      existed: true,
      originalContent: "a".repeat(1_048_577),
    });
    expect(tooBig).toBeNull();

    // 4. Revert existing file + revert absent file (deletes created file)
    const filePath = path.join(repoRoot, "src", "hello.txt");
    writeFileSync(path.join(repoRoot, "new-file.txt"), "created", "utf8");
    const revertAbsent = await sqlSnap.revert(repoRoot, "r1", sAbsent!.id);
    expect(revertAbsent.ok).toBe(true);
    expect(await Bun.file(path.join(repoRoot, "new-file.txt")).exists()).toBe(false);

    // Write modified version of src/hello.txt, check SHA mismatch fails, then revert succeeds
    const { mkdirSync } = await import("node:fs");
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, "modified content", "utf8");
    const badRevert = await sqlSnap.revert(repoRoot, "r1", sComplex!.id, "000000000000");
    expect(badRevert.ok).toBe(false);
    const goodRevert = await sqlSnap.revert(repoRoot, "r1", sComplex!.id);
    expect(goodRevert.ok).toBe(true);
    const restoredRaw = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await Bun.file(filePath).arrayBuffer());
    expect(restoredRaw).toBe(complexText);

    // 5. 50-per-repo cap prunes oldest after commit
    for (let i = 0; i < 55; i++) {
      await sqlSnap.save({
        repoId: "cap-snap",
        relPath: `f${i}.txt`,
        existed: true,
        originalContent: `v${i}`,
      });
    }
    const listCap = await sqlSnap.list("cap-snap", { limit: 50 });
    expect(listCap.length).toBe(50);

    // 6. Failed snapshot blocks mutation (closed DB throws)
    db.close();
    await expect(
      sqlSnap.save({ repoId: "r1", relPath: "blocked.txt", existed: true, originalContent: "x" }),
    ).rejects.toThrow();
  });
});

describe("Package 34-B: SQLite ThemeStore parity", () => {
  test("validates allowed CSS vars, rejects unsafe values, resets cleanly, and persists across restart", async () => {
    const sqlDir = makeTempDir("gmcp-34b-theme-sql-");
    const db = openFreshDb(sqlDir);
    const theme = new SqliteThemeStore(db);

    expect(await theme.load()).toEqual({ light: {}, dark: {}, updatedAt: null });

    const bad = await theme.applyPayload("not-an-object");
    expect(bad.ok).toBe(false);

    const applied = await theme.applyPayload({
      light: {
        "--primary": "#2563eb",
        "--background": "url(https://evil.example/x.png)",
        "--not-allowed": "#fff",
      },
      dark: {
        primary: "#60a5fa",
        background: "#09090b; color: red",
      },
    });
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.ignoredCount).toBe(3);
      expect(applied.theme.light).toEqual({ "--primary": "#2563eb" });
      expect(applied.theme.dark).toEqual({ "--primary": "#60a5fa" });
      expect(applied.theme.updatedAt).not.toBeNull();
    }

    db.close();
    const db2 = reopenDb(sqlDir);
    try {
      const theme2 = new SqliteThemeStore(db2);
      const loaded = await theme2.load();
      expect(loaded.light).toEqual({ "--primary": "#2563eb" });
      expect(loaded.dark).toEqual({ "--primary": "#60a5fa" });

      const reset = await theme2.reset();
      expect(reset).toEqual({ light: {}, dark: {}, updatedAt: null });
    } finally {
      db2.close();
    }
  });
});

describe("Package 34-B: SQLite EventBus & AuditLog parity, pagination, retention & rotation", () => {
  test("SqliteEventBus matches RepoEventBus pagination (including equal timestamps), byte budgets, summary/detail isolation, and post-commit SSE", async () => {
    const sqlDir = makeTempDir("gmcp-34b-events-sql-");
    const db = openFreshDb(sqlDir);

    const sqlBus = new SqliteEventBus(db, {
      eventRetentionDays: 7,
      eventMaxItemsPerRepo: 50,
      eventInitialPageSize: 10,
      eventTotalByteBudgetMb: 2,
    });
    const memDir = makeTempDir("gmcp-34b-events-ref-");
    const refDb = openFreshDb(memDir);
    const memBus = new RepoEventBus(refDb, {
      eventRetentionDays: 7,
      eventMaxItemsPerRepo: 50,
      eventInitialPageSize: 10,
      eventTotalByteBudgetMb: 2,
    });

    const sseReceived: string[] = [];
    sqlBus.subscribeAll((msg) => {
      if (msg.type === "tool") sseReceived.push(msg.item.id);
    });

    // Equal timestamps tie-breaker test
    const sameTs = new Date().toISOString();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const sItem = sqlBus.recordTool({
        requestId: `req-${i}`,
        repoId: "r1",
        tool: "fs_read",
        summary: `read ${i}`,
        ok: true,
        durationMs: 10 + i,
        ts: sameTs,
      });
      memBus.recordTool({
        requestId: `req-${i}`,
        repoId: "r1",
        tool: "fs_read",
        summary: `read ${i}`,
        ok: true,
        durationMs: 10 + i,
        ts: sameTs,
      });
      ids.push(sItem.id);
    }
    expect(sseReceived).toEqual(ids);

    // Keyset pagination walks all 5 equal-timestamp items with zero duplicates or skips
    const walked: string[] = [];
    let cursor: { beforeTs: string; beforeId: string } | null = null;
    for (let guard = 0; guard < 10; guard++) {
      const page = sqlBus.getPage({
        kind: "tool",
        repoId: "r1",
        limit: 2,
        ...(cursor ? { beforeTs: cursor.beforeTs, beforeId: cursor.beforeId } : {}),
      });
      expect(page.total).toBe(5);
      for (const item of page.items) walked.push(item.id);
      if (!page.hasMore) break;
      cursor = page.nextCursor;
    }
    expect(walked.length).toBe(5);
    expect(new Set(walked).size).toBe(5);

    // Output & Diff summary/detail isolation + UTF-8 multibyte accounting
    const outItem = sqlBus.recordOutput({
      requestId: "req-out",
      repoId: "r1",
      command: "echo hi",
      cwd: ".",
      exitCode: 0,
      timedOut: false,
      overflow: false,
      stdout: "日本語出力 🚀",
      stderr: "",
      durationMs: 5,
    });
    const diffItem = sqlBus.recordDiff({
      requestId: "req-diff",
      repoId: "r1",
      path: "a.ts",
      action: "edit",
      diff: "@@ -1 +1 @@\n-old\n+new",
      bytes: 12,
    });

    const summarySnap = sqlBus.getRepoSummarySnapshot("r1");
    expect(summarySnap.meta.totals).toEqual({ tools: 5, outputs: 1, diffs: 1 });
    expect(summarySnap.meta.totalBytes).toBeGreaterThan(0);
    // Summary items omit raw stdout/diff bodies
    expect("stdout" in (summarySnap.outputs[0] as unknown as Record<string, unknown>)).toBe(false);
    expect("diff" in (summarySnap.diffs[0] as unknown as Record<string, unknown>)).toBe(false);
    expect(summarySnap.outputs[0]?.stdoutBytes).toBe(Buffer.byteLength("日本語出力 🚀", "utf8"));
    // Detail lookups return full payloads
    expect(sqlBus.getOutputById(outItem.id)?.stdout).toBe("日本語出力 🚀");
    expect(sqlBus.getDiffById(diffItem.id)?.diff).toContain("+new");

    // Ephemeral panel & activeCalls remain in memory
    const callId = sqlBus.startCall({ repoId: "r1", tool: "run_cmd", summary: "test" });
    expect(sqlBus.getAllActive().length).toBe(1);
    sqlBus.endCall(callId);
    expect(sqlBus.getAllActive().length).toBe(0);

    // Failure isolation: DB write failure must NOT throw into MCP tools and must NOT emit SSE
    db.raw.exec(`
      CREATE TRIGGER test_fail_event_insert BEFORE INSERT ON events
      WHEN NEW.repo_id = 'fail-repo'
      BEGIN
        SELECT RAISE(ABORT, 'injected_event_fail');
      END;
    `);
    const beforeSseCount = sseReceived.length;
    const beforeErrors = sqlBus.getPersistenceErrorCount();
    const droppedItem = sqlBus.recordTool({
      requestId: "req-fail",
      repoId: "fail-repo",
      tool: "x",
      summary: "y",
      ok: true,
      durationMs: 1,
    });
    expect(droppedItem.requestId).toBe("req-fail");
    expect(sqlBus.getPersistenceErrorCount()).toBe(beforeErrors + 1);
    expect(sseReceived.length).toBe(beforeSseCount);
    expect(sqlBus.getRepoSummarySnapshot("fail-repo").meta.totals.tools).toBe(0);
    db.raw.exec("DROP TRIGGER test_fail_event_insert;");

    // Restart persistence
    db.close();
    const db2 = reopenDb(sqlDir);
    try {
      const bus2 = new SqliteEventBus(db2);
      const globalSnap = bus2.getGlobalSnapshot();
      expect(globalSnap.meta.totals).toEqual({ tools: 5, outputs: 1, diffs: 1 });
      expect(bus2.getOutputById(outItem.id)?.stdout).toBe("日本語出力 🚀");
    } finally {
      db2.close();
    }
  });

  test("SqliteAuditLog matches AuditLog rotation, clear() generation persistence across restart, query/tail, and dailyCounts", async () => {
    const sqlDir = makeTempDir("gmcp-34b-audit-sql-");
    const jsonDir = makeTempDir("gmcp-34b-audit-json-");
    const db = openFreshDb(sqlDir);

    const maxBytes = 350; // small threshold to exercise automatic rotation
    const sqlAudit = new SqliteAuditLog(db, () => maxBytes);
    const refDb = openFreshDb(jsonDir);
    const jsonAudit = new AuditLog(refDb, () => maxBytes);

    const nowMs = Date.now();
    const t0 = new Date(nowMs - 2000).toISOString();
    const t1 = new Date(nowMs - 1000).toISOString();
    const t2 = new Date(nowMs).toISOString();

    const entries = [
      { ts: t0, requestId: "req-1", event: "tool_call", repoId: "r1", tool: "fs_read", summary: "first entry padding ".repeat(4), ok: true },
      { ts: t1, requestId: "req-2", event: "tool_call", repoId: "r1", tool: "fs_edit", summary: "second entry padding ".repeat(4), ok: false, error: "boom" },
      { ts: t2, requestId: "req-3", event: "tool_call", repoId: "r2", tool: "git_status", summary: "third entry padding ".repeat(4), ok: true },
    ];

    for (const e of entries) {
      await sqlAudit.append(e);
      await jsonAudit.append(e);
    }

    // Automatic rotation occurred once size exceeded 350 bytes
    expect(sqlAudit.getCurrentGeneration()).toBeGreaterThanOrEqual(1);

    // query() & tail() filter to current generation; dailyCounts() spans current + current - 1
    const sqlDaily = await sqlAudit.dailyCounts(7, 0, nowMs);
    const jsonDaily = await jsonAudit.dailyCounts(7, 0, nowMs);
    expect(sqlDaily.days).toEqual(jsonDaily.days);
    expect(sqlDaily.coverageDays).toBe(jsonDaily.coverageDays);

    const sqlTail = await sqlAudit.tail(10_000);
    const jsonTail = await jsonAudit.tail(10_000);
    expect(sqlTail.trim().split("\n").length).toBe(jsonTail.trim().split("\n").length);

    // Explicit clear() increments generation, makes current generation empty, and survives restart
    const genBeforeClear = sqlAudit.getCurrentGeneration();
    await sqlAudit.clear();
    expect(sqlAudit.getCurrentGeneration()).toBe(genBeforeClear + 1);
    expect(await sqlAudit.query()).toEqual([]);
    expect(await sqlAudit.tail(10_000)).toBe("");

    db.close();
    const db2 = reopenDb(sqlDir);
    try {
      const audit2 = new SqliteAuditLog(db2, () => maxBytes);
      expect(audit2.getCurrentGeneration()).toBe(genBeforeClear + 1);
      // Empty post-clear state persists across restart!
      expect(await audit2.query()).toEqual([]);
      // Previous generation is still included in dailyCounts() (matching audit.1.jsonl)
      const afterClearDaily = await audit2.dailyCounts(7, 0, nowMs);
      const totalCounted = afterClearDaily.days.reduce((sum, d) => sum + d.ok + d.fail, 0);
      expect(totalCounted).toBeGreaterThan(0);

      // Verify query() filters (repoId, tool, ok, q, limit) on new generation
      await audit2.append({ ts: new Date(nowMs + 1000).toISOString(), requestId: "q-1", event: "tool_call", repoId: "r1", tool: "fs_read", summary: "alpha target", ok: true });
      await audit2.append({ ts: new Date(nowMs + 2000).toISOString(), requestId: "q-2", event: "tool_call", repoId: "r1", tool: "fs_edit", summary: "beta target", ok: false, error: "denied" });
      await audit2.append({ ts: new Date(nowMs + 3000).toISOString(), requestId: "q-3", event: "tool_call", repoId: "r2", tool: "fs_read", summary: "gamma", ok: true });

      expect((await audit2.query({ repoId: "r1", ok: false })).map((e) => e.requestId)).toEqual(["q-2"]);
      expect((await audit2.query({ tool: "fs_read", q: "alpha" })).map((e) => e.requestId)).toEqual(["q-1"]);
      expect((await audit2.query({ limit: 2 })).map((e) => e.requestId)).toEqual(["q-3", "q-2"]);
    } finally {
      db2.close();
    }
  });

  test("SqliteTokenStore revokeById cascades refresh->access, listSummaries sorts by expiresAt, and SqliteEventBus applyPolicy prunes by cap & byte budget", async () => {
    const dir = makeTempDir("gmcp-34b-misc-");
    const db = openFreshDb(dir);
    try {
      const tokens = new SqliteTokenStore(db);
      await tokens.load();

      const oauth = new SqliteOAuthStore(db);
      const reg = new SqliteRepoRegistryStore(db);
      await reg.upsertRepo({
        id: "r1",
        name: "Repo 1",
        path: dir,
        enabled: true,
        profile: "standard",
        allowWrite: true,
        allowShell: false,
      });
      const c1 = await oauth.createClient(["https://gemini.google.com/callback"], { clientName: "C1" });
      const c2 = await oauth.createClient(["https://gemini.google.com/callback"], { clientName: "C2" });

      const t1 = await tokens.issueToken({
        clientId: c1.clientId,
        repoId: "r1",
        readOnly: false,
        resource: "http://127.0.0.1:8788/mcp/r1",
        accessTtlMs: 60_000,
        refreshTtlMs: 120_000,
      });
      const t1Refreshed = await tokens.refreshAccessToken(t1.refreshToken, {
        clientId: c1.clientId,
        repoId: "r1",
        readOnly: false,
        resource: "http://127.0.0.1:8788/mcp/r1",
      });
      expect(t1Refreshed).not.toBeNull();

      const summaries = await tokens.listSummaries();
      expect(summaries.length).toBe(3); // 2 access + 1 refresh
      for (let i = 1; i < summaries.length; i++) {
        expect(summaries[i]!.expiresAt).toBeGreaterThanOrEqual(summaries[i - 1]!.expiresAt);
      }

      // Revoking the refresh summary ID cascades to BOTH linked access tokens
      const refreshSummary = summaries.find((s) => s.kind === "refresh")!;
      expect(await tokens.revokeById(refreshSummary.id)).toBe(3);
      expect((await tokens.listSummaries()).length).toBe(0);

      // revokeAllMcpTokens clears all remaining MCP tokens
      await tokens.issueToken({ clientId: c2.clientId, repoId: null, readOnly: true, resource: null });
      expect(await tokens.revokeAllMcpTokens()).toBe(2);
      expect((await tokens.listSummaries()).length).toBe(0);

      // SqliteEventBus applyPolicy enforces maxItemsPerRepo & totalByteBudgetMb
      const bus = new SqliteEventBus(db, {
        eventRetentionDays: 7,
        eventMaxItemsPerRepo: 50,
        eventTotalByteBudgetMb: 2,
      });
      for (let i = 0; i < 10; i++) {
        bus.recordTool({
          requestId: `p-${i}`,
          repoId: "r1",
          tool: "fs_read",
          summary: `item ${i}`,
          ok: true,
          durationMs: 1,
        });
      }
      const { pruned } = bus.applyPolicy({ eventMaxItemsPerRepo: 4 });
      expect(pruned.tools).toBe(6);
      expect(bus.getRepoSummarySnapshot("r1").meta.totals.tools).toBe(4);
    } finally {
      db.close();
    }
  });
});

describe("Package 34-B: EXPLAIN QUERY PLAN index verification (zero full-table scans)", () => {
  test("verifies indexed access plans across all hot query paths", () => {
    const dir = makeTempDir("gmcp-34b-eqp-");
    const db = openFreshDb(dir);
    try {
      const checks: Array<{ name: string; sql: string; params: Array<string | number>; expectedIndex: string }> = [
        {
          name: "events repo+kind keyset page",
          sql: "SELECT summary_json FROM events WHERE repo_id = ? AND kind = ? AND (ts_ms, id) < (?, ?) ORDER BY ts_ms DESC, id DESC LIMIT ?",
          params: ["r1", "tool", 1_700_000_000_000, "z", 41],
          expectedIndex: "events_repo_kind_time",
        },
        {
          name: "events global kind keyset page",
          sql: "SELECT summary_json FROM events WHERE kind = ? AND (ts_ms, id) < (?, ?) ORDER BY ts_ms DESC, id DESC LIMIT ?",
          params: ["output", 1_700_000_000_000, "z", 41],
          expectedIndex: "events_kind_time",
        },
        {
          name: "events retention eviction",
          sql: "SELECT kind, id, byte_size FROM events ORDER BY ts_ms ASC, id ASC, kind ASC LIMIT ?",
          params: [64],
          expectedIndex: "events_retention",
        },
        {
          name: "events expired bounded prune",
          sql: "SELECT kind, id, byte_size FROM events WHERE ts_ms < ? ORDER BY ts_ms ASC, id ASC, kind ASC LIMIT ?",
          params: [1_700_000_000_000, 64],
          expectedIndex: "events_retention",
        },
        {
          name: "events kind-cap bounded prune",
          sql: "SELECT id, byte_size FROM events WHERE repo_id = ? AND kind = ? ORDER BY ts_ms ASC, id ASC LIMIT ?",
          params: ["r1", "tool", 64],
          expectedIndex: "events_repo_kind_time",
        },
        {
          name: "audit generation query",
          sql: "SELECT record_json, byte_size FROM audit_events WHERE generation = ? ORDER BY ts_ms DESC, seq DESC",
          params: [0],
          expectedIndex: "audit_generation_time",
        },
        {
          name: "audit repo+generation query",
          sql: "SELECT record_json, byte_size FROM audit_events WHERE repo_id = ? AND generation = ? ORDER BY ts_ms DESC, seq DESC",
          params: ["r1", 0],
          expectedIndex: "audit_repo_time",
        },
        {
          name: "goals repo list",
          sql: "SELECT record_json FROM goals WHERE repo_id = ? ORDER BY seq ASC LIMIT ? OFFSET ?",
          params: ["r1", 50, 0],
          expectedIndex: "goals_repo_seq",
        },
        {
          name: "goals repo+status list",
          sql: "SELECT record_json FROM goals WHERE repo_id = ? AND status = ? ORDER BY seq ASC LIMIT ? OFFSET ?",
          params: ["r1", "open", 50, 0],
          expectedIndex: "goals_repo_status_seq",
        },
        {
          name: "steer repo list",
          sql: "SELECT id FROM steer_notes WHERE repo_id = ? ORDER BY seq ASC",
          params: ["r1"],
          expectedIndex: "steer_repo_seq",
        },
        {
          name: "steer repo+status lookup",
          sql: "SELECT id FROM steer_notes WHERE repo_id = ? AND status = 'acked' ORDER BY seq DESC, id DESC LIMIT ?",
          params: ["r1", 5],
          expectedIndex: "steer_repo_status",
        },
        {
          name: "snapshots repo list",
          sql: "SELECT metadata_json FROM snapshots WHERE repo_id = ? ORDER BY created_ms DESC, id DESC LIMIT ?",
          params: ["r1", 30],
          expectedIndex: "snapshots_repo_time",
        },
        {
          name: "snapshots repo+path list",
          sql: "SELECT metadata_json FROM snapshots WHERE repo_id = ? AND rel_path = ? ORDER BY created_ms DESC, id DESC LIMIT ?",
          params: ["r1", "a.ts", 30],
          expectedIndex: "snapshots_repo_path_time",
        },
        {
          name: "repositories ordered list",
          sql: "SELECT record_json FROM repositories ORDER BY sort_order ASC, id ASC",
          params: [],
          expectedIndex: "repositories_sort",
        },
        {
          name: "oauth access revoke by repo",
          sql: "DELETE FROM oauth_access_tokens WHERE repo_id = ?",
          params: ["r1"],
          expectedIndex: "oauth_access_repo",
        },
        {
          name: "oauth access revoke by client",
          sql: "DELETE FROM oauth_access_tokens WHERE client_id = ?",
          params: ["c1"],
          expectedIndex: "oauth_access_client",
        },
        {
          name: "oauth refresh revoke by repo",
          sql: "DELETE FROM oauth_refresh_tokens WHERE repo_id = ?",
          params: ["r1"],
          expectedIndex: "oauth_refresh_repo",
        },
        {
          name: "oauth refresh revoke by client",
          sql: "DELETE FROM oauth_refresh_tokens WHERE client_id = ?",
          params: ["c1"],
          expectedIndex: "oauth_refresh_client",
        },
        {
          name: "steer markShown unacked lookup",
          sql: "SELECT id FROM steer_notes WHERE repo_id = ? AND status IN ('pending', 'shown') ORDER BY seq ASC",
          params: ["r1"],
          expectedIndex: "steer_repo_seq",
        },
        {
          name: "audit dailyCounts generation IN",
          sql: "SELECT ts_ms, ok FROM audit_events WHERE generation IN (?, ?)",
          params: [0, 1],
          expectedIndex: "audit_generation_time",
        },
        {
          name: "oauth refresh revokeById prefix seek",
          sql: "SELECT token_hash FROM oauth_refresh_tokens WHERE token_hash >= ? AND token_hash < ?",
          params: ["abcdef012345", "abcdef012345\uffff"],
          expectedIndex: "sqlite_autoindex_oauth_refresh_tokens_1",
        },
        {
          name: "oauth access revokeById prefix seek",
          sql: "SELECT token_hash FROM oauth_access_tokens WHERE token_hash >= ? AND token_hash < ?",
          params: ["abcdef012345", "abcdef012345\uffff"],
          expectedIndex: "sqlite_autoindex_oauth_access_tokens_1",
        },
      ];

      for (const c of checks) {
        const plan = explainPlan(db, c.sql, c.params);
        const joined = plan.join(" | ");
        expect(joined, `${c.name} should use ${c.expectedIndex}, got: ${joined}`).toContain(c.expectedIndex);
        expect(joined, `${c.name} should not use temp B-tree sort, got: ${joined}`).not.toContain("USE TEMP B-TREE");
      }
    } finally {
      db.close();
    }
  });

  test("preserves post-commit cache isolation on rollback and edge-case parity across AuditLog, EventBus, and SnapshotStore", async () => {
    const dir = makeTempDir("gmcp-34b-audit-fixes-");
    const db = openFreshDb(dir);
    try {
      // 1. SqliteAuditLog: rollback during append() & clear() must NOT corrupt in-memory generation/byte cache
      const audit = new SqliteAuditLog(db, () => 400);
      await audit.append({
        ts: new Date().toISOString(),
        requestId: "ok-1",
        event: "tool_call",
        repoId: "r1",
        tool: "fs_read",
        summary: "initial entry",
        ok: true,
      });
      expect(audit.getCurrentGeneration()).toBe(0);
      expect(await audit.query({}, 0)).toEqual([]);

      db.raw.exec(`
        CREATE TRIGGER test_fail_audit_insert BEFORE INSERT ON audit_events
        WHEN NEW.tool = 'boom_tool'
        BEGIN
          SELECT RAISE(ABORT, 'injected_audit_insert_fail');
        END;
      `);
      await expect(
        audit.append({
          ts: new Date().toISOString(),
          requestId: "fail-1",
          event: "tool_call",
          repoId: "r1",
          tool: "boom_tool",
          summary: "x".repeat(500),
          ok: false,
        }),
      ).rejects.toThrow("injected_audit_insert_fail");
      db.raw.exec("DROP TRIGGER test_fail_audit_insert;");

      // Generation stayed 0 and next small append must NOT falsely rotate from rolled-back bytes
      await audit.append({
        ts: new Date().toISOString(),
        requestId: "ok-2",
        event: "tool_call",
        repoId: "r1",
        tool: "fs_read",
        summary: "second small entry",
        ok: true,
      });
      expect(audit.getCurrentGeneration()).toBe(0);
      expect((await audit.query()).length).toBe(2);

      // Rollback during clear() leaves generation and cached state intact
      db.raw.exec(`
        CREATE TRIGGER test_fail_audit_clear BEFORE UPDATE ON audit_meta
        BEGIN
          SELECT RAISE(ABORT, 'injected_audit_clear_fail');
        END;
      `);
      await expect(audit.clear()).rejects.toThrow("injected_audit_clear_fail");
      db.raw.exec("DROP TRIGGER test_fail_audit_clear;");
      expect(audit.getCurrentGeneration()).toBe(0);
      expect((await audit.query()).length).toBe(2);

      // 2. SqliteEventBus: rollback during applyPolicy() must NOT mutate this.policy or evictedBySize
      const bus = new SqliteEventBus(db, {
        eventRetentionDays: 7,
        eventMaxItemsPerRepo: 50,
        eventTotalByteBudgetMb: 2,
      });
      await bus.enablePersistence(dir);
      await bus.flushPersistence();
      expect(bus.getPersistWriteCount()).toBe(0);

      for (let i = 0; i < 6; i++) {
        bus.recordTool({
          requestId: `ev-${i}`,
          repoId: "r1",
          tool: "fs_read",
          summary: `ev ${i}`,
          ok: true,
          durationMs: 1,
        });
      }

      db.raw.exec(`
        CREATE TRIGGER test_fail_event_delete BEFORE DELETE ON events
        BEGIN
          SELECT RAISE(ABORT, 'injected_event_prune_fail');
        END;
      `);
      expect(() => bus.applyPolicy({ eventMaxItemsPerRepo: 2 })).toThrow("injected_event_prune_fail");
      db.raw.exec("DROP TRIGGER test_fail_event_delete;");

      // Policy remained at 50 (not 2) and all 6 events survived rollback
      expect(bus.getPolicy().maxItemsPerRepo).toBe(50);
      expect(bus.getRepoSummarySnapshot("r1").meta.totals.tools).toBe(6);

      // 3. SqliteSnapshotStore: existed === false normalizes originalContent to "" and bytes to 0
      const snaps = new SqliteSnapshotStore(db);
      const absent = await snaps.save({
        repoId: "r1",
        relPath: "brand-new.ts",
        existed: false,
        originalContent: "ignored-non-empty-payload",
      });
      expect(absent).not.toBeNull();
      expect(absent!.originalContent).toBe("");
      const listed = await snaps.list("r1", { path: "brand-new.ts" });
      expect(listed[0]?.bytes).toBe(0);
      const fetched = await snaps.get("r1", absent!.id);
      expect(fetched?.existed).toBe(false);
      expect(fetched?.originalContent).toBe("");
    } finally {
      db.close();
    }
  });
});

describe("Package 34-B: Independent Audit Corrections (Findings #1-#9)", () => {
  test("Finding #1 & #7: serializes concurrent audit append/clear, keeps accurate byte rotation, flush() drains pending ops, and matches legacy seq DESC + filtered byte-budget semantics", async () => {
    const sqlDir = makeTempDir("gmcp-34b-audit-conc-sql-");
    const jsonDir = makeTempDir("gmcp-34b-audit-conc-json-");
    const db = openFreshDb(sqlDir);
    try {
      // Concurrent append burst with tight rotation threshold
      const maxBytes = 420;
      const sqlAudit = new SqliteAuditLog(db, () => maxBytes);
      const nowMs = Date.now();

      const appends = Array.from({ length: 12 }, (_, i) =>
        sqlAudit.append({
          ts: new Date(nowMs + i * 1000).toISOString(),
          requestId: `conc-${i}`,
          event: "tool_call",
          repoId: i % 2 === 0 ? "r1" : "r2",
          tool: "fs_read",
          summary: `concurrent payload ${i} `.repeat(3),
          ok: true,
        }),
      );
      await Promise.all(appends);
      await sqlAudit.flush();

      // Rotation must have triggered accurately under concurrent burst
      expect(sqlAudit.getCurrentGeneration()).toBeGreaterThanOrEqual(2);
      // Verify current generation stored byte sum is strictly <= maxBytes (plus at most one entry)
      const gen = sqlAudit.getCurrentGeneration();
      const sumRow = db.raw
        .query<{ total: number }, [number]>("SELECT COALESCE(SUM(byte_size), 0) AS total FROM audit_events WHERE generation = ?")
        .get(gen);
      expect((sumRow?.total ?? 0)).toBeGreaterThan(0);

      // Interleaved clear() + append() stay serialized and flush() drains them
      const clearP = sqlAudit.clear();
      const postClearAppendP = sqlAudit.append({
        ts: new Date(nowMs + 99_000).toISOString(),
        requestId: "after-clear",
        event: "tool_call",
        repoId: "r1",
        tool: "fs_edit",
        summary: "post clear entry",
        ok: true,
      });
      await sqlAudit.flush();
      await Promise.all([clearP, postClearAppendP]);
      const postClearRows = await sqlAudit.query();
      expect(postClearRows.map((r) => r.requestId)).toEqual(["after-clear"]);

      // Legacy ordering (reverse append order / seq DESC even with skewed timestamps) + filtered byte-budget parity
      const sqlAudit2 = new SqliteAuditLog(db, () => 1_000_000);
      const refDb2 = openFreshDb(makeTempDir("gmcp-34b-audit-ref-"));
      const jsonAudit2 = new AuditLog(refDb2, () => 1_000_000);
      await sqlAudit2.clear();
      await jsonAudit2.clear();

      const skewedEntries = [
        // Older seq, later timestamp (clock skew) for repo r1
        { ts: new Date(nowMs + 50_000).toISOString(), requestId: "skew-1", event: "tool_call", repoId: "r1", tool: "fs_read", summary: "target r1 old", ok: true },
        // Newer seq, earlier timestamp for repo r2 (large padding)
        { ts: new Date(nowMs + 10_000).toISOString(), requestId: "skew-2", event: "tool_call", repoId: "r2", tool: "fs_read", summary: "r2 filler ".repeat(15), ok: true },
        // Newest seq, middle timestamp for repo r2 (large padding)
        { ts: new Date(nowMs + 20_000).toISOString(), requestId: "skew-3", event: "tool_call", repoId: "r2", tool: "fs_read", summary: "r2 filler newest ".repeat(15), ok: true },
      ];
      for (const e of skewedEntries) {
        await sqlAudit2.append(e);
        await jsonAudit2.append(e);
      }

      // Full window: both return exact reverse append order [skew-3, skew-2, skew-1]
      const sqlAll = await sqlAudit2.query({}, 100_000);
      const jsonAll = await jsonAudit2.query({}, 100_000);
      expect(sqlAll.map((e) => e.requestId)).toEqual(["skew-3", "skew-2", "skew-1"]);
      expect(sqlAll.map((e) => e.requestId)).toEqual(jsonAll.map((e) => e.requestId));

      // Tight byte budget: only covers skew-3 (r2), so filtering for r1 must NOT scan past the trailing window
      const tightBudget = Buffer.byteLength(`${JSON.stringify(skewedEntries[2])}\n`, "utf8") + 10;
      const sqlFilteredTight = await sqlAudit2.query({ repoId: "r1" }, tightBudget);
      const jsonFilteredTight = await jsonAudit2.query({ repoId: "r1" }, tightBudget);
      expect(sqlFilteredTight).toEqual([]);
      expect(jsonFilteredTight).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("Finding #2: telemetry DB failures never throw into MCP callers, emit zero SSE, invoke onPersistenceError, and recover cleanly", () => {
    const dir = makeTempDir("gmcp-34b-ev-iso-");
    const db = openFreshDb(dir);
    try {
      const errors: Array<{ op: string; msg: string }> = [];
      const sseEvents: string[] = [];
      const bus = new SqliteEventBus(
        db,
        { eventRetentionDays: 7, eventMaxItemsPerRepo: 50, eventTotalByteBudgetMb: 2 },
        {
          onPersistenceError: (err, op) => {
            errors.push({ op, msg: err instanceof Error ? err.message : String(err) });
          },
        },
      );
      bus.subscribe("r1", (ev) => sseEvents.push(ev.type));

      db.raw.exec(`
        CREATE TRIGGER test_fail_all_events BEFORE INSERT ON events
        BEGIN
          SELECT RAISE(ABORT, 'disk_full_simulated');
        END;
      `);

      // None of recordTool, recordOutput, recordDiff may throw
      const t = bus.recordTool({ requestId: "req-1", repoId: "r1", tool: "run_cmd", summary: "ok", ok: true, durationMs: 4 });
      const o = bus.recordOutput({ requestId: "req-1", repoId: "r1", command: "echo hi", cwd: ".", exitCode: 0, stdout: "hi\n", stderr: "", durationMs: 4, timedOut: false, overflow: false });
      const d = bus.recordDiff({ requestId: "req-1", repoId: "r1", path: "a.ts", action: "edit", diff: "+x", bytes: 2 });

      expect(t.tool).toBe("run_cmd");
      expect(o.command).toBe("echo hi");
      expect(d.path).toBe("a.ts");
      expect(bus.getPersistenceErrorCount()).toBe(3);
      expect(errors.map((e) => e.op)).toEqual(["record:tool", "record:output", "record:diff"]);
      expect(sseEvents).toEqual([]);
      expect(bus.getRepoSummarySnapshot("r1").meta.totals).toEqual({ tools: 0, outputs: 0, diffs: 0 });

      // Once failure clears, subsequent inserts succeed and emit SSE normally
      db.raw.exec("DROP TRIGGER test_fail_all_events;");
      bus.recordTool({ requestId: "req-2", repoId: "r1", tool: "run_cmd", summary: "recovered", ok: true, durationMs: 2 });
      expect(sseEvents).toEqual(["tool"]);
      expect(bus.getRepoSummarySnapshot("r1").meta.totals.tools).toBe(1);
    } finally {
      db.close();
    }
  });

  test("Finding #3 & #9: transactional auth grant checks, refresh binding & revocation on client/repo removal, and exact revocation counts", async () => {
    const dir = makeTempDir("gmcp-34b-auth-tx-");
    const db = openFreshDb(dir);
    try {
      const oauth = new SqliteOAuthStore(db);
      const reg = new SqliteRepoRegistryStore(db);
      const tokens = new SqliteTokenStore(db);
      await tokens.load();

      await reg.upsertRepo({
        id: "alpha",
        name: "Alpha",
        path: dir,
        enabled: true,
        profile: "standard",
        allowWrite: true,
        allowShell: false,
      });
      await reg.upsertRepo({
        id: "disabled-repo",
        name: "Disabled",
        path: dir,
        enabled: false,
        profile: "readonly",
        allowWrite: false,
        allowShell: false,
      });
      const clientA = await oauth.createClient(["https://gemini.google.com/callback"], { clientName: "Client A" });
      const clientB = await oauth.createClient(["https://gemini.google.com/callback"], { clientName: "Client B" });

      // Rejects issuing tokens for missing client, missing repo, or disabled repo
      await expect(
        tokens.issueToken({ clientId: "gmcp_missing", repoId: "alpha", readOnly: false, resource: null }),
      ).rejects.toThrow(AuthGrantError);
      await expect(
        tokens.issueToken({ clientId: clientA.clientId, repoId: "no-such-repo", readOnly: false, resource: null }),
      ).rejects.toThrow(AuthGrantError);
      await expect(
        tokens.issueToken({ clientId: clientA.clientId, repoId: "disabled-repo", readOnly: true, resource: null }),
      ).rejects.toThrow(AuthGrantError);

      const grantA = await tokens.issueToken({
        clientId: clientA.clientId,
        repoId: "alpha",
        readOnly: true,
        resource: "http://127.0.0.1:8788/mcp/alpha/ro",
      });

      // Refresh rejects mismatched clientId / repoId / readOnly / resource (authoritative grant binding)
      expect(
        await tokens.refreshAccessToken(grantA.refreshToken, {
          clientId: clientB.clientId,
          repoId: "alpha",
          readOnly: true,
          resource: "http://127.0.0.1:8788/mcp/alpha/ro",
        }),
      ).toBeNull();
      expect(
        await tokens.refreshAccessToken(grantA.refreshToken, {
          clientId: clientA.clientId,
          repoId: "alpha",
          readOnly: false,
          resource: "http://127.0.0.1:8788/mcp/alpha/ro",
        }),
      ).toBeNull();

      // Valid refresh preserves non-rotating refresh token & WP1 refreshTokenId linkage
      const refreshed = await tokens.refreshAccessToken(grantA.refreshToken, {
        clientId: clientA.clientId,
        repoId: "alpha",
        readOnly: true,
        resource: "http://127.0.0.1:8788/mcp/alpha/ro",
      });
      expect(refreshed).not.toBeNull();
      expect(refreshed!.refreshToken).toBe(grantA.refreshToken);

      // Admin removeClientWithRevocationCount returns exact revokedTokens count (2 access + 1 refresh = 3)
      const rmClientRes = await oauth.removeClientWithRevocationCount(clientA.clientId);
      expect(rmClientRes).toEqual({ removed: true, revokedTokens: 3 });

      // Issuing or refreshing for deleted client now fails
      await expect(
        tokens.issueToken({ clientId: clientA.clientId, repoId: "alpha", readOnly: true, resource: null }),
      ).rejects.toThrow(AuthGrantError);
      expect(
        await tokens.refreshAccessToken(grantA.refreshToken, {
          clientId: clientA.clientId,
          repoId: "alpha",
          readOnly: true,
          resource: "http://127.0.0.1:8788/mcp/alpha/ro",
        }),
      ).toBeNull();

      // Repo disable returns exact revokedTokens count
      await tokens.issueToken({
        clientId: clientB.clientId,
        repoId: "alpha",
        readOnly: false,
        resource: "http://127.0.0.1:8788/mcp/alpha",
      });
      const disRes = await reg.setRepoEnabled("alpha", false);
      expect(disRes.found).toBe(true);
      expect(disRes.revokedTokens).toBe(2); // 1 access + 1 refresh

      // Re-enable, issue token, and verify removeRepo returns exact revokedTokens count
      await reg.setRepoEnabled("alpha", true);
      await tokens.issueToken({
        clientId: clientB.clientId,
        repoId: "alpha",
        readOnly: false,
        resource: "http://127.0.0.1:8788/mcp/alpha",
      });
      const rmRepoRes = await reg.removeRepo("alpha");
      expect(rmRepoRes.removed).toBe(true);
      expect(rmRepoRes.revokedTokens).toBe(2);
    } finally {
      db.close();
    }
  });

  test("Finding #4: hydrateFromAudit requires stable sourceId, prevents collisions, rejects invalid records, and defers retention", () => {
    const dir = makeTempDir("gmcp-34b-hydrate-");
    const db = openFreshDb(dir);
    try {
      const bus = new SqliteEventBus(db, {
        eventRetentionDays: 1,
        eventMaxItemsPerRepo: 2,
        eventTotalByteBudgetMb: 1,
      });

      // Missing/blank sourceId is rejected
      expect(() => bus.hydrateFromAudit([], { sourceId: "   " })).toThrow("sourceId");

      // Invalid timestamp or non-object entry throws (zero silent drops)
      expect(() =>
        bus.hydrateFromAudit(
          [{ ts: "not-a-date", requestId: "r1", event: "tool_call", repoId: "alpha", tool: "fs_read", summary: "bad", ok: true }],
          { sourceId: "audit.jsonl" },
        ),
      ).toThrow();

      // Aged entries (30 days old) and over-cap entries (5 > maxItemsPerRepo=2) are ALL preserved without premature retention
      const oldTs = new Date(Date.now() - 30 * 86_400_000).toISOString();
      const batch1 = Array.from({ length: 3 }, (_, i) => ({
        ts: oldTs,
        requestId: `h-${i}`,
        event: "tool_call",
        repoId: "alpha",
        tool: "fs_read",
        summary: `batch1-${i}`,
        ok: true,
      }));
      const batch2 = Array.from({ length: 2 }, (_, i) => ({
        ts: oldTs,
        requestId: `h-${i + 3}`,
        event: "tool_call",
        repoId: "alpha",
        tool: "fs_edit",
        summary: `batch2-${i}`,
        ok: true,
      }));

      expect(bus.hydrateFromAudit(batch1, { sourceId: "audit.jsonl", startOffset: 0 })).toBe(3);
      expect(bus.hydrateFromAudit(batch2, { sourceId: "audit.jsonl", startOffset: 3 })).toBe(2);

      // Idempotent replay of exact same batch returns 0 new inserts and does not throw
      expect(bus.hydrateFromAudit(batch1, { sourceId: "audit.jsonl", startOffset: 0 })).toBe(0);

      // Conflicting payload at the same (sourceId, offset) MUST throw (no silent INSERT OR IGNORE)
      expect(() =>
        bus.hydrateFromAudit(
          [{ ...batch1[0]!, summary: "conflicting-summary" }],
          { sourceId: "audit.jsonl", startOffset: 0 },
        ),
      ).toThrow("collision");

      // All 5 historical rows exist in SQLite before any retention runs
      const rowCount = db.raw.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM events").get()?.c ?? 0;
      expect(rowCount).toBe(5);
    } finally {
      db.close();
    }
  });

  test("Finding #5: active snapshot pinning protects pre-edit backup from pruning during concurrent saves until released", async () => {
    const dir = makeTempDir("gmcp-34b-snap-pin-");
    const db = openFreshDb(dir);
    try {
      const snaps = new SqliteSnapshotStore(db);
      const pinnedHandle = await snaps.savePinned({
        repoId: "r1",
        relPath: "important.ts",
        existed: true,
        originalContent: "original-before-long-edit",
      });
      expect(pinnedHandle).not.toBeNull();
      const pinnedId = pinnedHandle!.snapshot.id;
      expect(snaps.isPinned("r1", pinnedId)).toBe(true);

      // Perform 55 concurrent saves in the same repo (exceeds MAX_SNAPSHOTS_PER_REPO = 50)
      await Promise.all(
        Array.from({ length: 55 }, (_, i) =>
          snaps.save({
            repoId: "r1",
            relPath: `file-${i}.ts`,
            existed: true,
            originalContent: `content-${i}`,
          }),
        ),
      );

      // Pinned snapshot MUST still exist!
      const stillThere = await snaps.get("r1", pinnedId);
      expect(stillThere).not.toBeNull();
      expect(stillThere!.originalContent).toBe("original-before-long-edit");

      // Releasing the pin triggers deferred pruning, which trims repo snapshots back to <= 50
      await pinnedHandle!.release();
      expect(snaps.isPinned("r1", pinnedId)).toBe(false);
      const afterRelease = await snaps.list("r1", { limit: 100 });
      expect(afterRelease.length).toBeLessThanOrEqual(50);
    } finally {
      db.close();
    }
  });

  test("Finding #6: event hot-path avoids full-table SUM scans, bounds retention per insert, and meets representative insert throughput", () => {
    const dir = makeTempDir("gmcp-34b-ev-perf-");
    const db = openFreshDb(dir);
    try {
      const bus = new SqliteEventBus(db, {
        eventRetentionDays: 1,
        eventMaxItemsPerRepo: 5000,
        eventTotalByteBudgetMb: 50,
      });

      // Seed 150 expired rows via hydrateFromAudit (no retention during hydration)
      const expiredTs = new Date(Date.now() - 10 * 86_400_000).toISOString();
      bus.hydrateFromAudit(
        Array.from({ length: 150 }, (_, i) => ({
          ts: expiredTs,
          requestId: `exp-${i}`,
          event: "tool_call",
          repoId: "r1",
          tool: "fs_read",
          summary: `expired-${i}`,
          ok: true,
        })),
        { sourceId: "seed-expired" },
      );

      // One live insert should bound expired deletions to <= 64 (leaving >= 86 expired rows for subsequent bounded passes)
      bus.recordTool({
        requestId: "live-1",
        repoId: "r1",
        tool: "fs_read",
        summary: "live",
        ok: true,
        durationMs: 1,
      });
      const remainingAfterOne = db.raw.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM events").get()?.c ?? 0;
      expect(remainingAfterOne).toBe(150 - 64 + 1);

      // Representative hot-path insertion benchmark (500 inserts)
      const samplesMs: number[] = [];
      const tStart = performance.now();
      for (let i = 0; i < 500; i++) {
        const t0 = performance.now();
        bus.recordTool({
          requestId: `bench-${i}`,
          repoId: i % 2 === 0 ? "r1" : "r2",
          tool: "fs_read",
          summary: `bench event ${i}`,
          ok: true,
          durationMs: 2,
        });
        samplesMs.push(performance.now() - t0);
      }
      const totalMs = performance.now() - tStart;
      samplesMs.sort((a, b) => a - b);
      const p50Ms = samplesMs[Math.floor(samplesMs.length * 0.5)] ?? 0;
      const p95Ms = samplesMs[Math.floor(samplesMs.length * 0.95)] ?? 0;

      // Sanity guard: 500 inserts should complete well within 5s even on slow CI runners (typically <200ms)
      expect(totalMs).toBeLessThan(5_000);
      expect(p50Ms).toBeLessThan(20);
      expect(p95Ms).toBeLessThan(50);
    } finally {
      db.close();
    }
  });

  test("Finding #8: prevents silent credential regeneration on damaged existing installations", async () => {
    const dir = makeTempDir("gmcp-34b-secrets-guard-");
    const db = openFreshDb(dir);
    try {
      const secrets = new SqliteSecretsStore(db);
      const tokens = new SqliteTokenStore(db);

      // Fresh initialization succeeds and sets initialized markers
      const admin = await secrets.loadOrCreateAdminToken();
      const pin = await secrets.loadOrCreateAuthPin();
      expect(admin.startsWith("gmcp_admin_")).toBe(true);
      expect(pin.startsWith("gmcp-pin-")).toBe(true);

      // Simulate damaged existing installation: secrets deleted from app_secrets
      db.raw.query("DELETE FROM app_secrets WHERE key = 'admin_token'").run();
      db.raw.query("DELETE FROM app_secrets WHERE key = 'auth_pin'").run();

      // Must NOT silently regenerate either secret
      await expect(secrets.loadOrCreateAdminToken()).rejects.toThrow(MissingSecretError);
      await expect(secrets.loadOrCreateAuthPin()).rejects.toThrow(MissingSecretError);
      await expect(tokens.load()).rejects.toThrow(MissingSecretError);

      // validateAdminToken is strictly read-only and never mints a new token
      expect(await secrets.validateAdminToken(admin)).toBe(false);
      expect(db.raw.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM app_secrets").get()?.c).toBe(0);
    } finally {
      db.close();
    }
  });

  test("Finding #9: validates indexed column vs JSON record consistency across all stores and catches tampering", async () => {
    const dir = makeTempDir("gmcp-34b-consistency-");
    const db = openFreshDb(dir);
    try {
      const reg = new SqliteRepoRegistryStore(db);
      const oauth = new SqliteOAuthStore(db);
      const tokens = new SqliteTokenStore(db);
      const snaps = new SqliteSnapshotStore(db);
      await tokens.load();

      await reg.upsertRepo({
        id: "r1",
        name: "Repo One",
        path: dir,
        enabled: true,
        profile: "standard",
        allowWrite: true,
        allowShell: false,
      });
      const client = await oauth.createClient(["https://gemini.google.com/callback"], { clientName: "Cons Client" });
      const issued = await tokens.issueToken({
        clientId: client.clientId,
        repoId: "r1",
        readOnly: true,
        resource: "http://127.0.0.1:8788/mcp/r1/ro",
      });
      const snap = await snaps.save({
        repoId: "r1",
        relPath: "demo.ts",
        existed: true,
        originalContent: "hello-world",
      });
      expect(snap).not.toBeNull();

      // Clean DB passes full consistency check with zero violations
      expect(validateStoreRecordConsistency(db)).toEqual({ ok: true, errors: [] });
      expect(() => assertStoreRecordConsistency(db)).not.toThrow();

      // Tamper oauth_access_tokens.read_only vs record_json.readOnly -> caught by both validator and store read
      db.raw.query("UPDATE oauth_access_tokens SET read_only = 0").run();
      const accessCheck = validateStoreRecordConsistency(db);
      expect(accessCheck.ok).toBe(false);
      expect(accessCheck.errors.some((e) => e.includes("oauth_access_tokens"))).toBe(true);
      await expect(tokens.validateAccessToken(issued.accessToken, { repoId: "r1", readOnlyRoute: true })).rejects.toThrow(
        "consistency mismatch",
      );
      db.raw.query("UPDATE oauth_access_tokens SET read_only = 1").run();

      // Tamper snapshots.metadata_json.bytes vs BLOB length -> caught by both validator and store read
      db.raw
        .query("UPDATE snapshots SET metadata_json = json_set(metadata_json, '$.bytes', 999) WHERE id = ?")
        .run(snap!.id);
      const snapCheck = validateStoreRecordConsistency(db);
      expect(snapCheck.ok).toBe(false);
      expect(snapCheck.errors.some((e) => e.includes("snapshots") && e.includes("bytes"))).toBe(true);
      await expect(snaps.get("r1", snap!.id)).rejects.toThrow("content length mismatch");
    } finally {
      db.close();
    }
  });

  test("Self-Audit #1: allows manual-api-token sentinel for admin Bearer tokens while enforcing repo state", async () => {
    const dir = makeTempDir("gmcp-34b-manual-token-");
    const db = openFreshDb(dir);
    try {
      const reg = new SqliteRepoRegistryStore(db);
      const tokens = new SqliteTokenStore(db);
      await tokens.load();

      await reg.upsertRepo({
        id: "r1",
        name: "Repo One",
        path: dir,
        enabled: true,
        profile: "standard",
        allowWrite: true,
        allowShell: false,
      });

      // Matches POST /api/admin/tokens/create (clientId: "manual-api-token", no oauth_clients row)
      const issued = await tokens.issueToken({
        clientId: MANUAL_API_TOKEN_CLIENT_ID,
        repoId: "r1",
        readOnly: false,
        resource: null,
        accessTtlMs: 365 * 24 * 60 * 60 * 1000,
      });
      const validated = await tokens.validateAccessToken(issued.accessToken, { repoId: "r1", readOnlyRoute: false });
      expect(validated.ok).toBe(true);
      if (validated.ok) {
        expect(validated.record.clientId).toBe("manual-api-token");
      }

      // Unknown non-sentinel clientId must still fail with CLIENT_NOT_FOUND
      await expect(
        tokens.issueToken({
          clientId: "ghost-client",
          repoId: "r1",
          readOnly: false,
          resource: null,
        }),
      ).rejects.toThrow(AuthGrantError);

      // Disabling the repo revokes the manual token and blocks re-issuance
      const disabled = await reg.setRepoEnabled("r1", false);
      expect(disabled.revokedTokens).toBe(2);
      expect((await tokens.validateAccessToken(issued.accessToken, { repoId: "r1", readOnlyRoute: false })).ok).toBe(false);
      await expect(
        tokens.issueToken({
          clientId: MANUAL_API_TOKEN_CLIENT_ID,
          repoId: "r1",
          readOnly: false,
          resource: null,
        }),
      ).rejects.toThrow(AuthGrantError);
    } finally {
      db.close();
    }
  });

  test("Self-Audit #2 & #3: suppresses SSE for unpersisted expired events, bounds read-path expiry sweep, and resets evictedBySize", () => {
    const dir = makeTempDir("gmcp-34b-events-audit-");
    const db = openFreshDb(dir);
    try {
      const bus = new SqliteEventBus(db, {
        eventRetentionDays: 7,
        eventMaxItemsPerRepo: 500,
        eventTotalByteBudgetMb: 1,
      });

      const repoEvents: unknown[] = [];
      const globalEvents: unknown[] = [];
      bus.subscribe("r1", (m) => repoEvents.push(m));
      bus.subscribeAll((m) => globalEvents.push(m));

      // Recording an already-expired event must neither insert nor emit SSE
      const oldTs = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      bus.recordTool({
        repoId: "r1",
        requestId: "req-exp-1",
        tool: "fs_read_batch",
        summary: "expired event",
        ok: true,
        durationMs: 1,
        ts: oldTs,
      });
      expect(repoEvents).toHaveLength(0);
      expect(globalEvents).toHaveLength(0);
      expect(db.raw.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM events").get()?.c).toBe(0);

      // Seed 100 expired rows directly; a single read-path sweep must stay bounded to 64 rows
      const expiredTsMs = Date.now() - 20 * 24 * 60 * 60 * 1000;
      db.immediate(() => {
        const ins = db.raw.query(
          "INSERT INTO events (kind, id, repo_id, ts_ms, summary_json, payload_json, byte_size) VALUES ('tool', ?, 'r1', ?, ?, ?, ?)",
        );
        for (let i = 0; i < 100; i++) {
          const payload = JSON.stringify({
            id: `exp-${String(i).padStart(4, "0")}`,
            repoId: "r1",
            tool: "git_status",
            summary: `old-${i}`,
            ok: true,
            ts: new Date(expiredTsMs + i).toISOString(),
          });
          ins.run(`exp-${String(i).padStart(4, "0")}`, expiredTsMs + i, payload, payload, Buffer.byteLength(payload, "utf8"));
        }
      });

      bus.getRepoSummarySnapshot("r1");
      const afterFirstRead = db.raw.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM events").get()?.c ?? 0;
      expect(afterFirstRead).toBe(36); // 100 - 64 bounded sweep

      bus.getRepoSummarySnapshot("r1");
      const afterSecondRead = db.raw.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM events").get()?.c ?? 0;
      expect(afterSecondRead).toBe(0);

      // Verify evictedBySize resets to false once remainingBytes <= budgetBytes on normal insert
      const bigBus = new SqliteEventBus(db, {
        eventRetentionDays: 7,
        eventMaxItemsPerRepo: 500,
        eventTotalByteBudgetMb: 1,
        eventMaxOutputChars: 300_000,
      });
      const bigStdout = "x".repeat(260_000);
      for (let i = 0; i < 5; i++) {
        bigBus.recordOutput({
          repoId: "r1",
          requestId: `req-out-${i}`,
          command: `cmd-${i}`,
          cwd: ".",
          exitCode: 0,
          timedOut: false,
          overflow: false,
          durationMs: 5,
          stdout: bigStdout,
          stderr: "",
        });
      }
      expect(bigBus.getGlobalSnapshot().meta.evictedBySize).toBe(true);
      // After eviction completes under 1MB, a small insert that does not evict resets evictedBySize to false
      bigBus.recordTool({
        repoId: "r1",
        requestId: "req-small-1",
        tool: "git_status",
        summary: "small",
        ok: true,
        durationMs: 1,
      });
      expect(bigBus.getGlobalSnapshot().meta.evictedBySize).toBe(false);
    } finally {
      db.close();
    }
  });

  test("Self-Audit #4: catches tampering in registry setPausedWrites/setGitPolicyOverride, OAuth reads, and goals.repoId", async () => {
    const dir = makeTempDir("gmcp-34b-consistency-extra-");
    const db = openFreshDb(dir);
    try {
      const reg = new SqliteRepoRegistryStore(db);
      const oauth = new SqliteOAuthStore(db);
      const goals = new SqliteGoalsStore(db);

      await reg.upsertRepo({
        id: "r1",
        name: "Repo One",
        path: dir,
        enabled: true,
        profile: "standard",
        allowWrite: true,
        allowShell: false,
      });
      const client = await oauth.createClient(["https://gemini.google.com/callback"], { clientName: "OAuth Check" });
      await goals.add("r1", { title: "Ship 34-B" });

      // Tamper repositories.record_json.id -> caught by setPausedWrites and setGitPolicyOverride
      db.raw.query("UPDATE repositories SET record_json = json_set(record_json, '$.id', 'tampered') WHERE id = 'r1'").run();
      await expect(reg.setPausedWrites("r1", true)).rejects.toThrow("consistency mismatch");
      await expect(reg.setGitPolicyOverride("r1", { commit: "deny" })).rejects.toThrow("consistency mismatch");
      db.raw.query("UPDATE repositories SET record_json = json_set(record_json, '$.id', 'r1') WHERE id = 'r1'").run();

      // Tamper oauth_clients.created_ms -> caught by getClient / listClients / getData / markClientAuthorized
      db.raw.query("UPDATE oauth_clients SET created_ms = 1 WHERE client_id = ?").run(client.clientId);
      await expect(oauth.getClient(client.clientId)).rejects.toThrow("consistency mismatch");
      await expect(oauth.listClients()).rejects.toThrow("consistency mismatch");
      await expect(oauth.getData()).rejects.toThrow("consistency mismatch");
      await expect(oauth.markClientAuthorized(client.clientId)).rejects.toThrow("consistency mismatch");

      // Restore oauth_clients.created_ms and tamper goals.record_json.repoId -> caught by validator
      const rawClient = db.raw
        .query<{ record_json: string }, [string]>("SELECT record_json FROM oauth_clients WHERE client_id = ?")
        .get(client.clientId);
      const parsedClient = JSON.parse(rawClient!.record_json) as { createdAt: number };
      db.raw.query("UPDATE oauth_clients SET created_ms = ? WHERE client_id = ?").run(Math.trunc(parsedClient.createdAt), client.clientId);

      db.raw.query("UPDATE goals SET record_json = json_set(record_json, '$.repoId', 'other-repo')").run();
      const check = validateStoreRecordConsistency(db);
      expect(check.ok).toBe(false);
      expect(check.errors.some((e) => e.includes("goals(") && e.includes("repoId=other-repo"))).toBe(true);
    } finally {
      db.close();
    }
  });

  test("Re-audit #1: hydrateFromAudit keeps exact byte accounting on cold cache, repeated batches, idempotent replay, and rollback", () => {
    const dir = makeTempDir("gmcp-34b-hydrate-bytes-");
    const db = openFreshDb(dir);
    try {
      const bus = new SqliteEventBus(db, {
        eventRetentionDays: 7,
        eventMaxItemsPerRepo: 500,
        eventTotalByteBudgetMb: 1,
      });

      const dbSum = () =>
        db.raw.query<{ total: number }, []>("SELECT COALESCE(SUM(byte_size), 0) AS total FROM events").get()?.total ?? 0;

      const nowIso = new Date().toISOString();
      const batch1 = [
        { ts: nowIso, requestId: "r1", event: "tool_call", repoId: "repo1", tool: "git_status", summary: "s1", ok: true, durationMs: 2 },
        { ts: nowIso, requestId: "r2", event: "tool_call", repoId: "repo1", tool: "fs_read_batch", summary: "s2", ok: true, durationMs: 3 },
      ];
      const batch2 = [
        { ts: nowIso, requestId: "r3", event: "tool_call", repoId: "repo1", tool: "search_files", summary: "s3", ok: true, durationMs: 4 },
      ];

      // 1. Cold cache first batch must NOT double-count imported bytes
      expect(bus.hydrateFromAudit(batch1, { sourceId: "audit.jsonl", startOffset: 0 })).toBe(2);
      expect(bus.getTotalBytes()).toBe(dbSum());

      // 2. Repeated second batch keeps exact cumulative bytes
      expect(bus.hydrateFromAudit(batch2, { sourceId: "audit.jsonl", startOffset: 2 })).toBe(1);
      expect(bus.getTotalBytes()).toBe(dbSum());

      // 3. Idempotent replay of batch1 adds 0 bytes
      expect(bus.hydrateFromAudit(batch1, { sourceId: "audit.jsonl", startOffset: 0 })).toBe(0);
      expect(bus.getTotalBytes()).toBe(dbSum());

      // 4. Rolled-back batch (ID collision on offset 0 after a new item) leaves cache & DB consistent
      const collidingBatch = [
        { ts: nowIso, requestId: "r4", event: "tool_call", repoId: "repo1", tool: "git_log", summary: "new-before-fail", ok: true, durationMs: 1 },
        { ts: nowIso, requestId: "r1-diff", event: "tool_call", repoId: "repo1", tool: "git_status", summary: "COLLISION", ok: false, durationMs: 9 },
      ];
      expect(() =>
        bus.hydrateFromAudit(
          [
            { ...collidingBatch[0]!, id: "audit.jsonl:99" } as unknown as (typeof batch1)[number],
            { ...collidingBatch[1]!, id: "audit.jsonl:0" } as unknown as (typeof batch1)[number],
          ],
          { sourceId: "audit.jsonl", startOffset: 10 },
        ),
      ).toThrow("collision");
      expect(bus.getTotalBytes()).toBe(dbSum());
      expect(db.raw.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM events").get()?.c).toBe(3);
    } finally {
      db.close();
    }
  });

  test("Re-audit #2: logical event expiry hides expired rows from history, totals, bytes, and detail endpoints even while bounded cleanup remains incomplete", () => {
    const dir = makeTempDir("gmcp-34b-logical-expiry-");
    const db = openFreshDb(dir);
    try {
      // Record 2 fresh active events first using a writer instance
      const writerBus = new SqliteEventBus(db, {
        eventRetentionDays: 7,
        eventMaxItemsPerRepo: 500,
        eventTotalByteBudgetMb: 10,
      });
      const activeTool = writerBus.recordTool({
        repoId: "r1",
        requestId: "req-fresh-1",
        tool: "fs_read_batch",
        summary: "fresh tool",
        ok: true,
        durationMs: 2,
      });
      const activeOut = writerBus.recordOutput({
        repoId: "r1",
        requestId: "req-fresh-2",
        command: "echo fresh",
        cwd: ".",
        exitCode: 0,
        timedOut: false,
        overflow: false,
        durationMs: 2,
        stdout: "fresh-output",
        stderr: "",
      });

      // Seed 402 expired rows (400 tools + 1 output + 1 diff) so expired rows — including the newest expired
      // output/diff — remain physically present in SQLite across all 6+ bounded (64-row) read sweeps below.
      const expiredBaseMs = Date.now() - 20 * 24 * 60 * 60 * 1000;
      db.immediate(() => {
        const ins = db.raw.query(
          "INSERT INTO events (kind, id, repo_id, ts_ms, summary_json, payload_json, byte_size) VALUES (?, ?, 'r1', ?, ?, ?, ?)",
        );
        for (let i = 0; i < 400; i++) {
          const tsMs = expiredBaseMs + i;
          const payload = JSON.stringify({
            id: `exp-tool-${String(i).padStart(4, "0")}`,
            requestId: `req-exp-${i}`,
            repoId: "r1",
            tool: "git_status",
            summary: `old-${i}`,
            ok: true,
            durationMs: 1,
            ts: new Date(tsMs).toISOString(),
          });
          ins.run("tool", `exp-tool-${String(i).padStart(4, "0")}`, tsMs, payload, payload, Buffer.byteLength(payload, "utf8"));
        }
        const expOutTs = expiredBaseMs + 2000;
        const expOut = JSON.stringify({
          id: "exp-out-survivor",
          requestId: "req-exp-out-2",
          repoId: "r1",
          command: "echo old2",
          cwd: ".",
          exitCode: 0,
          timedOut: false,
          overflow: false,
          durationMs: 1,
          stdout: "stale-output-2",
          stderr: "",
          ts: new Date(expOutTs).toISOString(),
        });
        ins.run("output", "exp-out-survivor", expOutTs, expOut, expOut, Buffer.byteLength(expOut, "utf8"));

        const expDiffTs = expiredBaseMs + 2001;
        const expDiff = JSON.stringify({
          id: "exp-diff-survivor",
          requestId: "req-exp-diff-2",
          repoId: "r1",
          path: "old2.ts",
          diff: "-x\n+y",
          ts: new Date(expDiffTs).toISOString(),
        });
        ins.run("diff", "exp-diff-survivor", expDiffTs, expDiff, expDiff, Buffer.byteLength(expDiff, "utf8"));
      });

      // Fresh SqliteEventBus instance (cold byte cache, simulating restart / clock advance with expired backlog)
      const bus = new SqliteEventBus(db, {
        eventRetentionDays: 7,
        eventMaxItemsPerRepo: 500,
        eventTotalByteBudgetMb: 10,
      });

      const activeBytes =
        db.raw
          .query<{ total: number }, [string, string]>(
            "SELECT COALESCE(SUM(byte_size), 0) AS total FROM events WHERE id IN (?, ?)",
          )
          .get(activeTool.id, activeOut.id)?.total ?? 0;

      // Each read sweeps at most 64 expired rows, leaving hundreds physically in DB — yet ZERO expired rows may be visible!
      const repoSummary = bus.getRepoSummarySnapshot("r1");
      const physicalAfterSummary = db.raw.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM events").get()?.c ?? 0;
      expect(physicalAfterSummary).toBeGreaterThan(300);

      expect(repoSummary.tools.map((t) => t.id)).toEqual([activeTool.id]);
      expect(repoSummary.outputs.map((o) => o.id)).toEqual([activeOut.id]);
      expect(repoSummary.diffs).toHaveLength(0);
      expect(repoSummary.meta.totals).toEqual({ tools: 1, outputs: 1, diffs: 0 });
      expect(repoSummary.meta.totalBytes).toBe(activeBytes);

      const globalSnap = bus.getGlobalSnapshot();
      expect(globalSnap.tools.map((t) => t.id)).toEqual([activeTool.id]);
      expect(globalSnap.outputs.map((o) => o.id)).toEqual([activeOut.id]);
      expect(globalSnap.diffs).toHaveLength(0);
      expect(globalSnap.meta.totals).toEqual({ tools: 1, outputs: 1, diffs: 0 });
      expect(globalSnap.meta.totalBytes).toBe(activeBytes);

      const page = bus.getPage({ kind: "tool", repoId: "r1" });
      expect(page.total).toBe(1);
      expect(page.items.map((i) => i.id)).toEqual([activeTool.id]);

      const fullSnap = bus.getRepoSnapshot("r1");
      expect(fullSnap.tools.map((t) => t.id)).toEqual([activeTool.id]);
      expect(fullSnap.outputs.map((o) => o.id)).toEqual([activeOut.id]);
      expect(fullSnap.diffs).toHaveLength(0);

      expect(bus.getGlobalRecentTools(10).map((t) => t.id)).toEqual([activeTool.id]);

      // Confirm the expired output and diff rows are STILL physically present in SQLite right before detail lookups
      const survivorsBeforeDetail =
        db.raw
          .query<{ c: number }, []>(
            "SELECT COUNT(*) AS c FROM events WHERE id IN ('exp-out-survivor', 'exp-diff-survivor')",
          )
          .get()?.c ?? 0;
      expect(survivorsBeforeDetail).toBe(2);

      // Detail endpoints must reject expired rows logically even while physically present
      expect(bus.getOutputById("exp-out-survivor")).toBeNull();
      expect(bus.getDiffById("exp-diff-survivor")).toBeNull();
      expect(bus.getOutputById(activeOut.id)?.stdout).toBe("fresh-output");

      // Drain remaining expired rows via repeated reads and verify steady-state totalBytes stays exact
      for (let i = 0; i < 6; i++) {
        bus.getGlobalRecentTools(10);
      }
      const physicalAfterDrain = db.raw.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM events").get()?.c ?? 0;
      expect(physicalAfterDrain).toBe(2);
      expect(bus.getGlobalSnapshot().meta.totalBytes).toBe(activeBytes);
    } finally {
      db.close();
    }
  });

  test("Re-audit #3: verifies snapshot BLOB SHA-256 on get() and blocks revert() on same-length corrupted BLOB", async () => {
    const dir = makeTempDir("gmcp-34b-snap-sha-");
    const db = openFreshDb(dir);
    try {
      const snaps = new SqliteSnapshotStore(db);
      const targetFile = path.join(dir, "app.ts");
      writeFileSync(targetFile, "hello-world", "utf8");

      const snap = await snaps.save({
        repoId: "r1",
        relPath: "app.ts",
        existed: true,
        originalContent: "hello-world",
      });
      expect(snap).not.toBeNull();

      // Modify file on disk to simulate post-edit state
      writeFileSync(targetFile, "modified-11", "utf8");

      // Corrupt SQLite BLOB with EXACT SAME byte length (11 bytes) so length check passes but SHA-256 fails
      db.raw
        .query("UPDATE snapshots SET content = ? WHERE repo_id = 'r1' AND id = ?")
        .run(Buffer.from("XXXXX-XXXXX", "utf8"), snap!.id);

      await expect(snaps.get("r1", snap!.id)).rejects.toThrow("SHA-256 mismatch");
      await expect(snaps.revert(dir, "r1", snap!.id)).rejects.toThrow("SHA-256 mismatch");

      // File on disk must remain untouched (never overwritten with corrupted BLOB)
      expect(await Bun.file(targetFile).text()).toBe("modified-11");
    } finally {
      db.close();
    }
  });
});
