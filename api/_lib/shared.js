import crypto from 'node:crypto';

const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

let cachedCerts = null;
let cachedCertsExpiresAt = 0;

export const VALID_MODES = new Set(['pomodoro', 'shortBreak', 'longBreak']);

export function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}

export async function readRawBody(req, maxBytes = 65536) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error('Payload too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function readJsonBody(req, maxBytes = 65536) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  const raw = await readRawBody(req, maxBytes);
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

export function getAppBaseUrl() {
  const explicit = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (explicit) {
    const u = new URL(explicit);
    if (u.protocol !== 'https:' && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') {
      throw new Error('APP_URL must use https://');
    }
    return u.origin;
  }
  const prodHost = (process.env.VERCEL_PROJECT_PRODUCTION_URL || '').trim();
  if (prodHost) return `https://${prodHost.replace(/^https?:\/\//, '').replace(/\/+$/, '')}`;
  const vercelHost = (process.env.VERCEL_URL || '').trim();
  if (vercelHost) return `https://${vercelHost.replace(/^https?:\/\//, '').replace(/\/+$/, '')}`;
  throw new Error('Missing APP_URL / VERCEL_URL configuration');
}

function base64UrlDecode(str) {
  const normalized = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, 'base64');
}

async function fetchGoogleCerts() {
  const now = Date.now();
  if (cachedCerts && now < cachedCertsExpiresAt) return cachedCerts;
  const resp = await fetch(FIREBASE_CERTS_URL);
  if (!resp.ok) throw new Error(`Failed to fetch Firebase public keys (${resp.status})`);
  const json = await resp.json();
  if (!json || !Array.isArray(json.keys)) throw new Error('Invalid Firebase JWKS response');
  const cc = resp.headers.get('cache-control') || '';
  const maxAgeMatch = cc.match(/max-age=(\d+)/i);
  const ttlMs = maxAgeMatch ? Math.max(60, Number(maxAgeMatch[1])) * 1000 : 3600 * 1000;
  cachedCerts = json.keys;
  cachedCertsExpiresAt = now + ttlMs;
  return cachedCerts;
}

export async function verifyFirebaseIdToken(token, opts = {}) {
  if (typeof token !== 'string' || !token) {
    return { ok: false, status: 401, error: 'Missing bearer token' };
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    return { ok: false, status: 401, error: 'Malformed ID token' };
  }
  let header;
  let payload;
  try {
    header = JSON.parse(base64UrlDecode(parts[0]).toString('utf8'));
    payload = JSON.parse(base64UrlDecode(parts[1]).toString('utf8'));
  } catch (_) {
    return { ok: false, status: 401, error: 'Invalid token encoding' };
  }

  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string') {
    return { ok: false, status: 401, error: 'Unsupported token algorithm' };
  }

  const projectId = (opts.projectId || process.env.FIREBASE_PROJECT_ID || 'grand-dial').trim();
  const allowedUid = (opts.allowedUid !== undefined ? opts.allowedUid : process.env.ALLOWED_UID || '').trim();
  const allowedEmail = (opts.allowedEmail !== undefined ? opts.allowedEmail : process.env.ALLOWED_EMAIL || '').trim().toLowerCase();

  // Fail closed if owner restriction is not configured
  if (!allowedUid && !allowedEmail) {
    return { ok: false, status: 503, error: 'Server missing ALLOWED_UID / ALLOWED_EMAIL allowlist' };
  }

  let keys;
  try {
    keys = opts.keysOverride || (await fetchGoogleCerts());
  } catch (err) {
    return { ok: false, status: 503, error: err && err.message ? err.message : 'Unable to verify token' };
  }

  const jwk = keys.find((k) => k && k.kid === header.kid);
  if (!jwk) {
    return { ok: false, status: 401, error: 'Unknown signing key' };
  }

  let pubKey;
  try {
    pubKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  } catch (_) {
    return { ok: false, status: 401, error: 'Invalid signing key' };
  }

  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
  const sig = base64UrlDecode(parts[2]);
  const validSig = crypto.verify('RSA-SHA256', signingInput, pubKey, sig);
  if (!validSig) {
    return { ok: false, status: 401, error: 'Invalid token signature' };
  }

  const nowSec = typeof opts.nowSec === 'number' ? opts.nowSec : Math.floor(Date.now() / 1000);
  const expectedIss = `https://securetoken.google.com/${projectId}`;
  if (payload.iss !== expectedIss) {
    return { ok: false, status: 401, error: 'Invalid token issuer' };
  }
  if (payload.aud !== projectId) {
    return { ok: false, status: 401, error: 'Invalid token audience' };
  }
  if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 128) {
    return { ok: false, status: 401, error: 'Invalid token subject' };
  }
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    return { ok: false, status: 401, error: 'Token expired' };
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 60) {
    return { ok: false, status: 401, error: 'Token issued in the future' };
  }
  if (typeof payload.auth_time === 'number' && payload.auth_time > nowSec + 60) {
    return { ok: false, status: 401, error: 'Invalid auth_time' };
  }

  if (allowedUid && payload.sub !== allowedUid) {
    return { ok: false, status: 403, error: 'Account not authorized' };
  }
  if (allowedEmail) {
    const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
    if (!payload.email_verified || email !== allowedEmail) {
      return { ok: false, status: 403, error: 'Account email not authorized' };
    }
  }

  return { ok: true, uid: payload.sub, email: payload.email || null };
}

export async function requireOwner(req) {
  const authHeader = req.headers.authorization || req.headers.Authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(String(authHeader).trim());
  if (!match) {
    return { ok: false, status: 401, error: 'Authorization Bearer token required' };
  }
  return verifyFirebaseIdToken(match[1].trim());
}

export function validatePushSubscription(sub) {
  if (!sub || typeof sub !== 'object') {
    return { ok: false, error: 'Subscription must be an object' };
  }
  let url;
  try {
    url = new URL(String(sub.endpoint || ''));
  } catch (_) {
    return { ok: false, error: 'Invalid subscription endpoint URL' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, error: 'Subscription endpoint must use HTTPS' };
  }
  if (!sub.keys || typeof sub.keys !== 'object') {
    return { ok: false, error: 'Missing subscription keys' };
  }
  const p256dh = String(sub.keys.p256dh || '');
  const auth = String(sub.keys.auth || '');
  if (!p256dh || !auth || p256dh.length > 256 || auth.length > 128) {
    return { ok: false, error: 'Invalid subscription encryption keys' };
  }
  return {
    ok: true,
    subscription: {
      endpoint: url.toString(),
      expirationTime: typeof sub.expirationTime === 'number' ? sub.expirationTime : null,
      keys: { p256dh, auth },
    },
  };
}

export function hasRedisConfig() {
  return Boolean((process.env.UPSTASH_REDIS_REST_URL || '').trim() && (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim());
}

export async function redisCmd(...args) {
  const base = (process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
  const token = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
  if (!base || !token) {
    const err = new Error('Missing UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN');
    err.statusCode = 503;
    throw err;
  }
  const resp = await fetch(base, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args),
  });
  if (!resp.ok) {
    throw new Error(`Upstash Redis error (${resp.status})`);
  }
  const json = await resp.json();
  if (json.error) throw new Error(`Upstash Redis: ${json.error}`);
  return json.result;
}

export async function redisGetJson(key) {
  const raw = await redisCmd('GET', key);
  if (!raw || typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

export async function redisSetJson(key, value, ttlSec) {
  const payload = JSON.stringify(value);
  if (ttlSec && ttlSec > 0) {
    return redisCmd('SET', key, payload, 'EX', Math.ceil(ttlSec));
  }
  return redisCmd('SET', key, payload);
}

export async function redisDel(key) {
  return redisCmd('DEL', key);
}

export function subKey(uid) {
  return `gd:push:sub:${uid}`;
}

export function activeKey(uid) {
  return `gd:push:active:${uid}`;
}

export function isPushActiveMatch(active, incoming) {
  if (!active || !incoming) return false;
  return (
    active.scheduleToken === incoming.scheduleToken &&
    Number(active.endAt) === Number(incoming.endAt) &&
    active.sessionId === incoming.sessionId
  );
}
