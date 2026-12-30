# WP5 — Shared File Operations & Snapshot Consistency (Verified Implementation Plan)

**Status:** **Authoritative WP5 specification** (supersedes prior WP5 outline in the foundation plan once approved; `docs/NEXT_PHASE_UX_CONFIG_PLAN.md` left untouched pending local user changes).  
**Baseline commit:** `e022e15399b67ba6d1d7293dc1f44c4d56621769` (`e022e15`, branch `feat/git-manager-live-monitor`) · **Prior plan commit:** `195d071`  
**Target runtime:** Windows 11 · Bun `1.5.0` (verified locally) · Zero new dependencies  
**Scope:** Plan & local verification only — **no production code edited**, `E:\GMcp\data` and `E:\GMcp\data-backup-pre-sqlite` untouched, live `gmcp.exe` soak untouched. Do **not** begin implementation until Package 34-E acceptance is complete.

---

## 1. Verification Verdict & Architecture Confirmation

Local source inspection and isolated Bun `1.5.0` runtime verification confirm **no architectural blockers**. The proposed WP5 design fits directly onto GMcp's existing `e022e15` SQLite schema, `file-lock.ts`, `fs-durable.ts`, `file-guard.ts`, and `runDbOperation` maintenance gate without any schema migration, compatibility layer, worker threads, ORM, or new dependencies.

### Key Verified Findings & Discrepancies Against `e022e15`

1. **Hidden 3rd HTTP hash/decode path in `src/http/routes-git.ts:378–384`:** `repoGitDiffFile` (`GET /api/admin/repos/:repoId/git/diff-file`) reads the working-tree file with `new TextDecoder("utf-8", { fatal: false }).decode(bytes)` and hashes the decoded string (`sha256Hex(newText)`), which is passed by `GitChangesTab.tsx:187` as `expectedSha256` to `POST /api/admin/repos/:repoId/file`. WP5 must route this read through `file-ops.ts` as well so inline Git diff edits produce identical raw-byte SHA-256 hashes.
2. **Non-canonical lock keys in `src/store/file-lock.ts:5–8`:** `normalizeLockKey()` currently calls `path.resolve(absPath).toLowerCase()` without `canonicalizePathSync()`. Any caller passing an 8.3 short path, symlink, or NTFS junction alias to the same file can acquire a distinct mutex key. `normalizeLockKey()` must canonicalize via `canonicalizePathSync()` before lowercasing on Windows.
3. **Snapshot pinning is implemented but never called in production:** `SqliteSnapshotStore.savePinned()` (`src/store/sqlite/snapshots.ts:129–159`) exists, yet `ensureBackupBeforeMutate()` (`src/store/file-guard.ts:33,74`) only calls `snapshots.save()`. Under concurrent writes (>50 snapshots/repo), a pre-edit safety snapshot can be pruned before atomic write + verification + rollback completes.
4. **WebUI snapshot revert bypasses all write policies and conflict guards:** `repoSnapshotRevert` (`src/http/routes-admin-v2.ts:1012–1028`) skips `pausedWrites`, `allowWrite`, and `ctx.readOnly` checks, requires no `expectedCurrentSha256` / `expectedCurrentExists`, takes no pre-revert safety snapshot, and calls `deps.snapshots.revert()` directly.
5. **WebUI `repoFileSave` skips `ctx.readOnly` and has optional `expectedSha256`:** `routes-admin-v2.ts:695–790` checks `repo.pausedWrites` and `repo.allowWrite`, omits profile read-only enforcement (`ctx.readOnly`), makes `expectedSha256` optional, strips BOM/UTF-16 via `TextDecoder("utf-8", { fatal: false })`, and overwrites as plain UTF-8 (corrupting BOM, UTF-16, and original EOL).
6. **`fs_write_batch` overwrite drops UTF-16 and hashes text instead of raw bytes:** `src/mcp/tools/fs.ts:486–585` preserves UTF-16LE only on `mode === "append"` (not `"overwrite"`), has no UTF-16BE support, and computes `sha256Hex(nextContent)` on normalized text rather than raw `Uint8Array` bytes.
7. **SQLite schema and validators are already 100% raw-byte BLOB compatible:**
   - `src/store/schema.ts:351–361` defines `content BLOB` with `CHECK((existed = 0 AND content IS NULL) OR (existed = 1 AND content IS NOT NULL))` under `STRICT`.
   - `src/store/sqlite/consistency.ts:210–234`, `src/store/sqlite/snapshots.ts:26–72` (`assertSnapshotMetadataConsistency`), and `src/store/migrate-legacy.ts:2490–2516` already validate `content.byteLength === meta.bytes` and `sha256HexBytes(content) === meta.originalSha256` against raw BLOB bytes. **Zero schema migration is required.**
8. **Nested-lock deadlock risk on `snapshots.revert()`:** `SqliteSnapshotStore.revert()` (`src/store/sqlite/snapshots.ts:358–390`) currently acquires `withFileLock(abs, ...)` internally. Moving lock ownership exclusively to `file-ops.ts` (with `SqliteSnapshotStore` strictly managing SQLite rows/BLOBs and pins) eliminates any self-deadlock during verification rollback or pre-revert backup.
9. **Unbounded directory `stat()` concurrency:** `repoFiles` (`src/http/routes-admin-v2.ts:361–382`) issues up to 500 concurrent `stat()` calls via `Promise.all(dirents.slice(0, 500).map(...))`.

---

## 2. Complete Inventory of File Mutation & Snapshot Callers (Requirement 1)

> **Out-of-scope internal writes (verified):** `src/http/routes-admin-v2.ts:1373` (probe file), `src/store/backup.ts`, `src/store/bootstrap-config.ts`, `src/store/migrate-legacy.ts`, and `src/util/win-media.ts:439, 636` (temp media manifests) write GMcp internal/temp files only—never user repository files—and remain outside `file-ops.ts`.

| Surface | Entry Point | Exact Location (`e022e15`) | Current Behavior | WP5 Target |
|---|---|---|---|---|
| MCP Read | `fs_read_batch` | `src/mcp/tools/fs.ts:199–357` | `decodeTextFile` (no UTF-16BE, non-fatal UTF-8); hashes `toHashableText()` | Shared `fileOps.readTextFile()` → raw-byte SHA-256, strict decoding, preserved `N:hh` line IDs & cursors |
| MCP Write | `fs_write_batch` | `src/mcp/tools/fs.ts:424–630` | Custom `withFileLocks`, `ensureBackupBeforeMutate`, `atomicWriteFile`; UTF-16 only on `append`; hashes text string | Shared `fileOps.writeTextFile()` / `writeBatch()` with deterministic sorted lock order, pinned snapshot, raw-byte SHA-256, preserved `operationId` idempotency |
| MCP Edit | `fs_edit_file` | `src/mcp/tools/fs.ts:633–945` | Custom lock/backup/write/verify/rollback; `dryRun` + `edits[]` + `N:hh`; rollback re-writes `originalRaw` manually | Shared `fileOps.editTextFile()` holding lock + pinned snapshot through `verify` and byte-exact rollback |
| MCP Manage | `fs_manage` (`mkdir`, `copy`, `rename`, `delete`, `zip_create`, `zip_extract`) | `src/mcp/tools/fs.ts:1100–1470` | `backupExistingIfFile` decodes UTF-8 and skips binary; `delete` decodes UTF-8; `rename`/`copy` lock both paths | Shared `fileOps.manage()` backing up raw bytes (up to 1 MB) for overwritten/deleted files, pinned snapshots, subtree/descendant lock protection, Windows Recycle Bin preserved |
| MCP Media Save | `saveTo` (`capture_screenshot`, `window_screenshot`, `harvest_clipboard_image`, `preview_grid`) | `src/mcp/tools/media.ts:128–145` | Calls `atomicWriteFile(abs, bytes)` directly—bypasses shared lock and safety snapshot | Shared `fileOps.writeRawBytes()` with canonical lock, write-policy check, raw-byte safety snapshot (`allowEditsWithoutBackup` honored), and `maxFileWriteBytes` check |
| MCP Web Debug Save | `web_debug` (`saveTo`) | `src/mcp/tools/web-debug.ts:166–176` | Calls `atomicWriteFile(abs, compressed.bytes)` directly—bypasses shared lock and safety snapshot | Shared `fileOps.writeRawBytes()` with canonical lock, write-policy check, raw-byte safety snapshot (`allowEditsWithoutBackup` honored), and `maxFileWriteBytes` check |
| MCP Checkpoint | `checkpoint_undo` (`list`, `diff`, `restore`) | `src/mcp/tools/checkpoint.ts:1–81` | Delegates directly to `snapshots.list/diff/revert`; `restore` checks `allowWrite`/`pausedWrites` only via MCP tool registration | `list` → `snapshots.list()`; `diff` → `fileOps.diffSnapshot()` (decode for display only); `restore` → `fileOps.revertSnapshot()` (policy + conflict check + pre-revert snapshot + byte-exact write) |
| WebUI List | `GET /api/admin/repos/:repoId/files` | `src/http/routes-admin-v2.ts:346–395` | `Promise.all` over up to 500 `stat()` calls | Shared `mapWithConcurrency(..., 16)` helper in `file-ops.ts` |
| WebUI Preview | `GET /api/admin/repos/:repoId/file` | `src/http/routes-admin-v2.ts:397–436` | `TextDecoder("utf-8", { fatal: false })`; hashes decoded string | Shared `fileOps.readTextFile()` returning raw-byte `sha256`, `encoding`, `hasBom`, `eol`, `exists: true` |
| WebUI Save | `POST /api/admin/repos/:repoId/file` | `src/http/routes-admin-v2.ts:695–790` | Optional `expectedSha256`; skips `ctx.readOnly`; writes plain UTF-8 | Shared `fileOps.writeTextFile()` requiring `expectedSha256` (or explicit `force: true` / `expectedExists: false`), enforcing all write policies, preserving encoding/BOM/EOL, returning `409 SHA_CONFLICT` |
| WebUI Manage | `POST /api/admin/repos/:repoId/files/manage` (`mkdir`, `rename`, `copy`, `delete`, `create_file`) | `src/http/routes-admin-v2.ts:438–693` (incl. `line 538` raw `writeFile(..., { flag: "wx" })`) | Duplicate `withFileLock`/`withFileLocks`, `ensureBackupBeforeMutate`, UTF-8 decoding; raw exclusive `writeFile` on `create_file` | Shared `fileOps.manage()` and `fileOps.writeTextFile({ mode: "create", content: "", expectedExists: false })` |
| WebUI Revert | `POST /api/admin/repos/:repoId/snapshots/:id/revert` | `src/http/routes-admin-v2.ts:1012–1028` | No policy check, no `expectedCurrentSha256`, no pre-revert backup | Shared `fileOps.revertSnapshot()` enforcing write policy (even with `force`), mandatory current-state guard, pre-revert safety snapshot, `409 SHA_CONFLICT` |
| WebUI Git Diff | `GET /api/admin/repos/:repoId/git/diff-file` | `src/http/routes-git.ts:371–397` | `TextDecoder("utf-8", { fatal: false })` + `sha256Hex(newText)` | Shared `fileOps.readTextFile()` so `sha256` matches raw bytes |
| WebUI Clients | `files.ts`, `RepoWorkspacePage.tsx`, `ActivityPage.tsx`, `GitChangesTab.tsx`, `GitConflictBanner.tsx` | `web/src/lib/api/files.ts`, `web/src/pages/*`, `web/src/components/git/*` | Save sends optional `expectedSha256`; revert sends empty POST body; 409 offers reload only | Send mandatory `expectedSha256`/`expectedExists`; revert fetches/passes current hash; 409 dialog offers **Reload**, **Cancel**, or **explicitly confirmed Force Overwrite** (never silent retry) |

---

## 3. Duplicated Implementations to Consolidate & Remove (Requirement 2)

| Duplicated Symbol / Logic | Current Location(s) | Exact Action in WP5 |
|---|---|---|
| `sha256Hex` (string-only) & `sha256HexBytes` | `src/mcp/tools/shared.ts:24`, `src/store/sqlite/snapshots.ts:18`, `src/store/migrate-legacy.ts:197` | Export canonical `sha256HexBytes(bytes: Uint8Array)` and `sha256HexText(text: string)` from `src/store/file-ops.ts` (using `Bun.CryptoHasher("sha256")`); re-export or import in `snapshots.ts` and `shared.ts`. Remove string-based file hashing from `fs.ts`, `routes-admin-v2.ts`, and `routes-git.ts`. |
| `decodeTextFile`, `encodeTextFile`, `isLikelyBinaryBytes` | `src/mcp/tools/shared.ts:48–139` | Move upgraded implementation (adding `utf-16be`, `fatal: true`, mixed-EOL policy) into `src/store/file-ops.ts`. Keep thin re-exports in `shared.ts` only if needed by non-FS tools, or update callers directly. |
| Dead/legacy helpers `readTextPreserveBom`, `detectBomAndEol`, `restoreBomAndEol`, `toHashableText` | `src/mcp/tools/shared.ts:141–171` | **Delete completely.** Verified via repo-wide grep: `readTextPreserveBom`, `detectBomAndEol`, `restoreBomAndEol` have zero callers; `toHashableText` is only used in `fs.ts` and is replaced by raw-byte hashing. |
| Inline `TextDecoder("utf-8", { fatal: false })` + manual hash/write | `routes-admin-v2.ts:419–428, 742–774`, `routes-git.ts:378–384`, `fs.ts:1122, 1427`, `sqlite/snapshots.ts:331–336` | **Delete** all 6 ad-hoc decoders/hashers; route through `file-ops.ts`. |
| `backupExistingIfFile` in `fs_manage` | `src/mcp/tools/fs.ts:1105–1135` | **Delete**; consolidated into `file-ops.ts` + `file-guard.ts`. |
| `ensureBackupBeforeMutate` text-string signature | `src/store/file-guard.ts:1–97` | Upgrade in-place to accept `originalBytes: Uint8Array | null` (raw bytes) and call `snapshots.savePinned()`, returning `{ ok, snapshot, pinId, warning?, error? }` so caller always unpins in `finally`. |
| Filesystem mutation inside `SqliteSnapshotStore.revert()` | `src/store/sqlite/snapshots.ts:358–390` | Remove FS lock/write from `SqliteSnapshotStore` (keep pure SQLite CRUD + `savePinned`/`unpin` + `getRawContent` + `diff` helper delegating decode to `file-ops.ts`). Move full revert transaction into `fileOps.revertSnapshot()`. |

---

## 4. Bun 1.5.0 & SQLite BLOB Runtime Verification (Requirements 3, 4 & 5)

Verified directly on this Windows 11 host using `C:\Users\RTPC\.bun\bin\bun.exe` (`Bun 1.5.0`) in an isolated temp directory:

- **`Bun.CryptoHasher("sha256")`:** Matches `node:crypto` `createHash("sha256")` bit-for-bit on raw `Uint8Array` (including UTF-16LE bytes with NULs: `0a13974f1b55e67da42a5d088f892981a709962167ee1ee7209fc3aa5facf313`; empty `Uint8Array(0)`: `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`).
- **`TextDecoder` strict mode:** `new TextDecoder(enc, { fatal: true, ignoreBOM: true })` works natively for `"utf-8"`, `"utf-16le"`, and `"utf-16be"`, and throws `TypeError` on invalid byte sequences (verified `invalidRejected: true`).
- **`bun:sqlite` STRICT `BLOB` round-trip:**
  - `UTF-16LE` with BOM + NUL bytes (`len=10`) → returned as exact `Uint8Array` (`leExact: true`).
  - `UTF-16BE` with BOM + NUL bytes (`len=10`) → returned as exact `Uint8Array` (`beExact: true`).
  - Empty file `new Uint8Array(0)` with `existed=1` → returned as `Uint8Array` (`len=0`, `emptyExact: true`), distinct from `existed=0` (`content=null`).
- **`Bun.diff.createPatch`:** Verified present as native `function` for display-only text diffs.
- **`Bun.file(abs).bytes()` & `String.prototype.isWellFormed()`:** Verified locally on Bun `1.5.0` (`Bun.file().bytes()` returns `Uint8Array` directly without an extra `arrayBuffer()` wrapper; `isWellFormed()` rejects lone UTF-16 surrogates `\uD800`/`\uDC00` natively in C++).

### Native API, SQLite WAL & Durability Refinements (Online Docs + Bun 1.5.0)

- **Direct byte reads & zero-copy BOM slicing:** Use `await Bun.file(abs).bytes()` for raw reads and `.subarray(bomLen)` (zero-copy view, not `.slice()`) before `TextDecoder.decode()`, avoiding duplicate buffer allocations on 1 MB files.
- **Stateless reusable codecs + symmetric strict encode:** Keep 3 module-level `TextDecoder` instances (`utf-8`, `utf-16le`, `utf-16be`, all `{ fatal: true, ignoreBOM: true }`) and 1 `TextEncoder` in `file-ops.ts`. Before encoding text (especially UTF-16LE/BE), check `if (!text.isWellFormed())` to reject lone surrogates symmetrically with strict decoding—zero custom loops, zero packages.
- **Fast byte-equality no-op short-circuit:** Compare `currentBytes.byteLength === nextBytes.byteLength && Buffer.compare(currentBytes, nextBytes) === 0` (native memcmp) before hashing `nextBytes`, snapshotting, or writing disk.
- **SQLite WAL & BLOB lean rules:**
  - Keep `SqliteSnapshotStore.list()` metadata-only (never `SELECT content` on list queries, avoiding pulling up to 50 MB of BLOB pages into memory).
  - Use cached `db.query(...)` prepared statements in `SqliteSnapshotStore` instead of recompiling `db.prepare()`.
  - Commit the pinned snapshot in a short SQLite transaction *before* filesystem I/O or `verify` commands, and unpin in a separate short statement in `finally`—never hold a SQLite transaction open across disk I/O or child processes (prevents WAL checkpoint starvation).

### Schema, Validators & Historical Snapshot Preservation (Requirements 4 & 5)

- **Schema (`src/store/schema.ts:351–361`):** Unchanged. `snapshots.content` is already `BLOB`, `existed` is `INTEGER CHECK(existed IN (0, 1))`, and `CHECK((existed = 0 AND content IS NULL) OR (existed = 1 AND content IS NOT NULL))` enforces missing vs empty at the DB level.
- **Validators & Migration Parity (`src/store/sqlite/consistency.ts:210–234`, `src/store/sqlite/snapshots.ts:26–72`, `src/store/migrate-legacy.ts:2490–2516, 2911–2915`):** Tier 1 checks (`consistency.ts`, `snapshots.ts`, `migrate-legacy.ts:2490–2516`) already validate `row.content.byteLength === meta.bytes` and `sha256HexBytes(row.content) === meta.originalSha256`. **Audit correction:** Tier 3 in `src/store/migrate-legacy.ts:2911–2915` still compares `fetched!.originalContent === exp.originalContent`; update it to compare raw bytes (`existed === 0 ? fetched.originalBytes === null : fetched.originalBytes !== null && Buffer.compare(fetched.originalBytes, exp.content!) === 0`) and raw-byte SHA-256.
- **Historical snapshots:** Pre-WP5 snapshots stored UTF-8 converted bytes in `content BLOB` with matching `bytes` and `originalSha256`. WP5 **will not** rewrite historical BLOBs or fabricate missing encoding metadata. On `restore`, `file-ops.ts` writes the stored `BLOB` bytes verbatim; on `diff`, `file-ops.ts` decodes both BLOB and current disk bytes for display only (returning a clean binary/undecodable summary instead of corrupting text if either side is binary or malformed).

---

## 5. Encoding, Line Endings & Missing-vs-Empty Semantics (Requirements 6 & 7)

### 5.1 Supported Encodings & Strict Validation

| Detection Rule (Order of Precedence) | Encoding | `hasBom` | Decode | Re-Encode |
|---|---|---|---|---|
| Leading `EF BB BF` | `utf-8` | `true` | `TextDecoder("utf-8", { fatal: true, ignoreBOM: true })` on `bytes.subarray(3)` | Prefix `EF BB BF` + `TextEncoder().encode(text)` |
| Leading `FF FE` | `utf-16le` | `true` | Reject odd payload length; `TextDecoder("utf-16le", { fatal: true, ignoreBOM: true })` on `bytes.subarray(2)` | Prefix `FF FE` + little-endian UTF-16 code units (`Buffer.from(text, "utf16le")`) |
| Leading `FE FF` | `utf-16be` | `true` | Reject odd payload length; `TextDecoder("utf-16be", { fatal: true, ignoreBOM: true })` on `bytes.subarray(2)` | Prefix `FE FF` + byte-swapped UTF-16LE buffer (`buf.swap16()`) |
| No BOM (reject if NUL byte in first 8 KiB as binary) | `utf-8` | `false` | `TextDecoder("utf-8", { fatal: true, ignoreBOM: true })` on `bytes` | `TextEncoder().encode(text)` |

- **Malformed text (decode & encode):** Any invalid UTF-8 sequence, truncated/odd-length UTF-16 payload, lone UTF-16 surrogate (`!text.isWellFormed()`), or binary NUL payload fails fast with a typed error (`INVALID_TEXT_ENCODING` / `BINARY_FILE`) rather than silently inserting `U+FFFD`.
- **Mixed-EOL & append preservation policy (explicit):**
  - Classify EOL on decoded text as: `"crlf"` (only `\r\n`), `"lf"` (only `\n`), `"mixed"` (both `\r\n` and bare `\n`), or `"none"` (no line breaks; defaults to `"\r\n"` on Windows / `"\n"` on POSIX only when new lines are added to a single-line file, or preserves caller text as-is).
  - **Unchanged mixed-EOL protection:** Never rewrite an unchanged mixed-EOL file. In `fs_edit_file`, preserve untouched lines' original endings byte-for-byte; in WebUI save / `fs_write_batch`, if normalized content matches the decoded original and `eol === "mixed"`, short-circuit as a no-op (`changed: false`) without normalizing untouched endings or writing disk.
  - **Append preserves existing bytes verbatim:** On `mode === "append"`, encode only the appended text using the file's detected encoding (without BOM) and concatenate onto the original `currentBytes` (`Uint8Array`) verbatim—never decode and re-encode the existing prefix.
  - **Limits & pagination retained:** Keep bounded reads (`maxFileReadBytes`, hard line-mode cap), encoded-byte write caps (`maxFileWriteBytes` checked against final encoded `Uint8Array.byteLength`), and existing `L:` / `B:` MCP pagination contracts.
  - **No-op write avoidance:** Before committing a snapshot or writing to disk, check `currentBytes.byteLength === nextBytes.byteLength && Buffer.compare(currentBytes, nextBytes) === 0`. If identical and file already exists, return `{ ok: true, changed: false, sha256: currentSha256, bytes: currentBytes.byteLength }` without hashing `nextBytes`, writing disk, or burning a snapshot slot.

### 5.2 Missing File vs Empty File Semantics (Requirement 7)

| Disk State | `exists` | `bytes` | Conflict-check `sha256` | Snapshot `existed` / `content` / `summary.originalSha256` |
|---|---|---|---|---|
| File does not exist (`ENOENT`) | `false` | `0` | `""` (empty string) | `existed = 0`, `content = NULL`, `originalSha256 = e3b0c442...` (matches `migrate-legacy.ts:1538` & `consistency.ts`) |
| File exists, 0 bytes | `true` | `0` | `"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"` | `existed = 1`, `content = Uint8Array(0)`, `originalSha256 = e3b0c442...` |

- **Conflict check rules:**
  - **Exclusive creation vs rename overwrite:** `mode: "create"` (and `expectedExists: false`) always fails on an existing file (`409 SHA_CONFLICT` with `{ currentExists: true, currentSha256 }`). Ordinary `rename` preserves POSIX/Windows overwrite semantics on an existing destination file (taking a pre-overwrite raw-byte safety snapshot first).
  - If `expectedExists === true` and file is missing → **409 `SHA_CONFLICT`** (`{ currentExists: false, currentSha256: "" }`).
  - If `expectedSha256` is supplied:
    - If file is missing → **409 `SHA_CONFLICT`** (`{ currentExists: false, currentSha256: "" }`).
    - If `currentSha256 !== expectedSha256.toLowerCase()` → **409 `SHA_CONFLICT`** (`{ currentExists: true, currentSha256 }`).
  - **Binary & missing-file revert hashes:** `GET /api/admin/repos/:repoId/file` (and `diffSnapshot` / `409` responses) always returns the current raw-byte `currentSha256` (or `""` when `currentExists: false`), including for binary files so binary/missing-file reverts always have an accurate conflict guard.
  - **Never bind a fresh hash to stale editor content:** On `409 SHA_CONFLICT`, the WebUI must **never** silently copy `currentSha256` into its editor state while keeping old text. `Reload` fetches fresh content + hash together; `Force Overwrite` sends explicit `force: true` only after user confirmation.
  - For **WebUI save** (`POST /api/admin/repos/:repoId/file`): caller **must** supply either `expectedSha256` (for existing files), `expectedExists: false` (for new file creation), or explicit `force: true` (confirmed overwrite). Omitting all three returns `400 INVALID_REQUEST`.
  - For **Snapshot revert** (`POST /api/admin/repos/:repoId/snapshots/:id/revert` and `checkpoint_undo` `restore`): caller **must** supply `expectedCurrentSha256` (when file currently exists), `expectedCurrentExists: false` (when file is currently missing), or explicit `force: true` (confirmed override). Read-only / paused-write repositories **always reject mutation (`403`), even when `force: true`**.

---

## 6. Windows Locking, Maintenance Gating, Pinning & Rollback (Requirements 6, 8 & 9)

### 6.1 Canonical Windows Path Locking (`src/store/file-lock.ts`)

- Update `normalizeLockKey(absPath)` to call `canonicalizePathSync(absPath)` (already implemented in `src/security/paths.ts:62–72` using `realpathSync.native` on the nearest existing ancestor + remaining suffix), then `.toLowerCase()` on `win32`.
- Guarantees identical lock keys across:
  - Mixed case (`Foo\Bar.ts` vs `foo\bar.ts`)
  - Forward/back slashes and `..` segments
  - NTFS junctions, directory symlinks, and 8.3 short paths (`PROGRA~1`)
  - Two distinct GMcp repositories whose root paths overlap or point to the same underlying directory (`withFileLock` map is process-global by canonical path, so cross-repo concurrent edits to the same physical file serialize safely without introducing any global filesystem lock).
- **Single unified lock table (deadlock-free overlapping file & directory locks):** Replace separate file/directory locking with **one canonical lock table + all-or-nothing FIFO wait queue** in `src/store/file-lock.ts` (zero global FS lock). Every lock request specifies `{ key, mode: "file" | "subtree" }` where `key = normalizeLockKey(absPath)` (via `canonicalizePathSync` + Win32 lowercase). Conflict rules:
  - `file(A)` conflicts with `file(B)` iff `A === B`.
  - `file(A)` conflicts with `subtree(D)` iff `A === D` or `A.startsWith(D + path.sep)`.
  - `subtree(D1)` conflicts with `subtree(D2)` iff `D1 === D2`, `D1` is inside `D2`, or `D2` is inside `D1`.
  Multi-path requests (`fs_write_batch`, recursive `copy`, `rename`, `delete`, `zip_create`, `zip_extract`) deduplicate (dropping any `file` already inside a requested `subtree`), sort keys in **deterministic binary code-unit order** (`a < b ? -1 : a > b ? 1 : 0`, replacing `a.localeCompare(b)` at `src/store/file-lock.ts:45`), and acquire **all** entries atomically in a single queue pass before invoking `fn()`. No caller ever holds one lock while waiting on another, eliminating AB-BA deadlocks across overlapping directory/file ops (`rename dirA → dirB` racing with `edit dirA/x` and `rename dirB → dirA`), while non-overlapping paths and unrelated repositories run in parallel. Windows Recycle Bin behavior for non-permanent `delete` is retained verbatim.

### 6.2 Unified 8-Step Mutation Transaction, Independent Maintenance Lease & Exclusive Create

- **Maintenance lifecycle independent of HTTP/SSE connection lifetime:** Add an explicit **reference-counted operation lease** on `MaintenanceCoordinator` (`acquireDbOpLease(): { release(): void }`), tracked via `AsyncLocalStorage` inside `file-ops.ts`:
  - Each file mutation acquires its own independent `activeDbOps` lease **before** touching locks or SQLite, completely decoupled from HTTP `Request.signal` or SSE stream lifetime (so detached post-disconnect async callbacks remain gated).
  - If `state` is `maintenance_draining | restoring | recovery` when acquiring a new lease, fail immediately with `MAINTENANCE_ACTIVE` (`503`).
  - Once acquired, `activeDbOps` stays `>= 1` until `lease.release()` runs in `finally` **after** `pinned.release()` completes—so maintenance drain cannot close SQLite mid-mutation.
  - Nested SQLite calls inside the same leased async context recognize the active lease token via `AsyncLocalStorage` and bypass the `maintenance_draining` rejection check without double-counting or self-blocking.

1. **Acquire Maintenance Lease, Resolve, Policy & Pre-Mutation `verify` Validation:** Acquire `dbOpLease`, resolve canonical path via `resolveRepoPath()`, enforce write policy (`!ctx.readOnly && repo.allowWrite && !repo.pausedWrites`; reject `403` even when `force: true`), and for `fs_edit_file` validate `verify` commands (`allowShell`, `checkBlockedCommand`, arg schema) **before** acquiring locks or mutating disk.
2. **Acquire Canonical Lock(s):** Atomic all-or-nothing `withFileLock` / `withFileLocks` / `subtree` acquisition from the single lock table. **Never** re-acquire locks inside helpers (`SqliteSnapshotStore`, rollback, or pre-revert snapshot).
3. **Read Current Raw Bytes & Hash:** `stat` / `await Bun.file(abs).bytes()` → `{ exists, rawBytes, sha256 }` (handling `ENOENT` cleanly as `exists: false, sha256: ""`).
4. **Conflict & Existence Validation:** Validate `expectedExists` / `expectedSha256` (unless `force: true`). On mismatch, return `SHA_CONFLICT` with `{ currentExists, currentSha256 }`. Check `Buffer.compare` no-op short-circuit before snapshotting.
5. **Commit & Pin Safety Snapshot (preserving `savePinned().release()` & `allowEditsWithoutBackup`):** Call `ensureBackupBeforeMutate` → `snapshots.savePinned()` with raw `Uint8Array` bytes (up to 1 MB raw-byte cap; `existed = 0, content = NULL` for nonexistent targets). Preserve the existing `{ snapshot, release }` handle contract (`src/store/sqlite/snapshots.ts:129–159`) where `release()` unpins **and** triggers deferred `pruneAfterCommit(repoId)`. When `allowEditsWithoutBackup` is enabled and snapshotting is skipped (e.g., >1 MB), keep an in-memory copy of `originalBytes` for `fs_edit_file` byte-exact rollback.
6. **Atomic Filesystem Mutation (incl. OS-Enforced Exclusive Create):**
   - **`mode: "create"` or `expectedExists: false`:** Never rely on `stat()` + `rename()` (vulnerable to external creation race). Open target directly with OS-enforced exclusive flag (`open(abs, "wx")`), mapping `EEXIST` → `409 SHA_CONFLICT` with current `{ currentExists: true, currentSha256 }`. Write raw bytes, `fsync` handle, close; unlink best-effort only if write fails after creation.
   - **`overwrite`, `append`, `rename`:** Write via `atomicWriteFile()` (same-directory temp file + `fsync` + `rename` with `withWindowsRetry`) or `withWindowsRetry(() => rename(...))`—with no open SQLite transaction.
7. **Post-Mutation Verification & Safe Rollback (if applicable):**
   - Record `postWriteSha256` immediately after step 6.
   - For `fs_edit_file` with `verify`: run verification command while lock + pin are still held. If `verify` fails and `rollbackOnFail` is true, **re-read and hash the file on disk first**: only restore the original raw bytes (`atomicWriteFile` or `rm` if `existed === 0`, without re-acquiring locks) if current disk SHA-256 still matches `postWriteSha256`. If an external process modified the file during `verify`, **abort rollback**, preserve the external edit, keep the pre-edit snapshot ID in the error response, and report `ROLLBACK_CONFLICT`.
   - Call `await pinned.release()` in `finally` (unpins and runs deferred pruning).
8. **Release File Lock(s) & Maintenance Lease:** Guaranteed in `finally` (locks first, then `dbOpLease.release()`).

> **Atomicity & Windows NTFS Durability Honesty:** SQLite and Windows NTFS do not share a two-phase commit transaction, and Win32 user-mode does not expose a documented directory-entry flush contract for namespace durability across sudden physical power loss after `MoveFileEx`/rename. Flushing the same-directory temp file before rename ensures file payload durability, and committing the raw-byte snapshot to SQLite WAL *before* filesystem mutation guarantees an exact recovery copy even if a crash or verification failure interrupts the write.

### 6.3 External-Editor Race Limitations (Requirement 10)

In-process `withFileLock` serializes all concurrent MCP and WebUI operations inside GMcp, but **cannot block external OS processes** (VS Code, Notepad++, git CLI, build watchers) from modifying a file between read and write or during an edit. WP5 mitigates this honestly via:
- Mandatory optimistic concurrency checks (`expectedSha256` / `expectedExists`) immediately before mutation under the canonical lock.
- Atomic temp-file-and-rename writes (`atomicWriteFile`) with Windows `EPERM`/`EBUSY`/`EACCES` retry (`withWindowsRetry`).
- Pre-mutation durable SQLite snapshots so if an external edit lands during a `verify` window, the pre-edit state is still recoverable.

### 6.4 Preserved MCP Contracts (Requirement 9)

- `fs_read_batch`: preserves `startLine`, `endLine`, `head`, `tail`, `byteOffset`, `maxBytes`, `cursor` (`L:` / `B:`), `includeLineIds`, and deterministic `N:hh` (`lineHash2`) format. Only `sha256` changes from normalized-text hash to raw-byte SHA-256 (matching WebUI and snapshots).
- `fs_write_batch` (**partial batch retry safety**): Current `src/mcp/tools/fs.ts:592–595` only caches `operationId` when `results.every(r => r.ok === true)`, so retrying after item 1 (`append`/`create`) succeeds and item 2 fails **re-executes item 1**. Under WP5, `opCache` stores **per-item committed entries** keyed by canonical `relPath` + payload fingerprint (SHA-256 of `{ mode, content, expectedExists, expectedSha256 }`) immediately upon each item committing. Retrying the same `operationId` **replays** already-committed items (`replayed: true`) without re-writing/re-appending, **re-attempts** only failed items under full lock/policy/conflict guards, and rejects with `IDEMPOTENCY_MISMATCH` if an already-committed path is retried with a different payload fingerprint. Singleflight `inFlightOps` continues coalescing concurrent identical calls.
- `fs_edit_file`: preserves `edits[]`, legacy `target`/`replacement`, `N:hh` line-ID range edits, `dryRun` (zero disk writes, zero snapshots), `verify`, and `rollbackOnFail`.
- `checkpoint_undo`: preserves `list`, `diff`, `restore`, while adding optional `expectedCurrentExists` and `force` alongside `expectedCurrentSha256`.

---

## 7. Exact Affected Files, Interfaces & API Changes (Requirement 11)

### 7.1 Affected Files

| File | Action | Purpose |
|---|---|---|
| `src/store/file-ops.ts` | **Create** | Shared byte hashing, strict encoding/EOL codec, bounded concurrency helper (`STAT_CONCURRENCY = 16`), unified read/write/edit/manage/diff/revert orchestration |
| `src/store/file-lock.ts` | **Modify** | Canonicalize lock keys via `canonicalizePathSync()` before Win32 lowercasing |
| `src/store/file-guard.ts` | **Modify** | Accept raw `Uint8Array | null`; call `snapshots.savePinned()`; return `{ ok, snapshot, release?, warning?, error? }`; preserve `allowEditsWithoutBackup` |
| `src/store/snapshots.ts` | **Modify** | Update `SnapshotRecord` / `SnapshotStore` types for raw `Uint8Array` bytes (`originalBytes: Uint8Array | null`) while preserving `savePinned().release()` |
| `src/store/sqlite/snapshots.ts` | **Modify** | Store/retrieve raw `Uint8Array` BLOBs directly; preserve `savePinned().release()` deferred pruning; remove internal FS lock/write from `revert()`; decode display-only in `diff()` |
| `src/store/migrate-legacy.ts` | **Modify** | Update Tier 3 snapshot parity check at lines `2911–2915` from `originalContent` to raw-byte `originalBytes` (`Buffer.compare`) |
| `src/mcp/tools/shared.ts` | **Modify** | Remove dead helpers (`readTextPreserveBom`, `detectBomAndEol`, `restoreBomAndEol`, `toHashableText`); delegate codec/hash to `file-ops.ts` |
| `src/mcp/tools/fs.ts` | **Modify** | Route `fs_read_batch`, `fs_write_batch`, `fs_edit_file`, `fs_manage` through `file-ops.ts`; remove `backupExistingIfFile`; decode display-only for patch previews (`lines 561, 1457`), skipping diff on binary/invalid UTF-8 |
| `src/store/backup.ts` | **Modify** | Make `runDbOperation()` re-entrant for nested mutation calls via `AsyncLocalStorage` (prevents self-block during `maintenance_draining`) |
| `src/mcp/tools/media.ts` | **Modify** | Route `maybeSaveToRepo` (`line 143`) through `fileOps.writeRawBytes()` |
| `src/mcp/tools/web-debug.ts` | **Modify** | Route `saveTo` (`line 174`) through `fileOps.writeRawBytes()` |
| `src/mcp/tools/checkpoint.ts` | **Modify** | Route `diff` and `restore` through `file-ops.ts` with write-policy and conflict enforcement |
| `src/http/routes-admin-v2.ts` | **Modify** | Cap `repoFiles` stat concurrency to 16; route `repoFilePreview`, `repoFileSave`, `repoFilesManage`, `repoSnapshotRevert` through `file-ops.ts`; enforce `ctx.readOnly` + `allowWrite` + `pausedWrites` + `409 SHA_CONFLICT` |
| `src/http/routes-git.ts` | **Modify** | Route `repoGitDiffFile` working-tree read/hash through `file-ops.ts` |
| `web/src/lib/api/files.ts` | **Modify** | Add `expectedExists?: boolean`, `force?: boolean`, and typed `409 SHA_CONFLICT` response fields (`currentExists`, `currentSha256`) |
| `web/src/pages/RepoWorkspacePage.tsx` | **Modify** | Send `expectedSha256` on save and `expectedCurrentSha256`/`expectedCurrentExists` on revert; show Reload / Cancel / Confirmed Force Overwrite conflict dialog |
| `web/src/pages/ActivityPage.tsx` | **Modify** | Fetch current file state before revert and handle `409 SHA_CONFLICT` with Reload / Cancel / Confirmed Force Overwrite |
| `web/src/components/git/GitChangesTab.tsx` | **Modify** | Add confirmed Force Overwrite option alongside Reload/Cancel on `409 SHA_CONFLICT` |
| `web/src/components/git/GitConflictBanner.tsx` | **Modify** | Pass `expectedSha256` / handle `409 SHA_CONFLICT` consistently |
| `tests/wp5-file-ops.test.ts` | **Create** | Comprehensive regression test suite covering Gates G1–G12 |

### 7.2 Core TypeScript Interfaces (`src/store/file-ops.ts`)

```ts
export type TextEncoding = "utf-8" | "utf-16le" | "utf-16be";
export type LineEndingStyle = "lf" | "crlf" | "mixed" | "none";

export interface DecodedText {
  encoding: TextEncoding;
  hasBom: boolean;
  eol: LineEndingStyle;
  content: string; // normalized LF for editing/display
  rawBytes: Uint8Array;
  sha256: string;  // SHA-256 of rawBytes
}

export interface FileConflictError {
  code: "SHA_CONFLICT";
  status: 409;
  path: string;
  currentExists: boolean;
  currentSha256: string;
  expectedExists?: boolean;
  expectedSha256?: string;
}

export interface WritePolicyContext {
  repoId: string;
  root: string;
  allowWrite: boolean;
  pausedWrites: boolean;
  readOnly: boolean;
}

export interface WriteTextOptions {
  policy: WritePolicyContext;
  relPath: string;
  content: string;
  mode?: "overwrite" | "create" | "append";
  expectedExists?: boolean;
  expectedSha256?: string;
  force?: boolean; // never bypasses policy
  preserveEncoding?: boolean; // default true
}

export interface RevertSnapshotOptions {
  policy: WritePolicyContext;
  snapshotId: string;
  expectedCurrentExists?: boolean;
  expectedCurrentSha256?: string;
  force?: boolean; // never bypasses policy
}
```

### 7.3 HTTP API Contract Changes

- **`GET /api/admin/repos/:repoId/file?path=...`**: Adds `exists: true`, `encoding`, `hasBom`, `eol`, and raw-byte `sha256`.
- **`POST /api/admin/repos/:repoId/file`**:
  - Request body: `{ path, content, expectedSha256?, expectedExists?, force?: boolean }` (at least one of `expectedSha256`, `expectedExists: false`, or `force: true` required; otherwise `400`).
  - Conflict (`409`): `{ ok: false, code: "SHA_CONFLICT", error, path, currentExists, currentSha256 }`.
  - Policy denied (`403`): `{ ok: false, code: "WRITE_FORBIDDEN", error }` (even if `force: true`).
- **`POST /api/admin/repos/:repoId/snapshots/:id/revert`**:
  - Request body: `{ expectedCurrentSha256?, expectedCurrentExists?, force?: boolean }` (at least one required; otherwise `400`).
  - Creates a pre-revert safety snapshot (`preRevertSnapshotId` returned in `200` response).
  - Conflict (`409`): `{ ok: false, code: "SHA_CONFLICT", error, path, currentExists, currentSha256 }`.
  - Policy denied (`403`): `{ ok: false, code: "WRITE_FORBIDDEN", error }` (even if `force: true`).

---

## 8. Mandatory Acceptance Gates & Regression Test Matrix (G1–G12)

| Gate | Requirement | Automated Test Verification (`tests/wp5-file-ops.test.ts`) |
|---|---|---|
| **G1** | MCP & WebUI produce identical raw-byte hashes | Compare `fs_read_batch`, `GET /file`, `GET /git/diff-file`, and SQLite snapshot `originalSha256` across UTF-8, UTF-8 BOM, UTF-16LE, UTF-16BE, and empty files |
| **G2** | UTF-8, BOM, UTF-16LE/BE round-trip & malformed rejection | Round-trip save/edit tests verifying BOM, encoding, CRLF/LF/mixed EOL preservation; invalid UTF-8 and odd-length UTF-16 rejected without `U+FFFD`; no-op save does not touch mtime or create snapshot |
| **G3** | Byte-exact snapshot restoration | Mutate UTF-16LE/BE/BOM/binary-adjacent files, revert via MCP & WebUI, verify `Buffer.compare(restored, original) === 0` and historical UTF-8 snapshot restores cleanly without fabricating encoding |
| **G4** | Concurrent MCP & WebUI edits without lost updates | Parallel MCP `fs_edit_file` + WebUI `POST /file` with stale/fresh guards against same canonical path (including case-variant & junction alias) → exactly one succeeds, other gets `SHA_CONFLICT`, zero corruption |
| **G5** | Stale save & revert rejected with `409 SHA_CONFLICT` | Stale `expectedSha256`, missing-vs-empty mismatch (`expectedExists: false` vs 0-byte file, and `expectedSha256` vs deleted file) return `409` with exact `currentExists` + `currentSha256`; explicit `force: true` succeeds only when policy permits |
| **G6** | Pre-revert backup & verification rollback | Reverting a snapshot creates a pre-revert snapshot (undoing the undo works); `fs_edit_file` with failing `verify` + `rollbackOnFail: true` restores exact original bytes without nested-lock deadlock |
| **G7** | Read-only & paused-write policies enforced everywhere | `readOnly: true`, `allowWrite: false`, and `pausedWrites: true` reject MCP write/edit/manage/restore and WebUI save/manage/revert with `403`, **including `force: true`** |
| **G8** | Canonical Windows path locking (case, junctions, overlapping repos) | Two repos pointing to overlapping directories + case-different paths serialize under one lock key; independent files execute concurrently (no global lock) |
| **G9** | Maintenance gate & active snapshot pinning | Start mutation → trigger 60 concurrent snapshots on same repo → pinned pre-edit snapshot survives pruning until unpin; maintenance drain waits for in-flight mutation before closing DB |
| **G10** | Bounded directory stat concurrency (max 16) | 500-file directory listing via `GET /files` verifies peak active `stat()` concurrency `<= 16` |
| **G11** | Preserved MCP contracts | `fs_read_batch` `N:hh` line IDs & cursors, `fs_write_batch` `operationId` idempotency, `fs_edit_file` `dryRun` (0 writes, 0 snapshots) all pass existing + new tests |
| **G12** | Audit-correction regression coverage | Deterministic tests covering: (a) `migrate-legacy.ts:2911–2915` raw-byte parity; (b) `media.ts:143` & `web-debug.ts:174` locking + snapshot; (c) unified single-table all-or-nothing lock acquisition with overlapping `rename dirA→dirB` + `edit dirA/file` + `rename dirB→dirA` (0 deadlocks, Recycle Bin preserved, unrelated repos parallel); (d) `savePinned().release()` deferred pruning + `allowEditsWithoutBackup` byte-exact rollback; (e) unchanged mixed-EOL no-op + raw-byte `append`; (f) OS-enforced `open("wx")` exclusive `create` racing with external file creation → `409 SHA_CONFLICT` vs `rename` overwrite + binary/missing revert hashes + stale-editor non-rebinding; (g) independent `acquireDbOpLease()` surviving HTTP/SSE disconnect + `maintenance_draining` waiting for lease release + pre-mutation `verify` validation + `ROLLBACK_CONFLICT` protection against external edits; (h) partial `fs_write_batch` retry (item 1 `append` succeeds, item 2 fails → retry replays item 1 with 0 duplicate append, executes item 2 only, rejects mismatched payload fingerprint with `IDEMPOTENCY_MISMATCH`) & same-instance multi-repo concurrency |
| **G13** | Full regression & Windows CI build | Full `bun test` suite (all 333+ existing tests + WP5 suite), `bun run build:ui`, `bun run build:exe`, and `--sqlite-smoke` green |

---

## 9. Windows Performance Baselines & Acceptance Thresholds (Requirement 12)

Measured locally on this Windows 11 host (`Bun 1.5.0`, baseline `e022e15`, isolated temp dir):

| Operation | Measured Baseline (`e022e15`, Bun 1.5.0) | WP5 Acceptance Threshold |
|---|---|---|
| Raw-byte SHA-256 (`1 KB` / `100 KB` / `1 MB`) | `0.001 ms` / `0.053 ms` / `0.536 ms` | `<= 1.0 ms` at `1 MB` |
| Strict `TextDecoder` + `TextEncoder` (`1 KB` / `100 KB` / `1 MB`) | `0.001 ms` / `0.043 ms` / `0.393 ms` | `<= 1.5 ms` at `1 MB` |
| SQLite `BLOB` insert + select (`100 KB` / `1 MB`, in-memory) | `0.042 ms` / `1.133 ms` | `<= 5.0 ms` at `1 MB` (in-memory) |
| SQLite `BLOB` insert / select (`100 KB`, **disk WAL `synchronous=FULL`**) | `0.77 ms` insert / `0.04 ms` select | `<= 5.0 ms` insert / `<= 1.0 ms` select |
| SQLite `BLOB` insert / select (`1 MB`, **disk WAL `synchronous=FULL`**) | `5.24 ms` insert / `0.73 ms` select | `<= 25.0 ms` insert / `<= 5.0 ms` select |
| 500-file directory `stat` (unbounded vs `concurrency = 16`) | `31.04 ms` unbounded vs `32.42 ms` bounded (`+4.4%`) | `<= 1.25x` unbounded latency, peak concurrent `stat <= 16` |
| No-op save short-circuit | Previously re-encoded + snapshot + disk write | Zero disk writes, zero snapshot inserts |

---

## 10. Phased Execution Order (Pending Independent Plan Review)

1. **WP5-A:** `src/store/file-lock.ts` canonicalization + `src/store/file-ops.ts` byte/encoding/concurrency foundation.
2. **WP5-B:** `src/store/snapshots.ts`, `src/store/sqlite/snapshots.ts`, and `src/store/file-guard.ts` raw-byte BLOB + pinning upgrade.
3. **WP5-C:** Unified mutation/read/revert wiring across `src/mcp/tools/fs.ts`, `src/mcp/tools/checkpoint.ts`, `src/mcp/tools/shared.ts`, `src/http/routes-admin-v2.ts`, and `src/http/routes-git.ts`.
4. **WP5-D:** WebUI conflict handling (`Reload` / `Cancel` / explicit confirmed `Force Overwrite`) in `web/src/lib/api/files.ts`, `RepoWorkspacePage.tsx`, `ActivityPage.tsx`, `GitChangesTab.tsx`, and `GitConflictBanner.tsx`.
5. **WP5-E:** Full test suite (`tests/wp5-file-ops.test.ts` covering G1–G12), dead-code cleanup, UI/EXE build verification, and Windows CI check.
