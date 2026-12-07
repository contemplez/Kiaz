// KIAZ Service Worker: オフライン表示（アプリ本体のキャッシュ）、プッシュ通知の受信、通知タップ時にサイトを開く
const CACHE = 'kiaz-shell-v1';
const SHELL = ['/', '/index.html', '/care.html', '/analytics.js', '/manifest.webmanifest', '/favicon.png', '/assets/logo.png', '/assets/icon-home-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// 気象API・通知サーバーはキャッシュしない（アプリ側で保存・再試行する）。
// それ以外は「通信を優先し、失敗したら保存済みを返す」。
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.hostname.endsWith('open-meteo.com') || url.hostname.endsWith('workers.dev') || url.hostname.includes('gsi.go.jp') || url.hostname.includes('jma.go.jp') || url.hostname.includes('cloudflareinsights.com') || url.hostname.includes('googletagmanager.com')) return;
  event.respondWith(
    fetch(req).then((res) => {
      if (res && (res.ok || res.type === 'opaque')) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
      }
      return res;
    }).catch(() => caches.match(req).then((hit) => hit || (req.mode === 'navigate' ? caches.match('/index.html') : Response.error())))
  );
});

self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (e) { d = { body: event.data ? event.data.text() : '' }; }
  event.waitUntil(self.registration.showNotification(d.title || 'KIAZ', {
    body: d.body || '',
    icon: '/assets/icon-home-192.png',
    badge: '/favicon.png',
    tag: d.tag || 'kiaz',
    data: { url: d.url || '/' }
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) { if ('focus' in c) return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
