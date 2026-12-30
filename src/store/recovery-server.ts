import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { RESTART_EXIT_CODE } from "../ops/supervisor.ts";
import {
  BackupRestoreError,
  inspectStartupJournals,
  listVerifiedBackups,
  lstatOrNull,
  type MaintenanceController,
} from "./backup.ts";
import { bootstrapConfigSchema, DEFAULT_BOOTSTRAP_CONFIG } from "./bootstrap-config.ts";
import { inspectDataDirArtifacts } from "./database.ts";

const FORBIDDEN_PROXY_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "forwarded",
  "tailscale-user-login",
  "tailscale-user-name",
] as const;

const restorePayloadSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("backup"),
      generationId: z.string().min(1),
      revokeTokens: z.boolean(),
      confirm: z.literal("RESTORE"),
    })
    .strict(),
  z
    .object({
      kind: z.literal("config_backup"),
      confirm: z.literal("RESTORE_CONFIG"),
    })
    .strict(),
]);

const resetPayloadSchema = z
  .object({
    confirm: z.literal("FACTORY_RESET"),
  })
  .strict();

const restartPayloadSchema = z
  .object({
    confirm: z.literal("RESTART"),
  })
  .strict();

export interface RecoveryServerOptions {
  dataDir: string;
  controller: MaintenanceController;
  reason: string;
  failureCode: string;
  port?: number;
  env?: Record<string, string | undefined>;
  logger?: (message: string) => void;
  onExit?: (exitCode: number) => void;
  /** Test hook to override server.requestIP(req) for socket loopback verification tests. */
  getRequestIp?: (req: Request, server: Bun.Server<undefined>) => { address: string } | null;
}

export interface RecoveryServerHandle {
  server: Bun.Server<undefined>;
  port: number;
  url: string;
  recoveryToken: string;
  stop: (closeActiveConnections?: boolean) => Promise<void>;
}

function isLoopbackAddress(address: string): boolean {
  const normalized = address.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "::ffff:127.0.0.1";
}

function isAllowedLoopbackHost(hostHeader: string | null, boundPort: number): boolean {
  if (!hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  if (
    normalized === `127.0.0.1:${boundPort}` ||
    normalized === `localhost:${boundPort}` ||
    normalized === `[::1]:${boundPort}`
  ) {
    return true;
  }
  return boundPort === 80 && (normalized === "127.0.0.1" || normalized === "localhost" || normalized === "[::1]");
}

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

function extractRecoveryToken(req: Request): string | null {
  const headerToken = req.headers.get("x-gmcp-recovery-token");
  if (headerToken && headerToken.length > 0) {
    return headerToken;
  }
  const auth = req.headers.get("authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    const bearer = auth.slice(7).trim();
    if (bearer.length > 0) return bearer;
  }
  return null;
}

function validateBootstrapFile(filePath: string): { valid: boolean; port?: number } {
  const st = lstatOrNull(filePath);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    return { valid: false };
  }
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = bootstrapConfigSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return { valid: false };
    return { valid: true, port: parsed.data.port };
  } catch {
    return { valid: false };
  }
}

export function resolveRecoveryPort(
  dataDir: string,
  env: Record<string, string | undefined> = process.env,
): number {
  const envPortRaw = env.GMCP_PORT?.trim();
  if (envPortRaw && /^\d+$/.test(envPortRaw)) {
    const parsed = Number.parseInt(envPortRaw, 10);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
      return parsed;
    }
  }
  const primary = validateBootstrapFile(path.join(dataDir, "config.json"));
  if (primary.valid && primary.port !== undefined) {
    return primary.port;
  }
  const backup = validateBootstrapFile(path.join(dataDir, "config.json.bak"));
  if (backup.valid && backup.port !== undefined) {
    return backup.port;
  }
  return DEFAULT_BOOTSTRAP_CONFIG.port;
}

function jsonResponse(body: unknown, status: number, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function mapErrorStatus(err: unknown): { status: number; code: string; message: string } {
  if (err instanceof BackupRestoreError) {
    switch (err.code) {
      case "CONFLICT_JOURNAL":
      case "JOURNAL_INVALID":
      case "MAINTENANCE_ACTIVE":
      case "LOCK_ERROR":
      case "DRAIN_TIMEOUT":
        return { status: 409, code: err.code, message: err.message };
      case "INVALID_BACKUP":
      case "INTEGRITY_FAILED":
      case "UNSAFE_ARTIFACT":
      case "CONFIG_INVALID":
        return { status: 422, code: err.code, message: err.message };
      default:
        return { status: 500, code: err.code, message: err.message };
    }
  }
  return {
    status: 500,
    code: "INTERNAL_ERROR",
    message: err instanceof Error ? err.message : String(err),
  };
}

function buildRecoveryAdminHtml(): string {
  // Intentionally minimal static HTML — NEVER embeds or references the recovery token.
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>GMcp Safe Recovery Mode</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 720px; margin: 2rem auto; padding: 0 1rem; color: #111; background: #fafafa; }
    h1 { font-size: 1.4rem; margin-bottom: 0.5rem; }
    .card { background: #fff; border: 1px solid #ddd; border-radius: 8px; padding: 1rem; margin: 1rem 0; }
    label { display: block; font-weight: 600; margin-bottom: 0.35rem; }
    input[type="password"], input[type="text"] { width: 100%; box-sizing: border-box; padding: 0.5rem; font-family: monospace; }
    button { margin-top: 0.5rem; padding: 0.5rem 0.9rem; cursor: pointer; }
    pre { background: #f3f3f3; padding: 0.75rem; border-radius: 6px; overflow: auto; font-size: 0.85rem; }
  </style>
</head>
<body>
  <h1>GMcp Safe Recovery Mode</h1>
  <p>Enter the local recovery token printed in your GMcp console to inspect storage status or run recovery actions.</p>
  <div class="card">
    <label for="token">Recovery Token</label>
    <input id="token" type="password" autocomplete="off" placeholder="Paste recovery token from console" />
    <button id="btn-status" type="button">Load Status</button>
  </div>
  <div class="card">
    <pre id="output">Waiting for recovery token...</pre>
  </div>
  <script>
    const out = document.getElementById("output");
    const tokenEl = document.getElementById("token");
    document.getElementById("btn-status").addEventListener("click", async () => {
      const token = tokenEl.value.trim();
      if (!token) { out.textContent = "Enter the recovery token from the local console first."; return; }
      try {
        const res = await fetch("/api/recovery/status", { headers: { "X-GMCP-Recovery-Token": token } });
        out.textContent = JSON.stringify(await res.json(), null, 2);
      } catch (err) {
        out.textContent = String(err);
      }
    });
  </script>
</body>
</html>`;
}

export function startRecoveryServer(options: RecoveryServerOptions): RecoveryServerHandle {
  const env = options.env ?? process.env;
  const logger = options.logger ?? ((msg: string) => console.log(msg));
  const onExit = options.onExit ?? ((code: number) => process.exit(code));
  const envOverrideToken = env.GMCP_RECOVERY_TOKEN?.trim();
  const recoveryToken =
    envOverrideToken && envOverrideToken.length > 0 ? envOverrideToken : randomBytes(32).toString("hex");
  const requestedPort = options.port ?? resolveRecoveryPort(options.dataDir, env);

  options.controller.setRecoveryMode();

  let boundPort = requestedPort;
  let restartScheduled = false;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: requestedPort,
    async fetch(req, srv): Promise<Response> {
      // 1. Fail-closed socket loopback verification via server.requestIP(req)
      const ip = options.getRequestIp ? options.getRequestIp(req, srv) : srv.requestIP(req);
      if (!ip || !isLoopbackAddress(ip.address)) {
        return new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });
      }

      // 2. Reject any proxy, forwarded, or Tailscale identity headers
      for (const headerName of FORBIDDEN_PROXY_HEADERS) {
        if (req.headers.has(headerName)) {
          return new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });
        }
      }

      // 3. Strict loopback Host header allowlist (blocks browser DNS rebinding)
      if (!isAllowedLoopbackHost(req.headers.get("host"), boundPort)) {
        return new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });
      }

      const url = new URL(req.url);
      const pathname = url.pathname;

      // 4. Loopback-only unauthenticated routes: GET /health and GET /admin
      if (req.method === "GET" && pathname === "/health") {
        let journalState: string;
        try {
          const journals = await inspectStartupJournals(options.dataDir);
          journalState = journals.resetJournalPresent
            ? `reset:${journals.resetJournalState ?? "corrupt"}`
            : journals.restoreJournalPresent
              ? `restore:${journals.restoreJournalState ?? "corrupt"}`
              : journals.migrationJournalPresent
                ? "migration"
                : "none";
        } catch {
          journalState = "error";
        }
        return jsonResponse(
          {
            ok: false,
            mode: "recovery",
            reason: options.reason,
            failureCode: options.failureCode,
            journalState,
          },
          503,
        );
      }

      if (req.method === "GET" && pathname === "/admin") {
        return new Response(buildRecoveryAdminHtml(), {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }

      // 5. All /api/recovery/* routes require constant-time recovery token auth
      if (pathname.startsWith("/api/recovery/")) {
        const providedToken = extractRecoveryToken(req);
        if (!providedToken || !constantTimeTokenMatch(providedToken, recoveryToken)) {
          return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
        }

        if (req.method === "GET" && pathname === "/api/recovery/status") {
          try {
            const journals = await inspectStartupJournals(options.dataDir);
            let backups: Awaited<ReturnType<typeof listVerifiedBackups>> = [];
            let backupsError: string | null = null;
            try {
              backups = await listVerifiedBackups(options.dataDir, options.controller.getLock());
            } catch (err) {
              backupsError = err instanceof Error ? err.message : String(err);
            }
            const artifacts = inspectDataDirArtifacts(options.dataDir);
            const primaryCfg = validateBootstrapFile(path.join(options.dataDir, "config.json"));
            const backupCfg = validateBootstrapFile(path.join(options.dataDir, "config.json.bak"));

            return jsonResponse(
              {
                ok: true,
                mode: "recovery",
                reason: options.reason,
                failureCode: options.failureCode,
                artifacts,
                journals: {
                  migrationJournalPresent: journals.migrationJournalPresent,
                  restoreJournalPresent: journals.restoreJournalPresent,
                  restoreJournalState: journals.restoreJournalState,
                  resetJournalPresent: journals.resetJournalPresent,
                  resetJournalState: journals.resetJournalState,
                },
                bootstrapConfig: {
                  primaryValid: primaryCfg.valid,
                  backupValid: backupCfg.valid,
                },
                backups: backups.map((b) => ({
                  generationId: b.generationId,
                  createdAtIso: b.createdAtIso,
                  reason: b.reason,
                  dbBytes: b.dbBytes,
                  schemaVersion: b.schemaVersion,
                  verified: b.verified,
                })),
                ...(backupsError ? { backupsError } : {}),
              },
              200,
            );
          } catch (err) {
            const mapped = mapErrorStatus(err);
            return jsonResponse({ ok: false, code: mapped.code, error: mapped.message }, mapped.status);
          }
        }

        if (req.method === "POST" && pathname === "/api/recovery/restore") {
          if (restartScheduled) {
            return jsonResponse(
              { ok: false, code: "MAINTENANCE_ACTIVE", error: "Recovery server is restarting." },
              409,
            );
          }
          let rawBody: unknown;
          try {
            rawBody = await req.json();
          } catch {
            return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body." }, 400);
          }
          const parsed = restorePayloadSchema.safeParse(rawBody);
          if (!parsed.success) {
            return jsonResponse(
              { ok: false, code: "INVALID_PAYLOAD", error: "Invalid restore request payload." },
              400,
            );
          }

          try {
            if (parsed.data.kind === "backup") {
              const result = await options.controller.restoreFromBackup({
                generationId: parsed.data.generationId,
                revokeTokens: parsed.data.revokeTokens,
                reopenAfterCommit: false,
              });
              return jsonResponse({ ok: true, kind: "backup", result }, 200);
            }
            const result = await options.controller.recoverConfigFromBackup();
            return jsonResponse({ ok: true, kind: "config_backup", result }, 200);
          } catch (err) {
            const mapped = mapErrorStatus(err);
            return jsonResponse({ ok: false, code: mapped.code, error: mapped.message }, mapped.status);
          }
        }

        if (req.method === "POST" && pathname === "/api/recovery/reset") {
          if (restartScheduled) {
            return jsonResponse(
              { ok: false, code: "MAINTENANCE_ACTIVE", error: "Recovery server is restarting." },
              409,
            );
          }
          let rawBody: unknown;
          try {
            rawBody = await req.json();
          } catch {
            return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body." }, 400);
          }
          const parsed = resetPayloadSchema.safeParse(rawBody);
          if (!parsed.success) {
            return jsonResponse(
              { ok: false, code: "INVALID_PAYLOAD", error: "Invalid factory reset payload." },
              400,
            );
          }

          try {
            const result = await options.controller.factoryReset({
              reopenAfterCommit: false,
            });
            return jsonResponse({ ok: true, result }, 200);
          } catch (err) {
            const mapped = mapErrorStatus(err);
            return jsonResponse({ ok: false, code: mapped.code, error: mapped.message }, mapped.status);
          }
        }

        if (req.method === "POST" && pathname === "/api/recovery/restart") {
          let rawBody: unknown;
          try {
            rawBody = await req.json();
          } catch {
            return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body." }, 400);
          }
          const parsed = restartPayloadSchema.safeParse(rawBody);
          if (!parsed.success) {
            return jsonResponse(
              { ok: false, code: "INVALID_PAYLOAD", error: "Invalid restart payload." },
              400,
            );
          }

          const supervised = env.GMCP_SUPERVISED === "1";
          const exitCode = supervised ? RESTART_EXIT_CODE : 0;

          if (!restartScheduled) {
            restartScheduled = true;
            // Return HTTP 200 immediately; drain response cleanly after handler returns
            setTimeout(() => {
              void (async () => {
                try {
                  await srv.stop(false);
                } finally {
                  options.controller.close();
                  onExit(exitCode);
                }
              })();
            }, 0);
          }

          return jsonResponse({ ok: true, supervised, exitCode }, 200);
        }

        return jsonResponse({ ok: false, error: "Not Found" }, 404);
      }

      // 6. All public MCP, OAuth, tunnel, and regular admin routes remain completely unmounted
      return new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });
    },
  });

  boundPort = server.port ?? requestedPort;
  const url = `http://127.0.0.1:${boundPort}`;
  logger(`[gmcp-recovery] Safe Recovery Mode listening on ${url}/admin`);
  logger(`[gmcp-recovery] Recovery token (local console only): ${recoveryToken}`);

  return {
    server,
    port: boundPort,
    url,
    recoveryToken,
    async stop(closeActiveConnections = true): Promise<void> {
      await server.stop(closeActiveConnections);
    },
  };
}
