# Mnemon Provenance Notice

GMcp's native persistent AI memory subsystem adapts select pure algorithms and domain concepts from **mnemon-memory-mcp** under the MIT License.

- **Upstream repository:** `nikitacometa/mnemon-memory-mcp`
- **Pinned commit SHA:** `4e1a320a6ffc571bdb5211897bb3ad8116d334f6` (v1.3.0)
- **License:** MIT (preserved in `third_party/mnemon/LICENSE`)

## Adapted Concepts & Pure Functions

| Upstream Reference | GMcp Destination | Adaptation Summary |
|---|---|---|
| `src/types.ts` | `src/store/memory.ts` | Four-layer taxonomy (`episodic`, `semantic`, `procedural`, `resource`), integer `importance`/`confidence` (0..100), version supersession, and search result DTOs mapped to GMcp's strict repo/global scope model. |
| `src/validation.ts` | `src/store/memory.ts` | Zod payload bounds and validation rules tightened for GMcp's resolved scope and write-time secret guard. |
| `src/tools/memory-search.ts` | `src/store/memory-ranking.ts` | Pure FTS5 token sanitization/double-quote escaping, BM25 score normalization, layer-aware temporal decay (30d episodic, 90d resource, none for semantic/procedural), recency boost, and bounded context packing. |

## Explicitly Not Reused

- Standalone stdio server, CLI installer, `better-sqlite3` DB lifecycle, `PRAGMA user_version` runner, vector/embedding providers, access-count writes on search, and source-file-wide supersession.
- All persistence runs natively through GMcp's single `data/gmcp.sqlite` (`bun:sqlite` with `strict: true`, WAL, and `DataDirLock`).
