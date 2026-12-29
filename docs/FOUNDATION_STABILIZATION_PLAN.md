# GMcp — Foundation Stabilization Plan (Revision 3)

- **Target Branch:** `feat/git-manager-live-monitor` (base commit `31e5f0c` / plan commit `fa3e7f5`, relative to `master` at `97e5521`)
- **Status:** Revision 3 — incorporates all four final review corrections; ready for final approval
- **Scope Policy:** Stabilization defects, durability, multi-repo concurrency, and operational reliability only. No new features or speculative protocol complexity.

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

### F1 (Critical) — Multi-Repository Routing, Session Independence & Protocol Compliance

- **Code Evidence:** `src/http/routes-mcp.ts:358-451`, `src/http/routes-mcp.ts:166, 472`.
  - Per-repo endpoints (`/mcp/:repoId`, `/mcp/:repoId/ro`) are deterministic and isolated (`repoKey = ${repoId}:${ro|rw}`).
  - On the universal `/mcp` endpoint (`handleUniversalMcpRequest`), when a tool call omits `arguments.repo` (`:427-438`), GMcp silently falls back to `activeRepo = resolveActiveRepo(allRepos, deps.config.activeRepoId)` (`:424-428`). Switching the active repo in the WebUI mutates `deps.config.activeRepoId` and silently redirects concurrent agents' omitted-`repo` calls to the wrong repository.
  - The request body is parsed up to three times (`readUniversalToolRepo` via `req.clone()` at `:370`, `inspectMcpRequestMeta` at `:166, 472`, and inside the MCP transport).
- **Deterministic Routing & Session Contract:**
  1. **Preserve both endpoint styles:** Keep one universal `/mcp` endpoint and the existing repository-specific endpoints (`/mcp/:repoId`, `/mcp/:repoId/ro`).
  2. **Eliminate `activeRepoId` fallback for MCP execution:** WebUI `activeRepoId` is strictly a UI view preference and must **never** be read by `handleUniversalMcpRequest`. On `/mcp`, any repo-scoped tool call that omits `arguments.repo` (and `X-GMcp-Repo` header) when `enabledRepos.length > 1` is rejected with a structured JSON-RPC error (`-32602 Invalid params`, listing enabled repo IDs). Only `list_repos` (and single-repo instances where `enabledRepos.length === 1`) may omit `repo`.
  3. **Decouple session lifecycle from per-call repo routing & chat identity:**
     - **Do not assume an MCP session represents a cloud chat thread** (cloud clients such as Gemini may reconnect, run statelessly, rotate sessions, or reuse transport sessions across turns).
     - On `/mcp/:repoId`, session lifecycle is naturally scoped to that endpoint's `:repoId` + read-only flag + auth principal.
     - On universal `/mcp`, session lifecycle manages transport/protocol state (protocol version, capabilities, SSE stream, idle eviction) independently of per-call repository selection — every repo-scoped call resolves its target repository deterministically from the call's explicit `repo` argument (or `X-GMcp-Repo` header).
  4. **JSON-RPC batching aligned to negotiated protocol version:**
     - Per the [MCP Specification (2025-06-18 Changelog)](https://modelcontextprotocol.io/specification/2025-06-18/changelog), MCP removed JSON-RPC batching starting in `2025-06-18`.
     - Parse the HTTP JSON body once into a shared pre-parsed object. Do **not** implement custom batching behavior; support JSON-RPC batching only where the negotiated protocol version and installed `@modelcontextprotocol/server@2.6.0` SDK explicitly support it, and reject ambiguous/mixed-repo arrays cleanly if an older negotiated client sends one on `/mcp`.

---

### F2 (High) — Unified MCP Transport on Official SDK

- **Code & SDK Verification:**
  - Installed SDK: `@modelcontextprotocol/server@2.6.0`.
  - Verified exports: `createMcpHandler`, `WebStandardStreamableHTTPServerTransport`, `PerRequestHTTPServerTransport`, `InMemoryServerEventBus`, `McpServer`, `Server`, `resourceUrlFromServerUrl`.
  - Official references:
    - [MCP TypeScript SDK v2 — `createMcpHandler`](https://ts.sdk.modelcontextprotocol.io/v2/api/@modelcontextprotocol/server/server/createMcpHandler.html)
    - [MCP TypeScript SDK v2 — Serving HTTP](https://ts.sdk.modelcontextprotocol.io/v2/serving/http.html)
    - [Cloudflare — Migrate to MCP SDK v2](https://developers.cloudflare.com/agents/model-context-protocol/guides/migrate-to-mcp-sdk-v2/)
- **Decision:**
  - `createMcpHandler` in `@modelcontextprotocol/server@2.6.0` is stateless-only (`PerRequestHTTPServerTransport`), whereas GMcp must support both stateful (`mcp-session-id`) and stateless clients without maintaining two parallel transport stacks.
  - **Keep one unified transport layer** built directly on the official `WebStandardStreamableHTTPServerTransport` in `src/mcp/transport.ts`.
  - Pass the single pre-parsed JSON-RPC body into `transport.handleRequest(req, { parsedBody })` (eliminating 3x parsing), enforce auth/endpoint isolation on stateful sessions, and add graceful session drain (`closeAllSessions()`) on shutdown/restart.

---

### F3 (High) — Reliable Repository-Scoped Steering (No Overengineering)

- **Code Evidence:** `src/store/steer.ts:1-120`, `src/mcp/server-factory.ts:106-144`.
  - `server-factory.ts:113` monkey-patches `server.registerTool` via an unsafe cast.
  - `server-factory.ts:132-143` calls `drainUnread()` — permanently marking notes `"delivered"` — **before** verifying `result.content` is a valid non-error array and without any explicit acknowledgement mechanism.
- **Recommended Solution (Baseline Reliability First, Zero Unsupported Protocol Complexity):**
  1. **Keep reliable repository-scoped steering as the baseline:** Do **not** promise chat-level targeting unless/until actual Gemini and other cloud client capabilities (stable client/thread identity across turns) are verified empirically. Document client-capability verification as a pre-check; if clients do not expose a stable chat ID, steering remains cleanly repository-scoped.
  2. **Explicit acknowledgement where supported (no implicit "next tool call" ack):**
     - Remove any implicit acknowledgement assumption based on subsequent tool calls (a later tool call does not prove the previous response was received or processed).
     - `check_notes` returns pending notes with their `id`s and supports explicit acknowledgement (`ackIds` / `ackAll`), leaving notes `pending` until explicitly acknowledged (or expired/cleared by the owner in WebUI).
     - When piggybacking a lightweight notice onto a normal tool response, validate `Array.isArray(result.content) && !result.isError` first, record `lastShownAt` / `shownCount` (status `shown`, **not** permanently consumed/erased), and instruct the agent to call `check_notes` with explicit `ackIds` once handled. This prevents silent note loss on tunnel disconnects without inventing custom transport-level leases.
  3. **Remove monkey-patching:** Replace the `server.registerTool` cast in `server-factory.ts:113` with a typed `registerMonitoredTool(server, def, handler)` wrapper helper.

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
| **WP0** | **Automated Windows CI Baseline (First)** | `.github/workflows/ci.yml` (new) | `windows-latest` CI running `bun install --frozen-lockfile`, backend & web `tsc --noEmit`, `bun test`, and `bun run build:web` on push/PR. |
| **WP1** | **Deterministic Multi-Repo Routing & Unified MCP Transport** | `src/http/routes-mcp.ts`, `src/mcp/transport.ts`, `src/mcp/server-factory.ts` | Keep universal `/mcp` + `/mcp/:repoId`; eliminate `activeRepoId` fallback on `/mcp` (reject ambiguous calls when >1 repo enabled); decouple session lifecycle from per-call repo routing (no chat=session assumption); single JSON-RPC parse compliant with negotiated protocol version (no custom batching on `>= 2025-06-18`); graceful shutdown drain. |
| **WP2** | **Reliable Repository-Scoped Steering** | `src/store/steer.ts`, `src/mcp/server-factory.ts`, `src/mcp/tools/steer.ts`, `web/src/components/` (Steer UI) | Repo-scoped baseline; explicit acknowledgement via `check_notes(ackIds/ackAll)`; remove implicit next-tool-call ack & `registerTool` monkey-patch; validate `result.content` & `!isError` before piggybacking notices; verify real cloud client capabilities before any future targeting. |
| **WP3** | **Durable JSON Store & Dual-Corruption Recovery** | `src/store/json-store.ts`, `src/store/fs-durable.ts`, `src/index.ts`, `web/src/pages/` (recovery UI) | Zero-gap atomic write + `.bak` refresh with `fsync`; quarantine corrupt primary & `.bak` without silent wipe; Safe Recovery Mode for critical stores; degraded banner for non-critical stores. |
| **WP4** | **Event History Migration to `bun:sqlite` (WAL)** | `src/mcp/events.ts`, `src/store/events-sqlite.ts` (new), `src/index.ts` | Pre-cutover benchmark (JSON vs. JSONL vs. `bun:sqlite` WAL); WAL-mode `events_history.db`; one-time migration from `events_history.json`; clean DB close on shutdown. |
| **WP5** | **Shared File Ops, Raw-Byte SHA-256 & Snapshot Parity** | `src/store/file-ops.ts` (new), `src/store/snapshots.ts`, `src/http/routes-admin-v2.ts`, `src/mcp/tools/fs*.ts` | Standardize SHA-256 on raw file bytes; full `withFileLock` read-check-backup-write transaction; require conflict protection on WebUI save & revert with explicit `force: true` override; enforce `pausedWrites`/`allowWrite` + pre-revert backup; `decodeTextFile`/`encodeTextFile` parity; bounded `stat` pool. |
| **WP6** | **Windows Lifecycle, Tunnel Backoff & Curated Settings** | `src/ops/supervisor.ts`, `src/tunnel/watchdog.ts`, `src/config/limits.ts`, `web/src/pages/SettingsPage.tsx` | Windows process-tree kill + port-release wait; bounded exponential backoff tunnel auto-heal; expose curated 8–12 user-facing settings with validation & soft warnings. |
| **WP7** | **Module Split & Dependency Pinning** | `src/http/routes-admin-*.ts`, `web/src/pages/RepoWorkspacePage.tsx`, `web/package.json` | Split `routes-admin-v2.ts` & `RepoWorkspacePage.tsx`; pin `@pierre/diffs` to exact `1.7.3`. |

---

## 5. Regression Tests, Validation & Final Stabilization Gate

### Mandatory Automated Regression Suites
1. **`test/multi-repo-concurrency.test.ts`:** Simultaneous stateful `/mcp`, stateless `/mcp`, and `/mcp/:repoId` clients operating across 3 repos while WebUI `activeRepoId` mutates repeatedly → **0 cross-repo leaks**; omitted `repo` on multi-repo `/mcp` returns `-32602`; session reuse across different explicit `repo` calls routes cleanly per call; protocol `2025-06-18` rejects unsupported batching cleanly.
2. **`test/steer-delivery.test.ts`:** Verifies notes are not silently consumed on tool error or dropped response; explicit `check_notes(ackIds)` transitions notes to `acked`; unacknowledged shown notes remain retrievable until explicitly acknowledged or cleared.
3. **`test/file-ops-parity.test.ts`:** Concurrent MCP `fs_edit_file` and WebUI `repoFileSave` on UTF-8, UTF-8-BOM, and UTF-16LE files verify identical raw-byte SHA-256 across MCP, WebUI, and Snapshots; byte-exact encoding/BOM preservation; zero torn writes under full-transaction locking; mandatory `409 SHA_CONFLICT` on stale WebUI save/revert unless explicit `force: true` override is passed; `pausedWrites`/`allowWrite` enforced and pre-revert backup created.
4. **`test/json-store-recovery.test.ts`:** Simulated mid-write crash, single-file corruption (recovers from `.bak` + quarantines corrupt primary), and dual primary+backup corruption (quarantines both, enters Safe Recovery Mode, zero silent data loss).
5. **`test/events-sqlite.test.ts`:** Measured 5,000-event benchmark (`bun:sqlite` WAL p95 write `< 5 ms`, startup `< 50 ms`, RSS delta `< 25 MB`) plus verified legacy `events_history.json` migration.
6. **`test/lifecycle-recovery.test.ts`:** Tunnel watchdog recovers after >3 consecutive failures via exponential backoff and resets after healthy uptime; Windows process-tree shutdown leaves 0 orphaned child processes.

### Windows Runtime & Cloud MCP Validation
- **Live Multi-Chat Cloud Test:** Two simultaneous cloud AI chats targeting different repos over the live tunnel while switching WebUI active repo — verify zero misrouted calls and reliable repo-scoped steering.
- **Sustained Windows 11 Soak (≥ 4 hours):** Continuous mixed MCP traffic, Live Monitor SSE, WebUI edits, and simulated tunnel drops — verify bounded RSS memory, zero WAL lock errors, zero zombie processes, and automatic tunnel recovery.

### Final Stabilization Gate (Required Before Merge to `master`)
- [ ] **WP0** CI workflow green on `windows-latest` before WP1 begins, and green after every WP.
- [ ] **WP1–WP7** completed and audited.
- [ ] `bun test` passes 100% (existing 188 tests + all 6 new regression suites) on Windows.
- [ ] Event history benchmark recorded and meets latency/RAM targets.
- [ ] Live multi-repo/multi-chat tunnel validation and 4-hour Windows soak test passed.
