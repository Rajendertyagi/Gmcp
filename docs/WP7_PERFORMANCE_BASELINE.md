# WP7 Pre-Modularization Performance Baseline (`655f745`)

Recorded before any WP7 code changes against a fresh compiled Windows x64 binary built from the approved WP6 baseline commit (`655f745`). Used as the reference baseline for Gate `G12` comparisons in WP7-D.

## 1. Environment & Binary Provenance

| Property | Value |
| --- | --- |
| Baseline Commit | `655f7459fb721e3029393e3e4c5b830118df8fa7` (`655f745`) |
| Runtime / Compiler | Bun `v1.5.0` (Windows x64) |
| Compiled Binary Size | `124.7 MB` (standalone executable, `--compile` with bundled `web/dist`) |
| Compiled Binary SHA-256 | `073399666FB559215A9CB76C116CD4E23BBC9610B7D463DFCE3D6A28C31AF4A8` |
| Browser Harness | Microsoft Edge (`msedge.exe`, `--headless=new`, `1440x900`, raw CDP) |
| Isolation Controls | Temp `GMCP_DATA_DIR`, ephemeral `127.0.0.1` port, `autoStartTailscaleFunnel: false` (verified via `GET /api/admin/state`), 2 isolated temp Git repos (`repo-alpha`, `repo-beta`), isolated `--user-data-dir` Edge profile |
| Production Impact | Zero (`E:\GMcp\gmcp.exe` on port `8788` and production Tailscale Funnel untouched) |

## 2. Recorded Gate `G12` Baseline Metrics

| Metric | Recorded Value (Primary Run) | Secondary Run | Gate `G12` Post-WP7 Regression Ceiling |
| --- | --- | --- | --- |
| `coldStartupMs` | **132 ms** | 143 ms | `<= baseline * 1.15` or `+150 ms` (max ~282 ms) |
| `idleRamMb` (supervisor + worker, 2 procs) | **69.14 MB** | 69.11 MB | `<= baseline * 1.10` or `+15 MB` (max ~84.1 MB) |
| `activeRamMb` (40 API calls + WebUI SSE, 2 procs) | **83.30 MB** | 83.17 MB | `<= baseline * 1.15` or `+25 MB` (max ~108.3 MB) |
| `restartMs` (`POST /api/admin/server/restart` -> new `instanceId`) | **577 ms** | 532 ms | `<= baseline * 1.20` or `+500 ms` (max ~1,077 ms) |
| `shutdownMs` (`POST /api/admin/server/stop` -> exit `0`) | **267 ms** | 262 ms | `<= baseline * 1.20` or `+500 ms` (max ~767 ms) |
| `orphans` (surviving processes after stop) | **0** | 0 | `0` (strict) |
| `webuiTabSwitchMs` (10 `repo-alpha` <-> `repo-beta` switches) | **83 ms median** / **235 ms p95** | 69 ms median / 182 ms p95 | `<= baseline * 1.20` or `+50 ms` |
| `webuiFileOpenMs` (5 file opens in `FileViewer`) | **140 ms median** / **227 ms p95** | — | `<= baseline * 1.20` or `+50 ms` |
| `browserJsHeapMb` (`Performance.getMetrics` `JSHeapUsedSize`) | **10.52 MB** | 10.48 MB | `<= baseline * 1.20` or `+15 MB` (max ~25.5 MB) |

## 3. Raw Samples (Primary Run)

- **Server lifecycle (`port: 57037`):**
  - `instanceIdBefore`: `01a2cb36-fcbc-77ff-9702-c18b48b5393c`
  - `instanceIdAfter`: `01a2cb37-6b32-72b8-832e-d14ece4b3219`
  - `exitCode`: `0`, `orphans`: `0`
- **WebUI repo switch samples (ms):** `[235, 92, 98, 63, 27, 65, 73, 93, 71, 134]`
- **WebUI file open samples (ms, 5 files: `README.md`, `file-1.ts`..`file-4.ts`):** `[140, 76, 162, 227, 79]`

## 4. Workload Summary

1. Spawn compiled executable supervised (without `GMCP_SUPERVISED` inherited) against empty temp `GMCP_DATA_DIR` and ephemeral port; measure time to `GET /health` HTTP `200`.
2. Sleep 2s; sum `WorkingSet64` across supervisor + worker processes (`idleRamMb`).
3. Verify `autoStartTailscaleFunnel === false` via `GET /api/admin/state`; register 2 isolated temp Git repositories (`repo-alpha`, `repo-beta`); execute 40 concurrent/batched Admin API requests (`repos`, `files`, `file`, `git/status`, `git/changes`, `storage/status`).
4. Launch isolated headless Edge (`1440x900`) over raw CDP, load `/admin`, perform 10 `repo-alpha` <-> `repo-beta` workspace switches, open 5 files in `FileViewer`, read `JSHeapUsedSize`, and measure active server RAM (`activeRamMb`).
5. Trigger `POST /api/admin/server/restart` and measure time until `/health` reports a new `instanceId` (`restartMs`).
6. Trigger `POST /api/admin/server/stop`, wait for clean exit `0` (`shutdownMs`), and verify `0` surviving processes (`orphans`).
