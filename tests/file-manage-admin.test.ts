import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { AuditLog } from "../src/security/audit.ts";
import { RepoEventBus } from "../src/mcp/events.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";
import { createAdminV2Routes } from "../src/http/routes-admin-v2.ts";
import {
  checkDirectoryCopyLimit,
  findUniqueDuplicatePath,
  validateEntryName,
} from "../src/mcp/tools/fs.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeFixture() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-file-manage-"));
  tempDirs.push(dir);
  const dataDir = path.join(dir, "data");
  const repoDir = path.join(dir, "repo");
  await mkdir(dataDir, { recursive: true });
  await mkdir(repoDir, { recursive: true });

  const { config } = await loadConfig(dataDir, {});
  const tokens = new TokenStore(dataDir);
  await tokens.load();
  const adminToken = await tokens.getAdminToken();
  const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
  const events = new RepoEventBus();
  const snapshots = new SnapshotStore(dataDir);
  const repos = new RepoRegistryStore(dataDir, tokens);
  await repos.load();
  await repos.upsertRepo({
    id: "demo",
    name: "Demo",
    path: repoDir,
    profile: "standard",
    allowWrite: true,
    allowShell: false,
    enabled: true,
  });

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
  });

  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes });
  servers.push(server);
  const base = `http://127.0.0.1:${server.port}`;

  const postManage = async (
    body: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
    repoId = "demo",
  ) =>
    fetch(`${base}/api/admin/repos/${repoId}/files/manage`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });

  return { dir, repoDir, dataDir, repos, audit, postManage };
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

describe("Admin file tree manage endpoint", () => {
  test("create, mkdir, duplicate (non-colliding), rename, delete (Recycle Bin + snapshot), and audit log", async () => {
    const { repoDir, audit, postManage } = await makeFixture();

    // 1. mkdir
    const mkRes = await postManage({ action: "mkdir", path: "notes" });
    expect(mkRes.status).toBe(200);
    expect((await mkRes.json()) as { ok: boolean; path: string }).toMatchObject({ ok: true, path: "notes" });
    expect((await stat(path.join(repoDir, "notes"))).isDirectory()).toBe(true);

    // 2. create file + 409 on existing
    const crRes = await postManage({ action: "create", path: "notes/hello.txt" });
    expect(crRes.status).toBe(200);
    const crDupRes = await postManage({ action: "create", path: "notes/hello.txt" });
    expect(crDupRes.status).toBe(409);

    await Bun.write(path.join(repoDir, "notes/hello.txt"), "hello world");

    // 3. duplicate chooses non-colliding names repeatedly
    const d1 = await postManage({ action: "duplicate", path: "notes/hello.txt" });
    expect(d1.status).toBe(200);
    expect(((await d1.json()) as { to: string }).to).toBe("notes/hello.copy.txt");

    const d2 = await postManage({ action: "duplicate", path: "notes/hello.txt" });
    expect(d2.status).toBe(200);
    expect(((await d2.json()) as { to: string }).to).toBe("notes/hello.copy2.txt");

    // Folder duplicate end-to-end via POST /files/manage
    const dirDupRes = await postManage({ action: "duplicate", path: "notes" });
    expect(dirDupRes.status).toBe(200);
    expect(((await dirDupRes.json()) as { to: string }).to).toBe("notes.copy");
    expect(await Bun.file(path.join(repoDir, "notes.copy/hello.txt")).text()).toBe("hello world");

    const nextDirDup = await findUniqueDuplicatePath(repoDir, "notes");
    expect(nextDirDup).toBe("notes.copy2");

    // 4. rename
    const rnRes = await postManage({ action: "rename", path: "notes/hello.copy2.txt", newPath: "notes/renamed.txt" });
    expect(rnRes.status).toBe(200);
    expect(((await rnRes.json()) as { to: string }).to).toBe("notes/renamed.txt");
    expect(await Bun.file(path.join(repoDir, "notes/renamed.txt")).text()).toBe("hello world");

    // rename must never overwrite an existing target (409)
    const rnCollide = await postManage({ action: "rename", path: "notes/renamed.txt", newPath: "notes/hello.txt" });
    expect(rnCollide.status).toBe(409);
    expect(await Bun.file(path.join(repoDir, "notes/hello.txt")).text()).toBe("hello world");
    expect(await Bun.file(path.join(repoDir, "notes/renamed.txt")).exists()).toBe(true);

    // case-only rename succeeds (e.g. a.txt -> A.txt)
    await Bun.write(path.join(repoDir, "notes/case.txt"), "case test");
    const caseRes = await postManage({ action: "rename", path: "notes/case.txt", newPath: "notes/Case.txt" });
    expect(caseRes.status).toBe(200);
    expect(((await caseRes.json()) as { to: string }).to).toBe("notes/Case.txt");
    expect(await Bun.file(path.join(repoDir, "notes/Case.txt")).text()).toBe("case test");

    // parent-folder case-only rename is rejected clearly instead of returning false success
    const parentCaseRes = await postManage({ action: "rename", path: "notes/Case.txt", newPath: "Notes/Case.txt" });
    expect(parentCaseRes.status).toBe(400);

    // repo root cannot be renamed or duplicated directly
    const rnRoot = await postManage({ action: "rename", path: ".", newPath: "oops" });
    expect(rnRoot.status).toBe(400);
    const dupRoot = await postManage({ action: "duplicate", path: "." });
    expect(dupRoot.status).toBe(400);

    // rename missing newPath returns 400
    const rnMissing = await postManage({ action: "rename", path: "notes/renamed.txt" });
    expect(rnMissing.status).toBe(400);

    // 5. delete ignores permanent:true, creates backup snapshot, and uses Recycle Bin on Windows
    const delRes = await postManage({ action: "delete", path: "notes/renamed.txt", permanent: true });
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as { ok: boolean; recycled: boolean; snapshotId?: string };
    expect(delJson.ok).toBe(true);
    expect(delJson.snapshotId).toBeTruthy();
    expect(await Bun.file(path.join(repoDir, "notes/renamed.txt")).exists()).toBe(false);
    if (process.platform === "win32") {
      expect(delJson.recycled).toBe(true);
    }

    // 6. audit log recorded mutations
    await audit.flush();
    const logs = await audit.query({ limit: 50 });
    expect(logs.some((l) => l.summary === "create notes/hello.txt" && l.ok)).toBe(true);
    expect(logs.some((l) => (l.summary ?? "").includes("rename notes/hello.copy2.txt") && l.ok)).toBe(true);
    expect(logs.some((l) => l.summary === "delete notes/renamed.txt" && l.ok)).toBe(true);
  }, 15_000);

  test("validates entry names and enforces folder duplicate limits", async () => {
    const { repoDir, postManage } = await makeFixture();

    // Unit checks on validateEntryName
    expect(validateEntryName("")).toBeTruthy();
    expect(validateEntryName("   ")).toBeTruthy();
    expect(validateEntryName("a/b")).toBeTruthy();
    expect(validateEntryName("a\\b")).toBeTruthy();
    expect(validateEntryName(".")).toBeTruthy();
    expect(validateEntryName("..")).toBeTruthy();
    expect(validateEntryName("bad<name>.txt")).toBeTruthy();
    expect(validateEntryName("bad:name.txt")).toBeTruthy();
    expect(validateEntryName("bad?.txt")).toBeTruthy();
    expect(validateEntryName("trail.")).toBeTruthy();
    expect(validateEntryName(" padded.txt ")).toBeTruthy();
    expect(validateEntryName("CON")).toBeTruthy();
    expect(validateEntryName("nul.txt")).toBeTruthy();
    expect(validateEntryName("COM1.log")).toBeTruthy();
    expect(validateEntryName("valid-file_1.ts")).toBeNull();

    // Endpoint rejects reserved Windows names and invalid chars
    const resReserved = await postManage({ action: "create", path: "CON.txt" });
    expect(resReserved.status).toBe(400);
    const resInvalid = await postManage({ action: "mkdir", path: "bad*dir" });
    expect(resInvalid.status).toBe(400);

    // Folder copy limit rejects too many entries or too many bytes
    const bigDir = path.join(repoDir, "big");
    await mkdir(bigDir, { recursive: true });
    await Bun.write(path.join(bigDir, "f1.txt"), "1234567890");
    await Bun.write(path.join(bigDir, "f2.txt"), "1234567890");
    await Bun.write(path.join(bigDir, "f3.txt"), "1234567890");

    const entryLimit = await checkDirectoryCopyLimit(bigDir, 2, 1024 * 1024);
    expect(entryLimit.ok).toBe(false);
    expect(entryLimit.error).toContain("too large");

    const byteLimit = await checkDirectoryCopyLimit(bigDir, 100, 15);
    expect(byteLimit.ok).toBe(false);
    expect(byteLimit.error).toContain("too large");

    const okLimit = await checkDirectoryCopyLimit(bigDir, 100, 1024);
    expect(okLimit.ok).toBe(true);
    expect(okLimit.entries).toBe(3);
  });

  test("enforces path traversal, pausedWrites, read-only, profile readonly, and loopback-only reveal guards", async () => {
    const { repos, postManage } = await makeFixture();

    // Path traversal blocked
    const trav = await postManage({ action: "create", path: "../outside.txt" });
    expect(trav.status).toBe(403);

    // Proxied/non-loopback reveal blocked (guardAdminRequest returns 404 for forwarded headers)
    const remoteReveal = await postManage(
      { action: "reveal", path: "." },
      { "X-Forwarded-For": "203.0.113.10" },
    );
    expect([403, 404]).toContain(remoteReveal.status);

    // pausedWrites blocks mutations with 403
    await repos.setPausedWrites("demo", true);
    const pausedRes = await postManage({ action: "create", path: "blocked.txt" });
    expect(pausedRes.status).toBe(403);

    // profile: "readonly" with allowWrite: true still blocks create with 403
    const existing = await repos.getById("demo");
    if (existing) {
      await repos.upsertRepo({ ...existing, pausedWrites: false, allowWrite: true, profile: "readonly" });
    }
    const profileRoRes = await postManage({ action: "create", path: "blocked-profile.txt" });
    expect(profileRoRes.status).toBe(403);

    // read-only (allowWrite: false) blocks mutations with 403
    if (existing) {
      await repos.upsertRepo({ ...existing, pausedWrites: false, allowWrite: false, profile: "standard" });
    }
    const roRes = await postManage({ action: "mkdir", path: "blocked-dir" });
    expect(roRes.status).toBe(403);
  });
});
