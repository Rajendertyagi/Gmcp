import type { GitApprovalQueue } from "../git/approvals.ts";
import type { GitService } from "../git/service.ts";
import type { RepoEventBus } from "../mcp/events.ts";
import { MonitorTelemetryService } from "../monitor/telemetry.ts";
import type { RepoRegistryStore } from "../repos/registry.ts";
import type { AuditLog } from "../security/audit.ts";

export interface AdminMonitorRouteDeps {
  repos: RepoRegistryStore;
  events: RepoEventBus;
  audit: AuditLog;
  gitService?: GitService;
  gitApprovals?: GitApprovalQueue;
  monitorService?: MonitorTelemetryService;
  guard: (req: Request) => Promise<Response | null>;
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

export function createAdminMonitorRoutes(deps: AdminMonitorRouteDeps) {
  const monitor =
    deps.monitorService ??
    new MonitorTelemetryService({
      repos: deps.repos,
      events: deps.events,
      ...(deps.gitService ? { gitService: deps.gitService } : {}),
      ...(deps.gitApprovals ? { gitApprovals: deps.gitApprovals } : {}),
    });

  const telemetryGet = async (req: Request): Promise<Response> => {
    const denied = await deps.guard(req);
    if (denied) return denied;
    try {
      const telemetry = await monitor.getSystemTelemetry();
      return json({ ok: true, telemetry });
    } catch (err) {
      return json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  };

  const fleetGet = async (req: Request): Promise<Response> => {
    const denied = await deps.guard(req);
    if (denied) return denied;
    const url = new URL(req.url);
    const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
    try {
      const fleet = await monitor.getFleetSnapshot({ forceRefresh: refresh });
      return json({ ok: true, ...fleet });
    } catch (err) {
      return json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  };

  const fetchAllPost = async (req: Request): Promise<Response> => {
    const denied = await deps.guard(req);
    if (denied) return denied;
    const started = Date.now();
    try {
      const outcome = await monitor.fetchAllRepos();
      await deps.audit.append({
        ts: new Date().toISOString(),
        requestId: Bun.randomUUIDv7(),
        event: "admin_monitor_fetch_all",
        tool: "admin_monitor_fetch_all",
        readOnly: false,
        ok: outcome.failed === 0,
        durationMs: Date.now() - started,
        summary: `Fetch all: ${outcome.succeeded} succeeded, ${outcome.failed} failed`,
      });
      return json({ ok: true, ...outcome });
    } catch (err) {
      return json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  };

  return {
    "/api/admin/monitor/telemetry": { GET: telemetryGet },
    "/api/admin/monitor/fleet": { GET: fleetGet },
    "/api/admin/monitor/fetch-all": { POST: fetchAllPost },
  };
}
