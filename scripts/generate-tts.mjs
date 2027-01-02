/* One-time local script to pre-generate Gemini TTS WAV clips for Grand Dial quotes.
 * Usage:
 *   GEMINI_API_KEY="your_key" node scripts/generate-tts.mjs
 *
 * Safe to re-run: skips clips that already exist and writes audio/quotes/manifest.json.
 * Never hardcode or commit your API key.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
require('../core.js');
const C = globalThis.GDCore;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, '..');
const OUT_DIR = path.join(APP_DIR, 'audio', 'quotes');
const MANIFEST_PATH = path.join(OUT_DIR, 'manifest.json');
const MODEL = (process.env.TTS_MODEL || 'gemini-3.8-flash-lite-tts').trim();
const TTS_ENDPOINT =
  `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;

// Free-tier-friendly pacing + exponential backoff on 429
const DELAY_BETWEEN_MS = 10000;
const BASE_BACKOFF_MS = 30000;
const MAX_BACKOFF_MS = 300000; // 5 min cap
const MAX_429_ATTEMPTS = 6;

const VOICES = [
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
];

function slugify(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'quote';
}

function wrapPcmAsWav(pcmBuf, sampleRate) {
  const rate = Number(sampleRate) > 0 ? Number(sampleRate) : 24000;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuf.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBuf.length, 40);
  return Buffer.concat([header, pcmBuf]);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function generateClip(apiKey, voiceName, text, attempt = 1) {
  const res = await fetch(TTS_ENDPOINT, {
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
            prebuiltVoiceConfig: { voiceName },
          },
        },
      },
    }),
  });

  if (res.status === 429 && attempt <= MAX_429_ATTEMPTS) {
    const errText = await res.text().catch(() => '');
    const hint = errText.replace(/\s+/g, ' ').slice(0, 500);
    // Respect Retry-After header or Google retryDelay when present; otherwise exponential backoff
    let waitMs = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, attempt - 1));
    const retryAfterHdr = Number(res.headers.get('retry-after'));
    const retryDelayMatch = errText.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
    if (Number.isFinite(retryAfterHdr) && retryAfterHdr > 0) {
      waitMs = Math.min(MAX_BACKOFF_MS, Math.ceil(retryAfterHdr * 1000));
    } else if (retryDelayMatch) {
      waitMs = Math.min(MAX_BACKOFF_MS, Math.ceil(Number(retryDelayMatch[1]) * 1000) + 1000);
    }
    const jitterMs = Math.floor(Math.random() * 2000);
    const totalMs = waitMs + jitterMs;
    console.warn(`\n  [429] ${hint}`);
    console.warn(`  exponential backoff: waiting ${Math.round(totalMs / 1000)}s (attempt ${attempt}/${MAX_429_ATTEMPTS})...`);
    await sleep(totalMs);
    return generateClip(apiKey, voiceName, text, attempt + 1);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);
  }

  const json = await res.json();
  const inline = json?.candidates?.[0]?.content?.parts?.[0]?.inlineData;
  if (!inline?.data) throw new Error('Response had no inlineData audio');

  const rawBuf = Buffer.from(inline.data, 'base64');
  const mimeType = String(inline.mimeType || 'audio/wav');
  if (/l16|pcm/i.test(mimeType)) {
    const rateMatch = mimeType.match(/rate=(\d+)/i);
    return wrapPcmAsWav(rawBuf, rateMatch ? Number(rateMatch[1]) : 24000);
  }
  return rawBuf;
}

async function loadExistingManifest() {
  try {
    const raw = await fs.readFile(MANIFEST_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

async function main() {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    console.error('Error: GEMINI_API_KEY environment variable is required.');
    console.error('Run: GEMINI_API_KEY="your_new_key" node grand-dial-app/scripts/generate-tts.mjs');
    process.exit(1);
  }

  const quotes = C.defaultSettings().quotes.map((q) => C.stripEmojis(q)).filter(Boolean);
  await fs.mkdir(OUT_DIR, { recursive: true });
  const manifest = await loadExistingManifest();

  const total = VOICES.length * quotes.length;
  let done = 0;
  let generated = 0;

  console.log(`Model: ${MODEL}`);
  console.log(`Generating up to ${total} clips (${VOICES.length} voices × ${quotes.length} quotes)...`);

  for (const voiceName of VOICES) {
    const voiceDir = path.join(OUT_DIR, voiceName);
    await fs.mkdir(voiceDir, { recursive: true });

    for (const quote of quotes) {
      done += 1;
      const fileName = `${slugify(quote)}.wav`;
      const absPath = path.join(voiceDir, fileName);
      const relPath = `./audio/quotes/${voiceName}/${fileName}`;
      const manifestKey = `${voiceName}|${quote}`;

      try {
        await fs.access(absPath);
        manifest[manifestKey] = relPath;
        console.log(`[${done}/${total}] SKIP (exists) ${voiceName} — "${quote}"`);
        continue;
      } catch (_) {
        // Not generated yet
      }

      process.stdout.write(`[${done}/${total}] GEN  ${voiceName} — "${quote}" ... `);
      try {
        const wavBuf = await generateClip(apiKey, voiceName, quote);
        await fs.writeFile(absPath, wavBuf);
        manifest[manifestKey] = relPath;
        await fs.writeFile(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
        generated += 1;
        console.log(`OK (${Math.round(wavBuf.length / 1024)} KB)`);
      } catch (err) {
        console.log(`FAIL (${err.message})`);
      }

      if (done < total) await sleep(DELAY_BETWEEN_MS);
    }
  }

  await fs.writeFile(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`\nDone! Generated ${generated} new clip(s). Manifest saved to ${MANIFEST_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
