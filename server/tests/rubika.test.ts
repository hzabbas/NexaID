/**
 * Rubika connector tests.
 *
 * Rubika's personal-account API is undocumented, so these pin what NexaID owns: the V6 crypto
 * helpers, encrypted session storage, and the login -> phone lookup -> restore flow against a
 * local mock of the encrypted JSON transport (no network, no real account).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';
import {
  decryptAuth,
  decryptPayload,
  deriveSecret,
  disguiseAuth,
  encryptPayload,
  generateKeyPair,
  signPayload,
  undisguiseAuth,
} from '../src/connectors/rubikaCrypto.js';
import { normalizePhoneNumber } from '../src/phone/normalize.js';

const sessionDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'nexaid-rubika-'));
process.env.SESSION_STORAGE_DIR = sessionDir;
process.env.BALE_SESSION_KEY = '33'.repeat(32);

type Json = Record<string, unknown>;
type Handler = (input: Json, auth: string) => Json;

const SESSION_AUTH = 'abcdefghijklmnopqrstuvwxyz012345';
const handlers = new Map<string, Handler>();
const calls: Array<{ method: string; input: Json; auth: string; cookie?: string }> = [];

const server = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Json;
  const auth = body.tmp_session
    ? String(body.tmp_session)
    : undisguiseAuth(String(body.auth ?? ''));
  const payload = decryptPayload(String(body.data_enc ?? ''), auth) as {
    method: string;
    input: Json;
  };
  calls.push({ method: payload.method, input: payload.input, auth, cookie: req.headers.cookie });

  const handler = handlers.get(payload.method);
  const reply: Json = handler
    ? handler(payload.input, auth)
    : { status: 'ERROR_GENERIC', status_det: 'NOT_IMPLEMENTED' };

  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ data_enc: encryptPayload(reply, auth) }));
});

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
process.env.RUBIKA_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const { RubikaConnector } = await import('../src/connectors/rubika.js');
const { RubikaSessionStore } = await import('../src/connectors/rubikaSession.js');
const { config } = await import('../src/config.js');
import type { ConnectorState } from '../src/connectors/types.js';

let signInOverride: Json | null = null;

function installHandlers(): void {
  handlers.set('sendCode', (input) => {
    assert.equal(input.phone_number, '989123456789');
    assert.equal(input.send_type, 'SMS');
    return { status: 'OK', data: { phone_code_hash: 'code-hash-1' } };
  });

  handlers.set('signIn', (input) => {
    if (signInOverride) return signInOverride;
    assert.equal(input.phone_number, '989123456789');
    assert.equal(input.phone_code_hash, 'code-hash-1');
    assert.equal(input.phone_code, '12345');
    // The client sends the disguised base64 of the PEM public key.
    const publicKey = Buffer.from(
      undisguiseAuth(String(input.public_key)),
      'base64'
    ).toString('utf8');
    const encrypted = crypto.publicEncrypt(
      { key: publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING },
      Buffer.from(SESSION_AUTH)
    );
    return {
      status: 'OK',
      data: {
        auth: encrypted.toString('base64'),
        user: { user_guid: 'u0self', first_name: 'Tester', username: 'tester' },
      },
    };
  });

  handlers.set('getUserInfo', (input) => {
    if (input.user_guid === 'u0target') {
      return {
        status: 'OK',
        data: {
          user: {
            user_guid: 'u0target',
            first_name: 'Target',
            last_name: 'User',
            username: 'targetuser',
            bio: 'Public bio',
            is_online: true,
            avatar_thumbnail: 'aGVsbG8=',
          },
        },
      };
    }
    return {
      status: 'OK',
      data: {
        user: { user_guid: 'u0self', first_name: 'Tester', username: 'tester' },
      },
    };
  });

  handlers.set('addAddressBook', (input) => {
    assert.equal(input.phone, '989123456789');
    assert.equal(input.first_name, 'NexaID');
    return { status: 'OK', data: { user: { user_guid: 'u0target' } } };
  });

  handlers.set('getContacts', () => ({ status: 'OK', data: { users: [] } }));
  handlers.set('deleteContact', (input) => {
    assert.equal(input.user_guid, 'u0target');
    return { status: 'OK', data: {} };
  });
  handlers.set('registerDevice', () => ({ status: 'OK', data: {} }));
  handlers.set('logout', () => ({ status: 'OK', data: {} }));
}

installHandlers();

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fsSync.rmSync(sessionDir, { recursive: true, force: true });
});

test('Rubika V6 crypto round-trips and never leaks the auth token', () => {
  const auth = '0123456789abcdefghijklmnopqrstuv';
  const secret = deriveSecret(auth);
  assert.equal(secret.length, 32);
  assert.deepEqual(deriveSecret(auth), secret);

  assert.equal(undisguiseAuth(disguiseAuth(auth)), auth);

  const payload = { method: 'getUserInfo', input: { user_guid: 'u0abc' } };
  const encrypted = encryptPayload(payload, auth);
  assert.deepEqual(decryptPayload(encrypted, auth), payload);

  const { privateKeyPem, publicKeyPem } = generateKeyPair();
  const signature = signPayload(encrypted, privateKeyPem);
  assert.equal(
    crypto.verify('sha256', Buffer.from(encrypted), publicKeyPem, Buffer.from(signature, 'base64')),
    true
  );

  const wrapped = crypto.publicEncrypt(
    { key: publicKeyPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING },
    Buffer.from('session-auth-value')
  );
  assert.equal(decryptAuth(privateKeyPem, wrapped.toString('base64')), 'session-auth-value');
});

test('Rubika sessions are encrypted at rest and round-trip', async () => {
  const store = new RubikaSessionStore('ws-rubika-session');
  const now = new Date().toISOString();
  await store.save({
    auth: 'super-secret-auth-token',
    privateKeyPem: '-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----',
    guid: 'u0self',
    createdAt: now,
    updatedAt: now,
  });

  const raw = await fs.readFile(path.join(store.dir, 'session.enc'), 'utf8');
  assert.ok(!raw.includes('super-secret-auth-token'));
  assert.ok(!raw.includes('PRIVATE KEY'));

  const loaded = await store.load();
  assert.equal(loaded?.auth, 'super-secret-auth-token');
  assert.equal(loaded?.guid, 'u0self');

  process.env.BALE_SESSION_KEY = '44'.repeat(32);
  assert.equal(await new RubikaSessionStore('ws-rubika-session').load(), null);
  process.env.BALE_SESSION_KEY = '33'.repeat(32);

  await store.delete();
  assert.equal(await store.load(), null);
});

test('Rubika connector links, looks a user up by phone and restores the session', async () => {
  const states: ConnectorState[] = [];
  const connector = new RubikaConnector('ws-rubika-flow', (state) => states.push(state));
  const latest = () => states[states.length - 1];

  await connector.startPhoneAuth('+989123456789');
  assert.equal(latest().status, 'pending_code');
  assert.match(latest().phoneMasked ?? '', /^\+989\*{4}789$/);

  await connector.verifyCode('12345');
  assert.equal(latest().status, 'connected');
  assert.equal(latest().accountLabel, 'Tester (@tester)');

  const result = await connector.lookup(normalizePhoneNumber('+989123456789'));
  assert.equal(result.found, true);
  assert.equal(result.platform, 'rubika');
  assert.equal(result.displayName, 'Target User');
  assert.equal(result.username, 'targetuser');
  assert.equal(result.userId, 'u0target');
  assert.equal(result.bio, 'Public bio');
  assert.equal(result.avatarDataUrl, 'data:image/jpeg;base64,aGVsbG8=');

  // The temporary contact is removed again.
  assert.ok(calls.some((call) => call.method === 'deleteContact'));

  const raw = await fs.readFile(
    path.join(config.sessionStorageDir, 'ws-rubika-flow', 'rubika', 'session.enc'),
    'utf8'
  );
  assert.ok(!raw.includes(SESSION_AUTH), 'the session auth must not be stored in clear text');

  await connector.shutdown();

  const restored: ConnectorState[] = [];
  const revived = new RubikaConnector('ws-rubika-flow', (state) => restored.push(state));
  await revived.resume();
  assert.equal(restored[restored.length - 1].status, 'connected');
  await revived.shutdown();
});

test('an invalid Rubika code keeps the user on the code screen', async () => {
  signInOverride = { status: 'PHONE_CODE_INVALID', status_det: 'CODE_INVALID' };
  const states: ConnectorState[] = [];
  const connector = new RubikaConnector('ws-rubika-bad-code', (state) => states.push(state));

  await connector.startPhoneAuth('+989123456789');
  await assert.rejects(() => connector.verifyCode('00000'), /incorrect/i);
  assert.equal(states[states.length - 1].status, 'pending_code');
  assert.match(states[states.length - 1].message ?? '', /incorrect/i);

  signInOverride = null;
  await connector.cancelAuth();
  await connector.shutdown();
});
