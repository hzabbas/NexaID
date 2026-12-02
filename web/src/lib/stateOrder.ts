import type { ConnectorState } from '../types';

/**
 * Decides whether an incoming connector state should replace the one on screen.
 *
 * Two sources push states at the same time: the WebSocket stream (live, always the freshest)
 * and the response body of a REST call (a snapshot taken when the request was handled). Without
 * an ordering rule the slower of the two wins, which is exactly how a UI can jump back to a
 * previous step: the pairing code arrives over the socket, then a stale "connecting" snapshot
 * from the HTTP response lands and replaces it.
 *
 * `updatedAt` is produced by the same device that renders the UI, so comparing the ISO strings
 * is safe; `revision` breaks ties inside a single millisecond.
 */
export function isNewerState(
  next: ConnectorState,
  current: ConnectorState | undefined
): boolean {
  if (!current) return true;
  if (next.updatedAt !== current.updatedAt) {
    return next.updatedAt > current.updatedAt;
  }
  return (next.revision ?? 0) > (current.revision ?? 0);
}

/** Merges a state into a platform map, keeping the newest value per platform. */
export function mergeConnectorStates(
  current: Record<ConnectorState['platform'], ConnectorState>,
  incoming: Partial<Record<ConnectorState['platform'], ConnectorState>>
): Record<ConnectorState['platform'], ConnectorState> {
  let changed = false;
  const next = { ...current };
  for (const [platform, state] of Object.entries(incoming) as Array<
    [ConnectorState['platform'], ConnectorState | undefined]
  >) {
    if (!state) continue;
    if (isNewerState(state, current[platform])) {
      next[platform] = state;
      changed = true;
    }
  }
  return changed ? next : current;
}
