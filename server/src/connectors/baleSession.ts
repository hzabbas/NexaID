/**
 * Encrypted persistence for Bale account sessions.
 *
 * The session JWT is a bearer token: anyone holding it can act as the account. It is therefore
 * never stored in clear text. Files are written atomically with mode 0600 inside a 0700 folder:
 *
 *   <SESSION_STORAGE_DIR>/<workspaceId>/bale/session.enc   AES-256-GCM envelope
 *   <SESSION_STORAGE_DIR>/<workspaceId>/bale/device.json   device hash (not secret)
 *   <SESSION_STORAGE_DIR>/.bale-session.key                fallback key file (0600)
 *
 * The key comes from BALE_SESSION_KEY when set (64 hex chars or base64 of 32 bytes), which is the
 * recommended deployment mode. Without it a random key file is generated next to the sessions;
 * that protects against casual reads but not against someone who can read the whole session
 * directory. On Android the next step is to wrap that key with the Android Keystore.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';

const ENVELOPE_VERSION = 1;
const KEY_FILE_NAME = '.bale-session.key';
const SESSION_FILE_NAME = 'session.enc';
const DEVICE_FILE_NAME = 'device.json';

export interface StoredBaleSession {
  jwt: string;
  userId?: string | undefined;
  name?: string | undefined;
  username?: string | undefined;
  phoneMasked?: string | undefined;
  createdAt: string;
  updatedAt: string;
  /** JWT expiry in ms since epoch, decoded for display only (never trusted for auth). */
  expiresAt?: number | undefined;
}

interface SessionEnvelope {
  v: number;
  iv: string;
  tag: string;
  data: string;
}

/** Reads `exp` from a JWT payload without verifying it; only used to warn about expiry. */
export function jwtExpiry(jwt: string): number | undefined {
  const part = jwt.split('.')[1];
  if (!part) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as {
      exp?: unknown;
    };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

function parseKey(raw: string | undefined): Buffer | null {
  const value = raw?.trim();
  if (!value) return null;
  if (/^[0-9a-f]{64}$/i.test(value)) return Buffer.from(value, 'hex');
  try {
    const decoded = Buffer.from(value, 'base64');
    if (decoded.length === 32) return decoded;
  } catch {
    // Not base64
  }
  return null;
}

async function writeFileAtomic(filePath: string, data: string): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(tempPath, data, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tempPath, filePath);
    await fs.chmod(filePath, 0o600).catch(() => undefined);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export class BaleSessionStore {
  readonly dir: string;
  private readonly sessionFile: string;
  private readonly deviceFile: string;
  private keyPromise: Promise<Buffer> | null = null;

  constructor(workspaceId: string) {
    this.dir = path.join(config.sessionStorageDir, workspaceId, 'bale');
    this.sessionFile = path.join(this.dir, SESSION_FILE_NAME);
    this.deviceFile = path.join(this.dir, DEVICE_FILE_NAME);
  }

  private async key(): Promise<Buffer> {
    const fromEnv = parseKey(process.env.BALE_SESSION_KEY);
    if (fromEnv) return fromEnv;
    if (!this.keyPromise) {
      this.keyPromise = (async () => {
        const keyFile = path.join(config.sessionStorageDir, KEY_FILE_NAME);
        try {
          const existing = parseKey(await fs.readFile(keyFile, 'utf8'));
          if (existing) return existing;
        } catch {
          // Generate the install key below
        }
        await fs.mkdir(config.sessionStorageDir, { recursive: true });
        const generated = crypto.randomBytes(32);
        await writeFileAtomic(keyFile, generated.toString('hex'));
        return generated;
      })();
    }
    return this.keyPromise;
  }

  async save(session: StoredBaleSession): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const key = await this.key();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify(session), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const envelope: SessionEnvelope = {
      v: ENVELOPE_VERSION,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: ciphertext.toString('base64'),
    };
    await writeFileAtomic(this.sessionFile, JSON.stringify(envelope));
  }

  async load(): Promise<StoredBaleSession | null> {
    try {
      const envelope = JSON.parse(await fs.readFile(this.sessionFile, 'utf8')) as SessionEnvelope;
      if (envelope.v !== ENVELOPE_VERSION) return null;
      const key = await this.key();
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(envelope.iv, 'base64')
      );
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(envelope.data, 'base64')),
        decipher.final(),
      ]);
      const session = JSON.parse(plaintext.toString('utf8')) as StoredBaleSession;
      return typeof session.jwt === 'string' && session.jwt ? session : null;
    } catch {
      // Missing, corrupt or encrypted with another key: treat as "not linked".
      return null;
    }
  }

  async delete(): Promise<void> {
    await fs.rm(this.sessionFile, { force: true }).catch(() => undefined);
  }

  /** Stable per-install device id, reused across logins so Bale lists one device. */
  async deviceHash(): Promise<string> {
    try {
      const saved = JSON.parse(await fs.readFile(this.deviceFile, 'utf8')) as {
        deviceHash?: unknown;
      };
      if (typeof saved.deviceHash === 'string' && saved.deviceHash) return saved.deviceHash;
    } catch {
      // Create one below
    }
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const deviceHash = crypto.randomUUID().replace(/-/g, '');
    await writeFileAtomic(this.deviceFile, JSON.stringify({ deviceHash }));
    return deviceHash;
  }
}
