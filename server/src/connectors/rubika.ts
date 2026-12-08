/**
 * NexaID connector for Rubika.
 *
 * Rubika's official Bot API cannot resolve an arbitrary phone number to a profile, so this
 * connector uses the personal-account web protocol (Protocol V6) with the user's own linked
 * account, implemented independently in `rubikaApi.ts` / `rubikaCrypto.ts`.
 *
 * Session storage, encryption, rate limiting and error mapping are NexaID's own.
 */
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import type { NormalizedPhone } from '../phone/normalize.js';
import { maskPhone } from '../security/workspace.js';
import {
  RubikaApi,
  RubikaApiError,
  mapRubikaUser,
  normalizeRubikaPhone,
  type RubikaUser,
} from './rubikaApi.js';
import { generateKeyPair, generateTemporaryAuth } from './rubikaCrypto.js';
import { RubikaSessionStore, type StoredRubikaSession } from './rubikaSession.js';
import type { ConnectorState, LookupProfile, ProviderConnector } from './types.js';

type StateListener = (state: ConnectorState) => void;

const MAX_CODE_ATTEMPTS = 3;
const AUTH_WINDOW_MS = 3 * 60_000;
const LOOKUP_TIMEOUT_MS = 25_000;
/** Token bucket around every Rubika RPC. */
const RATE_CAPACITY = 6;
const RATE_REFILL_PER_SECOND = 1.5;
const REQUEST_SPACING_MS = 400;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function redact(value: unknown): string {
  return String(value ?? '')
    .replace(/\+?\d[\d\s\-().]{7,}\d/g, (match) =>
      match.replace(/\D/g, '').length >= 9 ? '***' : match
    )
    .replace(/\d{9,}/g, '***');
}

function describeRubikaError(err: unknown): string {
  if (err instanceof RubikaApiError) {
    const text = `${err.status ?? ''} ${err.statusDet ?? ''} ${err.message}`;
    if (/PHONE_CODE_INVALID|CODE_INVALID/i.test(text)) return 'The Rubika verification code is incorrect.';
    if (/PHONE_CODE_EXPIRED|CODE_EXPIRED/i.test(text)) {
      return 'The Rubika verification code expired. Request a new one.';
    }
    if (/NOT_REGISTERED|PHONE_NUMBER_UNOCCUPIED/i.test(text)) {
      return 'This phone number has no Rubika account.';
    }
    if (/PHONE_NUMBER_INVALID|INVALID_PHONE/i.test(text)) return 'Rubika rejected this phone number.';
    if (/PASS_KEY|PASSWORD|TwoStepRequired/i.test(text)) {
      return 'Rubika requires your two-step verification password.';
    }
    if (/TOO_MANY_REQUESTS|FLOOD|RATE_LIMIT/i.test(text)) {
      return 'Rubika is rate limiting requests. Wait a moment and try again.';
    }
    if (/AUTH|SESSION|UNAUTHORIZED|EXPIRED/i.test(text) || err.httpStatus === 401) {
      return 'The Rubika session expired. Link your Rubika account again.';
    }
    return redact(err.message);
  }
  return redact(err instanceof Error ? err.message : 'Rubika request failed.');
}

type PasswordPhase = 'password-before-code' | 'password-after-signin';

interface PendingRubikaAuth {
  attemptId: string;
  phoneDigits: string;
  phoneMasked: string;
  phoneCodeHash: string;
  api: RubikaApi;
  publicKeyPem: string;
  privateKeyPem: string;
  auth: string;
  startedAt: number;
  codeAttempts: number;
  phase: 'code' | PasswordPhase;
  authAfterSignIn?: string;
  userAfterSignIn?: RubikaUser;
}

export class RubikaConnector implements ProviderConnector {
  readonly platform = 'rubika' as const;

  private readonly workspaceId: string;
  private readonly onStateChange: StateListener;
  private readonly sessions: RubikaSessionStore;

  private api: RubikaApi | null = null;
  private state: ConnectorState = {
    platform: 'rubika',
    status: 'disconnected',
    updatedAt: new Date().toISOString(),
    revision: 0,
  };
  private revision = 0;
  private restoreStarted = false;
  private closed = false;
  private attemptId: string | null = null;
  private pendingAuth: PendingRubikaAuth | null = null;
  private lookupInFlight: { key: string; promise: Promise<LookupProfile> } | null = null;
  private lookupChain: Promise<unknown> = Promise.resolve();

  private rateTokens = RATE_CAPACITY;
  private rateUpdatedAt = Date.now();
  private lastRequestAt = 0;

  constructor(workspaceId: string, onStateChange: StateListener) {
    this.workspaceId = workspaceId;
    this.onStateChange = onStateChange;
    this.sessions = new RubikaSessionStore(workspaceId);
  }

  getState(): ConnectorState {
    return { ...this.state };
  }

  private setState(partial: Omit<ConnectorState, 'platform' | 'updatedAt' | 'revision'>): void {
    this.revision += 1;
    this.state = {
      platform: 'rubika',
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
      `[NexaID][rubika] ws=${this.workspaceId.slice(0, 8)}${attempt} ${event}${fields ? ` ${fields}` : ''}`
    );
  }

  private async acquireRateSlot(): Promise<void> {
    for (;;) {
      if (this.closed) throw new Error('The Rubika engine is shutting down.');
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

  async resume(): Promise<void> {
    if (this.restoreStarted || this.closed) return;
    this.restoreStarted = true;
    if (this.state.status === 'connected' || this.pendingAuth) return;

    const saved = await this.sessions.load();
    if (!saved) return;

    this.api = new RubikaApi({
      auth: saved.auth,
      privateKeyPem: saved.privateKeyPem,
      apiBase: config.rubikaApiBase,
    });
    this.logDiag('session restored');
    this.setState({
      status: 'connected',
      accountLabel: this.accountLabel(saved.name, saved.username),
      phoneMasked: saved.phoneMasked,
      message: 'Restored your Rubika session.',
    });
  }

  private accountLabel(name?: string, username?: string): string {
    const base = name?.trim() || (username ? `@${username}` : 'Rubika User');
    return username && !base.includes('@') ? `${base} (@${username})` : base;
  }

  async startPhoneAuth(phoneE164: string): Promise<ConnectorState> {
    if (this.closed) throw new Error('The Rubika engine is shutting down.');
    if (this.state.status === 'connected') {
      throw new Error('This workspace is already linked to Rubika. Disconnect it first.');
    }
    if (
      this.pendingAuth &&
      Date.now() - this.pendingAuth.startedAt < AUTH_WINDOW_MS &&
      (this.state.status === 'pending_code' || this.state.status === 'pending_password')
    ) {
      return this.getState();
    }

    this.attemptId = randomUUID().replace(/-/g, '').slice(0, 8);
    const digits = normalizeRubikaPhone(phoneE164);
    this.logDiag('login started', { phone: maskPhone(phoneE164) });
    this.setState({ status: 'connecting', message: 'Contacting Rubika...' });

    try {
      await this.acquireRateSlot();
      const auth = generateTemporaryAuth();
      const keys = generateKeyPair();
      const api = new RubikaApi({
        auth,
        privateKeyPem: keys.privateKeyPem,
        apiBase: config.rubikaApiBase,
      });
      const sent = await api.sendCode(digits);
      if (!sent.phoneCodeHash) throw new RubikaApiError('Rubika did not return a phone_code_hash.');

      this.pendingAuth = {
        attemptId: this.attemptId,
        phoneDigits: digits,
        phoneMasked: maskPhone(phoneE164),
        phoneCodeHash: sent.phoneCodeHash,
        api,
        publicKeyPem: keys.publicKeyPem,
        privateKeyPem: keys.privateKeyPem,
        auth,
        startedAt: Date.now(),
        codeAttempts: 0,
        phase: sent.status === 'SendPassKey' ? 'password-before-code' : 'code',
      };

      if (sent.status === 'SendPassKey') {
        this.setState({
          status: 'pending_password',
          phoneMasked: maskPhone(phoneE164),
          message: sent.hint
            ? `Rubika two-step verification (hint: ${sent.hint}).`
            : 'Rubika two-step verification is enabled. Enter your password.',
        });
      } else {
        this.setState({
          status: 'pending_code',
          phoneMasked: maskPhone(phoneE164),
          message: 'Enter the code Rubika sent to your Rubika app or by SMS.',
        });
      }
      return this.getState();
    } catch (err) {
      const message = describeRubikaError(err);
      this.logDiag('login start failed', { error: message });
      this.setState({ status: 'error', message });
      throw new Error(message);
    }
  }

  async verifyCode(code: string): Promise<ConnectorState> {
    const pending = this.pendingAuth;
    if (!pending || pending.phase !== 'code') {
      throw new Error('No active Rubika login. Request a code first.');
    }
    const clean = code.trim();
    if (!clean) throw new Error('Rubika verification code is required.');
    if (pending.codeAttempts >= MAX_CODE_ATTEMPTS) {
      throw new Error('Too many incorrect Rubika codes. Request a new one.');
    }

    this.attemptId = pending.attemptId;
    try {
      await this.acquireRateSlot();
      const result = await pending.api.signIn(
        pending.phoneDigits,
        pending.phoneCodeHash,
        clean,
        pending.publicKeyPem
      );

      if (result.auth) {
        pending.auth = result.auth;
        pending.api.auth = result.auth;
        pending.authAfterSignIn = result.auth;
        pending.userAfterSignIn = result.user ? mapRubikaUser(result.user) : undefined;
      }

      if (result.twoStepRequired) {
        pending.phase = 'password-after-signin';
        this.setState({
          status: 'pending_password',
          phoneMasked: pending.phoneMasked,
          message: 'Two-step verification is enabled. Enter your Rubika password.',
        });
        return this.getState();
      }

      if (!result.auth) throw new RubikaApiError('Rubika did not return a session auth.');
      return await this.finishAuth(result.auth, pending.userAfterSignIn);
    } catch (err) {
      const message = describeRubikaError(err);
      pending.codeAttempts += 1;
      this.logDiag('code verification failed', { attempt: pending.codeAttempts });
      this.setState({ status: 'pending_code', phoneMasked: pending.phoneMasked, message });
      throw new Error(message);
    }
  }

  async verifyPassword(password: string): Promise<ConnectorState> {
    const pending = this.pendingAuth;
    if (!pending) throw new Error('No active Rubika login. Request a code first.');
    if (!password) throw new Error('Rubika two-step verification password is required.');

    this.attemptId = pending.attemptId;
    try {
      await this.acquireRateSlot();

      if (pending.phase === 'password-before-code') {
        const sent = await pending.api.call(
          'sendCode',
          { phone_number: pending.phoneDigits, send_type: 'SMS', pass_key: password },
          { allowStatus: ['SendPassKey'] }
        );
        if (sent.status === 'SendPassKey') {
          throw new RubikaApiError('Rubika rejected the two-step verification password.');
        }
        const data = (sent.data ?? {}) as Record<string, unknown>;
        const hash = typeof data.phone_code_hash === 'string' ? data.phone_code_hash : pending.phoneCodeHash;
        pending.phoneCodeHash = hash;
        pending.phase = 'code';
        this.setState({
          status: 'pending_code',
          phoneMasked: pending.phoneMasked,
          message: 'Enter the code Rubika sent to your Rubika app or by SMS.',
        });
        return this.getState();
      }

      if (pending.phase === 'password-after-signin') {
        await pending.api.checkTwoStepPasscode(password);
        let user = pending.userAfterSignIn;
        if (!user?.guid) user = await pending.api.getUserInfo('');
        return await this.finishAuth(pending.authAfterSignIn ?? pending.auth, user);
      }

      throw new Error('Rubika is not waiting for a password.');
    } catch (err) {
      const message = describeRubikaError(err);
      this.logDiag('password verification failed', { error: message });
      this.setState({ status: 'pending_password', phoneMasked: pending.phoneMasked, message });
      throw new Error(message);
    }
  }

  private async finishAuth(auth: string, user?: RubikaUser): Promise<ConnectorState> {
    const pending = this.pendingAuth;
    const api = new RubikaApi({
      auth,
      privateKeyPem: pending?.privateKeyPem,
      apiBase: config.rubikaApiBase,
    });

    // A freshly signed-in auth is not usable for other RPCs until the device is registered.
    await api.registerDevice('NexaID').catch(() => undefined);

    let profile = user;
    try {
      profile = await api.getUserInfo(user?.guid ?? '');
    } catch {
      // The sign-in response already carries the user in most cases.
    }

    const now = new Date().toISOString();
    const saved: StoredRubikaSession = {
      auth,
      privateKeyPem: pending?.privateKeyPem ?? '',
      guid: profile?.guid ?? '',
      name: profile?.firstName,
      username: profile?.username,
      phoneMasked: pending?.phoneMasked,
      userAgent: 'NexaID',
      createdAt: now,
      updatedAt: now,
    };
    await this.sessions.save(saved);
    this.api = api;
    this.pendingAuth = null;
    this.logDiag('login completed', { user: saved.guid || 'unknown' });
    this.setState({
      status: 'connected',
      accountLabel: this.accountLabel(saved.name, saved.username),
      phoneMasked: saved.phoneMasked,
      message: 'Connected to Rubika.',
    });
    return this.getState();
  }

  async cancelAuth(): Promise<ConnectorState> {
    if (this.state.status === 'connected') return this.getState();
    this.pendingAuth = null;
    this.api = null;
    this.setState({ status: 'disconnected', message: 'Rubika login cancelled.' });
    return this.getState();
  }

  async disconnect(): Promise<void> {
    this.logDiag('disconnect requested');
    this.pendingAuth = null;
    if (this.api && this.state.status === 'connected') {
      await this.api.logout().catch(() => undefined);
    }
    this.api = null;
    await this.sessions.delete();
    this.setState({
      status: 'disconnected',
      message:
        'Rubika session removed. End the NexaID device in Rubika > Settings > Devices if you also want to revoke it remotely.',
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
        platform: 'rubika',
        found: false,
        status: 'not_connected',
        note: 'Connect your Rubika account first.',
        fetchedAt,
      };
    }

    const signal = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
    try {
      this.logDiag('lookup started', { phone: maskPhone(phone.e164) });
      await this.acquireRateSlot();

      // Snapshot the address book so a temporary contact can be removed afterwards without
      // touching a contact the user already had.
      const before = await api.getContacts().catch(() => []);
      const beforeIds = new Set(
        before.map((entry) => String((entry as { user_guid?: unknown }).user_guid ?? '')).filter(Boolean)
      );

      await this.acquireRateSlot();
      const added = await api.addAddressBook(phone.digits, 'NexaID', 'Lookup');

      let guid = this.extractUserGuid(added);
      if (!guid) {
        // Some server versions do not echo the user; diff the address book instead.
        const after = await api.getContacts().catch(() => []);
        const fresh = after
          .map((entry) => String((entry as { user_guid?: unknown }).user_guid ?? ''))
          .filter((id) => id && !beforeIds.has(id));
        if (fresh.length === 1) guid = fresh[0];
      }

      if (!guid) {
        return {
          platform: 'rubika',
          found: false,
          status: 'not_found',
          note: 'No Rubika user was found for this number (it may not be registered or may hide its phone number).',
          fetchedAt,
        };
      }

      const newlyAdded = !beforeIds.has(guid);
      try {
        if (newlyAdded) {
          // Remove the temporary address-book entry *before* reading the profile: while it
          // exists, Rubika returns our placeholder contact name as the user's name.
          await this.acquireRateSlot();
          await api.deleteContact(guid).catch(() => undefined);
        }

        await this.acquireRateSlot();
        const profile = await api.getUserInfo(guid);
        const avatarDataUrl = profile.avatarThumbnail
          ? `data:image/jpeg;base64,${profile.avatarThumbnail}`
          : undefined;

        const extraDetails: Array<{ label: string; value: string }> = [];
        if (profile.isOnline) extraDetails.push({ label: 'Online', value: 'Now' });
        else if (profile.lastOnline) {
          extraDetails.push({
            label: 'Last online',
            value: new Date(profile.lastOnline * 1000).toISOString(),
          });
        }

        const rawName = [profile.firstName, profile.lastName].filter(Boolean).join(' ').trim();
        // Defence in depth: never show the address-book placeholder even if cleanup failed.
        const displayName =
          rawName && rawName !== 'NexaID Lookup'
            ? rawName
            : profile.username
              ? `@${profile.username}`
              : phone.international;

        this.logDiag('lookup completed', { found: true });
        return {
          platform: 'rubika',
          found: true,
          status: 'found',
          displayName,
          firstName: profile.firstName,
          lastName: profile.lastName,
          username: profile.username,
          userId: guid,
          bio: profile.bio,
          avatarDataUrl,
          avatarDataUrls: avatarDataUrl ? [avatarDataUrl] : undefined,
          phone: profile.phone ? `+${profile.phone}` : phone.e164,
          extraDetails: extraDetails.length ? extraDetails : undefined,
          fetchedAt,
        };
      } finally {
        // Only remove the contact when it was created by this lookup (idempotent cleanup).
        if (newlyAdded) await api.deleteContact(guid).catch(() => undefined);
      }
    } catch (err) {
      const message = describeRubikaError(err);
      this.logDiag('lookup failed', { error: message });
      if (/session expired/i.test(message)) {
        this.api = null;
        await this.sessions.delete();
        this.setState({ status: 'disconnected', message });
      }
      return {
        platform: 'rubika',
        found: false,
        status: 'error',
        note: message,
        fetchedAt,
      };
    }
  }

  private extractUserGuid(payload: Record<string, unknown>): string | undefined {
    const candidates: unknown[] = [payload.user, payload];
    if (Array.isArray(payload.users)) candidates.push(payload.users[0]);
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== 'object') continue;
      const record = candidate as Record<string, unknown>;
      for (const field of ['user_guid', 'guid', 'object_guid']) {
        if (typeof record[field] === 'string' && record[field]) return record[field] as string;
      }
    }
    return undefined;
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.pendingAuth = null;
    this.api = null;
  }
}
