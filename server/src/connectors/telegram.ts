import fs from 'node:fs/promises';
import path from 'node:path';
import bigInt from 'big-integer';
import QRCode from 'qrcode';
import { Api, TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { config } from '../config.js';
import { withTimeout } from '../lib/async.js';
import type { NormalizedPhone } from '../phone/normalize.js';
import { maskPhone } from '../security/workspace.js';
import type { ConnectorState, LookupProfile, ProviderConnector } from './types.js';

/** Profile media is helpful, not essential: keep lookups fast and the response bounded. */
const MAX_PROFILE_PHOTOS = 4;
const MAX_PROFILE_PHOTO_BYTES = 4 * 1024 * 1024;
const PROFILE_PHOTO_TIMEOUT_MS = 8_000;

export interface TelegramStartPhoneOptions {
  phone: string;
  apiId?: number;
  apiHash?: string;
  forceSMS?: boolean;
}

export interface TelegramStartQrOptions {
  apiId?: number;
  apiHash?: string;
}

type StateListener = (state: ConnectorState) => void;

/**
 * Manages a single workspace's live Telegram MTProto client session.
 * Supports both Phone+OTP (+ optional 2FA) and QR Code login flows.
 *
 * The MTProto authorization key is written to disk after a successful login and reused on the
 * next start. Without that, every restart of the embedded engine (Android reclaims the process,
 * a crash, a watchdog restart) silently logged the user out of Telegram.
 */
export class TelegramConnector implements ProviderConnector {
  readonly platform = 'telegram' as const;

  private readonly workspaceId: string;
  private readonly sessionFile: string;
  private client: TelegramClient | null = null;
  private apiId: number | undefined;
  private apiHash: string | undefined;
  private pendingPhone: string | undefined;
  private pendingPhoneCodeHash: string | undefined;
  private pendingPasswordResolver: ((password: string) => void) | null = null;
  private pendingPasswordRejecter: ((err: Error) => void) | null = null;
  /**
   * Bumped on every reset. Async login flows capture it so a callback from an abandoned
   * attempt (a second QR request, a disconnect) can never overwrite the current state.
   */
  private authAttempt = 0;
  private restoreStarted = false;
  private revision = 0;
  private state: ConnectorState = {
    platform: 'telegram',
    status: 'disconnected',
    updatedAt: new Date().toISOString(),
    revision: 0,
  };

  private readonly onStateChange: StateListener;

  constructor(workspaceId: string, onStateChange: StateListener) {
    this.workspaceId = workspaceId;
    this.sessionFile = path.join(config.sessionStorageDir, this.workspaceId, 'telegram', 'session.json');
    this.onStateChange = onStateChange;
  }

  getState(): ConnectorState {
    return { ...this.state };
  }

  /**
   * Restores the saved MTProto session so a restart of the embedded engine does not log the
   * user out. Fails silently when there is nothing to restore, and drops the file when Telegram
   * no longer accepts it.
   */
  async resume(): Promise<void> {
    if (this.restoreStarted || this.client || this.state.status === 'connected') return;
    this.restoreStarted = true;

    let saved: { session?: string; apiId?: number; apiHash?: string } = {};
    try {
      saved = JSON.parse(await fs.readFile(this.sessionFile, 'utf8'));
    } catch {
      return;
    }

    const session = typeof saved.session === 'string' ? saved.session.trim() : '';
    // The credentials the session was created with must come back with it: the Android build
    // has no .env, so the user typed them into the dialog and they are not known otherwise.
    const apiId = saved.apiId ?? config.telegramApiId;
    const apiHash = saved.apiHash ?? config.telegramApiHash;
    if (!session || !apiId || !apiHash) return;

    this.setState({ status: 'connecting', message: 'Restoring your Telegram session...' });

    const client = new TelegramClient(new StringSession(session), apiId, apiHash, {
      connectionRetries: 3,
    });
    this.client = client;
    this.apiId = apiId;
    this.apiHash = apiHash;

    try {
      await client.connect();
      await client.getMe();
      await this.finalizeConnectedUser();
    } catch {
      await this.resetClient();
      await this.wipeSession();
      this.setState({
        status: 'disconnected',
        message: 'The saved Telegram session expired. Sign in again.',
      });
    }
  }

  private async saveSession(): Promise<void> {
    if (!this.client || !this.apiId || !this.apiHash) return;
    try {
      const session = this.client.session.save() as unknown as string;
      if (!session) return;
      await fs.mkdir(path.dirname(this.sessionFile), { recursive: true });
      await fs.writeFile(
        this.sessionFile,
        JSON.stringify({ session, apiId: this.apiId, apiHash: this.apiHash }),
        'utf8'
      );
    } catch {
      // A failed write only costs one extra sign-in later
    }
  }

  private async wipeSession(): Promise<void> {
    try {
      await fs.rm(this.sessionFile, { force: true });
    } catch {
      // Nothing to remove
    }
  }

  private setState(partial: Omit<ConnectorState, 'platform' | 'updatedAt' | 'revision'>): void {
    this.revision += 1;
    this.state = {
      platform: 'telegram',
      ...partial,
      updatedAt: new Date().toISOString(),
      revision: this.revision,
    };
    this.onStateChange(this.getState());
  }

  private resolveCredentials(apiId?: number, apiHash?: string): { apiId: number; apiHash: string } {
    const resolvedId = apiId ?? config.telegramApiId;
    const resolvedHash = apiHash?.trim() || config.telegramApiHash;

    if (!resolvedId || !Number.isFinite(resolvedId) || !resolvedHash) {
      throw new Error(
        'Telegram API ID and API Hash are required. Provide them in the connection dialog or configure TELEGRAM_API_ID / TELEGRAM_API_HASH on the server.'
      );
    }

    return { apiId: resolvedId, apiHash: resolvedHash };
  }

  private async resetClient(): Promise<void> {
    this.authAttempt += 1;
    if (this.pendingPasswordRejecter) {
      this.pendingPasswordRejecter(new Error('Telegram authentication reset.'));
      this.pendingPasswordResolver = null;
      this.pendingPasswordRejecter = null;
    }
    this.pendingPhone = undefined;
    this.pendingPhoneCodeHash = undefined;

    if (this.client) {
      try {
        await this.client.disconnect();
      } catch {
        // Ignore teardown errors on already-closed MTProto transports
      }
      this.client = null;
    }
  }

  async startPhoneAuth(options: TelegramStartPhoneOptions): Promise<ConnectorState> {
    const creds = this.resolveCredentials(options.apiId, options.apiHash);
    await this.resetClient();

    this.apiId = creds.apiId;
    this.apiHash = creds.apiHash;
    this.pendingPhone = options.phone;

    this.setState({
      status: 'connecting',
      message: 'Connecting to Telegram servers...',
    });

    const client = new TelegramClient(new StringSession(''), creds.apiId, creds.apiHash, {
      connectionRetries: 3,
    });
    this.client = client;

    try {
      await client.connect();
      const { phoneCodeHash, isCodeViaApp } = await client.sendCode(
        { apiId: creds.apiId, apiHash: creds.apiHash },
        options.phone,
        options.forceSMS ?? false
      );
      this.pendingPhoneCodeHash = phoneCodeHash;

      this.setState({
        status: 'pending_code',
        phoneMasked: maskPhone(options.phone),
        message: isCodeViaApp
          ? 'Verification code sent to your Telegram app.'
          : 'Verification code sent via SMS.',
      });
      return this.getState();
    } catch (err) {
      await this.resetClient();
      const message = err instanceof Error ? err.message : 'Failed to start Telegram login.';
      this.setState({ status: 'error', message });
      throw new Error(message);
    }
  }

  async verifyCode(code: string): Promise<ConnectorState> {
    if (!this.client || !this.pendingPhone || !this.pendingPhoneCodeHash || !this.apiId || !this.apiHash) {
      throw new Error('No active Telegram verification session. Request a code first.');
    }

    const cleanCode = code.trim();
    if (!cleanCode) {
      throw new Error('Verification code is required.');
    }

    try {
      await this.client.invoke(
        new Api.auth.SignIn({
          phoneNumber: this.pendingPhone,
          phoneCodeHash: this.pendingPhoneCodeHash,
          phoneCode: cleanCode,
        })
      );
      return await this.finalizeConnectedUser();
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      if (errorMessage.includes('SESSION_PASSWORD_NEEDED')) {
        this.setState({
          status: 'pending_password',
          phoneMasked: maskPhone(this.pendingPhone),
          message: 'Two-step verification is enabled. Enter your Telegram 2FA password.',
        });
        return this.getState();
      }
      this.setState({
        status: 'pending_code',
        phoneMasked: maskPhone(this.pendingPhone),
        message: `Verification failed: ${errorMessage}`,
      });
      throw new Error(errorMessage);
    }
  }

  async verifyPassword(password: string): Promise<ConnectorState> {
    if (!this.client || !this.apiId || !this.apiHash) {
      throw new Error('No active Telegram session.');
    }

    const cleanPassword = password;
    if (!cleanPassword) {
      throw new Error('2FA password is required.');
    }

    if (this.pendingPasswordResolver) {
      this.pendingPasswordResolver(cleanPassword);
      this.pendingPasswordResolver = null;
      this.pendingPasswordRejecter = null;
      return this.getState();
    }

    try {
      await this.client.signInWithPassword(
        { apiId: this.apiId, apiHash: this.apiHash },
        {
          password: async () => cleanPassword,
          onError: async (err) => {
            throw err;
          },
        }
      );
      return await this.finalizeConnectedUser();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid 2FA password.';
      this.setState({
        status: 'pending_password',
        phoneMasked: this.pendingPhone ? maskPhone(this.pendingPhone) : undefined,
        message: `2FA verification failed: ${message}`,
      });
      throw new Error(message);
    }
  }

  async startQrAuth(options: TelegramStartQrOptions = {}): Promise<ConnectorState> {
    const creds = this.resolveCredentials(options.apiId, options.apiHash);
    await this.resetClient();
    const attempt = this.authAttempt;

    this.apiId = creds.apiId;
    this.apiHash = creds.apiHash;

    this.setState({
      status: 'connecting',
      message: 'Generating Telegram QR login token...',
    });

    const client = new TelegramClient(new StringSession(''), creds.apiId, creds.apiHash, {
      connectionRetries: 3,
    });
    this.client = client;

    try {
      await client.connect();

      // Run QR sign-in asynchronously while broadcasting QR updates to the UI
      void client
        .signInUserWithQrCode(
          { apiId: creds.apiId, apiHash: creds.apiHash },
          {
            qrCode: async (qr) => {
              if (attempt !== this.authAttempt) return;
              const loginUrl = `tg://login?token=${qr.token.toString('base64url')}`;
              const qrDataUrl = await QRCode.toDataURL(loginUrl, {
                width: 260,
                margin: 2,
              });
              if (attempt !== this.authAttempt) return;
              this.setState({
                status: 'pending_qr',
                qrDataUrl,
                message: 'Scan this QR code in Telegram > Settings > Devices > Link Desktop Device.',
              });
            },
            password: async (hint) => {
              if (attempt !== this.authAttempt) {
                throw new Error('Telegram authentication reset.');
              }
              this.setState({
                status: 'pending_password',
                message: hint
                  ? `Two-step verification required (Hint: ${hint}).`
                  : 'Two-step verification required. Enter your Telegram password.',
              });
              return await new Promise<string>((resolve, reject) => {
                this.pendingPasswordResolver = resolve;
                this.pendingPasswordRejecter = reject;
              });
            },
            onError: async (err) => {
              if (attempt !== this.authAttempt) return true;
              const msg = err.message || 'Telegram QR login error.';
              this.setState({ status: 'error', message: msg });
              return true;
            },
          }
        )
        .then(async () => {
          if (attempt !== this.authAttempt) return;
          await this.finalizeConnectedUser();
        })
        .catch((err) => {
          // A cancelled or replaced attempt must not touch the state of the current one.
          if (attempt !== this.authAttempt) return;
          const msg = err instanceof Error ? err.message : 'Telegram QR login cancelled.';
          if (this.state.status !== 'disconnected') {
            this.setState({ status: 'error', message: msg });
          }
        });

      return this.getState();
    } catch (err) {
      await this.resetClient();
      const message = err instanceof Error ? err.message : 'Failed to initialize Telegram QR login.';
      this.setState({ status: 'error', message });
      throw new Error(message);
    }
  }

  private async finalizeConnectedUser(): Promise<ConnectorState> {
    if (!this.client) {
      throw new Error('Telegram client is not initialized.');
    }

    const me = await this.client.getMe();
    const labelParts = [me.firstName, me.lastName].filter(Boolean);
    const displayName =
      labelParts.join(' ').trim() || (me.username ? `@${me.username}` : 'Telegram User');
    const masked = me.phone ? maskPhone(`+${me.phone}`) : this.pendingPhone ? maskPhone(this.pendingPhone) : undefined;

    this.pendingPhone = undefined;
    this.pendingPhoneCodeHash = undefined;

    this.setState({
      status: 'connected',
      accountLabel: me.username ? `${displayName} (@${me.username})` : displayName,
      phoneMasked: masked,
      message: 'Connected to Telegram.',
    });

    // Persist the authorization key so an engine restart keeps the user signed in.
    await this.saveSession();

    return this.getState();
  }

  async lookup(phone: NormalizedPhone): Promise<LookupProfile> {
    const fetchedAt = new Date().toISOString();

    if (!this.client || this.state.status !== 'connected') {
      return {
        platform: 'telegram',
        found: false,
        status: 'not_connected',
        note: 'Connect your Telegram account first to look up this number.',
        fetchedAt,
      };
    }

    try {
      const clientId = bigInt(Date.now());
      const imported = await this.client.invoke(
        new Api.contacts.ImportContacts({
          contacts: [
            new Api.InputPhoneContact({
              clientId,
              phone: phone.e164,
              firstName: 'NexaID',
              lastName: 'Lookup',
            }),
          ],
        })
      );

      const user = imported.users.find((entity): entity is Api.User => entity instanceof Api.User);

      if (!user) {
        // Nothing came back, but the import may still have created a contact: clean it up.
        await this.client
          .invoke(new Api.contacts.DeleteByPhones({ phones: [phone.e164] }))
          .catch(() => undefined);

        return {
          platform: 'telegram',
          found: false,
          status: 'not_found',
          note: 'No Telegram account was returned (either unregistered or hidden by user phone privacy settings).',
          fetchedAt,
        };
      }

      // Remove the temporary contact immediately so the user's contact list stays clean
      try {
        await this.client.invoke(
          new Api.contacts.DeleteContacts({
            id: [
              new Api.InputUser({
                userId: user.id,
                accessHash: user.accessHash ?? bigInt.zero,
              }),
            ],
          })
        );
      } catch {
        // Fallback cleanup by phone if entity deletion fails
        await this.client.invoke(
          new Api.contacts.DeleteByPhones({ phones: [phone.e164] })
        ).catch(() => undefined);
      }

      const inputUser = new Api.InputUser({
        userId: user.id,
        accessHash: user.accessHash ?? bigInt.zero,
      });

      let userFull: Api.UserFull | undefined;
      let fullUsers: Api.TypeUser[] = [];
      try {
        const full = await this.client.invoke(new Api.users.GetFullUser({ id: inputUser }));
        userFull = full.fullUser instanceof Api.UserFull ? full.fullUser : undefined;
        fullUsers = full.users;
      } catch {
        // Full profile retrieval is optional and may fail for restricted entities
      }

      // The entity returned by `importContacts` can carry the *temporary contact name* we sent
      // ("NexaID Lookup"). `GetFullUser` returns the authoritative user entity, so prefer it.
      const authoritativeUser = fullUsers.find(
        (entity): entity is Api.User =>
          entity instanceof Api.User && entity.id.toString() === user.id.toString()
      );
      const profile = authoritativeUser ?? user;
      const placeholderName = profile.firstName === 'NexaID' && profile.lastName === 'Lookup';
      const usernames = collectUsernames(profile);
      const nameParts = [profile.firstName, profile.lastName].filter(Boolean).join(' ').trim();
      const displayName =
        (!placeholderName && nameParts) ||
        (usernames[0] ? `@${usernames[0]}` : undefined) ||
        'Telegram User';

      const avatarDataUrls = await this.downloadProfilePhotos(profile, inputUser, userFull);

      const birthday = formatBirthday(userFull?.birthday);
      const extraDetails: Array<{ label: string; value: string }> = [];
      if (userFull?.commonChatsCount) {
        extraDetails.push({ label: 'Common chats', value: String(userFull.commonChatsCount) });
      }
      if (avatarDataUrls.length > 1) {
        extraDetails.push({ label: 'Profile photos', value: String(avatarDataUrls.length) });
      }
      if (profile.restricted) extraDetails.push({ label: 'Restricted', value: 'Yes' });
      if (profile.scam) extraDetails.push({ label: 'Flagged', value: 'Scam' });
      if (profile.fake) extraDetails.push({ label: 'Flagged', value: 'Fake account' });

      return {
        platform: 'telegram',
        found: true,
        status: 'found',
        displayName,
        firstName: placeholderName ? undefined : profile.firstName || undefined,
        lastName: placeholderName ? undefined : profile.lastName || undefined,
        username: usernames[0],
        usernames: usernames.length > 1 ? usernames : undefined,
        userId: profile.id.toString(),
        bio: userFull?.about || undefined,
        avatarDataUrl: avatarDataUrls[0],
        avatarDataUrls: avatarDataUrls.length ? avatarDataUrls : undefined,
        phone: profile.phone ? `+${profile.phone}` : phone.e164,
        lastSeen: formatTelegramStatus(profile.status),
        isBot: Boolean(profile.bot),
        isVerified: Boolean(profile.verified),
        isPremium: Boolean(profile.premium),
        birthday,
        commonChatsCount: userFull?.commonChatsCount || undefined,
        extraDetails: extraDetails.length ? extraDetails : undefined,
        fetchedAt,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Telegram lookup failed.';
      return {
        platform: 'telegram',
        found: false,
        status: 'error',
        note: message,
        fetchedAt,
      };
    }
  }

  /**
   * Downloads every profile photo Telegram exposes for the user (current photo first, then the
   * gallery), bounded in count, size and time so a lookup stays fast on a mobile connection.
   */
  private async downloadProfilePhotos(
    user: Api.User,
    inputUser: Api.InputUser,
    userFull: Api.UserFull | undefined
  ): Promise<string[]> {
    const client = this.client;
    if (!client) return [];

    const dataUrls: string[] = [];
    const seen = new Set<string>();

    const addPhoto = async (photo: Api.TypePhoto | undefined): Promise<void> => {
      if (!(photo instanceof Api.Photo)) return;
      const key = photo.id.toString();
      if (seen.has(key) || dataUrls.length >= MAX_PROFILE_PHOTOS) return;
      seen.add(key);
      try {
        // The runtime accepts Api.Photo here even though the public type only lists media.
        const data = await withTimeout(
          client.downloadMedia(photo as unknown as Api.TypeMessageMedia, {}),
          PROFILE_PHOTO_TIMEOUT_MS,
          'Telegram profile photo download'
        );
        if (
          typeof data !== 'string' &&
          data &&
          data.length > 0 &&
          data.length <= MAX_PROFILE_PHOTO_BYTES
        ) {
          dataUrls.push(`data:image/jpeg;base64,${data.toString('base64')}`);
        }
      } catch {
        // Skip a photo that cannot be downloaded; the rest of the profile is still returned.
      }
    };

    await addPhoto(userFull?.profilePhoto);
    if (dataUrls.length === 0) {
      // Older servers may not include the current photo in the full user object.
      try {
        const fallback = await withTimeout(
          client.downloadProfilePhoto(user, { isBig: true }),
          PROFILE_PHOTO_TIMEOUT_MS,
          'Telegram profile photo download'
        );
        if (
          Buffer.isBuffer(fallback) &&
          fallback.length > 0 &&
          fallback.length <= MAX_PROFILE_PHOTO_BYTES
        ) {
          dataUrls.push(`data:image/jpeg;base64,${fallback.toString('base64')}`);
        }
      } catch {
        // No accessible photo
      }
    }

    try {
      const gallery = await client.invoke(
        new Api.photos.GetUserPhotos({
          userId: inputUser,
          offset: 0,
          maxId: bigInt.zero,
          limit: MAX_PROFILE_PHOTOS * 2,
        })
      );
      const photos = (gallery as { photos?: Api.TypePhoto[] }).photos ?? [];
      for (const photo of photos) {
        if (dataUrls.length >= MAX_PROFILE_PHOTOS) break;
        await addPhoto(photo);
      }
    } catch {
      // The photo gallery is private or unavailable; the current photo is enough.
    }

    return dataUrls.slice(0, MAX_PROFILE_PHOTOS);
  }

  async disconnect(): Promise<void> {
    if (this.client && this.state.status === 'connected') {
      try {
        await this.client.invoke(new Api.auth.LogOut());
      } catch {
        // Still clear local transport even if remote logout rejects
      }
    }
    await this.resetClient();
    await this.wipeSession();
    this.restoreStarted = true;
    this.setState({
      status: 'disconnected',
      message: 'Telegram session disconnected and wiped.',
    });
  }

  /**
   * Transport-only stop for process shutdown: closes the MTProto connection but keeps the
   * session file, so the next start restores the same signed-in account (`resume()`).
   */
  async shutdown(): Promise<void> {
    if (!this.client) return;
    try {
      await this.client.disconnect();
    } catch {
      // A transport that is already gone is fine on shutdown
    }
  }
}

/** Primary username plus every other active public handle. */
function collectUsernames(user: Api.User): string[] {
  const names = new Set<string>();
  const primary = user.username?.trim();
  if (primary) names.add(primary);
  for (const entry of user.usernames ?? []) {
    if (entry instanceof Api.Username && entry.active !== false && entry.username) {
      names.add(entry.username);
    }
  }
  return [...names];
}

/** Formats a Telegram birthday without Intl (the embedded Android engine has no ICU). */
function formatBirthday(birthday: Api.TypeBirthday | undefined): string | undefined {
  if (!(birthday instanceof Api.Birthday)) return undefined;
  const months = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ];
  const month = months[birthday.month - 1] ?? String(birthday.month);
  return `${month} ${birthday.day}${birthday.year ? ` ${birthday.year}` : ''}`;
}

function formatTelegramStatus(status: Api.TypeUserStatus | undefined): string | undefined {
  if (!status) return undefined;
  if (status instanceof Api.UserStatusOnline) return 'Online now';
  if (status instanceof Api.UserStatusRecently) return 'Last seen recently';
  if (status instanceof Api.UserStatusLastWeek) return 'Last seen within a week';
  if (status instanceof Api.UserStatusLastMonth) return 'Last seen within a month';
  if (status instanceof Api.UserStatusOffline) {
    return `Last seen ${new Date(status.wasOnline * 1000).toLocaleString()}`;
  }
  return undefined;
}
