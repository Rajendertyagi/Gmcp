import { describe, expect, test } from "bun:test";
import { GitApprovalQueue } from "../src/git/approvals.ts";

describe("GitApprovalQueue", () => {
  test("approve executes the action and resolves the waiting caller", async () => {
    const queue = new GitApprovalQueue();
    let changeEvents = 0;
    const unsub = queue.onChange(() => {
      changeEvents++;
    });

    let executed = false;
    const pendingPromise = queue.requestApproval({
      repoId: "demo",
      repoName: "Demo",
      operation: "git_commit",
      group: "commit",
      summary: "Commit 1 file",
      targetBranch: "main",
      timeoutSec: 30,
      execute: async () => {
        executed = true;
        return { summary: "Committed abc1234", data: { sha: "abc1234" } };
      },
    });

    const pending = queue.listPending();
    expect(pending.length).toBe(1);
    const id = pending[0]!.id;

    const approveRes = await queue.approve(id);
    expect(approveRes.ok).toBe(true);
    expect(approveRes.record?.status).toBe("executed");

    const resolution = await pendingPromise;
    expect(executed).toBe(true);
    expect(resolution.approved).toBe(true);
    expect(resolution.status).toBe("executed");
    expect(resolution.data).toEqual({ sha: "abc1234" });
    expect(queue.listPending().length).toBe(0);
    expect(queue.listAll().length).toBe(1);
    expect(changeEvents).toBeGreaterThanOrEqual(2);

    // Re-approving same ID must fail cleanly
    const second = await queue.approve(id);
    expect(second.ok).toBe(false);

    unsub();
    queue.dispose();
  });

  test("reject resolves without executing the action", async () => {
    const queue = new GitApprovalQueue();
    let executed = false;

    const pendingPromise = queue.requestApproval({
      repoId: "demo",
      repoName: "Demo",
      operation: "git_push",
      group: "push",
      summary: "Push feat/x",
      timeoutSec: 30,
      execute: async () => {
        executed = true;
        return { summary: "Pushed", data: {} };
      },
    });

    const id = queue.listPending()[0]!.id;
    const rej = queue.reject(id, "Not ready yet");
    expect(rej.ok).toBe(true);
    expect(rej.record?.status).toBe("rejected");

    const resolution = await pendingPromise;
    expect(executed).toBe(false);
    expect(resolution.approved).toBe(false);
    expect(resolution.status).toBe("rejected");
    expect(resolution.error).toBe("Not ready yet");

    queue.dispose();
  });

  test("failed execution is captured cleanly and dispose expires pending items", async () => {
    const queue = new GitApprovalQueue();

    const failPromise = queue.requestApproval({
      repoId: "demo",
      repoName: "Demo",
      operation: "git_commit",
      group: "commit",
      summary: "Broken commit",
      timeoutSec: 30,
      execute: async () => {
        throw new Error("pre-commit hook failed");
      },
    });
    const failId = queue.listPending()[0]!.id;
    const approveRes = await queue.approve(failId);
    expect(approveRes.ok).toBe(false);
    expect(approveRes.error).toContain("pre-commit hook failed");
    const failOutcome = await failPromise;
    expect(failOutcome.status).toBe("failed");

    const disposePromise = queue.requestApproval({
      repoId: "demo",
      repoName: "Demo",
      operation: "git_commit",
      group: "commit",
      summary: "Will expire on shutdown",
      timeoutSec: 30,
      execute: async () => ({ summary: "never", data: {} }),
    });
    queue.dispose();
    const disposedOutcome = await disposePromise;
    expect(disposedOutcome.approved).toBe(false);
    expect(disposedOutcome.status).toBe("expired");
  });

  test("enforces maxPending cap and keeps in-flight approval visible while executing", async () => {
    const queue = new GitApprovalQueue(2);
    let releaseExec!: () => void;
    const execGate = new Promise<void>((r) => {
      releaseExec = r;
    });

    const p1 = queue.requestApproval({
      repoId: "demo",
      repoName: "Demo",
      operation: "git_commit",
      group: "commit",
      summary: "First",
      timeoutSec: 30,
      execute: async () => {
        await execGate;
        return { summary: "Done 1", data: {} };
      },
    });
    const p2 = queue.requestApproval({
      repoId: "demo",
      repoName: "Demo",
      operation: "git_commit",
      group: "commit",
      summary: "Second",
      timeoutSec: 30,
      execute: async () => ({ summary: "Done 2", data: {} }),
    });

    // 3rd exceeds maxPending=2 and is immediately rejected without leaking a timer
    const overflow = await queue.requestApproval({
      repoId: "demo",
      repoName: "Demo",
      operation: "git_commit",
      group: "commit",
      summary: "Overflow",
      timeoutSec: 30,
      execute: async () => ({ summary: "never", data: {} }),
    });
    expect(overflow.approved).toBe(false);
    expect(overflow.status).toBe("rejected");
    expect(overflow.error).toContain("full");

    const firstId = queue.listPending().find((r) => r.summary === "First")!.id;
    const approvePromise = queue.approve(firstId);
    // While async execute() is awaiting execGate, getById and listAll still see it as "approved"
    expect(queue.getById(firstId)?.status).toBe("approved");
    expect(queue.listAll().some((r) => r.id === firstId && r.status === "approved")).toBe(true);

    releaseExec();
    await approvePromise;
    await p1;
    queue.dispose();
    await p2;
  });
});
