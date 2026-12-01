import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizePhoneNumber } from '../src/phone/normalize.js';
import { LookupRateLimiter } from '../src/security/rateLimit.js';
import { createWorkspaceId, isValidWorkspaceId, maskPhone } from '../src/security/workspace.js';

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

test('LookupRateLimiter enforces cooldown and daily 15-lookup cap', () => {
  const limiter = new LookupRateLimiter(15, 3000);
  const wsId = createWorkspaceId();
  let now = 1_700_000_000_000;

  const first = limiter.checkAndConsume(wsId, now);
  assert.equal(first.allowed, true);
  assert.equal(first.snapshot.remaining, 14);

  const tooFast = limiter.checkAndConsume(wsId, now + 1000);
  assert.equal(tooFast.allowed, false);

  for (let i = 1; i < 15; i += 1) {
    now += 4000;
    const res = limiter.checkAndConsume(wsId, now);
    assert.equal(res.allowed, true);
  }

  now += 4000;
  const blocked = limiter.checkAndConsume(wsId, now);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.snapshot.remaining, 0);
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
