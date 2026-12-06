// The Apps menu's sections, DOM-free: Pinned, Recent, then one group per category
// (case-folded), then Other. Each app is in exactly one section; the filter narrows
// every section and drops the empty ones.
import { appLabel, type PluginRow } from './plugins';

/** The group of apps with no category; a declared category that folds to it joins it. */
export const OTHER_CATEGORY = 'Other';
/** How many recently opened apps the Recent section lists. */
export const RECENT_APPS_SHOWN = 3;

export type AppMenuSection = { key: string; label: string | null; kind: 'pinned' | 'recent' | 'group'; apps: PluginRow[] };
export type AppMenu = { sections: AppMenuSection[]; noMatch: boolean };

const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
const byLabel = (a: PluginRow, b: PluginRow) => collator.compare(appLabel(a), appLabel(b)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const OTHER_KEY = OTHER_CATEGORY.toLowerCase();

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

  const groups = new Map<string, { label: string; apps: PluginRow[] }>();
  for (const p of apps.filter((a) => !shown.has(a)).sort(byLabel)) {
    const key = (p.category ?? '').toLowerCase() || OTHER_KEY;
    const g = groups.get(key) ?? { label: key === OTHER_KEY ? OTHER_CATEGORY : p.category!, apps: [] };
    g.apps.push(p);
    groups.set(key, g);
  }
  const other = groups.get(OTHER_KEY);
  groups.delete(OTHER_KEY);

  const sections: AppMenuSection[] = [];
  if (pinnedApps.length) sections.push({ key: 'pinned', label: 'Pinned', kind: 'pinned', apps: pinnedApps });
  if (recentApps.length) sections.push({ key: 'recent', label: 'Recent', kind: 'recent', apps: recentApps });
  for (const [key, g] of [...groups].sort((a, b) => collator.compare(a[1].label, b[1].label))) sections.push({ key: `group:${key}`, label: g.label, kind: 'group', apps: g.apps });
  if (other) sections.push({ key: `group:${OTHER_KEY}`, label: sections.length ? OTHER_CATEGORY : null, kind: 'group', apps: other.apps });

  const q = query.trim().toLowerCase();
  if (!q) return { sections, noMatch: false };
  const matches = (p: PluginRow) => appLabel(p).toLowerCase().includes(q) || p.id.toLowerCase().includes(q);
  const narrowed = sections.map((s) => ({ ...s, apps: s.apps.filter(matches) })).filter((s) => s.apps.length);
  return { sections: narrowed, noMatch: narrowed.length === 0 };
}
