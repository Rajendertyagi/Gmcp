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

## 9. Backup, restore and recovery

- **Backup (`VACUUM INTO`):** Execute `VACUUM INTO ?` outside any transaction with a unique nonexistent target path on the same volume, scheduled during idle/off-peak windows (or explicit owner trigger) so maintenance never competes with active chat bursts. Flush the file, verify `PRAGMA integrity_check` and `PRAGMA foreign_key_check` on an independent readonly connection, and record SHA-256 + `user_version`. Each verified backup generation directory includes `gmcp.sqlite`, `config.json`, and `manifest.json` (never user repos, never logged secrets). Serialize bootstrap config updates during backup. Publish generation atomically only after validation. Retention: last 3 verified daily backups plus pre-migration/pre-restore backups; never delete the last known good generation.
- **Restore:** Owner-only local maintenance action with explicit confirmation. Acquire `data/.gmcp.lock`, stop MCP intake and tunnel, drain active calls, and **take a verified safety backup via `VACUUM INTO` BEFORE closing a healthy database** (when the DB is unhealthy/corrupt, preserve the corrupt DB + `-wal` + `-shm` files separately). Then close the DB (`close(true)`), validate candidate schema/identity/hashes/integrity/config, and use a durable restore journal for crash-safe publication. Move old DB + `-wal` + `-shm` together only after handles are closed (never attach an old WAL to a restored DB). Reopen, validate, invalidate all live MCP sessions, and restart normal service only on success. Because older backups may revive revoked grants, require an explicit owner choice to **revoke restored OAuth/refresh tokens (recommended)** or retain them.
- **Safe Recovery Mode:** Loopback-only (`127.0.0.1`, port from `GMCP_PORT` → readable `config.port` → `8788`), rejecting any proxy/forwarded/Tailscale headers with HTTP `404`. **Authenticated independently of SQLite auth tables:** generate an ephemeral in-memory recovery token per boot, print it to the local owner console (with optional local env override), bootstrap it into the loopback `/admin` recovery HTML page, and require it on all `/api/recovery/*` mutations. **Endpoint contract:** `GET /health` (`503`, `{ ok: false, mode: "recovery", reason }`), `GET /api/recovery/status` (failure diagnostics, verified backups list, journal state — never secrets), `POST /api/recovery/restore` (restore verified backup generation or `config.json.bak` with explicit `revokeTokens: boolean` owner choice), `POST /api/recovery/reset` (owner-confirmed archive/quarantine of existing files + fresh init), and `POST /api/recovery/restart` (exits with `RESTART_EXIT_CODE = 75` under supervisor). All public MCP, OAuth, tunnel, watchdog, and normal admin mutation routes remain unmounted/blocked. Trigger on corrupt/missing DB (when any installation artifact from Section 3 exists), failed `app_meta` identity/integrity check, unsupported `user_version`, corrupt dual `config.json`+`.bak`, or incomplete migration/restore journal. Never overwrite corrupt files or silently initialize an empty DB.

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
| **34-D** | `backup.ts` (`VACUUM INTO`), restore journal + token-revocation choice, Safe Recovery Mode, minimal WebUI updates | Restore rehearsal, fault injection, loopback-only recovery gate, CI green |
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
