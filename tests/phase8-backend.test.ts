import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { checkOAuthDiscovery } from "../src/tunnel/health-check.ts";
import {
  mapBackendState,
  parseTailscaleOutput,
  TailscaleFunnelController,
  type ManagedFunnelProcess,
} from "../src/tunnel/tailscale.ts";
import { createAdminRoutes } from "../src/http/routes-admin.ts";
import { createAdminV2Routes } from "../src/http/routes-admin-v2.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { closeAllTestStores, openTestStoresInDir } from "./helpers/sqlite-test-env.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-p8-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.stop(true);
  }
  closeAllTestStores();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function startServer() {
  const dir = await makeTempDir();
  const dataDir = path.join(dir, "data");
  const repoDir = path.join(dir, "MyRepo");
  await mkdir(dataDir, { recursive: true });
  await mkdir(path.join(repoDir, ".git"), { recursive: true });
  await Bun.write(path.join(repoDir, "package.json"), "{}");
  await Bun.write(path.join(repoDir, "note.txt"), "hello v1\n");

  const { config, configStore, tokens, oauth, audit, events, snapshots, repos } = await openTestStoresInDir(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
  await repos.upsertRepo({
    id: "myrepo",
    name: "MyRepo",
    path: repoDir,
    enabled: true,
    profile: "power",
    allowWrite: true,
    allowShell: true,
  });

  const instanceId = Bun.randomUUIDv7();
  const getPublicBaseUrl = () => config.publicBaseUrl;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: {
      ...createMcpRoutes({ config, registry: repos, tokens, version: "test", serverName: "gmcp-test", getPublicBaseUrl, audit, events, snapshots }),
      ...createAdminRoutes({ config, configStore, oauth, tokens, repos, audit, version: "test", instanceId, dataDir, getPublicBaseUrl }),
      ...createAdminV2Routes({ config, configStore, repos, tokens, oauth, audit, events, snapshots, version: "test", serverName: "gmcp-test", instanceId, dataDir, getPublicBaseUrl }),
    },
    fetch() {
      return Response.json({ ok: false, error: "Not found" }, { status: 404 });
    },
  });
  servers.push(server);
  const base = server.url.toString().replace(/\/$/, "");
  const adminToken = await tokens.getAdminToken();
  return { base, repoDir, adminToken, events, snapshots, oauth, tokens };
}

describe("Phase 8 backend foundations", () => {
  test("parseTailscaleOutput, mapBackendState, and TailscaleFunnelController handle start/stop/approval/operator/mutex", async () => {
    expect(parseTailscaleOutput("Available on https://pc.tail123.ts.net/").publicUrl).toBe("https://pc.tail123.ts.net");
    expect(parseTailscaleOutput("Available on https://pc.tail123.ts.net:8443/").publicUrl).toBe("https://pc.tail123.ts.net:8443");
    expect(parseTailscaleOutput("Visit https://login.tailscale.com/f/funnel?node=abc").approvalUrl).toBe(
      "https://login.tailscale.com/f/funnel?node=abc",
    );
    expect(parseTailscaleOutput("error: Serve config denied").operatorDenied).toBe(true);

    expect(mapBackendState("Running").ready).toBe(true);
    expect(mapBackendState("NeedsLogin").ready).toBe(false);
    expect(mapBackendState("Stopped").ready).toBe(false);

    const makeFakeProc = (chunks: string[], autoExitCode?: number): ManagedFunnelProcess & { killed: boolean } => {
      let exitResolve!: (code: number) => void;
      const exited = new Promise<number>((r) => {
        exitResolve = r;
      });
      const proc = {
        killed: false,
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
            if (autoExitCode !== undefined) controller.close();
          },
        }),
        stderr: new ReadableStream<Uint8Array>({ start() {} }),
        exited,
        kill() {
          proc.killed = true;
          exitResolve(0);
        },
      };
      if (autoExitCode !== undefined) {
        queueMicrotask(() => exitResolve(autoExitCode));
      }
      return proc;
    };

    const preflightOk = async () => ({
      installed: true,
      binPath: "tailscale",
      backendState: "Running",
      ready: true,
      detail: "Tailscale is running and signed in.",
    });

    // Approval required
    const approvalProc = makeFakeProc(["To enable, visit https://login.tailscale.com/f/funnel?node=xyz\n"]);
    const approvalCtrl = new TailscaleFunnelController({
      preflightFn: preflightOk,
      spawnFn: () => approvalProc,
    });
    const approvalRes = await approvalCtrl.start(8788, 443);
    expect(approvalRes.ok).toBe(false);
    expect(approvalRes.code).toBe("approval_required");
    expect(approvalRes.approvalUrl).toBe("https://login.tailscale.com/f/funnel?node=xyz");
    expect(approvalProc.killed).toBe(true);

    // Operator denied (Windows must NOT suggest --operator=%USERNAME%)
    const opProc = makeFakeProc(["access denied: serve config denied\n"]);
    const opCtrl = new TailscaleFunnelController({
      preflightFn: preflightOk,
      spawnFn: () => opProc,
    });
    const opRes = await opCtrl.start(8788, 443);
    expect(opRes.ok).toBe(false);
    expect(opRes.code).toBe("operator_required");
    if (process.platform === "win32") {
      expect(opRes.operatorCommand).toBeUndefined();
      expect(opRes.error).toContain("Administrator");
    } else {
      expect(opRes.operatorCommand).toContain("tailscale set --operator=");
    }
    expect(opProc.killed).toBe(true);

    // Fast-exit stream drain captures approvalUrl, https_certs_disabled, and port_in_use
    const fastApproval = new TailscaleFunnelController({
      preflightFn: preflightOk,
      spawnFn: () => makeFakeProc(["Visit https://login.tailscale.com/f/funnel?node=fast"], 1),
    });
    const fastApprovalRes = await fastApproval.start(8788, 443);
    expect(fastApprovalRes.ok).toBe(false);
    expect(fastApprovalRes.code).toBe("approval_required");
    expect(fastApprovalRes.approvalUrl).toBe("https://login.tailscale.com/f/funnel?node=fast");

    const certsCtrl = new TailscaleFunnelController({
      preflightFn: preflightOk,
      spawnFn: () => makeFakeProc(["HTTPS is not enabled for this tailnet\n"], 1),
    });
    const certsRes = await certsCtrl.start(8788, 443);
    expect(certsRes.ok).toBe(false);
    expect(certsRes.code).toBe("https_certs_disabled");
    expect(certsRes.dnsAdminUrl).toBe("https://login.tailscale.com/admin/dns");

    const portCtrl = new TailscaleFunnelController({
      preflightFn: preflightOk,
      spawnFn: () => makeFakeProc(["error: port 443 already in use\n"], 1),
    });
    const portRes = await portCtrl.start(8788, 443);
    expect(portRes.ok).toBe(false);
    expect(portRes.code).toBe("port_in_use");
    expect(portRes.error).toContain("8443");

    // Successful start + stop + mutex serialization
    let spawned = 0;
    const procs: Array<ReturnType<typeof makeFakeProc>> = [];
    const ctrl = new TailscaleFunnelController({
      preflightFn: preflightOk,
      spawnFn: () => {
        spawned += 1;
        const p = makeFakeProc([`Available on https://myhost.ts.net:8443/\n`]);
        procs.push(p);
        return p;
      },
    });
    const [r1, r2] = await Promise.all([ctrl.start(8788, 8443), ctrl.start(8788, 8443)]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(spawned).toBe(2);
    expect(procs[0]!.killed).toBe(true);
    expect(ctrl.isRunning()).toBe(true);
    expect(ctrl.getPublicUrl()).toBe("https://myhost.ts.net:8443");

    const stopRes = await ctrl.stop();
    expect(stopRes.ok).toBe(true);
    expect(stopRes.stopped).toBe(true);
    expect(ctrl.isRunning()).toBe(false);
    expect(procs[1]!.killed).toBe(true);
  });

  test("POST /api/admin/config enforces HTTPS for non-loopback publicBaseUrl", async () => {
    const { base, adminToken } = await startServer();
    const headers = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    // Reject non-loopback http://
    const bad = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ publicBaseUrl: "http://example.com" }),
    });
    expect(bad.status).toBe(400);
    const badBody = (await bad.json()) as { error: string };
    expect(badBody.error).toContain("https://");

    // Accept https://
    const okHttps = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ publicBaseUrl: "https://tunnel.example.com" }),
    });
    expect(okHttps.status).toBe(200);

    // Accept empty string (local-only mode)
    const okEmpty = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ publicBaseUrl: "" }),
    });
    expect(okEmpty.status).toBe(200);

    // Accept loopback http://
    const okLoopback = await fetch(`${base}/api/admin/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ publicBaseUrl: "http://127.0.0.1:8788" }),
    });
    expect(okLoopback.status).toBe(200);
  });

  test("fs/browse lists drives and detects .git + package.json with auto-fill hints", async () => {
    const { base, repoDir, adminToken } = await startServer();
    const headers = { authorization: `Bearer ${adminToken}` };

    const drivesRes = await fetch(`${base}/api/admin/fs/browse`, { headers });
    expect(drivesRes.status).toBe(200);
    const drives = (await drivesRes.json()) as { entries: Array<{ type: string }> };
    expect(drives.entries.length).toBeGreaterThan(0);

    const browseRes = await fetch(`${base}/api/admin/fs/browse?path=${encodeURIComponent(repoDir)}`, { headers });
    expect(browseRes.status).toBe(200);
    const browsed = (await browseRes.json()) as {
      suggestedName: string;
      suggestedId: string;
      hints: { isGit: boolean; hasPackageJson: boolean };
    };
    expect(browsed.suggestedName).toBe("MyRepo");
    expect(browsed.suggestedId).toBe("myrepo");
    expect(browsed.hints.isGit).toBe(true);
    expect(browsed.hints.hasPackageJson).toBe(true);
  });

  test("repo files explorer, preview, and path jail", async () => {
    const { base, adminToken } = await startServer();
    const headers = { authorization: `Bearer ${adminToken}` };

    const files = (await (await fetch(`${base}/api/admin/repos/myrepo/files?path=.`, { headers })).json()) as {
      entries: Array<{ name: string }>;
    };
    expect(files.entries.some((e) => e.name === "note.txt")).toBe(true);

    const preview = (await (await fetch(`${base}/api/admin/repos/myrepo/file?path=note.txt`, { headers })).json()) as {
      content: string;
    };
    expect(preview.content).toBe("hello v1\n");

    const esc = await fetch(`${base}/api/admin/repos/myrepo/file?path=${encodeURIComponent("../outside.txt")}`, { headers });
    expect(esc.status).toBe(403);
  });

  test("edit creates snapshot + diff event, 1-click revert restores file, and activity filters work", async () => {
    const { base, repoDir, adminToken, events, tokens } = await startServer();
    const ah = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };
    const tok = (await tokens.issueToken({ clientId: "manual-api-token", repoId: "myrepo", readOnly: false, resource: null })).accessToken;

    const editRes = await fetch(`${base}/mcp/myrepo`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${tok}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "fs_edit_file", arguments: { path: "note.txt", target: "v1", replacement: "v2" } },
      }),
    });
    expect(editRes.status).toBe(200);
    expect(await Bun.file(path.join(repoDir, "note.txt")).text()).toBe("hello v2\n");

    const snap = events.getRepoSnapshot("myrepo");
    expect(snap.tools.length).toBeGreaterThan(0);
    expect(snap.tools[0]?.summary).toContain("note.txt");
    expect(snap.diffs.length).toBe(1);
    const snapshotId = snap.diffs[0]!.snapshotId!;
    expect(snapshotId).toBeTruthy();

    // Unguarded revert returns 400 (missing conflict guard) and stale hash returns 409 SHA_CONFLICT under WP5.
    const unguarded = await fetch(`${base}/api/admin/repos/myrepo/snapshots/${snapshotId}/revert`, { method: "POST", headers: ah });
    expect(unguarded.status).toBe(400);
    const stale = await fetch(`${base}/api/admin/repos/myrepo/snapshots/${snapshotId}/revert`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({ expectedCurrentSha256: "0".repeat(64) }),
    });
    expect(stale.status).toBe(409);

    const cur = (await (await fetch(`${base}/api/admin/repos/myrepo/file?path=note.txt`, { headers: ah })).json()) as { sha256: string };
    const rev = await fetch(`${base}/api/admin/repos/myrepo/snapshots/${snapshotId}/revert`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({ expectedCurrentSha256: cur.sha256 }),
    });
    expect(rev.status).toBe(200);
    expect(await Bun.file(path.join(repoDir, "note.txt")).text()).toBe("hello v1\n");

    const act = (await (await fetch(`${base}/api/admin/activity?repoId=myrepo&tool=fs_edit_file`, { headers: ah })).json()) as {
      items: Array<{ tool: string; summary: string }>;
    };
    expect(act.items.length).toBe(1);
    expect(act.items[0]?.summary).toContain("note.txt");
  });

  test("pause-writes clamps tools without revoking token; doctor, export, test, and pairing code work", async () => {
    const { base, adminToken, tokens, oauth } = await startServer();
    const ah = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };
    const tok = (await tokens.issueToken({ clientId: "manual-api-token", repoId: "myrepo", readOnly: false, resource: null })).accessToken;

    const pause = await fetch(`${base}/api/admin/repos/myrepo/pause-writes`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({ paused: true }),
    });
    expect(pause.status).toBe(200);

    const testRes = (await (await fetch(`${base}/api/admin/repos/myrepo/test`, { method: "POST", headers: ah })).json()) as {
      ok: boolean;
      readOnly: boolean;
      tools: string[];
    };
    expect(testRes.ok).toBe(true);
    expect(testRes.readOnly).toBe(true);
    expect(testRes.tools).not.toContain("fs_write_batch");
    expect(testRes.tools).not.toContain("run_cmd");

    // Token still valid (not revoked).
    const listRes = await fetch(`${base}/mcp/myrepo`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${tok}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(listRes.status).toBe(200);

    const doc = (await (await fetch(`${base}/api/admin/doctor`, { headers: ah })).json()) as {
      ok: boolean;
      checks: Array<{ name: string }>;
    };
    expect(doc.ok).toBe(true);
    expect(doc.checks.length).toBeGreaterThanOrEqual(5);

    const exp = await fetch(`${base}/api/admin/export`, { headers: ah });
    expect(exp.status).toBe(200);
    const expText = await exp.text();
    expect(expText).not.toContain(adminToken);

    const pair = (await (await fetch(`${base}/api/admin/pin/pairing-code`, { method: "POST", headers: ah })).json()) as {
      code: string;
    };
    expect(oauth.consumePairingCode(pair.code)).toBe(true);
    expect(oauth.consumePairingCode(pair.code)).toBe(false); // single-use
  });

  test("SSE /events streams initial snapshot + live tool event; cmd/kill rejects untracked PID", async () => {
    const { base, adminToken, events } = await startServer();
    const ah = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    const ac = new AbortController();
    const res = await fetch(`${base}/api/admin/repos/myrepo/events`, {
      headers: { authorization: `Bearer ${adminToken}` },
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const first = decoder.decode((await reader.read()).value);
    expect(first).toContain('"type":"snapshot"');

    events.recordTool({ requestId: "req-sse", repoId: "myrepo", tool: "fs_manage", summary: "list .", ok: true, durationMs: 3 });
    const second = decoder.decode((await reader.read()).value);
    expect(second).toContain('"type":"tool"');
    expect(second).toContain("req-sse");

    ac.abort();
    await reader.cancel().catch(() => {});

    const killRes = await fetch(`${base}/api/admin/repos/myrepo/cmd/kill`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({ pid: 999999 }),
    });
    expect(killRes.status).toBe(200);
    const killJson = (await killRes.json()) as { ok: boolean; killed: boolean };
    expect(killJson.ok).toBe(true);
    expect(killJson.killed).toBe(false);
  });

  test("checkOAuthDiscovery validates required fields and handles non-200", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        "/.well-known/oauth-authorization-server": () =>
          Response.json({
            issuer: "https://example.ts.net",
            authorization_endpoint: "https://example.ts.net/oauth/authorize",
            token_endpoint: "https://example.ts.net/token",
          }),
      },
      fetch() {
        return new Response("no", { status: 404 });
      },
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");
    const ok = await checkOAuthDiscovery(base, 4_000);
    expect(ok.ok).toBe(true);
    expect(ok.statusCode).toBe(200);

    const bad = await checkOAuthDiscovery(`${base}/missing`, 4_000);
    expect(bad.ok).toBe(false);
    expect(bad.statusCode).toBe(404);
  });

  test("SnapshotStore skips files larger than 1 MB cap", async () => {
    const { snapshots } = await startServer();
    const huge = "x".repeat(1_100_000);
    const saved = await snapshots.save({ repoId: "myrepo", relPath: "big.bin", existed: true, originalContent: huge });
    expect(saved).toBeNull();
  });
});
