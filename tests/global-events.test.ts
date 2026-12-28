import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { AuditLog } from "../src/security/audit.ts";
import { RepoEventBus, type GlobalLiveMessage } from "../src/mcp/events.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { createAdminV2Routes } from "../src/http/routes-admin-v2.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeFixture(shutdownSignal?: AbortSignal) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-global-events-"));
  tempDirs.push(dir);
  const dataDir = path.join(dir, "data");
  await mkdir(dataDir, { recursive: true });

  const { config } = await loadConfig(dataDir, {});
  const tokens = new TokenStore(dataDir);
  await tokens.load();
  const adminToken = await tokens.getAdminToken();
  const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
  const events = new RepoEventBus();
  const snapshots = new SnapshotStore(dataDir);
  const repos = new RepoRegistryStore(dataDir, tokens);
  await repos.load();

  const routes = createAdminV2Routes({
    config,
    repos,
    tokens,
    audit,
    events,
    snapshots,
    version: "0.1.0",
    serverName: "gmcp-test",
    instanceId: "test-instance",
    dataDir,
    getPublicBaseUrl: () => "",
    ...(shutdownSignal ? { shutdownSignal } : {}),
  });

  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes });
  servers.push(server);
  const base = `http://127.0.0.1:${server.port}`;

  return { base, adminToken, events };
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.stop(true);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Global activity events (all repos)", () => {
  test("summarizes outputs/diffs, enforces snapshot caps, isolates failing listeners, and unsubscribes cleanly", () => {
    const bus = new RepoEventBus();
    const received: GlobalLiveMessage[] = [];

    // Failing listener must never break other listeners or tool calls
    const unsubBad = bus.subscribeAll(() => {
      throw new Error("boom");
    });
    const unsubGood = bus.subscribeAll((msg) => {
      received.push(msg);
    });
    expect(bus.getGlobalListenerCount()).toBe(2);

    const callId = bus.startCall({ repoId: "repo-a", tool: "run_cmd", summary: "echo hi" });
    bus.recordTool({
      requestId: "r1",
      repoId: "repo-a",
      tool: "run_cmd",
      summary: "echo hi",
      ok: true,
      durationMs: 12,
    });
    const out = bus.recordOutput({
      requestId: "r1",
      repoId: "repo-a",
      command: "echo hi",
      cwd: ".",
      exitCode: 0,
      timedOut: false,
      overflow: false,
      stdout: "hello stdout payload",
      stderr: "",
      durationMs: 12,
    });
    const diff = bus.recordDiff({
      requestId: "r2",
      repoId: "repo-b",
      path: "src/index.ts",
      action: "edit",
      diff: "@@ -1 +1 @@\n-old\n+new",
      bytes: 120,
    });
    bus.endCall(callId);

    // Output & diff pushed over global stream must be summaries (no full stdout/stderr/diff text)
    const outMsg = received.find((m) => m.type === "output");
    expect(outMsg).toBeDefined();
    if (outMsg && outMsg.type === "output") {
      expect("stdout" in outMsg.item).toBe(false);
      expect(outMsg.item.stdoutBytes).toBeGreaterThan(0);
      expect(outMsg.item.hasOutput).toBe(true);
    }

    const diffMsg = received.find((m) => m.type === "diff");
    expect(diffMsg).toBeDefined();
    if (diffMsg && diffMsg.type === "diff") {
      expect("diff" in diffMsg.item).toBe(false);
      expect(diffMsg.item.diffBytes).toBeGreaterThan(0);
    }

    // Detail lookup returns full content on demand
    expect(bus.getOutputById(out.id)?.stdout).toBe("hello stdout payload");
    expect(bus.getDiffById(diff.id)?.diff).toContain("+new");
    expect(bus.getOutputById("missing")).toBeNull();
    expect(bus.getDiffById("missing")).toBeNull();

    // Snapshot enforces per-type caps
    for (let i = 0; i < 5; i++) {
      bus.recordTool({
        requestId: `t-${i}`,
        repoId: "repo-b",
        tool: "fs_read_batch",
        summary: `read ${i}`,
        ok: true,
        durationMs: 2,
      });
    }
    const snap = bus.getGlobalSnapshot({ tools: 3, outputs: 1, diffs: 1 });
    expect(snap.tools.length).toBe(3);
    expect(snap.outputs.length).toBe(1);
    expect(snap.diffs.length).toBe(1);
    expect(snap.active.length).toBe(0);

    // Cleanup
    unsubBad();
    unsubGood();
    expect(bus.getGlobalListenerCount()).toBe(0);
  });

  test("GET /api/admin/events streams summaries, cleans up on disconnect and shutdown, and detail route loads full text", async () => {
    const shutdownAc = new AbortController();
    const { base, adminToken, events } = await makeFixture(shutdownAc.signal);
    const headers = { Authorization: `Bearer ${adminToken}` };

    // Unauthorized blocked
    const unauth = await fetch(`${base}/api/admin/events/snapshot`);
    expect(unauth.status).toBe(401);

    const out = events.recordOutput({
      requestId: "r-out",
      repoId: "repo-a",
      command: "bun test",
      cwd: ".",
      exitCode: 0,
      timedOut: false,
      overflow: false,
      stdout: "all tests green",
      stderr: "",
      durationMs: 100,
    });
    const diff = events.recordDiff({
      requestId: "r-diff",
      repoId: "repo-b",
      path: "README.md",
      action: "edit",
      diff: "@@ -1 +1 @@\n-a\n+b",
      bytes: 42,
    });

    // 1. Snapshot returns summaries without full text
    const snapRes = await fetch(`${base}/api/admin/events/snapshot`, { headers });
    expect(snapRes.status).toBe(200);
    const snapJson = (await snapRes.json()) as {
      ok: boolean;
      outputs: Array<Record<string, unknown>>;
      diffs: Array<Record<string, unknown>>;
    };
    expect(snapJson.ok).toBe(true);
    expect(snapJson.outputs.length).toBe(1);
    expect("stdout" in snapJson.outputs[0]!).toBe(false);
    expect("diff" in snapJson.diffs[0]!).toBe(false);

    // 2. Detail route loads full output/diff on demand
    const outDetailRes = await fetch(`${base}/api/admin/events/detail?type=output&id=${encodeURIComponent(out.id)}`, {
      headers,
    });
    expect(outDetailRes.status).toBe(200);
    expect(((await outDetailRes.json()) as { item: { stdout: string } }).item.stdout).toBe("all tests green");

    const diffDetailRes = await fetch(`${base}/api/admin/events/detail?type=diff&id=${encodeURIComponent(diff.id)}`, {
      headers,
    });
    expect(diffDetailRes.status).toBe(200);
    expect(((await diffDetailRes.json()) as { item: { diff: string } }).item.diff).toContain("+b");

    expect((await fetch(`${base}/api/admin/events/detail?type=output&id=nope`, { headers })).status).toBe(404);
    expect((await fetch(`${base}/api/admin/events/detail?type=bad&id=1`, { headers })).status).toBe(400);

    // 3. SSE client disconnect removes global listener
    const clientAc = new AbortController();
    const sseRes = await fetch(`${base}/api/admin/events`, { headers, signal: clientAc.signal });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    const text = new TextDecoder().decode(firstChunk.value);
    expect(text).toContain('"type":"snapshot"');
    expect(events.getGlobalListenerCount()).toBe(1);

    await reader.cancel();
    clientAc.abort();
    await new Promise((r) => setTimeout(r, 40));
    expect(events.getGlobalListenerCount()).toBe(0);

    // 4. Shutdown signal removes global listener
    const sseRes2 = await fetch(`${base}/api/admin/events`, { headers });
    expect(sseRes2.status).toBe(200);
    const reader2 = sseRes2.body!.getReader();
    await reader2.read();
    expect(events.getGlobalListenerCount()).toBe(1);

    shutdownAc.abort();
    await new Promise((r) => setTimeout(r, 40));
    expect(events.getGlobalListenerCount()).toBe(0);
    await reader2.cancel().catch(() => {});
  });
});
