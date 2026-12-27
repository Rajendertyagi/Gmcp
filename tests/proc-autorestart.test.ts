import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { killAllManagedProcesses, serializeProcess, spawnManagedProcess, stopManagedProcess } from "../src/mcp/tools/proc.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  await killAllManagedProcesses();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Managed process auto-restart on crash", () => {
  test("restarts up to maxRestarts and logs the crash cause", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-proc-restart-"));
    tempDirs.push(dir);
    const events: Array<{ attempt: number; reason: string; exhausted: boolean }> = [];

    const entry = spawnManagedProcess({
      repoId: "demo",
      label: "crasher",
      argv: [process.execPath, "-e", "console.error('boom-crash'); process.exit(2)"],
      cwdAbs: dir,
      cwdRel: ".",
      shell: null,
      restartOnCrash: true,
      maxRestarts: 2,
      restartDelayMs: 30,
      onCrash: (info) => {
        events.push({ attempt: info.attempt, reason: info.reason, exhausted: info.exhausted });
      },
    });

    // Wait for initial crash + 2 restarts + final exhausted crash.
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !events.some((e) => e.exhausted)) {
      await Bun.sleep(40);
    }

    const snap = serializeProcess(entry);
    expect(snap.status).toBe("exited");
    expect(snap.restartCount).toBe(2);
    expect(snap.maxRestarts).toBe(2);
    expect(snap.lastCrashReason).toContain("exited with code 2");
    expect(snap.lastCrashReason).toContain("boom-crash");
    expect(events.length).toBe(3);
    expect(events[0]?.exhausted).toBe(false);
    expect(events[1]?.exhausted).toBe(false);
    expect(events[2]?.exhausted).toBe(true);
    expect(events[2]?.reason).toContain("boom-crash");
  });

  test("does not auto-restart when stopped intentionally", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-proc-stop-"));
    tempDirs.push(dir);
    let crashCalls = 0;

    const entry = spawnManagedProcess({
      repoId: "demo",
      label: "sleeper",
      argv: [process.execPath, "-e", "setTimeout(() => {}, 30000)"],
      cwdAbs: dir,
      cwdRel: ".",
      shell: null,
      restartOnCrash: true,
      maxRestarts: 3,
      restartDelayMs: 20,
      onCrash: () => {
        crashCalls += 1;
      },
    });

    await Bun.sleep(60);
    await stopManagedProcess(entry);
    await Bun.sleep(100);

    expect(entry.status).toBe("exited");
    expect(entry.restartCount).toBe(0);
    expect(crashCalls).toBe(0);
  });
});
