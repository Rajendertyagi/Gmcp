import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { createAdminRoutes } from "../src/http/routes-admin.ts";
import { createAdminV2Routes } from "../src/http/routes-admin-v2.ts";
import { closeAllSessions, computeSessionFingerprint } from "../src/mcp/transport.ts";
import { toRepoContext } from "../src/repos/registry.ts";
import { MaintenanceController } from "../src/store/backup.ts";
import { MEMORY_MAX_CONTENT_BYTES, MEMORY_MAX_CONTEXT_BYTES, repoScopeKey, type MemoryRecord } from "../src/store/memory.ts";
import { packMemoryContext } from "../src/store/memory-ranking.ts";
import { DEFAULT_BOOTSTRAP_CONFIG, saveBootstrapConfig } from "../src/store/bootstrap-config.ts";
import { acquireDataDirLock, GmcpDatabase, type DataDirLock } from "../src/store/database.ts";
import { GmcpRuntime } from "../src/store/runtime.ts";
import { parseMemoryDateInput } from "../src/mcp/tools/memory.ts";
import { serializeWithinUtf8Budget } from "../src/mcp/tools/memory/format.ts";
import { closeAllTestStores, openTestStoresInDir } from "./helpers/sqlite-test-env.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const controllers: MaintenanceController[] = [];
const dbs: GmcpDatabase[] = [];
const locks: DataDirLock[] = [];

async function makeTempDir(prefix = "gmcp-m3-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await closeAllSessions();
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.stop(true);
  }
  while (controllers.length > 0) {
    const c = controllers.pop();
    if (c) {
      try { c.close(); } catch { /* ignore */ }
    }
  }
  while (dbs.length > 0) {
    const d = dbs.pop();
    if (d) {
      try { d.close(); } catch { /* ignore */ }
    }
  }
  while (locks.length > 0) {
    const l = locks.pop();
    if (l) {
      try { l.release(); } catch { /* ignore */ }
    }
  }
  closeAllTestStores();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

type JsonRpcResp = {
  status: number;
  headers: Headers;
  msg: {
    result?: {
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: unknown;
      tools?: Array<{
        name: string;
        description: string;
        inputSchema: Record<string, unknown>;
        annotations?: Record<string, unknown>;
      }>;
    };
    error?: { code: number; message: string };
  };
};

async function mcpPost(
  base: string,
  route: string,
  body: Record<string, unknown>,
  opts?: { token?: string; sessionId?: string },
): Promise<JsonRpcResp> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (opts?.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts?.sessionId) headers["mcp-session-id"] = opts.sessionId;
  const res = await fetch(`${base}${route}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const ct = res.headers.get("content-type") ?? "";
  let msg: JsonRpcResp["msg"] = {};
  if (ct.includes("application/json")) {
    msg = JSON.parse(text) as JsonRpcResp["msg"];
  } else if (ct.includes("text/event-stream")) {
    for (const block of text.split(/\r?\n\r?\n/)) {
      const dataLine = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (dataLine) {
        msg = JSON.parse(dataLine) as JsonRpcResp["msg"];
        break;
      }
    }
  }
  return { status: res.status, headers: res.headers, msg };
}

async function mcpCall(
  base: string,
  route: string,
  name: string,
  args: Record<string, unknown>,
  opts?: { token?: string; sessionId?: string },
): Promise<{
  status: number;
  isError: boolean;
  text: string;
  contentBlocks: Array<{ type: string; text?: string }>;
  structuredContent: unknown;
  parsed: Record<string, unknown> | null;
}> {
  const res = await mcpPost(
    base,
    route,
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    opts,
  );
  const contentBlocks = res.msg.result?.content ?? [];
  const text = contentBlocks[0]?.text ?? res.msg.error?.message ?? "";
  let parsed: Record<string, unknown> | null = null;
  if (text.startsWith("{")) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }
  return {
    status: res.status,
    isError: Boolean(res.msg.result?.isError || res.msg.error),
    text,
    contentBlocks,
    structuredContent: res.msg.result?.structuredContent,
    parsed,
  };
}

async function startLiveHarness(opts?: {
  transportMode?: "stateless" | "stateful";
  allowSharedGlobal?: boolean;
}) {
  const dir = await makeTempDir();
  const dataDir = path.join(dir, "data");
  const repoADir = path.join(dir, "repo-a");
  const repoBDir = path.join(dir, "repo-b");
  const repoCDir = path.join(dir, "repo-c");
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(repoADir, { recursive: true }),
    mkdir(repoBDir, { recursive: true }),
    mkdir(repoCDir, { recursive: true }),
  ]);

  const runtime = new GmcpRuntime({ dataDir, env: { GMCP_BIND_HOST: "127.0.0.1" } });
  const lock = acquireDataDirLock(dataDir);
  locks.push(lock);
  const db = GmcpDatabase.open({ dataDir, mode: "create_fresh", lock });
  dbs.push(db);
  await saveBootstrapConfig(dataDir, DEFAULT_BOOTSTRAP_CONFIG);
  const maintenance = new MaintenanceController({
    dataDir,
    db,
    lock,
    onDatabaseReopened: async (nextDb) => {
      dbs.push(nextDb);
      await runtime.rebuildStores(nextDb);
    },
  });
  controllers.push(maintenance);
  runtime.attachMaintenance(maintenance);
  await runtime.rebuildStores(db);
  runtime.config.localAuthMode = "loopback_open";
  runtime.config.mcpTransportMode = opts?.transportMode ?? "stateless";
  runtime.config.memory.allowSharedGlobal = Boolean(opts?.allowSharedGlobal);

  await runtime.stores.repos.upsertRepo({
    id: "repo-a",
    name: "Repo A",
    path: repoADir,
    enabled: true,
    profile: "power",
    allowWrite: true,
    allowShell: true,
  });
  await runtime.stores.repos.upsertRepo({
    id: "repo-b",
    name: "Repo B",
    path: repoBDir,
    enabled: true,
    profile: "power",
    allowWrite: true,
    allowShell: true,
  });
  await runtime.stores.repos.upsertRepo({
    id: "repo-c",
    name: "Repo C",
    path: repoCDir,
    enabled: true,
    profile: "standard",
    allowWrite: true,
    allowShell: false,
  });
  const instanceId = Bun.randomUUIDv7();
  const getPublicBaseUrl = () => runtime.config.publicBaseUrl;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: {
      ...createMcpRoutes({
        config: runtime.config,
        get registry() { return runtime.stores.repos; },
        get tokens() { return runtime.stores.tokens; },
        version: "test",
        serverName: "gmcp-test",
        getPublicBaseUrl,
        get audit() { return runtime.stores.audit; },
        get events() { return runtime.stores.events; },
        get snapshots() { return runtime.stores.snapshots; },
        get goals() { return runtime.stores.goals; },
        get steer() { return runtime.stores.steer; },
        get memory() { return runtime.stores.memory; },
        maintenance,
      }),
      ...createAdminRoutes({
        config: runtime.config,
        configStore: runtime.configStore,
        get tokens() { return runtime.stores.tokens; },
        get repos() { return runtime.stores.repos; },
        get audit() { return runtime.stores.audit; },
        version: "test",
        instanceId,
        dataDir,
        getPublicBaseUrl,
      }),
      ...createAdminV2Routes({
        config: runtime.config,
        configStore: runtime.configStore,
        get repos() { return runtime.stores.repos; },
        get tokens() { return runtime.stores.tokens; },
        get audit() { return runtime.stores.audit; },
        get events() { return runtime.stores.events; },
        get snapshots() { return runtime.stores.snapshots; },
        version: "test",
        serverName: "gmcp-test",
        instanceId,
        dataDir,
        getPublicBaseUrl,
      }),
    },
    fetch() {
      return Response.json({ ok: false, error: "Not found" }, { status: 404 });
    },
  });
  servers.push(server);
  const base = server.url.toString().replace(/\/$/, "");
  return { dir, dataDir, repoADir, repoBDir, repoCDir, runtime, db, lock, maintenance, server, base };
}

describe("M3: Native AI Memory MCP Tools", () => {
  test("1 & 2. Three concurrent repository chats, cross-chat sharing, zero cross-repo leakage, global opt-in, and restart persistence", async () => {
    const fx = await startLiveHarness();

    // Seed an admin global memory directly in store
    await fx.runtime.stores.memory.remember(
      { scopeKey: "global", repoId: null },
      {
        layer: "procedural",
        kind: "note",
        title: "Shared Engineering Standard",
        content: "Always run bun check and bun lint before pushing commits.",
        tags: ["standards"],
      },
    );

    // Three concurrent chats saving distinct facts across repo-a (universal), repo-b (repo-specific), repo-c (universal)
    const [wA, wB, wC] = await Promise.all([
      mcpCall(fx.base, "/mcp", "memory_remember", {
        repo: "repo-a",
        layer: "semantic",
        title: "Alpha Architecture",
        content: "Repo Alpha uses PostgreSQL partition key tenant_alpha_id.",
        tags: ["db", "alpha"],
      }),
      mcpCall(fx.base, "/mcp/repo-b", "memory_remember", {
        layer: "episodic",
        kind: "handoff",
        title: "Beta Handoff",
        content: "Repo Beta finished Stripe webhook handler beta_hook_v2.",
        tags: ["handoff", "beta"],
      }),
      mcpCall(fx.base, "/mcp", "memory_remember", {
        repo: "repo-c",
        layer: "procedural",
        title: "Gamma Deploy Workflow",
        content: "Repo Gamma deploys via gamma_release_script.sh after smoke check.",
        tags: ["deploy", "gamma"],
      }),
    ]);

    expect(wA.isError).toBe(false);
    expect(wB.isError).toBe(false);
    expect(wC.isError).toBe(false);
    const idA = wA.parsed?.id as string;
    const idB = wB.parsed?.id as string;

    // Second independent chat on repo-a recalls repo-a memory but NEVER sees repo-b or repo-c
    const [sA, sB, sC] = await Promise.all([
      mcpCall(fx.base, "/mcp/repo-a", "memory_search", { query: "tenant_alpha_id" }),
      mcpCall(fx.base, "/mcp", "memory_search", { repo: "repo-b", query: "tenant_alpha_id" }),
      mcpCall(fx.base, "/mcp", "memory_context", { repo: "repo-c", query: "gamma_release_script" }),
    ]);

    expect(sA.isError).toBe(false);
    expect((sA.parsed?.hits as Array<{ id: string }>).map((h) => h.id)).toEqual([idA]);
    expect(sB.isError).toBe(false);
    expect((sB.parsed?.hits as Array<unknown>).length).toBe(0);
    expect(sC.isError).toBe(false);
    const ctxCItems = sC.parsed?.items as Array<{ title: string }>;
    expect(ctxCItems.some((i) => i.title === "Gamma Deploy Workflow")).toBe(true);
    expect(ctxCItems.some((i) => i.title.includes("Alpha") || i.title.includes("Beta"))).toBe(false);

    // Cross-repo inspect/update/forget of repo-b ID from repo-a returns MEMORY_NOT_FOUND
    const foreignInspect = await mcpCall(fx.base, "/mcp/repo-a", "memory_inspect", { id: idB });
    expect(foreignInspect.isError).toBe(true);
    expect(foreignInspect.text).toContain("MEMORY_NOT_FOUND");

    const foreignForget = await mcpCall(fx.base, "/mcp/repo-a", "memory_forget", { id: idB });
    expect(foreignForget.isError).toBe(true);
    expect(foreignForget.text).toContain("MEMORY_NOT_FOUND");

    // Global opt-in requires BOTH includeGlobal=true AND config.memory.allowSharedGlobal=true
    const noGlobal = await mcpCall(fx.base, "/mcp/repo-a", "memory_search", {
      query: "Shared Engineering Standard",
      includeGlobal: true,
    });
    expect(noGlobal.isError).toBe(false);
    expect((noGlobal.parsed?.hits as Array<unknown>).length).toBe(0);

    fx.runtime.config.memory.allowSharedGlobal = true;
    const withGlobal = await mcpCall(fx.base, "/mcp/repo-a", "memory_search", {
      query: "Shared Engineering Standard",
      includeGlobal: true,
    });
    expect(withGlobal.isError).toBe(false);
    expect((withGlobal.parsed?.hits as Array<{ scopeKey: string }>).some((h) => h.scopeKey === "global")).toBe(true);

    // Restart persistence: shut down server & DB, reopen fresh GmcpRuntime on same dataDir
    await fx.server.stop(true);
    fx.maintenance.close();
    fx.db.close();
    fx.lock.release();

    const restarted = new GmcpRuntime({ dataDir: fx.dataDir, env: { GMCP_BIND_HOST: "127.0.0.1" } });
    const reopenedLock = acquireDataDirLock(fx.dataDir);
    locks.push(reopenedLock);
    const reopenedDb = GmcpDatabase.open({ dataDir: fx.dataDir, mode: "existing", lock: reopenedLock });
    dbs.push(reopenedDb);
    const restartedMaint = new MaintenanceController({ dataDir: fx.dataDir, db: reopenedDb, lock: reopenedLock });
    controllers.push(restartedMaint);
    restarted.attachMaintenance(restartedMaint);
    await restarted.rebuildStores(reopenedDb);
    restarted.config.localAuthMode = "loopback_open";
    const resolvedA = await restarted.stores.repos.getByIdWithMemoryGeneration("repo-a");
    expect(resolvedA?.memoryGeneration).toBeTruthy();

    const hitsAfterRestart = restarted.stores.memory.search(
      { scopeKey: repoScopeKey("repo-a"), repoId: "repo-a", expectedGeneration: resolvedA!.memoryGeneration! },
      { query: "tenant_alpha_id" },
    );
    expect(hitsAfterRestart.length).toBe(1);
    expect(hitsAfterRestart[0]?.entry.id).toBe(idA);
  });

  test("3 & 5. Scope resets, stale generation invalidation (stateful fingerprint + in-tx check), and live permission/policy changes", async () => {
    const fx = await startLiveHarness({ transportMode: "stateful" });

    // Initialize stateful session on /mcp/repo-a
    const init = await mcpPost(fx.base, "/mcp/repo-a", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
    });
    expect(init.status).toBe(200);
    const sessionId = init.headers.get("mcp-session-id") ?? "";
    expect(sessionId.length).toBeGreaterThan(0);

    // Confirm session works and saves an entry
    const saved = await mcpCall(
      fx.base,
      "/mcp/repo-a",
      "memory_remember",
      { layer: "semantic", title: "Session Fact", content: "Saved before scope reset." },
      { sessionId },
    );
    expect(saved.isError).toBe(false);

    // Verify fingerprint includes memoryGeneration and config.memory
    const before = await fx.runtime.stores.repos.getByIdWithMemoryGeneration("repo-a");
    const fp1 = computeSessionFingerprint(
      fx.runtime.config,
      toRepoContext(before!.repo, false, before!.memoryGeneration),
    );
    expect(fp1).toContain(before!.memoryGeneration!);

    // Rotate scope generation via reset_scope
    await fx.runtime.stores.memory.purge(
      { scopeKey: repoScopeKey("repo-a"), repoId: "repo-a", expectedGeneration: before!.memoryGeneration! },
      "reset_scope",
    );
    const after = await fx.runtime.stores.repos.getByIdWithMemoryGeneration("repo-a");
    expect(after!.memoryGeneration).not.toBe(before!.memoryGeneration);
    const fp2 = computeSessionFingerprint(
      fx.runtime.config,
      toRepoContext(after!.repo, false, after!.memoryGeneration),
    );
    expect(fp2).not.toBe(fp1);

    // Existing stateful session with stale generation is rejected immediately
    const staleRes = await mcpCall(
      fx.base,
      "/mcp/repo-a",
      "memory_remember",
      { layer: "semantic", title: "Stale Write", content: "Must not land in new generation." },
      { sessionId },
    );
    expect(staleRes.status).toBe(404);

    // Direct store write with stale generation also rejects with MEMORY_SCOPE_REBIND
    await expect(
      fx.runtime.stores.memory.remember(
        { scopeKey: repoScopeKey("repo-a"), repoId: "repo-a", expectedGeneration: before!.memoryGeneration! },
        { layer: "semantic", title: "Direct Stale", content: "Should throw" },
      ),
    ).rejects.toThrow("generation changed");

    // Live policy disable: tools remain discoverable, calls return MEMORY_DISABLED
    fx.runtime.config.memory.enabled = false;
    const disabledCall = await mcpCall(fx.base, "/mcp", "memory_search", { repo: "repo-a", query: "test" });
    expect(disabledCall.isError).toBe(true);
    expect(disabledCall.text).toContain("MEMORY_DISABLED");

    const listedWhenDisabled = await mcpPost(fx.base, "/mcp", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    const listedNames = (listedWhenDisabled.msg.result?.tools ?? []).map((t) => t.name);
    expect(listedNames).toContain("memory_search");

    // Re-enable memory, pause writes on repo-a -> writes blocked immediately, reads allowed
    fx.runtime.config.memory.enabled = true;
    await fx.runtime.stores.repos.setPausedWrites("repo-a", true);
    const pausedWrite = await mcpCall(fx.base, "/mcp", "memory_remember", {
      repo: "repo-a",
      layer: "semantic",
      title: "Paused Write",
      content: "Should be blocked by pausedWrites.",
    });
    expect(pausedWrite.isError).toBe(true);
    expect(pausedWrite.text).toContain("write permissions");

    const pausedRead = await mcpCall(fx.base, "/mcp", "memory_search", { repo: "repo-a", query: "test" });
    expect(pausedRead.isError).toBe(false);
  });

  test("4. Concurrent identical remember (1 row), concurrent update race (1 winner + MEMORY_CONFLICT), and in-tx beforeWrite validation", async () => {
    const fx = await startLiveHarness();

    // 5 concurrent identical remembers -> 1 active row
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        mcpCall(fx.base, "/mcp", "memory_remember", {
          repo: "repo-a",
          layer: "semantic",
          title: "Concurrent Fact",
          content: "Exactly one active row must be created.",
        }),
      ),
    );
    expect(results.every((r) => !r.isError)).toBe(true);
    const ids = new Set(results.map((r) => r.parsed?.id as string));
    expect(ids.size).toBe(1);
    const originalId = [...ids][0]!;

    // 4 concurrent updates on the same ID -> 1 winner, 3 MEMORY_CONFLICT
    const updates = await Promise.all(
      ["v2-a", "v2-b", "v2-c", "v2-d"].map((suffix) =>
        mcpCall(fx.base, "/mcp", "memory_update", {
          repo: "repo-a",
          id: originalId,
          content: `Updated content ${suffix}`,
        }),
      ),
    );
    const winners = updates.filter((u) => !u.isError);
    const losers = updates.filter((u) => u.isError);
    expect(winners.length).toBe(1);
    expect(losers.length).toBe(3);
    expect(losers.every((l) => l.text.includes("MEMORY_CONFLICT"))).toBe(true);

    // Verify in-transaction beforeWrite callback runs synchronously inside BEGIN IMMEDIATE and blocks write
    const resolved = fx.runtime.stores.repos.getByIdWithMemoryGenerationSync("repo-a")!;
    let called = 0;
    await expect(
      fx.runtime.stores.memory.remember(
        { scopeKey: repoScopeKey("repo-a"), repoId: "repo-a", expectedGeneration: resolved.memoryGeneration! },
        { layer: "semantic", title: "Blocked In Tx", content: "Must rollback cleanly." },
        Date.now(),
        {
          beforeWrite: () => {
            called += 1;
            throw new Error("LIVE_PERMISSION_REVOKED");
          },
        },
      ),
    ).rejects.toThrow("LIVE_PERMISSION_REVOKED");
    expect(called).toBe(1);
  });

  test("6. Maintenance lease blocks during maintenance and backup/restore swaps live getMemory() without closed-handle errors", async () => {
    const fx = await startLiveHarness();

    const pre = await mcpCall(fx.base, "/mcp/repo-a", "memory_remember", {
      layer: "semantic",
      title: "Before Backup",
      content: "Persisted inside v2 backup snapshot.",
    });
    expect(pre.isError).toBe(false);
    const preId = pre.parsed?.id as string;

    // Create verified v2 backup via MaintenanceController
    const backup = await fx.maintenance.createBackup("manual");
    expect(backup.manifest.generationId.length).toBeGreaterThan(0);

    // Write another entry AFTER backup
    const post = await mcpCall(fx.base, "/mcp/repo-a", "memory_remember", {
      layer: "semantic",
      title: "PostSnapshotEphemeralMarker",
      content: "Ephemeral note created after snapshot and expected to vanish on restore.",
    });
    expect(post.isError).toBe(false);
    const postId = post.parsed?.id as string;

    // Confirm MAINTENANCE_ACTIVE (503) rejects requests while restore holds exclusive maintenance
    let duringMaintStatus = 0;
    await fx.maintenance.restoreFromBackup({
      generationId: backup.manifest.generationId,
      revokeTokens: false,
      testHooks: {
        onAfterJournalState: async (state) => {
          if (state === "candidate_verified" && duringMaintStatus === 0) {
            const res = await mcpCall(fx.base, "/mcp/repo-a", "memory_search", { query: "Before Backup" });
            duringMaintStatus = res.status;
          }
        },
      },
    });
    expect(duringMaintStatus).toBe(503);

    // Subsequent MCP calls use the NEW live store seamlessly
    const recalled = await mcpCall(fx.base, "/mcp/repo-a", "memory_search", { query: "Before Backup" });
    expect(recalled.isError).toBe(false);
    expect((recalled.parsed?.hits as Array<{ id: string }>).map((h) => h.id)).toEqual([preId]);

    const gone = await mcpCall(fx.base, "/mcp/repo-a", "memory_search", { query: "PostSnapshotEphemeralMarker" });
    expect(gone.isError).toBe(false);
    expect((gone.parsed?.hits as Array<unknown>).length).toBe(0);

    const inspectGone = await mcpCall(fx.base, "/mcp/repo-a", "memory_inspect", { id: postId });
    expect(inspectGone.isError).toBe(true);
    expect(inspectGone.text).toContain("MEMORY_NOT_FOUND");
  });

  test("7. Secret non-leakage and metadata-only logging across error responses, audit log, and event bus", async () => {
    const fx = await startLiveHarness();
    const fakeKey = "sk-proj-TestSecretValue9876543210abcdef";
    const fakeTitle = "SecretTitleMarker_NoLog";
    const fakeQuery = "UniqueQueryText_NoLog";
    const unvalidatedId = "unvalidated-id-leak-marker-999";

    const rejected = await mcpCall(fx.base, "/mcp/repo-a", "memory_remember", {
      layer: "semantic",
      title: fakeTitle,
      content: `Do not store ${fakeKey}`,
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.text).toContain("MEMORY_SECRET_DETECTED");
    expect(rejected.text).not.toContain(fakeKey);
    expect(rejected.text).not.toContain(fakeTitle);

    const searchCall = await mcpCall(fx.base, "/mcp/repo-a", "memory_search", { query: fakeQuery });
    expect(searchCall.isError).toBe(false);

    // Arbitrary unvalidated IDs must never appear in error messages, audit log, or event bus
    const badInspect = await mcpCall(fx.base, "/mcp/repo-a", "memory_inspect", { id: unvalidatedId });
    expect(badInspect.isError).toBe(true);
    expect(badInspect.text).toContain("MEMORY_NOT_FOUND");
    expect(badInspect.text).not.toContain(unvalidatedId);

    const badUpdate = await mcpCall(fx.base, "/mcp/repo-a", "memory_update", {
      id: unvalidatedId,
      title: "Updated",
    });
    expect(badUpdate.isError).toBe(true);
    expect(badUpdate.text).toContain("MEMORY_NOT_FOUND");
    expect(badUpdate.text).not.toContain(unvalidatedId);

    const badForget = await mcpCall(fx.base, "/mcp/repo-a", "memory_forget", { id: unvalidatedId });
    expect(badForget.isError).toBe(true);
    expect(badForget.text).toContain("MEMORY_NOT_FOUND");
    expect(badForget.text).not.toContain(unvalidatedId);

    await fx.runtime.stores.audit.flush();
    const auditDump = await fx.runtime.stores.audit.tail(65_536);
    expect(auditDump).not.toContain(fakeKey);
    expect(auditDump).not.toContain(fakeTitle);
    expect(auditDump).not.toContain(fakeQuery);
    expect(auditDump).not.toContain(unvalidatedId);

    const toolEvents = fx.runtime.stores.events.getGlobalRecentTools(50);
    const eventsDump = JSON.stringify(toolEvents);
    expect(eventsDump).not.toContain(fakeKey);
    expect(eventsDump).not.toContain(fakeTitle);
    expect(eventsDump).not.toContain(fakeQuery);
    expect(eventsDump).not.toContain(unvalidatedId);
  });

  test("8. MCP discovery (/mcp, /mcp/ro, /mcp/:repoId, /mcp/:repoId/ro), exact annotations, and WebUI Memory group", async () => {
    const fx = await startLiveHarness();

    const [univRw, univRo, repoRw, repoRo] = await Promise.all([
      mcpPost(fx.base, "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      mcpPost(fx.base, "/mcp/ro", { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      mcpPost(fx.base, "/mcp/repo-a", { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
      mcpPost(fx.base, "/mcp/repo-a/ro", { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }),
    ]);

    const rwNames = (univRw.msg.result?.tools ?? []).map((t) => t.name);
    const roNames = (univRo.msg.result?.tools ?? []).map((t) => t.name);
    const repoRwNames = (repoRw.msg.result?.tools ?? []).map((t) => t.name);
    const repoRoNames = (repoRo.msg.result?.tools ?? []).map((t) => t.name);

    for (const name of ["memory_context", "memory_search", "memory_inspect", "memory_remember", "memory_update", "memory_forget"]) {
      expect(rwNames).toContain(name);
      expect(repoRwNames).toContain(name);
    }
    for (const name of ["memory_context", "memory_search", "memory_inspect"]) {
      expect(roNames).toContain(name);
      expect(repoRoNames).toContain(name);
    }
    for (const name of ["memory_remember", "memory_update", "memory_forget"]) {
      expect(roNames).not.toContain(name);
      expect(repoRoNames).not.toContain(name);
    }

    // Verify exact annotations
    const toolsByName = new Map((repoRw.msg.result?.tools ?? []).map((t) => [t.name, t]));
    expect(toolsByName.get("memory_remember")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(toolsByName.get("memory_update")?.annotations?.idempotentHint).toBe(false);
    expect(toolsByName.get("memory_forget")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(toolsByName.get("memory_search")?.annotations?.readOnlyHint).toBe(true);

    // Verify WebUI /api/admin/repos/:repoId/tools classifies all 6 tools under "Memory"
    const adminToken = await fx.runtime.stores.tokens.getAdminToken();
    const res = await fetch(`${fx.base}/api/admin/repos/repo-a/tools`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.status).toBe(200);
    const catalog = (await res.json()) as { tools: Array<{ name: string; group: string }> };
    const memTools = catalog.tools.filter((t) => t.name.startsWith("memory_"));
    expect(memTools.length).toBe(6);
    expect(memTools.every((t) => t.group === "Memory")).toBe(true);
  });

  test("9. Bounded payloads (<=32 KiB final UTF-8), inspect historyLimit & inactive exclusion, WP2 steering, and strict date validation", async () => {
    const fx = await startLiveHarness();

    // Strict date validation checks
    expect(parseMemoryDateInput("2026-01-15", "from")).toBe(Date.parse("2026-01-15T00:00:00.000Z"));
    expect(parseMemoryDateInput("2026-01-15T12:30:00Z", "eventAt")).toBe(Date.parse("2026-01-15T12:30:00Z"));
    expect(parseMemoryDateInput(null, "expiresAt", true)).toBeNull();
    expect(() => parseMemoryDateInput("2026-02-30", "from")).toThrow("ISO-8601");
    expect(() => parseMemoryDateInput("not-a-date", "from")).toThrow("ISO-8601");
    expect(() => parseMemoryDateInput(-5, "from")).toThrow("epoch");

    const badRange = await mcpCall(fx.base, "/mcp/repo-a", "memory_search", {
      from: "2026-05-01",
      to: "2026-04-01",
    });
    expect(badRange.isError).toBe(true);
    expect(badRange.text).toContain("from");

    // Seed a 5-version chain + 1 forgotten + 1 expired entry
    const largeChunk = "B".repeat(4000);
    const v1 = await mcpCall(fx.base, "/mcp/repo-a", "memory_remember", {
      layer: "semantic",
      title: "Chain Entry v1",
      content: `Version 1 ${largeChunk}`,
    });
    let currentId = v1.parsed?.id as string;
    const v1Id = currentId;
    for (let i = 2; i <= 5; i++) {
      const upd = await mcpCall(fx.base, "/mcp/repo-a", "memory_update", {
        id: currentId,
        title: `Chain Entry v${i}`,
        content: `Version ${i} ${largeChunk}`,
      });
      expect(upd.isError).toBe(false);
      expect(upd.parsed?.content).toBeUndefined();
      expect(upd.parsed?.supersededId).toBe(currentId);
      currentId = upd.parsed?.id as string;
    }

    // Superseded v1 is excluded from normal inspect (includeHistory=false) and visible with includeHistory=true
    const supHidden = await mcpCall(fx.base, "/mcp/repo-a", "memory_inspect", { id: v1Id });
    expect(supHidden.isError).toBe(true);
    expect(supHidden.text).toContain("MEMORY_NOT_FOUND");

    const supVisible = await mcpCall(fx.base, "/mcp/repo-a", "memory_inspect", {
      id: v1Id,
      includeHistory: true,
    });
    expect(supVisible.isError).toBe(false);

    // historyLimit=2 caps traversal directly and sets historyTruncated=true
    const boundedHistory = await mcpCall(fx.base, "/mcp/repo-a", "memory_inspect", {
      id: currentId,
      includeHistory: true,
      historyLimit: 2,
    });
    expect(boundedHistory.isError).toBe(false);
    expect(boundedHistory.structuredContent).toBeUndefined();
    expect((boundedHistory.parsed?.history as Array<unknown>).length).toBe(2);
    expect(boundedHistory.parsed?.historyTruncated).toBe(true);
    expect(Buffer.byteLength(boundedHistory.text, "utf8")).toBeLessThanOrEqual(MEMORY_MAX_CONTEXT_BYTES);

    // Forgotten entry excluded from search, context, and normal inspect
    const toForget = await mcpCall(fx.base, "/mcp/repo-a", "memory_remember", {
      layer: "semantic",
      title: "ForgottenMarkerUnique",
      content: "Will be forgotten right away.",
    });
    const forgetId = toForget.parsed?.id as string;
    const forgot = await mcpCall(fx.base, "/mcp/repo-a", "memory_forget", { id: forgetId });
    expect(forgot.isError).toBe(false);
    expect(forgot.parsed?.content).toBeUndefined();
    expect(forgot.parsed?.status).toBe("forgotten");

    const searchForgotten = await mcpCall(fx.base, "/mcp/repo-a", "memory_search", { query: "ForgottenMarkerUnique" });
    expect((searchForgotten.parsed?.hits as Array<unknown>).length).toBe(0);
    const inspectForgotten = await mcpCall(fx.base, "/mcp/repo-a", "memory_inspect", { id: forgetId });
    expect(inspectForgotten.isError).toBe(true);

    // WP2 steering note piggybacks cleanly as a second text block without duplicating memory JSON
    await fx.runtime.stores.steer.add("repo-a", "Focus on latency checks first");
    const withSteer = await mcpCall(fx.base, "/mcp/repo-a", "memory_context", { query: "Chain Entry" });
    expect(withSteer.isError).toBe(false);
    expect(withSteer.structuredContent).toBeUndefined();
    expect(withSteer.contentBlocks.length).toBe(2);
    expect(Buffer.byteLength(withSteer.contentBlocks[0]!.text!, "utf8")).toBeLessThanOrEqual(MEMORY_MAX_CONTEXT_BYTES);
    expect(withSteer.contentBlocks[1]!.text).toContain("Focus on latency checks first");

    // Audit P1 #1 regression: 16 KiB entry with quotes + control chars (expands >32 KiB after JSON escaping)
    // must return a compact write receipt and stay <= 32 KiB on memory_inspect (includeHistory=false)
    const escapedHeavyContent = `"\u0001`.repeat(Math.floor(MEMORY_MAX_CONTENT_BYTES / 2));
    expect(Buffer.byteLength(escapedHeavyContent, "utf8")).toBeLessThanOrEqual(MEMORY_MAX_CONTENT_BYTES);
    const heavyWrite = await mcpCall(fx.base, "/mcp/repo-a", "memory_remember", {
      layer: "resource",
      title: "Heavy Escaped Content",
      content: escapedHeavyContent,
    });
    expect(heavyWrite.isError).toBe(false);
    expect(Buffer.byteLength(heavyWrite.text, "utf8")).toBeLessThanOrEqual(MEMORY_MAX_CONTEXT_BYTES);
    expect(heavyWrite.parsed?.content).toBeUndefined();
    const heavyId = heavyWrite.parsed?.id as string;

    const heavyInspect = await mcpCall(fx.base, "/mcp/repo-a", "memory_inspect", {
      id: heavyId,
      includeHistory: false,
    });
    expect(heavyInspect.isError).toBe(false);
    expect(Buffer.byteLength(heavyInspect.text, "utf8")).toBeLessThanOrEqual(MEMORY_MAX_CONTEXT_BYTES);
    expect(heavyInspect.parsed?.contentTruncated).toBe(true);

    // Audit P1 #2 regression: write tools validate access before date/input parsing
    // (memory.enabled=false + bad eventAt must return MEMORY_DISABLED, not MEMORY_VALIDATION)
    fx.runtime.config.memory.enabled = false;
    const disabledRemember = await mcpCall(fx.base, "/mcp/repo-a", "memory_remember", {
      layer: "semantic",
      title: "Disabled Precedence",
      content: "Should fail with MEMORY_DISABLED before date validation.",
      eventAt: "not-a-date",
    });
    expect(disabledRemember.isError).toBe(true);
    expect(disabledRemember.text.startsWith("MEMORY_DISABLED")).toBe(true);

    const disabledUpdate = await mcpCall(fx.base, "/mcp/repo-a", "memory_update", {
      id: currentId,
      eventAt: "not-a-date",
    });
    expect(disabledUpdate.isError).toBe(true);
    expect(disabledUpdate.text.startsWith("MEMORY_DISABLED")).toBe(true);
    fx.runtime.config.memory.enabled = true;

    // Audit P2 #5 regression: packMemoryContext binary-search trims heavily escaped first item
    // instead of dropping it to items: []
    const now = Date.now();
    const escapedEntry: MemoryRecord = {
      id: "mem_escaped_first",
      scopeKey: repoScopeKey("repo-a"),
      repoId: "repo-a",
      layer: "semantic",
      kind: "note",
      title: "Escaped First Item",
      content: `"\u0001`.repeat(500),
      tags: [],
      entity: null,
      sourceRef: null,
      importance: 80,
      confidence: 90,
      createdMs: now,
      updatedMs: now,
      eventMs: null,
      expiresMs: null,
      status: "active",
      supersedesId: null,
      contentHash: "abc",
      byteSize: 1000,
    };
    const packed = packMemoryContext({
      scopeKey: repoScopeKey("repo-a"),
      includeGlobal: false,
      handoffs: [],
      procedural: [],
      relevant: [escapedEntry],
      globalEntries: [],
      tokens: [],
      nowMs: now,
      maxChars: 600,
      limit: 8,
    });
    expect(packed.items.length).toBe(1);
    expect(packed.truncated).toBe(true);
    expect(packed.charCount).toBeLessThanOrEqual(600);
    expect(packed.byteCount).toBeLessThanOrEqual(MEMORY_MAX_CONTEXT_BYTES);

    // Final serialized memory_context payload must enforce requested maxChars alongside UTF-8 byte cap
    const tightContext = await mcpCall(fx.base, "/mcp/repo-a", "memory_context", {
      query: "Chain Entry",
      maxChars: 500,
    });
    expect(tightContext.isError).toBe(false);
    const tightPayload = tightContext.contentBlocks[0]!.text!;
    expect(tightPayload.length).toBeLessThanOrEqual(500);
    expect(Buffer.byteLength(tightPayload, "utf8")).toBeLessThanOrEqual(MEMORY_MAX_CONTEXT_BYTES);
    expect(tightContext.parsed?.truncated).toBe(true);

    // Direct serializer check: maxChars trims items even when well under maxBytes
    const boundedByChars = serializeWithinUtf8Budget({
      items: [
        { id: "a", text: "x".repeat(40) },
        { id: "b", text: "y".repeat(40) },
        { id: "c", text: "z".repeat(40) },
      ],
      maxBytes: MEMORY_MAX_CONTEXT_BYTES,
      maxChars: 120,
      buildEnvelope: (items, truncated) => ({ ok: true, count: items.length, truncated, items }),
    });
    expect(boundedByChars.payload.length).toBeLessThanOrEqual(120);
    expect(boundedByChars.truncated).toBe(true);
    expect(boundedByChars.count).toBeLessThan(3);
  });

  test("10. G9 benchmark on 10,000-entry multi-repo corpus: indexed query plan and warm recall/context/write latencies", async () => {
    const dir = await makeTempDir("gmcp-m3-bench-");
    const dataDir = path.join(dir, "data");
    const repoDirs = [path.join(dir, "r1"), path.join(dir, "r2"), path.join(dir, "r3")];
    await Promise.all([mkdir(dataDir, { recursive: true }), ...repoDirs.map((d) => mkdir(d, { recursive: true }))]);

    const { db, repos, memory, config } = await openTestStoresInDir(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    config.memory.maxActivePerScope = 20_000;
    config.memory.maxTotalVersions = 50_000;
    config.memory.maxTotalBytes = 128 * 1024 * 1024;

    const repoIds = ["bench-a", "bench-b", "bench-c"] as const;
    for (let i = 0; i < repoIds.length; i++) {
      await repos.upsertRepo({
        id: repoIds[i]!,
        name: `Bench ${i}`,
        path: repoDirs[i]!,
        enabled: true,
        profile: "power",
        allowWrite: true,
        allowShell: false,
      });
    }

    // Seed 10,000 entries across 3 repos in a single synchronous transaction
    const baseMs = Date.now() - 10_000_000;
    const insertStmt = db.raw.query(
      `INSERT INTO memory_entries (
         id, scope_key, repo_id, layer, kind, title, content,
         tags_json, tags_text, entity, source_ref,
         importance, confidence, created_ms, updated_ms, event_ms, expires_ms,
         status, supersedes_id, content_hash, byte_size
       ) VALUES (?, ?, ?, ?, 'note', ?, ?, '["bench"]', 'bench', ?, NULL, 50, 85, ?, ?, NULL, NULL, 'active', NULL, ?, 120)`,
    );
    const layers = ["semantic", "procedural", "episodic", "resource"] as const;
    db.immediate(() => {
      for (let i = 0; i < 10_000; i++) {
        const rid = repoIds[i % 3]!;
        const layer = layers[i % 4]!;
        const ts = baseMs + i * 100;
        const id = Bun.randomUUIDv7("hex", ts);
        const title = `Decision ${i} on subsystem_${i % 50}`;
        const content = `Architectural note ${i} covering token_${i % 200} and workflow_${i % 40} for ${rid}.`;
        insertStmt.run(id, repoScopeKey(rid), rid, layer, title, content, `subsystem_${i % 50}`, ts, ts, String(i).padStart(64, "0"));
      }
    });

    const genA = repos.getByIdWithMemoryGenerationSync("bench-a")!.memoryGeneration!;
    const targetA = { scopeKey: repoScopeKey("bench-a"), repoId: "bench-a", expectedGeneration: genA };

    // Verify FTS5 index plan (uses memory_fts virtual table, not full scan)
    const plan = db.raw
      .query<{ detail: string }, [string]>(
        `EXPLAIN QUERY PLAN
         SELECT m.id FROM memory_fts
         JOIN memory_entries m ON m.row_id = memory_fts.rowid
         WHERE memory_fts MATCH ? AND m.scope_key = 'repo:bench-a' AND m.status = 'active'
         LIMIT 20`,
      )
      .all('"token_42"*');
    expect(plan.some((p) => p.detail.toLowerCase().includes("memory_fts"))).toBe(true);

    // Verify procedural context query hits idx_memory_scope_layer_kind (not idx_memory_scope_status_updated)
    const procPlan = db.raw
      .query<{ detail: string }, [string, number]>(
        `EXPLAIN QUERY PLAN
         SELECT m.* FROM memory_entries m
         WHERE m.scope_key = ? AND m.status = 'active' AND (m.expires_ms IS NULL OR m.expires_ms > ?)
           AND m.layer = 'procedural' AND m.kind = 'note'
         ORDER BY m.updated_ms DESC, m.id ASC
         LIMIT 100`,
      )
      .all(repoScopeKey("bench-a"), Date.now());
    const procPlanText = procPlan.map((p) => p.detail).join("\n");
    expect(procPlanText).toContain("idx_memory_scope_layer_kind");
    expect(procPlanText).not.toContain("idx_memory_scope_status_updated");

    // Warm up + measure 40 searches, 15 context packs, 15 writes
    memory.search(targetA, { query: "token_42 workflow_2", limit: 8 });
    memory.context(targetA, { query: "subsystem_12" });

    const searchTimes: number[] = [];
    for (let i = 0; i < 40; i++) {
      const t0 = performance.now();
      const hits = memory.search(targetA, { query: `token_${i % 200} subsystem_${i % 50}`, limit: 8 });
      searchTimes.push(performance.now() - t0);
      expect(hits.length).toBeGreaterThan(0);
    }

    const contextTimes: number[] = [];
    for (let i = 0; i < 15; i++) {
      const t0 = performance.now();
      const pack = memory.context(targetA, { query: `subsystem_${i % 50}` });
      contextTimes.push(performance.now() - t0);
      expect(pack.items.length).toBeGreaterThan(0);
    }

    const writeTimes: number[] = [];
    for (let i = 0; i < 15; i++) {
      const t0 = performance.now();
      await memory.remember(targetA, {
        layer: "semantic",
        title: `Live Bench Write ${i}`,
        content: `Benchmarked write payload ${i} on 10k corpus.`,
      });
      writeTimes.push(performance.now() - t0);
    }

    const pct = (arr: number[], p: number) => {
      const sorted = [...arr].sort((a, b) => a - b);
      return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
    };
    const searchP95 = pct(searchTimes, 0.95);
    const contextP95 = pct(contextTimes, 0.95);
    const writeP95 = pct(writeTimes, 0.95);
    console.log(
      `[g9-10k-bench] search p50=${pct(searchTimes, 0.5).toFixed(2)}ms p95=${searchP95.toFixed(2)}ms | context p95=${contextP95.toFixed(2)}ms | write p95=${writeP95.toFixed(2)}ms`,
    );

    // G9 targets: warm recall p95 <= 50ms, write p95 <= 50ms, context p95 <= 100ms (with CI safety headroom)
    expect(searchP95).toBeLessThan(150);
    expect(contextP95).toBeLessThan(250);
    expect(writeP95).toBeLessThan(150);
  });
});
