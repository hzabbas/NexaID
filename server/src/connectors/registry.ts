import type { WebSocket } from 'ws';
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

function defaultState(platform: PlatformId): ConnectorState {
  return {
    platform,
    status: 'disconnected',
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Coordinates per-workspace connector instances with lazy loading and WebSocket streaming.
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
    return session;
  }

  async getTelegram(workspaceId: string): Promise<TelegramConnector> {
    const session = this.getOrCreateWorkspace(workspaceId);
    if (!session.telegram) {
      const { TelegramConnector: TgClass } = await import('./telegram.js');
      session.telegram = new TgClass((state) =>
        this.emitToWorkspace(session, { type: 'connector:state', state })
      );
    }
    return session.telegram;
  }

  async getWhatsApp(workspaceId: string): Promise<WhatsAppConnector> {
    const session = this.getOrCreateWorkspace(workspaceId);
    if (!session.whatsapp) {
      const { WhatsAppConnector: WaClass } = await import('./whatsapp.js');
      session.whatsapp = new WaClass(workspaceId, (state) =>
        this.emitToWorkspace(session, { type: 'connector:state', state })
      );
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

    const tasks = platforms.map(async (platform) => {
      const connector =
        platform === 'telegram'
          ? await this.getTelegram(workspaceId)
          : await this.getWhatsApp(workspaceId);
      const result = await connector.lookup(phone);
      this.emitToWorkspace(session, { type: 'lookup:result', lookupId, result });
      return result;
    });

    const results = await Promise.all(tasks);
    this.emitToWorkspace(session, { type: 'lookup:complete', lookupId });
    return results;
  }

  async disconnectAll(workspaceId: string): Promise<void> {
    const session = this.workspaces.get(workspaceId);
    if (!session) return;
    await Promise.all([
      session.telegram ? session.telegram.disconnect() : Promise.resolve(),
      session.whatsapp ? session.whatsapp.disconnect() : Promise.resolve(),
    ]);
  }
}
