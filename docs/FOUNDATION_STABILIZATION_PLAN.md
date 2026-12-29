# GMcp — Foundation Stabilization Plan (Revision 3.5 — Unified SQLite Storage Architecture for WP3A / WP3B / WP4)

- **Target Branch:** `feat/git-manager-live-monitor` (WP0 approved at `749c9ff`, CI `#52565054238`; WP1 approved at `888aef4`, CI `#52582475799`; WP2 code approved & frozen at `2b9c5fc`, CI `#52596710661`, `218/218` tests; relative to `master` at `97e5521`)
- **Status:** WP0 & WP1 complete and approved (live Gemini verified); WP2 code approved & frozen at `2b9c5fc` (live acceptance deferred to combined WP1–WP4 gate); **for WP3 + WP4, `docs/GMcp_WP3_WP4_SQLite_Plan.md` is now the single authoritative, locally verified specification** (Packages 34-A through 34-E), pending owner sign-off before Package 34-A implementation.
- **Scope Policy:** Stabilization defects, durability, multi-repo concurrency, and operational reliability only. One local SQLite database (`bun:sqlite`) plus one minimal bootstrap JSON config file (`config.json`); no ORM, external database, new dependencies, permanent dual-write system, or unrelated refactoring.

---

## 1. Branch Accounting (`feat/git-manager-live-monitor` vs. `master`)

Relative to `master` (`97e5521516f3dc75885e091f2fcdfa484792bc5f`), `feat/git-manager-live-monitor` (`31e5f0cbdb461714a3a71fecec82c396fd324088`) contains **21 commits across 74 files (+17,494 / -3,743 lines)**:

| Commit Group | Commits | Summary of Changes | Stabilization Impact |
| :--- | :--- | :--- | :--- |
| **Activity, Limits & Sessions** | `32e118c`, `1969f33`, `619dec2`, `4086d00`, `5600e04`, `47e2d0d`, `fb353e3` | All-repos live activity stream, `LIMIT_SPECS`, stateful session idle cap/sweep, unified feeds | Introduces `events_history.json` (13.6 MB full rewrites) and stateful session lifecycle surface |
| **Phase 0: Route & Client Split** | `de40e14`, `979f790` | Extracted `routes-git.ts`, `routes-git-actions.ts`, modular web API client | Partial modularization; `routes-admin-v2.ts` (1,907 LOC) and `RepoWorkspacePage.tsx` (1,513 LOC) remain oversized |
| **Phase 1: Git Engine & Policy** | `ec0f911`, `1595b44` | `GitService` (`simple-git@^4.3.0`), `Allow/Ask/Deny` policy, `GitApprovalQueue`, `GitPolicyEditor` | Keep existing policy engine intact; defer new policy features (`run_cmd` git interception, force-push toggles) |
| **Phase 2: Diffs & Git UI** | `eee5ecc`, `72f6708` | `@pierre/diffs` `PierreCodeView`, modular Git Manager panel | Pin `"@pierre/diffs"` (currently unpinned `"^1.7.3"` in `web/package.json`) |
| **Phase 3: Live Monitor** | `4bc0b29` | `MonitorTelemetryService`, `SystemHealthStrip`, fleet table, SSE approvals | Covered by Windows soak and SSE/polling validation |
| **Phase 4: Worktrees** | `9b841a5`, `2a349a7` | Git worktrees backend, repo registration, UI tab, path/CLI guards | Keep intact; validate multi-repo isolation with worktrees |
| **Inline Diff & File Editor** | `a685b3f`, `3e1a1a6`, `71c98c4`, `3087569` | CodeMirror → `@pierre/diffs/edit` in `FileViewer` and `<PatchDiff edit />` | Exposes WebUI `repoFileSave` / `repoFilePreview` encoding and SHA parity gaps |
| **Planning Docs** | `31e5f0c`, `fa3e7f5` | `docs/NEXT_PHASE_UX_CONFIG_PLAN.md`, `docs/FOUNDATION_STABILIZATION_PLAN.md` | Non-code planning docs |

**Branch Strategy:** Establish CI first (**WP0**), then implement **WP1–WP7** sequentially on `feat/git-manager-live-monitor` (or a child branch `stabilize/foundation`), merging to `master` only after the Final Stabilization Gate passes.

---

## 2. Verified Findings, Code Evidence & Solutions

### F0 (High — Prerequisite) — Missing Automated CI Baseline

- **Code Evidence:** `.github/` contains **0 workflow files**; there is no automated verification on push or PR.
- **Solution (Executed First in WP0):**
  - Add `.github/workflows/ci.yml` targeting `windows-latest` before modifying any foundation code:
    1. `bun install --frozen-lockfile` (root + `web/`)
    2. Backend & frontend TypeScript typecheck (`tsc --noEmit`)
    3. Full test suite (`bun test`)
    4. Production frontend bundle (`bun run build:web`)
  - Every subsequent work package (WP1–WP7) must pass CI green before proceeding.

---

### F1 (Critical) — Multi-Repository Routing, Tool Discovery, Session Binding & Request Processing

- **Code Evidence:** `src/http/routes-mcp.ts:151-191, 358-472`, `src/mcp/server-factory.ts:48-98`, `src/mcp/tools/index.ts:59-74`, `src/mcp/transport.ts:41-48, 177-204, 306-358`, `src/auth/tokens.ts:114-118`, `src/http/routes-oauth.ts:167`.
  - On universal `/mcp` (`handleUniversalMcpRequest`), omitted `arguments.repo` silently falls back to `activeRepo = resolveActiveRepo(allRepos, deps.config.activeRepoId)` (`routes-mcp.ts:424-428`). Switching WebUI `activeRepoId` silently redirects concurrent agents' calls.
  - `routes-mcp.ts:440-451` checks `checkRepoAvailability(activeRepo)` before dispatching `initialize`, `tools/list`, or `list_repos`, so an unavailable active repo breaks universal discovery.
  - `registerRepoTools()` (`src/mcp/tools/index.ts:59-74`) gates write/shell tools at registration time; individual mutating tool handlers do not re-check `ctx.readOnly` / `allowWrite` / `allowShell` / `pausedWrites` internally.
  - The JSON-RPC request body is read and parsed up to 3 times (`readUniversalToolRepo`, `inspectMcpRequestMeta`, and inside the SDK), and `req.clone().arrayBuffer()` buffers unbounded chunked bodies when `Content-Length` is absent.
  - Stateful sessions (`SessionEntry`) bind only to `repoKey` (no grant identity), freeze `requestId` to the `initialize` request, and are not invalidated when repo config/permissions/path change (`routes-admin.ts:358-365`, `routes-admin-v2.ts:973`, `routes-git-actions.ts:391, 483`).
- **Verified WP1 Contract:**
  1. **Deterministic repository routing (no `activeRepoId`, no custom headers):**
     - Keep `/mcp`, `/mcp/ro`, and repository-specific `/mcp/:repoId`, `/mcp/:repoId/ro`.
     - Require explicit `arguments.repo` for **all** repository-scoped universal tool calls, **even when only one repository is enabled**.
     - Never read WebUI `activeRepoId` during MCP execution; do not introduce custom routing headers.
     - Keep `list_repos`, `initialize`, and `tools/list` independent of repository selection and availability.
     - Reject missing, invalid, disabled, or unavailable targets without falling back to another repository, returning actionable MCP tool results (`isError: true`, HTTP `200`) preserving the original JSON-RPC request `id` (never REST `{ ok: false }` envelopes), with universal tool schemas explicitly requiring `repo` (`z.string().min(1)`) for repository-scoped tools.
  2. **Consistent universal tool discovery & execution-time enforcement:**
     - Expose a consistent universal tool catalog on `/mcp` (and read-only catalog on `/mcp/ro`) independent of any active repository, respecting global `disabledTools`.
     - Resolve target repository permissions at execution time (`readOnly`, `allowWrite`, `allowShell`, `pausedWrites`, `disabledTools`, `gitPolicy`) and reuse existing `registerRepoTools` implementations without duplicating business logic.
  3. **Stateful session grant binding & freshness:**
     - Preserve stateless universal endpoints (`/mcp`, `/mcp/ro`) and configurable stateful repository-specific endpoints (`/mcp/:repoId`, `/mcp/:repoId/ro`).
     - Bind stateful sessions to exact endpoint, repository, and authenticated grant using `StoredAccessToken.refreshTokenId` (stable across `refreshAccessToken()` calls; fall back to hashed access token for legacy records with empty `refreshTokenId`, and a distinct sentinel for `loopback_open`).
     - Never assume an MCP session represents a chat thread.
     - Prevent stale repository permissions, paths, and request metadata from surviving inside existing stateful sessions: propagate per-request `requestId` dynamically (`AsyncLocalStorage`/getter) and invalidate affected stateful sessions **after** successful repository configuration changes (`RepoRegistryStore` mutations) or global tool/permission/limit/transport/git-policy changes via shared invalidation logic. Reject new requests to invalidated sessions with HTTP `404` while allowing already-running (`inFlight > 0`) operations to finish safely without changing their repository context before closing the session. WebUI `activeRepoId` switching must **never** invalidate or redirect MCP sessions.
  4. **Single-pass request processing (no custom batching):**
     - Read and parse the JSON-RPC body **once** for JSON `POST` requests using `@modelcontextprotocol/server`'s `readRequestBody(req, maxJsonBodyBytes)` (streaming byte limit enforced before parsing, including requests without `Content-Length`) and `isJsonContentType()`, letting non-JSON / invalid-`Accept` requests pass through to the SDK for standard `415`/`406` responses.
     - Forward the parsed body into `transport.handleRequest(req, { parsedBody })`.
     - Preserve SDK-standard protocol errors for malformed JSON-RPC requests (`406`, `415`, `413`/`-32000`, `400`/`-32700`, `-32600`, `-32601`, `-32602`) and return actionable MCP `isError: true` tool results preserving the original JSON-RPC `id` for repository selection/permission errors in valid `tools/call` requests.
     - Do **not** implement custom JSON-RPC batching; reject batch arrays cleanly on universal `/mcp`.

---

### F2 (High) — Unified MCP Transport & SSE Lifecycle on Official SDK

- **Code & SDK Verification:**
  - Installed SDK: `@modelcontextprotocol/server@2.6.0` (`@modelcontextprotocol/core@2.6.0`).
  - Official Google Developers documentation confirms Gemini's Connected Apps Platform supports MCP up to **`2025-11-25`**.
  - `WebStandardStreamableHTTPServerTransport` supports `SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"]` (`LATEST_PROTOCOL_VERSION = "2025-11-25"`).
  - `createMcpHandler` targets `SUPPORTED_MODERN_PROTOCOL_VERSIONS = ["2026-07-28"]` and is stateless-only (`PerRequestHTTPServerTransport`), falling back to `WebStandardStreamableHTTPServerTransport` for 2025-era traffic.
- **Decision:**
  - **Keep one unified transport layer** built on `WebStandardStreamableHTTPServerTransport` in `src/mcp/transport.ts`; do not introduce a second transport stack.
  - Preserve existing session caps (`MAX_STATEFUL_SESSIONS = 100`), synchronous `pendingInits` reservation, oldest-idle eviction, `closeAllSessions()` shutdown cleanup, and `405` on stateless `GET`/`DELETE`.
  - Guard `bufferResponse()` (`src/mcp/transport.ts:211-220`) against `text/event-stream` and wire `req.signal` abort into `trackSseStreamInFlight()` (`src/mcp/transport.ts:233-279`) so SSE responses cannot buffer indefinitely or leak `inFlight` counts on abrupt client disconnect.

---

### F3 (High) — Reliable Repository-Scoped Steering (No Overengineering)

- **Code Evidence:** `src/store/steer.ts:1-181`, `src/store/json-store.ts:100-117`, `src/mcp/server-factory.ts:103-166`, `src/mcp/tools/steer.ts:7-61`, `src/http/routes-admin-v2.ts:1554-1600`, `web/src/lib/api/types.ts:394-402`, `web/src/pages/RepoWorkspacePage.tsx:199-200, 261-267, 634-672, 905-911, 1320-1393`.
  - `server-factory.ts:106-165` monkey-patches `server.registerTool` via an unsafe cast and piggybacks `drainUnread()` without checking `!result.isError`, without `try/catch` around steer persistence, and without validating `structuredContent` preservation.
  - `steer.ts` uses two statuses (`queued` / `delivered`), consumes notes permanently on first delivery, resets files when `schemaVersion !== 1`, and relies on `JsonStore.update()` (`json-store.ts:105-107`) which currently persists to disk even when the updater returns `cur` unchanged.
  - `check_notes` (`tools/steer.ts:17-23`) takes empty input, drains unread notes implicitly, and declares `readOnlyHint: true, idempotentHint: false`.
  - All WebUI steering controls live inline inside `RepoWorkspacePage.tsx` (no separate `web/src/components/` steer component) and show only `queued` / `delivered` with "Clear delivered".
- **Verified WP2 Architecture (Repository-Scoped Baseline, Zero New Dependencies):**
  1. **Steering storage & migration (`src/store/steer.ts`, `src/store/json-store.ts`):**
     - Three statuses: `pending`, `shown`, `acked` (both `pending` and `shown` remain unacknowledged). Store `lastShownAt`, `shownCount`, `ackedAt`, and `lastShownVia`.
     - Preserve note IDs, timestamps, repository ownership, and existing limits (`MAX_NOTES_PER_REPO = 50`, `20` unacknowledged cap for new additions, `MAX_NOTE_CHARS = 2000`).
     - Minimal `schemaVersion: 1 -> 2` migration in `SteerStore.load()`: preserve every existing note, map `queued` → `pending` (`shownCount: 0`) and `delivered` → `shown` (`lastShownAt: deliveredAt ?? createdAt`, `shownCount: 1`); never falsely classify legacy `delivered` notes as `acked`.
     - Allow migrated unacknowledged (`pending` + `shown`) notes to exceed the 20-note limit; reject new `add()` requests until unacknowledged count drops below 20.
     - Never automatically prune unacknowledged (`pending` / `shown`) notes; prune only `acked` notes above `MAX_NOTES_PER_REPO`.
     - Unsupported schema versions must **not** trigger silent replacement with an empty store (preserve the file on disk and surface an explicit error).
     - Preserve serialized updates and defensive copies in `JsonStore.update()`, correcting the no-op guard to compare the updater return value against the exact cloned object passed into the updater (`const snapshot = structuredClone(this.cache); const next = await fn(snapshot); if (next === snapshot) return structuredClone(this.cache);`), paired with fast-path `get()` pre-checks in `SteerStore` to avoid unnecessary JSON writes when no state changes (without introducing WP3 durability changes).
  2. **AI-facing contract (`src/mcp/tools/steer.ts`):**
     - Extend `check_notes` (no extra tools) with **explicit `ackIds` only** (`ackAll` removed entirely):
       - `check_notes(repo)` retrieves unacknowledged notes (recording `shown` metadata).
       - `check_notes(repo, ackIds)` acknowledges **only** previously `shown` notes belonging to the targeted repository (never `pending` notes not yet shown and never notes belonging to another repository), treats repeated acknowledgement of an already-`acked` ID as harmless, and returns remaining unacknowledged notes.
     - Include note IDs and clear acknowledgement instructions in tool responses.
     - Set annotations to `readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false` (`idempotentHint: false` because repeated retrieval updates delivery metadata `lastShownAt` / `shownCount`; keep `check_notes` available on `/ro` and add it to the mixed-on-RO exemption in `tests/tools-catalog.test.ts`).
  3. **Automatic steering delivery & performance (`src/mcp/server-factory.ts`):**
     - Append steering notes only to valid, successful (`!result.isError && Array.isArray(result.content)`) non-synthetic tool results (`repoId !== "__universal__"` and non-empty `repo.root`), never to failed results, discovery responses, or `check_notes`.
     - Preserve original tool `content` and `structuredContent`, record `shown` (`lastShownAt`, `shownCount`) without consuming notes, and keep returning unacknowledged notes until explicitly acknowledged.
     - Isolate steer persistence and SSE notification inside `try/catch` so successful tool results are always preserved even if steering persistence or SSE notification fails.
     - Avoid unnecessary JSON writes and SSE notifications (`notifySteerChanged`) whenever no note state actually changes.
  4. **Typed tool registration & SDK verification (`src/mcp/server-factory.ts`, `src/mcp/tools/index.ts`, 13 `src/mcp/tools/*.ts` modules):**
     - Retain the typed `ToolRegistrar` architecture using official MCP SDK APIs (`StandardSchemaWithJSON` `registerTool` overload and `RegisteredTool.disable()`), replacing the `server.registerTool` monkey-patch across `registerRepoTools` and the 13 tool registration modules.
     - Confirm exact type compatibility against installed `@modelcontextprotocol/server@2.6.0` during implementation (`bun run check` with zero errors).
     - Preserve all WP1 routing, permissions, disabled tools, synthetic context guard, schemas, annotations, and transport behavior without introducing a new tool registry, wrapper framework, or transport.
  5. **Admin API & WebUI correctness (`src/http/routes-admin-v2.ts`, `web/src/lib/api/types.ts`, `web/src/pages/RepoWorkspacePage.tsx`):**
     - `GET /api/admin/repos/:repoId/steer` returns `pendingCount`, `shownCount`, `ackedCount`, and `unackedCount`; `POST` updates `clear` scopes to `all | pending | shown | acked` while preserving `add` and `delete` and suppressing SSE notifications on no-op clears/deletes.
     - In `RepoWorkspacePage.tsx`, guard `loadSteerNotes` with a request sequence/repo check so delayed steering API responses from a previously selected repository can never overwrite the current repository's notes.
     - Count both `pending` and `shown` notes as unacknowledged in badges/headers, and preserve the existing inline UI (no redesign) with accurate **Pending**, **Shown** (receipt not confirmed), and **Acknowledged** (does not independently verify task completion) statuses plus "Clear acknowledged" (`scope: "acked"`).

---

### F4 & F5 (Critical / High — Combined into Unified SQLite Storage: WP3A, WP3B, WP4)

Supersedes the earlier multi-JSON-store durability plan and separate event-only SQLite plan. Consolidates all persistent application state and history into **one local SQLite database (`data/gmcp.db`) via native `bun:sqlite`** alongside **one minimal JSON configuration file (`data/config.json`)**. Repository working-tree files (WP5) and emergency crash logs (`data/crash.log` / `crash.log.1`) remain ordinary files.

#### 1. Verified Runtime & Codebase Audit (Baseline `2b9c5fc`, Windows 11, Bun `1.5.0`)
- **Embedded SQLite Verification:** Verified live in installed Bun `1.5.0` on Windows 11:
  - `SELECT sqlite_version()` → **`3.54.1`**, which includes the official SQLite WAL-reset corruption bug fix (affected `3.7.0`–`3.51.2`; fixed in `3.51.3` / `3.52.0` / `3.53.0`).
  - Verified live: `PRAGMA journal_mode = WAL` (`"wal"`), `PRAGMA synchronous = FULL` (`2`), `PRAGMA foreign_keys = ON` (`1`), `PRAGMA busy_timeout = 5000`, `PRAGMA user_version`, `VACUUM INTO ?` consistent backup, and `PRAGMA integrity_check` (`"ok"`).
  - Verified live: `node:fs/promises` `rename(tmp, existing)` atomically replaces existing files on Windows 11 for `config.json`.
  - **Durability Note:** `PRAGMA synchronous = FULL` is mandatory (SQLite's `NORMAL` can lose recently committed transactions on sudden power loss). Windows `synchronous = FULL` throughput and latency across realistic workloads will be measured and gated in WP4.
- **Complete Inventory of Existing Persistence Readers & Writers (12 Stores Audited):**

| Legacy File | Reader / Writer Module | Target in Unified Architecture | Stage |
| :--- | :--- | :--- | :--- |
| `data/config.json` (+ `.bak`) | `src/config.ts`, `src/http/routes-admin.ts` (`activeRepoId` moved out) | **Remains `data/config.json`** (minimal atomic JSON + validated `.bak` via `fs-durable.ts`) | **WP3A** |
| `data/repos.json` | `src/repos/registry.ts` (`RepoRegistryStore`) | `gmcp.db` → `repos` | **WP3B** |
| `data/tokens.json` | `src/auth/tokens.ts` (`TokenStore`) | `gmcp.db` → `app_secrets` (`admin_token`), `access_tokens`, `refresh_tokens` | **WP3B** |
| `data/oauth.json` | `src/auth/oauth.ts` (`OAuthStore`) | `gmcp.db` → `oauth_clients`, `oauth_client_redirect_uris` | **WP3B** |
| `data/auth_pin.txt` | `src/auth/oauth.ts` (`loadOrCreateAuthPin`, `rotateAuthPin`) | `gmcp.db` → `app_secrets` (`auth_pin`) | **WP3B** |
| `data/goals.json` | `src/store/goals.ts` (`GoalsStore`) | `gmcp.db` → `goals` | **WP3B** |
| `data/steer.json` | `src/store/steer.ts` (`SteerStore`, WP2 contract preserved) | `gmcp.db` → `steer_notes` | **WP3B** |
| `data/theme.json` | `src/http/routes-admin-v2.ts` (`themeGet`/`Post`/`Delete`) | `gmcp.db` → `theme_vars` + `ui_state` (`theme_updated_at`) | **WP3B** |
| `config.json` (`activeRepoId`) | `src/config.ts`, `src/http/routes-admin.ts` | `gmcp.db` → `ui_state` (`key = 'active_repo_id'`) | **WP3B** |
| `data/audit.jsonl` (+ `.1.jsonl`) | `src/security/audit.ts` (`AuditLog`) | `gmcp.db` → `audit_entries` | **WP4** |
| `data/events_history.json` (13.6 MB) | `src/mcp/events.ts` (`RepoEventBus`) | `gmcp.db` → `events` | **WP4** |
| `data/snapshots/<repoId>/<id>.json` | `src/store/snapshots.ts` (`SnapshotStore`) | `gmcp.db` → `snapshots` (legacy UTF-8 semantics preserved; byte-exact encoding stays WP5) | **WP4** |

- **Ordinary Files Retained Outside SQLite:** Repository working-tree files (WP5), `data/crash.log` / `crash.log.1` (`src/ops/supervisor.ts`), `data/backups/gmcp-*.db` (validated `VACUUM INTO` backups), and `data/legacy-backup-<ts>/` (post-migration rollback archives).

#### 2. Unified Database Architecture & Exact SQLite Schema (`src/store/db.ts`)
- **Single Shared Connection:** One `Database(path.join(dataDir, "gmcp.db"), { create: true, strict: true })` instance opened at startup and closed cleanly via `db.close(false)` on shutdown. Zero ORM, zero external DB, zero new dependencies, zero permanent dual-write.
- **Connection Pragmas (Applied Immediately on Open):**
  ```sql
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  PRAGMA temp_store = MEMORY;
  ```
- **Transactions & Prepared Statements:** All hot queries use cached prepared statements (`db.query(...)`). Transactions are synchronous and short (`db.transaction(...)`). High-frequency `events` writes are batched in short synchronous transactions (bounded flush interval/batch size, flushed synchronously on shutdown) while critical state mutations (`repos`, `tokens`, `oauth`, `steer`, `goals`) commit immediately.
- **Schema Versioning:** Managed via `PRAGMA user_version` inside explicit transactional migrations (`v1` in WP3A/WP3B, `v2` in WP4). Unsupported future `user_version` values fail closed into Safe Recovery Mode (never downgrade or wipe).
- **Normalized Tables, Constraints & Indexes (No Full-Document JSON Blobs):**
  - `migration_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL, completed_at TEXT NOT NULL)` — durable idempotent migration completion markers (e.g. `app_data_v1`, `history_v1`, legacy backup path, migrated record counts).
  - `ui_state(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)` — `active_repo_id`, `theme_updated_at`.
  - `app_secrets(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)` — `admin_token`, `auth_pin`.
  - `repos(id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, enabled INTEGER NOT NULL CHECK (enabled IN (0,1)), profile TEXT NOT NULL CHECK (profile IN ('readonly','standard','power')), allow_write INTEGER NOT NULL CHECK (allow_write IN (0,1)), allow_shell INTEGER NOT NULL CHECK (allow_shell IN (0,1)), paused_writes INTEGER NOT NULL DEFAULT 0 CHECK (paused_writes IN (0,1)), git_policy_override_json TEXT, sort_order INTEGER NOT NULL DEFAULT 0)`.
  - `oauth_clients(client_id TEXT PRIMARY KEY, secret TEXT NOT NULL, client_name TEXT, token_endpoint_auth_method TEXT NOT NULL DEFAULT 'client_secret_post' CHECK (token_endpoint_auth_method IN ('none','client_secret_post','client_secret_basic')), created_at INTEGER NOT NULL, authorized_at INTEGER)` + `oauth_client_redirect_uris(client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE, redirect_uri TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (client_id, redirect_uri))`.
  - `refresh_tokens(token_hash TEXT PRIMARY KEY, client_id TEXT, repo_id TEXT, read_only INTEGER NOT NULL CHECK (read_only IN (0,1)), resource TEXT, expires_at INTEGER NOT NULL)` + index `idx_refresh_tokens_repo(repo_id)` and `idx_refresh_tokens_exp(expires_at)`.
  - `access_tokens(token_hash TEXT PRIMARY KEY, client_id TEXT, repo_id TEXT, read_only INTEGER NOT NULL CHECK (read_only IN (0,1)), resource TEXT, expires_at INTEGER NOT NULL, refresh_token_id TEXT NOT NULL DEFAULT '')` + indexes `idx_access_tokens_repo(repo_id)`, `idx_access_tokens_refresh(refresh_token_id)`, `idx_access_tokens_exp(expires_at)`.
  - `goals(id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, title TEXT NOT NULL, note TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('open','completed')), revision INTEGER NOT NULL CHECK (revision >= 1), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT)` + index `idx_goals_repo_status_created(repo_id, status, created_at DESC)`.
  - `steer_notes(id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','shown','acked')), created_at TEXT NOT NULL, last_shown_at TEXT, shown_count INTEGER NOT NULL DEFAULT 0 CHECK (shown_count >= 0), last_shown_via TEXT CHECK (last_shown_via IS NULL OR last_shown_via IN ('tool_piggyback','check_notes')), acked_at TEXT, seq INTEGER NOT NULL)` + index `idx_steer_repo_status_seq(repo_id, status, seq ASC)` (preserving exact WP2 ordering, overflow >20, and non-pruning of unacked notes).
  - `theme_vars(mode TEXT NOT NULL CHECK (mode IN ('light','dark')), var_name TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (mode, var_name))`.
  - `audit_entries(id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, ts_ms INTEGER NOT NULL, request_id TEXT NOT NULL, event TEXT NOT NULL, repo_id TEXT, tool TEXT, summary TEXT, ok INTEGER NOT NULL CHECK (ok IN (0,1)), duration_ms INTEGER, error TEXT, extra_json TEXT)` + indexes `idx_audit_ts(ts_ms DESC)`, `idx_audit_repo_ts(repo_id, ts_ms DESC)`, `idx_audit_tool_ts(tool, ts_ms DESC)`.
  - `events(id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('tool','output','diff')), ts TEXT NOT NULL, ts_ms INTEGER NOT NULL, request_id TEXT NOT NULL, summary_json TEXT NOT NULL, payload_json TEXT, byte_size INTEGER NOT NULL CHECK (byte_size >= 0))` + indexes `idx_events_ts(ts_ms DESC)`, `idx_events_repo_kind_ts(repo_id, kind, ts_ms DESC)`.
  - `snapshots(id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, rel_path TEXT NOT NULL, existed INTEGER NOT NULL CHECK (existed IN (0,1)), original_content TEXT NOT NULL, original_sha256 TEXT NOT NULL, byte_size INTEGER NOT NULL CHECK (byte_size >= 0), created_at TEXT NOT NULL)` + index `idx_snapshots_repo_created(repo_id, created_at DESC)`, `idx_snapshots_repo_path(repo_id, rel_path, created_at DESC)`. *(Note: `original_content` preserves legacy UTF-8 text semantics in WP4; raw-byte SHA-256 and lossless encoding parity remain strictly in WP5 and are not misrepresented here.)*
  - *(Note on `repo_id` FKs: Historical/operational tables `audit_entries`, `events`, `snapshots`, `goals`, `steer_notes`, `access_tokens`, `refresh_tokens` intentionally index `repo_id` without `ON DELETE CASCADE` against `repos(id)` so legacy records for removed repositories migrate cleanly and audit/history records are never silently wiped when a repo is removed.)*

#### 3. Minimal Durable `config.json` Persistence (WP3A)
- `data/config.json` stores exclusively global server settings (`port`, `bindHost`, `publicBaseUrl`, `tailscaleHttpsPort`, `autoStartTailscaleFunnel`, `adminLocalOnly`, `defaultProfile`, `mcpTransportMode`, `localAuthMode`, `allowedRedirectHosts`, `allowedCorsOrigins`, `blockedCommandPatterns`, `disabledTools`, `allowEditsWithoutBackup`, `limits`, `gitPolicy`).
- Minimal atomic JSON writer reusing `src/store/fs-durable.ts` (`withWindowsRetry`):
  - Unique same-directory temp file → `writeFile` → `fsync` → `close` → validated `.bak` refresh (never removing primary, never overwriting valid `.bak` with corrupt bytes) → atomic `rename(tmp, config.json)`.
  - Strict schema + `schemaVersion` validation (rejecting non-plain-object roots like `null`/`[]`, unsupported `schemaVersion`, and `EACCES`/`EBUSY` access errors — never silently resetting on corruption or repeated restarts).
  - Preserves legitimate legacy `config.json` files without newer keys (compatible with `stage1-hardening.test.ts`).
- `JsonStore` (`src/store/json-store.ts`) is **removed in WP3B** once all application stores move to `gmcp.db`, ensuring only one database engine + minimal `config.json` helper exist.

#### 4. Restart-Safe, Idempotent Migration & Rollback Strategy (WP3B & WP4)
- **Validation Before Cutover:** Read and strictly validate every legacy file (`repos.json`, `tokens.json`, `oauth.json`, `auth_pin.txt`, `goals.json`, `steer.json`, `theme.json`, legacy `config.json.activeRepoId` in WP3B; `audit.jsonl`/`.1.jsonl`, `events_history.json`, `snapshots/` in WP4). Never silently discard malformed records or initialize an empty database after corruption — any invalid/unsupported legacy file aborts migration cleanly, preserves all original files untouched, and enters Safe Recovery Mode with actionable diagnostics.
- **Transactional & Idempotent Cutover:**
  - Execute each stage's legacy import inside a single synchronous SQLite transaction (`BEGIN IMMEDIATE ... COMMIT`) that inserts all validated records (preserving IDs, hashed credentials, repository ownership, WP2 steering `pending`/`shown`/`acked` statuses and timestamps, goals revisions, and snapshot contents), verifies inserted row counts against source counts, and writes a durable completion marker in `migration_meta` (`app_data_v1` in WP3B; `history_v1` in WP4).
  - If the process crashes mid-migration, SQLite rolls back the transaction cleanly and the next startup retries idempotently. Once the `migration_meta` marker is committed, subsequent startups skip migration cleanly.
- **Rollback Backups:** Immediately after verified commit, archive the original legacy files intact into `data/legacy-backup-<timestamp>/` (never deleting original bytes). If rollback is ever needed, stopping GMcp and restoring the archived files + previous binary restores the exact pre-migration state.

#### 5. Backup (`VACUUM INTO`) & Independent Safe Recovery Mode (WP3A & WP4)
- **Consistent SQLite Backups (`src/store/db-backup.ts`):**
  - Never copy an active `gmcp.db` file alone while WAL is active.
  - Always create backups via `VACUUM INTO <tempPath>` inside `data/backups/`, verify the resulting standalone backup with `PRAGMA integrity_check` (and expected `user_version` + required tables) before atomically renaming into `data/backups/gmcp-<timestamp>-<reason>.db`.
  - Automatic rotating backups (e.g., on clean startup/pre-migration and scheduled bounded retention, keeping the latest N valid backups) plus manual backup creation and validated restore through the WebUI.
- **Startup Gate & Independent Safe Recovery Mode (`src/index.ts`, `src/http/routes-recovery.ts`):**
  - Validate `config.json` and open/verify `gmcp.db` (`PRAGMA quick_check` + `user_version` + schema check) **before** starting normal MCP, OAuth, Tailscale Funnel, or `TunnelWatchdog` services.
  - If either `config.json` or `gmcp.db` fails validation, integrity check, migration, or access checks:
    - Preserve all corrupt files untouched across repeated restarts (never silently initialize defaults or empty DB, never regenerate `adminToken`).
    - Boot an **independent loopback-only recovery HTTP server** (`127.0.0.1`, port from `GMCP_PORT` → readable `config.port` → default `8788`) with **zero** runtime dependency on `config.json` or `gmcp.db`.
    - Enforce `isDirectLoopback(req)` (rejecting proxy/Tailscale headers with HTTP `404`), authenticate recovery API calls via an ephemeral in-memory recovery token bootstrapped into the loopback `/admin` recovery HTML page, and expose `/health` (`503`, `mode: "recovery"`), `/api/recovery/status`, `/api/recovery/restore` (validated `config.json.bak` or validated `data/backups/gmcp-*.db` restore — verifying `integrity_check` before replacing `gmcp.db` and clearing stale `-wal`/`-shm` sidecars, with explicit warning that backup recovery may restore previous settings or grants), `/api/recovery/reset` (owner-confirmed quarantine of corrupt files + fresh initialization), and `/api/recovery/restart` (`RESTART_EXIT_CODE = 75` under supervisor).
    - Mount zero MCP, OAuth, tunnel, or watchdog services in recovery mode.

#### 6. Performance, Compatibility & Benchmarking (WP4)
- Preserve all existing MCP tools, HTTP/Admin APIs (`/api/admin/state` still exposes `config.activeRepoId` backed by `ui_state`), WebUI behavior, WP1 routing/session contracts, and WP2 steering contracts (`check_notes(ackIds)`, 3-state lifecycle, non-pruning of unacked notes).
- Query `events`, `audit_entries`, and `snapshots` on demand via indexed SQLite pagination (`LIMIT`/cursor) with bounded RAM and preserved retention limits (`eventRetentionDays`, `eventMaxItemsPerRepo`, `eventTotalByteBudgetMb`, `maxAuditFileBytes` equivalent row/byte cap, `MAX_SNAPSHOTS_PER_REPO = 50`, `MAX_SNAPSHOT_BYTES = 1 MB`).
- **Mandatory Windows 11 Benchmark Gate (`synchronous = FULL`):** Measure and record realistic workloads on Windows 11 in WP4: concurrent steering updates, batched 5,000-event ingestion (`p95` write latency & RSS delta), indexed audit & daily-count queries, snapshot save/list/prune, cold startup time, and `VACUUM INTO` backup latency.

---

### F6 (High) — Shared File Operations, Raw-Byte SHA-256 & Transactional Locking

- **Code Evidence:** `src/http/routes-admin-v2.ts:343-417, 509-585, 683-771, 978-993`, `src/store/snapshots.ts:27-31, 142-174`, `src/mcp/tools/shared.ts:86-139`.
  - `repoFilePreview` (`:402-403`) and `repoFileSave` (`:724-755`) bypass `decodeTextFile()` / `encodeTextFile()` (corrupting UTF-8 BOM and rejecting UTF-16LE/BE files as binary).
  - `repoFileSave` (`:728-729`) hashes BOM-stripped UTF-8 text while `SnapshotStore` (`snapshots.ts:30, 157-158`) hashes BOM-preserved text, causing hash disagreement between MCP and WebUI.
  - `repoSnapshotRevert` (`routes-admin-v2.ts:978-993`) skips `repo.pausedWrites` and `repo.allowWrite` checks and calls `snapshots.revert(...)` (`:987`) without conflict protection (`expectedCurrentSha256`), silently clobbering concurrent edits.
  - `SnapshotStore.revert` (`snapshots.ts:142-174`) creates no pre-revert safety backup and always writes UTF-8 (`:167`), losing original encoding.
  - `repoFiles` (`:343-364`) runs unthrottled `Promise.all(stat)` on up to 500 entries.
- **Recommended Solution:**
  - Extract **`src/store/file-ops.ts`** as the single shared implementation for both MCP tools and WebUI routes:
    1. **Standardize SHA-256 on raw file bytes:** Compute `sha256(rawBytes)` everywhere (`fs_read_batch`, `fs_edit_file`, `fs_write_batch`, `repoFilePreview`, `repoFileSave`, `SnapshotStore.diff`, and `SnapshotStore.revert`) so BOM, encoding, and EOL differences can never cause hash drift.
    2. **Full transactional locking:** Ensure `withFileLock(abs)` wraps the **entire** `read → raw-byte SHA-256 check → backup snapshot → atomic write/delete` transaction across both MCP and WebUI.
    3. **Mandatory conflict protection with explicit override:**
       - Require `expectedSha256` on WebUI `repoFileSave` and `expectedCurrentSha256` on `repoSnapshotRevert` (unless an explicit `force: true` override is supplied after user confirmation in the UI), returning `409 SHA_CONFLICT` with the current raw-byte SHA-256 on mismatch.
       - Enforce `repo.pausedWrites` and `repo.allowWrite` on `repoSnapshotRevert`.
    4. **Lossless encoding & pre-revert backup:** Use `decodeTextFile` / `encodeTextFile` across MCP and WebUI, store original `encoding` + `hasBom` (or raw bytes) in `SnapshotRecord`, and create a pre-revert backup snapshot before overwriting/deleting on revert.
    5. **Bounded `stat` pool:** Limit `repoFiles` concurrent `stat` calls to 16.

---

### F7 (Medium) — Process Lifecycle, Windows Tree-Kill & Tunnel Auto-Recovery

- **Code Evidence:** `src/ops/supervisor.ts:111`, `src/tunnel/watchdog.ts:34-35, 196-219`.
  - `supervisor.ts:111` calls `activeProc.kill()`, which on Windows does not terminate child/grandchild processes (risking orphaned processes and port `8788` conflicts).
  - `watchdog.ts:34-35, 196-219` permanently stops healing after `MAX_HEAL_ATTEMPTS = 3`.
- **Recommended Solution:**
  - Add Windows process-tree termination (`taskkill /PID <pid> /T /F` fallback after graceful stop) + port-release check in `supervisor.ts`.
  - Replace the 3-attempt permanent stop in `watchdog.ts` with bounded exponential backoff with jitter (5s → 15s → 30s → 60s → 300s cap), resetting after 2 minutes of healthy uptime.

---

### F8 (Medium) — Oversized Modules & Dependency Pinning

- **Code Evidence:** `src/http/routes-admin-v2.ts` (1,907 LOC), `web/src/pages/RepoWorkspacePage.tsx` (1,513 LOC), `web/package.json` (`"@pierre/diffs": "^1.7.3"`).
- **Recommended Solution:**
  - Split `routes-admin-v2.ts` into domain route files (`routes-admin-files.ts`, `routes-admin-snapshots.ts`, `routes-admin-events.ts`, `routes-admin-config.ts`) and split `RepoWorkspacePage.tsx` into focused sub-components.
  - Pin `@pierre/diffs` to exact version `1.7.3`.

---

## 3. Scope Separation & Preserved Implementations

| Area | In-Scope (Stabilization) | Out-of-Scope (Deferred) |
| :--- | :--- | :--- |
| **Git Policies** | Keep existing `Allow/Ask/Deny` policy engine & approval queue working; fix regression defects | New `run_cmd` git-command interception; new force-push / protected-branch policy toggles |
| **Settings UI** | Expose 8–12 curated user-facing settings (event retention/budget, file read/write/edit caps, snapshot count/size caps, session idle timeout, tunnel max backoff) via existing `LIMIT_SPECS` with validation & soft warnings | Blanket exposure of all 45+ internal constants |
| **Tech Stack** | Keep Bun, TypeScript, React, shadcn/ui; one local `bun:sqlite` DB (`data/gmcp.db`) + one JSON config (`data/config.json`) | No external DB/ORM, no new dependencies, no UI redesign, no parallel MCP transport, no permanent dual-write |

### Preserved Unchanged
- Per-repo MCP endpoints (`/mcp/:repoId`, `/mcp/:repoId/ro`) and universal `/mcp` endpoint structure.
- Core path/symlink/traversal guards (`src/security/paths.ts`) and admin auth (`adminLocalOnly`).
- `withFileLock` mutex (`src/store/file-lock.ts`) and shared `executeFsManage`.
- `GitService` (`simple-git`), `GitApprovalQueue`, Worktrees, and `@pierre/diffs` editor integration.

---

## 4. Ordered Implementation Work Packages (CI First)

| WP | Title | Exact Files Affected | Deliverables |
| :--- | :--- | :--- | :--- |
| **WP0** | **Automated Windows CI Baseline (Completed & Approved at `749c9ff`)** | `.github/workflows/ci.yml`, `src/security/paths.ts`, `src/repos/registry.ts`, `src/git/validators.ts`, `src/mcp/tools/search.ts`, `src/mcp/tools/media.ts`, `src/mcp/tools/web-debug.ts` | `windows-latest` CI (Bun `1.5.0`) running frozen installs, `check`, `lint`, web `typecheck`, `build:ui`, `bun test` (`190 pass, 0 fail`), and `build:exe` — green on run `#52565054238`. |
| **WP1** | **Deterministic Multi-Repo Routing & Unified MCP Transport (Completed & Approved at `888aef4`)** | `src/http/routes-mcp.ts`, `src/mcp/transport.ts`, `src/mcp/server-factory.ts`, `src/mcp/tools/index.ts`, `src/repos/registry.ts`, `src/http/routes-admin.ts`, `src/http/routes-admin-v2.ts`, `src/http/routes-git-actions.ts`, `src/http/routes-oauth.ts`, `README.md`, `docs/PLAN.md`, `tests/universal-mcp.test.ts`, `tests/tools-catalog.test.ts`, `tests/wp1-routing-sessions.test.ts` | Explicit `arguments.repo` required on all universal repo-scoped calls (even single-repo); zero `activeRepoId` usage in MCP; actionable MCP `isError: true` tool results preserving JSON-RPC `id`; consistent universal catalog with execution-time permissions; single-pass streaming body read; grant-bound (`refreshTokenId`) stateful sessions with endpoint/repo/grant isolation before fingerprint checks, stale session `404` rejection in stateless mode, graceful in-flight draining on config mutations, and SSE abort safety — green on Windows CI `#52582475799` (`203/203` tests) and live Gemini verified. |
| **WP2** | **Reliable Repository-Scoped Steering (Code Approved & Frozen at `2b9c5fc`; Live Acceptance Deferred to Combined WP1–WP4 Gate)** | `src/store/steer.ts`, `src/store/json-store.ts`, `src/mcp/server-factory.ts`, `src/mcp/tools/index.ts`, `src/mcp/tools/*.ts` (13 modules), `src/mcp/tools/steer.ts`, `src/http/routes-admin-v2.ts`, `web/src/lib/steer-state.ts`, `web/src/lib/api/types.ts`, `web/src/pages/RepoWorkspacePage.tsx`, `tests/steer.test.ts`, `tests/steer-delivery.test.ts`, `tests/json-store.test.ts`, `tests/tools-catalog.test.ts` | 3-state `pending`/`shown`/`acked` store, `check_notes(ackIds)` only (`idempotentHint: false`), non-consuming `shown` piggybacking with `structuredContent` preservation & persistence/SSE isolation, typed `ToolRegistrar` (SDK 2.6.0), and 3-state WebUI with stale-repo load guard — green on Windows CI `#52596710661` (`218/218` tests, 2,424 assertions). All WP2 contracts and regression tests remain preserved through WP3B migration. |
| **WP3A** | **SQLite Database Foundation, Durable `config.json` & Independent Recovery Mode (Rev 3.5 — Pending Plan Approval)** | `src/store/db.ts` (new), `src/store/db-schema.ts` (new), `src/store/db-backup.ts` (new), `src/store/fs-durable.ts`, `src/config.ts`, `src/index.ts`, `src/http/routes-health.ts`, `src/http/routes-recovery.ts` (new), `tests/db-foundation.test.ts` (new), `tests/recovery-mode.test.ts` (new) | Single shared `bun:sqlite` connection (`data/gmcp.db`, WAL, `synchronous=FULL`, `foreign_keys=ON`, `busy_timeout=5000`, `PRAGMA user_version` migrations, clean `db.close(false)` shutdown); verified SQLite `3.54.1` (includes WAL-reset fix); minimal atomic `config.json` + validated `.bak` persistence with strict schema validation and corrupt-file preservation across restarts; `VACUUM INTO` validated backup/restore foundation; independent loopback-only Safe Recovery Mode UI (`/admin`, `/health` `503`, `/api/recovery/*`, ephemeral token, `RESTART_EXIT_CODE = 75`) working when `config.json` or `gmcp.db` fails. |
| **WP3B** | **Application Data Migration to `gmcp.db` & Legacy `JsonStore` Removal (Rev 3.5)** | `src/store/migrate-app.ts` (new), `src/repos/registry.ts`, `src/auth/tokens.ts`, `src/auth/oauth.ts`, `src/store/goals.ts`, `src/store/steer.ts`, `src/store/theme.ts` (new), `src/store/ui-state.ts` (new), `src/http/routes-admin.ts`, `src/http/routes-admin-v2.ts`, `src/index.ts`, delete `src/store/json-store.ts`, `tests/migrate-app.test.ts` (new), update existing store tests | Transactional, restart-safe, idempotent migration (`migration_meta` marker `app_data_v1`) of `repos.json`, `tokens.json`, `oauth.json`, `auth_pin.txt`, `goals.json`, `steer.json` (preserving v1→v2 & WP2 3-state semantics), `theme.json`, and `activeRepoId` into normalized `gmcp.db` tables; count/record validation before cutover; legacy files archived to `data/legacy-backup-<ts>/`; remove `JsonStore` (zero dual-write); all WP1 & WP2 contracts and regression tests 100% green. |
| **WP4** | **History Migration (`audit`, `events`, `snapshots`), `VACUUM INTO` WebUI Backup & Windows `synchronous=FULL` Benchmarks (Rev 3.5)** | `src/store/migrate-history.ts` (new), `src/security/audit.ts`, `src/mcp/events.ts`, `src/store/snapshots.ts`, `src/store/db-backup.ts`, `src/http/routes-admin.ts`, `src/http/routes-admin-v2.ts`, `web/src/pages/SettingsPage.tsx`, `web/src/lib/api/types.ts`, `tests/migrate-history.test.ts` (new), `tests/sqlite-perf-backup.test.ts` (new) | Transactional migration (`history_v1`) of `audit.jsonl`/`.1.jsonl`, `events_history.json`, and `snapshots/` into `gmcp.db` with on-demand indexed pagination, batched high-frequency `events` writes, preserved retention limits, and legacy archive; automatic rotating + manual WebUI `VACUUM INTO` backup & validated restore controls; mandatory Windows 11 `synchronous=FULL` benchmark suite (concurrent steering, 5,000 events, audit queries, snapshots, startup, backup). |
| **WP5** | **Shared File Ops, Raw-Byte SHA-256 & Snapshot Parity** | `src/store/file-ops.ts` (new), `src/store/snapshots.ts`, `src/http/routes-admin-v2.ts`, `src/mcp/tools/fs*.ts` | Standardize SHA-256 on raw file bytes; full `withFileLock` read-check-backup-write transaction; require conflict protection on WebUI save & revert with explicit `force: true` override; enforce `pausedWrites`/`allowWrite` + pre-revert backup; `decodeTextFile`/`encodeTextFile` parity; bounded `stat` pool. |
| **WP6** | **Windows Lifecycle, Tunnel Backoff & Curated Settings** | `src/ops/supervisor.ts`, `src/tunnel/watchdog.ts`, `src/config/limits.ts`, `web/src/pages/SettingsPage.tsx` | Windows process-tree kill + port-release wait; bounded exponential backoff tunnel auto-heal; expose curated 8–12 user-facing settings with validation & soft warnings. |
| **WP7** | **Module Split & Dependency Pinning** | `src/http/routes-admin-*.ts`, `web/src/pages/RepoWorkspacePage.tsx`, `web/package.json` | Split `routes-admin-v2.ts` & `RepoWorkspacePage.tsx`; pin `@pierre/diffs` to exact `1.7.3`. |

---

## 5. Regression Tests, Validation & Final Stabilization Gate

### Mandatory Automated Regression Suites
1. **`tests/wp1-routing-sessions.test.ts` (+ updated `tests/universal-mcp.test.ts`, `tests/tools-catalog.test.ts`):** Concurrent operations across 3 repositories through one GMcp instance while WebUI `activeRepoId` switches repeatedly → **0 cross-repo leaks**; explicit `arguments.repo` required even with 1 enabled repo; missing/invalid/disabled/unavailable repo rejection with preserved JSON-RPC `id`; universal tool catalog consistency + execution-time enforcement of `readOnly`, `pausedWrites`, `disabledTools`, and Git policies; chunked oversized body rejected before parsing without `Content-Length`; stateful session grant binding across token refresh + cross-grant rejection; stale session invalidation on repo config/permission/path changes + fresh per-request `requestId`; SSE disconnect/non-buffering and Gemini `2025-11-25` compatibility.
2. **`tests/steer.test.ts` & `tests/steer-delivery.test.ts` (+ `tests/tools-catalog.test.ts`):** All WP2 automated gates passed and frozen at `2b9c5fc` (`218/218` tests, Windows CI `#52596710661`), covering 3-state lifecycle, `ackIds`-only contract, `idempotentHint: false`, non-consuming delivery, `structuredContent` preservation, persistence/SSE failure isolation, strict v1→v2 migration & v2 load validation, and WebUI stale-repo guard. Must remain 100% green after WP3B migrates `SteerStore` to `gmcp.db`.
3. **`tests/db-foundation.test.ts` & `tests/recovery-mode.test.ts` (WP3A):** Verifies embedded SQLite `>= 3.51.3` (`3.54.1`), WAL + `synchronous=FULL` + `foreign_keys=ON` + `busy_timeout=5000`, `PRAGMA user_version` migrations and future-version fail-closed rejection, minimal `config.json` atomic replacement + validated `.bak` refresh + corrupt-file preservation across repeated restarts, `VACUUM INTO` backup integrity validation, and independent loopback-only Safe Recovery Mode (works when `config.json` or `gmcp.db` is corrupt, rejects proxy headers with `404`, blocks MCP/OAuth/tunnel/watchdog, validates restore/reset/restart).
4. **`tests/migrate-app.test.ts` (WP3B):** Verifies transactional, restart-safe, idempotent migration of all 8 application data sources (`repos`, `tokens`, `oauth`, `auth_pin`, `goals`, `steer`, `theme`, `activeRepoId`), preserving IDs, hashed credentials, repo ownership, WP2 steering statuses/overflow, and timestamps; validates counts before cutover; rejects malformed/unsupported legacy files without initializing an empty DB; preserves original legacy files in `data/legacy-backup-<ts>/`; confirms zero `JsonStore` runtime dependency and all WP0–WP2 tests green.
5. **`tests/migrate-history.test.ts` & `tests/sqlite-perf-backup.test.ts` (WP4):** Verifies transactional migration of `audit.jsonl`/`.1.jsonl`, `events_history.json`, and `snapshots/`; indexed on-demand pagination and retention caps; automatic rotating + manual WebUI `VACUUM INTO` backup and validated restore; and Windows 11 `synchronous=FULL` benchmarks (concurrent steering, batched 5,000-event writes, audit queries & daily counts, snapshots, cold startup, and backup latency).
6. **`tests/file-ops-parity.test.ts` (WP5):** Concurrent MCP `fs_edit_file` and WebUI `repoFileSave` on UTF-8, UTF-8-BOM, and UTF-16LE files verify identical raw-byte SHA-256 across MCP, WebUI, and Snapshots; byte-exact encoding/BOM preservation; zero torn writes under full-transaction locking; mandatory `409 SHA_CONFLICT` on stale WebUI save/revert unless explicit `force: true` override is passed; `pausedWrites`/`allowWrite` enforced and pre-revert backup created.
7. **`tests/lifecycle-recovery.test.ts` (WP6):** Tunnel watchdog recovers after >3 consecutive failures via exponential backoff and resets after healthy uptime; Windows process-tree shutdown leaves 0 orphaned child processes.

### Combined WP1–WP4 Live Acceptance Gate (Required Before Formal Closure of WP2, WP3A, WP3B & WP4)
After **WP3A**, **WP3B**, and **WP4** each pass Windows CI and independent code audit, rebuild `gmcp.exe` and restart **once** to execute combined WP1 + WP2 + WP3 + WP4 end-to-end verification:
- **Two Simultaneous Gemini Chats:** Run two concurrent Gemini chats targeting different repositories through the same live GMcp instance while repeatedly switching the WebUI active repository.
- **Routing, Steering, History & Persistence Verification:** Confirm deterministic routing (zero cross-repo leaks), mid-run steering delivery and explicit `ackIds` acknowledgement, on-demand event/audit/snapshot queries, and full state persistence across a clean restart.
- **Isolated Crash & Recovery Verification:** Test `VACUUM INTO` backup/restore, `config.json` corruption, and `gmcp.db` corruption/Safe Recovery Mode exclusively against an **isolated temporary `GMCP_DATA_DIR`**, never production `data/` files.
- Formally close WP2, WP3A, WP3B, and WP4 only after this combined gate passes; then begin WP5 planning.

### Windows Runtime & Cloud MCP Validation (Final Stabilization Gate)
- **Sustained Windows 11 Soak (≥ 4 hours):** Continuous mixed MCP traffic, Live Monitor SSE, WebUI edits, and simulated tunnel drops — verify bounded RSS memory, zero WAL lock errors, zero zombie processes, and automatic tunnel recovery.

### Final Stabilization Gate (Required Before Merge to `master`)
- [x] **WP0** CI workflow green on `windows-latest` before WP1 begins (`749c9ff`, run `#52565054238`), and green after every WP.
- [x] **WP1** completed, audited, CI green (`888aef4`, run `#52582475799`, `203/203` tests), and live Gemini verified.
- [x] **WP2** code completed, audited, frozen, and CI green (`2b9c5fc`, run `#52596710661`, `218/218` tests); live acceptance deferred to combined WP1–WP4 gate.
- [ ] **WP3A, WP3B & WP4** implemented, Windows CI green after each stage, independently audited, Windows `synchronous=FULL` benchmarks recorded, and **Combined WP1–WP4 Live Acceptance Gate** passed.
- [ ] **WP5–WP7** completed and audited.
- [ ] `bun test` passes 100% (all existing + new regression suites) on Windows.
- [ ] 4-hour Windows soak test passed.