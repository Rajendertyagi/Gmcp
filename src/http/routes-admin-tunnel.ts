import type { AppConfig, TailscaleHttpsPort } from "../types.ts";
import { BackupRestoreError } from "../store/backup.ts";
import { TailscaleFunnelController } from "../tunnel/tailscale.ts";
import { json, type AdminV2Context, type RouteMap } from "./admin-v2-shared.ts";

export function createAdminTunnelRoutes(ctx: AdminV2Context): RouteMap {
  const tsController =
    ctx.deps.tailscale ??
    new TailscaleFunnelController({ defaultHttpsPort: ctx.deps.config.tailscaleHttpsPort });

  const tsStatus = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const status = await tsController.getStatus();
    return json({ ok: true, tailscale: status });
  };

  const tsStart = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    let body: { httpsPort?: unknown } = {};
    try {
      body = (await req.json()) as { httpsPort?: unknown };
    } catch {
      // empty body is valid
    }
    const rawPort = body.httpsPort ?? ctx.deps.config.tailscaleHttpsPort;
    if (rawPort !== 443 && rawPort !== 8443 && rawPort !== 10000) {
      return json({ ok: false, error: "httpsPort must be 443, 8443, or 10000" }, 400);
    }
    const httpsPort = rawPort as TailscaleHttpsPort;
    ctx.deps.watchdog?.cancelRecovery();
    const op = ctx.deps.tunnelCoordinator?.begin("manual_start");
    try {
      const result = await tsController.start(ctx.deps.getListeningPort?.() ?? ctx.deps.config.port, httpsPort, {
        ...(op ? { signal: op.signal, operationId: op.id } : {}),
      });
      if (op && !op.isCurrent()) {
        if (result.ok) {
          await tsController.stop({ skipStatus: true, onlyIfOperationId: op.id, preserveManagedIntent: true });
        }
        return json(
          {
            ok: false,
            code: "cancelled",
            error: "Tailscale Funnel start superseded by a newer tunnel operation.",
            tailscale: tsController.getCachedStatus(),
            publicBaseUrl: ctx.deps.config.publicBaseUrl,
          },
          409,
        );
      }
      if (result.ok && result.publicUrl && ctx.deps.configStore) {
        let applied = false;
        let saved: AppConfig;
        try {
          saved = await ctx.deps.configStore.update((c) => {
            if (op && !op.isCurrent()) return c;
            if (ctx.deps.maintenance && ctx.deps.maintenance.getState() !== "idle") return c;
            applied = true;
            return {
              ...c,
              tailscaleHttpsPort: httpsPort,
              publicBaseUrl: result.publicUrl!,
              autoStartTailscaleFunnel: true,
            };
          });
        } catch (err) {
          const isMaintenance = err instanceof BackupRestoreError && err.code === "MAINTENANCE_ACTIVE";
          tsController.setPendingUrlPersist(true);
          return json(
            {
              ok: false,
              code: isMaintenance ? "MAINTENANCE_ACTIVE" : "CONFIG_PERSIST_FAILED",
              pendingPersist: true,
              error: isMaintenance
                ? "Tailscale Funnel started, but settings could not be saved during maintenance. The URL will be published automatically once maintenance finishes."
                : `Tailscale Funnel started, but settings could not be saved (${err instanceof Error ? err.message : String(err)}). The watchdog will retry publishing.`,
              tailscale: result.status,
              publicBaseUrl: ctx.deps.config.publicBaseUrl,
            },
            isMaintenance ? 503 : 500,
          );
        }
        if (!applied) {
          if (
            op &&
            op.isCurrent() &&
            ctx.deps.maintenance &&
            ctx.deps.maintenance.getState() !== "idle" &&
            tsController.isManagedIntentActive()
          ) {
            tsController.setPendingUrlPersist(true);
            return json(
              {
                ok: false,
                code: "MAINTENANCE_ACTIVE",
                pendingPersist: true,
                error:
                  "Tailscale Funnel started, but settings could not be saved during maintenance. The URL will be published automatically once maintenance finishes.",
                tailscale: result.status,
                publicBaseUrl: ctx.deps.config.publicBaseUrl,
              },
              503,
            );
          }
          await tsController.stop({
            skipStatus: true,
            ...(op ? { onlyIfOperationId: op.id } : {}),
            preserveManagedIntent: true,
          });
          return json(
            {
              ok: false,
              code: "cancelled",
              error: "Tailscale Funnel start superseded before settings were saved.",
              tailscale: tsController.getCachedStatus(),
              publicBaseUrl: ctx.deps.config.publicBaseUrl,
            },
            409,
          );
        }
        tsController.setPendingUrlPersist(false);
        ctx.deps.config.tailscaleHttpsPort = saved.tailscaleHttpsPort;
        ctx.deps.config.publicBaseUrl = saved.publicBaseUrl;
        ctx.deps.config.autoStartTailscaleFunnel = saved.autoStartTailscaleFunnel;
        void ctx.deps.watchdog?.resetAndProbe();
      }
      return json(
        {
          ok: result.ok,
          ...(result.code ? { code: result.code } : {}),
          ...(result.approvalUrl ? { approvalUrl: result.approvalUrl } : {}),
          ...(result.operatorCommand ? { operatorCommand: result.operatorCommand } : {}),
          ...(result.dnsAdminUrl ? { dnsAdminUrl: result.dnsAdminUrl } : {}),
          ...(result.error ? { error: result.error } : {}),
          tailscale: result.status,
          publicBaseUrl: ctx.deps.config.publicBaseUrl,
        },
        result.ok
          ? 200
          : result.code === "approval_required" ||
              result.code === "operator_required" ||
              result.code === "https_certs_disabled" ||
              result.code === "port_in_use" ||
              result.code === "cancelled"
            ? 409
            : 500,
      );
    } finally {
      op?.finish();
    }
  };

  const tsStop = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const op = ctx.deps.tunnelCoordinator?.begin("manual_stop");
    try {
      const prevManagedUrl = tsController.getManagedUrl();
      ctx.deps.watchdog?.cancelRecovery();
      const res = await tsController.stop();
      const norm = (s: string) => {
        try {
          return new URL(s).origin.toLowerCase();
        } catch {
          return s.trim().replace(/\/+$/, "").toLowerCase();
        }
      };
      let clearedPublic = false;
      if (ctx.deps.configStore) {
        const saved = await ctx.deps.configStore.update((c) => {
          if (op && !op.isCurrent()) return c;
          const clearPublic = Boolean(prevManagedUrl && c.publicBaseUrl && norm(c.publicBaseUrl) === norm(prevManagedUrl));
          clearedPublic = clearPublic;
          return {
            ...c,
            autoStartTailscaleFunnel: false,
            ...(clearPublic ? { publicBaseUrl: "" } : {}),
          };
        });
        if (!op || op.isCurrent()) {
          ctx.deps.config.autoStartTailscaleFunnel = saved.autoStartTailscaleFunnel;
          if (clearedPublic) ctx.deps.config.publicBaseUrl = saved.publicBaseUrl;
        }
      } else if (!op || op.isCurrent()) {
        const clearPublic = Boolean(
          prevManagedUrl && ctx.deps.config.publicBaseUrl && norm(ctx.deps.config.publicBaseUrl) === norm(prevManagedUrl),
        );
        clearedPublic = clearPublic;
        ctx.deps.config.autoStartTailscaleFunnel = false;
        if (clearPublic) ctx.deps.config.publicBaseUrl = "";
      }
      if (clearedPublic && (!op || op.isCurrent())) ctx.deps.watchdog?.markIdle();
      return json({
        ok: res.ok,
        stopped: res.stopped,
        tailscale: res.status,
        publicBaseUrl: ctx.deps.config.publicBaseUrl,
      });
    } finally {
      op?.finish();
    }
  };

  return {
    "/api/admin/tunnel/tailscale/status": { GET: tsStatus },
    "/api/admin/tunnel/tailscale/start": { POST: tsStart },
    "/api/admin/tunnel/tailscale/stop": { POST: tsStop },
  };
}
