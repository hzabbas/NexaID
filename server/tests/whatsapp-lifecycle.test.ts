/**
 * Regression tests for the WhatsApp pairing state machine.
 *
 * These drive the real WhatsAppConnector with a scripted socket (setSocketFactoryForTests), so
 * they exercise the actual close/reconnect/persist logic without a network or a WhatsApp account.
 * They exist because pairing broke in exactly these ways on device:
 *
 *  - a socket drop mid-pairing stopped the `companion_hello` re-registration, so the code on
 *    screen was answered with "Couldn't link device";
 *  - a late close event from a replaced socket wiped fresh credentials;
 *  - starting a pairing or cancelling after WhatsApp had already confirmed the link destroyed a
 *    valid session;
 *  - `disconnect()` ended the socket before calling logout, so the device stayed linked on the
 *    phone while the app had already wiped its own credentials.
 *
 * `SESSION_STORAGE_DIR` is pointed at a temp directory before the dynamic imports below run:
 * `config.js` resolves the session directory at import time, and ESM import statements are
 * hoisted above any static code, so everything that touches `config` is imported dynamically.
 */
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, before, after } from 'node:test';
import { Boom } from '@hapi/boom';
import { DisconnectReason } from '@whiskeysockets/baileys';
import { normalizePhoneNumber } from '../src/phone/normalize.js';

process.env.SESSION_STORAGE_DIR = fsSync.mkdtempSync(path.join(os.tmpdir(), 'nexaid-wa-lifecycle-'));

const { WhatsAppConnector, setSocketFactoryForTests } = await import('../src/connectors/whatsapp.js');
const { ConnectorRequestError } = await import('../src/connectors/types.js');
const { config } = await import('../src/config.js');
const { useDurableFileAuthState } = await import('../src/connectors/waAuthState.js');
import type { ConnectorState } from '../src/connectors/types.js';

interface FakeSocket {
  /** Fires the handlers the connector registered via `sock.ev.on`. */
  __emit: (event: string, payload?: unknown) => void;
  ev: { on: (event: string, fn: (...args: unknown[]) => void) => void };
  ws: { isOpen: boolean; isClosed: boolean; isClosing: boolean };
  authState: { creds: Record<string, unknown> };
  user: { id: string; name: string };
  requestPairingCode: (phone: string, custom?: string) => Promise<string>;
  logout: () => Promise<void>;
  end: () => void;
  onWhatsApp: (phone: string) => Promise<Array<{ exists: boolean; jid: string }> | undefined>;
  profilePictureUrl: (jid: string, type?: string) => Promise<string | undefined>;
  fetchStatus: (jid: string) => Promise<Array<Record<string, unknown>> | undefined>;
  getBusinessProfile: (jid: string) => Promise<Record<string, unknown> | undefined>;
}

interface RecordedSocket {
  socket: FakeSocket;
  /** Every `requestPairingCode(phone, custom)` call, in order. */
  pairingCalls: Array<{ phone: string; custom?: string }>;
  /** Every logout/end call, in order (disconnect must logout before end). */
  calls: string[];
  /** Whether a pending identity was present at socket creation time. */
  meAtCreation: boolean;
}

/**
 * Creates a fake Baileys socket factory whose events and pairing calls are fully scripted.
 *
 * By default it emits the first `connection.update { qr }` shortly after creation, exactly like
 * Baileys does once the Noise handshake is done. `emitHandshake: false` leaves that out so a test
 * can prove the connector waits for it instead of just for the raw WebSocket.
 */
function makeSocketFactory(options: { emitHandshake?: boolean } = {}) {
  const { emitHandshake = true } = options;
  const sockets: RecordedSocket[] = [];

  const factory = (sockConfig: { auth: { creds: Record<string, unknown> } }): FakeSocket => {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const record: RecordedSocket = {
      socket: undefined as unknown as FakeSocket,
      pairingCalls: [],
      calls: [],
      meAtCreation: sockConfig.auth.creds.me !== undefined,
    };

    const socket: FakeSocket = {
      __emit: (event, payload) => {
        listeners.get(event)?.forEach((fn) => fn(payload));
      },
      ev: {
        on: (event, fn) => {
          if (!listeners.has(event)) listeners.set(event, new Set());
          listeners.get(event)!.add(fn);
        },
      },
      ws: { isOpen: true, isClosed: false, isClosing: false },
      authState: sockConfig.auth,
      user: { id: '989123456789:13@s.whatsapp.net', name: 'Tester' },
      requestPairingCode: async (phone, custom) => {
        record.pairingCalls.push({ phone, custom });
        // Mirror what Baileys does: store the pending registration, persist it, then answer.
        sockConfig.auth.creds.pairingCode = custom ?? 'NEWWCOD1';
        sockConfig.auth.creds.me = { id: `${phone}@s.whatsapp.net`, name: '~' };
        socket.__emit('creds.update');
        return custom ?? 'NEWWCOD1';
      },
      logout: async () => {
        record.calls.push('logout');
      },
      end: () => {
        record.calls.push('end');
      },
      onWhatsApp: async (phone) => [{ exists: true, jid: `${phone}@s.whatsapp.net` }],
      profilePictureUrl: async () => undefined,
      fetchStatus: async () => [
        { status: { status: 'Scripted about', setAt: new Date('2026-01-02T03:04:05Z') } },
      ],
      getBusinessProfile: async () => ({
        description: 'Scripted business',
        category: 'Retail',
        website: ['https://example.test'],
        address: 'Somewhere',
      }),
    };
    record.socket = socket;
    sockets.push(record);
    if (emitHandshake) {
      setTimeout(() => socket.__emit('connection.update', { qr: 'test-handshake-ref' }), 0);
    }
    return socket;
  };

  return { factory, sockets };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(what: string, condition: () => boolean, timeoutMs = 8_000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (condition()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${what}`);
    await sleep(stepMs);
  }
}

const currentState = (states: ConnectorState[]): ConnectorState => states[states.length - 1];

const credsFileFor = (workspaceId: string): string =>
  path.join(config.sessionStorageDir, workspaceId, 'whatsapp', 'creds.json');

/** Marks a socket's credentials as registered (what Baileys does after pair-success). */
function confirmLink(record: RecordedSocket): void {
  record.socket.authState.creds.registered = true;
  record.socket.__emit('creds.update');
}

before(() => {
  // Pre-seed the WhatsApp Web version cache so resolveWaVersion never hits the network.
  fsSync.mkdirSync(config.sessionStorageDir, { recursive: true });
  fsSync.writeFileSync(
    path.join(config.sessionStorageDir, 'wa-version.json'),
    JSON.stringify({ version: [2, 3000, 1010108787], fetchedAt: Date.now() })
  );
});

after(() => {
  setSocketFactoryForTests(null);
  fsSync.rmSync(process.env.SESSION_STORAGE_DIR!, { recursive: true, force: true });
});

test('a socket drop mid-pairing re-registers the same code on the new connection', async () => {
  const { factory, sockets } = makeSocketFactory();
  setSocketFactoryForTests(factory as never);
  const states: ConnectorState[] = [];
  const connector = new WhatsAppConnector('ws-rereg', (state) => states.push(state));

  await connector.startPairing('phone', '989123456789');
  await waitFor('code on screen', () => Boolean(currentState(states).pairingCode));
  const codeOnScreen = currentState(states).pairingCode;
  await waitFor('first code request', () => sockets[0]?.pairingCalls.length === 1);
  await waitFor('code persisted', () => fsSync.existsSync(credsFileFor('ws-rereg')));

  // WhatsApp closes the stream right after the companion_hello IQ (a routine transport drop).
  sockets[0].socket.__emit('connection.update', {
    connection: 'close',
    lastDisconnect: {
      error: new Boom('Connection Terminated', { statusCode: DisconnectReason.connectionClosed }),
    },
  });

  // The reconnect must open a *registration* connection (no `me`) and re-register the exact
  // code the user is looking at.
  await waitFor('second socket', () => sockets.length >= 2);
  await waitFor('re-registration call', () => sockets[1].pairingCalls.length === 1);
  const { phone, custom } = sockets[1].pairingCalls[0];
  if (phone !== '989123456789' || custom !== codeOnScreen?.replace(/[^A-Za-z0-9]/g, '')) {
    throw new Error(
      `reconnect must re-register the same code; got phone=${phone} custom=${custom} (screen: ${codeOnScreen})`
    );
  }
  if (currentState(states).pairingCode !== codeOnScreen) {
    throw new Error('the code on screen must not change across a reconnect');
  }
  if (sockets[1].meAtCreation) {
    throw new Error('the reconnecting socket must be a registration connection (creds.me dropped)');
  }
  await connector.shutdown();
});

test('the code request waits for the Noise handshake, not just the WebSocket', async () => {
  const { factory, sockets } = makeSocketFactory({ emitHandshake: false });
  setSocketFactoryForTests(factory as never);
  const states: ConnectorState[] = [];
  const connector = new WhatsAppConnector('ws-handshake', (state) => states.push(state));

  await connector.startPairing('phone', '989123456789');
  await waitFor('socket', () => sockets.length >= 1);

  // The fake WebSocket is already open, but Baileys has not finished the handshake (no qr).
  await sleep(400);
  if (sockets[0].pairingCalls.length !== 0) {
    throw new Error('requestPairingCode must not run before the Noise handshake completes');
  }

  sockets[0].socket.__emit('connection.update', { qr: 'handshake-done' });
  await waitFor('code request after handshake', () => sockets[0].pairingCalls.length === 1);
  await waitFor('code on screen', () => Boolean(currentState(states).pairingCode));
  await connector.shutdown();
});

test('a registered session with a stale pairing intent resumes as a session, not a code', async () => {
  const { factory, sockets } = makeSocketFactory();
  setSocketFactoryForTests(factory as never);
  const workspaceId = 'ws-registered-intent';
  const dir = path.join(config.sessionStorageDir, workspaceId, 'whatsapp');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'creds.json'),
    JSON.stringify({ registered: true, me: { id: '989123456789@s.whatsapp.net' } })
  );
  // Left behind by a link that succeeded just before the engine restarted.
  await fs.writeFile(
    path.join(dir, 'pairing-intent.json'),
    JSON.stringify({ mode: 'phone', phone: '989123456789', issuedAt: Date.now() })
  );

  const states: ConnectorState[] = [];
  const connector = new WhatsAppConnector(workspaceId, (state) => states.push(state));
  await connector.resume();
  await waitFor('restored socket', () => sockets.length >= 1);

  if (currentState(states).pairingCode) {
    throw new Error('a completed registration must not be shown as a pending pairing code');
  }
  if (!sockets[0].meAtCreation) {
    throw new Error('a registered session must reconnect with its saved identity');
  }

  sockets[0].socket.__emit('connection.update', { connection: 'open' });
  await waitFor('connected', () => currentState(states).status === 'connected');
  await connector.shutdown();
});

test('full link lifecycle: code, restart-required, re-register, pair, persist, restore', async () => {
  const { factory, sockets } = makeSocketFactory();
  setSocketFactoryForTests(factory as never);
  const states: ConnectorState[] = [];
  const connector = new WhatsAppConnector('ws-e2e', (state) => states.push(state));

  await connector.startPairing('phone', '989123456789');
  await waitFor('code on screen', () => Boolean(currentState(states).pairingCode));
  const code = currentState(states).pairingCode;
  await waitFor('first registration', () => sockets[0].pairingCalls.length === 1);

  // WhatsApp asks the companion to restart the registration connection (515).
  sockets[0].socket.__emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: new Boom('restart required', { statusCode: DisconnectReason.restartRequired }) },
  });

  await waitFor('second socket', () => sockets.length >= 2);
  await waitFor('code re-registered', () => sockets[1].pairingCalls.length === 1);
  if (sockets[1].pairingCalls[0].custom !== code?.replace(/[^A-Za-z0-9]/g, '')) {
    throw new Error('the same code must be registered on the restarted connection');
  }
  if (currentState(states).pairingCode !== code) {
    throw new Error('the code on screen must survive the restart');
  }

  // The user types the code on the phone: WhatsApp records the device, then restarts again.
  confirmLink(sockets[1]);
  sockets[1].socket.__emit('connection.update', { isNewLogin: true });
  sockets[1].socket.__emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: new Boom('restart', { statusCode: DisconnectReason.restartRequired }) },
  });

  await waitFor('third socket', () => sockets.length >= 3);
  sockets[2].socket.__emit('connection.update', { connection: 'open' });
  await waitFor('connected', () => currentState(states).status === 'connected');

  // Credentials are on disk and a fresh connector restores them without pairing again.
  const saved = JSON.parse(await fs.readFile(credsFileFor('ws-e2e'), 'utf8')) as {
    registered?: boolean;
  };
  if (saved.registered !== true) {
    throw new Error('the linked session must be persisted as registered');
  }
  await connector.shutdown();

  const restored: ConnectorState[] = [];
  const fresh = new WhatsAppConnector('ws-e2e', (state) => restored.push(state));
  await fresh.resume();
  await waitFor('restored socket', () => sockets.length >= 4);
  if (!sockets[3].meAtCreation) {
    throw new Error('the restored connection must reuse the registered identity');
  }
  sockets[3].socket.__emit('connection.update', { connection: 'open' });
  await waitFor('restored connected', () => currentState(restored).status === 'connected');
  await fresh.shutdown();
});

test('a WhatsApp lookup reports the about timestamp as a detail, not as last seen', async () => {
  const { factory, sockets } = makeSocketFactory();
  setSocketFactoryForTests(factory as never);
  const workspaceId = 'ws-wa-lookup';
  const dir = path.join(config.sessionStorageDir, workspaceId, 'whatsapp');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'creds.json'),
    JSON.stringify({ registered: true, me: { id: '989123456789@s.whatsapp.net' } })
  );

  const states: ConnectorState[] = [];
  const connector = new WhatsAppConnector(workspaceId, (state) => states.push(state));
  await connector.resume();
  await waitFor('socket', () => sockets.length >= 1);
  sockets[0].socket.__emit('connection.update', { connection: 'open' });
  await waitFor('connected', () => currentState(states).status === 'connected');
  sockets[0].socket.__emit('contacts.upsert', [
    { id: '989123456789@s.whatsapp.net', notify: 'Alice' },
  ]);

  const result = await connector.lookup(normalizePhoneNumber('+989123456789'));
  if (!result.found || result.displayName !== 'Alice') {
    throw new Error(`expected Alice to be found; got ${JSON.stringify(result)}`);
  }
  // WhatsApp exposes no last-seen time to a linked device; the about timestamp is separate.
  if (result.lastSeen !== undefined) {
    throw new Error('the about timestamp must not be reported as last seen');
  }
  if (!(result.extraDetails ?? []).some((detail) => detail.label === 'About updated')) {
    throw new Error('the about timestamp must be reported as an extra detail');
  }
  if (result.businessDetails?.category !== 'Retail') {
    throw new Error('business details must be included in the result');
  }
  if (result.bio !== 'Scripted about') {
    throw new Error('the about text must be the bio');
  }

  await connector.shutdown();
});

test('a late close from a replaced socket never wipes a linked session', async () => {
  const { factory, sockets } = makeSocketFactory();
  setSocketFactoryForTests(factory as never);
  const states: ConnectorState[] = [];
  const connector = new WhatsAppConnector('ws-stale', (state) => states.push(state));
  const credsFile = credsFileFor('ws-stale');

  await connector.startPairing('phone', '989123456789');
  await waitFor('code on screen', () => Boolean(currentState(states).pairingCode));

  // WhatsApp confirms the device link, then restarts the connection (close 428 afterwards).
  confirmLink(sockets[0]);
  sockets[0].socket.__emit('connection.update', { isNewLogin: true });
  sockets[0].socket.__emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: new Boom('restart', { statusCode: DisconnectReason.connectionClosed }) },
  });
  await waitFor('second socket', () => sockets.length >= 2);
  sockets[1].socket.__emit('connection.update', { connection: 'open' });
  await waitFor('connected', () => currentState(states).status === 'connected');

  // Now the OLD socket delivers its close events late (Baileys emits them asynchronously).
  sockets[0].socket.__emit('connection.update', {
    connection: 'close',
    lastDisconnect: {
      error: new Boom('Intentional Logout', { statusCode: DisconnectReason.loggedOut }),
    },
  });
  sockets[0].socket.__emit('connection.update', {
    connection: 'close',
    lastDisconnect: {
      error: new Boom('Connection Terminated', { statusCode: DisconnectReason.connectionClosed }),
    },
  });
  await sleep(150);

  if (currentState(states).status !== 'connected') {
    throw new Error(`a stale close must not change the state; got ${currentState(states).status}`);
  }
  await fs.access(credsFile); // throws (and fails the test) if the session was wiped
  await connector.shutdown();
});

test('starting a pairing while a number is linked is refused without touching the session', async () => {
  const { factory, sockets } = makeSocketFactory();
  setSocketFactoryForTests(factory as never);
  const states: ConnectorState[] = [];
  const connector = new WhatsAppConnector('ws-linked', (state) => states.push(state));
  const credsFile = credsFileFor('ws-linked');

  await connector.startPairing('phone', '989123456789');
  await waitFor('code on screen', () => Boolean(currentState(states).pairingCode));
  confirmLink(sockets[0]);
  sockets[0].socket.__emit('connection.update', { connection: 'open' });
  await waitFor('connected', () => currentState(states).status === 'connected');

  let refused: unknown;
  try {
    await connector.startPairing('phone', '989000000000');
  } catch (err) {
    refused = err;
  }
  if (!(refused instanceof ConnectorRequestError) || refused.statusCode !== 409) {
    throw new Error(`starting over a linked session must be refused with 409; got ${String(refused)}`);
  }
  await fs.access(credsFile);
  if (currentState(states).status !== 'connected') {
    throw new Error('a refused start must not change the connector state');
  }
  await connector.shutdown();
});

test('cancelling after WhatsApp confirmed the device keeps the fresh credentials', async () => {
  const { factory, sockets } = makeSocketFactory();
  setSocketFactoryForTests(factory as never);
  const states: ConnectorState[] = [];
  const connector = new WhatsAppConnector('ws-cancel', (state) => states.push(state));
  const credsFile = credsFileFor('ws-cancel');

  await connector.startPairing('phone', '989123456789');
  await waitFor('code on screen', () => Boolean(currentState(states).pairingCode));
  confirmLink(sockets[0]); // sets deviceRegistered through the creds.update handler

  await connector.cancelPairing();
  await fs.access(credsFile); // credentials must survive
  if (currentState(states).status === 'disconnected' || currentState(states).status === 'error') {
    throw new Error('cancel must not report a wiped session after the link was confirmed');
  }
  await connector.shutdown();
});

test('disconnect logs out on the open socket before ending it, then wipes', async () => {
  const { factory, sockets } = makeSocketFactory();
  setSocketFactoryForTests(factory as never);
  const states: ConnectorState[] = [];
  const connector = new WhatsAppConnector('ws-disconnect', (state) => states.push(state));
  const credsFile = credsFileFor('ws-disconnect');

  await connector.startPairing('phone', '989123456789');
  await waitFor('code on screen', () => Boolean(currentState(states).pairingCode));
  confirmLink(sockets[0]);
  sockets[0].socket.__emit('connection.update', { connection: 'open' });
  await waitFor('connected', () => currentState(states).status === 'connected');

  await connector.disconnect();
  if (sockets[0].calls[0] !== 'logout') {
    throw new Error(`logout must run while the socket is open; call order was ${sockets[0].calls}`);
  }
  await waitFor('credentials wiped', () => !fsSync.existsSync(credsFile));
  if (currentState(states).status !== 'disconnected') {
    throw new Error('disconnect must land on the disconnected state');
  }
});

test('shutdown keeps the session and a new connector restores it', async () => {
  const { factory, sockets } = makeSocketFactory();
  setSocketFactoryForTests(factory as never);
  const states: ConnectorState[] = [];
  const connector = new WhatsAppConnector('ws-shutdown', (state) => states.push(state));
  const credsFile = credsFileFor('ws-shutdown');

  await connector.startPairing('phone', '989123456789');
  await waitFor('code on screen', () => Boolean(currentState(states).pairingCode));
  confirmLink(sockets[0]);
  sockets[0].socket.__emit('connection.update', { connection: 'open' });
  await waitFor('connected', () => currentState(states).status === 'connected');

  await connector.shutdown();
  await fs.access(credsFile); // a stopped engine must not lose the session

  const revived: ConnectorState[] = [];
  const fresh = new WhatsAppConnector('ws-shutdown', (state) => revived.push(state));
  await fresh.resume();
  await waitFor('restored socket', () => sockets.length >= 2);
  // A successful login makes Baileys report `connection: open`; drive that transition like
  // WhatsApp would.
  sockets[1].socket.__emit('connection.update', { connection: 'open' });
  await waitFor('restored session connects', () => currentState(revived).status === 'connected');
  if (sockets[1].socket.authState.creds.registered !== true) {
    throw new Error('the restored connection must reuse the saved (registered) credentials');
  }
  await fresh.shutdown();
});

test('auth state writes are atomic and serialised; leftover temp files are cleaned', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexaid-authstate-'));
  try {
    // A kill mid-write leaves a .tmp file behind; the next start must clean it up.
    await fs.writeFile(path.join(dir, 'creds.json.999.1.tmp'), 'garbage', 'utf8');

    const { state, saveCreds } = await useDurableFileAuthState(dir);
    if ((await fs.readdir(dir)).some((name) => name.endsWith('.tmp'))) {
      throw new Error('leftover temp files must be removed on start');
    }

    // Concurrent updates must not corrupt the file: every write lands whole.
    const creds = state.creds as { myAccountTimeStamp?: number };
    const writes: Promise<void>[] = [];
    for (let i = 0; i < 50; i += 1) {
      creds.myAccountTimeStamp = i;
      writes.push(saveCreds());
    }
    await Promise.all(writes);

    const raw = await fs.readFile(path.join(dir, 'creds.json'), 'utf8');
    const parsed = JSON.parse(raw) as { myAccountTimeStamp?: number };
    if (typeof parsed.myAccountTimeStamp !== 'number' || parsed.myAccountTimeStamp < 0) {
      throw new Error('creds.json must stay parseable across concurrent writes');
    }
    if ((await fs.readdir(dir)).some((name) => name.endsWith('.tmp'))) {
      throw new Error('no temp file may survive a completed write');
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
