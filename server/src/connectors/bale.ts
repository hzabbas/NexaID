/**
 * NexaID connector for Bale (بله).
 *
 * Bale has an official Bot API, but it cannot resolve an arbitrary phone number to a profile.
 * This connector therefore speaks the personal-account web protocol (the one web.bale.ai uses)
 * with the user's own linked account, implemented independently in `baleApi.ts`.
 *
 * Session management, encrypted token storage, rate limiting and error mapping are NexaID's
 * own (`baleSession.ts` + this file); the public `bale-account-mcp` project was used only as an
 * architectural reference for the undocumented protocol.
 */
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import type { NormalizedPhone } from '../phone/normalize.js';
import { maskPhone } from '../security/workspace.js';
import {
  BaleApi,
  BaleApiError,
  type BaleAuthResult,
  type BaleAvatar,
} from './baleApi.js';
import { BaleSessionStore, jwtExpiry, type StoredBaleSession } from './baleSession.js';
import type { ConnectorState, LookupProfile, ProviderConnector } from './types.js';

type StateListener = (state: ConnectorState) => void;

const LOOKUP_TIMEOUT_MS = 25_000;
const MAX_AVATAR_BYTES = 4 * 1024 * 1024;
const MAX_CODE_ATTEMPTS = 3;
const AUTH_WINDOW_MS = 2 * 60_000;
/** Token bucket around every Bale RPC: 8 requests burst, 2/s sustained. */
const RATE_CAPACITY = 8;
const RATE_REFILL_PER_SECOND = 2;
/** Small spacing so a lookup's few calls never arrive as one burst. */
const REQUEST_SPACING_MS = 250;

interface PendingAuth {
  attemptId: string;
  transactionHash: string;
  phoneMasked: string;
  startedAt: number;
  codeAttempts: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Bale's file gateway does not always send a usable content-type, so sniff the magic bytes. */
function sniffImageMime(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (
    buf.length >= 8 &&
    buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buf.length >= 6 && buf.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  return 'image/jpeg';
}

/** Keeps full phone numbers and long digit runs out of logs and user-facing errors. */
function redact(value: unknown): string {
  return String(value ?? '')
    .replace(/\+?\d[\d\s\-().]{7,}\d/g, (match) =>
      match.replace(/\D/g, '').length >= 9 ? '***' : match
    )
    .replace(/\d{9,}/g, '***');
}

function describeBaleError(err: unknown): string {
  if (err instanceof BaleApiError) {
    const message = err.message;
    if (/PHONE_CODE_INVALID/i.test(message)) return 'The Bale verification code is incorrect.';
    if (/PHONE_CODE_EXPIRED|CODE_EXPIRED/i.test(message)) {
      return 'The Bale verification code expired. Request a new one.';
    }
    if (/PHONE_NUMBER_UNOCCUPIED/i.test(message)) {
      return 'This phone number has no Bale account. Create one in the Bale app first.';
    }
    if (/PHONE_NUMBER_INVALID/i.test(message)) return 'Bale rejected this phone number.';
    if (/password needed/i.test(message)) {
      return 'Bale requires your two-step verification password.';
    }
    if (/UNAUTHENTICATED|UNAUTHORIZED/i.test(message) || err.httpStatus === 401) {
      return 'The Bale session expired. Link your Bale account again.';
    }
    if (/FLOOD|RATE|TOO_MANY|too many/i.test(message)) {
      return 'Bale is rate limiting requests. Wait a moment and try again.';
    }
    return redact(message);
  }
  return redact(err instanceof Error ? err.message : 'Bale request failed.');
}

export class BaleConnector implements ProviderConnector {
  readonly platform = 'bale' as const;

  private readonly workspaceId: string;
  private readonly onStateChange: StateListener;
  private readonly sessions: BaleSessionStore;

  private api: BaleApi | null = null;
  private state: ConnectorState = {
    platform: 'bale',
    status: 'disconnected',
    updatedAt: new Date().toISOString(),
    revision: 0,
  };
  private revision = 0;
  private restoreStarted = false;
  private closed = false;
  private attemptId: string | null = null;
  private pendingAuth: PendingAuth | null = null;
  /** A lookup for the same number is joined; different numbers are queued, never mixed up. */
  private lookupInFlight: { key: string; promise: Promise<LookupProfile> } | null = null;
  private lookupChain: Promise<unknown> = Promise.resolve();

  private rateTokens = RATE_CAPACITY;
  private rateUpdatedAt = Date.now();
  private lastRequestAt = 0;

  constructor(workspaceId: string, onStateChange: StateListener) {
    this.workspaceId = workspaceId;
    this.onStateChange = onStateChange;
    this.sessions = new BaleSessionStore(workspaceId);
  }

  getState(): ConnectorState {
    return { ...this.state };
  }

  private setState(partial: Omit<ConnectorState, 'platform' | 'updatedAt' | 'revision'>): void {
    this.revision += 1;
    this.state = {
      platform: 'bale',
      ...partial,
      updatedAt: new Date().toISOString(),
      revision: this.revision,
    };
    this.logDiag('state', { status: partial.status, revision: this.revision });
    this.onStateChange(this.getState());
  }

  private logDiag(event: string, detail: Record<string, string | number | boolean> = {}): void {
    const attempt = this.attemptId ? ` attempt=${this.attemptId}` : '';
    const fields = Object.entries(detail)
      .map(([key, value]) => `${key}=${redact(value)}`)
      .join(' ');
    console.log(
      `[NexaID][bale] ws=${this.workspaceId.slice(0, 8)}${attempt} ${event}${fields ? ` ${fields}` : ''}`
    );
  }

  /** Waits for a rate-limit slot; Bale calls are never allowed to burst past the bucket. */
  private async acquireRateSlot(): Promise<void> {
    for (;;) {
      if (this.closed) throw new Error('The Bale engine is shutting down.');
      const now = Date.now();
      const elapsed = now - this.rateUpdatedAt;
      if (elapsed > 0) {
        this.rateTokens = Math.min(
          RATE_CAPACITY,
          this.rateTokens + (elapsed * RATE_REFILL_PER_SECOND) / 1000
        );
        this.rateUpdatedAt = now;
      }
      if (this.rateTokens >= 1) {
        this.rateTokens -= 1;
        break;
      }
      const waitMs = Math.ceil(((1 - this.rateTokens) / RATE_REFILL_PER_SECOND) * 1000);
      await sleep(Math.min(waitMs, 1000));
    }

    const sinceLast = Date.now() - this.lastRequestAt;
    if (sinceLast < REQUEST_SPACING_MS) await sleep(REQUEST_SPACING_MS - sinceLast);
    this.lastRequestAt = Date.now();
  }

  /**
   * Restores an encrypted session from disk. The JWT's expiry is decoded (never trusted for
   * authorization) so an expired token is dropped instead of pretending to be connected.
   */
  async resume(): Promise<void> {
    if (this.restoreStarted || this.closed) return;
    this.restoreStarted = true;
    if (this.state.status === 'connected' || this.pendingAuth) return;

    const saved = await this.sessions.load();
    if (!saved) return;

    if (saved.expiresAt && saved.expiresAt <= Date.now()) {
      await this.sessions.delete();
      this.setState({
        status: 'disconnected',
        message: 'Your saved Bale session expired. Link your Bale account again.',
      });
      return;
    }

    this.api = new BaleApi({
      jwt: saved.jwt,
      userId: saved.userId,
      apiBase: config.baleApiBase,
    });
    this.logDiag('session restored');
    this.setState({
      status: 'connected',
      accountLabel: this.accountLabel(saved.name, saved.username),
      phoneMasked: saved.phoneMasked,
      message: 'Restored your Bale session.',
    });
  }

  private accountLabel(name?: string, username?: string): string {
    const base = name?.trim() || (username ? `@${username}` : 'Bale User');
    return username && !base.includes('@') ? `${base} (@${username})` : base;
  }

  /** Requests a login code for the user's own Bale account (not a lookup target). */
  async startPhoneAuth(phoneE164: string): Promise<ConnectorState> {
    if (this.closed) throw new Error('The Bale engine is shutting down.');
    if (this.state.status === 'connected') {
      throw new Error('This workspace is already linked to Bale. Disconnect it first.');
    }
    // A double tap or a retried request joins the attempt that is already waiting for a code.
    if (
      this.pendingAuth &&
      Date.now() - this.pendingAuth.startedAt < AUTH_WINDOW_MS &&
      (this.state.status === 'pending_code' || this.state.status === 'pending_password')
    ) {
      return this.getState();
    }

    this.attemptId = randomUUID().replace(/-/g, '').slice(0, 8);
    const digits = phoneE164.replace(/\D/g, '');
    this.logDiag('login started', { phone: maskPhone(phoneE164) });
    this.setState({ status: 'connecting', message: 'Contacting Bale...' });

    try {
      await this.acquireRateSlot();
      const api = new BaleApi({ apiBase: config.baleApiBase });
      const deviceHash = await this.sessions.deviceHash();
      const started = await api.startPhoneAuth(digits, {
        deviceHash,
        deviceTitle: 'NexaID',
      });
      if (!started.transactionHash) {
        throw new BaleApiError('Bale did not start the login (no transaction).');
      }
      this.api = api;
      this.pendingAuth = {
        attemptId: this.attemptId,
        transactionHash: started.transactionHash,
        phoneMasked: maskPhone(phoneE164),
        startedAt: Date.now(),
        codeAttempts: 0,
      };
      this.setState({
        status: 'pending_code',
        phoneMasked: maskPhone(phoneE164),
        message: 'Enter the code Bale sent to your Bale app or by SMS.',
      });
      return this.getState();
    } catch (err) {
      const message = describeBaleError(err);
      this.logDiag('login start failed', { error: message });
      this.setState({ status: 'error', message });
      throw new Error(message);
    }
  }

  async verifyCode(code: string): Promise<ConnectorState> {
    const pending = this.pendingAuth;
    if (!pending || !this.api) throw new Error('No active Bale login. Request a code first.');
    const clean = code.trim();
    if (!clean) throw new Error('Bale verification code is required.');
    if (pending.codeAttempts >= MAX_CODE_ATTEMPTS) {
      throw new Error('Too many incorrect Bale codes. Request a new one.');
    }

    this.attemptId = pending.attemptId;
    try {
      await this.acquireRateSlot();
      const result = await this.api.validateCode(pending.transactionHash, clean);
      return await this.finishAuth(result);
    } catch (err) {
      const message = describeBaleError(err);
      if (/two-step verification password/i.test(message)) {
        this.setState({
          status: 'pending_password',
          phoneMasked: pending.phoneMasked,
          message: 'Two-step verification is enabled. Enter your Bale password.',
        });
        return this.getState();
      }
      pending.codeAttempts += 1;
      this.logDiag('code verification failed', { attempt: pending.codeAttempts });
      this.setState({
        status: 'pending_code',
        phoneMasked: pending.phoneMasked,
        message,
      });
      throw new Error(message);
    }
  }

  async verifyPassword(password: string): Promise<ConnectorState> {
    const pending = this.pendingAuth;
    if (!pending || !this.api) throw new Error('No active Bale login. Request a code first.');
    if (!password) throw new Error('Bale two-step verification password is required.');

    this.attemptId = pending.attemptId;
    try {
      await this.acquireRateSlot();
      const result = await this.api.validatePassword(pending.transactionHash, password);
      return await this.finishAuth(result);
    } catch (err) {
      const message = describeBaleError(err);
      this.logDiag('password verification failed', { error: message });
      this.setState({
        status: 'pending_password',
        phoneMasked: pending.phoneMasked,
        message,
      });
      throw new Error(message);
    }
  }

  private async finishAuth(result: BaleAuthResult): Promise<ConnectorState> {
    if (!result.jwt) throw new Error('Bale did not return a session token.');
    const pending = this.pendingAuth;
    const expiresAt = jwtExpiry(result.jwt);
    const now = new Date().toISOString();
    const saved: StoredBaleSession = {
      jwt: result.jwt,
      userId: result.userId,
      name: result.name,
      username: result.username,
      phoneMasked: pending?.phoneMasked,
      createdAt: now,
      updatedAt: now,
      expiresAt,
    };

    await this.sessions.save(saved);
    this.api = new BaleApi({
      jwt: saved.jwt,
      userId: saved.userId,
      apiBase: config.baleApiBase,
    });
    this.pendingAuth = null;
    this.logDiag('login completed', { user: result.userId ?? 'unknown' });
    this.setState({
      status: 'connected',
      accountLabel: this.accountLabel(result.name, result.username),
      phoneMasked: saved.phoneMasked,
      message: 'Connected to Bale.',
    });
    return this.getState();
  }

  /** Aborts an unfinished login without touching an established session. */
  async cancelAuth(): Promise<ConnectorState> {
    if (this.state.status === 'connected') return this.getState();
    this.pendingAuth = null;
    this.api = null;
    this.setState({ status: 'disconnected', message: 'Bale login cancelled.' });
    return this.getState();
  }

  async disconnect(): Promise<void> {
    this.logDiag('disconnect requested');
    this.pendingAuth = null;
    this.api = null;
    await this.sessions.delete();
    this.setState({
      status: 'disconnected',
      message:
        'Bale session removed from this device. End the NexaID device in Bale > Settings > Devices if you also want to revoke it remotely.',
    });
  }

  async lookup(phone: NormalizedPhone): Promise<LookupProfile> {
    const key = phone.digits;
    if (this.lookupInFlight?.key === key) return this.lookupInFlight.promise;

    const previous = this.lookupChain;
    const promise = (async () => {
      await previous.catch(() => undefined);
      return this.doLookup(phone);
    })();
    this.lookupChain = promise.catch(() => undefined);
    this.lookupInFlight = { key, promise };

    try {
      return await promise;
    } finally {
      if (this.lookupInFlight?.promise === promise) this.lookupInFlight = null;
    }
  }

  private async doLookup(phone: NormalizedPhone): Promise<LookupProfile> {
    const fetchedAt = new Date().toISOString();
    const api = this.api;
    if (!api || this.state.status !== 'connected') {
      return {
        platform: 'bale',
        found: false,
        status: 'not_connected',
        note: 'Connect your Bale account first.',
        fetchedAt,
      };
    }

    const signal = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
    try {
      this.logDiag('lookup started', { phone: maskPhone(phone.e164) });
      await this.acquireRateSlot();
      const match = await api.searchContacts(phone.digits, signal);
      const peer = match.user;
      if (!peer?.id) {
        return {
          platform: 'bale',
          found: false,
          status: 'not_found',
          note: 'No Bale user was found for this number (it may not be registered or may hide its phone number).',
          fetchedAt,
        };
      }

      await this.acquireRateSlot();
      const [user] = await api.loadUsers([peer.id], signal);
      await this.acquireRateSlot();
      const [full] = await api.loadFullUsers([peer.id], signal);
      const avatarDataUrl = await this.fetchAvatar(api, user?.avatar ?? full?.avatar, signal);

      const username = user?.username?.replace(/^@/, '') || undefined;
      const displayName =
        user?.localName?.trim() ||
        user?.name?.trim() ||
        (username ? `@${username}` : undefined) ||
        phone.international;

      const extraDetails: Array<{ label: string; value: string }> = [];
      if (full?.isContact) extraDetails.push({ label: 'In your contacts', value: 'Yes' });
      if (full?.isBlocked) extraDetails.push({ label: 'Blocked', value: 'Yes' });

      this.logDiag('lookup completed', { found: true });
      return {
        platform: 'bale',
        found: true,
        status: 'found',
        displayName,
        firstName: user?.name || undefined,
        username,
        userId: peer.id,
        bio: full?.about || undefined,
        avatarDataUrl,
        avatarDataUrls: avatarDataUrl ? [avatarDataUrl] : undefined,
        phone: phone.e164,
        isBot: Boolean(user?.isBot),
        extraDetails: extraDetails.length ? extraDetails : undefined,
        note: user?.isDeleted ? 'This Bale account was deleted.' : undefined,
        fetchedAt,
      };
    } catch (err) {
      const message = describeBaleError(err);
      this.logDiag('lookup failed', { error: message });
      if (/session expired/i.test(message)) {
        this.api = null;
        await this.sessions.delete();
        this.setState({ status: 'disconnected', message });
      }
      return {
        platform: 'bale',
        found: false,
        status: 'error',
        note: message,
        fetchedAt,
      };
    }
  }

  /**
   * Downloads the current profile photo through the signed file URL. Bounded in size and
   * optional: a missing or broken photo must never fail the profile lookup itself.
   */
  private async fetchAvatar(
    api: BaleApi,
    avatar: BaleAvatar | undefined,
    signal: AbortSignal
  ): Promise<string | undefined> {
    if (!avatar) return undefined;
    try {
      const url = await api.getFileUrl(avatar.file, signal);
      const response = await fetch(url, { signal });
      if (!response.ok) return undefined;
      const declared = Number(response.headers.get('content-length') ?? 0);
      if (declared > MAX_AVATAR_BYTES) return undefined;
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!buffer.length || buffer.length > MAX_AVATAR_BYTES) return undefined;
      return `data:${sniffImageMime(buffer)};base64,${buffer.toString('base64')}`;
    } catch {
      return undefined;
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.pendingAuth = null;
    this.api = null;
  }
}
