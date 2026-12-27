# GMcp — Detailed Plan

## 1) Goal

Build a new, lean MCP server for Gemini Web (official Gemini app/web connector) in **`E:\GMcp`** that:

- uses **Bun + TypeScript** and latest npm packages for heavy lifting
- runs as a **single MCP service instance** (one process)
- exposes **multiple local repos/workspaces** through that one service
- uses **one Tailscale tunnel** (single public Funnel endpoint) for Gemini access
- has **no Chrome extension**, no DOM automation, no sidepanel dependency
- keeps the useful parts of existing **GemSideMCP** (MCP tools, OAuth flow behavior, path safety, command runner, Tailscale integration) but removes extension/panel/multi-instance complexity
- is easy to manage from a local web admin UI

This is the practical rebuild path (not the full Rust/GPUI desktop companion). Rust/GPUI remains a future option; GMcp is the fast, durable TS/Bun server.

## 2) What was studied (source-of-truth inputs)

### A. GemSideMCP (local, current working system)
Path: `C:\Users\RTPC\gem-side-mcp` (v1.0.36, Bun/Node ESM, **zero npm dependencies**, MIT).

Observed structure:
- `server/server.mjs` (~4103 lines): monolithic HTTP server + MCP JSON-RPC + OAuth 2.1/PKCE + Gemini redirect allowlist + tool handlers + admin APIs + instance/route management.
- `server/enhancements.mjs` (~807): checkpoints/panel focus/approval/handoff helpers.
- `server/tunnel_manager.mjs` (~632): Tailscale Funnel lifecycle/status (foreground/background/conflict detection) — recently patched locally to adopt foreground `:443 -> local port` as healthy.
- `server/trusted_bin.mjs` (~64), `server/key_sandbox.mjs` (~587), `server/preview_grid.py`.
- `admin/index.html`: local admin UI (token bootstrapped locally).
- `extension/*`: Chrome sidepanel/content/background (to be removed in GMcp).
- `data/`: tokens, runtime state, audit, checkpoints, panel events, goals, instances/routes registries.

Observed MCP/tool surface (current): `fs_read_batch`, `fs_write_batch`, `fs_edit_file`, `fs_manage`, `run_cmd`, `list_goals`, `search_files`, `get_panel_state` (plus enhancement/checkpoint/approval behaviors in server).
Observed endpoints/behavior: `/mcp` (Streamable HTTP MCP), OAuth discovery/register/authorize/token, `/health`, local admin `/admin` + `/api/admin/*`, Tailscale tunnel integration, Gemini-only redirect allowlist.

Current pain points (why rebuild):
- extension/panel coupling and multi-moving-parts UX
- one-instance-per-repo process sprawl for multi-repo
- tunnel-manager false-conflict edge cases
- workspace confusion across instances/chats
- monolithic server hard to evolve safely

### B. GemBridge (GitHub: `mingzi206-gh/GemBridge`, studied docs + source)
What it is: Python (Starlette/Uvicorn) local gateway exposing local workspace to Gemini Web / Claude Web as native remote MCP over HTTPS. No extension.

Key facts relevant to GMcp:
- Single process, single local port (`127.0.0.1:8787`), one public HTTPS URL (Tailscale/Cloudflare/reverse proxy).
- MCP Streamable HTTP at `/mcp` and **read-only** `/mcp/ro`; OAuth 2.1 (PKCE, DCR, pairing code) + bearer token; loopback admin `/ui`.
- Strong security model: workspace path jail, secret redaction, profiles (`power/standard/readonly`), pause-writes, audit.
- Workspace model is **single workspace root + named mounts** (`docs:ro=/path` as `@docs/...`) and MCP Hub/federation features — **not** per-repo independent MCP endpoints.
- Good product proof: “no extension + Gemini Web remote MCP + single tunnel” works.
- Good patterns to borrow: `/mcp` + `/mcp/ro`, admin loopback UI, clear trust boundaries, explicit read-only mode, simple public-health checks.

### C. webegg (GitHub: `ooyyh/webegg`, studied docs)
What it is: Wails + Go + React desktop app driving Gemini web page via MV3 Chrome extension (DOM adapter). Local chat/workflow UI, 26 tools, approvals.

Key facts:
- Architecture is **extension-driven browser automation** (Gemini tab required), not a Gemini remote-MCP connector.
- Useful as contrast only: confirms this is the complexity to avoid for GMcp.

### D. Gemini-Bridge-Desktop (GitHub: `SDAS123F/Gemini-Bridge-Desktop`, studied README)
What it is: Windows "Dynamic Island" companion for the **official Google Gemini Desktop app (`Gemini.exe`)** (v0.1.2, MIT, Python/Tkinter). Derived from Sword-New-New/Gemini-Bridge + SDAS123F/Gemini-Bridge web edition; shares same local Gemini Bridge MCP backend/memory vault.

Key facts:
- Zero-injection overlay: attaches to Gemini.exe window (read-only process/window detection), no DLL/asar/debug-port patching.
- Uses official Gemini desktop shortcuts/UI automation (`Shift+Esc`, `Ctrl+Shift+O`, Win32 `SendInput` to type `@Gemini Bridge` without clipboard overwrite). Never auto-presses Enter; never clicks Google official permission dialogs.
- Connects to local Gemini Bridge MCP control plane (`~/.gemini/bridge_memory`, checkpoints, `%LOCALAPPDATA%\GeminiBridge\control.sqlite3`).
- Features: context meter, memory drawer/studio, checkpoint/project-pack injection, approval cards/chimes, optional local full auto-approve (local MCP queue only), Tailscale refresh, cookie import, self-updater.
- **Relevance to GMcp:** ecosystem context only (same Gemini-Bridge family / backend expectations). Not a reusable server architecture. Confirms GMcp must stay the opposite shape: no extension, no desktop UI automation, no Gemini.exe coupling — only a clean remote MCP server.

### E. Online package research (for fast build, Bun-first)
Latest published versions checked (npm registry):
- `@modelcontextprotocol/server` **2.6.0** (official MCP TS SDK v2, web-standard Streamable HTTP transport available)
- `@modelcontextprotocol/node` **2.1.3** (Node adapter; not needed on Bun web-standard transport)
- `@modelcontextprotocol/sdk` **1.32.3** (v1 maintenance line)
- `hono` **5.0.6** (Bun-native web framework)
- `@hono/mcp` **0.4.2** (targets older v1 SDK patterns; not preferred with v2)
- `zod` **4.6.7** (schema validation / SDK peer)
- `@hono/zod-validator` **0.9.2**
- `fastmcp` **4.30.43** (higher-level framework; Gemini OAuth-server quirks risk)
- `mcp-oauth-kit` **0.4.0** (OAuth/PKCE kit, peers hono/zod/mcp-server; young)

### F. Bun runtime/API study (local + docs)
Local runtime verified: **Bun `1.5.0`** installed (`bun --version`).

Relevant Bun APIs/docs (from `bun.com/docs` / Bun 1.5 notes):
- **`Bun.serve()` routes** (v1.2.3+): built-in router with static/dynamic/per-method/wildcard routes, `fetch` fallback, `error` handler, `server.reload()`, `server.stop()`, `server.requestIP()`.
- **Type-safe params:** `BunRequest<"/mcp/:repoId">` gives typed `req.params`.
- **Static files:** `Bun.file(path)` for lazy file responses (admin HTML/assets).
- **Idle timeout gotcha (critical):** default idle timeout is 10s; quiet streaming/SSE responses can be closed. For MCP Streamable HTTP/SSE use `server.timeout(req, 0)` per streaming request (or consciously set `idleTimeout`).
- **Bun 1.3.13/1.3.14:** range requests for file responses; experimental HTTP/3 in `Bun.serve`.
- **Bun 1.5 (Dec 2026):** `Bun.diff` (native unified diff create/parse/apply), `bun check` (fast `typescript-go` type checker), `bun lint` (1,000+ rules), `bun fmt` (Prettier-compatible), `Promise.allKeyed()`/`Promise.allSettledKeyed()`, `Bun.serve()` defaults to production mode + 71–91% less idle CPU + experimental HTTP/2 (`http2: true`), `bun compile` (optional AOT standalone binary), `Bun.FetchSession`, `Bun.Archive` (zip), `import.meta.glob`, native Vitest support in `bun test` (async `.resolves`/`.rejects` require `await`).
- **Bun 1.4 / 1.3.14:** native JSONL API (fits `audit.jsonl`), `--no-orphans` (exit when parent dies), Range requests in `Bun.serve()`.
- **File/FS:** `Bun.file()`, `Bun.write()`, `Bun.glob()`.
- **Process:** `Bun.spawn` / `Bun.spawnSync` / `Bun.$` / `Bun.which` (use arg-array spawn for trusted binaries; no shell interpolation for untrusted input).
- **Built-ins that reduce deps:** `bun:sqlite`, `node:crypto`, `Bun.randomUUIDv7()`, `Bun.escapeHTML`, `Bun.deepEquals`, `Bun.sleep`.
- **TS ergonomics:** run TS directly (`bun --watch src/index.ts`), `@types/bun` for server types.

## 3) Decisions (locked for GMcp v1)

1. **No extension / no DOM automation / no Gemini tab control.** GMcp is only an MCP server + admin.
2. **Single process, single port, single public HTTPS tunnel.** Tunnel-agnostic core: works behind any HTTPS tunnel/reverse proxy (Tailscale Funnel, Cloudflare Tunnel, ngrok, Caddy, nginx) via `port` + `publicBaseUrl`.
3. **Multiple repos in one instance, exposed as per-repo MCP endpoints** (not one mutable “current workspace”):
   - `/mcp/:repoId` (full)
   - `/mcp/:repoId/ro` (read-only)
4. **Gemini sees multiple repos by adding multiple MCP connectors** (one URL per repo) — this is the recommended UX/safety model. Optional later: an “all-repos” endpoint requiring explicit `repo` arg on every call (not default).
5. **Bun + TypeScript + minimal official packages** — only **2 runtime deps** (`@modelcontextprotocol/server` and `zod`); Bun built-ins handle routing, files, spawning, UUIDv7, and crypto.
6. **Reuse proven GemSideMCP logic where Gemini compatibility matters** (especially OAuth/discovery quirks and tool semantics) instead of blindly replacing with young auth kits.
7. **No destructive process killing by default** in ops/scripts; explicit start/stop only. Timed-out `run_cmd` cleanup may use `taskkill /T /F /PID <spawnedPid>` scoped strictly to PIDs GMcp itself spawned (never broad name kills).
8. **Portable/local-first JSON/JSONL data** under `E:\GMcp\data\` with `schemaVersion: 1`, in-memory authoritative cache, serialized per-file write queue, atomic temp-write + rename + `.bak` backup, and `audit.jsonl` size rotation (no DB required for v1).
9. **Functional/durable over security-theater complexity**, but keep real guardrails (path jail, token auth, local-only admin rejecting forwarded/proxied requests, audit, read-only endpoint).
10. **Web-standard handlers (`Request`/`Response`) via `Bun.serve({ routes })` directly** (no Hono / no Node adapter / no `@hono/mcp`), giving typed `BunRequest<"/mcp/:repoId">` and direct `server.timeout(req, 0)` on `/mcp/*`.
11. **MCP streaming/SSE must be timeout-safe** (`server.timeout(req, 0)` for streaming responses; do not let Bun's 10s default idle timeout kill quiet MCP sessions).
12. **Configurable MCP transport mode (not hard-locked):** default to **stateless MCP transport** (`sessionIdGenerator: undefined`) with fresh `McpServer` + `WebStandardStreamableHTTPServerTransport` per request closed in `finally`; keep **stateful MCP sessions** (`() => crypto.randomUUID()`) available behind config (`mcpTransportMode`) if real Gemini connector testing behaves better with sessions. OAuth/auth state (codes/tokens/clients/PKCE) is always **stateful** and persisted.
13. **Cache definitions, not connected servers:** cache repo config resolution, static tool definition objects, Zod schema validators, and binary paths (`Bun.which`) in RAM — never share a connected `McpServer` across concurrent requests (avoids `"Already connected to a transport"`).
14. **Config-driven limits (no unbounded I/O):** max JSON body size, max tool arg size, max file read/write size, max `run_cmd` stdout/stderr bytes, max log tail bytes, per-repo `run_cmd` concurrency limit, and request/command timeouts all come from config.
15. **No hardcoded runtime values.** Ports, host/bind, public base URL, repo IDs/paths, tunnel settings, token paths, timeouts, limits, feature flags, and UI labels/options come from config/env/registry or queried runtime state. Code contains only safe defaults/fallbacks, never environment-specific constants.
16. **Query, don't assume.** UI and admin APIs show values queried from live state (`/api/admin/state`, health, tunnel status, repo registry, OAuth state). Tunnel reachability/drift check is **generic and read-only** (`GET ${publicBaseUrl}/health` verifying `{ ok: true, instanceId }` matches this process). Provider-specific CLI helpers (e.g. Tailscale) are optional adapters, never core requirements.
17. **Latest dev practices.** TypeScript strict mode, ESM, zod-validated config/input, small modules, explicit types, no `any` unless isolated, atomic config writes, structured errors/logging with `requestId` (`Bun.randomUUIDv7()`), reproducible scripts, lint/typecheck in CI/local checks.

## 4) Target Architecture

```text
Gemini Web / Gemini connector
        |
        | HTTPS (single Tailscale Funnel URL)
        v
Tailscale Funnel (:443) -> http://127.0.0.1:<GMCP_PORT>
        |
        v
GMcp Bun server (single process)
  |- /health
  |- /mcp/:repoId                -> MCP Streamable HTTP (full profile)
  |- /mcp/:repoId/ro             -> MCP Streamable HTTP (read-only profile)
  |- /.well-known/oauth-* + /oauth/*  (Gemini-compatible OAuth 2.1/PKCE/DCR flow)
  |- /admin (local-only UI)
  |- /api/admin/* (local-only)
  |
  |- Repo Registry (data/repos.json)
  |- Per-repo tool context (root, policy, readOnly flag)
  |- Shared MCP tool implementations (fs/search/edit/run_cmd/goals/checkpoints)
  |- Shared auth/token store (data/)
  |- Shared audit/logs (data/)
  `- Tailscale status/control helper (CLI)
```

### Key design rules
- **Repo isolation by route**: request path resolves repo; every tool call executes against that repo root only.
- **No global mutable active-workspace switch** for MCP tool calls.
- **Configurable MCP transport mode**: default stateless per-request handling (`sessionIdGenerator: undefined`, fresh `McpServer` + transport closed in `finally`); stateful session option (`crypto.randomUUID()`) behind config if Gemini testing prefers it. OAuth state is always stateful/persisted.
- **Read-only endpoint hard-clamped** (ignores write tools / denies mutation).
- **Single tunnel**: one Funnel target to GMcp port; repos are path-routed behind it.
- **Streaming-safe:** any MCP SSE/stream response disables Bun idle timeout for that request (`server.timeout(req, 0)`).
- **Arg-safe process execution:** use `Bun.spawn([...args])` for tailscale/git/rg (no shell wrapper by default); never shell-interpolate user-controlled values.
- **Bounded `run_cmd`:** stdout/stderr byte cap, timeout, scoped Windows process-tree kill (`taskkill /T /F /PID <spawnedPid>`), per-repo concurrency limit.
- **Per-repo degraded mode:** missing/unmounted repo path marks only that repo unavailable instead of crashing the whole server.
- **Graceful shutdown (`SIGINT`/`SIGTERM`):** stop accepting requests, kill active spawned child process trees, flush queued JSON writes.
- **Correlation IDs:** attach `requestId` (`Bun.randomUUIDv7()`) to every request, error response, and audit entry.
- **Config-first:** runtime reads config/env/registry on startup and exposes effective config via admin state API; no hidden hardcoded paths/ports/URLs.
- **Live state over static UI:** admin UI renders from queried APIs (state, repos, health, tunnel, logs), not baked-in values.

## 5) Package / Tech Stack (latest, Bun)

### Core dependencies (2 runtime deps only)
- `@modelcontextprotocol/server@^2.6.0` — official MCP TS SDK v2 (`McpServer`, `registerTool(name, { description, inputSchema }, handler)`, Standard Schema + Zod v4, `WebStandardStreamableHTTPServerTransport` for Bun/web `Request`/`Response`).
- `zod@^4.6.7` — tool/config/admin schema validation (SDK v2 Standard Schema / Zod v4 peer; no v1 `_def`/`_parse` internals).

### Dev dependencies
- `typescript@^6` (or latest stable at init), `@types/bun@latest`.

### Optional (add only if needed)
- `mcp-oauth-kit@^0.4.0` — only if we replace hand-rolled OAuth; default is **NOT** required because GemSideMCP OAuth is proven.

### Explicitly not used
- `hono`, `@hono/zod-validator`, `@hono/mcp` (unnecessary overhead; `Bun.serve` handles routing directly with native `server.timeout(req, 0)`)
- `@modelcontextprotocol/node` (Node adapter; Bun web-standard transport is enough)
- Express/Fastify, DB (`bun:sqlite` only if JSON ever outgrows single-user needs), React build, browser/extension libs, tunnel SDKs

### Runtime/built-ins (no packages)
- Bun runtime (target **1.5**) + `Bun.serve` routes, `fetch`, `Bun.file`, `Bun.write`, `Bun.Glob`, `Bun.diff`, `Bun.which`, `Bun.spawn/spawnSync`, `Bun.randomUUIDv7`, `Promise.allKeyed`, native JSONL, `node:fs/promises`, `node:crypto`, `node:path`.
- Zero-install dev toolchain (Bun 1.5): `bun check` (typecheck), `bun lint` (lint), `bun fmt` (format), `bun test` (tests), optional `bun compile` (AOT binary).

### Bun implementation notes (v1)
- Use `Bun.serve({ routes, fetch, error, idleTimeout })` directly; keep MCP handler as web-standard `(req: Request) => Response|Promise<Response>`.
- For MCP stream endpoints, call `server.timeout(req, 0)` directly from the route handler's second `server` argument so Bun's 10s idle timeout never kills quiet streams.
- Use `BunRequest<"/mcp/:repoId">` for typed repo params.
- Serve admin UI with `Bun.file("./src/admin/ui.html")`.
- Read/write JSON state via in-memory cache + serialized per-file write queue + atomic temp-write/rename + `.bak` backup; rotate `audit.jsonl` by configured size cap.
- Resolve/run `tailscale`/`git`/`rg` with cached `Bun.which` paths + `Bun.spawn` arg arrays.
- Dev: `bun --watch src/index.ts`; typecheck: `bun check` (fallback `bunx tsc --noEmit` on pre-1.5); lint/fmt: `bun lint` / `bun fmt`.

### Dev-practice baseline
- `tsconfig` strict (`"strict": true`, `"noUncheckedIndexedAccess": true`, `"exactOptionalPropertyTypes": true` where practical).
- ESM-only, explicit `.ts` module boundaries, no default-magic globals.
- Zod schemas for env/config/repo records/admin inputs/tool args.
- Central `AppConfig` loaded once, passed as dependency (no scattered `process.env` reads).
- Atomic JSON writes (temp + rename), read-modify-write guards for registries.
- Structured logs/audit records with redaction; stable error shapes for admin APIs.
- Small focused modules; no monolith server file.
- Scripts: `dev`, `start`, `typecheck`, `lint` (when added), `test` (when added).

## 6) Repo Layout (E:\GMcp)

```text
E:\GMcp
  README.md
  package.json
  tsconfig.json
  bunfig.toml                (optional)
  .env.example
  .gitignore
  docs/
    PLAN.md
  src/
    index.ts                 # boot, config load, Bun.serve({ routes }), graceful shutdown
    config.ts                # env/config load + zod schema + limits
    types.ts
    store/
      json-store.ts          # in-memory cache + per-file write queue + atomic tmp->rename + .bak
    http/
      routes-health.ts       # GET /health ({ ok, instanceId, version })
      routes-admin.ts        # local-only + rejects forwarded/proxied headers
      routes-mcp.ts          # /mcp/:repoId and /mcp/:repoId/ro
      routes-oauth.ts        # /.well-known/*, /oauth/*, /token
    mcp/
      server-factory.ts      # fresh McpServer per request; cached tool defs/schemas
      transport.ts           # WebStandardStreamableHTTPServerTransport (stateless/stateful config)
      tools/
        index.ts             # registers tools based on repo flags / readOnly
        fs.ts                # fs_read_batch, fs_write_batch, fs_edit_file (Bun.diff), fs_manage
        search.ts            # search_files (Bun.Glob / rg)
        cmd.ts               # run_cmd (bounded output, timeout, PID-only tree-kill, per-repo concurrency)
    repos/
      registry.ts            # repos.json + policy flags + degraded-mode checks
    auth/
      oauth.ts               # Gemini-compatible OAuth flow (stateful, ported from GemSideMCP)
      tokens.ts              # token/pairing store + bearer validation
    security/
      paths.ts               # workspace jail/path normalization
      redact.ts
      audit.ts               # audit.jsonl append + size rotation + requestId
    tunnel/
      health-check.ts        # generic publicBaseUrl /health reachability & instanceId check
    admin/
      ui.html                # small static admin page embedded into gmcp.exe
  tests/
    paths.test.ts            # path jail edge cases
    json-store.test.ts       # write queue + atomic .bak recovery
    routing.test.ts          # /mcp/:repoId + /ro + degraded repo
  data/                      # runtime state next to gmcp.exe (gitignored secrets/state)
    config.json
    repos.json
    tokens.json
    oauth.json
    audit.jsonl
```

Notes:
- Keep modules small (avoid new monolith). `server.mjs` logic is mined/ported, not copied as-is.
- Admin UI is static HTML embedded into the exe and served by `Bun.serve` (no frontend build).
- **Single-exe distribution (Bun 1.5):** dev runs via `bun run dev` (`bun check`/`lint`/`fmt`/`test`); release compiles to a single `gmcp.exe` via `bun compile` sitting next to `data/` (no `.ps1` scripts or `node_modules` needed at runtime). Resolve `data/` relative to the executable directory or `GMCP_DATA_DIR`, never `import.meta.dir`.

## 7) Data Model (v1)

### `data/repos.json`
```json
{
  "schemaVersion": 1,
  "repos": [
    {
      "id": "rtwiki",
      "name": "RTWiki",
      "path": "D:/Temp/RTWiki",
      "enabled": true,
      "profile": "standard",
      "allowWrite": true,
      "allowShell": true
    }
  ]
}
```

### `data/config.json`
```json
{
  "schemaVersion": 1,
  "port": 8788,
  "publicBaseUrl": "https://rtpc.tailc5b82a.ts.net",
  "adminLocalOnly": true,
  "defaultProfile": "standard",
  "mcpTransportMode": "stateless",
  "limits": {
    "maxJsonBodyBytes": 2097152,
    "maxToolArgBytes": 1048576,
    "maxFileReadBytes": 5242880,
    "maxFileWriteBytes": 5242880,
    "maxCmdOutputBytes": 262144,
    "maxLogTailBytes": 131072,
    "maxAuditFileBytes": 10485760,
    "maxConcurrentCmdPerRepo": 3,
    "requestTimeoutMs": 60000,
    "cmdTimeoutMs": 120000
  }
}
```

### `data/tokens.json` (secrets, gitignored)
- admin token
- per-repo or shared MCP bearer tokens (decision below)

### Auth decision (v1)
- **Reuse GemSideMCP Gemini OAuth flow** for Gemini connector compatibility.
- Keep a simple bearer token fallback for local/debug.
- Prefer **one OAuth service + per-repo audience/path binding** (token valid for specific repo endpoint) to avoid cross-repo reuse.

### Config rules (no hardcoding)
- `port`, `bindHost`, `publicBaseUrl`, data paths, tailscale binary/args, timeouts, limits, and defaults are loaded from env/config (`.env`/`data/config.json`) with zod validation.
- Repo IDs/names/paths/profiles come only from `data/repos.json` (or admin API) — never hardcoded in code.
- UI displays values from `GET /api/admin/state`/repo/tunnel endpoints; no hardcoded URLs/ports/repo lists in frontend JS.
- Runtime derives MCP URLs from configured `publicBaseUrl` + registered repo ID.
- If a value is missing, return explicit config error/state (not a silent hardcoded fallback to a machine-specific value).

## 8) Endpoint & Routing Model

### Public (through Tailscale)
- `GET /health` -> `{ok, name, version}`
- `POST/GET/DELETE /mcp/:repoId` -> MCP Streamable HTTP (full)
- `POST/GET/DELETE /mcp/:repoId/ro` -> MCP Streamable HTTP (read-only, hard clamp)
- `GET /.well-known/oauth-protected-resource/*` (path-aware)
- `GET /.well-known/oauth-authorization-server*` / openid config
- `POST /oauth/register`, `GET/POST /oauth/authorize`, `POST /oauth/token`

### Local admin (127.0.0.1 only)
- `GET /admin`
- `GET /api/admin/state` (effective config + runtime/tunnel/OAuth/repo summary)
- `POST /api/admin/repos` (add/update/remove/enable)
- `POST /api/admin/repo/start-stop` (logical enable/disable; no separate process)
- `GET /api/admin/logs`
- `GET /api/admin/tunnel/status`
- `POST /api/admin/tunnel/check` (no destructive restart unless explicit endpoint)

### Repo resolution
- Parse `:repoId` from path.
- Lookup enabled repo in registry.
- Build repo-scoped context `{repoId, root, profile, readOnly}`.
- Reject unknown/disabled repo with 404.
- No global “current repo”.

## 9) Tool Surface (v1 port from GemSideMCP)

Carry over (repo-scoped):
- `fs_read_batch` / file read
- `fs_write_batch` / file write (blocked on `/ro`)
- `fs_edit_file` (blocked on `/ro`)
- `fs_manage` (blocked on `/ro`)
- `search_files`
- `run_cmd` (policy-gated; blocked or restricted on `/ro`)
- `list_goals` / goals tools (if retained; optional v1.1)
- checkpoint tools (optional v1.1; keep enhancements module reusable)

Drop from GemSideMCP in GMcp:
- extension/panel state/event/push/wake endpoints
- browser image harvest / show_in_panel / push-to-gemini-tab flows
- per-instance process manager/admin model (replaced by repo registry)

Tool implementation rule:
- Port GemSideMCP tool logic into small modules.
- All paths resolved/jailed against selected repo root.
- Mutating tools check profile + `/ro`.

## 10) Security / Guardrails (v1)

- Admin API/UI bound to loopback only **and** explicitly rejects forwarded/proxied public requests (e.g. `Tailscale-User-*`, `X-Forwarded-For`, `X-Forwarded-Host`, `Forwarded`, non-loopback `Host`) plus requires local admin token.
- OAuth secrets/tokens stored in `data/` (gitignored), never printed in chat/logs.
- Gemini redirect URI allowlist (verified in GemSideMCP `server.mjs`): `https://gemini.google.com/...`, `https://oauth-redirect.googleusercontent.com/...`, and loopback `http://127.0.0.1` / `http://localhost` (other `*.google.com` hosts rejected).
- OAuth compatibility notes (verified in GemSideMCP `server.mjs`): respond on both `POST /token` and `POST /oauth/token`, enforce exact `redirect_uri` match, 10-min auth code TTL, local PIN approval gate, DCR grants `['authorization_code', 'refresh_token']`, and return `WWW-Authenticate: Bearer resource_metadata="<PUBLIC_URL>/.well-known/oauth-protected-resource/mcp/:repoId"` (path-aware per repo and `/ro`).
- Path jail: normalize, deny traversal/symlink escape outside repo root.
- Read-only endpoint/profile hard deny for writes/commands as configured.
- Audit JSONL for tool calls/admin actions/auth events (redact secrets).
- Tailscale-only exposure in v1; no generic public bind.

## 11) Reuse Map from GemSideMCP -> GMcp

| GemSideMCP source | Reuse in GMcp | Notes |
|---|---|---|
| `server/server.mjs` OAuth handlers/metadata | Port to `src/auth/oauth.ts` + routes | Keep Gemini-compatible behavior; split from monolith |
| `server/server.mjs` MCP tool implementations | Port to `src/mcp/tools/*` | Add repoId-root context param; remove panel coupling |
| `server/server.mjs` path/FS helpers | Port to `src/security/paths.ts` | Reuse proven guards |
| `server/enhancements.mjs` | Port selectively | Keep checkpoints/approval primitives if useful |
| `server/tunnel_manager.mjs` | Reuse logic lightly in `src/tunnel/tailscale.ts` | GMcp needs status/check; avoid overcomplex manager |
| `server/trusted_bin.mjs` | Port | Safe binary resolution for tailscale/git/rg |
| `server/key_sandbox.mjs` | Optional later | Only if needed by retained features |
| `admin/index.html` | Rebuild minimal static page | Keep simple; no Bun/React build pipeline |
| `extension/*` | Do not port | Out of scope |

## 12) Implementation Phases (fast path)

### Phase 0 — Bootstrap (E:\GMcp)
- Initialize Bun TS project; install only 2 runtime deps (`@modelcontextprotocol/server`, `zod`).
- Create folder layout, config loader (`schemaVersion: 1` + limits), `json-store.ts` (in-memory cache, write queue, atomic tmp->rename + `.bak`), `.gitignore`, `.env.example`, README.
- Smoke: `bun run dev` serves `/health` via `Bun.serve({ routes })`.
- Confirm Bun runtime/version (`bun --version`, verified `1.5.0`) and TS types (`@types/bun`).

### Phase 1 — Single-repo MCP (Gemini-compatible)
- Rebuild minimal MCP server with SDK v2 (`McpServer` + `registerTool(name, { description, inputSchema }, handler)` + `WebStandardStreamableHTTPServerTransport`). Do not use v1 `tool()`.
- Keep Zod v4 tool schemas simple (`z.object`, `.describe()`, `.optional()`, `.default()`, `z.enum()`; avoid exotic transforms/unions) and inspect serialized `tools/list` output (watch for `$schema` / `additionalProperties`) against Gemini in Phase 1.
- Instantiate fresh `McpServer` + transport per request and close both in `finally`; cache repo config, tool definitions, schemas, and `Bun.which` binary paths.
- Wire configurable `mcpTransportMode` (`stateless` default via `sessionIdGenerator: undefined`; `stateful` via `crypto.randomUUID()` fallback).
- Implement `/mcp/:repoId` route using a repo from registry (no hardcoded repo/path).
- Port core read tools (`fs_read_batch`, `search_files`, `fs_manage` read/list/stat).
- Confirm Gemini connector can connect and verify stateless vs. stateful behavior early.
- Verify MCP stream/SSE behavior is not killed by Bun idle timeout (`server.timeout(req, 0)`).

### Phase 2 — OAuth + Tailscale single tunnel
- Port GemSideMCP OAuth/discovery/register/authorize/token flow.
- Mount per-repo protected resource metadata.
- Wire Tailscale URL/base config and health checks.
- Verify Gemini Web connects over public URL.

### Phase 3 — Multi-repo routing (same process)
- Add `repos.json` registry + admin API.
- Route `/mcp/:repoId` and `/mcp/:repoId/ro` to repo-scoped server/context.
- Add per-repo enable/disable/profile.
- Verify 2+ repos connected in Gemini simultaneously.

### Phase 4 — Mutating tools + policy
- Port `fs_write_batch`, `fs_edit_file`, `run_cmd` with repo-root jail + profile/RO enforcement.
- Enforce configured body/arg/file/output limits, `run_cmd` timeout + scoped Windows PID-only tree-kill (`taskkill /T /F /PID <spawnedPid>`), and per-repo concurrency limit.
- Add `audit.jsonl` logging with `requestId` (`Bun.randomUUIDv7()`) and size rotation.

### Phase 5 — Admin UI + ops polish
- Static admin page: repos list/add/edit, MCP URLs copy, token/OAuth status, generic tunnel reachability status (`GET ${publicBaseUrl}/health`), logs tail.
- Admin UI reads everything from APIs (no hardcoded repo IDs/URLs/ports); shows effective config/state and degraded repos.
- Graceful `SIGINT`/`SIGTERM` shutdown (stop accepting requests, kill active spawned child trees, flush queued writes).
- Add `build:exe` script using Bun 1.5 `bun compile` to produce standalone `gmcp.exe` next to `data/` (embed `src/admin/ui.html`; verify `data/` resolves relative to executable dir / `GMCP_DATA_DIR`).
- Optional: import existing GemSideMCP repo entries.

### Phase 6 — Hardening / parity (optional)
- Checkpoints/goals parity if needed.
- Better tunnel diagnostics (adopted foreground handling learned from GemSideMCP bug).
- Tests for path jail, routing, RO enforcement, OAuth metadata.

## 13) Acceptance Criteria (v1)

- One Bun process running GMcp serves health + admin + MCP.
- One Tailscale Funnel URL exposes GMcp; no per-repo tunnels/processes.
- At least 2 repos registered; each has its own MCP URL (`/mcp/<repoId>`).
- Gemini can connect to both repo connectors at the same time and tools operate on the correct repo root.
- `/mcp/<repoId>/ro` blocks mutations.
- No extension required.
- Admin UI can add/disable repo and show copyable connector URLs.
- Tokens/secrets not logged; admin not exposed publicly.
- Missing/unmounted repo path marks only that repo degraded without taking down other repos or GMcp.
- Graceful shutdown (`SIGINT`/`SIGTERM`) stops requests, terminates active spawned child trees, and flushes queued JSON writes.
- Every request, error, and audit line carries a `requestId` (`Bun.randomUUIDv7()`); `audit.jsonl` rotates at configured size cap.
- Long MCP stream/SSE requests do not fail due to Bun idle timeout.
- No machine-specific hardcoded ports/paths/URLs/repo IDs in code; behavior is driven by config/registry and queried runtime state.

## 14) Risks / Notes

- **Gemini OAuth compatibility is the #1 integration risk.** Mitigation: port GemSideMCP OAuth behavior first; don’t swap to unproven auth kit for v1.
- **MCP SDK v2 transport details vs Gemini expectations.** Mitigation: keep transport thin, log protocol errors, test with real Gemini connector early (Phase 1/2).
- **Bun idle timeout can break MCP streaming/SSE.** Mitigation: use `server.timeout(req, 0)` for streaming MCP responses and test long calls.
- **Windows path/symlink edge cases.** Mitigation: reuse GemSideMCP path-jail patterns; add tests.
- **Tailscale 443 single-owner constraint.** Mitigation: one Funnel target only; all repos path-routed.
- **Monolith regression during port.** Mitigation: port by capability (health -> read tools -> oauth -> multi-repo -> writes), keep modules small.
- **Do not touch GemSideMCP runtime except explicit approved restarts.** GMcp is built in `E:\GMcp` separately.

## 15) Immediate next actions (when implementation starts)

1. Scaffold `E:\GMcp` Bun+TS project and install only 2 runtime deps (`@modelcontextprotocol/server`, `zod`).
2. Create `src/` skeleton, `json-store.ts`, and `/health` using `Bun.serve({ routes })`.
3. Port GemSideMCP stateful OAuth + one read-only MCP route (fresh `McpServer` + transport per request, configurable `mcpTransportMode`).
4. Validate stateless vs. stateful mode with real Gemini connector before adding multi-repo/admin polish.
5. Verify `server.timeout(req, 0)` on `/mcp/*` streaming routes during transport wiring.

---

## 16) v2 Roadmap — Modular shadcn/ui App Shell, Per-Repo Workspace & Daily-Use UX

### Status of v1 (completed & verified)
- Phases 0–7 implemented and verified end-to-end on compiled **`gmcp.exe`** (36/36 unit tests, 13/13 live E2E suites, 0 type errors, 0 lint problems).
- Features live today: multi-repo MCP v2 (`/mcp/:repoId`, `/mcp/:repoId/ro`), universal OAuth 2.1 (Gemini + Claude + ChatGPT + loopback, RFC 8414/9728/8707/9207 `iss`), one-click static Bearer token minting, CORS + `Origin` validation, bounded `fs_*` / `search_files` / `run_cmd`, `audit.jsonl` rotation + redaction, auto-bootstrapped `/admin` session (Option A), generic tunnel health check, standalone `gmcp.exe`.

### Why v2 (studied from live `/admin` UX + GemSideMCP side panel)
- Landing page currently shows config instead of a real **Overview** dashboard.
- Adding a repo requires manual typing instead of a **folder browser + auto-fill + presets**.
- **Tunnel** has a passive health check only — needs **Tailscale Funnel** Start/Stop/Status UI while keeping generic `publicBaseUrl` intact.
- **Audit logs** are a raw `<pre>` JSONL dump — needs structured **tool-call tracking** with summaries, filters, and real-time updates.
- **Per-repo workspace** inspired by GemSideMCP's split-pane view: left **Files Explorer** + right **live tabbed inspector (`Tools`, `Active`, `Outputs`, `Diffs`, `Goals`)**.
- **Modular shadcn/ui frontend** (`web/`) so new pages/features can be added cleanly without bloating a single HTML file.

### Design Stack & Decisions (verified online)
- **Frontend:** `web/` using **Vite + React + TypeScript + Tailwind CSS v4 (`@tailwindcss/vite`) + shadcn/ui (`components.json`, `new-york`, Lucide icons)** + **`shadcn resizable`** (`react-resizable-panels`) + **`sonner`** toasts + **`wouter`** (~2 KB client router).
  - Diff viewer: lightweight native Tailwind unified diff component powered by `Bun.diff.createPatch` (zero heavy editor deps like Monaco/CodeMirror).
  - Trend chart: compact inline SVG bar chart (or optional `recharts` via shadcn `chart`).
  - Backend `src/` stays at **2 runtime deps only** (`@modelcontextprotocol/server`, `zod`).
  - CSS-first Tailwind v4 (`@custom-variant dark (&:is(.dark *));`), **`<html class="dark">`** (**dark default** + Light toggle persisted in `localStorage`).
  - Builds cleanly to static `web/dist/` and embeds directly inside **`gmcp.exe`** (zero extra runtime deps in backend `src/`, zero external CDNs, zero extra files next to `gmcp.exe`).
- **Auto-bootstrapped auth (Option A kept):** `GET /admin` (and SPA routes `/admin/*`) validates loopback + no proxy headers and injects `<meta name="gmcp-admin-token" content="...">` with `Cache-Control: no-store` and `X-Frame-Options: DENY`.
- **Tunnel strategy (generic core + Tailscale Funnel UI):**
  - Core remains tunnel-agnostic (`publicBaseUrl` + `GET ${publicBaseUrl}/health`).
  - Dedicated `src/tunnel/tailscale.ts` adapter (lean, ~120 lines; zero npm deps):
    - Locate `tailscale` via `Bun.which()` (allow `GMCP_TAILSCALE_BIN` override).
    - Read status via `tailscale funnel status --json` (classify both background `Web`/`AllowFunnel` and `Foreground` entries targeting our port, adopting foreground entries as healthy per GemSideMCP fix).
    - Start: `tailscale funnel --bg <port>` (surface clear stderr if Windows CLI requires elevated privileges).
    - Stop: `tailscale funnel --https=<httpsPort> [--set-path=<mount>] off` (removes **only** our port entry; never runs global `reset`).
    - Auto-derive & offer to update `publicBaseUrl` from detected `hostPort`.
- **Real-time tracking (zero DB):**
  - `src/mcp/events.ts`: lightweight **per-repo in-memory ring buffer** (recent tool calls, `run_cmd` outputs, `fs_edit_file` diffs, and live `activeCalls` map) + pub/sub listeners.
  - `GET /api/admin/repos/:repoId/events` SSE stream (`server.timeout(req, 0)`) pushes live updates to the UI instantly.
  - `audit.jsonl` remains persisted on disk for history and now includes a short **redacted `summary`** (e.g., `read src/index.ts`, `edit hello.txt`, `cmd: git status`, `search **/*.ts`).
- **Folder Picker UX:**
  - Built-in web **Folder Browser modal** (`GET /api/admin/fs/browse?path=...`, lists Windows drives `C:\`, `D:\`, `E:\` and subdirectories; loopback + admin-token guarded).
  - Optional **"Browse (Windows dialog)"** button (`POST /api/admin/fs/pick-native`) running a minimal `FolderBrowserDialog` on local Windows.
  - Auto-fills `name` (folder basename), `id` (slugified), detects `.git` / `package.json`, and offers 3 presets: **Read-only**, **Read + Write**, **Full w/ Shell**.
- **Parked for last (Phase 12):** `fs_manage` mutations (`mkdir`/`rename`/`delete`) and `fs_edit_file` `replaceAll` / multi-match count warning.
- **Borrowed from GemBridge (lean daily-use wins):**
  - **Pre-edit snapshots & 1-click Revert:** save original content before `fs_write_batch`/`fs_edit_file` (capped/pruned ring under `data/snapshots/<repoId>/`) so every diff in the **`Diffs`** tab has a 1-click **Revert** button.
  - **Pause Writes toggle:** live per-repo (and global) switch that temporarily clamps writes to read-only without changing saved profile or revoking tokens.
  - **Doctor diagnostics (`GET /api/admin/doctor`):** one-click green/amber/red checklist (local port, data dir writable, Tailscale binary/status, public `/health` reachable, repo paths, active tokens).
  - **2-minute one-time pairing code (optional):** alongside static `auth_pin.txt`, generate a short-lived single-use OAuth approval code in **Clients & Auth**.
  - **404 on proxied `/admin` requests:** return `404` (instead of `403`) when forwarded/proxy headers hit `/admin` so scanners don't see an admin console.
- **Intentionally skipped from GemBridge:** multi-agent DAG worktree cockpit, peer AI cross-review, SQLite FTS5 memory vault, MCP Hub federation, 6-language i18n, vision/OCR fallback, 32-pattern secret scanner.
- **Borrowed from WebEgg (UI & tool lessons):**
  - **Zero native browser dialogs:** never use `alert()`/`confirm()`/`prompt()` — use shadcn/ui `AlertDialog`, `Dialog`, and `sonner` toasts everywhere.
  - **Minimalist zinc/neutral monochrome palette** across dark (default) & light modes, with custom repo dropdowns showing path + status.
  - **7-day tool-call trend chart** on `OverviewPage` (calls + failures).
  - **Optional Phase 12 tool ideas:** read-only Git tools (`git_status`, `git_diff`, `git_log`), optional `expectedSha256` optimistic concurrency check on `fs_edit_file`, and SHA-256 hashed access tokens in `tokens.json`.
- **Intentionally skipped from WebEgg:** MV3 Chrome extension, DOM bridge, Wails/Go shell, local chat UI/sessions, per-call approval popups.

### Target Modular Structure (v2)
```text
E:\GMcp\
  src/
    mcp/
      events.ts                  # per-repo ring buffers (tools, outputs, diffs, activeCalls) + SSE pub/sub
    http/
      routes-admin.ts            # adds browse, repo files/preview, activity, events SSE, kill cmd, tailscale, test-repo, restart/export
    tunnel/
      health-check.ts            # generic publicBaseUrl /health check (existing)
      tailscale.ts               # lean Tailscale Funnel status/start/stop CLI adapter
  web/                           # modular shadcn/ui admin SPA (builds to web/dist/, embedded in gmcp.exe)
    components.json
    vite.config.ts
    index.html                   # <html lang="en" class="dark">
    src/
      main.tsx
      index.css                  # Tailwind v4 + shadcn theme variables
      App.tsx                    # App shell: Sidebar + Top status bar + client-side router + Toaster
      lib/
        api.ts                   # typed fetch + SSE helper (reads bootstrapped meta token)
        theme.tsx                # dark default + light toggle (localStorage)
      components/
        app-shell.tsx            # collapsible sidebar + status bar + theme toggle
        folder-picker.tsx        # built-in drive/folder browser modal + Windows dialog button
        connect-client-modal.tsx # Gemini / Claude / ChatGPT / Cursor / VS Code / Claude Code / Antigravity
        diff-viewer.tsx          # clean colored unified diff renderer
        status-badges.tsx
      pages/
        OverviewPage.tsx         # landing dashboard: server/tunnel/repos health, KPIs, recent calls
        ReposPage.tsx            # repos table, Add Repo dialog, Edit drawer, Test Connection
        RepoWorkspacePage.tsx    # per-repo split pane: Files Explorer | Tabs (Tools, Active, Outputs, Diffs, Goals)
        ActivityPage.tsx         # global tool-call tracking: KPIs, filters, table, detail drawer, raw log/export
        TunnelPage.tsx           # Tailscale Funnel status/start/stop + Manual custom URL + health probe
        ClientsAuthPage.tsx      # Mint API token, OAuth clients, Active tokens, PIN, Admin token
        SettingsPage.tsx         # Config, redirect hosts, CORS, limits, Backup/Export, Restart GMcp
```

### Phase-Wise Implementation Plan (v2)

#### Phase 8 — Backend Foundations for Live Workspace & Tunnel
- Add `src/mcp/events.ts`: per-repo ring buffers (configurable max items: e.g., 200 tool calls, 50 outputs, 50 diffs), live `activeCalls` tracking (`id`, `repoId`, `tool`, `summary`, `startedAt`, `pid?`), and SSE listener subscription.
- Wire `events.ts` into `fs.ts`, `search.ts`, `cmd.ts` — emit redacted `summary`, start/end events, `run_cmd` output snapshots (capped), and `fs_edit_file` unified diffs (`Bun.diff.createPatch`).
- Add redacted `summary` field to `audit.jsonl` entries and expose structured `GET /api/admin/activity` (filterable by `repoId`, `tool`, `ok`, `q`, `limit`) alongside existing raw `GET /api/admin/logs`.
- Add repo workspace endpoints (all behind `guardAdmin`, jailed via `resolveRepoPath()`):
  - `GET /api/admin/repos/:repoId/files?path=...` (directory listing with name, relative path, type, size, mtime)
  - `GET /api/admin/repos/:repoId/file?path=...` (read-only preview capped by `maxFileReadBytes`)
  - `GET /api/admin/repos/:repoId/events` (SSE stream, `server.timeout(req, 0)`, sends initial snapshot + live events)
  - `POST /api/admin/repos/:repoId/cmd/kill` (scoped PID-only kill for active commands in that repo)
  - `POST /api/admin/repos/:repoId/test` (runs internal `initialize` + `tools/list` self-check and returns status + tool list)
- Add folder browser endpoints (loopback + `guardAdmin`):
  - `GET /api/admin/fs/browse?path=...` (Windows drives list when empty, subdirectories + `.git`/`package.json` detection)
  - `POST /api/admin/fs/pick-native` (optional Windows `FolderBrowserDialog` helper; clean error if cancelled/unavailable)
- Add `src/tunnel/tailscale.ts` + admin endpoints:
  - `GET /api/admin/tunnel/tailscale/status`
  - `POST /api/admin/tunnel/tailscale/start` (starts `tailscale funnel --bg <port>`, optionally updates `publicBaseUrl`)
  - `POST /api/admin/tunnel/tailscale/stop` (turns off only our port entry)
- Add `GET /api/admin/doctor` (one-click diagnostics checklist: local bind, data dir writable, Tailscale status, public `/health`, enabled repo paths, token counts).
- Add pre-edit snapshot store (`data/snapshots/<repoId>/`, pruned cap) + `POST /api/admin/repos/:repoId/snapshots/:id/revert` for 1-click rollback in `Diffs`.
- Add live `pausedWrites` flag (global + per-repo) clamping write/shell tools temporarily without revoking tokens (`POST /api/admin/repos/:repoId/pause-writes`).
- Optional: 2-minute single-use pairing code endpoint (`POST /api/admin/pin/pairing-code`) accepted alongside `auth_pin.txt` during `/oauth/authorize`.
- Update proxied `/admin` page guard to return `404` instead of `403`.
- Add ops endpoints: `GET /api/admin/export` (downloads `config.json` + `repos.json` without secrets) and `POST /api/admin/restart` (clean self-restart hint/trigger).
- Add tests covering `events.ts`, `fs/browse`, repo files jail, `activity` filtering, snapshots/revert, `pause-writes`, `doctor`, and `tailscale.ts` JSON classifier (mocked `ServeConfig` with background + foreground + conflict cases).

#### Phase 9 — Scaffold `web/` (shadcn/ui App Shell + Theme + Core Navigation)
- Scaffold `web/` (Vite + React + TS + Tailwind v4 `@tailwindcss/vite` + `shadcn/ui` `new-york` + Lucide icons + `sonner` toasts).
- Configure dark default (`<html lang="en" class="dark">`) with persisted Light/Dark toggle.
- Build `AppShell` (`Sidebar` + `TopStatusBar` showing Server, Tunnel, Active Repos, Restart banner), typed `api.ts` (auto-reads bootstrapped meta token + SSE reconnect), and modular client-side routing (`Overview`, `Repos`, `Repos/:repoId`, `Activity`, `Tunnel`, `Clients & Auth`, `Settings`).
- Build `OverviewPage.tsx` (health KPIs, 7-day tool-call trend chart, tunnel status banner, repos quick cards linking into each repo's workspace, recent 10 tool calls). Use zero native `alert()`/`confirm()`/`prompt()` anywhere.

#### Phase 10 — Repos Manager, Folder Picker & Per-Repo Split-Pane Workspace
- Build `FolderPicker` modal (browse drives/folders + optional Windows native dialog + auto-fill `name`/`id` + `.git`/`package.json` badges + 3 presets).
- Build `ConnectClientModal` (tabbed exact setup for Gemini Web, Claude Web, ChatGPT, Cursor, VS Code, Claude Code, Antigravity + one-click token mint right inside the modal).
- Build `ReposPage.tsx` (table, status badges, **Add Repo**, **Edit Drawer**, **Test Connection**, **Open Workspace**).
- Build `RepoWorkspacePage.tsx` (split pane matching GemSideMCP layout):
  - **Left pane — Files Explorer:** breadcrumb, count badge, live `Filter`, file-type icons, sizes, read-only file preview sheet.
  - **Right pane — Live Tabs (SSE):**
    - **`Tools`** — vertical dotted timeline (icon, summary, duration, ok/fail dot, click to expand details + empty state).
    - **`Active`** — in-flight tool calls / running `run_cmd` processes (elapsed timer + **Kill** button).
    - **`Outputs`** — captured `run_cmd` stdout/stderr (exit code, overflow/timeout badges, copy).
    - **`Diffs`** — colored unified diff viewer (`Bun.diff.createPatch`) with 1-click **Revert** button backed by pre-edit snapshot.
    - **`Goals`** — clean placeholder tab for v1.1.
  - Header also includes live **Pause Writes** toggle + **Test** + **Connect Client** + **Edit**.

#### Phase 11 — Activity, Tunnel, Clients & Auth, Settings Pages + Embed in `gmcp.exe`
- Build `ActivityPage.tsx` (global KPIs, repo/tool/status/search filters, live auto-refresh toggle, row detail drawer, Raw log tab, Download, Clear/Rotate).
- Build `TunnelPage.tsx` (Tailscale Funnel status/Start/Stop + Manual custom URL + live `GET ${publicBaseUrl}/health` check + clear Windows permission guidance).
- Build `ClientsAuthPage.tsx` (Mint API token, OAuth clients table + Remove, Active tokens revoke, PIN reveal/copy/rotate, **2m pairing code** generator, Admin token rotate).
- Build `SettingsPage.tsx` (Config form, `allowedRedirectHosts`, `allowedCorsOrigins`, `limits`, **Doctor diagnostics** panel, Export config backup, Restart GMcp).
- Add static asset serving in `src/index.ts` for `web/dist/` (SPA fallback on `/admin/*`, embedded into `gmcp.exe` via build step) and update `package.json` (`build:ui`, `build:exe`).
- Full verification: `bun run check`, `bun lint src`, `bun test`, `bun run build:ui`, `bun run build:exe`, live browser visual check across dark & light modes, and E2E test of every tab and per-repo workspace SSE stream.

#### Phase 12 — Daily-Use Tool Completeness (Parked for Last)
- Add `mkdir`, `rename`, `delete` actions to `fs_manage` (jailed, hard-gated behind `!readOnly && allowWrite`).
- Add `replaceAll` + multi-match count reporting + optional `expectedSha256` concurrency check to `fs_edit_file`.
- Add read-only Git tools (`git_status`, `git_diff`, `git_log` — no commit/push/reset).
- Add default ignore patterns (`node_modules/`, `.git/`, `dist/`) to `search_files` / `fs_manage` list (configurable in Settings / per repo).
- Optional: store SHA-256 hashes of MCP access tokens in `data/tokens.json` instead of raw strings.

### v2 Acceptance Criteria
- Opening `http://127.0.0.1:8788/admin` lands on **Overview** (dark theme default, zero token paste, light toggle works).
- Adding a repo takes 2 clicks via the Folder Browser with auto-filled `name`/`id` and 3-option preset.
- Clicking any repo opens its **split-pane workspace** (`Files` explorer on left; live SSE `Tools` timeline, `Active`, `Outputs`, `Diffs` on right).
- **Tunnel** page shows live Tailscale Funnel status with Start/Stop + Manual custom URL fallback.
- **Activity** shows structured, filterable, searchable tool calls with summaries, timings, pass/fail badges, and detail drawer.
- All frontend assets are embedded cleanly inside the single **`gmcp.exe`** binary (`bun compile`) with zero external CDNs or extra runtime folders.

---

#### Phase 14 — Remaining V1 Media & OS Tools (4 Tools)
Status: **Planned** (23/26 baseline V1 tools + `list_repos` + `delete_goal` are already live).
Runtime check confirmed: **`Bun.Image` is available natively in Bun `1.5.0`** (`typeof Bun.Image === "function"`), so image decoding/resizing needs zero native C++ addons (`sharp`/`libvips` avoided for clean `bun compile` single-exe packaging).

##### Batch 4A — Zero-Dep Windows OS Tools (`0` new npm packages)
- Shared helper `src/mcp/tools/win-os.ts`:
  - Uses Windows **PowerShell 5.1 (`powershell.exe -NoProfile -NonInteractive -STA`)** with `windowsHide: true` (required for `System.Runtime.WindowsRuntime` / `Windows.Media.Ocr` WinRT projection — do **not** use `pwsh.exe` 7 for WinRT OCR).
  - Bounded timeout, capped stdout/stderr via `runOneShotCommand`, env-var path passing (no quoting/injection bugs).
- `harvest_clipboard_image` (`X`, `readOnlyHint: false, destructiveHint: false, openWorldHint: false`):
  - Reads clipboard image via `System.Windows.Forms.Clipboard` (handles `Win+Shift+S` screenshots & copied images).
  - Optional fallback scan of `%USERPROFILE%\Downloads` for recent `.png`/`.jpg`/`.webp` within a bounded time window.
  - Optionally saves to a jailed repo-relative path or returns metadata + base64 preview.
- `capture_screenshot` (`X`, `readOnlyHint: false, destructiveHint: false, openWorldHint: true`):
  - Captures monitor / primary screen / foreground window via `System.Drawing.Graphics.CopyFromScreen` (zero external binaries; note GDI limitation on DRM/protected windows).
  - Optional `ocr: true` runs built-in `Windows.Media.Ocr` WinRT engine in memory.
  - Saves to a jailed repo path or returns bounded PNG + extracted OCR text.

##### Batch 4B — `read_media_file` (pure-JS, `bun compile` safe)
- Add minimal pure-JS dependencies: **`unpdf`** (PDF text extraction, zero DOM/worker globals), **`mammoth`** (`.docx` raw text), and **`jszip`** (`.pptx` `<a:t>` slides + `.xlsx` worksheet/sharedStrings XML).
- Built-in ~30-line CSV parser (zero deps).
- Image metadata/content + optional Windows OCR via `win-os.ts` (`ocr: true`).
- Read-only (`R`), path-jailed, capped output bytes + page/sheet/row pagination.

##### Batch 4C — `preview_grid` (`0` new deps if `Bun.Image` covers compositing, else `jimp`)
- Renders bounded images (and optional PDF pages) into numbered 2400px PNG contact sheets.
- Verify `Bun.Image` compositing/canvas API in Bun `1.5.0`; fall back to pure-JS `jimp` only if compositing isn't built in (never `sharp`).
- Read-only (`R`), path-jailed, hard cap on input count and output bytes.

##### Phase 14 Verification Criteria
- All 4 tools declare accurate MCP `annotations` and appear in Admin **Tools** catalog.
- Zero regressions on `bun run check`, `bun lint src`, `bun test`, and `bun compile` single-exe (`gmcp.exe`).
- Live smoke tests on Windows for clipboard read, screenshot + OCR (graceful error if OCR language pack missing), `.docx`/`.pptx`/`.xlsx`/`.csv`/PDF extraction, and contact sheet generation.
