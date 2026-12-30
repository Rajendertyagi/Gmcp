import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { maybeCompressResponse, withMcpDiagnostics } from "../src/http/routes-mcp.ts";
import { buildShellArgv } from "../src/mcp/tools/proc.ts";
import { closeAllTestStores, openTestStoresInDir } from "./helpers/sqlite-test-env.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-perf-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  closeAllTestStores();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Pass 1: Performance, gzip & diagnostics", () => {
  test("AuditLog persists entries in SQLite and flushes cleanly without writing audit.jsonl", async () => {
    const dir = await makeTempDir();
    const { audit } = await openTestStoresInDir(dir);
    await audit.append({ ts: new Date().toISOString(), requestId: "1", event: "tool_call", tool: "a", ok: true });
    await audit.append({ ts: new Date().toISOString(), requestId: "2", event: "tool_call", tool: "b", ok: true, summary: "x".repeat(250) });
    await audit.append({ ts: new Date().toISOString(), requestId: "3", event: "tool_call", tool: "c", ok: true });
    await audit.flush();

    const tailText = await audit.tail(65_536);
    const rows = tailText.trim().split("\n").filter(Boolean);
    expect(rows.length).toBe(3);
    expect(await Bun.file(path.join(dir, "audit.jsonl")).exists()).toBe(false);
  });

  test("maybeCompressResponse gzips large JSON, skips small JSON, and skips SSE", async () => {
    const reqGzip = new Request("http://127.0.0.1/mcp", { headers: { "accept-encoding": "gzip" } });
    const reqNoGzip = new Request("http://127.0.0.1/mcp");

    const bigJson = JSON.stringify({ payload: "A".repeat(8192) });
    const bigRes = new Response(bigJson, { headers: { "content-type": "application/json" } });
    const compressed = await maybeCompressResponse(reqGzip, bigRes);
    expect(compressed.headers.get("content-encoding")).toBe("gzip");
    expect(compressed.headers.get("vary")).toContain("Accept-Encoding");
    const unzipped = new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await compressed.arrayBuffer())));
    expect(unzipped).toBe(bigJson);

    // No accept-encoding -> uncompressed
    const bigRes2 = new Response(bigJson, { headers: { "content-type": "application/json" } });
    const plain = await maybeCompressResponse(reqNoGzip, bigRes2);
    expect(plain.headers.get("content-encoding")).toBeNull();

    // Small JSON < 4 KiB -> uncompressed
    const smallRes = new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
    const smallOut = await maybeCompressResponse(reqGzip, smallRes);
    expect(smallOut.headers.get("content-encoding")).toBeNull();

    // SSE -> never compressed
    const sseRes = new Response("data: " + "X".repeat(8192) + "\n\n", { headers: { "content-type": "text/event-stream" } });
    const sseOut = await maybeCompressResponse(reqGzip, sseRes);
    expect(sseOut.headers.get("content-encoding")).toBeNull();
  });

  test("withMcpDiagnostics handles slow threshold and AbortController disconnect cleanly", async () => {
    const ac = new AbortController();
    const req = new Request("http://127.0.0.1/mcp", { method: "POST", signal: ac.signal });
    const res = await withMcpDiagnostics(
      req,
      { requestId: "req-1", repoId: "demo", method: "tools/call", tool: "slow", slowThresholdMs: 20 },
      async () => {
        await Bun.sleep(40);
        ac.abort();
        return Response.json({ ok: true });
      },
    );
    expect(res.status).toBe(200);
  });

  test("withMcpDiagnostics logs protocolVersion, method, and subscriptionsListen on successful requests", async () => {
    const logged: string[] = [];
    const origInfo = console.info;
    console.info = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    try {
      const req = new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: { "MCP-Protocol-Version": "2025-11-25" },
      });
      const res = await withMcpDiagnostics(
        req,
        { requestId: "req-2", repoId: "demo", method: "tools/list", protocolVersion: "2025-11-25", subscriptionsListen: false },
        async () => Response.json({ ok: true }),
      );
      expect(res.status).toBe(200);
      expect(logged.some((l) => l.includes("method=tools/list") && l.includes("protocolVersion=2025-11-25") && l.includes("subscriptionsListen=false") && l.includes("status=200"))).toBe(true);
    } finally {
      console.info = origInfo;
    }
  });

  test("buildShellArgv includes -NoLogo for pwsh and powershell", () => {
    const pwsh = buildShellArgv({ kind: "pwsh", bin: "pwsh.exe" }, "echo hi");
    expect(pwsh).toContain("-NoLogo");
    const ps = buildShellArgv({ kind: "powershell", bin: "powershell.exe" }, "echo hi");
    expect(ps).toContain("-NoLogo");
  });
});
