# WP7-D Phase 1 Verification Report (Isolated Pre-Deployment)

Status: **All automated Phase 1 gates GREEN; Gate `G13a-1` full 4-hour wall-clock soak PENDING execution** (harness verified via 5s smoke run). Production executable (`E:\GMcp\gmcp.exe` on port `8788`), database (`data/`), and production Tailscale Funnel remain untouched.

## 1. Tested Build Provenance

| Property | Value |
| --- | --- |
| Source Commit | `8d0635954889af78d80cf99b46a149f08f3efb23` (`feat/git-manager-live-monitor`) |
| Isolated Compiled Binary | `%TEMP%\gmcp-wp7d-post.exe` (`118.67 MB`, never copied over `E:\GMcp\gmcp.exe`) |
| Compiled Binary SHA-256 | `17F8B0B10BC351F2D696A3891379456CCC5042B8F53E5E252411D37D63894D44` |
| Isolated `--sqlite-smoke` | `exit 0` (`wal`, `synchronous=2`, `foreignKeys=1`, `busyTimeout=500`, `serverLifecycleVerified: true`) |
| Tunnel Isolation | `autoStartTailscaleFunnel === false` verified via `GET /api/admin/state` on every run |

## 2. Gate `G12` Performance Comparison (`655f745` Baseline vs. Post-WP7 `8d06359`)

Raw post-WP7 JSON report: `docs/WP7_BENCH_POST_REPORT.json`.

| Metric | Baseline (`655f745`) | Post-WP7 (`8d06359`) | Gate `G12` Tolerance | Result |
| --- | ---: | ---: | --- | :---: |
| `coldStartupMs` | 132 ms | **161 ms** | `<= 232 ms` and `< 1,500 ms` | PASS |
| `idleRamMb` (2 procs) | 69.14 MB | **74.07 MB** | `<= 84.14 MB` and `<= 150 MB` | PASS |
| `activeRamMb` (2 procs) | 83.30 MB | **96.92 MB** | `<= 108.30 MB` and `<= 250 MB` | PASS |
| `restartMs` | 577 ms | **560 ms** | `<= 1,077 ms` and `< 10,000 ms` | PASS |
| `shutdownMs` | 267 ms | **271 ms** | `<= 517 ms` and `< 5,000 ms` | PASS |
| `orphans` | 0 | **0** | `0` (strict) | PASS |
| `webuiTabSwitchMedianMs` | 83 ms | **22.04 ms** (p95: 27.53 ms) | `<= 133 ms` and `< 500 ms` | PASS |
| `webuiFileOpenMedianMs` | 140 ms | **67.42 ms** (p95: 118.98 ms) | `<= 190 ms` and `< 500 ms` | PASS |
| `browserJsHeapMb` | 10.52 MB | **9.03 MB** | `<= 35.52 MB` | PASS |

## 3. Acceptance Gates Summary

| Gate | Status | Evidence |
| --- | :---: | --- |
| `G1`–`G4` (API parity, DB, MCP isolation, File ops) | PASS | WP7-A approved at `33748cf`; CI `374 pass, 0 fail` |
| `G5`–`G8` (Workspace UI, SSE, Async races, Pierre editor) | PASS | `scripts/wp7-cdp-verify.ts` 8/8 gates pass (`0` console/page errors), WP7-B approved at `3684b46` |
| `G9` (Lifecycle) | PASS | `tests/lifecycle-recovery.test.ts`, `tests/server-supervisor.test.ts`, `tests/tunnel-watchdog.test.ts` |
| `G10` (Dependencies) | PASS | WP7-C approved at `8c197a1` (`@pierre/diffs` exact `"1.7.3"`, zero transitive drift) |
| `G11` (Windows CI) | PASS | Run `#52981721091` on `8d06359` green (`374 pass, 0 fail, 4,111 assertions`) |
| `G12` (Performance) | PASS | `scripts/wp7-bench.ts` -> `docs/WP7_BENCH_POST_REPORT.json` (all 9 metrics within tolerance) |
| `G13a-2` (Isolated Tunnel-Drop Recovery Soak) | PASS | `scripts/wp7-soak-tunnel.ts` -> `docs/WP7_TUNNEL_SOAK_REPORT.json` (6/6 alternating `zombie_probe_drop` & `unexpected_process_crash` cycles recovered, `preflightCalls: 7`, `spawnCalls: 7`, `probeCalls: 42`, `healAttempts: 0` post-reset, zero real Tailscale calls) |
| `G13a-1` (4-Hour Isolated Compiled-Binary Soak) | PENDING 4h RUN | Harness committed at `scripts/wp7-soak-compiled.ts`. Smoke test verified end-to-end (`5,109 ms`, 4 samples, `maxRamMb: 77.43 MB`, `walErrors: 0`, `apiErrors: 0`, `exitCode: 0`, `orphans: 0`, `fullFourHourSoak: false`). Run full 4h duration before Phase 2 authorization: |

```powershell
bun run scripts/wp7-soak-compiled.ts --exe "$env:TEMP\gmcp-wp7d-post.exe" --duration-ms 14400000 --sample-interval-ms 30000 --out docs/WP7_COMPILED_SOAK_4H_REPORT.json
```

## 4. Untouched Production Boundaries
- `E:\GMcp\gmcp.exe` on port `8788`: untouched.
- `data/`, `data-backup-pre-sqlite/`, `docs/NEXT_PHASE_UX_CONFIG_PLAN.md`: untouched.
- Production Tailscale Funnel: untouched.
- `src/`, `web/`, `package.json`, `bun.lock`, `web/package.json`, `web/bun.lock`: zero changes in WP7-D Phase 1.
