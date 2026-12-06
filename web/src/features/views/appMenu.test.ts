// The Apps menu's sections as a pure model: grouping, order, filter, pins and recents.
import { describe, expect, it } from 'vitest';
import * as menu from './appMenu';
import type { PluginRow } from './plugins';

const app = (id: string, over: Partial<PluginRow> & { category?: string | null } = {}): PluginRow & { category?: string | null } =>
  ({ id, name: id.toUpperCase(), enabled: true, hasFrontend: true, ...over });
const build = (apps: ReturnType<typeof app>[], o: { pins?: string[]; recents?: string[]; query?: string } = {}) =>
  menu.buildAppMenu({ apps, pins: o.pins ?? [], recents: o.recents ?? [], query: o.query ?? '' });
const shape = (r: ReturnType<typeof build>) => r.sections.map((s) => [s.label, s.apps.map((a) => a.id)]);

describe('buildAppMenu sections', () => {
  it('orders groups by label with Other last, even after a category that sorts past "Other"', () => {
    // Invariant: I2
    const r = build([app('a', { category: 'Zeta' }), app('b'), app('c', { category: 'alpha' }), app('d', { category: 'Beta' })]);
    expect(shape(r)).toEqual([['alpha', ['c']], ['Beta', ['d']], ['Zeta', ['a']], [menu.OTHER_CATEGORY, ['b']]]);
  });

  it('sorts apps in a group by label, then id', () => {
    // Invariant: I2
    const r = build([
      app('z2', { name: 'Same', category: 'G' }), app('z1', { name: 'Same', category: 'G' }), app('m', { name: 'alpha', category: 'G' }), app('n', { name: 'Beta', category: 'G' }),
    ]);
    expect(r.sections[0].apps.map((a) => a.id)).toEqual(['m', 'n', 'z1', 'z2']);
  });

  it('folds case: one group whose label is the first app\'s spelling in sort order, whatever the catalog order', () => {
    // Invariant: I2
    const apps = [app('a', { name: 'A', category: 'planning' }), app('b', { name: 'B', category: 'PLANNING' }), app('c', { name: 'C', category: 'Planning' })];
    const one = build(apps);
    const two = build([apps[2], apps[0], apps[1]]);
    expect(shape(one)).toEqual([['planning', ['a', 'b', 'c']]]);
    expect(two).toEqual(one);
  });

  it('puts uncategorised apps and a declared "other" in one group', () => {
    // Invariant: I2
    const r = build([app('a', { category: 'other' }), app('b'), app('c', { category: 'Dev' }), app('d', { category: null })]);
    expect(shape(r)).toEqual([['Dev', ['c']], [menu.OTHER_CATEGORY, ['a', 'b', 'd']]]);
  });

  it('leaves Other\'s header off exactly when it is the only unfiltered section, and a query never changes that', () => {
    // Invariant: I2
    const flat = [app('a'), app('b')];
    expect(build(flat).sections.map((s) => s.label)).toEqual([null]);
    expect(build(flat, { query: 'a' }).sections.map((s) => s.label), 'a query does not add the header').toEqual([null]);
    const withCategory = [app('a'), app('b', { category: 'Dev' })];
    expect(build(withCategory).sections.map((s) => s.label)).toEqual(['Dev', menu.OTHER_CATEGORY]);
    expect(build(withCategory, { query: 'a' }).sections.map((s) => s.label), 'a query that drops the category keeps the header').toEqual([menu.OTHER_CATEGORY]);
    expect(build(flat, { pins: ['a'] }).sections.map((s) => s.label), 'a pin').toEqual(['Pinned', menu.OTHER_CATEGORY]);
    expect(build(flat, { recents: ['a'] }).sections.map((s) => s.label), 'a recent').toEqual(['Recent', menu.OTHER_CATEGORY]);
  });
});

describe('buildAppMenu filter', () => {
  const apps = [app('alpha', { name: 'Code Alpha', category: 'Planning' }), app('beta', { name: 'Code Beta' }), app('gamma', { name: 'Gamma', navLabel: 'Review' })];

  it('matches the label or the id, case-insensitively and trimmed, and drops empty sections', () => {
    // Invariant: I4
    expect(shape(build(apps, { query: '  BETA ' }))).toEqual([[menu.OTHER_CATEGORY, ['beta']]]);
    expect(shape(build(apps, { query: 'code a' }))).toEqual([['Planning', ['alpha']]]);
    expect(shape(build(apps, { query: 'rev' })), 'the label is the nav label').toEqual([[menu.OTHER_CATEGORY, ['gamma']]]);
    expect(build(apps, { query: 'gamma' }).sections[0].apps.map((a) => a.id), 'a query naming only the id still matches').toEqual(['gamma']);
  });

  it('never matches the "(running)" suffix or the category name', () => {
    // Invariant: I4
    expect(build(apps, { query: 'running' }).noMatch).toBe(true);
    expect(build(apps, { query: 'planning' }).noMatch).toBe(true);
  });

  it('flags noMatch only for a non-empty query with no result; an empty query keeps everything', () => {
    // Invariant: I4
    const miss = build(apps, { query: 'zzz' });
    expect(miss).toEqual({ sections: [], noMatch: true });
    expect(build(apps, { query: '   ' }).noMatch).toBe(false);
    expect(build(apps, { query: '' }).sections.flatMap((s) => s.apps).length).toBe(3);
    for (const q of ['beta', 'CODE', ' gamma ', 'a']) {
      const hit = build(apps, { query: q });
      expect(hit.sections.length, `fixture check: "${q}" matches something`).toBeGreaterThan(0);
      expect(hit.noMatch, `"${q}" matches, so no "No matching apps"`).toBe(false);
    }
    expect(build([], { query: '' }).noMatch).toBe(false);
  });

  it('filters Pinned and Recent like the groups', () => {
    // Invariant: I4
    const r = build(apps, { pins: ['alpha'], recents: ['beta'], query: 'beta' });
    expect(shape(r)).toEqual([['Recent', ['beta']]]);
  });
});

describe('buildAppMenu pins and recents', () => {
  const apps = [app('a', { name: 'Ann' }), app('b', { name: 'Bob', category: 'G' }), app('c', { name: 'Cy', category: 'G' }), app('d', { name: 'Di' }), app('e', { name: 'Ed' })];

  it('lists the pinned apps sorted by label and ignores unknown pin ids', () => {
    // Invariant: I5
    const r = build(apps, { pins: ['d', 'ghost', 'a'] });
    expect(shape(r)[0]).toEqual(['Pinned', ['a', 'd']]);
  });

  it('sorts Pinned by label, whatever the catalog order or the order the pins were made in', () => {
    // Invariant: I5
    const out = [app('z', { name: 'Alpha' }), app('y', { name: 'Mid' }), app('x', { name: 'Zed' })];
    expect(out.map((a) => a.id), 'fixture check: catalog order is not label order').toEqual(['z', 'y', 'x']);
    const r = build([out[2], out[0], out[1]], { pins: ['x', 'y', 'z'] });
    expect(shape(r)[0], 'catalog order x, z, y; pin order x, y, z; label order z, y, x').toEqual(['Pinned', ['z', 'y', 'x']]);
  });

  it('keeps Recent in recency order, capped, without pinned apps and unknown ids', () => {
    // Invariant: I5
    const all = [app('a'), app('b'), app('c'), app('d'), app('e'), app('f')];
    const r = build(all, { pins: ['b'], recents: ['ghost', 'e', 'b', 'c', 'a', 'd', 'f'] });
    const recent = r.sections.find((s) => s.kind === 'recent')!;
    expect(recent.apps.map((a) => a.id)).toEqual(['e', 'c', 'a'].slice(0, menu.RECENT_APPS_SHOWN));
    expect(recent.apps.length).toBe(menu.RECENT_APPS_SHOWN);
  });

  it('shows every app in exactly one section', () => {
    // Invariant: I5
    const r = build(apps, { pins: ['a', 'b'], recents: ['b', 'c', 'e'] });
    const ids = r.sections.flatMap((s) => s.apps.map((a) => a.id)).sort();
    expect(ids).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(shape(r)).toEqual([['Pinned', ['a', 'b']], ['Recent', ['c', 'e']], [menu.OTHER_CATEGORY, ['d']]]);
  });
});
