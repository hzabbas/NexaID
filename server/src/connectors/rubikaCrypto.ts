/**
 * Rubika Protocol V6 cryptography.
 *
 * Rubika's personal-account API encrypts JSON payloads with AES-256-CBC (zero IV), derives the
 * AES key from the session auth token, disguises the auth token with a substitution table and
 * signs requests with RSA-SHA256. The login handshake additionally returns the session auth
 * encrypted with RSA-OAEP (SHA-1), decrypted with the temporary RSA private key.
 *
 * Independent implementation for NexaID; the public Rubika client research was used as a
 * protocol reference only.
 */
import crypto from 'node:crypto';

const STATIC_IV = Buffer.alloc(16);

const mod = (value: number, base: number): number => ((value % base) + base) % base;

/**
 * The 32-byte AES key: rearrange the four 8-character quarters of the auth token
 * (p1 + t + p2 + i), then shift digits by +5 and lowercase letters by +9.
 */
export function deriveSecret(auth: string): Buffer {
  if (auth.length < 32) throw new Error('Rubika auth token must have at least 32 characters.');
  const t = auth.slice(0, 8);
  const i = auth.slice(8, 16);
  const p1 = auth.slice(16, 24);
  const p2 = auth.slice(24, 32);

  const shifted = [...(p1 + t + p2 + i)]
    .map((char) => {
      if (char >= '0' && char <= '9') {
        return String.fromCharCode(mod(char.charCodeAt(0) - 48 + 5, 10) + 48);
      }
      if (char >= 'a' && char <= 'z') {
        return String.fromCharCode(mod(char.charCodeAt(0) - 97 + 9, 26) + 97);
      }
      return char;
    })
    .join('');

  return Buffer.from(shifted, 'utf8');
}

/** The character-substitution disguise Rubika expects in the `auth` field. */
export function disguiseAuth(auth: string): string {
  return [...auth]
    .map((char) => {
      if (char >= '0' && char <= '9') {
        return String.fromCharCode(mod(13 - (char.charCodeAt(0) - 48), 10) + 48);
      }
      if (char >= 'A' && char <= 'Z') {
        return String.fromCharCode(mod(29 - (char.charCodeAt(0) - 65), 26) + 65);
      }
      if (char >= 'a' && char <= 'z') {
        return String.fromCharCode(mod(32 - (char.charCodeAt(0) - 97), 26) + 97);
      }
      return char;
    })
    .join('');
}

/** Inverse of {@link disguiseAuth}; used by the mock server in tests. */
export function undisguiseAuth(disguised: string): string {
  return [...disguised]
    .map((char) => {
      if (char >= '0' && char <= '9') {
        return String.fromCharCode(mod(13 - (char.charCodeAt(0) - 48), 10) + 48);
      }
      if (char >= 'A' && char <= 'Z') {
        return String.fromCharCode(mod(29 - (char.charCodeAt(0) - 65), 26) + 65);
      }
      if (char >= 'a' && char <= 'z') {
        return String.fromCharCode(mod(32 - (char.charCodeAt(0) - 97), 26) + 97);
      }
      return char;
    })
    .join('');
}

/**
 * AES-256-CBC + PKCS#7 + base64, as Rubika expects for `data_enc`.
 * Node's cipher applies PKCS#7 itself, so no manual padding is added here.
 */
export function encryptPayload(payload: unknown, auth: string): string {
  const key = deriveSecret(auth);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const cipher = crypto.createCipheriv('aes-256-cbc', key, STATIC_IV);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]).toString('base64');
}

export function decryptPayload(encryptedBase64: string, auth: string): unknown {
  const key = deriveSecret(auth);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, STATIC_IV);
  // Node validates and removes PKCS#7 padding in final().
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(encryptedBase64, 'base64')),
    decipher.final(),
  ]).toString('utf8');
  try {
    return JSON.parse(plaintext);
  } catch {
    return plaintext;
  }
}

/** RSA-SHA256 (PKCS#1 v1.5) over the base64 `data_enc` string. */
export function signPayload(dataEnc: string, privateKeyPem: string): string {
  return crypto
    .sign('sha256', Buffer.from(dataEnc, 'utf8'), privateKeyPem)
    .toString('base64');
}

export function generateKeyPair(): { privateKeyPem: string; publicKeyPem: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    // Matches the web client (JSEncrypt default); the server RSA-OAEP-encrypts the auth into it.
    modulusLength: 1024,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { privateKeyPem: privateKey, publicKeyPem: publicKey };
}

/** Decrypts the `auth` value returned by signIn (RSA-OAEP, SHA-1 like the web client). */
export function decryptAuth(privateKeyPem: string, encryptedBase64: string): string {
  return crypto
    .privateDecrypt(
      { key: privateKeyPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING },
      Buffer.from(encryptedBase64, 'base64')
    )
    .toString('utf8');
}

/** A temporary, unauthenticated session token: 32 random lowercase ASCII characters. */
export function generateTemporaryAuth(): string {
  let out = '';
  while (out.length < 32) out += String.fromCharCode(97 + crypto.randomInt(26));
  return out;
}
