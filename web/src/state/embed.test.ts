// Pins the sidebar URL options (defaults; each `lenses` form; `hostViews` only for 1; `themeToggle` only for 0) and when
// the page is the sidebar page: framed, ?view=sidebar and no focus (A10 unframed → ordinary UI; a page or server focus wins).
import { afterEach, describe, expect, it } from 'vitest';
import { setFocus, setPageFocus } from '@shared/focus';
import { hostOpensKinds, hostViewsShown, lensAllowed, parseEmbedOptions, parseHostOpens, setPageEmbed, sidebarPage } from './embed';

afterEach(() => { setPageEmbed(null, false, []); setFocus(null); setPageFocus(null); });

describe('parseEmbedOptions', () => {
  it('is null unless view=sidebar', () => {
    expect(parseEmbedOptions('')).toBeNull();
    expect(parseEmbedOptions('?view=other')).toBeNull();
    expect(parseEmbedOptions('?focus=s1')).toBeNull();
  });

  it('defaults: both lenses, no host views, theme toggle on', () => {
    expect(parseEmbedOptions('?view=sidebar')).toEqual({ lenses: ['conductors', 'projects'], hostViews: false, themeToggle: true });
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
    expect(parseEmbedOptions('?theme=dark&view=sidebar&x=1')).toEqual({ lenses: ['conductors', 'projects'], hostViews: false, themeToggle: true });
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
