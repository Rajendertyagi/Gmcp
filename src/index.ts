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
import { AuditLog } from "./security/audit.ts";
import { SnapshotStore } from "./store/snapshots.ts";
import { RepoRegistryStore } from "./repos/registry.ts";
import adminHtml from "../web/dist/index.html" with { type: "text" };

const VERSION = "0.1.0";
const SERVER_NAME = "gmcp";

async function main(): Promise<void> {
  const dataDir = resolveDataDir(process.env);
  const { config, store: configStore } = await loadConfig(dataDir, process.env);
  const tokenStore = new TokenStore(dataDir);
  await tokenStore.load();
  const oauthStore = new OAuthStore(dataDir);
  await oauthStore.load();
  await loadOrCreateAuthPin(dataDir);
  const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
  const events = new RepoEventBus();
  const snapshots = new SnapshotStore(dataDir);

  const repos = new RepoRegistryStore(dataDir, tokenStore);
  await repos.load();
  const instanceId = Bun.randomUUIDv7();

  const getPublicBaseUrl = () => config.publicBaseUrl;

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
  });

  const adminRoutes = createAdminRoutes({
    config,
    configStore,
    oauth: oauthStore,
    tokens: tokenStore,
    repos,
    audit,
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
    routes: {
      "/health": () => handleHealth({ version: VERSION, instanceId }),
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

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[gmcp] received ${signal}, shutting down`);
    void (async () => {
      await killActiveCommands();
      await closeAllSessions();
      await server.stop();
      process.exit(0);
    })();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

await main();
