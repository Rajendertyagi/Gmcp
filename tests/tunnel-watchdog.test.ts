import { describe, expect, test } from "bun:test";
import { TunnelWatchdog } from "../src/tunnel/watchdog.ts";

describe("TunnelWatchdog", () => {
  test("stays idle and skips probe when publicBaseUrl is empty", async () => {
    let probed = 0;
    const wd = new TunnelWatchdog({
      port: 8788,
      instanceId: "inst-1",
      getPublicBaseUrl: () => "",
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
      probeFn: async () => ({ configured: true, ok: false, reason: "timeout" }),
      getTailscaleStatusFn: async () => ({ installed: true, state: "ours" }),
      stopFunnelFn: async () => {
        healed += 1;
        return { ok: true };
      },
      startFunnelFn: async () => ({ ok: true, installed: true, state: "ours" }),
    });

    const st = await wd.probeNow();
    expect(st.state).toBe("degraded");
    expect(st.consecutiveFailures).toBe(1);
    expect(st.zombieFunnelSuspected).toBe(false);
    expect(st.healAttempts).toBe(0);
    expect(healed).toBe(0);
  });

  test("2+ failures with Tailscale ours triggers zombie flag and bounded auto-heal with cooldown", async () => {
    let clock = 1_000_000;
    let stopCalls = 0;
    let startCalls = 0;
    const wd = new TunnelWatchdog({
      port: 8788,
      instanceId: "inst-1",
      getPublicBaseUrl: () => "https://example.ts.net",
      now: () => clock,
      probeFn: async () => ({ configured: true, ok: false, reason: "connection refused" }),
      getTailscaleStatusFn: async () => ({ installed: true, state: "ours" }),
      stopFunnelFn: async () => {
        stopCalls += 1;
        return { ok: true };
      },
      startFunnelFn: async () => {
        startCalls += 1;
        return { ok: true, installed: true, state: "ours" };
      },
    });

    // Failure #1 -> degraded
    await wd.probeNow();
    expect(stopCalls).toBe(0);

    // Failure #2 -> offline, zombieFunnelSuspected=true, heal attempt #1
    let st = await wd.probeNow();
    expect(st.state).toBe("offline");
    expect(st.zombieFunnelSuspected).toBe(true);
    expect(st.healAttempts).toBe(1);
    expect(stopCalls).toBe(1);
    expect(startCalls).toBe(1);

    // Immediately retry within 30s cooldown -> no second heal yet
    clock += 10_000;
    st = await wd.probeNow();
    expect(st.healAttempts).toBe(1);

    // After 30s cooldown -> heal attempt #2
    clock += 25_000;
    st = await wd.probeNow();
    expect(st.healAttempts).toBe(2);

    // Within 60s cooldown -> no third heal yet
    clock += 30_000;
    st = await wd.probeNow();
    expect(st.healAttempts).toBe(2);

    // After 60s cooldown -> heal attempt #3 (max)
    clock += 35_000;
    st = await wd.probeNow();
    expect(st.healAttempts).toBe(3);

    // Even after 120s+ -> capped at max 3 attempts
    clock += 300_000;
    st = await wd.probeNow();
    expect(st.healAttempts).toBe(3);
    expect(stopCalls).toBe(3);
    expect(startCalls).toBe(3);
  });

  test("healthy probe resets consecutiveFailures, healAttempts, and zombieFunnelSuspected", async () => {
    let healthy = false;
    const wd = new TunnelWatchdog({
      port: 8788,
      instanceId: "inst-1",
      getPublicBaseUrl: () => "https://example.ts.net",
      probeFn: async () => (healthy ? { configured: true, ok: true } : { configured: true, ok: false, reason: "down" }),
      getTailscaleStatusFn: async () => ({ installed: true, state: "ours" }),
      stopFunnelFn: async () => ({ ok: true }),
      startFunnelFn: async () => ({ ok: true, installed: true, state: "ours" }),
    });

    await wd.probeNow();
    await wd.probeNow();
    expect(wd.getStatus().zombieFunnelSuspected).toBe(true);
    expect(wd.getStatus().healAttempts).toBe(1);

    healthy = true;
    const st = await wd.probeNow();
    expect(st.state).toBe("healthy");
    expect(st.consecutiveFailures).toBe(0);
    expect(st.healAttempts).toBe(0);
    expect(st.zombieFunnelSuspected).toBe(false);
    expect(st.lastOkAt).toBeDefined();
  });
});
