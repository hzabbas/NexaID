import type { WebSocket } from 'ws';
import { withTimeout } from '../lib/async.js';
import type { NormalizedPhone } from '../phone/normalize.js';
import type { TelegramConnector } from './telegram.js';
import type { WhatsAppConnector } from './whatsapp.js';
import type { ConnectorState, LookupProfile, PlatformId } from './types.js';

export type ServerEvent =
  | { type: 'connector:state'; state: ConnectorState }
  | { type: 'lookup:result'; lookupId: string; result: LookupProfile }
  | { type: 'lookup:complete'; lookupId: string };

export interface WorkspaceSession {
  readonly workspaceId: string;
  telegram: TelegramConnector | null;
  whatsapp: WhatsAppConnector | null;
  readonly sockets: Set<WebSocket>;
  lastActiveAt: number;
}

const MAX_IDLE_MS = 2 * 60 * 60 * 1000;
const PLATFORM_LOOKUP_TIMEOUT_MS = 40_000;

function defaultState(platform: PlatformId): ConnectorState {
  return {
    platform,
    status: 'disconnected',
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Coordinates per-workspace connector instances with lazy loading and WebSocket streaming.
 * Connector code is imported on demand so the HTTP shell starts fast on mobile runtimes.
 */
export class ConnectorRegistry {
  private readonly workspaces = new Map<string, WorkspaceSession>();

  private emitToWorkspace(session: WorkspaceSession, event: ServerEvent): void {
    const payload = JSON.stringify(event);
    for (const ws of session.sockets) {
      if (ws.readyState === ws.OPEN) {
        ws.send(payload);
      }
    }
  }

  getOrCreateWorkspace(workspaceId: string): WorkspaceSession {
    const existing = this.workspaces.get(workspaceId);
    if (existing) {
      existing.lastActiveAt = Date.now();
      return existing;
    }

    const session: WorkspaceSession = {
      workspaceId,
      telegram: null,
      whatsapp: null,
      sockets: new Set<WebSocket>(),
      lastActiveAt: Date.now(),
    };

    this.workspaces.set(workspaceId, session);
    void this.resumeWhatsAppSession(session);
    return session;
  }

  async getTelegram(workspaceId: string): Promise<TelegramConnector> {
    const session = this.getOrCreateWorkspace(workspaceId);
    if (!session.telegram) {
      try {
        const { TelegramConnector: TelegramConnectorClass } = await import('./telegram.js');
        session.telegram = new TelegramConnectorClass((state) =>
          this.emitToWorkspace(session, { type: 'connector:state', state })
        );
      } catch (err) {
        throw new Error(
          `Telegram engine could not be loaded: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    return session.telegram;
  }

  async getWhatsApp(workspaceId: string): Promise<WhatsAppConnector> {
    const session = this.getOrCreateWorkspace(workspaceId);
    if (!session.whatsapp) {
      try {
        const { WhatsAppConnector: WhatsAppConnectorClass } = await import('./whatsapp.js');
        session.whatsapp = new WhatsAppConnectorClass(workspaceId, (state) =>
          this.emitToWorkspace(session, { type: 'connector:state', state })
        );
      } catch (err) {
        throw new Error(
          `WhatsApp engine could not be loaded: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    } else {
      // Resume existing connector if possible
      void this.resumeWhatsAppSession(session);
    }
    return session.whatsapp;
  }

  attachSocket(workspaceId: string, ws: WebSocket): void {
    const session = this.getOrCreateWorkspace(workspaceId);
    session.sockets.add(ws);

    ws.on('close', () => {
      session.sockets.delete(ws);
    });

    const states = this.getStates(workspaceId);
    ws.send(JSON.stringify({ type: 'connector:state', state: states.telegram }));
    ws.send(JSON.stringify({ type: 'connector:state', state: states.whatsapp }));
  }

  getStates(workspaceId: string): Record<PlatformId, ConnectorState> {
    const session = this.getOrCreateWorkspace(workspaceId);
    return {
      telegram: session.telegram ? session.telegram.getState() : defaultState('telegram'),
      whatsapp: session.whatsapp ? session.whatsapp.getState() : defaultState('whatsapp'),
    };
  }

  async lookupAll(
    workspaceId: string,
    phone: NormalizedPhone,
    lookupId: string,
    platforms: PlatformId[] = ['telegram', 'whatsapp']
  ): Promise<LookupProfile[]> {
    const session = this.getOrCreateWorkspace(workspaceId);

    const tasks = platforms.map(async (platform): Promise<LookupProfile> => {
      try {
        const connector =
          platform === 'telegram'
            ? await this.getTelegram(workspaceId)
            : await this.getWhatsApp(workspaceId);
        const result = await withTimeout(
          connector.lookup(phone),
          PLATFORM_LOOKUP_TIMEOUT_MS,
          `${platform} lookup`
        );
        this.emitToWorkspace(session, { type: 'lookup:result', lookupId, result });
        return result;
      } catch (err) {
        const result: LookupProfile = {
          platform,
          found: false,
          status: 'error',
          note: err instanceof Error ? err.message : `${platform} lookup failed.`,
          fetchedAt: new Date().toISOString(),
        };
        this.emitToWorkspace(session, { type: 'lookup:result', lookupId, result });
        return result;
      }
    });

    const results = await Promise.all(tasks);
    this.emitToWorkspace(session, { type: 'lookup:complete', lookupId });
    return results;
  }

  /**
   * Restores previously saved WhatsApp sessions on load instead of forcing users to
   * re-link every time they open the app. Resume happens automatically, so the UI remains in
   * the connecting or connected state without user intervention.
   */
  private async resumeWhatsAppSession(session: WorkspaceSession): Promise<void> {
    if (session.whatsapp) {
      void session.whatsapp.resume().catch(() => undefined);
    }
  }

  async disconnectAll(workspaceId: string): Promise<void> {
    const session = this.workspaces.get(workspaceId);
    if (!session) return;
    await Promise.all([
      session.telegram ? session.telegram.disconnect() : Promise.resolve(),
      session.whatsapp ? session.whatsapp.disconnect() : Promise.resolve(),
    ]);
  }

  /** Drops idle workspaces (no sockets, no recent activity) to keep memory flat. */
  async sweepIdleWorkspaces(now = Date.now(), maxIdleMs = MAX_IDLE_MS): Promise<number> {
    let removed = 0;
    for (const [workspaceId, session] of this.workspaces) {
      if (session.sockets.size > 0) continue;
      if (now - session.lastActiveAt < maxIdleMs) continue;

      this.workspaces.delete(workspaceId);
      removed += 1;
      try {
        await Promise.all([
          session.telegram ? session.telegram.disconnect() : Promise.resolve(),
          session.whatsapp ? session.whatsapp.disconnect() : Promise.resolve(),
        ]);
      } catch {
        // A failed connector teardown must not block the sweep
      }
    }
    return removed;
  }
}
