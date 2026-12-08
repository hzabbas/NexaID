import fs from 'node:fs/promises';
import path from 'node:path';
import type { WebSocket } from 'ws';
import { config } from '../config.js';
import { withTimeout } from '../lib/async.js';
import type { NormalizedPhone } from '../phone/normalize.js';
import type { BaleConnector } from './bale.js';
import type { RubikaConnector } from './rubika.js';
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
  bale: BaleConnector | null;
  rubika: RubikaConnector | null;
  readonly sockets: Set<WebSocket>;
  lastActiveAt: number;
}

const MAX_IDLE_MS = 2 * 60 * 60 * 1000;
const PLATFORM_LOOKUP_TIMEOUT_MS = 40_000;
/** Long enough that the HTTP bootstrap response is on the wire before the chunk loads. */
const RESTORE_DELAY_MS = 1_500;

/**
 * Stable timestamp for "never touched" states. Using the process start time (instead of
 * `Date.now()` on every call) keeps default states comparable, so a client can always tell a
 * real transition from a placeholder.
 */
const PROCESS_STARTED_AT = new Date().toISOString();

function defaultState(platform: PlatformId): ConnectorState {
  return {
    platform,
    status: 'disconnected',
    updatedAt: PROCESS_STARTED_AT,
    revision: 0,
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
      bale: null,
      rubika: null,
      sockets: new Set<WebSocket>(),
      lastActiveAt: Date.now(),
    };

    this.workspaces.set(workspaceId, session);
    // Deferred so the first paint is never blocked by loading the connector chunks, and
    // skipped entirely when this workspace has no saved session to restore.
    scheduleRestore(() => this.restoreSessions(session));
    return session;
  }

  async getTelegram(workspaceId: string): Promise<TelegramConnector> {
    const session = this.getOrCreateWorkspace(workspaceId);
    if (!session.telegram) {
      try {
        const { TelegramConnector: TelegramConnectorClass } = await import('./telegram.js');
        session.telegram = new TelegramConnectorClass(workspaceId, (state) =>
          this.emitToWorkspace(session, { type: 'connector:state', state })
        );
      } catch (err) {
        throw new Error(
          `Telegram engine could not be loaded: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      void session.telegram.resume().catch(() => undefined);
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
      // Resume is idempotent and never touches an in-flight pairing, so it is safe to call
      // right after construction.
      void session.whatsapp.resume().catch(() => undefined);
    }
    return session.whatsapp;
  }

  async getBale(workspaceId: string): Promise<BaleConnector> {
    const session = this.getOrCreateWorkspace(workspaceId);
    if (!session.bale) {
      try {
        const { BaleConnector: BaleConnectorClass } = await import('./bale.js');
        session.bale = new BaleConnectorClass(workspaceId, (state) =>
          this.emitToWorkspace(session, { type: 'connector:state', state })
        );
      } catch (err) {
        throw new Error(
          `Bale engine could not be loaded: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      void session.bale.resume().catch(() => undefined);
    }
    return session.bale;
  }

  async getRubika(workspaceId: string): Promise<RubikaConnector> {
    const session = this.getOrCreateWorkspace(workspaceId);
    if (!session.rubika) {
      try {
        const { RubikaConnector: RubikaConnectorClass } = await import('./rubika.js');
        session.rubika = new RubikaConnectorClass(workspaceId, (state) =>
          this.emitToWorkspace(session, { type: 'connector:state', state })
        );
      } catch (err) {
        throw new Error(
          `Rubika engine could not be loaded: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      void session.rubika.resume().catch(() => undefined);
    }
    return session.rubika;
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
    ws.send(JSON.stringify({ type: 'connector:state', state: states.bale }));
    ws.send(JSON.stringify({ type: 'connector:state', state: states.rubika }));
  }

  getStates(workspaceId: string): Record<PlatformId, ConnectorState> {
    const session = this.getOrCreateWorkspace(workspaceId);
    return {
      telegram: session.telegram ? session.telegram.getState() : defaultState('telegram'),
      whatsapp: session.whatsapp ? session.whatsapp.getState() : defaultState('whatsapp'),
      bale: session.bale ? session.bale.getState() : defaultState('bale'),
      rubika: session.rubika ? session.rubika.getState() : defaultState('rubika'),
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
            : platform === 'whatsapp'
              ? await this.getWhatsApp(workspaceId)
              : platform === 'bale'
                ? await this.getBale(workspaceId)
                : await this.getRubika(workspaceId);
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

  /** Restores any messenger session this workspace had saved before the engine (re)started. */
  private async restoreSessions(session: WorkspaceSession): Promise<void> {
    await this.restoreTelegramSession(session);
    await this.restoreWhatsAppSession(session);
    await this.restoreBaleSession(session);
    await this.restoreRubikaSession(session);
  }

  private async restoreTelegramSession(session: WorkspaceSession): Promise<void> {
    if (session.telegram) {
      void session.telegram.resume().catch(() => undefined);
      return;
    }

    try {
      await fs.access(
        path.join(config.sessionStorageDir, session.workspaceId, 'telegram', 'session.json')
      );
    } catch {
      return;
    }

    try {
      await this.getTelegram(session.workspaceId);
    } catch {
      // A failed restore must never break workspace bootstrap
    }
  }

  /**
   * Restores a previously saved WhatsApp session so users do not have to re-link every time the
   * app starts. Loading the Baileys chunk is only worth it when credentials actually exist on
   * disk, so the filesystem is checked first.
   */
  private async restoreWhatsAppSession(session: WorkspaceSession): Promise<void> {
    if (session.whatsapp) {
      void session.whatsapp.resume().catch(() => undefined);
      return;
    }

    try {
      await fs.access(path.join(config.sessionStorageDir, session.workspaceId, 'whatsapp', 'creds.json'));
    } catch {
      return;
    }

    try {
      const connector = await this.getWhatsApp(session.workspaceId);
      await connector.resume();
    } catch {
      // A failed restore must never break workspace bootstrap
    }
  }

  /** Restores a linked Bale account from its encrypted session file. */
  private async restoreBaleSession(session: WorkspaceSession): Promise<void> {
    if (session.bale) {
      void session.bale.resume().catch(() => undefined);
      return;
    }

    try {
      await fs.access(path.join(config.sessionStorageDir, session.workspaceId, 'bale', 'session.enc'));
    } catch {
      return;
    }

    try {
      const connector = await this.getBale(session.workspaceId);
      await connector.resume();
    } catch {
      // A failed restore must never break workspace bootstrap
    }
  }

  /** Restores a linked Rubika account from its encrypted session file. */
  private async restoreRubikaSession(session: WorkspaceSession): Promise<void> {
    if (session.rubika) {
      void session.rubika.resume().catch(() => undefined);
      return;
    }

    try {
      await fs.access(
        path.join(config.sessionStorageDir, session.workspaceId, 'rubika', 'session.enc')
      );
    } catch {
      return;
    }

    try {
      const connector = await this.getRubika(session.workspaceId);
      await connector.resume();
    } catch {
      // A failed restore must never break workspace bootstrap
    }
  }

  async disconnectAll(workspaceId: string): Promise<void> {
    const session = this.workspaces.get(workspaceId);
    if (!session) return;
    await Promise.all([
      session.telegram ? session.telegram.disconnect() : Promise.resolve(),
      session.whatsapp ? session.whatsapp.disconnect() : Promise.resolve(),
      session.bale ? session.bale.disconnect() : Promise.resolve(),
      session.rubika ? session.rubika.disconnect() : Promise.resolve(),
    ]);
  }

  /**
   * Transport-only stop for process shutdown: closes every connector's connection (and waits
   * for pending credential writes) without logging anyone out or deleting session files. The
   * opposite of `disconnectAll`, which is the explicit user "sign out everywhere" action.
   */
  async shutdown(): Promise<void> {
    const stops: Promise<void>[] = [];
    for (const session of this.workspaces.values()) {
      if (session.telegram) stops.push(session.telegram.shutdown().catch(() => undefined));
      if (session.whatsapp) stops.push(session.whatsapp.shutdown().catch(() => undefined));
      if (session.bale) stops.push(session.bale.shutdown().catch(() => undefined));
      if (session.rubika) stops.push(session.rubika.shutdown().catch(() => undefined));
    }
    await Promise.all(stops);
    this.workspaces.clear();
  }

  /**
   * Drops idle workspaces (no sockets, no recent activity) to keep memory flat.
   * Workspaces that still hold a live messenger session are kept: re-linking a device is a
   * visible, disruptive action for the user, so backgrounding the app must not trigger it.
   */
  async sweepIdleWorkspaces(now = Date.now(), maxIdleMs = MAX_IDLE_MS): Promise<number> {
    let removed = 0;
    for (const [workspaceId, session] of this.workspaces) {
      if (session.sockets.size > 0) continue;
      if (now - session.lastActiveAt < maxIdleMs) continue;

      const holdsLiveSession = [session.telegram, session.whatsapp, session.bale, session.rubika].some((connector) => {
        if (!connector) return false;
        const status = connector.getState().status;
        // `pending_*` covers an in-flight link (a code or QR on screen): dropping the workspace
        // here would abandon an attempt the user is still in the middle of.
        return (
          status === 'connected' ||
          status === 'connecting' ||
          status === 'pending_qr' ||
          status === 'pending_pair_code'
        );
      });
      if (holdsLiveSession) {
        session.lastActiveAt = now;
        continue;
      }

      this.workspaces.delete(workspaceId);
      removed += 1;
      try {
        await Promise.all([
          session.telegram ? session.telegram.disconnect() : Promise.resolve(),
          session.whatsapp ? session.whatsapp.disconnect() : Promise.resolve(),
          session.bale ? session.bale.disconnect() : Promise.resolve(),
          session.rubika ? session.rubika.disconnect() : Promise.resolve(),
        ]);
      } catch {
        // A failed connector teardown must not block the sweep
      }
    }
    return removed;
  }
}

/** Runs a restore task after the request that created the workspace has been answered. */
function scheduleRestore(task: () => Promise<void>): void {
  const timer = setTimeout(() => {
    void task().catch(() => undefined);
  }, RESTORE_DELAY_MS);
  // Never keep the embedded engine alive just to restore a session.
  timer.unref?.();
}
