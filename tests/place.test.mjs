// The page's place (shared/place.ts): the default backend is the browser's own
// history, and a page that swaps in another backend hears nothing from the window.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { browserPlace, emitPlace, onPlace, place, samePlaceState, setPlaceBackend } from '../shared/place.ts';
import { pushSessionAnchor, readSessionAnchor, writeSessionAnchor } from '../shared/anchor.ts';

// A page at `href` whose history calls are recorded; the module reads its globals per call.
function page(t, href) {
  const window = new Window({ url: href });
  const calls = [];
  const history = {
    get state() { return window.history.state; },
    pushState(...a) { calls.push(['push', ...a]); window.history.pushState(...a); },
    replaceState(...a) { calls.push(['replace', ...a]); window.history.replaceState(...a); },
    back() { calls.push(['back']); },
  };
  const target = new EventTarget();
  Object.assign(globalThis, {
    location: window.location, history,
    addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target),
  });
  t.after(() => {
    setPlaceBackend(null);
    for (const k of ['location', 'history', 'addEventListener', 'removeEventListener']) delete globalThis[k];
    window.close();
  });
  return { calls, fire: (type) => target.dispatchEvent(new Event(type)) };
}

const memoryBackend = (hash = '') => {
  const written = [];
  return {
    written,
    hash: () => hash, state: () => null,
    replace: (h, s) => { hash = h; written.push(['replace', h, s]); },
    push: (h, s) => { hash = h; written.push(['push', h, s]); },
    back: () => { written.push(['back']); },
  };
};

test('default backend: every write keeps the path and the query, and carries the entry state it was given', (t) => {
  const { calls } = page(t, 'http://localhost/apps/cc/?focus=S#settings');
  assert.equal(place.hash(), '#settings');
  place.push('#costs', { ccView: 1 });
  assert.deepEqual(place.state(), { ccView: 1 });
  place.replace('#plugin/p/', { ccView: 1, ccFrom: 'q' });
  place.replace('', null);
  assert.equal(place.hash(), '');
  place.back();
  assert.deepEqual(calls, [
    ['push', { ccView: 1 }, '', '/apps/cc/?focus=S#costs'],
    ['replace', { ccView: 1, ccFrom: 'q' }, '', '/apps/cc/?focus=S#plugin/p/'],
    ['replace', null, '', '/apps/cc/?focus=S'],
    ['back'],
  ]);
});

test('default backend: the session anchor writes the same URLs and an empty state, and clears nothing that is already clear', (t) => {
  const { calls } = page(t, 'http://localhost/app?x=1');
  writeSessionAnchor(null);
  assert.deepEqual(calls, []);
  writeSessionAnchor('a b');
  assert.equal(readSessionAnchor(), 'a b');
  pushSessionAnchor('c');
  pushSessionAnchor(null);
  assert.deepEqual(calls, [
    ['replace', null, '', '/app?x=1#session=a%20b'],
    ['push', null, '', '/app?x=1#session=c'],
    ['push', null, '', '/app?x=1'],
  ]);
});

test('listeners: the window\'s events reach the page by their own type, until the unsubscribe', (t) => {
  const { fire } = page(t, 'http://localhost/');
  const heard = [];
  const stop = onPlace('popstate', () => heard.push('popstate'));
  onPlace('hashchange', () => heard.push('hashchange'));
  fire('popstate');
  fire('hashchange');
  assert.deepEqual(heard, ['popstate', 'hashchange']);
  stop();
  fire('popstate');
  emitPlace('popstate');
  assert.deepEqual(heard, ['popstate', 'hashchange']);
});

test('another backend: it gets every write, and listeners hear its events and never the window\'s', (t) => {
  const { calls, fire } = page(t, 'http://localhost/#session=browser');
  const heard = [];
  onPlace('popstate', () => heard.push(place.hash()));
  const mine = memoryBackend('#session=mine');
  setPlaceBackend(mine);
  assert.equal(readSessionAnchor(), 'mine');
  fire('popstate');
  assert.deepEqual(heard, []);
  emitPlace('popstate');
  assert.deepEqual(heard, ['#session=mine']);
  pushSessionAnchor('next');
  place.back();
  assert.deepEqual(mine.written, [['push', '#session=next', null], ['back']]);
  assert.deepEqual(calls, [], 'the browser history is untouched');
  assert.equal(browserPlace.hash(), '#session=browser');
  setPlaceBackend(null);
  fire('popstate');
  assert.deepEqual(heard, ['#session=mine', '#session=browser']);
});

test('two entry states are the same only when they remember the same things', () => {
  const list = { ccView: 1, ccList: 1 };
  assert.equal(samePlaceState({ ccView: 1 }, list), false, 'a host posts the change to the page it frames');
  assert.equal(samePlaceState(list, { ...list }), true);
  assert.equal(samePlaceState({ ccView: 1 }, { ccView: 1, ccFrom: 'q' }), false);
  assert.equal(samePlaceState(null, null), true);
});
