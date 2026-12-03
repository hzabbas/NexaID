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
import { setCurrentWaVersion } from './waVersion.js';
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
/**
 * A pairing attempt is driven by a human who is about to type a code, so a flaky mobile
 * connection deserves a longer retry window than a background reconnect. The total wait stays
 * under PAIRING_TIMEOUT_MS so the attempt always ends with a clear error instead of spinning.
 */
const MAX_PAIRING_RECONNECT_ATTEMPTS = 4;
const RECONNECT_BACKOFF_MS = [1_000, 2_500, 5_000, 8_000];
/** Bounds a whole pairing attempt, including reconnects, so the dialog never hangs. */
const PAIRING_TIMEOUT_MS = 60_000;
/**
 * How long a link code stays usable. WhatsApp invalidates codes after about a minute, so a code
 * older than this is replaced on the next connect instead of being put back on screen.
 */
const PAIRING_CODE_TTL_MS = 60_000;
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

export interface PendingPairing {
  /** The raw 8-character code Baileys registered, as stored in `creds.pairingCode`. */
  code: string;
  /** Digits only, as stored in the intent file. */
  phone: string;
  issuedAt: number;
}

/**
 * Reads a phone pairing that was in progress when the engine stopped.
 *
 * `requestPairingCode` writes the code into `creds.pairingCode` and the pending registration into
 * `creds.me`; the intent file records that this was a *phone* pairing and when the code was
 * issued. Both halves are needed, and both expire: WhatsApp stops accepting a code after about a
 * minute, so an older one is useless and is discarded.
 */
export async function readPendingPairing(authDir: string): Promise<PendingPairing | null> {
  let intent: { mode?: unknown; phone?: unknown; issuedAt?: unknown };
  try {
    intent = JSON.parse(await fs.readFile(path.join(authDir, 'pairing-intent.json'), 'utf8'));
  } catch {
    return null;
  }

  const phone = typeof intent.phone === 'string' ? intent.phone : '';
  const issuedAt = typeof intent.issuedAt === 'number' ? intent.issuedAt : 0;
  if (intent.mode !== 'phone' || !phone || !issuedAt) return null;
  if (Date.now() - issuedAt >= PAIRING_CODE_TTL_MS) return null;

  try {
    const creds = JSON.parse(await fs.readFile(path.join(authDir, 'creds.json'), 'utf8'));
    const code = typeof creds?.pairingCode === 'string' ? creds.pairingCode.trim() : '';
    if (!code) return null;
    return { code, phone, issuedAt };
  } catch {
    return null;
  }
}

/**
 * What the connector should do when WhatsApp closes the socket.
 *
 * `logged_out` and `invalid_session` are the only cases where the stored credentials are
 * genuinely unusable, so they are the only cases that wipe them.
 */
export type DisconnectAction =
  | 'logged_out'
  | 'invalid_session'
  | 'forbidden'
  | 'blocked'
  | 'reconnect';

/**
 * Classifies a socket close.
 *
 * Only two conditions actually invalidate stored credentials: WhatsApp logged the device out,
 * or it rejected the session/device pairing. Everything else — including the close that follows
 * a *successful* pairing — is a transport-level drop that must be reconnected.
 *
 * That last case is the one this app used to get wrong. After the user types the link code,
 * WhatsApp confirms the link and immediately closes the socket so the client reconnects with the
 * new credentials. Baileys reports that close as `connectionClosed` (428), because it originates
 * from the WebSocket `close` event, and not as `restartRequired` (515). Treating every non-515
 * close during pairing as a failure wiped the credentials that had just been created and threw
 * the UI back to the phone-number form.
 *
 * 405 is WhatsApp's own `<failure reason="405">` stanza. It is not a session problem at all: the
 * server refused the connection outright, which in practice means the client version is too old
 * or the connecting IP is blocked (WhatsApp rejects most hosting/datacenter ranges). Wiping the
 * credentials and asking the user to try again just loops, so it gets its own action.
 */
export function classifyDisconnect(statusCode: number | undefined): DisconnectAction {
  if (statusCode === DisconnectReason.loggedOut) return 'logged_out';
  if (statusCode === DisconnectReason.badSession || statusCode === DisconnectReason.multideviceMismatch) {
    return 'invalid_session';
  }
  if (statusCode === DisconnectReason.forbidden) return 'forbidden';
  if (statusCode === 405) return 'blocked';

  return 'reconnect';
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
      setCurrentWaVersion(versionCache.version);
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
      setCurrentWaVersion(version);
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
      setCurrentWaVersion(version);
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
  setCurrentWaVersion(null);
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
  /** When the code currently on screen was issued, used to expire it instead of guessing. */
  private pairingCodeIssuedAt = 0;
  /** True from the moment a pairing attempt starts until it succeeds or fails for good. */
  private pairingActive = false;
  /** Set as soon as WhatsApp confirms the device link, before the socket is reopened. */
  private deviceRegistered = false;
  private linked = false;
  private restoreStarted = false;
  private revision = 0;

  private state: ConnectorState = {
    platform: 'whatsapp',
    status: 'disconnected',
    updatedAt: new Date().toISOString(),
    revision: 0,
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
    // Mark synchronously: callers fire this without awaiting, so a late second call would
    // otherwise start a second socket and could overwrite an in-flight pairing state.
    if (this.restoreStarted || this.pairingActive || this.linked) return;
    this.restoreStarted = true;

    if (this.state.status === 'connected') return;

    try {
      // A phone pairing interrupted by an engine restart must come back with the same code,
      // otherwise the user is left staring at a code that can no longer be accepted.
      if (await this.restorePairingIntent()) return;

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
      // A pairing may have started while the credentials were being read.
      if (this.pairingActive) return;

      const generation = this.sessionGeneration;
      this.deviceRegistered = true;
      this.setState({
        status: 'connecting',
        message: 'Restoring your WhatsApp session...',
      });

      void this.openSocket(generation).catch((err) => {
        if (generation !== this.sessionGeneration) return;
        this.setState({
          status: 'error',
          message: `Could not restore WhatsApp session: ${describeError(err)}`,
        });
      });
    } catch {
      // Best-effort resume; don't surface an error if file access fails
    }
  }

  getState(): ConnectorState {
    return { ...this.state };
  }

  private setState(partial: Omit<ConnectorState, 'platform' | 'updatedAt' | 'revision'>): void {
    this.revision += 1;
    this.state = {
      platform: 'whatsapp',
      ...partial,
      updatedAt: new Date().toISOString(),
      revision: this.revision,
    };
    this.onStateChange(this.getState());
  }

  private clearPairingTimer(): void {
    if (this.pairingTimer) {
      clearTimeout(this.pairingTimer);
      this.pairingTimer = null;
    }
  }

  private get pairingIntentFile(): string {
    return path.join(this.authDir, 'pairing-intent.json');
  }

  /**
   * True while a phone-number link is genuinely in progress and the code on screen still counts.
   *
   * `creds.me` and `creds.pairingCode` are the pending registration WhatsApp is waiting to
   * confirm, so they must survive a reconnect. They may only be discarded once the code has
   * expired or the attempt is over.
   */
  private hasPendingPhonePairing(): boolean {
    if (!this.pairingActive || this.pairingMode !== 'phone' || !this.pairingPhone) return false;
    if (!this.state.pairingCode) return false;
    return Date.now() - this.pairingCodeIssuedAt < PAIRING_CODE_TTL_MS;
  }

  /**
   * Remembers that a phone pairing is in progress, so an engine restart (watchdog, crash, process
   * reclaim) can put the same code back on screen instead of silently dropping the attempt.
   */
  private async savePairingIntent(): Promise<void> {
    if (this.pairingMode !== 'phone' || !this.pairingPhone) return;
    try {
      await fs.mkdir(this.authDir, { recursive: true });
      await fs.writeFile(
        this.pairingIntentFile,
        JSON.stringify({
          mode: 'phone',
          phone: this.pairingPhone,
          issuedAt: this.pairingCodeIssuedAt,
        }),
        'utf8'
      );
    } catch {
      // Losing the intent only costs the user one extra attempt after a restart
    }
  }

  private async clearPairingIntent(): Promise<void> {
    try {
      await fs.rm(this.pairingIntentFile, { force: true });
    } catch {
      // Nothing to remove
    }
  }

  /**
   * Re-opens a phone pairing that was interrupted by an engine restart.
   *
   * The code itself lives in `creds.pairingCode` and the pending registration in `creds.me`, both
   * written by Baileys, so the exact code the user was looking at can be restored as long as it
   * has not expired. Returns false when there is nothing (valid) to restore.
   */
  private async restorePairingIntent(): Promise<boolean> {
    const pending = await readPendingPairing(this.authDir);
    if (!pending) return false;

    const { code, phone, issuedAt } = pending;

    this.pairingActive = true;
    this.pairingMode = 'phone';
    this.pairingPhone = phone;
    this.pairingCodeRequested = true;
    this.pairingCodeIssuedAt = issuedAt;

    const generation = this.sessionGeneration;
    this.setState({
      status: 'pending_pair_code',
      pairingCode: formatPairingCode(code),
      phoneMasked: maskPhone(`+${phone}`),
      message: 'Open WhatsApp > Linked devices > Link with phone number, then enter this code.',
    });
    this.armPairingTimer(generation, {
      force: true,
      timeoutMs: Math.max(5_000, PAIRING_CODE_TTL_MS - (Date.now() - issuedAt)),
      expired: true,
    });

    void this.openSocket(generation).catch((err) => {
      if (generation !== this.sessionGeneration) return;
      this.setState({
        status: 'error',
        message: `Could not restore the WhatsApp pairing: ${describeError(err)}`,
      });
    });
    return true;
  }

  /**
   * Fails the attempt if WhatsApp never gets anywhere.
   *
   * `force` makes the timer fire even while a code is on screen. That is needed in two cases: a
   * code request failed on a socket that was already replaced (so no further close event will
   * arrive), and a code that is being kept across a reconnect has to end the attempt once it
   * expires instead of sitting there forever.
   */
  private armPairingTimer(
    generation: number,
    options: { force?: boolean; timeoutMs?: number; expired?: boolean } = {}
  ): void {
    const { force = false, timeoutMs = PAIRING_TIMEOUT_MS, expired = false } = options;
    this.clearPairingTimer();
    this.pairingTimer = setTimeout(() => {
      this.pairingTimer = null;
      if (generation !== this.sessionGeneration) return;
      if (!force && (this.state.status === 'pending_qr' || this.state.status === 'pending_pair_code')) {
        return;
      }
      if (this.state.status === 'connected') return;
      this.pairingActive = false;
      // The code is gone either way, so an engine restart must not try to restore it.
      void this.clearPairingIntent();
      this.setState({
        status: 'error',
        pairingCode: undefined,
        message: expired
          ? 'That link code expired. Tap Regenerate to get a new one.'
          : 'WhatsApp did not answer the pairing request. Check your internet connection (a VPN may be required) and try again.',
      });
    }, timeoutMs);
  }

  /** Starts a fresh WhatsApp linking attempt. Resolves immediately with the initial state. */
  async startPairing(
    mode: WhatsAppPairingMode,
    phoneDigits?: string
  ): Promise<ConnectorState> {
    await this.teardownSocket();
    await this.wipeAuthDirectory();

    this.restoreStarted = true;
    this.reconnectAttempts = 0;
    this.linked = false;
    this.deviceRegistered = false;
    this.pairingCodeRequested = false;
    this.pairingCodeIssuedAt = 0;
    this.pairingActive = true;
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
      this.pairingActive = false;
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
      this.pairingActive = false;
      void this.clearPairingIntent();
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

    // `requestPairingCode` stores the pending registration in `creds.me` and the code itself in
    // `creds.pairingCode`; the code is a *local* secret that WhatsApp only knows because that
    // same `companion_hello` IQ registered it. Baileys picks registration-vs-login purely from
    // `creds.me`, so clearing it during an active phone pairing turns the reconnect into a
    // brand-new registration and the code the user is typing stops matching anything - which is
    // exactly the "Couldn't link device" answer from WhatsApp.
    // A leftover identity is only cleared when no pairing is in flight (abandoned attempt,
    // crashed registration), where it would otherwise make the next connect try to log in.
    if (!state.creds.registered && state.creds.me && !this.hasPendingPhonePairing()) {
      state.creds.me = undefined;
      state.creds.pairingCode = undefined;
      await saveCreds();
      if (generation !== this.sessionGeneration) return;
    }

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

    // A newer attempt may have taken over while the version lookup was in flight.
    if (generation !== this.sessionGeneration) {
      try {
        sock.end(undefined);
      } catch {
        // Ignore teardown errors on a socket that never opened
      }
      return;
    }

    const previous = this.sock;
    this.sock = sock;
    if (previous && previous !== sock) {
      try {
        previous.end(undefined);
      } catch {
        // Ignore teardown errors on the replaced socket
      }
    }

    sock.ev.on('creds.update', () => {
      if (generation !== this.sessionGeneration) return;
      if (sock.authState.creds.registered) {
        this.deviceRegistered = true;
      }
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
        const previousContact = this.contactCache.get(update.id);
        this.rememberContact({ ...(previousContact ?? { id: update.id }), ...update });
      }
    });

    sock.ev.on('connection.update', (update) => {
      void this.handleConnectionUpdate(generation, sock, update);
    });

    if (
      this.pairingActive &&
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
      if (sock.ws?.isClosed || sock.ws?.isClosing) {
        throw new Error('WhatsApp closed the connection before the code was requested.');
      }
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
      await this.waitForSocketOpen(generation, sock, 25_000);
      if (generation !== this.sessionGeneration) return;

      this.setState({
        status: 'connecting',
        phoneMasked: maskPhone(`+${phoneDigits}`),
        message: 'Requesting the 8-digit code from WhatsApp...',
      });

      const code = await withTimeout(
        sock.requestPairingCode(phoneDigits),
        30_000,
        'WhatsApp link code request'
      );
      if (generation !== this.sessionGeneration) return;

      this.clearPairingTimer();
      // A code was handed out, so the transport is healthy again: give the next drop a full
      // retry budget instead of counting it against earlier failures.
      this.reconnectAttempts = 0;
      this.pairingCodeIssuedAt = Date.now();
      // Remember the attempt so an engine restart can put this exact code back on screen.
      void this.savePairingIntent();
      this.setState({
        status: 'pending_pair_code',
        pairingCode: formatPairingCode(code),
        phoneMasked: maskPhone(`+${phoneDigits}`),
        message:
          'Open WhatsApp > Linked devices > Link with phone number, then enter this code.',
      });
    } catch (err) {
      if (generation !== this.sessionGeneration) return;
      if (this.state.pairingCode) {
        // A (possibly stale) code is still on screen. The close handler may already have run, so
        // nothing would ever move the UI again if we simply returned; keep the pairing timer
        // armed as a backstop so the user gets an error instead of a dialog that spins forever.
        this.armPairingTimer(generation, { force: true });
        return;
      }

      // No code was ever issued, so there is nothing to wait for. Surface a real error instead
      // of leaving the dialog spinning on "Requesting code..." until the pairing timer fires.
      this.pairingActive = false;
      await this.teardownSocket();
      await this.wipeAuthDirectory();

      const reason = this.isTransientSocketError(err)
        ? 'WhatsApp did not answer in time. This is usually a network or VPN problem'
        : `WhatsApp refused the link code request: ${describeError(err)}`;

      this.setState({
        status: 'error',
        message: `${reason}. Check your connection, then try again or scan the QR code instead.`,
      });
    }
  }

  /** Timeouts and closed sockets mean "try again", not "WhatsApp said no". */
  private isTransientSocketError(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    const message = err.message.toLowerCase();
    return (
      message.includes('timed out') ||
      message.includes('closed the connection') ||
      message.includes('connection closed') ||
      message.includes('connection terminated') ||
      message.includes('not open')
    );
  }

  private async handleConnectionUpdate(
    generation: number,
    sock: WASocket,
    update: {
      connection?: 'connecting' | 'open' | 'close';
      lastDisconnect?: { error?: Error };
      qr?: string;
      isNewLogin?: boolean;
    }
  ): Promise<void> {
    if (generation !== this.sessionGeneration) return;

    const { connection, lastDisconnect, qr, isNewLogin } = update;

    if (isNewLogin) {
      // WhatsApp confirmed the device link; the socket restart that follows is expected.
      this.deviceRegistered = true;
    }

    if (qr && this.pairingMode === 'qr' && this.pairingActive) {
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
      this.pairingActive = false;
      this.clearPairingTimer();
      // The link is done (or the session is live again); there is nothing left to restore.
      void this.clearPairingIntent();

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
      const registered = this.deviceRegistered || sock.authState.creds.registered === true;
      const wasPairing = this.pairingActive;

      const action = classifyDisconnect(statusCode);

      if (action === 'logged_out') {
        const wasLinked = this.linked || registered;
        this.pairingActive = false;
        this.deviceRegistered = false;
        await this.teardownSocket();
        await this.wipeAuthDirectory();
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

      if (action === 'blocked') {
        // WhatsApp refused the connection before any session existed, so there is nothing to
        // wipe. The two real causes are a stale client version and a blocked IP; refreshing the
        // version cache is the one the app can fix by itself on the next attempt.
        this.pairingActive = false;
        void this.clearPairingIntent();
        await this.teardownSocket();
        invalidateWaVersion();
        console.error(
          '[NexaID] WhatsApp refused the connection (405). The server IP is probably blocked ' +
            '(hosting provider / VPN), or the WhatsApp Web version is out of date.'
        );
        this.setState({
          status: 'error',
          message:
            'WhatsApp refused the connection (405). This is not a problem with your number: WhatsApp blocks the IP range of most hosting providers, and it also happens when the WhatsApp Web version is out of date. If you are using the web version, link from the Android app instead, where the engine runs on your phone\'s own connection.',
        });
        return;
      }

      if (action === 'invalid_session' || action === 'forbidden') {
        this.pairingActive = false;
        this.deviceRegistered = false;
        await this.teardownSocket();
        await this.wipeAuthDirectory();
        this.linked = false;
        this.contactCache.clear();
        if (action === 'invalid_session') {
          // The protocol version is likely stale; refresh it for the next attempt.
          invalidateWaVersion();
        }
        this.setState({
          status: 'error',
          message:
            action === 'forbidden'
              ? `WhatsApp blocked this attempt${errorMessage ? ` (${errorMessage})` : ''}. Try again later or use another number.`
              : errorMessage
                ? `WhatsApp rejected this session (${statusCode}): ${errorMessage}. Start a new pairing attempt.`
                : `WhatsApp rejected this session (${statusCode}). Start a new pairing attempt.`,
        });
        return;
      }

      // From here on the session is still usable: reconnect without touching credentials.
      this.reconnectAttempts += 1;
      const attemptBudget =
        wasPairing && !registered ? MAX_PAIRING_RECONNECT_ATTEMPTS : MAX_RECONNECT_ATTEMPTS;

      if (this.reconnectAttempts > attemptBudget) {
        this.sock = null;
        this.pairingActive = false;
        void this.clearPairingIntent();
        this.setState({
          status: 'error',
          message: errorMessage
            ? `Could not reach WhatsApp (${errorMessage}). Check your connection or VPN, then try again.`
            : 'Could not reach WhatsApp after several attempts. Check your connection or VPN, then try again.',
        });
        return;
      }

      // A link code is tied to the device identity, not to the socket, so a reconnect normally
      // leaves it valid. Regenerating it on every blip silently changed the code while the user
      // was typing the one on screen, which WhatsApp rejects with "Couldn't link device".
      // A fresh code is only requested when there is none, or when the old one has expired.
      const keepsCode =
        Boolean(this.state.pairingCode) &&
        Date.now() - this.pairingCodeIssuedAt < PAIRING_CODE_TTL_MS;
      if (wasPairing && !registered && this.pairingMode === 'phone' && this.pairingPhone) {
        if (!keepsCode) {
          this.pairingCodeRequested = false;
        }
      }

      const delay = registered
        ? 300
        : RECONNECT_BACKOFF_MS[Math.min(this.reconnectAttempts - 1, RECONNECT_BACKOFF_MS.length - 1)];

      this.setState({
        status: keepsCode ? 'pending_pair_code' : 'connecting',
        ...(keepsCode ? { pairingCode: this.state.pairingCode } : { pairingCode: undefined }),
        phoneMasked: this.state.phoneMasked,
        message: registered
          ? 'Finishing WhatsApp device linking...'
          : keepsCode
            ? 'Reconnecting to WhatsApp. Your code is still valid.'
            : `Connecting to WhatsApp (attempt ${this.reconnectAttempts}/${attemptBudget})...`,
      });

      if (keepsCode) {
        // End the attempt when the code on screen expires, so a socket that never reconnects
        // cannot leave the dialog waiting on a code that can no longer be accepted.
        const remaining = Math.max(
          5_000,
          PAIRING_CODE_TTL_MS - (Date.now() - this.pairingCodeIssuedAt)
        );
        this.armPairingTimer(generation, { force: true, timeoutMs: remaining, expired: true });
      } else {
        this.armPairingTimer(generation);
      }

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

      const [avatarDataUrl, about, business] = await Promise.all([
        this.fetchAvatar(sock, jid),
        this.fetchAbout(sock, jid),
        this.fetchBusiness(sock, jid),
      ]);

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
        bio: about.bio ?? business?.description,
        avatarDataUrl,
        phone: phone.e164,
        lastSeen: about.statusUpdatedAt,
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

  /**
   * Aborts an in-flight pairing attempt without touching a live account. Unlike `disconnect()`
   * this never calls WhatsApp's logout, so the "Cancel" button cannot sign the user out of a
   * session they already have.
   */
  async cancelPairing(): Promise<void> {
    if (this.linked || this.state.status === 'connected') return;
    await this.teardownSocket();
    await this.wipeAuthDirectory();
    this.contactCache.clear();
    this.pairingActive = false;
    this.pairingCodeRequested = false;
    this.pairingCodeIssuedAt = 0;
    this.deviceRegistered = false;
    this.reconnectAttempts = 0;
    this.setState({
      status: 'disconnected',
      pairingCode: undefined,
      qrDataUrl: undefined,
      phoneMasked: undefined,
      message: 'Pairing cancelled.',
    });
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

    // Wipe the local identity last. For a linked account this is the deliberate "unlink" path;
    // for an aborted pairing it removes the half-written identity so the next attempt starts a
    // fresh link instead of trying to log in with it.
    await this.wipeAuthDirectory();
    this.contactCache.clear();
    this.linked = false;
    this.pairingActive = false;
    this.deviceRegistered = false;
    this.reconnectAttempts = 0;
    this.restoreStarted = true;
    this.setState({
      status: 'disconnected',
      message: 'WhatsApp session disconnected and wiped.',
    });
  }
}
