import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildWorkerArgv, getCrashLogPath, logCrashCause, runSupervised } from "../src/ops/supervisor.ts";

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
