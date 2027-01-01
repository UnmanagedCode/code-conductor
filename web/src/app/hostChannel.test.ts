// Pins A10 (an unframed page, or one framed in neither mode, adds no listener and posts nothing) and A11 (the trust
// rules: explicit targetOrigin never '*', an unknown origin posts nothing with one warning, an incoming message is
// acted on only from the parent's origin with the cc:1 envelope, an accepted type and well-formed fields).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { frameAs, unframe, HOST_ORIGIN } from '@/test/embedHost';
import { postToHost, onHostMessage, parseHostMessage, resolveParentOrigin, readPageEmbed, startHostChannel } from './hostChannel';

afterEach(() => unframe());

describe('resolveParentOrigin (A11)', () => {
  it('takes ancestorOrigins[0] when the browser reports one', () => {
    expect(resolveParentOrigin({ ancestorOrigins: ['https://a.example', 'https://b.example'], readParentOrigin: () => 'https://other.example' })).toBe('https://a.example');
  });
  it('reads a same-origin parent when the browser has no ancestorOrigins', () => {
    expect(resolveParentOrigin({ ancestorOrigins: undefined, readParentOrigin: () => 'https://p.example' })).toBe('https://p.example');
  });
  it('fails closed on an opaque report, even when the parent happens to be readable', () => {
    expect(resolveParentOrigin({ ancestorOrigins: ['null'], readParentOrigin: () => { throw new Error('SecurityError'); } })).toBeNull();
    expect(resolveParentOrigin({ ancestorOrigins: ['null'], readParentOrigin: () => 'https://p.example' })).toBeNull();
  });
  it('reads the parent only when the browser reports no ancestors', () => {
    expect(resolveParentOrigin({ ancestorOrigins: [], readParentOrigin: () => 'https://p.example' })).toBe('https://p.example');
  });
  it('is null for an unreadable parent', () => {
    expect(resolveParentOrigin({ ancestorOrigins: undefined, readParentOrigin: () => { throw new Error('SecurityError'); } })).toBeNull();
    expect(resolveParentOrigin({ ancestorOrigins: [], readParentOrigin: () => 'null' })).toBeNull();
  });
});

describe('outgoing (A11)', () => {
  it('posts to the parent with its origin as the explicit target, never *', () => {
    const host = frameAs('?view=sidebar');
    postToHost('openSession', { sessionId: 's1', rootSessionId: 's1' });
    expect(host.posted).toEqual([{ msg: { cc: 1, type: 'openSession', sessionId: 's1', rootSessionId: 's1' }, origin: HOST_ORIGIN }]);
  });

  it('posts nothing and warns once when the parent origin is unknown', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const host = frameAs('?view=sidebar', { ancestorOrigin: null });
    // The stand-in parent's location is unreadable, as a cross-origin parent's is.
    postToHost('openSession', { sessionId: 's1', rootSessionId: 's1' });
    postToHost('openSession', { sessionId: 's2', rootSessionId: 's2' });
    expect(host.posted).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('incoming (A11)', () => {
  const good = { cc: 1, type: 'activeSession', sessionId: 's1' };

  it('delivers a well-formed message from the parent once', () => {
    const host = frameAs('?view=sidebar');
    const seen: unknown[] = [];
    const off = onHostMessage('activeSession', (m) => seen.push(m));
    host.deliver(good);
    off();
    expect(seen).toEqual([{ type: 'activeSession', sessionId: 's1' }]);
  });

  it('accepts a null sessionId for activeSession', () => {
    const host = frameAs('?view=sidebar');
    const seen: unknown[] = [];
    const off = onHostMessage('activeSession', (m) => seen.push(m));
    host.deliver({ cc: 1, type: 'activeSession', sessionId: null });
    off();
    expect(seen).toEqual([{ type: 'activeSession', sessionId: null }]);
  });

  it('ignores an untrusted event even with the parent as source and the host\'s origin (a same-origin script can forge both)', () => {
    const host = frameAs('?view=sidebar');
    const seen: unknown[] = [];
    const off = onHostMessage('activeSession', (m) => seen.push(m));
    host.deliver(good, { trusted: false });
    off();
    expect(seen).toEqual([]);
  });

  it.each([
    ['a wrong source', good, { source: { postMessage() {} } }],
    ['a null source', good, { source: null }],
    ['a wrong origin', good, { origin: 'https://evil.example' }],
    ['a missing envelope', { type: 'activeSession', sessionId: 's1' }, {}],
    ['a wrong envelope version', { cc: 2, type: 'activeSession', sessionId: 's1' }, {}],
    ['an unknown type', { cc: 1, type: 'nope', sessionId: 's1' }, {}],
    ['the other page\'s type', { cc: 1, type: 'showSession', sessionId: 's1' }, {}],
    ['a non-string sessionId', { cc: 1, type: 'activeSession', sessionId: 5 }, {}],
    ['an empty sessionId', { cc: 1, type: 'activeSession', sessionId: '' }, {}],
    ['a traversal sessionId', { cc: 1, type: 'activeSession', sessionId: '../x' }, {}],
    ['a missing sessionId', { cc: 1, type: 'activeSession' }, {}],
    ['a non-object', 'activeSession', {}],
  ])('ignores %s', (_name, data, over) => {
    const host = frameAs('?view=sidebar');
    const seen: unknown[] = [];
    const shown: unknown[] = [];
    // Both handlers are registered: a sidebar page dispatches `showSession` to nobody, even to a handler that is there.
    const off = onHostMessage('activeSession', (m) => seen.push(m));
    const offShown = onHostMessage('showSession', (m) => shown.push(m));
    host.deliver(data, over);
    off();
    offShown();
    expect(seen).toEqual([]);
    expect(shown).toEqual([]);
  });

  it('a focus page accepts showSession, not activeSession, and a null id is malformed there', () => {
    const host = frameAs('?focus=root-1');
    const shown: unknown[] = [];
    const active: unknown[] = [];
    const a = onHostMessage('showSession', (m) => shown.push(m));
    const b = onHostMessage('activeSession', (m) => active.push(m));
    host.deliver({ cc: 1, type: 'activeSession', sessionId: 's1' });
    host.deliver({ cc: 1, type: 'showSession', sessionId: null });
    host.deliver({ cc: 1, type: 'showSession', sessionId: 's2' });
    a(); b();
    expect(active).toEqual([]);
    expect(shown).toEqual([{ type: 'showSession', sessionId: 's2' }]);
  });

  it('a message arriving when the origin cannot be resolved is ignored', () => {
    const host = frameAs('?view=sidebar', { ancestorOrigin: null });
    const seen: unknown[] = [];
    const off = onHostMessage('activeSession', (m) => seen.push(m));
    host.deliver(good, { origin: HOST_ORIGIN });
    off();
    expect(seen).toEqual([]);
  });
});

describe('outgoing types belong to the current page (C3)', () => {
  it('a sidebar page posts openSession and openView, never sessionShown', () => {
    const host = frameAs('?view=sidebar');
    postToHost('sessionShown', { sessionId: 's1', rootSessionId: 's1' });
    postToHost('openView', { route: '#costs' });
    expect(host.posted.map((p) => p.msg.type)).toEqual(['openView']);
  });

  it('a focus page posts sessionShown, never openSession or openView', () => {
    const host = frameAs('?focus=root-1');
    postToHost('openSession', { sessionId: 's1', rootSessionId: 's1' });
    postToHost('openView', { route: '#costs' });
    postToHost('sessionShown', { sessionId: 's1', rootSessionId: 's1' });
    expect(host.posted.map((p) => p.msg.type)).toEqual(['sessionShown']);
  });
});

describe('parseHostMessage', () => {
  it('returns the typed message, or null', () => {
    expect(parseHostMessage({ cc: 1, type: 'showSession', sessionId: 'a-1', extra: true }, ['showSession'])).toEqual({ type: 'showSession', sessionId: 'a-1' });
    expect(parseHostMessage({ cc: 1, type: 'showSession', sessionId: 'a-1' }, ['activeSession'])).toBeNull();
    expect(parseHostMessage(null, ['showSession'])).toBeNull();
  });
});

describe('neither mode (A10)', () => {
  it('an unframed page adds no message listener and posts nothing', () => {
    const add = vi.spyOn(window, 'addEventListener');
    const post = vi.spyOn(window, 'postMessage');
    history.replaceState(null, '', '/?view=sidebar');
    // Not framed: window.parent is the window itself.
    readPageEmbed();
    const stop = startHostChannel();
    postToHost('openSession', { sessionId: 's1', rootSessionId: 's1' });
    stop();
    expect(add.mock.calls.filter(([t]) => t === 'message')).toEqual([]);
    expect(post).not.toHaveBeenCalled();
  });

  it('a framed page in neither mode (no ?view=sidebar, no focus) adds no message listener', () => {
    const add = vi.spyOn(window, 'addEventListener');
    const host = frameAs('?other=1');
    expect(add.mock.calls.filter(([t]) => t === 'message')).toEqual([]);
    postToHost('openSession', { sessionId: 's1', rootSessionId: 's1' });
    expect(host.posted).toEqual([]);
  });

  it('a framed page whose server turns out to be in focus starts listening then', async () => {
    const { setFocus } = await import('@shared/focus');
    const host = frameAs('?other=1');
    const shown: unknown[] = [];
    const off = onHostMessage('showSession', (m) => shown.push(m));
    host.deliver({ cc: 1, type: 'showSession', sessionId: 's2' });
    expect(shown).toEqual([]);
    setFocus({ sessionId: 'root-1' });
    host.deliver({ cc: 1, type: 'showSession', sessionId: 's2' });
    off();
    setFocus(null);
    expect(shown).toEqual([{ type: 'showSession', sessionId: 's2' }]);
  });
});

describe('link opening is opt-in (hostOpens)', () => {
  const TARGET = { project: null, worktree: null, system: 'local', remoteId: null, root: null, path: '/a', absPath: '/a', line: null, endLine: null, col: null, endCol: null };
  const link = { reqId: 'link-1', verb: 'open', kind: 'file', label: '/a', target: TARGET } as const;

  // Pins: `linkOpen` is posted only by a page whose URL declares hostOpens (focus and sidebar alike).
  it('linkOpen is posted only while declared', () => {
    const plain = frameAs('?focus=root-1');
    postToHost('linkOpen', link);
    expect(plain.posted).toEqual([]);
    unframe();
    const focus = frameAs('?focus=root-1&hostOpens=file');
    postToHost('linkOpen', link);
    expect(focus.posted).toEqual([{ msg: { cc: 1, type: 'linkOpen', ...link }, origin: HOST_ORIGIN }]);
    unframe();
    const sidebar = frameAs('?view=sidebar&hostOpens=file');
    postToHost('linkOpen', link);
    expect(sidebar.of('linkOpen')).toHaveLength(1);
  });

  // Pins: `linkOpenResult` reaches its handlers only on a page that declared hostOpens.
  it.each([
    ['a focus page without hostOpens', '?focus=root-1', 0],
    ['a sidebar page without hostOpens', '?view=sidebar', 0],
    ['a focus page with hostOpens=file', '?focus=root-1&hostOpens=file', 1],
    ['a sidebar page with hostOpens=file', '?view=sidebar&hostOpens=file', 1],
  ])('%s accepts linkOpenResult %i time(s)', (_name, search, n) => {
    const host = frameAs(search);
    const seen: unknown[] = [];
    const off = onHostMessage('linkOpenResult', (m) => seen.push(m));
    host.deliver({ cc: 1, type: 'linkOpenResult', reqId: 'link-1', result: 'handled' });
    off();
    expect(seen).toHaveLength(n);
  });
});

describe('parseHostMessage: linkOpenResult', () => {
  const accepted = ['linkOpenResult'] as const;

  // Pins: a well-formed answer is typed with its reqId and result; extra fields are dropped.
  it.each(['handled', 'declined'])('accepts result %s', (result) => {
    expect(parseHostMessage({ cc: 1, type: 'linkOpenResult', reqId: 'link-1', result, extra: 1 }, accepted)).toEqual({ type: 'linkOpenResult', reqId: 'link-1', result });
  });

  // Pins: a reqId outside the id rule, or a result outside handled/declined, is malformed.
  it.each([
    ['an empty reqId', { reqId: '', result: 'handled' }],
    ['a traversal reqId', { reqId: '../x', result: 'handled' }],
    ['a numeric reqId', { reqId: 1, result: 'handled' }],
    ['a missing reqId', { result: 'handled' }],
    ['an unknown result', { reqId: 'link-1', result: 'yes' }],
    ['a boolean result', { reqId: 'link-1', result: true }],
    ['a missing result', { reqId: 'link-1' }],
  ])('rejects %s', (_name, fields) => {
    expect(parseHostMessage({ cc: 1, type: 'linkOpenResult', ...fields }, accepted)).toBeNull();
  });
});

describe('projectsScope host message', () => {
  const scope = { system: 'box', remoteId: null, paths: ['/w/a'] };

  it('is accepted on the sidebar page and ignored on a focus page', () => {
    const got: unknown[] = [];
    const off = onHostMessage('projectsScope', (m) => got.push(m));
    frameAs('?view=sidebar').deliver({ cc: 1, type: 'projectsScope', scope });
    expect(got).toEqual([{ type: 'projectsScope', scope }]);
    unframe();
    got.length = 0;
    frameAs('?focus=root-1').deliver({ cc: 1, type: 'projectsScope', scope });
    off();
    expect(got).toEqual([]);
  });

  it('parseHostMessage carries a valid scope or null; a malformed scope is refused', () => {
    const accepted = ['projectsScope'] as const;
    expect(parseHostMessage({ cc: 1, type: 'projectsScope', scope: { ...scope, extra: 1 } }, accepted)).toEqual({ type: 'projectsScope', scope });
    expect(parseHostMessage({ cc: 1, type: 'projectsScope', scope: null }, accepted)).toEqual({ type: 'projectsScope', scope: null });
    expect(parseHostMessage({ cc: 1, type: 'projectsScope' }, accepted), 'no scope field').toBeNull();
    expect(parseHostMessage({ cc: 1, type: 'projectsScope', scope: { system: 'box', paths: [] } }, accepted), 'remoteId missing').toBeNull();
    expect(parseHostMessage({ cc: 1, type: 'projectsScope', scope: 'x' }, accepted)).toBeNull();
  });

  it('readPageEmbed warns once for an invalid projectsScope option, and not for a valid or absent one', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    frameAs('?view=sidebar&projectsScope=%7Bnope');
    expect(warn.mock.calls.filter(([m]) => String(m).includes('projectsScope'))).toHaveLength(1);
    unframe();
    warn.mockClear();
    frameAs(`?view=sidebar&projectsScope=${encodeURIComponent(JSON.stringify(scope))}`);
    unframe();
    frameAs('?view=sidebar');
    expect(warn.mock.calls.filter(([m]) => String(m).includes('projectsScope'))).toEqual([]);
    warn.mockRestore();
  });
});

describe('a server page (?view=server)', () => {
  const ID = 's_aaaaaaaa';
  const icon = { id: ID, name: 'Lab', letters: 'La', color: 'teal', state: 'ok', waiting: 2 };
  const view = { cc: 1, type: 'serverView', shown: true, name: 'Lab', portal: 'Desk', menu: false, bar: { selected: ID, canManage: true, mainWaiting: 0, servers: [icon] } };
  const placeMsg = { cc: 1, type: 'serverPlace', hash: '#session=s1', view: true, from: 'plugin' };
  /** Every message the page acted on, whatever its type. */
  function hear(search: string) {
    const host = frameAs(search);
    const seen: any[] = [];
    const offs = (['serverView', 'serverPlace', 'activeSession', 'showSession', 'projectsScope', 'linkOpenResult'] as const).map((t) => onHostMessage(t, (m) => seen.push(m)));
    return { host, seen, off: () => { for (const f of offs) f(); } };
  }

  it('acts on its host\'s two messages, typed, with unknown fields dropped', () => {
    const { host, seen, off } = hear('?view=server');
    host.deliver({ ...view, extra: 1, bar: { ...view.bar, servers: [{ ...icon, url: 'http://x' }] } });
    host.deliver(placeMsg);
    off();
    const { cc: _v, bar: { mainWaiting, ...bar }, ...viewFields } = view;
    const { cc: _p, ...placeOnly } = placeMsg;
    expect(seen).toEqual([{ ...viewFields, bar: { ...bar, portalWaiting: mainWaiting } }, placeOnly]);
  });

  it('a host of an older version names no portal: its message counts, without that name', () => {
    const { host, seen, off } = hear('?view=server');
    const { portal: _, ...older } = view;
    host.deliver(older);
    off();
    expect(seen).toEqual([expect.objectContaining({ type: 'serverView', name: 'Lab', portal: null })]);
  });

  it('modes: it hears nothing meant for a sidebar or focus page, and those hear nothing meant for it', () => {
    const page = hear('?view=server&hostOpens=file');
    page.host.deliver({ cc: 1, type: 'activeSession', sessionId: 's1' });
    page.host.deliver({ cc: 1, type: 'showSession', sessionId: 's1' });
    page.host.deliver({ cc: 1, type: 'projectsScope', scope: null });
    page.host.deliver({ cc: 1, type: 'linkOpenResult', reqId: 'l1', result: 'handled' });
    page.off();
    expect(page.seen).toEqual([]);
    for (const search of ['?view=sidebar', '?focus=root-1', '?view=server&focus=root-1', '']) {
      unframe();
      const other = hear(search);
      other.host.deliver(view);
      other.host.deliver(placeMsg);
      other.off();
      expect(other.seen, search).toEqual([]);
    }
  });

  it('modes: it sends its own types only, and only it sends them', () => {
    const send = () => {
      postToHost('serverReady', { hash: '' });
      postToHost('serverMoved', { hash: '#costs', view: true, from: null, push: true });
      postToHost('serverBack', {});
      postToHost('serverSelect', { server: null });
      postToHost('serverManage', {});
      postToHost('serverShow', {});
      postToHost('openSession', { sessionId: 's1', rootSessionId: 's1' });
      postToHost('sessionShown', { sessionId: 's1', rootSessionId: 's1' });
    };
    const page = frameAs('?view=server');
    send();
    expect(page.posted.map((p) => p.msg.type)).toEqual(['serverReady', 'serverMoved', 'serverBack', 'serverSelect', 'serverManage', 'serverShow']);
    expect(new Set(page.posted.map((p) => p.origin))).toEqual(new Set([HOST_ORIGIN]));
    unframe();
    const sidebar = frameAs('?view=sidebar');
    send();
    expect(sidebar.posted.map((p) => p.msg.type)).toEqual(['openSession']);
    unframe();
    const focus = frameAs('?focus=root-1');
    send();
    expect(focus.posted.map((p) => p.msg.type)).toEqual(['sessionShown']);
  });

  it.each([
    ['an untrusted event', view, { trusted: false }],
    ['another window', view, { source: { postMessage() {} } }],
    ['another origin', view, { origin: 'https://evil.example' }],
    ['shown that is no boolean', { ...view, shown: 1 }, {}],
    ['a missing name', { ...view, name: undefined }, {}],
    ['a portal name that is no text', { ...view, portal: 5 }, {}],
    ['a missing menu', { ...view, menu: undefined }, {}],
    ['a missing bar', { ...view, bar: undefined }, {}],
    ['a bar whose selection is no server', { ...view, bar: { ...view.bar, selected: 'x' } }, {}],
    ['a bar that does not say whether servers can be managed', { ...view, bar: { ...view.bar, canManage: undefined } }, {}],
    ['a bar with a negative count', { ...view, bar: { ...view.bar, mainWaiting: -1 } }, {}],
    ['one icon with an unknown state', { ...view, bar: { ...view.bar, servers: [icon, { ...icon, state: 'constructor' }] } }, {}],
    ['one icon with a malformed id', { ...view, bar: { ...view.bar, servers: [{ ...icon, id: '../x' }] } }, {}],
    ['one icon with a fractional count', { ...view, bar: { ...view.bar, servers: [{ ...icon, waiting: 1.5 }] } }, {}],
    ['a place without #', { ...placeMsg, hash: 'costs' }, {}],
    ['a place without view', { ...placeMsg, view: undefined }, {}],
    ['a place whose from is no text', { ...placeMsg, from: 5 }, {}],
  ])('ignores %s', (_name, data, over) => {
    const { host, seen, off } = hear('?view=server');
    host.deliver(data, over);
    off();
    expect(seen).toEqual([]);
  });
});
