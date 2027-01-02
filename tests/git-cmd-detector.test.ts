import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectGitCommandsInShell, inspectGitCommandsInShell } from "../src/git/cmd-detector.ts";
import { GitApprovalQueue } from "../src/git/approvals.ts";
import { DEFAULT_GIT_POLICY, type GitPolicyConfig } from "../src/git/types.ts";
import { registerCmdTools } from "../src/mcp/tools/cmd.ts";
import { registerGitWriteTools } from "../src/mcp/tools/git.ts";
import { registerProcManageTools } from "../src/mcp/tools/proc.ts";
import type { ToolExecContext, ToolRegistrar } from "../src/mcp/tools/index.ts";
import type { ToolResult } from "../src/mcp/tools/shared.ts";
import type { AuditEntry, AuditLog } from "../src/security/audit.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { AppLimits, RepoContext } from "../src/types.ts";

describe("detectGitCommandsInShell", () => {
  test("detects git with global flags (-C, -c) and --force push", () => {
    const res = detectGitCommandsInShell("git -C sub/dir -c user.name=Bot push --force origin feat/x");
    expect(res).toHaveLength(1);
    expect(res[0]!.subcommand).toBe("push");
    expect(res[0]!.group).toBe("push");
    expect(res[0]!.isForcePush).toBe(true);
    expect(res[0]!.isDeleteBranch).toBe(false);
    expect(res[0]!.targetBranch).toBe("feat/x");
    expect(res[0]!.cwdOverride).toBe("sub/dir");
  });

  test("detects git push -f, --force-with-lease, and +refspec", () => {
    const a = detectGitCommandsInShell("git push -f");
    expect(a).toHaveLength(1);
    expect(a[0]!.group).toBe("push");
    expect(a[0]!.isForcePush).toBe(true);

    const b = detectGitCommandsInShell("git push --force-with-lease origin feat/a");
    expect(b).toHaveLength(1);
    expect(b[0]!.isForcePush).toBe(true);
    expect(b[0]!.targetBranch).toBe("feat/a");

    const c = detectGitCommandsInShell("git push origin +HEAD:main");
    expect(c).toHaveLength(1);
    expect(c[0]!.isForcePush).toBe(true);
    expect(c[0]!.targetBranch).toBe("main");
  });

  test("detects git branch -D main and multi-branch deletes", () => {
    const single = detectGitCommandsInShell("git branch -D main");
    expect(single).toHaveLength(1);
    expect(single[0]!.subcommand).toBe("branch");
    expect(single[0]!.group).toBe("mergeAndDelete");
    expect(single[0]!.isDeleteBranch).toBe(true);
    expect(single[0]!.targetBranch).toBe("main");

    const multi = detectGitCommandsInShell("git branch -D feat/a main");
    expect(multi).toHaveLength(2);
    expect(multi.map((m) => m.targetBranch)).toEqual(["feat/a", "main"]);
    expect(multi.every((m) => m.isDeleteBranch && m.group === "mergeAndDelete")).toBe(true);
  });

  test("detects chained commands across &&, ||, ;, |, and newlines", () => {
    const script = [
      "git status && git fetch origin",
      "git checkout -b feat/one || git branch -D main; git push -f origin feat/one | cat",
    ].join("\n");
    const res = detectGitCommandsInShell(script);
    expect(res.map((r) => `${r.subcommand}:${r.group}`)).toEqual([
      "status:read",
      "fetch:remoteSync",
      "checkout:localBranch",
      "branch:mergeAndDelete",
      "push:push",
    ]);
    expect(res[3]!.isDeleteBranch).toBe(true);
    expect(res[3]!.targetBranch).toBe("main");
    expect(res[4]!.isForcePush).toBe(true);
  });

  test("does not produce false positives for quoted git text in non-git commands", () => {
    expect(detectGitCommandsInShell('echo "git push --force"')).toEqual([]);
    expect(detectGitCommandsInShell("echo 'git branch -D main'")).toEqual([]);
    expect(detectGitCommandsInShell('rg "git push -f && git branch -D main" src/')).toEqual([]);
  });

  test("supports argv arrays including wrapped shell invocations", () => {
    const direct = detectGitCommandsInShell(["git", "-C", "repo", "push", "-f"]);
    expect(direct).toHaveLength(1);
    expect(direct[0]!.isForcePush).toBe(true);
    expect(direct[0]!.cwdOverride).toBe("repo");

    const wrapped = detectGitCommandsInShell(["pwsh", "-NoProfile", "-Command", "git status && git branch -D main"]);
    expect(wrapped).toHaveLength(2);
    expect(wrapped[1]!.isDeleteBranch).toBe(true);
    expect(wrapped[1]!.targetBranch).toBe("main");
  });

  test("distinguishes read-only git branch listing from branch creation", () => {
    const list = detectGitCommandsInShell("git branch --show-current");
    expect(list).toHaveLength(1);
    expect(list[0]!.group).toBe("read");

    const create = detectGitCommandsInShell("git branch feat/new");
    expect(create).toHaveLength(1);
    expect(create[0]!.group).toBe("localBranch");
    expect(create[0]!.targetBranch).toBe("feat/new");
  });

  test("handles git push --repo <remote> and --repo=<remote> without dropping first refspec", () => {
    const splitForm = detectGitCommandsInShell("git push --repo origin +HEAD:main");
    expect(splitForm).toHaveLength(1);
    expect(splitForm[0]!.isForcePush).toBe(true);
    expect(splitForm[0]!.isDeleteBranch).toBe(false);
    expect(splitForm[0]!.targetBranch).toBe("main");

    const equalsForm = detectGitCommandsInShell("git push --repo=origin :main");
    expect(equalsForm).toHaveLength(1);
    expect(equalsForm[0]!.isForcePush).toBe(false);
    expect(equalsForm[0]!.isDeleteBranch).toBe(true);
    expect(equalsForm[0]!.targetBranch).toBe("main");
  });

  test("unwraps wrapped shell invocations passed as command strings (bounded depth)", () => {
    const pwshStr = detectGitCommandsInShell('pwsh -Command "git push --force"');
    expect(pwshStr).toHaveLength(1);
    expect(pwshStr[0]!.subcommand).toBe("push");
    expect(pwshStr[0]!.isForcePush).toBe(true);

    const shStr = detectGitCommandsInShell('sh -c "git branch -D main"');
    expect(shStr).toHaveLength(1);
    expect(shStr[0]!.subcommand).toBe("branch");
    expect(shStr[0]!.isDeleteBranch).toBe(true);
    expect(shStr[0]!.targetBranch).toBe("main");

    const chained = detectGitCommandsInShell('echo ok && sh -c "git push --force origin feat/x"');
    expect(chained).toHaveLength(1);
    expect(chained[0]!.isForcePush).toBe(true);
    expect(chained[0]!.targetBranch).toBe("feat/x");

    const envWrapped = detectGitCommandsInShell('env bash -c "git push --force"');
    expect(envWrapped).toHaveLength(1);
    expect(envWrapped[0]!.isForcePush).toBe(true);

    const envFlagsWrapped = detectGitCommandsInShell(
      'FOO=1 env -i -u HOME bash -c "git branch -D main"',
    );
    expect(envFlagsWrapped).toHaveLength(1);
    expect(envFlagsWrapped[0]!.isDeleteBranch).toBe(true);
    expect(envFlagsWrapped[0]!.targetBranch).toBe("main");
  });

  test("models bulk push flags (--all, --mirror, --prune) as protected-branch-affecting", () => {
    const allPush = detectGitCommandsInShell("git push --all origin");
    expect(allPush).toHaveLength(1);
    expect(allPush[0]!.mayAffectProtectedBranch).toBe(true);
    expect(allPush[0]!.isForcePush).toBe(false);
    expect(allPush[0]!.isDeleteBranch).toBe(false);

    const mirrorPush = detectGitCommandsInShell("git push --mirror origin");
    expect(mirrorPush).toHaveLength(1);
    expect(mirrorPush[0]!.mayAffectProtectedBranch).toBe(true);
    expect(mirrorPush[0]!.isForcePush).toBe(true);
    expect(mirrorPush[0]!.isDeleteBranch).toBe(true);

    const prunePush = detectGitCommandsInShell("git push --prune origin");
    expect(prunePush).toHaveLength(1);
    expect(prunePush[0]!.mayAffectProtectedBranch).toBe(true);
    expect(prunePush[0]!.isDeleteBranch).toBe(true);
  });

  test("reports uninspectable when nested shell depth exceeds MAX_SHELL_UNWRAP_DEPTH", () => {
    const deep = [
      "sh",
      "-c",
      `sh -c "sh -c 'sh -c \\"git push --force\\"'"`,
    ];
    const inspection = inspectGitCommandsInShell(deep);
    expect(inspection.uninspectable.length).toBeGreaterThan(0);
    expect(inspection.uninspectable[0]!.reason).toContain("maximum inspection depth");
  });

  test("models wildcard refspecs and inline -c push configs as protected-branch-affecting", () => {
    const wild = detectGitCommandsInShell("git push origin 'refs/heads/*:refs/heads/*'");
    expect(wild).toHaveLength(1);
    expect(wild[0]!.mayAffectProtectedBranch).toBe(true);
    expect(wild[0]!.isForcePush).toBe(false);

    const wildForce = detectGitCommandsInShell("git push origin '+refs/heads/*:refs/heads/*'");
    expect(wildForce).toHaveLength(1);
    expect(wildForce[0]!.mayAffectProtectedBranch).toBe(true);
    expect(wildForce[0]!.isForcePush).toBe(true);

    const wildDel = detectGitCommandsInShell("git push origin ':refs/heads/*'");
    expect(wildDel).toHaveLength(1);
    expect(wildDel[0]!.mayAffectProtectedBranch).toBe(true);
    expect(wildDel[0]!.isDeleteBranch).toBe(true);

    const matchingCfg = detectGitCommandsInShell("git -c push.default=matching push");
    expect(matchingCfg).toHaveLength(1);
    expect(matchingCfg[0]!.mayAffectProtectedBranch).toBe(true);

    const mirrorCfg = detectGitCommandsInShell("git -c remote.origin.mirror=true push");
    expect(mirrorCfg).toHaveLength(1);
    expect(mirrorCfg[0]!.mayAffectProtectedBranch).toBe(true);
    expect(mirrorCfg[0]!.isForcePush).toBe(true);
    expect(mirrorCfg[0]!.isDeleteBranch).toBe(true);

    const pushRefCfg = detectGitCommandsInShell("git -c remote.origin.push=+HEAD:main push");
    expect(pushRefCfg).toHaveLength(1);
    expect(pushRefCfg[0]!.isForcePush).toBe(true);
    expect(pushRefCfg[0]!.targetBranch).toBe("main");

    // Force-delete refspec +:main must set both isForcePush and isDeleteBranch
    const forceDelete = detectGitCommandsInShell("git push origin +:main");
    expect(forceDelete).toHaveLength(1);
    expect(forceDelete[0]!.isForcePush).toBe(true);
    expect(forceDelete[0]!.isDeleteBranch).toBe(true);
    expect(forceDelete[0]!.targetBranch).toBe("main");

    // Dotted remote names in inline -c push config
    const dottedMirror = detectGitCommandsInShell("git -c remote.my.origin.mirror=true push my.origin");
    expect(dottedMirror).toHaveLength(1);
    expect(dottedMirror[0]!.mayAffectProtectedBranch).toBe(true);
    expect(dottedMirror[0]!.isForcePush).toBe(true);
    expect(dottedMirror[0]!.isDeleteBranch).toBe(true);

    // Matching push refspecs `:` and `+:` affect all matching branches (including protected)
    const matchingRef = detectGitCommandsInShell("git push origin :");
    expect(matchingRef).toHaveLength(1);
    expect(matchingRef[0]!.mayAffectProtectedBranch).toBe(true);
    expect(matchingRef[0]!.isForcePush).toBe(false);
    expect(matchingRef[0]!.isDeleteBranch).toBe(false);

    const forceMatchingRef = detectGitCommandsInShell("git push origin +:");
    expect(forceMatchingRef).toHaveLength(1);
    expect(forceMatchingRef[0]!.mayAffectProtectedBranch).toBe(true);
    expect(forceMatchingRef[0]!.isForcePush).toBe(true);
    expect(forceMatchingRef[0]!.isDeleteBranch).toBe(false);

    // Symbolic HEAD / @ targets stay unresolved so callers resolve the real checked-out branch
    for (const ref of ["HEAD", "+HEAD", "@", "+@", "HEAD:HEAD"]) {
      const sym = detectGitCommandsInShell(`git push origin ${ref}`);
      expect(sym).toHaveLength(1);
      expect(sym[0]!.targetBranch).toBeUndefined();
      expect(sym[0]!.isForcePush).toBe(ref.startsWith("+"));
    }
  });

  test("unwraps env -S / --split-string payloads (including bundled flags and inner env options) and fails closed", () => {
    const envS = detectGitCommandsInShell(`env -S 'bash -c "git push --force origin feat/x"'`);
    expect(envS).toHaveLength(1);
    expect(envS[0]!.isForcePush).toBe(true);
    expect(envS[0]!.targetBranch).toBe("feat/x");

    const envBundled = inspectGitCommandsInShell(["env", "-iS", "bash -c 'git push --force'"]);
    expect(envBundled.commands).toHaveLength(1);
    expect(envBundled.commands[0]!.isForcePush).toBe(true);

    const envInnerFlags = inspectGitCommandsInShell(["env", "-S", "-i bash -c 'git push --force'"]);
    expect(envInnerFlags.commands).toHaveLength(1);
    expect(envInnerFlags.commands[0]!.isForcePush).toBe(true);

    const envBundledUnset = inspectGitCommandsInShell(["env", "-iu", "HOME", "bash", "-c", "git push --force"]);
    expect(envBundledUnset.commands).toHaveLength(1);
    expect(envBundledUnset.commands[0]!.isForcePush).toBe(true);

    const envSplitEq = detectGitCommandsInShell(`env --split-string='git branch -D main'`);
    expect(envSplitEq).toHaveLength(1);
    expect(envSplitEq[0]!.isDeleteBranch).toBe(true);
    expect(envSplitEq[0]!.targetBranch).toBe("main");

    const envSTrailing = detectGitCommandsInShell(`env -S 'bash -c' 'git push --force origin feat/y'`);
    expect(envSTrailing).toHaveLength(1);
    expect(envSTrailing[0]!.isForcePush).toBe(true);
    expect(envSTrailing[0]!.targetBranch).toBe("feat/y");

    const envSEmpty = inspectGitCommandsInShell(`env -S ""`);
    expect(envSEmpty.uninspectable.length).toBeGreaterThan(0);

    const envSDeep = inspectGitCommandsInShell([
      "env",
      "-S",
      `env -S "env -S 'env -S \\"git push --force\\"'"`,
    ]);
    expect(envSDeep.uninspectable.length).toBeGreaterThan(0);
  });
});

describe("run_cmd unified git policy integration", () => {
  let tempDir: string;
  let auditEntries: AuditEntry[];
  let approvals: GitApprovalQueue;

  const limits: AppLimits = {
    ...DEFAULT_CONFIG.limits,
    maxJsonBodyBytes: 2_097_152,
    maxToolArgBytes: 262_144,
    maxFileReadBytes: 1_048_576,
    maxFileWriteBytes: 1_048_576,
    maxCmdOutputBytes: 49_152,
    maxLogTailBytes: 131_072,
    maxAuditFileBytes: 10_485_760,
    maxConcurrentCmdPerRepo: 2,
    requestTimeoutMs: 30_000,
    cmdTimeoutMs: 10_000,
    eventRetentionDays: 14,
    eventMaxItemsPerRepo: 1_000,
    eventInitialPageSize: 200,
    eventTotalByteBudgetMb: 50,
    eventMaxOutputChars: 16_384,
    eventMaxDiffChars: 32_768,
    statefulSessionIdleMinutes: 30,
  };

  function createHarness(
    policy: GitPolicyConfig,
    opts?: { getGitPolicy?: (queue: GitApprovalQueue) => Promise<GitPolicyConfig> | GitPolicyConfig },
  ) {
    auditEntries = [];
    approvals = new GitApprovalQueue();
    let runCmdHandler: ((args: Record<string, unknown>) => Promise<ToolResult>) | null = null;

    const registerTool = ((name: string, _meta: unknown, handler: unknown) => {
      if (name === "run_cmd") {
        runCmdHandler = handler as (args: Record<string, unknown>) => Promise<ToolResult>;
      }
      return {};
    }) as unknown as ToolRegistrar;

    const ctx: RepoContext = {
      repoId: "test-repo",
      repoName: "Test Repo",
      root: tempDir,
      profile: "power",
      readOnly: false,
      allowWrite: true,
      allowShell: true,
    };

    const fakeAudit = {
      append: async (entry: AuditEntry) => {
        auditEntries.push(entry);
      },
    } as unknown as AuditLog;

    const exec: ToolExecContext = {
      requestId: "req-test-1",
      audit: fakeAudit,
      gitPolicy: policy,
      ...(opts?.getGitPolicy
        ? { getGitPolicy: () => opts.getGitPolicy!(approvals) }
        : {}),
      gitApprovals: approvals,
    };

    registerCmdTools(registerTool, ctx, limits, exec);
    if (!runCmdHandler) throw new Error("run_cmd not registered");
    return {
      runCmd: runCmdHandler as (args: Record<string, unknown>) => Promise<ToolResult>,
      approvals,
      getAuditEntries: () => auditEntries,
    };
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "gmcp-cmd-git-policy-"));
  });

  afterEach(() => {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore transient Windows handle cleanup
    }
  });

  async function waitForPending(queue: GitApprovalQueue, repoId: string, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const list = queue.listPending(repoId);
      if (list.length > 0) return list;
      await Bun.sleep(15);
    }
    return queue.listPending(repoId);
  }

  test("enforce + deny blocks git push --force with clear policy rule error", async () => {
    const { runCmd, getAuditEntries } = createHarness({
      ...DEFAULT_GIT_POLICY,
      forcePush: "deny",
      runCmdGitPolicyMode: "enforce",
    });

    const res = await runCmd({ command: "git push --force origin feat/x" });
    expect(res.isError).toBe(true);
    const body = JSON.parse((res.content[0] as { text: string }).text) as {
      ok: boolean;
      policyBlocked: boolean;
      rule: string;
      error: string;
    };
    expect(body.ok).toBe(false);
    expect(body.policyBlocked).toBe(true);
    expect(body.rule).toBe("forcePush");
    expect(body.error).toContain("policy.forcePush");
    expect(getAuditEntries().some((e) => e.tool === "run_cmd" && e.ok === false)).toBe(true);
  });

  test("enforce + deny blocks git branch -D main with policy.protectedDeleteBranch", async () => {
    const { runCmd } = createHarness({
      ...DEFAULT_GIT_POLICY,
      protectedDeleteBranch: "deny",
      runCmdGitPolicyMode: "enforce",
    });

    const res = await runCmd({ command: "git branch -D main" });
    expect(res.isError).toBe(true);
    const body = JSON.parse((res.content[0] as { text: string }).text) as {
      policyBlocked: boolean;
      rule: string;
      error: string;
    };
    expect(body.policyBlocked).toBe(true);
    expect(body.rule).toBe("protectedDeleteBranch");
    expect(body.error).toContain("policy.protectedDeleteBranch");
  });

  test("enforce + ask routes through GitApprovalQueue and supports approve + reject", async () => {
    // Rejection case
    const hReject = createHarness({
      ...DEFAULT_GIT_POLICY,
      push: "allow",
      forcePush: "ask",
      runCmdGitPolicyMode: "enforce",
    });
    const pendingReject = hReject.runCmd({ command: "git push --force origin feat/x" });
    const pendingList1 = await waitForPending(hReject.approvals, "test-repo");
    expect(pendingList1).toHaveLength(1);
    expect(pendingList1[0]!.group).toBe("push");
    hReject.approvals.reject(pendingList1[0]!.id);
    const rejectRes = await pendingReject;
    expect(rejectRes.isError).toBe(true);
    const rejectBody = JSON.parse((rejectRes.content[0] as { text: string }).text) as {
      approvalStatus: string;
    };
    expect(rejectBody.approvalStatus).toBe("rejected");

    // Approval case (runs git push -f in non-git tempDir after human approval)
    const hApprove = createHarness({
      ...DEFAULT_GIT_POLICY,
      push: "allow",
      forcePush: "ask",
      runCmdGitPolicyMode: "enforce",
    });
    const pendingApprove = hApprove.runCmd({ command: "git push -f" });
    const pendingList2 = await waitForPending(hApprove.approvals, "test-repo");
    expect(pendingList2).toHaveLength(1);
    await hApprove.approvals.approve(pendingList2[0]!.id);
    const approveRes = await pendingApprove;
    const approveBody = JSON.parse((approveRes.content[0] as { text: string }).text) as {
      status: string;
    };
    // Command actually ran (even though tempDir is not a git repo, status is "exited")
    expect(approveBody.status).toBe("exited");
    expect(
      hApprove.getAuditEntries().some((e) => e.event === "git_policy_risky_action" && e.tool === "run_cmd"),
    ).toBe(true);
  });

  test("enforce + allow permits forcePush and logs git_policy_risky_action with actual execution ok status", async () => {
    const { runCmd, getAuditEntries } = createHarness({
      ...DEFAULT_GIT_POLICY,
      push: "allow",
      forcePush: "allow",
      runCmdGitPolicyMode: "enforce",
    });

    const res = await runCmd({ command: "git push --force" });
    const body = JSON.parse((res.content[0] as { text: string }).text) as { status: string };
    expect(body.status).toBe("exited");
    const riskyEntry = getAuditEntries().find(
      (e) => e.event === "git_policy_risky_action" && e.tool === "run_cmd",
    );
    expect(riskyEntry).toBeDefined();
    // tempDir is not a git repo, so command exits non-zero (res.isError === true) -> ok must be false
    expect(riskyEntry!.ok).toBe(false);
  });

  test("log-only mode allows execution and writes git_policy_warning audit entry", async () => {
    const { runCmd, getAuditEntries } = createHarness({
      ...DEFAULT_GIT_POLICY,
      forcePush: "deny",
      runCmdGitPolicyMode: "log-only",
    });

    const res = await runCmd({ command: "git push --force" });
    const body = JSON.parse((res.content[0] as { text: string }).text) as { status: string };
    expect(body.status).toBe("exited");
    expect(
      getAuditEntries().some((e) => e.event === "git_policy_warning" && e.tool === "run_cmd"),
    ).toBe(true);
  });

  test("off mode skips git policy evaluation and warning logs", async () => {
    const { runCmd, getAuditEntries } = createHarness({
      ...DEFAULT_GIT_POLICY,
      forcePush: "deny",
      runCmdGitPolicyMode: "off",
    });

    const res = await runCmd({ command: "git push --force" });
    const body = JSON.parse((res.content[0] as { text: string }).text) as { status: string };
    expect(body.status).toBe("exited");
    expect(getAuditEntries().some((e) => e.event === "git_policy_warning")).toBe(false);
    expect(getAuditEntries().some((e) => e.event === "git_policy_risky_action")).toBe(false);
  });

  test('quoted non-git echo "git push --force" runs cleanly under enforce + deny', async () => {
    const { runCmd } = createHarness({
      ...DEFAULT_GIT_POLICY,
      forcePush: "deny",
      runCmdGitPolicyMode: "enforce",
    });

    const res = await runCmd({ command: 'echo "git push --force"' });
    expect(res.isError).toBeUndefined();
    const body = JSON.parse((res.content[0] as { text: string }).text) as {
      ok: boolean;
      stdout: string;
    };
    expect(body.ok).toBe(true);
    expect(body.stdout).toContain("git push --force");
  });

  test("multi-ask chained command surfaces highest-risk rule (forcePush over push) in approval summary", async () => {
    const { runCmd, approvals } = createHarness({
      ...DEFAULT_GIT_POLICY,
      push: "ask",
      forcePush: "ask",
      runCmdGitPolicyMode: "enforce",
    });

    const pending = runCmd({ command: "git push origin feat/a && git push --force origin feat/b" });
    const list = await waitForPending(approvals, "test-repo");
    expect(list).toHaveLength(1);
    expect(list[0]!.summary).toContain("forcePush");
    expect(list[0]!.summary).toContain("push");
    expect((list[0]!.details as { rule: string }).rule).toBe("forcePush");
    expect((list[0]!.details as { rules: string[] }).rules).toEqual(["forcePush", "push"]);
    approvals.reject(list[0]!.id);
    const res = await pending;
    expect(res.isError).toBe(true);
    const body = JSON.parse((res.content[0] as { text: string }).text) as { rule: string };
    expect(body.rule).toBe("forcePush");
  });

  test("enforce blocks bulk pushes (--all, --mirror, --prune), env-wrapped shells, and uninspectable depth", async () => {
    const hAll = createHarness({
      ...DEFAULT_GIT_POLICY,
      push: "allow",
      protectedPush: "deny",
      runCmdGitPolicyMode: "enforce",
    });
    const resAll = await hAll.runCmd({ command: "git push --all origin" });
    expect(resAll.isError).toBe(true);
    expect(JSON.parse((resAll.content[0] as { text: string }).text).rule).toBe("protectedPush");

    const hMirror = createHarness({
      ...DEFAULT_GIT_POLICY,
      push: "allow",
      protectedPush: "allow",
      forcePush: "deny",
      runCmdGitPolicyMode: "enforce",
    });
    const resMirror = await hMirror.runCmd({ command: "git push --mirror origin" });
    expect(resMirror.isError).toBe(true);
    expect(JSON.parse((resMirror.content[0] as { text: string }).text).rule).toBe("forcePush");

    const hPrune = createHarness({
      ...DEFAULT_GIT_POLICY,
      push: "allow",
      protectedPush: "allow",
      protectedDeleteBranch: "deny",
      runCmdGitPolicyMode: "enforce",
    });
    const resPrune = await hPrune.runCmd({ command: "git push --prune origin" });
    expect(resPrune.isError).toBe(true);
    expect(JSON.parse((resPrune.content[0] as { text: string }).text).rule).toBe("protectedDeleteBranch");

    const resEnv = await hMirror.runCmd({ command: 'env bash -c "git push --force origin feat/x"' });
    expect(resEnv.isError).toBe(true);
    expect(JSON.parse((resEnv.content[0] as { text: string }).text).rule).toBe("forcePush");

    const resDeep = await hAll.runCmd({
      cmd: ["sh", "-c", `sh -c "sh -c 'sh -c \\"git push --force\\"'"`],
    });
    expect(resDeep.isError).toBe(true);
    const deepBody = JSON.parse((resDeep.content[0] as { text: string }).text) as {
      policyBlocked: boolean;
      uninspectable: boolean;
    };
    expect(deepBody.policyBlocked).toBe(true);
    expect(deepBody.uninspectable).toBe(true);
  });

  test("enforce inspects repo git config (push.default=matching, remote.mirror, remote.push) on bare git push", async () => {
    // Initialize a real git repo checked out on an unprotected branch feat/x
    const git = (args: string[]) => {
      const r = Bun.spawnSync(["git", ...args], { cwd: tempDir, stdout: "pipe", stderr: "pipe" });
      expect(r.exitCode).toBe(0);
    };
    git(["init", "-b", "feat/x"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);

    // 1. push.default=matching -> protectedPush
    git(["config", "push.default", "matching"]);
    const hMatching = createHarness({
      ...DEFAULT_GIT_POLICY,
      push: "allow",
      protectedPush: "deny",
      runCmdGitPolicyMode: "enforce",
    });
    const resMatching = await hMatching.runCmd({ command: "git push" });
    expect(resMatching.isError).toBe(true);
    expect(JSON.parse((resMatching.content[0] as { text: string }).text).rule).toBe("protectedPush");
    git(["config", "--unset", "push.default"]);

    // 2. remote.origin.mirror=true -> forcePush + protectedDeleteBranch + protectedPush
    git(["config", "remote.origin.mirror", "true"]);
    const hMirror = createHarness({
      ...DEFAULT_GIT_POLICY,
      push: "allow",
      protectedPush: "allow",
      forcePush: "deny",
      runCmdGitPolicyMode: "enforce",
    });
    const resMirror = await hMirror.runCmd({ command: "git push" });
    expect(resMirror.isError).toBe(true);
    expect(JSON.parse((resMirror.content[0] as { text: string }).text).rule).toBe("forcePush");
    git(["config", "--unset", "remote.origin.mirror"]);

    // 3. remote.origin.push=HEAD:refs/heads/main -> protectedPush
    git(["config", "remote.origin.push", "HEAD:refs/heads/main"]);
    const resPushCfg = await hMatching.runCmd({ command: "git push" });
    expect(resPushCfg.isError).toBe(true);
    expect(JSON.parse((resPushCfg.content[0] as { text: string }).text).rule).toBe("protectedPush");

    // 4. Dotted remote name remote.github.com.push=HEAD:refs/heads/main -> protectedPush
    git(["config", "remote.github.com.push", "HEAD:refs/heads/main"]);
    const resDotted = await hMatching.runCmd({ command: "git push github.com" });
    expect(resDotted.isError).toBe(true);
    expect(JSON.parse((resDotted.content[0] as { text: string }).text).rule).toBe("protectedPush");
  });

  test("enforce blocks env -S / -iS wrapped git commands, +:main force-delete, and empty env -S", async () => {
    const h = createHarness({
      ...DEFAULT_GIT_POLICY,
      push: "allow",
      forcePush: "deny",
      runCmdGitPolicyMode: "enforce",
    });

    const resEnvS = await h.runCmd({ command: `env -S 'bash -c "git push --force origin feat/x"'` });
    expect(resEnvS.isError).toBe(true);
    expect(JSON.parse((resEnvS.content[0] as { text: string }).text).rule).toBe("forcePush");

    const resEnvBundled = await h.runCmd({ cmd: ["env", "-iS", "bash -c 'git push --force'"] });
    expect(resEnvBundled.isError).toBe(true);
    expect(JSON.parse((resEnvBundled.content[0] as { text: string }).text).rule).toBe("forcePush");

    const resEnvInner = await h.runCmd({ cmd: ["env", "-S", "-i bash -c 'git push --force'"] });
    expect(resEnvInner.isError).toBe(true);
    expect(JSON.parse((resEnvInner.content[0] as { text: string }).text).rule).toBe("forcePush");

    const hDel = createHarness({
      ...DEFAULT_GIT_POLICY,
      push: "allow",
      protectedPush: "allow",
      forcePush: "allow",
      protectedDeleteBranch: "deny",
      runCmdGitPolicyMode: "enforce",
    });
    const resForceDel = await hDel.runCmd({ command: "git push origin +:main" });
    expect(resForceDel.isError).toBe(true);
    expect(JSON.parse((resForceDel.content[0] as { text: string }).text).rule).toBe("protectedDeleteBranch");

    const resEmpty = await h.runCmd({ command: `env -S ""` });
    expect(resEmpty.isError).toBe(true);
    const emptyBody = JSON.parse((resEmpty.content[0] as { text: string }).text) as {
      policyBlocked: boolean;
      uninspectable: boolean;
    };
    expect(emptyBody.policyBlocked).toBe(true);
    expect(emptyBody.uninspectable).toBe(true);
  });

  test("policy invalidation during async policy lookup prevents stale approval from being queued", async () => {
    const policy: GitPolicyConfig = {
      ...DEFAULT_GIT_POLICY,
      push: "ask",
      runCmdGitPolicyMode: "enforce",
    };
    const { runCmd, approvals: queue } = createHarness(policy, {
      getGitPolicy: async (q) => {
        // Simulate an admin policy update invalidating pending approvals before requestApproval() runs
        q.invalidatePending("Admin updated policy", "test-repo");
        return policy;
      },
    });

    const res = await runCmd({ command: "git push origin feat/x" });
    expect(res.isError).toBe(true);
    const body = JSON.parse((res.content[0] as { text: string }).text) as {
      approvalStatus: string;
      error: string;
    };
    expect(body.approvalStatus).toBe("rejected");
    expect(body.error).toContain("policy changed");
    expect(queue.listPending("test-repo")).toHaveLength(0);
  });

  test("enforce blocks matching push refspecs (: and +:) even on unprotected branch", async () => {
    const git = (args: string[]) => {
      const r = Bun.spawnSync(["git", ...args], { cwd: tempDir, stdout: "pipe", stderr: "pipe" });
      expect(r.exitCode).toBe(0);
    };
    git(["init", "-b", "feat/x"]);

    const h = createHarness({
      ...DEFAULT_GIT_POLICY,
      push: "allow",
      protectedPush: "deny",
      forcePush: "allow",
      runCmdGitPolicyMode: "enforce",
    });
    const resColon = await h.runCmd({ command: "git push origin :" });
    expect(resColon.isError).toBe(true);
    expect(JSON.parse((resColon.content[0] as { text: string }).text).rule).toBe("protectedPush");

    const hForce = createHarness({
      ...DEFAULT_GIT_POLICY,
      push: "allow",
      protectedPush: "allow",
      forcePush: "deny",
      runCmdGitPolicyMode: "enforce",
    });
    const resForceColon = await hForce.runCmd({ command: "git push origin +:" });
    expect(resForceColon.isError).toBe(true);
    expect(JSON.parse((resForceColon.content[0] as { text: string }).text).rule).toBe("forcePush");
  });

  test("run_cmd approval aborts if HEAD branch changes while waiting for approval", async () => {
    const git = (args: string[]) => {
      const r = Bun.spawnSync(["git", ...args], { cwd: tempDir, stdout: "pipe", stderr: "pipe" });
      expect(r.exitCode).toBe(0);
    };
    git(["init", "-b", "feat/x"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    await Bun.write(join(tempDir, "a.txt"), "hello\n");
    git(["add", "a.txt"]);
    git(["commit", "-m", "init"]);
    git(["branch", "main"]);

    const { runCmd, approvals: queue } = createHarness({
      ...DEFAULT_GIT_POLICY,
      push: "ask",
      protectedPush: "deny",
      runCmdGitPolicyMode: "enforce",
    });

    const pending = runCmd({ command: "git push" });
    const list = await waitForPending(queue, "test-repo");
    expect(list).toHaveLength(1);
    expect(list[0]!.targetBranch).toBe("feat/x");

    git(["checkout", "main"]);

    await queue.approve(list[0]!.id);
    const res = await pending;
    expect(res.isError).toBe(true);
    const body = JSON.parse((res.content[0] as { text: string }).text) as {
      approvalStatus: string;
      error: string;
    };
    expect(body.approvalStatus).toBe("failed");
    expect(body.error).toContain("Repository branch changed");
  });

  test("proc_manage enforces Git policy on both action=start and action=input", async () => {
    let procManageHandler: ((args: Record<string, unknown>) => Promise<ToolResult>) | null = null;
    const registerTool = ((name: string, _meta: unknown, handler: unknown) => {
      if (name === "proc_manage") {
        procManageHandler = handler as (args: Record<string, unknown>) => Promise<ToolResult>;
      }
      return {};
    }) as unknown as ToolRegistrar;
    const ctx: RepoContext = {
      repoId: "test-repo",
      repoName: "Test Repo",
      root: tempDir,
      profile: "power",
      readOnly: false,
      allowWrite: true,
      allowShell: true,
    };
    const localApprovals = new GitApprovalQueue();
    const exec: ToolExecContext = {
      requestId: "req-proc-1",
      gitPolicy: {
        ...DEFAULT_GIT_POLICY,
        push: "allow",
        forcePush: "deny",
        runCmdGitPolicyMode: "enforce",
      },
      gitApprovals: localApprovals,
    };
    registerProcManageTools(registerTool, ctx, limits, exec);
    if (!procManageHandler) throw new Error("proc_manage not registered");
    const procManage = procManageHandler as (args: Record<string, unknown>) => Promise<ToolResult>;

    const startBlocked = await procManage({ action: "start", cmd: ["git", "push", "--force"] });
    expect(startBlocked.isError).toBe(true);
    expect(JSON.parse((startBlocked.content[0] as { text: string }).text).rule).toBe("forcePush");

    const started = await procManage({
      action: "start",
      cmd: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
    });
    expect(started.isError).toBeUndefined();
    const procId = (JSON.parse((started.content[0] as { text: string }).text) as { processId: string }).processId;
    try {
      const inputBlocked = await procManage({
        action: "input",
        processId: procId,
        input: "git push --force origin feat/x",
      });
      expect(inputBlocked.isError).toBe(true);
      expect(JSON.parse((inputBlocked.content[0] as { text: string }).text).rule).toBe("forcePush");

      // Chunked stdin split across appendNewline:false calls must still be caught
      const chunk1 = await procManage({
        action: "input",
        processId: procId,
        input: "git push ",
        appendNewline: false,
      });
      expect(chunk1.isError).toBeUndefined();
      const chunk2 = await procManage({
        action: "input",
        processId: procId,
        input: "--force origin feat/x",
        appendNewline: true,
      });
      expect(chunk2.isError).toBe(true);
      expect(JSON.parse((chunk2.content[0] as { text: string }).text).rule).toBe("forcePush");
    } finally {
      await procManage({ action: "stop", processId: procId });
      localApprovals.dispose();
    }
  });

  test("enforce resolves symbolic HEAD / @ push refspecs against checked-out protected branch", async () => {
    const git = (args: string[]) => {
      const r = Bun.spawnSync(["git", ...args], { cwd: tempDir, stdout: "pipe", stderr: "pipe" });
      expect(r.exitCode).toBe(0);
    };
    git(["init", "-b", "main"]);

    const h = createHarness({
      ...DEFAULT_GIT_POLICY,
      push: "allow",
      protectedPush: "deny",
      runCmdGitPolicyMode: "enforce",
    });
    const resHead = await h.runCmd({ command: "git push origin HEAD" });
    expect(resHead.isError).toBe(true);
    expect(JSON.parse((resHead.content[0] as { text: string }).text).rule).toBe("protectedPush");

    const resAt = await h.runCmd({ command: "git push origin @" });
    expect(resAt.isError).toBe(true);
    expect(JSON.parse((resAt.content[0] as { text: string }).text).rule).toBe("protectedPush");
  });

  test("proc_manage action=restart re-evaluates tightened Git policy", async () => {
    let currentPolicy: GitPolicyConfig = {
      ...DEFAULT_GIT_POLICY,
      push: "allow",
      forcePush: "allow",
      runCmdGitPolicyMode: "off",
    };
    let procManageHandler: ((args: Record<string, unknown>) => Promise<ToolResult>) | null = null;
    const registerTool = ((name: string, _meta: unknown, handler: unknown) => {
      if (name === "proc_manage") {
        procManageHandler = handler as (args: Record<string, unknown>) => Promise<ToolResult>;
      }
      return {};
    }) as unknown as ToolRegistrar;
    const ctx: RepoContext = {
      repoId: "test-repo",
      repoName: "Test Repo",
      root: tempDir,
      profile: "power",
      readOnly: false,
      allowWrite: true,
      allowShell: true,
    };
    const localApprovals = new GitApprovalQueue();
    const exec: ToolExecContext = {
      requestId: "req-proc-restart-1",
      getGitPolicy: () => currentPolicy,
      gitApprovals: localApprovals,
    };
    registerProcManageTools(registerTool, ctx, limits, exec);
    if (!procManageHandler) throw new Error("proc_manage not registered");
    const procManage = procManageHandler as (args: Record<string, unknown>) => Promise<ToolResult>;

    const started = await procManage({
      action: "start",
      cmd: ["git", "push", "--force"],
    });
    expect(started.isError).toBeUndefined();
    const procId = (JSON.parse((started.content[0] as { text: string }).text) as { processId: string }).processId;
    try {
      currentPolicy = {
        ...DEFAULT_GIT_POLICY,
        push: "allow",
        forcePush: "deny",
        runCmdGitPolicyMode: "enforce",
      };
      const restartRes = await procManage({ action: "restart", processId: procId });
      expect(restartRes.isError).toBe(true);
      expect(JSON.parse((restartRes.content[0] as { text: string }).text).rule).toBe("forcePush");
    } finally {
      await procManage({ action: "stop", processId: procId });
      localApprovals.dispose();
    }
  });

  test("detects branch switches and enforces post-switch protectedPush/protectedCommit in chained run_cmd", async () => {
    const swMain = detectGitCommandsInShell("git switch main");
    expect(swMain).toHaveLength(1);
    expect(swMain[0]!.switchesBranch).toBe(true);
    expect(swMain[0]!.targetBranch).toBe("main");

    const coCreate = detectGitCommandsInShell("git checkout -B main");
    expect(coCreate).toHaveLength(1);
    expect(coCreate[0]!.switchesBranch).toBe(true);
    expect(coCreate[0]!.targetBranch).toBe("main");

    const swPrev = detectGitCommandsInShell("git switch -");
    expect(swPrev).toHaveLength(1);
    expect(swPrev[0]!.switchesBranch).toBe(true);
    expect(swPrev[0]!.targetBranch).toBeUndefined();

    const fileCo = detectGitCommandsInShell("git checkout -- README.md");
    expect(fileCo).toHaveLength(1);
    expect(fileCo[0]!.switchesBranch).toBeUndefined();

    const git = (args: string[]) => {
      const r = Bun.spawnSync(["git", ...args], { cwd: tempDir, stdout: "pipe", stderr: "pipe" });
      expect(r.exitCode).toBe(0);
    };
    git(["init", "-b", "feat/x"]);

    const hPush = createHarness({
      ...DEFAULT_GIT_POLICY,
      localBranch: "allow",
      push: "allow",
      protectedPush: "deny",
      runCmdGitPolicyMode: "enforce",
    });

    const resSwitchPush = await hPush.runCmd({ command: "git switch main && git push origin" });
    expect(resSwitchPush.isError).toBe(true);
    expect(JSON.parse((resSwitchPush.content[0] as { text: string }).text).rule).toBe("protectedPush");

    const resCheckoutPush = await hPush.runCmd({ command: "git checkout main && git push" });
    expect(resCheckoutPush.isError).toBe(true);
    expect(JSON.parse((resCheckoutPush.content[0] as { text: string }).text).rule).toBe("protectedPush");

    const resSwitchPrevPush = await hPush.runCmd({ command: "git switch - && git push origin" });
    expect(resSwitchPrevPush.isError).toBe(true);
    expect(JSON.parse((resSwitchPrevPush.content[0] as { text: string }).text).rule).toBe("protectedPush");

    const hCommit = createHarness({
      ...DEFAULT_GIT_POLICY,
      localBranch: "allow",
      commit: "allow",
      protectedCommit: "deny",
      runCmdGitPolicyMode: "enforce",
    });

    const resCreateCommit = await hCommit.runCmd({ command: 'git checkout -B main && git commit -m "wip"' });
    expect(resCreateCommit.isError).toBe(true);
    expect(JSON.parse((resCreateCommit.content[0] as { text: string }).text).rule).toBe("protectedCommit");
  });

  test("git_commit enforces protectedCommit on an unborn protected branch", async () => {
    const git = (args: string[]) => {
      const r = Bun.spawnSync(["git", ...args], { cwd: tempDir, stdout: "pipe", stderr: "pipe" });
      expect(r.exitCode).toBe(0);
    };
    git(["init", "-b", "main"]);
    await Bun.write(join(tempDir, "README.md"), "# Unborn repo\n");

    let gitCommitHandler: ((args: Record<string, unknown>) => Promise<ToolResult>) | null = null;
    const registerTool = ((name: string, _meta: unknown, handler: unknown) => {
      if (name === "git_commit") {
        gitCommitHandler = handler as (args: Record<string, unknown>) => Promise<ToolResult>;
      }
      return {};
    }) as unknown as ToolRegistrar;
    const ctx: RepoContext = {
      repoId: "test-repo",
      repoName: "Test Repo",
      root: tempDir,
      profile: "power",
      readOnly: false,
      allowWrite: true,
      allowShell: true,
    };
    const localApprovals = new GitApprovalQueue();
    const exec: ToolExecContext = {
      requestId: "req-unborn-commit-1",
      gitPolicy: {
        ...DEFAULT_GIT_POLICY,
        commit: "allow",
        protectedCommit: "deny",
      },
      gitApprovals: localApprovals,
    };
    registerGitWriteTools(registerTool, ctx, limits, exec);
    if (!gitCommitHandler) throw new Error("git_commit not registered");
    const gitCommit = gitCommitHandler as (args: Record<string, unknown>) => Promise<ToolResult>;

    try {
      const res = await gitCommit({ paths: ["README.md"], message: "Initial commit" });
      expect(res.isError).toBe(true);
      const body = JSON.parse((res.content[0] as { text: string }).text) as {
        policyBlocked: boolean;
        error: string;
      };
      expect(body.policyBlocked).toBe(true);
      expect(body.error).toContain("main");
      expect(body.error.toLowerCase()).toContain("protected");
    } finally {
      localApprovals.dispose();
    }
  });

  test("tracks symbolic-ref HEAD and branch -m switches in chained run_cmd", async () => {
    const symRead = detectGitCommandsInShell("git symbolic-ref --short HEAD");
    expect(symRead).toHaveLength(1);
    expect(symRead[0]!.group).toBe("read");
    expect(symRead[0]!.switchesBranch).toBeUndefined();

    const symWrite = detectGitCommandsInShell("git symbolic-ref HEAD refs/heads/main");
    expect(symWrite).toHaveLength(1);
    expect(symWrite[0]!.group).toBe("localBranch");
    expect(symWrite[0]!.switchesBranch).toBe(true);
    expect(symWrite[0]!.targetBranch).toBe("main");

    const symWithMsg = detectGitCommandsInShell('git symbolic-ref -m "repoint" HEAD refs/heads/main');
    expect(symWithMsg).toHaveLength(1);
    expect(symWithMsg[0]!.switchesBranch).toBe(true);
    expect(symWithMsg[0]!.targetBranch).toBe("main");

    const symDel = detectGitCommandsInShell("git symbolic-ref -d HEAD");
    expect(symDel).toHaveLength(1);
    expect(symDel[0]!.switchesBranch).toBe(true);
    expect(symDel[0]!.targetBranch).toBeUndefined();

    const git = (args: string[]) => {
      const r = Bun.spawnSync(["git", ...args], { cwd: tempDir, stdout: "pipe", stderr: "pipe" });
      expect(r.exitCode).toBe(0);
    };
    git(["init", "-b", "feat/x"]);

    const h = createHarness({
      ...DEFAULT_GIT_POLICY,
      localBranch: "allow",
      push: "allow",
      protectedPush: "deny",
      runCmdGitPolicyMode: "enforce",
    });

    const resSym = await h.runCmd({ command: "git symbolic-ref HEAD refs/heads/main && git push origin" });
    expect(resSym.isError).toBe(true);
    expect(JSON.parse((resSym.content[0] as { text: string }).text).rule).toBe("protectedPush");

    const resRename = await h.runCmd({ command: "git branch -m main && git push origin" });
    expect(resRename.isError).toBe(true);
    expect(JSON.parse((resRename.content[0] as { text: string }).text).rule).toBe("protectedPush");
  });

  test("retains currently checked-out protected branch when a chained switch to an unprotected branch may fail", async () => {
    const git = (args: string[]) => {
      const r = Bun.spawnSync(["git", ...args], { cwd: tempDir, stdout: "pipe", stderr: "pipe" });
      expect(r.exitCode).toBe(0);
    };
    git(["init", "-b", "main"]);

    const h = createHarness({
      ...DEFAULT_GIT_POLICY,
      localBranch: "allow",
      push: "allow",
      protectedPush: "deny",
      runCmdGitPolicyMode: "enforce",
    });

    const resSemi = await h.runCmd({ command: "git switch no-such-branch; git push origin" });
    expect(resSemi.isError).toBe(true);
    expect(JSON.parse((resSemi.content[0] as { text: string }).text).rule).toBe("protectedPush");

    const resOr = await h.runCmd({ command: "git switch feat/x || git push origin" });
    expect(resOr.isError).toBe(true);
    expect(JSON.parse((resOr.content[0] as { text: string }).text).rule).toBe("protectedPush");
  });
});
