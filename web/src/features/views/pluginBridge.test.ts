// The bridge runs inside plugin frames as a classic script; drive it against a scripted fake window.
// Plugin pages load the root /pluginBridge.js, served from this directory's pluginBridge.js.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { settle } from '@/test/settle';
import { childFrame, runBridge } from './test/bridge';
import { startPluginLinkHost } from './pluginLinkHost';

afterEach(() => { vi.unstubAllGlobals(); });

describe('pluginBridge.js', () => {
  it('is a no-op standalone and outside a /plugins mount, theme included', () => {
    const hostRoot = document.createElement('html');
    hostRoot.classList.add('dark');
    hostRoot.setAttribute('data-cc-session-width', '896px');
    for (const opts of [{ top: true }, { pathname: '/elsewhere' }]) {
      const b = runBridge({ ...opts, hostRoot });
      b.contentLoaded();
      expect(b.posted).toEqual([]);
      expect(b.frameRoot.classList.contains('dark')).toBe(false);
      expect(b.frameRoot.hasAttribute('data-cc-theme')).toBe(false);
      expect(b.frameRoot.style.getPropertyValue('--cc-session-width')).toBe('');
      expect(b.win.ccBridge, 'no ccBridge outside an embed').toBeUndefined();
    }
  });

  it('announces ready and the initial route', () => {
    const b = runBridge();
    expect(b.posted, 'nothing before DOMContentLoaded').toEqual([]);
    b.contentLoaded();
    expect(b.posted).toEqual([[{ cc: 1, type: 'ready' }, 'http://h'], [{ cc: 1, type: 'route', path: '/a?q=1' }, 'http://h']]);
  });

  it('demotes pushState to replaceState and reports the route', () => {
    const { posted, win, hist } = runBridge();
    win.history.pushState(null, '', '/plugins/hub/b');
    expect(hist.replaced.at(-1)).toBe('/plugins/hub/b');
    expect(posted.at(-1)[0]).toEqual({ cc: 1, type: 'route', path: '/b?q=1' });
  });

  it('a navigate message replaces state and synthesises popstate; a foreign origin is ignored', () => {
    const b = runBridge();
    const { listeners, hist } = b;
    const before = hist.replaced.length;
    for (const f of listeners.message) f({ origin: 'http://evil', data: { cc: 1, type: 'navigate', path: '/x' } });
    expect(hist.replaced.length).toBe(before);
    let popped = 0;
    (listeners.popstate ??= []).push(() => popped++);
    for (const f of listeners.message) f({ origin: 'http://h', source: b.win.parent, data: { cc: 1, type: 'navigate', path: '/x' } });
    expect(hist.replaced.at(-1)).toBe('/plugins/hub/x');
    expect(popped).toBeGreaterThan(0);
  });

  it('derives its mount from the parent page directory when cc is hosted under a prefix', () => {
    // Invariant: under a prefix the route is relative to <cc base>/plugins/<id>, and navigate goes back under the prefix.
    const b = runBridge({ pathname: '/p/q/plugins/hub/a', parentLocation: { pathname: '/p/q/', search: '', href: 'http://h/p/q/#plugin/hub/a' } });
    b.contentLoaded();
    expect(b.posted.at(-1)[0]).toEqual({ cc: 1, type: 'route', path: '/a?q=1' });
    for (const f of b.listeners.message) f({ origin: 'http://h', source: b.win.parent, data: { cc: 1, type: 'navigate', path: '/b' } });
    expect(b.hist.replaced.at(-1)).toBe('/p/q/plugins/hub/b');
  });

  it("picks the inner plugin id when cc itself runs under another cc's /plugins/<id>/ base", () => {
    // Invariant: the outer mount's id is not mistaken for the framed plugin's.
    const b = runBridge({ pathname: '/plugins/cc2/plugins/hub/a', parentLocation: { pathname: '/plugins/cc2/', search: '', href: 'http://h/plugins/cc2/' } });
    b.contentLoaded();
    expect(b.posted.at(-1)[0]).toEqual({ cc: 1, type: 'route', path: '/a?q=1' });
  });

  describe('following the page\'s height', () => {
    const heights = (b: ReturnType<typeof runBridge>) => b.posted.map(([m]) => m).filter((m) => m.type === 'height');
    const say = (b: ReturnType<typeof runBridge>, over: Record<string, unknown> = {}) => {
      for (const f of b.listeners.message) f({ origin: 'http://h', source: b.win.parent, data: { cc: 1, type: 'followHeight' }, ...over });
    };

    it.each([false, true])('measures and changes nothing until the host asks, and only the host can (followHeightOf called: %s)', (inChild) => {
      // Invariant: an ordinary plugin page, or a widget with a declared height, is never measured, stays as it is and gets
      // every resize, also when it calls followHeightOf or another window or origin sends the message.
      const b = runBridge({ readyState: 'complete' });
      const child = childFrame(300);
      const page = inChild ? { root: child.root, sheets: child.doc.adoptedStyleSheets, resizeReaches: child.resizeReaches, height: 300 }
        : { root: b.frameRoot, sheets: b.doc.adoptedStyleSheets, resizeReaches: b.resizeReaches, height: 100 };
      /** The page's root with all its attributes, inline style included, and its adopted style sheets. */
      const state = () => ({ root: page.root.outerHTML, sheets: [...page.sheets] });
      const before = state();
      if (inChild) b.win.ccBridge.followHeightOf(child.frame);
      say(b, { origin: 'http://evil' });
      say(b, { source: b.win });
      b.paint();
      expect(heights(b)).toEqual([]);
      expect(state()).toEqual(before);
      expect(page.resizeReaches(400)).toBe(true);
      // The same page, once the host does ask.
      say(b);
      b.paint();
      expect(heights(b).map((m) => m.height)).toEqual([page.height]);
      expect(page.resizeReaches(400)).toBe(false);
    });

    it('reports once the host asks, and withholds a resize in which only the height changed', () => {
      // Invariant: while following, the page hears of a new width and of a resize it sends itself, and of no other.
      const b = runBridge({ readyState: 'complete' });
      say(b);
      b.paint();
      expect(heights(b)).toHaveLength(1);
      expect(b.resizeReaches(400)).toBe(false);
      expect(b.resizeReaches(300)).toBe(true);
      expect(b.resizeReaches(300)).toBe(false);
      expect(b.resizeReaches(300, false), 'sent by the page').toBe(true);
    });

    it.each<[string, (b: ReturnType<typeof runBridge>) => void]>([
      ['released', (b) => { for (const f of b.docListeners.pointerup) f({ buttons: 0 }); }],
      ['cancelled', (b) => { for (const f of b.docListeners.pointercancel) f({ buttons: 0 }); }],
      ['seen up in a later move', (b) => { for (const f of b.docListeners.pointermove) f({ buttons: 0 }); }],
      ['lost with the window', (b) => { for (const f of b.listeners.blur) f({}); }],
    ])('reports nothing while a pointer is held in the page, and the height once it is %s', (_how, end) => {
      // Invariant: a drag in the page never moves it by its own height change, and no way for the drag to end leaves following off.
      const b = runBridge({ readyState: 'complete' });
      const change = (height: number) => { b.page.height = height; for (const f of b.docListeners.load) f({}); };
      say(b);
      b.paint();
      expect(heights(b).map((m) => m.height)).toEqual([100]);
      change(150);
      for (const f of b.docListeners.pointerdown) f({ buttons: 1 });
      b.paint();
      change(200);
      for (const f of b.docListeners.pointermove) f({ buttons: 1 });
      b.paint();
      expect(heights(b).map((m) => m.height), 'held').toEqual([100]);
      end(b);
      b.paint();
      expect(heights(b).map((m) => m.height)).toEqual([100, 200]);
      change(250);
      b.paint();
      expect(heights(b).map((m) => m.height), 'following again').toEqual([100, 200, 250]);
    });

    it("leaves the page's own adopted style sheets as they were", () => {
      // Invariant: nothing a measurement adds to the page outlives it.
      const b = runBridge({ readyState: 'complete' });
      const own = {};
      b.doc.adoptedStyleSheets.push(own);
      say(b);
      b.paint();
      expect(heights(b)).toHaveLength(1);
      expect(b.doc.adoptedStyleSheets).toEqual([own]);
    });

    it('waits for a page still loading', () => {
      // Invariant: no half-loaded page is measured.
      const b = runBridge({ readyState: 'interactive' });
      say(b);
      b.paint();
      expect(heights(b)).toEqual([]);
      for (const f of b.listeners.load) f({});
      b.paint();
      expect(heights(b)).toHaveLength(1);
    });
  });

  describe('theme', () => {
    it("applies the host's theme at script execution, before DOMContentLoaded", () => {
      // Invariant: the frame's theme equals the host's synchronously at execution, in both directions.
      const dark = document.createElement('html');
      dark.classList.add('dark');
      const b = runBridge({ hostRoot: dark });
      expect(b.docListeners.DOMContentLoaded?.length, 'precondition: DOMContentLoaded has not fired').toBe(1);
      expect(b.posted).toEqual([]);
      expect(b.frameRoot.classList.contains('dark')).toBe(true);
      expect(b.frameRoot.getAttribute('data-cc-theme')).toBe('dark');

      const light = runBridge({ hostRoot: document.createElement('html'), frameSetup: (root) => root.classList.add('dark') });
      expect(light.frameRoot.classList.contains('dark'), 'a stale .dark on the frame is removed').toBe(false);
      expect(light.frameRoot.getAttribute('data-cc-theme')).toBe('light');
    });

    it('follows every host theme change', async () => {
      // Invariant: every host class change reaches the frame.
      const b = runBridge();
      expect(b.frameRoot.getAttribute('data-cc-theme')).toBe('light');
      b.hostRoot.classList.add('dark');
      await settle();
      expect(b.frameRoot.classList.contains('dark')).toBe(true);
      expect(b.frameRoot.getAttribute('data-cc-theme')).toBe('dark');
      b.hostRoot.classList.remove('dark');
      await settle();
      expect(b.frameRoot.classList.contains('dark')).toBe(false);
      expect(b.frameRoot.getAttribute('data-cc-theme')).toBe('light');
    });

    it("a 'system' choice follows prefers-color-scheme into the frame", async () => {
      // Invariant: the host's own theme module and the bridge compose — the `.dark`-on-<html> contract holds end to end.
      const changeListeners: (() => void)[] = [];
      const mq = { matches: false, media: '(prefers-color-scheme: dark)', addEventListener: (_t: string, f: () => void) => changeListeners.push(f), removeEventListener() {} };
      vi.stubGlobal('matchMedia', () => mq);
      const root = document.documentElement;
      try {
        vi.resetModules();
        const { setTheme } = await import('@/app/theme');
        setTheme('system');
        const b = runBridge({ hostRoot: root });
        expect(b.frameRoot.getAttribute('data-cc-theme'), 'precondition: system resolves light').toBe('light');
        mq.matches = true;
        for (const f of changeListeners) f();
        await settle();
        expect(b.frameRoot.classList.contains('dark')).toBe(true);
        expect(b.frameRoot.getAttribute('data-cc-theme')).toBe('dark');
        mq.matches = false;
        for (const f of changeListeners) f();
        await settle();
        expect(b.frameRoot.classList.contains('dark')).toBe(false);
        expect(b.frameRoot.getAttribute('data-cc-theme')).toBe('light');
      } finally {
        root.classList.remove('dark');
        localStorage.removeItem('code-conductor:theme');
      }
    });

    it('a parent whose document cannot be read leaves the theme alone, and the rest of the bridge runs', () => {
      // Invariant: a cross-origin parent is ignored, and ready + the initial route are still posted.
      const b = runBridge({ parentThrows: true });
      expect(b.frameRoot.classList.contains('dark')).toBe(false);
      expect(b.frameRoot.hasAttribute('data-cc-theme')).toBe(false);
      expect(b.frameRoot.style.getPropertyValue('--cc-session-width')).toBe('');
      b.contentLoaded();
      expect(b.posted).toEqual([[{ cc: 1, type: 'ready' }, 'http://h'], [{ cc: 1, type: 'route', path: '/a?q=1' }, 'http://h']]);
    });
  });

  describe('session width', () => {
    const WIDTH = '--cc-session-width';
    const hostWith = (w?: string) => {
      const h = document.createElement('html');
      if (w !== undefined) h.setAttribute('data-cc-session-width', w);
      return h;
    };

    it("sets the host's published width at script execution, before DOMContentLoaded", () => {
      // Invariant: the frame carries the host's value synchronously, px and none alike, and an absent attribute clears a stale value.
      for (const w of ['896px', 'none']) {
        const b = runBridge({ hostRoot: hostWith(w) });
        expect(b.docListeners.DOMContentLoaded?.length, 'precondition: DOMContentLoaded has not fired').toBe(1);
        expect(b.frameRoot.style.getPropertyValue(WIDTH)).toBe(w);
      }
      const bare = runBridge({ hostRoot: hostWith(), frameSetup: (r) => r.style.setProperty(WIDTH, '500px') });
      expect(bare.frameRoot.style.getPropertyValue(WIDTH)).toBe('');
    });

    it('follows every host change', async () => {
      // Invariant: each later value the host publishes reaches the frame.
      const host = hostWith('896px');
      const b = runBridge({ hostRoot: host });
      for (const w of ['none', '1024px']) {
        host.setAttribute('data-cc-session-width', w);
        await settle();
        expect(b.frameRoot.style.getPropertyValue(WIDTH)).toBe(w);
      }
    });

    it("the setting composes end to end into the frame, and a live drag is not followed", async () => {
      // Invariant: stored setting -> published attribute -> frame property; only the committed setting is mirrored.
      const root = document.documentElement;
      localStorage.setItem('code-conductor:session-column', JSON.stringify({ width: 896, full: false }));
      try {
        vi.resetModules();
        const { startPluginSessionWidth } = await import('./pluginSessionWidth');
        const { setSessionFull, setSessionWidth, sessionWidthDragStore } = await import('@/app/sessionWidth');
        startPluginSessionWidth();
        const b = runBridge({ hostRoot: root });
        expect(b.frameRoot.style.getPropertyValue(WIDTH)).toBe('896px');
        const step = async (expected: string) => {
          await settle();
          expect(b.frameRoot.style.getPropertyValue(WIDTH)).toBe(expected);
        };
        setSessionFull(true);
        await step('none');
        setSessionWidth(1024);
        await step('none');
        setSessionFull(false);
        await step('1024px');
        sessionWidthDragStore.set({ live: 1500 });
        await step('1024px');
      } finally {
        root.removeAttribute('data-cc-session-width');
        localStorage.clear();
      }
    });
  });
});

describe('window.ccBridge (session awareness)', () => {
  const deliver = (b: ReturnType<typeof runBridge>, data: unknown, origin = 'http://h', source: unknown = b.win.parent) => {
    for (const f of b.listeners.message) f({ origin, source, data });
  };
  const SESSION = { sessionId: 's1', project: 'p', worktree: null };
  const calls = (b: ReturnType<typeof runBridge>, type: string) => b.posted.map(([m]) => m).filter((m) => m.type === type);

  it('exists when embedded, with no session known before the first message', () => {
    // Invariant: a plugin can tell "host never said" (undefined) from "no active session" (null).
    const b = runBridge();
    expect(typeof b.win.ccBridge.openSession).toBe('function');
    expect(typeof b.win.ccBridge.sendPrompt).toBe('function');
    expect(b.win.ccBridge.session).toBeUndefined();
    deliver(b, { cc: 1, type: 'session', session: SESSION });
    expect(b.win.ccBridge.session).toEqual(SESSION);
    deliver(b, { cc: 1, type: 'session', session: null });
    expect(b.win.ccBridge.session).toBeNull();
  });

  it('onSession fires per message, at once when one is known, and stops on unsubscribe', () => {
    // Invariant: a subscriber sees every host session message, a late one sees the current value, and an unsubscribed one sees nothing.
    const b = runBridge();
    const seen: unknown[] = [];
    const off = b.win.ccBridge.onSession((s: unknown) => seen.push(s));
    expect(seen).toEqual([]);
    deliver(b, { cc: 1, type: 'session', session: SESSION });
    deliver(b, { cc: 1, type: 'session', session: null });
    expect(seen).toEqual([SESSION, null]);
    const late: unknown[] = [];
    b.win.ccBridge.onSession((s: unknown) => late.push(s));
    expect(late, 'the current value, immediately').toEqual([null]);
    off();
    deliver(b, { cc: 1, type: 'session', session: SESSION });
    expect(seen).toEqual([SESSION, null]);
  });

  it('ignores a session message from a foreign origin', () => {
    // Invariant: only the host origin can set the session a plugin acts on.
    const b = runBridge();
    deliver(b, { cc: 1, type: 'session', session: SESSION }, 'http://evil');
    expect(b.win.ccBridge.session).toBeUndefined();
  });

  it('openSession and sendPrompt post their envelopes to the host origin under distinct string ids', () => {
    // Invariant: the wire shape of both calls, and that every call carries its own id.
    const b = runBridge();
    void b.win.ccBridge.openSession('s1');
    void b.win.ccBridge.sendPrompt('s1', 'hi');
    void b.win.ccBridge.sendPrompt('s1', 'again');
    const [o] = calls(b, 'openSession');
    const [p, q] = calls(b, 'sendPrompt');
    expect(o).toEqual({ cc: 1, type: 'openSession', id: o.id, sessionId: 's1' });
    expect(p).toEqual({ cc: 1, type: 'sendPrompt', id: p.id, sessionId: 's1', text: 'hi' });
    expect(new Set([o.id, p.id, q.id]).size).toBe(3);
    expect([o.id, p.id].every((i) => typeof i === 'string')).toBe(true);
    expect(b.posted.filter(([m]) => m.type !== 'route' && m.type !== 'ready').every(([, origin]) => origin === 'http://h')).toBe(true);
  });

  it('setChip and clearChip post their envelopes and resolve with the host\'s result', async () => {
    // Invariant: the wire shape of both chip calls, and that a refusal code reaches the plugin.
    const b = runBridge();
    const set = b.win.ccBridge.setChip('s1', { title: 'T', data: 'D' });
    const clear = b.win.ccBridge.clearChip('s1');
    const [s] = calls(b, 'setChip');
    const [c] = calls(b, 'clearChip');
    expect(s).toEqual({ cc: 1, type: 'setChip', id: s.id, sessionId: 's1', title: 'T', data: 'D' });
    expect(c).toEqual({ cc: 1, type: 'clearChip', id: c.id, sessionId: 's1' });
    deliver(b, { cc: 1, type: 'result', id: s.id, ok: false, code: 'SESSION_NOT_LIVE' });
    deliver(b, { cc: 1, type: 'result', id: c.id, ok: true });
    expect(await set).toEqual({ ok: false, code: 'SESSION_NOT_LIVE' });
    expect(await clear).toEqual({ ok: true });
  });

  it('an openSession result passes through a boolean live on success and nothing else', async () => {
    // Invariant: the client surfaces `live` only as a boolean on an ok result; a non-boolean live or a live on a refusal is dropped.
    const b = runBridge();
    const open = (sid: string) => { const p = b.win.ccBridge.openSession(sid); return { p, id: calls(b, 'openSession').at(-1).id as string }; };
    const ended = open('s1');
    const live = open('s2');
    const junk = open('s3');
    const refused = open('s4');
    deliver(b, { cc: 1, type: 'result', id: ended.id, ok: true, live: false });
    deliver(b, { cc: 1, type: 'result', id: live.id, ok: true, live: true });
    deliver(b, { cc: 1, type: 'result', id: junk.id, ok: true, live: 'yes' });
    deliver(b, { cc: 1, type: 'result', id: refused.id, ok: false, code: 'SESSION_UNKNOWN', live: true });
    expect(await ended.p).toEqual({ ok: true, live: false });
    expect(await live.p).toEqual({ ok: true, live: true });
    expect(await junk.p).toEqual({ ok: true });
    expect(await refused.p).toEqual({ ok: false, code: 'SESSION_UNKNOWN' });
  });

  it('a result resolves the call with its id only, in any order; unknown ids and foreign origins resolve nothing', async () => {
    // Invariant: replies are matched by id, never by order, and only a host-origin reply counts.
    const b = runBridge();
    const settled: Record<string, unknown> = {};
    const a = b.win.ccBridge.openSession('s1').then((r: unknown) => { settled.a = r; });
    const c = b.win.ccBridge.sendPrompt('s2', 'x').then((r: unknown) => { settled.c = r; });
    const [oa] = calls(b, 'openSession');
    const [oc] = calls(b, 'sendPrompt');
    deliver(b, { cc: 1, type: 'result', id: oa.id, ok: true }, 'http://evil');
    deliver(b, { cc: 1, type: 'result', id: 'nope', ok: true });
    await settle();
    expect(settled, 'nothing resolved yet').toEqual({});
    deliver(b, { cc: 1, type: 'result', id: oc.id, ok: false, code: 'SESSION_NOT_LIVE' });
    await c;
    expect(settled).toEqual({ c: { ok: false, code: 'SESSION_NOT_LIVE' } });
    deliver(b, { cc: 1, type: 'result', id: oa.id, ok: true });
    await a;
    expect(settled.a).toEqual({ ok: true });
  });

  it('ignores a same-origin session, result or navigate from a source that is not the parent', async () => {
    // Invariant: the child attributes by sender — only window.parent can set the session, answer a call or steer the page.
    const b = runBridge();
    let settled = false;
    void b.win.ccBridge.openSession('s1').then(() => { settled = true; });
    const [o] = calls(b, 'openSession');
    const before = b.hist.replaced.length;
    const sibling = {};
    deliver(b, { cc: 1, type: 'session', session: SESSION }, 'http://h', sibling);
    deliver(b, { cc: 1, type: 'result', id: o.id, ok: true }, 'http://h', sibling);
    deliver(b, { cc: 1, type: 'navigate', path: '/x' }, 'http://h', sibling);
    deliver(b, { cc: 1, type: 'session', session: SESSION }, 'http://h', null);
    await settle();
    expect(b.win.ccBridge.session).toBeUndefined();
    expect(settled).toBe(false);
    expect(b.hist.replaced.length).toBe(before);
  });

  it('a result whose id is an Object.prototype key neither throws nor resolves anything', async () => {
    // Invariant: pending calls are looked up by own id only, never through the prototype chain.
    const b = runBridge();
    let settled = false;
    void b.win.ccBridge.sendPrompt('s1', 'x').then(() => { settled = true; });
    for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      expect(() => deliver(b, { cc: 1, type: 'result', id, ok: true }), id).not.toThrow();
    }
    await settle();
    expect(settled).toBe(false);
  });
});

describe('plugin links', () => {
  const anchor = (href: string, target: string | null = '_top') => {
    const a = document.createElement('a');
    a.setAttribute('href', href);
    if (target !== null) a.setAttribute('target', target);
    document.body.appendChild(a);
    return a;
  };
  const opened = (posted: any[]) => posted.filter(([m]) => m.type === 'openLink');
  afterEach(() => { document.body.innerHTML = ''; });

  describe('accepted', () => {
    // Pins: a plain click on a `_top` link to cc's own page with a `#plugin/` hash is claimed and handed to cc as `openLink {href}`.
    it('a _top link to a #plugin hash on the parent\'s page posts openLink and prevents the navigation', () => {
      const b = runBridge();
      const { prevented } = b.click(anchor('http://h/#plugin/code-git/?project=p'));
      expect(prevented).toBe(true);
      expect(b.posted.at(-1)).toEqual([{ cc: 1, type: 'openLink', href: 'http://h/#plugin/code-git/?project=p' }, 'http://h']);
    });

    // Pins: `_parent` is the same claim as `_top`, because a plugin frame's parent is cc's page.
    it('a _parent link is claimed the same way', () => {
      const b = runBridge();
      expect(b.click(anchor('http://h/#plugin/a/x', '_parent')).prevented).toBe(true);
      expect(opened(b.posted)).toEqual([[{ cc: 1, type: 'openLink', href: 'http://h/#plugin/a/x' }, 'http://h']]);
    });

    // Pins: the comparison is against the parent's own pathname and search, not a fixed `/`.
    it('a link to the parent\'s own path and search is claimed', () => {
      const b = runBridge({ parentLocation: { pathname: '/app', search: '?x=1' } });
      expect(b.click(anchor('http://h/app?x=1#plugin/a/')).prevented).toBe(true);
      expect(opened(b.posted)).toHaveLength(1);
    });

    // Pins: a click on an element inside the anchor resolves to the anchor.
    it('a click on a child of the anchor is claimed', () => {
      const b = runBridge();
      const span = document.createElement('span');
      anchor('http://h/#plugin/a/').appendChild(span);
      expect(b.click(span).prevented).toBe(true);
      expect(opened(b.posted)).toHaveLength(1);
    });
  });

  describe('left to the browser', () => {
    // Pins: nothing but an unmodified primary click, not already handled, on a `_top`/`_parent` same-page `#plugin/` link is claimed.
    it.each([
      ['ctrl held', 'http://h/#plugin/a/', '_top', { ctrlKey: true }],
      ['meta held', 'http://h/#plugin/a/', '_top', { metaKey: true }],
      ['shift held', 'http://h/#plugin/a/', '_top', { shiftKey: true }],
      ['alt held', 'http://h/#plugin/a/', '_top', { altKey: true }],
      ['a middle button', 'http://h/#plugin/a/', '_top', { button: 1 }],
      ['already default-prevented', 'http://h/#plugin/a/', '_top', { defaultPrevented: true }],
      ['no target', 'http://h/#plugin/a/', null, {}],
      ['_blank', 'http://h/#plugin/a/', '_blank', {}],
      ['_self', 'http://h/#plugin/a/', '_self', {}],
      ['another origin', 'http://evil/#plugin/a/', '_top', {}],
      ['another path', 'http://h/other#plugin/a/', '_top', {}],
      ['another search', 'http://h/?y=2#plugin/a/', '_top', {}],
      ['a #settings hash', 'http://h/#settings', '_top', {}],
      ['a #session hash', 'http://h/#session=s', '_top', {}],
      ['no hash', 'http://h/', '_top', {}],
    ] as const)('%s', (_name, href, target, init) => {
      const b = runBridge();
      expect(b.click(anchor(href, target), init).prevented).toBe(false);
      expect(opened(b.posted)).toEqual([]);
    });

    it('an unreadable parent', () => {
      const b = runBridge({ parentThrows: true });
      expect(b.click(anchor('http://h/#plugin/a/')).prevented).toBe(false);
      expect(opened(b.posted)).toEqual([]);
    });

    it('a click on a non-anchor element', () => {
      const b = runBridge();
      const div = document.createElement('div');
      document.body.appendChild(div);
      expect(b.click(div).prevented).toBe(false);
      expect(opened(b.posted)).toEqual([]);
    });
  });

  describe('cc.internal links', () => {
    // The link host is published on cc's real <html> by startPluginLinkHost; drop whatever a test added to it.
    let rootAttrs: string[] = [];
    beforeEach(() => { rootAttrs = document.documentElement.getAttributeNames(); });
    afterEach(() => {
      for (const n of document.documentElement.getAttributeNames()) if (!rootAttrs.includes(n)) document.documentElement.removeAttribute(n);
    });
    /** A bridge whose parent is cc's <html> after cc published its link host. */
    const hosted = () => {
      startPluginLinkHost();
      return runBridge({ hostRoot: document.documentElement });
    };

    // Pins: the bridge claims a plain click on a cc.internal link whatever its target, and hands cc the full href.
    it.each(['_blank', null, '_self', '_top', '_parent'])('target %j is claimed and posted as openLink {href}', (target) => {
      const b = hosted();
      expect(b.click(anchor('http://cc.internal/#plugin/a/x', target)).prevented).toBe(true);
      expect(opened(b.posted)).toEqual([[{ cc: 1, type: 'openLink', href: 'http://cc.internal/#plugin/a/x' }, 'http://h']]);
    });

    // Pins: the host is compared after URL normalization, on either scheme, with any fragment (the parent judges it).
    it.each([
      ['HTTP://CC.INTERNAL/#plugin/a/', 'http://cc.internal/#plugin/a/'],
      ['https://cc.internal/#settings', 'https://cc.internal/#settings'],
    ])('%s is claimed', (href, posted) => {
      const b = hosted();
      expect(b.click(anchor(href, '_blank')).prevented).toBe(true);
      expect(opened(b.posted)).toEqual([[{ cc: 1, type: 'openLink', href: posted }, 'http://h']]);
    });

    // Pins: an `#open/` link on cc.internal is claimed like any cc link, whatever its target, and posted with its full href.
    it.each(['_blank', null, '_self', '_top', '_parent'])('an #open/file link with target %j is claimed and posted as openLink', (target) => {
      const b = hosted();
      const href = 'http://cc.internal/#open/file/?project=p&path=src%2Fa.ts&line=3';
      expect(b.click(anchor(href, target)).prevented).toBe(true);
      expect(opened(b.posted)).toEqual([[{ cc: 1, type: 'openLink', href }, 'http://h']]);
    });

    // Pins: a cc.internal link never navigates to the dead host, even one cc will reject.
    it('a cc.internal link cc will reject is still prevented and posted', () => {
      const b = hosted();
      expect(b.click(anchor('http://cc.internal/nope', null)).prevented).toBe(true);
      expect(opened(b.posted)).toEqual([[{ cc: 1, type: 'openLink', href: 'http://cc.internal/nope' }, 'http://h']]);
    });

    // Pins: the bridge reads the host cc publishes (no literal of its own): with cc's published host it catches, with none it does not.
    it('catches only under a parent that published its link host', () => {
      const href = 'http://cc.internal/#plugin/a/x';
      const bare = runBridge();
      expect(bare.click(anchor(href, '_blank')).prevented, 'no published host').toBe(false);
      expect(opened(bare.posted)).toEqual([]);
      const b = hosted();
      expect(b.click(anchor(href, '_blank')).prevented, 'cc published its host').toBe(true);
      expect(opened(b.posted)).toHaveLength(1);
    });

    describe('left to the browser', () => {
      // Pins: only an unmodified primary click not already handled is claimed (a modified click on a cc.internal link is a documented limitation).
      it.each([
        ['ctrl held', { ctrlKey: true }],
        ['meta held', { metaKey: true }],
        ['shift held', { shiftKey: true }],
        ['alt held', { altKey: true }],
        ['a middle button', { button: 1 }],
        ['already default-prevented', { defaultPrevented: true }],
      ] as const)('%s', (_name, init) => {
        const b = hosted();
        expect(b.click(anchor('http://cc.internal/#plugin/a/', '_blank'), init).prevented).toBe(false);
        expect(opened(b.posted)).toEqual([]);
      });

      // Pins: only an exact host match on an http(s) scheme is cc.internal; a suffix lookalike (evilcc.internal) is not.
      it.each([
        'http://cc.internal.evil.com/#plugin/a/', 'http://cc.internal@evil.com/#plugin/a/', 'http://cc.internal./#plugin/a/',
        'http://cc.internal:8080/#plugin/a/', 'ftp://cc.internal/#plugin/a/', 'http://evilcc.internal/#plugin/a/',
        'http://xcc.internal/#plugin/a/',
      ])('%s', (href) => {
        const b = hosted();
        expect(b.click(anchor(href, '_blank')).prevented).toBe(false);
        expect(opened(b.posted)).toEqual([]);
      });

      // Pins: no readable parent means no host, so no catch.
      it('an unreadable parent', () => {
        startPluginLinkHost();
        const b = runBridge({ parentThrows: true });
        expect(b.click(anchor('http://cc.internal/#plugin/a/', '_blank')).prevented).toBe(false);
        expect(opened(b.posted)).toEqual([]);
      });
    });
  });

  // Pins: a standalone page registers no click handler, so its links are never rewritten.
  it('standalone registers no click listener', () => {
    const b = runBridge({ top: true });
    expect(b.docListeners.click).toBeUndefined();
  });
});

describe('window.ccBridge in a chat widget', () => {
  const CALL = { cc: 1, type: 'toolCall', toolUseId: 'tu1', tool: 'ask', arguments: { q: 'ok?' }, result: 'asked', replies: [] as string[] };
  const deliver = (b: ReturnType<typeof runBridge>, data: unknown, over: { origin?: string; source?: unknown } = {}) => {
    for (const f of b.listeners.message) f({ origin: 'http://h', source: b.win.parent, data, ...over });
  };

  it('onToolCall gives a late subscriber the latest message at once, then each change until unsubscribed', () => {
    // Invariant: a page may subscribe before or after the host's message; either way it ends on the latest one.
    const b = runBridge();
    const early: any[] = [];
    b.win.ccBridge.onToolCall((c: unknown) => early.push(c));
    expect(early, 'nothing before the host has spoken').toEqual([]);
    deliver(b, CALL);
    const answered = { ...CALL, replies: ['yes'] };
    deliver(b, answered);
    const late: any[] = [];
    const off = b.win.ccBridge.onToolCall((c: unknown) => late.push(c));
    expect(early).toEqual([CALL, answered]);
    expect(late).toEqual([answered]);
    off();
    deliver(b, CALL);
    expect(late).toEqual([answered]);
    expect(early).toHaveLength(3);
  });

  it('takes a toolCall from the host alone', () => {
    // Invariant: another origin, or another window on this origin, cannot hand the page a tool call.
    const b = runBridge();
    const seen: any[] = [];
    b.win.ccBridge.onToolCall((c: unknown) => seen.push(c));
    deliver(b, CALL, { origin: 'http://evil' });
    deliver(b, CALL, { source: {} });
    expect(seen).toEqual([]);
  });

  it('sendReply posts the text and resolves with the host\'s result for that call', async () => {
    // Invariant: the promise settles with the {ok, code?} that carries its own id.
    const b = runBridge();
    const sent = b.win.ccBridge.sendReply('yes');
    const call = b.posted.at(-1)[0];
    expect(call).toEqual({ cc: 1, type: 'sendReply', id: expect.any(String), text: 'yes' });
    deliver(b, { cc: 1, type: 'result', id: call.id, ok: false, code: 'VIEW_ONLY' });
    expect(await sent).toMatchObject({ ok: false, code: 'VIEW_ONLY' });
  });
});
