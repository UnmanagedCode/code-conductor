// `#open/<kind>/` links (ccLinkIntent): accepted on the same link hosts as a view link, parsed by the fragment grammar,
// and never a route. And what a `#settings/…` hash names.
import { beforeEach, describe, expect, it } from 'vitest';
import { ccLinkIntent, parseHash, viewLinkHash } from './route';

beforeEach(() => { history.replaceState(null, '', '/'); });

describe('ccLinkIntent', () => {
  // Pins: the cc.internal, cc's own page and bare spellings all yield the kind and the raw query.
  it.each([
    () => 'http://cc.internal/#open/file/?project=p&path=a.ts&line=3',
    () => 'https://CC.INTERNAL/#open/file/?project=p&path=a.ts&line=3',
    () => 'http://cc.internal#open/file/?project=p&path=a.ts&line=3',
    () => `${location.origin}/#open/file/?project=p&path=a.ts&line=3`,
    () => '#open/file/?project=p&path=a.ts&line=3',
  ])('accepted spelling %#', (spelling) => {
    expect(ccLinkIntent(spelling())).toEqual({ verb: 'open', kind: 'file', query: 'project=p&path=a.ts&line=3' });
  });

  // Pins: an empty query and a bare trailing `?` are both accepted with an empty query.
  it.each(['#open/file/', '#open/file/?'])('%s has an empty query', (href) => {
    expect(ccLinkIntent(href)).toEqual({ verb: 'open', kind: 'file', query: '' });
  });

  // Pins: the kind is not validated here — an unknown kind is the dispatcher's to refuse.
  it('an unknown kind still parses', () => {
    expect(ccLinkIntent('#open/folder/?path=/x')).toEqual({ verb: 'open', kind: 'folder', query: 'path=/x' });
  });

  // Pins: lookalike hosts, userinfo, a search, a non-root path and a non-#open fragment are not intents.
  it.each([
    'http://cc.internal.evil.com/#open/file/?path=/a', 'http://evil.com/#open/file/?path=/a', 'http://u@cc.internal/#open/file/?path=/a',
    'http://cc.internal/?x=1#open/file/?path=/a', 'http://cc.internal/x#open/file/?path=/a', 'http://cc.internal:8080/#open/file/',
    '#costs', '#plugin/code-editor/?ccPath=a', '#openx/file/', '#open', 'https://example.com',
  ])('%s is not an intent', (href) => {
    expect(ccLinkIntent(href)).toBeNull();
  });

  // Pins: a malformed fragment (no kind, no trailing slash, an extra path segment, a `?` in the kind) is an error, not a guess, and carries the fragment as written.
  it.each(['#open/', '#open/file', '#open/file?path=/a', '#open//?path=/a', '#open/file/x?path=/a', '#open/file/x', '#open/fi?le/'])('%s is malformed', (href) => {
    const intent = ccLinkIntent(href);
    expect(intent).not.toBeNull();
    expect(intent).toHaveProperty('error');
    expect(intent).not.toHaveProperty('kind');
    expect(intent).toHaveProperty('hash', href);
  });

  // Pins: an `#open` hash never becomes a route or a view link (no history entry is ever pushed for it).
  it('#open is never a route', () => {
    for (const href of ['#open/file/?path=/a', 'http://cc.internal/#open/file/?path=/a']) expect(viewLinkHash(href)).toBeNull();
    expect(parseHash('#open/file/?path=/a').view).toBe('session');
  });
});

describe('parseHash: settings', () => {
  it('a section ends at the first slash, and the rest names an item in it, as written', () => {
    expect(parseHash('#settings/plugins/a/b')).toMatchObject({ view: 'settings', section: 'plugins', settingsPath: 'a/b' });
    expect(parseHash('#settings/plugins/project/a%2Fb')).toMatchObject({ section: 'plugins', settingsPath: 'project/a%2Fb' });
  });

  it.each([['#settings/plugins', 'plugins'], ['#settings/plugins/', 'plugins'], ['#settings', null], ['#settings/', null], ['#costs', null]])('%s names no item', (hash, section) => {
    expect(parseHash(hash)).toMatchObject({ section, settingsPath: null });
  });
});
