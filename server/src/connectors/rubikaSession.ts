/**
 * Encrypted persistence for Rubika account sessions.
 *
 * A Rubika session contains the permanent auth token AND the RSA private key used to sign
 * requests - it is account-equivalent. Files are written atomically with mode 0600 inside a
 * 0700 folder and encrypted with AES-256-GCM:
 *
 *   <SESSION_STORAGE_DIR>/<workspaceId>/rubika/session.enc
 *
 * Key sources, in order:
 *   1. NEXAID_SESSION_KEY            (generic deployment key)
 *   2. BALE_SESSION_KEY              (the Android Keystore-unwrapped key already passed by
 *                                    SessionKeyProvider.kt to the embedded engine)
 *   3. RUBIKA_SESSION_KEY            (Bale-specific override)
 *   4. <SESSION_STORAGE_DIR>/.rubika-session.key  (fallback; obfuscation only)
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';

const ENVELOPE_VERSION = 1;
const KEY_FILE_NAME = '.rubika-session.key';
const SESSION_FILE_NAME = 'session.enc';

export interface StoredRubikaSession {
  auth: string;
  privateKeyPem: string;
  guid: string;
  name?: string | undefined;
  username?: string | undefined;
  phoneMasked?: string | undefined;
  userAgent?: string | undefined;
  createdAt: string;
  updatedAt: string;
}

interface SessionEnvelope {
  v: number;
  iv: string;
  tag: string;
  data: string;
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

export class RubikaSessionStore {
  readonly dir: string;
  readonly sessionFile: string;
  private keyPromise: Promise<Buffer> | null = null;

  constructor(workspaceId: string) {
    this.dir = path.join(config.sessionStorageDir, workspaceId, 'rubika');
    this.sessionFile = path.join(this.dir, SESSION_FILE_NAME);
  }

  private async key(): Promise<Buffer> {
    const fromEnv =
      parseKey(process.env.NEXAID_SESSION_KEY) ??
      parseKey(process.env.BALE_SESSION_KEY) ??
      parseKey(process.env.RUBIKA_SESSION_KEY);
    if (fromEnv) return fromEnv;

    if (!this.keyPromise) {
      this.keyPromise = (async () => {
        const keyFile = path.join(config.sessionStorageDir, KEY_FILE_NAME);
        try {
          const existing = parseKey(await fs.readFile(keyFile, 'utf8'));
          if (existing) return existing;
        } catch {
          // Generate below
        }
        await fs.mkdir(config.sessionStorageDir, { recursive: true });
        const generated = crypto.randomBytes(32);
        await writeFileAtomic(keyFile, generated.toString('hex'));
        return generated;
      })();
    }
    return this.keyPromise;
  }

  async save(session: StoredRubikaSession): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const key = await this.key();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(JSON.stringify(session), 'utf8')),
      cipher.final(),
    ]);
    const envelope: SessionEnvelope = {
      v: ENVELOPE_VERSION,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: ciphertext.toString('base64'),
    };
    await writeFileAtomic(this.sessionFile, JSON.stringify(envelope));
  }

  async load(): Promise<StoredRubikaSession | null> {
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
      const session = JSON.parse(plaintext.toString('utf8')) as StoredRubikaSession;
      return typeof session.auth === 'string' && session.auth ? session : null;
    } catch {
      return null;
    }
  }

  async delete(): Promise<void> {
    await fs.rm(this.sessionFile, { force: true }).catch(() => undefined);
  }
}
