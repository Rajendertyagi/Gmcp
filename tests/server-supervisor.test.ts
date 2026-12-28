import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildWorkerArgv, getCrashLogPath, logCrashCause, RESTART_EXIT_CODE, runSupervised } from "../src/ops/supervisor.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("GMcp server self-restart supervisor", () => {
  test("buildWorkerArgv handles both compiled gmcp.exe and bun run src/index.ts", () => {
    expect(buildWorkerArgv("E:\\GMcp\\gmcp.exe", ["E:\\GMcp\\gmcp.exe", "ignored", "--flag"], true)).toEqual([
      "E:\\GMcp\\gmcp.exe",
      "--flag",
    ]);
    expect(buildWorkerArgv("C:\\bun.exe", ["C:\\bun.exe", "src/index.ts", "--flag"], false)).toEqual([
      "C:\\bun.exe",
      "src/index.ts",
      "--flag",
    ]);
  });

  test("restarts after forced crash, logs crash cause to crash.log, and stops at retry limit", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "gmcp-sup-crash-"));
    tempDirs.push(dataDir);
    const countFile = path.join(dataDir, "runs.txt");

    const workerScript = [
      `const fs = require("node:fs");`,
      `const prev = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) : 0;`,
      `fs.writeFileSync(${JSON.stringify(countFile)}, String(prev + 1));`,
      `process.exit(3);`,
    ].join("\n");

    const exitCode = await runSupervised({
      dataDir,
      argv: [process.execPath, "-e", workerScript],
      maxRestarts: 2,
      restartDelayMs: 25,
      stableUptimeMs: 60_000,
      stdio: "ignore",
    });

    expect(exitCode).toBe(3);
    // Initial run + 2 automatic restarts = 3 total launches.
    expect(Number(await Bun.file(countFile).text())).toBe(3);

    const logText = await Bun.file(getCrashLogPath(dataDir)).text();
    const lines = logText.trim().split(/\r?\n/).map((l) => JSON.parse(l) as { action: string; exitCode: number; attempt: number; maxRestarts: number });
    expect(lines.length).toBe(3);
    expect(lines[0]?.action).toBe("restarting");
    expect(lines[0]?.attempt).toBe(1);
    expect(lines[0]?.exitCode).toBe(3);
    expect(lines[1]?.action).toBe("restarting");
    expect(lines[1]?.attempt).toBe(2);
    expect(lines[2]?.action).toBe("restart_limit_reached");
    expect(lines[2]?.maxRestarts).toBe(2);
  });

  test("does not restart on clean exit (exitCode 0)", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "gmcp-sup-clean-"));
    tempDirs.push(dataDir);
    const countFile = path.join(dataDir, "runs.txt");

    const workerScript = [
      `const fs = require("node:fs");`,
      `const prev = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) : 0;`,
      `fs.writeFileSync(${JSON.stringify(countFile)}, String(prev + 1));`,
      `process.exit(0);`,
    ].join("\n");

    const exitCode = await runSupervised({
      dataDir,
      argv: [process.execPath, "-e", workerScript],
      maxRestarts: 3,
      restartDelayMs: 20,
      stdio: "ignore",
    });

    expect(exitCode).toBe(0);
    expect(Number(await Bun.file(countFile).text())).toBe(1);
    expect(await Bun.file(getCrashLogPath(dataDir)).exists()).toBe(false);
  });

  test("does not restart when stopped intentionally via abort signal", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "gmcp-sup-stop-"));
    tempDirs.push(dataDir);
    const countFile = path.join(dataDir, "runs.txt");
    const controller = new AbortController();

    const workerScript = [
      `const fs = require("node:fs");`,
      `const prev = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) : 0;`,
      `fs.writeFileSync(${JSON.stringify(countFile)}, String(prev + 1));`,
      `setTimeout(() => {}, 30000);`,
    ].join("\n");

    const runPromise = runSupervised({
      dataDir,
      argv: [process.execPath, "-e", workerScript],
      maxRestarts: 3,
      restartDelayMs: 20,
      signal: controller.signal,
      stdio: "ignore",
    });

    await Bun.sleep(100);
    controller.abort();
    const exitCode = await runPromise;

    expect(exitCode).toBe(0);
    expect(Number(await Bun.file(countFile).text())).toBe(1);
  });

  test("restarts cleanly on RESTART_EXIT_CODE (75), does not log a crash, and resets crash counter", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "gmcp-sup-restart-"));
    tempDirs.push(dataDir);
    const countFile = path.join(dataDir, "runs.txt");

    // Sequence of exit codes:
    // Run 1: 3 (crash #1 of 1 allowed)
    // Run 2: 75 (intentional restart -> resets crash counter to 0)
    // Run 3: 3 (crash #1 of 1 allowed again because counter was reset)
    // Run 4: 0 (clean stop)
    const workerScript = [
      `const fs = require("node:fs");`,
      `const prev = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) : 0;`,
      `const run = prev + 1;`,
      `fs.writeFileSync(${JSON.stringify(countFile)}, String(run));`,
      `const codes = [3, ${RESTART_EXIT_CODE}, 3, 0];`,
      `process.exit(codes[run - 1] ?? 0);`,
    ].join("\n");

    const exitCode = await runSupervised({
      dataDir,
      argv: [process.execPath, "-e", workerScript],
      maxRestarts: 1,
      restartDelayMs: 25,
      stableUptimeMs: 60_000,
      stdio: "ignore",
    });

    expect(exitCode).toBe(0);
    expect(Number(await Bun.file(countFile).text())).toBe(4);

    // Only the two real crashes (runs 1 and 3) should appear in crash.log — never exit code 75.
    const logText = await Bun.file(getCrashLogPath(dataDir)).text();
    const lines = logText.trim().split(/\r?\n/).map((l) => JSON.parse(l) as { action: string; exitCode: number; attempt: number });
    expect(lines.length).toBe(2);
    expect(lines.every((l) => l.exitCode === 3 && l.action === "restarting" && l.attempt === 1)).toBe(true);
  });

  test("does not restart on RESTART_EXIT_CODE (75) if stop was already requested", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "gmcp-sup-restart-abort-"));
    tempDirs.push(dataDir);
    const countFile = path.join(dataDir, "runs.txt");
    const controller = new AbortController();

    const workerScript = [
      `const fs = require("node:fs");`,
      `const prev = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) : 0;`,
      `fs.writeFileSync(${JSON.stringify(countFile)}, String(prev + 1));`,
      `setTimeout(() => process.exit(${RESTART_EXIT_CODE}), 120);`,
    ].join("\n");

    const runPromise = runSupervised({
      dataDir,
      argv: [process.execPath, "-e", workerScript],
      maxRestarts: 3,
      restartDelayMs: 50,
      signal: controller.signal,
      stdio: "ignore",
    });

    await Bun.sleep(60);
    controller.abort();
    const exitCode = await runPromise;

    expect(exitCode).toBe(0);
    expect(Number(await Bun.file(countFile).text())).toBe(1);
    expect(await Bun.file(getCrashLogPath(dataDir)).exists()).toBe(false);
  });

  test("logCrashCause writes redacted JSON lines synchronously", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "gmcp-sup-log-"));
    tempDirs.push(dataDir);

    logCrashCause(dataDir, {
      source: "uncaughtException",
      action: "fatal_shutdown",
      exitCode: 1,
      error: "Error: boom Bearer at_SECRET_TOKEN",
    });

    const text = await Bun.file(getCrashLogPath(dataDir)).text();
    expect(text).toContain("uncaughtException");
    expect(text).toContain("fatal_shutdown");
    expect(text).not.toContain("at_SECRET_TOKEN");
    expect(text).toContain("[REDACTED]");
  });
});
