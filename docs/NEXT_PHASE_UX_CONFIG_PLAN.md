# GMcp Next-Phase Roadmap — Configurable Limits, Visual Custom Pills, OpenChamber UX & Stage 2 Release

**Branch:** `feat/git-manager-live-monitor` (baseline `3087569`; `master` / `origin/master` untouched at `97e5521`)  
**Status:** Ready for phased execution — implement one phase at a time with full `check` + `typecheck` + `build:ui` + `bun test` verification after each phase.

---

## 1. Zero-New-Package Verdict

**No new npm packages or plugins are required** for any phase in this plan. Everything builds cleanly on packages and runtime APIs already installed in GMcp:

| Capability | Already Installed / Built-In | Why No New Package Is Needed |
| --- | --- | --- |
| Schema validation & live clamping | `zod@^4.6.7`, `LIMIT_SPECS` (`src/config.ts`) | Extending `LIMIT_SPECS` automatically wires Settings validation, min/max bounds, Reset buttons, and live clamping. |
| Visual Custom Metric Pills UI | `radix-ui@^1.10.1` (`Dialog`, `Select`, `Switch`, `Tabs`), `lucide-react`, Tailwind v4 | All form controls, modals, toggles, and icons already exist in `web/src/components/ui/`. |
| Custom Pill backend probes | Bun 1.5.0 (`Bun.spawn`, `fetch`, `net.connect`), `simple-git@^4.3.0` | Disk free, TCP port check, HTTP health, Git dirty count, and custom command probes run natively with timeouts and single-flight caching. |
| Markdown / HTML / SVG preview | Bun 1.5.0 `Bun.markdown.html()`, sandboxed `<iframe sandbox="" srcDoc>` | Native zero-dependency Markdown-to-HTML rendering on the backend; sandboxed iframe isolates HTML/SVG/Markdown safely with zero XSS risk. |
| CSV table upgrade (RFC-4180 + `;`) | Pure TypeScript (~50-line RFC-4180 parser) | Replaces the current naive `split(delimiter)` in `file-viewer.tsx` cleanly with quoted-field, escaped-quote, and delimiter auto-detection support. |
| Code editing, diffs & inline diff edits | `@pierre/diffs@^1.7.3` (`PierreCodeView`, `<PatchDiff edit />`) | Already integrated across `FileViewer` and `GitPanel`. |
| Context menus & OS actions | `web/src/components/ui/context-menu.tsx`, `src/mcp/tools/panel.ts` | Radix `ContextMenu` and safe allowlisted `reveal`/`open` OS helpers already exist. |
| UI token safety | `tests/ui-token-guard.test.ts` | Existing automated guard prevents arbitrary Tailwind colors or off-token styles. |

---

## 2. Phased Implementation Plan

Each phase is independently shippable, testable, and reversible.

---

### Phase 5 — Configurable Limits & Retention (Zero Hardcoding)

**Goal:** Eliminate hardcoded retention/viewer/monitor constants and expose them cleanly through the Settings WebUI (`LIMIT_SPECS`).

#### 5.1 Snapshot Retention & Size Limits (`src/config.ts`, `src/store/snapshots.ts`)
- Remove hardcoded `MAX_SNAPSHOTS_PER_REPO = 50` and `MAX_SNAPSHOT_BYTES = 1_048_576` in `src/store/snapshots.ts`.
- Add two new entries to `LIMIT_SPECS` in `src/config.ts` (under `"Activity & History"` or `"Files & Logs"`):
  - `maxSnapshotsPerRepo`: default `50`, min `5`, max `500`, unit `snapshots`, `applies: "live"`, `destructiveOnLower: true`.
  - `maxSnapshotBytes`: default `1_048_576` (1 MB), min `65_536` (64 KB), max `10_485_760` (10 MB), unit `bytes`, `applies: "live"`.
- Update `SnapshotStore` constructor to accept a live getter `getLimits: () => { maxSnapshotsPerRepo: number; maxSnapshotBytes: number }` wired to `configStore.get().limits`.
- Add `maxSnapshotsPerRepo` to `PRUNING_LIMIT_KEYS` in `web/src/pages/SettingsPage.tsx` so lowering it triggers the existing prune-confirmation dialog and trims excess snapshots immediately on save.

#### 5.2 Configurable File-Viewer & Live-Monitor Limits
- Add `maxEditableFileBytes` to `LIMIT_SPECS` (default `524_288` = 512 KB, min `65_536`, max `5_242_880`, `applies: "live"`), replacing the hardcoded `524_288` check in `web/src/pages/RepoWorkspacePage.tsx`.
- Add `monitorPollIntervalMs` to `LIMIT_SPECS` (default `3_000`, min `1_000`, max `30_000`, `applies: "live"`), replacing the hardcoded `POLL_INTERVAL_MS = 3_000` in `web/src/components/monitor/SystemHealthStrip.tsx`.
- Add lightweight UI preferences persisted in `localStorage` (also editable via a small popover/toggle in the viewer):
  - `editorFontSizePx` (`11`–`20`, default `13`)
  - `rememberScrollAndCursor` (boolean, default `true`)
  - `gitDiffLayout` (`"stacked" | "split-tree"`, default `"stacked"`)

#### 5.3 Verification Gate (Phase 5)
- Unit tests in `tests/snapshots.test.ts` & `tests/config-limits.test.ts`: live limit updates take effect without restart; lowering `maxSnapshotsPerRepo` prunes oldest snapshots; `maxSnapshotBytes` rejects oversized snapshots.
- `bun run check`, `bun --cwd web run typecheck`, `bun run build:ui`, `bun test`.

---

### Phase 6 — Visual WebUI Custom Metric Pills Builder (No Hand-Edited JSON)

**Goal:** Let a non-coder add, toggle, configure, reorder, and remove custom Live Monitor health pills directly inside the WebUI — with optional View/Import/Export JSON for power users or backups.

#### 6.1 Typed Pill Schema in `AppConfig` (`src/config.ts`)
Store custom pills in `config.json` under `monitor.customPills: CustomMetricPill[]` (max `12` pills, validated by Zod):
- Common fields: `id`, `label`, `enabled`, `intervalSec` (min `5`, max `300`, default `15`), `warnThreshold?`, `critThreshold?`, `order`.
- 5 built-in GUI pill types (selected from a visual dropdown/card picker):
  1. **`disk_free`** — Drive path (e.g., `C:\`, `E:\`) → shows free GB / `%` free; warn/crit by `%` used.
  2. **`tcp_port`** — Host (`127.0.0.1` default) + Port (e.g., `5173`, `3000`, `8788`) → Up/Down badge + latency ms.
  3. **`http_health`** — Local or remote URL + expected status (`200`) + timeout ms → Healthy/Error + latency ms.
  4. **`git_dirty_count`** — Repo ID (dropdown of configured GMcp repos) → count of modified/untracked files; warn/crit by count.
  5. **`custom_cmd`** — Optional advanced shell/arg-array probe (gated on local admin + short timeout `3000ms`, stdout trimmed to `32` chars, exit code `0` = ok, non-zero = crit).

#### 6.2 Bounded Probe Runner (`src/monitor/telemetry.ts`)
- Extend `MonitorTelemetryService` with per-pill single-flight execution, per-pill `intervalSec` cache, hard `3_000ms` timeout per probe, and sanitized output (`valueText`, `status: "ok" | "warn" | "crit" | "error"`, `detail`, `updatedAt`).
- Never block the main `/api/admin/monitor/health` response: return cached pill values immediately and refresh stale pills asynchronously.
- Add admin routes in `src/http/routes-admin-v2.ts`:
  - `GET /api/admin/monitor/pills` — list configured pills + latest probe results.
  - `PUT /api/admin/monitor/pills` — validate & save full pill array to `config.json` (live, no restart).
  - `POST /api/admin/monitor/pills/test` — test a single unsaved pill definition live from the modal and return its preview result.

#### 6.3 WebUI "Customize Pills" Builder (`web/src/components/monitor/CustomPillsModal.tsx`)
- Add a small `+ Customize` / sliders icon button on the right edge of `SystemHealthStrip.tsx`.
- Modal features (100% point-and-click, zero manual JSON editing required):
  - **Quick-Add Presets:** One-click templates (e.g., *"Check Drive E: Free Space"*, *"Check Dev Server Port 5173"*, *"Watch Git Dirty Count"*).
  - **Pill List:** Enable/disable `Switch`, Move Up / Move Down, Edit, Test Now (live preview badge), Delete.
  - **Visual Editor Form:** Type selector (`Select`), dynamic type-specific fields (e.g., Repo dropdown for `git_dirty_count`, Drive input for `disk_free`, Port number for `tcp_port`), and Warn/Critical threshold inputs.
  - **Optional Advanced Drawer:** Collapsible *"View / Import / Export JSON"* section for backup or sharing — hidden by default.

#### 6.4 Verification Gate (Phase 6)
- Unit tests for all 5 probe types (timeout, single-flight dedupe, threshold classification, Zod validation).
- `tests/ui-token-guard.test.ts` stays green.
- `bun run check`, `bun --cwd web run typecheck`, `bun run build:ui`, `bun test`.

---

### Phase 7 — OpenChamber-Inspired File Viewer, Toolbar, Multi-Tab & Context Menu Upgrade

**Goal:** Bring OpenChamber's best file-browsing, previewing, context-menu, and Git diff ergonomics into GMcp cleanly without bloat.

#### 7.1 Multi-Tab File Strip (`web/src/pages/RepoWorkspacePage.tsx`, `web/src/components/file-viewer.tsx`)
- Upgrade `selectedFile` single-file state to an ordered `openTabs[]` array (capped cleanly, e.g., 12 tabs, LRU eviction for clean tabs) + `activeTabPath`.
- Each tab retains its own draft buffer, dirty dot indicator, `sha256`, `loadVersion`, and scroll/cursor position (when `rememberScrollAndCursor` is enabled).
- Tab bar interactions:
  - Click to switch; middle-click or `×` to close (prompts discard confirm only if dirty).
  - Right-click tab context menu: *Close*, *Close Others*, *Close Clean Tabs*, *Copy Relative Path*, *Reveal in Explorer*, *Open in Default App*.

#### 7.2 File Viewer Toolbar & Rich Previews (`web/src/components/file-viewer.tsx`, `src/http/routes-admin-v2.ts`)
- **Preview ↔ Source Toggle** for renderable files:
  - **Markdown (`.md`, `.markdown`):** Backend endpoint `POST /api/admin/repos/:repoId/files/render-markdown` using Bun's built-in `Bun.markdown.html()`, rendered inside a themed, sandboxed `<iframe sandbox="" srcDoc={...}>` (also previews unsaved edits live!).
  - **HTML / SVG (`.html`, `.htm`, `.svg`):** Sandboxed `<iframe sandbox="" srcDoc={...}>` preview toggle alongside Source editor.
  - **CSV / TSV (`.csv`, `.tsv`):** Upgrade existing Table/Raw toggle to a proper RFC-4180 parser with quoted fields, escaped quotes, `;` / `,` / `\t` auto-detection, and configurable row preview cap.
- **Unified Font-Size Zoom Controls:** Compact `A-` / `13px` / `A+` (plus `Ctrl+=` / `Ctrl+-` / `Ctrl+0` when focused) shared across `FileViewer` and `GitPanel` via a CSS variable on `PierreCodeView`.
- **OS Action Buttons (Localhost-only):**
  - **Reveal in Explorer** (wires into existing `POST /api/admin/repos/:repoId/files/manage` with `action: "reveal"`).
  - **Open in Default App** (extend `/files/manage` with `action: "open"` reusing the safe extension allowlist from `src/mcp/tools/panel.ts`, localhost-only, blocking scripts/executables).
- **Viewer Right-Click Context Menu:** Copy Selection, Copy Relative Path, Copy Full Path, Toggle Word Wrap, Toggle Preview (when renderable), View Git Diff (when changed), Reveal in Explorer, Open in Default App.

#### 7.3 File Tree & Context Menu Polish (`web/src/components/file-tree.tsx`, `web/src/components/ui/context-menu.tsx`)
- **Auto-Reveal Active File in Tree:** When `selectedPath` changes (e.g., from switching tabs or clicking a file in Git Changes), automatically expand ancestor directories and scroll the active row into view.
- **Add "Open in Default App"** to `FileTree`'s right-click and `•••` menus alongside *Reveal in Explorer* (localhost-only, files only).
- **Window-Blur Auto-Close:** In `web/src/components/ui/context-menu.tsx`, dispatch Escape / close open Radix context menus on `window.blur` so menus never linger when switching Windows apps (inspired by OpenChamber UX fixes).

#### 7.4 Git Diff Layout Toggle (`web/src/components/git/GitPanel.tsx`)
- Add a clean layout toggle in the Git Changes toolbar:
  - **Stacked List** (current default — expandable accordion per file).
  - **Tree + Single-File Pane** (OpenChamber-style: compact changed-files sidebar on the left, full-height focused diff + inline editor on the right, using existing `react-resizable-panels`).
- Persist the user's choice in `localStorage` (`gitDiffLayout`).

#### 7.5 Verification Gate (Phase 7)
- Unit tests for RFC-4180 CSV parser, `/files/manage` `action: "open"` allowlist & localhost guard, and `/files/render-markdown`.
- `tests/ui-token-guard.test.ts` stays green.
- `bun run check`, `bun --cwd web run typecheck`, `bun run build:ui`, `bun test`.

---

### Phase 8 — Stage 2 Portability (`gmcp.bootstrap.json`) & `master` Merge Release Gate

**Goal:** Close out the remaining Stage 2 portability item from `docs/GIT_MANAGER_LIVE_MONITOR_PLAN.md` and prepare a clean, audited merge of `feat/git-manager-live-monitor` into `master`.

#### 8.1 Portable Data Folder (`gmcp.bootstrap.json`)
- Support optional `gmcp.bootstrap.json` next to `gmcp.exe` (e.g., `{ "dataDir": "E:\\GMcpData" }`) resolved with clear precedence: `GMCP_DATA_DIR` env var > `gmcp.bootstrap.json` > default AppData path.
- Surface the active Data Folder, its source (`env` / `bootstrap` / `default`), and a **Change Data Folder / Export Starter Config** helper in `SettingsPage.tsx` (with clear restart notice — never mutating files blindly).

#### 8.2 Final Pre-Merge Release Gate
- Full self-audit across all changed files on `feat/git-manager-live-monitor`.
- Run complete verification suite: `bun run check`, `bun --cwd web run typecheck`, `bun run build:ui`, `bun test`, and side-by-side `gmcp.next.exe` build + smoke test.
- Review `git log master..feat/git-manager-live-monitor` and merge to `master` only upon explicit user approval (never pushing or swapping live `gmcp.exe` automatically).

---

## 3. Recommended Execution Order

1. **Phase 5** (smallest, cleanest foundation — removes all hardcoded limits first).
2. **Phase 6** (Visual WebUI Custom Metric Pills Builder — high daily visibility in Live Monitor).
3. **Phase 7** (OpenChamber-inspired File Viewer, Multi-Tab, Previews, Context Menus & Git Diff Layout).
4. **Phase 8** (`gmcp.bootstrap.json` portability + final `master` merge gate).
