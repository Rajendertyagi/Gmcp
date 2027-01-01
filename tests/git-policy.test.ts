import { describe, expect, test } from "bun:test";
import { DEFAULT_GIT_POLICY, gitPolicyPatchSchema, gitPolicySchema } from "../src/git/types.ts";
import { evaluateGitPolicy, isProtectedBranch, mergeGitPolicy } from "../src/git/policy.ts";

describe("git policy", () => {
  test("DEFAULT_GIT_POLICY preserves safe agent defaults including Batch 1 fields", () => {
    expect(DEFAULT_GIT_POLICY.read).toBe("allow");
    expect(DEFAULT_GIT_POLICY.commit).toBe("allow");
    expect(DEFAULT_GIT_POLICY.localBranch).toBe("deny");
    expect(DEFAULT_GIT_POLICY.remoteSync).toBe("deny");
    expect(DEFAULT_GIT_POLICY.push).toBe("allow");
    expect(DEFAULT_GIT_POLICY.mergeAndDelete).toBe("deny");
    expect(DEFAULT_GIT_POLICY.forcePush).toBe("deny");
    expect(DEFAULT_GIT_POLICY.protectedBranches).toEqual(["main", "master"]);
    expect(DEFAULT_GIT_POLICY.protectedPush).toBe("deny");
    expect(DEFAULT_GIT_POLICY.protectedDeleteBranch).toBe("deny");
    expect(DEFAULT_GIT_POLICY.runCmdGitPolicyMode).toBe("enforce");
  });

  test("backward compatibility: legacy config.json gitPolicy missing new fields parses with exact defaults", () => {
    const legacyGitPolicy = {
      read: "allow",
      commit: "allow",
      localBranch: "ask",
      remoteSync: "deny",
      push: "ask",
      mergeAndDelete: "deny",
      protectedBranches: ["main", "master"],
      protectedCommit: "allow",
      protectedPush: "deny",
      protectedMergeAndDelete: "deny",
      approvalTimeoutSec: 90,
    };
    const parsed = gitPolicySchema.parse(legacyGitPolicy);
    expect(parsed.forcePush).toBe("deny");
    expect(parsed.protectedDeleteBranch).toBe("deny");
    expect(parsed.runCmdGitPolicyMode).toBe("enforce");
    expect(parsed.approvalTimeoutSec).toBe(90);
    expect(parsed.push).toBe("ask");
  });

  test("mergeGitPolicy combines global defaults with per-repo overrides without mutation", () => {
    const globalPolicy = mergeGitPolicy({ ...DEFAULT_GIT_POLICY, push: "ask", forcePush: "deny" });
    const effective = mergeGitPolicy(globalPolicy, {
      localBranch: "allow",
      forcePush: "ask",
      protectedDeleteBranch: "ask",
      runCmdGitPolicyMode: "log-only",
      protectedBranches: ["main", "release/*"],
    });
    expect(effective.push).toBe("ask");
    expect(effective.localBranch).toBe("allow");
    expect(effective.forcePush).toBe("ask");
    expect(effective.protectedDeleteBranch).toBe("ask");
    expect(effective.runCmdGitPolicyMode).toBe("log-only");
    expect(effective.protectedBranches).toEqual(["main", "release/*"]);
    expect(globalPolicy.localBranch).toBe("deny");
    expect(globalPolicy.forcePush).toBe("deny");
    expect(globalPolicy.protectedDeleteBranch).toBe("deny");
    expect(globalPolicy.runCmdGitPolicyMode).toBe("enforce");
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

  test("evaluateGitPolicy respects configurable forcePush and protectedDeleteBranch decisions when base group permits", () => {
    for (const decision of ["allow", "ask", "deny"] as const) {
      const policy = mergeGitPolicy({
        ...DEFAULT_GIT_POLICY,
        push: "allow",
        protectedMergeAndDelete: "allow",
        forcePush: decision,
        protectedDeleteBranch: decision,
      });

      const forceRes = evaluateGitPolicy({
        policy,
        group: "push",
        targetBranch: "feat/test",
        isForcePush: true,
      });
      expect(forceRes.decision).toBe(decision);
      expect(forceRes.rule).toBe("forcePush");
      expect(forceRes.reason).toContain("policy.forcePush");

      const delProtected = evaluateGitPolicy({
        policy,
        group: "mergeAndDelete",
        targetBranch: "main",
        isDeleteBranch: true,
      });
      expect(delProtected.decision).toBe(decision);
      expect(delProtected.rule).toBe("protectedDeleteBranch");
      expect(delProtected.isProtectedBranch).toBe(true);
      expect(delProtected.reason).toContain("policy.protectedDeleteBranch");
    }
  });

  test("evaluateGitPolicy defaults deny force push and deleting protected branches even if push/merge are allowed", () => {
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

  test("permissive forcePush never bypasses stricter protectedPush or protectedDeleteBranch", () => {
    const denyProtectedPush = mergeGitPolicy({
      ...DEFAULT_GIT_POLICY,
      forcePush: "allow",
      protectedPush: "deny",
    });
    const forceToMain = evaluateGitPolicy({
      policy: denyProtectedPush,
      group: "push",
      targetBranch: "main",
      isForcePush: true,
    });
    expect(forceToMain.decision).toBe("deny");
    expect(forceToMain.rule).toBe("protectedPush");
    expect(forceToMain.isProtectedBranch).toBe(true);

    const askForceDenyProtectedPush = mergeGitPolicy({
      ...DEFAULT_GIT_POLICY,
      forcePush: "ask",
      protectedPush: "deny",
    });
    const askForceToMain = evaluateGitPolicy({
      policy: askForceDenyProtectedPush,
      group: "push",
      targetBranch: "main",
      isForcePush: true,
    });
    expect(askForceToMain.decision).toBe("deny");
    expect(askForceToMain.rule).toBe("protectedPush");

    const allowForceDenyProtectedDelete = mergeGitPolicy({
      ...DEFAULT_GIT_POLICY,
      forcePush: "allow",
      protectedPush: "allow",
      protectedDeleteBranch: "deny",
    });
    const forceDeleteMain = evaluateGitPolicy({
      policy: allowForceDenyProtectedDelete,
      group: "push",
      targetBranch: "main",
      isForcePush: true,
      isDeleteBranch: true,
    });
    expect(forceDeleteMain.decision).toBe("deny");
    expect(forceDeleteMain.rule).toBe("protectedDeleteBranch");
    expect(forceDeleteMain.isProtectedBranch).toBe(true);

    const allowDeleteDenyProtectedPush = mergeGitPolicy({
      ...DEFAULT_GIT_POLICY,
      protectedDeleteBranch: "allow",
      protectedPush: "deny",
    });
    const pushDeleteMain = evaluateGitPolicy({
      policy: allowDeleteDenyProtectedPush,
      group: "push",
      targetBranch: "main",
      isDeleteBranch: true,
    });
    expect(pushDeleteMain.decision).toBe("deny");
    expect(pushDeleteMain.rule).toBe("protectedPush");
  });

  test("cumulative precedence: forcePush: allow never bypasses push: deny or push: ask on unprotected branches", () => {
    const denyPushAllowForce = mergeGitPolicy({
      ...DEFAULT_GIT_POLICY,
      push: "deny",
      forcePush: "allow",
    });
    const resDeny = evaluateGitPolicy({
      policy: denyPushAllowForce,
      group: "push",
      targetBranch: "feat/test",
      isForcePush: true,
    });
    expect(resDeny.decision).toBe("deny");
    expect(resDeny.rule).toBe("push");

    const askPushAllowForce = mergeGitPolicy({
      ...DEFAULT_GIT_POLICY,
      push: "ask",
      forcePush: "allow",
    });
    const resAsk = evaluateGitPolicy({
      policy: askPushAllowForce,
      group: "push",
      targetBranch: "feat/test",
      isForcePush: true,
    });
    expect(resAsk.decision).toBe("ask");
    expect(resAsk.rule).toBe("push");
  });

  test("bulk push mayAffectProtectedBranch evaluates protectedPush even without explicit targetBranch", () => {
    const policy = mergeGitPolicy({
      ...DEFAULT_GIT_POLICY,
      push: "allow",
      protectedPush: "deny",
    });
    const res = evaluateGitPolicy({
      policy,
      group: "push",
      targetBranch: null,
      mayAffectProtectedBranch: true,
    });
    expect(res.decision).toBe("deny");
    expect(res.rule).toBe("protectedPush");
    expect(res.isProtectedBranch).toBe(true);
  });

  test("gitPolicyPatchSchema does not inject defaults for omitted fields under Zod 4", () => {
    const oneField = gitPolicyPatchSchema.parse({ push: "ask" });
    expect(oneField).toEqual({ push: "ask" });
    expect(Object.keys(oneField)).toEqual(["push"]);

    const emptyPatch = gitPolicyPatchSchema.parse({});
    expect(emptyPatch).toEqual({});
    expect(Object.keys(emptyPatch)).toEqual([]);
  });
});
