# GMcp — WP7 Modularization & Dependency Pinning Plan (Revision 2)

**Status:** Revision 2 — End-to-End Audited & Official-API Aligned (Pending Independent Review)  
**Baseline Commit:** `655f7459fb721e3029393e3e4c5b830118df8fa7` (`655f745`, WP6 approved, Windows CI `#52894029767` green)  
**Branch:** `feat/git-manager-live-monitor`  
**Authoritative Parent Plan:** [`docs/FOUNDATION_STABILIZATION_PLAN.md`](./FOUNDATION_STABILIZATION_PLAN.md)  
**Objective:** Lean, durable, behavior-preserving architectural consolidation of GMcp's two largest monolithic modules (`src/http/routes-admin-v2.ts` and `web/src/pages/RepoWorkspacePage.tsx`), exact version pinning of `@pierre/diffs` to `1.7.3`, and execution of the final foundation stabilization verification gate (`G1`–`G13`).

---

## 1. Scope, Technology Decisions & Official API Alignment

WP7 is strictly a **behavior-preserving architectural refactoring** and stabilization closeout. It introduces zero new features, zero visual redesign, zero database schema changes, and zero new dependencies.

### 1.1 Technology Decisions & Official API Baseline

| Area | Decision | Official API & Best-Practice Rationale |
| :--- | :--- | :--- |
| Backend routing | Keep native `Bun.serve()` `routes` object | Official Bun HTTP Server docs endorse splitting `routes` across domain files as plain objects and composing them together (optionally typing `req: BunRequest<"/path/:param">`). Zero framework overhead. |
| SSE connection timeout | Keep `server.timeout(req, 0)` in `createSseResponse` | Official Bun API to disable the default 10-second `idleTimeout` per SSE request without raising global timeout. `BunServer` stays a minimal structural subset of `Bun.Server<unknown>` (`{ timeout(req: Request, seconds: number): void }`) so unit-test mocks remain lightweight. |
| Backend structure | 8 domain route modules + `admin-v2-shared.ts` + thin `routes-admin-v2.ts` composition root | Mirrors existing `createAdminGitRoutes` (`routes-git.ts`) and `createAdminMonitorRoutes` (`routes-monitor.ts`). Co-locates all WP5 `file-ops.ts` routes (including snapshot revert) in `routes-admin-files.ts`, and enforces duplicate-route rejection at startup via `mergeRouteMaps()`. |
| Frontend framework | Keep React `19.3.1` + existing shadcn/ui components | Reuse existing `FileTree`, `FileViewer`, `GitPanel`, `ConnectClientModal`, `ConfirmDialog`, `FileConflictDialog`, and `event-feeds.tsx` directly. |
| SSE event dispatch | Use official React 19 `useEffectEvent` | Stable in React `19.2+` (repo runs `react@^19.3.1`, `@types/react@^19.3.4`). Separates non-reactive SSE event callbacks from the reactive `[repoId]` subscription Effect — eliminating manual `callbacksRef` bags and render-time `ref.current = ...` mutations while strictly honoring React's rules (called only inside Effects, omitted from dependency arrays, never passed to child components). |
| Async repo-switch guard | Pure-TS `web/src/lib/repo-request-guard.ts` | Generalizes the existing pure-TS `web/src/lib/steer-state.ts` pattern with zero React/DOM imports so `bun test` can verify stale-repo cancellation deterministically without adding `jsdom` or `@testing-library/react`. |
| Editor & diff viewer | Keep `@pierre/diffs` (`@pierre/diffs/react`, `@pierre/diffs/edit`) | Already integrated in `PierreCodeView.tsx`, `GitChangesTab.tsx`, and `GitConflictBanner.tsx`. Preserving `editStateKey` and controlled item identity keeps editing, undo history, and scroll position intact. |
| Dependency pinning | Pin `@pierre/diffs` to exact `"1.7.3"` in `web/package.json` | Already resolved to `@pierre/diffs@1.7.3` in `web/bun.lock` and `web/node_modules/@pierre/diffs/package.json`. Pinning with `bun install --lockfile-only` + `bun install --frozen-lockfile` avoids unrelated transitive churn. |
| Database & runtime | Keep native `bun:sqlite` (`data/gmcp.sqlite`) | Zero schema, migration, or runtime process changes. |

### 1.2 Hard Guardrails (Out of Scope)

- Do **not** modify any API URL, HTTP method, status code, JSON shape, or error code.
- Do **not** alter SQLite schema, migrations, backup/restore semantics, or `UNGATED_ADMIN_PATHS`.
- Do **not** add any root or `web/` dependency (`package.json`, `bun.lock` untouched; `web/package.json` & `web/bun.lock` change only the `@pierre/diffs` specifier).
- Do **not** replace the running production executable (`E:\GMcp\gmcp.exe` on port `8788`), touch `data/`, `data-backup-pre-sqlite/`, `docs/NEXT_PHASE_UX_CONFIG_PLAN.md`, `origin/master`, or start AI memory development before explicit approval.

---

## 2. Source-Verified Baseline (`655f745`)

Verified directly against the working tree at `655f7459fb721e3029393e3e4c5b830118df8fa7`:

| Artifact | Verified Baseline State |
| :--- | :--- |
| `src/http/routes-admin-v2.ts` | **2,428 lines**; exports `interface AdminV2Deps` and `createAdminV2Routes(deps)`; defines **38 direct route keys** plus spreads `createAdminGitRoutes` and `createAdminMonitorRoutes`. |
| `src/http/routes-admin.ts` | **664 lines**; exports `guardAdminRequest`, `guardAdminPageRequest`, and `createAdminRoutes`. |
| `src/server.ts` | **929 lines**; wraps `createAdminV2Routes(...)` with `gateRouteMap(maintenance, ..., UNGATED_ADMIN_PATHS)` and passes **live property getters** (`get repos()`, `get tokens()`, `get oauth()`, `get audit()`, `get events()`, `get snapshots()`, `get goals()`, `get steer()`, `get theme()`) so SQLite restore swaps store instances transparently. |
| `web/src/pages/RepoWorkspacePage.tsx` | **1,623 lines**; single caller (`web/src/App.tsx:78`); owns 7 inspector tabs (`file`, `tools`, `active`, `outputs`, `diffs`, `goals`, `preview`), 1 SSE subscription (`subscribeRepoEvents`), ~30 `useState` hooks, 6 `useRef` hooks, and 4 `useEffect` hooks. |
| `web/package.json` | `"@pierre/diffs": "^1.7.3"`, `"react": "^19.3.1"`, `"react-dom": "^19.3.1"`, `"vite": "^8.4.6"`, `"typescript": "^7.1.2"` (zero DOM/testing-library dependencies). |
| `web/node_modules/@pierre/diffs/package.json` | Installed version verified: `1.7.3`. |
| `web/bun.lock` | Line 8: `"@pierre/diffs": "^1.7.3"`; Line 54: already locked to `"@pierre/diffs@1.7.3"` (`sha512-hWrOIKrfivPdzGsimfV5aCNXvaIH6OkI9LKUbSKEf9jNCb89zL5OI2NOOEEaHnZH2CzwtlEXgjPs1QGn4Oy3fQ==`). |

---

## 3. WP7-A — Backend Modularization (`src/http/routes-admin-v2.ts`)

### 3.1 Lean Domain Boundaries & Runtime Safety Invariants

`src/http/routes-admin-v2.ts` splits into **8 cohesive domain modules** + `admin-v2-shared.ts` + a thin composition root (`routes-admin-v2.ts`). Snapshot revert (`POST /api/admin/repos/:repoId/snapshots/:id/revert`, 89 lines) is co-located in `routes-admin-files.ts` rather than creating a 1-route file, keeping all WP5 `file-ops.ts` / `FileOpError` / `snapshots` HTTP handlers in one cohesive module.

**Invariant 1 — Live Store Getters (`AdminV2Context`):**  
In `src/server.ts:612-645`, `AdminV2Deps` exposes SQLite-backed stores via property getters (`get repos() { return runtime.stores.repos; }`, etc.) so `POST /api/admin/storage/restore` swaps store instances without restarting the HTTP server.
- Every extracted route factory receives `ctx: AdminV2Context`:
  ```ts
  export interface AdminV2Context {
    readonly deps: AdminV2Deps;
    readonly guard: (req: Request) => Promise<Response | null>;
    readonly guardWithRecoveryFallback: (req: Request) => Promise<Response | null>;
  }
  ```
- **Forbidden:** Destructuring `const { repos, tokens, audit, ... } = ctx.deps;` at factory creation time (eagerly pins stale pre-restore store references).
- **Required:** Always read `ctx.deps.<store>` lazily inside each request handler (and forward property getters when composing `createAdminGitRoutes` / `createAdminMonitorRoutes`, as `routes-admin-v2.ts:2389-2405` already does).

**Invariant 2 — Runtime Duplicate-Route Guard (`mergeRouteMaps`):**  
Plain object spread `{ ...a, ...b }` silently overwrites colliding route keys. `admin-v2-shared.ts` provides a small `mergeRouteMaps(...maps)` helper used by `routes-admin-v2.ts` that **throws at server startup** if any two modules register the same route path, turning `G1` collision protection into a runtime invariant.

### 3.2 Exact Handler-to-Module Mapping (All 38 Direct Route Keys + 2 Composed Modules)

| Target Module | Approx. LOC | Route Path(s) & Method(s) | Source Lines (`routes-admin-v2.ts`) | Auth Guard | Maintenance Gate (`server.ts`) | Internal Helpers / Local State Moved | `ctx.deps` Accessed Lazily |
| :--- | :---: | :--- | :--- | :--- | :--- | :--- | :--- |
| **`src/http/admin-v2-shared.ts`** | ~85 | *(no routes)* | L66–109, L204–209 | Exports `AdminV2Context` | N/A | `BunServer`, `AdminV2Deps`, `AdminV2Context`, `json()`, `param()`, `mergeRouteMaps()` | `tokens`, `getFallbackAdminToken` (inside guard closures) |
| **`src/http/routes-admin-files.ts`** | ~685 | `GET /api/admin/fs/browse`<br>`POST /api/admin/fs/pick-native`<br>`GET /api/admin/repos/:repoId/files`<br>`POST /api/admin/repos/:repoId/files/manage`<br>`GET, POST /api/admin/repos/:repoId/file`<br>`POST /api/admin/repos/:repoId/snapshots/:id/revert` | L111–151, L253–844, L1066–1154 | `guard` (all 6 route keys) | Gated (all 6); `files/manage`, `file` save & `snapshots/:id/revert` also use WP5 `withPathLocks` + `runUnderMaintenanceLease` | `listWindowsDrives`, `slugify`, `detectRepoHints`, `repoFilesManageSchema`, `repoFileSaveSchema`, `repoSnapshotRevertSchema` | `repos`, `config`, `audit`, `events`, `snapshots`, `maintenance` |
| **`src/http/routes-admin-events.ts`** | ~245 | `GET /api/admin/activity`<br>`GET /api/admin/events`<br>`GET /api/admin/events/snapshot`<br>`GET /api/admin/events/page`<br>`GET /api/admin/events/detail`<br>`GET /api/admin/repos/:repoId/events` | L210–252, L845–1030 | `guard` (all 6) | **UNGATED:** `/api/admin/events`, `/api/admin/repos/:repoId/events` (register via `maintenance.registerSseStream()`, `server.timeout(req, 0)`)<br>**Gated:** `activity`, `snapshot`, `page`, `detail` | `createSseResponse` (shared by `globalEvents` & `repoEvents`) | `audit`, `config`, `events`, `shutdownSignal`, `maintenance`, `gitApprovals` |
| **`src/http/routes-admin-tools.ts`** | ~325 | `GET /api/admin/tools`<br>`POST /api/admin/tools/toggle`<br>`GET /api/admin/repos/:repoId/tools` | L153–198, L1155–1370, L2021–2088 | `guard` (all 3) | Gated (all 3) | `classifyToolGroup`, `gateReason`, `McpToolDef`, `listToolsForContext`, `getCatalogPair`, `toggleToolSchema`, `toggleQueue` (single serialized promise chain per server) | `config`, `configStore`, `serverName`, `version`, `dataDir`, `repos` |
| **`src/http/routes-admin-repo.ts`** | ~295 | `GET, POST /api/admin/repos/:repoId/goals`<br>`GET, POST /api/admin/repos/:repoId/steer`<br>`POST /api/admin/repos/:repoId/panel/clear`<br>`POST /api/admin/repos/:repoId/panel/set`<br>`GET /api/admin/repos/:repoId/panel/raw`<br>`POST /api/admin/repos/:repoId/cmd/kill`<br>`POST /api/admin/repos/:repoId/pause-writes`<br>`POST /api/admin/repos/:repoId/test` | L200–201, L1031–1065, L1371–1395, L1775–1996 | `guard` (all 8) | Gated (all 8) | `pauseSchema`, `killSchema` | `repos`, `goals`, `steer`, `events` |
| **`src/http/routes-admin-tunnel.ts`** | ~185 | `GET /api/admin/tunnel/tailscale/status`<br>`POST /api/admin/tunnel/tailscale/start`<br>`POST /api/admin/tunnel/tailscale/stop` | L1396–1578 | `guard` (all 3) | Gated (all 3; `tsStart` also checks `maintenance.getState()` / coordinator) | `tsController = deps.tailscale ?? new TailscaleFunnelController(...)` (single instance per server) | `tailscale`, `config`, `configStore`, `watchdog`, `tunnelCoordinator`, `getListeningPort`, `maintenance` |
| **`src/http/routes-admin-storage.ts`** | ~220 | `GET /api/admin/storage/status`<br>`POST /api/admin/storage/backups/create`<br>`POST /api/admin/storage/restore`<br>`POST /api/admin/storage/reset`<br>`POST /api/admin/storage/vacuum` | L2164–2369 | **`guardWithRecoveryFallback`:** `status`, `restore`, `reset`<br>**`guard`:** `backups/create`, `vacuum` | **UNGATED** (all 5 in `UNGATED_ADMIN_PATHS` — acquire `maintenance` mutex directly) | `mapStorageError`, `storageRestoreSchema`, `storageResetSchema` | `maintenance`, `dataDir`, `onConfigReloaded` |
| **`src/http/routes-admin-system.ts`** | ~200 | `GET /api/admin/doctor`<br>`GET, POST /api/admin/autostart`<br>`POST /api/admin/server/restart`<br>`POST /api/admin/server/stop` | L1579–1686, L1719–1774, L1997–2020 | **`guardWithRecoveryFallback`:** `restart`, `stop`<br>**`guard`:** `doctor`, `autostart` | **UNGATED:** `restart`, `stop`<br>**Gated:** `doctor`, `autostart` | `lifecycleActionInProgress` (**shared latch between `restartServer` and `stopServer` in this single module**) | `config`, `jobObjectAttached`, `dataDir`, `repos`, `tailscale`, `getPublicBaseUrl`, `instanceId`, `watchdog`, `tokens`, `requestShutdown` |
| **`src/http/routes-admin-config.ts`** | ~120 | `GET, POST, DELETE /api/admin/theme`<br>`GET /api/admin/export`<br>`POST /api/admin/pin/pairing-code` | L1687–1718, L2089–2163 | `guard` (all 3) | Gated (all 3) | `ALLOWED_THEME_VAR_SET`, `UNSAFE_THEME_VALUE_RE`, `filterThemeMap` | `theme`, `repos`, `version`, `config`, `oauth` |
| **`src/http/routes-admin-v2.ts`** | ~65 | Composes all 8 domain factories + `createAdminGitRoutes` + `createAdminMonitorRoutes` via `mergeRouteMaps()` | L203–209, L2370–2427 | Builds `ctx` (`guard`, `guardWithRecoveryFallback`) once | Preserves exact route map keys for `server.ts`'s `gateRouteMap` | Re-exports `export type { AdminV2Deps } from "./admin-v2-shared.ts"` and `export function createAdminV2Routes(deps: AdminV2Deps)` | Passes `deps` by reference (zero eager getter evaluation) |

**Route Count Audit:** `6 (files & snapshots) + 6 (events) + 3 (tools) + 8 (repo) + 3 (tunnel) + 5 (storage) + 4 (system) + 3 (config)` = **38 direct route keys** (matching `src/http/routes-admin-v2.ts:2371-2425` verbatim) plus `createAdminGitRoutes` and `createAdminMonitorRoutes`.

### 3.3 Backend Dependency Graph (Strictly Acyclic)

```
src/server.ts
  └── src/http/routes-admin-v2.ts (composition root; mergeRouteMaps; re-exports AdminV2Deps & createAdminV2Routes)
        ├── src/http/admin-v2-shared.ts   (types, json, param, mergeRouteMaps)
        ├── src/http/routes-admin.ts      (guardAdminRequest)
        ├── src/http/routes-admin-files.ts      ──▶ admin-v2-shared.ts + store/file-ops, file-lock, mcp/tools/fs, security/paths
        ├── src/http/routes-admin-events.ts     ──▶ admin-v2-shared.ts + mcp/events, security/audit
        ├── src/http/routes-admin-tools.ts      ──▶ admin-v2-shared.ts + mcp/transport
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

## 4. WP7-B — Frontend Modularization (`web/src/pages/RepoWorkspacePage.tsx`)

### 4.1 Source-Verified Cohesion & React 19 Best-Practice Rules

1. **Single SSE Stream via React 19 `useEffectEvent`:** `subscribeRepoEvents(repoId, ...)` drives `active`, `tools`, `outputs`, `diffs`, `panelState`, `goals`, `steerNotes`, `treeRefreshKey`, and `gitChanges`. Inside `useWorkspaceEvents`, define `const onSseEvent = useEffectEvent((evt: RepoLiveSummaryMessage) => { ... })` and call it strictly inside `useEffect(() => { ... return () => unsub(); }, [repoId])`. Per official React 19 `useEffectEvent` rules:
   - `onSseEvent` always reads the latest callbacks/caps (`maxItemsPerRepo`, `onGoalsEvent`, `onSteerEvent`, `onPanelEvent`, `onMutatingActivity`) with zero stale closures and zero manual `callbacksRef` boilerplate.
   - `onSseEvent` is **omitted** from the `useEffect` dependency array and **never** passed down to child components or other hooks.
   - `subscribeRepoEvents` tears down and reconnects **strictly when `repoId` changes** (Gate `G6`).
2. **Pure-TS Stale-Repo Async Guard (`web/src/lib/repo-request-guard.ts`):** Currently only `loadSteerNotes` (`createSteerLoadGuard`) and `openFilePath` (`openFileSeqRef` + `activeRepoIdRef`) protect against delayed responses after switching `repoId`. `loadGitChanges`, `loadToolsCatalog`, `loadGoals`, `loadPanelFile`, `toggleOutputDetail`, `toggleCheckpointDiffDetail`, and `loadOlderRepoEvents` are unguarded. Extracting a tiny pure-TS `createRepoRequestGuard(initialRepoId)` (zero React/DOM imports, matching `web/src/lib/steer-state.ts`) closes all 7 cross-repo race windows (Gate `G7`) AND allows `bun test tests/wp7-workspace-guards.test.ts` to test every race condition deterministically with zero new dependencies.
3. **Mounted-At-Page-Level Metadata:** Because tabs render conditionally (`{tab === "goals" ? ... : null}`), `goals` and `catalog` state MUST live in a page-level hook (`useWorkspaceMeta.ts`) so header tool counts, Goals tab badge counts, and live SSE `"goals"` refreshes stay accurate even while viewing `File` or `Diffs`.

### 4.2 Lean Cohesive Module Structure (12 Files, Zero Over-Fragmentation)

```
web/src/
├── lib/
│   └── repo-request-guard.ts                # Pure-TS monotonic repoId + seq request guard (tested directly by bun test)
├── pages/
│   └── RepoWorkspacePage.tsx                # Layout, repo identity, tab/URL sync, shared Git status, ConnectClientModal (~210 LOC)
└── features/repo-workspace/
    ├── types.ts                             # InspectorTab, DiffsMode, SelectedFileState, VALID_TABS, MUTATING_TOOLS, preview exts
    ├── WorkspaceHeader.tsx                  # Repo title, status/branch/tools/SSE badges, Pause/Resume, Test, Connect button
    ├── WorkspaceFiles.tsx                   # Left FileTree pane + FileViewer tab + loading skeleton + Discard/SaveConflict dialogs
    ├── WorkspaceTools.tsx                   # Tools tab: Calls timeline (ToolTimelineList) + Live Catalog (ToolParamsList)
    ├── WorkspaceEvents.tsx                  # Active (ActiveCallsList), Outputs (OutputEventsList), and Diffs (GitPanel + DiffEventsList + RevertConflict dialog)
    ├── WorkspaceSteering.tsx                # Mid-run Notes card (3-state pending/shown/acked UI inside Goals tab)
    ├── WorkspaceGoals.tsx                   # Workspace Goals form & list (inside Goals tab)
    ├── WorkspacePanel.tsx                   # Preview tab: browser-style address bar, iframe/source toggle, binary download fallback
    └── hooks/
        ├── useWorkspaceFiles.ts             # File selection, open/save, dirty state, rename/delete sync, discard & SHA conflict state
        ├── useWorkspaceEvents.ts            # Single SSE stream (React 19 useEffectEvent), active/tools/outputs/diffs, pagination, detail cache/pruning, checkpoint revert
        ├── useWorkspaceMeta.ts              # Repo-guarded Goals CRUD, Steer notes CRUD (createSteerLoadGuard + summarizeSteerNotes), and Tools catalog
        └── useWorkspacePanel.ts             # Panel state, address bar, view mode, reload key, repo-guarded loadPanelFile, navigate/clear/reload
```

Existing reusable components (`FileTree`, `FileViewer`, `GitPanel`, `ConnectClientModal`, `ConfirmDialog`, `FileConflictDialog`, `UnderlineTabBar`, `ActiveCallsList`, `OutputEventsList`, `DiffEventsList`, `ToolTimelineList`, `ToolParamsList`) are reused verbatim with zero duplication.

### 4.3 Complete State, Ref & Effect Ownership Map

| Current State / Ref / Effect (`RepoWorkspacePage.tsx`) | New Owner | Shared / Lifted Props & Lifecycle Notes |
| :--- | :--- | :--- |
| `tab`, `diffsMode`, `initialDiffs`, URL `?tab=&diffs=` sync effect (L147, L178–179, L236–250) | `RepoWorkspacePage.tsx` | Passes `setTab` to `WorkspaceHeader`, `WorkspaceFiles` (`openGitDiffFor`), and `useWorkspaceEvents` (`onPanelEvent` switches to `"preview"`). |
| `connectOpen` (L152), `togglePause` (L587), `testRepo` (L601) | `RepoWorkspacePage.tsx` / `WorkspaceHeader.tsx` | `WorkspaceHeader` receives `onOpenConnect`, `onTogglePause`, `onTestRepo`. |
| `gitChanges`, `gitBranch`, `gitFocusPath`, `gitRefreshSignal`, `treeRefreshKey`, `loadGitChanges`, `handleGitStateChange`, `openGitDiffFor` (L155, L176–181, L217–234, L581–585) | `RepoWorkspacePage.tsx` (common parent for `FileTree`, `WorkspaceHeader`, `WorkspaceFiles`, `GitPanel`) | Prevents duplicating Git status across hooks; `loadGitChanges` guarded via `createRepoRequestGuard`. |
| `selectedFile`, `fileLoadVersionRef`, `fileResetGenRef`, `openFileSeqRef`, `fileLoading`, `fileDirty`, `discardConfirm`, `saveConflict`, `openFilePath`, `saveSelectedFile`, `selectedGitChange` (L156–175, L482–580) | `hooks/useWorkspaceFiles.ts` | Preserves exact `editStateKey` (`${repoId}:${path}:${sha256}:${resetGen}`) so `@pierre/diffs` editor drafts, undo stack, selection, and scroll position remain untouched; eliminates render-time `activeRepoIdRef.current = repoId` / `activeFilePathRef.current = ...` mutations via `createRepoRequestGuard`. |
| `connected`, `active`, `tools`, `outputs`, `diffs`, `eventsMeta`, `eventsHasMore`, `loadingMoreEvents`, `expandedOutputIds`, `outputDetails`, `expandedCheckpointDiffIds`, `checkpointDiffDetails`, `expandedTool`, `revertConflict`, SSE `useEffect` (L349–453), pruning `useEffect`s (L456–480), `killPid`, `toggleOutputDetail`, `copyOutputDetail`, `toggleCheckpointDiffDetail`, `loadOlderRepoEvents`, `revert` | `hooks/useWorkspaceEvents.ts` | Owns the **single** `subscribeRepoEvents(repoId, ...)` call. Uses React 19 `useEffectEvent` for SSE event dispatch (always reading latest `maxItemsPerRepo` and sibling refresh callbacks without re-subscribing). All async detail/page fetches use `createRepoRequestGuard`. |
| `toolsView`, `catalog`, `expandedCatalog`, `loadToolsCatalog` + `goals`, `goalTitle`, `goalNote`, `loadGoals`, `addGoal`, `toggleGoal`, `deleteGoal` + `steerNotes`, `steerText`, `steerLoadGuardRef`, `steerSummary`, `loadSteerNotes`, `addSteerNote`, `deleteSteerNote`, `clearAckedSteer` | `hooks/useWorkspaceMeta.ts` | Keeps header tool count, Goals tab open+unacked badge, and SSE `"goals"` / `"steer"` refreshes live even when tabs are unmounted. Guards all 3 fetchers against stale cross-repo responses. |
| `panelState`, `panelFileContent`, `panelViewMode`, `panelAddress`, `panelReloadKey`, `loadPanelFile`, `clearPanel`, `navigatePanel`, `reloadPanel` (L210–214, L286–347) | `hooks/useWorkspacePanel.ts` | Receives `applySnapshotPanel` and `applyLivePanel` calls from `useWorkspaceEvents` (preserving `window.focus()` and auto-switching to `"preview"` on live `"panel"` events). `loadPanelFile` guarded via `createRepoRequestGuard`. |

### 4.4 Frontend Dependency Graph (Strictly Acyclic)

```
web/src/App.tsx
  └── web/src/pages/RepoWorkspacePage.tsx
        ├── lib/repo-request-guard.ts                              (pure TS; zero React/DOM imports)
        ├── features/repo-workspace/types.ts
        ├── features/repo-workspace/hooks/useWorkspaceFiles.ts     ──▶ lib/repo-request-guard, lib/api/files
        ├── features/repo-workspace/hooks/useWorkspaceEvents.ts    ──▶ lib/repo-request-guard, lib/api, components/event-feeds (uses React 19 useEffectEvent)
        ├── features/repo-workspace/hooks/useWorkspaceMeta.ts      ──▶ lib/repo-request-guard, lib/steer-state, lib/api
        ├── features/repo-workspace/hooks/useWorkspacePanel.ts     ──▶ lib/repo-request-guard, lib/api
        ├── features/repo-workspace/WorkspaceHeader.tsx            ──▶ components/ui/*
        ├── features/repo-workspace/WorkspaceFiles.tsx             ──▶ components/file-tree, file-viewer, ui/dialog
        ├── features/repo-workspace/WorkspaceTools.tsx             ──▶ components/event-feeds, tool-schema, ui/tabs
        ├── features/repo-workspace/WorkspaceEvents.tsx            ──▶ components/event-feeds, git/GitPanel, ui/dialog
        ├── features/repo-workspace/WorkspaceSteering.tsx          ──▶ components/ui/*
        ├── features/repo-workspace/WorkspaceGoals.tsx             ──▶ components/ui/*
        ├── features/repo-workspace/WorkspacePanel.tsx             ──▶ components/ui/*
        └── components/connect-client-modal.tsx                    (existing, untouched)
```

---

## 5. WP7-C — Dependency Stabilization (`@pierre/diffs`)

Verified current state:
- `web/package.json`: `"@pierre/diffs": "^1.7.3"`
- `web/bun.lock`: already resolves `"@pierre/diffs"` to `"@pierre/diffs@1.7.3"` (`sha512-hWrOIKrfivPdzGsimfV5aCNXvaIH6OkI9LKUbSKEf9jNCb89zL5OI2NOOEEaHnZH2CzwtlEXgjPs1QGn4Oy3fQ==`).
- `web/node_modules/@pierre/diffs/package.json`: `"version": "1.7.3"`.

### Execution Steps
1. Change `"@pierre/diffs": "^1.7.3"` → `"@pierre/diffs": "1.7.3"` in `web/package.json` (or run `bun add @pierre/diffs@1.7.3 --exact` inside `web/`).
2. Sync and verify lockfile cleanly with zero transitive drift:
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
| **Create** | `src/http/routes-admin-tools.ts` | WP7-A | Global/repo tool catalogs + serialized `toggleQueue` |
| **Create** | `src/http/routes-admin-repo.ts` | WP7-A | Goals, steer, panel, cmd/kill, pause-writes, repo test |
| **Create** | `src/http/routes-admin-tunnel.ts` | WP7-A | Tailscale status/start/stop + single `tsController` |
| **Create** | `src/http/routes-admin-storage.ts` | WP7-A | Storage status, backup, restore, reset, vacuum |
| **Create** | `src/http/routes-admin-system.ts` | WP7-A | Doctor, autostart, restart/stop + shared `lifecycleActionInProgress` |
| **Create** | `src/http/routes-admin-config.ts` | WP7-A | Theme CRUD, export config, pairing code |
| **Modify** | `src/http/routes-admin-v2.ts` | WP7-A | Reduced to pure composition root preserving public exports |
| **Create** | `tests/wp7-route-parity.test.ts` | WP7-A | Route key/method parity, `mergeRouteMaps()` duplicate throw, recovery-fallback auth parity, live-getter swap, `lifecycleActionInProgress` latch |
| **Create** | `web/src/lib/repo-request-guard.ts` | WP7-B | Pure-TS stale-repo request guard (zero React/DOM deps) |
| **Create** | `web/src/features/repo-workspace/types.ts` | WP7-B | Shared workspace types and constants |
| **Create** | `web/src/features/repo-workspace/WorkspaceHeader.tsx` | WP7-B | Header bar |
| **Create** | `web/src/features/repo-workspace/WorkspaceFiles.tsx` | WP7-B | FileTree + FileViewer + discard/save-conflict dialogs |
| **Create** | `web/src/features/repo-workspace/WorkspaceTools.tsx` | WP7-B | Calls timeline + Live catalog |
| **Create** | `web/src/features/repo-workspace/WorkspaceEvents.tsx` | WP7-B | Active, Outputs, and Git/Checkpoints tabs |
| **Create** | `web/src/features/repo-workspace/WorkspaceSteering.tsx` | WP7-B | Mid-run Notes UI |
| **Create** | `web/src/features/repo-workspace/WorkspaceGoals.tsx` | WP7-B | Goals form and list |
| **Create** | `web/src/features/repo-workspace/WorkspacePanel.tsx` | WP7-B | Preview tab UI |
| **Create** | `web/src/features/repo-workspace/hooks/useWorkspaceFiles.ts` | WP7-B | File open/save/conflict/dirty hook |
| **Create** | `web/src/features/repo-workspace/hooks/useWorkspaceEvents.ts` | WP7-B | Single SSE stream (`useEffectEvent`) + event feeds/pagination/revert hook |
| **Create** | `web/src/features/repo-workspace/hooks/useWorkspaceMeta.ts` | WP7-B | Page-level Goals, Steering, and Tools catalog hook |
| **Create** | `web/src/features/repo-workspace/hooks/useWorkspacePanel.ts` | WP7-B | Preview panel hook |
| **Modify** | `web/src/pages/RepoWorkspacePage.tsx` | WP7-B | Reduced to layout/coordinator shell |
| **Create** | `tests/wp7-workspace-guards.test.ts` | WP7-B | Deterministic `bun test` unit suite for pure-TS `createRepoRequestGuard` (zero DOM deps) |
| **Modify** | `web/package.json`, `web/bun.lock` | WP7-C | Exact pin `@pierre/diffs` → `"1.7.3"` |
| **Untouched** | `src/server.ts`, `src/http/routes-admin.ts`, `src/http/routes-git*.ts`, `src/http/routes-monitor.ts`, `src/store/*`, `package.json`, `bun.lock`, `data/`, `data-backup-pre-sqlite/`, `docs/NEXT_PHASE_UX_CONFIG_PLAN.md`, `E:\GMcp\gmcp.exe` | All | Preserved verbatim (until explicit post-sign-off deployment) |

---

## 7. Ordered Implementation Sequence & Audit Gates

Each sub-package is committed, pushed, verified green on Windows CI, and **independently audited** before starting the next package:

1. **Pre-WP7 Baseline Benchmark (Read-Only):** Repeat WP6's isolated compiled-executable benchmark against `655f745` in a temp `GMCP_DATA_DIR` to establish an exact pre-WP7 baseline on `655f745` (cold startup, idle RAM, active RAM, restart, shutdown, orphan count).
2. **WP7-A — Backend Modularization:**
   - Extract `admin-v2-shared.ts` + 8 domain modules; reduce `routes-admin-v2.ts` to composition root using `mergeRouteMaps()`.
   - Add `tests/wp7-route-parity.test.ts`.
   - Run `bun run check`, `bun run lint`, full `bun test`, push, confirm Windows CI green, stop for independent audit.
3. **WP7-B — Frontend Modularization:**
   - Add pure-TS `web/src/lib/repo-request-guard.ts` + `web/src/features/repo-workspace/` (8 components/types + 4 hooks using React 19 `useEffectEvent`); reduce `RepoWorkspacePage.tsx` to layout/coordinator shell.
   - Add `tests/wp7-workspace-guards.test.ts`.
   - Run `cd web && bun run typecheck && bun run build`, `bun run lint`, full `bun test`, and real-browser verification against an isolated temp server (verifying single SSE connection, tab switches, file edit/save/conflict, rapid repo switch stale-response guard).
   - Push, confirm Windows CI green, stop for independent audit.
4. **WP7-C — Dependency Stabilization:**
   - Pin `@pierre/diffs` to exact `"1.7.3"` in `web/package.json`, sync `web/bun.lock` (`--lockfile-only` + `--frozen-lockfile`), verify zero collateral diff, typecheck + build `web/`, and run `@pierre/diffs` editor/diff browser smoke test.
   - Push, confirm Windows CI green, stop for independent audit.
5. **WP7-D — Final Verification & Stabilization Gate:**
   - Run full regression suite (`bun test`), browser validation, isolated compiled `gmcp.exe` benchmarks (compared against the `655f745` baseline), live Gemini multi-repo acceptance test, and 4-hour Windows 11 soak test.
   - Stop for final WP7 + Foundation Stabilization sign-off before any production `gmcp.exe` replacement or merge to `master`.

---

## 8. Measurable Acceptance Gates (`G1`–`G13`)

| Gate | Requirement | Verification Method & Pass Criteria |
| :--- | :--- | :--- |
| **G1 — API parity** | Zero missing, duplicate, or altered route contracts across all 38 direct Admin V2 routes + Git + Monitor routes. | `tests/wp7-route-parity.test.ts` asserts exact route key set, HTTP methods per key, `mergeRouteMaps()` duplicate rejection, `guard` vs `guardWithRecoveryFallback` parity, and `UNGATED_ADMIN_PATHS` parity; existing suites (`tests/admin-ui.test.ts`, `tests/admin-control.test.ts`, `tests/file-manage-admin.test.ts`, `tests/git-admin-routes.test.ts`, `tests/git-routes-contract.test.ts`, `tests/monitor-telemetry.test.ts`, `tests/global-events.test.ts`, `tests/theme-api.test.ts`, `tests/binaries-doctor.test.ts`) pass unmodified. |
| **G2 — Database** | Zero SQLite schema changes; backup, restore, reset, vacuum, and post-restore live store getters remain functional. | `tests/sqlite-storage.test.ts`, `tests/sqlite-recovery.test.ts`, and `tests/wp7-route-parity.test.ts` live-getter swap test pass 100%. |
| **G3 — MCP isolation** | Concurrent independent repositories remain isolated with zero cross-repo leaks. | `tests/wp1-routing-sessions.test.ts` and `tests/lifecycle-recovery.test.ts` (`G11`) pass 100% (`0` cross-repo leaks). |
| **G4 — File ops** | Encoding round-trip, raw-byte SHA-256 `409 SHA_CONFLICT`, locks, and snapshot `ROLLBACK_CONFLICT` preserved. | `tests/wp5-file-ops.test.ts` passes 100%. |
| **G5 — Workspace UI** | All 7 inspector tabs (`File`, `Tools`, `Active`, `Outputs`, `Diffs` Git/Checkpoints, `Goals` + Mid-run Notes, `Preview`), `FileTree`, and `ConnectClientModal` work identically in a real browser. | Headless browser verification (`web_debug` against isolated temp instance) exercising every tab, zero console errors, zero uncaught exceptions. |
| **G6 — SSE lifecycle** | Strictly 1 `/api/admin/repos/:repoId/events` SSE connection per mounted workspace; zero duplicates on tab switch/re-render; clean close on unmount or repo switch. | Browser network inspection verifying single `EventSource` per `repoId` and clean close on repo switch/unmount (enforced by React 19 `useEffectEvent` + `[repoId]`-only Effect). |
| **G7 — Async state** | Delayed responses from Repo A never populate Repo B's workspace (files, git changes, tools catalog, goals, steer notes, panel file, event pagination/details). | `tests/steer.test.ts`, `tests/wp7-workspace-guards.test.ts` (pure-TS guard suite), and rapid repo-switch browser test confirm zero cross-repo state bleed. |
| **G8 — Editor** | `@pierre/diffs` editing, undo/redo, dirty indicator, discard confirmation, save, Git diff, and `409 SHA_CONFLICT` reload/force-overwrite dialogs work identically. | Real-browser smoke test against isolated repo exercising edit → undo → save → external disk edit → `409` conflict dialog → reload & force overwrite. |
| **G9 — Lifecycle** | All WP6 acceptance gates (`G1`–`G13`) preserved (Job Objects, graceful drain, port-release check, stop/restart idempotency, watchdog recovery). | `tests/lifecycle-recovery.test.ts`, `tests/server-supervisor.test.ts`, `tests/tunnel-watchdog.test.ts` pass 100%. |
| **G10 — Dependencies** | `@pierre/diffs` pinned to exact `"1.7.3"`; frozen lockfile installs succeed cleanly with zero unrelated dependency changes. | `git diff web/package.json web/bun.lock` audit + `bun install --frozen-lockfile` (root & `web/`). |
| **G11 — Windows CI** | Full `windows-latest` CI workflow green on Bun `1.5.0` (frozen installs, `bun check`, `bun lint`, `web` typecheck, `build:ui`, full `bun test`, `build:exe`, isolated `--sqlite-smoke`). | GitHub Actions CI run `conclusion: "success"` after each sub-package (WP7-A, WP7-B, WP7-C, WP7-D). |
| **G12 — Performance** | No material regression vs `655f745` baseline: idle RAM `≤ 150 MB`, active RAM `≤ 250 MB`, restart `< 10 s`, shutdown `< 5 s`, `0` orphan processes, `0` cross-repo leaks. | Isolated compiled `gmcp.exe` benchmark harness run on both `655f745` (pre-WP7) and WP7-D final commit in temp `GMCP_DATA_DIR`. |
| **G13 — Final acceptance** | Live Gemini multi-repo validation (concurrent chats targeting separate repos while switching WebUI active repo) + 4-hour Windows 11 soak test (bounded RSS, zero WAL lock errors, zero zombie processes, auto tunnel recovery). | Recorded live verification log and 4-hour soak telemetry report before merging to `master`. |

---

## 9. Rollback Strategy

- **Atomic per-package commits:** WP7-A, WP7-B, and WP7-C each land as self-contained commits on `feat/git-manager-live-monitor`. Reverting any package is a clean single `git revert <sha>` with zero database migration rollback required (schema is untouched).
- **Public export stability:** `src/http/routes-admin-v2.ts` retains its exact `createAdminV2Routes(deps: AdminV2Deps)` signature and `web/src/pages/RepoWorkspacePage.tsx` retains its exact `<RepoWorkspacePage repoId state onRefresh />` props, keeping `src/server.ts` and `web/src/App.tsx` untouched.
- **Production isolation:** Live `E:\GMcp\gmcp.exe` (port `8788`) and `data/` remain untouched throughout WP7-A–C and isolated WP7-D testing; production binary replacement occurs only after explicit user sign-off.

---

## 10. Plan Self-Audit (Revision 2)

| Risk / Audit Finding | Verified Resolution in Revision 2 |
| :--- | :--- |
| **Untestable React hook test in `bun test` (P1)** | Replaced `hooks/useRepoRequestGuard.ts` with pure-TS `web/src/lib/repo-request-guard.ts` (zero React/DOM deps), matching `web/src/lib/steer-state.ts` so `tests/wp7-workspace-guards.test.ts` runs natively under `bun test`. |
| **Inaccurate test filenames in Gate `G1` (P1)** | Verified every test filename against `tests/` (`git-admin-routes.test.ts`, `git-routes-contract.test.ts`, `monitor-telemetry.test.ts`, `admin-ui.test.ts`, `admin-control.test.ts`, `file-manage-admin.test.ts`, `global-events.test.ts`, `theme-api.test.ts`, `binaries-doctor.test.ts`). |
| **Manual callback-ref bags & render-time ref mutations (P2)** | Adopted official React 19 `useEffectEvent` inside `useWorkspaceEvents` (stable in React `19.2+`; repo uses `19.3.1`), strictly honoring official Effect Event rules. |
| **Module over-fragmentation & silent route-key collisions (P2)** | Merged 1-route snapshot revert into `routes-admin-files.ts` (9 → 8 backend domain modules), added runtime-throwing `mergeRouteMaps()` in `admin-v2-shared.ts`, and consolidated page-level metadata hooks into `useWorkspaceMeta.ts` (15 → 12 frontend files). |
| **Stale SQLite store capture after restore** | Forbids destructuring `ctx.deps` at factory creation; mandates lazy `ctx.deps.<store>` access + automated swap test in `tests/wp7-route-parity.test.ts`. |
| **Recovery-mode auth & maintenance gate parity** | Preserves exact 5 `guardWithRecoveryFallback` handlers and all 38 route keys under `server.ts`'s `UNGATED_ADMIN_PATHS` without touching `src/server.ts`. |
| **Lockfile churn during `@pierre/diffs` pin (P2)** | Uses `web/package.json` exact `"1.7.3"` + `bun install --lockfile-only` + `bun install --frozen-lockfile` + `git diff` audit against already-locked `@pierre/diffs@1.7.3`. |
