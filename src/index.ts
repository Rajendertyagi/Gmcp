import { resolveDataDir } from "./config.ts";
import { DEFAULT_JOB_BARRIER_TIMEOUT_MS, runSupervised } from "./ops/supervisor.ts";
import { startGmcpServer } from "./server.ts";
import { runSqliteSmoke } from "./store/sqlite-smoke.ts";

export { HTTP_IDLE_TIMEOUT_SEC, startGmcpServer } from "./server.ts";

export type JobBarrierResult =
  | { ok: true; jobAttached: boolean }
  | { ok: false; reason: "shutdown" | "timeout" | "disconnect" | "no_ipc" };

/**
 * Blocks worker initialization until the supervisor confirms Windows Job Object
 * assignment (P1-1), with bounded timeout and IPC disconnect handling.
 */
export function waitForSupervisorJobBarrier(
  timeoutMs: number = DEFAULT_JOB_BARRIER_TIMEOUT_MS,
): Promise<JobBarrierResult> {
  if (typeof process.send !== "function") {
    return Promise.resolve({ ok: false, reason: "no_ipc" });
  }

  return new Promise<JobBarrierResult>((resolve) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      process.off("message", onMessage);
      process.off("disconnect", onDisconnect);
    };

    const finish = (result: JobBarrierResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onMessage = (message: unknown) => {
      if (!message || typeof message !== "object") return;
      const msg = message as { type?: unknown; jobAttached?: unknown };
      if (msg.type === "gmcp:job_assigned") {
        finish({ ok: true, jobAttached: Boolean(msg.jobAttached) });
        return;
      }
      if (msg.type === "gmcp:shutdown") {
        finish({ ok: false, reason: "shutdown" });
      }
    };

    const onDisconnect = () => {
      finish({ ok: false, reason: "disconnect" });
    };

    const timer = setTimeout(() => {
      finish({ ok: false, reason: "timeout" });
    }, Math.max(50, timeoutMs));
    timer.unref?.();

    process.on("message", onMessage);
    process.on("disconnect", onDisconnect);

    try {
      process.send?.({ type: "gmcp:boot_wait", pid: process.pid });
    } catch {
      finish({ ok: false, reason: "disconnect" });
    }
  });
}

async function main(): Promise<void> {
  let jobObjectAttached: boolean | undefined;
  if (
    process.env.GMCP_SUPERVISED === "1" &&
    process.env.GMCP_JOB_BARRIER === "1" &&
    typeof process.send === "function"
  ) {
    const barrier = await waitForSupervisorJobBarrier(DEFAULT_JOB_BARRIER_TIMEOUT_MS);
    if (!barrier.ok) {
      if (barrier.reason === "shutdown") {
        process.exit(0);
      }
      console.error(`[gmcp] startup IPC job barrier failed (${barrier.reason}); exiting`);
      process.exit(1);
    }
    jobObjectAttached = barrier.jobAttached;
  }

  const approveMigration =
    process.argv.includes("--migrate-legacy") || process.env.GMCP_APPROVE_MIGRATION === "1";

  await startGmcpServer({
    approveMigration,
    registerSignalHandlers: true,
    ...(jobObjectAttached !== undefined ? { jobObjectAttached } : {}),
  });
}

if (import.meta.main) {
  if (process.argv.includes("--sqlite-smoke")) {
    const report = await runSqliteSmoke(process.env.GMCP_SMOKE_DIR?.trim() || undefined);
    console.log(JSON.stringify(report));
    process.exit(0);
  }

  if (process.env.GMCP_SUPERVISED === "1" || process.env.GMCP_NO_SUPERVISOR === "1") {
    await main();
  } else {
    const dataDir = resolveDataDir(process.env);
    const exitCode = await runSupervised({
      dataDir,
      env: process.env,
      enableJobBarrier: true,
    });
    process.exit(exitCode);
  }
}
