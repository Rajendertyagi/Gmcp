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

### F4 & F5 (Critical / High — Consolidated Native SQLite WP3 + WP4)

All WP3 and WP4 storage architecture, schema definitions, pragma settings, single-instance OS locking, migration/cutover rules, backup/restore, independent Safe Recovery Mode, benchmark thresholds, file impact register, packages (`34-A` through `34-E`), and acceptance gates (`G1`–`G12`) have been consolidated into the **single authoritative specification**:

- **[`docs/GMcp_WP3_WP4_SQLite_Plan.md`](./GMcp_WP3_WP4_SQLite_Plan.md)**

Do not maintain or implement conflicting WP3/WP4 details in this document. WP0–WP2 contracts recorded above remain binding; WP5–WP7 remain frozen below.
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

All WP6 Windows process lifecycle (Job Objects via `bun:ffi` + `taskkill` fallback, graceful IPC shutdown & drain ordering, bounded port-release verification without killing unrelated processes, repeated restart/stop idempotency), continuous capped-backoff tunnel auto-recovery (2-minute stable-health reset, epoch cancellation, external provider isolation), curated Settings consolidation (`tier: "common" | "advanced"`), and deterministic acceptance gates (`G1`–`G13`) are specified in the **authoritative WP6 specification**:

- **[`docs/GMcp_WP6_Lifecycle_Recovery_Plan.md`](./GMcp_WP6_Lifecycle_Recovery_Plan.md)**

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
| **Tech Stack** | Keep Bun, TypeScript, React, shadcn/ui; one local `bun:sqlite` DB (`data/gmcp.sqlite`) + minimal bootstrap `data/config.json` (see [`docs/GMcp_WP3_WP4_SQLite_Plan.md`](./GMcp_WP3_WP4_SQLite_Plan.md)) | No external DB/ORM, no new dependencies, no UI redesign, no parallel MCP transport, no permanent dual-write |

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
| **WP3 + WP4** | **Consolidated Native SQLite Storage (Packages 34-A through 34-E — Pending Owner Sign-Off)** | See [`docs/GMcp_WP3_WP4_SQLite_Plan.md`](./GMcp_WP3_WP4_SQLite_Plan.md) Section 10 | Single authoritative plan covering `data/gmcp.sqlite` (`STRICT` schema, `WAL`, `synchronous=FULL`, `app_meta`, `audit_meta`), OS-released `data/.gmcp.lock`, minimal bootstrap `data/config.json`, offline idempotent migration (including one-time audit-derived tool events), `VACUUM INTO` backup/restore, independent Safe Recovery Mode, Windows `synchronous=FULL` benchmarks, and combined WP1–WP4 live acceptance. |
| **WP5** | **Shared File Ops, Raw-Byte SHA-256 & Snapshot Parity (Plan Pending Approval — Do Not Implement Until 34-E Complete)** | See [`docs/GMcp_WP5_File_Ops_Plan.md`](./GMcp_WP5_File_Ops_Plan.md) (authoritative) | Single shared `file-ops.ts`, raw-byte SQLite BLOB snapshots, `savePinned().release()`, strict UTF-8/BOM/UTF-16LE/BE codecs, independent `acquireDbOpLease()` maintenance tracking, unified deadlock-free file+subtree locking, OS-enforced `wx` exclusive create, per-item partial `fs_write_batch` idempotency, mandatory `409 SHA_CONFLICT` with confirmed force override, bounded `stat` pool (16). |
| **WP6** | **Windows Lifecycle, Tunnel Auto-Recovery & Curated Settings (Plan Pending Independent Audit)** | See [`docs/GMcp_WP6_Lifecycle_Recovery_Plan.md`](./GMcp_WP6_Lifecycle_Recovery_Plan.md) (authoritative) | Windows Job Objects (`bun:ffi` `kernel32.dll` + `taskkill` fallback), graceful IPC shutdown & drain ordering, bounded port-release check (never kills unrelated processes), restart/stop idempotency, continuous capped-backoff tunnel recovery (2-min stable-health reset, epoch cancellation, external provider isolation), and 11 curated Settings + collapsible Advanced section (`src/config.ts` `tier` metadata). |
| **WP7** | **Module Split & Dependency Pinning (Revision 4 Plan Pending Independent Approval)** | See [`docs/GMcp_WP7_Modularization_Plan.md`](./GMcp_WP7_Modularization_Plan.md) (authoritative) | Domain-based split of `routes-admin-v2.ts` (8 modules + shared context + `mergeRouteMaps()`, 70 composed paths / 78 handlers), decomposition of `RepoWorkspacePage.tsx` with commit-time multi-repo & intra-repo guards (`FileTree`, `GitPanel`, React 19 `useEffectEvent` SSE), exact `@pierre/diffs` `1.7.3` pin, reproducible CDP & benchmark scripts, binary rollout/rollback runbook, and `G1`–`G13` stabilization closeout. |

---

## 5. Regression Tests, Validation & Final Stabilization Gate

### Mandatory Automated Regression Suites
1. **`tests/wp1-routing-sessions.test.ts` (+ updated `tests/universal-mcp.test.ts`, `tests/tools-catalog.test.ts`):** Concurrent operations across 3 repositories through one GMcp instance while WebUI `activeRepoId` switches repeatedly → **0 cross-repo leaks**; explicit `arguments.repo` required even with 1 enabled repo; missing/invalid/disabled/unavailable repo rejection with preserved JSON-RPC `id`; universal tool catalog consistency + execution-time enforcement of `readOnly`, `pausedWrites`, `disabledTools`, and Git policies; chunked oversized body rejected before parsing without `Content-Length`; stateful session grant binding across token refresh + cross-grant rejection; stale session invalidation on repo config/permission/path changes + fresh per-request `requestId`; SSE disconnect/non-buffering and Gemini `2025-11-25` compatibility.
2. **`tests/steer.test.ts` & `tests/steer-delivery.test.ts` (+ `tests/tools-catalog.test.ts`):** All WP2 automated gates passed and frozen at `2b9c5fc` (`218/218` tests, Windows CI `#52596710661`), covering 3-state lifecycle, `ackIds`-only contract, `idempotentHint: false`, non-consuming delivery, `structuredContent` preservation, persistence/SSE failure isolation, strict v1→v2 migration & v2 load validation, and WebUI stale-repo guard. Must remain 100% green after WP3B migrates `SteerStore` to `gmcp.db`.
3. **WP3 + WP4 SQLite, Migration, Backup, Recovery & Performance Suites (`G1`–`G12`):** Defined exclusively in [`docs/GMcp_WP3_WP4_SQLite_Plan.md`](./GMcp_WP3_WP4_SQLite_Plan.md) Sections 11–13 (`tests/sqlite-storage.test.ts`, `tests/sqlite-migration.test.ts`, `tests/sqlite-recovery.test.ts`, `scripts/bench-storage.ts`, and compiled Windows `gmcp.exe` smoke).
6. **`tests/wp5-file-ops.test.ts` (WP5, Gates `G1`–`G13`):** Defined exclusively in [`docs/GMcp_WP5_File_Ops_Plan.md`](./GMcp_WP5_File_Ops_Plan.md) Section 8 (raw-byte SHA-256 parity across MCP/WebUI/Git diff/snapshots, UTF-8/BOM/UTF-16LE/BE round-trip & malformed rejection, `wx` exclusive create vs `rename` overwrite, per-item partial batch retry idempotency, deadlock-free unified file+subtree locking, independent `acquireDbOpLease()` surviving HTTP/SSE disconnect, `ROLLBACK_CONFLICT`, `409 SHA_CONFLICT`, policy enforcement including `force: true`, and bounded `stat` concurrency).
7. **`tests/lifecycle-recovery.test.ts` (WP6, Gates `G1`–`G13`):** Defined exclusively in [`docs/GMcp_WP6_Lifecycle_Recovery_Plan.md`](./GMcp_WP6_Lifecycle_Recovery_Plan.md) Section 5 (graceful drain ordering, zero orphaned processes via Job Object + `taskkill` fallback, port-release verification & unrelated-process protection, duplicate stop/restart idempotency, >3-failure continuous capped backoff + 2-min stable-health reset, epoch cancellation, external tunnel isolation, maintenance suspend/resume, curated settings validation/persistence, concurrent multi-repo MCP, and isolated Windows compiled `.exe` smoke).
8. **`tests/wp7-route-parity.test.ts` & `tests/wp7-workspace-guards.test.ts` (WP7, Gates `G1`–`G13`):** Defined exclusively in [`docs/GMcp_WP7_Modularization_Plan.md`](./GMcp_WP7_Modularization_Plan.md) Section 8 (70-path / 78-handler Admin V2 parity, `mergeRouteMaps()` duplicate guard, live SQLite getter swap + post-restore SSE reconnection, commit-time multi-repo & intra-repo guards across `FileTree`/`GitPanel`/workspace hooks, streaming `fetch` SSE lifecycle, exact `@pierre/diffs` `1.7.3` pin, reproducible `scripts/wp7-cdp-verify.ts` & `scripts/wp7-bench.ts`, and split isolated soak vs authorized live Gemini acceptance).

### Combined WP1–WP4 Live Acceptance Gate (Required Before Formal Closure of WP2, WP3 & WP4)
Defined exclusively in [`docs/GMcp_WP3_WP4_SQLite_Plan.md`](./GMcp_WP3_WP4_SQLite_Plan.md) Gate `G6` (single rebuild/restart after Package `34-E` audit: two simultaneous Gemini chats targeting different repos while switching WebUI active repo, steering delivery/`ackIds`, persistence across restart, and isolated temp `GMCP_DATA_DIR` recovery verification).

### Windows Runtime & Cloud MCP Validation (Final Stabilization Gate)
- **Sustained Windows 11 Soak (≥ 4 hours):** Continuous mixed MCP traffic, Live Monitor SSE, WebUI edits, and simulated tunnel drops — verify bounded RSS memory, zero WAL lock errors, zero zombie processes, and automatic tunnel recovery.

### Final Stabilization Gate (Required Before Merge to `master`)
- [x] **WP0** CI workflow green on `windows-latest` before WP1 begins (`749c9ff`, run `#52565054238`), and green after every WP.
- [x] **WP1** completed, audited, CI green (`888aef4`, run `#52582475799`, `203/203` tests), and live Gemini verified.
- [x] **WP2** code completed, audited, frozen, and CI green (`2b9c5fc`, run `#52596710661`, `218/218` tests); live acceptance deferred to combined WP1–WP4 gate.
- [ ] **WP3 + WP4 (`34-A`–`34-E`)** implemented per [`docs/GMcp_WP3_WP4_SQLite_Plan.md`](./GMcp_WP3_WP4_SQLite_Plan.md), Windows CI green after each package, independently audited, Windows benchmarks recorded, and **Combined WP1–WP4 Live Acceptance Gate (`G6`)** passed.
- [ ] **WP5–WP7** completed and audited.
- [ ] `bun test` passes 100% (all existing + new regression suites) on Windows.
- [ ] 4-hour Windows soak test passed.