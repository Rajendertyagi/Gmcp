import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRepoRequestGuard } from "../web/src/lib/repo-request-guard";

const ROOT = join(import.meta.dir, "..");

describe("WP7-B repo-request-guard commit-time & intra-repo invariants", () => {
  test("commit-time activateRepo & invalidate reject A -> B -> A stale tokens", () => {
    const guard = createRepoRequestGuard("repo-a");
    const genA1 = guard.activateRepo("repo-a");
    const chA1 = guard.beginChannel("goals", "repo-a");
    expect(guard.isMounted()).toBe(true);
    expect(guard.isGenerationCurrent(genA1)).toBe(true);
    expect(guard.isChannelCurrent(chA1)).toBe(true);

    // Switch A -> B at commit time
    guard.invalidate();
    expect(guard.isMounted()).toBe(false);
    expect(guard.isGenerationCurrent(genA1)).toBe(false);
    expect(guard.isChannelCurrent(chA1)).toBe(false);

    const genB = guard.activateRepo("repo-b");
    expect(guard.isMounted()).toBe(true);
    expect(guard.isGenerationCurrent(genB)).toBe(true);
    expect(guard.isGenerationCurrent(genA1)).toBe(false);

    // Switch B -> A at commit time
    guard.invalidate();
    const genA2 = guard.activateRepo("repo-a");
    expect(genA2.generation).toBeGreaterThan(genA1.generation);
    expect(guard.isGenerationCurrent(genA2)).toBe(true);
    expect(guard.isGenerationCurrent(genA1)).toBe(false);
    expect(guard.isChannelCurrent(chA1)).toBe(false);
  });

  test("unmount rejection blocks both state updates and new request initiation", () => {
    const guard = createRepoRequestGuard("repo-a");
    const gen = guard.activateRepo("repo-a");
    expect(guard.canStartRequest("repo-a")).toBe(true);
    expect(guard.canStartRequest("repo-b")).toBe(false);

    // Unmount at commit time
    guard.invalidate();
    expect(guard.isMounted()).toBe(false);
    expect(guard.isActiveRepo("repo-a")).toBe(false);
    expect(guard.canStartRequest("repo-a")).toBe(false);
    expect(guard.canStartRequest()).toBe(false);
    expect(guard.isGenerationCurrent(gen)).toBe(false);

    // Even if a post-unmount callback tries to begin a channel, it is immediately rejected
    const postUnmountTok = guard.beginChannel("goals", "repo-a");
    expect(guard.isChannelCurrent(postUnmountTok)).toBe(false);
  });

  test("concurrent independent channels do not clobber each other; overlapping same-channel requests supersede older ones", () => {
    const guard = createRepoRequestGuard("repo-a");
    guard.activateRepo("repo-a");

    const goals1 = guard.beginChannel("goals", "repo-a");
    const steer1 = guard.beginChannel("steer", "repo-a");
    const dirRoot = guard.beginChannel("dir:.", "repo-a");
    const dirSrc = guard.beginChannel("dir:src", "repo-a");

    expect(guard.isChannelCurrent(goals1)).toBe(true);
    expect(guard.isChannelCurrent(steer1)).toBe(true);
    expect(guard.isChannelCurrent(dirRoot)).toBe(true);
    expect(guard.isChannelCurrent(dirSrc)).toBe(true);

    // Start overlapping goals2 -> supersedes goals1 only
    const goals2 = guard.beginChannel("goals", "repo-a");
    expect(guard.isChannelCurrent(goals1)).toBe(false);
    expect(guard.isChannelCurrent(goals2)).toBe(true);
    expect(guard.isChannelCurrent(steer1)).toBe(true);
    expect(guard.isChannelCurrent(dirRoot)).toBe(true);
    expect(guard.isChannelCurrent(dirSrc)).toBe(true);
  });

  test("try/catch/finally path guarding prevents superseded request from clearing active loading flag", async () => {
    const guard = createRepoRequestGuard("repo-a");
    guard.activateRepo("repo-a");

    let loading = false;
    let resolvedValue = "";
    let errorCount = 0;

    let resolveReq1!: (v: string) => void;
    let rejectReq1!: (e: Error) => void;
    let resolveReq2!: (v: string) => void;

    const runLoad = (promise: Promise<string>) => {
      const token = guard.beginChannel("openFile", "repo-a");
      loading = true;
      return promise
        .then((val) => {
          if (!guard.isChannelCurrent(token)) return;
          resolvedValue = val;
        })
        .catch(() => {
          if (!guard.isChannelCurrent(token)) return;
          errorCount += 1;
        })
        .finally(() => {
          if (guard.isChannelCurrent(token)) {
            loading = false;
          }
        });
    };

    const p1 = runLoad(
      new Promise<string>((res, rej) => {
        resolveReq1 = res;
        rejectReq1 = rej;
      }),
    );
    const p2 = runLoad(
      new Promise<string>((res) => {
        resolveReq2 = res;
      }),
    );

    // Req1 fails while Req2 is still in flight -> must NOT increment errorCount or clear loading
    rejectReq1(new Error("stale failure"));
    await p1;
    expect(errorCount).toBe(0);
    expect(loading).toBe(true);
    expect(resolvedValue).toBe("");
    void resolveReq1;

    // Req2 completes -> sets value and clears loading
    resolveReq2("fresh-file-content");
    await p2;
    expect(resolvedValue).toBe("fresh-file-content");
    expect(loading).toBe(false);
  });

  test("intra-repo fileSelectionGen & editEpoch preserve newer unsaved edits during in-flight save", () => {
    const guard = createRepoRequestGuard("repo-a");
    guard.activateRepo("repo-a");

    // Open File 1
    const sel1 = guard.advanceFileSelection();
    const save1 = guard.beginFileSave();
    expect(guard.isFileSaveCurrent(save1)).toBe(true);
    expect(guard.isEditEpochUnchanged(save1)).toBe(true);

    // User types newer unsaved edits while save1 is in flight
    guard.advanceEditEpoch();
    expect(guard.isFileSaveCurrent(save1)).toBe(true);
    expect(guard.isLatestFileSave(save1)).toBe(true);
    expect(guard.isEditEpochUnchanged(save1)).toBe(false);

    // Overlapping save2 starts -> supersedes save1 so late save1 cannot overwrite SHA2 or open a stale 409 dialog
    const save2 = guard.beginFileSave();
    expect(guard.isFileSaveCurrent(save1)).toBe(true);
    expect(guard.isLatestFileSave(save1)).toBe(false);
    expect(guard.isLatestFileSave(save2)).toBe(true);

    // Switching to File 2 invalidates both save1 and save2 completely
    const sel2 = guard.advanceFileSelection();
    expect(guard.isFileSelectionCurrent(sel1)).toBe(false);
    expect(guard.isFileSaveCurrent(save1)).toBe(false);
    expect(guard.isLatestFileSave(save2)).toBe(false);
    expect(guard.isFileSelectionCurrent(sel2)).toBe(true);
  });

  test("invalidateChannel supersedes in-flight pagination without disturbing other channels", () => {
    const guard = createRepoRequestGuard("repo-a");
    guard.activateRepo("repo-a");

    const pageTok = guard.beginChannel("page:tool", "repo-a");
    const detailTok = guard.beginChannel("outputDetail:out-1", "repo-a");
    expect(guard.isChannelCurrent(pageTok)).toBe(true);
    expect(guard.isChannelCurrent(detailTok)).toBe(true);

    // SSE reconnect snapshot supersedes in-flight pagination only
    guard.invalidateChannel("page:tool");
    expect(guard.isChannelCurrent(pageTok)).toBe(false);
    expect(guard.isChannelCurrent(detailTok)).toBe(true);
  });

  test("intra-repo panelTargetGen rejects delayed loadPanelFile after navigate/clear/SSE panel update", () => {
    const guard = createRepoRequestGuard("repo-a");
    guard.activateRepo("repo-a");

    const panel1 = guard.advancePanelTarget();
    expect(guard.isPanelTargetCurrent(panel1)).toBe(true);

    // User navigates or clears preview while panel1 fetch is in flight
    const panel2 = guard.advancePanelTarget();
    expect(guard.isPanelTargetCurrent(panel1)).toBe(false);
    expect(guard.isPanelTargetCurrent(panel2)).toBe(true);

    // Repo switch invalidates panel2 too
    guard.invalidate();
    expect(guard.isPanelTargetCurrent(panel2)).toBe(false);
  });

  test("SSE event, status, and debounced refresh callbacks gate on commit-time token", () => {
    const guard = createRepoRequestGuard("repo-a");
    const tokenA = guard.activateRepo("repo-a");

    let goalsRefreshes = 0;
    let statusFlips = 0;
    let timerRefreshes = 0;

    const handleSseEvent = (type: "goals" | "steer", tok: typeof tokenA) => {
      if (!guard.isGenerationCurrent(tok)) return;
      if (type === "goals") goalsRefreshes += 1;
    };
    const handleSseStatus = (tok: typeof tokenA) => {
      if (!guard.isGenerationCurrent(tok)) return;
      statusFlips += 1;
    };
    const handleDebouncedRefresh = (tok: typeof tokenA) => {
      if (!guard.isGenerationCurrent(tok)) return;
      timerRefreshes += 1;
    };

    handleSseEvent("goals", tokenA);
    handleSseStatus(tokenA);
    handleDebouncedRefresh(tokenA);
    expect(goalsRefreshes).toBe(1);
    expect(statusFlips).toBe(1);
    expect(timerRefreshes).toBe(1);

    // Unmount / switch at commit time -> all late callbacks rejected before initiating work
    guard.invalidate();
    handleSseEvent("goals", tokenA);
    handleSseStatus(tokenA);
    handleDebouncedRefresh(tokenA);
    expect(goalsRefreshes).toBe(1);
    expect(statusFlips).toBe(1);
    expect(timerRefreshes).toBe(1);
  });

  test("detail-cache eviction check blocks delayed detail responses for evicted rows", () => {
    const guard = createRepoRequestGuard("repo-a");
    guard.activateRepo("repo-a");

    const liveIds = new Set(["out-1", "out-2"]);
    const detailCache: Record<string, string> = {};

    const tok = guard.beginChannel("outputDetail:out-1", "repo-a");
    // Row out-1 ages out of capped list before detail response arrives
    liveIds.delete("out-1");

    if (guard.isChannelCurrent(tok) && liveIds.has("out-1")) {
      detailCache["out-1"] = "stale-detail";
    }
    expect(detailCache["out-1"]).toBeUndefined();
  });

  test("WP7-B structural invariants: lean RepoWorkspacePage, key={repoId}, useLayoutEffect, and React 19 useEffectEvent", () => {
    const pageSrc = readFileSync(join(ROOT, "web/src/pages/RepoWorkspacePage.tsx"), "utf8");
    const pageLines = pageSrc.split(/\r?\n/).length;
    expect(pageLines).toBeLessThanOrEqual(420);

    const filesSrc = readFileSync(join(ROOT, "web/src/features/repo-workspace/WorkspaceFiles.tsx"), "utf8");
    expect(filesSrc).toContain("key={repoId}");

    const eventsCompSrc = readFileSync(join(ROOT, "web/src/features/repo-workspace/WorkspaceEvents.tsx"), "utf8");
    expect(eventsCompSrc).toContain("key={repoId}");

    const eventsHookSrc = readFileSync(
      join(ROOT, "web/src/features/repo-workspace/hooks/useWorkspaceEvents.ts"),
      "utf8",
    );
    expect(eventsHookSrc).toContain("useEffectEvent");
    expect(eventsHookSrc).toContain("useLayoutEffect");
    expect(eventsHookSrc).toContain("LiveRepoEvent");

    const fileTreeSrc = readFileSync(join(ROOT, "web/src/components/file-tree.tsx"), "utf8");
    expect(fileTreeSrc).toContain("useLayoutEffect");
    expect(fileTreeSrc).toContain("createRepoRequestGuard");

    const gitPanelSrc = readFileSync(join(ROOT, "web/src/components/git/GitPanel.tsx"), "utf8");
    expect(gitPanelSrc).toContain("useLayoutEffect");
    expect(gitPanelSrc).toContain("createRepoRequestGuard");

    const guardSrc = readFileSync(join(ROOT, "web/src/lib/repo-request-guard.ts"), "utf8");
    expect(guardSrc).not.toContain('from "react"');
    expect(guardSrc).not.toContain("window.");
    expect(guardSrc).not.toContain("document.");
  });
});
