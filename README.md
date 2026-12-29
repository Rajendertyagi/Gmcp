# GMcp

GMcp is a lean local MCP server for cloud and local AI clients (Gemini Web, Claude Web, ChatGPT, Cursor, VS Code, Claude Code, Antigravity). It runs as a single Bun/TypeScript process or standalone Windows executable (`gmcp.exe`), exposes multiple local repos over a single HTTPS tunnel, and includes a built-in React/shadcn Admin UI (`/admin`).

## What it provides (v1 — Complete)

- **Universal single-connector endpoints:** `/mcp` and `/mcp/ro` (register once, discover repositories via `list_repos`, and pass explicit `repo: "<id>"` on every repository-scoped tool call)
- **Per-repo pinned endpoints:** `/mcp/:repoId` and `/mcp/:repoId/ro`
- **OAuth 2.1 (RFC 8707 / RFC 9207):** discovery, DCR, public PKCE (`token_endpoint_auth_method: "none"`), non-rotating refresh tokens, SHA-256 hashed tokens at rest, 2-minute pairing codes, rate-limited approval form
- **Local client support:** `loopback_open` mode for Antigravity/local clients + static Bearer token minting for Cursor/VS Code/Claude Code
- **All 26 baseline V1 MCP tools** (27 repo tools + `list_repos` = 28 on `/mcp`), with official MCP `annotations`:
  - **Workspace:** `repo_info`, `repo_guide`, `list_repos`
  - **Files & search:** `fs_read_batch`, `fs_outline`, `search_files`, `fs_write_batch`, `fs_edit_file`, `fs_manage`, `checkpoint_undo`
  - **Git:** `git_status`, `git_diff`, `git_log`, `git_commit`
  - **Shell & OS:** `run_cmd` (auto-handoff + 48 KiB tail buffer), `proc_manage`, `open_file`
  - **Panel & Goals:** `show_in_panel`, `get_panel_state`, `add_goal`, `update_goal`, `complete_goal`, `delete_goal`, `list_goals`
  - **Media & Windows OCR:** `harvest_clipboard_image`, `capture_screenshot`, `preview_grid`, `read_media_file` (`.pdf`, `.docx`/`.xlsx`/`.pptx`/`.rtf`/`.odt`/etc., `.csv`/`.tsv`, images, optional Windows OCR)
- **Built-in Admin UI (`/admin`):** embedded single-file React/shadcn UI (dark default + light toggle) for Overview, Repos & Split-Pane Workspace, Tools catalog, Activity/Logs, Tunnel (managed foreground Tailscale Funnel + custom HTTPS URL + 60s watchdog), Clients & Auth, and Settings/Doctor
- **Durable storage:** atomic temp→fsync→rename JSON stores with `.bak` corruption recovery, Windows lock retries, and rotated redacted `audit.jsonl`

## Requirements

- [Bun](https://bun.com) 1.5+ (for dev/build)
- Windows 11 (optional: Tailscale CLI for managed Funnel; OCR language pack for Windows WinRT OCR)

## Development

```bash
bun install
bun run dev      # watch mode
bun run start    # run once
bun run check    # typecheck
bun run lint     # lint
bun run fmt      # format
bun test         # tests (96 passing)
bun run build:ui # build embedded web/dist/index.html
bun run build:exe
```

## Standalone build

```bash
bun run build:exe
```

Produces `gmcp.exe` (`~118.9 MB`, single self-contained executable with embedded Admin UI). Runtime data lives in `./data` next to the executable (or cwd in dev). Set `GMCP_DATA_DIR` to override.

## Configuration

Runtime config is stored in `data/config.json` (auto-created on first run; missing default OAuth redirect hosts are merged on load). Environment variables override selected fields in memory:

- `GMCP_DATA_DIR` — data directory (default: `./data` relative to exe/cwd)
- `GMCP_BIND_HOST` — bind host (default: `127.0.0.1`)
- `GMCP_PORT` — listen port (default: `8788`)
- `GMCP_PUBLIC_BASE_URL` — public HTTPS base URL used for OAuth metadata and connector URLs

## Admin / tunnel

- Admin UI: `http://127.0.0.1:<port>/admin` (local-only; proxied/forwarded requests return `404`; admin token auto-bootstrapped into the local page)
- Public tunnel: use **Tunnel → Start Funnel** (managed foreground Tailscale Funnel on ports `443`, `8443`, or `10000`) or set a custom `https://` URL (Cloudflare Tunnel, ngrok, Caddy, nginx, etc.).

See [`docs/PLAN.md`](docs/PLAN.md) for architecture and phase history.
