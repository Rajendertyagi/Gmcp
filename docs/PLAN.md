# GMcp — Architecture & Engineering Plan

## 1) Current state and architecture

GMcp is a lean, single-process local MCP server in **`E:\GMcp`** built with **Bun + TypeScript** that exposes multiple local repositories to Gemini Web, Claude, ChatGPT, and local MCP clients behind a single HTTPS tunnel, with an embedded local-only React/Radix web admin UI (`gmcp.exe`).

### Current Verified Baseline (as of 2026-12-28)
- **Active review branch:** `review/global-activity-events` (`master` at `97e5521516f3dc75885e091f2fcdfa484792bc5f`; Stage 0 at `32e118c`; Stage 1 + re-audit at `5600e04`; plus unified UI consistency pass).
- **Latest test & build status (2026-12-28):**
  - `bun run check`: 0 errors in 92 files
  - `bun --cwd web run typecheck`: 0 errors
  - `bun run build:ui`: `web/dist/index.html` `1,483.22 kB` (gzip `474.17 kB`)
  - `bun test`: **162 pass, 0 fail, 1,652 `expect()` calls across 38 files** (2026-12-28)
  - Side-by-side binary: `gmcp.next.exe` **`121.0 MB`** (live `gmcp.exe` untouched)
- **Live MCP tool surface:** **27** repo-scoped tools + `list_repos` = **28 tools** on universal `/mcp` (plus per-repo `/mcp/:repoId` and read-only `/mcp/ro`, `/mcp/:repoId/ro`). Includes full Phase 12 file & Git tools (`fs_manage` `mkdir`/`rename`/`delete`/`copy`/`zip_create`/`zip_extract`, `fs_edit_file` `replaceAll`/`matchCount`/`expectedSha256`, `git_status`, `git_diff`, `git_log`, `git_commit`, default ignore patterns) and Phase 14 media/OS tools (`harvest_clipboard_image`, `capture_screenshot`, `preview_grid`, `read_media_file`).

### Tech Stack
- **Runtime:** Bun `1.5.0` (`Bun.serve` routes, `Bun.file`/`Bun.write`, `Bun.Glob`, `Bun.diff`, `Bun.which`, `Bun.spawn`, `Bun.randomUUIDv7`, `bun check`, `bun lint`, `bun fmt`, `bun test`, `bun compile`).
- **Backend runtime dependencies (4 total):**
  - `@modelcontextprotocol/server@^2.6.0` — official MCP TS SDK v2 (`McpServer`, `registerTool`, `WebStandardStreamableHTTPServerTransport`).
  - `zod@^4.6.7` — schema validation for config, admin APIs, and MCP tool inputs.
  - `unpdf@^3.1.0` — PDF text and metadata extraction for `read_media_file`.
  - `@p10node/convert@^0.23.0` — Office document/spreadsheet/presentation extraction for `read_media_file`.
- **Backend dev dependencies:** `typescript@^7.1.2`, `@types/bun@latest`.
- **Admin Web UI (`web/`):** Vite `^8.4.6` + React `^19.3.1` + TypeScript `^7.1.2` + Tailwind CSS `^4.3.5` (`@tailwindcss/vite`) + `radix-ui@^1.10.1` + `lucide-react` + `react-resizable-panels` + `sonner` + `wouter`.
  - **File viewer / editor:** CodeMirror (`@codemirror/*`) with syntax highlighting and search.
  - **Diff viewer:** lightweight native Tailwind unified diff component powered by `Bun.diff.createPatch`.
  - **Packaging:** builds to a single embedded `web/dist/index.html` bundled directly inside `gmcp.exe` (zero external CDNs or extra runtime folders).

### System Architecture
```text
Gemini Web / Claude / ChatGPT / Local MCP Clients
        |
        | HTTPS (single Tailscale Funnel or reverse-proxy URL)
        v
Tailscale Funnel (:443) -> http://127.0.0.1:<GMCP_PORT>
        |
        v
GMcp Bun server (single process + self-restart supervisor)
  |- /health
  |- /mcp, /mcp/ro               -> Universal MCP Streamable HTTP (explicit repo argument per call)
  |- /mcp/:repoId                -> Per-repo MCP Streamable HTTP (full profile)
  |- /mcp/:repoId/ro             -> Per-repo MCP Streamable HTTP (read-only profile)
  |- /.well-known/oauth-* + /oauth/* + /token (OAuth 2.1 / PKCE / DCR / RFC 9207 iss)
  |- /admin, /admin/*            -> Local-only embedded React/Radix SPA
  |- /api/admin/*                -> Local-only admin APIs + SSE streams
  |
  |- Repo Registry (data/repos.json) + Per-repo path jail & degraded-mode isolation
  |- RepoEventBus (src/mcp/events.ts) -> bounded summary/detail history + events_history.json
  |- AuditLog (src/security/audit.ts) -> redacted audit.jsonl + rotation + local-day dailyCounts
  |- SnapshotStore (data/snapshots/)  -> pre-edit backup guard + 1-click revert
  |- Auth/Token Store (data/tokens.json, data/oauth.json)
  `- Tailscale Funnel CLI adapter (src/tunnel/tailscale.ts) + generic /health watchdog
```

### Security & Guardrails
- **Loopback-only admin:** `/admin` and `/api/admin/*` bind to loopback, require the bootstrapped local admin token, and reject forwarded/proxied headers (`Tailscale-User-*`, `X-Forwarded-*`, `Forwarded`, non-loopback `Host`).
- **OAuth redirect URI allowlist:** supports **Gemini** (`gemini.google.com`, `oauth-redirect.googleusercontent.com`), **Claude** (`claude.ai`, `claude.com`), **ChatGPT** (`chatgpt.com`, `chat.openai.com`), and loopback (`127.0.0.1`, `localhost`), configurable via `allowedRedirectHosts`.
- **Path jail & write safety:** every tool path resolves strictly inside its repo root (blocking traversal, symlink escape, UNC/ADS); `/ro` endpoints and `pausedWrites` hard-clamp mutations; server-owner backup-before-edit guard requires a pre-edit snapshot unless explicitly overridden in server config.
- **Process & request safety:** `server.timeout(req, 0)` on streaming/SSE routes; `Bun.spawn` arg arrays for trusted binaries; scoped PID-only tree-kill (`taskkill /T /F /PID <spawnedPid>`) on timeouts; `requestId` (`Bun.randomUUIDv7()`) on requests, errors, and audit entries.

---

## 2) Locked decisions

1. **No Chrome extension, no DOM automation, no browser tab control.** GMcp is strictly an MCP server plus a local web admin console.
2. **Single process, single port, single public HTTPS tunnel.** Tunnel-agnostic core (`port` + `publicBaseUrl` + generic `GET ${publicBaseUrl}/health` check with `instanceId`); Tailscale Funnel CLI is an optional adapter.
3. **Multi-repo in one instance.** Supports both per-repo endpoints (`/mcp/:repoId`, `/mcp/:repoId/ro`) and universal endpoints (`/mcp`, `/mcp/ro`) with repo-scoped isolation and per-repo degraded mode for missing/unmounted paths.
4. **Lean runtime footprint.** Backend `src/` keeps strictly 4 runtime dependencies (`@modelcontextprotocol/server`, `zod`, `unpdf`, `@p10node/convert`); Bun built-ins handle HTTP routing, files, diffs, spawning, UUIDv7, and crypto. No Hono, Express, Fastify, or database engine.
5. **Portable local-first JSON/JSONL persistence** under `data/` (resolved relative to the executable directory or `GMCP_DATA_DIR`), using `JsonStore` (in-memory cache, per-file serialized write queue, atomic temp-write + rename + `.bak` recovery) and rotating `audit.jsonl`.
6. **Configurable MCP transport mode:** default **stateless** (`sessionIdGenerator: undefined`, fresh `McpServer` + transport closed in `finally`), with **stateful** sessions (`mcpTransportMode: "stateful"`) supported cleanly behind config. OAuth state is always stateful and persisted.
7. **Cache definitions, never connected servers:** cache repo config resolution, tool definitions, Zod schemas, and binary paths (`Bun.which`); never share a connected `McpServer` across concurrent requests.
8. **No hardcoded runtime values.** Ports, bind host, public base URL, repo IDs/paths, tunnel settings, timeouts, limits, feature flags, and UI labels/options come from config/env/registry or queried runtime state rather than machine-specific constants. **Safety ceilings stay internal by design.**
9. **Single source of truth for limits (`LIMIT_SPECS`):** one table in `src/config.ts` drives default limits, Settings-edit clamping, and Settings UI metadata. Clamping applies **only** on Settings edits (`POST /api/admin/config`), never when loading `config.json` from disk, so legacy configs with large existing values load unchanged.
10. **Query, don't assume:** admin UI renders from live `/api/admin/*` state rather than baked-in values; zero native browser dialogs (`alert`/`confirm`/`prompt`); design-token guard (`tests/ui-token-guard.test.ts`) enforced in tests.
11. **Safe operational boundaries:** no destructive broad process killing (PID-scoped tree-kill only for GMcp-spawned children); graceful shutdown (`SIGINT`/`SIGTERM`) and supervised restart (`RESTART_EXIT_CODE = 75`) flush persisted state cleanly.

---

## 3) Active work (Stage 1)

**Status:** Implemented and verified on `review/global-activity-events` (Stage 1 + re-audit at `5600e04`, followed by unified UI consistency pass, 2026-12-28). Live `gmcp.exe` untouched; side-by-side `gmcp.next.exe` built and ready for review.

### Guardrails
- Zero new dependencies (`package.json` and `web/package.json` untouched).
- Work only on `review/global-activity-events`; do not push to `master`; do not stop, replace, or swap live `gmcp.exe`.
- Audit rotation, snapshot caps (`MAX_SNAPSHOTS_PER_REPO = 50`, `MAX_SNAPSHOT_BYTES = 1 MB`), JSON store safety, token pruning, and temp file handling remain unchanged.
- No `X-Accel-Buffering` header (only revisit later if live events lag through Tailscale after testing).

### `LIMIT_SPECS` (Single Source of Truth in `src/config.ts`)
- Total cross-repo budget (`eventTotalByteBudgetMb`) is measured in **UTF-8 bytes (MB)**; per-item text caps (`eventMaxOutputChars`, `eventMaxDiffChars`) are measured in **characters**.
- Existing limit keys retain `"positive"` validation on `config.json` load and use generous maximums in `LIMIT_SPECS` when edited through Settings.

| Key | Group | Unit | Default | Min | Max | Applies | Plain-Language Description |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| `eventRetentionDays` | Activity & History | days | `7` | `1` | `90` | Live | Days to keep tool calls, outputs, and diffs before automatic cleanup. |
| `eventMaxItemsPerRepo` | Activity & History | items | `500` | `50` | `2000` | Live | Max items stored per category (tools, outputs, diffs) for each repo. |
| `eventInitialPageSize` | Activity & History | items | `40` | `10` | `200` | Live | Items loaded initially per category (tool calls load `2×`, capped at `200`). |
| `eventTotalByteBudgetMb` | Activity & History | MB (UTF-8 bytes) | `16` | `2` | `128` | Live | Total UTF-8 byte budget across all repos; oldest items drop first when exceeded. |
| `eventMaxOutputChars` | Activity & History | characters | `32768` | `4096` | `262144` | Live (new items) | Max characters kept per new command output entry (existing items untouched except by byte budget). |
| `eventMaxDiffChars` | Activity & History | characters | `65536` | `8192` | `524288` | Live (new items) | Max characters kept per new diff entry (existing items untouched except by byte budget). |
| `statefulSessionIdleMinutes` | MCP & Requests | minutes | `30` | `5` | `1440` | Live | Minutes an idle stateful MCP session stays open before automatic cleanup. |

**Internal Safety Ceilings (not exposed in Settings):**
- `MAX_SNAPSHOTS_PER_REPO = 50` and `MAX_SNAPSHOT_BYTES = 1 MB`
- `MAX_STATEFUL_SESSIONS = 100`
- `PERSIST_MIN_INTERVAL_MS = 5000 ms` (deliberate change from `500 ms` to reduce disk churn; skips unchanged writes and flushes on both shutdown and supervised restart)

### Stage 1 Deliverables (Items A–E)
- **Item A — Events & Activity:**
  - `new RepoEventBus(config.limits)` initialized on boot; `hydrateFromAudit` uses the configured `eventMaxItemsPerRepo` (not a fixed `500`).
  - Uniform `eventRetentionDays` across tools, outputs, and diffs; per-repo cap (`eventMaxItemsPerRepo`); O(1) incremental UTF-8 byte budget measured once at insert (`Buffer.byteLength`) evicting the oldest item across repos; lowering `eventMaxOutputChars`/`eventMaxDiffChars` applies to new items only.
  - Prunes before computing `totals` and `evictedBySize`; single-JSON `events_history.json` with `5000 ms` min write interval, dirty-skip, and immediate flush on shutdown and restart (`RESTART_EXIT_CODE = 75`).
  - Cursor paging (`beforeTs`/`beforeId`) on `GET /api/admin/events/page`; `GET /api/admin/events/detail` returns `404` for aged-out/evicted items; `GET /api/admin/repos/:repoId/events` uses summary-first + on-demand detail while preserving internal `getRepoSnapshot()`.
  - Hardcoded UI caps removed from `ActivityPage.tsx` and `RepoWorkspacePage.tsx`; honest subtitle `"up to N days, limited by size"`.
- **Item B — `RepoWorkspacePage` 250 ms Timer Isolation:**
  - Replaced page-wide `nowMs` state with inline `<ElapsedBadge startedAt={c.startedAt} />` owning its own `250 ms` timer.
- **Item C — Overview 7-Day Local-Day Chart:**
  - `AuditLog.dailyCounts(days = 7, tzOffsetMinutes = 0)` reads `audit.1.jsonl` + `audit.jsonl`, buckets by user-local day via browser timezone offset, caches 60 s per `(days, tzOffsetMinutes)`, and invalidates on `audit.clear()`.
  - `OverviewPage.tsx` `TrendChart` renders local-day buckets and shows a clear note when audit files cover fewer than 7 days.
- **Item D — Stateful MCP Session Idle Expiry (Stateful Mode Only):**
  - Stateless mode untouched. Tracks `lastSeenAt` and `inFlight` per session.
  - **Active-request rule:** only active non-GET requests count as `inFlight`; a long-lived `GET` SSE stream with no traffic for the idle window counts as idle (documented in code comment and tested).
  - At the `MAX_STATEFUL_SESSIONS = 100` cap, evicts the oldest idle (`inFlight === 0`) session first and returns `503` only when all 100 sessions have `inFlight > 0`.
  - Requests with an expired or unknown stateful session ID receive standard HTTP `404` so clients automatically start a new session.
  - `.unref()`'d sweep timer runs only while `sessions.size > 0` and clears when empty or in `closeAllSessions()`.
- **Item E — Settings Page UX & Local-Only Open Data Folder:**
  - `POST /api/admin/config` validates integers, clamps Settings edits via `LIMIT_SPECS`, applies live `RepoEventBus` policy, and returns `{ config, clamped, pruned }`.
  - `openFolderInExplorer(absDir)` + local-only `POST /api/admin/data-dir/open` (`403` for non-local requests).
  - `SettingsPage.tsx` renders grouped Limits (`Activity & History`, `MCP & Requests`, `Files & Logs`) from `state.limitSpecs` with units, min/max/default hints, client-side validation, server clamp/prune feedback, `ConfirmDialog` warning when lowering retention/cap/budget limits, Reset all / per-field reset, and local-only **Open folder** button.

### Deferred to Stage 2 (Plan Only, Not in Stage 1)
1. **Changing the Data Folder from the UI (`gmcp.bootstrap.json`):** Pointer file next to `gmcp.exe` with validate → copy → verify → atomic switch → supervised restart (`RESTART_EXIT_CODE = 75`) → never delete old folder.
2. **Storage Format Upgrade:** Split `events_history.json` into per-repo files or JSONL only if needed later.
3. **Optional Snapshot Count Exposure:** Expose `maxSnapshotsPerRepo` (`10`–`200`, default `50`) while keeping `MAX_SNAPSHOT_BYTES` (`1 MB`) internal.

---

## 4) Appendix (history and phases)

### Reference Systems Studied (Origin Context)
- **GemSideMCP** (`C:\Users\RTPC\gem-side-mcp`, v1.0.36): proven Gemini OAuth/PKCE/DCR behavior, path jail, and tool semantics; replaced its Chrome extension/sidepanel coupling, monolithic `server.mjs`, and per-repo process sprawl.
- **GemBridge** (`mingzi206-gh/GemBridge`): validated no-extension remote MCP over HTTPS, `/mcp/ro`, loopback admin UI, pre-edit snapshots/revert, pause-writes, doctor diagnostics, and 2-minute pairing codes.
- **webegg** (`ooyyh/webegg`): informed zero native browser dialogs, monochrome dark/light palette, 7-day trend chart, and read-only Git tools; avoided its extension/DOM bridge.
- **Gemini-Bridge-Desktop** (`SDAS123F/Gemini-Bridge-Desktop`): ecosystem contrast only; confirmed GMcp stays a pure remote MCP server with no desktop UI automation.

### Completed Milestones & Phases
- **Initial Bootstrap / "Immediate next actions" (Completed):** Scaffolded `E:\GMcp` Bun+TS project, `JsonStore`, `/health`, stateful OAuth + MCP transport (`stateless` default + `stateful` option), and `server.timeout(req, 0)` streaming safety.
- **Phases 0–7 — Core v1 Server & Universal Client Compatibility (Completed, 2026-12 v1 milestone):** Multi-repo `/mcp/:repoId` & `/mcp/:repoId/ro`, universal OAuth 2.1 (Gemini, Claude, ChatGPT, loopback; RFC 8414/9728/8707/9207 `iss`), static Bearer token minting, CORS + Origin validation, bounded `fs_*`/`search_files`/`run_cmd`, `audit.jsonl` rotation + redaction, auto-bootstrapped `/admin`, generic tunnel health check, standalone `gmcp.exe`. Verified at milestone: 36/36 unit tests, 13/13 live E2E suites (2026-12).
- **Phases 8–11 — v2 Modular Web Admin SPA & Per-Repo Workspace (Completed, 2026-12):** `RepoEventBus` SSE streams, folder browser + presets, Tailscale Funnel CLI adapter (`src/tunnel/tailscale.ts`), pre-edit snapshots + 1-click revert, pause-writes, doctor diagnostics, 2-minute pairing codes, modular React/Tailwind v4/Radix UI (`Overview`, `Repos`, `RepoWorkspace` with CodeMirror file viewer + live `Tools`/`Active`/`Outputs`/`Diffs`/`Goals` tabs, `Activity`, `Tunnel`, `Clients & Auth`, `Settings`), embedded into `gmcp.exe`.
- **Phase 12 — Daily-Use File & Git Tool Completeness (Completed, 2026-12):** `fs_manage` mutations (`mkdir`, `rename`, `delete`, `copy`, `zip_create`, `zip_extract`), `fs_edit_file` (`replaceAll`, `matchCount`, `expectedSha256`, `N:hh` line IDs, `verify` rollback), Git tools (`git_status`, `git_diff`, `git_log`, `git_commit`), and default ignore patterns (`node_modules/`, `.git/`, `dist/`).
- **Phase 13 — Seamless Always-On, Universal `/mcp` & Reliability Hardening (Completed, 2026-12-27 to 2026-12-28):** Universal `/mcp` & `/mcp/ro`, `localAuthMode`, self-restart supervisor (`RESTART_EXIT_CODE = 75`), per-file edit serialization, server-owned backup-before-edit guard, 5-state managed process auto-restart, tunnel watchdog, mid-run steer notes, custom theme importer, tool toggles, design-token guard (`tests/ui-token-guard.test.ts`), and admin file-tree context menu.
- **Phase 14 — Remaining V1 Media & OS Tools (Completed, 2026-12-27, commits `e5ab962`, `3f32d59`, `a96bfd6`, `0296015`):** Added `harvest_clipboard_image`, `capture_screenshot`, `preview_grid`, and `read_media_file` (`unpdf` + `@p10node/convert` + CSV/TSV + OCR). Verified at milestone (2026-12-27): 96/96 tests passing, compiled `gmcp.exe` `118.9 MB`.
- **Stage 0 — Global Activity Events Baseline (Completed & Pushed, 2026-12-28, commit `32e118c`):** All-repos live activity stream with summary snapshots and on-demand detail loading. Verified (2026-12-28): 152 pass, 0 fail, 1,563 `expect()` calls across 37 files; `gmcp.next.exe` `120.9 MB`.
- **Stage 1 — Lean Events, Settings-Driven Limits, Re-Audit & Unified UI Consistency (Completed, 2026-12-28, `5600e04` + UI consistency pass):** Items A–E, 5 re-audit fixes, shared event-feed components across Activity & Repo Workspace, live Overview refresh, and zero-native-dialog guard verified (2026-12-28): 162 pass, 0 fail, 1,652 `expect()` calls across 38 files; `gmcp.next.exe` `121.0 MB`.
