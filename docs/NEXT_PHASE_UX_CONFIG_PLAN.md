# GMcp Next-Phase Master Plan — Configurable Limits, Git Policy, OpenChamber UX & Custom Pills

**Branch:** `feat/ai-memory-v2` (current verified head `1981b59`; `master` / `origin/master` untouched)  
**Storage Baseline:** SQLite runtime (`data/gmcp.sqlite` via `SqliteAppConfigStore` / `SqliteSettingsStore`) + bootstrap `<dataDir>/config.json` (`{ schemaVersion: 1, bindHost, port }`).  
**Status:**
- **Batch 1 (Git Policy + Unified `run_cmd`/`proc_manage` Gate):** **COMPLETE & PASSED** (`07d9e7e`, Windows CI `#53189484701`).
- **Batch 2 (Backend Configurable Limits Inventory + Warn-Don't-Block Contract + Timeout Cancellation):** **COMPLETE & PASSED** (`1981b59`, Windows CI `#53282660668`).
- **Batch 3A (Settings UX + UI-Consumed Limits + `@pierre/diffs` Bundle Guard):** **READY TO EXECUTE**.
- **Batch 3B (Phase 6 Custom Metric Pills Builder):** **GATED ON BATCH 3A**.
- **Batch 3C (Phase 7 OpenChamber File Viewer/Git Layout + Phase 8 `gmcp.bootstrap.json`):** **GATED ON BATCH 3B**.
**Dependencies:** Zero new npm packages or plugins required.

---

## Core Principles

1. **No hardcoded tunables.** Every value that affects behavior and that an owner might reasonably want to change becomes a setting in `LIMIT_SPECS` / `AppLimits` (`src/config.ts`, `src/types.ts`), persisted in SQLite `settings.limits` (`src/store/sqlite/settings.ts`), with a sensible default matching today's behavior and applied live where possible. Do not invent a second limits mechanism.
2. **Existing admin guard only.** Every new admin route uses the existing `guardAdmin(req, deps)` helper (`src/http/routes-admin.ts`) and is registered in both `src/server.ts` and `tests/wp7-route-parity.test.ts`. Do not add ad-hoc extra auth layers.
3. **No permanent hard blocks.** Policy decisions use `allow` / `ask` / `deny`, and risky actions (`forcePush`, `protectedDeleteBranch`) always write to the audit log when executed.
4. **Warn, don't block.** Values outside the recommended min–max range save unclamped and return structured warnings (`warnings: LimitWarningInfo[]`). Hard-reject (HTTP 400) only values that would break GMcp: non-number, `NaN`, non-integer, `< spec.hardMin` (default `1`; `0` for `0`-allowed keys such as `supervisorMaxCrashRestarts` and `tunnelInitialDelayMs`), or `> spec.hardMax` (when defined). Keep the existing confirmation dialog when lowering any `destructiveOnLower: true` limit.
5. **Keep internal only:** Protocol constants, unit conversions (`MS_PER_DAY`), `RESTART_EXIT_CODE`, argument-safety validators (`src/git/validators.ts`), functional limits (worktree-inside-repo, binary inline-edit guard), and cosmetic UI animation/toast ticks.

---

## Batch 1 — Git Policy & Unified Shell Gate (COMPLETE — `07d9e7e`)

All Batch 1 deliverables are implemented, audited, and passing Windows CI (`#53189484701`):
- Configurable `forcePush` (`deny`), `protectedDeleteBranch` (`deny`), `push` (default `allow`), `protectedPush` (`deny`), and `runCmdGitPolicyMode` (`enforce`) in `src/git/types.ts`, `src/git/policy.ts`, and `web/src/components/git/GitPolicyEditor.tsx`.
- Unified `enforceShellGitPolicy()` (`src/mcp/tools/shell-git-gate.ts`) covering `run_cmd` (`src/mcp/tools/cmd.ts`) and `proc_manage` (`start`, `input` with chunked-line buffering, `restart` in `src/mcp/tools/proc.ts`).
- `src/git/cmd-detector.ts` covering wrapped shells (`env -S`, bounded depth fail-closed), bulk/wildcard/matching (`:` / `+:`) / symbolic (`HEAD` / `@`) push refspecs, repo `git config` push rules, and chained branch switches (`switch`, `checkout`, `symbolic-ref HEAD`, `branch -m/-M`, `update-ref HEAD`/`--stdin`) with monotonic `possibleBranchesByDir` tracking.
- Unborn `HEAD` resolution (`git symbolic-ref --short HEAD`) and approval branch-drift + policy-revision race guards in `src/mcp/tools/git.ts`, `src/mcp/tools/shell-git-gate.ts`, `src/git/approvals.ts`, and `src/http/routes-admin.ts`.

---

## Batch 2 — Backend Configurable Limits Inventory & Validation Contract (COMPLETE — `1981b59`)

### A. API, Schema & Persistence Contracts (Must Match Exactly)

1. **`LimitTier` & `LimitGroup` (`src/config.ts`, `web/src/lib/api/types.ts`):**
   - **Preserve `LimitTier = "common" | "advanced"`** (required by `tests/lifecycle-recovery.test.ts:1238` and existing API consumers). The Web UI renders `"common"` as **Basic** and `"advanced"` as **Advanced**.
   - Expand `LimitGroup` in both `src/config.ts` and `web/src/lib/api/types.ts` to the 9 groups:
     `"Activity & History" | "Processes & Shell" | "Git & Approvals" | "MCP & Requests" | "Auth & Security" | "Live Monitor" | "Server & Ops" | "Files & Logs" | "Media & Browser"`.
2. **`LimitSpec` Hard Bounds vs. Recommended Bounds (`src/config.ts`, `web/src/lib/api/types.ts`):**
   - Keep `min` / `max` as the **recommended** bounds (preserving UI metadata compatibility).
   - Add optional `hardMin?: number` (defaults to `1`; set to `0` for `supervisorMaxCrashRestarts` and `tunnelInitialDelayMs`) and optional `hardMax?: number` (defaults to `Number.MAX_SAFE_INTEGER`).
   - Derive **both** `limitsBaseSchema` (load-time) and `limitsPatchSchema` (Settings PATCH) directly from `LIMIT_SPECS` so `hardMin` (`0` vs `1`) is never duplicated or contradictory.
3. **`POST /api/admin/config` Warn-Don't-Block Contract (`src/config.ts`, `src/http/routes-admin.ts`, `web/src/lib/api/types.ts`):**
   - Replace `clampLimitsPatch()` with `validateLimitsPatch()` returning `{ limits: Partial<AppLimits>; warnings: LimitWarningInfo[] }`, where:
     ```ts
     export interface LimitWarningInfo {
       key: keyof AppLimits;
       value: number;
       bound: "min" | "max";
       recommended: number;
     }
     ```
   - Values failing `< hardMin`, `> hardMax`, `NaN`, or non-integer fail `configUpdateSchema` validation with **HTTP 400**.
   - Valid values outside `[spec.min, spec.max]` save **unclamped** and are returned in `warnings: LimitWarningInfo[]` (keep `clamped: []` on the response payload during migration or update `tests/stage1-hardening.test.ts:79` and `web/src/pages/SettingsPage.tsx` atomically in the same batch so no test or UI caller breaks).
4. **`restartRequired` for `applies: "restart"` Limits (`src/http/routes-admin.ts:392`):**
   - Update `configPost` so `restartRequired` is `true` when `port` changes, `bindHost` changes, **or any `LIMIT_SPECS` entry with `applies: "restart"` changes value**.
5. **SQLite Persistence & Supervisor Boot Read (`src/store/sqlite/settings.ts`, `src/ops/supervisor.ts`):**
   - All `AppLimits` keys persist automatically inside the existing `"limits"` row of the SQLite `settings` table (`RUNTIME_SETTINGS_KEYS` already contains `"limits"`). Legacy `config.json` migration (`parseConfigFile`) fills missing new keys from `DEFAULT_LIMITS`.
   - **`src/ops/supervisor.ts` boot read:** The supervisor runs before spawning the worker and does not hold a long-lived DB handle. Read `settings.limits` once via a short-lived `{ readonly: true }` SQLite open before spawning the worker, close it immediately in `finally`, and fall back to defaults if `gmcp.sqlite` does not exist yet or cannot be read. This avoids duplicating supervisor limits into `bootstrap-config.ts` and prevents WAL lock contention.
6. **Live-Apply Wiring (`src/http/routes-admin.ts`, `src/server.ts`):**
   - `onConfigUpdated(saved)` propagates updated `saved.limits` live to `GitApprovalQueue` (maxPending, maxHistory, timeout bounds), `SqliteSnapshotStore` (pruning excess snapshots when `maxSnapshotsPerRepo` is lowered), `MonitorTelemetryService`, `TunnelWatchdog`, and tool handlers reading `deps.config.limits` dynamically on each invocation.

### B. Existing `LIMIT_SPECS` (17 settings — already in `src/config.ts`)

Keep all 17 existing keys, defaults, and `tier` (`"common" | "advanced"`) values unchanged; they inherit the new warn-don't-block validation (`hardMin: 1`).

### C. New Settings Inventory (Verified Against Live SQLite Codebase)

*(Note: Legacy `eventPersistMinIntervalMs` from `src/mcp/events.ts` is **dropped** — production `SqliteEventStore` writes directly to SQLite with no JSON flush timer.)*

| Live Production Location | Setting Key | Default | Rec. Min–Max | Hard Min | Group | Tier | Apply | Destr. on Lower | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `src/store/sqlite/snapshots.ts:8` | `maxSnapshotsPerRepo` | `50` | `5–500` | `1` | Activity & History | `common` | Live | Yes | Oldest unpinned snapshots pruned on lower |
| `src/store/sqlite/snapshots.ts:9` | `maxSnapshotBytes` | `1048576` | `65536–10485760` | `1` | Activity & History | `advanced` | Live | No | Single-file snapshot raw byte cap |
| `src/store/sqlite/goals.ts:4` | `maxGoalsPerRepo` | `500` | `20–5000` | `1` | Activity & History | `advanced` | Live | No | Persistent goals cap per repo |
| `src/store/sqlite/steer.ts:11-13` | `steerMaxNotesPerRepo` / `steerMaxQueuedPerRepo` / `steerMaxNoteChars` | `50` / `20` / `2000` | `10–500` / `5–200` / `200–16000` | `1` | Activity & History | `advanced` | Live | No | Steer note retention & length caps |
| `web/src/pages/OverviewPage.tsx`, `ActivityPage.tsx`, `GitHistoryTab.tsx` | `uiOverviewActivityLimit` / `uiActivityPageLimit` / `uiGitHistoryPageSize` | `200` / `300` / `30` | `50–1000` / `50–2000` / `10–200` | `1` | Activity & History | `advanced` | Live | No | Default UI list/page fetch sizes (consumed in Batch 3) |
| `src/mcp/tools/proc.ts:19-20` | `maxManagedProcsPerRepo` / `maxManagedProcsTotal` | `8` / `24` | `1–32` / `2–128` | `1` | Processes & Shell | `common` / `advanced` | Live | No | Concurrent background processes |
| `src/mcp/tools/proc.ts:13-14` | `runCmdWaitMs` / `runCmdMaxWaitMs` | `10000` / `20000` | `1000–60000` / `5000–120000` | `1` | Processes & Shell | `common` / `advanced` | Live | No | Auto-handoff wait default & ceiling |
| `src/mcp/tools/proc.ts:15-17` | `procHeadBytes` / `procTailBytes` | `8192` / `40960` | `1024–65536` / `4096–262144` | `1` | Processes & Shell | `advanced` | Live | No | Managed process ring buffer caps |
| `src/git/types.ts`, `src/git/approvals.ts`, `GitPolicyEditor.tsx` | `approvalTimeoutMinSec` / `approvalTimeoutMaxSec` | `15` / `600` | `5–120` / `60–3600` | `1` | Git & Approvals | `advanced` | Live | No | Replaces hardcoded 15–600 s clamp |
| `src/git/approvals.ts:31-32` | `gitApprovalMaxPending` / `gitApprovalMaxHistory` | `50` / `100` | `5–500` / `20–1000` | `1` | Git & Approvals | `advanced` | Live | No / Yes | Pending queue cap & resolved history cap |
| `src/git/service.ts` | `gitProbeTimeoutMs` / `gitStatusTimeoutMs` / `gitCommandTimeoutMs` | `4000` / `8000` / `15000` | `1000–30000` / `2000–60000` / `5000–120000` | `1` | Git & Approvals | `advanced` | Live | No | Git read/status/command timeouts |
| `src/git/service.ts` | `gitMaxConcurrentProcesses` | `4` | `1–16` | `1` | Git & Approvals | `advanced` | Live | No | `simple-git` `maxConcurrentProcesses` |
| `src/http/routes-git.ts` | `gitMaxDiffBytes` | `524288` | `65536–10485760` | `1` | Git & Approvals | `advanced` | Live | No | Max diff / inline diff-file payload bytes |
| `src/mcp/transport.ts:49` | `maxStatefulSessions` / `statefulSweepIntervalMs` | `100` / `30000` | `10–1000` / `5000–300000` | `1` | MCP & Requests | `advanced` | Live / Restart | No | Stateful MCP session cap & sweep timer |
| `web/src/lib/api/events.ts:32` | `sseStallTimeoutMs` | `45000` | `10000–180000` | `1` | MCP & Requests | `advanced` | Live | No | SSE stream stall watchdog (consumed in Batch 3) |
| `src/store/sqlite/auth.ts:22-24` | `oauthAccessTtlHours` / `oauthRefreshTtlDays` / `oauthAuthCodeTtlMin` | `24` / `90` / `10` | `1–168` / `1–365` / `1–30` | `1` | Auth & Security | `advanced` | Live | No | Applies to newly issued/refreshed tokens & codes |
| `src/http/routes-oauth.ts` | `pinMaxFailures` / `pinWindowSec` / `pinMaxTrackedKeys` | `5` / `300` / `500` | `3–20` / `30–3600` / `50–5000` | `1` | Auth & Security | `common` / `advanced` / `advanced` | Live | No | PIN brute-force lockout controls |
| `src/monitor/telemetry.ts:115-118` | `monitorProbeTimeoutMs` / `monitorCacheTtlMs` / `monitorMaxConcurrentProbes` / `monitorMaxConcurrentFetches` | `4000` / `10000` / `4` / `3` | `1000–30000` / `2000–120000` / `1–16` / `1–16` | `1` | Live Monitor | `advanced` | Live | No | Fleet probe/cache/concurrency limits |
| `web/src/components/monitor/SystemHealthStrip.tsx` | `monitorPollIntervalMs` | `3000` | `1000–30000` | `1` | Live Monitor | `common` | Live | No | Web UI system health polling interval (consumed in Batch 3) |
| `src/ops/supervisor.ts:23-30` | `supervisorMaxCrashRestarts` / `supervisorRestartDelayMs` / `supervisorStableUptimeMs` / `supervisorMaxCrashLogBytes` | `3` / `1000` / `60000` / `1048576` | `0–20` / `100–30000` / `5000–600000` / `65536–20971520` | `0` / `1` / `1` / `1` | Server & Ops | `advanced` | Restart | No | Read once from SQLite before worker spawn |
| `src/server.ts:45,683` | `httpIdleTimeoutSec` | `120` | `10–255` | `1` (hardMax `255` — Bun v1.5.0 `idleTimeout` ceiling) | Server & Ops | `advanced` | Restart | No | Bun HTTP server `idleTimeout` |
| `src/http/routes-mcp.ts:172` | `httpSlowRequestThresholdMs` / `httpGzipMinBytes` | `45000` / `4096` | `1000–300000` / `512–1048576` | `1` | Server & Ops | `advanced` | Live | No | Slow-request log threshold & gzip threshold |
| `src/tunnel/watchdog.ts` | `tunnelIntervalMs` / `tunnelProbeTimeoutMs` / `tunnelInitialDelayMs` | `60000` / `4000` / `3000` | `10000–600000` / `1000–30000` / `0–30000` | `1` / `1` / `0` | Server & Ops | `advanced` | Restart | No | Tunnel watchdog probe timers (`tunnelMaxHealAttempts` dropped: WP6 watchdog uses intentional unlimited continuous capped backoff) |
| `src/mcp/tools/search.ts:17-18,51` | `searchDefaultMaxResults` / `searchAbsoluteMaxResults` / `searchMaxStderrBytes` | `200` / `5000` / `16384` | `10–1000` / `100–50000` / `2048–262144` | `1` | Files & Logs | `common` / `advanced` / `advanced` | Live | No | `search_files` result & stderr caps |
| `src/mcp/tools/fs.ts:38,418-420` | `fsOpCacheMax` / `fsOpCacheTtlMs` / `zipMaxEntries` / `zipMaxUncompressedBytes` / `zipMaxListBytes` / `duplicateMaxDirEntries` / `duplicateMaxDirBytes` | `128` / `600000` / `5000` / `536870912` / `2097152` / `1000` / `104857600` | `16–1024` / `60000–3600000` / `100–100000` / `10485760–4294967296` / `131072–16777216` / `50–20000` / `1048576–1073741824` | `1` | Files & Logs | `advanced` | Live | No | FS idempotency, zip-bomb & duplicate caps |
| `src/store/sqlite/audit.ts:10` | `auditDailyCacheTtlMs` | `60000` | `5000–300000` | `1` | Files & Logs | `advanced` | Live | No | Daily audit summary cache TTL |
| `web/src/features/repo-workspace/WorkspaceFiles.tsx:107` | `maxEditableFileBytes` | `524288` | `65536–5242880` | `1` | Files & Logs | `common` | Live | No | Inline editor ceiling (consumed in Batch 3A) |
| `src/util/media-extract.ts:65-66` | `mediaMaxOfficeOutputBytes` / `mediaMaxScannedOcrPages` | `20971520` / `10` | `1048576–104857600` / `1–100` | `1` | Media & Browser | `advanced` / `common` | Live | No | Office extraction & scanned PDF OCR caps |
| `src/mcp/tools/media.ts:39` | `mediaMaxInlineImageBytes` | `2097152` | `262144–20971520` | `1` | Media & Browser | `advanced` | Live | No | Inline image return cap |
| `src/util/win-media.ts` | `winMediaTimeoutMs` / `winPdfRenderTimeoutMs` | `15000` / `30000` | `3000–120000` / `5000–300000` | `1` | Media & Browser | `advanced` | Live | No | Windows OCR/screenshot & PDF render timeouts |
| `src/util/cdp-client.ts:34-36` | `cdpMaxLogEntries` / `cdpIdleTimeoutMs` / `cdpCmdTimeoutMs` | `100` / `180000` / `15000` | `20–1000` / `15000–900000` / `2000–120000` | `1` | Media & Browser | `advanced` | Live | No | Headless CDP browser caps & timeouts |

---

## Batch 3 — Settings UX, `@pierre/diffs` Bundle Guard & Phases 6–8

### Batch 3A — Settings UX, UI-Consumed Limits & `@pierre/diffs` Bundle Guard (READY TO EXECUTE)

#### 1. Settings UX (`web/src/pages/SettingsPage.tsx`, `web/src/components/app-shell.tsx`)
- **Exhaustive 9-group catalog + search:** Replace the partial 3-group `GROUP_META` array with an exhaustive `Record<LimitGroup, { title: string; description: string }>` covering all 9 `LimitGroup`s (`Activity & History`, `Processes & Shell`, `Git & Approvals`, `MCP & Requests`, `Auth & Security`, `Live Monitor`, `Server & Ops`, `Files & Logs`, `Media & Browser`) so zero specs are silently dropped. Show all `tier === "common"` (**Basic**) fields by default with a collapsed **`Advanced settings (N)`** section organized by group (plus a lightweight search/filter input across all 69 limits and per-group **Reset group**).
- **Single shared `<LimitField />` component:** Used by both Basic and Advanced sections to render label, description, default, recommended range (`Recommended: min–max unit`), **`Live`** / **`Restart required`** badge (`applies === "restart"`), live warning/error text, and per-field **Reset** without duplicating JSX.
- **Warn, don't block (hard bounds only on `<Input>`):**
  - Add `noValidate` to `<form onSubmit={handleSubmit}>` and bind `<Input type="number" min={spec.hardMin ?? 1} max={spec.hardMax} />` (never `min={spec.min} max={spec.max}`) so native HTML5 validation never blocks warn-don't-block values or overrides custom `limitErrors`.
  - Validate `Number.isSafeInteger(n)` (also in `commitSave`, `loweringPruneLimits`, and `isModified` with `raw.trim() !== ""`), `>= hardMin`, `<= hardMax`, and the 3 paired-limit invariants (`approvalTimeoutMinSec <= approvalTimeoutMaxSec`, `runCmdWaitMs <= runCmdMaxWaitMs`, `searchDefaultMaxResults <= searchAbsoluteMaxResults`) client-side. Attach paired errors to **both** keys when violated so Basic↔Advanced pairs auto-expand Advanced via `advancedLimitErrorCount > 0`.
  - Show inline live warning previews (for both saved and unsaved values outside `[spec.min, spec.max]`) and toast warnings from `POST /api/admin/config` `warnings[]` using **semantic warning tokens only** (`text-warning`, `bg-warning/10`, `border-warning/30`, `<Badge variant="warning">`) — never raw `amber-*` classes (`tests/ui-token-guard.test.ts`).
  - Derive the destructive-on-lower confirmation list dynamically from `limitSpecs.filter((s) => s.destructiveOnLower)` (covering all 5 destructive-on-lower keys including `maxSnapshotsPerRepo` and `gitApprovalMaxHistory`), removing hardcoded `PRUNING_LIMIT_KEYS`.
- **Reuse existing `AppShell` restart banner:** Do not add a duplicate banner in `SettingsPage.tsx`. Generalize `web/src/components/app-shell.tsx:366` copy so it covers both listener address changes and restart-only limits, and update `SettingsPage.tsx:925` copy so it no longer claims all limits apply live.
- Keep `tests/ui-token-guard.test.ts` green and responsive (`grid-cols-1 sm:grid-cols-2`).

#### 2. UI-Consumed Limits (7 Keys, Exact Live Targets)
- `monitorPollIntervalMs` → `web/src/components/monitor/SystemHealthStrip.tsx:14,78` (pass `pollIntervalMs` prop from `OverviewPage.tsx:272`; include `pollIntervalMs` in the polling `useEffect` dependency array).
- `maxEditableFileBytes` → `web/src/features/repo-workspace/WorkspaceFiles.tsx:107-108` (pass `maxEditableFileBytes` from `RepoWorkspacePage.tsx:262` and format the read-only reason dynamically with `fmtBytes`).
- `sseStallTimeoutMs` → `web/src/lib/api/events.ts:32,96-101` (already re-exported via `web/src/lib/api.ts:3`) via a module-level `setSseStallTimeoutMs(ms)` helper synced once in `web/src/App.tsx` from `state?.config.limits.sseStallTimeoutMs` (read dynamically by `resetStallTimer()` on each chunk/keepalive without tearing down active SSE streams).
- `uiOverviewActivityLimit` → `web/src/pages/OverviewPage.tsx:102` (replace hardcoded `limit=200`).
- `uiActivityPageLimit` → `web/src/pages/ActivityPage.tsx:148` (replace hardcoded `limit=300`).
- `uiGitHistoryPageSize` → `web/src/components/git/GitHistoryTab.tsx:42` (replace hardcoded `limit: 30`; pass via `GitPanel` ← `RepoWorkspacePage`).
- `approvalTimeoutMinSec` / `approvalTimeoutMaxSec` → `web/src/components/git/GitPolicyEditor.tsx:106-110,489-501` (replace all 3 hardcoded `15`/`600` spots — `clampTimeout`, `<Input min/max>`, and `"seconds (15–600)"` label; pass bounds from both mount points: `SettingsPage.tsx:1049` and `GitPanel.tsx:214` ← `RepoWorkspacePage.tsx`).

#### 3. `@pierre/diffs@1.7.3` Built-Bundle Regression Guard (`tests/ui-bundle-guard.test.ts`)
- `"@pierre/diffs": "1.7.3"` is already exact-pinned in `web/package.json` and pruned via `pruneUnusedHighlighterAssets()` in `web/vite.config.ts:14-61`; CI runs `bun run build:ui` before `bun test` (`.github/workflows/ci.yml:50-54`), and `tests/admin-ui.test.ts:10` already imports `../web/dist/index.html` directly.
- Add lightweight `tests/ui-bundle-guard.test.ts` (zero browser/Playwright deps) asserting: (1) `web/package.json` keeps an exact `@pierre/diffs` version pin (no `^`/`~`), and (2) `web/dist/index.html` stays under `5 MB` (currently `2.17 MB`, catching any +12 MB Shiki regression), contains verified highlights/diff markers (`pierre-dark`, `pierre-light`, `diffs-container`, `Shiki disabled`), and does not inline pruned Shiki language/WASM tables.

### 3. Phase 6 — Visual WebUI Custom Metric Pills Builder
- **Storage & Schema Contract (SQLite):**
  - Add `monitor: { customPills: CustomMetricPill[] }` (max `12` pills, Zod-validated) to `AppConfig` (`src/types.ts`, `src/config.ts`, `web/src/lib/api/types.ts`).
  - Register `"monitor"` in **`RUNTIME_SETTINGS_KEYS`** and `extractRuntimeSettings()` in `src/store/sqlite/settings.ts`, and wire partial updates in `src/http/routes-admin.ts` (`configUpdateSchema`, `prevConfigSnapshot`, `configPost`, `deps.config` sync).
- **Probe Engine & Routes:**
  - 5 GUI pill types: `disk_free`, `tcp_port`, `http_health`, `git_dirty_count`, `custom_cmd` (command probes run with configurable timeout and are labeled **Command** in UI).
  - Bounded probe runner in `MonitorTelemetryService` (`src/monitor/telemetry.ts`: single-flight + per-pill cache + timeout), surfaced in `GET /api/admin/monitor/telemetry`.
  - Add `POST /api/admin/monitor/pills/test` (using `guardAdmin(req, deps)`) in `src/http/routes-monitor.ts`, registered in `src/server.ts` and **`tests/wp7-route-parity.test.ts`**.
- **UI:** `web/src/components/monitor/CustomPillsModal.tsx` on `SystemHealthStrip` with presets, enable/disable switches, reorder, **Test Now**, threshold inputs, and a collapsed JSON view/import/export drawer.

### 4. Phase 7 — OpenChamber-Inspired File Viewer, Multi-Tab, Previews & Context Menus
- **Backend additions (registered in `src/server.ts` & `tests/wp7-route-parity.test.ts`):**
  - Extend `POST /api/admin/repos/:repoId/files/manage` (`src/http/routes-admin-files.ts:71`) to add `"open"` alongside `"reveal"`, reusing the allowlisted safe-extension OS-open helper from `src/mcp/tools/panel.ts`.
  - Add `POST /api/admin/repos/:repoId/files/render-markdown` (or `GET` equivalent) using server-side **`Bun.markdown.html()`** so the browser never attempts to call a Bun-only API client-side; return HTML for `<iframe sandbox="" srcDoc={...}>` (empty `sandbox` attribute, never injected into main DOM).
- **Frontend (`file-viewer.tsx`, `file-tree.tsx`, `context-menu.tsx`, `GitPanel.tsx`):**
  - Multi-tab file strip with dirty dots, close/middle-click, and tab right-click menu.
  - Preview ↔ Source toggle using sandboxed `<iframe sandbox="" srcDoc={...}>` for Markdown, HTML, and SVG.
  - Upgrade `parseSimpleCsv` in `file-viewer.tsx` to an RFC-4180 parser with `;`/`,`/`\t` auto-detection.
  - Unified font-size zoom (`A-` / `A+` / `Ctrl+=`/`-`/`0`), **Reveal in Explorer** & **Open in Default App**, viewer right-click context menu, auto-reveal active file in `FileTree`, window-blur auto-close in `context-menu.tsx`, and **Stacked vs. Tree + Single-File** layout toggle in `GitPanel.tsx`.

### 5. Phase 8 — Stage 2 Portability (`gmcp.bootstrap.json`) & `master` Merge Gate
- Support optional `gmcp.bootstrap.json` next to `gmcp.exe` strictly as a **data-directory pointer** (`GMCP_DATA_DIR` > `gmcp.bootstrap.json` `{ dataDir }` > default `<exeDir>/data`) in `resolveDataDir()` (`src/config.ts:369`), keeping `<dataDir>/config.json` (`src/store/bootstrap-config.ts`) as the bindHost/port bootstrap file — with a read/export helper in `SettingsPage.tsx`.
- Final pre-merge audit and `master` merge only on explicit user approval (never pushing or swapping live `gmcp.exe` automatically).

---

## Required Verification Tests

- **Batch 2:**
  - Legacy `config.json` and SQLite `settings` missing new limit keys load cleanly with exact defaults matching today's constants.
  - `validateLimitsPatch` + `POST /api/admin/config`: out-of-recommended-range values save unclamped and return `warnings[]`; `< hardMin` (`0` allowed for `supervisorMaxCrashRestarts` and `tunnelInitialDelayMs`, `<= 0` rejected for all others) and `NaN`/non-integer return HTTP 400.
  - `POST /api/admin/config` returns `restartRequired: true` when any `applies: "restart"` limit changes, and `false` for `applies: "live"` limits.
  - Live-apply verification without restart for snapshots (`maxSnapshotsPerRepo` pruning), approvals (`gitApprovalMaxPending`/`gitApprovalMaxHistory`), and `gitMaxDiffBytes`.
  - Supervisor read-only boot read of `settings.limits` closes SQLite cleanly and falls back to defaults when DB is absent.
  - Update `tests/stage1-hardening.test.ts` for the warn-don't-block contract while keeping `tests/lifecycle-recovery.test.ts` (`tier === "common" | "advanced"`) green.
- **Batch 3A:**
  - All 9 `LimitGroup`s render in `SettingsPage.tsx` with per-field Reset, group Reset, search filter, `destructiveOnLower`-driven prune confirmation, paired-limit + `Number.isSafeInteger` validation, and warn-don't-block previews using semantic `warning` tokens (`tests/ui-token-guard.test.ts` green).
  - All 7 UI-consumed limits wire cleanly to their live components (`SystemHealthStrip`, `WorkspaceFiles`, `events.ts`, `OverviewPage`, `ActivityPage`, `GitHistoryTab`, `GitPolicyEditor`).
  - `tests/ui-bundle-guard.test.ts` verifies `@pierre/diffs` exact version pin and `web/dist/index.html` singlefile bundle size + highlights pruning invariants.
- **Batch 3B & 3C:**
  - `tests/wp7-route-parity.test.ts` covers every new admin route (`pills/test`, `render-markdown`, etc.).
  - SQLite `RUNTIME_SETTINGS_KEYS` migration/parity tests pass with `"monitor"` added.
- **Per-Batch Gate:** `bun run check`, `bun --cwd web run typecheck`, `bun run lint`, `bun run build:ui`, and full `bun test` + green Windows CI.
