// The Apps menu's sections, DOM-free: Pinned, Recent, then one group per category
// (case-folded), then Other. Each app is in exactly one section; the filter narrows
// every section and drops the empty ones.
import { compareNames, groupByCategory, OTHER_KEY } from './categoryGroups';
import { appLabel, type PluginRow } from './plugins';

export { OTHER_CATEGORY } from './categoryGroups';

/** How many recently opened apps the Recent section lists. */
export const RECENT_APPS_SHOWN = 3;

export type AppMenuSection = { key: string; label: string | null; kind: 'pinned' | 'recent' | 'group'; apps: PluginRow[] };
export type AppMenu = { sections: AppMenuSection[]; noMatch: boolean };

const byLabel = (a: PluginRow, b: PluginRow) => compareNames(appLabel(a), appLabel(b)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function buildAppMenu({ apps, pins, recents, query }: { apps: PluginRow[]; pins: string[]; recents: string[]; query: string }): AppMenu {
  const byId = new Map(apps.map((p) => [p.id, p]));
  const pinned = new Set(pins);
  const pinnedApps = apps.filter((p) => pinned.has(p.id)).sort(byLabel);
  const recentApps: PluginRow[] = [];
  for (const id of recents) {
    const p = byId.get(id);
    if (p && !pinned.has(id) && !recentApps.includes(p)) recentApps.push(p);
  }
  recentApps.length = Math.min(recentApps.length, RECENT_APPS_SHOWN);
  const shown = new Set([...pinnedApps, ...recentApps]);

  const sections: AppMenuSection[] = [];
  if (pinnedApps.length) sections.push({ key: 'pinned', label: 'Pinned', kind: 'pinned', apps: pinnedApps });
  if (recentApps.length) sections.push({ key: 'recent', label: 'Recent', kind: 'recent', apps: recentApps });
  const groups = groupByCategory(apps.filter((a) => !shown.has(a)), { category: (p) => p.category, compare: byLabel });
  // Other alone is every app, so it needs no name.
  for (const g of groups) sections.push({ key: `group:${g.key}`, label: g.key === OTHER_KEY && !sections.length ? null : g.label, kind: 'group', apps: g.items });

  const q = query.trim().toLowerCase();
  if (!q) return { sections, noMatch: false };
  const matches = (p: PluginRow) => appLabel(p).toLowerCase().includes(q) || p.id.toLowerCase().includes(q);
  const narrowed = sections.map((s) => ({ ...s, apps: s.apps.filter(matches) })).filter((s) => s.apps.length);
  return { sections: narrowed, noMatch: narrowed.length === 0 };
}
