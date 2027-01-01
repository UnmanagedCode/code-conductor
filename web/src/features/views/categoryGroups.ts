// Grouping plugins by category, as the Apps menu and Settings → Plugins both do.

/** The group of items with no category; a declared category that folds to it joins it. */
export const OTHER_CATEGORY = 'Other';
export const OTHER_KEY = OTHER_CATEGORY.toLowerCase();

const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
/** How both lists compare plugin and category names. */
export const compareNames = (a: string, b: string): number => collator.compare(a, b);

export type CategoryGroup<T> = { key: string; label: string; items: T[] };

/**
 * One group per category, its items in `compare` order; case-folded, labelled as its first item spells it. Groups are by
 * label, Other last.
 */
export function groupByCategory<T>(items: T[], { category, compare }: { category: (item: T) => string | null | undefined; compare: (a: T, b: T) => number }): CategoryGroup<T>[] {
  const groups = new Map<string, CategoryGroup<T>>();
  for (const item of [...items].sort(compare)) {
    const name = category(item) ?? '';
    const key = name.toLowerCase() || OTHER_KEY;
    const group = groups.get(key) ?? { key, label: key === OTHER_KEY ? OTHER_CATEGORY : name, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  const isOther = (g: CategoryGroup<T>) => Number(g.key === OTHER_KEY);
  return [...groups.values()].sort((a, b) => isOther(a) - isOther(b) || compareNames(a.label, b.label));
}
