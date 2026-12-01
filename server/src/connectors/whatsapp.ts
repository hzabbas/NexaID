import fs from 'node:fs/promises';
import path from 'node:path';
import { Boom } from '@hapi/boom';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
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
import { withTimeout } from '../lib/async.js';

type StateListener = (state: ConnectorState) => void;

/** `qr` renders a scannable code, `phone` requests an 8-digit link code instead. */
export type WhatsAppPairingMode = 'qr' | 'phone';

const MAX_RECONNECT_ATTEMPTS = 4;
const RECONNECT_BACKOFF_MS = [1_000, 2_500, 5_000, 8_000];
const PAIRING_TIMEOUT_MS = 60_000;
const VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const VERSION_LOOKUP_TIMEOUT_MS = 4_000;
const LOOKUP_TIMEOUT_MS = 20_000;
const AVATAR_TIMEOUT_MS = 6_000;
const MAX_AVATAR_BYTES = 4 * 1024 * 1024;
const MAX_CONTACT_CACHE = 4_000;

let versionCache: { version: [number, number, number]; fetchedAt: number } | null = null;
let versionCacheLoaded = false;

function describeError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return typeof error === 'string' ? error : 'Unknown WhatsApp error.';
}

/** WhatsApp displays link codes as XXXX-XXXX. */
function formatPairingCode(code: string): string {
  const clean = code.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}

const versionCacheFile = path.join(config.sessionStorageDir, 'wa-version.json');

async function loadCachedVersion(): Promise<void> {
  if (versionCacheLoaded) return;
  versionCacheLoaded = true;
  try {
    const raw = JSON.parse(await fs.readFile(versionCacheFile, 'utf8')) as {
      version?: unknown;
      fetchedAt?: unknown;
    };
    if (
      Array.isArray(raw.version) &&
      raw.version.length === 3 &&
      raw.version.every((part) => typeof part === 'number') &&
      typeof raw.fetchedAt === 'number'
    ) {
      versionCache = { version: raw.version as [number, number, number], fetchedAt: raw.fetchedAt };
    }
  } catch {
    // No cached version yet
  }
}

async function persistVersion(): Promise<void> {
  if (!versionCache) return;
  try {
    await fs.mkdir(config.sessionStorageDir, { recursive: true });
    await fs.writeFile(versionCacheFile, JSON.stringify(versionCache), 'utf8');
  } catch {
    // A failed cache write only costs one extra lookup later
  }
}

/**
 * WhatsApp rejects sockets that announce a stale protocol version, so a fresh version is
 * required before connecting. It is cached in memory and on disk to keep later starts fast
 * and to keep working when the version endpoint is temporarily unreachable.
 */
async function resolveWaVersion(): Promise<[number, number, number] | undefined> {
  await loadCachedVersion();

  if (versionCache && Date.now() - versionCache.fetchedAt < VERSION_CACHE_TTL_MS) {
    return versionCache.version;
  }

  try {
    const { version } = await withTimeout(
      fetchLatestWaWebVersion({ signal: AbortSignal.timeout(VERSION_LOOKUP_TIMEOUT_MS) }),
      VERSION_LOOKUP_TIMEOUT_MS + 500,
      'WhatsApp Web version lookup'
    );
    if (Array.isArray(version) && version.length === 3) {
      versionCache = { version, fetchedAt: Date.now() };
      void persistVersion();
      return version;
    }
  } catch {
    // Fall back to the Baileys lookup below
  }

  try {
    const { version } = await withTimeout(
      fetchLatestBaileysVersion(),
      VERSION_LOOKUP_TIMEOUT_MS,
      'Baileys version lookup'
    );
    if (Array.isArray(version) && version.length === 3) {
      versionCache = { version, fetchedAt: Date.now() };
      void persistVersion();
      return version;
    }
  } catch {
    // Offline: reuse a stale cached version, or let Baileys use its bundled default
  }

  return versionCache?.version;
}

function invalidateWaVersion(): void {
  versionCache = null;
  void fs.rm(versionCacheFile, { force: true }).catch(() => undefined);
}

/**
 * Manages a single workspace's WhatsApp Web Multi-Device session via Baileys.
 * Auth keys are stored per workspace and wiped completely on disconnect.
 */
export class WhatsAppConnector implements ProviderConnector {
  readonly platform = 'whatsapp' as const;

  private readonly workspaceId: string;
  private readonly authDir: string;
  private readonly onStateChange: StateListener;
  private readonly logger = pino({ level: 'silent' });
  private readonly contactCache = new Map<string, Contact>();

  private sock: WASocket | null = null;
  private sessionGeneration = 0;
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pairingTimer: NodeJS.Timeout | null = null;
  private pairingMode: WhatsAppPairingMode = 'qr';
  private pairingPhone: string | null = null;
  private pairingCodeRequested = false;
  private linked = false;
  private restoreStarted = false;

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

  /**
   * Restores a previously saved WhatsApp session instead of forcing users to always
   * re-pair. If a valid session exists, the connector immediately transitions to connecting
   * or connected without any user action. The method intentionally does not block.
   */
  async resume(): Promise<void> {
    if (this.restoreStarted || this.state.status === 'connected') {
      return;
    }

    try {
      const credsFile = path.join(this.authDir, 'creds.json');
      let registered = false;
      try {
        const credsRaw = await fs.readFile(credsFile, 'utf8');
        const creds = JSON.parse(credsRaw);
        registered = creds?.registered === true;
      } catch {
        // No existing session
        return;
      }

      if (!registered) return;

      const generation = this.sessionGeneration;
      this.setState({
        status: 'connecting',
        message: 'Restoring your WhatsApp session...',
      });

      void this.openSocket(generation).catch((err) => {
        if (generation !== this.sessionGeneration) return;
        this.setState({
          status: 'error',
          message: `Could not restore WhatsApp session: ${err instanceof Error ? err.message : 'Unknown error'}`,
        });
      });
    } catch (err) {
      // Best-effort resume; don't surface an error if file access fails
    } finally {
      this.restoreStarted = true;
    }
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

  private clearPairingTimer(): void {
    if (this.pairingTimer) {
      clearTimeout(this.pairingTimer);
      this.pairingTimer = null;
    }
  }

  private armPairingTimer(generation: number): void {
    this.clearPairingTimer();
    this.pairingTimer = setTimeout(() => {
      this.pairingTimer = null;
      if (generation !== this.sessionGeneration) return;
      if (this.state.status === 'pending_qr' || this.state.status === 'pending_pair_code') return;
      if (this.state.status === 'connected') return;
      this.setState({
        status: 'error',
        message:
          'WhatsApp did not answer the pairing request. Check your internet connection (a VPN may be required) and try again.',
      });
    }, PAIRING_TIMEOUT_MS);
  }

  /** Starts a fresh WhatsApp linking attempt. Resolves immediately with the initial state. */
  async startPairing(
    mode: WhatsAppPairingMode,
    phoneDigits?: string
  ): Promise<ConnectorState> {
    await this.teardownSocket();
    await this.wipeAuthDirectory();

    this.reconnectAttempts = 0;
    this.linked = false;
    this.pairingCodeRequested = false;
    this.pairingMode = mode;
    this.pairingPhone = phoneDigits ?? null;

    const generation = this.sessionGeneration;
    this.setState({
      status: 'connecting',
      message:
        mode === 'phone'
          ? 'Requesting a WhatsApp link code...'
          : 'Starting WhatsApp Multi-Device session...',
      ...(mode === 'phone' && phoneDigits ? { phoneMasked: maskPhone(`+${phoneDigits}`) } : {}),
    });

    try {
      await fs.mkdir(this.authDir, { recursive: true });
    } catch (err) {
      this.setState({
        status: 'error',
        message: `Unable to create the WhatsApp session folder: ${describeError(err)}`,
      });
      return this.getState();
    }

    if (generation !== this.sessionGeneration) return this.getState();

    this.armPairingTimer(generation);
    // Socket start-up runs in the background so the HTTP request always returns fast.
    void this.openSocket(generation).catch((err) => {
      if (generation !== this.sessionGeneration) return;
      this.clearPairingTimer();
      this.setState({
        status: 'error',
        message: `WhatsApp engine failed to start: ${describeError(err)}`,
      });
    });

    return this.getState();
  }

  private async openSocket(generation: number): Promise<void> {
    if (generation !== this.sessionGeneration) return;

    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    if (generation !== this.sessionGeneration) return;

    const version = await resolveWaVersion();
    if (generation !== this.sessionGeneration) return;

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: this.logger,
      browser: Browsers.ubuntu('Chrome'),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      fireInitQueries: false,
      emitOwnEvents: false,
      connectTimeoutMs: 30_000,
      defaultQueryTimeoutMs: 20_000,
      retryRequestDelayMs: 300,
      qrTimeout: 60_000,
      getMessage: async () => undefined,
      cachedGroupMetadata: async () => undefined,
    });

    this.sock = sock;

    sock.ev.on('creds.update', () => {
      if (generation !== this.sessionGeneration) return;
      void saveCreds().catch(() => undefined);
    });

    sock.ev.on('contacts.upsert', (contacts) => {
      if (generation !== this.sessionGeneration) return;
      for (const contact of contacts) {
        this.rememberContact(contact);
      }
    });

    sock.ev.on('contacts.update', (updates) => {
      if (generation !== this.sessionGeneration) return;
      for (const update of updates) {
        if (!update.id) continue;
        const previous = this.contactCache.get(update.id);
        this.rememberContact({ ...(previous ?? { id: update.id }), ...update });
      }
    });

    sock.ev.on('connection.update', (update) => {
      void this.handleConnectionUpdate(generation, sock, update);
    });

    if (
      this.pairingMode === 'phone' &&
      this.pairingPhone &&
      !this.pairingCodeRequested &&
      !sock.authState.creds.registered
    ) {
      this.pairingCodeRequested = true;
      void this.requestPairingCode(generation, sock, this.pairingPhone);
    }
  }

  private rememberContact(contact: Contact): void {
    if (!contact.id) return;
    this.contactCache.delete(contact.id);
    this.contactCache.set(contact.id, contact);
    if (this.contactCache.size > MAX_CONTACT_CACHE) {
      const oldest = this.contactCache.keys().next();
      if (!oldest.done) this.contactCache.delete(oldest.value);
    }
  }

  private async waitForSocketOpen(
    generation: number,
    sock: WASocket,
    timeoutMs: number
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (generation !== this.sessionGeneration) {
        throw new Error('Pairing was cancelled.');
      }
      if (sock.ws?.isOpen) return;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error('WhatsApp did not open a connection in time.');
  }

  private async requestPairingCode(
    generation: number,
    sock: WASocket,
    phoneDigits: string
  ): Promise<void> {
    try {
      // Baileys can only send the link-code IQ once the WebSocket handshake is done.
      await this.waitForSocketOpen(generation, sock, 20_000);
      if (generation !== this.sessionGeneration) return;

      const code = await withTimeout(
        sock.requestPairingCode(phoneDigits),
        30_000,
        'WhatsApp link code request'
      );
      if (generation !== this.sessionGeneration) return;

      this.clearPairingTimer();
      this.setState({
        status: 'pending_pair_code',
        pairingCode: formatPairingCode(code),
        phoneMasked: maskPhone(`+${phoneDigits}`),
        message:
          'Open WhatsApp > Linked devices > Link with phone number, then enter this code.',
      });
    } catch (err) {
      if (generation !== this.sessionGeneration) return;
      await this.teardownSocket();
      await this.wipeAuthDirectory();
      this.setState({
        status: 'error',
        message: `WhatsApp refused the link code request: ${describeError(err)}. Try again or scan the QR code instead.`,
      });
    }
  }

  private async handleConnectionUpdate(
    generation: number,
    sock: WASocket,
    update: {
      connection?: 'connecting' | 'open' | 'close';
      lastDisconnect?: { error?: Error };
      qr?: string;
    }
  ): Promise<void> {
    if (generation !== this.sessionGeneration) return;

    const { connection, lastDisconnect, qr } = update;

    if (qr && this.pairingMode === 'qr') {
      this.reconnectAttempts = 0;
      try {
        const qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
        if (generation !== this.sessionGeneration) return;
        this.clearPairingTimer();
        this.setState({
          status: 'pending_qr',
          qrDataUrl,
          message: 'Scan this QR code in WhatsApp > Linked devices > Link a device.',
        });
      } catch (err) {
        this.setState({
          status: 'error',
          message: `Unable to render the WhatsApp QR code: ${describeError(err)}`,
        });
      }
    }

    if (connection === 'open') {
      this.reconnectAttempts = 0;
      this.linked = true;
      this.clearPairingTimer();

      const rawId = sock.user?.id ?? '';
      const phoneDigits = rawId.split(':')[0]?.split('@')[0];
      const masked = phoneDigits ? maskPhone(`+${phoneDigits}`) : undefined;
      const accountLabel =
        sock.user?.name?.trim() || (masked ? `WhatsApp (${masked})` : 'WhatsApp User');

      this.setState({
        status: 'connected',
        accountLabel,
        phoneMasked: masked,
        message: 'Connected to WhatsApp.',
      });
    }

    if (connection === 'close') {
      const boomError = lastDisconnect?.error as Boom | undefined;
      const statusCode = boomError?.output?.statusCode;
      const errorMessage = boomError?.message;

      const loggedOut = statusCode === DisconnectReason.loggedOut;
      const unusableSession =
        statusCode === DisconnectReason.badSession ||
        statusCode === DisconnectReason.multideviceMismatch ||
        statusCode === 405;

      if (loggedOut) {
        const wasLinked = this.linked;
        await this.wipeAuthDirectory();
        this.sock = null;
        this.linked = false;
        this.contactCache.clear();
        this.setState({
          status: 'disconnected',
          message: wasLinked
            ? 'WhatsApp session was logged out from the phone.'
            : 'WhatsApp closed the pairing attempt. Check that the number is registered on WhatsApp, then try again.',
        });
        return;
      }

      if (unusableSession) {
        await this.wipeAuthDirectory();
        this.sock = null;
        this.linked = false;
        this.contactCache.clear();
        // The protocol version is likely stale; refresh it for the next attempt.
        invalidateWaVersion();
        this.setState({
          status: 'error',
          message: errorMessage
            ? `WhatsApp rejected this session (${statusCode}): ${errorMessage}. Start a new pairing attempt.`
            : `WhatsApp rejected this session (${statusCode}). Start a new pairing attempt.`,
        });
        return;
      }

      const restartRequired = statusCode === DisconnectReason.restartRequired;

      // A pairing attempt that closes before the account is linked cannot be repaired by
      // reconnecting; wipe it and surface a clear failure instead of looping.
      if (!this.linked && !restartRequired) {
        await this.wipeAuthDirectory();
        this.sock = null;
        this.contactCache.clear();
        this.setState({
          status: 'error',
          message: `WhatsApp closed the pairing attempt${
            errorMessage ? ` (${errorMessage})` : ''
          }. Check the number and try again, or scan the QR code instead.`,
        });
        return;
      }

      if (!restartRequired) {
        this.reconnectAttempts += 1;
      }

      if (this.reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
        this.sock = null;
        this.setState({
          status: 'error',
          message: errorMessage
            ? `Unable to keep the WhatsApp connection alive (${errorMessage}). Start a new pairing attempt.`
            : 'Unable to reach WhatsApp after several attempts. Start a new pairing attempt.',
        });
        return;
      }

      const delay = restartRequired
        ? 300
        : RECONNECT_BACKOFF_MS[Math.min(this.reconnectAttempts - 1, RECONNECT_BACKOFF_MS.length - 1)];

      this.setState({
        status: 'connecting',
        message: restartRequired
          ? 'Finishing WhatsApp device linking...'
          : `Reconnecting to WhatsApp (${this.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})...`,
      });

      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        if (generation !== this.sessionGeneration) return;
        void this.openSocket(generation).catch((err) => {
          if (generation !== this.sessionGeneration) return;
          this.setState({
            status: 'error',
            message: `WhatsApp reconnection failed: ${describeError(err)}`,
          });
        });
      }, delay);
    }
  }

  async lookup(phone: NormalizedPhone): Promise<LookupProfile> {
    const fetchedAt = new Date().toISOString();

    if (!this.sock || this.state.status !== 'connected') {
      return {
        platform: 'whatsapp',
        found: false,
        status: 'not_connected',
        note: 'Connect your WhatsApp account first.',
        fetchedAt,
      };
    }

    const sock = this.sock;

    try {
      const results = await withTimeout(
        sock.onWhatsApp(phone.digits),
        LOOKUP_TIMEOUT_MS,
        'WhatsApp number lookup'
      );
      const match = results?.[0];

      if (!match?.exists) {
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

      const avatarDataUrl = await this.fetchAvatar(sock, jid);
      const { bio, statusUpdatedAt } = await this.fetchAbout(sock, jid);
      const business = await this.fetchBusiness(sock, jid);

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
        bio: bio ?? business?.description,
        avatarDataUrl,
        phone: phone.e164,
        lastSeen: statusUpdatedAt,
        isBusiness: Boolean(business),
        isVerified: Boolean(cachedContact?.verifiedName),
        businessDetails: business,
        note:
          !cachedContact?.notify && !cachedContact?.verifiedName
            ? 'WhatsApp only exposes display names for saved contacts or Business accounts.'
            : undefined,
        fetchedAt,
      };
    } catch (err) {
      return {
        platform: 'whatsapp',
        found: false,
        status: 'error',
        note: describeError(err),
        fetchedAt,
      };
    }
  }

  private async fetchAvatar(sock: WASocket, jid: string): Promise<string | undefined> {
    try {
      let pictureUrl = await withTimeout(
        sock.profilePictureUrl(jid, 'image').catch(() => undefined),
        AVATAR_TIMEOUT_MS,
        'WhatsApp profile picture lookup'
      );
      if (!pictureUrl) {
        pictureUrl = await withTimeout(
          sock.profilePictureUrl(jid, 'preview').catch(() => undefined),
          AVATAR_TIMEOUT_MS,
          'WhatsApp profile picture lookup'
        );
      }
      if (!pictureUrl) return undefined;

      const response = await fetch(pictureUrl, { signal: AbortSignal.timeout(AVATAR_TIMEOUT_MS) });
      if (!response.ok) return undefined;

      const declaredSize = Number(response.headers.get('content-length') ?? '0');
      if (declaredSize > MAX_AVATAR_BYTES) return undefined;

      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.byteLength > MAX_AVATAR_BYTES) return undefined;

      const contentType = response.headers.get('content-type') || 'image/jpeg';
      return `data:${contentType};base64,${buffer.toString('base64')}`;
    } catch {
      // Pictures are often hidden by privacy settings; a missing avatar is not an error.
      return undefined;
    }
  }

  private async fetchAbout(
    sock: WASocket,
    jid: string
  ): Promise<{ bio?: string; statusUpdatedAt?: string }> {
    try {
      const statusList = await withTimeout(
        sock.fetchStatus(jid),
        AVATAR_TIMEOUT_MS,
        'WhatsApp about lookup'
      );
      const entry = statusList?.[0];
      const status = entry?.status as { status?: string | null; setAt?: Date } | undefined;
      if (!status?.status) return {};

      return {
        bio: status.status,
        statusUpdatedAt:
          status.setAt instanceof Date && status.setAt.getTime() > 0
            ? `About updated ${status.setAt.toLocaleDateString()}`
            : undefined,
      };
    } catch {
      return {};
    }
  }

  private async fetchBusiness(
    sock: WASocket,
    jid: string
  ): Promise<LookupProfile['businessDetails']> {
    try {
      const business = await withTimeout(
        sock.getBusinessProfile(jid),
        AVATAR_TIMEOUT_MS,
        'WhatsApp business profile lookup'
      );
      if (!business) return undefined;
      return {
        category: business.category || undefined,
        description: business.description || undefined,
        website: business.website?.[0] || undefined,
        address: business.address || undefined,
      };
    } catch {
      return undefined;
    }
  }

  private async teardownSocket(): Promise<void> {
    this.sessionGeneration += 1;
    this.clearPairingTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sock) {
      const sock = this.sock;
      this.sock = null;
      try {
        sock.end(undefined);
      } catch {
        // Ignore socket teardown errors
      }
    }
  }

  private async wipeAuthDirectory(): Promise<void> {
    try {
      await fs.rm(this.authDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors if the folder does not exist
    }
  }

  async disconnect(): Promise<void> {
    const activeSock = this.sock;
    const wasLinked = this.linked || this.state.status === 'connected';
    await this.teardownSocket();

    if (activeSock && wasLinked) {
      try {
        await withTimeout(activeSock.logout(), 8_000, 'WhatsApp logout');
      } catch {
        // Local session is wiped below even when the remote logout fails
      }
    }

    await this.wipeAuthDirectory();
    this.contactCache.clear();
    this.linked = false;
    this.reconnectAttempts = 0;
    this.setState({
      status: 'disconnected',
      message: 'WhatsApp session disconnected and wiped.',
    });
  }
}
