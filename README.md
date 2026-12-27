# GMcp

GMcp is a lean local MCP server for Gemini Web (official Gemini MCP connector). It runs as a single Bun/TypeScript process, exposes multiple local repos as separate MCP endpoints, and works behind a single generic HTTPS tunnel (no browser extension).

## What it provides (v1)

- Per-repo MCP endpoints: `/mcp/:repoId` and `/mcp/:repoId/ro`
- Gemini-compatible OAuth 2.1 (discovery, DCR, PKCE S256, path-aware protected resource metadata)
- Read tools (`fs_read_batch`, `fs_manage`, `search_files`) and gated mutating tools (`fs_write_batch`, `fs_edit_file`, `run_cmd`)
- Local-only admin API + minimal admin UI (`/admin`) for repo/tunnel/log visibility and repo management
- Durable JSON state (`data/*.json`) + redacted JSONL audit log with rotation
- Generic tunnel reachability check against your configured public base URL (Tailscale Funnel, Cloudflare Tunnel, ngrok, Caddy, nginx, etc.)

## Requirements

- [Bun](https://bun.com) 1.5+ (for dev/build)

## Development

```bash
bun install
bun run dev      # watch mode
bun run start    # run once
bun run check    # typecheck
bun run lint    # lint
bun run fmt      # format
bun test         # tests
bun run build:exe
```

## Standalone build

```bash
bun run build:exe
```

This produces `gmcp.exe`. By default GMcp stores runtime data in `./data` next to the executable (or next to the current working directory in dev). Set `GMCP_DATA_DIR` to override.

## Configuration

Runtime config is stored in `data/config.json` (created on first run). Environment variables override selected fields in memory:

- `GMCP_DATA_DIR` — data directory (default: `./data` relative to exe/cwd)
- `GMCP_BIND_HOST` — bind host (default: `127.0.0.1`)
- `GMCP_PORT` — listen port (default: `8788`)
- `GMCP_PUBLIC_BASE_URL` — public HTTPS base URL used for OAuth metadata and connector URLs

No machine-specific paths, ports, or repo IDs are hardcoded in source.

## Admin / tunnel

- Admin UI: `http://127.0.0.1:<port>/admin` (local-only; proxied/forwarded requests rejected)
- Admin token: generated in `data/tokens.json` (`adminToken`); paste into the UI (stored in sessionStorage only)
- Public tunnel: point any HTTPS tunnel at the local GMcp port, set `GMCP_PUBLIC_BASE_URL` (or `publicBaseUrl` in config), then use `/api/admin/tunnel/status` / admin UI to verify reachability.

See [`docs/PLAN.md`](docs/PLAN.md) for architecture and phases.
