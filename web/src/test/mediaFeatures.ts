// A fake `matchMedia` driven by named media features, for tests of a rule that reads more than one of them (the
// touch-primary rule reads hover and the primary pointer, not any-pointer). A query is ` and `-joined
// `(feature: value)` clauses; `min-width` / `max-width` compare against `width` (px, rem at 16px). A feature the
// stub was not given matches nothing. `set` changes features and fires `change` on every listener.
import { vi } from 'vitest';

export type MediaFeatures = { hover?: 'hover' | 'none'; pointer?: 'fine' | 'coarse' | 'none'; 'any-pointer'?: 'fine' | 'coarse' | 'none'; width?: number };

const px = (v: string) => (v.endsWith('rem') ? parseFloat(v) * 16 : parseFloat(v));

function clauseMatches(f: MediaFeatures, clause: string): boolean {
  const m = clause.trim().match(/^\(\s*([a-z-]+)\s*:\s*([^)]+?)\s*\)$/);
  if (!m) return false;
  const [, name, value] = m;
  if (name === 'min-width') return f.width !== undefined && f.width >= px(value);
  if (name === 'max-width') return f.width !== undefined && f.width <= px(value);
  return (f as Record<string, unknown>)[name] === value;
}

export function stubMediaFeatures(initial: MediaFeatures) {
  let features = { ...initial };
  const listeners = new Set<() => void>();
  const matches = (q: string) => q.split(/\s+and\s+/).every((c) => clauseMatches(features, c));
  vi.stubGlobal('matchMedia', (query: string) => ({
    media: query,
    get matches() { return matches(query); },
    onchange: null,
    addEventListener: (_t: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_t: string, fn: () => void) => listeners.delete(fn),
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  }));
  return {
    matches,
    set(next: MediaFeatures) {
      features = { ...features, ...next };
      for (const fn of listeners) fn();
    },
  };
}
