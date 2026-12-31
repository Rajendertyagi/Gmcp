# GMcp — WP7 Modularization & Dependency Pinning Plan (Revision 3)

**Status:** Revision 3 — Independent Audit Corrections Applied (Pending Approval)  
**Baseline Commit:** `655f7459fb721e3029393e3e4c5b830118df8fa7` (`655f745`, WP6 approved, Windows CI `#52894029767` green)  
**Branch:** `feat/git-manager-live-monitor`  
**Authoritative Parent Plan:** [`docs/FOUNDATION_STABILIZATION_PLAN.md`](./FOUNDATION_STABILIZATION_PLAN.md)  
**Objective:** Lean, durable, behavior-preserving architectural consolidation of GMcp's two largest monolithic modules (`src/http/routes-admin-v2.ts` and `web/src/pages/RepoWorkspacePage.tsx`), exact version pinning of `@pierre/diffs` to `1.7.3`, hardened multi-repo async/SSE isolation, and execution of the final foundation stabilization verification gate (`G1`–`G13`).

---

## 1. Scope, Technology Decisions & Official API Alignment

WP7 is strictly a **behavior-preserving architectural refactoring** and stabilization closeout. It introduces zero new features, zero visual redesign, zero database schema changes, and zero new dependencies.

### 1.1 Technology Decisions & Official API Baseline

| Area | Decision | Official API & Best-Practice Rationale |
| :--- | :--- | :--- |
| Backend routing | Keep native `Bun.serve()` `routes` object | Official Bun HTTP Server docs endorse splitting `routes` across domain files as plain objects and composing them together (optionally typing `req: BunRequest<"/path/:param">`). Zero framework overhead. |
| SSE connection timeout | Keep `server.timeout(req, 0)` in `createSseResponse` | Official Bun API disabling the default 10-second `idleTimeout` per SSE request without raising global timeout. `BunServer` stays a minimal structural subset of `Bun.Server<unknown>` (`{ timeout(req: Request, seconds: number): void }`) so unit-test mocks remain lightweight. |
| Backend structure | 8 domain route modules + `admin-v2-shared.ts` + thin `routes-admin-v2.ts` composition root | Mirrors existing `createAdminGitRoutes` (`routes-git.ts`) and `createAdminMonitorRoutes` (`routes-monitor.ts`). Co-locates all WP5 `file-ops.ts` routes in `routes-admin-files.ts`, co-locates `repoTest` with `listToolsForContext()` in `routes-admin-tools.ts`, and enforces duplicate-route rejection at startup via `mergeRouteMaps()`. |
| Frontend framework | Keep React `19.3.1` + existing shadcn/ui components | Reuse existing `FileTree`, `FileViewer`, `GitPanel`, `ConnectClientModal`, `ConfirmDialog`, `FileConflictDialog`, and `event-feeds.tsx` directly (with targeted multi-repo generation guards added to `FileTree` and `GitPanel`). |
| SSE transport & dispatch | Preserve `subscribeRepoEvents()` authenticated streaming `fetch()` + React 19 `useEffectEvent` | `web/src/lib/api/events.ts:172` uses authenticated streaming `fetch()` (with `AbortController`, retry backoff, and `LiveRepoEvent` type — **not** browser `EventSource`). Using React 19 `useEffectEvent` (stable in React `19.2+`; repo runs `19.3.1`) plus a monotonic repo-generation guard keeps the Effect strictly bound to `[repoId]` while dropping stale chunks, stale connection-status flips, and stale 350ms refresh timers. |
| Multi-repo async guard | Pure-TS `web/src/lib/repo-request-guard.ts` | Generalizes `web/src/lib/steer-state.ts` with a monotonic `repoGeneration` (safe across `A → B → A` switches) plus per-channel sequence tracking (safe for concurrent requests) — zero React/DOM imports so `bun test` verifies it deterministically with zero new dependencies. |
| Editor & diff viewer | Keep `@pierre/diffs` (`@pierre/diffs/react`, `@pierre/diffs/edit`) | Already integrated in `PierreCodeView.tsx`, `GitChangesTab.tsx`, and `GitConflictBanner.tsx`. Preserving `editStateKey` and controlled item identity keeps editing, undo history, and scroll position intact. |
| Dependency pinning | Pin `@pierre/diffs` to exact `"1.7.3"` in `web/package.json` | Already resolved to `@pierre/diffs@1.7.3` in `web/bun.lock` and `web/node_modules/@pierre/diffs/package.json`. Pinning with `bun install --lockfile-only` + `bun install --frozen-lockfile` avoids unrelated transitive churn. |
| Browser acceptance | Direct Chrome/Edge CDP against isolated temp instance | `src/util/cdp-client.ts:64` deliberately blocks `web_debug` from targeting GMcp's own port. Keep that security restriction intact; run WP7 browser verification via direct headless Chrome/Edge CDP with `Fetch.enable` deterministic response-delay tests against an isolated temp GMcp server. |
| Database & runtime | Keep native `bun:sqlite` (`data/gmcp.sqlite`) | Zero schema, migration, or runtime process changes. |

### 1.2 Hard Guardrails (Out of Scope)

- Do **not** modify any API URL, HTTP method, status code, JSON shape, or error code.
- Do **not** alter SQLite schema, migrations, backup/restore semantics, `UNGATED_ADMIN_PATHS`, or `src/util/cdp-client.ts`'s own-port block.
- Do **not** add any root or `web/` dependency (`package.json`, `bun.lock` untouched; `web/package.json` & `web/bun.lock` change only the `@pierre/diffs` specifier).
- Do **not** replace the running production executable (`E:\GMcp\gmcp.exe` on port `8788`), touch `data/`, `data-backup-pre-sqlite/`, `docs/NEXT_PHASE_UX_CONFIG_PLAN.md`, `origin/master`, or start AI memory development before explicit authorization.

---

## 2. Source-Verified Baseline (`655f745`)

Verified directly against the working tree at `655f7459fb721e3029393e3e4c5b830118df8fa7`:

| Artifact | Verified Baseline State |
| :--- | :--- |
| `src/http/routes-admin-v2.ts` | **2,428 lines**; exports `interface AdminV2Deps` and `createAdminV2Routes(deps)`; defines **38 direct route keys** plus spreads `createAdminGitRoutes` and `createAdminMonitorRoutes`. `repoTest` (L1371–1394) directly calls `listToolsForContext(ctx)` (L1383). |
| `src/http/routes-admin.ts` | **664 lines**; exports `guardAdminRequest`, `guardAdminPageRequest`, and `createAdminRoutes`. |
| `src/server.ts` | **929 lines**; wraps `createAdminV2Routes(...)` with `gateRouteMap(maintenance, ..., UNGATED_ADMIN_PATHS)` and passes **live property getters** (`get repos()`, `get tokens()`, `get oauth()`, `get audit()`, `get events()`, `get snapshots()`, `get goals()`, `get steer()`, `get theme()`) so SQLite restore swaps store instances transparently. |
| `src/util/cdp-client.ts` | Line 64: `if (ownPort && isLoopback && effectivePort === ownPort)` returns `Blocked GMcp's own port (${ownPort})`. Must remain untouched. |
| `web/src/lib/api/events.ts` | Line 172: `subscribeRepoEvents(repoId, onEvent: (evt: LiveRepoEvent) => void, onStatus?: (connected: boolean) => void)` uses authenticated streaming `fetch()` + `AbortController` + retry backoff (not `EventSource`). |
| `web/src/pages/RepoWorkspacePage.tsx` | **1,623 lines**; single caller (`web/src/App.tsx:78`); owns 7 inspector tabs (`file`, `tools`, `active`, `outputs`, `diffs`, `goals`, `preview`), 1 streaming SSE subscription, ~30 `useState` hooks, 6 `useRef` hooks, and 4 `useEffect` hooks. |
| `web/src/components/file-tree.tsx` & `web/src/components/git/GitPanel.tsx` | Existing reusable components whose async fetches (`loadState` in `GitPanel.tsx:70-96` calling `onGitStateChange`, and directory fetches / `onFileMutated` in `file-tree.tsx`) currently lack repo-generation guards on repo switches. |
| `web/package.json` / `web/bun.lock` | `"@pierre/diffs": "^1.7.3"`, `"react": "^19.3.1"`; `web/bun.lock:54` and `web/node_modules/@pierre/diffs/package.json` already resolve exact `1.7.3`. |

---

## 3. WP7-A — Backend Modularization (`src/http/routes-admin-v2.ts`)

### 3.1 Lean Domain Boundaries & Runtime Safety Invariants

`src/http/routes-admin-v2.ts` splits into **8 cohesive domain modules** + `admin-v2-shared.ts` + a thin composition root (`routes-admin-v2.ts`):
- **Snapshot revert** (`POST /api/admin/repos/:repoId/snapshots/:id/revert`) is co-located in `routes-admin-files.ts` alongside all other WP5 `file-ops.ts` / `FileOpError` / `snapshots` routes.
- **`repoTest`** (`POST /api/admin/repos/:repoId/test`) is placed in **`routes-admin-tools.ts`** because it directly calls `listToolsForContext(ctx)` (`routes-admin-v2.ts:1383`), avoiding both helper duplication and cross-module/circular imports.

**Invariant 1 — Live Store Getters (`AdminV2Context`):**  
`AdminV2Deps` exposes SQLite-backed stores via property getters (`src/server.ts:615-623`). Every domain factory receives `ctx: AdminV2Context`:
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

### 3.2 Exact Handler-to-Module Mapping (All 38 Direct Route Keys + 2 Composed Modules)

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
| **`src/http/routes-admin-v2.ts`** | ~65 | Composes all 8 domain factories + `createAdminGitRoutes` + `createAdminMonitorRoutes` via `mergeRouteMaps()` | L203–209, L2370–2427 | Builds `ctx` (`guard`, `guardWithRecoveryFallback`) once | Preserves exact route map keys for `server.ts`'s `gateRouteMap` | Re-exports `export type { AdminV2Deps } from "./admin-v2-shared.ts"` and `export function createAdminV2Routes(deps: AdminV2Deps)` | Passes `deps` by reference (zero eager getter evaluation) |

**Route Count Audit:** `6 (files & snapshots) + 6 (events) + 4 (tools & repoTest) + 7 (repo) + 3 (tunnel) + 5 (storage) + 4 (system) + 3 (config)` = **38 direct route keys** (matching `src/http/routes-admin-v2.ts:2371-2425` verbatim) plus `createAdminGitRoutes` and `createAdminMonitorRoutes`.

### 3.3 Backend Dependency Graph (Strictly Acyclic)

```
src/server.ts
  └── src/http/routes-admin-v2.ts (composition root; mergeRouteMaps; re-exports AdminV2Deps & createAdminV2Routes)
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

## 4. WP7-B — Frontend Modularization & Full Multi-Repo Isolation

### 4.1 Multi-Repo Request Guard Contract (`web/src/lib/repo-request-guard.ts`)

Simple `repoId === activeRepoId` checks fail under **`A → B → A`** switching, and single-sequence counters break **concurrent requests** (e.g., expanding two directories in `FileTree` or loading two output details simultaneously). `web/src/lib/repo-request-guard.ts` (pure TS, zero React/DOM imports) solves all cases with a two-level monotonic design:

```ts
export interface RepoGenerationToken {
  readonly repoId: string;
  readonly repoGeneration: number;
}

export interface ChannelRequestToken extends RepoGenerationToken {
  readonly channel: string;
  readonly seq: number;
}
```

- **Monotonic `repoGeneration`:** Increments on **every** `setActiveRepo(nextRepoId)` change and on `invalidate()` (unmount). Under **`A (gen 1) → B (gen 2) → A (gen 3)`**, any in-flight request, mutation callback, conflict dialog action, or SSE callback captured at `gen 1` is rejected at `gen 3` even though `repoId` is `"A"` again.
- **Channel-scoped latest-wins vs concurrent-safe requests:**
  - `beginChannel(channel)` increments only that channel's sequence (`channelSeq[channel] += 1`), so concurrent requests on independent channels (e.g., `"goals"`, `"steer"`, `"tools"`, `"gitChanges"`, `"openFile"`, `"panelFile"`, `"outputDetail:<id>"`, `"dir:<relPath>"`) never cancel each other, while latest-wins channels (`"openFile"`, `"gitChanges"`, `"panelFile"`) drop older in-flight responses on the same channel.
  - `isGenerationCurrent(token)` validates generation-scoped mutations, conflict dialogs (`saveConflict`, `revertConflict`, `discardConfirm`), and SSE callbacks.
- **Every async surface covered:**
  1. `useWorkspaceFiles`: `openFilePath`, `saveSelectedFile`, `saveConflict` reload/force-overwrite, `discardConfirm`.
  2. `useWorkspaceEvents`: `subscribeRepoEvents` callbacks, 350ms debounced refresh timer, `toggleOutputDetail`, `copyOutputDetail`, `toggleCheckpointDiffDetail`, `loadOlderRepoEvents`, `revert`, `revertConflict`.
  3. `useWorkspaceMeta`: `loadToolsCatalog`, `loadGoals`, `addGoal`, `toggleGoal`, `deleteGoal`, `loadSteerNotes` (`createSteerLoadGuard`), `addSteerNote`, `deleteSteerNote`, `clearAckedSteer`.
  4. `useWorkspacePanel`: `loadPanelFile`, `clearPanel`, `navigatePanel`, `reloadPanel`.
  5. **`FileTree` (`web/src/components/file-tree.tsx`)**: Guards directory-listing fetches and `onFileMutated` callbacks by `repoGeneration` (and clears cache/loading/prompt state on repo switch via `key={repoId}` + internal generation guard).
  6. **`GitPanel` (`web/src/components/git/GitPanel.tsx`)**: Guards `loadState()` (`fetchRepoGitStatus` + `fetchRepoGitChanges`) and `onGitStateChange` callback by `repoGeneration` (and resets state on repo switch via `key={repoId}` + internal generation guard).

### 4.2 SSE Lifecycle Contract (`useWorkspaceEvents.ts`)

`web/src/lib/api/events.ts:172` implements `subscribeRepoEvents(repoId, onEvent: (evt: LiveRepoEvent) => void, onStatus?: (connected: boolean) => void)` using **authenticated streaming `fetch()`** with an `AbortController` and reconnect backoff loop — **not** browser `EventSource`.

Inside `useWorkspaceEvents`:
1. Capture a monotonic `effectGen` when the `[repoId]` Effect starts; increment `generationRef.current` in the Effect cleanup before calling `unsub()`.
2. Wrap event handling in React 19 **`useEffectEvent`**:
   ```ts
   const onSseEvent = useEffectEvent((evt: LiveRepoEvent, effectGen: number) => {
     if (effectGen !== generationRef.current) return;
     // dispatch snapshot / active / tool / output / diff / goals / steer / panel
   });
   const onSseStatus = useEffectEvent((isConnected: boolean, effectGen: number) => {
     if (effectGen !== generationRef.current) return;
     setConnected(isConnected);
   });
   const onDebouncedRefresh = useEffectEvent((effectGen: number) => {
     if (effectGen !== generationRef.current) return;
     onMutatingActivity();
   });
   ```
3. Inside `useEffect(..., [repoId])`:
   - Pass `(evt) => onSseEvent(evt, effectGen)` and `(ok) => onSseStatus(ok, effectGen)` to `subscribeRepoEvents(repoId, ...)`.
   - Schedule the 350ms mutating-tool/diff refresh timer with `effectGen` checked before firing and `clearTimeout(refreshTimer)` in cleanup.
   - Because `onSseEvent`, `onSseStatus`, and `onDebouncedRefresh` are React 19 Effect Events, they are **omitted from the Effect dependency array**, **called only inside Effects**, and **never passed down** — guaranteeing `subscribeRepoEvents` tears down and reconnects **strictly on `repoId` change** (Gate `G6`) with zero stale event, status, or timer leakage across `A → B → A` switches.

### 4.3 Lean Cohesive Module Structure

```
web/src/
├── lib/
│   └── repo-request-guard.ts                # Pure-TS monotonic repoGeneration + per-channel seq guard (tested directly by bun test)
├── components/
│   ├── file-tree.tsx                        # Targeted modification: add repoGeneration guard on directory fetches & onFileMutated
│   └── git/GitPanel.tsx                     # Targeted modification: add repoGeneration guard on loadState & onGitStateChange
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
        ├── useWorkspaceFiles.ts             # File open/save/dirty/rename/delete/conflict/discard + generation guards
        ├── useWorkspaceEvents.ts            # Single streaming fetch SSE (React 19 useEffectEvent + generation guards), feeds/pagination/revert
        ├── useWorkspaceMeta.ts              # Page-level repo-guarded Goals CRUD, Steer CRUD (createSteerLoadGuard), and Tools catalog
        └── useWorkspacePanel.ts             # Panel state, address bar, view mode, reload key, repo-guarded loadPanelFile & mutations
```

### 4.4 Complete State, Ref & Effect Ownership Map

| Current State / Ref / Effect (`RepoWorkspacePage.tsx`) | New Owner | Shared / Lifted Props & Lifecycle Notes |
| :--- | :--- | :--- |
| `tab`, `diffsMode`, `initialDiffs`, URL `?tab=&diffs=` sync effect (L147, L178–179, L236–250) | `RepoWorkspacePage.tsx` | Passes `setTab` to `WorkspaceHeader`, `WorkspaceFiles` (`openGitDiffFor`), and `useWorkspaceEvents` (`onPanelEvent` switches to `"preview"`). |
| `connectOpen` (L152), `togglePause` (L587), `testRepo` (L601) | `RepoWorkspacePage.tsx` / `WorkspaceHeader.tsx` | `togglePause` and `testRepo` guard post-await state/toasts by `repoGeneration`. |
| `gitChanges`, `gitBranch`, `gitFocusPath`, `gitRefreshSignal`, `treeRefreshKey`, `loadGitChanges`, `handleGitStateChange`, `openGitDiffFor` (L155, L176–181, L217–234, L581–585) | `RepoWorkspacePage.tsx` (common parent for `FileTree`, `WorkspaceHeader`, `WorkspaceFiles`, `GitPanel`) | `loadGitChanges` uses `createRepoRequestGuard` (`"gitChanges"` channel); `handleGitStateChange` validates `repoId` / `repoGeneration` before updating parent state. |
| `selectedFile`, `fileLoadVersionRef`, `fileResetGenRef`, `openFileSeqRef`, `fileLoading`, `fileDirty`, `discardConfirm`, `saveConflict`, `openFilePath`, `saveSelectedFile`, `selectedGitChange` (L156–175, L482–580) | `hooks/useWorkspaceFiles.ts` | Preserves exact `editStateKey` (`${repoId}:${path}:${sha256}:${resetGen}`); carries `repoGeneration` on `saveConflict` & `discardConfirm` so stale conflict dialogs cannot overwrite a switched repo. |
| `connected`, `active`, `tools`, `outputs`, `diffs`, `eventsMeta`, `eventsHasMore`, `loadingMoreEvents`, `expandedOutputIds`, `outputDetails`, `expandedCheckpointDiffIds`, `checkpointDiffDetails`, `expandedTool`, `revertConflict`, SSE `useEffect` (L349–453), pruning `useEffect`s (L456–480), `killPid`, `toggleOutputDetail`, `copyOutputDetail`, `toggleCheckpointDiffDetail`, `loadOlderRepoEvents`, `revert` | `hooks/useWorkspaceEvents.ts` | Owns single `subscribeRepoEvents(repoId, ...)` streaming `fetch` subscription via React 19 `useEffectEvent` + `effectGen` guard on `LiveRepoEvent` callbacks, `onStatus`, and the 350ms refresh timer. Carries `repoGeneration` on `revertConflict` and all per-item detail/page fetches. |
| `toolsView`, `catalog`, `expandedCatalog`, `loadToolsCatalog` + `goals`, `goalTitle`, `goalNote`, `loadGoals`, `addGoal`, `toggleGoal`, `deleteGoal` + `steerNotes`, `steerText`, `steerLoadGuardRef`, `steerSummary`, `loadSteerNotes`, `addSteerNote`, `deleteSteerNote`, `clearAckedSteer` | `hooks/useWorkspaceMeta.ts` | Mounted at page level so header tool counts, Goals tab badge counts, and SSE `"goals"` / `"steer"` refreshes stay live when tabs are unmounted. Guards all loads and mutations by `repoGeneration`. |
| `panelState`, `panelFileContent`, `panelViewMode`, `panelAddress`, `panelReloadKey`, `loadPanelFile`, `clearPanel`, `navigatePanel`, `reloadPanel` (L210–214, L286–347) | `hooks/useWorkspacePanel.ts` | Guards `loadPanelFile`, `clearPanel`, and `navigatePanel` by `repoGeneration`; receives snapshot/live `LiveRepoEvent` panel updates from `useWorkspaceEvents`. |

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
        ├── features/repo-workspace/WorkspaceFiles.tsx             ──▶ components/file-tree (guarded), file-viewer, ui/dialog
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
| **Create** | `tests/wp7-route-parity.test.ts` | WP7-A | Route key/method parity, `mergeRouteMaps()` duplicate throw, recovery-fallback auth parity, live-getter swap, `lifecycleActionInProgress` latch |
| **Create** | `web/src/lib/repo-request-guard.ts` | WP7-B | Pure-TS `repoGeneration` + per-channel sequence guard (zero React/DOM deps) |
| **Modify** | `web/src/components/file-tree.tsx` | WP7-B | Targeted multi-repo generation guard on directory fetches & `onFileMutated` |
| **Modify** | `web/src/components/git/GitPanel.tsx` | WP7-B | Targeted multi-repo generation guard on `loadState` & `onGitStateChange` |
| **Create** | `web/src/features/repo-workspace/types.ts` | WP7-B | Shared workspace types and constants |
| **Create** | `web/src/features/repo-workspace/WorkspaceHeader.tsx` | WP7-B | Header bar |
| **Create** | `web/src/features/repo-workspace/WorkspaceFiles.tsx` | WP7-B | `FileTree` + `FileViewer` + discard/save-conflict dialogs |
| **Create** | `web/src/features/repo-workspace/WorkspaceTools.tsx` | WP7-B | Calls timeline + Live catalog |
| **Create** | `web/src/features/repo-workspace/WorkspaceEvents.tsx` | WP7-B | Active, Outputs, and Git/Checkpoints tabs |
| **Create** | `web/src/features/repo-workspace/WorkspaceSteering.tsx` | WP7-B | Mid-run Notes UI |
| **Create** | `web/src/features/repo-workspace/WorkspaceGoals.tsx` | WP7-B | Goals form and list |
| **Create** | `web/src/features/repo-workspace/WorkspacePanel.tsx` | WP7-B | Preview tab UI |
| **Create** | `web/src/features/repo-workspace/hooks/useWorkspaceFiles.ts` | WP7-B | File open/save/conflict/dirty hook |
| **Create** | `web/src/features/repo-workspace/hooks/useWorkspaceEvents.ts` | WP7-B | Single streaming `fetch` SSE (`useEffectEvent` + `effectGen`) + feeds/pagination/revert |
| **Create** | `web/src/features/repo-workspace/hooks/useWorkspaceMeta.ts` | WP7-B | Page-level Goals, Steering, and Tools catalog hook |
| **Create** | `web/src/features/repo-workspace/hooks/useWorkspacePanel.ts` | WP7-B | Preview panel hook |
| **Modify** | `web/src/pages/RepoWorkspacePage.tsx` | WP7-B | Reduced to layout/coordinator shell |
| **Create** | `tests/wp7-workspace-guards.test.ts` | WP7-B | Deterministic `bun test` unit suite covering `A → B → A`, concurrent channels, mutation/conflict generation checks, and SSE generation gating |
| **Modify** | `web/package.json`, `web/bun.lock` | WP7-C | Exact pin `@pierre/diffs` → `"1.7.3"` |
| **Untouched** | `src/server.ts`, `src/util/cdp-client.ts`, `src/http/routes-admin.ts`, `src/http/routes-git*.ts`, `src/http/routes-monitor.ts`, `src/store/*`, `package.json`, `bun.lock`, `data/`, `data-backup-pre-sqlite/`, `docs/NEXT_PHASE_UX_CONFIG_PLAN.md`, `E:\GMcp\gmcp.exe` | All | Preserved verbatim (live `gmcp.exe` replaced only after explicit Phase 2 deployment authorization) |

---

## 7. Ordered Implementation Sequence & Audit Gates

Each sub-package is committed, pushed, verified green on Windows CI, and **independently audited** before starting the next package:

1. **Pre-WP7 Baseline Benchmark (Read-Only):** Run WP6's isolated compiled-executable benchmark harness against `655f745` in a temp `GMCP_DATA_DIR` to record the exact pre-WP7 baseline (`coldStartupMs`, `idleRamMb`, `activeRamMb`, `restartMs`, `shutdownMs`, `orphans`).
2. **WP7-A — Backend Modularization:**
   - Extract `admin-v2-shared.ts` + 8 domain modules (`repoTest` in `routes-admin-tools.ts`, snapshot revert in `routes-admin-files.ts`); compose via `mergeRouteMaps()`.
   - Add `tests/wp7-route-parity.test.ts`.
   - Run `bun run check`, `bun run lint`, full `bun test`, push, confirm Windows CI green, stop for independent audit.
3. **WP7-B — Frontend Modularization & Multi-Repo Guards:**
   - Add `web/src/lib/repo-request-guard.ts`, apply targeted generation guards to `FileTree` and `GitPanel`, extract `web/src/features/repo-workspace/` (8 components/types + 4 hooks using React 19 `useEffectEvent` + `LiveRepoEvent` + `effectGen`), and reduce `RepoWorkspacePage.tsx`.
   - Add `tests/wp7-workspace-guards.test.ts`.
   - Run `cd web && bun run typecheck && bun run build`, `bun run lint`, full `bun test`, and **direct Chrome/Edge CDP** browser verification against an isolated temp GMcp instance (including `Fetch.enable` delayed-response tests for `A → B → A` switching).
   - Push, confirm Windows CI green, stop for independent audit.
4. **WP7-C — Dependency Stabilization:**
   - Pin `@pierre/diffs` to exact `"1.7.3"` in `web/package.json`, sync `web/bun.lock` (`--lockfile-only` + `--frozen-lockfile`), verify zero collateral diff, typecheck + build `web/`, and run direct CDP `@pierre/diffs` editor/diff smoke test.
   - Push, confirm Windows CI green, stop for independent audit.
5. **WP7-D — Final Verification (Strictly Split Into Isolated Verification vs Authorized Live Deployment):**
   - **Phase 1 — Isolated Verification (No Production Binary/Data Touch):** Full `bun test`, direct CDP browser acceptance (`G5`–`G8`), isolated compiled `gmcp.exe` benchmarks (`G12` compared against `655f745` baseline), and 4-hour isolated Windows 11 soak test (`G13a`). **Stop for independent audit & explicit deployment authorization.**
   - **Phase 2 — Authorized Live Deployment & Live Gemini Acceptance (`G13b`):** Only after explicit owner sign-off on Phase 1, rebuild/replace `E:\GMcp\gmcp.exe` on port `8788`, restart the live server, and execute live Gemini multi-repo acceptance before merging `feat/git-manager-live-monitor` into `master`.

---

## 8. Measurable Acceptance Gates (`G1`–`G13`)

| Gate | Requirement | Verification Method & Pass Criteria |
| :--- | :--- | :--- |
| **G1 — API parity** | Zero missing, duplicate, or altered route contracts across all 38 direct Admin V2 routes + Git + Monitor routes. | `tests/wp7-route-parity.test.ts` asserts exact 38-key set, HTTP methods per key, `mergeRouteMaps()` duplicate throw, `guard` vs `guardWithRecoveryFallback` parity, and `UNGATED_ADMIN_PATHS` parity; existing suites (`tests/admin-ui.test.ts`, `tests/admin-control.test.ts`, `tests/file-manage-admin.test.ts`, `tests/git-admin-routes.test.ts`, `tests/git-routes-contract.test.ts`, `tests/monitor-telemetry.test.ts`, `tests/global-events.test.ts`, `tests/theme-api.test.ts`, `tests/binaries-doctor.test.ts`) pass unmodified. |
| **G2 — Database** | Zero SQLite schema changes; backup, restore, reset, vacuum, and post-restore live store getters remain functional. | `tests/sqlite-storage.test.ts`, `tests/sqlite-recovery.test.ts`, and `tests/wp7-route-parity.test.ts` live-getter swap test pass 100%. |
| **G3 — MCP isolation** | Concurrent independent repositories remain isolated with zero cross-repo leaks. | `tests/wp1-routing-sessions.test.ts` and `tests/lifecycle-recovery.test.ts` (`G11`) pass 100% (`0` cross-repo leaks). |
| **G4 — File ops** | Encoding round-trip, raw-byte SHA-256 `409 SHA_CONFLICT`, locks, and snapshot `ROLLBACK_CONFLICT` preserved. | `tests/wp5-file-ops.test.ts` passes 100%. |
| **G5 — Workspace UI** | All 7 inspector tabs (`File`, `Tools`, `Active`, `Outputs`, `Diffs` Git/Checkpoints, `Goals` + Mid-run Notes, `Preview`), `FileTree`, and `ConnectClientModal` work identically in a real browser. | **Direct headless Chrome/Edge CDP** script against an isolated temp GMcp instance (`cdp-client.ts:64` untouched); zero console errors, zero uncaught page exceptions. |
| **G6 — SSE lifecycle** | Strictly 1 active `/api/admin/repos/:repoId/events` streaming `fetch` connection per mounted workspace; zero duplicates on tab switch/re-render; clean `AbortController` teardown and zero stale `LiveRepoEvent` / `onStatus` / 350ms timer leakage on `A → B → A` switch or unmount. | Direct CDP `Network` domain inspection counting active streaming `fetch` requests to `/api/admin/repos/:repoId/events` + `tests/wp7-workspace-guards.test.ts` SSE generation-gating unit tests. |
| **G7 — Async state** | Delayed responses from Repo A never populate Repo B (or a newer Repo A after `A → B → A`) across files, `FileTree`, `GitPanel`, git changes, tools catalog, goals, steer notes, panel file, event pagination/details, mutations, and conflict dialogs. | `tests/steer.test.ts`, `tests/wp7-workspace-guards.test.ts`, and direct CDP `Fetch.enable` delayed-response test switching `A → B → A` while Repo A responses are held and then released. |
| **G8 — Editor** | `@pierre/diffs` editing, undo/redo, dirty indicator, discard confirmation, save, Git diff, and `409 SHA_CONFLICT` reload/force-overwrite dialogs work identically. | Direct CDP smoke test against isolated repo exercising edit → undo → save → external disk edit → `409` conflict dialog → reload & force overwrite. |
| **G9 — Lifecycle** | All WP6 acceptance gates (`G1`–`G13`) preserved (Job Objects, graceful drain, port-release check, stop/restart idempotency, watchdog recovery). | `tests/lifecycle-recovery.test.ts`, `tests/server-supervisor.test.ts`, `tests/tunnel-watchdog.test.ts` pass 100%. |
| **G10 — Dependencies** | `@pierre/diffs` pinned to exact `"1.7.3"`; frozen lockfile installs succeed cleanly with zero unrelated dependency changes. | `git diff web/package.json web/bun.lock` audit + `bun install --frozen-lockfile` (root & `web/`). |
| **G11 — Windows CI** | Full `windows-latest` CI workflow green on Bun `1.5.0` (frozen installs, `bun check`, `bun lint`, `web` typecheck, `build:ui`, full `bun test`, `build:exe`, isolated `--sqlite-smoke`). | GitHub Actions CI run `conclusion: "success"` after each sub-package (WP7-A, WP7-B, WP7-C, WP7-D). |
| **G12 — Performance** | Measurable tolerances against the `655f745` isolated compiled-executable baseline:<br>• Cold startup: `≤ max(baseline + 100 ms, baseline × 1.15)` and `< 1,500 ms`<br>• Combined idle RAM: `≤ 150 MB` and `≤ baseline + 15 MB`<br>• Combined active RAM: `≤ 250 MB` and `≤ baseline + 25 MB`<br>• Restart: `< 10,000 ms` and `≤ baseline + 500 ms`<br>• Shutdown: `< 5,000 ms` and `≤ baseline + 250 ms`<br>• Orphan processes: `0`; Cross-repo leaks: `0` | Isolated compiled `gmcp.exe` benchmark harness run identically on both `655f745` (pre-WP7) and WP7-D final commit in temp `GMCP_DATA_DIR`. |
| **G13 — Final acceptance** | **G13a (Isolated Soak — Pre-Deployment):** 4-hour Windows 11 soak test on isolated compiled `gmcp.exe` (mixed MCP traffic, streaming SSE, WebUI edits, simulated tunnel drops) — bounded RSS (`≤ 250 MB`, no monotonic leak), `0` WAL lock errors, `0` zombie processes, automatic tunnel recovery.<br>**G13b (Authorized Live Deployment):** Only after explicit deployment sign-off, deploy `gmcp.exe` to port `8788` and pass live Gemini multi-repo acceptance (concurrent chats on separate repos while switching WebUI active repo). | Recorded 4-hour isolated soak telemetry report (`G13a`), explicit owner deployment approval, then recorded live Gemini multi-repo verification log (`G13b`) before merging to `master`. |

---

## 9. Rollback Strategy

- **Atomic per-package commits:** WP7-A, WP7-B, and WP7-C each land as self-contained commits on `feat/git-manager-live-monitor`. Reverting any package is a clean `git revert <sha>` with zero database migration rollback required.
- **Public export stability:** `src/http/routes-admin-v2.ts` retains its exact `createAdminV2Routes(deps: AdminV2Deps)` signature and `web/src/pages/RepoWorkspacePage.tsx` retains its exact `<RepoWorkspacePage repoId state onRefresh />` props, keeping `src/server.ts` and `web/src/App.tsx` untouched.
- **Production isolation:** Live `E:\GMcp\gmcp.exe` (port `8788`) and `data/` remain untouched through WP7-A–C and WP7-D Phase 1 (`G1`–`G12`, `G13a`); production binary replacement occurs only under explicit Phase 2 authorization (`G13b`).

---

## 10. Plan Self-Audit (Revision 3)

| Audit Finding (Rev 2 → Rev 3) | Verified Resolution in Revision 3 |
| :--- | :--- |
| **P1 — `repoTest` depends on `listToolsForContext()` (`routes-admin-v2.ts:1383`)** | Moved `repoTest` into `src/http/routes-admin-tools.ts` (4 routes in tools, 7 in repo; 38 total preserved). Zero helper duplication, zero circular imports. |
| **P1 — Multi-repo isolation (`A → B → A`, concurrent requests, mutations, conflict dialogs, `FileTree`/`GitPanel`)** | Upgraded `web/src/lib/repo-request-guard.ts` to monotonic `repoGeneration` + per-channel sequence tokens; explicitly scoped targeted guards into `web/src/components/file-tree.tsx` and `web/src/components/git/GitPanel.tsx` plus conflict dialogs and mutation callbacks. |
| **P1 — SSE uses authenticated streaming `fetch()` + `LiveRepoEvent`, not `EventSource`** | Corrected transport description and type (`LiveRepoEvent` from `web/src/lib/api/events.ts:172`); gated event callbacks, connection-status callbacks, and the 350ms refresh timer by `effectGen` alongside React 19 `useEffectEvent`. |
| **P1 — `web_debug` blocks GMcp's own port (`cdp-client.ts:64`)** | Preserved `src/util/cdp-client.ts` untouched; replaced `web_debug` browser checks with direct headless Chrome/Edge CDP testing against an isolated temp GMcp instance, including `Fetch.enable` deterministic delayed-response tests. |
| **P2 — Performance tolerances, isolated vs live deployment split, Foundation Plan pointer** | Added explicit numeric regression tolerances in `G12`, separated WP7-D Phase 1 (isolated verification + soak `G13a`) from Phase 2 (authorized live deployment + Gemini acceptance `G13b`), and updated `docs/FOUNDATION_STABILIZATION_PLAN.md` to point authoritatively to `docs/GMcp_WP7_Modularization_Plan.md`. |
