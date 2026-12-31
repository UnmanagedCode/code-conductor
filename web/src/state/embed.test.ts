// Pins the sidebar URL options (defaults; each `lenses` form; `hostViews` only for 1; `themeToggle` only for 0) and when
// the page is the sidebar page: framed, ?view=sidebar and no focus (A10 unframed → ordinary UI; a page or server focus wins).
import { afterEach, describe, expect, it } from 'vitest';
import { setFocus, setPageFocus } from '@shared/focus';
import { hostOpensKinds, hostPage, hostViewsShown, lensAllowed, parseEmbedOptions, parseHostOpens, parseServerView, projectsScope, serverPage, setPageEmbed, setProjectsScope, sidebarPage } from './embed';

afterEach(() => { setPageEmbed(null, false, []); setFocus(null); setPageFocus(null); });

describe('parseEmbedOptions', () => {
  it('is null unless view=sidebar', () => {
    expect(parseEmbedOptions('')).toBeNull();
    expect(parseEmbedOptions('?view=other')).toBeNull();
    expect(parseEmbedOptions('?focus=s1')).toBeNull();
  });

  it('defaults: both lenses, no host views, theme toggle on, no host scope', () => {
    expect(parseEmbedOptions('?view=sidebar')).toEqual({ lenses: ['conductors', 'projects'], hostViews: false, themeToggle: true, projectsScope: null });
  });

  it.each([
    ['conductors', ['conductors']],
    ['projects', ['projects']],
    ['projects,conductors', ['conductors', 'projects']],
    ['conductors,projects', ['conductors', 'projects']],
    ['projects,junk', ['projects']],
    ['junk', ['conductors', 'projects']],
    ['', ['conductors', 'projects']],
    [',', ['conductors', 'projects']],
  ])('lenses=%j → %j', (value, lenses) => {
    expect(parseEmbedOptions(`?view=sidebar&lenses=${value}`)?.lenses).toEqual(lenses);
  });

  it('hostViews is on only for 1, themeToggle off only for 0; other values keep the default', () => {
    expect(parseEmbedOptions('?view=sidebar&hostViews=1')?.hostViews).toBe(true);
    for (const v of ['0', 'true', 'yes', '']) expect(parseEmbedOptions(`?view=sidebar&hostViews=${v}`)?.hostViews).toBe(false);
    expect(parseEmbedOptions('?view=sidebar&themeToggle=0')?.themeToggle).toBe(false);
    for (const v of ['1', 'false', 'off', '']) expect(parseEmbedOptions(`?view=sidebar&themeToggle=${v}`)?.themeToggle).toBe(true);
  });

  it('ignores parameters it does not know', () => {
    expect(parseEmbedOptions('?theme=dark&view=sidebar&x=1')).toEqual({ lenses: ['conductors', 'projects'], hostViews: false, themeToggle: true, projectsScope: null });
  });
});

describe('sidebarPage', () => {
  const options = parseEmbedOptions('?view=sidebar&lenses=projects&hostViews=1');

  it('is the options when framed', () => {
    setPageEmbed(options, true, []);
    expect(sidebarPage()).toEqual(options);
  });

  it('is null when unframed: the ordinary UI (A10)', () => {
    setPageEmbed(options, false, []);
    expect(sidebarPage()).toBeNull();
    expect(lensAllowed('conductors')).toBe(true);
    expect(hostViewsShown()).toBe(true);
  });

  it('is null under a page focus or a server focus: the focus wins', () => {
    setPageEmbed(options, true, []);
    setPageFocus({ sessionId: 's1' });
    expect(sidebarPage()).toBeNull();
    setPageFocus(null);
    expect(sidebarPage()).not.toBeNull();
    setFocus({ sessionId: null });
    expect(sidebarPage()).toBeNull();
  });

  it('gates lenses and host views by the options', () => {
    setPageEmbed(options, true, []);
    expect(lensAllowed('projects')).toBe(true);
    expect(lensAllowed('conductors')).toBe(false);
    expect(hostViewsShown()).toBe(true);
    setPageEmbed(parseEmbedOptions('?view=sidebar'), true, []);
    expect(hostViewsShown()).toBe(false);
  });
});

describe('parseHostOpens', () => {
  // Pins: the hostOpens tokens that name a link kind, trimmed and deduplicated; anything else declares nothing.
  it.each([
    ['', []],
    ['?view=sidebar', []],
    ['?hostOpens=file', ['file']],
    ['?focus=s1&hostOpens=file', ['file']],
    ['?hostOpens=%20file%20', ['file']],
    ['?hostOpens=file,file', ['file']],
    ['?hostOpens=bogus,file', ['file']],
    ['?hostOpens=bogus', []],
    ['?hostOpens=', []],
    ['?hostOpens=__proto__,constructor', []],
    ['?hostOpens=FILE', []],
  ])('%j → %j', (search, kinds) => {
    expect(parseHostOpens(search)).toEqual(kinds);
  });
});

describe('hostOpensKinds', () => {
  const sidebar = parseEmbedOptions('?view=sidebar');

  // Pins: the declared kinds hold on a framed sidebar page and a framed focus page (a page or a server focus).
  it('is the declared kinds when framed in either mode', () => {
    setPageEmbed(sidebar, true, ['file']);
    expect(hostOpensKinds()).toEqual(['file']);
    setPageEmbed(null, true, ['file']);
    setPageFocus({ sessionId: 's1' });
    expect(hostOpensKinds()).toEqual(['file']);
    setPageFocus(null);
    setFocus({ sessionId: 's1' });
    expect(hostOpensKinds()).toEqual(['file']);
  });

  // Pins: an unframed page, or a framed page in neither mode, declares nothing whatever its URL says.
  it('is empty unframed or in neither mode', () => {
    setPageEmbed(sidebar, false, ['file']);
    expect(hostOpensKinds()).toEqual([]);
    setPageFocus({ sessionId: 's1' });
    expect(hostOpensKinds()).toEqual([]);
    setPageFocus(null);
    setPageEmbed(null, true, ['file']);
    expect(hostOpensKinds()).toEqual([]);
  });
});

describe('projectsScope', () => {
  const scoped = (v: unknown) => `?view=sidebar&projectsScope=${encodeURIComponent(typeof v === 'string' ? v : JSON.stringify(v))}`;
  const ok = { system: 'box', remoteId: null, paths: ['/w/a'] };

  it('is parsed from the URL\'s JSON', () => {
    expect(parseEmbedOptions(scoped(ok))?.projectsScope).toEqual(ok);
    expect(parseEmbedOptions('?view=sidebar')?.projectsScope).toBeNull();
  });

  it('an invalid option is ignored, as if absent', () => {
    expect(parseEmbedOptions(scoped('{not json'))?.projectsScope).toBeNull();
    expect(parseEmbedOptions(scoped({ system: 'box', paths: [] }))?.projectsScope, 'remoteId is required').toBeNull();
    expect(parseEmbedOptions(scoped({ ...ok, paths: [1] }))?.projectsScope).toBeNull();
  });

  it('projectsScope() is null outside the sidebar page: unframed, or a focus page', () => {
    const options = parseEmbedOptions(scoped(ok));
    setPageEmbed(options, true, []);
    expect(projectsScope()).toEqual(ok);
    setProjectsScope(null);
    expect(projectsScope()).toBeNull();
    setProjectsScope(ok);
    setPageEmbed(options, false, []);
    setProjectsScope(ok);
    expect(projectsScope(), 'unframed').toBeNull();
    setPageEmbed(options, true, []);
    setProjectsScope(ok);
    setPageFocus({ sessionId: 's1' });
    expect(projectsScope(), 'a focus wins').toBeNull();
  });
});

describe('the kinds of page', () => {
  const kind = () => [serverPage(), sidebarPage() !== null, hostPage()];
  const become = (search: string, framed: boolean) => setPageEmbed(parseEmbedOptions(search), framed, [], parseServerView(search));

  // Pins: a page is at most one of server, sidebar and host page; a `?focus=` page is none. A server page is one for its
  // whole life: the focus its cc names later changes what it shows, never what it is.
  it('is a server page only when framed with ?view=server and no focus in its URL, and stays one when its server names a focus', () => {
    become('?view=server', true);
    expect(kind()).toEqual([true, false, false]);
    setFocus({ sessionId: 's1' });
    expect(kind(), 'the server\'s focus').toEqual([true, false, false]);
    setFocus(null);
    setPageFocus({ sessionId: 's1' });
    expect(kind(), 'the URL\'s focus wins').toEqual([false, false, false]);
    setPageFocus(null);
    become('?view=server', false);
    expect(kind(), 'unframed: the ordinary UI').toEqual([false, false, true]);
  });

  it('is a host page when it is the ordinary UI, framed or not', () => {
    for (const framed of [false, true]) {
      become('', framed);
      expect(kind()).toEqual([false, false, true]);
    }
    become('?view=sidebar', true);
    expect(kind()).toEqual([false, true, false]);
  });
});
