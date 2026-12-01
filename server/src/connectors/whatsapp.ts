import fs from 'node:fs/promises';
import path from 'node:path';
import { Boom } from '@hapi/boom';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  type Contact,
  type WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { config } from '../config.js';
import type { NormalizedPhone } from '../phone/normalize.js';
import { maskPhone } from '../security/workspace.js';
import type { ConnectorState, LookupProfile, ProviderConnector } from './types.js';

type StateListener = (state: ConnectorState) => void;

/**
 * Manages a single workspace's WhatsApp Web Multi-Device session via Baileys.
 * Auth keys are stored ephemerally per workspace and wiped completely on disconnect.
 */
export class WhatsAppConnector implements ProviderConnector {
  readonly platform = 'whatsapp' as const;

  private readonly workspaceId: string;
  private readonly authDir: string;
  private readonly onStateChange: StateListener;
  private readonly logger = pino({ level: 'silent' });
  private readonly contactCache = new Map<string, Contact>();

  private sock: WASocket | null = null;
  private manualDisconnect = false;
  private state: ConnectorState = {
    platform: 'whatsapp',
    status: 'disconnected',
    updatedAt: new Date().toISOString(),
  };

  constructor(workspaceId: string, onStateChange: StateListener) {
    this.workspaceId = workspaceId;
    this.authDir = path.join(config.sessionStorageDir, workspaceId, 'whatsapp');
    this.onStateChange = onStateChange;
  }

  getState(): ConnectorState {
    return { ...this.state };
  }

  private setState(partial: Omit<ConnectorState, 'platform' | 'updatedAt'>): void {
    this.state = {
      platform: 'whatsapp',
      ...partial,
      updatedAt: new Date().toISOString(),
    };
    this.onStateChange(this.getState());
  }

  async startQrPairing(): Promise<ConnectorState> {
    await this.teardownSocket();
    this.manualDisconnect = false;

    this.setState({
      status: 'connecting',
      message: 'Starting WhatsApp Multi-Device session...',
    });

    await fs.mkdir(this.authDir, { recursive: true });
    await this.openSocket();
    return this.getState();
  }

  private async openSocket(): Promise<void> {
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth: state,
      logger: this.logger,
      browser: Browsers.macOS('NexaID Web'),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });

    this.sock = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('contacts.upsert', (contacts) => {
      for (const c of contacts) {
        if (c.id) this.contactCache.set(c.id, c);
      }
    });

    sock.ev.on('contacts.update', (updates) => {
      for (const u of updates) {
        if (!u.id) continue;
        const prev = this.contactCache.get(u.id);
        this.contactCache.set(u.id, { ...(prev ?? { id: u.id }), ...u });
      }
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          const qrDataUrl = await QRCode.toDataURL(qr, { width: 260, margin: 2 });
          this.setState({
            status: 'pending_qr',
            qrDataUrl,
            message: 'Scan this QR code in WhatsApp > Linked Devices > Link a Device.',
          });
        } catch (err) {
          this.setState({
            status: 'error',
            message: err instanceof Error ? err.message : 'Failed to render WhatsApp QR code.',
          });
        }
      }

      if (connection === 'open') {
        const rawId = sock.user?.id ?? '';
        const phoneDigits = rawId.split(':')[0]?.split('@')[0];
        const masked = phoneDigits ? maskPhone(`+${phoneDigits}`) : undefined;
        const accountLabel = sock.user?.name?.trim() || (masked ? `WhatsApp (${masked})` : 'WhatsApp User');

        this.setState({
          status: 'connected',
          accountLabel,
          phoneMasked: masked,
          message: 'Connected to WhatsApp.',
        });
      }

      if (connection === 'close') {
        const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;

        if (this.manualDisconnect || loggedOut) {
          await this.wipeAuthDirectory();
          this.sock = null;
          this.contactCache.clear();
          this.setState({
            status: 'disconnected',
            message: loggedOut
              ? 'WhatsApp session logged out from device.'
              : 'WhatsApp session disconnected.',
          });
          return;
        }

        // Reconnect automatically on transient socket interruptions (e.g., stream restart after QR scan)
        this.setState({
          status: 'connecting',
          message: 'Reconnecting WhatsApp session...',
        });
        setTimeout(() => {
          if (!this.manualDisconnect) {
            void this.openSocket().catch((err) => {
              this.setState({
                status: 'error',
                message: err instanceof Error ? err.message : 'WhatsApp reconnection failed.',
              });
            });
          }
        }, 1200);
      }
    });
  }

  async lookup(phone: NormalizedPhone): Promise<LookupProfile> {
    const fetchedAt = new Date().toISOString();

    if (!this.sock || this.state.status !== 'connected') {
      return {
        platform: 'whatsapp',
        found: false,
        status: 'not_connected',
        note: 'Connect your WhatsApp account via QR code first.',
        fetchedAt,
      };
    }

    try {
      const results = await this.sock.onWhatsApp(phone.digits);
      const match = results?.[0];

      if (!match || !match.exists) {
        return {
          platform: 'whatsapp',
          found: false,
          status: 'not_found',
          note: 'This phone number is not registered on WhatsApp.',
          fetchedAt,
        };
      }

      const jid = match.jid;
      const cachedContact = this.contactCache.get(jid);

      // Fetch profile picture in memory to avoid exposing external CDN URLs directly to browser
      let avatarDataUrl: string | undefined;
      try {
        const picUrl = await this.sock.profilePictureUrl(jid, 'image');
        if (picUrl) {
          const response = await fetch(picUrl);
          if (response.ok) {
            const arrayBuffer = await response.arrayBuffer();
            const contentType = response.headers.get('content-type') || 'image/jpeg';
            avatarDataUrl = `data:${contentType};base64,${Buffer.from(arrayBuffer).toString('base64')}`;
          }
        }
      } catch {
        // Picture may be hidden by user privacy settings
      }

      // Fetch About/Status text
      let bio: string | undefined;
      let statusUpdatedAt: string | undefined;
      try {
        const statusList = await this.sock.fetchStatus(jid);
        const entry = statusList?.[0];
        const statusObj = entry?.status as { status?: string | null; setAt?: Date } | undefined;
        if (statusObj?.status) {
          bio = statusObj.status;
          if (statusObj.setAt instanceof Date && statusObj.setAt.getTime() > 0) {
            statusUpdatedAt = `About updated ${statusObj.setAt.toLocaleDateString()}`;
          }
        }
      } catch {
        // About/Status may be hidden by user privacy settings
      }

      // Check whether the number is a WhatsApp Business account
      let businessDetails: LookupProfile['businessDetails'];
      let isBusiness = false;
      try {
        const biz = await this.sock.getBusinessProfile(jid);
        if (biz) {
          isBusiness = true;
          businessDetails = {
            category: biz.category || undefined,
            description: biz.description || undefined,
            website: biz.website?.[0] || undefined,
            address: biz.address || undefined,
          };
        }
      } catch {
        // Not a business profile or unavailable
      }

      const displayName =
        cachedContact?.verifiedName ||
        cachedContact?.notify ||
        cachedContact?.name ||
        phone.international;

      return {
        platform: 'whatsapp',
        found: true,
        status: 'found',
        displayName,
        userId: jid,
        bio: bio ?? businessDetails?.description,
        avatarDataUrl,
        phone: phone.e164,
        lastSeen: statusUpdatedAt,
        isBusiness,
        isVerified: Boolean(cachedContact?.verifiedName),
        businessDetails,
        note:
          !cachedContact?.notify && !cachedContact?.verifiedName
            ? 'WhatsApp only exposes display names for synced contacts or Business accounts.'
            : undefined,
        fetchedAt,
      };
    } catch (err) {
      return {
        platform: 'whatsapp',
        found: false,
        status: 'error',
        note: err instanceof Error ? err.message : 'WhatsApp lookup failed.',
        fetchedAt,
      };
    }
  }

  private async teardownSocket(): Promise<void> {
    this.manualDisconnect = true;
    if (this.sock) {
      try {
        this.sock.end(undefined);
      } catch {
        // Ignore socket teardown errors
      }
      this.sock = null;
    }
  }

  private async wipeAuthDirectory(): Promise<void> {
    try {
      await fs.rm(this.authDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors if folder does not exist
    }
  }

  async disconnect(): Promise<void> {
    this.manualDisconnect = true;
    if (this.sock && this.state.status === 'connected') {
      try {
        await this.sock.logout();
      } catch {
        // Still tear down local session if remote logout fails
      }
    }
    await this.teardownSocket();
    await this.wipeAuthDirectory();
    this.contactCache.clear();
    this.setState({
      status: 'disconnected',
      message: 'WhatsApp session disconnected and wiped.',
    });
  }
}
