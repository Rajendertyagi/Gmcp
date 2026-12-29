import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { canonicalizePathSync, resolveRepoPath, toRepoRelative, PathAccessError } from "../src/security/paths.ts";
import { toRepoContext } from "../src/repos/registry.ts";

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

    const canonicalRoot = canonicalizePathSync(root);
    const resolved = await resolveRepoPath(root, "src/nested/file.txt");
    expect(resolved.toLowerCase()).toBe(path.join(canonicalRoot, "src", "nested", "file.txt").toLowerCase());

    const dot = await resolveRepoPath(root, ".");
    expect(dot.toLowerCase()).toBe(canonicalRoot.toLowerCase());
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
    expect(ok.toLowerCase()).toBe(path.join(canonicalizePathSync(root), "ok.txt").toLowerCase());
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
    expect(normalizeForAssert(resolved)).toBe(
      normalizeForAssert(path.join(canonicalizePathSync(root), "Src", "File.TXT")),
    );

    // Sibling-prefix check should be case-insensitive on Windows.
    const base = await makeTempDir();
    const repo = path.join(base, "repo");
    await mkdir(repo, { recursive: true });
    // A path that normalizes to same prefix string but different case must not escape.
    const inside = await resolveRepoPath(repo, "README.md".toUpperCase());
    expect(normalizeForAssert(inside).startsWith(normalizeForAssert(canonicalizePathSync(repo)))).toBe(true);
  });

  test("canonicalizes case differences, junctions, and Windows short-path aliases consistently", async () => {
    const base = await makeTempDir();
    const realRoot = path.join(base, "LongRepoDirectoryName");
    const outsideDir = path.join(base, "OutsideSecretDir");
    await mkdir(path.join(realRoot, "src"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(realRoot, "src", "index.ts"), "export const ok = true;\n");
    await writeFile(path.join(outsideDir, "secret.txt"), "secret");

    const canonicalRoot = canonicalizePathSync(realRoot);

    // 1. Case-mismatched root and non-existent nested target
    const lowerRoot = realRoot.toLowerCase();
    const ctxLower = toRepoContext(
      {
        id: "demo",
        name: "Demo",
        path: lowerRoot,
        enabled: true,
        profile: "standard",
        allowWrite: true,
        allowShell: false,
      },
      false,
    );
    expect(ctxLower.root).toBe(canonicalRoot);

    const existingAbs = await resolveRepoPath(lowerRoot, "src/index.ts");
    expect(toRepoRelative(lowerRoot, existingAbs).replaceAll("\\", "/")).toBe("src/index.ts");
    expect(toRepoRelative(realRoot, existingAbs).replaceAll("\\", "/")).toBe("src/index.ts");

    const futureAbs = await resolveRepoPath(lowerRoot, "newdir/sub/file.ts");
    expect(toRepoRelative(lowerRoot, futureAbs).replaceAll("\\", "/")).toBe("newdir/sub/file.ts");

    if (process.platform === "win32") {
      // 2. Junction alias pointing to the repo root
      const junctionRoot = path.join(base, "RepoJunctionAlias");
      await symlink(realRoot, junctionRoot, "junction");
      const ctxJunction = toRepoContext(
        {
          id: "junc",
          name: "Junction",
          path: junctionRoot,
          enabled: true,
          profile: "standard",
          allowWrite: true,
          allowShell: false,
        },
        false,
      );
      expect(ctxJunction.root).toBe(canonicalRoot);
      const viaJunction = await resolveRepoPath(junctionRoot, "src/index.ts");
      expect(toRepoRelative(junctionRoot, viaJunction).replaceAll("\\", "/")).toBe("src/index.ts");
      expect(toRepoRelative(realRoot, viaJunction).replaceAll("\\", "/")).toBe("src/index.ts");

      // 3. Escaping junction inside the repo MUST still be blocked
      const escapeLink = path.join(realRoot, "escape-link");
      await symlink(outsideDir, escapeLink, "junction");
      await expect(resolveRepoPath(realRoot, "escape-link/secret.txt")).rejects.toBeInstanceOf(PathAccessError);

      // 4. Windows 8.3 short-path alias (when 8.3 short names exist on the temp volume)
      const shortProc = Bun.spawnSync(
        [
          "powershell.exe",
          "-NoProfile",
          "-Command",
          `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${realRoot.replaceAll("'", "''")}').ShortPath`,
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          windowsHide: true,
        },
      );
      const shortRoot = new TextDecoder().decode(shortProc.stdout).trim();
      if (shortRoot && shortRoot.includes("~")) {
        expect(canonicalizePathSync(shortRoot)).toBe(canonicalRoot);
        const viaShort = await resolveRepoPath(shortRoot, "src/index.ts");
        expect(toRepoRelative(shortRoot, viaShort).replaceAll("\\", "/")).toBe("src/index.ts");
        const ctxShort = toRepoContext(
          {
            id: "short",
            name: "Short",
            path: shortRoot,
            enabled: true,
            profile: "standard",
            allowWrite: true,
            allowShell: false,
          },
          false,
        );
        expect(ctxShort.root).toBe(canonicalRoot);
      }
    }
  });
});

function normalizeForAssert(p: string): string {
  const n = path.normalize(p);
  return process.platform === "win32" ? n.toLowerCase() : n;
}
