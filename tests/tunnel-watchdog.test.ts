import { describe, expect, test } from "bun:test";
import { TunnelWatchdog } from "../src/tunnel/watchdog.ts";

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

  test("2+ failures on managed Tailscale URL triggers zombie flag and bounded auto-heal with cooldown", async () => {
    let clock = 1_000_000;
    let restarts = 0;
    const wd = new TunnelWatchdog({
      port: 8788,
      instanceId: "inst-1",
      getPublicBaseUrl: () => "https://example.ts.net",
      initialDelayMs: 0,
      now: () => clock,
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

    // Failure #2 -> offline, zombieFunnelSuspected=true, heal attempt #1
    let st = await wd.probeNow();
    expect(st.state).toBe("offline");
    expect(st.zombieFunnelSuspected).toBe(true);
    expect(st.healAttempts).toBe(1);
    expect(restarts).toBe(1);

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
    expect(restarts).toBe(3);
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
});
