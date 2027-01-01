# GMcp — Full Git Manager, Configurable Agent Git Policy & Live Monitor Dashboard Plan

**Status:** Phase 0 Complete (`de40e14` on `feat/git-manager-live-monitor`); ready for Phase 1 approval  
**Target Repo:** `E:\GMcp` (`Rajendertyagi/Gmcp`)  
**Baseline Branch:** `review/global-activity-events` (`fb353e3`)  
**Active Execution Branch:** `feat/git-manager-live-monitor` (branched from `review/global-activity-events`; `master` untouched)  
**Updated:** 2026-12-29

---

## 1. Goals & Single-Source-of-Truth Principles

1. **Zero terminal copy-paste for everyday Git:** Manage branches (list, switch, create, rename, delete), stage/unstage/discard files, commit, fetch, pull, push, merge, compare branches, inspect commit history, stash/restore, and resolve merge conflicts directly in the GMcp Web UI.
2. **One shared Git engine (`src/git/`):** Both the Admin Web UI (`src/http/routes-git.ts`) and MCP tools (`src/mcp/tools/git.ts`) call the exact same `GitService`, `GitPolicy`, and `GitApprovals` modules—never two separate Git implementations.
3. **Zero hardcoded agent restrictions:** Keep today's safe agent behavior as the **default**, while making every Git operation (`Allow` / `Ask` / `Deny`), protected branch list (default `main, master`), and approval queue **100% configurable through the Web UI** (global defaults in Settings + optional per-repo overrides in Repo Workspace).
4. **Expanded Overview = Live Monitor Dashboard:** Upgrade `OverviewPage.tsx` (no duplicate sidebar tab) into a real-time multi-repo control center powered by GMcp's existing SSE stream (`RepoEventBus`), showing live host health, pending agent approvals, active calls/processes, and an all-repos Git Fleet table with 1-click actions.
5. **Modular, small files:** Keep every new module focused and under ~300–400 lines, shrink existing monoliths where touched, and never bloat `routes-admin-v2.ts` or `RepoWorkspacePage.tsx`.

---

## 2. Current Codebase Structural Audit (Verified 2026-12-28)

Before adding features, we audited `src/` (53 files, 19,605 lines) and `web/src/` (38 files, 11,341 lines):

### Largest Existing Files (Hotspots to Avoid Growing)
| File | Current Lines | Finding & Action |
| --- | ---: | --- |
| `src/http/routes-admin-v2.ts` | **2,401** | Monolith holding repos, files, git, snapshots, events, tunnel, settings, themes, doctor. **Action:** Do NOT add new Git/Monitor endpoints here; extract `src/http/routes-git.ts` and `src/http/routes-monitor.ts` and migrate existing `/git` handlers out of it. |
| `web/src/pages/RepoWorkspacePage.tsx` | **2,161** | Monolith holding file tree, file viewer, preview, activity tabs, checkpoints, git changes, modals. **Action:** Replace inline git-changes logic with modular `web/src/components/git/*` components so this file **shrinks**. |
| `web/src/lib/api.ts` | **693** | Single file for all API types and fetch functions. **Action:** Create `web/src/lib/api/git.ts` and `web/src/lib/api/monitor.ts` (re-exported from `web/src/lib/api.ts` for backwards compatibility). |
| `src/mcp/tools/git.ts` | **561** | Mixes Zod tool schemas with raw `Bun.spawn(["git", ...])` execution and CLI parsing. **Action:** Move all Git execution into `src/git/service.ts` (`simple-git`) and turn `src/mcp/tools/git.ts` into a thin MCP adapter (~200 lines). |
| `web/src/components/file-viewer.tsx` | **503** | Full editable CodeMirror 6 editor (16 `@codemirror/*` packages in `web/package.json`: save, revert, undo/redo, search, folding, 10 languages). |
| `web/src/components/diff-viewer.tsx` | **269** | Custom diff renderer. **Action:** Replace with unified `web/src/components/code/PierreCodeView.tsx` wrapping `@pierre/diffs`. |

### CodeMirror vs. `@pierre/diffs` Decision
- **`@pierre/diffs@^1.7.3`** (`web/package.json`) becomes the **single source of truth for all diffs and merge conflicts**: Git working-tree diffs, staged diffs, branch-to-branch compare, commit diffs, pre-edit checkpoints, and merge conflict resolution (`UnresolvedFile`).
- **Keep CodeMirror for `file-viewer.tsx` during Phases 1–3:** Because `file-viewer.tsx` is already a mature, working editable code editor and `@pierre/diffs/edit` is still marked **Beta** in Pierre's official docs, keeping CodeMirror for file editing avoids risking regressions in file editing while delivering all Git & diff upgrades immediately.
- **Optional Phase 4 Cleanup:** Once Phases 1–3 are live and stable, evaluate migrating `file-viewer.tsx` to `@pierre/diffs`'s `<File>` + `<EditProvider>` and removing all 16 `@codemirror/*` packages if editing parity is verified.

---

## 3. Official Packages & API Contracts

### A. Backend: `simple-git@^4.3.0` (root `package.json`)
- **Why:** Pure JS/TS (bundles cleanly into `gmcp.exe` via `bun compile` with zero native `.node` addons), uses system `git` (Windows Credential Manager, SSH agent, `.gitconfig`, and hooks work automatically), MIT licensed, 0 known vulnerabilities in `4.3.0`.
- **Official v4 Security & APIs Used:**
  - `simpleGit({ baseDir: repoRoot, binary: resolveGitBin() ?? "git", strict: true, trimmed: false })` — `strict: true` blocks untrusted Git config/env injection.
  - `git.cmd` tagged template with official sanitizers `refName(branch)`, `pathspec(file)`, `remoteUrl(url)` for any dynamic/user/agent arguments.
  - Structured high-level methods:
    - `git.status()` → `{ current, tracking, ahead, behind, staged, modified, not_added, deleted, renamed, conflicted, isClean() }`
    - `git.branch(["-a", "-vv"])` → local + remote branches, current branch, commits, labels
    - `git.checkout()`, `git.checkoutLocalBranch()`, `git.deleteLocalBranch()`, `git.raw(["branch", "-m", ...])` (via `git.cmd` + `refName`)
    - `git.add()`, `git.reset(["HEAD", "--", ...])`, `git.checkout(["--", ...])` (discard)
    - `git.commit(message, files)`
    - `git.fetch(["--prune"])`, `git.pull(remote, branch, { "--ff-only": null })` (safe default), `git.push(remote, branch, options)` (auto `--set-upstream` for new branches; **force push forbidden**)
    - `git.merge([ref])`, `git.merge(["--abort"])`
    - `git.log()`, `git.diff()`, `git.diffSummary()`
    - `git.stash()`, `git.stashList()`
  - Stuck-state detection: check `.git/MERGE_HEAD`, `.git/REBASE_HEAD`, `.git/CHERRY_PICK_HEAD`, and detached `HEAD` directly in `GitService.getStatus()`.

### B. Frontend: `@pierre/diffs@^1.7.3` (`web/package.json`)
- **Why:** Apache-2.0, React 19 + Vite compatible, used in production by OpenChamber (`@pierre/diffs@1.7.3`), provides split + stacked diffs, syntax highlighting, virtualization, and built-in merge conflict UI.
- **Official APIs Used:**
  - `@pierre/diffs/react`: `<MultiFileDiff>` (before/after checkpoints & file pairs), `<PatchDiff>` (single-file git patch), `<FileDiff>` (pre-parsed `FileDiffMetadata`), `<CodeView>` (virtualized multi-file scroll container for branch compare & commit diffs).
  - `@pierre/diffs`: `parseDiffFromFile()`, `parsePatchFiles()`, `canUseWASM()`, and Vanilla **`UnresolvedFile`** (wrapped in a small React component using `onMergeConflictResolve` / `onMergeConflictAction` so resolved conflict output can be saved directly back to the repo file).
  - **Theming & Token Guard:** Syncs to GMcp's light/dark theme (`pierre-light` / `pierre-dark`) and maps GMcp semantic tokens onto `--diffs-*` CSS variables on the host wrapper—zero raw hex colors or palette classes in `web/src/`, keeping `tests/ui-token-guard.test.ts` green.
  - **Memoization rule (per official docs):** Memoize `options`, `file`, `fileDiff`, and render callbacks (`useMemo` / `useCallback`) so Pierre does not unnecessarily re-parse or re-highlight.

### C. Live Monitor Telemetry (Zero New Dependencies — `paseo-top` & `paseo-plugin-helper` Patterns)
- Built-in Bun/Node `node:os` + `process.memoryUsage()` + existing `RepoEventBus` SSE stream + `TunnelManager` + `ProcManager`.
- **Three-tier host health thresholds** (adopted from `@xpufx/paseo-top`):
  - **Normal:** `< 60%` CPU and `< 70%` RAM
  - **Warning:** `60–84%` CPU or `70–84%` RAM
  - **Critical:** `>= 85%` CPU or RAM
- **Adaptive polling:** Throttle system telemetry refresh automatically when Overview is not active or `document.visibilityState === "hidden"` so monitoring never wastes host CPU.
- **Bounded per-repo probes:** Max **1 in-flight probe per repo** with a `4s` per-repo timeout; slow or blocked repos render a `stale` badge cleanly instead of queuing or hanging concurrent probes.
- **No misleading aggregation:** Operational counts (active calls, dirty repos, pending approvals, running processes) sum across repos; host CPU/RAM/uptime stay host-level and are never averaged across unrelated scopes.
- **Strict theme-token conformance** (reinforced by `paseo-plugin-helper`'s UI guard approach): All new UI components use GMcp semantic tokens only, verified by `tests/ui-token-guard.test.ts`.
---

## 4. Target Modular File & Folder Structure

```text
src/
├── git/                                # NEW — Single source of truth for all Git operations
│   ├── types.ts                        # Shared Git, Policy, Approval, and Fleet TypeScript types
│   ├── service.ts                      # GitService built on simple-git@^4.3.0 (strict: true)
│   ├── policy.ts                       # Global + per-repo Allow/Ask/Deny & protected-branch evaluator
│   └── approvals.ts                    # Configurable approval queue + SSE notifications (active only for "Ask")
├── monitor/                            # NEW — Live host & multi-repo telemetry
│   └── telemetry.ts                    # CPU/RAM, uptime, active calls, processes, fleet aggregator
├── http/
│   ├── routes-git.ts                   # NEW — Admin Git & Approval REST endpoints (extracted from routes-admin-v2.ts)
│   ├── routes-monitor.ts               # NEW — /api/admin/monitor/fleet & telemetry endpoints
│   └── routes-admin-v2.ts              # SHRINKS — delegates Git/Monitor routes cleanly
└── mcp/tools/
    └── git.ts                          # SHRINKS — thin MCP wrapper calling GitService + GitPolicy + GitApprovals

web/src/
├── lib/
│   └── api/                            # NEW — Modular domain API clients (re-exported by web/src/lib/api.ts)
│       ├── git.ts                      # All Git & Approval API calls + types
│       └── monitor.ts                  # Fleet & live telemetry API calls + types
├── components/
│   ├── code/
│   │   └── PierreCodeView.tsx          # NEW — Unified @pierre/diffs wrapper (Patch, MultiFile, CodeView, UnresolvedFile)
│   ├── git/                            # NEW — OpenChamber-style modular Git UI
│   │   ├── GitPanel.tsx                # Tabbed shell: Changes | Branches | Compare | History | Stashes
│   │   ├── GitSyncBar.tsx              # Current branch pill + Fetch / Pull / Push + ahead/behind badges
│   │   ├── GitChangesTab.tsx           # Staged / Unstaged lists (+ / -, stage all, discard confirm) + Commit box
│   │   ├── GitBranchesTab.tsx          # Local/remote branch list, switch/create/rename/delete, Merge modal
│   │   ├── GitCompareTab.tsx           # Branch-to-branch ref picker (base..head) + CodeView diff
│   │   ├── GitHistoryTab.tsx           # Commit list + clickable per-commit diff
│   │   ├── GitStashTab.tsx             # Stash create, list, apply, pop, drop
│   │   ├── GitConflictBanner.tsx       # Stuck-state banner + UnresolvedFile conflict resolver + Abort Merge
│   │   └── GitPolicyEditor.tsx         # Reusable Allow/Ask/Deny + Protected Branches editor (Settings & Repo)
│   └── monitor/                        # NEW — Expanded Overview Live Monitor modules
│       ├── SystemHealthStrip.tsx       # Live CPU/RAM, uptime, tunnel URL, active calls, running processes
│       ├── ApprovalQueueBar.tsx        # Pending agent Git approvals (Approve / Reject in 1 click; hidden when empty)
│       └── FleetTable.tsx              # All-repos live table: agent status, branch switcher, dirty/ahead/behind, sync
└── pages/
    ├── OverviewPage.tsx                # EXPANDED cleanly using components/monitor/* + existing KPIs/chart/feed
    ├── RepoWorkspacePage.tsx           # SHRINKS by delegating Git tab + diffs to components/git/* & PierreCodeView
    └── SettingsPage.tsx                # Adds GitPolicyEditor section (global defaults)
```

---

## 5. Configurable Agent Git Policy & Approval Model

No agent Git permission is hardcoded. Stored in GMcp's SQLite-backed config (`gitPolicy` globally + optional `repo.gitPolicyOverride` per repo):

| Git Operation Group / Rule | Default (Matches Today) | Configurable Values | Protected-Branch & Enforcement Notes (`main`, `master`, editable) |
| --- | --- | --- | --- |
| Read (`status`, `diff`, `log`, `branches`, `compare`) | `allow` | `allow` / `deny` | Always `allow` if read enabled |
| Commit (`git_commit`) | `allow` | `allow` / `ask` / `deny` | Configurable separately (`protectedCommit`: `allow` / `ask` / `deny`) |
| Local Branch (`create`, `switch`, `stash`) | `deny` | `allow` / `ask` / `deny` | Applies to local branch creation, checkout/switch, and stash |
| Remote Sync (`fetch`, `pull`) | `deny` | `allow` / `ask` / `deny` | Pull stays `--ff-only` by default |
| Push (`push`) | `deny` | `allow` / `ask` / `deny` | Cumulative with `protectedPush` (default `deny`), `forcePush` (default `deny`), and `protectedDeleteBranch` (default `deny`); strictest applicable rule wins (`deny > ask > allow`). Bulk pushes (`--all`, `--mirror`, `--prune`) are evaluated as protected-branch-affecting. |
| Force Push (`forcePush`) | `deny` | `allow` / `ask` / `deny` | Configurable (`allow` / `ask` / `deny`), evaluated cumulatively with `push` / `protectedPush` and always logged to the audit log when executed |
| Merge & Branch Delete (`mergeAndDelete`) | `deny` | `allow` / `ask` / `deny` | Cumulative with `protectedMergeAndDelete` (default `deny`) and `protectedDeleteBranch` (default `deny`, always audit-logged when executed) |
| Shell Command Git Policy (`runCmdGitPolicyMode`) | `enforce` | `off` / `log-only` / `enforce` | Evaluates git invocations inside `run_cmd` (including wrapped shells up to bounded depth; uninspectable nested shells fail closed in `enforce` mode) |

- **Human Web UI (local loopback):** Always has full access to all Git operations with clean in-app `ConfirmDialog` prompts for destructive/high-impact actions (discarding file changes, deleting branches, merging into a protected branch, pushing to a protected branch).
- **Approval Queue (`Ask` mode):** Completely dormant when no operation is set to `ask`. When an agent calls an `ask` operation, GMcp creates a pending approval record (with repo, operation, target branch, and summary), broadcasts an SSE event to the UI, and executes the exact operation only when you click **Approve** (or returns a clean rejection if you click **Reject** or it times out). Updating global or per-repo Git policy immediately cancels any pending approvals affected by the change so stale requests cannot execute under superseded rules.

---

## 6. Phased Execution & Verification Gates

### Phase 0 — Targeted Structural Prep (Completed — `de40e14`)
- [x] Extracted the 5 existing `/api/admin/repos/:id/git/*` routes from `src/http/routes-admin-v2.ts` into `src/http/routes-git.ts` (`routes-admin-v2.ts`: `2,401 -> 1,873` lines).
- [x] Modularized `web/src/lib/api.ts` (`693` lines) into `web/src/lib/api/{types,client,events,git}.ts` with a 5-line backwards-compatible barrel re-export.
- [x] **Gate passed:** `bun run check`, `bun --cwd web run typecheck`, `bun run build:ui`, `bun test` (`162 pass, 0 fail`).

### Phase 1 — Shared `GitService` (`simple-git` v4.3.0), Configurable Policy & Approvals
- Install `simple-git@^4.3.0` in root `package.json`.
- Implement `src/git/types.ts`, `src/git/service.ts`, `src/git/policy.ts`, `src/git/approvals.ts`.
- Wire full Admin REST endpoints in `src/http/routes-git.ts` and refactor `src/mcp/tools/git.ts` to delegate cleanly to `GitService` + `GitPolicy` + `GitApprovals`.
- Add `GitPolicyEditor.tsx` in **Settings** (global defaults) and **Repo Workspace** (optional per-repo override).
- Add comprehensive unit tests (`tests/git-service.test.ts`, `tests/git-policy.test.ts`, `tests/git-approvals.test.ts`) using real temp Git repos (branch, switch, dirty preflight, commit, merge, conflict + abort, stash, policy matrix, approval lifecycle).
- **Gate:** `bun run check`, `bun --cwd web run typecheck`, `bun run build:ui`, `bun test`, side-by-side `gmcp.next.exe` compile.

### Phase 2 — Unified `@pierre/diffs` Engine & OpenChamber-Style Git Panel
- Install `@pierre/diffs@^1.7.3` in `web/package.json`.
- Build `web/src/components/code/PierreCodeView.tsx` (split/stacked toggle, light/dark theme sync via `--diffs-*`, `UnresolvedFile` conflict resolver wrapper).
- Replace `web/src/components/diff-viewer.tsx` usages across **Activity** and **Repo Workspace** so Git diffs and checkpoints share one renderer.
- Build modular `web/src/components/git/*` (`GitPanel`, `GitSyncBar`, `GitChangesTab`, `GitBranchesTab`, `GitCompareTab`, `GitHistoryTab`, `GitStashTab`, `GitConflictBanner`) and wire into `RepoWorkspacePage.tsx`.
- **Gate:** `bun run check`, `bun --cwd web run typecheck`, `bun run build:ui`, `bun test` (including `tests/ui-token-guard.test.ts`), side-by-side `gmcp.next.exe` compile.

### Phase 3 — Expanded **Overview** Live Monitor Dashboard
- Build `src/monitor/telemetry.ts` and `src/http/routes-monitor.ts` (`/api/admin/monitor/fleet`, `/api/admin/monitor/telemetry`). Local-only Git status scan across registered repos with **1 in-flight probe per repo + `4s` timeout (`stale` badge on timeout)** and explicit **Fetch** / **Fetch All** buttons only (no background remote polling).
- Build `web/src/components/monitor/*`:
  - `SystemHealthStrip.tsx` — Live CPU/RAM gauges with three-tier thresholds (`<60/70%` Normal, `60–84% / 70–84%` Warning, `>=85%` Critical), uptime, tunnel URL, active calls, running processes, and **adaptive polling** (slows/pauses when tab is hidden or Overview is inactive).
  - `ApprovalQueueBar.tsx` — Pending agent Git approvals (Approve / Reject in 1 click; hidden when empty).
  - `FleetTable.tsx` — All-repos live table showing live agent state (`running` / `idle` / `waiting for approval`), active branch switcher, dirty file count + `+additions / -deletions` shortstats, ahead/behind badges, `stale` probe indicator, and quick sync actions.
- Integrate into `OverviewPage.tsx` alongside existing KPIs, 7-day chart, and shared `event-feeds.tsx` live activity, wired to real-time SSE updates.
- **Gate:** Full `bun run check`, `bun --cwd web run typecheck`, `bun run build:ui`, `bun test`, end-to-end audit, and fresh `gmcp.next.exe` build.

### Optional Phase 4 (Deferred Until Needed)
- Evaluate migrating `file-viewer.tsx` from CodeMirror to `@pierre/diffs/edit` (removes 16 `@codemirror/*` dependencies).
- Git Worktree management (create/list/re-integrate/delete worktrees per repo).
- Declarative Custom Metric Pills (`.jsonc` host probes for disk usage, GPU/VRAM, Docker containers with click-to-inspect drilldown, inspired by `@xpufx/paseo-top`).
- Stage 2 items saved earlier (`gmcp.bootstrap.json` Data Folder UI, `maxSnapshotsPerRepo` setting, `master` merge).
