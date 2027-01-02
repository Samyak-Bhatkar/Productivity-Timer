/* Grand Dial — minimal offline-first service worker for the app shell + Web Push alerts. */
const CACHE_NAME = 'grand-dial-shell-v21';
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './core.js',
  './tts.js',
  './audio.js',
  './app.js',
  './cloud-sync.js',
  './manifest.webmanifest',
  './icon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  event.respondWith(
    caches.match(req).then((cached) => cached || fetch(req).catch(() => caches.match('./index.html')))
  );
});

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (_) {
    data = { title: 'Grand Dial', body: event.data ? event.data.text() : 'Timer complete!' };
  }
  const title = data.title || 'Grand Dial';
  const body = data.body || 'Timer complete — tap to stop alarm.';
  const payload = {
    sessionId: data.sessionId || '',
    mode: data.mode || 'pomodoro',
    endAt: Number(data.endAt) || 0,
  };

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      // Require both visible AND focused so a locked Android screen never suppresses the notification
      const activeClients = clients.filter((c) => c.visibilityState === 'visible' && c.focused);
      if (activeClients.length > 0) {
        for (const client of activeClients) {
          client.postMessage({ type: 'gd-push-ring', ...payload });
        }
        return undefined;
      }
      const opts = {
        body,
        icon: './icon.svg',
        badge: './icon.svg',
        tag: 'grand-dial-alarm',
        renotify: true,
        requireInteraction: true,
        vibrate: [250, 120, 250, 120, 400],
        data: payload,
      };
      return self.registration.showNotification(title, opts).catch(() =>
        self.registration.showNotification(title, {
          body,
          tag: 'grand-dial-alarm',
          renotify: true,
          data: payload,
        })
      );
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const d = event.notification.data || {};
  const qs = new URLSearchParams({
    ringSession: d.sessionId || '',
    ringMode: d.mode || 'pomodoro',
    ringEndAt: String(d.endAt || ''),
  }).toString();
  const targetUrl = `./index.html?${qs}`;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      const existing = clients.find((c) => {
        try {
          return new URL(c.url).origin === self.location.origin;
        } catch (_) {
          return false;
        }
      });
      if (existing) {
        return existing.focus().then((focused) => {
          const target = focused || existing;
          target.postMessage({
            type: 'gd-push-ring',
            sessionId: d.sessionId || '',
            mode: d.mode || 'pomodoro',
            endAt: Number(d.endAt) || 0,
          });
        });
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});
