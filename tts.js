/* Grand Dial — Optional Gemini TTS quote speaker with IndexedDB cache & device fallback.
 * API key is stored ONLY in a dedicated localStorage key — never inside state.settings or cloud sync.
 */
(function (root, factory) {
  const api = factory(root && root.GDCore ? root.GDCore : null);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.GDTTS = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Core) {
  'use strict';

  const API_KEY_STORAGE = 'grand_dial_gemini_tts_key';
  const TTS_ENDPOINT =
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-lite-tts:generateContent';
  const DB_NAME = 'grand_dial_tts_cache';
  const STORE_NAME = 'clips';
  const API_TIMEOUT_MS = 6000;
  const PREVIEW_TIMEOUT_MS = 12000;
  const RATE_LIMIT_COOLDOWN_MS = 30000;

  function stripEmojisLocal(text) {
    if (Core && typeof Core.stripEmojis === 'function') return Core.stripEmojis(text);
    if (typeof text !== 'string') return '';
    return text.replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '').replace(/\s{2,}/g, ' ').trim();
  }

  function getPreset(presetId) {
    const presets = (Core && Core.VOICE_PRESETS) || {
      mentor: { id: 'mentor', label: 'Calm Mentor', voiceName: 'Sulafat', style: 'warm, calm, encouraging' },
      energy: { id: 'energy', label: 'Energy Coach', voiceName: 'Puck', style: 'upbeat, motivating' },
      strict: { id: 'strict', label: 'Strict Coach', voiceName: 'Kore', style: 'firm, direct, confident' },
      device: { id: 'device', label: 'Device voice', voiceName: null, style: null },
    };
    return presets[presetId] || presets.device;
  }

  function makeCacheKey(presetId, quote) {
    if (Core && typeof Core.voiceCacheKey === 'function') return Core.voiceCacheKey(presetId, quote);
    const p = getPreset(presetId);
    return `${p.voiceName || 'device'}|${p.style || ''}|${stripEmojisLocal(quote)}`;
  }

  function buildRequestBody(presetId, cleanQuote) {
    const preset = getPreset(presetId);
    return {
      contents: [{ parts: [{ text: cleanQuote }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: preset.voiceName,
            },
          },
        },
      },
    };
  }

  function extractInlineAudio(json) {
    const part =
      json &&
      json.candidates &&
      json.candidates[0] &&
      json.candidates[0].content &&
      json.candidates[0].content.parts &&
      json.candidates[0].content.parts[0];
    const inline = part && part.inlineData;
    if (!inline || typeof inline.data !== 'string' || !inline.data) return null;
    return {
      data: inline.data,
      mimeType: typeof inline.mimeType === 'string' && inline.mimeType ? inline.mimeType : 'audio/wav',
    };
  }

  function wrapPcmAsWav(pcmBytes, sampleRate) {
    const rate = Number(sampleRate) > 0 ? Number(sampleRate) : 24000;
    const dataLen = pcmBytes.byteLength;
    const buffer = new ArrayBuffer(44 + dataLen);
    const view = new DataView(buffer);
    const writeStr = (offset, str) => {
      for (let i = 0; i < str.length; i += 1) view.setUint8(offset + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataLen, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, dataLen, true);
    new Uint8Array(buffer, 44).set(pcmBytes);
    return new Blob([buffer], { type: 'audio/wav' });
  }

  function base64ToBlob(base64, mimeType) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const mt = String(mimeType || 'audio/wav');
    if (/l16|pcm/i.test(mt)) {
      const rateMatch = mt.match(/rate=(\d+)/i);
      const rate = rateMatch ? Number(rateMatch[1]) : 24000;
      return wrapPcmAsWav(bytes, rate);
    }
    return new Blob([bytes], { type: mt });
  }

  function openCacheDb() {
    return new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') return resolve(null);
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
  }

  function createController(deps = {}) {
    const storage = deps.storage || (typeof window !== 'undefined' ? window.localStorage : null);
    const fetchFn = deps.fetch || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    const timeoutMs = Number(deps.timeoutMs) > 0 ? Number(deps.timeoutMs) : API_TIMEOUT_MS;
    const playClip =
      deps.playClip ||
      ((clip, volume) =>
        new Promise((resolve, reject) => {
          if (typeof Audio === 'undefined' || typeof URL === 'undefined') {
            return reject(new Error('Audio unavailable'));
          }
          const blob = base64ToBlob(clip.data, clip.mimeType);
          const url = URL.createObjectURL(blob);
          const el = new Audio(url);
          el.volume = Math.max(0, Math.min(1, volume));
          currentAudio = el;
          currentObjectUrl = url;
          const cleanup = () => {
            if (currentObjectUrl === url) {
              try { URL.revokeObjectURL(url); } catch (_) {}
              currentObjectUrl = null;
            }
            if (currentAudio === el) currentAudio = null;
          };
          el.onended = () => {
            cleanup();
            resolve();
          };
          el.onerror = () => {
            cleanup();
            reject(new Error('Audio playback failed'));
          };
          el.play().catch((err) => {
            cleanup();
            reject(err);
          });
        }));

    const cache = deps.cache || {
      async get(key) {
        const db = await openCacheDb();
        if (!db) return null;
        return new Promise((resolve) => {
          try {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const req = tx.objectStore(STORE_NAME).get(key);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => resolve(null);
          } catch (_) {
            resolve(null);
          }
        });
      },
      async set(key, value) {
        const db = await openCacheDb();
        if (!db) return;
        return new Promise((resolve) => {
          try {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).put(value, key);
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
          } catch (_) {
            resolve();
          }
        });
      },
    };

    let currentAudio = null;
    let currentObjectUrl = null;
    let activeAbort = null;
    let delayTimer = null;
    let rateLimitedUntil = 0;
    let precacheRunId = 0;
    let manifestPromise = null;

    const loadManifest =
      deps.loadManifest ||
      (() => {
        if (!fetchFn) return Promise.resolve({});
        if (!manifestPromise) {
          manifestPromise = fetchFn('./audio/quotes/manifest.json')
            .then((res) => (res && res.ok ? res.json() : {}))
            .then((json) => (json && typeof json === 'object' ? json : {}))
            .catch(() => ({}));
        }
        return manifestPromise;
      });

    const playUrl =
      deps.playUrl ||
      ((url, volume) =>
        new Promise((resolve, reject) => {
          if (typeof Audio === 'undefined') return reject(new Error('Audio unavailable'));
          const el = new Audio(url);
          el.volume = Math.max(0, Math.min(1, volume));
          currentAudio = el;
          const cleanup = () => {
            if (currentAudio === el) currentAudio = null;
          };
          el.onended = () => {
            cleanup();
            resolve();
          };
          el.onerror = () => {
            cleanup();
            reject(new Error('Bundled audio playback failed'));
          };
          el.play().catch((err) => {
            cleanup();
            reject(err);
          });
        }));

    function getApiKey() {
      try {
        return storage ? String(storage.getItem(API_KEY_STORAGE) || '').trim() : '';
      } catch (_) {
        return '';
      }
    }

    function setApiKey(value) {
      try {
        if (!storage) return;
        const clean = String(value || '').trim();
        if (clean) storage.setItem(API_KEY_STORAGE, clean);
        else storage.removeItem(API_KEY_STORAGE);
        rateLimitedUntil = 0;
      } catch (_) {}
    }

    function stop() {
      if (delayTimer !== null) {
        clearTimeout(delayTimer);
        delayTimer = null;
      }
      if (activeAbort) {
        try { activeAbort.abort(); } catch (_) {}
        activeAbort = null;
      }
      if (currentAudio) {
        try { currentAudio.pause(); } catch (_) {}
        currentAudio = null;
      }
      if (currentObjectUrl && typeof URL !== 'undefined') {
        try { URL.revokeObjectURL(currentObjectUrl); } catch (_) {}
        currentObjectUrl = null;
      }
    }

    async function fetchFromGemini(cleanQuote, presetId, apiKey, reqTimeoutMs) {
      if (!fetchFn || !apiKey) return { ok: false, reason: 'no_key' };
      if (Date.now() < rateLimitedUntil) return { ok: false, status: 429, reason: 'rate_limited' };
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return { ok: false, reason: 'offline' };
      }

      const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
      activeAbort = ac;
      let timer = null;
      if (ac) {
        timer = setTimeout(() => {
          try { ac.abort(); } catch (_) {}
        }, reqTimeoutMs || timeoutMs);
      }

      try {
        const res = await fetchFn(TTS_ENDPOINT, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify(buildRequestBody(presetId, cleanQuote)),
          signal: ac ? ac.signal : undefined,
        });
        if (res.status === 429) {
          rateLimitedUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
          return { ok: false, status: 429, reason: 'rate_limited' };
        }
        if (res.status === 401 || res.status === 403) {
          return { ok: false, status: res.status, reason: 'auth_error' };
        }
        if (!res.ok) {
          return { ok: false, status: res.status, reason: 'http_error' };
        }
        const json = await res.json();
        const clip = extractInlineAudio(json);
        if (!clip) return { ok: false, reason: 'bad_audio_payload' };
        return { ok: true, clip };
      } catch (err) {
        const isAbort = err && (err.name === 'AbortError' || String(err).includes('abort'));
        return { ok: false, reason: isAbort ? 'timeout' : 'network_error' };
      } finally {
        if (timer !== null) clearTimeout(timer);
        if (activeAbort === ac) activeAbort = null;
      }
    }

    function hasServerProxy() {
      return Boolean(
        typeof window !== 'undefined' &&
        window.GDCloudTTS &&
        typeof window.GDCloudTTS.isSignedIn === 'function' &&
        window.GDCloudTTS.isSignedIn()
      );
    }

    async function fetchFromServerProxy(cleanQuote, presetId, reqTimeoutMs) {
      if (!fetchFn || !hasServerProxy()) return { ok: false, reason: 'no_auth' };
      if (Date.now() < rateLimitedUntil) return { ok: false, status: 429, reason: 'rate_limited' };
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return { ok: false, reason: 'offline' };
      }

      const idToken = await window.GDCloudTTS.getIdToken();
      if (!idToken) return { ok: false, reason: 'no_auth' };

      const preset = getPreset(presetId);
      const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
      activeAbort = ac;
      let timer = null;
      if (ac) {
        timer = setTimeout(() => {
          try { ac.abort(); } catch (_) {}
        }, reqTimeoutMs || timeoutMs);
      }

      try {
        const res = await fetchFn('/api/tts', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            text: cleanQuote,
            voiceName: preset.voiceName,
          }),
          signal: ac ? ac.signal : undefined,
        });
        if (res.status === 429) {
          rateLimitedUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
          return { ok: false, status: 429, reason: 'rate_limited' };
        }
        if (res.status === 401 || res.status === 403 || res.status === 503) {
          return { ok: false, status: res.status, reason: 'auth_error' };
        }
        if (!res.ok) {
          return { ok: false, status: res.status, reason: 'http_error' };
        }
        const json = await res.json();
        if (!json || !json.data) return { ok: false, reason: 'bad_audio_payload' };
        return {
          ok: true,
          clip: {
            data: json.data,
            mimeType: typeof json.mimeType === 'string' && json.mimeType ? json.mimeType : 'audio/wav',
          },
        };
      } catch (err) {
        const isAbort = err && (err.name === 'AbortError' || String(err).includes('abort'));
        return { ok: false, reason: isAbort ? 'timeout' : 'network_error' };
      } finally {
        if (timer !== null) clearTimeout(timer);
        if (activeAbort === ac) activeAbort = null;
      }
    }

    async function fetchAudio(cleanQuote, presetId, apiKey, reqTimeoutMs) {
      if (hasServerProxy()) {
        const proxyRes = await fetchFromServerProxy(cleanQuote, presetId, reqTimeoutMs);
        if (proxyRes.ok || !apiKey) return proxyRes;
      }
      return fetchFromGemini(cleanQuote, presetId, apiKey, reqTimeoutMs);
    }

    async function speakNow({ quote, presetId, volume = 0.7, isPreview = false, deviceSpeakFn }) {
      const cleanQuote = stripEmojisLocal(quote);
      if (!cleanQuote) return { source: 'none', cleanQuote: '' };

      const preset = getPreset(presetId);
      const apiKey = getApiKey();

      if (!preset.voiceName) {
        if (typeof deviceSpeakFn === 'function') deviceSpeakFn(cleanQuote);
        return { source: 'device', cleanQuote, fallbackReason: null };
      }

      // 1. Check pre-generated bundled static audio first (0ms offline, zero quota)
      try {
        const manifest = await loadManifest();
        const bundledUrl = manifest && manifest[`${preset.voiceName}|${cleanQuote}`];
        if (bundledUrl) {
          await playUrl(bundledUrl, volume);
          return { source: 'bundled', cleanQuote };
        }
      } catch (_) {
        // Fall through silently to IndexedDB cache / API / device voice
      }

      if (!apiKey && !hasServerProxy()) {
        if (typeof deviceSpeakFn === 'function') deviceSpeakFn(cleanQuote);
        return { source: 'device', cleanQuote, fallbackReason: 'no_key' };
      }

      const key = makeCacheKey(preset.id, cleanQuote);
      const cached = await cache.get(key);
      if (cached && cached.data) {
        try {
          await playClip(cached, volume);
          return { source: 'cache', cleanQuote };
        } catch (_) {
          // Fall through silently to API / device voice
        }
      }

      const reqTimeoutMs = deps.timeoutMs ? timeoutMs : (isPreview ? PREVIEW_TIMEOUT_MS : timeoutMs);
      const apiRes = await fetchAudio(cleanQuote, preset.id, apiKey, reqTimeoutMs);
      if (apiRes.ok && apiRes.clip) {
        await cache.set(key, apiRes.clip);
        try {
          await playClip(apiRes.clip, volume);
          return { source: 'api', cleanQuote };
        } catch (err) {
          if (typeof deviceSpeakFn === 'function') deviceSpeakFn(cleanQuote);
          return { source: 'device', cleanQuote, fallbackReason: 'playback_error' };
        }
      }

      if (typeof deviceSpeakFn === 'function') deviceSpeakFn(cleanQuote);
      return { source: 'device', cleanQuote, fallbackReason: apiRes.reason, status: apiRes.status || null };
    }

    function speak({ quote, presetId, volume = 0.7, delayMs = 0, isPreview = false, deviceSpeakFn }) {
      stop();
      if (!delayMs || delayMs <= 0) {
        return speakNow({ quote, presetId, volume, isPreview, deviceSpeakFn });
      }
      return new Promise((resolve) => {
        delayTimer = setTimeout(() => {
          delayTimer = null;
          speakNow({ quote, presetId, volume, isPreview, deviceSpeakFn }).then(resolve);
        }, delayMs);
      });
    }

    async function precacheQuotes(quotes, presetId) {
      const preset = getPreset(presetId);
      const apiKey = getApiKey();
      if (!preset.voiceName || (!apiKey && !hasServerProxy()) || !Array.isArray(quotes) || quotes.length === 0) return { cached: 0, stopped: false };
      if (Date.now() < rateLimitedUntil) return { cached: 0, stopped: true, reason: 'rate_limited' };

      const myRun = ++precacheRunId;
      let cachedCount = 0;

      for (const raw of quotes) {
        if (myRun !== precacheRunId) return { cached: cachedCount, stopped: true, reason: 'superseded' };
        const cleanQuote = stripEmojisLocal(raw);
        if (!cleanQuote) continue;
        const key = makeCacheKey(preset.id, cleanQuote);
        const existing = await cache.get(key);
        if (existing && existing.data) continue;
        const apiRes = await fetchAudio(cleanQuote, preset.id, apiKey);
        if (!apiRes.ok) {
          if (apiRes.reason === 'rate_limited' || apiRes.reason === 'auth_error' || apiRes.reason === 'offline') {
            return { cached: cachedCount, stopped: true, reason: apiRes.reason };
          }
          continue;
        }
        await cache.set(key, apiRes.clip);
        cachedCount += 1;
        await new Promise((r) => setTimeout(r, 350));
      }
      return { cached: cachedCount, stopped: false };
    }

    return {
      API_KEY_STORAGE,
      TTS_ENDPOINT,
      getApiKey,
      setApiKey,
      hasServerProxy,
      stripEmojis: stripEmojisLocal,
      makeCacheKey,
      buildRequestBody,
      extractInlineAudio,
      speak,
      speakNow,
      stop,
      precacheQuotes,
    };
  }

  return {
    API_KEY_STORAGE,
    TTS_ENDPOINT,
    createController,
    buildRequestBody,
    extractInlineAudio,
    stripEmojis: stripEmojisLocal,
    makeCacheKey,
    defaultController: createController(),
  };
});
