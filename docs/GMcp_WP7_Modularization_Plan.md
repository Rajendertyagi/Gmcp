# GMcp — WP7 Modularization & Dependency Pinning Plan (Revision 4)

**Status:** Revision 4 — Full End-to-End Audit Corrections Applied (Pending Approval)  
**Baseline Commit:** `655f7459fb721e3029393e3e4c5b830118df8fa7` (`655f745`, WP6 approved, 359/359 tests passed, Windows CI `#52894029767` green)  
**Branch:** `feat/git-manager-live-monitor`  
**Authoritative Parent Plan:** [`docs/FOUNDATION_STABILIZATION_PLAN.md`](./FOUNDATION_STABILIZATION_PLAN.md)  
**Objective:** Lean, durable, behavior-preserving architectural consolidation of GMcp's two largest monolithic modules (`src/http/routes-admin-v2.ts` and `web/src/pages/RepoWorkspacePage.tsx`), exact version pinning of `@pierre/diffs` to `1.7.3`, commit-time multi-repo and intra-repo lifecycle guards, reproducible benchmark/CDP verification scripts, and execution of the final foundation stabilization gate (`G1`–`G13`).

---

## 1. Scope, Technology Decisions & Official API Alignment

WP7 is strictly a **behavior-preserving architectural refactoring** and stabilization closeout. It introduces zero new features, zero visual redesign, zero database schema changes, and zero new dependencies.

### 1.1 Technology Decisions & Official API Baseline

| Area | Decision | Official API & Best-Practice Rationale |
| :--- | :--- | :--- |
| Backend routing | Keep native `Bun.serve()` `routes` object | Official Bun HTTP Server docs endorse splitting `routes` across domain files as plain objects and composing them together (optionally typing `req: BunRequest<"/path/:param">`). Zero framework overhead. |
| SSE connection timeout | Keep `server.timeout(req, 0)` in `createSseResponse` | Official Bun API disabling the default 10-second `idleTimeout` per SSE request without raising global timeout. `BunServer` stays a minimal structural subset of `Bun.Server<unknown>` (`{ timeout(req: Request, seconds: number): void }`) so unit-test mocks remain lightweight. |
| Backend structure | 8 domain route modules + `admin-v2-shared.ts` + thin `routes-admin-v2.ts` composition root | Mirrors existing `createAdminGitRoutes` (`routes-git.ts`) and `createAdminMonitorRoutes` (`routes-monitor.ts`). Co-locates all WP5 `file-ops.ts` routes in `routes-admin-files.ts`, co-locates `repoTest` with `listToolsForContext()` in `routes-admin-tools.ts`, and enforces duplicate-route rejection at startup via `mergeRouteMaps()`. |
| Frontend framework | Keep React `19.3.1` + existing shadcn/ui components | Reuse existing `FileTree`, `FileViewer`, `GitPanel`, `ConnectClientModal`, `ConfirmDialog`, `FileConflictDialog`, and `event-feeds.tsx` directly, adding commit-time generation/unmount guards to `FileTree`, `GitPanel`, and child Git callbacks, plus targeted edit-revision tracking in `file-viewer.tsx` so save completions never clobber newer drafts. |
| SSE transport & dispatch | Preserve `subscribeRepoEvents()` authenticated streaming `fetch()` + React 19 `useEffectEvent` | `web/src/lib/api/events.ts:172` uses authenticated streaming `fetch()` (with `AbortController`, retry backoff, and `LiveRepoEvent` type — **not** browser `EventSource`). Using React 19 `useEffectEvent` (stable in React `19.2+`; repo runs `19.3.1`) plus commit-time `useLayoutEffect` generation invalidation keeps the Effect strictly bound to `[repoId]` while dropping stale chunks, stale status flips, stale timers, and post-unmount callbacks. |
| Multi-repo & intra-repo guard | Pure-TS `web/src/lib/repo-request-guard.ts` | Generalizes `web/src/lib/steer-state.ts` with commit-time monotonic `repoGeneration` (`A → B → A` safe), `mounted` lifecycle rejection, per-channel sequence tokens (concurrent-safe), and intra-repo `fileSelectionGen` / `panelTargetGen` tokens — zero React/DOM imports so `bun test` verifies every race deterministically with zero new dependencies. |
| Editor & diff viewer | Keep `@pierre/diffs` (`@pierre/diffs/react`, `@pierre/diffs/edit`) | Already integrated in `PierreCodeView.tsx`, `GitChangesTab.tsx`, and `GitConflictBanner.tsx`. Preserving `editStateKey`, controlled item identity, and unsaved edits keeps editing, undo history, and scroll position intact. |
| Dependency pinning | Pin `@pierre/diffs` to exact `"1.7.3"` in `web/package.json` | Already resolved to `@pierre/diffs@1.7.3` in `web/bun.lock` and `web/node_modules/@pierre/diffs/package.json`. Pinning with `bun install --lockfile-only` + `bun install --frozen-lockfile` avoids unrelated transitive churn. |
| Browser & benchmark harness | Committed reproducible scripts (`scripts/wp7-cdp-verify.ts`, `scripts/wp7-bench.ts`) | `src/util/cdp-client.ts:64` deliberately blocks `web_debug` from targeting GMcp's own port; keep that security restriction intact. Run direct headless Chrome/Edge CDP and compiled `gmcp.exe` soak/benchmarks against strictly isolated repos, browser profiles, ephemeral ports, and temp `GMCP_DATA_DIR` with `autoStartTailscaleFunnel: false` (`G13a-1`), and verify tunnel-drop recovery separately in an isolated in-process `startGmcpServer()` harness using existing injected test hooks (`preflightFn`, `spawnFn`, `runCommandFn`, `probeFn`) (`G13a-2`) — never touching production Tailscale Funnel or adding mock-tunnel flags to the compiled binary. |
| Database & runtime | Keep native `bun:sqlite` (`data/gmcp.sqlite`) | Zero schema, migration, or runtime process changes. |

### 1.2 Hard Guardrails (Out of Scope)

- Do **not** modify any API URL, HTTP method, status code, JSON shape, or error code.
- Do **not** alter SQLite schema, migrations, backup/restore semantics, `UNGATED_ADMIN_PATHS`, or `src/util/cdp-client.ts`'s own-port block.
- Do **not** add any root or `web/` dependency (`package.json`, `bun.lock` untouched; `web/package.json` & `web/bun.lock` change only the `@pierre/diffs` specifier).
- Do **not** replace the running production executable (`E:\GMcp\gmcp.exe` on port `8788`), touch `data/`, `data-backup-pre-sqlite/`, `docs/NEXT_PHASE_UX_CONFIG_PLAN.md`, `origin/master`, production Tailscale Funnel, or start AI memory development before explicit authorization.

---

## 2. Source-Verified Baseline (`655f745`)

Verified directly against the working tree at `655f7459fb721e3029393e3e4c5b830118df8fa7` (359 tests passed, 0 failed; Windows CI `#52894029767` green):

| Artifact | Verified Baseline State |
| :--- | :--- |
| `src/http/routes-admin-v2.ts` | **2,428 lines**; exports `interface AdminV2Deps` and `createAdminV2Routes(deps)`; defines **38 direct route keys** and composes `createAdminGitRoutes` + `createAdminMonitorRoutes` for a verified total of **70 composed route paths and 78 HTTP method handlers**. `repoTest` (L1371–1394) directly calls `listToolsForContext(ctx)` (L1383). |
| `src/http/routes-admin.ts` | **664 lines**; exports `guardAdminRequest`, `guardAdminPageRequest`, and `createAdminRoutes`. |
| `src/server.ts` | **929 lines**; wraps `createAdminV2Routes(...)` with `gateRouteMap(maintenance, ..., UNGATED_ADMIN_PATHS)` and passes **live property getters** (`get repos()`, `get tokens()`, `get oauth()`, `get audit()`, `get events()`, `get snapshots()`, `get goals()`, `get steer()`, `get theme()`) so SQLite restore swaps store instances transparently. |
| `src/util/cdp-client.ts` | Line 64: `if (ownPort && isLoopback && effectivePort === ownPort)` returns `Blocked GMcp's own port (${ownPort})`. Must remain untouched. |
| `web/src/lib/api/events.ts` | Line 172: `subscribeRepoEvents(repoId, onEvent: (evt: LiveRepoEvent) => void, onStatus?: (connected: boolean) => void)` uses authenticated streaming `fetch()` + `AbortController` + retry backoff (not `EventSource`). |
| `web/src/pages/RepoWorkspacePage.tsx` | **1,623 lines**; single caller (`web/src/App.tsx:78`); owns 7 inspector tabs (`file`, `tools`, `active`, `outputs`, `diffs`, `goals`, `preview`), 1 streaming SSE subscription, ~30 `useState` hooks, 6 `useRef` hooks, and 4 `useEffect` hooks. Intra-repo async save (`L530–574`) and preview (`L286–347`) lack selection-generation tokens. |
| `web/src/components/file-tree.tsx` & `web/src/components/git/GitPanel.tsx` | Existing reusable components whose async fetches (`loadState` in `GitPanel.tsx:70–96` calling `onGitStateChange`, child Git tab refresh callbacks, and directory fetches / `onFileMutated` in `file-tree.tsx`) lack commit-time generation and unmount guards. |
| `web/package.json` / `web/bun.lock` | `"@pierre/diffs": "^1.7.3"`, `"react": "^19.3.1"`; `web/bun.lock:54` and `web/node_modules/@pierre/diffs/package.json` already resolve exact `1.7.3`. |

---

## 3. WP7-A — Backend Modularization (`src/http/routes-admin-v2.ts`)

### 3.1 Lean Domain Boundaries & Runtime Safety Invariants

`src/http/routes-admin-v2.ts` splits into **8 cohesive domain modules** + `admin-v2-shared.ts` + a thin composition root (`routes-admin-v2.ts`):
- **Snapshot revert** (`POST /api/admin/repos/:repoId/snapshots/:id/revert`) is co-located in `routes-admin-files.ts` alongside all other WP5 `file-ops.ts` / `FileOpError` / `snapshots` routes.
- **`repoTest`** (`POST /api/admin/repos/:repoId/test`) is placed in **`routes-admin-tools.ts`** because it directly calls `listToolsForContext(ctx)` (`routes-admin-v2.ts:1383`), avoiding both helper duplication and cross-module/circular imports.

**Invariant 1 — Live Store Getters (`AdminV2Context`):**  
`AdminV2Deps` exposes SQLite-backed stores via property getters (`src/server.ts:615–623`). Every domain factory receives `ctx: AdminV2Context`:
```ts
export interface AdminV2Context {
  readonly deps: AdminV2Deps;
  readonly guard: (req: Request) => Promise<Response | null>;
  readonly guardWithRecoveryFallback: (req: Request) => Promise<Response | null>;
}
```
- **Forbidden:** Destructuring `const { repos, tokens, audit, ... } = ctx.deps;` at factory creation time.
- **Required:** Always read `ctx.deps.<store>` lazily inside each request handler (and forward property getters when composing `createAdminGitRoutes` / `createAdminMonitorRoutes`).

**Invariant 2 — Runtime Duplicate-Route Guard (`mergeRouteMaps`):**  
`admin-v2-shared.ts` exports `mergeRouteMaps(...maps)` which **throws at startup** if any two modules register the same route key, preventing silent overwrites from plain object spread.

### 3.2 Exact Handler-to-Module Mapping (38 Direct Keys → 70 Composed Paths / 78 Method Handlers)

| Target Module | Approx. LOC | Route Path(s) & Method(s) | Source Lines (`routes-admin-v2.ts`) | Auth Guard | Maintenance Gate (`server.ts`) | Internal Helpers / Local State Moved | `ctx.deps` Accessed Lazily |
| :--- | :---: | :--- | :--- | :--- | :--- | :--- | :--- |
| **`src/http/admin-v2-shared.ts`** | ~85 | *(no routes)* | L66–109, L204–209 | Exports `AdminV2Context` | N/A | `BunServer`, `AdminV2Deps`, `AdminV2Context`, `json()`, `param()`, `mergeRouteMaps()` | `tokens`, `getFallbackAdminToken` (inside guard closures) |
| **`src/http/routes-admin-files.ts`** | ~685 | `GET /api/admin/fs/browse`<br>`POST /api/admin/fs/pick-native`<br>`GET /api/admin/repos/:repoId/files`<br>`POST /api/admin/repos/:repoId/files/manage`<br>`GET, POST /api/admin/repos/:repoId/file`<br>`POST /api/admin/repos/:repoId/snapshots/:id/revert` | L111–151, L253–844, L1066–1154 | `guard` (all 6 route keys) | Gated (all 6); `files/manage`, `file` save & `snapshots/:id/revert` also use WP5 `withPathLocks` + `runUnderMaintenanceLease` | `listWindowsDrives`, `slugify`, `detectRepoHints`, `repoFilesManageSchema`, `repoFileSaveSchema`, `repoSnapshotRevertSchema` | `repos`, `config`, `audit`, `events`, `snapshots`, `maintenance` |
| **`src/http/routes-admin-events.ts`** | ~245 | `GET /api/admin/activity`<br>`GET /api/admin/events`<br>`GET /api/admin/events/snapshot`<br>`GET /api/admin/events/page`<br>`GET /api/admin/events/detail`<br>`GET /api/admin/repos/:repoId/events` | L210–252, L845–1030 | `guard` (all 6) | **UNGATED:** `/api/admin/events`, `/api/admin/repos/:repoId/events` (register via `maintenance.registerSseStream()`, `server.timeout(req, 0)`)<br>**Gated:** `activity`, `snapshot`, `page`, `detail` | `createSseResponse` (shared by `globalEvents` & `repoEvents`) | `audit`, `config`, `events`, `shutdownSignal`, `maintenance`, `gitApprovals` |
| **`src/http/routes-admin-tools.ts`** | ~350 | `GET /api/admin/tools`<br>`POST /api/admin/tools/toggle`<br>`GET /api/admin/repos/:repoId/tools`<br>`POST /api/admin/repos/:repoId/test` | L153–198, L1155–1395, L2021–2088 | `guard` (all 4) | Gated (all 4) | `classifyToolGroup`, `gateReason`, `McpToolDef`, `listToolsForContext` (shared by `globalTools`, `repoTools`, `repoTest`), `getCatalogPair`, `toggleToolSchema`, `toggleQueue` | `config`, `configStore`, `serverName`, `version`, `dataDir`, `repos` |
| **`src/http/routes-admin-repo.ts`** | ~270 | `GET, POST /api/admin/repos/:repoId/goals`<br>`GET, POST /api/admin/repos/:repoId/steer`<br>`POST /api/admin/repos/:repoId/panel/clear`<br>`POST /api/admin/repos/:repoId/panel/set`<br>`GET /api/admin/repos/:repoId/panel/raw`<br>`POST /api/admin/repos/:repoId/cmd/kill`<br>`POST /api/admin/repos/:repoId/pause-writes` | L200–201, L1031–1065, L1775–1996 | `guard` (all 7) | Gated (all 7) | `pauseSchema`, `killSchema` | `repos`, `goals`, `steer`, `events` |
| **`src/http/routes-admin-tunnel.ts`** | ~185 | `GET /api/admin/tunnel/tailscale/status`<br>`POST /api/admin/tunnel/tailscale/start`<br>`POST /api/admin/tunnel/tailscale/stop` | L1396–1578 | `guard` (all 3) | Gated (all 3; `tsStart` also checks `maintenance.getState()` / coordinator) | `tsController = deps.tailscale ?? new TailscaleFunnelController(...)` (single instance per server) | `tailscale`, `config`, `configStore`, `watchdog`, `tunnelCoordinator`, `getListeningPort`, `maintenance` |
| **`src/http/routes-admin-storage.ts`** | ~220 | `GET /api/admin/storage/status`<br>`POST /api/admin/storage/backups/create`<br>`POST /api/admin/storage/restore`<br>`POST /api/admin/storage/reset`<br>`POST /api/admin/storage/vacuum` | L2164–2369 | **`guardWithRecoveryFallback`:** `status`, `restore`, `reset`<br>**`guard`:** `backups/create`, `vacuum` | **UNGATED** (all 5 in `UNGATED_ADMIN_PATHS` — acquire `maintenance` mutex directly) | `mapStorageError`, `storageRestoreSchema`, `storageResetSchema` | `maintenance`, `dataDir`, `onConfigReloaded` |
| **`src/http/routes-admin-system.ts`** | ~200 | `GET /api/admin/doctor`<br>`GET, POST /api/admin/autostart`<br>`POST /api/admin/server/restart`<br>`POST /api/admin/server/stop` | L1579–1686, L1719–1774, L1997–2020 | **`guardWithRecoveryFallback`:** `restart`, `stop`<br>**`guard`:** `doctor`, `autostart` | **UNGATED:** `restart`, `stop`<br>**Gated:** `doctor`, `autostart` | `lifecycleActionInProgress` (**shared latch between `restartServer` and `stopServer` in this single module**) | `config`, `jobObjectAttached`, `dataDir`, `repos`, `tailscale`, `getPublicBaseUrl`, `instanceId`, `watchdog`, `tokens`, `requestShutdown` |
| **`src/http/routes-admin-config.ts`** | ~120 | `GET, POST, DELETE /api/admin/theme`<br>`GET /api/admin/export`<br>`POST /api/admin/pin/pairing-code` | L1687–1718, L2089–2163 | `guard` (all 3) | Gated (all 3) | `ALLOWED_THEME_VAR_SET`, `UNSAFE_THEME_VALUE_RE`, `filterThemeMap` | `theme`, `repos`, `version`, `config`, `oauth` |
| **`src/http/routes-admin-v2.ts`** | ~65 | Composes all 8 domain factories + `createAdminGitRoutes` + `createAdminMonitorRoutes` via `mergeRouteMaps()` (**70 composed paths / 78 method handlers**) | L203–209, L2370–2427 | Builds `ctx` (`guard`, `guardWithRecoveryFallback`) once | Preserves exact route map keys for `server.ts`'s `gateRouteMap` | Re-exports `export type { AdminV2Deps } from "./admin-v2-shared.ts"` and `export function createAdminV2Routes(deps: AdminV2Deps)` | Passes `deps` by reference (zero eager getter evaluation) |

### 3.3 Backend Dependency Graph (Strictly Acyclic)

```
src/server.ts
  └── src/http/routes-admin-v2.ts (composition root; mergeRouteMaps; 70 paths / 78 handlers)
        ├── src/http/admin-v2-shared.ts   (types, json, param, mergeRouteMaps)
        ├── src/http/routes-admin.ts      (guardAdminRequest)
        ├── src/http/routes-admin-files.ts      ──▶ admin-v2-shared.ts + store/file-ops, file-lock, mcp/tools/fs, security/paths
        ├── src/http/routes-admin-events.ts     ──▶ admin-v2-shared.ts + mcp/events, security/audit
        ├── src/http/routes-admin-tools.ts      ──▶ admin-v2-shared.ts + mcp/transport, repos/registry (checkRepoAvailability, toRepoContext)
        ├── src/http/routes-admin-repo.ts       ──▶ admin-v2-shared.ts + mcp/tools/cmd, util/panel-render
        ├── src/http/routes-admin-tunnel.ts     ──▶ admin-v2-shared.ts + tunnel/tailscale, tunnel/coordinator
        ├── src/http/routes-admin-storage.ts    ──▶ admin-v2-shared.ts + store/backup, store/database, store/schema
        ├── src/http/routes-admin-system.ts     ──▶ admin-v2-shared.ts + ops/autostart, ops/supervisor, ops/binaries, tunnel/health-check
        ├── src/http/routes-admin-config.ts     ──▶ admin-v2-shared.ts + store/sqlite/theme, web/src/lib/theme-override
        ├── src/http/routes-git.ts              (existing, untouched)
        └── src/http/routes-monitor.ts          (existing, untouched)
```

No domain route module imports another domain route module or `routes-admin-v2.ts`.

---

## 4. WP7-B — Frontend Modularization & Commit-Time Multi-Repo / Intra-Repo Isolation

### 4.1 Commit-Time Invalidation, Unmount Rejection & Intra-Repo Tokens (`web/src/lib/repo-request-guard.ts`)

Waiting until passive `useEffect` cleanup to invalidate `repoGeneration` leaves a race window between React's DOM commit and passive effect execution where already-resolved promises, timers, or child callbacks can fire against the wrong repository or initiate new requests after unmount. `web/src/lib/repo-request-guard.ts` (pure TS, zero React/DOM imports) enforces **four** strict invariants:

1. **Commit-Time Invalidation (`useLayoutEffect`):** Every workspace hook and guarded child component (`FileTree`, `GitPanel`) synchronizes its guard inside **`useLayoutEffect`** (synchronous at React commit time, before paint and before any passive effects or microtasks):
   ```ts
   useLayoutEffect(() => {
     guard.activateRepo(repoId); // increments repoGeneration synchronously if repoId changed; marks mounted = true
     return () => {
       guard.invalidate();       // increments repoGeneration immediately at unmount/switch commit time; marks mounted = false on unmount
     };
   }, [repoId]);
   ```
2. **Unmount Rejection (Including New-Request Initiation):** `guard.isMounted()` returns `false` once unmounted; every callback (SSE `LiveRepoEvent` handler, `onStatus`, 350ms refresh timer, `FileTree` `onFileMutated`, `GitPanel` `onGitStateChange`, and child Git tab refresh callbacks) checks `guard.isGenerationCurrent(token)` **before** mutating state **or initiating any new async request** (`loadGoals`, `loadSteerNotes`, `loadGitChanges`, `loadPanelFile`, `openFilePath`).
3. **Full `try` / `catch` / `finally` Path Guarding:** Every async operation captures a token before `await` and checks `guard.isChannelCurrent(token)` (or `guard.isGenerationCurrent(token)`) in **all three** branches — `try` (success state updates), `catch` (error state / error toast), and `finally` (loading flags such as `setFileLoading(false)`, `setLoadingMoreEvents(null)`, `setLoading(false)`) — so a superseded request's `finally` block can never clear an active request's loading indicator.
4. **Intra-Repo Selection, Edit, Dialog, Pagination & Cache-Eviction Tokens:**
   - **File selection & saves (`useWorkspaceFiles` + targeted `file-viewer.tsx`):** Maintains a monotonic `fileSelectionGen` (incremented on every file open, close, rename, delete, or repo switch) AND an `editEpoch` / edit-revision counter (tracked via targeted modification to `web/src/components/file-viewer.tsx` on every user edit).
     - `saveSelectedFile` captures `{ repoGeneration, fileSelectionGen, editEpoch, path, expectedSha256 }`. On completion, if `repoGeneration` or `fileSelectionGen` changed, it **never** overwrites the newly selected file or clears its `fileDirty` state; if `editEpoch` advanced while saving the same file, it updates `sha256` metadata only without resetting `<FileViewer>` or destroying the user's newer unsaved draft (`fileDirty` stays `true`).
     - `saveConflict` and `discardConfirm` dialogs store `{ repoGeneration, fileSelectionGen, path }` at trigger time; confirmation and post-await completion both validate those tokens before reloading, force-overwriting, or switching files.
     - `FileTree` rename/delete (`onFileMutated`) advances `fileSelectionGen` when the active file is affected and rejects callbacks from stale generations or unmounted trees.
   - **Preview panel (`useWorkspacePanel`):** Maintains a monotonic `panelTargetGen` (incremented on `navigatePanel`, `clearPanel`, `reloadPanel`, snapshot/live `panel` SSE event, or repo switch) so a delayed `loadPanelFile(oldPath)` never overwrites a newer preview target or cleared panel.
   - **Stale pagination & detail-cache eviction (`useWorkspaceEvents`):** `loadOlderRepoEvents`, `toggleOutputDetail`, `copyOutputDetail`, `toggleCheckpointDiffDetail`, and `revert` / `revertConflict` validate `repoGeneration` + per-channel tokens across `try`/`catch`/`finally`. Before writing into `outputDetails` or `checkpointDiffDetails`, verify the target `id` still exists in the current capped `outputs` / `diffs` list so delayed detail responses cannot re-populate evicted rows.
   - **`FileTree` & `GitPanel` (including Git child tabs):** Both `web/src/components/file-tree.tsx` and `web/src/components/git/GitPanel.tsx` use commit-time `useLayoutEffect` generation guards + `mounted` checks on directory fetches, `loadState()`, `onFileMutated`, `onGitStateChange`, and child Git tab callbacks (`GitChangesTab`, `GitBranchesTab`, `GitStashTab`, `GitWorktreesTab` invoking `onGitStateChange` / refresh).

### 4.2 SSE Lifecycle Contract (`useWorkspaceEvents.ts`)

`web/src/lib/api/events.ts:172` implements `subscribeRepoEvents(repoId, onEvent: (evt: LiveRepoEvent) => void, onStatus?: (connected: boolean) => void)` using **authenticated streaming `fetch()`** with an `AbortController` and reconnect backoff loop — **not** browser `EventSource`.

Inside `useWorkspaceEvents`:
1. Commit-time `useLayoutEffect` advances `guard.activateRepo(repoId)` and marks unmounted on cleanup.
2. Wrap event handling, status flips, and debounced refresh in React 19 **`useEffectEvent`**:
   - `onSseEvent(evt: LiveRepoEvent, token: RepoGenerationToken)`: rejects immediately if `!guard.isGenerationCurrent(token)` (blocking both stale-repo chunks and post-unmount callbacks that would otherwise call `loadGoals()` / `loadSteerNotes()` / `loadPanelFile()`).
   - `onSseStatus(isConnected: boolean, token: RepoGenerationToken)`: rejects stale `connected` flips if `!guard.isGenerationCurrent(token)`.
   - `onDebouncedRefresh(token: RepoGenerationToken)`: rejects if `!guard.isGenerationCurrent(token)` before firing `setTreeRefreshKey` / `loadGitChanges`.
3. Inside `useEffect(..., [repoId])`:
   - Capture `const token = guard.currentGenerationToken()` (matching the commit-time generation for this `repoId`).
   - Subscribe via `subscribeRepoEvents(repoId, (evt) => onSseEvent(evt, token), (ok) => onSseStatus(ok, token))`.
   - On cleanup: clear the 350ms refresh timer and call `unsub()` (which sets `stopped = true` and calls `currentAc?.abort()`).
   - Because `onSseEvent`, `onSseStatus`, and `onDebouncedRefresh` are React 19 Effect Events, they are **omitted from the Effect dependency array**, **called only inside Effects**, and **never passed down** — guaranteeing strictly 1 active streaming `fetch` connection per `repoId` (Gate `G6`).

### 4.3 Lean Cohesive Module Structure

```
web/src/
├── lib/
│   └── repo-request-guard.ts                # Pure-TS commit-time repoGeneration + mounted + per-channel seq + fileSelectionGen/panelTargetGen guard
├── components/
│   ├── file-tree.tsx                        # Targeted modification: commit-time repoGeneration + mounted guard on dir fetches & onFileMutated
│   ├── file-viewer.tsx                      # Targeted modification: track edit revisions so successful save responses never destroy newer drafts
│   └── git/GitPanel.tsx                     # Targeted modification: commit-time repoGeneration + mounted guard on loadState, onGitStateChange & child callbacks
├── pages/
│   └── RepoWorkspacePage.tsx                # Layout, repo identity, tab/URL sync, shared Git status, ConnectClientModal (~210 LOC)
└── features/repo-workspace/
    ├── types.ts                             # InspectorTab, DiffsMode, SelectedFileState, VALID_TABS, MUTATING_TOOLS, preview exts
    ├── WorkspaceHeader.tsx                  # Repo title, status/branch/tools/SSE badges, Pause/Resume, Test, Connect button
    ├── WorkspaceFiles.tsx                   # Left FileTree pane (key={repoId}) + FileViewer tab + skeleton + Discard/SaveConflict dialogs
    ├── WorkspaceTools.tsx                   # Tools tab: Calls timeline (ToolTimelineList) + Live Catalog (ToolParamsList)
    ├── WorkspaceEvents.tsx                  # Active (ActiveCallsList), Outputs (OutputEventsList), and Diffs (GitPanel key={repoId} + DiffEventsList + RevertConflict dialog)
    ├── WorkspaceSteering.tsx                # Mid-run Notes card (3-state pending/shown/acked UI inside Goals tab)
    ├── WorkspaceGoals.tsx                   # Workspace Goals form & list (inside Goals tab)
    ├── WorkspacePanel.tsx                   # Preview tab: browser-style address bar, iframe/source toggle, binary download fallback
    └── hooks/
        ├── useWorkspaceFiles.ts             # File open/save/dirty/rename/delete/conflict/discard + fileSelectionGen & editEpoch guards
        ├── useWorkspaceEvents.ts            # Single streaming fetch SSE (React 19 useEffectEvent + commit-time guard), feeds/pagination/detail-eviction/revert
        ├── useWorkspaceMeta.ts              # Page-level commit-time guarded Goals CRUD, Steer CRUD (createSteerLoadGuard), and Tools catalog
        └── useWorkspacePanel.ts             # Panel state, address bar, view mode, reload key, panelTargetGen-guarded loadPanelFile & mutations
```

### 4.4 Complete State, Ref & Effect Ownership Map

| Current State / Ref / Effect (`RepoWorkspacePage.tsx`) | New Owner | Shared / Lifted Props & Lifecycle Notes |
| :--- | :--- | :--- |
| `tab`, `diffsMode`, `initialDiffs`, URL `?tab=&diffs=` sync effect (L147, L178–179, L236–250) | `RepoWorkspacePage.tsx` | Passes `setTab` to `WorkspaceHeader`, `WorkspaceFiles` (`openGitDiffFor`), and `useWorkspaceEvents` (`onPanelEvent` switches to `"preview"`). |
| `connectOpen` (L152), `togglePause` (L587), `testRepo` (L601) | `RepoWorkspacePage.tsx` / `WorkspaceHeader.tsx` | `togglePause` and `testRepo` guard `try`/`catch`/`finally` by `repoGeneration` + `mounted`. |
| `gitChanges`, `gitBranch`, `gitFocusPath`, `gitRefreshSignal`, `treeRefreshKey`, `loadGitChanges`, `handleGitStateChange`, `openGitDiffFor` (L155, L176–181, L217–234, L581–585) | `RepoWorkspacePage.tsx` (common parent for `FileTree`, `WorkspaceHeader`, `WorkspaceFiles`, `GitPanel`) | `loadGitChanges` uses `createRepoRequestGuard` (`"gitChanges"` channel) across `try`/`catch`/`finally`; `handleGitStateChange` validates `repoGeneration` + `mounted`. |
| `selectedFile`, `fileLoadVersionRef`, `fileResetGenRef`, `openFileSeqRef`, `fileLoading`, `fileDirty`, `discardConfirm`, `saveConflict`, `openFilePath`, `saveSelectedFile`, `selectedGitChange` (L156–175, L482–580) | `hooks/useWorkspaceFiles.ts` | Preserves exact `editStateKey` (`${repoId}:${path}:${sha256}:${resetGen}`); guards open/save/rename/delete/conflict/discard across `try`/`catch`/`finally` by `repoGeneration` + `fileSelectionGen` + `editEpoch` so newer unsaved edits are never clobbered. |
| `connected`, `active`, `tools`, `outputs`, `diffs`, `eventsMeta`, `eventsHasMore`, `loadingMoreEvents`, `expandedOutputIds`, `outputDetails`, `expandedCheckpointDiffIds`, `checkpointDiffDetails`, `expandedTool`, `revertConflict`, SSE `useEffect` (L349–453), pruning `useEffect`s (L456–480), `killPid`, `toggleOutputDetail`, `copyOutputDetail`, `toggleCheckpointDiffDetail`, `loadOlderRepoEvents`, `revert` | `hooks/useWorkspaceEvents.ts` | Single streaming `fetch` SSE via React 19 `useEffectEvent` + commit-time `useLayoutEffect` generation guard on `LiveRepoEvent`, `onStatus`, and 350ms timer; guards pagination, detail fetches (with post-eviction membership check), and `revertConflict` across `try`/`catch`/`finally`. |
| `toolsView`, `catalog`, `expandedCatalog`, `loadToolsCatalog` + `goals`, `goalTitle`, `goalNote`, `loadGoals`, `addGoal`, `toggleGoal`, `deleteGoal` + `steerNotes`, `steerText`, `steerLoadGuardRef`, `steerSummary`, `loadSteerNotes`, `addSteerNote`, `deleteSteerNote`, `clearAckedSteer` | `hooks/useWorkspaceMeta.ts` | Mounted at page level so header tool counts, Goals tab badge counts, and SSE `"goals"` / `"steer"` refreshes stay live when tabs are unmounted. Guards all loads and mutations across `try`/`catch`/`finally` by `repoGeneration` + `mounted`. |
| `panelState`, `panelFileContent`, `panelViewMode`, `panelAddress`, `panelReloadKey`, `loadPanelFile`, `clearPanel`, `navigatePanel`, `reloadPanel` (L210–214, L286–347) | `hooks/useWorkspacePanel.ts` | Guards `loadPanelFile`, `clearPanel`, `navigatePanel`, and `reloadPanel` across `try`/`catch`/`finally` by `repoGeneration` + `panelTargetGen`; receives snapshot/live `LiveRepoEvent` panel updates from `useWorkspaceEvents`. |

### 4.5 Frontend Dependency Graph (Strictly Acyclic)

```
web/src/App.tsx
  └── web/src/pages/RepoWorkspacePage.tsx
        ├── lib/repo-request-guard.ts                              (pure TS; zero React/DOM imports)
        ├── features/repo-workspace/types.ts
        ├── features/repo-workspace/hooks/useWorkspaceFiles.ts     ──▶ lib/repo-request-guard, lib/api/files
        ├── features/repo-workspace/hooks/useWorkspaceEvents.ts    ──▶ lib/repo-request-guard, lib/api/events (LiveRepoEvent), React 19 useEffectEvent
        ├── features/repo-workspace/hooks/useWorkspaceMeta.ts      ──▶ lib/repo-request-guard, lib/steer-state, lib/api
        ├── features/repo-workspace/hooks/useWorkspacePanel.ts     ──▶ lib/repo-request-guard, lib/api
        ├── features/repo-workspace/WorkspaceHeader.tsx            ──▶ components/ui/*
        ├── features/repo-workspace/WorkspaceFiles.tsx             ──▶ components/file-tree (guarded), file-viewer (edit-revision guarded), ui/dialog
        ├── features/repo-workspace/WorkspaceTools.tsx             ──▶ components/event-feeds, tool-schema, ui/tabs
        ├── features/repo-workspace/WorkspaceEvents.tsx            ──▶ components/event-feeds, git/GitPanel (guarded), ui/dialog
        ├── features/repo-workspace/WorkspaceSteering.tsx          ──▶ components/ui/*
        ├── features/repo-workspace/WorkspaceGoals.tsx             ──▶ components/ui/*
        ├── features/repo-workspace/WorkspacePanel.tsx             ──▶ components/ui/*
        └── components/connect-client-modal.tsx                    (existing, untouched)
```

---

## 5. WP7-C — Dependency Stabilization (`@pierre/diffs`)

Verified current state:
- `web/package.json`: `"@pierre/diffs": "^1.7.3"`
- `web/bun.lock:54`: already resolves `"@pierre/diffs"` to `"@pierre/diffs@1.7.3"` (`sha512-hWrOIKrfivPdzGsimfV5aCNXvaIH6OkI9LKUbSKEf9jNCb89zL5OI2NOOEEaHnZH2CzwtlEXgjPs1QGn4Oy3fQ==`).
- `web/node_modules/@pierre/diffs/package.json`: `"version": "1.7.3"`.

### Execution Steps
1. Change `"@pierre/diffs": "^1.7.3"` → `"@pierre/diffs": "1.7.3"` in `web/package.json`.
2. Sync and verify lockfile with zero transitive drift:
   ```powershell
   cd web
   bun install --lockfile-only
   bun install --frozen-lockfile
   bun run typecheck
   bun run build
   ```
3. Audit `git diff web/package.json web/bun.lock` to verify **only** the `"@pierre/diffs"` specifier changed (`"^1.7.3"` → `"1.7.3"`), with zero unrelated package upgrades or resolution churn, and zero diff in root `package.json` / `bun.lock`.

---

## 6. File Impact Register

| Action | File Path | Package | Notes |
| :--- | :--- | :---: | :--- |
| **Create** | `src/http/admin-v2-shared.ts` | WP7-A | `AdminV2Deps`, `AdminV2Context`, `BunServer`, `json()`, `param()`, `mergeRouteMaps()` |
| **Create** | `src/http/routes-admin-files.ts` | WP7-A | 6 file/browse/snapshot-revert routes + WP5 lock/lease/conflict logic |
| **Create** | `src/http/routes-admin-events.ts` | WP7-A | Activity, event snapshot/page/detail, and SSE streams (`server.timeout(req, 0)`) |
| **Create** | `src/http/routes-admin-tools.ts` | WP7-A | Global/repo tool catalogs, serialized `toggleQueue`, and `repoTest` (`listToolsForContext`) |
| **Create** | `src/http/routes-admin-repo.ts` | WP7-A | Goals, steer, panel, cmd/kill, pause-writes |
| **Create** | `src/http/routes-admin-tunnel.ts` | WP7-A | Tailscale status/start/stop + single `tsController` |
| **Create** | `src/http/routes-admin-storage.ts` | WP7-A | Storage status, backup, restore, reset, vacuum |
| **Create** | `src/http/routes-admin-system.ts` | WP7-A | Doctor, autostart, restart/stop + shared `lifecycleActionInProgress` |
| **Create** | `src/http/routes-admin-config.ts` | WP7-A | Theme CRUD, export config, pairing code |
| **Modify** | `src/http/routes-admin-v2.ts` | WP7-A | Reduced to pure composition root preserving public exports |
| **Create** | `tests/wp7-route-parity.test.ts` | WP7-A | Full **70-path / 78-handler** parity, `mergeRouteMaps()` duplicate throw, recovery-fallback auth, `UNGATED_ADMIN_PATHS`, live-getter swap, and post-restore SSE cleanup/reconnection |
| **Create** | `web/src/lib/repo-request-guard.ts` | WP7-B | Pure-TS commit-time `repoGeneration`, `mounted`, per-channel seq, `fileSelectionGen`, `editEpoch`, `panelTargetGen` guard |
| **Modify** | `web/src/components/file-tree.tsx` | WP7-B | Targeted commit-time `repoGeneration` + `mounted` guard on dir fetches & `onFileMutated` |
| **Modify** | `web/src/components/file-viewer.tsx` | WP7-B | Targeted edit-revision tracking preventing successful save responses from destroying newer unsaved drafts |
| **Modify** | `web/src/components/git/GitPanel.tsx` | WP7-B | Targeted commit-time `repoGeneration` + `mounted` guard on `loadState`, `onGitStateChange`, and child Git tab callbacks |
| **Create** | `web/src/features/repo-workspace/types.ts` | WP7-B | Shared workspace types and constants |
| **Create** | `web/src/features/repo-workspace/WorkspaceHeader.tsx` | WP7-B | Header bar |
| **Create** | `web/src/features/repo-workspace/WorkspaceFiles.tsx` | WP7-B | `FileTree` + `FileViewer` + discard/save-conflict dialogs |
| **Create** | `web/src/features/repo-workspace/WorkspaceTools.tsx` | WP7-B | Calls timeline + Live catalog |
| **Create** | `web/src/features/repo-workspace/WorkspaceEvents.tsx` | WP7-B | Active, Outputs, and Git/Checkpoints tabs |
| **Create** | `web/src/features/repo-workspace/WorkspaceSteering.tsx` | WP7-B | Mid-run Notes UI |
| **Create** | `web/src/features/repo-workspace/WorkspaceGoals.tsx` | WP7-B | Goals form and list |
| **Create** | `web/src/features/repo-workspace/WorkspacePanel.tsx` | WP7-B | Preview tab UI |
| **Create** | `web/src/features/repo-workspace/hooks/useWorkspaceFiles.ts` | WP7-B | File open/save/dirty/rename/delete/conflict/discard hook |
| **Create** | `web/src/features/repo-workspace/hooks/useWorkspaceEvents.ts` | WP7-B | Single streaming `fetch` SSE (`useEffectEvent` + commit-time guard) + feeds/pagination/eviction/revert |
| **Create** | `web/src/features/repo-workspace/hooks/useWorkspaceMeta.ts` | WP7-B | Page-level Goals, Steering, and Tools catalog hook |
| **Create** | `web/src/features/repo-workspace/hooks/useWorkspacePanel.ts` | WP7-B | Preview panel hook (`panelTargetGen`) |
| **Modify** | `web/src/pages/RepoWorkspacePage.tsx` | WP7-B | Reduced to layout/coordinator shell |
| **Create** | `tests/wp7-workspace-guards.test.ts` | WP7-B | Deterministic `bun test` unit suite covering commit-time invalidation, unmount rejection, `A → B → A`, concurrent channels, `fileSelectionGen`/`editEpoch`/`panelTargetGen`, `try`/`catch`/`finally` guards, cache eviction, and SSE gating |
| **Create** | `scripts/wp7-cdp-verify.ts` | WP7-B / D | Reproducible direct headless Chrome/Edge CDP verification script (isolated temp GMcp instance + isolated `--user-data-dir` + `Fetch.enable` delayed-response races + WebUI latency/JS heap metrics) |
| **Modify** | `web/package.json`, `web/bun.lock` | WP7-C | Exact pin `@pierre/diffs` → `"1.7.3"` |
| **Create** | `scripts/wp7-bench.ts` | WP7-D | Reproducible isolated compiled-executable + WebUI benchmark script (startup, idle/active RAM, restart, shutdown, orphans, WebUI tab/file latency & browser JS heap) |
| **Untouched** | `src/server.ts`, `src/util/cdp-client.ts`, `src/http/routes-admin.ts`, `src/http/routes-git*.ts`, `src/http/routes-monitor.ts`, `src/store/*`, `package.json`, `bun.lock`, `data/`, `data-backup-pre-sqlite/`, `docs/NEXT_PHASE_UX_CONFIG_PLAN.md`, `E:\GMcp\gmcp.exe` | All | Preserved verbatim (live `gmcp.exe` replaced only under explicit Phase 2 deployment authorization in Section 9) |

---

## 7. Ordered Implementation Sequence & Audit Gates

Each sub-package is committed, pushed, verified green on Windows CI, and **independently audited** before starting the next package:

1. **Pre-WP7 Baseline Benchmark (Read-Only, Isolated):** Run `scripts/wp7-bench.ts` (or equivalent isolated harness) against compiled `655f745` in a temp `GMCP_DATA_DIR` with isolated temp Git repos, ephemeral port, and isolated browser profile to record the exact pre-WP7 baseline (`coldStartupMs`, `idleRamMb`, `activeRamMb`, `restartMs`, `shutdownMs`, `orphans`, `webuiTabSwitchMs`, `webuiFileOpenMs`, `browserJsHeapMb`).
2. **WP7-A — Backend Modularization:**
   - Extract `admin-v2-shared.ts` + 8 domain modules (`repoTest` in `routes-admin-tools.ts`, snapshot revert in `routes-admin-files.ts`); compose via `mergeRouteMaps()`.
   - Add `tests/wp7-route-parity.test.ts` covering all **70 composed paths / 78 method handlers**, auth/recovery-fallback, `UNGATED_ADMIN_PATHS`, live getter swap, and post-restore SSE cleanup/reconnection.
   - Run `bun run check`, `bun run lint`, full `bun test`, push, confirm Windows CI green, stop for independent audit.
3. **WP7-B — Frontend Modularization & Commit-Time Guards:**
   - Add `web/src/lib/repo-request-guard.ts`, apply commit-time generation + unmount guards to `FileTree` and `GitPanel`, extract `web/src/features/repo-workspace/` (8 components/types + 4 hooks using React 19 `useEffectEvent` + `LiveRepoEvent` + `useLayoutEffect`), and reduce `RepoWorkspacePage.tsx`.
   - Add `tests/wp7-workspace-guards.test.ts` and `scripts/wp7-cdp-verify.ts`.
   - Run `cd web && bun run typecheck && bun run build`, `bun run lint`, full `bun test`, and `bun run scripts/wp7-cdp-verify.ts` against an isolated temp GMcp instance (including `Fetch.enable` delayed-response tests for `A → B → A` switching and same-repo file/preview races).
   - Push, confirm Windows CI green, stop for independent audit.
4. **WP7-C — Dependency Stabilization:**
   - Pin `@pierre/diffs` to exact `"1.7.3"` in `web/package.json`, sync `web/bun.lock` (`--lockfile-only` + `--frozen-lockfile`), verify zero collateral diff, typecheck + build `web/`, and run `scripts/wp7-cdp-verify.ts` `@pierre/diffs` editor/diff smoke test.
   - Push, confirm Windows CI green, stop for independent audit.
5. **WP7-D — Final Verification (Strictly Split Into Isolated Verification vs Authorized Live Deployment):**
   - **Phase 1 — Isolated Verification (Zero Production Binary/Data/Funnel Touch):**
     - Commit `scripts/wp7-bench.ts`.
     - Run full `bun test`, `scripts/wp7-cdp-verify.ts` (`G5`–`G8`), `scripts/wp7-bench.ts` (`G12` compared against `655f745` baseline), and the two-part isolated soak (`G13a-1`: 4-hour isolated compiled `gmcp.exe` soak with temp repos/port/`GMCP_DATA_DIR`, isolated browser profile, and `autoStartTailscaleFunnel: false`; `G13a-2`: isolated in-process `startGmcpServer()` tunnel-drop recovery soak using existing injected `preflightFn`/`spawnFn`/`runCommandFn`/`probeFn` test hooks — zero production Tailscale Funnel touch).
     - **Stop for independent audit & explicit Phase 2 deployment authorization.**
   - **Phase 2 — Authorized Live Deployment & Complete Live Gemini Acceptance (`G13b`):**
     - Only after explicit owner sign-off on Phase 1, execute the Section 9 deployment runbook (verified SQLite backup, retain `gmcp.exe.prev-<sha>`, graceful shutdown & lock release, replace `E:\GMcp\gmcp.exe`, health/doctor checks) and execute the complete **WP1–WP4 + WP7 Live Gemini Acceptance Gate (`G13b`)** before merging `feat/git-manager-live-monitor` into `master`.

---

## 8. Measurable Acceptance Gates (`G1`–`G13`)

| Gate | Requirement | Verification Method & Pass Criteria |
| :--- | :--- | :--- |
| **G1 — API parity** | Zero missing, duplicate, or altered route contracts across the complete **70 composed paths and 78 HTTP method handlers** (38 direct Admin V2 paths + composed Git + Monitor routes). | `tests/wp7-route-parity.test.ts` asserts exact 70-path / 78-handler inventory, `mergeRouteMaps()` duplicate throw, `guard` vs `guardWithRecoveryFallback` parity, `UNGATED_ADMIN_PATHS` parity, and **SSE stream cleanup during SQLite restore drain + clean reconnection post-restore**; existing suites (`tests/admin-ui.test.ts`, `tests/admin-control.test.ts`, `tests/file-manage-admin.test.ts`, `tests/git-admin-routes.test.ts`, `tests/git-routes-contract.test.ts`, `tests/monitor-telemetry.test.ts`, `tests/global-events.test.ts`, `tests/theme-api.test.ts`, `tests/binaries-doctor.test.ts`) pass unmodified. |
| **G2 — Database** | Zero SQLite schema changes; backup, restore, reset, vacuum, post-restore live store getters, and post-restore SSE reconnection remain functional. | `tests/sqlite-storage.test.ts`, `tests/sqlite-recovery.test.ts`, and `tests/wp7-route-parity.test.ts` live-getter swap + SSE restore-reconnect tests pass 100%. |
| **G3 — MCP isolation** | Concurrent independent repositories remain isolated with zero cross-repo leaks. | `tests/wp1-routing-sessions.test.ts` and `tests/lifecycle-recovery.test.ts` (`G11`) pass 100% (`0` cross-repo leaks). |
| **G4 — File ops** | Encoding round-trip, raw-byte SHA-256 `409 SHA_CONFLICT`, locks, and snapshot `ROLLBACK_CONFLICT` preserved. | `tests/wp5-file-ops.test.ts` passes 100%. |
| **G5 — Workspace UI** | All 7 inspector tabs (`File`, `Tools`, `Active`, `Outputs`, `Diffs` Git/Checkpoints, `Goals` + Mid-run Notes, `Preview`), `FileTree`, and `ConnectClientModal` work identically in a real browser. | `scripts/wp7-cdp-verify.ts` (direct headless Chrome/Edge CDP against isolated temp GMcp instance & isolated browser profile; `cdp-client.ts:64` untouched); zero console errors, zero uncaught exceptions. |
| **G6 — SSE lifecycle** | Strictly 1 active `/api/admin/repos/:repoId/events` streaming `fetch` connection per mounted workspace; zero duplicates on tab switch/re-render; clean `AbortController` teardown; zero stale `LiveRepoEvent` / `onStatus` / 350ms timer or post-unmount callback execution. | `scripts/wp7-cdp-verify.ts` CDP `Network` domain inspection counting active streaming `fetch` requests + `tests/wp7-workspace-guards.test.ts` commit-time & unmount SSE gating tests. |
| **G7 — Async state** | Delayed responses never populate the wrong repository (`A → B → A`) or a newer same-repo file/preview selection; newer unsaved edits are preserved; unmounted callbacks never start new requests; `try`/`catch`/`finally` paths all guarded across `FileTree`, `GitPanel`, Git child callbacks, files, previews, conflicts, pagination, and detail-cache eviction. | `tests/steer.test.ts`, `tests/wp7-workspace-guards.test.ts`, and `scripts/wp7-cdp-verify.ts` CDP `Fetch.enable` delayed-response tests (both `A → B → A` repo switch and intra-repo File 1 → File 2 save/preview/conflict races). |
| **G8 — Editor** | `@pierre/diffs` editing, undo/redo, dirty indicator, discard confirmation, save, Git diff, and `409 SHA_CONFLICT` reload/force-overwrite dialogs work identically. | `scripts/wp7-cdp-verify.ts` smoke test against isolated repo exercising edit → undo → save → external disk edit → `409` conflict dialog → reload & force overwrite. |
| **G9 — Lifecycle** | All WP6 acceptance gates (`G1`–`G13`) preserved (Job Objects, graceful drain, port-release check, stop/restart idempotency, watchdog recovery). | `tests/lifecycle-recovery.test.ts`, `tests/server-supervisor.test.ts`, `tests/tunnel-watchdog.test.ts` pass 100%. |
| **G10 — Dependencies** | `@pierre/diffs` pinned to exact `"1.7.3"`; frozen lockfile installs succeed cleanly with zero unrelated dependency changes. | `git diff web/package.json web/bun.lock` audit + `bun install --frozen-lockfile` (root & `web/`). |
| **G11 — Windows CI** | Full `windows-latest` CI workflow green on Bun `1.5.0` (frozen installs, `bun check`, `bun lint`, `web` typecheck, `build:ui`, full `bun test`, `build:exe`, isolated `--sqlite-smoke`). | GitHub Actions CI run `conclusion: "success"` after each sub-package (WP7-A, WP7-B, WP7-C, WP7-D). |
| **G12 — Performance** | Measurable tolerances against identical `655f745` baseline workloads (pre-WP7 snapshot recorded in `docs/WP7_PERFORMANCE_BASELINE.md`, re-verified end-to-end via `scripts/wp7-bench.ts`):<br>• Cold startup: `≤ max(baseline + 100 ms, baseline × 1.15)` and `< 1,500 ms`<br>• Combined idle RAM: `≤ 150 MB` and `≤ baseline + 15 MB`<br>• Combined active RAM: `≤ 250 MB` and `≤ baseline + 25 MB`<br>• Restart: `< 10,000 ms` and `≤ baseline + 500 ms`<br>• Shutdown: `< 5,000 ms` and `≤ baseline + 250 ms`<br>• WebUI tab-switch & file-open interactive latency: `≤ max(baseline + 50 ms, baseline × 1.20)` and `< 500 ms`<br>• Browser JS heap (`JSHeapUsedSize`) after 20 repo/tab switches: `≤ baseline + 25 MB` (no monotonic leak after GC)<br>• Orphan processes: `0`; Cross-repo leaks: `0` | Committed `scripts/wp7-bench.ts` run identically on compiled `655f745` and WP7-D final commit using isolated temp `GMCP_DATA_DIR`, temp repos, ephemeral port, and isolated browser profile (comparing against both the unified `655f745` run and `docs/WP7_PERFORMANCE_BASELINE.md`). |
| **G13 — Final acceptance** | **G13a-1 (Isolated Compiled-Binary Soak — Pre-Deployment):** 4-hour Windows 11 soak test on isolated compiled `gmcp.exe` with isolated temp repos, isolated browser profile, ephemeral port, temp `GMCP_DATA_DIR`, and `autoStartTailscaleFunnel: false` (zero production Tailscale Funnel interference; compiled `gmcp.exe` intentionally has no CLI/env mock-tunnel hook). Pass: bounded RSS (`≤ 250 MB`, no monotonic leak), bounded browser JS heap, `0` WAL lock errors, `0` zombie processes.<br>**G13a-2 (Isolated In-Process Tunnel-Drop Recovery Soak — Pre-Deployment):** Isolated Bun harness via `startGmcpServer()` using existing injected `TailscaleFunnelController` / `TunnelWatchdog` test hooks (`preflightFn`, `spawnFn`, `runCommandFn`, `probeFn`) simulating repeated tunnel drops, backup deferrals, and automatic recovery (zero production Funnel touch). Pass: 100% automatic recovery, bounded retry backoff, zero stuck pending backup flags.<br>**G13b (Authorized Live Deployment & Full WP1–WP4/WP7 Gemini Acceptance):** Only after explicit Phase 2 deployment sign-off and Section 9 rollout on port `8788`:<br>1. Two simultaneous live Gemini chats targeting different repos while switching WebUI `activeRepoId` repeatedly (`0` cross-repo leaks).<br>2. End-to-end steering lifecycle (`pending` → `shown` → `check_notes(ackIds)` → `acked`, preserving `structuredContent`).<br>3. Full persistence across graceful server restart (goals, steering notes, audit/events, settings, repo config verified intact in `data/gmcp.sqlite`).<br>4. Isolated temp `GMCP_DATA_DIR` recovery-mode / backup-restore verification. | Recorded 4-hour isolated soak report (`G13a-1`) + in-process tunnel-drop recovery soak report (`G13a-2`), explicit owner deployment authorization, then recorded Section 9 deployment log + complete `G13b` live Gemini verification log before merging to `master`. |

---

## 9. Production Deployment & Rollback Runbook (Phase 2 Only — Requires Explicit Authorization)

### 9.1 Git-Level Rollback (WP7-A, WP7-B, WP7-C)
- Each sub-package lands as an atomic commit on `feat/git-manager-live-monitor` with zero SQLite schema changes and unchanged public exports (`createAdminV2Routes(deps: AdminV2Deps)` and `<RepoWorkspacePage repoId state onRefresh />`). Any package reverts cleanly via `git revert <sha>`.

### 9.2 Production Executable Deployment Runbook (`E:\GMcp\gmcp.exe` on Port `8788`)
Executed **only** after WP7-D Phase 1 (`G1`–`G12`, `G13a`) passes independent audit and the owner explicitly authorizes deployment:

1. **Verified Pre-Deploy SQLite Backup:** Trigger `POST /api/admin/storage/backups/create` on the running server (or verified `VACUUM INTO` snapshot) and confirm the backup passes `PRAGMA integrity_check` and is recorded in `data/backups/`.
2. **Build, Hash & Isolated Smoke Test:** Build the candidate `gmcp.exe` into a staging path (`E:\GMcp\gmcp.exe.next`), record its executable SHA-256 (`Get-FileHash E:\GMcp\gmcp.exe.next -Algorithm SHA256`), and run `GMCP_SMOKE_DIR=<temp> gmcp.exe.next --sqlite-smoke` before touching the live binary.
3. **Retain Previous Executable:** Copy the currently running `E:\GMcp\gmcp.exe` to `E:\GMcp\gmcp.exe.prev-<oldSha>` (retained until `G13b` passes and post-deploy stability is confirmed).
4. **Graceful Shutdown & Lock Release:** Request graceful shutdown via `POST /api/admin/server/stop` (or supervisor abort), wait for clean exit (`exitCode 0`), and verify:
   - Zero lingering GMcp supervisor/worker processes.
   - Port `127.0.0.1:8788` is free.
   - `data/.gmcp.lock` is released.
5. **Atomic Binary Swap & Restart:** Move `E:\GMcp\gmcp.exe.next` → `E:\GMcp\gmcp.exe`, verify `Get-FileHash E:\GMcp\gmcp.exe -Algorithm SHA256` matches the staged candidate SHA-256 (since `/health` does not report commit SHA), and start the supervised server on `127.0.0.1:8788`.
6. **Post-Deploy Health Checks:** Verify:
   - `GET /health` returns `200 OK` (and executable SHA-256 was verified in Step 5).
   - `GET /api/admin/storage/status` confirms SQLite is healthy (`WAL` mode, zero integrity errors, non-recovery mode).
   - `GET /api/admin/doctor` reports Windows Job Object attached, zero startup errors, and healthy Tailscale Funnel status.
   - Live `data/gmcp.sqlite` repos, goals, steering notes, and settings load intact.

### 9.3 Production Binary Rollback Procedure
If any step in 9.2 (5)–(6) or `G13b` fails:
1. Gracefully stop the new server (`POST /api/admin/server/stop` or supervisor abort) and confirm zero remaining PIDs, port `8788` free, and `data/.gmcp.lock` released.
2. Restore `E:\GMcp\gmcp.exe.prev-<oldSha>` → `E:\GMcp\gmcp.exe` and verify its SHA-256 matches the retained previous executable.
3. **Database Protection Rule:** **Never** automatically restore an older SQLite backup over newer user data. Because WP7 makes zero SQLite schema changes, the rolled-back binary reads live `data/gmcp.sqlite` directly. Only consider manual backup restoration if SQLite corruption is explicitly confirmed via `GET /api/admin/storage/status` / `PRAGMA integrity_check`, and only after taking a safety copy of the current database and obtaining explicit operator sign-off.
4. Start the restored `E:\GMcp\gmcp.exe` on `127.0.0.1:8788` and re-verify `GET /health`, `GET /api/admin/storage/status`, and `GET /api/admin/doctor`.

---

## 10. Plan Self-Audit (Revision 4)

| Audit Finding (Rev 3 → Rev 4) | Verified Resolution in Revision 4 |
| :--- | :--- |
| **P1 — Commit-time invalidation & post-unmount callback rejection** | Section 4.1 mandates synchronous commit-time `useLayoutEffect` generation invalidation, `mounted` checks rejecting post-unmount callbacks (including callbacks that initiate new requests), and guarding `try`, `catch`, and `finally` paths. |
| **P1 — Intra-repo file/preview selection, saves, dialogs, pagination & cache eviction** | Section 4.1 extends `createRepoRequestGuard` with `fileSelectionGen`, `editEpoch` (preserving newer unsaved edits), `panelTargetGen`, conflict/discard token validation, post-eviction membership checks on detail caches, and `FileTree` / `GitPanel` / child Git callback guards. |
| **P1 — Isolated soak must not interfere with production Tailscale Funnel** | Section 1.1, §7, and `G13a` split isolated soak cleanly into `G13a-1` (4-hour isolated compiled `gmcp.exe` soak with `autoStartTailscaleFunnel: false`, zero Funnel touch) and `G13a-2` (isolated in-process `startGmcpServer()` tunnel-drop recovery soak via existing injected `preflightFn`/`spawnFn`/`runCommandFn`/`probeFn` test hooks, without adding mock flags to `gmcp.exe`). |
| **P1 — Complete WP1–WP4 live acceptance gate restored in `G13b`** | `G13b` explicitly restores simultaneous live Gemini chats on separate repos while switching WebUI `activeRepoId`, steering `ackIds` acknowledgement with `structuredContent` preservation, persistence across graceful restart, and isolated temp `GMCP_DATA_DIR` recovery verification. |
| **P2 — Complete 70-path / 78-handler API parity & post-restore SSE reconnection** | Verified exact composed count (`70 paths, 78 method handlers`) against `createAdminV2Routes`; Gate `G1`/`G2` and `tests/wp7-route-parity.test.ts` cover the complete 70/78 inventory plus SSE cleanup during restore drain and post-restore reconnection. |
| **P2 — Reproducible scripts + WebUI responsiveness & browser memory in `G12`** | Added committed `scripts/wp7-cdp-verify.ts` and `scripts/wp7-bench.ts` to File Impact Register and added explicit WebUI tab-switch/file-open latency and `JSHeapUsedSize` tolerances to Gate `G12`. |
| **P2 — Production binary deployment & rollback runbook** | Expanded Section 9 with verified pre-deploy SQLite backup, previous executable retention (`gmcp.exe.prev-<sha>`), graceful shutdown & lock/port release, health/doctor checks, and binary rollback procedure. |
