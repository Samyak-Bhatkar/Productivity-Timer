import crypto from 'node:crypto';
import { Client } from '@upstash/qstash';
import {
  activeKey,
  getAppBaseUrl,
  hasRedisConfig,
  readJsonBody,
  redisGetJson,
  redisSetJson,
  requireOwner,
  sendJson,
  subKey,
  VALID_MODES,
} from './_lib/shared.js';

function getQStashClient() {
  const token = (process.env.QSTASH_TOKEN || '').trim();
  if (!token) {
    const err = new Error('Missing QSTASH_TOKEN');
    err.statusCode = 503;
    throw err;
  }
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
    const body = await readJsonBody(req);
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim().slice(0, 80) : '';
    const mode = typeof body.mode === 'string' ? body.mode : '';
    const endAt = Number(body.endAt);
    const projectName = typeof body.projectName === 'string' ? body.projectName.trim().slice(0, 80) : 'Focus';

    if (!sessionId) return sendJson(res, 400, { ok: false, error: 'Invalid sessionId' });
    if (!VALID_MODES.has(mode)) return sendJson(res, 400, { ok: false, error: 'Invalid mode' });
    if (!Number.isFinite(endAt)) return sendJson(res, 400, { ok: false, error: 'Invalid endAt' });

    const nowMs = Date.now();
    if (endAt < nowMs - 300000) {
      return sendJson(res, 400, { ok: false, error: 'endAt is too far in the past' });
    }
    if (endAt > nowMs + 86400000) {
      return sendJson(res, 400, { ok: false, error: 'endAt cannot be more than 24 hours away' });
    }

    const sub = await redisGetJson(subKey(auth.uid));
    if (!sub || !sub.endpoint) {
      return sendJson(res, 200, { ok: true, scheduled: false, reason: 'no_subscription' });
    }

    const qstash = getQStashClient();

    // Cancel any previously scheduled push for this account before scheduling the new one
    const prev = await redisGetJson(activeKey(auth.uid));
    if (prev && prev.messageId) {
      await qstash.messages.delete(prev.messageId).catch(() => {});
    }

    const scheduleToken = `${sessionId}:${nowMs}:${crypto.randomBytes(8).toString('hex')}`;
    const deliverUrl = `${getAppBaseUrl()}/api/push-deliver`;
    const payload = {
      uid: auth.uid,
      scheduleToken,
      sessionId,
      mode,
      endAt,
      projectName,
    };

    const delaySec = Math.max(0, Math.ceil((endAt - nowMs) / 1000));
    const publishOpts = {
      url: deliverUrl,
      body: payload,
      retries: 2,
    };
    if (delaySec >= 2) {
      publishOpts.notBefore = Math.ceil(endAt / 1000);
    }

    const published = await qstash.publishJSON(publishOpts);
    const messageId = published && published.messageId ? String(published.messageId) : null;

    await redisSetJson(
      activeKey(auth.uid),
      {
        scheduleToken,
        sessionId,
        mode,
        endAt,
        projectName,
        messageId,
        createdAt: nowMs,
      },
      delaySec + 3600
    );

    console.log('[push-schedule] scheduled', { sessionId, mode, delaySec, messageId });
    return sendJson(res, 200, { ok: true, scheduled: true, messageId, endAt });
  } catch (err) {
    const status = err && err.statusCode ? err.statusCode : 500;
    return sendJson(res, status, { ok: false, error: err && err.message ? err.message : 'Server error' });
  }
}
