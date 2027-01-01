import { Receiver } from '@upstash/qstash';
import webpush from 'web-push';
import {
  activeKey,
  getAppBaseUrl,
  hasRedisConfig,
  isPushActiveMatch,
  readRawBody,
  redisDel,
  redisGetJson,
  sendJson,
  subKey,
} from './_lib/shared.js';

export const config = {
  api: {
    bodyParser: false,
  },
};

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
  }

  const currentSigningKey = (process.env.QSTASH_CURRENT_SIGNING_KEY || '').trim();
  const nextSigningKey = (process.env.QSTASH_NEXT_SIGNING_KEY || '').trim();
  const vapidPublicKey = (process.env.VAPID_PUBLIC_KEY || '').trim();
  const vapidPrivateKey = (process.env.VAPID_PRIVATE_KEY || '').trim();
  const vapidSubject = (process.env.VAPID_SUBJECT || '').trim();

  if (!currentSigningKey || !nextSigningKey || !vapidPublicKey || !vapidPrivateKey || !vapidSubject || !hasRedisConfig()) {
    return sendJson(res, 503, { ok: false, error: 'Push delivery environment not fully configured' });
  }

  let rawBody;
  try {
    rawBody = await readRawBody(req);
  } catch (err) {
    return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
  }

  const signature = req.headers['upstash-signature'] || req.headers['Upstash-Signature'] || '';
  if (!signature) {
    return sendJson(res, 401, { ok: false, error: 'Missing Upstash-Signature header' });
  }

  try {
    const receiver = new Receiver({ currentSigningKey, nextSigningKey });
    const deliverUrl = `${getAppBaseUrl()}/api/push-deliver`;
    const isValid = await receiver.verify({
      signature: String(signature),
      body: rawBody,
      url: deliverUrl,
    });
    if (!isValid) {
      return sendJson(res, 401, { ok: false, error: 'Invalid QStash signature' });
    }
  } catch (_) {
    return sendJson(res, 401, { ok: false, error: 'QStash signature verification failed' });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch (_) {
    return sendJson(res, 400, { ok: false, error: 'Invalid JSON payload' });
  }

  const uid = typeof payload.uid === 'string' ? payload.uid : '';
  if (!uid) return sendJson(res, 400, { ok: false, error: 'Missing uid' });

  try {
    const active = await redisGetJson(activeKey(uid));
    if (!isPushActiveMatch(active, payload)) {
      console.log('[push-deliver] skipped', {
        reason: 'cancelled_or_stale',
        sessionId: payload.sessionId || null,
        hasActive: Boolean(active),
        activeSessionId: active ? active.sessionId : null,
      });
      return sendJson(res, 200, { ok: true, delivered: false, reason: 'cancelled_or_stale' });
    }

    const subscription = await redisGetJson(subKey(uid));
    if (!subscription || !subscription.endpoint) {
      await redisDel(activeKey(uid));
      console.log('[push-deliver] skipped', { reason: 'no_subscription', sessionId: payload.sessionId || null });
      return sendJson(res, 200, { ok: true, delivered: false, reason: 'no_subscription' });
    }

    webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);

    const isFocus = payload.mode === 'pomodoro';
    const proj = typeof payload.projectName === 'string' && payload.projectName ? payload.projectName : 'Focus';
    const notifTitle = 'Grand Dial';
    const notifBody = isFocus
      ? `Focus complete (${proj}) — tap to stop alarm`
      : 'Break complete — ready to focus!';

    const pushPayload = JSON.stringify({
      type: 'timer-complete',
      sessionId: payload.sessionId,
      mode: payload.mode,
      endAt: payload.endAt,
      projectName: proj,
      title: notifTitle,
      body: notifBody,
    });

    let sendResult;
    try {
      sendResult = await webpush.sendNotification(subscription, pushPayload, {
        TTL: 180,
        urgency: 'high',
      });
    } catch (pushErr) {
      const code = pushErr && pushErr.statusCode;
      console.error('[push-deliver] webpush error', {
        statusCode: code || null,
        sessionId: payload.sessionId || null,
        message: pushErr && pushErr.message ? pushErr.message : 'unknown',
      });
      if (code === 404 || code === 410) {
        await redisDel(subKey(uid));
      } else {
        throw pushErr;
      }
      await redisDel(activeKey(uid));
      return sendJson(res, 200, { ok: true, delivered: false, reason: 'subscription_expired' });
    }

    await redisDel(activeKey(uid));
    console.log('[push-deliver] sent', {
      statusCode: sendResult && sendResult.statusCode ? sendResult.statusCode : null,
      sessionId: payload.sessionId || null,
      mode: payload.mode || null,
    });
    return sendJson(res, 200, { ok: true, delivered: true });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'Delivery error' });
  }
}
