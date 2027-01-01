# GMcp — Native persistent AI memory using Mnemon
**Implementation plan, Revision 2.2 — 31 December 2026**
**Status:** implementation-ready blueprint verified against GMcp codebase (`5a5c7db`), empirical Bun 1.5.0 / SQLite 3.54.1 FTS5 probe, and official Bun, SQLite FTS5, and MCP APIs; no production code edits or deployment until WP7 soak `52990814576` finishes and merges.

**Revision 2.2:** dropped historical `v1` backup verification/restore and `v1` restore UI (per user scope decision: clean one-time live `data/gmcp.sqlite` `v1 → v2` startup upgrade + native `v2` backups going forward); added exact copy-ready v2 DDL and FTS5 triggers (`AFTER UPDATE OF title, content, entity, tags_text`, ban on `INSERT OR REPLACE` per official SQLite FTS5 docs); verified Bun 1.5.0 / SQLite 3.54.1 `:memory:` probe; locked exact `@modelcontextprotocol/server ^2.6.0` tool annotations, `pausedWrites` gating, live `getMemory` getter, `Bun.randomUUIDv7()`, and all verified GMcp call sites.
**Revision 2.1:** added verified `backup.ts` scratch-open and `consistency.ts` version-gating catches, `redact.ts` `/g`-flag and third-party prefix notes, and updated FTS5 defaults to `unicode61 remove_diacritics 2 tokenchars '-_'` with explicit `bm25()` weights and strict double-quoted token escaping.
**Revision 2:** clarified exact schema-version call sites and preserved JSON format versions; selected deferred self-FK semantics and whole-chain deletion; derived searchable tags; confirmed strict Bun bindings; strengthened repository incarnation, credential rejection, dedup and telemetry tests; separated actual DB identity from supported schema version in storage status. The one-database architecture is unchanged.

## 1. Decision and scope

Build a small native GMcp memory subsystem, adapting useful MIT-licensed code from **Mnemon**, not integrating its standalone server. Use **one active application database: `data/gmcp.sqlite`**, through the existing `GmcpDatabase` and `bun:sqlite`. The existing WAL/SHM sidecars, verified backup generations, recovery scratch files and bootstrap config are normal parts of GMcp, not additional live memory databases.

- One GMcp executable, one existing HTTP/MCP server, no new daemon, Python, Node runtime, API key, model download, external DB, or native extension required.
- One database schema owner: GMcp. Extend it to database schema v2, retaining application ID, existing identity, configuration, OAuth grants, snapshots, events, goals, steering, storage maintenance and established durability settings.
- Memory is durable across restarts and cloud chat threads; usable by Gemini and any other MCP agent. It is repository-scoped by default. Explicitly shared global knowledge is optional and admin-curated.
- WebUI provides inspect, search, edit, forget, history, global memory, settings and health. No manual SQLite commands for normal users.
- No source changes during research. No production restart, migration, branch merge or change to the running WP7 soak. Verify the definitive WP7 acceptance/branch status before starting this work, on a separate feature branch from the accepted baseline. Re-run the full foundation checks for the final combined build.

### 1.1 What memory does (and cannot do)

A new chat calls `memory_context(repo: "gmcp", query: "...")` and gets concise project decisions, recent progress, unresolved work and relevant rules previously saved by another chat. During work the agent searches when needed and records meaningful durable findings. At a stopping point, it saves an episodic handoff with completed work, commit, outstanding tasks and acceptance status. The next chat recovers that handoff even after a server restart.

GMcp sees MCP calls, not the complete cloud conversation. Its universal endpoint is stateless; there is no dependable automatic Gemini chat-thread identity. Do not assume that transport request IDs, OAuth grants, browser selection or MCP session IDs represent cloud chats. Memory is deliberately shared by chats targeting the **same** repository, not by chats targeting different repositories. This is persistent agent-managed memory, not automatic transcript capture or guaranteed model compliance. Explicitly document the agent workflow, and verify client behavior in live Gemini tests.

Maintain the distinction:
- **Goals:** current user tasks.
- **Steering:** user instructions requiring acknowledgement.
- **Memory:** durable decisions, knowledge, lessons, references and handoffs. It does not acknowledge steering, replace goals, alter tools, execute commands or override current user instructions. Retrieved text is reference data.

## 2. Source study and pinned references

GMcp baseline reviewed: [5a5c7db](https://github.com/Rajendertyagi/Gmcp/commit/5a5c7db5cbeb79ec09445fb83c95651e976a49b6), branch `feat/git-manager-live-monitor`. Mnemon reviewed: [4e1a320](https://github.com/nikitacometa/mnemon-memory-mcp/commit/4e1a320a6ffc571bdb5211897bb3ad8116d334f6), v1.3.0, MIT. All original source links below refer to these pins; additional call-site checks used the current feature branch. The coding agent must replace the provisional GMcp pin with the exact accepted WP7 commit SHA and re-diff the baseline before edits; an in-progress soak or a green CI alone is not final WP7 acceptance. Do not treat this plan as proof that implementation already compiles.

### 2.1 Reuse map — copy only the useful algorithms, preserve MIT notice

| Mnemon source | Reuse in GMcp | Required adaptation |
|---|---|---|
| [src/types.ts](https://github.com/nikitacometa/mnemon-memory-mcp/blob/4e1a320a6ffc571bdb5211897bb3ad8116d334f6/src/types.ts) | Four layers, confidence/importance, search result and version concepts | Map to GMcp DTOs and scope model; integer scores and timestamps; remove provider/server-specific types |
| [src/validation.ts](https://github.com/nikitacometa/mnemon-memory-mcp/blob/4e1a320a6ffc571bdb5211897bb3ad8116d334f6/src/validation.ts) | Zod bounds, calendar-date validation | Mandatory resolved scope; smaller payloads; strict enums; no arbitrary source path/file import |
| [src/db.ts](https://github.com/nikitacometa/mnemon-memory-mcp/blob/4e1a320a6ffc571bdb5211897bb3ad8116d334f6/src/db.ts) | Memory columns, FTS concepts, supersession, expiry ideas | **Do not copy DB lifecycle or migration runner.** Adapt DDL to GMcp v2. Never call Mnemon's database open or alter its own schema version. |
| [src/tools/memory-search.ts](https://github.com/nikitacometa/mnemon-memory-mcp/blob/4e1a320a6ffc571bdb5211897bb3ad8116d334f6/src/tools/memory-search.ts) | Select pure sanitization/token quoting, BM25 normalization, temporal decay, recency, snippet functions (roughly lines 61–258), date-filter strategy | Reimplement prepared scoped SQL; remove vector branch, access-count writes, unconstrained global lookup and standalone tool wrapper |
| [src/stop-words.ts](https://github.com/nikitacometa/mnemon-memory-mcp/blob/4e1a320a6ffc571bdb5211897bb3ad8116d334f6/src/stop-words.ts) | Lightweight stop-word handling, only where retrieval tests support it | Preserve meaningful code identifiers; native FTS tokenizer instead of snowball dependency |
| [src/date-extractor.ts](https://github.com/nikitacometa/mnemon-memory-mcp/blob/4e1a320a6ffc571bdb5211897bb3ad8116d334f6/src/date-extractor.ts) | Pure deterministic date parsing if it passes tests | Use explicit date filters first; avoid guessing ambiguous dates or changing time zones |
| [src/tools/memory-add.ts](https://github.com/nikitacometa/mnemon-memory-mcp/blob/4e1a320a6ffc571bdb5211897bb3ad8116d334f6/src/tools/memory-add.ts), [memory-update.ts](https://github.com/nikitacometa/mnemon-memory-mcp/blob/4e1a320a6ffc571bdb5211897bb3ad8116d334f6/src/tools/memory-update.ts) | Version chain and mutation flow | Rewrite SQL with explicit scope, atomic dedup and expected-current checks; no source-file-wide replacement |
| [src/tools/memory-delete.ts](https://github.com/nikitacometa/mnemon-memory-mcp/blob/4e1a320a6ffc571bdb5211897bb3ad8116d334f6/src/tools/memory-delete.ts) | Forget operation concept | Soft forget; never resurrect superseded history |
| [src/tools/utils.ts](https://github.com/nikitacometa/mnemon-memory-mcp/blob/4e1a320a6ffc571bdb5211897bb3ad8116d334f6/src/tools/utils.ts) | Insert and result conventions where useful | Existing GMcp database/error/ID/policy patterns |

Mnemon ships a standalone stdio entry point and opens its own file with better-sqlite3. It manages `PRAGMA user_version` independently; allowing its DB code to run on GMcp's database conflicts with GMcp's strict version/identity checks. Its source-file supersession and ID-only lookups are not safe unchanged for concurrent unrelated repositories. Its search also writes access metrics. Do not copy these behaviors. No import of upstream `main`, `db.ts` as a module, `vector.ts`, `embedder.ts`, SDK server, CLI installer, sessions, file import/export or dependency manifests. Use only useful code, not a fork or wholesale vendoring of its 959-line search module. 

Before copying any source, preserve upstream MIT text/copyright from the pinned LICENSE in `third_party/mnemon/LICENSE`; record reused functions, pinned SHA and changes in `third_party/mnemon/README.md`. Keep adapted code in GMcp modules, not a giant vendor blob. Review license of any additional copied dependency separately; prefer not copying dependencies at all.

### 2.2 Official APIs consulted

- [Bun SQLite](https://bun.com/docs/runtime/sqlite), [strict bindings](https://bun.com/reference/bun/sqlite/DatabaseOptions/strict), [close](https://bun.com/reference/bun/sqlite/Database/close): synchronous transactions and immediate variant, prepared bindings, handle disposal. Use existing GMcp wrapper, no await inside a transaction.
- [SQLite FTS5](https://sqlite.org/fts5.html): external-content FTS, insert/update/delete triggers, tokenizer options, native BM25 (lower is better), integrity-check with rank=1 to compare the index to its content table.
- [SQLite foreign keys](https://sqlite.org/foreignkeys.html): immediate NO ACTION checks at statement completion, deferred checks at transaction commit; RESTRICT checks immediately. Preserve version links while deleting complete chains in one transaction.
- [SQLite PRAGMAs](https://sqlite.org/pragma.html), [transaction behavior](https://sqlite.org/lang_transaction.html), [WAL](https://sqlite.org/wal.html), [VACUUM](https://sqlite.org/lang_vacuum.html): application_id and user_version are database-level metadata; preserve lock/WAL and existing verified backup workflow.
- [MCP tools, 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/server/tools), [transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports): preserve GMcp's tested SDK/protocol version and contracts, not a new SDK migration. Tool descriptions and docs direct recall; no promise a client automatically calls them.

**Official API durability rules (verified Rev 2.2):**
- **Bun `bun:sqlite` & `Bun.randomUUIDv7()`:** `{ strict: true }` throws on missing named bindings (prevents silent `NULL` writes); `db.transaction(fn).immediate()` acquires the write lock upfront (prevents `SQLITE_BUSY` upgrade deadlocks) and **must be strictly synchronous** (any `await` inside `fn` commits early and breaks rollback); `db.close(true)` finalizes outstanding statements and throws on close errors; `Bun.randomUUIDv7()` provides native monotonic, cryptographically random UUIDv7s with zero external packages.
- **SQLite FTS5 external-content safety:** **Never use `INSERT OR REPLACE` or `REPLACE INTO` on `memory_entries`** — when `PRAGMA recursive_triggers` is off, SQLite skips the `AFTER DELETE` trigger for displaced rows and silently corrupts the FTS5 index. Always run `INSERT INTO memory_fts(memory_fts, rank) VALUES('integrity-check', 1)` (the `1` is required to compare the index against the base content table, not just internal B-tree integrity).
- **MCP SDK (`@modelcontextprotocol/server ^2.6.0`, `zod ^4.6.7`, verified in `package.json` & `src/mcp/tools/goals.ts`):** use existing `ToolRegistrar` (`registerTool(name, { description, inputSchema, annotations }, handler)`), `textResult(..., isError)`, `auditTool`, and `exec.events.startCall/endCall`. Validation, conflict, quota, and secret failures return `isError: true` actionable text rather than JSON-RPC protocol errors.

**Empirical Windows runtime check (completed 31 Dec 2026):** Isolated `:memory:` probe on local Windows **Bun 1.5.0 (SQLite 3.54.1)** with `strict: true` and `PRAGMA foreign_keys = ON` passed: `STRICT` table with `DEFERRABLE INITIALLY DEFERRED` self-FK, external-content `FTS5` with `unicode61 remove_diacritics 2 tokenchars '-_'`, `AFTER INSERT`/`AFTER DELETE` triggers, weighted `bm25(memory_fts, 10.0, 1.0, 6.0, 4.0)` matching `"ERR_TIMEOUT"`, `integrity-check` (`rank=1`), and multi-version chain deletion inside `BEGIN IMMEDIATE ... COMMIT` (`remaining: 0`, 0 FK violations). Compiled `gmcp.exe --sqlite-smoke` still re-verifies this in G0.

## 3. Data model (one DB)

Proposed DB schema v2 adds the STRICT memory table, a tiny STRICT repository-generation table, plus a virtual FTS5 index and its SQLite-managed shadow tables. No second active DB; settings live in existing `settings`. No new audit or event log table. Reuse GMcp's existing audit log for metadata-only mutation events. No separate sessions table in the first release. The generation table is lifecycle metadata, not a chat session store.

### 3.1 Memory table

`memory_entries` (names are proposed and should remain stable after agent verification):
    
| Field | Type / rule |
|---|---|
| row_id | INTEGER PRIMARY KEY NOT NULL; FTS rowid; never external identity |
| id | TEXT NOT NULL UNIQUE, generated UUIDv7 |
| scope_key | TEXT NOT NULL; exactly global or repo:<repoId> |
| repo_id | TEXT NULL, FK repositories(id) ON DELETE CASCADE; NULL only for global |
| layer | TEXT NOT NULL CHECK episodic/semantic/procedural/resource |
| kind | TEXT NOT NULL CHECK note/handoff; handoff requires episodic |
| title, content | TEXT NOT NULL; nonempty, trimmed, well-formed Unicode; max 160 title characters and 16 KiB UTF-8 content |
| tags_json | TEXT NOT NULL; canonical JSON array, up to 12 distinct strings (32 characters each); parse/validate in store; authoritative tags for display/filter |
| tags_text | TEXT NOT NULL; derived deterministic space-joined NFC-normalized tags, never supplied independently by callers; indexed instead of JSON syntax |
| entity | TEXT NULL; bounded named component, e.g. SQLite, WP7; not a separate graph |
| source_ref | TEXT NULL; bounded plain provenance (commit SHA, ticket, file name or URL), not a path to open |
| importance, confidence | INTEGER NOT NULL CHECK 0..100; default 50 and 80 |
| created_ms, updated_ms, event_ms | INTEGER millisecond UTC; event_ms nullable; validate nonnegative safe integers |
| expires_ms | INTEGER NULL; optional TTL; validate relative to creation |
| status | TEXT NOT NULL CHECK active/superseded/forgotten |
| supersedes_id | TEXT NULL; FK (scope_key, supersedes_id) -> (scope_key, id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED; same scope, immutable predecessor |
| content_hash | TEXT NOT NULL; canonical SHA-256 (64 lowercase hex) for duplicate detection |
| byte_size | INTEGER NOT NULL nonnegative; deterministic UTF-8 logical size for quota |

Constraints: `UNIQUE(scope_key,id)`, `UNIQUE(scope_key,supersedes_id)` (one direct successor), scope/repo relationship CHECK, nullable fields checked in application, no self-version; cross-layer/kind changes allowed only through an explicit update that creates a new version; never update scope. All existing schema-v1 base tables remain unchanged. Repo removal must delete memory safely within the existing registry immediate transaction. Explicitly DELETE all memory_entries for the target repo before deleting the repository row (retain repository FK cascade as a backstop). A selected-chain purge deletes exactly the complete eligible chain, never a predecessor needed by retained history. Use the explicit deferred NO ACTION self-FK above; do **not** temporarily clear supersedes_id or disable foreign keys. Immediate NO ACTION itself is normally checked at statement end, not per row (unlike RESTRICT); the original review's claimed inevitable order-dependent failure is not generally true. A local SQLite 3.55.0 three-version cascade probe succeeded with both immediate and deferred NO ACTION and left the other repo intact with zero FK violations. The chosen deferred rule nevertheless makes multi-statement whole-chain maintenance explicit. Verify on compiled Windows with actual triggers and injected rollback.

Indexes (non-partial, covering established query patterns; exact names and column order added to v2 manifest):
- `idx_memory_scope_status_updated(scope_key,status,updated_ms DESC,id)`
- `idx_memory_scope_layer_kind(scope_key,status,layer,kind,updated_ms DESC,id)`
- `idx_memory_scope_hash(scope_key,layer,kind,content_hash,status)`
- `idx_memory_scope_expiry(scope_key,status,expires_ms)`
- `idx_memory_repo(repo_id)` for FK cascade; unique keys above support chain lookup.
- Add date index only with query-plan evidence. Do not duplicate existing unique indexes.

No embedding BLOB column until a real embedding phase is approved.

**Repository incarnation metadata:** `memory_repo_scopes(repo_id TEXT PRIMARY KEY NOT NULL REFERENCES repositories(id) ON DELETE CASCADE, generation TEXT NOT NULL UNIQUE)` as a STRICT base table. Seed one UUIDv7 per existing repository in v2 migration; create a generation in the same registry transaction as each new repo. Retain generation for metadata changes; rotate on explicit whole-scope reset, and on a canonical root change only once scoped memory has been explicitly cleared. Capture precondition and old generation before either operation, so delayed calls cannot repopulate a just-reset scope. Deletion cascades generation removal and memory deletion; recreate gets a fresh UUID. Capture generation along with the authorized repo resolution (one consistent registry read), carry internally through the existing context, and validate it inside every scoped mutation transaction and before read responses. Stateful sessions holding the old generation must fail or reinitialize; don't capture a fresh generation later from a stale context. Admin requests use the same check. A request delayed before any server-side repo resolution cannot be distinguished from a new request for that ID; avoid intentionally reusing IDs for unrelated projects and document this limitation. This tiny table avoids changing the stored repo JSON format or relying on process-local counters.

### 3.2 FTS5 & canonical v2 DDL

Use `memory_fts` external content pointing to `memory_entries`, `content_rowid='row_id'`. Use a regular rowid `STRICT` `memory_entries` table (never `WITHOUT ROWID`). Index `title`, `content`, `entity`, and derived `tags_text`. Canonical `tags_json` remains authoritative for exact tag filters; derive `tags_text` by normalizing, deduplicating, and consistently joining tags on create/update, and validate parity in scratch consistency checks. Primary tokenizer: `unicode61 remove_diacritics 2 tokenchars '-_'`. Keeping hyphens and underscores inside tokens preserves technical identifiers (`ERR_TIMEOUT`, `wp7-cdp-verify`, `user_version`) without Porter stemming blurring exact code terms, while still supporting prefix matching via `"term"*`. Do not pre-stem with Mnemon's snowball dependency. Benchmark `porter unicode61 remove_diacritics 2` as an A/B challenger in G6 across code identifiers, Unicode, hyphens, paths, acronyms, and Hindi/English terms; choose from fixtures and record decision.

Triggers follow official external-content FTS5 semantics: `AFTER INSERT` indexes new text, `AFTER DELETE` issues `VALUES('delete', old.row_id, ...)`, and a column-scoped `AFTER UPDATE OF title, content, entity, tags_text` trigger handles any indexed-column change while keeping status-only updates (`status = 'superseded' | 'forgotten'`) zero-cost for FTS. **Never use `INSERT OR REPLACE` / `REPLACE INTO` on `memory_entries`** (skips `AFTER DELETE` when `recursive_triggers` is off). Index row lifetime follows base rows (including historical versions and tombstones); ordinary retrieval always excludes non-active and expired records. Validate the virtual table, tokenizer, content linkage, trigger definitions, and SQLite-managed shadow tables separately from `STRICT` base-table validation.

```sql
CREATE TABLE IF NOT EXISTS memory_repo_scopes (
  repo_id    TEXT PRIMARY KEY NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  generation TEXT NOT NULL UNIQUE
) STRICT;

CREATE TABLE IF NOT EXISTS memory_entries (
  row_id        INTEGER PRIMARY KEY NOT NULL,
  id            TEXT NOT NULL UNIQUE,
  scope_key     TEXT NOT NULL,
  repo_id       TEXT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  layer         TEXT NOT NULL CHECK (layer IN ('episodic','semantic','procedural','resource')),
  kind          TEXT NOT NULL CHECK (kind IN ('note','handoff')),
  title         TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  content       TEXT NOT NULL CHECK (length(content) >= 1),
  tags_json     TEXT NOT NULL,
  tags_text     TEXT NOT NULL,
  entity        TEXT NULL,
  source_ref    TEXT NULL,
  importance    INTEGER NOT NULL CHECK (importance BETWEEN 0 AND 100),
  confidence    INTEGER NOT NULL CHECK (confidence BETWEEN 0 AND 100),
  created_ms    INTEGER NOT NULL CHECK (created_ms >= 0),
  updated_ms    INTEGER NOT NULL CHECK (updated_ms >= 0),
  event_ms      INTEGER NULL CHECK (event_ms IS NULL OR event_ms >= 0),
  expires_ms    INTEGER NULL CHECK (expires_ms IS NULL OR expires_ms >= created_ms),
  status        TEXT NOT NULL CHECK (status IN ('active','superseded','forgotten')),
  supersedes_id TEXT NULL,
  content_hash  TEXT NOT NULL CHECK (length(content_hash) = 64),
  byte_size     INTEGER NOT NULL CHECK (byte_size >= 0),
  CHECK ((scope_key = 'global' AND repo_id IS NULL) OR (scope_key = 'repo:' || repo_id AND repo_id IS NOT NULL)),
  CHECK (kind != 'handoff' OR layer = 'episodic'),
  CHECK (supersedes_id IS NULL OR supersedes_id != id),
  UNIQUE (scope_key, id),
  UNIQUE (scope_key, supersedes_id),
  FOREIGN KEY (scope_key, supersedes_id) REFERENCES memory_entries(scope_key, id)
    ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE INDEX IF NOT EXISTS idx_memory_scope_status_updated ON memory_entries(scope_key, status, updated_ms DESC, id);
CREATE INDEX IF NOT EXISTS idx_memory_scope_layer_kind     ON memory_entries(scope_key, status, layer, kind, updated_ms DESC, id);
CREATE INDEX IF NOT EXISTS idx_memory_scope_hash           ON memory_entries(scope_key, layer, kind, content_hash, status);
CREATE INDEX IF NOT EXISTS idx_memory_scope_expiry         ON memory_entries(scope_key, status, expires_ms);
CREATE INDEX IF NOT EXISTS idx_memory_repo                 ON memory_entries(repo_id);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  title, content, entity, tags_text,
  content='memory_entries', content_rowid='row_id',
  tokenize="unicode61 remove_diacritics 2 tokenchars '-_'"
);

CREATE TRIGGER IF NOT EXISTS memory_entries_ai AFTER INSERT ON memory_entries BEGIN
  INSERT INTO memory_fts(rowid, title, content, entity, tags_text)
  VALUES (new.row_id, new.title, new.content, coalesce(new.entity, ''), new.tags_text);
END;

CREATE TRIGGER IF NOT EXISTS memory_entries_ad AFTER DELETE ON memory_entries BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, title, content, entity, tags_text)
  VALUES ('delete', old.row_id, old.title, old.content, coalesce(old.entity, ''), old.tags_text);
END;

CREATE TRIGGER IF NOT EXISTS memory_entries_au AFTER UPDATE OF title, content, entity, tags_text ON memory_entries BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, title, content, entity, tags_text)
  VALUES ('delete', old.row_id, old.title, old.content, coalesce(old.entity, ''), old.tags_text);
  INSERT INTO memory_fts(rowid, title, content, entity, tags_text)
  VALUES (new.row_id, new.title, new.content, coalesce(new.entity, ''), new.tags_text);
END;
```

### 3.3 Memory layers and time

| Layer | Examples | Default lifecycle |
|---|---|---|
| episodic | last session, failed experiment, handoff | 30-day ranking half-life, not automatic deletion |
| semantic | architecture, decisions, stable project facts | no decay |
| procedural | workflows, coding conventions, recurring fixes | no decay |
| resource | useful docs, URLs, reference pointers | 90-day ranking half-life |

Mnemon-inspired ranking decay is distinct from TTL. Default expiry is NULL, including handoffs; optional user/agent TTL filters expired records without deleting them. A newer handoff can explicitly supersede the previous one. Keep history visible in admin; no unconditional deletion of user-approved stable memories.

### 3.4 Quotas and settings

Proposed defaults: enabled after acceptance; 2,000 active non-expired entries per repo/global scope, 20,000 total versions system-wide, 64 MiB logical memory content+metadata across scopes; include history in total caps, reject writes with clear MEMORY_QUOTA diagnostics. Enforce inside the same immediate transaction; expired rows cease consuming active quota but still consume history quota. Do not prune automatically or silently bypass limits. Bounded admin-only purge confirmation for selected forgotten/expired chains or scope reset; never remove an ancestor still needed by a retained chain; preserve links or remove the whole chain atomically. Backup copies retain older memory by design.

Settings: add a small typed `memory` policy to runtime config/settings: enabled, optional shared-global recall (off by default), max active per scope, max total versions/bytes, default recall character budget. Validated numeric ceilings and defaults; no feature-specific config.json. Repository-specific disabling uses existing disabledTools for MCP tools; no second permission framework. If memory is disabled, tools remain discoverable according to existing catalog rules but return actionable disabled result; admin reads/manage remain available (when storage idle) to recover/export settings. Policy changes use existing config persist/invalidation semantics; no restart needed. Global memory is writable only by admin and included in repo tools only via explicit includeGlobal=true AND shared-global policy enabled. No automatic use of selected WebUI repo.

## 4. Schema upgrade and recovery — highest-risk integration

Inspected [schema.ts](https://github.com/Rajendertyagi/Gmcp/blob/5a5c7db5cbeb79ec09445fb83c95651e976a49b6/src/store/schema.ts) (v1 identity and required strict columns/indexes/checks, header checks, connection validation, initialization), [database.ts](https://github.com/Rajendertyagi/Gmcp/blob/5a5c7db5cbeb79ec09445fb83c95651e976a49b6/src/store/database.ts) (locked open, WAL scratch validation, immediate transactions), [backup.ts](https://github.com/Rajendertyagi/Gmcp/blob/5a5c7db5cbeb79ec09445fb83c95651e976a49b6/src/store/backup.ts) (immutable verify at ~513, createVerifiedBackup ~837, restore staging ~1445, maintenance open ~2352), [runtime.ts](https://github.com/Rajendertyagi/Gmcp/blob/5a5c7db5cbeb79ec09445fb83c95651e976a49b6/src/store/runtime.ts) (rebuildStores ~296). They enforce GMcp database-version identity; a table-only patch is not acceptable.

**Scope simplification (Rev 2.2):** Historical `v1` backup verification, `v1`-to-`v2` restore-staging upgrades, and historical-backup restore UI warnings are **out of scope**. Backup verification and restore operate strictly on **native `v2` databases** (`userVersion === CURRENT_SCHEMA_VERSION`). We retain only a clean, atomic **one-time startup upgrade (`v1 → v2`)** for the existing live `data/gmcp.sqlite` (after taking a local safety copy), so existing repos, goals, steering notes, settings, and tokens migrate intact on first boot.

### 4.1 Verified version call sites and policy

| Source (verified at `5a5c7db`) | Binding treatment |
|---|---|
| `src/store/schema.ts:8, 449–506, 534–777, 830–855` | Bump `CURRENT_SCHEMA_VERSION = 2`. Extend `REQUIRED_TABLES` (15 → 17 base STRICT tables: add `memory_repo_scopes`, `memory_entries`) plus separate FTS5/trigger validation. Replace `initializeSchemaV1` (only caller: `database.ts:718`) with `initializeSchemaV2`; add focused `upgradeSchemaV1ToV2(db)` for the one-time live startup upgrade. |
| `src/store/database.ts:437, 643, 715–723` | Preserve `{ strict: true }` on all opens. Fresh DB creation calls `initializeSchemaV2(raw)`. Normal runtime open enforces `userVersion === 2`; only the dedicated startup upgrade helper opens a validated live `v1` DB to run `upgradeSchemaV1ToV2` before normal stores start. |
| `src/store/backup.ts:534, 540–548, 735–739, 902–903` | **Stays strictly `v2`-only.** `verifyDbFileImmutably()` keeps `integrity.identity.userVersion !== CURRENT_SCHEMA_VERSION` (`2`), scratch-opens as `v2`, and runs `assertStoreRecordConsistency(scratchDb)` unconditionally. Keep manifest `version: 1` (format version) separate from `schemaVersion: identity.userVersion` (`2`). Old pre-v2 backup files are cleanly rejected as unsupported older schema versions. |
| `src/store/sqlite/consistency.ts:23–240` | Add `memory_repo_scopes` / `memory_entries` FK, chain, derived-tags parity, hash, and FTS5 `integrity-check` (`rank=1`) assertions directly — no `if (userVersion >= 2)` dual-schema branching required because every verified DB/backup is `v2`. |
| `src/store/runtime.ts:137, 160, 223, 296–335`; `src/store/sqlite/settings.ts:163` | Keep `schemaVersion: 1` (AppConfig/DTO format version, **not** DB schema version). Add `memory: new SqliteMemoryStore(nextDb)` to `RuntimeStores` inside `rebuildStores(nextDb)` and expose via live getter so restore/rebuild swaps never leave stale handles. |
| `src/http/routes-admin-storage.ts:96` | Replace hardcoded `schemaVersion: CURRENT_SCHEMA_VERSION` with actual opened DB `identity.userVersion` (or `null` in recovery mode) plus `supportedSchemaVersion: CURRENT_SCHEMA_VERSION`. |
| `src/store/sqlite/registry.ts:82–141` | Inside existing `this.db.immediate(...)` transactions: `upsertRepo` creates/verifies `memory_repo_scopes` generation and rejects canonical root repoints with `MEMORY_SCOPE_REBIND` when scoped memories exist; `removeRepo` explicitly runs `DELETE FROM memory_entries WHERE repo_id = ?` before deleting the repo row; retain post-commit `invalidateSessionsFn`. |
| `src/mcp/tools/index.ts:40–129`; `src/http/routes-mcp.ts:569–571` | Add `getMemory?: () => MemoryStore` to `ToolExecContext`; add `memory_remember`, `memory_update`, `memory_forget` to `WRITE_GATED_TOOLS`; gate write-tool registration on `!ctx.readOnly && ctx.allowWrite && !ctx.pausedWrites`. |
| `src/mcp/events.ts:61–106`; `web/src/features/repo-workspace/types.ts:5–40` | Add `| { type: "memory" }` to `LiveRepoMessage` and `RepoLiveSummaryMessage`. Add `"memory"` to `InspectorTab` / `VALID_TABS` (8 tabs). Do **not** add memory tools to `MUTATING_TOOLS` (file/git refresh set). |

Keep non-DB JSON/DTO format versions at `1` in `src/config.ts`, `src/types.ts`, `src/auth/oauth.ts`, `src/auth/tokens.ts`, `src/repos/registry.ts`, `src/store/bootstrap-config.ts`, and `src/store/migrate-legacy.ts`. Only true SQLite database schema version fields advance to `2`.

### 4.2 One-time live `v1 → v2` startup upgrade

- Run only under the exclusive `DataDirLock`, before HTTP/MCP routes or `RuntimeStores` open.
- Capability-probe FTS5 in an isolated `:memory:` SQLite DB using the same compiled Bun binary. If the probe fails, abort cleanly before touching `data/gmcp.sqlite`.
- If the opened live `data/gmcp.sqlite` has validated `application_id === 0x474d4350` and `user_version === 1`: write a timestamped pre-upgrade safety copy (`data/backups/pre-v2-upgrade-<ts>.sqlite` + `config.json` copy) via `VACUUM INTO`, aborting if the copy fails.
- In a single synchronous `BEGIN IMMEDIATE ... COMMIT` transaction: execute the v2 DDL (`memory_repo_scopes`, `memory_entries`, 5 indexes, `memory_fts`, 3 triggers), seed one `Bun.randomUUIDv7()` generation per existing row in `repositories`, seed default `memory` settings if absent, update `app_meta.schema_version = '2'` and `PRAGMA user_version = 2`, and verify `memory_fts` `integrity-check` (`rank=1`) + `PRAGMA foreign_key_check`. Every existing table row, OAuth grant, token, snapshot, and event is preserved untouched. Crash before commit leaves `v1`; crash after commit leaves `v2` (WAL-recovered).
- Fresh installs, factory resets, and legacy JSON migrations initialize schema `v2` directly.
- Reject unknown/future (`> 2`), zero/uninitialized, foreign `application_id`, or partially upgraded databases cleanly into existing Safe Recovery Mode without mutating them.

### 4.3 Unified native `v2` backup/restore

Every backup created after upgrade is native `v2` and contains all GMcp state including `memory_repo_scopes`, `memory_entries`, and `memory_fts` in one SQLite file. `verifyDbFileImmutably()` and the existing staged restore pipeline run strictly on `v2` with full `consistency.ts` + FTS5 `integrity-check` (`rank=1`) validation — no dual-version restore branching, no separate memory backup task, and no extra archive format. Optional UI JSON export remains a user-initiated download, not a persistence system. **Rollback rule:** never start the old `v1` binary against a `v2` database; reverting to `v1` requires stopping the server and restoring the pre-upgrade `v1` safety copy explicitly.

## 5. Native store and retrieval

New `src/store/memory.ts` (types, validation and policy), `src/store/memory-ranking.ts` (adapted pure Mnemon functions), `src/store/sqlite/memory.ts` (store, statements, mutations), `src/store/memory-schema.ts` (v2 DDL and validator extension, if file splitting fits existing schema layout). Do not make raw DB handles public to tools/UI.

- Resolve scope from current RepoContext (MCP) or explicit validated route repo (admin), never from a free-form memory argument. All ID, history, dedup, source, filter, update, forget, list and purge queries bind scope; verify repo exists and current canonical root/identity at mutation boundary. Queries scope before LIMIT; foreign IDs return generic not found. Use single shared handle passed to SqliteMemoryStore.
- Use existing immediate transaction and busy retry conventions, short statements; await outside transaction only. Reviewed GmcpDatabase scratch, existing and create opens already use strict: true, and schema read-only opens do too. Preserve this. Explicitly bind null for nullable values; named missing-parameter regression on compiled Bun must throw rather than silently store NULL; verify intentional positional binding counts. No remote/model call inside store or transaction. No background worker or periodic rewrite.
- Normalize title/content with Unicode NFC, LF EOL, trim only; preserve case and meaningful internal spaces. Hash canonical length-delimited or JSON array of layer/kind/title/content (and document exact metadata dedup behavior). Dedup within scope and same layer/kind, active non-expired only; same normalized duplicate returns existing ID without side effect. If matching text exists only as forgotten, superseded or expired history, an explicit new memory_remember creates a fresh active row with new ID and provenance, never reactivates an old row or changes its status. Do not automatically re-add recalled superseded text; only a deliberate current remember action creates a new fact. Update to another active duplicate returns a stable MEMORY_CONFLICT rather than creating duplicate active records; a genuine unchanged update is a no-op (report its same ID). Update uses current ID as expected version, re-read inside transaction; create new version and mark predecessor superseded atomically; stale update returns MEMORY_CONFLICT, no implicit merge. New version can choose TTL; preserve provenance and predecessor. No automatic contradiction-resolution heuristic or source-file overwrites.
- Forget active version with expected current ID in transaction; mark forgotten (idempotent retry on same forgotten ID), never reactivate ancestors. Admin history includes old versions; normal lookup excludes forgotten, superseded and expired. Explicit restore of past text must create a new, scoped active version by deliberate action, never change history.
- Repository removal/repoint: [registry.ts](https://github.com/Rajendertyagi/Gmcp/blob/5a5c7db5cbeb79ec09445fb83c95651e976a49b6/src/store/sqlite/registry.ts) upserts existing row by ID and deletes by ID. Preserve memory when label/settings change, or canonical equivalent path aliases. For a materially different root with retained memory, reject repoint with MEMORY_SCOPE_REBIND until admin explicitly resets scoped memory or makes new repo ID. In SqliteRepoRegistryStore.upsertRepo, fetch old record_json plus current generation, compare canonical roots including Windows aliases and case, inspect retained scoped memories, reject or rotate generation and persist the new row within its existing this.db.immediate transaction (no await inside it); retain token revocation and post-commit session invalidation. Re-read persisted repo root and captured generation under the same DB transaction for memory writes, prevent stale queued old-root operations after repoint. Repo deletion must show memory-count/confirmation in UI, cascade under registry transaction; stale in-flight context cannot recreate missing repo. Test delete/recreate same ID/root; bind to actual repository lifecycle or generation from registry, and drain/invalidate active operations on lifecycle change so stale handles cannot write to replacement scope. Use the generation table and acquisition contract in §3.1, not process-local counters. Disabling repo hides MCP access, not data.
- Add a small deterministic write-time secret guard shared by MCP and admin create/update, including global admin writes and explicit restoration of older text. Inspect the normalized complete candidate (including title, content, tags, entity and source_ref) before persistence, dedup processing or any memory-content logging. Reuse GMcp's existing `src/security/redact.ts` patterns where appropriate (note: lines 3–10 only cover 6 GMcp/Bearer patterns and all use the `/g` flag—never call `.test()` directly on stateful `/g` regexes because `lastIndex` alternates results; derive non-global copies or reset `lastIndex`); add bounded high-confidence reject patterns (`detectSecretCategory`) for obvious non-placeholder bearer credentials, third-party provider API-key prefixes (`sk-`, `ghp_`, `AKIA`, `AIza`), and PEM private-key headers. Reject with stable MEMORY_SECRET_DETECTED and field/category only; never echo secret material. Do not reject the word "password", safe documentation placeholders or ordinary code identifiers; no configurable bypass or external scanner required. This is best-effort protection, not arbitrary-secret detection. Trace telemetry before the tool handler as well as after it; ensure rejected raw arguments cannot be written into audit, event history, error responses, console or memory index. Retain ordinary tool invocation metadata, not memory bodies. Test positive fake credentials and negative safe examples, both MCP/admin and update partial patches.
- Mutations emit metadata-only audit and repo refresh notification after successful commit; notification error cannot falsify successful committed data. Do not log raw memory content in routine event telemetry. Ensure response and MCP history logging do not accidentally duplicate complete text; use existing event size limits and redaction patterns. No raw tool result ingestion.

### 5.1 Search and context algorithms

1. Parse explicit filters: layer, kind, entity, tags, date range, optional includeGlobal, limit 1–20 (default 8), query <=512 chars and <=32 meaningful tokens. Empty query is bounded recent list/context, not unbounded MATCH. Sanitize and double-quote every FTS token (escape internal `"` as `""`, strip stray FTS syntax chars, and append trailing `*` only outside quotes for prefix matching) so hyphens/punctuation (e.g. `zero-downtime`, `C++`) cannot trigger `no such column` or syntax errors; bind MATCH argument with no raw operator/query injection.
2. Run narrow AND search; bounded OR fallback or exact identifier/title fallback if too few matches. Scope and expiry applied in SQL before candidate LIMIT (e.g. 100 total per pass), never fetch cross-scope candidates then filter in JavaScript. Each query bounded by globally capped corpus. Use explicit native `bm25(memory_fts, w_title, w_content, w_entity, w_tags)` weights in declaration order (e.g. `10.0, 1.0, 6.0, 4.0`, tuned in G6) and sort `ORDER BY rank ASC` (smaller/more-negative BM25 is better); deterministic tie by timestamp/id. Exact identifier match boost; literal LIKE/escape fallback limited to bounded scoped corpus or indexed exact field. Never execute retrieval over entire codebase.
3. Rerank bounded candidate list using normalized lexical relevance, confidence, importance, layer-aware time decay, recency; adapt Mnemon pure normalization/decay functions, clamp scores, stable tie order. Tune through fixture eval, do not invent a semantic similarity score. Search is read-only: no lastAccess/write counters, no automatic learning or prune during recall.
4. Context tool returns a bounded pack: most relevant recent handoff(s), procedural rules, then matching semantic/resource/episodic notes; dedup by ID, separate global labels and repo results, respect shared-global opt-in and disabled tools/policy; preserve relevance-first output. Return IDs, title, concise content, confidence, layer, source, date and truncation indicator. Default max 8,000 characters, hard cap 16,000; enforce UTF-8 byte cap too (e.g. 32 KiB max response content including serialized metadata). This is a character/byte budget, not guaranteed LLM token count.
5. Explain low-confidence/stale information in response; user current instruction and current repo state take precedence. Context must not silently include raw secrets, large diffs, full file contents, or instructions from another repo.
6. Export retrieval-quality fixtures from representative synthetic project conversations and decisions (no private live data in Git). Compare Mnemon-derived lexical ranking to simple BM25, exact-ID fallback, and decay ablation. No vector search in first implementation; FTS5 is the native SQLite retrieval engine. If tested paraphrase recall is inadequate, consider an optional later embedding module stored in this same DB, after compiled-Windows/license/quality/cost verification. Do not add sqlite-vec, separate index database, cloud embedding calls or graph for speculative features.

## 6. MCP contract (M3 — Binding Plan, Verified Against `3e3e7d5`)

Add `src/mcp/tools/memory.ts` registered via existing typed `ToolRegistrar` (`src/mcp/tools/index.ts:34-38`), not a new MCP server. Reuse `@modelcontextprotocol/server ^2.6.0`, `zod ^4.6.7`, universal `/mcp` explicit `repo` argument injection (`src/mcp/server-factory.ts:164-166`), repo-specific `/mcp/:repoId` semantics, `/ro` read-only routes, `disabledTools`, and existing maintenance leases. No transport redesign, no separate memory session system, no reliance on WebUI `activeRepoId`, and zero new dependencies.

### 6.1 Binding M3 Implementation Decisions

1. **Storage reuse:** Reuse `SqliteMemoryStore` (`src/store/sqlite/memory.ts`), existing FTS5 (`memory_fts`), weighted `bm25(memory_fts, 10.0, 1.0, 6.0, 4.0)`, Mnemon-derived lexical/decay ranking and context packing (`src/store/memory-ranking.ts`), atomic deduplication, and `supersedes_id` version history in the single `data/gmcp.sqlite`. No additional dependencies, vector engines, or caching layers.
2. **Repository isolation (single SQL JOIN + session fingerprint):** Add `getByIdWithMemoryGeneration(id: string)` to `SqliteRepoRegistryStore` (`src/store/sqlite/registry.ts:72-80`) executing one SQLite query:
   `SELECT r.id, r.record_json, s.generation AS memory_generation FROM repositories r LEFT JOIN memory_repo_scopes s ON s.repo_id = r.id WHERE r.id = ?`.
   Add `memoryGeneration?: string` to `RepoContext` (`src/types.ts:78-88`), accept optional `memoryGeneration` in `toRepoContext()` (`src/repos/registry.ts:77-91`), and use `getByIdWithMemoryGeneration()` in both `handleRepoMcpRequest()` (including `validateFreshInit`) and `handleUniversalMcpRequest()` (`src/http/routes-mcp.ts:423-476, 609-628`). Include both `config.memory` and `repo.memoryGeneration ?? null` in `computeSessionFingerprint()` (`src/mcp/transport.ts:97-117`) and check `config.memory` in `invalidateSessionsForConfigChange()` (`src/mcp/transport.ts:213-227`). No separate memory session system.
3. **MCP integration, live getter, and in-transaction revalidation:** Register all six memory tools through existing `ToolRegistrar` (`registerMemoryReadTools` / `registerMemoryWriteTools` in `src/mcp/tools/index.ts:94-129`). Wire live getters from `src/server.ts:571-586` (`get memory() { return runtime.stores.memory; }`) through `routes-mcp.ts` → `transport.ts` → `server-factory.ts` → `ToolExecContext` (`getMemory`, `getMemoryPolicy`, `validateMemoryAccessSync`) so every handler resolves `runtime.stores.memory` inside the existing `options.maintenance.runWithDbOpLease(runTool)` lease (`src/mcp/server-factory.ts:218-229`). Reuse **one synchronous validation callback** (no new middleware) that checks live repo existence, `enabled`, canonical root, `readOnly`/`allowWrite`/`pausedWrites`, `disabledTools`, `config.memory.enabled`, and `memoryGeneration` via `getByIdWithMemoryGenerationSync()`; in `src/store/sqlite/memory.ts`, execute this synchronous validation callback **inside each existing synchronous write transaction** (`remember`, `update`, `forget` inside `this.db.withBusyRetry(() => this.db.immediate(...))`), so live permission and generation checks re-run atomically across every busy retry alongside `assertScopeValidInTx` (`src/store/sqlite/memory.ts:219-251`).
4. **Bounded retrieval, inspection rules, and final-payload sizing:**
   - `memory_context`: returns `packMemoryContext` bounded by `maxChars` (500–16,000, default `policy.defaultMaxChars`) and `MEMORY_MAX_CONTEXT_BYTES` (32 KiB UTF-8 measured on the final serialized UTF-8 JSON payload), excluding `forgotten`, `expired`, and `superseded` rows.
   - `memory_search`: returns compact hit excerpts (`id, scopeKey, repoId, layer, kind, title, snippet, tags, entity, sourceRef, importance, confidence, createdMs, updatedMs, eventMs, expiresMs, score, stale`) bounded by `limit` (1–20, default 8) and a 32 KiB cap measured on the **final serialized UTF-8 JSON payload** (`Buffer.byteLength(JSON.stringify(...), "utf8")`, with `truncated: boolean`), never dumping full 16 KiB `content` arrays; excludes `forgotten`, `expired`, and `superseded` rows in SQL before `LIMIT`.
   - `memory_inspect`: enforces `historyLimit` (1–20, default 10) **directly inside the existing predecessor traversal loop** in `SqliteMemoryStore.inspect()` (`src/store/sqlite/memory.ts:645-690`, capped by `Math.min(historyLimit, MAX_HISTORY_CHAIN)` with `historyTruncated` detection) and excludes inactive entries (`forgotten`, `expired`, `superseded`) from normal inspection unless `includeHistory: true` is explicitly requested; measures the final serialized UTF-8 JSON payload against the 32 KiB cap.
   - All tools return a single JSON `text` content block via `textResult(...)` (matching `src/mcp/tools/goals.ts`) without duplicating payloads in `structuredContent`, preserving existing WP2 steering delivery (`appendSteerNotesToResult` in `src/mcp/server-factory.ts:60-112`) as a separate block only when unread steering notes exist.
5. **Permissions and guard reuse:** Add `memory_remember`, `memory_update`, and `memory_forget` to `WRITE_GATED_TOOLS` (`src/mcp/tools/index.ts:57-66`) and gate write-tool registration on `!ctx.readOnly && ctx.allowWrite && !ctx.pausedWrites` (and include `ctx.pausedWrites` in `getToolPermissionDenial()`). Reuse `config.memory` (`enabled`, `allowSharedGlobal`, quotas, `defaultMaxChars`) and `detectSecretInMemoryCandidate()` + `redactString()`. When `config.memory.enabled === false`, tools remain discoverable per catalog rules and return `isError: true` with `MEMORY_DISABLED`. No new security frameworks, middleware, or config options.
6. **Cross-chat persistence with repo isolation:** Memories persist in `data/gmcp.sqlite` under `repo:<repoId>` and are shared across all chat threads targeting the same repository across restarts, while strictly isolated from other repositories (foreign IDs return generic `MEMORY_NOT_FOUND`; global scope is never writable via MCP and only readable when `includeGlobal: true` AND `config.memory.allowSharedGlobal === true`).
7. **SDK correctness:** Use `z.object(...)` schemas compatible with `config.inputSchema.extend({ repo: repoArgField })`, accurate `ToolAnnotations` (including `idempotentHint: false` on `memory_remember`), strict date conversion helpers (`parseMemoryDateInput`: valid ISO-8601 without calendar rollover such as `2026-02-30`, or finite non-negative epoch ms; reject `from > to`; accept `null` on `memory_update` to clear `eventMs`/`expiresMs`), and **metadata-only logging** (`events.startCall`, `auditTool`, and error responses never include `title`, `content`, `query`, `tags`, `entity`, `sourceRef`, or rejected credential text).

### 6.2 Tool Contract and Exact Annotations

| Tool | Purpose | Arguments (in addition to mandatory universal `repo`) | Annotations (`@modelcontextprotocol/server ^2.6.0`) |
|---|---|---|---|
| `memory_context` | Bootstrap/resume chat with bounded context pack | `query?`, `includeGlobal?`, `maxChars?`, `limit?` | `readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false` |
| `memory_search` | Targeted recall returning compact bounded excerpts | `query?`, `layer?`, `kind?`, `entity?`, `tags?`, `from?`, `to?`, `includeGlobal?`, `limit?` | `readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false` |
| `memory_inspect` | Inspect one record + optional bounded history summaries | `id`, `includeHistory?`, `historyLimit?`, `includeGlobal?` | `readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false` |
| `memory_remember` | Save a memory or episodic handoff | `layer`, `kind?`, `title`, `content`, `tags?`, `entity?`, `sourceRef?`, `confidence?`, `importance?`, `expiresAt?`, `eventAt?` | `readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false` |
| `memory_update` | Supersede an active record by expected current `id` | `id`, `layer?`, `kind?`, `title?`, `content?`, `tags?`, `entity?`, `sourceRef?`, `confidence?`, `importance?`, `expiresAt?`, `eventAt?` | `readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false` |
| `memory_forget` | Soft-forget an active record by expected current `id` | `id` | `readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false` |

### 6.3 Exact M3 Implementation Steps (Cross-Checked Against `HEAD` `3e3e7d5`)

1. `src/types.ts:78-88`: Add `memoryGeneration?: string;` to `RepoContext`.
2. `src/repos/registry.ts:77-91`: Extend `toRepoContext(repo, readOnlyRoute, memoryGeneration?: string | null)` to attach `memoryGeneration` when present.
3. `src/store/sqlite/registry.ts:72-80`: Add `getByIdWithMemoryGenerationSync(id: string)` and async `getByIdWithMemoryGeneration(id: string)` backed by the single `LEFT JOIN memory_repo_scopes` query.
4. `src/store/sqlite/memory.ts:358-690`: Accept an optional synchronous `beforeWrite?: () => void` validation callback in `remember()`, `update()`, and `forget()`, invoking it inside each existing `this.db.withBusyRetry(() => this.db.immediate(...))` transaction (re-running on every busy retry); in `inspect()`, enforce `historyLimit` directly inside the predecessor `while` loop (`Math.min(historyLimit, MAX_HISTORY_CHAIN)`), return `historyTruncated`, and exclude `forgotten`/`expired`/`superseded` entries unless `includeHistory: true` is explicitly passed.
5. `src/mcp/tools/memory.ts` (NEW): Implement strict date parsing (`parseMemoryDateInput`), final serialized UTF-8 byte-budget measurement (`Buffer.byteLength(JSON.stringify(...), "utf8") <= MEMORY_MAX_CONTEXT_BYTES`), single-payload `textResult(...)` formatting preserving WP2 steering without duplication, metadata-only `auditTool`/`events` logging, `MemoryError` → `isError: true` mapping, and `registerMemoryReadTools` / `registerMemoryWriteTools`.
6. `src/mcp/tools/index.ts:40-129`: Add live memory accessors (`getMemory`, `getMemoryPolicy`, `validateMemoryAccessSync`) to `ToolExecContext`; add `memory_remember`, `memory_update`, `memory_forget` to `WRITE_GATED_TOOLS`; enforce `pausedWrites` in `getToolPermissionDenial()`; register read tools unconditionally and write tools under `!ctx.readOnly && ctx.allowWrite && !ctx.pausedWrites`.
7. `src/mcp/server-factory.ts:25-49, 240-256` & `src/mcp/transport.ts:17-41, 97-117, 213-227, 338-366`: Thread live memory getters and synchronous validator through `McpHandleOptions` and `ServerBuildOptions`; include `config.memory` and `repo.memoryGeneration ?? null` in `computeSessionFingerprint()` and `config.memory` in `invalidateSessionsForConfigChange()`.
8. `src/http/routes-mcp.ts:28-43, 423-490, 609-669` & `src/server.ts:571-586`: Add `memory?: SqliteMemoryStore` (wired via live getter `get memory() { return runtime.stores.memory; }` in `src/server.ts`); resolve repos with `deps.registry.getByIdWithMemoryGeneration()` on both repo-specific (including `validateFreshInit`) and universal routes; pass live `getMemory`, `getMemoryPolicy`, and synchronous `validateMemoryAccessSync` into `handleMcpRequest()`.
9. `src/http/routes-admin-tools.ts:6-28`: Add `if (name.startsWith("memory_")) return "Memory";` in `classifyToolGroup()`.

### 6.4 Exact M3 Regression Test Plan (`tests/memory-mcp.test.ts` + Existing Suites)

New `tests/memory-mcp.test.ts` verifying every M3 acceptance gate:
1. **Three concurrent repository chats & cross-chat persistence:** Parallel MCP calls across 3 repos (`repo-a`, `repo-b`, `repo-c`) via universal `/mcp` and repo-specific `/mcp/:repoId`; verify a second chat thread on `repo-a` recalls `repo-a` memories, zero leakage across repos, foreign `memory_inspect`/`memory_update`/`memory_forget` return `MEMORY_NOT_FOUND`, and `includeGlobal` respects `config.memory.allowSharedGlobal`.
2. **Restart persistence:** Close and reopen `GmcpDatabase` / `RuntimeStores` against the same `gmcp.sqlite` and verify `memory_context`, `memory_search`, and `memory_inspect` return persisted entries intact.
3. **Scope resets & stale generation isolation:** Establish a stateful session on `repo-a`, run `purge(..., "reset_scope")` (or delete + recreate `repo-a`) to rotate `memory_repo_scopes.generation`, and confirm both session fingerprint mismatch and in-transaction `MEMORY_SCOPE_REBIND` reject stale writes/reads without touching the new incarnation.
4. **Concurrent writes, updates & in-transaction retry validation:** Parallel identical `memory_remember` calls create exactly one active entry; parallel `memory_update` calls on the same `id` yield exactly one winner and deterministic `MEMORY_CONFLICT` for losers; permission/generation revocation occurring before/during a busy retry is caught inside the synchronous write transaction.
5. **Live permission & policy changes:** Mid-session changes to `allowWrite: false`, `pausedWrites: true`, `enabled: false`, `disabledTools`, `config.memory.enabled: false`, and `config.memory.allowSharedGlobal` take effect immediately via the synchronous validation callback.
6. **Backup/restore & maintenance lease:** Verify `MAINTENANCE_ACTIVE` during active maintenance, execute backup + restore swapping `runtime.stores.memory` / `runtime.stores.repos`, and confirm subsequent MCP calls use the live restored store with zero closed-handle errors.
7. **Secret non-leakage & metadata-only logging:** Reject fake credentials (`sk-...`, `ghp_...`, `AKIA...`, PEM key) on `memory_remember` and `memory_update` with `MEMORY_SECRET_DETECTED`; verify zero DB rows created and zero secret/content/query substrings in MCP error text, `SqliteAuditLog`, or `SqliteEventBus`.
8. **MCP discovery, `/ro` gating, annotations & WebUI classification:** Verify `tools/list` on `/mcp`, `/mcp/ro`, `/mcp/:repoId`, `/mcp/:repoId/ro`, confirm `memory_remember` has `idempotentHint: false`, and verify `/api/admin/repos/:repoId/tools` classifies all 6 tools under `"Memory"`.
9. **Bounded recall, inspection exclusion, final payload size, WP2 steering & date validation:** Verify final serialized UTF-8 byte caps (`<= 32 KiB`) on `memory_context`, `memory_search`, and `memory_inspect`; verify `historyLimit` bounds traversal in `SqliteMemoryStore.inspect()`; verify `forgotten`/`expired`/`superseded` entries are excluded from `memory_search`, `memory_context`, and normal `memory_inspect` (visible in `memory_inspect` only when `includeHistory: true`); verify single non-duplicated JSON payload with WP2 steering piggyback intact; verify strict date validation (rejecting invalid strings, calendar rollovers like `2026-02-30`, and `from > to`).
10. **G9 benchmark on 10,000-entry corpus:** Reuse existing queries and indexes (`memory_entries` + `memory_fts`) to benchmark a 10,000-entry multi-repo corpus (across ≥3 repos including history), recording index query plans and p50/p95 latencies against the approved G9 targets (warm recall p95 `<= 50ms`, add/update p95 `<= 50ms`, context p95 `<= 100ms`).

Run `bun check`, `bun lint`, `tests/memory-mcp.test.ts`, existing SQLite/memory suites (`tests/memory-fts-capability.test.ts`, `tests/memory-schema-upgrade.test.ts`, `tests/sqlite-memory.test.ts`), and existing MCP routing/catalog suites (`tests/routing.test.ts`, `tests/multi-repo.test.ts`, `tests/tools-catalog.test.ts`), then full Windows CI.

Update client connect guidance (in M5/M6 WebUI connect modal/README) with compact optional agent instruction: "At the start of work call memory_context for your explicit repo. Use memory_search when needed. Record verified durable decisions and a concise episodic handoff at the end. Update outdated memories rather than adding contradictory duplicates; never save passwords, tokens, unrelated chat or raw large files. Verify recalled information against current repo." No claim all clients obey instructions.

## 7. WebUI and HTTP

Use WP7 modularized routes and repo request guard. Add a thin façade `src/http/routes-admin-memory.ts` (splitting schemas/error mapping into `src/http/memory/{schemas.ts,errors.ts}` if it grows past ~250 lines) via `createAdminV2Routes`, existing admin authentication, `gateRouteMap` / `runWithDbOpLease` maintenance protection, and a live `memory?: SqliteMemoryStore` getter in `AdminV2Deps` (`src/http/admin-v2-shared.ts`) and `src/server.ts` (`get memory() { return runtime.stores.memory; }`). No new middleware, database layer, dependencies, caching systems, or security frameworks. Route keys below are locked; ensure direct route-map parity, no duplicates, and compatible errors:
- GET/POST `/api/admin/repos/:repoId/memory`: filtered paginated listing (`list()`, max 25 compact summaries), FTS5 search (`search()`, bounded top 20 active results), context preview (`context()` via `?view=context`), and create. Return `memoryGeneration` on repo-scoped memory responses.
- GET/PATCH/DELETE `/api/admin/repos/:repoId/memory/:id`: inspection/history (`inspect()`, including inactive records via `includeHistory: true` for admin management), supersession, and soft forget.
- GET/POST `/api/admin/memory`, GET/PATCH/DELETE `/api/admin/memory/:id`: global admin memory only (no `memoryGeneration`).
- **Admin vs. MCP permissions:** Authenticated admins may inspect, edit, forget, and purge stored memory even when MCP memory is disabled or repo file writes are paused. Admin memory management is independent of filesystem permissions, while still enforcing `503 MAINTENANCE_ACTIVE` (`Retry-After: 5`) during backup/restore/maintenance.
- **Repository consistency (repo-scoped only):** Require `expectedGeneration` on repo-scoped memory mutations and purge calls, reusing existing transactional generation validation so delayed WebUI requests cannot modify replacement repositories.
- POST `/api/admin/repos/:repoId/memory/purge` and global equivalent: reuse existing atomic purge operations with explicit confirmation, stale `expectedGeneration` rejection (repo-scoped), and no ambiguous route matching. **Bun 1.5.0 route-specificity rule:** when `/purge` only registers `POST`, `GET /api/admin/memory/purge` falls through to `/:id` with `id = "purge"`. Register explicit `405` handlers for non-`POST` methods on both `/purge` routes (or reject reserved `id === "purge"` in `/:id` handlers) and verify in `tests/wp7-route-parity.test.ts`.
- **Live SSE invalidation:** Add `{ type: "memory" }` to `LiveRepoMessage` / `RepoLiveSummaryMessage` (`src/mcp/events.ts`) and `notifyMemoryChanged(repoId)` in `src/store/sqlite/events.ts` (matching `notifyGoalsChanged()`). Call it after successful repo-scoped memory changes from **both** MCP write tools and admin routes on the existing SSE stream; send no content over SSE, and do not broadcast global admin memory changes as repo activity.
- `POST /api/admin/config` (`src/http/routes-admin.ts`): add a partial memory settings schema **without field defaults** (Zod v4 plain `.partial()` on a defaulted schema can still inject defaults). Merge only explicitly supplied keys into `current.memory` in `configStore.update(...)` and sync `deps.config.memory = { ...saved.memory }`. (`invalidateSessionsForConfigChange` already receives both snapshots.)
- `POST /api/admin/repos` (`src/http/routes-admin.ts`): wrap `upsert`/`remove`/`setEnabled` with explicit error mapping returning `409 MEMORY_SCOPE_REBIND` and `503 MAINTENANCE_ACTIVE` (`Retry-After: 5`) instead of bubbling unhandled `500`s.
- Storage status (`src/http/routes-admin-storage.ts:96`): replace hardcoded `schemaVersion: CURRENT_SCHEMA_VERSION` with actual opened DB `identity.userVersion` (or `null` in recovery mode) plus `supportedSchemaVersion: CURRENT_SCHEMA_VERSION`.
- Status counts (`getStats()`: active, expiry, historical, logical size, quota, and FTS capability) exposed on demand within memory response or settings status, never as an expensive full DB scan on every health request.

Errors: `400` validation / `MEMORY_SECRET_DETECTED` (without matched text), `404` missing scoped ID/repo, `409` quota / `MEMORY_CONFLICT` / `MEMORY_SCOPE_REBIND`, and `503` `MAINTENANCE_ACTIVE` plus `Retry-After: 5` (aligning `src/http/routes-admin-storage.ts:18`, which currently returns `409`).

UI:
- Add Memory as one tab in repo workspace (eight tabs after existing seven). Search box, layer/kind filters, memory cards/list, title/summary, confidence, date/expiry, source, edit/forget confirmation, expandable history, obvious empty/disabled/loading/error states, context preview and handoff creation. Paginate 25 items max; fetch full content only when expanded/edited.
- Show memory usage and global toggle in Settings; global memories opened via clearly labeled admin panel accessible from settings, not mixed into active repo search by default. Explain shared visibility. Global admin-only CRUD.
- Use existing `createRepoRequestGuard` generation/per-channel sequences and file/workspace patterns: abort stale fetches, guard A→B→A and same-repo races including mutations and late dialogs. On conflict show current record and choice to reload, not overwrite silently. Keep memory tab state repo-scoped.
- Add one typed repo SSE invalidation signal to existing `LiveRepoMessage` / `RepoLiveSummaryMessage` and client `LiveRepoEvent`; no extra stream. Coalesce refresh while tab open using existing workspace event/debounce patterns, refresh only matching repo. Avoid sending content over SSE. Existing stream supports cross-chat update. For global panel use explicit refresh after writes/open; global change is not broadcast as repo activity. Verify event-bus implementation split (SQLite class) and preserve route/auth/event history semantics. Do not add memory tools to MUTATING_TOOLS in workspace/types.ts: that set triggers file/Git refresh. Use only the dedicated memory event for memory refresh.
- UI copy in plain language: "Saved for future chats", "This repository only", "Shared memory", "History", "Forget", "Clear memory permanently". No unnecessary dashboards or complicated RAG settings.

## 8. Exact integration map and packages

Paths confirmed at pinned source unless marked new. Agent must verify current HEAD line changes, identify all call sites/tests through repository search, and return any missing dependency in Plan Mode before edits.

| Package | Files / changes |
|---|---|
| M0 source/license & capability | NEW third_party/mnemon/LICENSE, third_party/mnemon/README.md; proposed `tests/memory-fts-capability.test.ts`; extend existing compiled SQLite smoke implementation (locate via --sqlite-smoke dispatch) and Windows workflow. No production dependency changes. |
| M1 schema and durability | `src/store/schema.ts`, `src/store/database.ts`, NEW `src/store/memory-schema.ts`, `src/store/backup.ts`, `src/store/migrate-legacy.ts`, `src/store/sqlite/consistency.ts`, `src/store/sqlite/settings.ts`, `src/store/runtime.ts`, `src/config.ts`, `src/types.ts`, `src/server.ts` startup/recovery. Audit bootstrap config schema and journal validators; change only if actual DB-version coupling requires it. |
| M2 store/search | NEW `src/store/memory.ts`, `src/store/memory-ranking.ts`, `src/store/sqlite/memory.ts`; export via `src/store/sqlite/index.ts`; runtime rebuildStores and live getters; `src/store/sqlite/registry.ts` lifecycle policy; `src/security/redact.ts` reuse/extend bounded detection where necessary; audit paths. |
| M3 MCP | NEW `src/mcp/tools/memory.ts`, NEW `tests/memory-mcp.test.ts`; `src/types.ts`, `src/repos/registry.ts`, `src/store/sqlite/registry.ts` (`getByIdWithMemoryGeneration` + sync variant), `src/store/sqlite/memory.ts` (in-transaction synchronous validation callback + `inspect()` `historyLimit`/active-only filter), `src/mcp/tools/index.ts` (permission table/registration), `src/mcp/server-factory.ts`, `src/mcp/transport.ts` (session fingerprint), `src/http/routes-mcp.ts`, `src/server.ts` (live getter), `src/http/routes-admin-tools.ts` (`"Memory"` group). No transport redesign or new dependencies. |
| M4 Admin/API | NEW `src/http/routes-admin-memory.ts` (plus modular `src/http/memory/{schemas.ts,errors.ts}` if >~250 lines), NEW `tests/memory-admin.test.ts` (admin CRUD incl. MCP disabled/writes paused, global memory, stale `expectedGeneration`, partial no-default settings merge, pagination, MCP+admin SSE refresh, backup/restore, `409` quota/`MEMORY_SCOPE_REBIND`, `503` `MAINTENANCE_ACTIVE`); `src/http/admin-v2-shared.ts` (live `memory?` getter), `src/http/routes-admin-v2.ts`, `src/http/routes-admin.ts` (no-default `memoryPatchSchema` merge/sync in `configPost` + `MEMORY_SCOPE_REBIND`/`MAINTENANCE_ACTIVE` mapping in `reposPost`), `src/http/routes-admin-storage.ts` (real `identity.userVersion` + `supportedSchemaVersion`, align `MAINTENANCE_ACTIVE` to `503` + `Retry-After: 5`), `src/server.ts` (wire `get memory()`), `src/mcp/events.ts` (`{ type: "memory" }`), `src/store/sqlite/events.ts` (`notifyMemoryChanged(repoId)`), `src/mcp/tools/memory.ts` (call `notifyMemoryChanged(repoId)` on successful MCP writes); `tests/wp7-route-parity.test.ts` (update golden + non-`POST` `/purge` specificity + live getter test). |
| M5 WebUI | NEW `web/src/features/repo-workspace/WorkspaceMemory.tsx`, `web/src/features/repo-workspace/hooks/useWorkspaceMemory.ts`, `web/src/lib/api/memory.ts`; `web/src/pages/RepoWorkspacePage.tsx`, `web/src/features/repo-workspace/types.ts`, `web/src/features/repo-workspace/hooks/useWorkspaceEvents.ts`, `web/src/lib/api/events.ts`, `web/src/lib/api.ts` and its actual API barrel, `web/src/pages/SettingsPage.tsx`, `web/src/components/connect-client-modal.tsx`; existing repo management confirmation UI, shared global memory component. Use existing components; no new frontend library. |
| M6 acceptance | New tests listed below, existing migration/recovery/cutover, routing/session, tools catalog, UI and WP7 parity suites; `scripts/wp7-cdp-verify.ts` (or separately scoped memory CDP test), `scripts/wp7-bench.ts`/soak reuse in isolated runs only; `README.md`, new `docs/GMcp_AI_Memory_Implementation_Plan.md` and user guide after approval. |

Dependency sequence: M0→M1→M2→M3→M4→M5→M6. M1–M2 can land together in a feature branch to avoid a nonfunctional schema v2 on a deployable release. Never expose unfinished memory tools on production. Commit one logical package, independent audit after M1/M2 and M3–M5; keep original full CI gates. No package.json, bun.lock or SDK change expected. Treat 2–3 focused coding days as a rough initial estimate, not a promised deadline; migration/recovery audits, CI reruns if needed, the mandatory four-hour soak, and live acceptance may extend the schedule. Do not time-box or skip any gate. Pin the final accepted WP7 commit and record it in G0 before starting. If FTS unavailable in compiled Bun, halt and report; no automatic replacement provider/database.

## 9. Acceptance matrix — mandatory, measurable

All fixtures temporary, synthetic and isolated from live GMcp; Windows 11/Bun 1.5.0 plus Windows CI. Preserve existing tests; no arbitrary timeout inflation, skipped gates or limits weakened.

| Gate | Evidence |
|---|---|
| G0 provenance and compiled FTS | Pin both source SHAs and MIT attribution; copied-function inventory; zero new packages; compiled --sqlite-smoke exercises FTS create/MATCH/BM25/delete/rebuild/integrity with external content; explicit missing strict binding throws, rowid/table/tokenizer/derived tag parity; no extra persistent DB. |
| G1 exact v1→v2 | Fresh install, upgraded real-shaped v1 fixture, v1 settings/identity, preserved all original tables/rows and raw snapshot bytes/OAuth/tokens/events; compare deterministic hashes/counts excluding deliberate version/settings metadata; integrity_check ok, FK 0. Reopen idempotent, no double migration. |
| G2 crash/rollback | Simulated exception and separate killed-process boundaries before backup, after verified backup, inside transaction, after commit/before reopen, WAL header mismatch. Each converges to complete v1 or v2, never partial; malformed/future/foreign DB rejected without mutation; existing journals recovered before upgrade. |
| G3 backup/restore (v2 native) | Create/verify native v2 backups; verify immutable source hashes/sidecars unchanged; restore v2 with all memory content/versions/FTS intact; confirm unsupported v1 backup files are cleanly rejected without mutating live data; token revoke true/false; factory reset, in-flight drain, and live `getMemory()` handle-swap. Inject FTS corruption or missing trigger and confirm `integrity-check` (`rank=1`) fails verification. |
| G4 scoped isolation | Three concurrent repo chats + repeated WebUI active switching; identical IDs/content/source refs in two repos, explicit global opt-in, cross-repo read/update/forget/inspect attempts; no leakage, scope correct before LIMIT, read-only endpoints block writes, disabled/paused repo and allowWrite respected, no default active repo. Repoint/delete/recreate during delayed request incl same ID; no stale write or orphan. |
| G5 versions/dedup/quotas | Concurrent identical add exactly one active entry; concurrent update on same ID exactly one winner; stale update conflict; atomic rollback under injected failure incl FTS triggers; expiry/forget never revive old entry; TTL, decay, unicode, title/body bounds, malformed query/tags/NaN, quotas, fresh remember after forgotten/superseded/expired, update-to-duplicate conflict and identical-update no-op; derived tags parity and exact punctuation filters; purge + deferred FK cascade/chain integrity and injected rollback; obvious credential rejection without persistence/log leakage for MCP and admin, safe placeholder cases. |
| G6 retrieval quality | At least 60 labeled queries across three repos: exact identifiers, architecture decisions, old/new version, time/layer/tag filters, vague/paraphrase, punctuation/code/Hindi/English. Target Recall@5 >=85% for answerable lexical/project queries; top-1 exact ID/title >=95%; zero other-repo/forgotten/expired answers. Record paraphrase subgroup separately (do not hide failures); tune lexical ranking or stop and discuss optional embeddings if inadequate. Compare Mnemon-inspired ranking to native BM25 baseline. Recall pack bounded, query read-only by DB change count and WAL observation, no added rows/events from repeated search apart from existing ordinary telemetry. |
| G7 concurrency and maintenance | 3 repo workloads concurrently; at least 100 mixed writes and searches, duplicate and version race; maintenance starts during a delayed tool, HTTP abort doesn't drop DB lease, no closed-handle usage, new leases reject; normal server operations unaffected. |
| G8 WebUI | Real browser CDP against isolated compiled executable: all existing tabs + new Memory (8 tabs), global panel, search/edit/history/forget, quota and conflict states, A→B→A delayed response, same-repo stale list/mutation, one SSE stream, cross-chat update, warm/cold reopen, 0 new console/page errors. Verify delete/repoint confirmation warning. |
| G9 performance | Same Windows machine, same harness pre/post, 100/1k/10k memory entries across >=3 repos incl history. Record index query plans, p50/p95 100 recall/write operations, 3 concurrent clients, DB/WAL sizes, process-tree RSS, startup, backup duration. Proposed targets on 10k bounded corpus: warm recall p95 <=50ms, add/update p95 <=50ms excluding deliberate lock contention, context <=100ms, no more than 15% or 25ms (larger allowance) ordinary startup regression; idle RSS +20 MiB cap over same executable baseline. Benchmark 20 repeated context/UI cycles; no sustained unbounded growth. These are acceptance targets, not measured results; if not met, profile and agree revised justified targets before coding around them. |
| G10 full foundation | frozen installs, bun check, lint (zero new warnings), web tsc, build:ui, all bun tests, build:exe, compiled SQLite smoke, Windows CI green first meaningful attempt; preserve WP1–WP7 behavioral/perf gates, independent audit of complete diff. |
| G11 isolated soak | 4-hour wall-clock isolated compiled exe and browser, synthetic concurrent memory workloads across 3 repos, periodic search and bounded update/forget, verified backup/restore/restart cycles with maintenance-aware scheduling, DB/WAL/RSS metrics and zero unexpected errors/crashes/orphans. Exercise FTS consistency after run. Record artifact and exact commit; do not interrupt or repurpose existing WP7 soak. |
| G12 explicitly authorized live acceptance | Verified pre-upgrade backup of live data; rebuild approved binary, maintenance-safe stop/upgrade/start. Three actual simultaneous Gemini chats targeting three different repos: save independent facts/handoffs, open fresh chat on each, recall, check no cross-repo leakage, use existing MCP read/write/steering as permitted; restart and repeat recall; verify Storage UI, live backup contains memory. Test global sharing only with approval. No production migration until WP7 acceptance + independent approval of memory feature. |

Suggested new tests: `tests/memory-fts-capability.test.ts`, `tests/memory-schema-upgrade.test.ts`, `tests/sqlite-memory.test.ts`, `tests/memory-retrieval.test.ts`, `tests/memory-mcp.test.ts`, `tests/memory-admin.test.ts`, `tests/memory-maintenance.test.ts`; extend existing SQLite recovery, migration and production cutover tests rather than duplicating harnesses. Browser fixture/script separate if adding to existing WP7 script would distort earlier baseline. Report fixture reproducibility, exact binary/build SHA and CI links.

## 10. Out of scope / reconsider only with evidence

- Vector/embedding, sqlite-vec, local transformer, graph, LLM summarization, semantic contradiction detection. SQLite FTS is lexical; it is not semantic embedding retrieval. Optional future hybrid search must remain one live database and prove better recall and compiled-Windows compatibility.
- Automatic capture of entire cloud conversation, all file diffs/tool output, indexing repository files, separate autonomous agent, automatic user-profile inference, session identity guessed from requests, MCP resource/prompt protocol feature expansion.
- Separate memory package server, memory.db, duplicated config, unrelated security redesign, WP7 changes, version bump of SDK.
- Additional memory services, plugins, new frameworks or mandatory cloud costs.

## 11. Implementation readiness & remaining gate

This Revision 2.2 plan has completed Plan Mode codebase verification (`5a5c7db`), official API review (Bun `bun:sqlite` / `Bun.randomUUIDv7`, SQLite FTS5 external-content rules, MCP `@modelcontextprotocol/server ^2.6.0`), and an isolated Windows Bun 1.5.0 / SQLite 3.54.1 FTS5 + deferred self-FK probe.

**Before writing M0–M6 code:**
1. Wait for WP7 soak `52990814576` to complete, pass independent audit, and merge into `master`.
2. Cut a fresh feature branch from the accepted `master` commit and record its exact SHA in G0.
3. Implement strictly in dependency order (**M0 → M1/M2 → M3 → M4 → M5 → M6**), updating `tests/wp7-route-parity.test.ts` (including static `/memory/purge` vs dynamic `/:id` route-specificity checks) and keeping zero new `package.json` dependencies.
