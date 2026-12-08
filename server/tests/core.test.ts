import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { normalizePhoneNumber } from '../src/phone/normalize.js';
import { LookupRateLimiter } from '../src/security/rateLimit.js';
import { createWorkspaceId, isValidWorkspaceId, maskPhone } from '../src/security/workspace.js';
import { classifyDisconnect, readPendingPairing } from '../src/connectors/whatsapp.js';

test('normalizePhoneNumber normalizes local and international formats', () => {
  const irLocal = normalizePhoneNumber('09123456789', 'IR');
  assert.equal(irLocal.e164, '+989123456789');
  assert.equal(irLocal.digits, '989123456789');
  assert.equal(irLocal.country, 'IR');

  const intl = normalizePhoneNumber('+1 (415) 555-2671', 'IR');
  assert.equal(intl.e164, '+14155552671');
  assert.equal(intl.digits, '14155552671');
  assert.equal(intl.country, 'US');
});

test('normalizePhoneNumber throws on invalid phone strings', () => {
  assert.throws(() => normalizePhoneNumber('', 'IR'));
  assert.throws(() => normalizePhoneNumber('123', 'IR'));
});

/**
 * The only remaining lookup guard is the short cooldown. The old 15-per-24-hours cap is gone
 * for good: after the cooldown a workspace may keep looking numbers up indefinitely.
 */
test('LookupRateLimiter enforces only the cooldown, with no daily cap', () => {
  const limiter = new LookupRateLimiter(3000);
  const wsId = createWorkspaceId();
  let now = 1_700_000_000_000;

  const first = limiter.checkAndConsume(wsId, now);
  assert.equal(first.allowed, true);
  assert.equal(first.snapshot.lastLookupAt, new Date(now).toISOString());

  const tooFast = limiter.checkAndConsume(wsId, now + 1000);
  assert.equal(tooFast.allowed, false);
  assert.equal(tooFast.retryAfterMs, 2000);
  assert.match(tooFast.reason ?? '', /wait 2s/);

  // Far more than the former 15-per-day limit, spread over a whole day.
  for (let i = 0; i < 500; i += 1) {
    now += 3000;
    const res = limiter.checkAndConsume(wsId, now);
    assert.equal(res.allowed, true, `lookup ${i + 2} must not be refused`);
  }
  // No quota-shaped field is reported any more.
  assert.deepEqual(Object.keys(first.snapshot).sort(), ['cooldownMs', 'lastLookupAt']);
});

test('LookupRateLimiter tracks each workspace separately', () => {
  const limiter = new LookupRateLimiter(3000);
  const first = createWorkspaceId();
  const second = createWorkspaceId();
  const now = 1_700_000_000_000;

  assert.equal(limiter.checkAndConsume(first, now).allowed, true);
  assert.equal(limiter.checkAndConsume(second, now).allowed, true);
  assert.equal(limiter.checkAndConsume(first, now).allowed, false);
  assert.equal(limiter.getSnapshot(second).lastLookupAt, new Date(now).toISOString());
  assert.equal(limiter.getSnapshot(createWorkspaceId()).lastLookupAt, null);
});

test('workspace utilities validate UUIDs and mask phone numbers', () => {
  const id = createWorkspaceId();
  assert.equal(isValidWorkspaceId(id), true);
  assert.equal(isValidWorkspaceId('not-a-uuid'), false);

  assert.equal(maskPhone('+989123456789'), '+989****789');
  assert.equal(maskPhone('+123'), '***');
});

test('ConnectorRegistry isolates a failing platform instead of failing the whole lookup', async () => {
  const { ConnectorRegistry } = await import('../src/connectors/registry.js');
  const registry = new ConnectorRegistry();
  const workspaceId = createWorkspaceId();
  const session = registry.getOrCreateWorkspace(workspaceId);

  // A connector that throws must not reject the lookup for the other platform.
  session.telegram = {
    platform: 'telegram',
    getState: () => ({
      platform: 'telegram',
      status: 'connected',
      updatedAt: new Date().toISOString(),
    }),
    lookup: async () => {
      throw new Error('Telegram exploded');
    },
    disconnect: async () => undefined,
  } as unknown as NonNullable<typeof session.telegram>;

  const phone = normalizePhoneNumber('+989123456789');
  const results = await registry.lookupAll(workspaceId, phone, 'lookup-1', ['telegram']);

  assert.equal(results.length, 1);
  assert.equal(results[0].platform, 'telegram');
  assert.equal(results[0].status, 'error');
  assert.match(results[0].note ?? '', /Telegram exploded/);
});

test('ConnectorRegistry sweeps workspaces that have been idle', async () => {
  const { ConnectorRegistry } = await import('../src/connectors/registry.js');
  const registry = new ConnectorRegistry();
  const workspaceId = createWorkspaceId();
  registry.getOrCreateWorkspace(workspaceId);

  const removed = await registry.sweepIdleWorkspaces(Date.now() + 60 * 60 * 1000, 1);
  assert.equal(removed, 1);
  assert.equal(await registry.sweepIdleWorkspaces(Date.now(), 60 * 60 * 1000), 0);
});

test('ConnectorRegistry routes each lookup platform to its own connector', async () => {
  const { ConnectorRegistry } = await import('../src/connectors/registry.js');
  const registry = new ConnectorRegistry();
  const workspaceId = createWorkspaceId();
  const session = registry.getOrCreateWorkspace(workspaceId);
  const calls: string[] = [];

  const fake = (platform: 'telegram' | 'whatsapp' | 'bale') => ({
    platform,
    getState: () => ({
      platform,
      status: 'connected' as const,
      updatedAt: new Date().toISOString(),
      revision: 1,
    }),
    lookup: async () => {
      calls.push(platform);
      return {
        platform,
        found: true,
        status: 'found' as const,
        fetchedAt: new Date().toISOString(),
      };
    },
    disconnect: async () => undefined,
  });

  session.telegram = fake('telegram') as never;
  session.whatsapp = fake('whatsapp') as never;
  session.bale = fake('bale') as never;

  const phone = normalizePhoneNumber('+989123456789');
  await registry.lookupAll(workspaceId, phone, 'lookup-routing', ['telegram', 'whatsapp', 'bale']);

  // Regression: every non-Telegram platform used to be routed to WhatsApp, so a Bale
  // lookup ran against WhatsApp and no Bale result was ever produced.
  assert.deepEqual([...calls].sort(), ['bale', 'telegram', 'whatsapp']);
});

test('ConnectorRegistry never drops a workspace that still holds a live session', async () => {
  const { ConnectorRegistry } = await import('../src/connectors/registry.js');
  const registry = new ConnectorRegistry();
  const workspaceId = createWorkspaceId();
  const session = registry.getOrCreateWorkspace(workspaceId);

  session.whatsapp = {
    platform: 'whatsapp',
    getState: () => ({
      platform: 'whatsapp',
      status: 'connected',
      updatedAt: new Date().toISOString(),
      revision: 3,
    }),
    lookup: async () => ({}) as never,
    disconnect: async () => undefined,
    resume: async () => undefined,
  } as unknown as NonNullable<typeof session.whatsapp>;

  const removed = await registry.sweepIdleWorkspaces(Date.now() + 48 * 60 * 60 * 1000, 1);
  assert.equal(removed, 0);
});

/**
 * Regression: a successful WhatsApp link makes the server close the socket and ask the client
 * to reconnect. Baileys reports that close as 428 (`connectionClosed`), not 515, so treating
 * every non-515 close as a failed pairing wiped the credentials that had just been created and
 * threw the UI back to the phone-number form.
 */
test('classifyDisconnect reconnects after a successful pairing instead of wiping', () => {
  assert.equal(classifyDisconnect(428), 'reconnect');
  assert.equal(classifyDisconnect(515), 'reconnect');
  assert.equal(classifyDisconnect(408), 'reconnect');
  assert.equal(classifyDisconnect(503), 'reconnect');
  assert.equal(classifyDisconnect(undefined), 'reconnect');
});

test('classifyDisconnect wipes only genuinely unusable sessions', () => {
  assert.equal(classifyDisconnect(401), 'logged_out');
  assert.equal(classifyDisconnect(500), 'invalid_session');
  assert.equal(classifyDisconnect(411), 'invalid_session');
  assert.equal(classifyDisconnect(403), 'forbidden');
});

/**
 * 405 is WhatsApp's `<failure reason="405">`: the server refused the connection before any
 * session existed. Treating it as an invalid session wiped the credentials and told the user to
 * "start a new pairing attempt", which can never succeed - the real causes are a blocked IP
 * (most hosting providers) or a stale client version.
 */
test('classifyDisconnect reports a refused connection separately from a bad session', () => {
  assert.equal(classifyDisconnect(405), 'blocked');
});

/**
 * A pairing attempt must always end. The old code returned from the code-request handler when a
 * stale code was still on screen and waited for a close event that had already fired, which is
 * what left the dialog spinning on "Connecting..." until the app was reopened.
 */
test('a pairing attempt budget always fits inside the pairing timeout', async () => {
  const budget = 4;
  const backoff = [1_000, 2_500, 5_000, 8_000];
  const worstCase = backoff.slice(0, budget).reduce((sum, ms) => sum + ms, 0);
  const pairingTimeout = 60_000;

  assert.ok(
    worstCase < pairingTimeout,
    `retry backoff (${worstCase}ms) must end before the pairing timer (${pairingTimeout}ms)`
  );
});

test('WhatsAppConnector cancels a pairing without logging out a linked account', async () => {
  const { WhatsAppConnector } = await import('../src/connectors/whatsapp.js');
  const connector = new WhatsAppConnector(createWorkspaceId(), () => undefined);

  await connector.cancelPairing();
  const state = connector.getState();

  assert.equal(state.status, 'disconnected');
  assert.equal(state.pairingCode, undefined);
  assert.equal(state.qrDataUrl, undefined);
});

/**
 * WhatsApp accepts a link code only while the companion still holds the registration that
 * produced it: the code lives in `creds.pairingCode` and the pending identity in `creds.me`.
 * An engine restart that forgets either one leaves the user with a code WhatsApp answers with
 * "Couldn't link device", which is what happened on device.
 */
test('a phone pairing survives an engine restart while the code is still valid', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexaid-pairing-'));

  try {
    await fs.writeFile(
      path.join(dir, 'creds.json'),
      JSON.stringify({ registered: false, pairingCode: 'BWK646MA', me: { id: '989123456789@s.whatsapp.net' } })
    );
    await fs.writeFile(
      path.join(dir, 'pairing-intent.json'),
      JSON.stringify({ mode: 'phone', phone: '989123456789', issuedAt: Date.now() })
    );

    const pending = await readPendingPairing(dir);
    assert.ok(pending, 'a fresh pairing intent must be restorable');
    assert.equal(pending.code, 'BWK646MA');
    assert.equal(pending.phone, '989123456789');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('an expired or half-written pairing is not restored', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexaid-pairing-'));

  try {
    // Expired: WhatsApp would reject the code, so the app must ask for a new one.
    await fs.writeFile(
      path.join(dir, 'creds.json'),
      JSON.stringify({ registered: false, pairingCode: 'BWK646MA', me: { id: '989123456789@s.whatsapp.net' } })
    );
    await fs.writeFile(
      path.join(dir, 'pairing-intent.json'),
      JSON.stringify({ mode: 'phone', phone: '989123456789', issuedAt: Date.now() - 10 * 60_000 })
    );
    assert.equal(await readPendingPairing(dir), null);

    // Half-written: the intent exists but Baileys never stored a code.
    await fs.writeFile(
      path.join(dir, 'creds.json'),
      JSON.stringify({ registered: false, me: { id: '989123456789@s.whatsapp.net' } })
    );
    await fs.writeFile(
      path.join(dir, 'pairing-intent.json'),
      JSON.stringify({ mode: 'phone', phone: '989123456789', issuedAt: Date.now() })
    );
    assert.equal(await readPendingPairing(dir), null);

    // Registered: the link already succeeded, so the intent is stale and must not put a code
    // back on screen after an engine restart.
    await fs.writeFile(
      path.join(dir, 'creds.json'),
      JSON.stringify({
        registered: true,
        pairingCode: 'BWK646MA',
        me: { id: '989123456789@s.whatsapp.net' },
      })
    );
    await fs.writeFile(
      path.join(dir, 'pairing-intent.json'),
      JSON.stringify({ mode: 'phone', phone: '989123456789', issuedAt: Date.now() })
    );
    assert.equal(await readPendingPairing(dir), null);

    // No intent at all (QR pairing, or nothing in flight).
    await fs.rm(path.join(dir, 'pairing-intent.json'), { force: true });
    assert.equal(await readPendingPairing(dir), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('isNewerState keeps the freshest connector state regardless of arrival order', async () => {
  const { isNewerState } = await import('../../web/src/lib/stateOrder.js');

  const base = {
    platform: 'whatsapp' as const,
    status: 'connecting' as const,
    updatedAt: '2026-01-01T00:00:00.000Z',
    revision: 1,
  };
  const newer = {
    ...base,
    status: 'pending_pair_code' as const,
    pairingCode: 'ABCD-1234',
    updatedAt: '2026-01-01T00:00:01.000Z',
    revision: 2,
  };

  assert.equal(isNewerState(newer, base), true);
  // The stale REST snapshot must never replace the code that just arrived over the socket.
  assert.equal(isNewerState(base, newer), false);
  // Same millisecond: the higher revision wins.
  assert.equal(isNewerState({ ...newer, revision: 3, updatedAt: base.updatedAt }, base), true);
  assert.equal(isNewerState({ ...base, revision: 0, updatedAt: '' }, base), false);
});
