// Static scan: client sources read the page's hash and write browser history only
// through shared/place.ts, so on an address several ccs share one page writes for
// all of them. docs/components/servers-ui.md.
import { describe, expect, it } from 'vitest';
import { clientSources, each, parse, readSource, spelled, type Node } from '@/test/sourceScan';

const OWNER = 'shared/place.ts';
/** Runs inside a plugin's frame, over that frame's own history. */
const PLUGIN_BRIDGE = 'web/src/features/views/pluginBridge.js';
const OWNED: Record<string, ReadonlySet<string>> = {
  location: new Set(['hash']),
  history: new Set(['state', 'pushState', 'replaceState', 'back', 'forward', 'go']),
};

/** The global a node names, whether bare or as a property (`window.location`). */
const globalOf = (n: Node): string | null => (n.type === 'MemberExpression' ? spelled(n.property as Node) : spelled(n));

/** The owned members a destructuring of `location` or `history` takes. */
function destructured(n: Node): string[] {
  if (n.type !== 'VariableDeclarator' || (n.id as Node).type !== 'ObjectPattern' || !n.init) return [];
  const owned = OWNED[globalOf(n.init as Node) ?? ''];
  return ((n.id as Node).properties as Node[]).flatMap((p) => (p.type === 'Property' ? [spelled(p.key as Node) ?? ''] : [])).filter((k) => owned?.has(k));
}

function placeUses(file: string, source: string): string[] {
  const hits: string[] = [];
  each(parse(file, source), (n) => {
    for (const k of destructured(n)) hits.push(`${file}: {${k}}`);
    if (n.type !== 'MemberExpression') return;
    const object = globalOf(n.object as Node) ?? '';
    const member = spelled(n.property as Node) ?? '';
    if (OWNED[object]?.has(member)) hits.push(`${file}: ${object}.${member}`);
  });
  return hits;
}

describe('page place guard', () => {
  it.each([
    ['a hash read', 'const h = location.hash;', 1],
    ['a hash write', "location.hash = '#x';", 1],
    ['a hash read through window', 'const h = window.location.hash;', 1],
    ['a push', "history.pushState(null, '', '#x');", 1],
    ['a replace in brackets', "globalThis.history['replaceState'](null, '');", 1],
    ['a step back', 'history.back();', 1],
    ['the entry state', 'const s = history.state;', 1],
    ['a destructured hash', 'const { hash } = location;', 1],
    ['a URL object\'s hash', 'const h = new URL(href).hash;', 0],
    ['the page\'s path and a comment', '// location.hash\nconst p = location.pathname;', 0],
    ['another object\'s history', 'lazy.history.isReady();', 0],
  ])('positive control: %s is judged by what it touches', (_what, source, hits) => {
    for (const file of ['x.ts', 'x.tsx', 'x.js']) expect(placeUses(file, source), file).toHaveLength(hits);
  });

  it('one writer: no client source touches the hash or browser history except through shared/place.ts', () => {
    const files = clientSources();
    expect(files.length, 'fixture check: the scan reads client sources').toBeGreaterThan(50);
    for (const f of [OWNER, PLUGIN_BRIDGE]) expect(placeUses(f, readSource(f)), `fixture check: ${f} is found using it`).not.toEqual([]);
    expect(files.filter((f) => f !== OWNER && f !== PLUGIN_BRIDGE).flatMap((f) => placeUses(f, readSource(f)))).toEqual([]);
  });
});
