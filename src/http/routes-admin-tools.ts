import { z } from "zod";
import { checkRepoAvailability, toRepoContext } from "../repos/registry.ts";
import { handleMcpRequest, invalidateAllSessions } from "../mcp/transport.ts";
import { json, param, type AdminV2Context, type RouteMap } from "./admin-v2-shared.ts";

function classifyToolGroup(name: string, availableOnRo: boolean): string {
  if (name === "repo_info" || name === "repo_guide" || name === "list_repos") return "Workspace";
  if (name === "checkpoint_undo") return "Checkpoints";
  if (name.endsWith("_goal") || name.endsWith("_goals")) return "Goals";
  if (name === "check_notes") return "Notes";
  if (name === "show_in_panel" || name === "get_panel_state" || name === "web_debug") return "Panel";
  if (name === "open_file") return "OS";
  if (
    name === "harvest_clipboard_image" ||
    name === "capture_screenshot" ||
    name === "list_windows" ||
    name === "window_screenshot" ||
    name === "preview_grid" ||
    name === "read_media_file"
  ) {
    return "Media";
  }
  if (name === "run_cmd" || name === "proc_manage") return "Shell";
  if (name.startsWith("memory_")) return "Memory";
  if (name.startsWith("git_")) return "Git";
  if (name.startsWith("search_")) return "Search";
  if (name.startsWith("fs_")) return availableOnRo ? "Files (Read)" : "Files (Write)";
  return "Other";
}

function gateReason(
  name: string,
  repo: { allowWrite: boolean; allowShell: boolean; pausedWrites?: boolean | undefined },
  enabled: boolean,
  availableOnRo: boolean,
): string | undefined {
  if (enabled) return undefined;
  if (repo.pausedWrites && !availableOnRo) return "Writes paused on this repo";
  if ((name === "run_cmd" || name === "proc_manage" || name === "open_file") && !repo.allowShell) {
    return "Shell disabled (allowShell is off)";
  }
  if (!repo.allowWrite && !availableOnRo) return "Write disabled (allowWrite is off)";
  return "Disabled by repo policy";
}

type McpToolDef = {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
};

const toggleToolSchema = z.object({
  tool: z.string().min(1),
  enabled: z.boolean(),
});

export function createAdminToolsRoutes(ctx: AdminV2Context): RouteMap {
  const listToolsForContext = async (
    repoCtx: ReturnType<typeof toRepoContext>,
    opts?: { ignoreDisabledTools?: boolean },
  ): Promise<{ status: number; latencyMs: number; tools: McpToolDef[] }> => {
    const scheme = "http";
    const mockReq = new Request(`${scheme}://127.0.0.1:${ctx.deps.config.port}/mcp/${repoCtx.repoId}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const started = Date.now();
    const res = await handleMcpRequest({
      config: { ...ctx.deps.config, mcpTransportMode: "stateless" },
      repo: repoCtx,
      request: mockReq,
      serverName: ctx.deps.serverName,
      serverVersion: ctx.deps.version,
      requestId: Bun.randomUUIDv7(),
      ...(opts?.ignoreDisabledTools ? { ignoreDisabledTools: true } : {}),
    });
    const text = await res.text();
    const contentType = res.headers.get("content-type") ?? "";
    const tools: McpToolDef[] = [];
    const pushTools = (parsed: {
      result?: {
        tools?: Array<{
          name?: string;
          title?: string;
          description?: string;
          inputSchema?: Record<string, unknown>;
          annotations?: Record<string, unknown>;
        }>;
      };
    }) => {
      for (const t of parsed.result?.tools ?? []) {
        if (typeof t.name === "string") {
          tools.push({
            name: t.name,
            ...(typeof t.title === "string" ? { title: t.title } : {}),
            description: typeof t.description === "string" ? t.description : "",
            inputSchema: t.inputSchema && typeof t.inputSchema === "object" ? t.inputSchema : {},
            ...(t.annotations && typeof t.annotations === "object" ? { annotations: t.annotations } : {}),
          });
        }
      }
    };

    if (contentType.includes("application/json")) {
      try {
        pushTools(JSON.parse(text));
      } catch {
        // ignore
      }
    } else {
      for (const block of text.split(/\r?\n\r?\n/)) {
        const dataLine = block
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n")
          .trim();
        if (!dataLine) continue;
        try {
          pushTools(JSON.parse(dataLine));
        } catch {
          // ignore
        }
      }
    }
    return { status: res.status, latencyMs: Date.now() - started, tools };
  };

  const getCatalogPair = async () => {
    const [full, ro] = await Promise.all([
      listToolsForContext(
        {
          repoId: "__catalog__",
          root: ctx.deps.dataDir,
          profile: "power",
          allowWrite: true,
          allowShell: true,
          readOnly: false,
        },
        { ignoreDisabledTools: true },
      ),
      listToolsForContext(
        {
          repoId: "__catalog_ro__",
          root: ctx.deps.dataDir,
          profile: "readonly",
          allowWrite: false,
          allowShell: false,
          readOnly: true,
        },
        { ignoreDisabledTools: true },
      ),
    ]);
    const roSet = new Set(ro.tools.map((t) => t.name));
    return { fullTools: full.tools, roSet };
  };

  const globalTools = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    try {
      const [{ fullTools, roSet }, repos] = await Promise.all([
        getCatalogPair(),
        ctx.deps.repos.listRuntime(),
      ]);
      const repoResults = await Promise.all(
        repos.map(async (repo) => {
          const [rwRes, roRes] = await Promise.all([
            listToolsForContext(toRepoContext(repo, false)),
            listToolsForContext(toRepoContext(repo, true)),
          ]);
          const enabledTools = rwRes.tools.map((t) => t.name);
          const roTools = roRes.tools.map((t) => t.name);
          return {
            id: repo.id,
            name: repo.name,
            enabled: repo.enabled,
            profile: repo.profile,
            allowWrite: repo.allowWrite,
            allowShell: repo.allowShell,
            pausedWrites: Boolean(repo.pausedWrites),
            activeCount: enabledTools.length,
            roCount: roTools.length,
            totalCount: fullTools.length,
            enabledTools,
            roTools,
          };
        }),
      );

      const disabledTools = [...(ctx.deps.config.disabledTools ?? [])];
      const disabledSet = new Set(disabledTools);
      const tools = fullTools.map((t) => {
        const availableOnRo = roSet.has(t.name);
        const enabled = t.name === "list_repos" ? true : !disabledSet.has(t.name);
        return {
          name: t.name,
          ...(t.title ? { title: t.title } : {}),
          description: t.description,
          group: classifyToolGroup(t.name, availableOnRo),
          enabled,
          availableOnRo,
          inputSchema: t.inputSchema,
          ...(t.annotations ? { annotations: t.annotations } : {}),
          enabledRepos: repoResults
            .filter((r) => r.enabledTools.includes(t.name))
            .map((r) => ({ id: r.id, name: r.name })),
        };
      });

      return json({
        ok: true,
        totalCount: tools.length,
        disabledTools,
        tools,
        repos: repoResults,
      });
    } catch (err) {
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  };

  const repoTools = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await ctx.deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);
    try {
      const [{ fullTools, roSet }, rwRes, roRes] = await Promise.all([
        getCatalogPair(),
        listToolsForContext(toRepoContext(repo, false)),
        listToolsForContext(toRepoContext(repo, true)),
      ]);
      const rwSet = new Set(rwRes.tools.map((t) => t.name));
      const tools = fullTools.map((t) => {
        const availableOnRo = roSet.has(t.name);
        const enabled = rwSet.has(t.name);
        const reason = gateReason(t.name, repo, enabled, availableOnRo);
        return {
          name: t.name,
          ...(t.title ? { title: t.title } : {}),
          description: t.description,
          group: classifyToolGroup(t.name, availableOnRo),
          enabled,
          availableOnRo,
          ...(reason ? { reason } : {}),
          inputSchema: t.inputSchema,
          ...(t.annotations ? { annotations: t.annotations } : {}),
        };
      });
      return json({
        ok: true,
        repoId: repo.id,
        repoName: repo.name,
        profile: repo.profile,
        allowWrite: repo.allowWrite,
        allowShell: repo.allowShell,
        pausedWrites: Boolean(repo.pausedWrites),
        totalCount: tools.length,
        activeCount: rwSet.size,
        roCount: roRes.tools.length,
        tools,
      });
    } catch (err) {
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  };

  const repoTest = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    const repoId = param(req, "repoId");
    if (!repoId) return json({ ok: false, error: "Missing repoId" }, 400);
    const repo = await ctx.deps.repos.getById(repoId);
    if (!repo) return json({ ok: false, error: "Repo not found" }, 404);
    const avail = await checkRepoAvailability(repo);
    if (!avail.available) return json({ ok: false, error: avail.reason ?? "Repo unavailable" }, 503);

    const repoCtx = toRepoContext(repo, false);
    try {
      const res = await listToolsForContext(repoCtx);
      return json({
        ok: res.status === 200,
        statusCode: res.status,
        latencyMs: res.latencyMs,
        tools: res.tools.map((t) => t.name),
        readOnly: repoCtx.readOnly,
      });
    } catch (err) {
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  };

  let toggleQueue: Promise<void> = Promise.resolve();

  const toggleTool = async (req: Request): Promise<Response> => {
    const denied = await ctx.guard(req);
    if (denied) return denied;
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    const parsed = toggleToolSchema.safeParse(body);
    if (!parsed.success) {
      return json({ ok: false, error: "Invalid tool toggle payload" }, 400);
    }
    const toolName = parsed.data.tool.trim();
    if (!toolName) {
      return json({ ok: false, error: "Tool name is required" }, 400);
    }
    if (toolName === "list_repos" && !parsed.data.enabled) {
      return json({ ok: false, error: "list_repos cannot be disabled" }, 400);
    }

    let nextDisabled: string[] = [];
    let sessionWarning: string | undefined;
    const run = async () => {
      const computeNext = (existing: string[] | undefined): string[] => {
        const current = new Set(existing ?? []);
        if (parsed.data.enabled) {
          current.delete(toolName);
        } else {
          current.add(toolName);
        }
        return [...current].filter((name) => name !== "list_repos").sort();
      };
      if (ctx.deps.configStore) {
        await ctx.deps.configStore.update((cfg) => {
          nextDisabled = computeNext(cfg.disabledTools);
          return { ...cfg, disabledTools: nextDisabled };
        });
      } else {
        nextDisabled = computeNext(ctx.deps.config.disabledTools);
      }
      ctx.deps.config.disabledTools = nextDisabled;
      try {
        await invalidateAllSessions();
      } catch (err) {
        sessionWarning = "Saved, but failed to reset active MCP sessions";
        console.warn("[gmcp] toggleTool invalidateAllSessions failed", err);
      }
    };
    const task = toggleQueue.then(run, run);
    toggleQueue = task.catch(() => {});
    await task;
    return json({
      ok: true,
      tool: toolName,
      enabled: parsed.data.enabled,
      disabledTools: nextDisabled,
      ...(sessionWarning ? { warning: sessionWarning } : {}),
    });
  };

  return {
    "/api/admin/tools": { GET: globalTools },
    "/api/admin/tools/toggle": { POST: toggleTool },
    "/api/admin/repos/:repoId/tools": { GET: repoTools },
    "/api/admin/repos/:repoId/test": { POST: repoTest },
  };
}
