import type { WebSocket } from 'ws';
import type { NormalizedPhone } from '../phone/normalize.js';
import { TelegramConnector } from './telegram.js';
import { WhatsAppConnector } from './whatsapp.js';
import type { ConnectorState, LookupProfile, PlatformId } from './types.js';

export type ServerEvent =
  | { type: 'connector:state'; state: ConnectorState }
  | { type: 'lookup:result'; lookupId: string; result: LookupProfile }
  | { type: 'lookup:complete'; lookupId: string };

export interface WorkspaceSession {
  readonly workspaceId: string;
  readonly telegram: TelegramConnector;
  readonly whatsapp: WhatsAppConnector;
  readonly sockets: Set<WebSocket>;
  lastActiveAt: number;
}

/**
 * Coordinates per-workspace connector instances and real-time WebSocket event streaming.
 */
export class ConnectorRegistry {
  private readonly workspaces = new Map<string, WorkspaceSession>();

  getOrCreateWorkspace(workspaceId: string): WorkspaceSession {
    const existing = this.workspaces.get(workspaceId);
    if (existing) {
      existing.lastActiveAt = Date.now();
      return existing;
    }

    const sockets = new Set<WebSocket>();
    const emit = (event: ServerEvent) => {
      const payload = JSON.stringify(event);
      for (const ws of sockets) {
        if (ws.readyState === ws.OPEN) {
          ws.send(payload);
        }
      }
    };

    const session: WorkspaceSession = {
      workspaceId,
      sockets,
      lastActiveAt: Date.now(),
      telegram: new TelegramConnector((state) => emit({ type: 'connector:state', state })),
      whatsapp: new WhatsAppConnector(workspaceId, (state) => emit({ type: 'connector:state', state })),
    };

    this.workspaces.set(workspaceId, session);
    return session;
  }

  attachSocket(workspaceId: string, ws: WebSocket): void {
    const session = this.getOrCreateWorkspace(workspaceId);
    session.sockets.add(ws);

    ws.on('close', () => {
      session.sockets.delete(ws);
    });

    // Push immediate connector states on socket connect
    ws.send(JSON.stringify({ type: 'connector:state', state: session.telegram.getState() }));
    ws.send(JSON.stringify({ type: 'connector:state', state: session.whatsapp.getState() }));
  }

  getStates(workspaceId: string): Record<PlatformId, ConnectorState> {
    const session = this.getOrCreateWorkspace(workspaceId);
    return {
      telegram: session.telegram.getState(),
      whatsapp: session.whatsapp.getState(),
    };
  }

  async lookupAll(
    workspaceId: string,
    phone: NormalizedPhone,
    lookupId: string,
    platforms: PlatformId[] = ['telegram', 'whatsapp']
  ): Promise<LookupProfile[]> {
    const session = this.getOrCreateWorkspace(workspaceId);
    const emit = (event: ServerEvent) => {
      const payload = JSON.stringify(event);
      for (const ws of session.sockets) {
        if (ws.readyState === ws.OPEN) {
          ws.send(payload);
        }
      }
    };

    const tasks = platforms.map(async (platform) => {
      const connector = platform === 'telegram' ? session.telegram : session.whatsapp;
      const result = await connector.lookup(phone);
      emit({ type: 'lookup:result', lookupId, result });
      return result;
    });

    const results = await Promise.all(tasks);
    emit({ type: 'lookup:complete', lookupId });
    return results;
  }

  async disconnectAll(workspaceId: string): Promise<void> {
    const session = this.workspaces.get(workspaceId);
    if (!session) return;
    await Promise.all([session.telegram.disconnect(), session.whatsapp.disconnect()]);
  }
}
