# GMcp — Foundation Stabilization Plan (Revision 3.4 — WP1 Approved, WP2 Audit Corrections Incorporated)

- **Target Branch:** `feat/git-manager-live-monitor` (WP0 approved at `749c9ff`, CI `#52565054238`; WP1 approved at `888aef4`, CI `#52582475799`; relative to `master` at `97e5521`)
- **Status:** WP0 & WP1 complete and approved (live Gemini verified); WP2 plan updated with binding architecture audit corrections, pending final plan approval before implementation
- **Scope Policy:** Stabilization defects, durability, multi-repo concurrency, and operational reliability only. No new features, new dependencies, unrelated refactoring, or speculative protocol complexity.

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

### F4 (High) — Event History Storage (`data/events_history.json` = 13.6 MB)

- **Code Evidence:** `src/mcp/events.ts:602-677, 951-1056`.
  - `persistAllAndWrite()` (`:1030-1048`) already writes minified JSON, yet rewrites the entire **13.6 MB** file on every flush, silently swallows write errors (`.catch(() => {})` at `:1045-1046`), parses the full 13.6 MB into RAM on startup (`:957-958`), and silently ignores parse corruption (`:1001-1003`).
- **Storage Comparison (Configuration stays JSON; comparison applies strictly to Event History):**

| Criterion | Bounded JSON (Current) | Append-Only JSONL | Native `bun:sqlite` (WAL) |
| :--- | :--- | :--- | :--- |
| **Write Cost per Event** | O(N) full 13.6 MB rewrite | O(1) append | **O(1) indexed `INSERT`** |
| **Startup Load & RAM** | Full 13.6 MB parse into RAM | Full file scan unless separate index maintained | **O(1) — queries on demand, minimal RAM** |
| **Retention & Cap Pruning** | Full rewrite on every prune | Requires periodic compaction rewrite | **O(log N) indexed `DELETE`** |
| **Crash Safety** | Atomic rename, high write amplification | Partial trailing line recovery needed | **ACID WAL (`PRAGMA synchronous = NORMAL`)** |
| **Dependencies** | None | None | **None (built-in `bun:sqlite`)** |

- **Selected Solution (Subject to Benchmark Gate):**
  - Use Bun's native **`bun:sqlite`** ([Bun SQLite Documentation](https://bun.com/docs/runtime/sqlite)) exclusively for `data/events_history.db`:
    - Schema: `events(id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, kind TEXT NOT NULL, ts_ms INTEGER NOT NULL, summary_json TEXT NOT NULL, payload_json TEXT, byte_size INTEGER NOT NULL)` with composite index `(repo_id, kind, ts_ms DESC)`.
    - Pragmas: `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY;`. Clean close via `db.close(false)` on shutdown.
    - One-time automatic migration from `events_history.json` (renaming legacy file to `events_history.json.migrated`).
  - **Pre-cutover Benchmark Gate:** Measure bounded JSON vs. JSONL vs. `bun:sqlite` WAL on 5,000 mixed events (p95 write latency, startup time, RSS delta, disk bytes written) and verify targets (`p95 < 5 ms`, `startup < 50 ms`, `RSS delta < 25 MB`) before cutover.

---

### F5 (High) — JSON Persistence, Atomic Backup & Dual-Corruption Recovery

- **Code Evidence:** `src/store/json-store.ts:39-91, 123-169`, `src/store/fs-durable.ts:1-72`.
  - `persist()` (`:149-156`) runs `rm(.bak)` → `rename(filePath, .bak)` → `rename(tmp, filePath)`, leaving a crash window where `filePath` is missing on disk.
  - `load()` (`:69`) throws `primaryErr` when both primary and `.bak` are corrupt/unreadable, crashing startup with no explicit recovery flow.
- **Recommended Solution:**
  1. **Zero-Gap Atomic Replacement:** Write to `${filePath}.${pid}.${nonce}.tmp` + `fsync`, refresh `.bak` via copy-to-`.bak.tmp` → `rename(.bak.tmp, .bak)` (keeping primary intact throughout), then atomically `rename(tmp, filePath)` with Windows `EPERM`/`EBUSY` retry backoff.
  2. **Explicit Recovery Without Silent Data Loss:**
     - Primary corrupt, `.bak` valid → quarantine corrupt primary (`.corrupt.<timestamp>`), restore from `.bak`, emit warning.
     - Both primary and `.bak` corrupt → quarantine **both** files, never silently overwrite with defaults; boot non-critical stores in degraded mode with WebUI warning banner, and boot critical stores (`config.json`, `repos.json`) in **Safe Recovery Mode** (WebUI recovery screen + health endpoint only, MCP mutations blocked) until explicitly restored or reset by the owner.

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
| **Tech Stack** | Keep Bun, TypeScript, React, shadcn/ui, JSON config; `bun:sqlite` for `events_history` only | No external DB/ORM, no UI redesign, no parallel MCP transport |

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
| **WP2** | **Reliable Repository-Scoped Steering (Rev 3.4 — Pending Final Plan Approval)** | `src/store/steer.ts`, `src/store/json-store.ts` (snapshot no-op guard), `src/mcp/server-factory.ts`, `src/mcp/tools/index.ts`, `src/mcp/tools/*.ts` (13 modules), `src/mcp/tools/steer.ts`, `src/http/routes-admin-v2.ts`, `web/src/lib/api/types.ts`, `web/src/pages/RepoWorkspacePage.tsx`, `tests/steer.test.ts`, `tests/tools-catalog.test.ts`, `tests/steer-delivery.test.ts` (new) | 3-state `pending`/`shown`/`acked` store with v1→v2 migration preserving every note (`delivered`→`shown`, never `acked`), migration overflow allowed (>20 preserved, new `add()` rejected until `< 20`), unsupported schema preserved (no silent wipe), non-pruning of unacknowledged notes, and exact-snapshot `JsonStore.update()` no-op guard; `check_notes(ackIds)` only (`ackAll` removed), acknowledging only previously `shown` notes in the target repo with harmless repeat ack and `idempotentHint: false`; non-consuming `shown` piggybacking on successful non-synthetic tool results with `structuredContent` preservation, persistence/SSE failure isolation, and no-op write/SSE suppression; typed `ToolRegistrar` verified against SDK 2.6.0; 3-state WebUI with stale-repo response race guard. |
| **WP3** | **Durable JSON Store & Dual-Corruption Recovery** | `src/store/json-store.ts`, `src/store/fs-durable.ts`, `src/index.ts`, `web/src/pages/` (recovery UI) | Zero-gap atomic write + `.bak` refresh with `fsync`; quarantine corrupt primary & `.bak` without silent wipe; Safe Recovery Mode for critical stores; degraded banner for non-critical stores. |
| **WP4** | **Event History Migration to `bun:sqlite` (WAL)** | `src/mcp/events.ts`, `src/store/events-sqlite.ts` (new), `src/index.ts` | Pre-cutover benchmark (JSON vs. JSONL vs. `bun:sqlite` WAL); WAL-mode `events_history.db`; one-time migration from `events_history.json`; clean DB close on shutdown. |
| **WP5** | **Shared File Ops, Raw-Byte SHA-256 & Snapshot Parity** | `src/store/file-ops.ts` (new), `src/store/snapshots.ts`, `src/http/routes-admin-v2.ts`, `src/mcp/tools/fs*.ts` | Standardize SHA-256 on raw file bytes; full `withFileLock` read-check-backup-write transaction; require conflict protection on WebUI save & revert with explicit `force: true` override; enforce `pausedWrites`/`allowWrite` + pre-revert backup; `decodeTextFile`/`encodeTextFile` parity; bounded `stat` pool. |
| **WP6** | **Windows Lifecycle, Tunnel Backoff & Curated Settings** | `src/ops/supervisor.ts`, `src/tunnel/watchdog.ts`, `src/config/limits.ts`, `web/src/pages/SettingsPage.tsx` | Windows process-tree kill + port-release wait; bounded exponential backoff tunnel auto-heal; expose curated 8–12 user-facing settings with validation & soft warnings. |
| **WP7** | **Module Split & Dependency Pinning** | `src/http/routes-admin-*.ts`, `web/src/pages/RepoWorkspacePage.tsx`, `web/package.json` | Split `routes-admin-v2.ts` & `RepoWorkspacePage.tsx`; pin `@pierre/diffs` to exact `1.7.3`. |

---

## 5. Regression Tests, Validation & Final Stabilization Gate

### Mandatory Automated Regression Suites
1. **`tests/wp1-routing-sessions.test.ts` (+ updated `tests/universal-mcp.test.ts`, `tests/tools-catalog.test.ts`):** Concurrent operations across 3 repositories through one GMcp instance while WebUI `activeRepoId` switches repeatedly → **0 cross-repo leaks**; explicit `arguments.repo` required even with 1 enabled repo; missing/invalid/disabled/unavailable repo rejection with preserved JSON-RPC `id`; universal tool catalog consistency + execution-time enforcement of `readOnly`, `pausedWrites`, `disabledTools`, and Git policies; chunked oversized body rejected before parsing without `Content-Length`; stateful session grant binding across token refresh + cross-grant rejection; stale session invalidation on repo config/permission/path changes + fresh per-request `requestId`; SSE disconnect/non-buffering and Gemini `2025-11-25` compatibility.
2. **`tests/steer.test.ts` & `tests/steer-delivery.test.ts` (+ `tests/tools-catalog.test.ts`):** Verifies all WP2 acceptance gates: (1) successful tool responses include repo-specific notes while preserving `content` and `structuredContent`, (2) failed tool responses never consume notes, (3) dropped responses leave notes retrievable, (4) explicit `ackIds`-only contract (`ackAll` absent) acknowledges only previously `shown` notes in the target repo and treats repeated acks as harmless, with `idempotentHint: false`, (5) concurrent ack/add/delivery never loses notes, (6) zero cross-repo leaks, (7) restart preserves unacknowledged notes, (8) v1→v2 migration preserves all notes without false ack, allows migrated overflow >20 while rejecting new additions until `< 20`, and unsupported schema versions never trigger silent replacement with an empty store, (9) persistence and SSE failures preserve successful tool results, and no-op mutations avoid unnecessary JSON writes and SSE notifications, (10) WebUI repository switching ignores delayed steering API responses from a previously selected repo and counts both `pending` + `shown` as unacknowledged, (11) all WP1 routing/permission/session tests and full Windows CI remain green, and (12) live Gemini retrieval & explicit `ackIds` acknowledgement against rebuilt `gmcp.exe` pass before WP2 closure.
3. **`test/file-ops-parity.test.ts`:** Concurrent MCP `fs_edit_file` and WebUI `repoFileSave` on UTF-8, UTF-8-BOM, and UTF-16LE files verify identical raw-byte SHA-256 across MCP, WebUI, and Snapshots; byte-exact encoding/BOM preservation; zero torn writes under full-transaction locking; mandatory `409 SHA_CONFLICT` on stale WebUI save/revert unless explicit `force: true` override is passed; `pausedWrites`/`allowWrite` enforced and pre-revert backup created.
4. **`test/json-store-recovery.test.ts`:** Simulated mid-write crash, single-file corruption (recovers from `.bak` + quarantines corrupt primary), and dual primary+backup corruption (quarantines both, enters Safe Recovery Mode, zero silent data loss).
5. **`test/events-sqlite.test.ts`:** Measured 5,000-event benchmark (`bun:sqlite` WAL p95 write `< 5 ms`, startup `< 50 ms`, RSS delta `< 25 MB`) plus verified legacy `events_history.json` migration.
6. **`test/lifecycle-recovery.test.ts`:** Tunnel watchdog recovers after >3 consecutive failures via exponential backoff and resets after healthy uptime; Windows process-tree shutdown leaves 0 orphaned child processes.

### Windows Runtime & Cloud MCP Validation
- **Live Multi-Chat Cloud Test:** Two simultaneous cloud AI chats targeting different repos over the live tunnel while switching WebUI active repo — verify zero misrouted calls and reliable repo-scoped steering.
- **Sustained Windows 11 Soak (≥ 4 hours):** Continuous mixed MCP traffic, Live Monitor SSE, WebUI edits, and simulated tunnel drops — verify bounded RSS memory, zero WAL lock errors, zero zombie processes, and automatic tunnel recovery.

### Final Stabilization Gate (Required Before Merge to `master`)
- [x] **WP0** CI workflow green on `windows-latest` before WP1 begins (`749c9ff`, run `#52565054238`), and green after every WP.
- [x] **WP1** completed, audited, CI green (`888aef4`, run `#52582475799`, `203/203` tests), and live Gemini verified.
- [ ] **WP2–WP7** completed and audited.
- [ ] `bun test` passes 100% (all existing + new regression suites) on Windows.
- [ ] Event history benchmark recorded and meets latency/RAM targets.
- [ ] Live multi-repo/multi-chat tunnel validation and 4-hour Windows soak test passed.
