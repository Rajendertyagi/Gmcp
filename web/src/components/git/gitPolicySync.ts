export interface PolicyLoadDecisionInput {
  silent: boolean;
  isLatestRequest: boolean;
  isDirty: boolean;
  baseRevision: string | undefined;
  incomingRevision: string | undefined;
}

export type PolicyLoadAction =
  | { kind: "ignore" }
  | { kind: "apply" }
  | { kind: "preserve_draft"; externalUpdateChanged: boolean };

/**
 * Decide how a completed Git policy load should update editor state.
 * - Superseded requests are always ignored.
 * - Background (silent) loads never overwrite in-progress edits; if the server
 *   revision moved while the user was editing, surface the external-update banner.
 */
export function resolvePolicyLoadAction(input: PolicyLoadDecisionInput): PolicyLoadAction {
  if (!input.isLatestRequest) {
    return { kind: "ignore" };
  }
  if (input.silent && input.isDirty) {
    const externalUpdateChanged =
      input.incomingRevision !== undefined && input.incomingRevision !== input.baseRevision;
    return { kind: "preserve_draft", externalUpdateChanged };
  }
  return { kind: "apply" };
}

/**
 * Track global SSE connectivity transitions so the editor revalidates once
 * after an actual disconnect -> reconnect cycle (not on the initial mount
 * callback when the shared stream is already open).
 */
export function shouldRevalidateOnSseStatus(
  sawDisconnect: boolean,
  connected: boolean,
): { nextSawDisconnect: boolean; revalidate: boolean } {
  if (!connected) {
    return { nextSawDisconnect: true, revalidate: false };
  }
  if (sawDisconnect) {
    return { nextSawDisconnect: false, revalidate: true };
  }
  return { nextSawDisconnect: false, revalidate: false };
}
