# GMcp — Foundation Stabilization Plan (Revision 2)

- **Target Branch:** `feat/git-manager-live-monitor` (base commit `31e5f0c`, relative to `master` at `97e5521`)
- **Status:** Revised plan ready for independent review and implementation approval
- **Scope Policy:** Stabilization defects, durability, multi-repo concurrency, and operational reliability only. New feature expansions are explicitly deferred to post-stabilization work.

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
| **Planning Doc** | `31e5f0c` | Added `docs/NEXT_PHASE_UX_CONFIG_PLAN.md` | Non-code planning doc |

**Branch Strategy:** Implement all stabilization work packages (WP1–WP7) on `feat/git-manager-live-monitor` (or a child branch `stabilize/foundation` cut from `feat/git-manager-live-monitor`) and merge to `master` only after the Final Stabilization Gate passes.

---

## 2. Verified Findings, Code Evidence & Solutions

### F1 (Critical) — Multi-Repository Routing & Silent `activeRepoId` Hijack

- **Code Evidence:** `src/http/routes-mcp.ts:358-451`, `src/http/routes-mcp.ts:166, 472`.
  - Per-repo routes (`/mcp/:repoId`, `/mcp/:repoId/ro`) are deterministic and isolated (`repoKey = ${repoId}:${ro|rw}`).
  - On the universal `/mcp` route (`handleUniversalMcpRequest`), when a tool call omits `arguments.repo` (`:427-438`), GMcp silently falls back to `activeRepo = resolveActiveRepo(allRepos, deps.config.activeRepoId)` (`:424-428`).
  - **Concurrency Defect:** When multiple AI chat threads share a single GMcp instance via `/mcp`, changing the active repository in the WebUI mutates `deps.config.activeRepoId` and silently redirects any concurrent chat's omitted-`repo` tool calls to the wrong repository.
  - **Secondary Defects:** `readUniversalToolRepo` (`:370`) ignores JSON-RPC batch arrays and parses the body via `req.clone()`; `inspectMcpRequestMeta` (`:166, 472`) parses the body a second time; the MCP transport parses it a third time.
- **Deterministic Routing Contract:**
  1. **Per-repo endpoints (`/mcp/:repoId`, `/mcp/:repoId/ro`):** Always bound to `:repoId` regardless of WebUI state.
  2. **Universal `/mcp` — Stateful clients (with `mcp-session-id`):** Allow optional per-session `pinnedRepoId` only when explicitly declared via `X-GMcp-Repo` header or explicit session binding; any explicit `arguments.repo` overrides for that call without mutating global state.
  3. **Universal `/mcp` — Stateless & unbound calls:** Require explicit `arguments.repo` (or `X-GMcp-Repo` header) on **all repo-scoped tools** whenever `enabledRepos.length > 1`. Only `list_repos` (and single-repo instances where `enabledRepos.length === 1`) may omit `repo`.
  4. **Eliminate `activeRepoId` fallback for MCP execution:** WebUI `activeRepoId` is strictly a UI view preference and is **never** consulted by `handleUniversalMcpRequest`. Missing/ambiguous `repo` on a multi-repo server returns a structured JSON-RPC error (`-32602 Invalid params`, listing enabled repo IDs) instead of silently selecting another repository.
  5. **Single JSON-RPC parse:** Parse the HTTP body once per request into a shared `ParsedMcpBody` structure supporting single requests and JSON-RPC batch arrays (rejecting mixed-repo batches on `/mcp` with a clear error).

---

### F2 (High) — MCP Transport Architecture & Official SDK Verification

- **Code & SDK Verification:**
  - Installed SDK: `@modelcontextprotocol/server@2.6.0`.
  - Verified exports: `createMcpHandler`, `WebStandardStreamableHTTPServerTransport`, `PerRequestHTTPServerTransport`, `InMemoryServerEventBus`, `McpServer`, `Server`, `resourceUrlFromServerUrl`.
  - Official documentation:
    - [MCP TypeScript SDK v2 — `createMcpHandler`](https://ts.sdk.modelcontextprotocol.io/v2/api/@modelcontextprotocol/server/server/createMcpHandler.html)
    - [MCP TypeScript SDK v2 — Serving HTTP](https://ts.sdk.modelcontextprotocol.io/v2/serving/http.html)
    - [Cloudflare — Migrate to MCP SDK v2](https://developers.cloudflare.com/agents/model-context-protocol/guides/migrate-to-mcp-sdk-v2/)
- **Compatibility Analysis:**
  - `createMcpHandler` in `@modelcontextprotocol/server@2.6.0` is **stateless-only** (wraps `PerRequestHTTPServerTransport` per POST request and does not manage stateful `mcp-session-id` sessions, idle eviction, or stateful GET SSE streams).
  - `src/mcp/transport.ts:1-420` already uses the official `WebStandardStreamableHTTPServerTransport` for both stateful and stateless requests. Adopting `createMcpHandler` for stateless calls while keeping `WebStandardStreamableHTTPServerTransport` for stateful calls would introduce **two parallel transport implementations** with divergent auth, telemetry, and error handling.
- **Recommended Solution:**
  - **Keep one unified transport implementation** built directly on the official `WebStandardStreamableHTTPServerTransport` in `src/mcp/transport.ts` (avoiding parallel transports).
  - Pass the single pre-parsed JSON-RPC body into `transport.handleRequest(req, { parsedBody })` to eliminate 3x body parsing.
  - Isolate stateful sessions by composite key `(sessionId, repoKey, authPrincipal)` so a session ID can never cross repository or read-only/read-write boundaries.
  - Add graceful shutdown drain (`closeAllSessions()`) on `SIGINT`/`SIGTERM`/restart.

---

### F3 (High) — Agent Steering Targeting, Concurrency & Disconnect Recovery

- **Code Evidence:** `src/store/steer.ts:1-120`, `src/mcp/server-factory.ts:106-144`.
  - `SteerStore` keys queues solely by `repoId` (`repos: Record<string, SteerNote[]>`). Two concurrent chat threads on the same repo race for the same queue; one chat silently steals notes meant for another.
  - `server-factory.ts:113` monkey-patches `server.registerTool` via an unsafe cast.
  - `server-factory.ts:132-143` invokes `drainUnread()` — permanently marking notes `"delivered"` — **before** verifying `result.content` is a valid non-error array and **before** the HTTP response is confirmed received by the client. Any tunnel drop or client timeout permanently loses the steering note.
- **Recommended Solution:**
  1. **Session/Chat Targeting:** Add optional `targetSessionId` (and optional `targetClientId`) to `SteerNote`. Active sessions per repo are surfaced in the WebUI Steer panel so the owner can target a specific chat thread or explicitly choose repo-wide broadcast.
  2. **Two-Phase Delivery with Lease & Explicit Ack (`pending` → `in_flight` → `acked`):**
     - Attaching unread notes to a tool response (or returning them via `check_notes`) transitions notes from `pending` to `in_flight` with a `deliveryToken`, `claimedBySessionId`, and `leaseExpiresAt` (default 120s).
     - Notes transition to `acked` **only** when (a) the same session issues a subsequent tool call (proving the prior response was delivered and processed) or explicitly acknowledges via `check_notes(ackIds: [...])`, and (b) the HTTP response completed without transport error.
     - If the lease expires without acknowledgement (e.g., tunnel disconnect or dropped response), notes automatically return to `pending` for redelivery up to a bounded retry count, with delivery status (`pending` / `in_flight` / `acked` / `expired`) visible in the WebUI.
  3. **Remove Monkey-Patching:** Replace the `server.registerTool` cast in `server-factory.ts:113` with a typed `registerMonitoredTool(server, def, handler)` wrapper helper, verifying `Array.isArray(result.content) && !result.isError` before attaching notes.

---

### F4 (High) — Event History Storage (`data/events_history.json` = 13.6 MB)

- **Code Evidence:** `src/mcp/events.ts:602-677, 951-1056`.
  - `persistAllAndWrite()` (`:1030-1048`) already writes minified `JSON.stringify({ outputs, diffs })`, yet rewrites the entire **13.6 MB** file on every debounced flush (`:1042-1047`), silently swallows write errors (`.catch(() => {})` at `:1045-1046`), loads and parses the full 13.6 MB JSON into RAM on startup (`:957-958`), and silently ignores parse corruption (`:1001-1003`).
- **Storage Trade-Off Comparison (Configuration files remain JSON; comparison applies strictly to Event History):**

| Criterion | Bounded JSON (Current) | Append-Only JSONL | Native `bun:sqlite` (WAL) |
| :--- | :--- | :--- | :--- |
| **Write Cost per Event** | O(N) full 13.6 MB rewrite | O(1) append | **O(1) indexed `INSERT`** |
| **Startup Load & RAM** | Full 13.6 MB parse into RAM | Full file scan unless separate index maintained | **O(1) — queries on demand, minimal RAM** |
| **Retention & Cap Pruning** | Full rewrite on every prune | Requires periodic compaction rewrite | **O(log N) indexed `DELETE`** |
| **Crash Safety** | Atomic rename, high write amplification | Partial trailing line recovery needed | **ACID WAL (`PRAGMA synchronous = NORMAL`)** |
| **Dependencies** | None | None | **None (built-in `bun:sqlite`)** |

- **Selected Solution:** Adopt Bun's native **`bun:sqlite`** ([Bun SQLite Documentation](https://bun.com/docs/runtime/sqlite)) exclusively for `data/events_history.db`:
  - **Schema:** `events(id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, kind TEXT NOT NULL, ts_ms INTEGER NOT NULL, summary_json TEXT NOT NULL, payload_json TEXT, byte_size INTEGER NOT NULL)` with composite index `(repo_id, kind, ts_ms DESC)`.
  - **Pragmas:** `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY;`. Close cleanly with `db.close(false)` on shutdown.
  - **Migration:** One-time automatic import of existing `events_history.json` into `events_history.db`, renaming the legacy file to `events_history.json.migrated`. Keep a lightweight in-memory ring buffer only for live SSE broadcasting.
  - **Benchmark Gate:** Measure bounded JSON vs. JSONL vs. `bun:sqlite` WAL across 5,000 mixed tool/output/diff events (p95 write latency, startup time, RSS delta, bytes written) before cutover.

---

### F5 (High) — JSON Persistence, Atomic Backup & Dual-Corruption Recovery

- **Code Evidence:** `src/store/json-store.ts:39-91, 123-169`, `src/store/fs-durable.ts:1-72`.
  - `persist()` (`:149-156`) executes `rm(.bak)` → `rename(filePath, .bak)` → `rename(tmp, filePath)`. A crash between step 2 and step 3 leaves `filePath` missing on disk.
  - `load()` (`:69`) throws `primaryErr` when **both** primary and `.bak` are corrupt or unreadable, crashing startup with no explicit recovery workflow.
- **Recommended Solution:**
  1. **Zero-Gap Atomic Replacement:**
     - Write serialized JSON to `${filePath}.${pid}.${nonce}.tmp` and `fsync` before closing.
     - Refresh `.bak` by writing/copying the current verified primary to `${filePath}.bak.tmp` → `rename(.bak.tmp, .bak)` (primary stays intact throughout).
     - Atomically replace primary via `rename(tmp, filePath)` (retaining Windows `EPERM`/`EBUSY` retry backoff in `fs-durable.ts`).
  2. **Explicit Recovery Without Silent Data Loss:**
     - **Primary corrupt, `.bak` valid:** Quarantine corrupt primary as `${filePath}.corrupt.<timestamp>`, restore primary from `.bak`, and emit a structured recovery warning.
     - **Both primary and `.bak` corrupt:** Quarantine **both** files (`.corrupt.<timestamp>`), never silently overwrite them with defaults, record a `StoreRecoveryError` in startup health state, and:
       - For non-critical stores (goals, steer): boot in degraded mode with a visible WebUI recovery banner showing quarantined file paths.
       - For critical stores (`config.json`, `repos.json`): boot in **Safe Recovery Mode** (serving only the WebUI recovery screen + health endpoint, blocking MCP mutations) until the owner restores a backup or explicitly confirms reset.

---

### F6 (High) — Shared File Operations, Locking, Encoding, Backup & Restore Parity

- **Code Evidence:** `src/http/routes-admin-v2.ts:343-417, 509-585, 683-771, 978-993`, `src/store/snapshots.ts:27-31, 142-174`, `src/mcp/tools/shared.ts:86-139`.
  - **Confirmed Parity Defects:**
    1. `repoFilePreview` (`routes-admin-v2.ts:402-403`) and `repoFileSave` (`:724-755`) bypass `decodeTextFile()` / `encodeTextFile()`. UTF-16LE/BE files hit the NUL-byte check (`:725`) and fail as "binary"; UTF-8 BOM is stripped on read (`TextDecoder("utf-8")` default `ignoreBOM: false`) and lost on save.
    2. **SHA-256 Mismatch:** `repoFileSave` hashes BOM-stripped UTF-8 (`:728-729`), whereas `SnapshotStore` (`snapshots.ts:30, 157-158`) hashes BOM-preserved text (`ignoreBOM: true`), causing false or missed SHA conflicts between MCP and WebUI.
    3. `repoSnapshotRevert` (`routes-admin-v2.ts:978-993`) omits `repo.pausedWrites` and `repo.allowWrite` checks and calls `snapshots.revert(...)` (`:987`) **without `expectedCurrentSha256`**, silently overwriting concurrent MCP edits.
    4. `SnapshotStore.revert` (`snapshots.ts:142-174`) takes no pre-revert safety backup and always writes UTF-8 (`:167`), discarding original encoding metadata.
    5. `repoFileCreate` (`routes-admin-v2.ts:509-557`) duplicates locking and validation instead of sharing a single service with MCP `fs_write_batch`.
    6. `repoFiles` (`routes-admin-v2.ts:343-364`) runs unthrottled `Promise.all(stat)` on up to 500 entries simultaneously.
- **Recommended Solution:**
  - Extract **`src/store/file-ops.ts`** as the single source of truth for both MCP tools and WebUI routes (`readTextFileSafely`, `writeTextFileSafely`, `createTextFileSafely`, `revertSnapshotSafely`), enforcing:
    - Shared `withFileLock(abs)` across MCP and WebUI.
    - `decodeTextFile` / `encodeTextFile` preserving UTF-8, UTF-8-BOM, UTF-16LE/BE, and EOL.
    - Consistent SHA-256 calculation across preview, save, MCP edit, and snapshot diff/revert.
    - `pausedWrites` / `allowWrite` checks and optional `expectedCurrentSha256` on `repoSnapshotRevert`.
    - Pre-revert backup snapshot before overwriting/deleting on revert, plus storing `encoding` and `hasBom` in `SnapshotRecord`.
  - Cap `repoFiles` `stat` concurrency with a bounded worker pool (16 concurrent ops).

---

### F7 (Medium) — Process Lifecycle, Windows Tree-Kill & Tunnel Auto-Recovery

- **Code Evidence:** `src/ops/supervisor.ts:111`, `src/tunnel/watchdog.ts:34-35, 196-219`.
  - `supervisor.ts:111` calls `activeProc.kill()`, which on Windows does not terminate child/grandchild processes (risking orphaned processes and port `8788` conflicts on restart).
  - `watchdog.ts:34-35, 196-219` enforces `MAX_HEAL_ATTEMPTS = 3`, permanently stopping auto-heal after 3 consecutive failures until manual intervention.
- **Recommended Solution:**
  - Add Windows process-tree termination (`taskkill /PID <pid> /T /F` fallback after graceful stop) and port-release verification in `supervisor.ts`.
  - Replace the 3-attempt permanent stop in `watchdog.ts` with **bounded exponential backoff with jitter** (5s → 15s → 30s → 60s → 300s cap), resetting backoff after 2 minutes of healthy uptime and surfacing retry status in Live Monitor.

---

### F8 (Medium) — Oversized Modules, Version Pinning & Missing CI

- **Code Evidence:**
  - Oversized modules: `src/http/routes-admin-v2.ts` (1,907 LOC), `web/src/pages/RepoWorkspacePage.tsx` (1,513 LOC), `src/mcp/events.ts` (1,058 LOC).
  - `.github/` has 0 workflow files (no automated CI).
  - `web/package.json` uses unpinned `"@pierre/diffs": "^1.7.3"`.
- **Recommended Solution:**
  - Split `routes-admin-v2.ts` into cohesive domain modules (`routes-admin-files.ts`, `routes-admin-snapshots.ts`, `routes-admin-events.ts`, `routes-admin-config.ts`) and split `RepoWorkspacePage.tsx` into focused UI components.
  - Pin `@pierre/diffs` to exact version `1.7.3`.
  - Add `.github/workflows/ci.yml` on `windows-latest` running `bun install --frozen-lockfile`, backend & web TypeScript checks, `bun test`, and frontend build verification.

---

## 3. Scope Separation & Preserved Implementations

### Stabilization vs. Deferred Feature Scope

| Area | In-Scope (Stabilization) | Out-of-Scope (Deferred) |
| :--- | :--- | :--- |
| **Git Policies** | Preserve existing `Allow/Ask/Deny` policy engine & approval queue; fix regression defects | New `run_cmd` git-command parser/interception; new force-push / protected-branch policy toggles |
| **Settings UI** | Expose curated user-facing settings (8–12 high-value controls: event retention days/byte budget, file read/write/edit caps, snapshot count/size caps, session idle timeout, tunnel max backoff) via existing `LIMIT_SPECS` with validation & soft range warnings | Blanket exposure of all 45+ internal constants (gzip thresholds, OAuth code lifetimes, internal sweep intervals, CDP internal timeouts) |
| **Tech Stack** | Keep Bun, TypeScript, React, shadcn/ui, JSON config; use built-in `bun:sqlite` for `events_history` only | No external DB/ORM, no UI redesign, no parallel MCP transport |

### Existing Implementations Kept Unchanged
- Per-repo MCP endpoints (`/mcp/:repoId`, `/mcp/:repoId/ro`).
- Core path/symlink/traversal guards (`src/security/paths.ts`) and admin auth (`adminLocalOnly`).
- `withFileLock` mutex primitive (`src/store/file-lock.ts`) — extended across all WebUI + MCP mutation paths.
- Shared `executeFsManage` for rename/duplicate/delete/mkdir.
- `GitService` (`simple-git`), `GitApprovalQueue`, Worktrees, and `@pierre/diffs` editor integration.

---

## 4. Ordered Implementation Work Packages

| WP | Title | Exact Files Affected | Deliverables |
| :--- | :--- | :--- | :--- |
| **WP1** | **Deterministic Multi-Repo Routing & Unified MCP Transport** | `src/http/routes-mcp.ts`, `src/mcp/transport.ts`, `src/mcp/server-factory.ts` | Eliminate `activeRepoId` fallback on `/mcp`; reject ambiguous repo calls when >1 repo enabled; single JSON-RPC parse (+ batch handling); composite `(sessionId, repoKey, auth)` isolation; graceful shutdown drain. |
| **WP2** | **Targeted Steering & Two-Phase Delivery** | `src/store/steer.ts`, `src/mcp/server-factory.ts`, `src/http/routes-admin-v2.ts`, `web/src/components/` (Steer UI) | Add `targetSessionId` targeting; two-phase `pending`→`in_flight`→`acked` lease & disconnect redelivery; remove `registerTool` monkey-patch; guard `result.content` & `!isError`. |
| **WP3** | **Durable JSON Store & Dual-Corruption Recovery** | `src/store/json-store.ts`, `src/store/fs-durable.ts`, `src/index.ts`, `web/src/pages/` (recovery UI) | Zero-gap atomic write + `.bak` refresh with `fsync`; quarantine corrupt primary & `.bak` without silent wipe; Safe Recovery Mode for critical stores; degraded banner for non-critical stores. |
| **WP4** | **Event History Migration to `bun:sqlite` (WAL)** | `src/mcp/events.ts`, `src/store/events-sqlite.ts` (new), `src/index.ts` | Benchmark JSON vs. JSONL vs. `bun:sqlite`; implement WAL-mode `events_history.db`; one-time migration from `events_history.json`; clean DB close on shutdown. |
| **WP5** | **Shared File Ops, Encoding & Snapshot Parity** | `src/store/file-ops.ts` (new), `src/store/snapshots.ts`, `src/http/routes-admin-v2.ts`, `src/mcp/tools/fs*.ts` | Unify MCP & WebUI read/save/create/revert on shared locking, `decodeTextFile`/`encodeTextFile`, consistent SHA-256, `pausedWrites`/`allowWrite` + `expectedCurrentSha256` on revert, pre-revert backup, bounded `stat` pool. |
| **WP6** | **Windows Lifecycle, Tunnel Backoff & Curated Settings** | `src/ops/supervisor.ts`, `src/tunnel/watchdog.ts`, `src/config/limits.ts`, `web/src/pages/SettingsPage.tsx` | Windows process-tree kill + port-release wait; exponential backoff tunnel auto-heal; expose curated 8–12 user-facing settings with validation & soft warnings. |
| **WP7** | **Module Split, Version Pinning & Windows CI** | `src/http/routes-admin-*.ts`, `web/src/pages/RepoWorkspacePage.tsx`, `web/package.json`, `.github/workflows/ci.yml` (new) | Split `routes-admin-v2.ts` & `RepoWorkspacePage.tsx`; pin `@pierre/diffs`; add GitHub Actions `windows-latest` CI workflow. |

---

## 5. Regression Tests, Validation & Final Stabilization Gate

### Mandatory Automated Regression Suites
1. **`test/multi-repo-concurrency.test.ts`:** 3+ simultaneous simulated chat threads (stateful `/mcp`, stateless `/mcp`, `/mcp/:repoId`) operating across 3 repos while WebUI `activeRepoId` mutates repeatedly → **0 cross-repo leaks**; omitted `repo` on multi-repo `/mcp` returns `-32602`.
2. **`test/steer-delivery.test.ts`:** Two chats on the same repo verify strict session isolation; simulated disconnect / error after `in_flight` claim verifies note is not lost and redelivers after lease expiry/reconnect.
3. **`test/file-ops-parity.test.ts`:** Concurrent MCP `fs_edit_file` and WebUI `repoFileSave` on UTF-8, UTF-8-BOM, and UTF-16LE files verify byte-exact encoding/BOM preservation, zero torn writes, deterministic `409 SHA_CONFLICT`, and safe `repoSnapshotRevert` (`pausedWrites`/`allowWrite`, SHA guard, pre-revert backup).
4. **`test/json-store-recovery.test.ts`:** Simulated mid-write crash, single-file corruption (recovers from `.bak` + quarantines corrupt primary), and dual primary+backup corruption (quarantines both, enters Safe Recovery Mode, zero silent data loss).
5. **`test/events-sqlite.test.ts`:** Measured 5,000-event benchmark (`bun:sqlite` WAL p95 write `< 5 ms`, startup `< 50 ms`, RSS delta `< 25 MB`) plus verified legacy `events_history.json` migration.
6. **`test/lifecycle-recovery.test.ts`:** Tunnel watchdog recovers after >3 consecutive failures via exponential backoff and resets after healthy uptime; Windows process-tree shutdown leaves 0 orphaned child processes.

### Windows Runtime & Cloud MCP Validation
- **Live Multi-Chat Cloud Test:** Two simultaneous cloud AI chats targeting different repos over the live tunnel while switching WebUI active repo — verify zero misrouted calls and accurate steering isolation.
- **Sustained Windows 11 Soak (≥ 4 hours):** Continuous mixed MCP traffic, Live Monitor SSE, WebUI edits, and simulated tunnel drops — verify bounded RSS memory, zero WAL lock errors, zero zombie processes, and automatic tunnel recovery.

### Final Stabilization Gate (Required Before Merge to `master`)
- [ ] WP1–WP7 completed and reviewed.
- [ ] `bun test` passes 100% (existing 188 tests + all 6 new suites) on Windows.
- [ ] GitHub Actions `windows-latest` CI workflow green (typecheck + tests + web production build).
- [ ] Event history benchmark recorded and meets latency/RAM targets.
- [ ] Live multi-repo/multi-chat tunnel validation and 4-hour Windows soak test passed.
