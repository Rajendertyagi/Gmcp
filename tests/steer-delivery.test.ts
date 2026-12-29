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
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { appendSteerNotesToResult } from "../src/mcp/server-factory.ts";
import { createSteerLoadGuard, summarizeSteerNotes } from "../web/src/lib/steer-state.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-steer-delivery-"));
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

async function setupMcpHarness() {
  const dir = await makeTempDir();
  const dataDir = path.join(dir, "data");
  const repoADir = path.join(dir, "repo-a");
  const repoBDir = path.join(dir, "repo-b");
  await mkdir(dataDir, { recursive: true });
  await mkdir(repoADir, { recursive: true });
  await mkdir(repoBDir, { recursive: true });
  await writeFile(path.join(repoADir, "README.md"), "# Repo A\n");
  await writeFile(path.join(repoBDir, "README.md"), "# Repo B\n");

  const { config } = await loadConfig(dataDir, {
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
    id: "repo-a",
    name: "Repo A",
    path: repoADir,
    enabled: true,
    profile: "readonly",
    allowWrite: false,
    allowShell: false,
  });
  await repos.upsertRepo({
    id: "repo-b",
    name: "Repo B",
    path: repoBDir,
    enabled: true,
    profile: "readonly",
    allowWrite: false,
    allowShell: false,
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
    routes: mcpRoutes,
  });
  servers.push(server);

  const base = `http://127.0.0.1:${server.port}`;

  const rpc = async (endpoint: string, method: string, params: Record<string, unknown> = {}) => {
    const res = await fetch(`${base}${endpoint}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      result?: {
        isError?: boolean;
        content?: Array<{ type: string; text?: string }>;
        structuredContent?: Record<string, unknown>;
        tools?: Array<{
          name: string;
          inputSchema?: { properties?: Record<string, unknown> };
          annotations?: Record<string, unknown>;
        }>;
      };
      error?: unknown;
    };
  };

  return { base, steer, events, rpc };
}

describe("WP2 Steering Delivery, check_notes Contract, Isolation & WebUI Guard", () => {
  test("check_notes exposes ackIds only (no ackAll), accurate annotations, and works on /ro", async () => {
    const { rpc } = await setupMcpHarness();

    for (const endpoint of ["/mcp/repo-a", "/mcp/repo-a/ro", "/mcp"]) {
      const list = await rpc(endpoint, "tools/list");
      const checkNotes = list.result?.tools?.find((t) => t.name === "check_notes");
      expect(checkNotes).toBeDefined();
      const props = checkNotes?.inputSchema?.properties ?? {};
      expect(props).toHaveProperty("ackIds");
      expect(props).not.toHaveProperty("ackAll");
      expect(checkNotes?.annotations).toEqual({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      });
    }
  });

  test("successful tool responses include notes, dropped responses keep notes retrievable, and explicit ackIds acknowledges cleanly", async () => {
    const { steer, events, rpc } = await setupMcpHarness();
    const steerEvents: string[] = [];
    events.subscribe("repo-a", (evt) => {
      if (evt.type === "steer") steerEvents.push(evt.type);
    });

    // No notes queued: normal tool call must NOT emit steer SSE
    const r0 = await rpc("/mcp/repo-a", "tools/call", { name: "repo_info", arguments: {} });
    expect(r0.result?.isError).not.toBe(true);
    expect(steerEvents).toHaveLength(0);

    // Queue a note on repo-a
    const added = await steer.add("repo-a", "Use strict TypeScript checks");
    expect(added.ok).toBe(true);
    const noteId = added.note!.id;

    // First successful tool call appends note and marks shown (not acked)
    const r1 = await rpc("/mcp/repo-a", "tools/call", { name: "repo_info", arguments: {} });
    expect(r1.result?.isError).not.toBe(true);
    const text1 = (r1.result?.content ?? []).map((c) => c.text ?? "").join("\n");
    expect(text1).toContain("[MID-RUN USER NOTE");
    expect(text1).toContain(noteId);
    expect(text1).toContain("Use strict TypeScript checks");
    expect(text1).toContain("ackIds");
    expect(steerEvents).toHaveLength(1);

    // Simulated dropped response: second tool call STILL includes the unacknowledged note
    const r2 = await rpc("/mcp/repo-a", "tools/call", { name: "repo_info", arguments: {} });
    const text2 = (r2.result?.content ?? []).map((c) => c.text ?? "").join("\n");
    expect(text2).toContain(noteId);
    expect(text2).toContain("Use strict TypeScript checks");

    // Explicit acknowledgement via check_notes
    const ackRes = await rpc("/mcp/repo-a", "tools/call", {
      name: "check_notes",
      arguments: { ackIds: [noteId] },
    });
    expect(ackRes.result?.isError).not.toBe(true);
    const ackText = (ackRes.result?.content ?? []).map((c) => c.text ?? "").join("\n");
    // check_notes must not double-append piggyback footer
    expect(ackText).not.toContain("[MID-RUN USER NOTE");
    const parsedAck = JSON.parse(ackText) as {
      ackedIds: string[];
      alreadyAckedIds?: string[];
      remainingCount: number;
    };
    expect(parsedAck.ackedIds).toEqual([noteId]);
    expect(parsedAck.remainingCount).toBe(0);

    // Subsequent tool call no longer appends the acknowledged note
    const r3 = await rpc("/mcp/repo-a", "tools/call", { name: "repo_info", arguments: {} });
    const text3 = (r3.result?.content ?? []).map((c) => c.text ?? "").join("\n");
    expect(text3).not.toContain("Use strict TypeScript checks");
  });

  test("failed tool calls never consume notes, synthetic discovery never appends notes, and notes never leak across repos", async () => {
    const { steer, rpc } = await setupMcpHarness();

    const noteA = await steer.add("repo-a", "Only for Repo A");
    expect(noteA.ok).toBe(true);
    const idA = noteA.note!.id;

    // 1. Failed tool call (isError: true via path traversal) must NOT append or mark note shown
    const hardErrorCall = await rpc("/mcp/repo-a", "tools/call", {
      name: "repo_info",
      arguments: { path: "../outside" },
    });
    expect(hardErrorCall.result?.isError).toBe(true);
    const hardErrText = (hardErrorCall.result?.content ?? []).map((c) => c.text ?? "").join("\n");
    expect(hardErrText).not.toContain("Only for Repo A");
    const afterFailList = await steer.list("repo-a");
    expect(afterFailList.pendingCount).toBe(1);
    expect(afterFailList.shownCount).toBe(0);

    // 2. Universal synthetic discovery (list_repos) must NOT append or touch repo-a notes
    const disc = await rpc("/mcp", "tools/call", { name: "list_repos", arguments: {} });
    expect(disc.result?.isError).not.toBe(true);
    const discText = (disc.result?.content ?? []).map((c) => c.text ?? "").join("\n");
    expect(discText).not.toContain("Only for Repo A");

    // 3. Tool call on repo-b must NOT receive repo-a's note
    const repoBCall = await rpc("/mcp/repo-b", "tools/call", { name: "repo_info", arguments: {} });
    const repoBText = (repoBCall.result?.content ?? []).map((c) => c.text ?? "").join("\n");
    expect(repoBText).not.toContain("Only for Repo A");

    // 4. First show noteA on repo-a, then try acknowledging idA from repo-b -> must be ignored
    const repoAShow = await rpc("/mcp/repo-a", "tools/call", { name: "repo_info", arguments: {} });
    expect((repoAShow.result?.content ?? []).map((c) => c.text ?? "").join("\n")).toContain(idA);

    const crossAck = await rpc("/mcp/repo-b", "tools/call", {
      name: "check_notes",
      arguments: { ackIds: [idA] },
    });
    const crossParsed = JSON.parse(
      (crossAck.result?.content ?? []).map((c) => c.text ?? "").join("\n"),
    ) as { ackedIds: string[]; ignoredIds: string[] };
    expect(crossParsed.ackedIds).toEqual([]);
    expect(crossParsed.ignoredIds).toEqual([idA]);

    // repo-a's note must still be unacknowledged
    const listA = await steer.list("repo-a");
    expect(listA.unackedCount).toBe(1);
    expect(listA.ackedCount).toBe(0);
  });

  test("steering persistence and SSE notification failures never turn successful tool calls into errors", async () => {
    const { steer, events, rpc } = await setupMcpHarness();

    await steer.add("repo-a", "Important note");

    // 1. Simulate steer persistence failure in markShown
    const origMarkShown = steer.markShown.bind(steer);
    steer.markShown = async () => {
      throw new Error("Simulated disk full");
    };

    const resAfterPersistFail = await rpc("/mcp/repo-a", "tools/call", {
      name: "repo_info",
      arguments: {},
    });
    expect(resAfterPersistFail.result?.isError).not.toBe(true);
    expect((resAfterPersistFail.result?.content ?? []).length).toBeGreaterThan(0);

    // Restore markShown, simulate SSE failure
    steer.markShown = origMarkShown;
    const origNotify = events.notifySteerChanged.bind(events);
    events.notifySteerChanged = () => {
      throw new Error("Simulated SSE bus error");
    };

    const resAfterSseFail = await rpc("/mcp/repo-a", "tools/call", {
      name: "repo_info",
      arguments: {},
    });
    expect(resAfterSseFail.result?.isError).not.toBe(true);
    expect((resAfterSseFail.result?.content ?? []).map((c) => c.text ?? "").join("\n")).toContain(
      "Important note",
    );

    const checkAfterSseFail = await rpc("/mcp/repo-a", "tools/call", {
      name: "check_notes",
      arguments: {},
    });
    expect(checkAfterSseFail.result?.isError).not.toBe(true);

    events.notifySteerChanged = origNotify;
  });

  test("WebUI steer load guard rejects delayed responses from a previously selected repo and counts pending+shown as unacked", () => {
    const guard = createSteerLoadGuard("repo-a");

    // Start fetch for repo-a
    const tokenA = guard.beginLoad("repo-a");
    expect(guard.isCurrent(tokenA)).toBe(true);

    // User switches to repo-b before repo-a's response arrives
    guard.setActiveRepo("repo-b");
    expect(guard.isActiveRepo("repo-a")).toBe(false);
    expect(guard.isActiveRepo("repo-b")).toBe(true);

    // Start and complete fetch for repo-b
    const tokenB = guard.beginLoad("repo-b");
    expect(guard.isCurrent(tokenB)).toBe(true);

    // Delayed response from repo-a arrives — must be rejected
    expect(guard.isCurrent(tokenA)).toBe(false);

    // Out-of-order fetch within the same repo is also rejected
    const tokenB2 = guard.beginLoad("repo-b");
    expect(guard.isCurrent(tokenB)).toBe(false);
    expect(guard.isCurrent(tokenB2)).toBe(true);

    // Explicit invalidate() (effect cleanup / unmount) rejects in-flight token
    guard.invalidate();
    expect(guard.isCurrent(tokenB2)).toBe(false);

    // Summary counts both pending and shown as unacknowledged
    const summary = summarizeSteerNotes([
      { id: "1", repoId: "repo-b", text: "a", status: "pending", createdAt: "2026-01-01T00:00:00Z", shownCount: 0 },
      { id: "2", repoId: "repo-b", text: "b", status: "shown", createdAt: "2026-01-01T00:00:00Z", shownCount: 2 },
      { id: "3", repoId: "repo-b", text: "c", status: "acked", createdAt: "2026-01-01T00:00:00Z", shownCount: 1, ackedAt: "2026-01-01T00:01:00Z" },
    ]);
    expect(summary).toEqual({
      pendingCount: 1,
      shownCount: 1,
      ackedCount: 1,
      unackedCount: 2,
    });
  });

  test("preserves original content and structuredContent (including structuredContent-only results) when appending steering notes", async () => {
    const dir = await makeTempDir();
    const steer = new SteerStore(dir);
    await steer.load();
    const added = await steer.add("repo-a", "Keep structured output intact");
    expect(added.ok).toBe(true);
    const noteId = added.note!.id;

    // 1. Both content and structuredContent present
    const withBoth = await appendSteerNotesToResult(
      {
        content: [{ type: "text", text: "Primary output" }],
        structuredContent: { ok: true, count: 42 },
      },
      { shouldPiggyback: true, steer, repoId: "repo-a", toolName: "custom_tool" },
    );
    expect(withBoth.structuredContent).toEqual({ ok: true, count: 42 });
    expect(withBoth.content).toHaveLength(2);
    expect(withBoth.content[0]).toEqual({ type: "text", text: "Primary output" });
    expect((withBoth.content[1] as { text?: string }).text).toContain(noteId);

    // 2. SDK 2.6.0 structuredContent-only result (content omitted)
    const structuredOnly = await appendSteerNotesToResult(
      {
        structuredContent: { status: "ready", items: ["x"] },
      } as unknown as Parameters<typeof appendSteerNotesToResult>[0],
      { shouldPiggyback: true, steer, repoId: "repo-a", toolName: "structured_tool" },
    );
    expect(structuredOnly.structuredContent).toEqual({ status: "ready", items: ["x"] });
    expect(structuredOnly.content).toHaveLength(2);
    expect(structuredOnly.content[0]).toEqual({
      type: "text",
      text: JSON.stringify({ status: "ready", items: ["x"] }),
    });
    expect((structuredOnly.content[1] as { text?: string }).text).toContain(noteId);
  });
});
