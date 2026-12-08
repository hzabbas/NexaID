/**
 * Minimal Rubika Protocol-V6 transport and the RPCs NexaID uses.
 *
 * Requests are JSON over HTTPS POST to a Rubika data-centre host:
 *   { api_version, auth: <disguised>, data_enc: <AES-CBC(base64)>, sign?: <RSA-SHA256> }
 * The response is either plain JSON or another `data_enc` payload encrypted with the same key.
 *
 * Independent NexaID implementation, informed by public Rubika client research.
 */
import {
  decryptAuth,
  decryptPayload,
  disguiseAuth,
  encryptPayload,
  signPayload,
} from './rubikaCrypto.js';

const DC_DISCOVERY_URL = 'https://getdcmess.iranlms.ir';

/** Discovered data-centre base, shared by every RubikaApi instance in the process. */
let cachedApiBase: string | null = null;
let discoveryInFlight: Promise<string> | null = null;

/**
 * The web-client descriptor Rubika expects inside the encrypted envelope.
 * Authenticated RPCs are rejected (INVALID_INPUT) for the PWA descriptor, so the Web one is used
 * for every call here. `app_version` is the version the current web client reports.
 */
const CLIENT_DESCRIPTOR = {
  app_name: 'Main',
  app_version: '4.4.34',
  platform: 'Web',
  package: 'web.rubika.ir',
  lang_code: 'fa',
};
/** Kept stable across login and lookup: Bale/Rubika sessions can be bound to the client. */
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:161.0) Gecko/20100101 Firefox/161.0';

type Json = Record<string, unknown>;

const asRecord = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;
const asNumber = (value: unknown): number | undefined => {
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
};

export class RubikaApiError extends Error {
  readonly status: string | undefined;
  readonly statusDet: string | undefined;
  readonly httpStatus: number | undefined;

  constructor(
    message: string,
    options: { status?: string | undefined; statusDet?: string | undefined; httpStatus?: number | undefined } = {}
  ) {
    super(message);
    this.name = 'RubikaApiError';
    this.status = options.status;
    this.statusDet = options.statusDet;
    this.httpStatus = options.httpStatus;
  }
}

export interface RubikaUser {
  guid: string;
  firstName?: string | undefined;
  lastName?: string | undefined;
  username?: string | undefined;
  bio?: string | undefined;
  phone?: string | undefined;
  isOnline?: boolean | undefined;
  lastOnline?: number | undefined;
  avatarThumbnail?: string | undefined;
}

export interface RubikaSignInResult {
  auth?: string | undefined;
  twoStepRequired?: boolean | undefined;
  user?: Json | undefined;
}

export interface RubikaApiOptions {
  auth: string;
  privateKeyPem?: string | undefined;
  apiBase?: string | undefined;
}

/** Normalizes Iranian phone numbers to Rubika's `98...` form. */
export function normalizeRubikaPhone(input: string): string {
  let digits = String(input).replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0')) digits = `98${digits.slice(1)}`;
  else if (digits.length === 10 && digits.startsWith('9')) digits = `98${digits}`;
  return digits;
}

export class RubikaApi {
  auth: string;
  privateKeyPem: string | undefined;
  /** Client descriptor sent inside the encrypted envelope; overridable for diagnostics. */
  client: Record<string, string> = CLIENT_DESCRIPTOR;
  readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(
    { auth, privateKeyPem, apiBase }: RubikaApiOptions,
    options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}
  ) {
    this.auth = auth;
    this.privateKeyPem = privateKeyPem;
    // Empty means "discover the current data centre on first use".
    this.apiBase = apiBase ? apiBase.replace(/\/+$/, '') : '';
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  /** Rubika rotates DC hosts; the discovery endpoint returns the current ones. */
  private async resolveApiBase(signal?: AbortSignal): Promise<string> {
    if (cachedApiBase) return cachedApiBase;
    if (!discoveryInFlight) {
      discoveryInFlight = (async () => {
        const response = await this.fetchImpl(DC_DISCOVERY_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            api_version: 4,
            client: CLIENT_DESCRIPTOR,
            method: 'getDCs',
          }),
          signal,
        });
        if (!response.ok) {
          throw new RubikaApiError(`Rubika DC discovery failed (HTTP ${response.status}).`);
        }
        const json = asRecord(await response.json());
        const data = asRecord(json.data);
        const urls = data.default_api_urls;
        const first = Array.isArray(urls) ? urls[0] : undefined;
        if (typeof first !== 'string' || !first) {
          throw new RubikaApiError('Rubika DC discovery returned no API hosts.');
        }
        cachedApiBase = first.replace(/\/+$/, '');
        return cachedApiBase;
      })().finally(() => {
        discoveryInFlight = null;
      });
    }
    return discoveryInFlight;
  }

  async call(
    method: string,
    input: Json = {},
    {
      apiVersion = '6',
      allowStatus = [],
      temporary = false,
      signed,
      plainAuth,
      signal,
    }: {
      apiVersion?: string;
      allowStatus?: string[];
      /** Login calls have no session yet: send the raw token as `tmp_session`. */
      temporary?: boolean;
      /** Override whether the request carries an RSA signature. */
      signed?: boolean;
      /** Send the auth token without the substitution disguise (diagnostics only). */
      plainAuth?: boolean;
      signal?: AbortSignal | undefined;
    } = {}
  ): Promise<Json> {
    const dataEnc = encryptPayload({ method, input, client: this.client }, this.auth);
    const body: Json = {
      api_version: apiVersion,
      [temporary ? 'tmp_session' : 'auth']: temporary
        ? this.auth
        : plainAuth
          ? this.auth
          : disguiseAuth(this.auth),
      data_enc: dataEnc,
    };
    // Authenticated calls are always signed; temporary login calls match the web client,
    // which computes a signature over data_enc as well (kept overridable while the
    // undocumented handshake is being verified).
    if ((signed ?? !temporary) && this.privateKeyPem) {
      body.sign = signPayload(dataEnc, this.privateKeyPem);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), this.timeoutMs);
    const onAbort = () => controller.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const apiBase = this.apiBase || (await this.resolveApiBase(signal));
      let response: Response;
      try {
        response = await this.fetchImpl(`${apiBase}/`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json; charset=utf-8',
            origin: 'https://web.rubika.ir',
            referer: 'https://web.rubika.ir/',
            'user-agent': USER_AGENT,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new RubikaApiError(`Rubika ${method}: network error: ${reason}`);
      }

      if (!response.ok) {
        throw new RubikaApiError(`Rubika ${method}: HTTP ${response.status}`, {
          httpStatus: response.status,
        });
      }

      let json: Json;
      try {
        json = asRecord(await response.json());
      } catch {
        throw new RubikaApiError(`Rubika ${method}: invalid JSON response`);
      }

      let data = json;
      if (typeof json.data_enc === 'string') {
        try {
          data = asRecord(decryptPayload(json.data_enc, this.auth));
        } catch {
          throw new RubikaApiError(`Rubika ${method}: could not decrypt the response`);
        }
      }

      const status = asString(data.status);
      const statusDet = asString(data.status_det);
      if (status && status !== 'OK' && !allowStatus.includes(status)) {
        throw new RubikaApiError(
          `Rubika ${method}: ${status}${statusDet && statusDet !== status ? ` (${statusDet})` : ''}`,
          { status, statusDet }
        );
      }
      return data;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  // ---- auth -------------------------------------------------------------------

  async sendCode(phone: string): Promise<{ phoneCodeHash?: string; status?: string; hint?: string }> {
    const response = await this.call(
      'sendCode',
      { phone_number: phone, send_type: 'SMS' },
      { allowStatus: ['SendPassKey'], temporary: true }
    );
    const data = asRecord(response.data);
    return {
      phoneCodeHash: asString(data.phone_code_hash) ?? asString(response.phone_code_hash),
      status: asString(response.status) ?? asString(data.status),
      hint: asString(data.hint_pass_key) ?? asString(response.hint_pass_key),
    };
  }

  async signIn(
    phone: string,
    phoneCodeHash: string,
    code: string,
    publicKeyPem: string,
    options: { signed?: boolean } = {}
  ): Promise<RubikaSignInResult> {
    // Rubika expects the public key as the disguised base64 of the PEM text, not raw PEM.
    const encodedPublicKey = disguiseAuth(Buffer.from(publicKeyPem, 'utf8').toString('base64'));
    const response = await this.call(
      'signIn',
      {
        phone_number: phone,
        phone_code_hash: phoneCodeHash,
        phone_code: code,
        public_key: encodedPublicKey,
      },
      { allowStatus: ['TwoStepRequired'], temporary: true, signed: options.signed }
    );
    const data = asRecord(response.data);
    const encryptedAuth = asString(data.auth) ?? asString(response.auth);
    const twoStepRequired =
      asString(response.status) === 'TwoStepRequired' ||
      asString(data.status) === 'TwoStepRequired';

    if (!encryptedAuth) return { twoStepRequired, user: asRecord(data.user) };
    if (!this.privateKeyPem) throw new RubikaApiError('Rubika: missing private key for sign-in.');
    return {
      auth: decryptAuth(this.privateKeyPem, encryptedAuth),
      twoStepRequired,
      user: asRecord(data.user),
    };
  }

  async checkTwoStepPasscode(password: string): Promise<Json> {
    return this.call('checkTwoStepPasscode', { password });
  }

  async registerDevice(deviceName: string): Promise<Json> {
    // Field set matches web.rubika.ir's AuthService.registerDevice exactly.
    return this.call('registerDevice', {
      token_type: 'Web',
      token: '',
      app_version: 'WB_4.4.34',
      lang_code: 'fa',
      system_version: 'Windows 10',
      device_model: deviceName,
      device_hash: `NexaID-${this.auth.slice(0, 8)}`,
    });
  }

  async logout(): Promise<Json> {
    return this.call('logout', {});
  }

  // ---- users ------------------------------------------------------------------

  async getUserInfo(userGuid: string): Promise<RubikaUser> {
    const response = await this.call('getUserInfo', userGuid ? { user_guid: userGuid } : {});
    return mapRubikaUser(asRecord(response.data).user ?? response.user);
  }

  async getAbsObjects(guids: readonly string[]): Promise<Json[]> {
    if (!guids.length) return [];
    const response = await this.call('getAbsObjects', { objects_guids: guids.slice(0, 50) });
    const data = asRecord(response.data);
    const list = data.abs_objects;
    return Array.isArray(list) ? list.map(asRecord) : [];
  }

  async addAddressBook(phone: string, firstName: string, lastName: string): Promise<Json> {
    const response = await this.call('addAddressBook', {
      phone,
      first_name: firstName,
      last_name: lastName,
    });
    return asRecord(response.data);
  }

  async getContacts(): Promise<Json[]> {
    const response = await this.call('getContacts', {});
    const data = asRecord(response.data);
    const users = data.users;
    return Array.isArray(users) ? users.map(asRecord) : [];
  }

  async getContactsUpdates(state?: string): Promise<Json> {
    const response = await this.call('getContactsUpdates', state ? { state } : {});
    return asRecord(response.data);
  }

  async deleteContact(userGuid: string): Promise<Json> {
    return this.call('deleteContact', { user_guid: userGuid });
  }
}

export function mapRubikaUser(raw: unknown): RubikaUser {
  const user = asRecord(raw);
  return {
    guid: asString(user.user_guid) ?? asString(user.guid) ?? '',
    firstName: asString(user.first_name),
    lastName: asString(user.last_name),
    username: asString(user.username),
    bio: asString(user.bio),
    phone: asString(user.phone),
    isOnline: typeof user.is_online === 'boolean' ? user.is_online : undefined,
    lastOnline: asNumber(user.last_online),
    avatarThumbnail: asString(user.avatar_thumbnail),
  };
}
