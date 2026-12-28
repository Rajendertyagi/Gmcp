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
});
