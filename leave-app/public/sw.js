// Kill switch for the service worker that older builds (vite-plugin-pwa)
// installed at /sw.js. Without this file, /sw.js fell through the SPA rewrite
// and returned index.html, so those browsers' update checks failed and the old
// worker kept serving a stale precached app forever (e.g. no Request
// Permission). The browser fetches /sw.js on its own update check, installs
// this, and it removes itself: clear caches, unregister, reload open tabs once.
// Nothing in the app registers a worker anymore, so it can't come back.
self.addEventListener('install', () => self.skipWaiting())

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys()
    await Promise.all(keys.map((k) => caches.delete(k)))
    await self.registration.unregister()
    const clients = await self.clients.matchAll({ type: 'window' })
    clients.forEach((c) => c.navigate(c.url))
  })())
})
