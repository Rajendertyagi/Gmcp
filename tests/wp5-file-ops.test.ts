import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  decodeTextBytes,
  encodeTextBytes,
  FileOpError,
  readRepoTextFile,
  revertRepoSnapshot,
  sha256HexBytes,
  writeRepoRawBytes,
  writeRepoTextFile,
} from "../src/store/file-ops.ts";
import { withFileLock, withPathLocks, withSubtreeLock } from "../src/store/file-lock.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { createAdminV2Routes } from "../src/http/routes-admin-v2.ts";
import { closeAllTestStores, openTestStoresInDir } from "./helpers/sqlite-test-env.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

function makeTempDir(prefix = "gmcp-wp5-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    try {
      await s.stop(true);
    } catch {
      // ignore
    }
  }
  closeAllTestStores();
  for (const d of tempDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

async function mcpCall(
  base: string,
  route: string,
  name: string,
  args: Record<string, unknown>,
  token?: string,
): Promise<{ status: number; isError: boolean; text: string; json: unknown }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${route}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await res.text();
  const dataLine = body
    .split(/\r?\n/)
    .find((l) => l.startsWith("data:"))
    ?.slice(5)
    .trim();
  const parsed = JSON.parse(dataLine ?? body) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
    error?: { message?: string };
  };
  const text = parsed.result?.content?.[0]?.text ?? parsed.error?.message ?? "";
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-json
  }
  return {
    status: res.status,
    isError: Boolean(parsed.result?.isError || parsed.error),
    text,
    json,
  };
}

describe("WP5: Shared File Operations, Raw-Byte Snapshots & Concurrency", () => {
  test("G1: raw-byte SQLite BLOB snapshots preserve binary, UTF-16 LE BOM, and reject tampered BLOBs", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    const { db, snapshots } = await openTestStoresInDir(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });

    // 1. Binary PNG bytes with NULs
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0xff, 0xfe]);
    const binPath = path.join(repoDir, "img.png");
    writeFileSync(binPath, pngBytes);

    const binSnap = await snapshots.save({
      repoId: "demo",
      relPath: "img.png",
      existed: true,
      originalBytes: pngBytes,
    });
    expect(binSnap).not.toBeNull();
    expect(binSnap!.originalSha256).toBe(sha256HexBytes(pngBytes));

    // Verify native SQLite BLOB storage
    const colType = db.raw
      .query("SELECT typeof(content) AS t FROM snapshots WHERE id = ?")
      .get(binSnap!.id) as { t: string };
    expect(colType.t).toBe("blob");

    // Overwrite file and revert byte-exact via shared revertRepoSnapshot
    const overwritten = new Uint8Array([0x01, 0x02, 0x03]);
    writeFileSync(binPath, overwritten);
    const rev = await revertRepoSnapshot({
      policy: { repoId: "demo", root: repoDir, allowWrite: true, pausedWrites: false, readOnly: false },
      snapshotId: binSnap!.id,
      expectedCurrentSha256: sha256HexBytes(overwritten),
      snapshots,
    });
    expect(rev.ok).toBe(true);
    expect(rev.preRevertSnapshotId).toBeTruthy();
    expect(new Uint8Array(await Bun.file(binPath).arrayBuffer())).toEqual(pngBytes);

    // 2. UTF-16 LE BOM + CRLF round-trip
    const utf16Bytes = encodeTextBytes("line1\r\nline2\r\n", { encoding: "utf-16le", hasBom: true });
    const u16Path = path.join(repoDir, "u16.txt");
    writeFileSync(u16Path, utf16Bytes);
    const u16Snap = await snapshots.save({
      repoId: "demo",
      relPath: "u16.txt",
      existed: true,
      originalBytes: utf16Bytes,
    });
    expect(u16Snap).not.toBeNull();
    writeFileSync(u16Path, "corrupted");
    await revertRepoSnapshot({
      policy: { repoId: "demo", root: repoDir, allowWrite: true, pausedWrites: false, readOnly: false },
      snapshotId: u16Snap!.id,
      expectedCurrentSha256: sha256HexBytes(new TextEncoder().encode("corrupted")),
      snapshots,
    });
    expect(new Uint8Array(await Bun.file(u16Path).arrayBuffer())).toEqual(new Uint8Array(utf16Bytes));

    // 3. Tampered SQLite BLOB is rejected on get()
    const tampered = new Uint8Array(pngBytes);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
    db.raw.query("UPDATE snapshots SET content = ? WHERE id = ?").run(tampered, binSnap!.id);
    await expect(snapshots.get("demo", binSnap!.id)).rejects.toThrow(/integrity|corrupt|mismatch/i);
  });

  test("G2: strict UTF-8 rejection, mixed-EOL preservation on edit, and raw-byte append preservation", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    // Invalid UTF-8 rejected strictly (no silent U+FFFD)
    const badUtf8 = new Uint8Array([0x61, 0x62, 0xc3, 0x28, 0x63]);
    const badRes = decodeTextBytes(badUtf8);
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) expect(badRes.code).toBe("INVALID_TEXT_ENCODING");

    // Mixed-EOL file: editing line 2 keeps line 1 CRLF and line 3 CRLF intact
    const mixedPath = path.join(repoDir, "mixed.txt");
    writeFileSync(mixedPath, "one\r\ntwo\nthree\r\nfour\n", "utf8");

    const { config, tokens, audit, snapshots, repos } = await openTestStoresInDir(dataDir, {
      GMCP_BIND_HOST: "127.0.0.1",
    });
    await repos.upsertRepo({
      id: "demo",
      name: "Demo",
      path: repoDir,
      enabled: true,
      profile: "standard",
      allowWrite: true,
      allowShell: false,
    });

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createMcpRoutes({
          config,
          registry: repos,
          tokens,
          version: "test",
          serverName: "gmcp-wp5",
          getPublicBaseUrl: () => "",
          audit,
          snapshots,
        }),
      },
      fetch: () => new Response("not found", { status: 404 }),
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");

    const editRes = await mcpCall(base, "/mcp/demo", "fs_edit_file", {
      path: "mixed.txt",
      target: "two",
      replacement: "TWO",
    });
    expect(editRes.isError).toBe(false);
    expect(await Bun.file(mixedPath).text()).toBe("one\r\nTWO\nthree\r\nfour\n");

    // Append to UTF-16 LE BOM file preserves existing raw bytes + BOM verbatim
    const u16Path = path.join(repoDir, "append-u16.txt");
    const initU16 = new Uint8Array(encodeTextBytes("hello\r\n", { encoding: "utf-16le", hasBom: true }));
    writeFileSync(u16Path, initU16);

    const appRes = await writeRepoTextFile({
      policy: { repoId: "demo", root: repoDir, allowWrite: true, pausedWrites: false, readOnly: false },
      relPath: "append-u16.txt",
      content: "world\n",
      mode: "append",
      maxFileReadBytes: 1_000_000,
      maxFileWriteBytes: 1_000_000,
      snapshots,
    });
    expect(appRes.ok).toBe(true);
    const finalBytes = new Uint8Array(await Bun.file(u16Path).arrayBuffer());
    expect(finalBytes.subarray(0, initU16.byteLength)).toEqual(initU16);
    const decoded = decodeTextBytes(finalBytes);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.data.encoding).toBe("utf-16le");
      expect(decoded.data.hasBom).toBe(true);
      expect(decoded.data.rawText).toBe("hello\r\nworld\r\n");
    }
  });

  test("G3: deadlock-free overlapping file+subtree locks & parallel multi-repo concurrency", async () => {
    const dir = makeTempDir();
    const repoA = path.join(dir, "repoA");
    const repoB = path.join(dir, "repoB");
    mkdirSync(path.join(repoA, "sub"), { recursive: true });
    mkdirSync(path.join(repoB, "sub"), { recursive: true });

    const subDir = path.join(repoA, "sub");
    const nestedFile = path.join(repoA, "sub", "a.txt");

    // 1. Overlapping subtree lock + descendant file lock serialize without deadlock
    const trace: string[] = [];
    const p1 = withSubtreeLock(subDir, async () => {
      trace.push("subtree-start");
      await Bun.sleep(45);
      trace.push("subtree-end");
    });
    await Bun.sleep(5);
    const p2 = withFileLock(nestedFile, async () => {
      trace.push("file-start");
      await Bun.sleep(10);
      trace.push("file-end");
    });
    await Promise.all([p1, p2]);
    expect(trace).toEqual(["subtree-start", "subtree-end", "file-start", "file-end"]);

    // 2. Reversed multi-path subtree+file locks never deadlock
    const d1 = path.join(repoA, "dir1");
    const d2 = path.join(repoA, "dir2");
    mkdirSync(d1, { recursive: true });
    mkdirSync(d2, { recursive: true });
    await Promise.all([
      withPathLocks(
        [
          { path: d1, mode: "subtree" },
          { path: path.join(d2, "x.txt"), mode: "file" },
        ],
        async () => {
          await Bun.sleep(20);
        },
      ),
      withPathLocks(
        [
          { path: d2, mode: "subtree" },
          { path: path.join(d1, "y.txt"), mode: "file" },
        ],
        async () => {
          await Bun.sleep(20);
        },
      ),
    ]);

    // 3. Unrelated repos run truly in parallel
    let activeOverlap = 0;
    let maxOverlap = 0;
    await Promise.all([
      withSubtreeLock(repoA, async () => {
        activeOverlap++;
        maxOverlap = Math.max(maxOverlap, activeOverlap);
        await Bun.sleep(60);
        activeOverlap--;
      }),
      withSubtreeLock(repoB, async () => {
        activeOverlap++;
        maxOverlap = Math.max(maxOverlap, activeOverlap);
        await Bun.sleep(60);
        activeOverlap--;
      }),
    ]);
    expect(maxOverlap).toBe(2);
  });

  test("G4: OS-enforced exclusive create prevents concurrent overwrite", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    const { snapshots } = await openTestStoresInDir(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    const policy = { repoId: "demo", root: repoDir, allowWrite: true, pausedWrites: false, readOnly: false };

    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) =>
        writeRepoTextFile({
          policy,
          relPath: "exclusive.txt",
          content: `writer-${i}`,
          mode: "create",
          expectedExists: false,
          maxFileReadBytes: 1_000_000,
          maxFileWriteBytes: 1_000_000,
          snapshots,
        }),
      ),
    );
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(5);
    for (const rej of rejected) {
      expect((rej as PromiseRejectedResult).reason).toBeInstanceOf(FileOpError);
    }
  });

  test("G5: partial fs_write_batch retry replays committed items without duplicating appends & rejects mismatched payload", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(path.join(repoDir, "a.txt"), "start\n", "utf8");
    writeFileSync(path.join(repoDir, "b.txt"), "orig-b\n", "utf8");

    const { config, tokens, audit, snapshots, repos } = await openTestStoresInDir(dataDir, {
      GMCP_BIND_HOST: "127.0.0.1",
    });
    await repos.upsertRepo({
      id: "demo",
      name: "Demo",
      path: repoDir,
      enabled: true,
      profile: "standard",
      allowWrite: true,
      allowShell: false,
    });

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createMcpRoutes({
          config,
          registry: repos,
          tokens,
          version: "test",
          serverName: "gmcp-wp5",
          getPublicBaseUrl: () => "",
          audit,
          snapshots,
        }),
      },
      fetch: () => new Response("not found", { status: 404 }),
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");

    const opId = "wp5-partial-retry-1";
    const first = await mcpCall(base, "/mcp/demo", "fs_write_batch", {
      operationId: opId,
      files: [
        { path: "a.txt", mode: "append", content: "appended-once\n" },
        { path: "b.txt", mode: "overwrite", content: "new-b\n", expectedSha256: "0".repeat(64) },
      ],
    });
    const r1 = first.json as { results: Array<{ path: string; ok: boolean; replayed?: boolean }> };
    expect(r1.results[0]!.ok).toBe(true);
    expect(r1.results[1]!.ok).toBe(false);
    expect(await Bun.file(path.join(repoDir, "a.txt")).text()).toBe("start\nappended-once\n");

    const bSha = sha256HexBytes(new Uint8Array(await Bun.file(path.join(repoDir, "b.txt")).arrayBuffer()));
    const second = await mcpCall(base, "/mcp/demo", "fs_write_batch", {
      operationId: opId,
      files: [
        { path: "a.txt", mode: "append", content: "appended-once\n" },
        { path: "b.txt", mode: "overwrite", content: "new-b\n", expectedSha256: bSha },
      ],
    });
    const r2 = second.json as { results: Array<{ path: string; ok: boolean; replayed?: boolean }> };
    expect(r2.results[0]!.ok).toBe(true);
    expect(r2.results[0]!.replayed).toBe(true);
    expect(r2.results[1]!.ok).toBe(true);
    expect(await Bun.file(path.join(repoDir, "a.txt")).text()).toBe("start\nappended-once\n");
    expect(await Bun.file(path.join(repoDir, "b.txt")).text()).toBe("new-b\n");

    const third = await mcpCall(base, "/mcp/demo", "fs_write_batch", {
      operationId: opId,
      files: [{ path: "a.txt", mode: "append", content: "DIFFERENT\n" }],
    });
    const r3 = third.json as { results: Array<{ ok: boolean; code?: string; error?: string }> };
    expect(r3.results[0]!.ok).toBe(false);
    expect(r3.results[0]!.code).toBe("IDEMPOTENCY_MISMATCH");
  });

  test("G6: fs_edit_file pre-validates verify, rolls back >1MB with allowEditsWithoutBackup, and detects ROLLBACK_CONFLICT", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    const smallPath = path.join(repoDir, "small.txt");
    writeFileSync(smallPath, "hello v1\n", "utf8");
    const bigPath = path.join(repoDir, "big.txt");
    const bigOrig = "x".repeat(1_100_000) + "\nTARGET\n";
    writeFileSync(bigPath, bigOrig, "utf8");

    const { config, tokens, audit, snapshots, repos } = await openTestStoresInDir(dataDir, {
      GMCP_BIND_HOST: "127.0.0.1",
    });
    config.allowEditsWithoutBackup = true;

    await repos.upsertRepo({
      id: "no-shell",
      name: "NoShell",
      path: repoDir,
      enabled: true,
      profile: "standard",
      allowWrite: true,
      allowShell: false,
    });
    await repos.upsertRepo({
      id: "with-shell",
      name: "WithShell",
      path: repoDir,
      enabled: true,
      profile: "standard",
      allowWrite: true,
      allowShell: true,
    });

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createMcpRoutes({
          config,
          registry: repos,
          tokens,
          version: "test",
          serverName: "gmcp-wp5",
          getPublicBaseUrl: () => "",
          audit,
          snapshots,
        }),
      },
      fetch: () => new Response("not found", { status: 404 }),
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");

    // 1. Pre-validation: verify when allowShell=false rejects BEFORE mutating file or creating snapshot
    const preFail = await mcpCall(base, "/mcp/no-shell", "fs_edit_file", {
      path: "small.txt",
      target: "v1",
      replacement: "v2",
      verify: { cmd: ["bun", "-e", "process.exit(0)"] },
    });
    expect(preFail.isError).toBe(true);
    expect(await Bun.file(smallPath).text()).toBe("hello v1\n");
    expect((await snapshots.list("no-shell")).length).toBe(0);

    // 2. allowEditsWithoutBackup=true on >1 MB file: failing verify rolls back byte-exact from memory
    const bigEdit = await mcpCall(base, "/mcp/with-shell", "fs_edit_file", {
      path: "big.txt",
      target: "TARGET",
      replacement: "CHANGED",
      verify: { cmd: ["bun", "-e", "process.exit(1)"] },
    });
    expect(bigEdit.isError).toBe(true);
    expect((bigEdit.json as { rolledBack?: boolean }).rolledBack).toBe(true);
    expect(await Bun.file(bigPath).text()).toBe(bigOrig);

    // 3. Intervening external write during verify triggers ROLLBACK_CONFLICT instead of clobbering
    const conflictPath = path.join(repoDir, "ext.txt");
    writeFileSync(conflictPath, "alpha\n", "utf8");
    const extScript = `require("fs").writeFileSync(${JSON.stringify(conflictPath)}, "EXTERNAL_WRITE\\n"); process.exit(1);`;
    const conflictRes = await mcpCall(base, "/mcp/with-shell", "fs_edit_file", {
      path: "ext.txt",
      target: "alpha",
      replacement: "beta",
      verify: { cmd: ["bun", "-e", extScript] },
    });
    expect(conflictRes.isError).toBe(true);
    const cj = conflictRes.json as { code?: string; rollbackConflict?: boolean; rolledBack?: boolean };
    expect(cj.code).toBe("ROLLBACK_CONFLICT");
    expect(cj.rollbackConflict).toBe(true);
    expect(cj.rolledBack).toBeUndefined();
    expect(await Bun.file(conflictPath).text()).toBe("EXTERNAL_WRITE\n");
  });

  test("G7 & G8: savePinned().release() defers pruning & writeRepoRawBytes (media/web-debug) enforces lock+snapshot", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    const { snapshots } = await openTestStoresInDir(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });

    // G7: Pin snapshot, create >50 more snapshots to exceed cap, verify pinned survives until release()
    const pinned = await snapshots.savePinned({
      repoId: "pin-repo",
      relPath: "pinned.bin",
      existed: true,
      originalBytes: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
    });
    expect(pinned).not.toBeNull();
    const pinnedId = pinned!.snapshot.id;

    for (let i = 0; i < 65; i++) {
      await snapshots.save({
        repoId: "pin-repo",
        relPath: `f-${i}.txt`,
        existed: true,
        originalBytes: new TextEncoder().encode(`v-${i}`),
      });
    }
    expect(await snapshots.get("pin-repo", pinnedId)).not.toBeNull();
    await pinned!.release();

    // After release, next save pushes count past cap and prunes the now-unpinned oldest snapshot
    await snapshots.save({
      repoId: "pin-repo",
      relPath: "f-after-release.txt",
      existed: true,
      originalBytes: new TextEncoder().encode("after-release"),
    });
    expect(await snapshots.get("pin-repo", pinnedId)).toBeNull();
    // G8: writeRepoRawBytes creates snapshot on overwrite and enforces readOnly policy
    const shotPath = path.join(repoDir, "shot.png");
    const firstPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    const secondPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]);
    writeFileSync(shotPath, firstPng);

    const wRes = await writeRepoRawBytes({
      policy: { repoId: "demo", root: repoDir, allowWrite: true, pausedWrites: false, readOnly: false },
      relPath: "shot.png",
      bytes: secondPng,
      maxFileWriteBytes: 1_000_000,
      snapshots,
    });
    expect(wRes.ok).toBe(true);
    expect(wRes.snapshotId).toBeTruthy();
    expect(new Uint8Array(await Bun.file(shotPath).arrayBuffer())).toEqual(secondPng);

    await expect(
      writeRepoRawBytes({
        policy: { repoId: "demo", root: repoDir, allowWrite: true, pausedWrites: false, readOnly: true },
        relPath: "shot.png",
        bytes: firstPng,
        maxFileWriteBytes: 1_000_000,
        snapshots,
      }),
    ).rejects.toThrow(FileOpError);
  });

  test("G9: MaintenanceController runWithDbOpLease tracks handler lifetime independently & supports re-entrant nesting", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    mkdirSync(dataDir, { recursive: true });

    const { maintenance } = await openTestStoresInDir(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });

    // Create a verified backup first so restoreFromBackup can exercise exclusive maintenance draining
    const backupRes = await maintenance.createBackup("manual");
    expect(backupRes.manifest.generationId).toBeTruthy();

    let releaseHandler!: () => void;
    const handlerGate = new Promise<void>((r) => {
      releaseHandler = r;
    });

    let nestedRan = false;
    const inFlight = maintenance.runWithDbOpLease(async () => {
      // Re-entrant nested runDbOperation inside an active lease must NOT deadlock
      await maintenance.runDbOperation(async () => {
        nestedRan = true;
      });
      await handlerGate;
      return "done";
    });

    let restorePromise: Promise<Awaited<ReturnType<typeof maintenance.restoreFromBackup>>> | null = null;
    try {
      await Bun.sleep(15);
      expect(nestedRan).toBe(true);
      expect(maintenance.getActiveDbOps()).toBe(1);

      // Exclusive maintenance (restoreFromBackup) drains & waits for the in-flight lease to finish
      let restoreCompleted = false;
      restorePromise = maintenance
        .restoreFromBackup({
          generationId: backupRes.manifest.generationId,
          revokeTokens: false,
        })
        .then((res) => {
          restoreCompleted = true;
          return res;
        });

      await Bun.sleep(30);
      expect(restoreCompleted).toBe(false);

      // New leases while maintenance is draining/active are rejected cleanly
      await expect(maintenance.runWithDbOpLease(async () => "nope")).rejects.toThrow(/maintenance/i);

      releaseHandler();
      expect(await inFlight).toBe("done");
      const restoreRes = await restorePromise;
      expect(restoreRes.outcome).toBe("committed");
      expect(restoreCompleted).toBe(true);
      expect(maintenance.getActiveDbOps()).toBe(0);
    } finally {
      releaseHandler();
      await Promise.allSettled([inFlight, ...(restorePromise ? [restorePromise] : [])]);
    }
  });

  test("G10: WebUI /file & /snapshots/:id/revert return binary raw-byte sha256 and enforce conflict guards", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    const origBin = new Uint8Array([0x00, 0x11, 0x22, 0x33, 0xff]);
    const modBin = new Uint8Array([0x00, 0xaa, 0xbb, 0xcc, 0xff]);
    writeFileSync(path.join(repoDir, "data.bin"), origBin);

    const { config, configStore, tokens, audit, events, snapshots, repos, oauth } = await openTestStoresInDir(
      dataDir,
      { GMCP_BIND_HOST: "127.0.0.1" },
    );
    await repos.upsertRepo({
      id: "demo",
      name: "Demo",
      path: repoDir,
      enabled: true,
      profile: "standard",
      allowWrite: true,
      allowShell: false,
    });

    // Save snapshot of origBin, then overwrite on disk with modBin
    const snap = await snapshots.save({
      repoId: "demo",
      relPath: "data.bin",
      existed: true,
      originalBytes: origBin,
    });
    writeFileSync(path.join(repoDir, "data.bin"), modBin);

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createAdminV2Routes({
          config,
          configStore,
          repos,
          tokens,
          oauth,
          audit,
          events,
          snapshots,
          version: "test",
          serverName: "gmcp-wp5",
          instanceId: Bun.randomUUIDv7(),
          dataDir,
          getPublicBaseUrl: () => "",
        }),
      },
      fetch: () => new Response("not found", { status: 404 }),
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");
    const adminToken = await tokens.getAdminToken();
    const ah = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    // 1. GET /file for binary returns isBinary:true AND raw-byte sha256
    const previewRes = await fetch(`${base}/api/admin/repos/demo/file?path=data.bin`, { headers: ah });
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as { isBinary: boolean; sha256: string };
    expect(preview.isBinary).toBe(true);
    expect(preview.sha256).toBe(sha256HexBytes(modBin));

    // 2. Revert with stale sha256 -> 409 with currentSha256
    const conflictRev = await fetch(`${base}/api/admin/repos/demo/snapshots/${snap!.id}/revert`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({ expectedCurrentSha256: "f".repeat(64) }),
    });
    expect(conflictRev.status).toBe(409);
    const conflictBody = (await conflictRev.json()) as { code?: string; currentSha256?: string };
    expect(conflictBody.code).toBe("SHA_CONFLICT");
    expect(conflictBody.currentSha256).toBe(sha256HexBytes(modBin));

    // 3. Revert with matching binary sha256 -> 200 and byte-exact restore
    const okRev = await fetch(`${base}/api/admin/repos/demo/snapshots/${snap!.id}/revert`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({ expectedCurrentExists: true, expectedCurrentSha256: preview.sha256 }),
    });
    expect(okRev.status).toBe(200);
    expect(new Uint8Array(await Bun.file(path.join(repoDir, "data.bin")).arrayBuffer())).toEqual(origBin);

    // 4. Text read helper works cleanly
    writeFileSync(path.join(repoDir, "note.txt"), "hi\n", "utf8");
    const txt = await readRepoTextFile({
      root: repoDir,
      relPath: "note.txt",
      maxBytes: 1_000_000,
    });
    expect(txt.isBinary).toBe(false);
    expect(txt.sha256).toBe(sha256HexBytes(new TextEncoder().encode("hi\n")));

    // 5. BACKUP_FAILED (>1 MB file with allowEditsWithoutBackup=false) returns 503, not 409
    config.allowEditsWithoutBackup = false;
    config.limits.maxFileReadBytes = 2_000_000;
    config.limits.maxFileWriteBytes = 2_000_000;
    const largePath = path.join(repoDir, "over-snap-cap.txt");
    const largeOrig = "a".repeat(1_100_000);
    writeFileSync(largePath, largeOrig, "utf8");
    const largeSha = sha256HexBytes(new TextEncoder().encode(largeOrig));
    const backupFailRes = await fetch(`${base}/api/admin/repos/demo/file`, {
      method: "POST",
      headers: ah,
      body: JSON.stringify({
        path: "over-snap-cap.txt",
        content: "updated\n",
        expectedSha256: largeSha,
      }),
    });
    expect(backupFailRes.status).toBe(503);
    const backupFailBody = (await backupFailRes.json()) as { code?: string };
    expect(backupFailBody.code).toBe("BACKUP_FAILED");
  });

  test("Audit Regressions (P1/P2): mandatory restore hash, concurrent idempotency mismatch, detached lease, descendant snapshots, malformed overwrite, read-cap, exclusive mkdir, and no-op edit", async () => {
    const dir = makeTempDir("gmcp-wp5-audit-");
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    const { config, tokens, audit, snapshots, repos, maintenance } = await openTestStoresInDir(dataDir, {
      GMCP_BIND_HOST: "127.0.0.1",
    });
    await repos.upsertRepo({
      id: "demo",
      name: "Demo",
      path: repoDir,
      enabled: true,
      profile: "standard",
      allowWrite: true,
      allowShell: false,
    });

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createMcpRoutes({
          config,
          registry: repos,
          tokens,
          version: "test",
          serverName: "gmcp-wp5-audit",
          getPublicBaseUrl: () => "",
          audit,
          snapshots,
          maintenance,
        }),
      },
      fetch: () => new Response("not found", { status: 404 }),
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");
    const policy = { repoId: "demo", root: repoDir, allowWrite: true, pausedWrites: false, readOnly: false };

    // 1. P1: checkpoint_undo restore rejects missing SHA and expectedCurrentExists:true alone
    writeFileSync(path.join(repoDir, "guard.txt"), "v1\n", "utf8");
    const gSnap = await snapshots.save({
      repoId: "demo",
      relPath: "guard.txt",
      existed: true,
      originalBytes: new TextEncoder().encode("v0\n"),
    });
    const noGuard = await mcpCall(base, "/mcp/demo", "checkpoint_undo", {
      action: "restore",
      id: gSnap!.id,
    });
    expect(noGuard.isError).toBe(true);
    expect((noGuard.json as { code?: string }).code).toBe("INVALID_REQUEST");

    const existsOnlyGuard = await mcpCall(base, "/mcp/demo", "checkpoint_undo", {
      action: "restore",
      id: gSnap!.id,
      expectedCurrentExists: true,
    });
    expect(existsOnlyGuard.isError).toBe(true);
    expect((existsOnlyGuard.json as { code?: string }).code).toBe("INVALID_REQUEST");
    expect(await Bun.file(path.join(repoDir, "guard.txt")).text()).toBe("v1\n");

    // 2. P1: Concurrent fs_write_batch with same operationId + different payload returns IDEMPOTENCY_MISMATCH
    const bigPad = "p".repeat(150_000);
    const pA = mcpCall(base, "/mcp/demo", "fs_write_batch", {
      operationId: "concurrent-mismatch-op",
      files: [{ path: "c1.txt", mode: "overwrite", content: bigPad }],
    });
    const pB = mcpCall(base, "/mcp/demo", "fs_write_batch", {
      operationId: "concurrent-mismatch-op",
      files: [{ path: "c1.txt", mode: "overwrite", content: "DIFFERENT" }],
    });
    const [rA, rB] = await Promise.all([pA, pB]);
    const hasMismatch =
      (rA.json as { results?: Array<{ code?: string }> }).results?.some((x) => x.code === "IDEMPOTENCY_MISMATCH") ||
      (rB.json as { results?: Array<{ code?: string }> }).results?.some((x) => x.code === "IDEMPOTENCY_MISMATCH");
    expect(hasMismatch).toBe(true);

    // 4. P2: Recursive copy overwrite & directory delete snapshot descendant files; mkdir succeeds cleanly
    const srcDir = path.join(repoDir, "src-dir");
    const dstDir = path.join(repoDir, "dst-dir");
    mkdirSync(path.join(srcDir, "nested"), { recursive: true });
    mkdirSync(path.join(dstDir, "nested"), { recursive: true });
    writeFileSync(path.join(srcDir, "nested", "f.txt"), "NEW-CONTENT", "utf8");
    writeFileSync(path.join(dstDir, "nested", "f.txt"), "OLD-DESCENDANT", "utf8");

    const snapsBeforeCopy = (await snapshots.list("demo", { limit: 50 })).length;
    const copyRes = await mcpCall(base, "/mcp/demo", "fs_manage", {
      action: "copy",
      path: "src-dir",
      newPath: "dst-dir",
      recursive: true,
    });
    expect(copyRes.isError).toBe(false);
    const snapsAfterCopy = await snapshots.list("demo", { limit: 50 });
    expect(snapsAfterCopy.length).toBeGreaterThan(snapsBeforeCopy);
    expect(snapsAfterCopy.some((s) => s.relPath === "dst-dir/nested/f.txt")).toBe(true);

    const delRes = await mcpCall(base, "/mcp/demo", "fs_manage", {
      action: "delete",
      path: "dst-dir",
      recursive: true,
      permanent: true,
    });
    expect(delRes.isError).toBe(false);
    const snapsAfterDel = await snapshots.list("demo", { limit: 50 });
    expect(snapsAfterDel.filter((s) => s.relPath === "dst-dir/nested/f.txt").length).toBeGreaterThanOrEqual(2);

    const mkRes = await mcpCall(base, "/mcp/demo", "fs_manage", {
      action: "mkdir",
      path: "new-locked/sub",
    });
    expect(mkRes.isError).toBe(false);

    // 5. P2: Malformed UTF-8 file cannot be silently overwritten without force:true
    const badPath = path.join(repoDir, "bad-utf8.txt");
    writeFileSync(badPath, new Uint8Array([0x61, 0xc3, 0x28, 0x62]));
    const readBad = await readRepoTextFile({ root: repoDir, relPath: "bad-utf8.txt", maxBytes: 1_000_000 });
    expect(readBad.decodeError).toBeTruthy();
    await expect(
      writeRepoTextFile({
        policy,
        relPath: "bad-utf8.txt",
        content: "overwrite",
        mode: "overwrite",
        maxFileReadBytes: 1_000_000,
        maxFileWriteBytes: 1_000_000,
        snapshots,
      }),
    ).rejects.toThrow(/UTF-8|encoding/i);

    // 6. P2: writeRepoTextFile enforces maxFileReadBytes & exclusive create creates missing parent dirs
    const oversizedPath = path.join(repoDir, "too-big-to-read.txt");
    writeFileSync(oversizedPath, "a".repeat(500), "utf8");
    await expect(
      writeRepoTextFile({
        policy,
        relPath: "too-big-to-read.txt",
        content: "small",
        mode: "overwrite",
        maxFileReadBytes: 100,
        maxFileWriteBytes: 1_000_000,
        snapshots,
      }),
    ).rejects.toThrow(/exceeds maximum/i);

    const exclNested = await writeRepoTextFile({
      policy,
      relPath: "missing-parent/deep/excl.txt",
      content: "created-nested",
      mode: "create",
      expectedExists: false,
      maxFileReadBytes: 1_000_000,
      maxFileWriteBytes: 1_000_000,
      snapshots,
    });
    expect(exclNested.ok).toBe(true);
    expect(await Bun.file(path.join(repoDir, "missing-parent/deep/excl.txt")).text()).toBe("created-nested");

    // 7. P2: Unchanged fs_edit_file creates zero snapshot and reports changed:false
    writeFileSync(path.join(repoDir, "noop.txt"), "same-line\n", "utf8");
    const noopBefore = (await snapshots.list("demo", { path: "noop.txt" })).length;
    const noopRes = await mcpCall(base, "/mcp/demo", "fs_edit_file", {
      path: "noop.txt",
      target: "same-line",
      replacement: "same-line",
    });
    expect(noopRes.isError).toBe(false);
    expect((noopRes.json as { changed?: boolean }).changed).toBe(false);
    expect((await snapshots.list("demo", { path: "noop.txt" })).length).toBe(noopBefore);

    // 3. P1: Released maintenance lease token is NOT accepted by detached AsyncLocalStorage callback
    // (Runs last because restoreFromBackup rotates the underlying SQLite handle.)
    const backupRes = await maintenance.createBackup("manual");
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let detachedOutcome!: Promise<string>;
    await maintenance.runWithDbOpLease(async () => {
      // Truly inherits the active AsyncLocalStorage lease store into a detached continuation
      // that will execute AFTER runWithDbOpLease returns and deletes the token from activeLeaseTokens.
      detachedOutcome = gate.then(() => maintenance.runDbOperation(async () => "should-not-run"));
    });
    let releaseHold!: () => void;
    const hold = maintenance.runWithDbOpLease(
      () =>
        new Promise<void>((resolve) => {
          releaseHold = resolve;
        }),
    );
    await Bun.sleep(10);
    const restoreProm = maintenance.restoreFromBackup({
      generationId: backupRes.manifest.generationId,
      revokeTokens: false,
    });
    await Bun.sleep(20);
    openGate();
    await expect(detachedOutcome).rejects.toThrow(/maintenance/i);
    releaseHold();
    await hold;
    const restDone = await restoreProm;
    expect(restDone.outcome).toBe("committed");
  });

  test("Self-Audit Follow-up: no-op+verify skips rollback, normalized batchFingerprint coalesces, live HTTP abort drains maintenance, and G10 directory concurrency", async () => {
    const dir = makeTempDir("gmcp-wp5-followup-");
    const dataDir = path.join(dir, "data");
    const repoDir = path.join(dir, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    const { config, configStore, tokens, audit, events, snapshots, repos, oauth, maintenance } =
      await openTestStoresInDir(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
    await repos.upsertRepo({
      id: "demo",
      name: "Demo",
      path: repoDir,
      enabled: true,
      profile: "standard",
      allowWrite: true,
      allowShell: true,
    });

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...createMcpRoutes({
          config,
          registry: repos,
          tokens,
          version: "test",
          serverName: "gmcp-wp5-followup",
          getPublicBaseUrl: () => "",
          audit,
          snapshots,
          maintenance,
        }),
        ...createAdminV2Routes({
          config,
          configStore,
          repos,
          tokens,
          oauth,
          audit,
          events,
          snapshots,
          maintenance,
          version: "test",
          serverName: "gmcp-wp5-followup",
          instanceId: Bun.randomUUIDv7(),
          dataDir,
          getPublicBaseUrl: () => "",
        }),
      },
      fetch: () => new Response("not found", { status: 404 }),
    });
    servers.push(server);
    const base = server.url.toString().replace(/\/$/, "");
    const adminToken = await tokens.getAdminToken();
    const ah = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

    // 1. No-op fs_edit_file with failing verify must NOT set rolledBack:true or rewrite file
    const noopPath = path.join(repoDir, "noop-verify.txt");
    writeFileSync(noopPath, "hello\n", "utf8");
    const noopVerifyRes = await mcpCall(base, "/mcp/demo", "fs_edit_file", {
      path: "noop-verify.txt",
      target: "hello",
      replacement: "hello",
      verify: { cmd: ["bun", "-e", "process.exit(1)"] },
    });
    expect(noopVerifyRes.isError).toBe(true);
    const nvJson = noopVerifyRes.json as { rolledBack?: boolean; verify?: { ok?: boolean } };
    expect(nvJson.verify?.ok).toBe(false);
    expect(nvJson.rolledBack).toBeUndefined();

    // 2. Normalized batchFingerprint: identical concurrent retries with ./norm.txt and norm.txt coalesce cleanly
    const [normA, normB] = await Promise.all([
      mcpCall(base, "/mcp/demo", "fs_write_batch", {
        operationId: "norm-coalesce-op",
        files: [{ path: "./norm.txt", mode: "overwrite", content: "same-content" }],
      }),
      mcpCall(base, "/mcp/demo", "fs_write_batch", {
        operationId: "norm-coalesce-op",
        files: [{ path: "norm.txt", mode: "overwrite", content: "same-content" }],
      }),
    ]);
    expect(normA.isError).toBe(false);
    expect(normB.isError).toBe(false);

    // 3. G10 directory concurrency: parallel mkdir + create + exclusive create race on WebUI admin routes
    const dirOps = await Promise.all([
      fetch(`${base}/api/admin/repos/demo/files/manage`, {
        method: "POST",
        headers: ah,
        body: JSON.stringify({ action: "mkdir", path: "concurrent-dir/sub" }),
      }),
      fetch(`${base}/api/admin/repos/demo/files/manage`, {
        method: "POST",
        headers: ah,
        body: JSON.stringify({ action: "create", path: "concurrent-dir/sub/race.txt" }),
      }),
      fetch(`${base}/api/admin/repos/demo/files/manage`, {
        method: "POST",
        headers: ah,
        body: JSON.stringify({ action: "create", path: "concurrent-dir/sub/race.txt" }),
      }),
    ]);
    expect(dirOps[0].status).toBe(200);
    const createStatuses = [dirOps[1].status, dirOps[2].status].sort((a, b) => a - b);
    expect(createStatuses).toEqual([200, 409]);

    // 4. Live HTTP/SSE disconnect integration test: use deterministic marker files to prove
    // the tool handler has started BEFORE aborting the HTTP request, and stays protected until
    // explicitly released.
    const backupRes = await maintenance.createBackup("manual");
    const slowFile = path.join(repoDir, "slow.txt");
    const startedFlag = path.join(dir, "verify-started.flag");
    const releaseFlag = path.join(dir, "verify-release.flag");
    writeFileSync(slowFile, "v1\n", "utf8");
    const verifyScript = [
      `const fs = require("fs");`,
      `fs.writeFileSync(${JSON.stringify(startedFlag)}, "1");`,
      `const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(releaseFlag)})) { clearInterval(timer); process.exit(0); } }, 15);`,
      `setTimeout(() => process.exit(2), 5000);`,
    ].join(" ");
    const abortCtrl = new AbortController();
    const mcpFetch = fetch(`${base}/mcp/demo`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      signal: abortCtrl.signal,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: {
          name: "fs_edit_file",
          arguments: {
            path: "slow.txt",
            target: "v1",
            replacement: "v2",
            verify: { cmd: ["bun", "-e", verifyScript] },
          },
        },
      }),
    });

    // Wait deterministically for the tool handler to enter verify
    const waitDeadline = Date.now() + 4000;
    while (!(await Bun.file(startedFlag).exists())) {
      if (Date.now() > waitDeadline) throw new Error("Timed out waiting for verify handler to start");
      await Bun.sleep(10);
    }
    abortCtrl.abort();
    await mcpFetch.catch(() => null);

    let restoreFinished = false;
    const restoreProm = maintenance
      .restoreFromBackup({ generationId: backupRes.manifest.generationId, revokeTokens: false })
      .then((res) => {
        restoreFinished = true;
        return res;
      });
    await Bun.sleep(40);
    // In-flight tool handler is still blocked on releaseFlag and holding its DB lease after HTTP abort
    expect(restoreFinished).toBe(false);
    expect(maintenance.getActiveDbOps()).toBeGreaterThanOrEqual(1);
    writeFileSync(releaseFlag, "1", "utf8");
    const restRes = await restoreProm;
    expect(restRes.outcome).toBe("committed");
    expect(maintenance.getActiveDbOps()).toBe(0);
  });
});
