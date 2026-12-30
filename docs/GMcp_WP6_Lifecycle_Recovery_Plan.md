# GMcp — WP6 Implementation Plan: Windows Lifecycle, Tunnel Auto-Recovery & Curated Settings

- **Status:** **Authoritative WP6 Specification (Plan Mode — Pending Independent Audit & Owner Approval)**
- **Baseline Commit:** `2acf17f987c71c64cf8cdbb6de64abfe12d5c79b` (`2acf17f`, WP5 closed & accepted, Windows CI `#52802203402` green)
- **Target Branch:** `feat/git-manager-live-monitor`
- **Target Runtime:** Windows 11 x64 · Bun `1.5.0` (single compiled `gmcp.exe`, zero new dependencies)
- **Parent Plan:** [`docs/FOUNDATION_STABILIZATION_PLAN.md`](./FOUNDATION_STABILIZATION_PLAN.md)
- **Out of Scope:** Live production `gmcp.exe` (port `8788`), `data/`, `data-backup-pre-sqlite/`, `docs/NEXT_PHASE_UX_CONFIG_PLAN.md`, `package.json`, `bun.lock`, `origin/master`, AI memory, and WP7 (`routes-admin-v2.ts` / `RepoWorkspacePage.tsx` split & `@pierre/diffs` pinning).

---

## 1. Codebase Verification & Resolved Design Findings

Every proposed WP6 change was verified directly against `2acf17f` source files and tested empirically on Windows 11 x64 with Bun `1.5.0`:

| # | Area | Verified Codebase Evidence (`2acf17f`) | Concrete Gap / Defect | WP6 Resolution |
| :--- | :--- | :--- | :--- | :--- |
| 1 | **Windows Job Objects (Feasibility Resolved)** | `src/ops/supervisor.ts:111` calls `activeProc.kill()`, which on Windows calls `TerminateProcess` on the worker PID only, leaving child/grandchild processes orphaned. | No OS process-tree ownership or forced tree-kill in `supervisor.ts`. | **Empirically verified** in `%TEMP%` on Windows 11 x64 + Bun `1.5.0`: `bun:ffi` + `kernel32.dll` Job Objects (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) work in **both** `bun run` and `bun build --compile` `.exe` (`0 ms` tree teardown, zero dependencies, zero native addons). Add `src/ops/win-job.ts` with automatic fallback to `killPidTreeSafe()` (`taskkill /T /F /PID`). |
| 2 | **Graceful Worker Stop on Windows** | `src/ops/supervisor.ts:104-116` invokes `activeProc.kill()` immediately on `SIGINT`/`SIGTERM`/abort. | On Windows, `activeProc.kill()` hard-terminates the worker without running `server.ts:stop()` (skipping MCP drain, SQLite WAL checkpoint, and tunnel cleanup). | Use Bun native `ipc` between supervisor and worker (`gmcp:ready` → `gmcp:shutdown`), waiting up to `gracefulStopTimeoutMs` (`5,500 ms`) for clean `server.ts:stop()` drain before escalating to `job.terminate()` + `killPidTreeSafe()`. |
| 3 | **Shutdown Ordering Race (Watchdog vs Tunnel)** | `src/server.ts:573-585` calls synchronous `watchdog.stop()` (timers only) before `tailscaleController.stop()`; `watchdog.suspend()` is only awaited later in `maintenance.drainAndClose()` (`src/store/backup.ts:2987`). | An in-flight `probeNow()` / `restartManagedTailscaleFn()` can race with `tailscaleController.stop()` during shutdown. | Await `withTimeout(watchdog.suspend(), 1_500, "watchdog")` **before** `tailscaleController.stop()` in `server.ts:stop()`. |
| 4 | **Duplicate Stop / Restart Requests** | `src/http/routes-admin-v2.ts:1632-1649` (`restartServer`) and `:1873-1881` (`stopServer`) have no re-entrancy latch during the `250 ms` timer window. | Repeated clicks/requests within `250 ms` can invoke `scheduleSelfRestart()` multiple times (spawning duplicate workers) or double-trigger shutdown. | Add an idempotent `lifecycleActionInProgress` latch in `routes-admin-v2.ts` plus single-worker invariant in `supervisor.ts`. |
| 5 | **Fixed Restart Delay & Port Ownership** | `src/ops/supervisor.ts:148, 194` uses fixed delays (`200 ms` on exit `75`, `1,000 ms` on crash) without checking port availability. | Replacement worker can fail with `EADDRINUSE` if sockets linger, or loop against an unrelated process occupying the port. | Add bounded `waitForPortAvailable(bindHost, port)` in `src/ops/restart-policy.ts` (`node:net` bind check). **Never** kill unrelated processes; if still occupied after timeout, log `port_occupied` and halt restart cleanly. |
| 6 | **Tunnel Watchdog 3-Attempt Cap & 60s Coupling** | `src/tunnel/watchdog.ts:34-35, 199-252` hard-caps healing at `MAX_HEAL_ATTEMPTS = 3`, resets `healAttempts = 0` on 1 healthy probe, and only checks cooldown inside the `60 s` `setInterval`. | Permanently abandons recovery after 3 attempts; short retry delays (`5s`/`15s`/`30s`) cannot fire on time; flapping tunnel resets backoff immediately; stale async probes can mutate state after URL change. | Replace with single-timer scheduler, continuous capped backoff (`5s → 15s → 30s → 60s → 120s → 300s` + `±15%` bounded jitter), `120 s` continuous healthy requirement before reset, and epoch `generation` cancellation guard. |
| 7 | **Managed Intent Leak on URL Override / Manual Stop** | `src/http/routes-admin.ts:286` checks `deps.tailscale?.isRunning()` only; `routes-admin-v2.ts:1479` only calls `watchdog.markIdle()` when `clearPublic` is true. | If Funnel crashed (`isRunning() === false`, `wantRunning === true`) and user switches to Cloudflare/ngrok, managed intent is not cleared; manual `tsStop` does not cancel pending watchdog recovery if URL differed. | Check `isRunning() || isManagedIntentActive()` in `configPost`, call `watchdog.cancelRecovery()` on manual `tsStop`, and support targeted `tailscale funnel --https=<port> off` (never global `reset`). |
| 8 | **Curated Settings Without New Framework** | `src/config.ts:39-233` already centralizes all 17 `LIMIT_SPECS` + Zod schemas + clamping; `web/src/pages/SettingsPage.tsx` already renders them; `src/config/limits.ts` does not exist. | All 17 limits and advanced network/auth controls are shown flat at top level; `autoStartTailscaleFunnel` is missing from `SettingsPage.tsx`. | Keep `src/config.ts` as single source of truth (no new `src/config/limits.ts` or DB migration). Add `tier: "common" | "advanced"` to `LimitSpec`, expose 11 curated controls at top level with explicit `Applies live` / `Restart required` badges, and move remaining settings into a collapsible **Advanced** section. |

---

## 2. Empirical Windows Job Object Feasibility Verification

Before finalizing WP6-A, a standalone verification script was executed in `%TEMP%` (zero repository edits) on the target machine (Windows 11 x64, Bun `1.5.0`) using `bun:ffi` (`kernel32.dll`) to spawn `cmd.exe /d /c "ping -n 30 127.0.0.1 > nul"` (parent + grandchild), attach the child to a Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, and close the Job Object handle:

- **`bun run` result:** `{"ok":true,"exitCode":5,"elapsedMs":0}`
- **`bun build --compile` result:** bundled in `9 ms`, compiled `.exe` in `318 ms`, executed with `{"ok":true,"exitCode":5,"elapsedMs":0}`

### Verified Win32 x64 / ARM64 ABI Contract (`src/ops/win-job.ts`)
- **DLL:** `kernel32.dll` via `dlopen` (loaded lazily on `process.platform === "win32" && (process.arch === "x64" || process.arch === "arm64")`).
- **Symbols:**
  - `CreateJobObjectW(ptr, ptr) -> ptr`
  - `SetInformationJobObject(ptr, u32, ptr, u32) -> i32`
  - `OpenProcess(u32, i32, u32) -> ptr`
  - `AssignProcessToJobObject(ptr, ptr) -> i32`
  - `TerminateJobObject(ptr, u32) -> i32`
  - `CloseHandle(ptr) -> i32`
  - `GetLastError() -> u32`
- **Constants & Struct Layout:**
  - `JobObjectExtendedLimitInformation = 9`
  - `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000`
  - `PROCESS_SET_QUOTA = 0x0100`, `PROCESS_TERMINATE = 0x0001`
  - `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` = `144` bytes on 64-bit Windows (`BasicLimitInformation.LimitFlags` at byte offset `16`, `uint32` little-endian).
- **Fallback Guarantee:** If `dlopen`, `CreateJobObjectW`, `SetInformationJobObject`, `OpenProcess`, or `AssignProcessToJobObject` fails (e.g., `ERROR_ACCESS_DENIED` in a restricted nested-job environment), `createWinJobObject()` returns `null` (or `assignPid()` returns `false`), logs a single diagnostic warning, and the supervisor automatically falls back to `killPidTreeSafe(pid)` (`taskkill /T /F /PID <pid>`).

---

## 3. Package-by-Package File Changes & Contracts

### WP6-A — Windows Process Lifecycle

| File | Action | Exact Changes |
| :--- | :--- | :--- |
| `src/ops/win-job.ts` | **Create** | Implement `WinJobHandle` (`assignPid(pid): boolean`, `terminate(exitCode?: number): boolean`, `close(): void`) and `createWinJobObject(): WinJobHandle \| null` using `bun:ffi` + `kernel32.dll` (144-byte `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`). No-op returning `null` on non-Windows or non-64-bit architectures. |
| `src/ops/restart-policy.ts` | **Modify** | Add `isPortAvailable(host: string, port: number): Promise<boolean>` and `waitForPortAvailable(host: string, port: number, opts?: { timeoutMs?: number; pollIntervalMs?: number; signal?: AbortSignal; checkPortFn?: (host: string, port: number) => Promise<boolean> }): Promise<{ available: boolean; waitedMs: number; aborted: boolean }>`. Uses `node:net` `createServer().listen({ host, port, exclusive: true })` and closes immediately on `listening`. Never interacts with or terminates any process holding the port. |
| `src/ops/supervisor.ts` | **Modify** | 1. Extend `CrashLogEntry.action` with `"port_occupied"`.<br>2. Extend `SupervisorOptions` with optional `gracefulStopTimeoutMs` (default `5_500`), `portReleaseTimeoutMs` (default `5_000`), `portCheckHost` / `portCheckPort` / `skipPortCheck` (for unit tests), `checkPortFn`, and `createJobObjectFn`.<br>3. **Per-worker Job Object lifecycle:** Before/immediately upon `Bun.spawn(workerArgv, { ..., ipc })`, create a fresh `WinJobHandle` and call `job.assignPid(proc.pid)`. Keep a single `activeWorker` record (`proc`, `pid`, `job`, `ipcReady`).<br>4. **Graceful stop with escalation:** On `requestStop(reason)`, guard with `stopRequested` idempotency latch; if `activeWorker.ipcReady`, send `{ type: "gmcp:shutdown", reason }` via `proc.send()` and await `proc.exited` up to `gracefulStopTimeoutMs`; if not `ipcReady` or timeout expires, escalate to `job?.terminate(1)` + `await killPidTreeSafe(pid)` (guarded so `proc.kill()` is also called on POSIX).<br>5. **Post-exit tree cleanup:** In `finally` after every worker exit (normal, exit `75`, or crash), call `job?.close()` (reaping any lingering children via `KILL_ON_JOB_CLOSE`); if `!jobAttached`, call `await killPidTreeSafe(pid)` so zero owned children survive.<br>6. **Port-release verification before replacement spawn:** Before spawning a replacement worker after exit `75` or crash (when `!skipPortCheck`), read target `{ bindHost, port }` from `loadBootstrapConfig(dataDir, baseEnv)` (falling back to `DEFAULT_BOOTSTRAP_CONFIG` + env overrides on read error) and call `waitForPortAvailable(bindHost, port, { timeoutMs: portReleaseTimeoutMs, signal: stopSignal })`. If `aborted`, return `0`. If `!available`, log `[gmcp-supervisor] port <host>:<port> still occupied after <ms>ms; refusing to terminate unrelated process`, write `action: "port_occupied"` to `crash.log`, emit `onEvent`, and return exit code `1` (never killing unrelated processes, never spinning).<br>7. Preserve `RESTART_EXIT_CODE = 75` (resets crash counter to `0`, no crash log entry) and existing `evaluateRestartBudget()` crash budget (`DEFAULT_MAX_CRASH_RESTARTS = 3`, `DEFAULT_STABLE_UPTIME_MS = 60_000`). |
| `src/server.ts` | **Modify** | 1. **Shutdown ordering fix (`stop()`, lines `567-614`):**<br>   - Step 1: `maintenance.beginShutdownDrain()`, `gitApprovals.dispose()`, `shutdownAbort.abort()`, start `server.stop(false)`.<br>   - Step 2: Await `withTimeout(watchdog.suspend(), 1_500, "watchdog")` **first**, before stopping Tailscale, so no in-flight auto-heal can race with teardown.<br>   - Step 3: `Promise.all` for `tailscaleController.stop({ skipStatus: true })`, `killActiveCommands()` (which also calls `killAllManagedProcesses()`), `closeWebDebugSession()`, and `closeAllSessions()`.<br>   - Step 4: `maintenance.drainAndClose()` (drains active DB ops, checkpoints & closes SQLite, releases `data/.gmcp.lock` only when `activeDbOps === 0 && !isMaintenanceBusy()`).<br>   - Step 5: Finish `gracefulHttpStop` + `server.stop(true)` fallback.<br>2. **Supervisor IPC listener:** When `process.env.GMCP_SUPERVISED === "1"` and `options.registerSignalHandlers` is true, listen on `process.on("message", ...)` for `{ type: "gmcp:shutdown", reason?: string }` → calls `requestShutdown(msg.reason ?? "supervisor_stop", 0)`, and send `{ type: "gmcp:ready", instanceId, port: boundPort }` via `process.send?.(...)` once the server is listening (also clean up listener on `stop()`). |
| `src/index.ts` | **Modify** | Pass `env: process.env` explicitly into `runSupervised({ dataDir, env: process.env })` and keep `--sqlite-smoke` and `GMCP_SUPERVISED` / `GMCP_NO_SUPERVISOR` routing intact. |
| `src/http/routes-admin-v2.ts` | **Modify** | Add a module-local `lifecycleActionInProgress: "restart" \| "stop" \| null = null` latch in `createAdminV2Routes` so repeated `POST /api/admin/server/restart` (`:1632`) or `POST /api/admin/server/stop` (`:1873`) requests within the `250 ms` delay window return `{ ok: true, alreadyInProgress: true, scheduled: true, ... }` without invoking `scheduleSelfRestart()` or `requestShutdown()` a second time. |

---

### WP6-B — Tunnel Auto-Recovery

| File | Action | Exact Changes |
| :--- | :--- | :--- |
| `src/tunnel/watchdog.ts` | **Modify** | 1. **Continuous capped backoff constants:**<br>   - `RECOVERY_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000] as const`<br>   - `RECOVERY_MAX_BACKOFF_MS = 300_000`<br>   - `RECOVERY_JITTER_RATIO = 0.15` (`±15%`, clamped to `[1_000, RECOVERY_MAX_BACKOFF_MS]`)<br>   - `STABLE_HEALTH_RESET_MS = 120_000` (2 minutes of continuous observed healthy operation)<br>2. **Injectable deterministic hooks on `TunnelWatchdogOptions`:** Add optional `random?: () => number`, `stableHealthResetMs?: number`, `backoffScheduleMs?: readonly number[]`, `jitterRatio?: number`, and optional `scheduleFn` / `clearScheduleFn` (defaulting to `setTimeout`/`clearTimeout` with `.unref()`).<br>3. **Single unified timer loop (zero overlapping timers):** Replace `setInterval` + `initialTimer` with a single `nextTimer` handle managed by `scheduleNext(delayMs)`. Normal healthy/degraded/idle monitoring schedules at `intervalMs` (`60_000 ms`). Active recovery schedules at the computed backoff delay (`5s..300s`), so short retry delays execute accurately without waiting for the 60s normal interval.<br>4. **Epoch cancellation (`generation` counter):** Increment `generation` in `stop()`, `suspend()`, `markIdle()`, `resetAndProbe()`, `cancelRecovery()`, and whenever normalized `getPublicBaseUrl()` changes between probes. Every async boundary (`await probeFn(...)`, before/after `await restartManagedTailscaleFn()`) checks `gen === this.generation && !this.suspended`; stale completions are discarded without mutating state or triggering restarts.<br>5. **Two-failure trigger & continuous recovery:**<br>   - Failure #1 → `state = "degraded"`, `zombieFunnelSuspected = false`, no restart.<br>   - Failure #2+ → `state = "offline"`. Compute `matchesManaged = isManagedTailscaleActive() && Boolean(managedUrl) && normalizeOrigin(baseUrl) === normalizeOrigin(managedUrl)`. Set `zombieFunnelSuspected = matchesManaged`.<br>   - If `!matchesManaged` (Cloudflare Tunnel, ngrok, custom HTTPS): never call `restartManagedTailscaleFn()`; stay on normal `60_000 ms` monitoring.<br>   - If `matchesManaged && allowAutoHeal && restartManagedTailscaleFn`: never abandon after 3 attempts; increment `healAttempts`, call `restartManagedTailscaleFn()`, record `lastHealAttemptAt` and `lastHealResult`, and schedule the next recovery check/retry using `computeBackoffDelayMs(healAttempts)` (recording `nextRetryAt` and `nextRetryDelayMs`).<br>6. **2-minute stable-health reset:**<br>   - On healthy probe when `healAttempts > 0`: set `state = "healthy"`, `consecutiveFailures = 0`, `zombieFunnelSuspected = false`, `lastError = undefined`, `nextRetryAt = undefined`, `nextRetryDelayMs = undefined`. Set `healthySinceMs ??= tsMs`. Reset `healAttempts = 0` and clear `healthySinceMs` **only** when `tsMs - healthySinceMs >= stableHealthResetMs` (`120_000 ms`).<br>   - If a failure occurs before `stableHealthResetMs` elapses, clear `healthySinceMs` while preserving `healAttempts` so backoff continues from its current rung.<br>7. **Extended `WatchdogStatus`:** Keep all existing fields, set `maxHealAttempts: null` (unbounded continuous recovery), and add `recovering: boolean`, `nextRetryAt?: string`, `nextRetryDelayMs?: number`, `healthySinceAt?: string`, `stableResetRemainingMs?: number`.<br>8. **Maintenance suspend/resume:** `suspend()` increments `generation`, clears `nextTimer`, clears `nextRetryAt`, sets `suspended = true`, and awaits `activeProbePromise` (which covers both probe and in-flight restart). `resume(restartTimers = true)` clears `suspended` and reschedules cleanly. Add `cancelRecovery()` for manual stop/URL change without marking idle when an external URL is configured. |
| `src/tunnel/tailscale.ts` | **Modify** | 1. Keep `withLock()` serialization across `start()`, `stop()`, and watchdog-triggered restarts so manual and automatic operations can never overlap.<br>2. Add targeted `turnOffFunnelPort(bin: string, httpsPort: TailscaleHttpsPort)` invoking `tailscale funnel --https=<httpsPort> off` (documented Tailscale CLI targeted shutdown — **never** `tailscale funnel reset`). Use it only as a targeted cleanup helper when stopping a GMcp-owned Funnel port if a stale foreground mapping remains on that port; never touch other Tailscale Serve/Funnel ports. |
| `src/tunnel/health-check.ts` | **Verify / Minor** | Keep existing `checkPublicHealth()` (`instanceId` verification, `AbortSignal.timeout`) and `checkOAuthDiscovery()` contracts unchanged; ensure optional `signal?: AbortSignal` parameter can be passed if needed for clean abort on shutdown/URL change. |
| `src/http/routes-admin.ts` | **Modify** | In `configPost` (`:286`): check `deps.tailscale && (deps.tailscale.isRunning() \|\| deps.tailscale.isManagedIntentActive())` when `publicBaseUrl` is cleared or changed away from the managed Tailscale origin so crashed-but-intended Funnel state is cleanly stopped and `watchdog.cancelRecovery()` / `resetAndProbe()` cancels any stale recovery loop. |
| `src/http/routes-admin-v2.ts` | **Modify** | In `tsStop` (`:1451-1481`): always call `deps.watchdog?.cancelRecovery()` (and `markIdle()` when `clearPublic` is true) so manual Funnel stop immediately cancels any scheduled recovery attempt. |
| `web/src/lib/api/types.ts` | **Modify** | Update `WatchdogStatus` to match backend (`maxHealAttempts: number \| null`, `recovering?: boolean`, `nextRetryAt?: string`, `nextRetryDelayMs?: number`, `healthySinceAt?: string`, `stableResetRemainingMs?: number`). |
| `web/src/pages/TunnelPage.tsx` | **Modify** | Update the Watchdog cell (`:306-334`) to show `state`, retry count (`retries=${wd.healAttempts}`, dropping `/3`), next retry countdown/timestamp when `wd.nextRetryAt` is set, stabilizing health note when `wd.healAttempts > 0 && wd.state === "healthy"`, and `lastError` / `lastHealResult`. |

---

### WP6-C — Curated Settings Consolidation

No new settings framework, no new `src/config/limits.ts`, and no SQLite schema migration. Reuse `src/config.ts`, `LIMIT_SPECS`, Zod schemas, `clampLimitsPatch`, `SqliteAppConfigStore`, and `data/config.json` bootstrap config directly.

#### Curated Top-Level Controls (11 Controls)

| # | Control Label | Config Key | Storage | Applies | Source / Validation |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | **Server port** | `port` | Bootstrap `data/config.json` | **Restart required** | `appConfigSchema.shape.port` (`1..65535`) |
| 2 | **Bind host** | `bindHost` | Bootstrap `data/config.json` | **Restart required** | `appConfigSchema.shape.bindHost` (non-empty) |
| 3 | **Public HTTPS URL** | `publicBaseUrl` | SQLite `settings` | **Live** | `configPost` HTTPS/loopback URL validation |
| 4 | **Tailscale auto-start** | `autoStartTailscaleFunnel` | SQLite `settings` | **Live** (used on boot) | `appConfigSchema.shape.autoStartTailscaleFunnel` |
| 5 | **Stateful session idle timeout** | `limits.statefulSessionIdleMinutes` | SQLite `settings` | **Live** | `LIMIT_SPECS` (`tier: "common"`, `5..1440 min`) |
| 6 | **Request timeout** | `limits.requestTimeoutMs` | SQLite `settings` | **Live** | `LIMIT_SPECS` (`tier: "common"`, `1000..3600000 ms`) |
| 7 | **Command timeout** | `limits.cmdTimeoutMs` | SQLite `settings` | **Live** | `LIMIT_SPECS` (`tier: "common"`, `1000..3600000 ms`) |
| 8 | **Max file read size** | `limits.maxFileReadBytes` | SQLite `settings` | **Live** | `LIMIT_SPECS` (`tier: "common"`, `4096..268435456 B`) |
| 9 | **Max file write size** | `limits.maxFileWriteBytes` | SQLite `settings` | **Live** | `LIMIT_SPECS` (`tier: "common"`, `4096..268435456 B`) |
| 10 | **Event retention** | `limits.eventRetentionDays` | SQLite `settings` | **Live** (`destructiveOnLower`) | `LIMIT_SPECS` (`tier: "common"`, `1..90 days`) |
| 11 | **Allow edits without backup** | `allowEditsWithoutBackup` | SQLite `settings` | **Live** | `appConfigSchema.shape.allowEditsWithoutBackup` |

#### Advanced Section (Collapsed by Default, Auto-Expands on Validation Error)
- **Transport & Access:** `mcpTransportMode`, `localAuthMode`, `defaultProfile`
- **OAuth Redirect Hosts & CORS:** `allowedRedirectHosts`, `allowedCorsOrigins`
- **Advanced Limits (11 remaining `LIMIT_SPECS` with `tier: "advanced"`):** `eventMaxItemsPerRepo`, `eventInitialPageSize`, `eventTotalByteBudgetMb`, `eventMaxOutputChars`, `eventMaxDiffChars`, `maxJsonBodyBytes`, `maxToolArgBytes`, `maxConcurrentCmdPerRepo`, `maxCmdOutputBytes`, `maxLogTailBytes`, `maxAuditFileBytes` (grouped by `GROUP_META`, preserving per-field Reset, Reset all to defaults, legacy out-of-range warnings, and destructive-lower confirmation).

| File | Action | Exact Changes |
| :--- | :--- | :--- |
| `src/config.ts` | **Modify** | Add `export type LimitTier = "common" \| "advanced";` and required `tier: LimitTier` property on `LimitSpec`. Mark the 6 curated limit keys as `tier: "common"` and the remaining 11 as `tier: "advanced"`. Zero changes to defaults, bounds, or Zod schemas. |
| `src/http/routes-admin.ts` | **Verify** | `GET /api/admin/state` already returns `limitSpecs: LIMIT_SPECS` (now carrying `tier`). `POST /api/admin/config` already validates `autoStartTailscaleFunnel`, clamps `limits`, enforces `restartRequired = merged.port !== current.port \|\| merged.bindHost !== current.bindHost`, and invalidates affected stateful sessions. No duplicate validation needed. |
| `web/src/lib/api/types.ts` | **Modify** | Add `tier: "common" \| "advanced"` to frontend `LimitSpec` interface. |
| `web/src/pages/SettingsPage.tsx` | **Modify** | 1. Add `autoStartTailscaleFunnel` state synced from `state.config` and included in `commitSave()` patch.<br>2. Organize the form into two clean sections: **Common Settings** (the 11 curated controls above, consuming `limitSpecs.filter(s => s.tier === "common")` directly without duplicating defaults/bounds) and a collapsible **Advanced Settings** card (collapsed by default; shows error badge and auto-expands if any advanced field has a validation error).<br>3. Render explicit `Restart required` (`port`, `bindHost`) vs `Applies live` badges on controls, and show a restart banner with 1-click "Restart GMcp" when `restartRequired` is returned.<br>4. Preserve `GitPolicyEditor`, Storage/Backups/Recovery, Background Service & Power, Doctor, Export backup, and prune confirmation dialog unchanged. |

---

## 4. Performance & Architecture Constraints

- **Zero new npm dependencies** (`package.json` and `bun.lock` untouched).
- **No additional background service, daemon, or permanent PowerShell polling process.**
- **No additional database or SQLite schema migration.**
- **Zero SQLite writes during routine tunnel health checks** (config is only written when a Tailscale restart produces a new `publicUrl`, and only if the value actually changed).
- **Single compiled `gmcp.exe` distribution** preserved (`bun run build:exe` passes with `bun:ffi` `kernel32.dll`).
- **WP1–WP5 contracts preserved:** multi-repo explicit `arguments.repo` routing, 3-state steering, SQLite WAL + `synchronous=FULL` + single-instance lock + backup/restore, and WP5 raw-byte `file-ops.ts`.

---

## 5. Mandatory Deterministic Acceptance Gates (`G1`–`G13`)

Create `tests/lifecycle-recovery.test.ts` and extend `tests/server-supervisor.test.ts`, `tests/tunnel-watchdog.test.ts`, and `tests/admin-control.test.ts`. Use injected clocks (`now`), injected random (`random`), injected schedulers/port checks, and explicit synchronization barriers — no arbitrary `sleep`-based flakiness.

| Gate | Requirement | Verification Test(s) |
| :--- | :--- | :--- |
| **G1** | Graceful shutdown drains active operations | `tests/lifecycle-recovery.test.ts`: Hold an active `maintenance.runDbOperation()` + in-flight watchdog probe; invoke `server.stop()`; assert watchdog suspends before `tailscale.stop()`, active DB op completes before SQLite closes, and `data/.gmcp.lock` is released cleanly. |
| **G2** | Zero orphaned owned processes after shutdown & crash recovery | `tests/lifecycle-recovery.test.ts` (Windows): Supervised worker spawns a child + grandchild (`cmd.exe` → `ping` / `bun -e`); trigger both graceful stop and forced crash; verify both child and grandchild PIDs are dead (`tasklist` / `process.kill(pid, 0)` fails) via Job Object (`KILL_ON_JOB_CLOSE`) and also verify fallback path when `createJobObjectFn: () => null`. |
| **G3** | Port-release verification & unrelated-process protection | `tests/lifecycle-recovery.test.ts`: (a) Mock `checkPortFn` returning `false, false, true` confirms supervisor waits for port release before spawning replacement; (b) Real `node:net` listener occupying target port confirms supervisor refuses to kill the unrelated listener, logs `port_occupied`, exits cleanly, and the unrelated listener remains alive. |
| **G4** | No duplicate workers during repeated stop/restart requests | `tests/lifecycle-recovery.test.ts` + `tests/server-supervisor.test.ts`: Fire concurrent `POST /api/admin/server/restart` and `POST /api/admin/server/stop` requests; verify second request returns `alreadyInProgress: true` and `requestShutdown` / `scheduleSelfRestart` executes exactly once; verify supervisor never spawns >1 concurrent worker. |
| **G5** | Tunnel recovers after >3 consecutive failures | `tests/lifecycle-recovery.test.ts` + `tests/tunnel-watchdog.test.ts`: Simulate 6+ consecutive probe failures on managed Tailscale URL; verify watchdog continues attempting recovery (`healAttempts === 6`, `maxHealAttempts === null`, never abandons). |
| **G6** | Correct backoff, jitter & 2-minute stable-health reset | `tests/lifecycle-recovery.test.ts`: With injected `now` and `random`, assert exact delay progression `5s → 15s → 30s → 60s → 120s → 300s → 300s` (with `±15%` jitter bounded at `300s`); assert healthy probe at `t + 60s` does NOT reset `healAttempts`, failure at `t + 90s` resumes from prior rung, and continuous healthy probes spanning `≥ 120s` reset `healAttempts` to `0`. |
| **G7** | No overlapping recovery attempts or stale URL restarts | `tests/lifecycle-recovery.test.ts`: Hold a deferred `probeFn` / `restartManagedTailscaleFn`; change `publicBaseUrl`, call `markIdle()`, or call `cancelRecovery()` mid-flight; resolve the deferred promise and assert zero state corruption and zero restart calls for the stale URL. |
| **G8** | External tunnel providers remain untouched | `tests/lifecycle-recovery.test.ts` + `tests/tunnel-watchdog.test.ts`: Configure Cloudflare Tunnel (`*.trycloudflare.com`), ngrok (`*.ngrok-free.app`), and custom HTTPS URLs; simulate repeated failures; assert `state === "offline"`, `zombieFunnelSuspected === false`, and `restartManagedTailscaleFn` called `0` times. |
| **G9** | Maintenance suspends recovery & resumes correctly | `tests/lifecycle-recovery.test.ts`: Trigger `watchdog.suspend()` (directly and via `MaintenanceController` backup/restore); verify scheduled retry timers are cleared, in-flight probe/restart is awaited, auto-heal is suppressed during maintenance, and `resume(true)` restores monitoring cleanly. |
| **G10** | Settings validation, persistence & restart behavior | `tests/lifecycle-recovery.test.ts` + `tests/admin-control.test.ts`: Verify `GET /api/admin/state` exposes `tier: "common"` (6 limit specs) and `tier: "advanced"` (11 limit specs); verify `POST /api/admin/config` clamps out-of-range limits, rejects non-integers with `400`, persists runtime fields to SQLite (`restartRequired: false`) and `port`/`bindHost` to `config.json` (`restartRequired: true`), and persists `autoStartTailscaleFunnel`. |
| **G11** | Concurrent independent MCP repository sessions remain functional | `tests/lifecycle-recovery.test.ts`: Run concurrent MCP calls against 2 independent repositories while updating runtime settings and running tunnel watchdog probes; verify zero cross-repo leaks and uninterrupted execution. |
| **G12** | Full Windows CI, compiled EXE & SQLite smoke tests pass | Windows CI green: `bun run check`, `bun run lint`, `bun test`, `bun run build:ui`, `bun run build:exe`, and `gmcp.exe --sqlite-smoke`. |
| **G13** | Real Windows recovery & resource-usage verification | Run compiled `gmcp.exe` against an **isolated temp `GMCP_DATA_DIR`** on an ephemeral port (never touching live port `8788` or `E:\GMcp\data`): verify supervised restart (`RESTART_EXIT_CODE = 75`), clean shutdown with zero orphan processes, and bounded RSS memory. |

---

## 6. Ordered Implementation Sequence (After Plan Approval)

1. **WP6-A:** Implement `src/ops/win-job.ts`, `waitForPortAvailable()` in `src/ops/restart-policy.ts`, supervisor lifecycle updates in `src/ops/supervisor.ts`, shutdown ordering + IPC in `src/server.ts`, `src/index.ts`, and restart/stop idempotency in `src/http/routes-admin-v2.ts`.
2. **WP6-B:** Implement continuous capped backoff, single-timer scheduler, epoch cancellation, and 2-minute stable-health reset in `src/tunnel/watchdog.ts`, targeted Funnel off helper in `src/tunnel/tailscale.ts`, route wiring in `src/http/routes-admin.ts` / `routes-admin-v2.ts`, and `WatchdogStatus` display in `web/src/lib/api/types.ts` + `web/src/pages/TunnelPage.tsx`.
3. **WP6-C:** Add `tier` metadata in `src/config.ts` and `web/src/lib/api/types.ts`, and reorganize `web/src/pages/SettingsPage.tsx` into Curated Common Settings (11 controls) + collapsible Advanced Settings with explicit Live vs Restart-Required badges.
4. **WP6-D:** Add `tests/lifecycle-recovery.test.ts`, update `tests/server-supervisor.test.ts` and `tests/tunnel-watchdog.test.ts`, run full local + compiled `.exe` isolated verification (`G1`–`G13`), and confirm Windows CI green.
