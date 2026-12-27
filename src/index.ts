import { loadConfig, resolveDataDir } from "./config.ts";
import { loadOrCreateAuthPin } from "./auth/oauth.ts";
import { OAuthStore } from "./auth/oauth.ts";
import { TokenStore } from "./auth/tokens.ts";
import { handleHealth } from "./http/routes-health.ts";
import { createAdminRoutes, guardAdminPageRequest } from "./http/routes-admin.ts";
import { createAdminV2Routes } from "./http/routes-admin-v2.ts";
import { createMcpRoutes } from "./http/routes-mcp.ts";
import { createOAuthRoutes } from "./http/routes-oauth.ts";
import { RepoEventBus } from "./mcp/events.ts";
import { closeAllSessions } from "./mcp/transport.ts";
import { killActiveCommands } from "./mcp/tools/cmd.ts";
import { closeWebDebugSession } from "./util/cdp-client.ts";
import { serveBrandIconPng, serveBrandIconSvg } from "./util/brand-icon.ts";
import { AuditLog } from "./security/audit.ts";
import { SnapshotStore } from "./store/snapshots.ts";
import { GoalsStore } from "./store/goals.ts";
import { SteerStore } from "./store/steer.ts";
import { RepoRegistryStore } from "./repos/registry.ts";
import { TailscaleFunnelController } from "./tunnel/tailscale.ts";
import { TunnelWatchdog } from "./tunnel/watchdog.ts";
import adminHtml from "../web/dist/index.html" with { type: "text" };

const VERSION = "0.1.0";
const SERVER_NAME = "gmcp";
export const HTTP_IDLE_TIMEOUT_SEC = 120;

async function checkAlreadyRunning(bindHost: string, port: number): Promise<boolean> {
  const probeHost = bindHost === "0.0.0.0" || bindHost === "::" ? "127.0.0.1" : bindHost;
  const host = probeHost.includes(":") && !probeHost.startsWith("[") ? `[${probeHost}]` : probeHost;
  try {
    const res = await fetch(`http://${host}:${port}/health`, {
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { ok?: boolean; name?: string };
    return data.ok === true && data.name === SERVER_NAME;
  } catch {
    return false;
  }
}

function openBrowser(url: string): void {
  if (process.platform !== "win32") return;
  try {
    Bun.spawn(["cmd", "/c", "start", "", url], {
      stdout: "ignore",
      stderr: "ignore",
      stdin: "ignore",
      windowsHide: true,
    });
  } catch {
    // ignore
  }
}

async function main(): Promise<void> {
  const dataDir = resolveDataDir(process.env);
  const { config, store: configStore } = await loadConfig(dataDir, process.env);

  // Single-instance check: if another GMcp is already healthy on this port, open /admin and exit cleanly.
  if (await checkAlreadyRunning(config.bindHost, config.port)) {
    const probeHost = config.bindHost === "0.0.0.0" || config.bindHost === "::" ? "127.0.0.1" : config.bindHost;
    const host = probeHost.includes(":") && !probeHost.startsWith("[") ? `[${probeHost}]` : probeHost;
    const adminUrl = `http://${host}:${config.port}/admin`;
    console.log(`[gmcp] already running at ${adminUrl} — opening admin UI`);
    openBrowser(adminUrl);
    return;
  }

  const tokenStore = new TokenStore(dataDir);
  await tokenStore.load();
  const oauthStore = new OAuthStore(dataDir);
  await oauthStore.load();
  await loadOrCreateAuthPin(dataDir);
  const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
  const events = new RepoEventBus();
  await events.enablePersistence(dataDir);
  events.hydrateFromAudit(await audit.query({ limit: 500 }));
  const snapshots = new SnapshotStore(dataDir);
  const goals = new GoalsStore(dataDir);
  await goals.load();
  const steer = new SteerStore(dataDir);
  await steer.load();

  const repos = new RepoRegistryStore(dataDir, tokenStore);
  await repos.load();
  const instanceId = Bun.randomUUIDv7();

  const getPublicBaseUrl = () => config.publicBaseUrl;

  const tailscale = new TailscaleFunnelController({
    defaultHttpsPort: config.tailscaleHttpsPort,
  });

  const watchdog = new TunnelWatchdog({
    port: config.port,
    instanceId,
    getPublicBaseUrl,
    intervalMs: 60_000,
    probeTimeoutMs: 4_000,
    initialDelayMs: 3_000,
    allowAutoHeal: true,
    isManagedTailscaleActive: () => tailscale.isManagedIntentActive(),
    getManagedTailscaleUrl: () => tailscale.getManagedUrl(),
    restartManagedTailscaleFn: async () => {
      const res = await tailscale.start(config.port, config.tailscaleHttpsPort);
      if (res.ok && res.publicUrl) {
        const saved = await configStore.update((c) => ({ ...c, publicBaseUrl: res.publicUrl! }));
        config.publicBaseUrl = saved.publicBaseUrl;
        return { ok: true };
      }
      return { ok: false, ...(res.error ? { error: res.error } : {}) };
    },
  });
  watchdog.start();

  const oauthRoutes = createOAuthRoutes({
    oauth: oauthStore,
    tokens: tokenStore,
    repos,
    dataDir,
    getPublicBaseUrl,
    getAllowedRedirectHosts: () => config.allowedRedirectHosts,
    maxBodyBytes: config.limits.maxJsonBodyBytes,
  });

  const mcpRoutes = createMcpRoutes({
    config,
    registry: repos,
    tokens: tokenStore,
    version: VERSION,
    serverName: SERVER_NAME,
    getPublicBaseUrl,
    audit,
    events,
    snapshots,
    goals,
  });

  const adminRoutes = createAdminRoutes({
    config,
    configStore,
    oauth: oauthStore,
    tokens: tokenStore,
    repos,
    audit,
    watchdog,
    tailscale,
    version: VERSION,
    instanceId,
    dataDir,
    getPublicBaseUrl,
  });

  const adminV2Routes = createAdminV2Routes({
    config,
    configStore,
    repos,
    tokens: tokenStore,
    oauth: oauthStore,
    audit,
    events,
    snapshots,
    goals,
    steer,
    watchdog,
    tailscale,
    version: VERSION,
    serverName: SERVER_NAME,
    instanceId,
    dataDir,
    getPublicBaseUrl,
  });

  const serveAdminPage = async (req: Request): Promise<Response> => {
    const denied = guardAdminPageRequest(req);
    if (denied) return denied;
    const adminToken = await tokenStore.getAdminToken();
    const safeToken = Bun.escapeHTML(adminToken);
    const page = adminHtml.replace(
      "<!--GMCP_ADMIN_BOOTSTRAP-->",
      `<meta name="gmcp-admin-token" content="${safeToken}">`,
    );
    return new Response(page, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
      },
    });
  };

  const server = Bun.serve({
    hostname: config.bindHost,
    port: config.port,
    idleTimeout: HTTP_IDLE_TIMEOUT_SEC,
    routes: {
      "/health": () => handleHealth({ version: VERSION, instanceId }),
      "/icon.svg": serveBrandIconSvg,
      "/icon.png": serveBrandIconPng,
      "/favicon.ico": serveBrandIconPng,
      "/admin": serveAdminPage,
      "/admin/*": serveAdminPage,
      ...oauthRoutes,
      ...mcpRoutes,
      ...adminRoutes,
      ...adminV2Routes,
    },
    fetch() {
      return Response.json({ ok: false, error: "Not found" }, { status: 404 });
    },
    error(error) {
      console.error("[gmcp] request error", error);
      return Response.json({ ok: false, error: "Internal server error" }, { status: 500 });
    },
  });

  console.log(
    `[gmcp] listening on ${server.url} (instanceId=${instanceId}, dataDir=${dataDir})`,
  );

  if (config.autoStartTailscaleFunnel) {
    void (async () => {
      try {
        console.log(`[gmcp] auto-starting Tailscale Funnel on HTTPS port ${config.tailscaleHttpsPort}...`);
        const res = await tailscale.start(config.port, config.tailscaleHttpsPort);
        if (res.ok && res.publicUrl) {
          const saved = await configStore.update((c) => ({ ...c, publicBaseUrl: res.publicUrl! }));
          config.publicBaseUrl = saved.publicBaseUrl;
          console.log(`[gmcp] Tailscale Funnel active at ${res.publicUrl}`);
          void watchdog.resetAndProbe();
        } else {
          console.warn(`[gmcp] Tailscale Funnel auto-start failed: ${res.error ?? res.code ?? "unknown"}`);
        }
      } catch (err) {
        console.warn("[gmcp] Tailscale Funnel auto-start error", err);
      }
    })();
  }

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    watchdog.stop();
    console.log(`[gmcp] received ${signal}, shutting down`);
    void (async () => {
      await tailscale.stop();
      await killActiveCommands();
      await closeWebDebugSession();
      await closeAllSessions();
      await events.flushPersistence();
      await audit.flush();
      await server.stop();
      process.exit(0);
    })();
  };

  const fatalShutdown = (label: string, err: unknown) => {
    console.error(`[gmcp] ${label}`, err);
    if (stopping) return;
    stopping = true;
    watchdog.stop();
    void (async () => {
      await tailscale.stop();
      await killActiveCommands();
      await closeWebDebugSession();
      await closeAllSessions();
      await events.flushPersistence();
      await audit.flush();
      await server.stop(true);
      process.exit(1);
    })();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("uncaughtException", (err) => fatalShutdown("uncaughtException", err));
  process.on("unhandledRejection", (reason) => fatalShutdown("unhandledRejection", reason));
}

await main();
