const TOKEN_KEY = "gmcp_admin_token";

export interface AppLimits {
  maxJsonBodyBytes: number;
  maxToolArgBytes: number;
  maxFileReadBytes: number;
  maxFileWriteBytes: number;
  maxCmdOutputBytes: number;
  maxLogTailBytes: number;
  maxAuditFileBytes: number;
  maxConcurrentCmdPerRepo: number;
  requestTimeoutMs: number;
  cmdTimeoutMs: number;
  eventRetentionDays: number;
  eventMaxItemsPerRepo: number;
  eventInitialPageSize: number;
  eventTotalByteBudgetMb: number;
  eventMaxOutputChars: number;
  eventMaxDiffChars: number;
  statefulSessionIdleMinutes: number;
}

export type LimitGroup = "Activity & History" | "MCP & Requests" | "Files & Logs";

export interface LimitSpec {
  key: keyof AppLimits;
  label: string;
  group: LimitGroup;
  unit: string;
  defaultValue: number;
  min: number;
  max: number;
  applies: "live" | "restart";
  description: string;
  destructiveOnLower?: boolean;
}

export interface ClampedLimitInfo {
  key: keyof AppLimits;
  requested: number;
  saved: number;
  bound: "min" | "max";
  limit: number;
}

export interface PrunedCounts {
  tools: number;
  outputs: number;
  diffs: number;
}

export interface DailyAuditCount {
  date: string;
  ok: number;
  fail: number;
}

export interface AuditCoverage {
  earliestTs: string | null;
  coverageDays: number;
  hasFullCoverage: boolean;
}

export interface AppConfig {
  schemaVersion: 1;
  port: number;
  bindHost: string;
  publicBaseUrl: string;
  activeRepoId: string;
  tailscaleHttpsPort: 443 | 8443 | 10000;
  autoStartTailscaleFunnel: boolean;
  adminLocalOnly: boolean;
  defaultProfile: "readonly" | "standard" | "power";
  mcpTransportMode: "stateless" | "stateful";
  localAuthMode: "loopback_open" | "require_token";
  allowEditsWithoutBackup?: boolean;
  allowedRedirectHosts: string[];
  allowedCorsOrigins: string[];
  limits: AppLimits;
}

export interface RepoRuntime {
  id: string;
  name: string;
  path: string;
  enabled: boolean;
  profile: "readonly" | "standard" | "power";
  allowWrite: boolean;
  allowShell: boolean;
  pausedWrites?: boolean;
  available: boolean;
  reason?: string;
  mcpUrl: string | null;
  mcpRoUrl: string | null;
}

export interface AdminState {
  ok: boolean;
  name: string;
  version: string;
  instanceId: string;
  dataDir: string;
  auditPath: string;
  mcpTransportMode: "stateless" | "stateful";
  config: AppConfig;
  limitSpecs?: LimitSpec[];
  repos: RepoRuntime[];
}

export interface ActiveCall {
  id: string;
  repoId: string;
  tool: string;
  summary: string;
  startedAt: number;
  pid?: number;
}

export interface ToolEvent {
  id: string;
  requestId: string;
  repoId: string;
  tool: string;
  summary: string;
  ok: boolean;
  durationMs: number;
  ts: string;
  error?: string;
}

export interface OutputEvent {
  id: string;
  requestId: string;
  repoId: string;
  command: string;
  cwd: string;
  exitCode: number | null;
  timedOut: boolean;
  overflow: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
  ts: string;
}

export interface DiffEvent {
  id: string;
  requestId: string;
  repoId: string;
  path: string;
  action: "edit" | "write";
  diff: string;
  snapshotId?: string;
  bytes: number;
  ts: string;
}

export interface PanelState {
  repoId: string;
  mode: "file" | "url";
  path?: string;
  url?: string;
  title: string;
  note?: string;
  updatedAt: string;
}

export interface EventHistoryMeta {
  retentionDays: number;
  maxItemsPerRepo: number;
  initialPageSize: number;
  totalByteBudgetMb: number;
  totalBytes: number;
  evictedBySize: boolean;
  totals: {
    tools: number;
    outputs: number;
    diffs: number;
  };
  hasMore: {
    tools: boolean;
    outputs: boolean;
    diffs: boolean;
  };
}

export interface EventPageCursor {
  beforeTs: string;
  beforeId: string;
}

export interface EventPageResult<T> {
  items: T[];
  hasMore: boolean;
  nextCursor: EventPageCursor | null;
  total: number;
}

export interface RepoEventsSnapshot {
  active: ActiveCall[];
  tools: ToolEvent[];
  outputs: OutputEventSummary[];
  diffs: DiffEventSummary[];
  panel?: PanelState | null;
  meta?: EventHistoryMeta;
}

export interface AuditItem {
  ts: string;
  requestId: string;
  event: string;
  repoId?: string;
  tool?: string;
  summary?: string;
  ok: boolean;
  durationMs?: number;
  error?: string;
}

export interface WatchdogStatus {
  state: "idle" | "healthy" | "degraded" | "offline";
  consecutiveFailures: number;
  zombieFunnelSuspected: boolean;
  healAttempts: number;
  maxHealAttempts: number;
  lastCheckAt?: string;
  lastOkAt?: string;
  lastError?: string;
  lastHealAttemptAt?: string;
  lastHealResult?: string;
}

export interface TunnelHealth {
  configured: boolean;
  ok: boolean;
  url?: string;
  statusCode?: number;
  matchedInstance?: boolean;
  reason?: string;
  latencyMs?: number;
  oauthDiscovery?: { ok: boolean; statusCode?: number; detail: string };
  watchdog?: WatchdogStatus;
}

export interface TailscaleStatus {
  installed: boolean;
  binPath?: string;
  backendState: string;
  ready: boolean;
  detail: string;
  running: boolean;
  httpsPort: 443 | 8443 | 10000;
  publicUrl?: string;
  approvalUrl?: string;
  operatorCommand?: string;
  dnsAdminUrl?: string;
  errorCode?: string;
  error?: string;
}

export interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "error";
  detail: string;
}

export interface FileEntry {
  name: string;
  path: string;
  type: "directory" | "file" | "other" | "drive";
  size?: number;
  mtimeMs?: number;
}

export interface OAuthClientSummary {
  clientId: string;
  redirectUris: string[];
  createdAt: number;
  authorizedAt?: number;
  clientName?: string;
  tokenEndpointAuthMethod?: string;
}

export interface TokenSummary {
  id: string;
  kind: "access" | "refresh";
  clientId: string | null;
  repoId: string | null;
  readOnly: boolean;
  resource: string | null;
  expiresAt: number;
}

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolCatalogItem {
  name: string;
  title?: string;
  description: string;
  group: string;
  enabled?: boolean;
  availableOnRo: boolean;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
  enabledRepos: Array<{ id: string; name: string }>;
}

export interface RepoToolSummary {
  id: string;
  name: string;
  enabled: boolean;
  profile: string;
  allowWrite: boolean;
  allowShell: boolean;
  pausedWrites: boolean;
  activeCount: number;
  roCount: number;
  totalCount: number;
  enabledTools: string[];
  roTools: string[];
}

export interface GlobalToolsResponse {
  ok: boolean;
  totalCount: number;
  disabledTools?: string[];
  tools: McpToolCatalogItem[];
  repos: RepoToolSummary[];
}

export interface RepoToolItem {
  name: string;
  title?: string;
  description: string;
  group: string;
  enabled: boolean;
  availableOnRo: boolean;
  reason?: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface GoalItem {
  id: string;
  repoId: string;
  title: string;
  note: string;
  status: "open" | "completed";
  revision: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface SteerNote {
  id: string;
  repoId: string;
  text: string;
  status: "queued" | "delivered";
  createdAt: string;
  deliveredAt?: string;
  deliveredVia?: string;
}

export interface RepoToolsResponse {
  ok: boolean;
  repoId: string;
  repoName: string;
  profile: string;
  allowWrite: boolean;
  allowShell: boolean;
  pausedWrites: boolean;
  totalCount: number;
  activeCount: number;
  roCount: number;
  tools: RepoToolItem[];
}

let cachedToken = "";

function readBootToken(): string {
  if (cachedToken) return cachedToken;
  const meta = document.querySelector('meta[name="gmcp-admin-token"]');
  const fromMeta = meta?.getAttribute("content")?.trim() ?? "";
  if (fromMeta) {
    cachedToken = fromMeta;
    sessionStorage.setItem(TOKEN_KEY, fromMeta);
    meta?.remove();
    return cachedToken;
  }
  const saved = sessionStorage.getItem(TOKEN_KEY)?.trim() ?? "";
  if (saved) cachedToken = saved;
  return cachedToken;
}

export function getAdminToken(): string {
  return readBootToken();
}

export function setAdminToken(token: string): void {
  cachedToken = token.trim();
  if (cachedToken) sessionStorage.setItem(TOKEN_KEY, cachedToken);
  else sessionStorage.removeItem(TOKEN_KEY);
}

export class ApiError extends Error {
  status: number;
  code?: string;
  data?: Record<string, unknown>;

  constructor(message: string, status: number, data?: Record<string, unknown>) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = typeof data?.code === "string" ? data.code : undefined;
    this.data = data;
  }
}

export async function api<T>(path: string, opts: RequestInit = {}): Promise<T> {
  const headers = new Headers(opts.headers);
  headers.set("accept", "application/json");
  const tok = getAdminToken();
  if (tok) headers.set("authorization", `Bearer ${tok}`);
  if (opts.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const res = await fetch(path, { ...opts, headers });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON
  }
  if (!res.ok) {
    const obj = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
    const msg = String(obj.error ?? obj.message ?? (text || `HTTP ${res.status}`));
    throw new ApiError(msg, res.status, obj);
  }
  return json as T;
}

export type LiveRepoEvent =
  | ({ type: "snapshot" } & RepoEventsSnapshot)
  | { type: "active"; active: ActiveCall[] }
  | { type: "tool"; item: ToolEvent }
  | { type: "output"; item: OutputEventSummary }
  | { type: "diff"; item: DiffEventSummary }
  | { type: "goals" }
  | { type: "steer" }
  | { type: "panel"; panel: PanelState | null };

export interface OutputEventSummary {
  id: string;
  requestId: string;
  repoId: string;
  command: string;
  cwd: string;
  exitCode: number | null;
  timedOut: boolean;
  overflow: boolean;
  durationMs: number;
  ts: string;
  stdoutBytes: number;
  stderrBytes: number;
  hasOutput: boolean;
}

export interface DiffEventSummary {
  id: string;
  requestId: string;
  repoId: string;
  path: string;
  action: "edit" | "write";
  snapshotId?: string;
  bytes: number;
  diffBytes: number;
  ts: string;
}

export interface GlobalEventsSnapshot {
  active: ActiveCall[];
  tools: ToolEvent[];
  outputs: OutputEventSummary[];
  diffs: DiffEventSummary[];
  meta?: EventHistoryMeta;
}

export type LiveGlobalEvent =
  | ({ type: "snapshot" } & GlobalEventsSnapshot)
  | { type: "active"; active: ActiveCall[] }
  | { type: "tool"; item: ToolEvent }
  | { type: "output"; item: OutputEventSummary }
  | { type: "diff"; item: DiffEventSummary };

const SSE_STALL_TIMEOUT_MS = 45_000;
const SSE_BACKOFF_STEPS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;

function subscribeSseStream<T>(
  url: string,
  onEvent: (evt: T) => void,
  onStatus?: (connected: boolean) => void,
): () => void {
  let stopped = false;
  let currentAc: AbortController | null = null;
  let retryAttempt = 0;
  let waitingInBackoff = false;
  let backoffTimer: ReturnType<typeof setTimeout> | null = null;
  let backoffResolve: (() => void) | null = null;

  const clearBackoff = () => {
    if (backoffTimer) {
      clearTimeout(backoffTimer);
      backoffTimer = null;
    }
    if (backoffResolve) {
      const r = backoffResolve;
      backoffResolve = null;
      r();
    }
    waitingInBackoff = false;
  };

  const waitBackoff = (delayMs: number): Promise<void> =>
    new Promise((resolve) => {
      if (stopped) {
        resolve();
        return;
      }
      waitingInBackoff = true;
      backoffResolve = resolve;
      backoffTimer = setTimeout(() => {
        backoffTimer = null;
        backoffResolve = null;
        waitingInBackoff = false;
        resolve();
      }, delayMs);
    });

  const triggerImmediateReconnect = () => {
    if (stopped) return;
    if (waitingInBackoff) {
      retryAttempt = 0;
      clearBackoff();
    }
  };

  const onOnline = () => triggerImmediateReconnect();
  const onVisibility = () => {
    if (document.visibilityState === "visible") triggerImmediateReconnect();
  };
  window.addEventListener("online", onOnline);
  document.addEventListener("visibilitychange", onVisibility);

  const loop = async () => {
    while (!stopped) {
      const ac = new AbortController();
      currentAc = ac;
      let stallTimer: ReturnType<typeof setTimeout> | null = null;
      const resetStallTimer = () => {
        if (stallTimer) clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          ac.abort(new Error("SSE stall timeout"));
        }, SSE_STALL_TIMEOUT_MS);
      };

      try {
        resetStallTimer();
        const res = await fetch(url, {
          headers: { authorization: `Bearer ${getAdminToken()}` },
          signal: ac.signal,
        });
        if (res.status === 401 || res.status === 404) {
          onStatus?.(false);
          stopped = true;
          return;
        }
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        retryAttempt = 0;
        onStatus?.(true);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (!stopped) {
          resetStallTimer();
          const { done, value } = await reader.read();
          if (done) break;
          resetStallTimer();
          buffer += decoder.decode(value, { stream: true });
          let idx = buffer.indexOf("\n\n");
          while (idx !== -1) {
            const block = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const dataLines = block
              .split(/\r?\n/)
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trimStart());
            if (dataLines.length > 0) {
              try {
                onEvent(JSON.parse(dataLines.join("\n")) as T);
              } catch {
                // ignore malformed chunk
              }
            }
            idx = buffer.indexOf("\n\n");
          }
        }
      } catch {
        onStatus?.(false);
      } finally {
        if (stallTimer) {
          clearTimeout(stallTimer);
          stallTimer = null;
        }
        if (currentAc === ac) currentAc = null;
      }

      if (stopped) return;
      onStatus?.(false);
      const baseDelay =
        SSE_BACKOFF_STEPS_MS[Math.min(retryAttempt, SSE_BACKOFF_STEPS_MS.length - 1)] ?? 15_000;
      const jitter = Math.floor(baseDelay * Math.random() * 0.25);
      retryAttempt += 1;
      await waitBackoff(baseDelay + jitter);
    }
  };
  void loop();
  return () => {
    stopped = true;
    window.removeEventListener("online", onOnline);
    document.removeEventListener("visibilitychange", onVisibility);
    clearBackoff();
    currentAc?.abort();
  };
}

export function subscribeRepoEvents(
  repoId: string,
  onEvent: (evt: LiveRepoEvent) => void,
  onStatus?: (connected: boolean) => void,
): () => void {
  return subscribeSseStream<LiveRepoEvent>(
    `/api/admin/repos/${encodeURIComponent(repoId)}/events`,
    onEvent,
    onStatus,
  );
}

export function subscribeGlobalEvents(
  onEvent: (evt: LiveGlobalEvent) => void,
  onStatus?: (connected: boolean) => void,
): () => void {
  return subscribeSseStream<LiveGlobalEvent>("/api/admin/events", onEvent, onStatus);
}

export async function fetchServerInstanceId(): Promise<string | null> {
  try {
    const res = await fetch("/health", { cache: "no-store" });
    if (!res.ok) return null;
    const data = (await res.json()) as { instanceId?: string };
    return data.instanceId ?? null;
  } catch {
    return null;
  }
}

export async function waitForServerRestart(
  previousInstanceId: string | null,
  timeoutMs = 15_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 600));
    try {
      const res = await fetch("/health", { cache: "no-store" });
      if (!res.ok) continue;
      const data = (await res.json()) as { ok?: boolean; instanceId?: string };
      if (data.ok && (!previousInstanceId || data.instanceId !== previousInstanceId)) {
        return true;
      }
    } catch {
      // server restarting
    }
  }
  return false;
}
