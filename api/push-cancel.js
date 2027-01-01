import { Client } from '@upstash/qstash';
import {
  activeKey,
  hasRedisConfig,
  redisDel,
  redisGetJson,
  requireOwner,
  sendJson,
} from './_lib/shared.js';

function getQStashClient() {
  const token = (process.env.QSTASH_TOKEN || '').trim();
  if (!token) return null;
  const baseUrl = (process.env.QSTASH_URL || '').trim();
  return baseUrl ? new Client({ token, baseUrl }) : new Client({ token });
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
  }

  const auth = await requireOwner(req);
  if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.error });

  if (!hasRedisConfig()) {
    return sendJson(res, 503, { ok: false, error: 'Push storage not configured on server' });
  }

  try {
    const active = await redisGetJson(activeKey(auth.uid));
    // Delete the active record FIRST so any racing QStash delivery immediately drops it
    await redisDel(activeKey(auth.uid));

    if (active && active.messageId) {
      const qstash = getQStashClient();
      if (qstash) {
        await qstash.messages.delete(active.messageId).catch(() => {});
      }
    }

    console.log('[push-cancel] cancelled', {
      hadActive: Boolean(active),
      sessionId: active ? active.sessionId : null,
    });
    return sendJson(res, 200, { ok: true, cancelled: Boolean(active) });
  } catch (err) {
    const status = err && err.statusCode ? err.statusCode : 500;
    return sendJson(res, status, { ok: false, error: err && err.message ? err.message : 'Server error' });
  }
}
