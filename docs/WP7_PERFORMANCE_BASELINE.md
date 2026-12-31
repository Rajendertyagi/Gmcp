# WP7 Pre-Modularization Performance Baseline (`655f745`)

Recorded before any WP7 code changes against a fresh compiled Windows x64 binary built from the approved WP6 baseline commit (`655f745`). Serves as the pre-WP7 reference snapshot; in WP7-D, the committed `scripts/wp7-bench.ts` harness will also run an identical unified workload against both compiled `655f745` and compiled post-WP7 `HEAD` for apples-to-apples Gate `G12` verification.

## 1. Environment & Binary Provenance

| Property | Value |
| --- | --- |
| Baseline Commit | `655f7459fb721e3029393e3e4c5b830118df8fa7` (`655f745`) |
| Runtime / Compiler | Bun `v1.5.0` (Windows x64) |
| Compiled Binary Size | `124.7 MB` (standalone executable, `--compile` with bundled `web/dist`) |
| Compiled Binary SHA-256 | `073399666FB559215A9CB76C116CD4E23BBC9610B7D463DFCE3D6A28C31AF4A8` |
| Browser Harness | Microsoft Edge (`msedge.exe`, `--headless=new`, `1440x900`, raw CDP) |
| Isolation Controls | Temp `GMCP_DATA_DIR`, ephemeral `127.0.0.1` port, `autoStartTailscaleFunnel: false` (verified via `GET /api/admin/state`), isolated temp Git repos, isolated `--user-data-dir` Edge profile |
| Production Impact | Zero (`E:\GMcp\gmcp.exe` on port `8788` and production Tailscale Funnel untouched) |

## 2. Recorded Gate `G12` Baseline Metrics

Ceilings match `docs/GMcp_WP7_Modularization_Plan.md` §8 Gate `G12` verbatim.

| Metric | Primary Run | Secondary Run | Source Run | Gate `G12` Post-WP7 Tolerance |
| --- | --- | --- | --- | --- |
| `coldStartupMs` | **132 ms** | 143 ms | Run A (2-repo full lifecycle) | `<= max(baseline + 100 ms, baseline * 1.15)` and `< 1,500 ms` |
| `idleRamMb` (supervisor + worker, 2 procs) | **69.14 MB** | 69.11 MB | Run A (2-repo full lifecycle) | `<= 150 MB` and `<= baseline + 15 MB` |
| `activeRamMb` (40 API calls + WebUI SSE, 2 procs) | **83.30 MB** | 83.17 MB | Run A (2-repo full lifecycle) | `<= 250 MB` and `<= baseline + 25 MB` |
| `restartMs` (`POST /api/admin/server/restart` -> new `instanceId`) | **577 ms** | 532 ms | Run A (2-repo full lifecycle) | `< 10,000 ms` and `<= baseline + 500 ms` |
| `shutdownMs` (`POST /api/admin/server/stop` -> exit `0`) | **267 ms** | 262 ms | Run A (2-repo full lifecycle) | `< 5,000 ms` and `<= baseline + 250 ms` |
| `orphans` (surviving processes after stop) | **0** | 0 | Run A & Run B | `0` (strict) |
| `webuiTabSwitchMs` (10 `repo-alpha` <-> `repo-beta` switches) | **83 ms median** / **235 ms p95** | 69 ms median / 182 ms p95 | Run A (2-repo full lifecycle) | `<= max(baseline + 50 ms, baseline * 1.20)` and `< 500 ms` |
| `webuiFileOpenMs` (5 file opens in Pierre `FileViewer`) | **140 ms median** / **227 ms p95** | — | Run B (1-repo 5-file open) | `<= max(baseline + 50 ms, baseline * 1.20)` and `< 500 ms` |
| `browserJsHeapMb` (`Performance.getMetrics` `JSHeapUsedSize`) | **10.52 MB** | 10.48 MB | Run A (2-repo full lifecycle) | `<= baseline + 25 MB` (no monotonic leak after GC) |

## 3. Raw Samples

- **Run A — Server lifecycle & 2-repo WebUI workload (`port: 57037`):**
  - `instanceIdBefore`: `01a2cb36-fcbc-77ff-9702-c18b48b5393c`
  - `instanceIdAfter`: `01a2cb37-6b32-72b8-832e-d14ece4b3219`
  - `exitCode`: `0`, `orphans`: `0`
  - WebUI repo switch samples (ms, 10 `repo-alpha` <-> `repo-beta` switches): `[235, 92, 98, 63, 27, 65, 73, 93, 71, 134]`
- **Run B — Dedicated Pierre (`@pierre/diffs`) `FileViewer` open workload (1 isolated temp Git repo, 5 root files: `README.md`, `file-1.ts`..`file-4.ts`):**
  - WebUI file open samples (ms): `[140, 76, 162, 227, 79]`
  - `exitCode`: `0`, `orphans`: `0`

## 4. Methodology & WP7-D Reproducibility Note

1. **Run A (2-repo lifecycle, RAM, repo-switch & JS heap):** Spawned compiled `655f745` executable supervised (stripping inherited `GMCP_SUPERVISED` / `GMCP_JOB_BARRIER` / `GMCP_NO_SUPERVISOR`) against an empty temp `GMCP_DATA_DIR` and ephemeral port; measured `coldStartupMs` to `GET /health` HTTP `200`; slept 2s and summed `WorkingSet64` across supervisor + worker (`idleRamMb`); verified `autoStartTailscaleFunnel === false` via `GET /api/admin/state`; registered 2 isolated temp Git repositories (`repo-alpha`, `repo-beta`); executed 40 batched Admin API calls (`repos`, `files`, `file`, `git/status`, `git/changes`, `storage/status`); opened `/admin` in isolated headless Edge (`1440x900`) over raw CDP, measured 10 `repo-alpha` <-> `repo-beta` switches, read `JSHeapUsedSize` and `activeRamMb`; then triggered `POST /api/admin/server/restart` (`restartMs` to new `instanceId`) and `POST /api/admin/server/stop` (`shutdownMs` to exit `0` and `0` orphans).
2. **Run B (Pierre `FileViewer` open latency):** Measured separately against the same compiled `655f745` executable with 1 isolated temp Git repo (`repo-alpha`, 5 root files) in headless Edge (`1440x900`), waiting on the `FileViewer` header + Pierre editor cursor indicator (`Ln 1, Col 1`) for each file click.
3. **WP7-D Unified Benchmark (`scripts/wp7-bench.ts`):** Temporary `%TEMP%` baseline scripts were cleaned up after recording this snapshot. In WP7-D, the committed `scripts/wp7-bench.ts` harness will execute a single unified workload identically against compiled `655f745` and compiled post-WP7 `HEAD` so Gate `G12` comparisons have zero harness drift.
