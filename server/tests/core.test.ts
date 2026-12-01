import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizePhoneNumber } from '../src/phone/normalize.js';
import { LookupRateLimiter } from '../src/security/rateLimit.js';
import {
  createWorkspaceId,
  decryptSecret,
  encryptSecret,
  isValidWorkspaceId,
  maskPhone,
} from '../src/security/workspace.js';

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

test('workspace utilities validate UUIDs, mask phones, and encrypt/decrypt secrets', () => {
  const id = createWorkspaceId();
  assert.equal(isValidWorkspaceId(id), true);
  assert.equal(isValidWorkspaceId('not-a-uuid'), false);

  assert.equal(maskPhone('+989123456789'), '+989****789');

  const secret = '1BVtsOHBu1234567890session';
  const encrypted = encryptSecret(secret);
  assert.notEqual(encrypted, secret);
  assert.equal(decryptSecret(encrypted), secret);
});
