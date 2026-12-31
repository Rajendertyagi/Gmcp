import { describe, expect, test } from "bun:test";
import { TunnelWatchdog } from "../src/tunnel/watchdog.ts";
import { TailscaleFunnelController, type ManagedFunnelProcess } from "../src/tunnel/tailscale.ts";

describe("TunnelWatchdog", () => {
  test("stays idle and skips probe when publicBaseUrl is empty", async () => {
    let probed = 0;
    const wd = new TunnelWatchdog({
      port: 8788,
      instanceId: "inst-1",
      getPublicBaseUrl: () => "",
      initialDelayMs: 0,
      probeFn: async () => {
        probed += 1;
        return { configured: true, ok: true };
      },
    });
    const st = await wd.probeNow();
    expect(st.state).toBe("idle");
    expect(probed).toBe(0);
  });

  test("single failure sets degraded without triggering auto-heal", async () => {
    let healed = 0;
    const wd = new TunnelWatchdog({
      port: 8788,
      instanceId: "inst-1",
      getPublicBaseUrl: () => "https://example.ts.net",
      initialDelayMs: 0,
      isManagedTailscaleActive: () => true,
      getManagedTailscaleUrl: () => "https://example.ts.net",
      probeFn: async () => ({ configured: true, ok: false, reason: "timeout" }),
      restartManagedTailscaleFn: async () => {
        healed += 1;
        return { ok: true };
      },
    });

    const st = await wd.probeNow();
    expect(st.state).toBe("degraded");
    expect(st.consecutiveFailures).toBe(1);
    expect(st.zombieFunnelSuspected).toBe(false);
    expect(st.healAttempts).toBe(0);
    expect(healed).toBe(0);
  });

  test("custom URL failure does NOT flag zombieFunnelSuspected or trigger Tailscale restart", async () => {
    let healed = 0;
    const wd = new TunnelWatchdog({
      port: 8788,
      instanceId: "inst-1",
      getPublicBaseUrl: () => "https://custom-proxy.example.com",
      initialDelayMs: 0,
      isManagedTailscaleActive: () => true,
      getManagedTailscaleUrl: () => "https://my-host.ts.net",
      probeFn: async () => ({ configured: true, ok: false, reason: "502 bad gateway" }),
      restartManagedTailscaleFn: async () => {
        healed += 1;
        return { ok: true };
      },
    });

    await wd.probeNow();
    const st = await wd.probeNow();
    expect(st.state).toBe("offline");
    expect(st.zombieFunnelSuspected).toBe(false);
    expect(st.healAttempts).toBe(0);
    expect(healed).toBe(0);
  });

  test("2+ failures on managed Tailscale URL triggers zombie flag and continuous capped backoff (never stops at 3)", async () => {
    let clock = 1_000_000;
    let restarts = 0;
    const wd = new TunnelWatchdog({
      port: 8788,
      instanceId: "inst-1",
      getPublicBaseUrl: () => "https://example.ts.net",
      initialDelayMs: 0,
      now: () => clock,
      random: () => 0.5, // zero jitter offset -> exact 5s, 15s, 30s, 60s, 120s, 300s
      isManagedTailscaleActive: () => true,
      getManagedTailscaleUrl: () => "https://example.ts.net",
      probeFn: async () => ({ configured: true, ok: false, reason: "connection refused" }),
      restartManagedTailscaleFn: async () => {
        restarts += 1;
        return { ok: true };
      },
    });

    // Failure #1 -> degraded
    await wd.probeNow();
    expect(restarts).toBe(0);

    // Failure #2 -> offline, zombieFunnelSuspected=true, heal attempt #1 (5s backoff)
    let st = await wd.probeNow();
    expect(st.state).toBe("offline");
    expect(st.zombieFunnelSuspected).toBe(true);
    expect(st.healAttempts).toBe(1);
    expect(st.maxHealAttempts).toBeNull();
    expect(restarts).toBe(1);

    // Before 5s backoff elapses -> no second heal yet
    clock += 2_000;
    st = await wd.probeNow();
    expect(st.healAttempts).toBe(1);
    expect(restarts).toBe(1);

    // After 5s -> heal attempt #2 (15s backoff)
    clock += 3_000;
    st = await wd.probeNow();
    expect(st.healAttempts).toBe(2);
    expect(restarts).toBe(2);

    // Before 15s elapses (e.g. 5s post-restart verification probe) -> no early restart
    clock += 5_000;
    st = await wd.probeNow();
    expect(st.healAttempts).toBe(2);
    expect(restarts).toBe(2);

    // After 15s -> heal attempt #3 (30s backoff)
    clock += 10_000;
    st = await wd.probeNow();
    expect(st.healAttempts).toBe(3);
    expect(restarts).toBe(3);

    // Continues past 3 attempts (never permanently abandons)
    clock += 30_000;
    st = await wd.probeNow();
    expect(st.healAttempts).toBe(4);
    expect(restarts).toBe(4);
  });

  test("healthy probe, markIdle(), and resetAndProbe() reset state cleanly", async () => {
    let healthy = false;
    const wd = new TunnelWatchdog({
      port: 8788,
      instanceId: "inst-1",
      getPublicBaseUrl: () => "https://example.ts.net",
      initialDelayMs: 0,
      isManagedTailscaleActive: () => true,
      getManagedTailscaleUrl: () => "https://example.ts.net",
      probeFn: async () => (healthy ? { configured: true, ok: true } : { configured: true, ok: false, reason: "down" }),
      restartManagedTailscaleFn: async () => ({ ok: true }),
    });

    await wd.probeNow();
    await wd.probeNow();
    expect(wd.getStatus().zombieFunnelSuspected).toBe(true);
    expect(wd.getStatus().healAttempts).toBe(1);

    wd.markIdle();
    expect(wd.getStatus().state).toBe("idle");
    expect(wd.getStatus().consecutiveFailures).toBe(0);
    expect(wd.getStatus().zombieFunnelSuspected).toBe(false);
    expect(wd.getStatus().healAttempts).toBe(0);

    healthy = true;
    const st = await wd.resetAndProbe();
    expect(st.state).toBe("healthy");
    expect(st.consecutiveFailures).toBe(0);
    expect(st.healAttempts).toBe(0);
    expect(st.zombieFunnelSuspected).toBe(false);
    expect(st.lastOkAt).toBeDefined();
  });

  test("unexpected child crash keeps isManagedIntentActive() true so watchdog auto-restarts Funnel", async () => {
    let exitFirst!: (code: number) => void;
    let spawns = 0;
    const ctrl = new TailscaleFunnelController({
      preflightFn: async () => ({
        installed: true,
        binPath: "tailscale",
        backendState: "Running",
        ready: true,
        detail: "Tailscale is running and signed in.",
      }),
      spawnFn: (): ManagedFunnelProcess => {
        spawns += 1;
        const exited = new Promise<number>((r) => {
          if (spawns === 1) exitFirst = r;
        });
        return {
          stdout: new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new TextEncoder().encode("Available on https://crash-test.ts.net/\n"));
            },
          }),
          stderr: new ReadableStream<Uint8Array>({ start() {} }),
          exited,
          kill() {},
        };
      },
    });

    const started = await ctrl.start(8788, 443);
    expect(started.ok).toBe(true);
    expect(ctrl.isRunning()).toBe(true);
    expect(ctrl.isManagedIntentActive()).toBe(true);

    // Simulate unexpected child crash
    exitFirst(1);
    await Bun.sleep(20);
    expect(ctrl.isRunning()).toBe(false);
    expect(ctrl.isManagedIntentActive()).toBe(true);
    expect(ctrl.getManagedUrl()).toBe("https://crash-test.ts.net");

    const wd = new TunnelWatchdog({
      port: 8788,
      instanceId: "inst-1",
      getPublicBaseUrl: () => "https://crash-test.ts.net",
      initialDelayMs: 0,
      isManagedTailscaleActive: () => ctrl.isManagedIntentActive(),
      getManagedTailscaleUrl: () => ctrl.getManagedUrl(),
      probeFn: async () => ({ configured: true, ok: false, reason: "unreachable" }),
      restartManagedTailscaleFn: async () => {
        const r = await ctrl.start(8788, 443);
        return { ok: r.ok, ...(r.error ? { error: r.error } : {}) };
      },
    });

    await wd.probeNow();
    const st = await wd.probeNow();
    expect(st.zombieFunnelSuspected).toBe(true);
    expect(st.healAttempts).toBe(1);
    expect(spawns).toBe(2);
    expect(ctrl.isRunning()).toBe(true);

    // Explicit stop clears intent
    await ctrl.stop();
    expect(ctrl.isManagedIntentActive()).toBe(false);
    expect(ctrl.getManagedUrl()).toBeNull();
  });

  test("continues monitoring with bounded retry when pending URL persistence callback rejects", async () => {
    const managedUrl = ["https", "://", "persist-retry.", "ts.net"].join("");
    let publishedUrl = "";
    let pendingPersist = true;
    let persistCalls = 0;
    let probeCalls = 0;
    let nowMs = 1_700_000_000_000;
    const scheduled: Array<{ id: number; cb: () => void; delayMs: number; cleared: boolean }> = [];
    let nextTimerId = 1;

    const wd = new TunnelWatchdog({
      port: 8788,
      instanceId: "inst-1",
      intervalMs: 60_000,
      postRestartVerifyDelayMs: 5_000,
      initialDelayMs: 60_000,
      now: () => nowMs,
      getPublicBaseUrl: () => publishedUrl,
      isManagedTailscaleActive: () => true,
      getManagedTailscaleUrl: () => managedUrl,
      hasPendingManagedTunnelPersist: () => pendingPersist,
      scheduleFn: (cb, delayMs) => {
        const entry = { id: nextTimerId++, cb, delayMs, cleared: false };
        scheduled.push(entry);
        return entry;
      },
      clearScheduleFn: (handle) => {
        const entry = handle as { cleared: boolean } | undefined;
        if (entry) entry.cleared = true;
      },
      probeFn: async (url) => {
        probeCalls += 1;
        expect(url).toBe(managedUrl);
        return { configured: true, ok: true };
      },
      restartManagedTailscaleFn: async () => {
        persistCalls += 1;
        if (persistCalls === 1) {
          throw new Error("unexpected sqlite driver fault");
        }
        publishedUrl = managedUrl;
        pendingPersist = false;
        return { ok: true };
      },
    });

    wd.start();
    expect(scheduled.length).toBe(1);

    // Must not reject when pending-persistence callback throws; must record error and schedule bounded retry
    const afterReject = await wd.probeNow();
    expect(persistCalls).toBe(1);
    expect(probeCalls).toBe(0);
    expect(afterReject.lastHealResult).toBe("persist failed: unexpected sqlite driver fault");
    expect(afterReject.lastError).toBe("unexpected sqlite driver fault");
    expect(afterReject.nextRetryDelayMs).toBe(5_000);
    expect(afterReject.nextRetryAt).toBe(new Date(nowMs + 5_000).toISOString());
    expect(scheduled.length).toBe(2);
    expect(scheduled[0]?.cleared).toBe(true);
    expect(scheduled[1]?.delayMs).toBe(5_000);
    expect(scheduled[1]?.cleared).toBe(false);

    // Fire the scheduled retry timer -> persistence succeeds and schedules post-publish verification probe
    nowMs += 5_000;
    scheduled[1]?.cb();
    await Bun.sleep(10);

    const afterPublish = wd.getStatus();
    expect(persistCalls).toBe(2);
    expect(afterPublish.lastHealResult).toBe("published");
    expect(afterPublish.lastError).toBeUndefined();
    expect(afterPublish.nextRetryAt).toBeUndefined();
    expect(scheduled.length).toBe(3);
    expect(scheduled[2]?.delayMs).toBe(5_000);

    // Fire verification probe timer -> watchdog converges to healthy
    nowMs += 5_000;
    scheduled[2]?.cb();
    await Bun.sleep(10);

    const afterVerify = wd.getStatus();
    expect(probeCalls).toBe(1);
    expect(afterVerify.state).toBe("healthy");
    expect(afterVerify.lastError).toBeUndefined();
    expect(scheduled.length).toBe(4);
    expect(scheduled[3]?.delayMs).toBe(60_000);

    wd.stop();
  });
});
