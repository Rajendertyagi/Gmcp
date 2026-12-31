import path from "node:path";
import { z } from "zod";
import { checkOAuthDiscovery, checkPublicHealth } from "../tunnel/health-check.ts";
import { checkTailscaleBackend } from "../tunnel/tailscale.ts";
import { getAutostartStatus, setAutostartEnabled, scheduleSelfRestart } from "../ops/autostart.ts";
import { RESTART_EXIT_CODE } from "../ops/supervisor.ts";
import { resolveGitBin, resolveRgBin, resolveShell } from "../ops/binaries.ts";
import { json, type AdminV2Context, type RouteMap } from "./admin-v2-shared.ts";

export function createAdminSystemRoutes(ctx: AdminV2Context): RouteMap {
  const doctor = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const checks: Array<{ name: string; status: "ok" | "warn" | "error"; detail: string }> = [];

    checks.push({
      name: "Server listener",
      status: "ok",
      detail: `Listening on ${ctx.deps.config.bindHost}:${ctx.deps.config.port} (${ctx.deps.config.mcpTransportMode})`,
    });

    if (process.platform === "win32") {
      checks.push({
        name: "Process tree isolation",
        status: ctx.deps.jobObjectAttached === true ? "ok" : "warn",
        detail:
          ctx.deps.jobObjectAttached === true
            ? "Windows Job Object attached (KILL_ON_JOB_CLOSE active)"
            : ctx.deps.jobObjectAttached === false
              ? "Supervised without Windows Job Object (degraded fallback mode)"
              : "Running unsupervised (no Windows Job Object attached)",
      });
    }

    try {
      const probe = path.join(ctx.deps.dataDir, `.doctor-${Bun.randomUUIDv7()}.tmp`);
      await Bun.write(probe, "ok");
      await Bun.file(probe).delete();
      checks.push({ name: "Data directory", status: "ok", detail: `Writable: ${ctx.deps.dataDir}` });
    } catch (err) {
      checks.push({ name: "Data directory", status: "error", detail: err instanceof Error ? err.message : String(err) });
    }

    const repos = await ctx.deps.repos.listRuntime();
    const enabled = repos.filter((r) => r.enabled);
    const degraded = enabled.filter((r) => !r.available);
    checks.push({
      name: "Repositories",
      status: degraded.length > 0 ? "warn" : enabled.length > 0 ? "ok" : "warn",
      detail: `${enabled.length} enabled, ${degraded.length} degraded (${repos.length} total)`,
    });

    const ts = ctx.deps.tailscale ? await ctx.deps.tailscale.getStatus() : await checkTailscaleBackend();
    const tsRunning = "running" in ts ? ts.running : false;
    checks.push({
      name: "Tailscale CLI",
      status: !ts.installed ? "warn" : tsRunning ? "ok" : ts.ready ? "ok" : "warn",
      detail: ts.installed ? `${ts.backendState}${tsRunning ? " (Funnel running)" : ""} — ${ts.detail}` : "Not installed",
    });

    const gitBin = resolveGitBin();
    const rgBin = resolveRgBin();
    const shell = resolveShell();
    const binParts = [
      `git=${gitBin ? "ok" : "missing"}`,
      `rg=${rgBin ? "ok" : "missing (search_files falls back to built-in scanner)"}`,
      `shell=${shell ? shell.kind : "missing"}`,
    ];
    checks.push({
      name: "Tool binaries",
      status: !shell || !gitBin || !rgBin ? "warn" : "ok",
      detail: binParts.join(", "),
    });

    const pubUrl = ctx.deps.getPublicBaseUrl().trim().replace(/\/+$/, "");
    const pub = await checkPublicHealth(pubUrl, ctx.deps.instanceId, 4000);
    checks.push({
      name: "Public HTTPS tunnel",
      status: !pub.configured ? "warn" : pub.ok ? "ok" : "error",
      detail: pub.configured ? (pub.ok ? `Reachable (${pub.latencyMs}ms)` : pub.reason ?? "Unreachable") : "publicBaseUrl not set",
    });

    if (ctx.deps.watchdog) {
      const wd = ctx.deps.watchdog.getStatus();
      const wdDetail = wd.zombieFunnelSuspected
        ? `state=${wd.state}, zombie funnel suspected (failures=${wd.consecutiveFailures}, heals=${wd.healAttempts}/${wd.maxHealAttempts})`
        : `state=${wd.state}, failures=${wd.consecutiveFailures}, heals=${wd.healAttempts}/${wd.maxHealAttempts}${wd.lastError ? ` (${wd.lastError})` : ""}`;
      checks.push({
        name: "Tunnel watchdog",
        status:
          wd.state === "offline"
            ? "error"
            : wd.state === "degraded" || wd.zombieFunnelSuspected
              ? "warn"
              : "ok",
        detail: wdDetail,
      });
    }

    if (pub.configured && pub.ok && pubUrl) {
      const oauthMeta = await checkOAuthDiscovery(pubUrl, 4_000);
      checks.push({
        name: "OAuth discovery",
        status: oauthMeta.ok ? "ok" : "error",
        detail: oauthMeta.ok ? `Valid metadata at ${oauthMeta.url}` : oauthMeta.detail,
      });
    }

    const tokenCount = (await ctx.deps.tokens.listSummaries()).length;
    checks.push({
      name: "Active MCP tokens",
      status: "ok",
      detail: `${tokenCount} active token entries`,
    });

    return json({ ok: true, checks, checkedAt: new Date().toISOString() });
  };

  const autostartGet = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const status = await getAutostartStatus();
    return json({ ok: true, autostart: status });
  };

  const autostartPost = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const parsed = z.object({ enabled: z.boolean() }).safeParse(body);
    if (!parsed.success) return json({ ok: false, error: "Invalid enabled flag" }, 400);
    const res = await setAutostartEnabled(parsed.data.enabled);
    return json({ ok: res.ok, autostart: res.status, ...(res.error ? { error: res.error } : {}) }, res.ok ? 200 : 500);
  };

  let lifecycleActionInProgress: "restart" | "stop" | null = null;

  const restartServer = async (req: Request): Promise<Response> => {
    const denied = await ctx.guardWithRecoveryFallback(req);
    if (denied) return denied;
    const supervised = process.env.GMCP_SUPERVISED === "1";
    if (lifecycleActionInProgress !== null) {
      return json({
        ok: true,
        alreadyInProgress: true,
        scheduled: lifecycleActionInProgress === "restart",
        mode: supervised ? "supervisor" : "detached",
        message:
          lifecycleActionInProgress === "restart"
            ? "Restart already in progress..."
            : "Shutdown already in progress...",
      });
    }
    lifecycleActionInProgress = "restart";
    const scheduled = supervised ? true : scheduleSelfRestart();
    const exitCode = supervised ? RESTART_EXIT_CODE : 0;
    setTimeout(() => {
      if (ctx.deps.requestShutdown) ctx.deps.requestShutdown("restart", exitCode);
      else if (supervised) process.exit(RESTART_EXIT_CODE);
      else process.emit("SIGTERM", "SIGTERM");
    }, 250).unref();
    return json({
      ok: true,
      scheduled,
      mode: supervised ? "supervisor" : "detached",
      message: scheduled ? "Restarting GMcp..." : "Stopping GMcp (manual restart needed)",
    });
  };

  const stopServer = async (req: Request): Promise<Response> => {
    const denied = await ctx.guardWithRecoveryFallback(req);
    if (denied) return denied;
    if (lifecycleActionInProgress !== null) {
      return json({
        ok: true,
        alreadyInProgress: true,
        scheduled: lifecycleActionInProgress === "restart",
        mode: process.env.GMCP_SUPERVISED === "1" ? "supervisor" : "detached",
        message:
          lifecycleActionInProgress === "stop"
            ? "Shutdown already in progress..."
            : "Restart already in progress...",
      });
    }
    lifecycleActionInProgress = "stop";
    setTimeout(() => {
      if (ctx.deps.requestShutdown) ctx.deps.requestShutdown("stop", 0);
      else process.emit("SIGTERM", "SIGTERM");
    }, 250).unref();
    return json({ ok: true, message: "Stopping GMcp..." });
  };

  return {
    "/api/admin/doctor": { GET: doctor },
    "/api/admin/autostart": { GET: autostartGet, POST: autostartPost },
    "/api/admin/server/restart": { POST: restartServer },
    "/api/admin/server/stop": { POST: stopServer },
  };
}
