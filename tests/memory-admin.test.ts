import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { mapMemoryHttpError } from "../src/http/memory/errors.ts";
import { startGmcpServer, type GmcpServerHandle } from "../src/server.ts";
import { memoryPolicyPatchSchema } from "../src/store/memory.ts";
import { CURRENT_SCHEMA_VERSION } from "../src/store/schema.ts";

const SCHEME = "http";

interface TestFixture {
  server: GmcpServerHandle;
  runtime: NonNullable<GmcpServerHandle["runtime"]>;
  baseUrl: string;
  adminToken: string;
  repoDirA: string;
  repoDirB: string;
  altDir: string;
  headers: Record<string, string>;
}

const tempDirs: string[] = [];
const servers: GmcpServerHandle[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) {
    try {
      await s.stop();
    } catch {
      // ignore cleanup error
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

async function startFixture(): Promise<TestFixture> {
  const root = mkdtempSync(path.join(os.tmpdir(), "gmcp-m4-admin-"));
  tempDirs.push(root);
  const dataDir = path.join(root, "data");
  const repoDirA = path.join(root, "repo-a");
  const repoDirB = path.join(root, "repo-b");
  const altDir = path.join(root, "repo-alt");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(repoDirA, { recursive: true });
  mkdirSync(repoDirB, { recursive: true });
  mkdirSync(altDir, { recursive: true });

  const server = await startGmcpServer({
    dataDir,
    portOverride: 0,
    disableBrowserOpen: true,
    registerSignalHandlers: false,
    disableBackgroundServices: true,
  });
  if (!server || !server.runtime) {
    throw new Error("Expected startGmcpServer to return a running server with runtime");
  }
  servers.push(server);

  await server.runtime.stores.repos.upsertRepo({
    id: "repo-a",
    name: "Repo A",
    path: repoDirA,
    enabled: true,
    profile: "power",
    allowWrite: true,
    allowShell: false,
  });
  await server.runtime.stores.repos.upsertRepo({
    id: "repo-b",
    name: "Repo B",
    path: repoDirB,
    enabled: true,
    profile: "power",
    allowWrite: true,
    allowShell: false,
  });

  const adminToken = await server.runtime.stores.tokens.getAdminToken();
  return {
    server,
    runtime: server.runtime,
    baseUrl: `${SCHEME}://127.0.0.1:${server.port}`,
    adminToken,
    repoDirA,
    repoDirB,
    altDir,
    headers: {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    },
  };
}

async function apiJson(
  fx: TestFixture,
  routePath: string,
  options: { method?: string; body?: unknown } = {},
): Promise<{ status: number; headers: Headers; body: Record<string, unknown> }> {
  const res = await fetch(`${fx.baseUrl}${routePath}`, {
    method: options.method ?? "GET",
    headers: fx.headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, headers: res.headers, body };
}

async function mcpCall(
  fx: TestFixture,
  routePath: string,
  mcpToken: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ status: number; isError: boolean; text: string; parsed?: Record<string, unknown> | undefined }> {
  const res = await fetch(`${fx.baseUrl}${routePath}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${mcpToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const raw = await res.text();
  const dataLine = raw
    .split(/\r?\n/)
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .find((l) => l.startsWith("{"));
  const msg = JSON.parse(dataLine ?? raw) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  const text = msg.result?.content?.[0]?.text ?? "";
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = undefined;
  }
  return { status: res.status, isError: Boolean(msg.result?.isError), text, parsed };
}

describe("M4: Admin Memory HTTP API, Settings Merge, SSE Invalidation & Route Gaps", () => {
  test("1. Repo-scoped admin CRUD, pagination (max 25), search, context preview, stats, history & independence from MCP/file writes", async () => {
    const fx = await startFixture();

    // Disable MCP memory and pause repo file writes — admin management must still work!
    fx.runtime.config.memory.enabled = false;
    await fx.runtime.stores.repos.setPausedWrites("repo-a", true);

    const initialList = await apiJson(fx, "/api/admin/repos/repo-a/memory");
    expect(initialList.status).toBe(200);
    expect(initialList.body.ok).toBe(true);
    expect(typeof initialList.body.memoryGeneration).toBe("string");
    const gen = initialList.body.memoryGeneration as string;

    // Missing expectedGeneration rejected with 400
    const missingGen = await apiJson(fx, "/api/admin/repos/repo-a/memory", {
      method: "POST",
      body: { layer: "semantic", title: "No Gen", content: "Should fail" },
    });
    expect(missingGen.status).toBe(400);
    expect(missingGen.body.code).toBe("MEMORY_VALIDATION");

    // Stale expectedGeneration rejected with 409 MEMORY_SCOPE_REBIND
    const staleGen = await apiJson(fx, "/api/admin/repos/repo-a/memory", {
      method: "POST",
      body: {
        layer: "semantic",
        title: "Stale Gen",
        content: "Should fail",
        expectedGeneration: "00000000-0000-7000-8000-000000000000",
      },
    });
    expect(staleGen.status).toBe(409);
    expect(staleGen.body.code).toBe("MEMORY_SCOPE_REBIND");

    // Create 27 memories to test pagination cap (max 25) and compact summaries (no full content)
    let firstId = "";
    for (let i = 1; i <= 27; i++) {
      const created = await apiJson(fx, "/api/admin/repos/repo-a/memory", {
        method: "POST",
        body: {
          layer: i === 1 ? "procedural" : "semantic",
          title: `Decision #${i}`,
          content: `Detailed architecture decision body ${i} ${"X".repeat(350)}`,
          tags: ["arch", `item-${i}`],
          entity: "SQLite",
          expectedGeneration: gen,
        },
      });
      expect(created.status).toBe(201);
      expect(created.body.memoryGeneration).toBe(gen);
      if (i === 1) firstId = (created.body.entry as { id: string }).id;
    }

    // Requesting limit > 25 is rejected; default limit is 25
    const badLimit = await apiJson(fx, "/api/admin/repos/repo-a/memory?limit=30");
    expect(badLimit.status).toBe(400);

    const page1 = await apiJson(fx, "/api/admin/repos/repo-a/memory");
    expect(page1.status).toBe(200);
    expect(page1.body.total).toBe(27);
    expect((page1.body.items as Array<Record<string, unknown>>).length).toBe(25);
    expect(page1.body.hasMore).toBe(true);
    // Compact summaries omit full content and provide bounded excerpt
    expect((page1.body.items as Array<Record<string, unknown>>)[0]?.content).toBeUndefined();
    expect(typeof (page1.body.items as Array<Record<string, unknown>>)[0]?.excerpt).toBe("string");

    const page2 = await apiJson(fx, "/api/admin/repos/repo-a/memory?offset=25&limit=25");
    expect(page2.status).toBe(200);
    expect((page2.body.items as Array<unknown>).length).toBe(2);
    expect(page2.body.hasMore).toBe(false);

    // FTS5 search view (bounded top 20)
    const searched = await apiJson(fx, "/api/admin/repos/repo-a/memory?view=search&q=Decision&limit=20");
    expect(searched.status).toBe(200);
    expect((searched.body.hits as Array<unknown>).length).toBe(20);

    // Context preview view (?view=context)
    const ctxPreview = await apiJson(fx, "/api/admin/repos/repo-a/memory?view=context&q=Decision&maxChars=2000");
    expect(ctxPreview.status).toBe(200);
    expect(ctxPreview.body.memoryGeneration).toBe(gen);
    expect(Array.isArray(ctxPreview.body.items)).toBe(true);
    expect((ctxPreview.body.items as Array<unknown>).length).toBeGreaterThan(0);

    // On-demand stats view (?view=stats)
    const statsRes = await apiJson(fx, "/api/admin/repos/repo-a/memory?view=stats");
    expect(statsRes.status).toBe(200);
    expect((statsRes.body.stats as { activeCount: number }).activeCount).toBe(27);

    // PATCH update creates new version and supersedes old version
    const updated = await apiJson(fx, `/api/admin/repos/repo-a/memory/${firstId}`, {
      method: "PATCH",
      body: {
        title: "Decision #1 Revised",
        content: "Revised procedural rule body",
        expectedGeneration: gen,
      },
    });
    expect(updated.status).toBe(200);
    expect(updated.body.supersededId).toBe(firstId);
    const revisedId = (updated.body.entry as { id: string }).id;

    // Stale ID PATCH returns 409 MEMORY_CONFLICT
    const stalePatch = await apiJson(fx, `/api/admin/repos/repo-a/memory/${firstId}`, {
      method: "PATCH",
      body: { title: "Conflict", expectedGeneration: gen },
    });
    expect(stalePatch.status).toBe(409);
    expect(stalePatch.body.code).toBe("MEMORY_CONFLICT");

    // GET /:id returns full content + history, and can inspect superseded inactive records
    const inspected = await apiJson(fx, `/api/admin/repos/repo-a/memory/${revisedId}`);
    expect(inspected.status).toBe(200);
    expect((inspected.body.entry as { content: string }).content).toBe("Revised procedural rule body");
    expect((inspected.body.history as Array<{ id: string }>).map((h) => h.id)).toEqual([firstId]);

    const inspectSuperseded = await apiJson(fx, `/api/admin/repos/repo-a/memory/${firstId}`);
    expect(inspectSuperseded.status).toBe(200);
    expect((inspectSuperseded.body.entry as { status: string }).status).toBe("superseded");

    // Foreign repo cannot inspect repo-a ID (404)
    const crossRepo = await apiJson(fx, `/api/admin/repos/repo-b/memory/${revisedId}`);
    expect(crossRepo.status).toBe(404);
    expect(crossRepo.body.code).toBe("MEMORY_NOT_FOUND");

    // DELETE soft-forgets entry (with expectedGeneration)
    const forgotten = await apiJson(fx, `/api/admin/repos/repo-a/memory/${revisedId}`, {
      method: "DELETE",
      body: { expectedGeneration: gen },
    });
    expect(forgotten.status).toBe(200);
    expect((forgotten.body.entry as { status: string }).status).toBe("forgotten");

    // Purge forgotten_expired requires explicit confirm="PURGE_MEMORY"
    const badConfirm = await apiJson(fx, "/api/admin/repos/repo-a/memory/purge", {
      method: "POST",
      body: { mode: "forgotten_expired", confirm: "NOPE", expectedGeneration: gen },
    });
    expect(badConfirm.status).toBe(400);

    const purgedForgotten = await apiJson(fx, "/api/admin/repos/repo-a/memory/purge", {
      method: "POST",
      body: { mode: "forgotten_expired", confirm: "PURGE_MEMORY", expectedGeneration: gen },
    });
    expect(purgedForgotten.status).toBe(200);
    expect(purgedForgotten.body.deletedCount).toBe(2); // revisedId + superseded firstId chain

    // Purge reset_scope rotates memoryGeneration; subsequent write with old gen fails 409
    const resetRes = await apiJson(fx, "/api/admin/repos/repo-a/memory/purge", {
      method: "POST",
      body: { mode: "reset_scope", confirm: "PURGE_MEMORY", expectedGeneration: gen },
    });
    expect(resetRes.status).toBe(200);
    expect(resetRes.body.deletedCount).toBe(26);
    const nextGen = resetRes.body.memoryGeneration as string;
    expect(nextGen).not.toBe(gen);

    const afterResetStale = await apiJson(fx, "/api/admin/repos/repo-a/memory", {
      method: "POST",
      body: { layer: "semantic", title: "Late", content: "Late body", expectedGeneration: gen },
    });
    expect(afterResetStale.status).toBe(409);
    expect(afterResetStale.body.code).toBe("MEMORY_SCOPE_REBIND");
  });

  test("2. Global memory CRUD/purge (no memoryGeneration) and zero repo SSE leakage", async () => {
    const fx = await startFixture();

    const repoEvents: unknown[] = [];
    const unsub = fx.runtime.stores.events.subscribeSummary("repo-a", (msg) => {
      if (msg.type === "memory") repoEvents.push(msg);
    });

    const list0 = await apiJson(fx, "/api/admin/memory");
    expect(list0.status).toBe(200);
    expect(list0.body.memoryGeneration).toBeUndefined();

    const created = await apiJson(fx, "/api/admin/memory", {
      method: "POST",
      body: {
        layer: "procedural",
        title: "Global Style Rule",
        content: "Always run bun check before push.",
      },
    });
    expect(created.status).toBe(201);
    expect(created.body.memoryGeneration).toBeUndefined();
    const globalId = (created.body.entry as { id: string }).id;

    const updated = await apiJson(fx, `/api/admin/memory/${globalId}`, {
      method: "PATCH",
      body: { content: "Always run bun check and bun lint before push." },
    });
    expect(updated.status).toBe(200);
    const nextGlobalId = (updated.body.entry as { id: string }).id;

    const del = await apiJson(fx, `/api/admin/memory/${nextGlobalId}`, { method: "DELETE" });
    expect(del.status).toBe(200);

    const purge = await apiJson(fx, "/api/admin/memory/purge", {
      method: "POST",
      body: { mode: "forgotten_expired", confirm: "PURGE_MEMORY" },
    });
    expect(purge.status).toBe(200);
    expect(purge.body.deletedCount).toBe(2);

    unsub();
    expect(repoEvents.length).toBe(0);
  });

  test("3. Partial no-default memory settings merge via POST /api/admin/config", async () => {
    const fx = await startFixture();

    // First set custom non-default values
    const first = await apiJson(fx, "/api/admin/config", {
      method: "POST",
      body: {
        memory: {
          enabled: false,
          maxActivePerScope: 321,
          defaultMaxChars: 4500,
        },
      },
    });
    expect(first.status).toBe(200);
    expect(fx.runtime.config.memory.enabled).toBe(false);
    expect(fx.runtime.config.memory.maxActivePerScope).toBe(321);
    expect(fx.runtime.config.memory.defaultMaxChars).toBe(4500);

    // Partial patch touching ONLY allowSharedGlobal must NOT overwrite enabled/maxActivePerScope/defaultMaxChars with defaults
    const second = await apiJson(fx, "/api/admin/config", {
      method: "POST",
      body: {
        memory: {
          allowSharedGlobal: true,
        },
      },
    });
    expect(second.status).toBe(200);
    const cfgMem = (second.body.config as { memory: Record<string, unknown> }).memory;
    expect(cfgMem.allowSharedGlobal).toBe(true);
    expect(cfgMem.enabled).toBe(false);
    expect(cfgMem.maxActivePerScope).toBe(321);
    expect(cfgMem.defaultMaxChars).toBe(4500);
    expect(fx.runtime.config.memory.enabled).toBe(false);
    expect(fx.runtime.config.memory.allowSharedGlobal).toBe(true);
    expect(fx.runtime.config.memory.maxActivePerScope).toBe(321);
  });

  test("4. Live SSE { type: 'memory' } invalidation from both MCP writes and admin routes (no content over SSE)", async () => {
    const fx = await startFixture();

    const ac = new AbortController();
    const sse = await fetch(`${fx.baseUrl}/api/admin/repos/repo-a/events`, {
      headers: { authorization: `Bearer ${fx.adminToken}` },
      signal: ac.signal,
    });
    expect(sse.status).toBe(200);
    const reader = sse.body!.getReader();
    const decoder = new TextDecoder();

    const receivedChunks: string[] = [];
    const readLoop = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          receivedChunks.push(decoder.decode(value));
        }
      } catch {
        // aborted at end of test
      }
    })();

    const waitForMemoryEvents = async (minCount: number): Promise<string> => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const joined = receivedChunks.join("");
        const matches = joined.match(/"type":"memory"/g) ?? [];
        if (matches.length >= minCount) return joined;
        await Bun.sleep(25);
      }
      return receivedChunks.join("");
    };

    // 1. Trigger via MCP memory_remember (using a valid scoped MCP token)
    const issuedToken = await fx.runtime.stores.tokens.issueToken({
      clientId: "manual-api-token",
      repoId: "repo-a",
      readOnly: false,
      resource: null,
      scope: "mcp",
      accessTtlMs: 60_000,
      refreshTtlMs: 60_000,
    });
    const secretPayloadMarker = "UniqueBodyMarkerShouldNeverAppearInSSE";
    const mcpRes = await mcpCall(fx, "/mcp/repo-a", issuedToken.accessToken, "memory_remember", {
      layer: "semantic",
      title: "SSE MCP Test",
      content: secretPayloadMarker,
    });
    expect(mcpRes.status).toBe(200);
    expect(mcpRes.isError).toBe(false);

    const afterMcp = await waitForMemoryEvents(1);
    expect((afterMcp.match(/"type":"memory"/g) ?? []).length).toBeGreaterThanOrEqual(1);
    expect(afterMcp).not.toContain(secretPayloadMarker);

    // 2. Trigger via Admin POST /api/admin/repos/repo-a/memory
    const list = await apiJson(fx, "/api/admin/repos/repo-a/memory");
    const gen = list.body.memoryGeneration as string;
    const adminCreate = await apiJson(fx, "/api/admin/repos/repo-a/memory", {
      method: "POST",
      body: {
        layer: "semantic",
        title: "SSE Admin Test",
        content: "AdminBodyMarkerShouldNeverAppearInSSE",
        expectedGeneration: gen,
      },
    });
    expect(adminCreate.status).toBe(201);

    const afterAdmin = await waitForMemoryEvents(2);
    expect((afterAdmin.match(/"type":"memory"/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(afterAdmin).not.toContain("AdminBodyMarkerShouldNeverAppearInSSE");

    ac.abort();
    await reader.cancel().catch(() => {});
    await readLoop;
  });

  test("5. Standardized errors: 400 secret guard, 409 quota, 409 reposPost MEMORY_SCOPE_REBIND, storage schemaVersion, 503 MAINTENANCE_ACTIVE, and backup/restore swap", async () => {
    const fx = await startFixture();

    const list = await apiJson(fx, "/api/admin/repos/repo-a/memory");
    const gen = list.body.memoryGeneration as string;

    // 400 MEMORY_SECRET_DETECTED without echoing secret text
    const fakeSecret = "sk-proj-AdminSecretTestValue9876543210";
    const secretRes = await apiJson(fx, "/api/admin/repos/repo-a/memory", {
      method: "POST",
      body: {
        layer: "semantic",
        title: "Secret Attempt",
        content: `Token is ${fakeSecret}`,
        expectedGeneration: gen,
      },
    });
    expect(secretRes.status).toBe(400);
    expect(secretRes.body.code).toBe("MEMORY_SECRET_DETECTED");
    expect(JSON.stringify(secretRes.body)).not.toContain(fakeSecret);

    // Create 1 valid entry for repo-a
    const valid = await apiJson(fx, "/api/admin/repos/repo-a/memory", {
      method: "POST",
      body: {
        layer: "semantic",
        title: "Baseline Fact",
        content: "Persisted before backup.",
        expectedGeneration: gen,
      },
    });
    expect(valid.status).toBe(201);
    const baselineId = (valid.body.entry as { id: string }).id;

    // 409 MEMORY_QUOTA when active cap reached
    fx.runtime.config.memory.maxActivePerScope = 1;
    const quotaRes = await apiJson(fx, "/api/admin/repos/repo-a/memory", {
      method: "POST",
      body: {
        layer: "semantic",
        title: "Over Quota",
        content: "Should trigger 409 MEMORY_QUOTA",
        expectedGeneration: gen,
      },
    });
    expect(quotaRes.status).toBe(409);
    expect(quotaRes.body.code).toBe("MEMORY_QUOTA");
    fx.runtime.config.memory.maxActivePerScope = 2000;

    // 409 MEMORY_SCOPE_REBIND on POST /api/admin/repos repoint while memory exists
    const repoint = await apiJson(fx, "/api/admin/repos", {
      method: "POST",
      body: {
        action: "upsert",
        repo: {
          id: "repo-a",
          name: "Repo A",
          path: fx.altDir,
          enabled: true,
          profile: "power",
          allowWrite: true,
          allowShell: false,
        },
      },
    });
    expect(repoint.status).toBe(409);
    expect(repoint.body.code).toBe("MEMORY_SCOPE_REBIND");

    // Storage status reports real opened DB schemaVersion + supportedSchemaVersion
    const storageStatus = await apiJson(fx, "/api/admin/storage/status");
    expect(storageStatus.status).toBe(200);
    expect(storageStatus.body.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(storageStatus.body.supportedSchemaVersion).toBe(CURRENT_SCHEMA_VERSION);

    // Backup -> mutate -> restore verifies live memory getter swap
    const backup = await apiJson(fx, "/api/admin/storage/backups/create", { method: "POST" });
    expect(backup.status).toBe(200);
    const generationId = (backup.body.backup as { generationId: string }).generationId;

    const postBackup = await apiJson(fx, "/api/admin/repos/repo-a/memory", {
      method: "POST",
      body: {
        layer: "semantic",
        title: "Post Backup Fact",
        content: "Will disappear after restore.",
        expectedGeneration: gen,
      },
    });
    expect(postBackup.status).toBe(201);

    const restored = await apiJson(fx, "/api/admin/storage/restore", {
      method: "POST",
      body: { kind: "backup", generationId, revokeTokens: false, confirm: "RESTORE" },
    });
    expect(restored.status).toBe(200);

    const afterRestore = await apiJson(fx, "/api/admin/repos/repo-a/memory");
    expect(afterRestore.status).toBe(200);
    expect(afterRestore.body.total).toBe(1);
    expect((afterRestore.body.items as Array<{ id: string }>)[0]?.id).toBe(baselineId);

    // 503 MAINTENANCE_ACTIVE + Retry-After: 5 when maintenance controller is draining
    fx.runtime.maintenance.beginShutdownDrain();
    const duringMaint = await apiJson(fx, "/api/admin/repos/repo-a/memory");
    expect(duringMaint.status).toBe(503);
    expect(duringMaint.body.code).toBe("MAINTENANCE_ACTIVE");
    expect(duringMaint.headers.get("retry-after")).toBe("5");

    const reposMaint = await apiJson(fx, "/api/admin/repos", {
      method: "POST",
      body: { action: "setEnabled", id: "repo-a", enabled: false },
    });
    expect(reposMaint.status).toBe(503);
    expect(reposMaint.body.code).toBe("MAINTENANCE_ACTIVE");
    expect(reposMaint.headers.get("retry-after")).toBe("5");

    // Direct storage route MAINTENANCE_ACTIVE mapping returns 503 + Retry-After: 5
    const origRunVacuum = fx.runtime.maintenance.runVacuum.bind(fx.runtime.maintenance);
    (fx.runtime.maintenance as unknown as { runVacuum: () => Promise<never> }).runVacuum = async () => {
      const { BackupRestoreError } = await import("../src/store/backup.ts");
      throw new BackupRestoreError("MAINTENANCE_ACTIVE", "Backup already running");
    };
    try {
      const storageVacuumMaint = await apiJson(fx, "/api/admin/storage/vacuum", { method: "POST" });
      expect(storageVacuumMaint.status).toBe(503);
      expect(storageVacuumMaint.body.code).toBe("MAINTENANCE_ACTIVE");
      expect(storageVacuumMaint.headers.get("retry-after")).toBe("5");
    } finally {
      fx.runtime.maintenance.runVacuum = origRunVacuum;
    }
  });

  test("6. M4.1 audit regressions: 413 oversized body, 503 missing store, shared no-default memoryPolicyPatchSchema, metadata-only 500 logging", async () => {
    const fx = await startFixture();

    // 1. Oversized JSON body returns 413 BODY_TOO_LARGE (not 400)
    const origMaxBody = fx.runtime.config.limits.maxJsonBodyBytes;
    fx.runtime.config.limits.maxJsonBodyBytes = 128;
    try {
      const hugeBody = await apiJson(fx, "/api/admin/memory", {
        method: "POST",
        body: {
          layer: "semantic",
          title: "Oversized Payload",
          content: "x".repeat(512),
        },
      });
      expect(hugeBody.status).toBe(413);
      expect(hugeBody.body.code).toBe("BODY_TOO_LARGE");
    } finally {
      fx.runtime.config.limits.maxJsonBodyBytes = origMaxBody;
    }

    // 2. Missing memory store handle returns 503 MEMORY_UNAVAILABLE + Retry-After: 5 (not 403)
    const origMemoryStore = fx.runtime.stores.memory;
    (fx.runtime.stores as unknown as { memory: unknown }).memory = undefined;
    try {
      const missingStore = await apiJson(fx, "/api/admin/memory");
      expect(missingStore.status).toBe(503);
      expect(missingStore.body.code).toBe("MEMORY_UNAVAILABLE");
      expect(missingStore.headers.get("retry-after")).toBe("5");
    } finally {
      (fx.runtime.stores as unknown as { memory: unknown }).memory = origMemoryStore;
    }

    // 3. Shared memoryPolicyPatchSchema is no-default, strict, and enforces shared bounds
    const partial = memoryPolicyPatchSchema.parse({ enabled: false });
    expect(Object.keys(partial)).toEqual(["enabled"]);
    expect(memoryPolicyPatchSchema.safeParse({ unknownField: 1 }).success).toBe(false);
    expect(memoryPolicyPatchSchema.safeParse({ maxActivePerScope: 5 }).success).toBe(false);

    // 4. Unexpected 500 logs only non-sensitive metadata (error class/code, never message/content)
    const logged: string[] = [];
    const origConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    try {
      const secretMarker = "SensitivePayloadShouldNeverBeLogged98765";
      const unexpected = new TypeError(`Failed while handling ${secretMarker}`) as TypeError & { code?: string };
      unexpected.code = "E_MEMORY_TEST";
      const res = mapMemoryHttpError(unexpected);
      expect(res.status).toBe(500);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.code).toBe("INTERNAL_ERROR");
      expect(logged.length).toBe(1);
      expect(logged[0]).toContain("type=TypeError");
      expect(logged[0]).toContain("code=E_MEMORY_TEST");
      expect(logged[0]).not.toContain(secretMarker);
    } finally {
      console.error = origConsoleError;
    }
  });

  test("7. M5.1 audit regression: server-side status=expired / expiredOnly=true finds expired rows beyond page 1 (>25 active rows)", async () => {
    const fx = await startFixture();

    const initialList = await apiJson(fx, "/api/admin/repos/repo-a/memory");
    expect(initialList.status).toBe(200);
    const gen = initialList.body.memoryGeneration as string;

    const pastMs = Date.now() - 120_000;
    const repoTarget = { scopeKey: "repo:repo-a" as const, repoId: "repo-a", expectedGeneration: gen };

    // 1. Create the oldest memory with an expiration in the past (will be 26th in updated_ms DESC order)
    const expired1 = await fx.runtime.stores.memory.remember(
      repoTarget,
      {
        layer: "semantic",
        title: "Oldest Expired Memory",
        content: "This record expired before 25 newer active entries were added.",
        expiresMs: pastMs + 1_000,
      },
      pastMs,
    );
    const expiredId1 = expired1.entry.id;

    // 2. Create 25 newer non-expired active memories so expiredId1 is pushed past the 25-row page cap
    for (let i = 1; i <= 25; i++) {
      const created = await apiJson(fx, "/api/admin/repos/repo-a/memory", {
        method: "POST",
        body: {
          layer: "semantic",
          title: `Fresh Active Memory #${i}`,
          content: `Active content payload ${i}`,
          expectedGeneration: gen,
        },
      });
      expect(created.status).toBe(201);
    }

    // status=expired must find the 26th (oldest) expired row with exact total=1
    const byStatusExpired = await apiJson(fx, "/api/admin/repos/repo-a/memory?status=expired");
    expect(byStatusExpired.status).toBe(200);
    expect(byStatusExpired.body.total).toBe(1);
    expect(byStatusExpired.body.hasMore).toBe(false);
    expect((byStatusExpired.body.items as Array<{ id: string }>).map((r) => r.id)).toEqual([expiredId1]);

    // expiredOnly=true alias must return the same result
    const byExpiredOnly = await apiJson(fx, "/api/admin/repos/repo-a/memory?expiredOnly=true");
    expect(byExpiredOnly.status).toBe(200);
    expect(byExpiredOnly.body.total).toBe(1);
    expect(byExpiredOnly.body.hasMore).toBe(false);
    expect((byExpiredOnly.body.items as Array<{ id: string }>).map((r) => r.id)).toEqual([expiredId1]);

    // Default active list excludes expired rows (total=25, hasMore=false)
    const activeOnly = await apiJson(fx, "/api/admin/repos/repo-a/memory?status=active");
    expect(activeOnly.status).toBe(200);
    expect(activeOnly.body.total).toBe(25);
    expect(activeOnly.body.hasMore).toBe(false);
    expect((activeOnly.body.items as Array<{ id: string }>).some((r) => r.id === expiredId1)).toBe(false);

    // status=all&includeExpired=true includes all 26 rows with hasMore=true
    const allRows = await apiJson(fx, "/api/admin/repos/repo-a/memory?status=all&includeExpired=true");
    expect(allRows.status).toBe(200);
    expect(allRows.body.total).toBe(26);
    expect(allRows.body.hasMore).toBe(true);

    // Pagination on status=expired works accurately with multiple expired rows
    const expired2 = await fx.runtime.stores.memory.remember(
      repoTarget,
      {
        layer: "episodic",
        title: "Second Expired Memory",
        content: "Second expired record for pagination test.",
        expiresMs: pastMs + 2_000,
      },
      pastMs + 1_000,
    );
    const expiredId2 = expired2.entry.id;

    const expiredPage1 = await apiJson(fx, "/api/admin/repos/repo-a/memory?status=expired&limit=1&offset=0");
    expect(expiredPage1.status).toBe(200);
    expect(expiredPage1.body.total).toBe(2);
    expect(expiredPage1.body.hasMore).toBe(true);
    expect((expiredPage1.body.items as Array<{ id: string }>).length).toBe(1);

    const expiredPage2 = await apiJson(fx, "/api/admin/repos/repo-a/memory?status=expired&limit=1&offset=1");
    expect(expiredPage2.status).toBe(200);
    expect(expiredPage2.body.total).toBe(2);
    expect(expiredPage2.body.hasMore).toBe(false);
    const seenIds = new Set([
      ...(expiredPage1.body.items as Array<{ id: string }>).map((r) => r.id),
      ...(expiredPage2.body.items as Array<{ id: string }>).map((r) => r.id),
    ]);
    expect(seenIds).toEqual(new Set([expiredId1, expiredId2]));

    // Global endpoint also supports status=expired
    const globalExpired = await fx.runtime.stores.memory.remember(
      { scopeKey: "global" as const, repoId: null },
      {
        layer: "semantic",
        title: "Global Expired Note",
        content: "Global expired entry.",
        expiresMs: pastMs + 1_000,
      },
      pastMs,
    );
    const globalExpiredList = await apiJson(fx, "/api/admin/memory?status=expired");
    expect(globalExpiredList.status).toBe(200);
    expect(globalExpiredList.body.total).toBe(1);
    expect((globalExpiredList.body.items as Array<{ id: string }>)[0]?.id).toBe(globalExpired.entry.id);
  });

  test("8. M4+M5 audit regression: ?view=context matches MCP memory_context formatter, default/max limits (16/24), allowSharedGlobal, and UTF-8/maxChars bounds", async () => {
    const fx = await startFixture();

    const list0 = await apiJson(fx, "/api/admin/repos/repo-a/memory");
    expect(list0.status).toBe(200);
    const gen = list0.body.memoryGeneration as string;

    // Seed 21 repo memories across procedural, episodic handoffs, and semantic layers + 1 global memory
    for (let i = 1; i <= 5; i++) {
      const created = await apiJson(fx, "/api/admin/repos/repo-a/memory", {
        method: "POST",
        body: {
          layer: "procedural",
          kind: "note",
          title: `Procedural Rule ${String(i).padStart(2, "0")}`,
          content: `Structured procedural rule number ${i} for context parity verification.`,
          expectedGeneration: gen,
        },
      });
      expect(created.status).toBe(201);
    }
    for (let i = 1; i <= 4; i++) {
      const created = await apiJson(fx, "/api/admin/repos/repo-a/memory", {
        method: "POST",
        body: {
          layer: "episodic",
          kind: "handoff",
          title: `Handoff Note ${String(i).padStart(2, "0")}`,
          content: `Structured episodic handoff number ${i} for context parity verification.`,
          expectedGeneration: gen,
        },
      });
      expect(created.status).toBe(201);
    }
    for (let i = 1; i <= 12; i++) {
      const created = await apiJson(fx, "/api/admin/repos/repo-a/memory", {
        method: "POST",
        body: {
          layer: "semantic",
          kind: "note",
          title: `Context Parity Entry ${String(i).padStart(2, "0")}`,
          content: `Structured repo fact number ${i} for context parity verification.`,
          expectedGeneration: gen,
        },
      });
      expect(created.status).toBe(201);
    }

    const globalCreated = await apiJson(fx, "/api/admin/memory", {
      method: "POST",
      body: {
        layer: "procedural",
        title: "Shared Global Convention",
        content: "Global shared convention visible only when allowSharedGlobal is enabled.",
      },
    });
    expect(globalCreated.status).toBe(201);

    const issuedToken = await fx.runtime.stores.tokens.issueToken({
      clientId: "manual-api-token",
      repoId: "repo-a",
      readOnly: false,
      resource: null,
      scope: "mcp",
      accessTtlMs: 60_000,
      refreshTtlMs: 60_000,
    });

    // 1. Default limit is 16 and admin mcpPayload matches MCP memory_context byte-for-byte
    const adminDefault = await apiJson(fx, "/api/admin/repos/repo-a/memory?view=context&maxChars=8000");
    expect(adminDefault.status).toBe(200);
    expect((adminDefault.body.items as unknown[]).length).toBe(16);
    expect(adminDefault.body.includeGlobal).toBe(false);
    expect(typeof adminDefault.body.mcpPayload).toBe("string");

    const mcpDefault = await mcpCall(fx, "/mcp/repo-a", issuedToken.accessToken, "memory_context", {
      maxChars: 8000,
    });
    expect(mcpDefault.status).toBe(200);
    expect(mcpDefault.isError).toBe(false);
    expect(adminDefault.body.mcpPayload).toBe(mcpDefault.text);

    // 2. Limit up to 24 is accepted and matches MCP memory_context; >24 is rejected with 400
    const adminMax = await apiJson(fx, "/api/admin/repos/repo-a/memory?view=context&limit=24&maxChars=16000");
    expect(adminMax.status).toBe(200);
    expect((adminMax.body.items as unknown[]).length).toBeGreaterThan(16);
    expect((adminMax.body.items as unknown[]).length).toBeLessThanOrEqual(24);
    const mcpMax = await mcpCall(fx, "/mcp/repo-a", issuedToken.accessToken, "memory_context", {
      limit: 24,
      maxChars: 16000,
    });
    expect(mcpMax.status).toBe(200);
    expect(mcpMax.isError).toBe(false);
    expect(adminMax.body.mcpPayload).toBe(mcpMax.text);

    const adminOverMax = await apiJson(fx, "/api/admin/repos/repo-a/memory?view=context&limit=25");
    expect(adminOverMax.status).toBe(400);

    // 3. allowSharedGlobal=false forces includeGlobal=false even if includeGlobal=true is requested
    const adminBlockedGlobal = await apiJson(
      fx,
      "/api/admin/repos/repo-a/memory?view=context&query=Convention&includeGlobal=true&maxChars=8000",
    );
    expect(adminBlockedGlobal.status).toBe(200);
    expect(adminBlockedGlobal.body.includeGlobal).toBe(false);
    expect(String(adminBlockedGlobal.body.mcpPayload)).not.toContain("Shared Global Convention");

    // 4. Enabling allowSharedGlobal allows includeGlobal=true and keeps exact MCP parity
    fx.runtime.config.memory.allowSharedGlobal = true;
    const adminWithGlobal = await apiJson(
      fx,
      "/api/admin/repos/repo-a/memory?view=context&query=Convention&includeGlobal=true&maxChars=8000",
    );
    expect(adminWithGlobal.status).toBe(200);
    expect(adminWithGlobal.body.includeGlobal).toBe(true);
    expect(String(adminWithGlobal.body.mcpPayload)).toContain("Shared Global Convention");

    const mcpWithGlobal = await mcpCall(fx, "/mcp/repo-a", issuedToken.accessToken, "memory_context", {
      query: "Convention",
      includeGlobal: true,
      maxChars: 8000,
    });
    expect(mcpWithGlobal.status).toBe(200);
    expect(mcpWithGlobal.isError).toBe(false);
    expect(adminWithGlobal.body.mcpPayload).toBe(mcpWithGlobal.text);

    // 5. Tight maxChars bound truncates identically and enforces byteCount <= 32 KiB
    const adminTight = await apiJson(fx, "/api/admin/repos/repo-a/memory?view=context&maxChars=500");
    expect(adminTight.status).toBe(200);
    expect(adminTight.body.truncated).toBe(true);
    expect(adminTight.body.byteCount as number).toBeLessThanOrEqual(32 * 1024);

    const mcpTight = await mcpCall(fx, "/mcp/repo-a", issuedToken.accessToken, "memory_context", {
      maxChars: 500,
    });
    expect(mcpTight.status).toBe(200);
    expect(mcpTight.isError).toBe(false);
    expect(adminTight.body.mcpPayload).toBe(mcpTight.text);
  });
});
