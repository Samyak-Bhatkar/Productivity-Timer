import { Client } from '@upstash/qstash';
import {
  activeKey,
  hasRedisConfig,
  readJsonBody,
  redisDel,
  redisGetJson,
  redisSetJson,
  requireOwner,
  sendJson,
  subKey,
  validatePushSubscription,
} from './_lib/shared.js';

function getQStashClient() {
  const token = (process.env.QSTASH_TOKEN || '').trim();
  if (!token) return null;
  const baseUrl = (process.env.QSTASH_URL || '').trim();
  return baseUrl ? new Client({ token, baseUrl }) : new Client({ token });
}

export default async function handler(req, res) {
  const auth = await requireOwner(req);
  if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.error });

  if (!hasRedisConfig()) {
    return sendJson(res, 503, { ok: false, error: 'Push storage not configured on server' });
  }

  const publicKey = (process.env.VAPID_PUBLIC_KEY || '').trim();
  if (!publicKey) {
    return sendJson(res, 503, { ok: false, error: 'VAPID_PUBLIC_KEY not configured on server' });
  }

  try {
    if (req.method === 'GET') {
      const existing = await redisGetJson(subKey(auth.uid));
      return sendJson(res, 200, {
        ok: true,
        publicKey,
        subscribed: Boolean(existing && existing.endpoint),
      });
    }

    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      const checked = validatePushSubscription(body.subscription);
      if (!checked.ok) return sendJson(res, 400, { ok: false, error: checked.error });
      await redisSetJson(subKey(auth.uid), checked.subscription, 0);
      return sendJson(res, 200, { ok: true, subscribed: true });
    }

    if (req.method === 'DELETE') {
      await redisDel(subKey(auth.uid));
      const active = await redisGetJson(activeKey(auth.uid));
      if (active) {
        await redisDel(activeKey(auth.uid));
        const qstash = getQStashClient();
        if (qstash && active.messageId) {
          await qstash.messages.delete(active.messageId).catch(() => {});
        }
      }
      return sendJson(res, 200, { ok: true, subscribed: false });
    }

    res.setHeader('Allow', 'GET, POST, DELETE');
    return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
  } catch (err) {
    const status = err && err.statusCode ? err.statusCode : 500;
    return sendJson(res, status, { ok: false, error: err && err.message ? err.message : 'Server error' });
  }
}
