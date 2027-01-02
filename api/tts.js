import { readJsonBody, requireOwner, sendJson } from './_lib/shared.js';

const TTS_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-tts:generateContent';
const VALID_VOICES = new Set([
  'Sulafat',
  'Puck',
  'Kore',
  'Charon',
  'Fenrir',
  'Aoede',
  'Leda',
  'Orus',
  'Zephyr',
  'Enceladus',
]);

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
  }

  const auth = await requireOwner(req);
  if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.error });

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return sendJson(res, 503, { ok: false, error: 'GEMINI_API_KEY is not configured on server' });
  }

  try {
    const body = await readJsonBody(req);
    const text = typeof body.text === 'string' ? body.text.trim().slice(0, 500) : '';
    const voiceName = typeof body.voiceName === 'string' ? body.voiceName.trim() : '';

    if (!text) return sendJson(res, 400, { ok: false, error: 'Missing text' });
    if (!VALID_VOICES.has(voiceName)) return sendJson(res, 400, { ok: false, error: 'Invalid voiceName' });

    const upstream = await fetch(TTS_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName,
              },
            },
          },
        },
      }),
    });

    if (upstream.status === 429) {
      return sendJson(res, 429, { ok: false, error: 'Gemini TTS rate limited' });
    }
    if (!upstream.ok) {
      return sendJson(res, upstream.status === 401 || upstream.status === 403 ? 502 : upstream.status, {
        ok: false,
        error: `Gemini TTS returned ${upstream.status}`,
      });
    }

    const json = await upstream.json();
    const part =
      json &&
      json.candidates &&
      json.candidates[0] &&
      json.candidates[0].content &&
      json.candidates[0].content.parts &&
      json.candidates[0].content.parts[0];
    const inline = part && part.inlineData;
    if (!inline || typeof inline.data !== 'string' || !inline.data) {
      return sendJson(res, 502, { ok: false, error: 'Gemini TTS returned no audio data' });
    }

    return sendJson(res, 200, {
      ok: true,
      mimeType: typeof inline.mimeType === 'string' && inline.mimeType ? inline.mimeType : 'audio/wav',
      data: inline.data,
    });
  } catch (err) {
    const status = err && err.statusCode ? err.statusCode : 500;
    return sendJson(res, status, { ok: false, error: err && err.message ? err.message : 'TTS server error' });
  }
}
