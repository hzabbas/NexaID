import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Boom } from '@hapi/boom';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  type Contact,
  type UserFacingSocketConfig,
  type WASocket,
} from '@whiskeysockets/baileys';
import { setCurrentWaVersion } from './waVersion.js';
import { useDurableFileAuthState } from './waAuthState.js';
import pino from 'pino';
import QRCode from 'qrcode';
import { config } from '../config.js';
import type { NormalizedPhone } from '../phone/normalize.js';
import { maskPhone } from '../security/workspace.js';
import {
  ConnectorRequestError,
  type ConnectorState,
  type LookupProfile,
  type ProviderConnector,
} from './types.js';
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
/**
 * A linked device is never given up on: only the socket is gone, the session is fine. The wait
 * between attempts doubles up to this ceiling, so an offline phone retries roughly once a minute.
 */
const MAX_LINKED_RECONNECT_BACKOFF_MS = 60_000;
/** Bounds a whole pairing attempt, including reconnects, so the dialog never hangs. */
const PAIRING_TIMEOUT_MS = 60_000;
/**
 * How long a link code stays usable. WhatsApp invalidates codes after about a minute, so a code
 * older than this is replaced on the next connect instead of being put back on screen.
 */
const PAIRING_CODE_TTL_MS = 60_000;
/**
 * Upper bound for a QR attempt. Baileys rotates QR codes and can keep a socket alive for minutes
 * doing so; without this the dialog could show codes nobody will ever scan.
 */
const QR_ATTEMPT_TIMEOUT_MS = 3 * 60_000;
const VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const VERSION_LOOKUP_TIMEOUT_MS = 4_000;
const LOOKUP_TIMEOUT_MS = 20_000;
const AVATAR_TIMEOUT_MS = 6_000;
const MAX_AVATAR_BYTES = 4 * 1024 * 1024;
const MAX_CONTACT_CACHE = 4_000;

type SocketFactory = (config: UserFacingSocketConfig) => WASocket;
let createSocket: SocketFactory = makeWASocket;

/**
 * Test seam that replaces the Baileys socket constructor, so the pairing state machine can be
 * driven with a scripted socket. Nothing in the server calls this.
 */
export function setSocketFactoryForTests(factory: SocketFactory | null): void {
  createSocket = factory ?? makeWASocket;
}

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
  /** Correlates the restored attempt with the logs of the process that started it. */
  attemptId?: string;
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
  let intent: { mode?: unknown; phone?: unknown; issuedAt?: unknown; attemptId?: unknown };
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
    // Once WhatsApp has registered the device the intent is stale: the code did its job and
    // restoring it would put a useless code back on screen (and mask the real session restore).
    if (creds?.registered === true) return null;
    const code = typeof creds?.pairingCode === 'string' ? creds.pairingCode.trim() : '';
    if (!code) return null;
    return {
      code,
      phone,
      issuedAt,
      attemptId: typeof intent.attemptId === 'string' ? intent.attemptId : undefined,
    };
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
  /** When the code currently on screen was issued, used to expire it instead of guessing. */
  private pairingCodeIssuedAt = 0;
  /** True from the moment a pairing attempt starts until it succeeds or fails for good. */
  private pairingActive = false;
  /** Set as soon as WhatsApp confirms the device link, before the socket is reopened. */
  private deviceRegistered = false;
  private linked = false;
  private restoreStarted = false;
  private revision = 0;
  /** The pairing start in flight, if any; a second concurrent start joins it instead of racing it. */
  private pairingStart: Promise<ConnectorState> | null = null;
  /** Credential writes are run one after another on this chain, so `shutdown()` can wait for them. */
  private credsSaveChain: Promise<void> = Promise.resolve();
  private credsSaveQueued = false;
  /** Consecutive failed reconnects of an already linked device, used for the backoff below. */
  private linkedReconnectAttempts = 0;
  /** Set by `shutdown()`: no socket is opened or reconnect scheduled after this. */
  private closed = false;
  /** Wall-clock end of the current QR attempt; zero until the first QR code is on screen. */
  private qrDeadlineAt = 0;
  /** Short id shared by every log line (and the on-disk intent) of one authentication attempt. */
  private attemptId: string | null = null;
  /**
   * Sockets whose Noise handshake has completed. `sock.ws.isOpen` only means the TCP/WebSocket
   * connection is up; the encrypted transport used by `sendNode` is negotiated afterwards. The
   * first `qr` (or `open`) update is emitted only once that handshake is done.
   */
  private readonly transportReady = new WeakSet<WASocket>();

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
    if (this.restoreStarted || this.pairingActive || this.linked || this.closed) return;
    this.restoreStarted = true;

    if (this.state.status === 'connected') return;

    try {
      // A phone pairing interrupted by an engine restart must come back with the same code,
      // otherwise the user is left staring at a code that can no longer be accepted.
      if (await this.restorePairingIntent()) return;
      if (this.closed || this.pairingActive) return;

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
      if (this.pairingActive || this.closed) return;

      const generation = this.sessionGeneration;
      this.deviceRegistered = true;
      this.logDiag('restoring saved session');
      this.setState({
        status: 'connecting',
        message: 'Restoring your WhatsApp session...',
      });

      void this.openSocket(generation).catch((err) => this.handleSocketStartFailure(generation, err));
    } catch {
      // Best-effort resume; don't surface an error if file access fails
    }
  }

  getState(): ConnectorState {
    return { ...this.state };
  }

  /** Short random id so all log lines of one attempt (even across restarts) can be correlated. */
  private newAttemptId(): string {
    return randomUUID().replace(/-/g, '').slice(0, 8);
  }

  /**
   * One-line structured diagnostics in the engine log. Only masked numbers, state names and
   * protocol status codes are ever logged: never pairing codes, credentials or full numbers.
   */
  private logDiag(event: string, detail: Record<string, string | number | boolean> = {}): void {
    const attempt = this.attemptId ? ` attempt=${this.attemptId}` : '';
    const code = this.state.pairingCode;
    const codeRaw = code?.replace(/[^A-Za-z0-9]/g, '');
    // Defence in depth: redact the code on screen and anything that looks like a full phone
    // number, even when an upstream error message embeds one.
    const safe = (value: string | number | boolean): string => {
      let text = String(value);
      for (const secret of [code, codeRaw]) {
        if (secret && secret.length >= 6) text = text.split(secret).join('***');
      }
      return text.replace(/\+?\d[\d\s\-().]{7,}\d/g, (match) =>
        match.replace(/\D/g, '').length >= 9 ? '***' : match
      );
    };
    const fields = Object.entries(detail)
      .map(([key, value]) => `${key}=${safe(value)}`)
      .join(' ');
    console.log(
      `[NexaID][whatsapp] ws=${this.workspaceId.slice(0, 8)}${attempt} ${event}${fields ? ` ${fields}` : ''}`
    );
  }

  private setState(partial: Omit<ConnectorState, 'platform' | 'updatedAt' | 'revision'>): void {
    this.revision += 1;
    this.state = {
      platform: 'whatsapp',
      ...partial,
      updatedAt: new Date().toISOString(),
      revision: this.revision,
    };
    this.logDiag('state', { status: partial.status, revision: this.revision });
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
          attemptId: this.attemptId,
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
   * The code itself lives in `creds.pairingCode` and the pending identity in `creds.me`, both
   * written by Baileys, so the exact code the user was looking at can be restored as long as it
   * has not expired. Returns false when there is nothing (valid) to restore.
   *
   * The socket that registered the code is gone with the old process, so the restored code is
   * registered again on the new connection (see `openSocket`) instead of merely being put back
   * on screen.
   */
  private async restorePairingIntent(): Promise<boolean> {
    const pending = await readPendingPairing(this.authDir);
    if (!pending) return false;
    if (this.closed || this.pairingActive) return false;

    const { code, phone, issuedAt, attemptId } = pending;

    this.attemptId = attemptId ?? this.newAttemptId();
    this.pairingActive = true;
    this.pairingMode = 'phone';
    this.pairingPhone = phone;
    this.pairingCodeIssuedAt = issuedAt;
    this.logDiag('pairing restored after engine restart', {
      phone: maskPhone(`+${phone}`),
      ageMs: Date.now() - issuedAt,
    });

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

    void this.openSocket(generation).catch((err) => this.handleSocketStartFailure(generation, err));
    return true;
  }

  /**
   * Fails the attempt if WhatsApp never gets anywhere.
   *
   * `force` makes the timer fire even while a code is on screen. That is needed in three cases:
   * a code request failed on a socket that was already replaced (so no further close event will
   * arrive), a code that has to end the attempt once it expires instead of sitting there forever,
   * and a QR attempt that Baileys would otherwise keep rotating for many minutes.
   */
  private armPairingTimer(
    generation: number,
    options: { force?: boolean; timeoutMs?: number; expired?: boolean; message?: string } = {}
  ): void {
    const { force = false, timeoutMs = PAIRING_TIMEOUT_MS, expired = false, message } = options;
    this.clearPairingTimer();
    this.pairingTimer = setTimeout(() => {
      this.pairingTimer = null;
      if (generation !== this.sessionGeneration) return;
      if (!force && (this.state.status === 'pending_qr' || this.state.status === 'pending_pair_code')) {
        return;
      }
      if (this.state.status === 'connected') return;
      // WhatsApp already confirmed this device. What is left is pure transport, which the
      // reconnect loop owns; failing the attempt here would throw a successful link away.
      if (this.deviceRegistered) return;
      this.pairingActive = false;
      // The code is gone either way, so an engine restart must not try to restore it.
      void this.clearPairingIntent();
      // Nothing can complete this attempt any more. Leaving its socket open would let the next
      // disconnect schedule a reconnect that nobody asked for.
      void this.teardownSocket();
      this.setState({
        status: 'error',
        pairingCode: undefined,
        message:
          message ??
          (expired
            ? 'That link code expired. Tap Regenerate to get a new one.'
            : 'WhatsApp did not answer the pairing request. Check your internet connection (a VPN may be required) and try again.'),
      });
    }, timeoutMs);
  }

  /**
   * Starts a fresh WhatsApp linking attempt. Resolves immediately with the initial state.
   *
   * A number that is already linked is never replaced by this: that is what `disconnect()` is
   * for. Wiping a live session here left the companion registered on the phone with no local
   * credentials left to match it.
   */
  async startPairing(
    mode: WhatsAppPairingMode,
    phoneDigits?: string
  ): Promise<ConnectorState> {
    if (this.closed) {
      throw new ConnectorRequestError('The WhatsApp engine is shutting down. Try again in a moment.', 503);
    }
    if (this.linked || this.state.status === 'connected') {
      throw new ConnectorRequestError(
        'This workspace is already linked to WhatsApp. Disconnect it before linking another number.',
        409
      );
    }
    // WhatsApp has confirmed the link and the session is being opened; restarting now would
    // discard credentials that were just created. The caller gets the state as it is.
    if (this.deviceRegistered) return this.getState();
    // Two starts racing each other (a double tap, a retried request) used to tear each other's
    // attempt down; the second one now simply joins the first.
    if (this.pairingStart) return this.pairingStart;

    const run = this.beginPairing(mode, phoneDigits).finally(() => {
      this.pairingStart = null;
    });
    this.pairingStart = run;
    return run;
  }

  private async beginPairing(
    mode: WhatsAppPairingMode,
    phoneDigits?: string
  ): Promise<ConnectorState> {
    // Mark the attempt before the first await. `resume()` runs concurrently at startup and
    // checks these flags: setting them only after the teardown/wipe awaits left a window in
    // which it restored a session, set deviceRegistered and clobbered the fresh pairing.
    this.restoreStarted = true;
    this.reconnectAttempts = 0;
    this.linkedReconnectAttempts = 0;
    this.linked = false;
    this.deviceRegistered = false;
    this.pairingCodeIssuedAt = 0;
    this.qrDeadlineAt = 0;
    this.pairingActive = true;
    this.pairingMode = mode;
    this.pairingPhone = phoneDigits ?? null;
    this.attemptId = this.newAttemptId();
    this.logDiag('pairing attempt started', {
      mode,
      ...(phoneDigits ? { phone: maskPhone(`+${phoneDigits}`) } : {}),
    });

    await this.teardownSocket();
    await this.wipeAuthDirectory();
    if (this.closed) {
      this.pairingActive = false;
      return this.getState();
    }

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

    if (generation !== this.sessionGeneration || this.closed) return this.getState();

    this.armPairingTimer(generation);
    // Socket start-up runs in the background so the HTTP request always returns fast.
    void this.openSocket(generation).catch((err) => this.handleSocketStartFailure(generation, err));

    return this.getState();
  }

  /** Persists credentials one update at a time, oldest first; concurrent updates coalesce. */
  private queueCredsSave(saveCreds: () => Promise<void>): void {
    if (this.credsSaveQueued) return;
    this.credsSaveQueued = true;
    this.credsSaveChain = this.credsSaveChain
      .then(async () => {
        // Cleared before the write: an update that lands during it queues one more write, which
        // then stores the newest state. A failure must not poison the chain for later updates.
        this.credsSaveQueued = false;
        await saveCreds();
      })
      .catch(() => undefined);
  }

  private async openSocket(generation: number): Promise<void> {
    if (generation !== this.sessionGeneration || this.closed) return;

    const { state, saveCreds } = await useDurableFileAuthState(this.authDir);
    if (generation !== this.sessionGeneration || this.closed) return;

    // Baileys picks registration-vs-login purely from `creds.me`: with it set the connection
    // announces itself as a *registered* companion and logs in, without it the connection is a
    // registration one. `requestPairingCode` stores the pending registration in `creds.me` and
    // the code itself in `creds.pairingCode`, and sends the `companion_hello` IQ that registers
    // that code *on that connection*. WhatsApp only accepts the code while a connection holds
    // that registration, so after any reconnect (socket drop, engine restart) the same code has
    // to be registered again on the new connection - which needs a registration connection.
    //
    // So while a phone pairing is pending, `creds.me` is dropped from the in-memory state (the
    // copy on disk stays, so a restart can still recover the code) and the code is re-registered
    // below with the exact value the user is looking at. A leftover identity with no pairing in
    // flight (an abandoned attempt) is discarded completely, because it would otherwise make the
    // next connect try to log in instead of pair.
    const keepPendingPairing =
      !state.creds.registered && Boolean(state.creds.me) && this.hasPendingPhonePairing();
    if (!state.creds.registered && state.creds.me) {
      state.creds.me = undefined;
      if (!keepPendingPairing) {
        state.creds.pairingCode = undefined;
        await saveCreds();
        if (generation !== this.sessionGeneration || this.closed) return;
      }
    }

    const version = await resolveWaVersion();
    if (generation !== this.sessionGeneration || this.closed) return;

    const sock = createSocket({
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
    if (generation !== this.sessionGeneration || this.closed) {
      try {
        sock.end(undefined);
      } catch {
        // Ignore teardown errors on a socket that never opened
      }
      return;
    }

    const previous = this.sock;
    this.sock = sock;
    this.logDiag('socket created', {
      generation,
      registered: sock.authState.creds.registered === true,
      pendingPairing: keepPendingPairing,
    });
    if (previous && previous !== sock) {
      try {
        previous.end(undefined);
      } catch {
        // Ignore teardown errors on the replaced socket
      }
    }

    // Every handler below is bound to this socket. `sessionGeneration` alone is not enough to
    // tell events apart: reconnects run under the same generation, and `end()` makes Baileys
    // emit its `close` update asynchronously, so a socket that was just replaced still reports
    // in. Such a late event must not persist credentials, schedule a reconnect or change state.
    const isCurrent = (): boolean =>
      this.sock === sock && generation === this.sessionGeneration && !this.closed;

    sock.ev.on('creds.update', () => {
      if (!isCurrent()) return;
      if (sock.authState.creds.registered) {
        if (!this.deviceRegistered) this.logDiag('device registration confirmed');
        this.deviceRegistered = true;
      }
      this.queueCredsSave(saveCreds);
    });

    sock.ev.on('contacts.upsert', (contacts) => {
      if (!isCurrent()) return;
      for (const contact of contacts) {
        this.rememberContact(contact);
      }
    });

    sock.ev.on('contacts.update', (updates) => {
      if (!isCurrent()) return;
      for (const update of updates) {
        if (!update.id) continue;
        const previousContact = this.contactCache.get(update.id);
        this.rememberContact({ ...(previousContact ?? { id: update.id }), ...update });
      }
    });

    sock.ev.on('connection.update', (update) => {
      void this.handleConnectionUpdate(generation, sock, update);
    });

    // While a phone pairing is pending, EVERY new connection must (re-)register the code with
    // the `companion_hello` IQ. The registration is bound to the connection that sent it, so a
    // reconnect without it leaves WhatsApp with no pending device and the code the user is
    // typing is answered with "Couldn't link device". The one-shot flag this used to be guarded
    // with is exactly what broke pairing after the first socket drop.
    // A code that is still fresh keeps its value (the user keeps typing the same digits); an
    // expired or missing code is requested anew.
    if (
      this.pairingActive &&
      this.pairingMode === 'phone' &&
      this.pairingPhone &&
      !sock.authState.creds.registered &&
      !this.deviceRegistered
    ) {
      const existingCode = keepPendingPairing
        ? this.state.pairingCode?.replace(/[^A-Za-z0-9]/g, '')
        : undefined;
      void this.requestPairingCode(
        generation,
        sock,
        this.pairingPhone,
        existingCode && existingCode.length === 8 ? existingCode : undefined
      );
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

  /**
   * Waits until the Noise handshake is done, not merely until the TCP socket is open.
   *
   * `sendNode` encrypts with the Noise transport, which only exists after the handshake. Sending
   * `companion_hello` before that writes an unencrypted frame into the handshake stream, which
   * the server answers by dropping the connection - the code then looks issued but was never
   * registered. Baileys emits the first `qr` (or `open`) update only after the handshake, so
   * those events are the readiness signal.
   */
  private async waitForTransportReady(
    generation: number,
    sock: WASocket,
    timeoutMs: number
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (generation !== this.sessionGeneration || this.sock !== sock) {
        throw new Error('Pairing was cancelled.');
      }
      if (sock.ws?.isClosed || sock.ws?.isClosing) {
        throw new Error('WhatsApp closed the connection before the code was requested.');
      }
      if (sock.ws?.isOpen && this.transportReady.has(sock)) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('WhatsApp did not finish connecting in time.');
  }

  private async requestPairingCode(
    generation: number,
    sock: WASocket,
    phoneDigits: string,
    existingCode?: string
  ): Promise<void> {
    const isCurrent = (): boolean =>
      this.sock === sock && generation === this.sessionGeneration && !this.closed;
    try {
      await this.waitForTransportReady(generation, sock, 25_000);
      if (!isCurrent()) return;
      // The link may have completed while we were waiting for the transport. Registering a
      // code on an already registered session would overwrite the fresh identity.
      if (sock.authState.creds.registered) {
        this.deviceRegistered = true;
        return;
      }

      this.logDiag('requesting link code', {
        reRegister: Boolean(existingCode),
        phone: maskPhone(`+${phoneDigits}`),
      });
      // A code that is already on screen is only being registered again on this connection.
      // The user keeps looking at it, so the dialog must not flip back to "Requesting...".
      if (!existingCode) {
        this.setState({
          status: 'connecting',
          phoneMasked: maskPhone(`+${phoneDigits}`),
          message: 'Requesting the 8-digit code from WhatsApp...',
        });
      }

      const code = await withTimeout(
        sock.requestPairingCode(phoneDigits, existingCode),
        30_000,
        'WhatsApp link code request'
      );
      if (!isCurrent()) return;

      // A code was handed out, so the transport is healthy again: give the next drop a full
      // retry budget instead of counting it against earlier failures.
      this.reconnectAttempts = 0;
      if (!existingCode) {
        this.pairingCodeIssuedAt = Date.now();
        // Remember the attempt so an engine restart can put this exact code back on screen.
        await this.savePairingIntent();
        if (!isCurrent()) return;
      }
      this.logDiag('link code issued', { reRegister: Boolean(existingCode) });
      this.setState({
        status: 'pending_pair_code',
        pairingCode: formatPairingCode(code),
        phoneMasked: maskPhone(`+${phoneDigits}`),
        message:
          'Open WhatsApp > Linked devices > Link with phone number, then enter this code.',
      });
      // The code has a fixed lifetime. Nothing used to end an attempt whose socket simply
      // stayed open, so an expired code could sit on screen for good and be rejected every time.
      this.armPairingTimer(generation, {
        force: true,
        timeoutMs: Math.max(5_000, PAIRING_CODE_TTL_MS - (Date.now() - this.pairingCodeIssuedAt)),
        expired: true,
      });
    } catch (err) {
      if (!isCurrent()) return;
      this.logDiag('link code request failed', { error: describeError(err) });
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
      if (!(await this.endAttemptWipingCredentials())) return;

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
    // Only the live socket may drive the state (see `openSocket` for why the generation alone
    // is not enough).
    if (this.sock !== sock || generation !== this.sessionGeneration || this.closed) return;

    const { connection, lastDisconnect, qr, isNewLogin } = update;

    // The first qr/open update proves the Noise handshake finished, which is what a pairing
    // code request actually needs (see waitForTransportReady).
    if (qr || connection === 'open') {
      this.transportReady.add(sock);
    }

    if (isNewLogin) {
      // WhatsApp confirmed the device link; the socket restart that follows is expected.
      this.deviceRegistered = true;
    }

    if (qr && this.pairingMode === 'qr' && this.pairingActive) {
      this.reconnectAttempts = 0;
      try {
        const qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
        if (this.sock !== sock || generation !== this.sessionGeneration) return;
        // Baileys rotates QR codes for as long as the socket lives. One deadline bounds all of
        // them, so the dialog cannot keep serving codes indefinitely.
        if (this.qrDeadlineAt === 0) this.qrDeadlineAt = Date.now() + QR_ATTEMPT_TIMEOUT_MS;
        this.setState({
          status: 'pending_qr',
          qrDataUrl,
          message: 'Scan this QR code in WhatsApp > Linked devices > Link a device.',
        });
        this.armPairingTimer(generation, {
          force: true,
          timeoutMs: Math.max(0, this.qrDeadlineAt - Date.now()),
          message: 'The QR code expired. Tap Regenerate to get a new one.',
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
      this.linkedReconnectAttempts = 0;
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
      this.logDiag('connection closed', {
        statusCode: statusCode ?? 0,
        action,
        registered,
        pairing: wasPairing,
      });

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
      // A *pairing* attempt is bounded: it is driven by a human who is waiting, so it must end
      // with a clear error instead of spinning. A *linked device* is never given up on - only
      // the transport dropped, and the next successful reconnect brings everything back - so it
      // reconnects forever with a capped backoff instead.
      const wasLinkedDevice = registered && !wasPairing;
      if (wasLinkedDevice) {
        this.linkedReconnectAttempts += 1;
      } else {
        this.reconnectAttempts += 1;
        this.linkedReconnectAttempts = 0;
      }

      const attemptBudget =
        wasPairing && !registered ? MAX_PAIRING_RECONNECT_ATTEMPTS : MAX_RECONNECT_ATTEMPTS;

      if (!wasLinkedDevice && this.reconnectAttempts > attemptBudget) {
        this.sock = null;
        this.pairingActive = false;
        this.qrDeadlineAt = 0;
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
      // A fresh code is only requested when there is none, or when the old one has expired;
      // whichever it is, the new connection re-registers it (see openSocket).
      const keepsCode =
        Boolean(this.state.pairingCode) &&
        Date.now() - this.pairingCodeIssuedAt < PAIRING_CODE_TTL_MS;

      const delay = wasLinkedDevice
        ? Math.min(
            RECONNECT_BACKOFF_MS[Math.min(this.linkedReconnectAttempts - 1, RECONNECT_BACKOFF_MS.length - 1)] *
              Math.pow(4, this.linkedReconnectAttempts - 1),
            MAX_LINKED_RECONNECT_BACKOFF_MS
          )
        : registered
          ? 300
          : RECONNECT_BACKOFF_MS[
              Math.min(this.reconnectAttempts - 1, RECONNECT_BACKOFF_MS.length - 1)
            ];

      this.setState({
        status: keepsCode ? 'pending_pair_code' : 'connecting',
        ...(keepsCode ? { pairingCode: this.state.pairingCode } : { pairingCode: undefined }),
        phoneMasked: this.state.phoneMasked,
        message: wasLinkedDevice
          ? `WhatsApp dropped the connection. Reconnecting (attempt ${this.linkedReconnectAttempts})...`
          : registered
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
      } else if (!wasLinkedDevice) {
        this.armPairingTimer(generation);
      }

      this.logDiag('reconnect scheduled', {
        delayMs: delay,
        linkedDevice: wasLinkedDevice,
        attempt: wasLinkedDevice ? this.linkedReconnectAttempts : this.reconnectAttempts,
      });
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        if (generation !== this.sessionGeneration || this.closed) return;
        void this.openSocket(generation).catch((err) =>
          this.handleSocketStartFailure(generation, err, 'WhatsApp reconnection failed')
        );
      }, delay);
    }
  }

  /**
   * Ends a failed pairing attempt: stops the socket and removes the half-written identity so
   * the next attempt starts clean. Returns false when the attempt was already taken over by a
   * newer one, in which case the caller must not touch the state either.
   */
  private async endAttemptWipingCredentials(): Promise<boolean> {
    const generation = this.sessionGeneration;
    this.pairingActive = false;
    this.qrDeadlineAt = 0;
    await this.teardownSocket();
    if (generation !== this.sessionGeneration || this.closed) return false;
    await this.wipeAuthDirectory();
    return true;
  }

  /**
   * Reports a socket that could not even be opened.
   *
   * A linked device only lost transport: it reconnects on a timer instead of erroring out, so a
   * short outage (engine restart, network blip) cannot silently unlink an account. A pairing
   * attempt ends with a readable error, as the user is actively waiting on it.
   */
  private handleSocketStartFailure(generation: number, err: unknown, prefix?: string): void {
    if (generation !== this.sessionGeneration || this.closed) return;
    const message = describeError(err);

    if (this.deviceRegistered) {
      // Transport-only failure for an already linked device: keep trying.
      this.linkedReconnectAttempts += 1;
      const delay = Math.min(
        RECONNECT_BACKOFF_MS[
          Math.min(this.linkedReconnectAttempts - 1, RECONNECT_BACKOFF_MS.length - 1)
        ] * Math.pow(4, this.linkedReconnectAttempts - 1),
        MAX_LINKED_RECONNECT_BACKOFF_MS
      );
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        if (generation !== this.sessionGeneration || this.closed) return;
        void this.openSocket(generation).catch((openErr) =>
          this.handleSocketStartFailure(generation, openErr, prefix)
        );
      }, delay);
      this.setState({
        status: 'connecting',
        message: `WhatsApp dropped the connection. Reconnecting (attempt ${this.linkedReconnectAttempts})...`,
      });
      return;
    }

    if (this.pairingActive) {
      this.clearPairingTimer();
      this.pairingActive = false;
      this.qrDeadlineAt = 0;
      void this.clearPairingIntent();
      this.setState({
        status: 'error',
        message: `${prefix ?? 'WhatsApp engine failed to start'}: ${message}`,
      });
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

      // WhatsApp does not expose a last-seen time to linked devices. `fetchStatus` returns the
      // about text and when it was changed, so that timestamp is reported as its own detail
      // instead of being mislabelled as activity.
      const extraDetails: Array<{ label: string; value: string }> = [];
      if (about.statusUpdatedAt) {
        extraDetails.push({ label: 'About updated', value: about.statusUpdatedAt });
      }

      return {
        platform: 'whatsapp',
        found: true,
        status: 'found',
        displayName,
        userId: jid,
        bio: about.bio ?? business?.description,
        avatarDataUrl,
        avatarDataUrls: avatarDataUrl ? [avatarDataUrl] : undefined,
        phone: phone.e164,
        isBusiness: Boolean(business),
        isVerified: Boolean(cachedContact?.verifiedName),
        businessDetails: business,
        extraDetails: extraDetails.length ? extraDetails : undefined,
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
            ? status.setAt.toLocaleString()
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
    this.logDiag('socket teardown', { generation: this.sessionGeneration, hadSocket: this.sock !== null });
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
   *
   * Once WhatsApp has confirmed the link (`deviceRegistered`) there is nothing left to cancel:
   * the credentials on disk are a valid session and the socket restart that finishes it is in
   * flight. Wiping them here left the phone showing a linked device that the app then had no
   * credentials for - so the request simply reports the state the connector is heading for.
   */
  async cancelPairing(): Promise<void> {
    if (this.linked || this.deviceRegistered || this.state.status === 'connected') {
      // Not cancellable any more; whatever is happening will land on its own.
      if (this.state.status === 'connecting') {
        this.setState({
          status: 'connecting',
          message: 'WhatsApp already confirmed this device. Finishing the link...',
        });
      }
      return;
    }
    if (!(await this.endAttemptWipingCredentials())) return;
    this.contactCache.clear();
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
    const wasLinked = this.linked || this.deviceRegistered || this.state.status === 'connected';
    this.logDiag('disconnect requested', { linked: wasLinked });
    // Baileys' logout() sends the `remove-companion-device` IQ and then ends the connection with
    // a loggedOut close. Ending the socket first (the old order) meant the IQ was written to a
    // dead transport, so the device stayed linked on the phone while the app had wiped its
    // credentials. Log out on the open socket, then tear down whatever is left of it.
    if (activeSock && wasLinked) {
      try {
        await withTimeout(activeSock.logout(), 8_000, 'WhatsApp logout');
      } catch {
        // Local session is wiped below even when the remote logout fails
      }
    }
    await this.teardownSocket();

    // Wipe the local identity last. For a linked account this is the deliberate "unlink" path;
    // for an aborted pairing it removes the half-written identity so the next attempt starts a
    // fresh link instead of trying to log in with it.
    await this.wipeAuthDirectory();
    this.contactCache.clear();
    this.linked = false;
    this.pairingActive = false;
    this.deviceRegistered = false;
    this.reconnectAttempts = 0;
    this.linkedReconnectAttempts = 0;
    this.restoreStarted = true;
    this.setState({
      status: 'disconnected',
      message: 'WhatsApp session disconnected and wiped.',
    });
  }

  /**
   * Transport-only stop for process shutdown: ends timers and the socket and waits for pending
   * credential writes, without logging out or deleting anything. A session that was valid when
   * the engine stopped is still valid when it starts again.
   */
  async shutdown(): Promise<void> {
    this.closed = true;
    this.logDiag('engine shutdown');
    this.clearPairingTimer();
    this.pairingActive = false;
    await this.teardownSocket();
    // Persist any credential update that arrived but was not written yet; a kill before this
    // can lose at most one in-flight update (Baileys re-derives keys on the next connect).
    await this.credsSaveChain.catch(() => undefined);
  }
}
