import { getAdminToken } from "./client";
import type { GitApprovalRecord } from "./git";
import type {
  ActiveCall,
  DiffEventSummary,
  GlobalEventsSnapshot,
  OutputEventSummary,
  PanelState,
  RepoEventsSnapshot,
  ToolEvent,
} from "./types";

export type LiveRepoEvent =
  | ({ type: "snapshot" } & RepoEventsSnapshot)
  | { type: "active"; active: ActiveCall[] }
  | { type: "tool"; item: ToolEvent }
  | { type: "output"; item: OutputEventSummary }
  | { type: "diff"; item: DiffEventSummary }
  | { type: "goals" }
  | { type: "steer" }
  | { type: "memory" }
  | { type: "panel"; panel: PanelState | null };

export type LiveGlobalEvent =
  | ({ type: "snapshot"; approvals?: GitApprovalRecord[] } & GlobalEventsSnapshot)
  | { type: "active"; active: ActiveCall[] }
  | { type: "tool"; item: ToolEvent }
  | { type: "output"; item: OutputEventSummary }
  | { type: "diff"; item: DiffEventSummary }
  | { type: "approvals"; items: GitApprovalRecord[] }
  | { type: "config"; scope: "global" | "repo_git_policy"; configRevision: string; repoId?: string; updatedAt: string };

let sseStallTimeoutMs = 45_000;

export function setSseStallTimeoutMs(ms: number): void {
  if (Number.isFinite(ms) && ms > 0) {
    sseStallTimeoutMs = ms;
  }
}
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
        }, sseStallTimeoutMs);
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

interface GlobalListener {
  onEvent: (evt: LiveGlobalEvent) => void;
  onStatus?: (connected: boolean) => void;
}

const globalListeners = new Set<GlobalListener>();
let stopGlobalStream: (() => void) | null = null;
let globalConnected = false;
let globalLastSnapshot: Extract<LiveGlobalEvent, { type: "snapshot" }> | null = null;

export function subscribeGlobalEvents(
  onEvent: (evt: LiveGlobalEvent) => void,
  onStatus?: (connected: boolean) => void,
): () => void {
  const listener: GlobalListener = { onEvent, onStatus };
  globalListeners.add(listener);

  if (!stopGlobalStream) {
    stopGlobalStream = subscribeSseStream<LiveGlobalEvent>(
      "/api/admin/events",
      (evt) => {
        if (evt.type === "snapshot") {
          globalLastSnapshot = evt;
        }
        for (const l of Array.from(globalListeners)) {
          try {
            l.onEvent(evt);
          } catch {
            // isolate individual subscriber errors
          }
        }
      },
      (connected) => {
        globalConnected = connected;
        for (const l of Array.from(globalListeners)) {
          try {
            l.onStatus?.(connected);
          } catch {
            // isolate individual subscriber errors
          }
        }
      },
    );
  } else {
    if (onStatus) {
      try {
        onStatus(globalConnected);
      } catch {
        // ignore
      }
    }
    if (globalLastSnapshot) {
      const snapshot = globalLastSnapshot;
      queueMicrotask(() => {
        if (globalListeners.has(listener)) {
          try {
            listener.onEvent(snapshot);
          } catch {
            // ignore
          }
        }
      });
    }
  }

  return () => {
    globalListeners.delete(listener);
    if (globalListeners.size === 0 && stopGlobalStream) {
      const stop = stopGlobalStream;
      stopGlobalStream = null;
      globalConnected = false;
      globalLastSnapshot = null;
      stop();
    }
  };
}
