# GMcp — WP7 Modularization & Dependency Pinning Plan

**Status:** Planning Specification (Pending Independent Review)  
**Baseline Commit:** `655f7459fb721e3029393e3e4c5b830118df8fa7` (`655f745`, WP6 approved, Windows CI `#52894029767` green)  
**Branch:** `feat/git-manager-live-monitor`  
**Authoritative Parent Plan:** [`docs/FOUNDATION_STABILIZATION_PLAN.md`](./FOUNDATION_STABILIZATION_PLAN.md)  
**Objective:** Behavior-preserving architectural consolidation of GMcp's two largest monolithic modules (`src/http/routes-admin-v2.ts` and `web/src/pages/RepoWorkspacePage.tsx`), exact version pinning of `@pierre/diffs` to `1.7.3`, and execution of the final foundation stabilization verification gate (`G1`–`G13`).

---

## 1. Scope, Technology Decisions & Hard Guardrails

WP7 is strictly a **behavior-preserving architectural refactoring** and stabilization closeout. It introduces zero new features, zero visual redesign, zero schema changes, and zero new dependencies.

### 1.1 Technology Decisions

| Area | Decision | Rationale |
| :--- | :--- | :--- |
| Backend routing | Keep native `Bun.serve()` route map | Native method handlers and typed route params already power all HTTP routes; adding Hono/Express adds unnecessary runtime overhead and contract risk. |
| Backend structure | Domain-specific route factory modules under `src/http/` | Mirrors existing `createAdminGitRoutes` (`routes-git.ts`) and `createAdminMonitorRoutes` (`routes-monitor.ts`) composition pattern. |
| Frontend framework | Keep React + existing shadcn/ui components | Reuse existing `FileTree`, `FileViewer`, `GitPanel`, `ConnectClientModal`, `ConfirmDialog`, `FileConflictDialog`, and `event-feeds.tsx` components. |
| Frontend structure | Focused feature components and hooks under `web/src/features/repo-workspace/` | Separates presentation from async/SSE/file-draft state without introducing Redux, Zustand, or any external state library. |
| Editor & diff viewer | Keep `@pierre/diffs` | Already provides editing, syntax highlighting, undo history, and virtualization. |
| Dependency pinning | Pin `@pierre/diffs` to exact `"1.7.3"` in `web/package.json` | Currently `"^1.7.3"` in `web/package.json`, already resolved to `@pierre/diffs@1.7.3` in `web/bun.lock` and `web/node_modules/@pierre/diffs/package.json`. |
| Database | Keep native `bun:sqlite` (`data/gmcp.sqlite`) | Zero schema, migration, or storage behavior changes. |
| New dependencies / processes | Zero | Root `package.json`, root `bun.lock`, and runtime process topology remain untouched. |

### 1.2 Hard Guardrails (Out of Scope)

- Do **not** modify any API URL, HTTP method, status code, JSON shape, or error code.
- Do **not** alter SQLite schema, migrations, backup/restore semantics, or `UNGATED_ADMIN_PATHS`.
- Do **not** replace the running production executable (`E:\GMcp\gmcp.exe` on port `8788`), touch `data/`, `data-backup-pre-sqlite/`, `docs/NEXT_PHASE_UX_CONFIG_PLAN.md`, `origin/master`, or start AI memory development during planning or before explicit deployment approval.

---

## 2. Source-Verified Baseline (`655f745`)

Verified directly against the working tree at `655f7459fb721e3029393e3e4c5b830118df8fa7`:

| Artifact | Verified Baseline State |
| :--- | :--- |
| `src/http/routes-admin-v2.ts` | **2,428 lines**; exports `interface AdminV2Deps` and `createAdminV2Routes(deps)`; defines **38 direct route paths** plus spreads `createAdminGitRoutes` and `createAdminMonitorRoutes`. |
| `src/http/routes-admin.ts` | **664 lines**; exports `guardAdminRequest` (used by `routes-admin-v2.ts`), `guardAdminPageRequest`, and `createAdminRoutes`. |
| `src/server.ts` | **929 lines**; wraps `createAdminV2Routes(...)` with `gateRouteMap(maintenance, ..., UNGATED_ADMIN_PATHS)` and passes **live property getters** (`get repos()`, `get tokens()`, `get oauth()`, `get audit()`, `get events()`, `get snapshots()`, `get goals()`, `get steer()`, `get theme()`) so SQLite restore swaps store instances transparently. |
| `web/src/pages/RepoWorkspacePage.tsx` | **1,623 lines**; single caller (`web/src/App.tsx:78`); owns 7 inspector tabs (`file`, `tools`, `active`, `outputs`, `diffs`, `goals`, `preview`), 1 SSE subscription (`subscribeRepoEvents`), ~30 `useState` hooks, 6 `useRef` hooks, and 4 `useEffect` hooks. |
| `web/package.json` | `"@pierre/diffs": "^1.7.3"` |
| `web/node_modules/@pierre/diffs/package.json` | Installed version verified: `1.7.3` |
| `web/bun.lock` | Line 8: `"@pierre/diffs": "^1.7.3"`; Line 54: already locked to `"@pierre/diffs@1.7.3"` (`sha512-hWrOIKrfivPdzGsimfV5aCNXvaIH6OkI9LKUbSKEf9jNCb89zL5OI2NOOEEaHnZH2CzwtlEXgjPs1QGn4Oy3fQ==`). |

---

## 3. WP7-A — Backend Modularization (`src/http/routes-admin-v2.ts`)

### 3.1 Module Boundaries & Shared Context Design

Rather than imposing arbitrary line limits, `routes-admin-v2.ts` splits along the 9 functional domains already present in its handlers, plus a small shared context helper (`admin-v2-shared.ts`) and a pure composition root (`routes-admin-v2.ts`).

**Critical Preservation Contract — Live Store Getters (`AdminV2Context`):**  
In `src/server.ts:612-645`, `AdminV2Deps` is constructed with JavaScript property getters (`get repos() { return runtime.stores.repos; }`, etc.) so that after `POST /api/admin/storage/restore` swaps the underlying SQLite connection, every subsequent request transparently reads the newly opened store.

- **Rule:** Every extracted route factory receives `ctx: AdminV2Context`:
  ```ts
  export interface AdminV2Context {
    readonly deps: AdminV2Deps;
    readonly guard: (req: Request) => Promise<Response | null>;
    readonly guardWithRecoveryFallback: (req: Request) => Promise<Response | null>;
  }
  ```
- **Forbidden pattern:** `const { repos, tokens, audit, ... } = ctx.deps;` at factory initialization time. That would eagerly evaluate getters once and pin stale pre-restore store references.
- **Required pattern:** Always access `ctx.deps.<store>` inside request handlers (or forward property getters when composing `createAdminGitRoutes` / `createAdminMonitorRoutes`, exactly as `routes-admin-v2.ts:2389-2405` already does).

### 3.2 Exact Handler-to-Module Mapping (All 38 Direct Routes + 2 Composed Modules)

Every handler, schema, helper, and route key in `src/http/routes-admin-v2.ts` (L1–L2428) maps 1-to-1 as follows:

| Target Module | Approx. LOC | Route Path(s) & Method(s) | Source Lines (`routes-admin-v2.ts`) | Auth Guard | Maintenance Gate (`server.ts`) | Internal Helpers / Local State Moved | `ctx.deps` Accessed Lazily |
| :--- | :---: | :--- | :--- | :--- | :--- | :--- | :--- |
| **`src/http/admin-v2-shared.ts`** | ~70 | *(no routes)* | L66–109, L204–209 | Exports `AdminV2Context` | N/A | `BunServer`, `AdminV2Deps`, `AdminV2Context`, `json()`, `param()` | `tokens`, `getFallbackAdminToken` (inside guard closures) |
| **`src/http/routes-admin-files.ts`** | ~595 | `GET /api/admin/fs/browse`<br>`POST /api/admin/fs/pick-native`<br>`GET /api/admin/repos/:repoId/files`<br>`POST /api/admin/repos/:repoId/files/manage`<br>`GET /api/admin/repos/:repoId/file`<br>`POST /api/admin/repos/:repoId/file` | L111–151, L253–844 | `guard` (all 6) | Gated (all 6); `repoFilesManage` & `repoFileSave` also use WP5 `withPathLocks` + `runUnderMaintenanceLease` | `listWindowsDrives`, `slugify`, `detectRepoHints`, `repoFilesManageSchema`, `repoFileSaveSchema` | `repos`, `config`, `audit`, `events`, `snapshots`, `maintenance` |
| **`src/http/routes-admin-snapshots.ts`** | ~95 | `POST /api/admin/repos/:repoId/snapshots/:id/revert` | L1066–1154 | `guard` | Gated + WP5 `revertRepoSnapshot` + `runUnderMaintenanceLease` | `repoSnapshotRevertSchema` | `repos`, `snapshots`, `maintenance`, `config` |
| **`src/http/routes-admin-events.ts`** | ~245 | `GET /api/admin/activity`<br>`GET /api/admin/events`<br>`GET /api/admin/events/snapshot`<br>`GET /api/admin/events/page`<br>`GET /api/admin/events/detail`<br>`GET /api/admin/repos/:repoId/events` | L210–252, L845–1030 | `guard` (all 6) | **UNGATED:** `/api/admin/events`, `/api/admin/repos/:repoId/events` (register via `maintenance.registerSseStream()`)<br>**Gated:** `activity`, `snapshot`, `page`, `detail` | `createSseResponse` (shared by `globalEvents` & `repoEvents`) | `audit`, `config`, `events`, `shutdownSignal`, `maintenance`, `gitApprovals` |
| **`src/http/routes-admin-tools.ts`** | ~325 | `GET /api/admin/tools`<br>`POST /api/admin/tools/toggle`<br>`GET /api/admin/repos/:repoId/tools` | L153–198, L1155–1370, L2021–2088 | `guard` (all 3) | Gated (all 3) | `classifyToolGroup`, `gateReason`, `McpToolDef`, `listToolsForContext`, `getCatalogPair`, `toggleToolSchema`, `toggleQueue` (single serialized promise chain per server) | `config`, `configStore`, `serverName`, `version`, `dataDir`, `repos` |
| **`src/http/routes-admin-repo.ts`** | ~295 | `GET, POST /api/admin/repos/:repoId/goals`<br>`GET, POST /api/admin/repos/:repoId/steer`<br>`POST /api/admin/repos/:repoId/panel/clear`<br>`POST /api/admin/repos/:repoId/panel/set`<br>`GET /api/admin/repos/:repoId/panel/raw`<br>`POST /api/admin/repos/:repoId/cmd/kill`<br>`POST /api/admin/repos/:repoId/pause-writes`<br>`POST /api/admin/repos/:repoId/test` | L200–201, L1031–1065, L1371–1395, L1775–1996 | `guard` (all 8) | Gated (all 8) | `pauseSchema`, `killSchema` | `repos`, `goals`, `steer`, `events` |
| **`src/http/routes-admin-tunnel.ts`** | ~185 | `GET /api/admin/tunnel/tailscale/status`<br>`POST /api/admin/tunnel/tailscale/start`<br>`POST /api/admin/tunnel/tailscale/stop` | L1396–1578 | `guard` (all 3) | Gated (all 3; `tsStart` also checks `maintenance.getState()` / coordinator) | `tsController = deps.tailscale ?? new TailscaleFunnelController(...)` (single instance per server) | `tailscale`, `config`, `configStore`, `watchdog`, `tunnelCoordinator`, `getListeningPort`, `maintenance` |
| **`src/http/routes-admin-storage.ts`** | ~220 | `GET /api/admin/storage/status`<br>`POST /api/admin/storage/backups/create`<br>`POST /api/admin/storage/restore`<br>`POST /api/admin/storage/reset`<br>`POST /api/admin/storage/vacuum` | L2164–2369 | **`guardWithRecoveryFallback`:** `status`, `restore`, `reset`<br>**`guard`:** `backups/create`, `vacuum` | **UNGATED** (all 5 in `UNGATED_ADMIN_PATHS` — acquire `maintenance` mutex directly) | `mapStorageError`, `storageRestoreSchema`, `storageResetSchema` | `maintenance`, `dataDir`, `onConfigReloaded` |
| **`src/http/routes-admin-system.ts`** | ~200 | `GET /api/admin/doctor`<br>`GET, POST /api/admin/autostart`<br>`POST /api/admin/server/restart`<br>`POST /api/admin/server/stop` | L1579–1686, L1719–1774, L1997–2020 | **`guardWithRecoveryFallback`:** `restart`, `stop`<br>**`guard`:** `doctor`, `autostart` | **UNGATED:** `restart`, `stop`<br>**Gated:** `doctor`, `autostart` | `lifecycleActionInProgress` (**must remain shared between `restartServer` and `stopServer` in this single module**) | `config`, `jobObjectAttached`, `dataDir`, `repos`, `tailscale`, `getPublicBaseUrl`, `instanceId`, `watchdog`, `tokens`, `requestShutdown` |
| **`src/http/routes-admin-config.ts`** | ~120 | `GET, POST, DELETE /api/admin/theme`<br>`GET /api/admin/export`<br>`POST /api/admin/pin/pairing-code` | L1687–1718, L2089–2163 | `guard` (all 3) | Gated (all 3) | `ALLOWED_THEME_VAR_SET`, `UNSAFE_THEME_VALUE_RE`, `filterThemeMap` | `theme`, `repos`, `version`, `config`, `oauth` |
| **`src/http/routes-admin-v2.ts`** | ~65 | Composes all 9 domain factories + `createAdminGitRoutes` + `createAdminMonitorRoutes` | L203–209, L2370–2427 | Builds `ctx` (`guard`, `guardWithRecoveryFallback`) once | Preserves exact route map keys for `server.ts`'s `gateRouteMap` | Re-exports `export type { AdminV2Deps } from "./admin-v2-shared.ts"` and `export function createAdminV2Routes(deps: AdminV2Deps)` | Passes `deps` by reference (zero getter evaluation) |

**Route Count Audit:** `5 (files — /file serves GET+POST) + 1 (snapshots) + 6 (events) + 3 (tools) + 8 (repo) + 3 (tunnel) + 5 (storage) + 4 (system) + 3 (config)` = **38 direct route keys** (matching `src/http/routes-admin-v2.ts:2371-2425` verbatim) plus `createAdminGitRoutes` and `createAdminMonitorRoutes`.

### 3.3 Backend Dependency Graph (Strictly Acyclic)

```
src/server.ts
  └── src/http/routes-admin-v2.ts (composition root; re-exports AdminV2Deps & createAdminV2Routes)
        ├── src/http/admin-v2-shared.ts   (types, json, param)
        ├── src/http/routes-admin.ts      (guardAdminRequest)
        ├── src/http/routes-admin-files.ts      ──▶ admin-v2-shared.ts + store/file-ops, file-lock, mcp/tools/fs, security/paths
        ├── src/http/routes-admin-snapshots.ts  ──▶ admin-v2-shared.ts + store/file-ops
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

### 4.1 Source-Verified Cohesion Findings

Inspecting `web/src/pages/RepoWorkspacePage.tsx` (1,623 LOC) reveals two critical facts that shape the decomposition:

1. **Single SSE Stream Drives Multiple Tabs:** `subscribeRepoEvents(repoId, handler, setConnected)` (L393–446) updates `active`, `tools`, `outputs`, `diffs`, `eventsMeta`, `eventsHasMore`, `panelState`, and triggers `loadGoals`, `loadSteerNotes`, `treeRefreshKey`, and `loadGitChanges`. Splitting SSE across multiple hooks would create duplicate connections (violating Gate G6). Therefore, **`useWorkspaceEvents` owns the single SSE connection** and notifies sibling hooks via ref-backed callbacks so the `EventSource` **only reconnects when `repoId` changes**.
2. **Stale-Repo Async Response Gap Found in Current Source:** Currently only `loadSteerNotes` (`steerLoadGuardRef`) and `openFilePath` (`openFileSeqRef` + `activeRepoIdRef`) guard against delayed responses after switching `repoId`. `loadGitChanges` (L217), `loadToolsCatalog` (L252), `loadGoals` (L261), `loadPanelFile` (L286), `toggleOutputDetail` (L716), `toggleCheckpointDiffDetail` (L754), and `loadOlderRepoEvents` (L773) do not yet check a repo-scoped request guard. WP7-B adds a lightweight shared `useRepoRequestGuard(repoId)` helper (reusing the same monotonic repo+token semantics as `web/src/lib/steer-state.ts`) across all repo-scoped hooks so delayed responses from Repo A can never overwrite Repo B (Gate G7).

### 4.2 Cohesive Module Structure (`web/src/features/repo-workspace/`)

```
web/src/
├── pages/
│   └── RepoWorkspacePage.tsx                # Layout, repo identity, tab/URL sync, modal wiring (~220 LOC)
└── features/repo-workspace/
    ├── types.ts                             # InspectorTab, DiffsMode, SelectedFileState, constants (VALID_TABS, MUTATING_TOOLS, preview exts)
    ├── WorkspaceHeader.tsx                  # Repo title, status/branch/tools/SSE badges, Pause/Resume, Test, Connect button
    ├── WorkspaceFiles.tsx                   # Left FileTree pane + FileViewer tab + loading skeleton + Discard/SaveConflict dialogs
    ├── WorkspaceTools.tsx                   # Tools tab: Calls timeline (ToolTimelineList) + Live Catalog (ToolParamsList)
    ├── WorkspaceEvents.tsx                  # Active (ActiveCallsList), Outputs (OutputEventsList), and Diffs (GitPanel + DiffEventsList + RevertConflict dialog)
    ├── WorkspaceSteering.tsx                # Mid-run Notes card (3-state pending/shown/acked UI inside Goals tab)
    ├── WorkspaceGoals.tsx                   # Workspace Goals form & list (inside Goals tab)
    ├── WorkspacePanel.tsx                   # Preview tab: browser-style address bar, iframe/source toggle, binary download fallback
    └── hooks/
        ├── useRepoRequestGuard.ts           # Tiny shared repoId + sequence token guard preventing stale cross-repo state writes
        ├── useWorkspaceFiles.ts             # File selection, open/save, dirty state, rename/delete sync, discard & SHA conflict state
        ├── useWorkspaceEvents.ts            # Single SSE subscription, active/tools/outputs/diffs lists, pagination, detail caching & pruning, checkpoint revert
        ├── useWorkspaceSteering.ts          # Steer notes CRUD + createSteerLoadGuard + summarizeSteerNotes
        ├── useWorkspaceGoals.ts             # Goals CRUD + repo-guarded loadGoals (keeps Goals state isolated from Steering & Page)
        ├── useWorkspaceTools.ts             # Repo tools catalog + expandedCatalog state + repo-guarded loadToolsCatalog
        └── useWorkspacePanel.ts             # Panel state, address bar, view mode, reload key, repo-guarded loadPanelFile, navigate/clear/reload
```

*Note on cohesive boundaries:* `useWorkspaceGoals.ts` and `useWorkspaceTools.ts` are extracted alongside the four core hooks so `RepoWorkspacePage.tsx` stays a clean layout/coordination shell without retaining orphaned goals/catalog fetch logic. Existing components (`FileTree`, `FileViewer`, `GitPanel`, `ConnectClientModal`, `ConfirmDialog`, `FileConflictDialog`, `UnderlineTabBar`, `ActiveCallsList`, `OutputEventsList`, `DiffEventsList`, `ToolTimelineList`, `ToolParamsList`) are reused directly with zero duplication.

### 4.3 Complete State, Ref & Effect Ownership Map

| Current State / Ref / Effect (`RepoWorkspacePage.tsx`) | New Owner | Shared / Lifted Props Needed |
| :--- | :--- | :--- |
| `tab`, `diffsMode`, `initialDiffs`, URL `?tab=&diffs=` sync effect (L147, L178–179, L236–250) | `RepoWorkspacePage.tsx` | Passes `setTab` to `WorkspaceHeader`, `WorkspaceFiles` (`openGitDiffFor`), and `useWorkspaceEvents` (`onPanelEvent` auto-switches to `"preview"`). |
| `connectOpen` (L152), `togglePause` (L587), `testRepo` (L601) | `RepoWorkspacePage.tsx` / `WorkspaceHeader.tsx` | `WorkspaceHeader` receives `onOpenConnect`, `onTogglePause`, `onTestRepo`. |
| `gitChanges`, `gitBranch`, `gitFocusPath`, `gitRefreshSignal`, `treeRefreshKey`, `loadGitChanges`, `handleGitStateChange`, `openGitDiffFor` (L155, L176–181, L217–234, L581–585) | `RepoWorkspacePage.tsx` (shared common parent between `FileTree`, `WorkspaceHeader`, `WorkspaceFiles`, and `GitPanel`) | Prevents copying Git status into multiple hooks; `loadGitChanges` uses `useRepoRequestGuard(repoId)`. |
| `selectedFile`, `fileLoadVersionRef`, `fileResetGenRef`, `openFileSeqRef`, `activeRepoIdRef`, `activeFilePathRef`, `fileLoading`, `fileDirty`, `discardConfirm`, `saveConflict`, `openFilePath`, `saveSelectedFile`, `selectedGitChange` (L156–175, L482–580) | `hooks/useWorkspaceFiles.ts` | Preserves exact `editStateKey` (`${repoId}:${path}:${sha256}:${resetGen}`) so `@pierre/diffs` editor drafts, undo stack, selection, and scroll position remain untouched. |
| `connected`, `active`, `tools`, `outputs`, `diffs`, `eventsMeta`, `eventsHasMore`, `loadingMoreEvents`, `expandedOutputIds`, `outputDetails`, `expandedCheckpointDiffIds`, `checkpointDiffDetails`, `maxItemsPerRepoRef`, `expandedTool`, `revertConflict`, SSE `useEffect` (L349–453), pruning `useEffect`s (L456–480), `killPid`, `toggleOutputDetail`, `copyOutputDetail`, `toggleCheckpointDiffDetail`, `loadOlderRepoEvents`, `revert` | `hooks/useWorkspaceEvents.ts` | Owns the **single** `subscribeRepoEvents(repoId, ...)` call. Accepts a ref-stored callbacks object (`onMutatingActivity`, `onGoalsEvent`, `onSteerEvent`, `onPanelSnapshot`, `onPanelEvent`, `onFileReverted`) so SSE never reconnects on callback identity changes. |
| `toolsView`, `catalog`, `expandedCatalog`, `loadToolsCatalog`, catalog reload effect (L148–150, L252–259, L282–284) | `hooks/useWorkspaceTools.ts` | Exposes `catalog` to `WorkspaceHeader` badge and `WorkspaceTools`. |
| `goals`, `goalTitle`, `goalNote`, `loadGoals`, `addGoal`, `toggleGoal`, `deleteGoal` (L203–205, L261–268, L627–665) | `hooks/useWorkspaceGoals.ts` | `openGoalsCount` feeds Goals tab badge; `loadGoals` called by `useWorkspaceEvents` on `"goals"` SSE event. |
| `steerNotes`, `steerText`, `steerLoadGuardRef`, `steerSummary`, `loadSteerNotes`, `addSteerNote`, `deleteSteerNote`, `clearAckedSteer` (L206–209, L270–280, L667–714) | `hooks/useWorkspaceSteering.ts` | Preserves `createSteerLoadGuard(repoId)` and `summarizeSteerNotes`; `steerSummary.unackedCount` feeds Goals tab badge. |
| `panelState`, `panelFileContent`, `panelViewMode`, `panelAddress`, `panelReloadKey`, `loadPanelFile`, `clearPanel`, `navigatePanel`, `reloadPanel` (L210–214, L286–347) | `hooks/useWorkspacePanel.ts` | Receives `applySnapshotPanel` and `applyLivePanel` callbacks from `useWorkspaceEvents` (matching L405–411 and L426–443 behavior identically, including `window.focus()` and switching to `"preview"` tab on live `"panel"` events). |

### 4.4 Frontend Dependency Graph (Strictly Acyclic)

```
web/src/App.tsx
  └── web/src/pages/RepoWorkspacePage.tsx
        ├── features/repo-workspace/types.ts
        ├── features/repo-workspace/hooks/useRepoRequestGuard.ts
        ├── features/repo-workspace/hooks/useWorkspaceFiles.ts     ──▶ useRepoRequestGuard, lib/api/files
        ├── features/repo-workspace/hooks/useWorkspaceEvents.ts    ──▶ useRepoRequestGuard, lib/api, components/event-feeds
        ├── features/repo-workspace/hooks/useWorkspaceSteering.ts  ──▶ lib/steer-state, lib/api
        ├── features/repo-workspace/hooks/useWorkspaceGoals.ts     ──▶ useRepoRequestGuard, lib/api
        ├── features/repo-workspace/hooks/useWorkspaceTools.ts     ──▶ useRepoRequestGuard, lib/api
        ├── features/repo-workspace/hooks/useWorkspacePanel.ts     ──▶ useRepoRequestGuard, lib/api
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
```powershell
cd web
bun add @pierre/diffs@1.7.3 --exact
bun install --frozen-lockfile
bun run typecheck
bun run build
```

### Verification Invariants
- `git diff web/package.json` changes **only** `"@pierre/diffs": "^1.7.3"` → `"@pierre/diffs": "1.7.3"`.
- `git diff web/bun.lock` changes **only** the workspace dependency specifier line (`"^1.7.3"` → `"1.7.3"`), with zero unrelated package upgrades or resolution churn.
- Root `package.json` and root `bun.lock` have **zero diff**.

---

## 6. File Impact Register

| Action | File Path | Package | Notes |
| :--- | :--- | :---: | :--- |
| **Create** | `src/http/admin-v2-shared.ts` | WP7-A | `AdminV2Deps`, `AdminV2Context`, `BunServer`, `json()`, `param()` |
| **Create** | `src/http/routes-admin-files.ts` | WP7-A | 5 file/browse routes + WP5 lock/lease/conflict logic |
| **Create** | `src/http/routes-admin-snapshots.ts` | WP7-A | Snapshot revert route + `ROLLBACK_CONFLICT` handling |
| **Create** | `src/http/routes-admin-events.ts` | WP7-A | Activity, event snapshot/page/detail, and SSE streams |
| **Create** | `src/http/routes-admin-tools.ts` | WP7-A | Global/repo tool catalogs + serialized `toggleQueue` |
| **Create** | `src/http/routes-admin-repo.ts` | WP7-A | Goals, steer, panel, cmd/kill, pause-writes, repo test |
| **Create** | `src/http/routes-admin-tunnel.ts` | WP7-A | Tailscale status/start/stop + single `tsController` |
| **Create** | `src/http/routes-admin-storage.ts` | WP7-A | Storage status, backup, restore, reset, vacuum |
| **Create** | `src/http/routes-admin-system.ts` | WP7-A | Doctor, autostart, restart/stop + shared `lifecycleActionInProgress` |
| **Create** | `src/http/routes-admin-config.ts` | WP7-A | Theme CRUD, export config, pairing code |
| **Modify** | `src/http/routes-admin-v2.ts` | WP7-A | Reduced to pure composition root preserving public exports |
| **Create** | `tests/wp7-route-parity.test.ts` | WP7-A | Automated route inventory, duplicate-key check, auth/recovery-fallback, live-getter swap, and maintenance-gate parity tests |
| **Create** | `web/src/features/repo-workspace/types.ts` | WP7-B | Shared workspace types and constants |
| **Create** | `web/src/features/repo-workspace/WorkspaceHeader.tsx` | WP7-B | Header bar |
| **Create** | `web/src/features/repo-workspace/WorkspaceFiles.tsx` | WP7-B | FileTree + FileViewer + discard/save-conflict dialogs |
| **Create** | `web/src/features/repo-workspace/WorkspaceTools.tsx` | WP7-B | Calls timeline + Live catalog |
| **Create** | `web/src/features/repo-workspace/WorkspaceEvents.tsx` | WP7-B | Active, Outputs, and Git/Checkpoints tabs |
| **Create** | `web/src/features/repo-workspace/WorkspaceSteering.tsx` | WP7-B | Mid-run Notes UI |
| **Create** | `web/src/features/repo-workspace/WorkspaceGoals.tsx` | WP7-B | Goals form and list |
| **Create** | `web/src/features/repo-workspace/WorkspacePanel.tsx` | WP7-B | Preview tab UI |
| **Create** | `web/src/features/repo-workspace/hooks/useRepoRequestGuard.ts` | WP7-B | Stale-repo async guard |
| **Create** | `web/src/features/repo-workspace/hooks/useWorkspaceFiles.ts` | WP7-B | File open/save/conflict/dirty hook |
| **Create** | `web/src/features/repo-workspace/hooks/useWorkspaceEvents.ts` | WP7-B | Single SSE stream + event feeds/pagination/revert hook |
| **Create** | `web/src/features/repo-workspace/hooks/useWorkspaceSteering.ts` | WP7-B | Steering hook |
| **Create** | `web/src/features/repo-workspace/hooks/useWorkspaceGoals.ts` | WP7-B | Goals hook |
| **Create** | `web/src/features/repo-workspace/hooks/useWorkspaceTools.ts` | WP7-B | Tool catalog hook |
| **Create** | `web/src/features/repo-workspace/hooks/useWorkspacePanel.ts` | WP7-B | Preview panel hook |
| **Modify** | `web/src/pages/RepoWorkspacePage.tsx` | WP7-B | Reduced to layout/coordinator shell |
| **Create** | `tests/wp7-workspace-guards.test.ts` | WP7-B | Unit tests for `useRepoRequestGuard` stale-repo cancellation & SSE single-subscription invariants |
| **Modify** | `web/package.json`, `web/bun.lock` | WP7-C | Exact pin `@pierre/diffs` → `"1.7.3"` |
| **Untouched** | `src/server.ts`, `src/http/routes-admin.ts`, `src/http/routes-git*.ts`, `src/http/routes-monitor.ts`, `src/store/*`, `package.json`, `bun.lock`, `data/`, `data-backup-pre-sqlite/`, `docs/NEXT_PHASE_UX_CONFIG_PLAN.md`, `E:\GMcp\gmcp.exe` | All | Preserved verbatim (until explicit post-sign-off deployment) |

---

## 7. Ordered Implementation Sequence & Audit Gates

Each sub-package is committed, pushed, verified green on Windows CI, and **independently audited** before starting the next package:

1. **Pre-WP7 Baseline Benchmark (Read-Only):** Repeat WP6's isolated compiled-executable benchmark against `655f745` in a temp `GMCP_DATA_DIR` to establish an exact pre-WP7 baseline on `655f745` (cold startup, idle RAM, active RAM, restart, shutdown, orphan count).
2. **WP7-A — Backend Modularization:**
   - Extract `admin-v2-shared.ts` + 9 domain modules; reduce `routes-admin-v2.ts` to composition root.
   - Add `tests/wp7-route-parity.test.ts` verifying exact 38-key inventory (+ Git/Monitor routes), zero duplicate keys, exact `guardWithRecoveryFallback` coverage, live store getter swap after simulated restore, and `lifecycleActionInProgress` latch sharing.
   - Run `bun run check`, `bun run lint`, full `bun test`, push, confirm Windows CI green, stop for independent audit.
3. **WP7-B — Frontend Modularization:**
   - Extract `web/src/features/repo-workspace/` components and hooks; reduce `RepoWorkspacePage.tsx` to layout/coordination shell.
   - Add `tests/wp7-workspace-guards.test.ts`.
   - Run `cd web && bun run typecheck && bun run build`, `bun run lint`, full `bun test`, and real-browser verification against an isolated temp server (checking single SSE connection in Network/CDP, tab switches, file edit/save/conflict, repo switch stale-response guard).
   - Push, confirm Windows CI green, stop for independent audit.
4. **WP7-C — Dependency Stabilization:**
   - Pin `@pierre/diffs` to exact `"1.7.3"` in `web/package.json` and update `web/bun.lock`.
   - Verify `git diff` has zero collateral dependency drift, `bun install --frozen-lockfile`, `web` typecheck + build, and `@pierre/diffs` editor/diff smoke test.
   - Push, confirm Windows CI green, stop for independent audit.
5. **WP7-D — Final Verification & Stabilization Gate:**
   - Run full regression suite (`bun test`), browser validation, isolated compiled `gmcp.exe` benchmarks (compared against the `655f745` baseline), live Gemini multi-repo acceptance test, and 4-hour Windows 11 soak test.
   - Stop for final WP7 + Foundation Stabilization sign-off before any production `gmcp.exe` replacement or merge to `master`.

---

## 8. Measurable Acceptance Gates (`G1`–`G13`)

| Gate | Requirement | Verification Method & Pass Criteria |
| :--- | :--- | :--- |
| **G1 — API parity** | Zero missing, duplicate, or altered route contracts across all 38 direct Admin V2 routes + Git + Monitor routes. | `tests/wp7-route-parity.test.ts` asserts exact route key set, HTTP methods per key, `guard` vs `guardWithRecoveryFallback` parity, and `UNGATED_ADMIN_PATHS` parity; all existing `tests/admin-ui.test.ts`, `tests/git-routes.test.ts`, `tests/monitor-routes.test.ts` pass unmodified. |
| **G2 — Database** | Zero SQLite schema changes; backup, restore, reset, vacuum, and post-restore live store getters remain functional. | `tests/sqlite-storage.test.ts`, `tests/sqlite-recovery.test.ts`, and `tests/wp7-route-parity.test.ts` live-getter swap test pass 100%. |
| **G3 — MCP isolation** | Concurrent independent repositories remain isolated with zero cross-repo leaks. | `tests/wp1-routing-sessions.test.ts` and `tests/lifecycle-recovery.test.ts` (`G11`) pass 100% (`0` cross-repo leaks). |
| **G4 — File ops** | Encoding round-trip, raw-byte SHA-256 `409 SHA_CONFLICT`, locks, and snapshot `ROLLBACK_CONFLICT` preserved. | `tests/wp5-file-ops.test.ts` passes 100%. |
| **G5 — Workspace UI** | All 7 inspector tabs (`File`, `Tools`, `Active`, `Outputs`, `Diffs` Git/Checkpoints, `Goals` + Mid-run Notes, `Preview`), `FileTree`, and `ConnectClientModal` work identically in a real browser. | Headless browser verification (`web_debug` / Playwright against isolated temp instance) exercising every tab, zero console errors, zero uncaught exceptions. |
| **G6 — SSE lifecycle** | Strictly 1 `/api/admin/repos/:repoId/events` SSE connection per mounted workspace; zero duplicates on tab switch/re-render; clean close on unmount or repo switch. | Browser network inspection + hook test verifying `subscribeRepoEvents` is called once on mount and torn down cleanly on `repoId` change/unmount. |
| **G7 — Async state** | Delayed responses from Repo A never populate Repo B's workspace (files, git changes, tools catalog, goals, steer notes, panel file, event pagination/details). | `tests/steer.test.ts`, `tests/wp7-workspace-guards.test.ts`, and rapid repo-switch browser test confirm zero cross-repo state bleed. |
| **G8 — Editor** | `@pierre/diffs` editing, undo/redo, dirty indicator, discard confirmation, save, Git diff, and `409 SHA_CONFLICT` reload/force-overwrite dialogs work identically. | Real-browser smoke test against isolated repo exercising edit → undo → save → external disk edit → `409` conflict dialog → reload & force overwrite. |
| **G9 — Lifecycle** | All WP6 acceptance gates (`G1`–`G13`) preserved (Job Objects, graceful drain, port-release check, stop/restart idempotency, watchdog recovery). | `tests/lifecycle-recovery.test.ts`, `tests/server-supervisor.test.ts`, `tests/tunnel-watchdog.test.ts` pass 100%. |
| **G10 — Dependencies** | `@pierre/diffs` pinned to exact `"1.7.3"`; frozen lockfile installs succeed cleanly with zero unrelated dependency changes. | `git diff web/package.json web/bun.lock` audit + `bun install --frozen-lockfile` (root & `web/`). |
| **G11 — Windows CI** | Full `windows-latest` CI workflow green on Bun `1.5.0` (frozen installs, `bun check`, `bun lint`, `web` typecheck, `build:ui`, full `bun test`, `build:exe`, isolated `--sqlite-smoke`). | GitHub Actions CI run `conclusion: "success"` after each sub-package (WP7-A, WP7-B, WP7-C, WP7-D). |
| **G12 — Performance** | No material regression vs `655f745` baseline: idle RAM `≤ 150 MB`, active RAM `≤ 250 MB`, restart `< 10 s`, shutdown `< 5 s`, `0` orphan processes, `0` cross-repo leaks. | Isolated compiled `gmcp.exe` benchmark harness run on both `655f745` (pre-WP7) and WP7-D final commit in temp `GMCP_DATA_DIR`. |
| **G13 — Final acceptance** | Live Gemini multi-repo validation (concurrent chats targeting separate repos while switching WebUI active repo) + 4-hour Windows 11 soak test (bounded RSS, zero WAL lock errors, zero zombie processes, auto tunnel recovery). | Recorded live verification log and 4-hour soak telemetry report before merging to `master`. |

---

## 9. Rollback Strategy

- **Atomic per-package commits:** WP7-A, WP7-B, and WP7-C each land as self-contained commits on `feat/git-manager-live-monitor`. Reverting any package is a clean single `git revert <sha>` with zero database migration rollback required (schema is untouched).
- **Public export stability:** `src/http/routes-admin-v2.ts` retains its exact `createAdminV2Routes(deps: AdminV2Deps)` signature and `web/src/pages/RepoWorkspacePage.tsx` retains its exact `<RepoWorkspacePage repoId state onRefresh />` props, ensuring `src/server.ts` and `web/src/App.tsx` remain untouched and trivially revertible.
- **Production isolation:** Live `E:\GMcp\gmcp.exe` (port `8788`) and `data/` are untouched throughout WP7-A–C and isolated WP7-D testing; production binary replacement occurs only after explicit user sign-off.

---

## 10. Plan Self-Audit

Adversarial review of this plan against actual source at `655f745`:

| Risk / Potential Failure Mode | Verified Mitigation in Plan |
| :--- | :--- |
| **Stale SQLite store capture after restore** | `src/server.ts:615-623` passes property getters on `AdminV2Deps`. Section 3.1 explicitly forbids destructuring `ctx.deps` at factory time and mandates lazy `ctx.deps.<store>` access + automated swap test in `tests/wp7-route-parity.test.ts`. |
| **Recovery-mode auth mismatch** | Verified exact 5 handlers using `guardWithRecoveryFallback` (`restartServer`, `stopServer`, `storageStatus`, `storageRestore`, `storageReset`) vs standard `guard` (`storageBackupCreate`, `storageVacuum`, etc.). Captured verbatim in Section 3.2 and enforced by `G1`. |
| **Broken restart/stop idempotency latch** | `lifecycleActionInProgress` (L1741) is shared between `restartServer` and `stopServer`. Both handlers are co-located in `routes-admin-system.ts` so the single latch is preserved. |
| **Maintenance gate / `UNGATED_ADMIN_PATHS` drift** | All 38 route keys remain identical in `routes-admin-v2.ts`, so `server.ts`'s `gateRouteMap(maintenance, ..., UNGATED_ADMIN_PATHS)` applies identically with zero changes to `src/server.ts`. |
| **Duplicate SSE connections after frontend split** | `useWorkspaceEvents` owns the single `subscribeRepoEvents(repoId, ...)` call and dispatches to sibling hooks via ref-backed callbacks; only `repoId` triggers re-subscription (Gate `G6`). |
| **Delayed cross-repo responses overwriting UI** | Identified 7 unguarded async fetches in current `RepoWorkspacePage.tsx`; WP7-B introduces `useRepoRequestGuard(repoId)` across all repo-scoped hooks (Gate `G7`). |
| **Editor draft/scroll reset on refactor** | `useWorkspaceFiles` preserves the exact `editStateKey` (`${repoId}:${path}:${sha256}:${resetGen}`) and `loadVersion` semantics passed to `<FileViewer>` (Gate `G8`). |
| **Lockfile churn during `@pierre/diffs` pin** | Verified `web/bun.lock` already resolves `@pierre/diffs@1.7.3`; WP7-C audits `git diff web/package.json web/bun.lock` for zero unrelated changes (Gate `G10`). |
