export interface CooldownSnapshot {
  cooldownMs: number;
  lastLookupAt: string | null;
}

interface WorkspaceCooldownState {
  lastLookupAt: number;
}

/**
 * Keeps a short per-workspace cooldown between lookups to reduce accidental spam/flooding.
 * There is deliberately no daily quota: connected accounts remain usable indefinitely.
 */
export class LookupRateLimiter {
  private readonly store = new Map<string, WorkspaceCooldownState>();
  private readonly cooldownMs: number;

  constructor(cooldownMs: number) {
    this.cooldownMs = cooldownMs;
  }

  getSnapshot(workspaceId: string): CooldownSnapshot {
    const state = this.store.get(workspaceId);
    return {
      cooldownMs: this.cooldownMs,
      lastLookupAt: state?.lastLookupAt ? new Date(state.lastLookupAt).toISOString() : null,
    };
  }

  checkAndConsume(
    workspaceId: string,
    now = Date.now()
  ): { allowed: true; snapshot: CooldownSnapshot } | { allowed: false; reason: string; retryAfterMs: number; snapshot: CooldownSnapshot } {
    const state = this.store.get(workspaceId);
    const sinceLast = state ? now - state.lastLookupAt : Number.POSITIVE_INFINITY;
    if (state && sinceLast < this.cooldownMs) {
      const retryAfterMs = this.cooldownMs - sinceLast;
      return {
        allowed: false,
        reason: `Please wait ${Math.ceil(retryAfterMs / 1000)}s before running another lookup.`,
        retryAfterMs,
        snapshot: this.getSnapshot(workspaceId),
      };
    }

    this.store.set(workspaceId, { lastLookupAt: now });
    return { allowed: true, snapshot: this.getSnapshot(workspaceId) };
  }
}
