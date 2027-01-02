import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { computeConfigRevision, DEFAULT_CONFIG } from "../src/config.ts";
import { createAdminRoutes } from "../src/http/routes-admin.ts";
import { startGmcpServer, type GmcpServerHandle } from "../src/server.ts";

const tempDirs: string[] = [];
const startedServers: GmcpServerHandle[] = [];

const makeOrigin = (scheme: string, host: string) => `${scheme}://${host}`;
const LOCAL_CONFIG_URL = `${makeOrigin("http", "127.0.0.1")}/api/admin/config`;

async function makeTempDir(prefix = "gmcp-b3a-reg-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (startedServers.length > 0) {
    const srv = startedServers.pop()!;
    await srv.stop("test_cleanup");
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }).catch(() => {});
  }
});

describe("Batch 3A Audit Regressions: Config Revisions, Concurrency, Side Effects & Live-Apply", () => {
  test("computeConfigRevision is deterministic across identical inputs and changes on redacted fields or env overrides", () => {
    const rev1 = computeConfigRevision(DEFAULT_CONFIG, DEFAULT_CONFIG);
    const rev2 = computeConfigRevision(DEFAULT_CONFIG, DEFAULT_CONFIG);
    expect(rev1).toBe(rev2);
    expect(rev1.length).toBe(16);

    const withRedactedChange = {
      ...DEFAULT_CONFIG,
      blockedCommandPatterns: [...DEFAULT_CONFIG.blockedCommandPatterns, "rm -rf /custom"],
    };
    expect(computeConfigRevision(withRedactedChange, withRedactedChange)).not.toBe(rev1);

    const withEnvOverride = {
      ...DEFAULT_CONFIG,
      publicBaseUrl: makeOrigin("https", "env-override.example.test"),
    };
    expect(computeConfigRevision(DEFAULT_CONFIG, withEnvOverride)).not.toBe(rev1);
  });

  test("stale/rejected POST /api/admin/config causes zero tunnel or watchdog side effects, and separates critical 503 vs retryable pruneWarnings", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    await mkdir(dataDir, { recursive: true });

    const started = await startGmcpServer({
      dataDir,
      env: { GMCP_BIND_HOST: "127.0.0.1" },
      portOverride: 0,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      disableBackgroundServices: true,
      logger: () => {},
    });
    const srv = started!;
    startedServers.push(srv);
    const rt = srv.runtime!;
    const adminToken = await rt.stores.tokens.getAdminToken();

    let tailscaleStopCalls = 0;
    let watchdogCancelCalls = 0;
    let coordinatorBeginCalls = 0;
    let failTailscaleStop = false;
    let failPrune = false;

    const managedOrigin = makeOrigin("https", "managed.ts.test");
    const customOrigin = makeOrigin("https", "custom.example.test");

    const routes = createAdminRoutes({
      config: rt.config,
      configStore: rt.configStore,
      tokens: rt.stores.tokens,
      repos: rt.stores.repos,
      audit: rt.stores.audit,
      events: rt.stores.events,
      tailscale: {
        getManagedUrl: () => managedOrigin,
        isRunning: () => true,
        isManagedIntentActive: () => true,
        stop: async () => {
          tailscaleStopCalls += 1;
          if (failTailscaleStop) throw new Error("tailscale daemon unreachable");
        },
        setManagedIntent: () => {},
      } as never,
      watchdog: {
        cancelRecovery: () => {
          watchdogCancelCalls += 1;
        },
        markIdle: () => {},
        resetAndProbe: async () => {},
        getStatus: () => ({ state: "idle", consecutiveFailures: 0, zombieFunnelSuspected: false, healAttempts: 0, maxHealAttempts: null }),
      } as never,
      tunnelCoordinator: {
        begin: () => {
          coordinatorBeginCalls += 1;
          return 1;
        },
      } as never,
      version: "0.0.0-test",
      instanceId: "test-inst",
      dataDir,
      getPublicBaseUrl: () => rt.config.publicBaseUrl,
      onConfigPrune: async () => {
        if (failPrune) throw new Error("temporary sqlite busy during prune");
      },
    });

    const postConfig = (body: Record<string, unknown>) =>
      routes["/api/admin/config"].POST(
        new Request(LOCAL_CONFIG_URL, {
          method: "POST",
          headers: {
            host: "127.0.0.1:8788",
            "content-type": "application/json",
            authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify(body),
        }),
      );

    // 1. Stale expectedConfigRevision returns 409 CONFIG_CONFLICT and performs ZERO tunnel side effects
    const staleRes = await postConfig({
      publicBaseUrl: customOrigin,
      expectedConfigRevision: "stale-rev-000000",
    });
    expect(staleRes.status).toBe(409);
    const staleJson = (await staleRes.json()) as { code: string; currentRevision: string };
    expect(staleJson.code).toBe("CONFIG_CONFLICT");
    expect(staleJson.currentRevision).toBe(rt.configStore.getRevision!());
    expect(tailscaleStopCalls).toBe(0);
    expect(watchdogCancelCalls).toBe(0);
    expect(coordinatorBeginCalls).toBe(0);

    // 2. Retryable prune failure returns 200 OK with pruneWarnings (NOT 503)
    failPrune = true;
    const revBeforePrune = rt.configStore.getRevision!();
    const pruneWarnRes = await postConfig({
      limits: { uiActivityPageLimit: 450 },
      expectedConfigRevision: revBeforePrune,
    });
    expect(pruneWarnRes.status).toBe(200);
    const pruneWarnJson = (await pruneWarnRes.json()) as { ok: boolean; pruneWarnings?: string[]; configRevision: string };
    expect(pruneWarnJson.ok).toBe(true);
    expect(pruneWarnJson.pruneWarnings?.length).toBeGreaterThan(0);
    expect(pruneWarnJson.configRevision).not.toBe(revBeforePrune);
    failPrune = false;

    // 3. Critical live-apply failure (tailscale.stop throws) returns 503 LIVE_APPLY_FAILED with persisted: true
    failTailscaleStop = true;
    const revBeforeCritical = rt.configStore.getRevision!();
    const critRes = await postConfig({
      publicBaseUrl: customOrigin,
      expectedConfigRevision: revBeforeCritical,
    });
    expect(critRes.status).toBe(503);
    const critJson = (await critRes.json()) as {
      ok: boolean;
      code: string;
      persisted: boolean;
      liveApplied: boolean;
      restartRequired: boolean;
      configRevision: string;
    };
    expect(critJson.ok).toBe(false);
    expect(critJson.code).toBe("LIVE_APPLY_FAILED");
    expect(critJson.persisted).toBe(true);
    expect(critJson.liveApplied).toBe(false);
    expect(critJson.restartRequired).toBe(true);
    expect(critJson.configRevision).not.toBe(revBeforeCritical);
    expect(tailscaleStopCalls).toBe(1);
    expect(rt.config.publicBaseUrl).toBe(customOrigin);
  });

  test("Git policy API validates approvalTimeoutSec against live bounds, enforces expectedRevision, and emits SSE config invalidation", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });

    const started = await startGmcpServer({
      dataDir,
      env: { GMCP_BIND_HOST: "127.0.0.1" },
      portOverride: 0,
      disableBrowserOpen: true,
      registerSignalHandlers: false,
      disableBackgroundServices: true,
      logger: () => {},
    });
    const srv = started!;
    startedServers.push(srv);
    const token = await srv.runtime!.stores.tokens.getAdminToken();
    const headers = { "content-type": "application/json", authorization: `Bearer ${token}` };

    await fetch(`${srv.url}/api/admin/repos`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "upsert", repo: { id: "r1", name: "R1", path: repoDir, profile: "power" } }),
    });

    // Connect global SSE stream and collect events
    const ac = new AbortController();
    const sseEvents: Array<Record<string, unknown>> = [];
    const sseRes = await fetch(`${srv.url}/api/admin/events`, {
      headers: { authorization: `Bearer ${token}` },
      signal: ac.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const readLoop = (async () => {
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx = buf.indexOf("\n\n");
          while (idx !== -1) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const dataLines = block
              .split(/\r?\n/)
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trimStart());
            if (dataLines.length > 0) {
              sseEvents.push(JSON.parse(dataLines.join("\n")) as Record<string, unknown>);
            }
            idx = buf.indexOf("\n\n");
          }
        }
      } catch {
        // aborted on cleanup
      }
    })();

    await new Promise((r) => setTimeout(r, 80));
    const snap = sseEvents.find((e) => e.type === "snapshot");
    expect(snap).toBeDefined();
    expect(typeof snap?.configRevision).toBe("string");

    // 1. Tighten approvalTimeout bounds to [30, 180]
    const cfgRes = await fetch(`${srv.url}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ limits: { approvalTimeoutMinSec: 30, approvalTimeoutMaxSec: 180 } }),
    });
    expect(cfgRes.status).toBe(200);

    // 2. Global Git policy rejects timeout outside [30, 180] with 400
    const badGlobal = await fetch(`${srv.url}/api/admin/git/policy`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approvalTimeoutSec: 250 }),
    });
    expect(badGlobal.status).toBe(400);

    // 3. Repo Git policy rejects timeout outside [30, 180] with 400 and stale expectedRevision with 409
    const repoPolGet = await fetch(`${srv.url}/api/admin/repos/r1/git/policy`, { headers });
    expect(repoPolGet.status).toBe(200);
    const repoPolJson = (await repoPolGet.json()) as {
      revision: string;
      approvalTimeoutBounds: { minSec: number; maxSec: number };
    };
    expect(repoPolJson.approvalTimeoutBounds).toEqual({ minSec: 30, maxSec: 180 });

    const badRepo = await fetch(`${srv.url}/api/admin/repos/r1/git/policy`, {
      method: "POST",
      headers,
      body: JSON.stringify({ override: { approvalTimeoutSec: 10 }, expectedRevision: repoPolJson.revision }),
    });
    expect(badRepo.status).toBe(400);

    const staleRepo = await fetch(`${srv.url}/api/admin/repos/r1/git/policy`, {
      method: "POST",
      headers,
      body: JSON.stringify({ override: { approvalTimeoutSec: 90 }, expectedRevision: "stale-policy-rev" }),
    });
    expect(staleRepo.status).toBe(409);

    const okRepo = await fetch(`${srv.url}/api/admin/repos/r1/git/policy`, {
      method: "POST",
      headers,
      body: JSON.stringify({ override: { approvalTimeoutSec: 90 }, expectedRevision: repoPolJson.revision }),
    });
    expect(okRepo.status).toBe(200);

    await new Promise((r) => setTimeout(r, 100));
    ac.abort();
    await readLoop;

    expect(sseEvents.some((e) => e.type === "config" && e.scope === "global")).toBe(true);
    expect(sseEvents.some((e) => e.type === "config" && e.scope === "repo_git_policy" && e.repoId === "r1")).toBe(true);
  });
});
