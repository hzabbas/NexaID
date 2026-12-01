export interface QuotaSnapshot {
  limit: number;
  used: number;
  remaining: number;
  resetAt: string;
  cooldownMs: number;
}

interface WorkspaceQuotaState {
  windowStart: number;
  used: number;
  lastLookupAt: number;
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Enforces both a 24-hour lookup cap and a short per-request cooldown per workspace
 * to reduce spam/flood risk on connected user messenger accounts.
 */
export class LookupRateLimiter {
  private readonly store = new Map<string, WorkspaceQuotaState>();
  private readonly dailyLimit: number;
  private readonly cooldownMs: number;

  constructor(dailyLimit: number, cooldownMs: number) {
    this.dailyLimit = dailyLimit;
    this.cooldownMs = cooldownMs;
  }

  private getOrResetState(workspaceId: string, now: number): WorkspaceQuotaState {
    const existing = this.store.get(workspaceId);
    if (!existing || now - existing.windowStart >= ONE_DAY_MS) {
      const fresh: WorkspaceQuotaState = {
        windowStart: now,
        used: 0,
        lastLookupAt: existing?.lastLookupAt ?? 0,
      };
      this.store.set(workspaceId, fresh);
      return fresh;
    }
    return existing;
  }

  getSnapshot(workspaceId: string, now = Date.now()): QuotaSnapshot {
    const state = this.getOrResetState(workspaceId, now);
    return {
      limit: this.dailyLimit,
      used: state.used,
      remaining: Math.max(0, this.dailyLimit - state.used),
      resetAt: new Date(state.windowStart + ONE_DAY_MS).toISOString(),
      cooldownMs: this.cooldownMs,
    };
  }

  checkAndConsume(
    workspaceId: string,
    now = Date.now()
  ): { allowed: true; snapshot: QuotaSnapshot } | { allowed: false; reason: string; retryAfterMs: number; snapshot: QuotaSnapshot } {
    const state = this.getOrResetState(workspaceId, now);

    const sinceLast = now - state.lastLookupAt;
    if (state.lastLookupAt > 0 && sinceLast < this.cooldownMs) {
      const retryAfterMs = this.cooldownMs - sinceLast;
      return {
        allowed: false,
        reason: `Please wait ${Math.ceil(retryAfterMs / 1000)}s before running another lookup.`,
        retryAfterMs,
        snapshot: this.getSnapshot(workspaceId, now),
      };
    }

    if (state.used >= this.dailyLimit) {
      const retryAfterMs = Math.max(0, state.windowStart + ONE_DAY_MS - now);
      return {
        allowed: false,
        reason: `Daily quota of ${this.dailyLimit} lookups reached. Resets in ${Math.ceil(retryAfterMs / (60 * 60 * 1000))}h.`,
        retryAfterMs,
        snapshot: this.getSnapshot(workspaceId, now),
      };
    }

    state.used += 1;
    state.lastLookupAt = now;
    this.store.set(workspaceId, state);

    return {
      allowed: true,
      snapshot: this.getSnapshot(workspaceId, now),
    };
  }
}
