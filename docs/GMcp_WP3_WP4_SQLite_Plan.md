# GMcp — Consolidated WP3 + WP4: Native SQLite Foundation (Audited & Verified)

**Status:** Authoritative WP3 + WP4 specification (`docs/FOUNDATION_STABILIZATION_PLAN.md` defers to this document). **Package 34-A** (`43ea560`) and **Package 34-B** (`e22192d`, Windows CI `#52680211455` green, `263/263` tests) are complete and independently audited. **Package 34-C** specification updated below with binding plan-audit requirements; stopped for independent plan sign-off before 34-C implementation.
**Baseline:** `Rajendertyagi/Gmcp`, branch `feat/git-manager-live-monitor`, frozen WP2 baseline `2b9c5fc950f1ecffe0384f860b6db9a6f1018698`, Package 34-A approved baseline `43ea5604fa9b03d0f32c27ecf0bff4d72bda4035`, Package 34-B approved baseline `e22192d929065f3f0b3e3fec0c0f0f39530d5ef5`.
**Scope:** Replace persistent JSON/JSONL/text application stores and activity history with native `bun:sqlite`; retain minimal bootstrap `config.json` (+ `config.json.bak`). Supersedes original WP3/WP4 storage choices. WP1/WP2 behavior remains binding. WP5–WP7 remain frozen.

---

## 1. Decision and rationale

Use one local SQLite database (`data/gmcp.sqlite`), one owning server process, one shared database connection, and cached prepared statements. No ORM, migration framework, external SQLite package, database service, permanent JSON mirror, or worker pool. Existing store classes remain domain interfaces, not a generic database abstraction. SQLite transactions replace whole-document cloning and rewriting (on the live Windows 11 instance, `data/events_history.json` is already **15.9 MB** and `data/audit.jsonl` is **2.41 MB**, rewritten/appended separately with a primary-file gap during JSON `.bak` rotation).

### Storage boundary (verified against codebase)

| Data | Authoritative storage | Codebase verification |
| --- | --- | --- |
| Listener/bootstrap configuration (`schemaVersion`, `bindHost`, `port`) | `data/config.json` | `src/config.ts:324–415` |
| Runtime settings, limits, tool/Git policies, `publicBaseUrl`, UI `activeRepoId` | SQLite `settings` | 15 non-bootstrap `AppConfig` fields (`src/config.ts:328–342`, `src/index.ts:115`) |
| Persistent secrets (`adminToken`, static OAuth `auth_pin`) | SQLite `app_secrets` | `src/auth/tokens.ts:48`, `src/auth/oauth.ts:330–345` (`data/auth_pin.txt`) |
| Repository registry and per-repo policies | SQLite `repositories` | `src/repos/registry.ts:13–28` |
| Goals and steering notes | SQLite `goals`, `steer_notes` | `src/store/goals.ts:6–26`, `src/store/steer.ts` |
| OAuth clients, refresh grants, access tokens | SQLite `oauth_clients`, `oauth_refresh_tokens`, `oauth_access_tokens` | `src/auth/oauth.ts:9–21`, `src/auth/tokens.ts:29–51` |
| Tool calls, outputs, diffs, audit history | SQLite `events`, `audit_events` | `src/mcp/events.ts`, `src/security/audit.ts` |
| Custom theme override | SQLite `theme` | `src/http/routes-admin-v2.ts:1804` (`data/theme.json`) |
| Pre-edit snapshots (single file per snapshot) | SQLite `snapshots` (metadata + `BLOB`) | `src/store/snapshots.ts:8–29` (`data/snapshots/<repoId>/*.json`) |
| Ephemeral PKCE auth codes & 2-min pairing codes | **Memory only** (no table) | Verified `Map`s in `src/auth/oauth.ts:159–160` |
| Git approval queue (`pending`, `inFlight`, `history`) | **Memory only** (no table) | Verified in-memory in `src/git/approvals.ts:34–36` |
| Workspace Preview panel state (`panelByRepo`) | **Memory only** (no table) | Verified in-memory `Map` in `src/mcp/events.ts:296` |
| Active requests, SSE subscribers, process handles, live MCP sessions | **Memory only** (never resurrect) | `src/mcp/transport.ts`, `src/mcp/tools/cmd.ts` |
| Emergency crash logs (`crash.log`, `crash.log.1`) | Ordinary files in `data/` | `src/ops/supervisor.ts:10–55` (synchronous append outside DB) |
| User repositories, generated media, exports, executable, tunnel-owned files | Filesystem, not database | Repo trees, `gmcp.exe`, Tailscale state |

Do not introduce persistence for currently ephemeral state merely to fill a table. Browser `localStorage` (`web/src/lib/theme.tsx`, `web/src/lib/theme-override.ts`) remains a disposable presentation cache. No app-owned mutable JSON, JSONL, or secret text store survives cutover except `data/config.json`.

---

## 2. Verified runtime & repository evidence

### Live Windows 11 Bun `1.5.0` / SQLite `3.54.1` probe results
- **Runtime:** `Bun.version = "1.5.0"`, `process.platform = "win32"`.
- **Embedded SQLite:** `SELECT sqlite_version()` = **`3.54.1`**. Official SQLite release notes confirm the WAL-reset corruption bug affected `3.7.0`–`3.51.2` and was fixed in `3.51.3` / `3.52.0` / `3.53.0`; `3.54.1` includes the fix.
- **Constructor & strictness:** `new Database(path, { create: false, strict: true })` throws `SQLiteError: unable to open database file` when missing and opens cleanly when present.
- **Pragmas verified & read back:** `foreign_keys = 1`, `journal_mode = "wal"`, `synchronous = 2` (`FULL`), `busy_timeout`, `wal_autocheckpoint = 1000`, `cache_size = -8192`, `user_version = 1`.
- **DDL & transaction APIs verified:** `STRICT` tables enforce types (`strictRejectedWrongType: true`), `CHECK(json_valid(...))` works, `db.transaction(fn).immediate()` exists and commits cleanly, `BLOB` distinguishes `NULL` (absent) from `new Uint8Array([])` (`typeof = 'blob'`, `length = 0`).
- **Backup & lifecycle verified:** `VACUUM INTO ?` with bound path succeeds, independent readonly `PRAGMA integrity_check` returns `"ok"`, `PRAGMA foreign_key_check` returns `[]`, `PRAGMA wal_checkpoint(PASSIVE)` and `TRUNCATE` succeed, and `db.close(true)` releases handles cleanly on Windows 11.

### Live `data/` directory & UI contracts verified
- Live `data/` contains: `events_history.json` (`15,897,508` bytes), `audit.jsonl` (`2,411,386` bytes), `auth_pin.txt` (`46` bytes), `config.json`, `repos.json`, `tokens.json`, `oauth.json`, `goals.json`, `theme.json` (each with `.bak`), and `snapshots/` (`200` JSON files across `gmcp`, `gmcptest`, `rtwiki`, `screenlayoutrust` — confirming orphaned removed-repo snapshots exist on disk). `steer.json` is absent on disk, confirming missing optional files must be distinguished from corrupt files.
- UI contracts preserved: `ActivityPage` (`/api/admin/activity`, `/api/admin/logs`, `/api/admin/events/page`, `/api/admin/events/detail`, audit rotation), `ReposPage` (`activeRepoId` UI preference + token revocation on disable/remove), `ThemePage` (remove `data/theme.json` wording), `ClientsAuthPage` + `routes-oauth.ts` (update `data/auth_pin.txt` wording), `RepoWorkspacePage` (SSE snapshots, summaries, cursor pagination, on-demand output/diff detail).

---

## 3. Target layout & single-instance locking

```text
data/
  .gmcp.lock            # Exclusive data-directory process lock (PID + metadata)
  config.json           # Minimal bootstrap listener config only
  config.json.bak       # Validated bootstrap backup
  gmcp.sqlite           # Sole authoritative application & history database
  gmcp.sqlite-wal       # SQLite-managed WAL sidecar (when present)
  gmcp.sqlite-shm       # SQLite-managed SHM sidecar (when present)
  crash.log             # Emergency supervisor crash log (+ crash.log.1)
  backups/              # Verified generation directories (DB + config + manifest)
  migration-archive/    # Immutable original legacy inputs + SHA-256 manifest
```

### Data-directory exclusive lock (fixes current single-instance gap)
- Currently `src/index.ts:31–73` only probes `http://<host>:<port>/health`. That does **not** prevent a second writer pointing at the same `GMCP_DATA_DIR` on a different `GMCP_PORT`, nor does it guard offline migration, backup restore, or recovery mode before HTTP binds.
- Acquire a **race-safe, OS-released exclusive lock** on `data/.gmcp.lock` **before** migration, DB open, backup/restore, or HTTP startup. On Windows (live-verified on Bun `1.5.0`), open `data/.gmcp.lock` via `bun:ffi` `kernel32.dll` `CreateFileW(path, GENERIC_READ | GENERIC_WRITE, 0 /* dwShareMode = 0, exclusive */, NULL, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL)` and hold the handle open for the entire process lifetime; concurrent openers fail immediately with `INVALID_HANDLE_VALUE` / `GetLastError() = 32` (`ERROR_SHARING_VIOLATION`), and the Windows kernel releases the lock automatically on `CloseHandle` or process crash (zero stale-PID file unlink races; POSIX fallback uses `flock(LOCK_EX | LOCK_NB)` on non-Windows). Keep the `/health` probe only for the convenience UX of opening `/admin` in the browser when the same port is already serving.
- Require local disk (not SMB/NFS or live cloud-synced folders). Never delete `-wal`/`-shm` manually to repair a database.

### Bootstrap `config.json` vs. SQLite `settings` mapping (`src/config.ts:324–415`)

Bootstrap `config.json` holds **only** settings needed before opening SQLite (default port is **`8788`**, not `8768`):

```json
{"schemaVersion": 1, "bindHost": "127.0.0.1", "port": 8788}
```

| Field / Env | Storage | Default | Restart required? | Notes |
| --- | --- | --- | --- | --- |
| `schemaVersion` | `config.json` | `1` | N/A | Reject unknown versions |
| `bindHost` (`GMCP_BIND_HOST`) | `config.json` | `"127.0.0.1"` | Yes | Env override in memory only |
| `port` (`GMCP_PORT`) | `config.json` | `8788` | Yes | Env override in memory only (`1..65535`) |
| `publicBaseUrl` (`GMCP_PUBLIC_BASE_URL`) | SQLite `settings` | `""` | No (live) | Update `src/index.ts:115` Tailscale auto-heal write to use DB `settings` |
| `activeRepoId` | SQLite `settings` | `""` | No (live) | UI preference only (never affects MCP routing) |
| `tailscaleHttpsPort`, `autoStartTailscaleFunnel` | SQLite `settings` | `443`, `false` | Tunnel restart / live | Persisted in `settings` |
| `adminLocalOnly`, `defaultProfile`, `mcpTransportMode`, `localAuthMode` | SQLite `settings` | `true`, `"standard"`, `"stateless"`, `"loopback_open"` | Live (per existing semantics) | Persisted in `settings` |
| `allowedRedirectHosts`, `allowedCorsOrigins`, `blockedCommandPatterns`, `disabledTools`, `allowEditsWithoutBackup` | SQLite `settings` | Existing `DEFAULT_CONFIG` values | Live | Preserve `DEFAULT_ALLOWED_REDIRECT_HOSTS` merge on load |
| `limits` (17 keys in `LIMIT_SPECS`), `gitPolicy` | SQLite `settings` | Existing `DEFAULT_LIMITS` / `gitPolicySchema` | Per `LIMIT_SPECS.applies` | Clamping only on Settings PATCH (`clampLimitsPatch`), never on load |
| `GMCP_DATA_DIR`, `GMCP_SUPERVISED`, `GMCP_NO_SUPERVISOR`, `GMCP_TAILSCALE_BIN`, `GMCP_CHROME_BIN`, `GMCP_OBSCURA_BIN`, `GMCP_WEB_DEBUG_LOCAL_ONLY` | Process env only | N/A | N/A | Never written to disk |

- Preserve the existing admin config DTO by composing bootstrap `config.json` + DB `settings`.
- Reject mixed bootstrap + runtime mutations only when **changed** bootstrap fields (`bindHost`/`port`) and **changed** runtime fields are combined in a single request (`web/src/pages/SettingsPage.tsx:264–282` currently submits `bindHost` and `port` on every save); treat unchanged bootstrap values as no-ops on `POST /api/admin/config`, and update `SettingsPage.tsx` to send only changed fields or split listener settings into a dedicated save action. Never pretend filesystem and SQLite writes share a transaction.
- Bootstrap updates use `fs-durable.ts`: same-directory unique temp, fsync, close, atomic validated `.bak` refresh without removing primary first, and bounded Windows retry. Invalid primary → validate `.bak` and report recovery; both invalid → local recovery mode only, never silent defaults. **Fresh-install detection:** treat `data/` as a fresh installation **only** when **zero** installation artifacts exist (`gmcp.sqlite`, `-wal`, `-shm`, `config.json`/`.bak`, `backups/`, `migration-archive/`, `crash.log`/`.1`, any maintenance/restore journal, or any legacy JSON/JSONL/text/snapshot store). If any artifact exists while `gmcp.sqlite` is missing (and no unmigrated legacy-only install is being migrated), enter Safe Recovery Mode — never silently initialize an empty database.

---

## 4. Database contract

Open existing installations with `new Database(path, { create: false, strict: true })`; pass `create: true` only during approved fresh initialization or staged migration. Configure every connection before any transaction:

```sql
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA busy_timeout = 500;
PRAGMA wal_autocheckpoint = 1000;
PRAGMA cache_size = -8192;
PRAGMA temp_store = MEMORY;
PRAGMA journal_size_limit = 67108864;
PRAGMA mmap_size = 0;
PRAGMA optimize = 0x10002;
```

- **Why `bun:sqlite` (not `Bun.SQL`):** `bun:sqlite` gives synchronous cached prepared statements (`db.query()`), synchronous `db.transaction(fn).immediate()`, `strict: true`, `using` disposal, `db.close(true)`, and `db.fileControl(...)` with zero async interleaving inside transactions.
- **Verified Windows 11 Bun `1.5.0` / SQLite `3.54.1` durability & performance settings:**
  - `busy_timeout = 500` (500 ms, benchmarked up to 1000 ms if needed) keeps synchronous SQLite waits short on Bun's single-threaded event loop so transient Windows Defender/AV or checkpoint contention never freezes all active chats for 5 seconds; longer contention uses bounded async-friendly retry outside the transaction.
  - `temp_store = MEMORY` keeps sort/group/retention temp B-trees in RAM instead of spawning temp files on Windows SSD.
  - `journal_size_limit = 67108864` (64 MB) caps the `-wal`/journal file size **after a full checkpoint/reset** (it is **not** a hard limit on active WAL growth during sustained writes or open read transactions).
  - `mmap_size = 0` keeps memory-mapped DB I/O disabled on Windows so OS section mappings never trigger `EPERM`/`EBUSY` during backup restore or file replacement.
  - `PRAGMA optimize = 0x10002` on open and `PRAGMA optimize` on clean close/periodic maintenance keep query-planner index statistics fresh at near-zero cost.
  - Call `db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0)` after enabling WAL so `-wal`/`-shm` sidecars are removed on clean `db.close(true)` and never linger before restore or maintenance.
  - Hook Bun 1.4+'s `process.on("memoryPressure", () => db.exec("PRAGMA shrink_memory;"))` to shed page cache cleanly under OS memory pressure.
- Read back effective pragma values after setting them; fail startup if `journal_mode !== 'wal'`, `synchronous !== 2`, or `foreign_keys !== 1`.
- `synchronous = FULL` is mandatory for committed critical-state durability. Benchmark `FULL` before considering any relaxation; no downgrade without explicit owner approval.
- Use `db.query()` for cached prepared statements, bound parameters, and `db.transaction(fn).immediate()` for all read-modify-write paths. Transaction callbacks must be strictly synchronous (no `await`, filesystem IO, network, SSE, or user callbacks inside transactions).
- Publish in-memory/SSE state and invalidate affected MCP sessions only **after** commit succeeds. Do **not** use `bun:sqlite` `onInsert`/`onUpdate`/`onDelete` hooks to emit SSE (they fire pre-commit and would leak rolled-back state).
- Handle `SQLITE_BUSY` with bounded retry outside the transaction only for safely retryable operations; never blindly replay external side effects. `SQLITE_FULL` / `IOERR` / `CORRUPT` enter explicit degraded/recovery handling. Preserve original tool outcome when noncritical telemetry fails; critical state changes fail visibly.
- Use TypeScript `using` disposal (`using checkDb = new Database(..., { readonly: true, strict: true })`) for short-lived backup/migration verification connections so Windows handles never leak on exceptions.
- Close the primary DB with `PRAGMA optimize;` followed by `db.close(true)` only after draining accepted operations (`db.close(true)` **finalizes every outstanding statement**, releases the connection immediately, and throws only if SQLite reports an error while closing). Run `PRAGMA wal_checkpoint(PASSIVE)` periodically if needed; `TRUNCATE` only at controlled idle/maintenance boundaries (and always immediately after any in-place maintenance `VACUUM;`). Inspect checkpoint return `{ busy, log, checkpointed }` and never spin on busy.

---

## 5. Schema v1 (`STRICT`, verified against domain types)

Use `PRAGMA user_version = 1` set inside the same transaction as DDL, **plus** a persistent database identity/initialization marker in `app_meta` (e.g., `app_id = 'gmcp'`, `schema_version = 1`, `initialized_ms`, `db_instance_id`). Validate database identity, `user_version`, required tables, and initialization marker **before** modifying any database. Reject `user_version > 1` or mismatched identity without mutation. All tables use `STRICT`. Operational/historical tables index `repo_id` **without** `ON DELETE CASCADE` against `repositories(id)` so removed-repo history (e.g., `gmcptest` snapshots) migrates cleanly and is never silently wiped on repo removal.

```sql
CREATE TABLE app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL CHECK(json_valid(value_json))
) STRICT;

CREATE TABLE app_secrets (
  key TEXT PRIMARY KEY CHECK(key IN ('admin_token', 'auth_pin')),
  value TEXT NOT NULL CHECK(length(value) > 0),
  updated_ms INTEGER NOT NULL CHECK(updated_ms >= 0)
) STRICT;

CREATE TABLE repositories (
  id TEXT PRIMARY KEY,
  sort_order INTEGER NOT NULL DEFAULT 0,
  record_json TEXT NOT NULL CHECK(json_valid(record_json))
) STRICT;
CREATE INDEX repositories_sort ON repositories(sort_order, id);

CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,
  created_ms INTEGER NOT NULL CHECK(created_ms >= 0),
  authorized_ms INTEGER,
  record_json TEXT NOT NULL CHECK(json_valid(record_json))
) STRICT;

CREATE TABLE oauth_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  client_id TEXT,
  repo_id TEXT,
  read_only INTEGER NOT NULL CHECK(read_only IN (0, 1)),
  expires_ms INTEGER NOT NULL CHECK(expires_ms >= 0),
  record_json TEXT NOT NULL CHECK(json_valid(record_json))
) STRICT;
CREATE INDEX oauth_refresh_repo ON oauth_refresh_tokens(repo_id);
CREATE INDEX oauth_refresh_expires ON oauth_refresh_tokens(expires_ms);

CREATE TABLE oauth_access_tokens (
  token_hash TEXT PRIMARY KEY,
  refresh_token_id TEXT NOT NULL,
  client_id TEXT,
  repo_id TEXT,
  read_only INTEGER NOT NULL CHECK(read_only IN (0, 1)),
  expires_ms INTEGER NOT NULL CHECK(expires_ms >= 0),
  record_json TEXT NOT NULL CHECK(json_valid(record_json))
) STRICT;
CREATE INDEX oauth_access_refresh ON oauth_access_tokens(refresh_token_id);
CREATE INDEX oauth_access_repo ON oauth_access_tokens(repo_id);
CREATE INDEX oauth_access_expires ON oauth_access_tokens(expires_ms);

CREATE TABLE goals (
  repo_id TEXT NOT NULL,
  id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open', 'completed')),
  updated_ms INTEGER NOT NULL CHECK(updated_ms >= 0),
  record_json TEXT NOT NULL CHECK(json_valid(record_json)),
  PRIMARY KEY (repo_id, id)
) STRICT;
CREATE INDEX goals_repo_seq ON goals(repo_id, seq);
CREATE INDEX goals_repo_status_seq ON goals(repo_id, status, seq);

CREATE TABLE steer_notes (
  repo_id TEXT NOT NULL,
  id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'shown', 'acked')),
  created_at TEXT NOT NULL,
  created_ms INTEGER NOT NULL CHECK(created_ms >= 0),
  last_shown_at TEXT,
  shown_count INTEGER NOT NULL CHECK(shown_count >= 0),
  last_shown_via TEXT,
  acked_at TEXT,
  PRIMARY KEY (repo_id, id)
) STRICT;
CREATE INDEX steer_repo_status ON steer_notes(repo_id, status, seq, id);
CREATE INDEX steer_repo_seq ON steer_notes(repo_id, seq);

CREATE TABLE events (
  kind TEXT NOT NULL CHECK(kind IN ('tool', 'output', 'diff')),
  id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  ts_ms INTEGER NOT NULL CHECK(ts_ms >= 0),
  summary_json TEXT NOT NULL CHECK(json_valid(summary_json)),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  byte_size INTEGER NOT NULL CHECK(byte_size >= 0),
  PRIMARY KEY (kind, id)
) STRICT;
CREATE INDEX events_repo_kind_time ON events(repo_id, kind, ts_ms DESC, id DESC);
CREATE INDEX events_kind_time ON events(kind, ts_ms DESC, id DESC);
CREATE INDEX events_retention ON events(ts_ms, id, kind);

CREATE TABLE audit_meta (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  current_generation INTEGER NOT NULL CHECK(current_generation >= 0)
) STRICT;

CREATE TABLE audit_events (
  seq INTEGER PRIMARY KEY,
  generation INTEGER NOT NULL CHECK(generation >= 0),
  repo_id TEXT,
  ts_ms INTEGER NOT NULL CHECK(ts_ms >= 0),
  tool TEXT,
  ok INTEGER CHECK(ok IN (0, 1)),
  record_json TEXT NOT NULL CHECK(json_valid(record_json)),
  byte_size INTEGER NOT NULL CHECK(byte_size >= 0)
) STRICT;
CREATE INDEX audit_generation_time ON audit_events(generation, ts_ms DESC, seq DESC);
CREATE INDEX audit_repo_time ON audit_events(repo_id, generation, ts_ms DESC, seq DESC);

CREATE TABLE snapshots (
  repo_id TEXT NOT NULL,
  id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  existed INTEGER NOT NULL CHECK(existed IN (0, 1)),
  created_ms INTEGER NOT NULL CHECK(created_ms >= 0),
  metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json)),
  content BLOB,
  PRIMARY KEY (repo_id, id),
  CHECK((existed = 0 AND content IS NULL) OR (existed = 1 AND content IS NOT NULL))
) STRICT;
CREATE INDEX snapshots_repo_time ON snapshots(repo_id, created_ms DESC, id DESC);
CREATE INDEX snapshots_repo_path_time ON snapshots(repo_id, rel_path, created_ms DESC, id DESC);

CREATE TABLE theme (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  record_json TEXT NOT NULL CHECK(json_valid(record_json))
) STRICT;

CREATE TABLE migration_manifest (
  source_path TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK(byte_size >= 0),
  record_count INTEGER NOT NULL CHECK(record_count >= 0)
) STRICT;
```

### Verified schema decisions
- **Auth:** `oauth_codes` is intentionally omitted because `src/auth/oauth.ts:159–160` holds PKCE auth codes and 2-minute pairing codes in memory only. `oauth_access_tokens` and `oauth_refresh_tokens` preserve SHA-256 token hashes (`token_hash`), nullable universal `repo_id`, `read_only`, `expires_ms`, and `refresh_token_id` linkage. Legacy unhashed keys in `tokens.json` (if any) are hashed via the existing SHA-256 rule during migration. **Client deletion** (`OAuthStore.removeClient()`, `src/auth/oauth.ts:260–274`) must execute client row deletion and revocation of all associated `oauth_access_tokens` / `oauth_refresh_tokens` inside **one `.immediate()` transaction** (clearing matching in-memory auth codes only after commit). Explicit revocation transactions also handle repo disable/remove, while `TokenStore.refreshAccessToken()` (`src/auth/tokens.ts:235–260`) preserves **non-rotating** refresh token renewal (keeping the same `refresh_token` and extending its sliding 90-day expiry while issuing a new `access_token` linked via `refresh_token_id` for Google Gemini Persistent Linking) and WP1 grant identity.
- **Secrets (`app_secrets`):** Stores `admin_token` (from `tokens.json`) and `auth_pin` (from `data/auth_pin.txt`). Never log secret values in audit, errors, or backup manifests.
- **Goals (`seq`):** `src/store/goals.ts:44–63` returns goals in stored array order with numeric offset cursors (`"0"`, `"50"`). Storing monotonic `seq` per repo preserves exact insertion/list ordering and offset cursor compatibility.
- **Snapshots:** `src/store/snapshots.ts:8–29` is strictly single-file-per-snapshot (`id`, `repoId`, `relPath`, `existed`, `originalContent`, `createdAt`, cap 50/repo, 1 MB/snapshot). Existing legacy snapshots store **decoded UTF-8 text** (`TextDecoder("utf-8", { ignoreBOM: true })`), not original raw bytes. Migration encodes legacy text losslessly as UTF-8 `BLOB` (`NULL` when `existed = 0`, `Uint8Array` when `existed = 1`), cleanly separating absent files from empty files without misrepresenting legacy snapshots as byte-exact backups for invalid UTF-8 sequences (raw binary preservation stays in WP5).

---

## 6. Store behavior

- **Registry (`src/repos/registry.ts`):** Validate full domain records with existing Zod `repoEntrySchema`; execute repo policy changes and related token revocations in one transaction. Rebuild derived runtime availability (`available`, `reason`) from filesystem, not stored flags. `activeRepoId` remains UI-only. Preserve WP1 session generation invalidation and exact endpoint routing.
- **Goals (`src/store/goals.ts`):** Preserve IDs, revisions, status, timestamps, `MAX_GOALS_PER_REPO = 500`, and list order/offset cursors. Update revision and record in one `.immediate()` transaction.
- **Steering (`src/store/steer.ts`):** Retain WP2 `pending`/`shown`/`acked` state machine, max 20 new unacknowledged, max 50 total with `acked`-only oldest-first pruning (`src/store/steer.ts:73–84`: retain all unacknowledged notes and evict only the oldest `status = 'acked'` rows when exceeding 50), and migrated overflow intact. `markShown` and `checkAndAcknowledge` execute selection, targeted ack, and remaining shown updates in one `.immediate()` transaction. Only previously shown IDs acknowledged; never cross-repo or pending; duplicate ack harmless; no-op emits no SSE. Preserve structured tool responses, explicit `ackIds`, and `/ro` behavior. Failure to persist steering never turns a successful unrelated tool call into a failure.
- **Snapshots (`src/store/snapshots.ts`):** Insert pre-edit bytes and metadata before permitting file mutation. Preserve `withFileLock` and backup-before-mutate guarantees; do not expand into WP5. If snapshot insert fails, block mutation. Revert reads exact bytes and existing hash validation; retain snapshots on failure; prune only after commit so active pre-edit backups are never dropped mid-operation.

---

## 7. Events and audit

- Insert bounded event rows instead of rewriting `events_history.json`. Preserve summary/detail DTOs, timestamp and ID ordering, and global/repo feeds.
- Use keyset pagination `(ts_ms, id) < (?, ?)` descending with `LIMIT pageSize + 1` and exact `repo_id`/`kind` predicates (`src/mcp/events.ts:753–815`). Map `getPage()` ISO `beforeTs` cursors deterministically to `ts_ms` (with `beforeId` tie-breaker), preserve original `ts` strings in DTOs, and compute `getGlobalSnapshot()` `meta.totals` (`tools`, `outputs`, `diffs`) and `meta.totalBytes` via SQLite `COUNT(*)` / `SUM(byte_size)` aggregates without selecting `payload_json`.
- Active calls remain memory-only. Emit SSE only after commit; reconnect snapshot re-queries bounded rows.
- Preserve existing caps and retention days (`LIMIT_SPECS`); distinguish live list cap from persisted history cap. Track `byte_size` using UTF-8 serialized logical record bytes (not JS string length; physical DB size is separate). Delete oldest rows in bounded batches with deterministic tie-breakers. Do not run retention during migration until parity is verified. Verify indexed access with `EXPLAIN QUERY PLAN`.
- Keep `audit_events` separate from `events` because retention and clear/rotation semantics differ (`src/security/audit.ts:109–118, 167–263`). Track `current_generation` persistently in `audit_meta` (and track current-generation logical byte total initialized from `SUM(byte_size) WHERE generation = current` on open) so generation advances and empty post-clear states survive restarts deterministically. Raw JSONL view becomes a generated export/tail from `audit_events`, not a second live file. **Both** automatic size-threshold rotation (`currentGenBytes > maxAuditFileBytes`, matching `src/security/audit.ts:109–118`) **and** explicit `clear()` atomically increment `audit_meta.current_generation`, prune `generation < current - 1` (retaining only `current` and `current - 1`, matching `audit.jsonl` + `audit.1.jsonl`), reset current-generation byte counter to `0`, and invalidate the 60s `dailyCounts()` cache. `query()`/`tail()` filter to `generation = current` while `dailyCounts()` aggregates across both `current` and `current - 1`. Never deduplicate audit rows by `requestId` alone.
- **Audit-derived tool events (`src/mcp/events.ts:912–949` `hydrateFromAudit`):** Today startup reconstructs `ToolEvent` rows from `audit.jsonl` with fresh random UUIDv7 IDs. During one-time migration, import eligible historical audit-derived tool events into `events` (`kind = 'tool'`) **once** using deterministic stable IDs (e.g., `audit:<generation>:<seq>`), so migration retries are idempotent and produce zero duplicates. After cutover, live tool calls write directly to `events` — startup never re-hydrates from `audit_events`.
- Update `ActivityPage.tsx`, `ThemePage.tsx`, `ClientsAuthPage.tsx`, and `routes-oauth.ts` storage wording without UI redesign.

---

## 8. Migration and cutover (Package 34-C binding specification)

All Package 34-C offline migration work builds strictly on approved Package 34-A (`src/store/database.ts`, `src/store/schema.ts`, `src/store/bootstrap-config.ts`, `src/store/fs-durable.ts`) and Package 34-B (`src/store/sqlite/consistency.ts`, `src/store/sqlite/*`) baselines at `e22192d`. No new dependencies, no production JSON cutover (production stays on JSON until 34-E), and no legacy store loader invocation during migration.

### 8.1 Quiesce verification & single-writer lock
1. **Legacy process shutdown verification (mandatory):** Legacy GMcp (`src/index.ts:31–73`) only probes `http://<host>:<port>/health` and does **not** honor `data/.gmcp.lock`. Before touching `data/`, the migrator MUST verify that no legacy GMcp supervisor (`src/ops/supervisor.ts`) or worker (`gmcp.exe` / `src/index.ts`) is active:
   - Probe `http://<bindHost>:<port>/health` (derived from read-only inspection of `config.json` / `config.json.bak` or default `127.0.0.1:8788`, plus any explicit caller-supplied port/host). If any GMcp health endpoint responds, **abort immediately**.
   - Require explicit caller quiesce confirmation (and, when invoked interactively/CLI, verify no running legacy process holds open handles to `data/`).
2. **Acquire exclusive lock:** Acquire `data/.gmcp.lock` via 34-A `acquireDataDirLock(dataDir)` **before** archiving, staging, verifying, or publishing. Hold the lock for the entire migration/recovery run and release only after all database handles are closed.
3. **Pre-existing target & unknown-artifact guard:**
   - Unless resuming a verified incomplete `data/migration.journal`, **abort** if any of `data/gmcp.sqlite`, `data/gmcp.sqlite-wal`, `data/gmcp.sqlite-shm`, `data/gmcp.sqlite-journal`, `data/restore.journal`, or an existing `data/migration-archive/` already exists. Never overwrite unknown artifacts or infer a fresh install when any installation artifact is present.

### 8.2 File inventory & immutable SHA-256 archive (`data/migration-archive/`)
1. **Strict required vs. optional inventory (verified against `src/store/database.ts:33–65` & legacy stores):**

| Legacy path | Class | Validation rule |
| --- | --- | --- |
| `config.json` (+ `.bak`) | **Required** | Primary or `.bak` must exist as a valid JSON object with `schemaVersion === 1`, valid `bindHost`/`port`, and valid `appConfigSchema` field types (preserving legacy compatibility for older `schemaVersion: 1` files that omit newly added optional sub-fields without clamping existing large limits, and never fabricating a missing/corrupt `config.json`). |
| `repos.json` (+ `.bak`) | **Required** | Primary or `.bak` must exist and validate as `RepoRegistry` v1 (`schemaVersion === 1`, `repoEntrySchema` per item, duplicate `repo.id` rejected). |
| `tokens.json` (+ `.bak`) | **Required** | Primary or `.bak` must exist and validate as `TokenStoreData` v1 (`schemaVersion === 1`, non-empty `adminToken`, strict `accessTokens`/`refreshTokens` entry validation). Never fabricate `adminToken`. |
| `oauth.json` (+ `.bak`) | **Required** | Primary or `.bak` must exist and validate as `OAuthStoreData` v1 (`schemaVersion === 1`, strict `OAuthClient` validation, duplicate `clientId` rejected). |
| `auth_pin.txt` | **Required** | Must exist and contain a non-empty trimmed UTF-8 string. Never generate a new PIN if missing or empty. |
| `goals.json` (+ `.bak`) | **Optional** | Absent → recorded as `absent`. Present → `schemaVersion === 1`, `goal.repoId === containingRepoKey`, strict field validation, duplicate `(repoId, id)` rejected. |
| `steer.json` (+ `.bak`) | **Optional** | Absent → recorded as `absent` (confirmed absent on live `data/`). Present → strict WP2 v1→v2 validation (`delivered` → `shown`, never `acked`, overflow `> 20` preserved) or v2 validation; `note.repoId === containingRepoKey`; duplicate `(repoId, id)` rejected. |
| `theme.json` (+ `.bak`) | **Optional** | Absent → recorded as `absent`. Present → strict `StoredTheme` object (`light`, `dark`, `updatedAt`); reject non-object or malformed structure. |
| `audit.jsonl`, `audit.1.jsonl` | **Optional** | Absent → recorded as `absent`. Present → every non-empty line must parse as a valid `AuditEntry` (`ts` parseable, string `requestId`, string `event`, boolean `ok`); malformed or truncated lines abort migration (zero silent skips). |
| `events_history.json` (+ `.bak`) | **Optional** | Absent → recorded as `absent`. Present → strict `{ outputs, diffs }` structure; every `OutputEvent`/`DiffEvent` validated (`id`, `repoId === containingRepoKey`, parseable `ts`, required fields); duplicate `(kind, id)` rejected. |
| `snapshots/<repoId>/*.json` | **Optional** | Absent dir → recorded as `absent`. Present → every repo dir (including removed/orphaned repos such as `gmcptest`) must contain only `<id>.json` snapshot files where `rec.id === filenameStem`, `rec.repoId === dirName`, valid `createdAt`, boolean `existed`, string `originalContent` (`""` when `existed === false`). Stray non-`.json` or `.tmp` files inside `snapshots/` abort migration. |

2. **Immutable archive creation & hash verification:**
   - Copy every present inventoried file (both primary and `.bak`, plus all `snapshots/<repoId>/*.json`) byte-for-byte into `data/migration-archive/` preserving relative paths.
   - Write `data/migration-archive/archive-manifest.json` durably (`atomicWriteFile` with fsync) recording `migrationId`, every inventoried path's `required`/`optional` class, `status` (`present` | `absent`), `byteSize`, and `sha256`.
   - Re-read every archived file and verify its SHA-256 matches both `archive-manifest.json` and the live source file (detecting concurrent modification by an unstopped legacy writer). Abort immediately on any mismatch.

### 8.3 Read-only validation of archived inputs (zero legacy loader calls)
- **Prohibition on legacy loaders:** Migration MUST parse and validate **exclusively read-only from `data/migration-archive/`**. Never call `JsonStore`, `loadConfig()`, `RepoRegistryStore.load()`, `TokenStore.load()`, `OAuthStore.load()`, `loadOrCreateAuthPin()`, `GoalsStore.load()`, `SteerStore.load()`, `SnapshotStore`, `RepoEventBus.enablePersistence()`, or `AuditLog` — those loaders mutate disk, silently repair/discard invalid rows, apply retention/eviction, or synthesize new secrets/defaults.
- **Primary vs. `.bak` selection:** Validate primary and `.bak` independently from the archive. Prefer valid primary; if primary is invalid and `.bak` is valid, record an explicit `recoveredFromBak` warning entry in the migration report and manifest; if both are invalid (or primary is invalid with no `.bak`), **abort** with an actionable error.
- **Credential & token relationship preservation:**
  - Preserve exact `adminToken` and `auth_pin` values verbatim.
  - Preserve both already-hashed (64-hex SHA-256) and legacy unhashed (`at_`/`rt_`) token map keys in `tokens.json` by normalizing unhashed keys and `refreshTokenId` references via the exact existing SHA-256 rule (`createHash("sha256").update(raw, "utf8").digest("hex")`). Reject any collision where two distinct legacy keys map to the same `token_hash` with differing payloads.
  - Preserve all token fields (`clientId`, `repoId` including `null` for universal tokens, `readOnly`, `resource`, `expiresAt`, `refreshTokenId`), including expired tokens present in `tokens.json` (zero expiry pruning during import). Empty `refreshTokenId: ""` is valid for manual static API tokens (`clientId: "manual-api-token"` or `null`); non-empty `refreshTokenId` values are SHA-256 normalized if unhashed and preserved verbatim.
  - Preserve non-rotating refresh-token grant identity and every `oauth_access_tokens.refresh_token_id` relationship.

### 8.4 Direct staging SQL import (zero runtime retention, pruning, or secret generation)
1. **Staging database creation:** Open a unique staging DB on the same volume (e.g., `data/.migration-staging-<migrationId>/gmcp.sqlite.staging`) using 34-A `GmcpDatabase.open({ dataDir, dbPath, mode: "create_staging", lock })`.
2. **Direct SQL table population:** Insert validated archived records directly into staging SQLite tables in bounded synchronous `.immediate()` transactions:
   - `settings` (15 non-bootstrap `AppConfig` fields, preserving `DEFAULT_ALLOWED_REDIRECT_HOSTS` merge semantics on load without altering raw migrated values beyond validated schema fields).
   - `app_secrets` (`admin_token`, `auth_pin` with exact preserved values).
   - `repositories` (preserving exact array `sort_order` and full validated `record_json`).
   - `oauth_clients`, `oauth_refresh_tokens`, `oauth_access_tokens` (preserving exact hashes, `refresh_token_id`, `client_id`, `repo_id`, `read_only`, `expires_ms`, and `record_json`).
   - `goals` (preserving exact per-repo `seq`, `id`, `revision`, `status`, timestamps, and `record_json`; no 500-item truncation).
   - `steer_notes` (preserving exact per-repo `seq`, WP2 `pending`/`shown`/`acked` status, `shown_count`, timestamps, and any overflow `> 20` or `> 50`; zero pruning).
   - `snapshots` (encoding `originalContent` losslessly as UTF-8 `BLOB` when `existed = 1` and `NULL` when `existed = 0`, preserving `originalSha256`, `bytes`, `created_ms`, and orphaned removed-repo snapshots; zero 50-per-repo pruning).
   - `theme` (singleton row if `theme.json` present).
   - `audit_meta` & `audit_events`: import `audit.1.jsonl` (when present) as generation `0` and `audit.jsonl` as generation `1` (or generation `0` when `audit.1.jsonl` is absent), preserving exact line order (`seq`), `ts_ms`, `repo_id`, `tool`, `ok`, `record_json`, and UTF-8 `byte_size`; set `audit_meta.current_generation` accordingly; zero rotation or pruning.
   - `events`: import all `events_history.json` `outputs` and `diffs` preserving original `id`, `repo_id`, `ts_ms`, `summary_json`, `payload_json`, and UTF-8 `byte_size` (zero retention, zero per-repo cap, zero byte-budget eviction). Import eligible historical audit-derived tool events (`tool` and `repoId` present) **once** with deterministic stable IDs (`audit:gen<g>:line<n>`) so retries are idempotent and produce zero duplicates.
   - `migration_manifest`: insert one row per archived source file (`source_path`, `sha256`, `byte_size`, `record_count`).
3. **Never call runtime mutators** (`SqliteEventBus.record*`, `SqliteSnapshotStore.save`, `SqliteAuditLog.append`, `SqliteTokenStore.ensureAdminToken`, `SqliteOAuthStore.ensureAuthPin`) during import.

### 8.5 Three-tier parity verification (raw SQL, indexed consistency, and isolated runtime DTOs)
Before checkpointing or publishing, verify staging DB in three separate tiers:
1. **Tier 1 — Raw SQL parity (no runtime queries that prune or filter expired rows):**
   - Query every staging SQL table directly (`SELECT ...`) and assert 100% exact equality against validated archived source records: exact counts per table, per `repo_id`, per `kind`, per `status`, per `generation`; canonical JSON SHA-256 hashes per domain/record; snapshot `BLOB` byte-length and SHA-256 hashes (`NULL` vs `Uint8Array`); exact `admin_token` and `auth_pin` SHA-256 equality (never logging secret plaintext); exact raw `events` count/byte/hash parity (including expired rows); exact `audit_events` generation + `seq` ordering and `audit_meta.current_generation`.
2. **Tier 2 — Indexed-column & SQLite structural integrity:**
   - Run 34-B `validateStoreRecordConsistency(stagingDb)` (verifies every indexed column matches its JSON payload and every snapshot `BLOB` matches `metadata_json.originalSha256`).
   - Run `PRAGMA integrity_check` (`"ok"`) and `PRAGMA foreign_key_check` (`[]`).
3. **Tier 3 — Isolated runtime DTO parity (on scratch database copy):**
   - After Tier 1–2 and verified `TRUNCATE` checkpoint + close of the staging DB, copy the verified staging DB to a temporary scratch database inside the staging directory and run **all** Tier 3 runtime store parity checks (`SqliteSettingsStore`, `SqliteRepoRegistryStore`, `SqliteTokenStore` lookup/validation/summaries, `SqliteOAuthStore`, `SqliteGoalsStore` list/offset cursors, `SqliteSteerStore` list/counts, `SqliteSnapshotStore` `get()`/`list()`, `SqliteThemeStore`, `SqliteAuditLog` `query()`/`tail()`/`dailyCounts()`, and `SqliteEventBus` summary/page/detail for non-expired events) exclusively against that scratch database (then close and delete the scratch DB). This guarantees that potentially mutating runtime store calls (e.g., `SqliteSettingsStore.load()` default-host merges, `SqliteEventBus` opportunistic `pruneExpiredIfNeeded()`, or token expiry cleanup) never mutate the verified staging DB prior to publication.

### 8.6 Verified WAL checkpoint, dual bootstrap config & crash-safe publication journal
1. **Verified WAL checkpoint & close (SQLite WAL safety):**
   - Execute `const ckpt = stagingDb.checkpoint("TRUNCATE")` and **assert** `ckpt.busy === 0 && ckpt.log === ckpt.checkpointed` (bounded retry if busy; **abort migration** if checkpoint cannot complete — never separate a database file from an uncheckpointed WAL).
   - Close `stagingDb.close()` (`close(true)` with `SQLITE_FCNTL_PERSIST_WAL = 0`), verify staging `-wal` and `-shm` sidecars are absent (fail if non-empty `-wal` remains), validate the closed staging DB on an independent read-only connection (`validateExistingDatabaseReadonly(stagingDbPath)`), and compute `stagingDbSha256`.
2. **Prepare BOTH minimal bootstrap config files:**
   - Stage both `config.json.staging` and `config.json.bak.staging` containing the identical validated minimal bootstrap JSON (`{"schemaVersion": 1, "bindHost": ..., "port": ...}`), fsynced, with recorded `bootstrapConfigSha256`.
   - Publishing **both** `config.json` and `config.json.bak` is mandatory because 34-A `loadBootstrapConfig()` (`src/store/bootstrap-config.ts`) enforces `bootstrapConfigSchema.strict()`; leaving the legacy full-schema `config.json.bak` on disk would cause `CORRUPT_BOTH` if primary `config.json` were ever damaged.
3. **Publication journal (`data/migration.journal`) state machine & deterministic crash recovery:**
   - Every journal update uses durable atomic write + fsync (`atomicWriteFile`) and records `migrationId`, `state`, `archiveManifestSha256`, `stagingDir`, `stagingDbPath`, `stagingDbSha256`, `stagingConfigPath`, `stagingConfigBakPath`, `originalConfigSha256` (`string | null`), `originalConfigBakSha256` (`string | null`), `bootstrapConfigSha256`, and `bootstrapConfigJson`.
   - **Pre-replacement config hash verification (mandatory on both publication and recovery):** Before replacing `data/config.json.bak` or `data/config.json`, inspect the live target file and verify its current state matches one of three allowed states: (a) the recorded archived original SHA-256 (`originalConfigBakSha256` / `originalConfigSha256`), (b) known pre-migration absence (`null`), or (c) the intended replacement (`bootstrapConfigSha256`, idempotent advance). Reject any unknown external modification or unexpected disappearance without overwriting the file.
   - **State transitions:**
     1. `staging_verified` (written after Tier 1–3 parity, verified `TRUNCATE` checkpoint + close, and staging config `.json`/`.bak` fsync; no live target touched yet).
     2. Publish `gmcp.sqlite` (atomic rename of verified staging DB to `data/gmcp.sqlite`, verify live SHA-256 === `stagingDbSha256`) → write journal `db_published`.
     3. Verify `data/config.json.bak` pre-replacement hash guard, then publish `config.json.bak` (atomic replacement of `data/config.json.bak` from `config.json.bak.staging`, verify live SHA-256 === `bootstrapConfigSha256`) → write journal `config_bak_published`.
     4. Verify `data/config.json` pre-replacement hash guard, then publish `config.json` (atomic replacement of `data/config.json` from `config.json.staging`, verify live SHA-256 === `bootstrapConfigSha256`) → write journal `config_published`.
     5. Finalize: verify `data/gmcp.sqlite` (`validateExistingDatabaseReadonly` + hash), `data/config.json` (`loadBootstrapConfig` + hash), and `data/config.json.bak` (hash); remove staging dir; write journal `committed`; and remove `data/migration.journal`. `data/migration-archive/` remains immutable.
   - **Deterministic, idempotent crash recovery between every file publication and journal update:**
     - Recovery acquires `data/.gmcp.lock`, validates `migration.journal` and `data/migration-archive/archive-manifest.json` SHA-256 integrity, and reconciles journal `state` against actual on-disk file hashes:
       - **`staging_verified`:** If `data/gmcp.sqlite` is absent and staging DB matches `stagingDbSha256`, roll forward to step 2 (or abort cleanly if staging DB is missing). If `data/gmcp.sqlite` already exists and matches `stagingDbSha256` (process killed between DB rename and `db_published` journal write), advance journal to `db_published` and continue forward. If `data/gmcp.sqlite` exists with an **unrecognized SHA-256**, abort without overwriting.
       - **`db_published`:** Verify `data/gmcp.sqlite` matches `stagingDbSha256`. Apply the pre-replacement config hash guard to `data/config.json.bak`: if it already matches `bootstrapConfigSha256` (killed between `.bak` publish and journal write), advance to `config_bak_published`; if it matches `originalConfigBakSha256` (or known absence when `originalConfigBakSha256 === null`), publish `data/config.json.bak` from staging (or verified `bootstrapConfigJson` in journal if staging file was already moved) and advance; otherwise abort without overwriting.
       - **`config_bak_published`:** Verify `data/gmcp.sqlite` and `data/config.json.bak` hashes. Apply the pre-replacement config hash guard to `data/config.json`: if it already matches `bootstrapConfigSha256` (killed between `config.json` publish and journal write), advance to `config_published`; if it matches `originalConfigSha256` (or known absence when `originalConfigSha256 === null`), publish `data/config.json` from staging (or verified `bootstrapConfigJson`) and advance; otherwise abort without overwriting.
       - **`config_published`:** Verify all three live targets (`gmcp.sqlite`, `config.json.bak`, `config.json`), remove staging dir if present, write `committed`, and remove `data/migration.journal`.
       - **`committed`:** Handle interruption immediately after writing `committed` and before removing `data/migration.journal` — verify all three live targets (`gmcp.sqlite`, `config.json.bak`, `config.json`), remove staging dir if still present, and remove `data/migration.journal`.
     - **Pre-journal crash safety:** If a crash occurs during archiving or staging **before** `data/migration.journal` is written (`staging_verified`), live `data/` targets remain 100% untouched. A subsequent run detects the pre-existing `data/migration-archive/` without a matching journal and aborts cleanly with an actionable error pointing to the partial archive/staging directory (never silently overwriting or deleting an unknown `migration-archive/`).
     - **Idempotency & repeated recovery:** Re-running recovery after an interruption at any point — including a second crash during recovery or after `committed` before journal removal — converges deterministically to the same verified `committed` state without mutating `data/migration-archive/` or overwriting unknown artifacts.

### 8.7 Cutover & rollback boundary (Package 34-E)
- After 34-E cutover, SQLite is sole authority — never auto-reimport if `gmcp.sqlite` is missing or corrupt. Remove legacy JSON runtime readers/writers; keep `data/migration-archive/` read-only until final acceptance.
- Rollback before new writes: stop server, preserve failed DB, restore archived originals (`config.json`, `config.json.bak`, and all legacy stores) with the previous executable. After new writes, automatic downgrade is forbidden; require explicit owner decision and export/reconciliation.

### 8.8 Package 34-C mandatory test matrix (`tests/sqlite-migration.test.ts`)
- **Quiesce & lock refusal:** rejects migration when a legacy `/health` endpoint responds or `.gmcp.lock` is held.
- **Inventory & validation:** rejects missing required files (`config.json`, `repos.json`, `tokens.json`, `oauth.json`, `auth_pin.txt`), recovers from valid `.bak` with explicit report, rejects dual-corrupt files, records absent optional files (`steer.json`, `audit.1.jsonl`), migrates orphaned `gmcptest` snapshots, rejects stray files in `snapshots/`, duplicate IDs, mismatched `repoId`, and malformed `audit.jsonl` lines.
- **Auth & history preservation:** preserves `adminToken`, `auth_pin`, hashed and legacy unhashed `at_`/`rt_` keys, `refreshTokenId` bindings, expired tokens, steering overflow `> 20` and `> 50`, snapshot empty vs absent BLOB/NULL, audit generation order, and idempotent audit-derived tool events (`audit:gen<g>:line<n>`).
- **Three-tier parity:** raw SQL count/hash parity (with zero retention/pruning), `validateStoreRecordConsistency()`, and isolated runtime DTO parity.
- **Checkpoint verification:** aborts DB publication if `PRAGMA wal_checkpoint(TRUNCATE)` reports `busy !== 0` or `log !== checkpointed`.
- **Process termination & repeated recovery matrix:** inject process termination / faults at **every** publication boundary (during staging import; after `staging_verified` before DB rename; between DB rename and `db_published`; after `db_published` before `config.json.bak` publish; between `config.json.bak` publish and `config_bak_published`; after `config_bak_published` before `config.json` publish; between `config.json` publish and `config_published`; after `config_published` before `committed`; after `committed` before journal removal; repeated crash mid-recovery; unknown artifact refusal at `gmcp.sqlite`, `config.json`, `config.json.bak`, or `migration-archive/`).

---

## 9. Backup, restore and recovery (Authoritative Package 34-D Specification)

### 9.0 Scope, baseline and package boundary

- **Approved baseline:** Commit `91602d0` (Packages 34-A, 34-B, and 34-C closed and approved).
- **Package boundary:** Package 34-D implements and tests backup, restore, maintenance lifecycle, and Safe Recovery Mode strictly against **isolated SQLite fixtures**. Production runtime remains on the existing JSON backend until Package 34-E cutover. No changes to approved 34-A/B/C behavior, no new dependencies, and no lockfile changes.
- **Mandatory reuse of existing primitives:** Build directly on existing modules without adding a database framework or background service:
  - `src/store/database.ts`: `GmcpDatabase` (`open`, `close`, `checkpoint`, `vacuumInto`, `immediate`), `acquireDataDirLock` (`DataDirLock`, `data/.gmcp.lock`), `inspectDataDirArtifacts`, `canonicalizePath`.
  - `src/store/schema.ts`: `GMCP_DB_FILENAME`, `CURRENT_SCHEMA_VERSION`, `validateExistingDatabaseReadonly`, `verifyDatabaseIntegrity`.
  - `src/store/sqlite/consistency.ts`: `validateStoreRecordConsistency`, `assertStoreRecordConsistency`.
  - `src/store/sqlite/auth.ts`: `SqliteTokenStore.revokeAllMcpTokens()`.
  - `src/store/bootstrap-config.ts`: `bootstrapConfigSchema`, `loadBootstrapConfig`, `saveBootstrapConfig`.
  - `src/store/fs-durable.ts`: `atomicWriteFile`, `withWindowsRetry`.
  - `src/store/migrate-legacy.ts`: `MIGRATION_JOURNAL_FILENAME` (`migration.journal`), `RESTORE_JOURNAL_FILENAME` (`restore.journal`), `MIGRATION_ARCHIVE_DIRNAME` (`migration-archive`).
  - `src/ops/supervisor.ts`: `RESTART_EXIT_CODE = 75`.

### 9.1 Single maintenance controller and exclusive lock ownership

One lean in-process `MaintenanceController` coordinates all storage maintenance for a `dataDir`:

- **Continuous exclusive lock ownership:** Acquire one externally owned `DataDirLock` (`acquireDataDirLock(dataDir)`) and pass it to `GmcpDatabase.open({ dataDir, mode, lock })` (where `ownsLock = false`). When `db.close()` closes SQLite handles (`this.raw.close(true)`), `DataDirLock` remains held continuously across safety backup, database closure, quarantine, restore publication, and database reopening. No second process can acquire `data/.gmcp.lock` during any intermediate step.
- **Serialized maintenance mutex:** Serialize all backup, restore, factory-reset, and bootstrap-config (`config.json` / `config.json.bak`) mutations through a single async mutex. Route bootstrap config writes through `MaintenanceController.saveBootstrapConfig()` (rather than bypassing it via `bootstrap-config.ts`'s private queue) and enforce `lstat`-based symlink/non-regular-file guards so a backup never captures a half-written bootstrap config or follows a dangling symlink.
- **Lifecycle drain, DB gating, SSE termination, store rebuild and watchdog coordination:** Before closing the database for restore or factory reset, the controller transitions to `maintenance_draining` → `restoring`:
  1. Gate **all database-dependent operations (both reads and writes)** — rejecting new HTTP/MCP/admin requests with HTTP `503`, stopping MCP intake, and pausing background DB work (idle backup scheduler, audit/event background timers) so no reader or writer can access a closing or closed `GmcpDatabase` handle.
  2. **Exclude the initiating maintenance request from the drain counter** (`activeDbOps` tracks only genuine in-flight DB-dependent HTTP/MCP/background operations, never counting the active maintenance request itself so maintenance cannot self-deadlock).
  3. **Actively terminate passive SSE streams:** Register passive long-lived SSE stream abort/close handles (admin event streams and MCP SSE notification streams) with the controller and close/abort them immediately upon entering `maintenance_draining` so passive streams never stall draining until timeout.
  4. Stop the active tunnel and **suspend `TunnelWatchdog` timers AND any in-flight `probeNow()` call** (setting a maintenance suppression gate checked immediately before `restartManagedTailscaleFn()` and awaiting any active probe promise) so an already-running probe cannot race to restart the tunnel while handles are closing.
  5. Drain all genuine in-flight DB-dependent operations (`activeDbOps === 0`) and background DB work up to a bounded drain timeout; abort maintenance cleanly (returning to normal mode and resuming background tasks/watchdog) if genuine operations cannot drain before DB closure.
  6. On successful commit and post-commit live reopen, **rebuild all runtime store instances** bound to the new `GmcpDatabase` handle (eliminating any stale closed-handle references), invalidate all live MCP sessions, and re-enable intake/background tasks/watchdog only after rebuild completes.

### 9.2 Verified backup generations (`VACUUM INTO`) and idle scheduling

- **Staging and execution:**
  - Create a unique staging directory on the same volume: `data/backups/.staging-<generationId>/`.
  - Validate with `lstat`-based checks that neither `data/backups/`, the staging path, nor the target `gmcp.sqlite` path is a symlink, NTFS junction, or pre-existing artifact before invoking `GmcpDatabase.vacuumInto(stagedDbPath)` outside any transaction.
  - Record synchronous wall-clock pause duration (`vacuumDurationMs`) for every `VACUUM INTO` execution (and benchmark it in `scripts/bench-storage.ts` / regression tests on Windows SSD).
  - Under the serialized maintenance mutex, capture the current validated bootstrap `config.json` bytes into the staging directory (never user repositories, never logged secrets).
- **Independent immutable verification (via isolated scratch copy) before publication:**
  - Rely on SQLite `VACUUM INTO` durability under `synchronous = FULL`, flush staged `config.json`, and verify via `lstat` that **zero** SQLite sidecars (`gmcp.sqlite-wal`, `gmcp.sqlite-shm`, `gmcp.sqlite-journal`) or unexpected files exist in the staging directory.
  - Because `validateStoreRecordConsistency(db: GmcpDatabase)` requires a `GmcpDatabase` instance and opening a WAL-mode database in-place (even readonly) can create `-shm` sidecars, perform all integrity and consistency verification on an **isolated scratch copy** inside `data/.verify-scratch-<id>/` under the held `DataDirLock`: copy staged `gmcp.sqlite` to scratch, run `verifyDatabaseIntegrity(scratchDbPath)` (`app_meta` identity, `user_version === CURRENT_SCHEMA_VERSION`, `PRAGMA integrity_check === "ok"`, `PRAGMA foreign_key_check` zero violations), open `GmcpDatabase.open({ dataDir, dbPath: scratchDbPath, mode: "existing", lock })` to run `validateStoreRecordConsistency(scratchDb)`, close `scratchDb.close()`, and remove `data/.verify-scratch-<id>/` in `finally`. The staged/published backup file is never opened in-place. Any orphaned `.verify-scratch-*` directories left by a prior crash (verified via `lstat` not to be symlinks/junctions) are cleaned up on maintenance startup.
  - Validate staged `config.json` against `bootstrapConfigSchema` (after `lstat` regular-file verification).
  - Compute SHA-256 digests of staged `gmcp.sqlite` and `config.json` using streaming `Bun.CryptoHasher("sha256")` (avoiding full-file memory buffers to keep peak RSS well inside the `< 25 MB` budget), write `manifest.json` via `atomicWriteFile` (recording `generationId`, `createdAtIso`, `reason` (`daily` | `manual` | `pre-migration` | `pre-restore`), `schemaVersion`, `dbInstanceId`, `dbBytes`, `dbSha256`, `configSha256`, `vacuumDurationMs`), and re-verify staged file hashes against the written manifest.
- **Atomic publication and retention:**
  - Publish `data/backups/<generationId>/` atomically by renaming the verified staging directory (`withWindowsRetry`). Published generations are **strictly immutable** and never opened in-place or modified.
  - Retain the last **3 verified daily backups** plus tagged `pre-migration` and `pre-restore` safety backups. Prune excess daily generations only **after** a new generation is published and verified, and **never delete the last known good verified generation**.
  - On any staging or verification failure, remove only the failed `.staging-<generationId>/` directory and leave all previously published generations intact.
- **Eligible idle scheduling:**
  - Automatic daily backups run only when the maintenance controller is `idle`, in-flight active MCP/HTTP call count is `0`, and the daily interval has elapsed.
  - If active calls are in progress when the daily window arrives, defer the automatic backup with bounded backoff retry rather than competing with active chat bursts. Manual owner-triggered backups serialize through the maintenance mutex.

### 9.3 Deterministic crash-safe restore journal (`restore.journal`) and token revocation

- **Pre-flight conflict check:** Refuse to start a restore (HTTP `409` / typed error) if `data/migration.journal` exists; an incomplete 34-C migration must be resolved or explicitly quarantined via factory reset first.
- **Immutable source and explicit token-revocation choice:**
  - Restore requires an explicit owner boolean `revokeTokens: boolean` (`true` recommended so older backups cannot silently revive previously revoked OAuth grants). Never default silently.
  - Copy the verified candidate `gmcp.sqlite` and `config.json` from `data/backups/<generationId>/` into a deterministic staging directory `data/.restore-staging-<restoreId>/` on the same volume. **Never modify the source backup directory.**
  - If `revokeTokens === true`, open the **staged** `gmcp.sqlite` copy under the held `DataDirLock` (`GmcpDatabase.open({ dataDir, dbPath: stagedDbPath, mode: "existing", lock })`), instantiate `new SqliteTokenStore(stagedDb)`, and call **`await tokenStore.revokeAllMcpTokens()` directly** (never nested inside `stagedDb.immediate()`, because `revokeAllMcpTokens()` is async and already manages its own `withBusyRetry` + `.immediate()` transaction). Then run `stagedDb.checkpoint("TRUNCATE")` verifying `busy === 0 && log === checkpointed`, and call `stagedDb.close()` (which runs `PRAGMA optimize;` and `raw.close(true)`).
  - **After `stagedDb.close()`** (never before close, so any `PRAGMA optimize` write is finalized), verify via `lstat` that zero `-wal`/`-shm`/`-journal` sidecars remain on the staged copy, run scratch-copy verification (`verifyDatabaseIntegrity()` + `validateStoreRecordConsistency()` via `data/.verify-scratch-<id>/`), and compute `stagedDbSha256` and `stagedConfigSha256` via streaming `Bun.CryptoHasher("sha256")`.
- **Safety backup under corrupt bootstrap configuration:**
  - When taking a `pre-restore` safety backup of a healthy live DB before closing it: if `config.json` is valid, capture it; if `config.json` is corrupt but `config.json.bak` passes `lstat` + `bootstrapConfigSchema`, capture `config.json.bak` as the safety backup's `config.json`; if both `config.json` and `config.json.bak` are corrupt or missing, skip creating a `pre-restore` backup generation (recording `safetyBackupGenerationId: null` and `safetyBackupSkippedReason: "corrupt_bootstrap_config"`) and preserve all raw original DB and config files in `quarantineDir` so restore is never blocked by corrupt bootstrap config.
- **Journal ownership and conflict rules:**
  Each maintenance workflow owns its own dedicated journal file in `data/` (all `*.journal` files are automatically detected by `inspectDataDirArtifacts()` in `src/store/database.ts:117` with zero changes to 34-A):
  - `data/migration.journal` (`MIGRATION_JOURNAL_FILENAME`): owned exclusively by Package 34-C legacy migration.
  - `data/restore.journal` (`RESTORE_JOURNAL_FILENAME`): owned exclusively by Package 34-D backup restore (`operation: "restore"`).
  - `data/reset.journal` (`RESET_JOURNAL_FILENAME`): owned exclusively by Package 34-D factory reset (`operation: "factory_reset"`).
  - Backup restore refuses with HTTP `409` if `data/migration.journal` or `data/reset.journal` exists. Factory reset refuses with HTTP `409` if an unresolved `data/reset.journal` exists, while **preserving** any pre-existing unresolved `data/migration.journal` and `data/restore.journal` untouched into its quarantine directory.
- **Deterministic restore journal schema and state machine (`data/restore.journal`):**
  Every transition writes `data/restore.journal` durably via `atomicWriteFile` and parses it on boot/recovery with a strict `zod` schema (a truncated or unparseable journal halts into Safe Recovery Mode rather than being silently deleted).
  Required fields for `data/restore.journal`: `version: 1`, `operation: "restore"`, `restoreId`, `state`, `sourceGenerationId`, `revokeTokens`, `revokedTokenCount`, `stagingDir` (must equal `data/.restore-staging-<restoreId>`), `quarantineDir` (must equal `data/quarantine/pre-restore-<restoreId>`), `safetyBackupGenerationId` (`string | null`), `safetyBackupSkippedReason` (`string | null`), `stagedDbSha256`, `stagedConfigSha256`, and `originalHashes` (recorded **after `db.close()`** and **before moving any file**: presence flag + streaming SHA-256 for each of `gmcp.sqlite`, `-wal`, `-shm`, `-journal`, `config.json`, `config.json.bak`).

  | State | Action completed before advancing to this state |
  | --- | --- |
  | `candidate_verified` | Source backup verified immutably against `manifest.json` (hashes, zero sidecars, scratch-copy `verifyDatabaseIntegrity()` + `validateStoreRecordConsistency()`, schema); staged copy created; optional direct `await tokenStore.revokeAllMcpTokens()` + verified `TRUNCATE` checkpoint + `stagedDb.close()` completed; final staged copy verified via scratch copy and `stagedDbSha256` / `stagedConfigSha256` recorded. |
  | `safety_backup_created` | If live DB is open and healthy, take a verified `pre-restore` backup via `VACUUM INTO` **before** calling `db.close()` (handling corrupt bootstrap config per rule above). If live DB is missing or corrupt (Recovery Mode), record `safetyBackupGenerationId: null`. Close live `GmcpDatabase` (`db.close()`, keeping external `DataDirLock` held). |
  | `quarantining_originals` | **After `db.close()`** confirms handles are closed and **before moving any original file**, inspect via `lstat` and record `originalHashes` (presence + streaming SHA-256) for `gmcp.sqlite`, `-wal`, `-shm`, `-journal`, `config.json`, and `config.json.bak` in `restore.journal`. |
  | `originals_quarantined` | Move **all present** original DB files (`gmcp.sqlite`, `gmcp.sqlite-wal`, `gmcp.sqlite-shm`, `gmcp.sqlite-journal`) into `quarantineDir` (preserving original sidecars together so old WAL/SHM/rollback journals can never mix with the restored DB), and copy present original `config.json` / `config.json.bak` into `quarantineDir`. |
  | `rolling_back` | *(Durable rollback intent)* Persisted **before** moving any quarantined original file back to `dataDir` when rolling back from `quarantining_originals` or `originals_quarantined`. Ensures repeated crashes during rollback always resume rollback and never flip back to roll-forward. |
  | `db_published` | Confirm via `lstat` that `data/gmcp.sqlite`, `-wal`, `-shm`, and `-journal` are all absent (rejecting dangling symlinks/junctions or stray sidecars). Rename staged `gmcp.sqlite` into `data/gmcp.sqlite` (`withWindowsRetry`) and verify live SHA-256 equals `stagedDbSha256`. |
  | `config_bak_published` | Guard `data/config.json.bak` against symlinks/unexpected file types, write staged bootstrap config bytes via `atomicWriteFile`, and verify SHA-256 equals `stagedConfigSha256`. |
  | `config_published` | Guard `data/config.json` against symlinks/unexpected file types, write staged bootstrap config bytes via `atomicWriteFile`, and verify SHA-256 equals `stagedConfigSha256`. |
  | `committed` | **Before any mutable live database reopen:** verify live `data/gmcp.sqlite` SHA-256 equals `stagedDbSha256`, zero `-wal`/`-shm`/`-journal` sidecars exist, `config.json.bak` and `config.json` match `stagedConfigSha256`, `loadBootstrapConfig()` succeeds, and an isolated scratch copy of live `data/gmcp.sqlite` passes `verifyDatabaseIntegrity()` + `validateStoreRecordConsistency()`. |
  | *(journal removed → live reopen)* | Delete `data/restore.journal` and `data/.restore-staging-<restoreId>/` **first** (keeping `quarantineDir` and any `pre-restore` safety backup intact). Only **after** journal removal, reopen `data/gmcp.sqlite` with the still-held `DataDirLock` (`GmcpDatabase.open({ dataDir, mode: "existing", lock })`), rebuild all runtime stores, and invalidate all live MCP sessions. |

- **Repeatable crash recovery and durable rollback rules:**
  - Before modifying anything during recovery, derive expected `stagingDir` and `quarantineDir` strictly from `restoreId` and reject path mismatches, NTFS junction aliases, or unknown sidecars (refusing recovery into Safe Recovery Mode rather than deleting arbitrary paths).
  - **Before `quarantining_originals` (`candidate_verified`, `safety_backup_created`):** No original file move has started; remove only the derived staging directory and `restore.journal` (clean rollback).
  - **At `quarantining_originals` (partial quarantine reconciliation):** Reconcile **each individual file** across `dataDir` and `quarantineDir` by presence and `originalHashes` — distinguishing **moved DB files** (`gmcp.sqlite`, `-wal`, `-shm`, `-journal`, which must exist in `dataDir` XOR `quarantineDir`) from **copied config files** (`config.json`, `config.json.bak`, which remain in `dataDir` and are copied to `quarantineDir`):
    - If staged files verify against `stagedDbSha256` and `stagedConfigSha256`: finish moving any remaining originally-present DB/sidecar files matching `originalHashes` into `quarantineDir`, ensure present configs are copied to `quarantineDir` with matching hashes, advance to `originals_quarantined`, and roll forward cleanly.
    - If staging is missing/corrupt: **persist `state: "rolling_back"` to `data/restore.journal` first**, then execute the `rolling_back` per-artifact reconciliation below.
    - If any originally-present file is missing from both `dataDir` and `quarantineDir`, present in both for a moved DB file, or fails hash verification, halt into Safe Recovery Mode without mutating files.
  - **At `rolling_back` (independently crash-recoverable rollback):** Reconcile **each individual originally-present file** across `quarantineDir` and `dataDir` against `originalHashes`:
    - For each moved DB/sidecar file (`gmcp.sqlite`, `-wal`, `-shm`, `-journal`): if still in `quarantineDir` (and absent from `dataDir`), verify its SHA-256 matches `originalHashes`, move it back to `dataDir` (`withWindowsRetry`), and re-verify its SHA-256 in `dataDir`; if already in `dataDir` (from a prior interrupted rollback) and absent from `quarantineDir`, verify its SHA-256 matches `originalHashes`.
    - Verify original `config.json` and `config.json.bak` in `dataDir` match `originalHashes` (they are never overwritten before `config_bak_published`).
    - If any file is missing from both locations, present in both for a moved file, or fails hash verification, halt into Safe Recovery Mode without mutating files.
    - Only after every originally-present file is verified back in `dataDir`, delete `stagingDir` and `data/restore.journal`. Repeated crashes during `rolling_back` always resume in `rolling_back` and converge deterministically.
  - **At `originals_quarantined`, `db_published`, `config_bak_published`, or `config_published`:**
    - **Crash-window check between `originals_quarantined` and `db_published`:** Always inspect `data/gmcp.sqlite` **first**. If `data/gmcp.sqlite` already exists with SHA-256 === `stagedDbSha256` and zero `-wal`/`-shm`/`-journal` sidecars (meaning the atomic `rename` succeeded just before the journal updated to `db_published`), advance the journal to `db_published` and roll forward — never treat the moved staging file as "missing staging".
    - **Roll forward (preferred when staged or already-published artifacts verify):** Verify staged or already-published files against `stagedDbSha256` and `stagedConfigSha256`, ensure no stray `-wal`/`-shm`/`-journal` exists alongside `gmcp.sqlite`, and idempotently complete remaining states through `committed` and journal removal (before any mutable live reopen).
    - **Roll back (only when `data/gmcp.sqlite` is absent before `db_published` and staging is missing/corrupt):** Verify all quarantined original DB/sidecar files (`gmcp.sqlite`, `-wal`, `-shm`, `-journal`) against `originalHashes`, **persist `state: "rolling_back"` to `data/restore.journal` first**, and execute the crash-recoverable `rolling_back` procedure above.
    - **Halt on mismatch:** If neither staged/published nor quarantined hashes validate, do not mutate live files; stay in Safe Recovery Mode with diagnostics.
  - **At `committed`:** Re-verify immutable live `gmcp.sqlite`, `config.json.bak`, and `config.json` against journal hashes (still guaranteed valid because mutable live reopen happens only after journal removal), then delete `restore.journal` and any leftover staging directory.
  - Recovery is strictly idempotent: terminating the process repeatedly during roll-forward OR rollback converges to the same verified end state.

### 9.4 Safe Recovery Mode (independent auth, socket loopback check and endpoint contract)

- **Trigger conditions:** Enter Safe Recovery Mode whenever startup encounters a corrupt or missing `gmcp.sqlite` alongside any installation artifact detected by `inspectDataDirArtifacts()`, failed `app_meta` identity or integrity check, unsupported `user_version`, dual-corrupt `config.json` + `config.json.bak`, or any unresolved `migration.journal`, `restore.journal`, or `reset.journal`. Never overwrite corrupt files or silently initialize an empty database.
- **Network and socket isolation:**
  - Bind strictly to `127.0.0.1` (port precedence: `GMCP_PORT` → readable `config.port` → `8788`).
  - On every request, verify the actual peer socket address via Bun's `server.requestIP(req)` (allowing only `127.0.0.1`, `::1`, or `::ffff:127.0.0.1`, and **failing closed with HTTP `404` when `requestIP(req)` returns `null`**), validate the `Host` header against a strict loopback allowlist (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`) to block browser DNS rebinding, and reject any non-loopback socket or any request carrying proxy, forwarded, or Tailscale headers (`x-forwarded-for`, `x-forwarded-host`, `x-forwarded-proto`, `forwarded`, `tailscale-user-login`, `tailscale-user-name`) with HTTP `404`.
  - Keep all public MCP, OAuth, tunnel, `TunnelWatchdog`, and regular admin mutation routes completely unmounted. Set `Cache-Control: no-store` on all `/api/recovery/*` responses.
- **Authentication independent of SQLite:**
  - Generate a cryptographically random ephemeral per-boot recovery token (32 random bytes, hex-encoded) in memory (with optional local `GMCP_RECOVERY_TOKEN` env override for local automation/tests) and print it to the local owner console.
  - **Never** embed, inject, or expose the recovery token in unauthenticated HTML (including `/admin`) or unauthenticated HTTP responses.
  - Require the owner-entered recovery token (via `X-GMCP-Recovery-Token` or `Authorization: Bearer <token>`, compared in constant time) on all `/api/recovery/*` endpoints; return HTTP `401` on missing/invalid tokens.
- **Exact endpoint contract:**
  - `GET /health` *(loopback-only, unauthenticated)*: Returns HTTP `503` with `{ ok: false, mode: "recovery", reason, failureCode, journalState }` (no secrets or file contents).
  - `GET /api/recovery/status` *(requires recovery token)*: Returns HTTP `200` with failure diagnostics (`reason`, `failureCode`), `inspectDataDirArtifacts()` summary, journal states (`migrationJournalPresent`, `restoreJournalPresent`, `restoreJournalState`, `resetJournalPresent`, `resetJournalState`), bootstrap config status (`primaryValid`, `backupValid`), and verified backups list (`generationId`, `createdAtIso`, `reason`, `dbBytes`, `schemaVersion`, `verified`). Never returns tokens, PINs, or secrets.
  - `POST /api/recovery/restore` *(requires recovery token)*: Accepts one of two explicit payloads:
    - **Backup restore:** `{ kind: "backup", generationId: string, revokeTokens: boolean, confirm: "RESTORE" }` — rejects with HTTP `409` if `migration.journal` or `reset.journal` is present; executes the full §9.3 restore journal under the held `DataDirLock`.
    - **Config-only recovery:** `{ kind: "config_backup", confirm: "RESTORE_CONFIG" }` — validates `config.json.bak` (`lstat` regular file + `bootstrapConfigSchema` + streaming SHA-256), copies corrupt `config.json` (if present) into `data/quarantine/config-recovery-<id>/`, atomically republishes `config.json` via `atomicWriteFile`, and verifies SHA-256 + `loadBootstrapConfig()` without touching a healthy `gmcp.sqlite` or modifying `config.json.bak` (naturally idempotent if interrupted and retried).
  - `POST /api/recovery/reset` *(requires recovery token)*: Requires `{ confirm: "FACTORY_RESET" }`. Rejects with HTTP `409` if an unresolved `data/reset.journal` already exists. Executes a **crash-safe factory reset using its own dedicated journal `data/reset.journal` (`RESET_JOURNAL_FILENAME`, `operation: "factory_reset"`)** under the held `DataDirLock`, **never overwriting any pre-existing unresolved `data/restore.journal` or `data/migration.journal`**. Journal fields: `version: 1`, `operation: "factory_reset"`, `resetId`, `state`, `stagingDir` (`data/.reset-staging-<resetId>`), `quarantineDir` (`data/quarantine/factory-reset-<resetId>`), `stagedDbSha256`, `stagedConfigSha256`, and `artifactsToQuarantine: Array<{ name: string; kind: "file" | "dir"; sha256?: string }>`.
    1. `reset_staged`: Initialize a fresh Schema v1 DB in `data/.reset-staging-<resetId>/gmcp.sqlite` via `GmcpDatabase.open({ dataDir, dbPath: stagedDbPath, mode: "create_staging", lock })`, run `checkpoint("TRUNCATE")`, `close()`, verify zero sidecars and scratch-copy integrity/consistency, prepare fresh minimal `config.json` bytes, and record `stagedDbSha256` & `stagedConfigSha256` in `data/reset.journal`.
    2. `reset_quarantining`: Close any open live DB (`db.close()`, keeping `DataDirLock` held). Before moving any artifact, inspect `inspectDataDirArtifacts(dataDir)` (excluding `reset.journal`), validate every entry via `lstat` (rejecting symlinks/junctions), record `artifactsToQuarantine` with `kind` (`"file" | "dir"`) and streaming SHA-256 for every regular file (including `gmcp.sqlite`, `-wal`, `-shm`, `-journal`, `config.json`, `config.json.bak`, any pre-existing `restore.journal` and `migration.journal`, `crash.log*`, and legacy JSON/JSONL/text files), and persist `state: "reset_quarantining"` to `data/reset.journal`.
    3. `reset_quarantined`: Move every listed entry in `artifactsToQuarantine` (including `backups/`, `migration-archive/`, `snapshots/`, and any pre-existing `restore.journal` / `migration.journal`) untouched into `quarantineDir`. Confirm `inspectDataDirArtifacts(dataDir)` reports **only** `reset.journal` (zero remaining installation artifacts, without weakening or bypassing `inspectDataDirArtifacts()`).
    4. `db_published` → `config_bak_published` → `config_published` → `committed` → *(journal removed)*: Publish staged fresh `gmcp.sqlite`, `config.json.bak`, and `config.json`, verify hashes and scratch-copy integrity before any mutable live reopen, then remove `data/reset.journal` and `data/.reset-staging-<resetId>/`.
    5. **Factory-reset crash recovery and durable rollback (`reset_rolling_back`):**
       - At `reset_staged` (before any move): remove `stagingDir` and `data/reset.journal` (clean rollback).
       - At `reset_quarantining`: reconcile every entry in `artifactsToQuarantine` (`dataDir` XOR `quarantineDir`, verifying every regular file's SHA-256 against its recorded `sha256`; halt into Safe Recovery Mode if missing from both, present in both, or hash-mismatched). If staging verifies, finish moving remaining entries to `quarantineDir`, advance to `reset_quarantined`, and roll forward. If staging is missing/corrupt, **persist `state: "reset_rolling_back"` to `data/reset.journal` first**, then execute `reset_rolling_back`.
       - At `reset_rolling_back` (independently crash-recoverable rollback): reconcile each entry in `artifactsToQuarantine` across `quarantineDir` and `dataDir`; move each quarantined file/directory back to `dataDir` (`withWindowsRetry`), verify every regular file's SHA-256 matches its recorded `sha256` (restoring any pre-existing `restore.journal` / `migration.journal` byte-identically), and delete `stagingDir` and `data/reset.journal` only after all entries are verified back in `dataDir`. Repeated crashes during `reset_rolling_back` always resume in `reset_rolling_back` and converge deterministically.
       - At `reset_quarantined` through `committed`: apply the same post-rename `data/gmcp.sqlite` check, hash-verified roll-forward, durable `reset_rolling_back` (only if `data/gmcp.sqlite` is absent before `db_published` and staging is missing/corrupt), and pre-reopen journal removal rules as §9.3.
  - `POST /api/recovery/restart` *(requires recovery token)*: Requires `{ confirm: "RESTART" }`. Returns the HTTP `200` `Response` (`{ ok: true, supervised, exitCode }`) **immediately**, and schedules shutdown asynchronously (`setTimeout(..., 0)` / `queueMicrotask`) **after** the handler returns so `await server.stop(false)` drains the response without deadlocking on the active request, then cleanly releases `DataDirLock` and exits with `RESTART_EXIT_CODE = 75` when supervised (so `src/ops/supervisor.ts` restarts GMcp into normal mode) or `0` when unsupervised.

### 9.5 Mandatory Package 34-D Windows regression matrix (`tests/sqlite-recovery.test.ts`)

All 34-D tests run against isolated temp SQLite fixtures on Windows (and CI) with zero production cutover:

1. **Concurrent operations, DB gating, SSE termination & lock ownership:** Serialize backup with `MaintenanceController.saveBootstrapConfig()`; verify one `DataDirLock` remains continuously held across safety backup → DB close → restore → commit → live reopen (blocking a second process); verify maintenance excludes the initiating maintenance request from its own drain counter (zero self-deadlock), proactively terminates passive SSE streams, gates **both** DB reads and writes + background tasks, drains genuine in-flight DB operations before `db.close()`, suspends `TunnelWatchdog` timers and in-flight probes, rebuilds runtime stores after reopen (zero closed-handle errors), and defers automatic idle backups while active calls > 0.
2. **Corrupted backups & immutable verification:** Tampered `gmcp.sqlite`, truncated file, mismatched `manifest.json` SHA-256, foreign-key/record-consistency violation, unsupported `user_version`, or stray `-wal`/`-shm`/`-journal` inside a backup generation are rejected without modifying the live DB or deleting the last known good backup; verify scratch-copy verification creates **zero** `-wal`/`-shm` sidecars inside `data/backups/<generationId>/`.
3. **Config-only, backup-only & corrupt-config safety backup:** Corrupt `config.json` with valid `config.json.bak` recovers cleanly via `kind: "config_backup"` without modifying `gmcp.sqlite`; safety backup during restore falls back to valid `config.json.bak` when `config.json` is corrupt, and cleanly records `safetyBackupGenerationId: null` (preserving raw files in quarantine) when both config files are corrupt.
4. **Disk & Windows I/O failures:** Fault injection (`ENOSPC`, `EACCES`, `EBUSY` sharing violation) during backup staging, restore staging, quarantine, rollback, or config publication leaves the last known good backup intact and recovers/rolls back without data loss.
5. **Unexpected artifacts & journal ownership conflicts:** Dangling symlinks, NTFS junctions, unexpected `-wal`/`-shm`/`-journal` sidecars next to target or staging DBs, tampered journal paths, corrupt/truncated `restore.journal` or `reset.journal`, conflicting `migration.journal` / `reset.journal` on restore (`409`), and factory reset preserving a pre-existing unresolved `restore.journal` (with SHA-256 verification on quarantine and byte-identical restoration on `reset_rolling_back`).
6. **Repeated child-process termination matrix (roll-forward & durable rollback):** Kill child processes at every restore boundary (`candidate_verified`, `safety_backup_created`, `quarantining_originals` mid-move, `originals_quarantined`, post-rename/pre-`db_published`, `db_published`, `config_bak_published`, `config_published`, `committed`, and **repeatedly during `rolling_back`**) and every factory-reset boundary (`reset_staged`, `reset_quarantining` mid-move, `reset_quarantined`, post-rename/pre-`db_published`, publication states, `committed`, and **repeatedly during `reset_rolling_back`**); verify per-artifact hash reconciliation, zero old-sidecar mixing, and post-commit live reopen stability.
7. **Token restoration vs. revocation:** `revokeTokens: true` invokes `await tokenStore.revokeAllMcpTokens()` directly on the staged DB, checkpoints `TRUNCATE`, closes cleanly, verifies via scratch copy, and hashes while keeping the source backup generation byte-identical and sidecar-free; `revokeTokens: false` preserves restored tokens.
8. **Recovery endpoint isolation, reset, restart & `VACUUM INTO` pause:** Verify `server.requestIP(req)` loopback enforcement (including fail-closed `404` on `null`), loopback `Host`-header DNS-rebinding rejection, `404` on proxy/Tailscale headers, `Cache-Control: no-store`, recovery token never exposed in `/admin` HTML, `401` without token on `/api/recovery/*`, `503` on `/health`, crash-safe `FACTORY_RESET` via `reset.journal` + clean `inspectDataDirArtifacts()` verification, non-deadlocking `POST /api/recovery/restart` response delivery + exit code `75` under supervisor, and measured synchronous `VACUUM INTO` pause duration.

---

## 10. Verified file impact register

### Existing backend files
| Path | Change |
| --- | --- |
| `src/index.ts` | Acquire `data/.gmcp.lock`, initialize DB/settings/secrets, wire recovery mode, switch line 115 Tailscale `publicBaseUrl` write to DB `settings`, drain & `db.close(true)` on shutdown |
| `src/config.ts` | Split minimal bootstrap `config.json` (`schemaVersion`, `bindHost`, `port`) from 15 DB `settings` fields; compose existing `AppConfig` DTO; preserve env precedence |
| `src/store/json-store.ts` | Retire application persistence after cutover (34-E); simplify or remove with zero dual backend |
| `src/store/fs-durable.ts` | Bootstrap `config.json`, lockfile, and backup/journal durable writes with bounded Windows retry |
| `src/repos/registry.ts` | SQL row-based registry, transactional policy update + token revocation |
| `src/auth/tokens.ts` | SQL `oauth_access_tokens`, `oauth_refresh_tokens`, `app_secrets.admin_token`; preserve SHA-256 lookup & WP1 grant semantics |
| `src/auth/oauth.ts` | SQL `oauth_clients` + `app_secrets.auth_pin` (retire `auth_pin.txt`); keep `codes` & `pairingCodes` in memory |
| `src/store/goals.ts` | SQL `goals` CRUD, revision & `seq` list-order/offset cursor parity |
| `src/store/steer.ts` | SQL WP2 `steer_notes` state machine (single `.immediate()` tx for `markShown`/`checkAndAcknowledge`) |
| `src/store/snapshots.ts` | SQL `snapshots` metadata + `BLOB` (`NULL` vs empty bytes), preserve lock & 50/repo cap |
| `src/mcp/events.ts` | SQL `events` indexed keyset pagination, bounded retention, SSE after commit; keep `panelByRepo` in memory |
| `src/security/audit.ts` | SQL `audit_events` with logical generation rotation, daily counts, generated JSONL tail/export |
| `src/mcp/server-factory.ts` | Preserve steering & audit failure isolation boundaries |
| `src/mcp/tools/steer.ts` | Preserve `check_notes` contract; adapt only if store signature changes |
| `src/http/routes-admin.ts` | Compose bootstrap/DB config DTO (no-op unchanged `bindHost`/`port`), preserve backwards-compatible string fields for `auditPath` (`:181`) and `authPinPath` (`:388,502,509`, e.g. `gmcp.sqlite` path/label), and back PIN rotation with SQLite `app_secrets` |
| `src/http/routes-admin-v2.ts` | Replace `theme.json` `JsonStore` with SQLite `theme`; add backup/restore/recovery endpoints; preserve DTOs |
| `src/http/routes-oauth.ts` | Update static PIN form hint (remove `data/auth_pin.txt` file reference) |
| `src/http/routes-mcp.ts` | Recovery gate only; preserve WP1 routing |
| `src/http/routes-git.ts`, `src/http/routes-git-actions.ts` | Replace `configStore?: JsonStore<AppConfig>` dependency with settings accessor |
| `src/mcp/transport.ts` | No redesign; verify recovery & session invalidation integration |
| `src/ops/supervisor.ts` | Keep `crash.log`/`crash.log.1` ordinary files; coordinate maintenance/recovery exit codes if needed |
| `.github/workflows/ci.yml` | Add post-`build:exe` Windows compiled `gmcp.exe` runtime smoke step against an isolated temp `GMCP_DATA_DIR` (currently ends after `bun run build:exe` at lines 56–58) |

### Existing frontend files
| Path | Change |
| --- | --- |
| `web/src/App.tsx` | Recovery status banner and loopback-only maintenance screen |
| `web/src/pages/SettingsPage.tsx` | Backup/restore controls, storage status, and changed-field / split bootstrap (`bindHost`/`port`) vs runtime save handling (`commitSave()` at `:264–282`) |
| `web/src/pages/ActivityPage.tsx` | Update `audit.jsonl` rotation wording to logical generation rotation; keep existing API |
| `web/src/pages/ThemePage.tsx` | Remove `data/theme.json` wording |
| `web/src/pages/ClientsAuthPage.tsx` | Update `data/auth_pin.txt` wording to database-backed static PIN |
| `web/src/components/app-shell.tsx` | Verify `data/config.json` restart notice (remains accurate for `port`/`bindHost`) |
| `web/src/pages/RepoWorkspacePage.tsx`, `web/src/pages/ReposPage.tsx` | Regression only (preserve DTOs, `activeRepoId`, revocation) |

### New files & test updates
| Path | Change |
| --- | --- |
| `src/store/database.ts` (new) | Single DB owner, `data/.gmcp.lock`, pragmas, `.immediate()` tx helpers, lifecycle |
| `src/store/schema.ts` (new) | Versioned `STRICT` DDL (`user_version = 1`) and schema/integrity validation |
| `src/store/migrate-legacy.ts` (new) | Offline importer, SHA-256 archive, parity verification, publication journal |
| `src/store/backup.ts` (new) | `VACUUM INTO` verified backup, restore journal, token-revocation prompt handling |
| `tests/sqlite-storage.test.ts`, `tests/sqlite-migration.test.ts`, `tests/sqlite-recovery.test.ts` (new) | DB contracts, concurrency, fixture parity, crash/interruption, backup/restore |
| `scripts/bench-storage.ts` (new) | Reproducible Windows SSD benchmark (sanitized 15.9 MB history + 10k/100k synthetic) |
| Existing legacy-file tests (15 files) | Preserve all behavioral contracts in `tests/steer.test.ts`, `tests/steer-delivery.test.ts`, `tests/wp1-routing-sessions.test.ts`, `tests/oauth.test.ts`, `tests/theme-api.test.ts`, `tests/admin-control.test.ts`, `tests/admin-ui.test.ts`, `tests/backup-guard.test.ts`, `tests/file-lock.test.ts`, `tests/multi-repo.test.ts`, `tests/mutating-tools.test.ts`, `tests/routing.test.ts`, `tests/stage1-hardening.test.ts`, `tests/tools-catalog.test.ts`, and replace `tests/json-store.test.ts` with bootstrap-config + SQLite coverage |

No new dependencies or lockfile changes.

---

## 11. Implementation packages (separate owner approval per package)

| Package | Deliverable | Exit gate |
| --- | --- | --- |
| **34-A** | `database.ts`, `data/.gmcp.lock`, `schema.ts` (`STRICT`), bootstrap `config.json` contract, `bench-storage.ts` | Bun `1.5.0` / SQLite `3.54.1` proof, Windows compiled exe smoke, schema & lock tests, CI green |
| **34-B** | SQL implementations for `registry`, `tokens`, `oauth`/`app_secrets`, `goals`, `steer`, `snapshots`, `theme`, `events`, `audit` | Full behavior parity, transactional concurrency tests, no production cutover yet, CI green |
| **34-C** | `migrate-legacy.ts` offline importer, SHA-256 archive, 3-tier parity validator, verified `TRUNCATE` checkpoint, dual `config.json`/`.bak` publication journal & idempotent crash recovery | Complete fixture inventory (required/optional, missing `steer.json`, orphaned `gmcptest` snapshots, `auth_pin.txt`, legacy unhashed tokens), zero legacy loader calls, full publication-boundary termination + repeated-recovery matrix, CI green |
| **34-D** | `backup.ts` (`VACUUM INTO`), single maintenance controller, crash-safe `restore.journal` + token-revocation choice, Safe Recovery Mode (isolated SQLite fixtures only; production remains JSON until 34-E) | Full §9.5 Windows regression matrix (concurrency, fault injection, repeated process-kill boundaries, token revocation, loopback-only recovery isolation, `VACUUM INTO` pause measurement), CI green |
| **34-E** | Startup integration, remove legacy runtime JSON/JSONL/text writers, final cutover rehearsal & combined WP1–WP4 live acceptance | Full Windows CI, performance & 4h soak gates, live multi-chat Gemini acceptance, independent audit |

Intermediate commits remain runnable on the existing production backend until 34-E cutover (no permanent dual writes). Each package requires explicit approval before coding and independent audit before advancing.

---

## 12. Performance verification

Benchmark sanitized 15.9 MB-class real history + synthetic 10k/100k rows on the same Windows 11 SSD, pinned Bun `1.5.0`, and compiled `gmcp.exe` (cold/warm, ≥3 runs, ≥1,000 measured inserts). Record p50/p95/p99, throughput, event-loop delay, RSS, logical vs physical bytes (including WAL), checkpoint duration, and `VACUUM INTO` pause.

- **Acceptance targets (thresholds, not pre-measured claims):**
  - `p95` event append `< 5 ms`
  - Storage startup `< 50 ms` on representative existing DB (excluding one-time migration)
  - Incremental RSS `< 25 MB`
  - `p95` indexed page/detail query `< 20 ms` (verified with `EXPLAIN QUERY PLAN`, zero full-table scans)
  - Bounded WAL & memory over 4h mixed soak with zero leaked handles
- If `synchronous = FULL` misses a target, profile batching/indexes/payload size first — never silently downgrade durability.

---

## 13. Acceptance gates

- **G1 Inventory:** Every persistent file/caller mapped; zero orphan writers; pinned Bun `1.5.0` / SQLite `3.54.1` and baseline SHA recorded.
- **G2 Schema:** Fresh init & versioned checks; validate `app_meta` identity/init marker before any mutation; `user_version > 1` or mismatched identity rejected without mutation; `STRICT`, `CHECK`, `integrity_check`, and `foreign_key_check` pass; `audit_meta.current_generation` persists across clear + restart.
- **G3 Migration:** Read-only validation of verified immutable `migration-archive/` (zero legacy loader calls, zero silent defaults/pruning); exact raw SQL record counts and canonical hashes per domain/repo/kind/status/generation, `validateStoreRecordConsistency()`, isolated runtime DTO parity, snapshot UTF-8 text losslessness & BLOB SHA-256, audit generation/line order, one-time idempotent import of audit-derived tool events with stable IDs (zero duplicates on retry), `admin_token`/`auth_pin` + hashed/unhashed OAuth token lookup/expiry/refresh-grant parity; verified `TRUNCATE` checkpoint (`busy === 0 && log === checkpointed`) before DB publication; dual minimal `config.json` + `config.json.bak` publication.
- **G4 Atomicity:** Concurrent goal edits, steering add/show/ack, token refresh/revoke, atomic OAuth client deletion + token revocation, registry updates; zero lost updates, cross-repo leakage, premature SSE, or async tx callbacks.
- **G5 Crash & lock matrix:** Legacy `/health` quiesce check + race-safe OS-released `.gmcp.lock` contention across competing processes and maintenance ops on the same `GMCP_DATA_DIR` (different ports, crash release without stale-PID unlink); process termination at **every** publication boundary (`staging_verified` ↔ DB rename ↔ `db_published` ↔ `config.json.bak` ↔ `config_bak_published` ↔ `config.json` ↔ `config_published` ↔ `committed`) including repeated recovery attempts and unknown-artifact refusal; process kill before/during/after commit, backup, and restore; fault injection (disk full, access denied, sharing violation, `SQLITE_BUSY`, malformed source, corrupt/missing DB, unsupported schema). Note: process-kill tests do not prove physical power-loss durability.
- **G6 WP1/WP2 combined live acceptance:** Single rebuild/restart after 34-E audit — two simultaneous Gemini chats targeting different repos through one GMcp instance while repeatedly switching WebUI active repo; verify routing, steering repeat-until-`ackIds`, and persistence across restart; test recovery only in an isolated temp `GMCP_DATA_DIR`.
- **G7 Events & audit:** Equal timestamps, cursor boundaries, global/repo pages, deleted rows, summary/detail isolation, retention, logical audit rotation, reconnect SSE, and failed telemetry isolation.
- **G8 Snapshots:** Empty vs absent file (`BLOB` vs `NULL`), BOM/CRLF text parity, exact revert, failed snapshot blocks edit, repo removal never deletes user files.
- **G9 Backup & recovery:** `VACUUM INTO` from live WAL restores cleanly; failed backup keeps last good; corrupt originals preserved; recovery mode blocks public MCP; restore prompts for token revocation; factory reset explicit.
- **G10 Performance:** Meet Section 12 thresholds + 4h soak with raw hardware/benchmark report.
- **G11 CI:** Frozen root/web install, backend/web typecheck, lint, full test suite, Windows `gmcp.exe` build & post-build smoke (startup, DB open, lock contention, clean shutdown against an isolated temp `GMCP_DATA_DIR`); report exact SHA and all CI jobs.
- **G12 Cutover:** Zero app-owned legacy JSON/JSONL/text writes after restart (except `config.json` & `crash.log`); `migration-archive/` hashes unchanged; owner approval before live data migration.

---

## 14. Official references

- Bun SQLite API: https://bun.com/docs/runtime/sqlite
- Bun transaction API: https://bun.com/reference/bun/sqlite/Database/transaction
- SQLite WAL & release history (3.51.3 / 3.52.0 / 3.53.0 WAL-reset fix): https://www.sqlite.org/wal.html · https://www.sqlite.org/changes.html
- SQLite pragmas: https://www.sqlite.org/pragma.html
- SQLite `VACUUM INTO`: https://www.sqlite.org/lang_vacuum.html
- SQLite transactions & `IMMEDIATE`: https://www.sqlite.org/lang_transaction.html
- SQLite foreign keys: https://www.sqlite.org/foreignkeys.html
- SQLite corruption pitfalls: https://www.sqlite.org/howtocorrupt.html
- SQLite `STRICT` tables: https://www.sqlite.org/stricttables.html
- Repository frozen WP2 baseline: https://github.com/Rajendertyagi/Gmcp/tree/2b9c5fc950f1ecffe0384f860b6db9a6f1018698
