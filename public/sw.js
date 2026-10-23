/**
 * Minimal service worker whose only job is Web Push: receive a push event
 * while the app isn't open and surface it as a system notification, then
 * route a tap on that notification back into the app. No caching, no
 * offline support — this app is live data, so there is nothing useful to
 * serve stale.
 */

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }

  const title = payload.title || "Walkouts starting";
  const body = payload.body || "";
  const boutId = payload.boutId;

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: "/icons/ufc-app-icon-192.png",
      badge: "/icons/ufc-app-icon-192.png",
      tag: boutId ? `fight-${boutId}` : undefined,
      data: { boutId },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const boutId = event.notification.data && event.notification.data.boutId;
  const targetUrl = boutId ? `/?fight=${encodeURIComponent(boutId)}` : "/";

  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((clients) => {
        for (const client of clients) {
          if ("focus" in client) {
            client.postMessage({ type: "notification-click", boutId });
            return client.focus();
          }
        }
        return self.clients.openWindow(targetUrl);
      }),
  );
});
