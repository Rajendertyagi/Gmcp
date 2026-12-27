import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveRepoPath, PathAccessError } from "../src/security/paths.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-paths-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("resolveRepoPath", () => {
  test("allows valid relative and nested paths", async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, "src", "nested"), { recursive: true });
    await writeFile(path.join(root, "src", "nested", "file.txt"), "ok");

    const resolved = await resolveRepoPath(root, "src/nested/file.txt");
    expect(resolved.toLowerCase()).toBe(path.join(root, "src", "nested", "file.txt").toLowerCase());

    const dot = await resolveRepoPath(root, ".");
    expect(dot.toLowerCase()).toBe(path.resolve(root).toLowerCase());
  });

  test("rejects traversal", async () => {
    const root = await makeTempDir();
    await expect(resolveRepoPath(root, "../outside.txt")).rejects.toBeInstanceOf(PathAccessError);
    await expect(resolveRepoPath(root, "src/../../outside.txt")).rejects.toBeInstanceOf(PathAccessError);
    await expect(resolveRepoPath(root, "..\\outside.txt")).rejects.toBeInstanceOf(PathAccessError);
  });

  test("rejects sibling-prefix collisions", async () => {
    const base = await makeTempDir();
    const root = path.join(base, "Repo");
    const sibling = path.join(base, "Repo2");
    await mkdir(root, { recursive: true });
    await mkdir(sibling, { recursive: true });
    await writeFile(path.join(sibling, "secret.txt"), "x");

    // Directly crafting a path that would resolve under sibling via prefix trick is hard via resolve(),
    // but the jail must still reject any resolved path outside root. This checks the obvious case.
    await expect(resolveRepoPath(root, "../Repo2/secret.txt")).rejects.toBeInstanceOf(PathAccessError);

    // Ensure legitimate path inside root still works.
    await writeFile(path.join(root, "ok.txt"), "ok");
    const ok = await resolveRepoPath(root, "ok.txt");
    expect(ok.toLowerCase()).toBe(path.join(root, "ok.txt").toLowerCase());
  });

  test("rejects UNC/extended prefixes and ADS", async () => {
    const root = await makeTempDir();
    await expect(resolveRepoPath(root, "\\\\?\\C:\\Windows\\System32")).rejects.toBeInstanceOf(PathAccessError);
    await expect(resolveRepoPath(root, "\\\\.\\pipe\\foo")).rejects.toBeInstanceOf(PathAccessError);
    await expect(resolveRepoPath(root, "\\\\server\\share\\file.txt")).rejects.toBeInstanceOf(PathAccessError);
    await expect(resolveRepoPath(root, "file.txt:Zone.Identifier")).rejects.toBeInstanceOf(PathAccessError);
    await expect(resolveRepoPath(root, "C:\\temp\\x.txt")).rejects.toBeInstanceOf(PathAccessError);
  });

  test("uses case-folded comparison on Windows", async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, "Src"), { recursive: true });
    await writeFile(path.join(root, "Src", "File.TXT"), "ok");

    const resolved = await resolveRepoPath(root, "SRC/FILE.TXT");
    expect(normalizeForAssert(resolved)).toBe(normalizeForAssert(path.join(root, "Src", "File.TXT")));

    // Sibling-prefix check should be case-insensitive on Windows.
    const base = await makeTempDir();
    const repo = path.join(base, "repo");
    await mkdir(repo, { recursive: true });
    // A path that normalizes to same prefix string but different case must not escape.
    const inside = await resolveRepoPath(repo, "README.md".toUpperCase());
    expect(normalizeForAssert(inside).startsWith(normalizeForAssert(path.resolve(repo)))).toBe(true);
  });
});

function normalizeForAssert(p: string): string {
  const n = path.normalize(p);
  return process.platform === "win32" ? n.toLowerCase() : n;
}
