export interface TailscaleEntry {
  hostPort: string;
  httpsPort: number;
  mount: string;
  funnel: boolean;
  foreground: boolean;
}

export interface TailscaleClassification {
  ours: TailscaleEntry[];
  oursForeground: TailscaleEntry[];
  othersOnPort: boolean;
  othersElsewhere: boolean;
  state: "none" | "ours" | "ours_foreground" | "private" | "other";
  publicUrl?: string;
}

export interface TailscaleStatus {
  installed: boolean;
  binPath?: string;
  state: "not_installed" | "none" | "ours" | "ours_foreground" | "private" | "other" | "unknown";
  publicUrl?: string;
  entries?: TailscaleEntry[];
  othersOnPort?: boolean;
  error?: string;
}

const FUNNEL_HTTPS_PORT = 443;

function targetsPort(proxy: string, localPort: number): boolean {
  if (!/127\.0\.0\.1|localhost|\[::1\]/i.test(proxy)) return false;
  const m = proxy.match(/:(\d+)(?:\/|$)/);
  return !!m && Number(m[1]) === Number(localPort);
}

function hostPortToPublicUrl(hostPort: string): string {
  const hp = hostPort.trim();
  if (!hp) return "";
  if (hp.endsWith(":443")) return `https://${hp.slice(0, -4)}`;
  return `https://${hp}`;
}

export function classifyServeConfig(raw: unknown, localPort: number): TailscaleClassification {
  const ours: TailscaleEntry[] = [];
  const oursForeground: TailscaleEntry[] = [];
  let othersOnPort = false;
  let othersElsewhere = false;

  const visit = (cfg: unknown, foreground: boolean) => {
    if (!cfg || typeof cfg !== "object") return;
    const obj = cfg as Record<string, unknown>;
    const web = (obj.Web && typeof obj.Web === "object" ? obj.Web : {}) as Record<string, Record<string, unknown>>;
    const allowFunnel = (obj.AllowFunnel && typeof obj.AllowFunnel === "object" ? obj.AllowFunnel : {}) as Record<string, unknown>;

    for (const [hostPort, conf] of Object.entries(web)) {
      const idx = hostPort.lastIndexOf(":");
      const httpsPort = idx >= 0 ? Number(hostPort.slice(idx + 1)) || FUNNEL_HTTPS_PORT : FUNNEL_HTTPS_PORT;
      const handlers = (conf && typeof conf.Handlers === "object" && conf.Handlers
        ? conf.Handlers
        : {}) as Record<string, Record<string, unknown>>;

      for (const [mount, h] of Object.entries(handlers)) {
        const proxy = typeof h?.Proxy === "string" ? h.Proxy.trim() : "";
        if (proxy && targetsPort(proxy, localPort)) {
          const entry: TailscaleEntry = {
            hostPort,
            httpsPort,
            mount: mount || "/",
            funnel: Boolean(allowFunnel[hostPort]),
            foreground,
          };
          if (foreground) oursForeground.push(entry);
          else ours.push(entry);
          continue;
        }
        if (httpsPort === FUNNEL_HTTPS_PORT) othersOnPort = true;
        else othersElsewhere = true;
      }
    }

    const tcp = (obj.TCP && typeof obj.TCP === "object" ? obj.TCP : {}) as Record<string, Record<string, unknown>>;
    for (const [p, h] of Object.entries(tcp)) {
      if (!h || !(h.TCPForward || h.TerminateTLS)) continue;
      if (Number(p) === FUNNEL_HTTPS_PORT) othersOnPort = true;
      else othersElsewhere = true;
    }
  };

  visit(raw, false);
  const fg = raw && typeof raw === "object" ? (raw as Record<string, unknown>).Foreground : undefined;
  if (fg && typeof fg === "object") {
    for (const entry of Object.values(fg as Record<string, unknown>)) {
      visit(entry, true);
    }
  }

  let state: TailscaleClassification["state"] = "none";
  let publicUrl: string | undefined;
  const firstOurs = ours[0] ?? oursForeground[0];
  if (firstOurs) {
    publicUrl = hostPortToPublicUrl(firstOurs.hostPort);
  }

  if (othersOnPort) state = "other";
  else if (ours.length > 0) state = ours.every((o) => o.funnel) ? "ours" : "private";
  else if (oursForeground.length > 0) state = oursForeground.every((o) => o.funnel) ? "ours_foreground" : "private";

  return {
    ours,
    oursForeground,
    othersOnPort,
    othersElsewhere,
    state,
    ...(publicUrl ? { publicUrl } : {}),
  };
}

export function findTailscaleBin(env: Record<string, string | undefined> = process.env): string | undefined {
  const override = env.GMCP_TAILSCALE_BIN?.trim();
  if (override) return override;
  return Bun.which("tailscale") ?? undefined;
}

async function runTailscale(
  bin: string,
  args: string[],
  timeoutMs = 8000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([bin, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    windowsHide: true,
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }, timeoutMs);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text().catch(() => ""),
    new Response(proc.stderr).text().catch(() => ""),
    proc.exited.catch(() => -1),
  ]);
  clearTimeout(timer);
  return { exitCode, stdout, stderr: timedOut ? "Tailscale CLI timed out" : stderr };
}

export async function getTailscaleStatus(localPort: number): Promise<TailscaleStatus> {
  const bin = findTailscaleBin();
  if (!bin) return { installed: false, state: "not_installed" };

  const res = await runTailscale(bin, ["funnel", "status", "--json"]);
  if (res.exitCode !== 0 || !res.stdout.trim()) {
    return {
      installed: true,
      binPath: bin,
      state: "unknown",
      error: res.stderr.trim() || `tailscale exited with ${res.exitCode}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    return {
      installed: true,
      binPath: bin,
      state: "unknown",
      error: "Failed to parse tailscale funnel status JSON",
    };
  }

  const c = classifyServeConfig(parsed, localPort);
  return {
    installed: true,
    binPath: bin,
    state: c.state,
    ...(c.publicUrl ? { publicUrl: c.publicUrl } : {}),
    entries: [...c.ours, ...c.oursForeground],
    othersOnPort: c.othersOnPort,
  };
}

export async function startTailscaleFunnel(localPort: number): Promise<TailscaleStatus & { ok: boolean }> {
  const bin = findTailscaleBin();
  if (!bin) return { ok: false, installed: false, state: "not_installed", error: "Tailscale CLI not found" };

  const res = await runTailscale(bin, ["funnel", "--bg", String(localPort)], 15_000);
  if (res.exitCode !== 0) {
    return {
      ok: false,
      installed: true,
      binPath: bin,
      state: "unknown",
      error: res.stderr.trim() || res.stdout.trim() || `tailscale funnel failed (exit ${res.exitCode})`,
    };
  }
  const status = await getTailscaleStatus(localPort);
  return { ok: status.state === "ours" || status.state === "ours_foreground", ...status };
}

export async function stopTailscaleFunnel(localPort: number): Promise<{ ok: boolean; removed: number; status: TailscaleStatus; error?: string }> {
  const bin = findTailscaleBin();
  if (!bin) {
    return { ok: false, removed: 0, status: { installed: false, state: "not_installed" }, error: "Tailscale CLI not found" };
  }
  const current = await getTailscaleStatus(localPort);
  const entries = current.entries ?? [];
  let removed = 0;
  let lastError = "";
  for (const e of entries) {
    const args = ["funnel", `--https=${e.httpsPort}`];
    if (e.mount && e.mount !== "/") args.push(`--set-path=${e.mount}`);
    args.push("off");
    const r = await runTailscale(bin, args, 10_000);
    if (r.exitCode === 0) removed++;
    else lastError = r.stderr.trim() || r.stdout.trim();
  }
  const after = await getTailscaleStatus(localPort);
  return { ok: removed > 0 || entries.length === 0, removed, status: after, ...(lastError ? { error: lastError } : {}) };
}
