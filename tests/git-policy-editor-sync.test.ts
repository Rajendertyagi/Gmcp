import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  resolvePolicyLoadAction,
  shouldRevalidateOnSseStatus,
} from "../web/src/components/git/gitPolicySync.ts";

describe("GitPolicyEditor sync helpers & wiring", () => {
  test("background load preserves in-flight draft edits without false conflict when revision matches", () => {
    expect(
      resolvePolicyLoadAction({
        silent: true,
        isLatestRequest: true,
        isDirty: true,
        baseRevision: "rev-1",
        incomingRevision: "rev-1",
      }),
    ).toEqual({ kind: "preserve_draft", externalUpdateChanged: false });

    expect(
      resolvePolicyLoadAction({
        silent: true,
        isLatestRequest: true,
        isDirty: true,
        baseRevision: "rev-1",
        incomingRevision: undefined,
      }),
    ).toEqual({ kind: "preserve_draft", externalUpdateChanged: false });
  });

  test("background load preserves in-flight draft edits and flags conflict when server revision moved", () => {
    expect(
      resolvePolicyLoadAction({
        silent: true,
        isLatestRequest: true,
        isDirty: true,
        baseRevision: "rev-1",
        incomingRevision: "rev-2",
      }),
    ).toEqual({ kind: "preserve_draft", externalUpdateChanged: true });
  });

  test("background load applies cleanly when editor has no unsaved edits", () => {
    expect(
      resolvePolicyLoadAction({
        silent: true,
        isLatestRequest: true,
        isDirty: false,
        baseRevision: "rev-1",
        incomingRevision: "rev-2",
      }),
    ).toEqual({ kind: "apply" });
  });

  test("superseded requests are always ignored even when clean or explicit", () => {
    expect(
      resolvePolicyLoadAction({
        silent: true,
        isLatestRequest: false,
        isDirty: false,
        baseRevision: "rev-1",
        incomingRevision: "rev-2",
      }),
    ).toEqual({ kind: "ignore" });

    expect(
      resolvePolicyLoadAction({
        silent: false,
        isLatestRequest: false,
        isDirty: true,
        baseRevision: "rev-1",
        incomingRevision: "rev-2",
      }),
    ).toEqual({ kind: "ignore" });
  });

  test("explicit Reload Latest applies when it is the latest request", () => {
    expect(
      resolvePolicyLoadAction({
        silent: false,
        isLatestRequest: true,
        isDirty: true,
        baseRevision: "rev-1",
        incomingRevision: "rev-2",
      }),
    ).toEqual({ kind: "apply" });
  });

  test("SSE status tracker revalidates exactly once per disconnect -> reconnect cycle", () => {
    // Initial connected callback on already-open shared stream must not double-fetch
    expect(shouldRevalidateOnSseStatus(false, true)).toEqual({
      nextSawDisconnect: false,
      revalidate: false,
    });

    // Disconnect marks sawDisconnect without revalidating
    expect(shouldRevalidateOnSseStatus(false, false)).toEqual({
      nextSawDisconnect: true,
      revalidate: false,
    });

    // Repeated failed reconnect attempts keep sawDisconnect true
    expect(shouldRevalidateOnSseStatus(true, false)).toEqual({
      nextSawDisconnect: true,
      revalidate: false,
    });

    // First reconnect after disconnect triggers silent revalidation and clears flag
    expect(shouldRevalidateOnSseStatus(true, true)).toEqual({
      nextSawDisconnect: false,
      revalidate: true,
    });

    // Subsequent connected callback without another disconnect stays quiet
    expect(shouldRevalidateOnSseStatus(false, true)).toEqual({
      nextSawDisconnect: false,
      revalidate: false,
    });
  });

  test("GitPolicyEditor wires stale-request guards, synchronous dirty tracking, and SSE reconnect revalidation", () => {
    const src = readFileSync(
      path.join(import.meta.dir, "..", "web", "src", "components", "git", "GitPolicyEditor.tsx"),
      "utf8",
    );
    expect(src).toContain("resolvePolicyLoadAction(");
    expect(src).toContain("shouldRevalidateOnSseStatus(");
    expect(src).toContain("sawSseDisconnectRef.current");
    expect(src).toContain("dirtyRef.current = true;");
    expect(src).toContain("dirtyRef.current = false;");
    expect(src).toContain("loadSeqRef.current += 1;");
    expect(src).toContain("mountedRef.current");
  });
});
