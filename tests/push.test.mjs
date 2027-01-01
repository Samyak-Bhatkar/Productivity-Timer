/* Grand Dial — Stage 2 Push & Auth security / race-condition test suite (zero network). */
import assert from 'node:assert';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import {
  isPushActiveMatch,
  validatePushSubscription,
  verifyFirebaseIdToken,
} from '../api/_lib/shared.js';

const require = createRequire(import.meta.url);
require('../core.js');
const C = globalThis.GDCore;

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push({ name, pass: false, err: err.message });
    console.error(`FAIL  ${name} -> ${err.message}`);
  }
}

function b64url(input) {
  return Buffer.from(input).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pubJwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-kid-1', alg: 'RS256', use: 'sig' };

function signJwt(payload, headerOverride = {}) {
  const header = { alg: 'RS256', typ: 'JWT', kid: 'test-kid-1', ...headerOverride };
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey);
  return `${h}.${p}.${b64url(sig)}`;
}

const NOW_SEC = 1798820000;
function basePayload(overrides = {}) {
  return {
    iss: 'https://securetoken.google.com/grand-dial',
    aud: 'grand-dial',
    sub: 'user-owner-123',
    iat: NOW_SEC - 60,
    auth_time: NOW_SEC - 60,
    exp: NOW_SEC + 3600,
    email: 'owner@example.com',
    email_verified: true,
    ...overrides,
  };
}

await test('Auth: accepts valid RS256 Firebase ID token for ALLOWED_UID', async () => {
  const tok = signJwt(basePayload());
  const res = await verifyFirebaseIdToken(tok, {
    projectId: 'grand-dial',
    allowedUid: 'user-owner-123',
    keysOverride: [pubJwk],
    nowSec: NOW_SEC,
  });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.uid, 'user-owner-123');
});

await test('Auth: fails closed (503) when allowlist is unconfigured', async () => {
  const tok = signJwt(basePayload());
  const res = await verifyFirebaseIdToken(tok, {
    projectId: 'grand-dial',
    allowedUid: '',
    allowedEmail: '',
    keysOverride: [pubJwk],
    nowSec: NOW_SEC,
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.status, 503);
});

await test('Auth: rejects different UID (403)', async () => {
  const tok = signJwt(basePayload({ sub: 'attacker-999' }));
  const res = await verifyFirebaseIdToken(tok, {
    projectId: 'grand-dial',
    allowedUid: 'user-owner-123',
    keysOverride: [pubJwk],
    nowSec: NOW_SEC,
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.status, 403);
});

await test('Auth: rejects tampered signature, expired token, wrong aud/iss, HS256', async () => {
  const valid = signJwt(basePayload());
  const parts = valid.split('.');
  const tampered = `${parts[0]}.${b64url(JSON.stringify(basePayload({ sub: 'other' })))}.${parts[2]}`;
  assert.strictEqual(
    (await verifyFirebaseIdToken(tampered, { projectId: 'grand-dial', allowedUid: 'other', keysOverride: [pubJwk], nowSec: NOW_SEC })).ok,
    false
  );
  assert.strictEqual(
    (await verifyFirebaseIdToken(signJwt(basePayload({ exp: NOW_SEC - 1 })), { projectId: 'grand-dial', allowedUid: 'user-owner-123', keysOverride: [pubJwk], nowSec: NOW_SEC })).ok,
    false
  );
  assert.strictEqual(
    (await verifyFirebaseIdToken(signJwt(basePayload({ aud: 'other-proj' })), { projectId: 'grand-dial', allowedUid: 'user-owner-123', keysOverride: [pubJwk], nowSec: NOW_SEC })).ok,
    false
  );
  assert.strictEqual(
    (await verifyFirebaseIdToken(signJwt(basePayload({ iss: 'https://evil.example/grand-dial' })), { projectId: 'grand-dial', allowedUid: 'user-owner-123', keysOverride: [pubJwk], nowSec: NOW_SEC })).ok,
    false
  );
  assert.strictEqual(
    (await verifyFirebaseIdToken(signJwt(basePayload(), { alg: 'HS256' }), { projectId: 'grand-dial', allowedUid: 'user-owner-123', keysOverride: [pubJwk], nowSec: NOW_SEC })).ok,
    false
  );
});

await test('Auth: ALLOWED_EMAIL requires email_verified=true', async () => {
  const unverified = signJwt(basePayload({ email_verified: false }));
  const r1 = await verifyFirebaseIdToken(unverified, {
    projectId: 'grand-dial',
    allowedUid: '',
    allowedEmail: 'owner@example.com',
    keysOverride: [pubJwk],
    nowSec: NOW_SEC,
  });
  assert.strictEqual(r1.ok, false);
  assert.strictEqual(r1.status, 403);

  const verified = signJwt(basePayload({ email_verified: true }));
  const r2 = await verifyFirebaseIdToken(verified, {
    projectId: 'grand-dial',
    allowedUid: '',
    allowedEmail: 'owner@example.com',
    keysOverride: [pubJwk],
    nowSec: NOW_SEC,
  });
  assert.strictEqual(r2.ok, true);
});

await test('Push subscription: requires HTTPS endpoint and encryption keys', async () => {
  const good = validatePushSubscription({
    endpoint: 'https://fcm.googleapis.com/fcm/send/abc123',
    keys: { p256dh: 'key1', auth: 'key2' },
  });
  assert.strictEqual(good.ok, true);
  assert.strictEqual(
    validatePushSubscription({ endpoint: 'http://insecure.example/push', keys: { p256dh: 'k1', auth: 'k2' } }).ok,
    false
  );
  assert.strictEqual(
    validatePushSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: '' } }).ok,
    false
  );
});

await test('Delivery race guard: superseded scheduleToken or cancelled active drops push', async () => {
  const active = { scheduleToken: 'tok-new', sessionId: 's1', endAt: 2000 };
  assert.strictEqual(isPushActiveMatch(active, { scheduleToken: 'tok-new', sessionId: 's1', endAt: 2000 }), true);
  assert.strictEqual(isPushActiveMatch(active, { scheduleToken: 'tok-old', sessionId: 's1', endAt: 2000 }), false);
  assert.strictEqual(isPushActiveMatch(active, { scheduleToken: 'tok-new', sessionId: 's1', endAt: 1500 }), false);
  assert.strictEqual(isPushActiveMatch(null, { scheduleToken: 'tok-new', sessionId: 's1', endAt: 2000 }), false);
});

await test('Client push ring guard: respects lastStoppedSessionId, lastStoppedAt, and notifyPhone sanitize', async () => {
  assert.strictEqual(C.sanitizeSettings({}).notifyPhone, false);
  assert.strictEqual(C.sanitizeSettings({ notifyPhone: true }).notifyPhone, true);

  const s = C.defaultState(1000);
  assert.strictEqual(C.shouldRingFromPush(s, { sessionId: 'sess_1', endAt: 5000 }), true);

  s.timer.lastStoppedSessionId = 'sess_1';
  assert.strictEqual(C.shouldRingFromPush(s, { sessionId: 'sess_1', endAt: 5000 }), false);

  s.timer.lastStoppedSessionId = null;
  s.timer.lastStoppedAt = 6000;
  assert.strictEqual(C.shouldRingFromPush(s, { sessionId: 'sess_2', endAt: 5000 }), false);
  assert.strictEqual(C.shouldRingFromPush(s, { sessionId: 'sess_3', endAt: 9000 }), true);
});

const failed = results.filter((r) => !r.pass);
console.log(`\nPush Summary: ${results.length - failed.length}/${results.length} passed, ${failed.length} failed.`);
if (failed.length > 0) process.exit(1);
