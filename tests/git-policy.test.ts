import { describe, expect, test } from "bun:test";
import { DEFAULT_GIT_POLICY } from "../src/git/types.ts";
import { evaluateGitPolicy, isProtectedBranch, mergeGitPolicy } from "../src/git/policy.ts";

describe("git policy", () => {
  test("DEFAULT_GIT_POLICY preserves today's safe agent defaults", () => {
    expect(DEFAULT_GIT_POLICY.read).toBe("allow");
    expect(DEFAULT_GIT_POLICY.commit).toBe("allow");
    expect(DEFAULT_GIT_POLICY.localBranch).toBe("deny");
    expect(DEFAULT_GIT_POLICY.remoteSync).toBe("deny");
    expect(DEFAULT_GIT_POLICY.push).toBe("deny");
    expect(DEFAULT_GIT_POLICY.mergeAndDelete).toBe("deny");
    expect(DEFAULT_GIT_POLICY.protectedBranches).toEqual(["main", "master"]);
    expect(DEFAULT_GIT_POLICY.protectedPush).toBe("deny");
  });

  test("mergeGitPolicy combines global defaults with per-repo overrides without mutation", () => {
    const globalPolicy = mergeGitPolicy({ ...DEFAULT_GIT_POLICY, push: "ask" });
    const effective = mergeGitPolicy(globalPolicy, {
      localBranch: "allow",
      protectedBranches: ["main", "release/*"],
    });
    expect(effective.push).toBe("ask");
    expect(effective.localBranch).toBe("allow");
    expect(effective.protectedBranches).toEqual(["main", "release/*"]);
    expect(globalPolicy.localBranch).toBe("deny");
    expect(globalPolicy.protectedBranches).toEqual(["main", "master"]);
  });

  test("isProtectedBranch matches exact names, refs/heads, origin/, and prefix/* patterns", () => {
    const patterns = ["main", "master", "release/*"];
    expect(isProtectedBranch("main", patterns)).toBe(true);
    expect(isProtectedBranch("refs/heads/master", patterns)).toBe(true);
    expect(isProtectedBranch("origin/main", patterns)).toBe(true);
    expect(isProtectedBranch("release/v1.2", patterns)).toBe(true);
    expect(isProtectedBranch("feat/git-ui", patterns)).toBe(false);
    expect(isProtectedBranch(null, patterns)).toBe(false);
  });

  test("evaluateGitPolicy permanently denies force push and deleting protected branches", () => {
    const permissive = mergeGitPolicy({
      ...DEFAULT_GIT_POLICY,
      push: "allow",
      protectedPush: "allow",
      mergeAndDelete: "allow",
      protectedMergeAndDelete: "allow",
    });

    const forceRes = evaluateGitPolicy({
      policy: permissive,
      group: "push",
      targetBranch: "feat/test",
      isForcePush: true,
    });
    expect(forceRes.decision).toBe("deny");

    const delProtected = evaluateGitPolicy({
      policy: permissive,
      group: "mergeAndDelete",
      targetBranch: "main",
      isDeleteBranch: true,
    });
    expect(delProtected.decision).toBe("deny");
    expect(delProtected.isProtectedBranch).toBe(true);
  });

  test("evaluateGitPolicy applies protected branch overrides separately from feature branches", () => {
    const policy = mergeGitPolicy({
      ...DEFAULT_GIT_POLICY,
      commit: "allow",
      protectedCommit: "ask",
      push: "ask",
      protectedPush: "deny",
    });

    expect(
      evaluateGitPolicy({ policy, group: "commit", targetBranch: "feat/a" }).decision,
    ).toBe("allow");
    expect(
      evaluateGitPolicy({ policy, group: "commit", targetBranch: "main" }).decision,
    ).toBe("ask");
    expect(
      evaluateGitPolicy({ policy, group: "push", targetBranch: "feat/a" }).decision,
    ).toBe("ask");
    expect(
      evaluateGitPolicy({ policy, group: "push", targetBranch: "master" }).decision,
    ).toBe("deny");
  });
});
