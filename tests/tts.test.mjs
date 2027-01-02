import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../core.js');
require('../tts.js');

const C = globalThis.GDCore;
const TTS = globalThis.GDTTS;

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name}\n  ${err && err.stack ? err.stack : err}`);
  }
}

function makeMemoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
}

function makeMemoryCache() {
  const m = new Map();
  return {
    async get(k) { return m.get(k) || null; },
    async set(k, v) { m.set(k, v); },
    size: () => m.size,
  };
}

await test('TTS: strips emojis and speaks exact saved quote without extra words', () => {
  const raw = '🔥 Don’t move from the desk until done. 💪';
  const clean = C.stripEmojis(raw);
  assert.equal(clean, 'Don’t move from the desk until done.');
  const body = TTS.buildRequestBody('strict', clean);
  assert.equal(body.contents[0].parts[0].text, clean);
  assert.deepEqual(body.generationConfig.responseModalities, ['AUDIO']);
  assert.equal(body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Kore');
});

await test('TTS: fallback order cached -> API -> device voice', async () => {
  const storage = makeMemoryStorage();
  storage.setItem(TTS.API_KEY_STORAGE, 'test-key-123');
  const cache = makeMemoryCache();
  let fetchCalls = 0;
  let played = [];
  let deviceSpoken = [];

  const ctrl = TTS.createController({
    storage,
    cache,
    loadManifest: async () => ({}),
    fetch: async () => {
      fetchCalls += 1;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/wav', data: 'UklGRg==' } }] } }],
          };
        },
      };
    },
    playClip: async (clip) => { played.push(clip.data); },
  });

  // 1st call: miss cache -> calls API -> caches -> plays
  const r1 = await ctrl.speakNow({
    quote: 'Time once gone is gone forever. ⏳',
    presetId: 'mentor',
    deviceSpeakFn: (t) => deviceSpoken.push(t),
  });
  assert.equal(r1.source, 'api');
  assert.equal(r1.cleanQuote, 'Time once gone is gone forever.');
  assert.equal(fetchCalls, 1);
  assert.equal(played.length, 1);
  assert.equal(deviceSpoken.length, 0);

  // 2nd call: hits cache -> NO API call
  const r2 = await ctrl.speakNow({
    quote: 'Time once gone is gone forever. ⏳',
    presetId: 'mentor',
    deviceSpeakFn: (t) => deviceSpoken.push(t),
  });
  assert.equal(r2.source, 'cache');
  assert.equal(fetchCalls, 1);
  assert.equal(played.length, 2);
});

await test('TTS: stops on 429 and falls back silently to device voice', async () => {
  const storage = makeMemoryStorage();
  storage.setItem(TTS.API_KEY_STORAGE, 'test-key-429');
  const cache = makeMemoryCache();
  let fetchCalls = 0;
  let deviceSpoken = [];

  const ctrl = TTS.createController({
    storage,
    cache,
    loadManifest: async () => ({}),
    fetch: async () => {
      fetchCalls += 1;
      return { ok: false, status: 429 };
    },
  });

  const r1 = await ctrl.speakNow({
    quote: 'Focus now.',
    presetId: 'energy',
    deviceSpeakFn: (t) => deviceSpoken.push(t),
  });
  assert.equal(r1.source, 'device');
  assert.equal(r1.fallbackReason, 'rate_limited');
  assert.equal(fetchCalls, 1);
  assert.deepEqual(deviceSpoken, ['Focus now.']);

  // Second call during cooldown skips network entirely
  const r2 = await ctrl.speakNow({
    quote: 'Keep going.',
    presetId: 'energy',
    deviceSpeakFn: (t) => deviceSpoken.push(t),
  });
  assert.equal(r2.source, 'device');
  assert.equal(fetchCalls, 1);
});

await test('TTS: no key or timeout falls back to device voice silently', async () => {
  const storage = makeMemoryStorage();
  const cache = makeMemoryCache();
  let deviceSpoken = [];

  // No key
  const ctrlNoKey = TTS.createController({ storage, cache, loadManifest: async () => ({}), fetch: async () => { throw new Error('should not fetch'); } });
  const rNoKey = await ctrlNoKey.speakNow({
    quote: 'Just begin.',
    presetId: 'strict',
    deviceSpeakFn: (t) => deviceSpoken.push(t),
  });
  assert.equal(rNoKey.source, 'device');
  assert.deepEqual(deviceSpoken, ['Just begin.']);

  // Timeout (AbortError)
  storage.setItem(TTS.API_KEY_STORAGE, 'key-timeout');
  const ctrlTimeout = TTS.createController({
    storage,
    cache,
    timeoutMs: 20,
    loadManifest: async () => ({}),
    fetch: async (_url, opts) =>
      new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      }),
  });
  const rTimeout = await ctrlTimeout.speakNow({
    quote: 'Begin anyway.',
    presetId: 'mentor',
    deviceSpeakFn: (t) => deviceSpoken.push(t),
  });
  assert.equal(rTimeout.source, 'device');
  assert.equal(rTimeout.fallbackReason, 'timeout');
});

await test('TTS: API key never enters settings; voicePreset sanitizes safely', () => {
  const d = C.defaultSettings();
  assert.equal(d.voicePreset, 'device');
  assert.equal('geminiApiKey' in d, false);
  assert.equal('apiKey' in d, false);

  const s1 = C.sanitizeSettings({ voicePreset: 'invalid-voice', geminiApiKey: 'SECRET' });
  assert.equal(s1.voicePreset, 'device');
  assert.equal('geminiApiKey' in s1, false);

  const s2 = C.sanitizeSettings({ voicePreset: 'strict' });
  assert.equal(s2.voicePreset, 'strict');
  assert.deepEqual(s2.voicePresets, ['strict']);

  const s3 = C.sanitizeSettings({ voicePresets: ['mentor', 'bogus', 'strict', 'mentor'] });
  assert.deepEqual(s3.voicePresets, ['mentor', 'strict']);

  const s4 = C.sanitizeSettings({ voicePresets: [] });
  assert.deepEqual(s4.voicePresets, ['device']);
});

await test('TTS: plays bundled pre-generated clip first without API key or network', async () => {
  const storage = makeMemoryStorage();
  const cache = makeMemoryCache();
  let playedUrl = null;
  const ctrl = TTS.createController({
    storage,
    cache,
    loadManifest: async () => ({
      'Fenrir|Time once gone is gone forever.': './audio/quotes/Fenrir/time-once-gone-is-gone-forever.wav',
    }),
    playUrl: async (url) => { playedUrl = url; },
    fetch: async () => { throw new Error('should not call API when bundled exists'); },
  });
  const res = await ctrl.speakNow({
    quote: 'Time once gone is gone forever.',
    presetId: 'fenrir',
    deviceSpeakFn: () => { throw new Error('should not fall back to device'); },
  });
  assert.equal(res.source, 'bundled');
  assert.equal(playedUrl, './audio/quotes/Fenrir/time-once-gone-is-gone-forever.wav');
});

console.log(`\nTTS Summary: ${passed}/${passed + failed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
