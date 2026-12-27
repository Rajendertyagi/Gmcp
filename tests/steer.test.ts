import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { AuditLog } from "../src/security/audit.ts";
import { RepoEventBus } from "../src/mcp/events.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";
import { SteerStore } from "../src/store/steer.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { createAdminV2Routes } from "../src/http/routes-admin-v2.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-steer-"));
  tempDirs.push(dir);
  return dir;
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

describe("Mid-run steer notes (#1)", () => {
  test("SteerStore queues, drains chronologically once, removes, and clears by scope", async () => {
    const dir = await makeTempDir();
    const store = new SteerStore(dir);
    await store.load();

    const empty = await store.add("repo1", "   ");
    expect(empty.ok).toBe(false);

    const a = await store.add("repo1", "First note");
    const b = await store.add("repo1", "Second note");
    expect(a.ok && b.ok).toBe(true);

    const listed = await store.list("repo1");
    expect(listed.queuedCount).toBe(2);
    expect(listed.deliveredCount).toBe(0);

    const drained = await store.drainUnread("repo1", "repo_info");
    expect(drained.map((n) => n.text)).toEqual(["First note", "Second note"]);
    expect(drained[0]?.status).toBe("delivered");
    expect(drained[0]?.deliveredVia).toBe("repo_info");

    // Second drain must return empty (delivered only once)
    expect(await store.drainUnread("repo1", "repo_info")).toEqual([]);

    const c = await store.add("repo1", "Queued third");
    expect(c.ok).toBe(true);

    const clearedDelivered = await store.clear("repo1", "delivered");
    expect(clearedDelivered.removedCount).toBe(2);

    const afterClear = await store.list("repo1");
    expect(afterClear.queuedCount).toBe(1);
    expect(afterClear.deliveredCount).toBe(0);

    const rem = await store.remove("repo1", c.note!.id);
    expect(rem.ok).toBe(true);
    expect((await store.list("repo1")).notes).toHaveLength(0);
  });

  test("admin GET/POST /steer, check_notes tool, and automatic tool-response piggybacking", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    await mkdir(dataDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    await writeFile(path.join(repoDir, "README.md"), "# Hello\n");

    const { config, store: configStore } = await loadConfig(dataDir, {
      GMCP_BIND_HOST: "127.0.0.1",
      GMCP_LOCAL_AUTH_MODE: "loopback_open",
    });
    const tokens = new TokenStore(dataDir);
    await tokens.load();
    const audit = new AuditLog(dataDir, () => 1_000_000);
    const events = new RepoEventBus();
    const snapshots = new SnapshotStore(dataDir);
    const steer = new SteerStore(dataDir);
    await steer.load();
    const repos = new RepoRegistryStore(dataDir, tokens);
    await repos.load();
    await repos.upsertRepo({
      id: "demo",
      name: "Demo",
      path: repoDir,
      enabled: true,
      profile: "readonly",
      allowWrite: false,
      allowShell: false,
    });

    const seenEvents: string[] = [];
    events.subscribe("demo", (evt) => seenEvents.push(evt.type));

    const adminRoutes = createAdminV2Routes({
      config,
      configStore,
      repos,
      tokens,
      audit,
      events,
      snapshots,
      steer,
      version: "0.1.0",
      serverName: "gmcp",
      instanceId: "test-inst",
      dataDir,
      getPublicBaseUrl: () => "",
    });
    const mcpRoutes = createMcpRoutes({
      config,
      registry: repos,
      tokens,
      version: "0.1.0",
      serverName: "gmcp",
      getPublicBaseUrl: () => "",
      audit,
      events,
      snapshots,
      steer,
    });

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...adminRoutes,
        ...mcpRoutes,
      },
    });
    servers.push(server);

    const base = `http://127.0.0.1:${server.port}`;
    const adminToken = await tokens.getAdminToken();
    const adminHeaders = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };

    const callMcpTool = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await fetch(`${base}/mcp/demo`, {
        method: "POST",
        headers: {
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
      expect(res.status).toBe(200);
      return (await res.json()) as {
        result?: { content?: Array<{ type: string; text: string }> };
      };
    };

    // 1. Queue a note via admin POST /steer
    const addRes = await fetch(`${base}/api/admin/repos/demo/steer`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ action: "add", text: "Focus on README only" }),
    });
    expect(addRes.status).toBe(200);
    expect(seenEvents).toContain("steer");

    // 2. Call repo_info — note must be piggybacked automatically!
    const r1 = await callMcpTool("repo_info");
    const texts1 = (r1.result?.content ?? []).map((c) => c.text).join("\n");
    expect(texts1).toContain("[MID-RUN USER NOTE");
    expect(texts1).toContain("Focus on README only");

    // 3. Call repo_info again — note must NOT repeat
    const r2 = await callMcpTool("repo_info");
    const texts2 = (r2.result?.content ?? []).map((c) => c.text).join("\n");
    expect(texts2).not.toContain("Focus on README only");

    // 4. Queue another note and drain explicitly via check_notes
    const add2 = await fetch(`${base}/api/admin/repos/demo/steer`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ action: "add", text: "Check tests next" }),
    });
    expect(add2.status).toBe(200);

    const cn = await callMcpTool("check_notes");
    const cnText = (cn.result?.content ?? []).map((c) => c.text).join("\n");
    expect(cnText).toContain("Check tests next");
    expect(cnText).toContain('"drainedCount": 1');
    // check_notes must NOT double-append the piggyback footer
    expect(cnText).not.toContain("[MID-RUN USER NOTE");

    // 5. GET /steer reflects both notes as delivered
    const listRes = await fetch(`${base}/api/admin/repos/demo/steer`, { headers: adminHeaders });
    const listData = (await listRes.json()) as {
      ok: boolean;
      queuedCount: number;
      deliveredCount: number;
      notes: Array<{ text: string; status: string; deliveredVia?: string }>;
    };
    expect(listData.ok).toBe(true);
    expect(listData.queuedCount).toBe(0);
    expect(listData.deliveredCount).toBe(2);
    expect(listData.notes.some((n) => n.deliveredVia === "repo_info")).toBe(true);
    expect(listData.notes.some((n) => n.deliveredVia === "check_notes")).toBe(true);
  });
});
