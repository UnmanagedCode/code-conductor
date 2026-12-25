// Conductor plugin bridge — served by the conductor at /pluginBridge.js (under
// its base path when hosted behind a proxy) and included by plugin frontends as
// a blocking `<script src="../../pluginBridge.js">` (docs/plugin-ui.md)
// first in `<head>` (no `defer`, so the theme and session width are applied before first paint).
// Standalone (not iframed, or served outside a /plugins/<id>/ mount) it is a
// no-op, so plugins stay independently runnable (a 404 for this script
// outside the embed is harmless).
//
// Protocol: `{cc:1, type, ...}` envelope. Core messages —
//   child → parent  ready            (bridge alive, initial route follows)
//   child → parent  route {path}     (child-relative path incl. search+hash)
//   child → parent  openLink {href}  (a plain click on a link to cc's link host — `data-cc-link-host` on the
//                                     parent's <html> — whatever its target, or on a `target="_top"`/`_parent`
//                                     link to cc's own path + search with a `#plugin/` hash; the bridge prevents
//                                     the navigation and cc judges the href)
//   parent → child  navigate {path}  (replaceState + synthetic popstate)
// and the optional session-awareness messages, surfaced as `window.ccBridge`
// (absent standalone and on a host without them) —
//   parent → child  session {session}                (the active session, or null)
//   child → parent  openSession {id, sessionId}
//   child → parent  sendPrompt {id, sessionId, text}
//   child → parent  setChip {id, sessionId, title, data}
//   child → parent  clearChip {id, sessionId}
//   parent → child  result {id, ok, live?, code?}    (answers one call; live: openSession only)
// In a chat widget (docs/plugins/widgets.md) the parent answers `ready` with the tool call instead of a session —
//   parent → child  toolCall {toolUseId, tool, arguments, result, replies}  (again, whole, on each new reply)
//   child → parent  sendReply {id, text}             (a message to the chat the widget is in)
// and, when the widget declares no height, the page's height is measured here and followed —
//   parent → child  followHeight                     (once, after the `toolCall` that answers `ready`)
//   child → parent  height {height}                  (px, on every change; not answered)
//
// Theme (not a message): the host's resolved theme — `.dark` on the parent's
// <html> — is mirrored onto this page's <html> as `.dark` plus
// `data-cc-theme="light|dark"`, when the script runs and on every change.
//
// Session width (not a message): cc's committed session-column width is
// mirrored as `--cc-session-width` on this page's <html> — `<n>px`, or `none`
// under Full, in a sidebar-less shell (focus mode), or while the page is docked in cc's side pane — when the script
// runs and on every change. It is unset
// standalone or under an unreadable parent, so `var(--cc-session-width,
// <fallback>)` applies.
//
// History contract: entering a plugin costs exactly ONE joint history entry,
// so hardware Back lands on the session (the plugin as the rail where Collapse
// shows, else Conductor). The bridge enforces it by
// patching pushState → replaceState inside the iframe. (Documented
// limitation: multi-page — non-SPA — plugins still pollute joint history.)
(function () {
  'use strict';
  if (window.self === window.top) return;
  // The plugin's mount, `<cc base>/plugins/<id>`. cc's base is the directory of
  // the parent page (same origin, so readable); that keeps the right id when cc
  // is itself hosted under another cc's /plugins/<id>/. Without a readable
  // parent, the first /plugins/<id> in the path.
  var pathname = window.location.pathname;
  var prefix = '';
  try {
    var mount = new URL('./', window.parent.location.href).pathname + 'plugins/';
    var inner = pathname.indexOf(mount) === 0 ? /^[a-z][a-z0-9-]*/.exec(pathname.slice(mount.length)) : null;
    if (inner) prefix = mount + inner[0];
  } catch (e) { prefix = ''; }
  if (!prefix) {
    var m = /^\/plugins\/([a-z][a-z0-9-]*)/.exec(pathname);
    if (!m) return;
    prefix = '/plugins/' + m[1];
  }
  var origin = window.location.origin;
  var replace = history.replaceState.bind(history);

  // Theme: read the parent's <html> directly (same origin) rather than wait for
  // a message, which could only arrive after DOMContentLoaded. A parent whose
  // document cannot be read (cross-origin) leaves the theme alone.
  /** @type {HTMLElement | null} */
  var hostRoot = null;
  try { hostRoot = window.parent.document.documentElement; } catch (e) { hostRoot = null; }
  if (hostRoot) {
    var host = hostRoot, root = document.documentElement;
    var syncTheme = function () {
      var dark = host.classList.contains('dark');
      root.classList.toggle('dark', dark);
      root.setAttribute('data-cc-theme', dark ? 'dark' : 'light');
    };
    syncTheme();
    new MutationObserver(syncTheme).observe(host, { attributes: true, attributeFilter: ['class'] });
    var syncWidth = function () {
      var w = host.getAttribute('data-cc-session-width');
      if (w) root.style.setProperty('--cc-session-width', w);
      else root.style.removeProperty('--cc-session-width');
    };
    syncWidth();
    new MutationObserver(syncWidth).observe(host, { attributes: true, attributeFilter: ['data-cc-session-width'] });
  }

  function currentPath() {
    var p = window.location.pathname;
    if (p.indexOf(prefix) === 0) p = p.slice(prefix.length) || '/';
    return p + window.location.search + window.location.hash;
  }
  function reportRoute() {
    window.parent.postMessage({ cc: 1, type: 'route', path: currentPath() }, origin);
  }

  history.pushState = function (state, title, url) {
    replace(state, title, url);
    reportRoute();
  };
  history.replaceState = function (state, title, url) {
    replace(state, title, url);
    reportRoute();
  };
  window.addEventListener('popstate', reportRoute);
  window.addEventListener('hashchange', reportRoute);

  // A link out to cc itself: handed to cc, which opens it in the dock when one shows. A link on cc's link host
  // (which resolves nowhere) is claimed whatever its target, so even one cc rejects never reaches the dead host; a
  // `_top`/`_parent` link to cc's own page is claimed for a `#plugin/` hash. Bubble phase, so a page's own handler
  // that already prevented the click wins; anything else keeps the browser's default.
  document.addEventListener('click', function (e) {
    if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    var el = /** @type {Element | null} */ (e.target);
    var a = el && typeof el.closest === 'function' ? el.closest('a[href]') : null;
    if (!a) return;
    var u;
    try { u = new URL(/** @type {HTMLAnchorElement} */ (a).href); } catch (err) { return; }
    var linkHost = hostRoot && hostRoot.getAttribute('data-cc-link-host');
    if (!(linkHost && (u.protocol === 'http:' || u.protocol === 'https:') && u.host === linkHost)) {
      var t = (a.getAttribute('target') || '').toLowerCase();
      if (t !== '_top' && t !== '_parent') return;
      try {
        var p = window.parent.location;
        if (u.origin !== origin || u.pathname !== p.pathname || u.search !== p.search) return;
      } catch (err) { return; }
      if (u.hash.indexOf('#plugin/') !== 0) return;
    }
    e.preventDefault();
    window.parent.postMessage({ cc: 1, type: 'openLink', href: u.href }, origin);
  });

  // Session awareness. `session` stays undefined until the host's first
  // message; a call's promise resolves with the host's result ({ok, live?, code?}) and never rejects.
  /** @type {{sessionId: string, project: string, worktree: string | null} | null | undefined} */
  var session;
  var hasSession = false;
  /** @type {Array<(s: unknown) => void>} */
  var subscribers = [];
  /** @type {Map<string, (r: {ok: boolean, live?: boolean, code?: string}) => void>} */
  var pending = new Map();
  var nextId = 0;
  // The tool call a chat widget shows: null until the host's first `toolCall`, which only a widget gets.
  /** @type {unknown} */
  var toolCall = null;
  /** @type {Array<(c: unknown) => void>} */
  var toolCallSubscribers = [];
  /**
   * @param {string} type
   * @param {Record<string, unknown>} fields
   * @returns {Promise<{ok: boolean, live?: boolean, code?: string}>}
   */
  function call(type, fields) {
    var id = 'b' + (++nextId);
    return new Promise(function (resolve) {
      pending.set(id, resolve);
      /** @type {Record<string, unknown>} */
      var msg = { cc: 1, type: type, id: id };
      for (var k in fields) msg[k] = fields[k];
      window.parent.postMessage(msg, origin);
    });
  }

  // Following the page's height, for a chat widget that declares none: from the host's `followHeight` on, every change
  // that may move the height leads to one measurement in the next frame, and a height other than the last is reported.
  var following = false;
  var lastHeight = -1;
  var measureQueued = false;
  // The child frame the page draws in (`followHeightOf`); null while the page itself is measured.
  /** @type {HTMLIFrameElement | null} */
  var child = null;
  // The document `watch` last set up, with the sheet made for it: a document takes no sheet of another's.
  /** @type {{document: Document, still: CSSStyleSheet} | null} */
  var watched = null;
  /** @type {Array<{disconnect(): void}>} */
  var watchers = [];
  /** @type {WeakMap<Window, number>} */
  var widths = new WeakMap();

  // Measuring makes the browser send the page a `resize`, and so does the height it leads to: a page that redraws on
  // `resize` would never settle. One in which only the height changed is withheld; the page's own synthetic ones pass.
  /** @param {Event} e */
  function onResize(e) {
    var w = /** @type {Window} */ (e.currentTarget);
    if (e.target !== w || !e.isTrusted) return;
    var before = widths.get(w);
    widths.set(w, w.innerWidth);
    if (following && before === w.innerWidth) e.stopImmediatePropagation();
  }
  // Must run before the page's own listeners are added: a window's run in the order they were registered. Adding it
  // again does nothing, except after `document.open()`, which removed it.
  /** @param {Window} w */
  function quiet(w) {
    if (!widths.has(w)) widths.set(w, w.innerWidth);
    w.addEventListener('resize', onResize, true);
  }
  quiet(window);

  /** @returns {Document | null} null for a child frame on another origin */
  function measuredDocument() { return child ? child.contentDocument : document; }

  // Holds while a measurement runs, so the height it sets starts no transition, which would leave the old size in the
  // reading. Only the times: a running transition keeps its own, unless its end follows the viewport: that one jumps to
  // it. Layered, so it wins from the page's `!important`, except one inline or in a layer of the page's.
  var STILL = '@layer cc-measure { *, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; } }';
  // A pointer is down in the page: a new height could move the page under it, and a drag that sizes something would
  // then feed itself. Measured once it is released.
  var held = false;
  function release() {
    if (!held) return;
    held = false;
    measureSoon();
  }
  function hold() { held = true; }
  // A release the page was not told of shows in the next move.
  /** @param {PointerEvent} e */
  function onMove(e) { if (e.buttons === 0) release(); }

  // Read at viewport height 0, so what follows the viewport (`100vh`, `height: 100%`) adds nothing and the result never
  // depends on the height it leads to. The height is back before anything is painted.
  function measure() {
    measureQueued = false;
    var d = measuredDocument();
    if (!d) return;
    // The frame has gone to another document since: that one is set up first, and measured then.
    if (!watched || watched.document !== d) return watch();
    if (held || !d.body) return;
    var own = /** @type {HTMLElement} */ (window.frameElement);
    var root = d.documentElement;
    // Reading a box brings the styles up to date: first so that a transition the page has just asked for starts with its
    // own duration, and again before the sheet goes, so that the way back starts none either.
    root.getBoundingClientRect();
    d.adoptedStyleSheets.push(watched.still);
    var shown = own.style.height;
    own.style.height = '0px';
    var height = Math.max((d.scrollingElement || root).scrollHeight, Math.ceil(root.getBoundingClientRect().height));
    own.style.height = shown;
    root.getBoundingClientRect();
    d.adoptedStyleSheets.pop();
    if (height === lastHeight) return;
    lastHeight = height;
    window.parent.postMessage({ cc: 1, type: 'height', height: height }, origin);
  }
  // Not in the observer's own callback: resizing there raises "ResizeObserver loop" errors in the page.
  function measureSoon() {
    if (measureQueued) return;
    measureQueued = true;
    window.requestAnimationFrame(measure);
  }

  // Watches the measured document as it now is. The boxes tell of every change in an ordinary page; the rest is for one
  // pinned to its viewport, whose boxes stay as they are when its content changes.
  function watch() {
    watchers.forEach(function (o) { o.disconnect(); });
    watchers = [];
    held = false;
    var d = measuredDocument();
    var w = /** @type {(Window & typeof globalThis) | null} */ (d && d.defaultView);
    if (!d || !w) return;
    quiet(w);
    if (!following) return;
    if (!d.body) {
      // Just opened, its content still to be written: not left to its `load`, which waits for every image.
      var content = new w.MutationObserver(function () { if (d && d.body) watch(); });
      content.observe(d, { childList: true, subtree: true });
      watchers = [content];
      return;
    }
    // A scrollbar would narrow the page, and with it change its height.
    d.documentElement.style.scrollbarWidth = 'none';
    var still = new w.CSSStyleSheet();
    still.replaceSync(STILL);
    watched = { document: d, still: still };
    var nodes = new w.MutationObserver(measureSoon);
    nodes.observe(d, { childList: true, subtree: true, attributes: true, characterData: true });
    var boxes = new w.ResizeObserver(measureSoon);
    boxes.observe(d.documentElement);
    boxes.observe(d.body);
    watchers = [nodes, boxes];
    d.addEventListener('load', measureSoon, true);
    d.addEventListener('transitionend', measureSoon, true);
    d.addEventListener('pointerdown', hold, true);
    d.addEventListener('pointermove', onMove, true);
    d.addEventListener('pointerup', release, true);
    d.addEventListener('pointercancel', release, true);
    w.addEventListener('blur', release);
    measureSoon();
  }
  function follow() {
    following = true;
    watch();
  }

  /** @type {any} */ (window).ccBridge = {
    get session() { return session; },
    /** @param {(s: unknown) => void} fn */
    onSession: function (fn) {
      subscribers.push(fn);
      if (hasSession) fn(session);
      return function () {
        var i = subscribers.indexOf(fn);
        if (i >= 0) subscribers.splice(i, 1);
      };
    },
    /** @param {string} sessionId */
    openSession: function (sessionId) { return call('openSession', { sessionId: sessionId }); },
    /** @param {string} sessionId @param {string} text */
    sendPrompt: function (sessionId, text) { return call('sendPrompt', { sessionId: sessionId, text: text }); },
    /** @param {string} sessionId @param {{title: string, data: string}} chip */
    setChip: function (sessionId, chip) { return call('setChip', { sessionId: sessionId, title: chip && chip.title, data: chip && chip.data }); },
    /** @param {string} sessionId */
    clearChip: function (sessionId) { return call('clearChip', { sessionId: sessionId }); },
    /** @param {(c: unknown) => void} fn */
    onToolCall: function (fn) {
      toolCallSubscribers.push(fn);
      if (toolCall) fn(toolCall);
      return function () {
        var i = toolCallSubscribers.indexOf(fn);
        if (i >= 0) toolCallSubscribers.splice(i, 1);
      };
    },
    /** @param {string} text */
    sendReply: function (text) { return call('sendReply', { text: text }); },
    // A page that draws in a same-origin child frame filling it: that frame's page is measured instead of this one.
    /** @param {HTMLIFrameElement} frame */
    followHeightOf: function (frame) {
      child = frame;
      frame.addEventListener('load', watch);
      watch();
    },
  };

  window.addEventListener('message', function (ev) {
    if (ev.origin !== origin || ev.source !== window.parent) return;
    var d = ev.data;
    if (!d || d.cc !== 1) return;
    if (d.type === 'session') {
      session = d.session;
      hasSession = true;
      subscribers.slice().forEach(function (fn) { fn(session); });
      return;
    }
    if (d.type === 'toolCall') {
      toolCall = d;
      toolCallSubscribers.slice().forEach(function (fn) { fn(toolCall); });
      return;
    }
    if (d.type === 'followHeight') {
      if (document.readyState === 'complete') follow();
      else window.addEventListener('load', follow, { once: true });
      return;
    }
    if (d.type === 'result' && typeof d.id === 'string') {
      var resolve = pending.get(d.id);
      if (!resolve) return;
      pending.delete(d.id);
      resolve(d.ok ? (typeof d.live === 'boolean' ? { ok: true, live: d.live } : { ok: true }) : { ok: false, code: d.code });
      return;
    }
    if (d.type !== 'navigate' || typeof d.path !== 'string') return;
    replace(null, '', prefix + d.path);
    // Nudge SPA routers the way a real back/forward would.
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
  });

  function announce() {
    window.parent.postMessage({ cc: 1, type: 'ready' }, origin);
    reportRoute();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', announce);
  } else {
    announce();
  }
})();
