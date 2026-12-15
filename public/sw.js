// Service worker minimal : rend l'application installable. Rien n'est mis en cache,
// car les données de surveillance doivent toujours être à jour et privées.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(() => new Response(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#090d26;color:#f4f1ff;font:16px system-ui;text-align:center;padding:24px"><div><h1 style="margin:0 0 8px">Hors connexion</h1><p style="color:#a9a6d6">Réveilleur a besoin d\'Internet. Réessayez dans un instant.</p></div>',
    { headers: { 'Content-Type': 'text/html; charset=utf-8' } })));
});

// Notifications push : alerte de panne, retour à la normale, test
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data.json(); } catch {}
  e.waitUntil(self.registration.showNotification(d.title || 'Réveilleur', {
    body: d.body || '', icon: '/icon-192.png', badge: '/icon-192.png',
    tag: d.tag || 'reveilleur', renotify: true, requireInteraction: d.kind === 'down',
    data: { url: d.url || '/' },
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) if ('focus' in c) return c.focus();
    return self.clients.openWindow((e.notification.data && e.notification.data.url) || '/');
  }));
});
