// Minimal Service Worker. Exists for one reason: mobile Chrome refuses to
// construct page-level `new Notification(...)` and requires
// `ServiceWorkerRegistration.showNotification(...)`. The SW also handles
// notification clicks so tapping a ping focuses the existing tab and
// navigates it to the session the notification was about, instead of just
// dismissing the notification.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

// Pass-through fetch handler. CodeConductor has no offline mode (the local Node
// server is the whole app), so we don't cache anything — but Chrome's PWA
// installability check requires a registered fetch listener before it will
// surface the "Install app" entry. Without this, the menu shows only the
// weaker "Add to home screen" bookmark shortcut.
self.addEventListener('fetch', () => { /* default network handling */ });

// The directory of a page's URL; null for a document without one (about:blank, about:srcdoc).
function pageDirectory(url) {
  try { return new URL('./', url).href; } catch { return null; }
}

// The id of the server this worker's cc is, when another cc forwards it (its scope is
// that cc's `servers/<id>/`), else null. The id's form: isServerId in shared/servers.ts.
const serverId = () => /\/servers\/(s_[a-z0-9]{8})\/$/.exec(self.registration.scope)?.[1] ?? null;

// Whether `url` is the forwarding cc's own page, which can show this cc: at its
// directory, and neither an embedded sidebar nor a page that holds one session.
function isForwardingPage(url) {
  if (pageDirectory(url) !== new URL('../../', self.registration.scope).href) return false;
  const query = new URL(url).searchParams;
  return !query.has('view') && !query.has('focus');
}

self.addEventListener('notificationclick', (event) => {
  // `data` carries {project, instanceId, sessionId, page} (see
  // web/src/features/notifications/notifications.ts's
  // `fire`) — undefined/missing fields here just mean a notification fired
  // by pre-update code, and everything below degrades to the old
  // focus-first-client / open-the-app behavior for that case.
  const data = event.notification.data;
  event.notification.close();
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // Only this cc's own pages: matchAll lists every page of the address, plugin
    // frames and other ccs included. They sit in this worker's scope, or in
    // `data.page` when another path serves the cc's document. Equality, not a
    // prefix: a cc at /servers/<id>/ is under the root cc's scope.
    const own = [self.registration.scope, data?.page];
    // Prefer a client the user is already looking at over an arbitrary
    // background tab — otherwise a second open tab can get yanked to the
    // front for a notification about a session it isn't even showing.
    // Fall back through the rest, in their original order, if the preferred
    // client fails to focus.
    const reach = async (isTarget, extra) => {
      const focusable = all.filter((c) => 'focus' in c && isTarget(c.url));
      const visible = focusable.filter((c) => c.visibilityState === 'visible' || c.focused);
      const rest = focusable.filter((c) => !visible.includes(c));
      for (const client of [...visible, ...rest]) {
        try {
          const focused = await client.focus();
          focused.postMessage({ type: 'cc-notification-click', ...extra, instanceId: data?.instanceId, sessionId: data?.sessionId });
          return true;
        } catch { /* fall through */ }
      }
      return false;
    };
    if (await reach((url) => own.includes(pageDirectory(url)))) return;
    // No page of this cc is open: the cc that forwards it shows it instead.
    const server = serverId();
    if (server && await reach(isForwardingPage, { server })) return;
    if (self.clients.openWindow) {
      // Relative: openWindow resolves against this script's URL, so the window
      // opens under the base path the UI is served at.
      const session = data?.sessionId ? `session=${encodeURIComponent(data.sessionId)}` : '';
      if (server) return self.clients.openWindow(`../../#server/${server}${session && `/${session}`}`);
      return self.clients.openWindow(session ? `./#${session}` : './');
    }
  })());
});
