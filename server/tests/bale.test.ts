/**
 * Bale connector tests.
 *
 * The Bale web API is undocumented, so these tests pin the parts NexaID owns: the protobuf
 * helpers, encrypted session storage, and the connector's login -> lookup -> restore flow
 * against a local mock of Bale's gRPC-Web transport (no network, no real account).
 *
 * SESSION_STORAGE_DIR / BALE_API_BASE / BALE_SESSION_KEY are set before the dynamic imports:
 * config.js resolves them at import time.
 */
import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';
import { ProtoReader, ProtoWriter, readText } from '../src/connectors/baleProto.js';
import type { ConnectorState } from '../src/connectors/types.js';
import { normalizePhoneNumber } from '../src/phone/normalize.js';

const sessionDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'nexaid-bale-'));
process.env.SESSION_STORAGE_DIR = sessionDir;
process.env.BALE_SESSION_KEY = '11'.repeat(32);

type MockReply = { data?: Buffer; status?: number; message?: string };
type Handler = (req: ProtoReader) => MockReply;

const handlers = new Map<string, Handler>();
const requests: Array<{ key: string; body: Buffer; headers: http.IncomingHttpHeaders }> = [];
const AVATAR_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
]);
let avatarCookie: string | undefined;

const server = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks);
  const key = (req.url ?? '').replace(/^\//, '');
  requests.push({ key, body, headers: req.headers });

  // The file gateway is a different host in production, so the session cookie must not leak.
  if (key === 'avatar') {
    avatarCookie = req.headers.cookie;
    res.writeHead(200, { 'content-type': 'image/jpeg' });
    res.end(AVATAR_BYTES);
    return;
  }

  if (body.length < 5) {
    res.writeHead(400);
    res.end();
    return;
  }
  const payload = body.subarray(5, 5 + body.readUInt32BE(1));
  const handler = handlers.get(key);
  const reply: MockReply = handler
    ? handler(new ProtoReader(payload))
    : { status: 12, message: 'unimplemented' };

  if (reply.status) {
    res.writeHead(200, {
      'grpc-status': String(reply.status),
      'grpc-message': encodeURIComponent(reply.message ?? ''),
    });
    res.end();
    return;
  }

  const data = reply.data ?? Buffer.alloc(0);
  const head = Buffer.alloc(5);
  head[0] = 0;
  head.writeUInt32BE(data.length, 1);
  const trailer = Buffer.from('grpc-status: 0\r\n');
  const trailerHead = Buffer.alloc(5);
  trailerHead[0] = 0x80;
  trailerHead.writeUInt32BE(trailer.length, 1);
  res.writeHead(200, { 'content-type': 'application/grpc-web+proto' });
  res.end(Buffer.concat([head, data, trailerHead, trailer]));
});

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
process.env.BALE_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const { BaleConnector } = await import('../src/connectors/bale.js');
const { BaleSessionStore } = await import('../src/connectors/baleSession.js');

const JWT = 'header.payload.signature';

function stringValue(value: string): ProtoWriter {
  return new ProtoWriter().string(1, value);
}

function installDefaultHandlers(): void {
  handlers.set('bale.auth.v1.Auth/StartPhoneAuth', (req) => {
    assert.equal(req.int(1), '989123456789');
    assert.equal(req.int(2), '4');
    assert.ok(req.string(3), 'the public web app key is sent');
    assert.ok(req.string(4), 'a device hash is sent');
    assert.equal(req.string(5), 'NexaID');
    assert.equal(req.int(9), '1');
    return { data: new ProtoWriter().string(1, 'transaction-1').bool(2, true).finish() };
  });

  handlers.set('bale.auth.v1.Auth/ValidateCode', (req) => {
    assert.equal(req.string(1), 'transaction-1');
    if (req.string(2) !== '12345') {
      return { status: 3, message: 'PHONE_CODE_INVALID' };
    }
    const user = new ProtoWriter()
      .int(1, '42')
      .int(2, '777')
      .message(3, stringValue('Test User'))
      .message(9, stringValue('testuser'));
    return {
      data: new ProtoWriter().message(2, user).message(4, stringValue(JWT)).finish(),
    };
  });

  handlers.set('bale.users.v1.Users/SearchContacts', (req) => {
    assert.equal(req.string(1), '989123456789');
    return { data: new ProtoWriter().message(2, new ProtoWriter().int(1, '42').int(2, 1)).finish() };
  });

  handlers.set('bale.users.v1.Users/LoadUsers', (req) => {
    const peer = req.message(1);
    assert.equal(peer?.int(1), '42');
    const avatar = new ProtoWriter()
      .message(3, new ProtoWriter().message(1, new ProtoWriter().int(1, '9001').int(2, '9002')).int(2, 320).int(3, 320));
    const user = new ProtoWriter()
      .int(1, '42')
      .int(2, '777')
      .message(3, stringValue('Test User'))
      .message(6, avatar)
      .message(9, stringValue('testuser'));
    return { data: new ProtoWriter().message(1, user).finish() };
  });

  handlers.set('ai.bale.server.Files/GetNasimFileUrl', (req) => {
    const file = req.message(1);
    assert.equal(file?.int(1), '9001');
    assert.equal(file?.int(2), '9002');
    const fileUrl = new ProtoWriter()
      .int(1, '9001')
      .string(2, `${process.env.BALE_API_BASE}/avatar`)
      .finish();
    return { data: new ProtoWriter().message(1, fileUrl).finish() };
  });

  handlers.set('bale.users.v1.Users/LoadFullUsers', (req) => {
    const peer = req.message(1);
    assert.equal(peer?.int(1), '42');
    const full = new ProtoWriter()
      .int(1, '42')
      .message(3, stringValue('Public bio'))
      .bool(13, true);
    return { data: new ProtoWriter().message(1, full).finish() };
  });
}

installDefaultHandlers();

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fsSync.rmSync(sessionDir, { recursive: true, force: true });
});

test('Bale protobuf helpers unwrap StringValue and keep 64-bit ids exact', () => {
  const encoded = new ProtoWriter()
    .message(1, stringValue('wrapped'))
    .string(2, 'plain')
    .int(3, '9007199254740993')
    .finish();
  const reader = new ProtoReader(encoded);

  assert.equal(readText(reader, 1), 'wrapped');
  assert.equal(readText(reader, 2), 'plain');
  assert.equal(reader.int(3), '9007199254740993');

  // A malformed length must not crash the decoder.
  assert.throws(() => new ProtoReader(Buffer.from([0x0a, 0x05, 0x61])));
});

test('Bale session tokens are encrypted at rest and round-trip', async () => {
  const store = new BaleSessionStore('ws-encrypted');
  const now = new Date().toISOString();
  await store.save({
    jwt: 'super.secret.jwt',
    userId: '42',
    name: 'Test User',
    createdAt: now,
    updatedAt: now,
  });

  const raw = await fs.readFile(path.join(store.dir, 'session.enc'), 'utf8');
  assert.ok(!raw.includes('super.secret.jwt'), 'the JWT must never be stored in clear text');

  const loaded = await store.load();
  assert.equal(loaded?.jwt, 'super.secret.jwt');
  assert.equal(loaded?.userId, '42');

  // A different key cannot read the file: it is real encryption, not just base64.
  process.env.BALE_SESSION_KEY = '22'.repeat(32);
  const otherKeyStore = new BaleSessionStore('ws-encrypted');
  assert.equal(await otherKeyStore.load(), null);
  process.env.BALE_SESSION_KEY = '11'.repeat(32);

  await store.delete();
  assert.equal(await store.load(), null);
});

test('Bale connector links an account, looks up a profile and restores the session', async () => {
  const states: ConnectorState[] = [];
  const connector = new BaleConnector('ws-bale-flow', (state) => states.push(state));
  const latest = () => states[states.length - 1];

  await connector.startPhoneAuth('+989123456789');
  assert.equal(latest().status, 'pending_code');
  assert.match(latest().phoneMasked ?? '', /^\+989\*{4}789$/);

  await connector.verifyCode('12345');
  assert.equal(latest().status, 'connected');
  assert.equal(latest().accountLabel, 'Test User (@testuser)');

  const result = await connector.lookup(normalizePhoneNumber('+989123456789'));
  assert.equal(result.found, true);
  assert.equal(result.platform, 'bale');
  assert.equal(result.displayName, 'Test User');
  assert.equal(result.username, 'testuser');
  assert.equal(result.userId, '42');
  assert.equal(result.bio, 'Public bio');
  assert.ok((result.extraDetails ?? []).some((detail) => detail.label === 'In your contacts'));
  assert.ok(result.avatarDataUrl?.startsWith('data:image/jpeg;base64,'));
  assert.equal(result.avatarDataUrls?.length, 1);
  assert.deepEqual(
    Buffer.from(result.avatarDataUrl!.split(',')[1], 'base64'),
    AVATAR_BYTES
  );
  assert.equal(avatarCookie, undefined, 'the session cookie must not go to the file gateway');

  // The authenticated calls carry the session cookie, and it is the encrypted-on-disk JWT.
  const authenticated = requests.filter((request) =>
    request.key.startsWith('bale.users.v1.Users/')
  );
  assert.ok(authenticated.length >= 3);
  for (const request of authenticated) {
    assert.equal(request.headers.cookie, `access_token=${JWT}`);
  }

  await connector.shutdown();

  // A fresh connector (engine restart) restores the same account without a new login.
  const restored: ConnectorState[] = [];
  const revived = new BaleConnector('ws-bale-flow', (state) => restored.push(state));
  await revived.resume();
  assert.equal(restored[restored.length - 1].status, 'connected');
  await revived.shutdown();
});

test('an invalid Bale code keeps the user on the code screen', async () => {
  const states: ConnectorState[] = [];
  const connector = new BaleConnector('ws-bale-bad-code', (state) => states.push(state));
  await connector.startPhoneAuth('+989123456789');

  await assert.rejects(() => connector.verifyCode('00000'), /incorrect/i);
  const state = states[states.length - 1];
  assert.equal(state.status, 'pending_code');
  assert.match(state.message ?? '', /incorrect/i);

  await connector.cancelAuth();
  await connector.shutdown();
});

test('Bale API errors never leak the session token', async () => {
  const states: ConnectorState[] = [];
  const connector = new BaleConnector('ws-bale-scrub', (state) => states.push(state));
  await connector.startPhoneAuth('+989123456789');
  await connector.verifyCode('12345');

  handlers.set('bale.users.v1.Users/SearchContacts', () => ({
    status: 7,
    message: `PermissionDenied for ${JWT}`,
  }));

  const result = await connector.lookup(normalizePhoneNumber('+989123456789'));
  assert.equal(result.found, false);
  assert.ok(!(result.note ?? '').includes(JWT), 'the JWT must be scrubbed from errors');

  installDefaultHandlers();
  await connector.disconnect();
  await connector.shutdown();
});
