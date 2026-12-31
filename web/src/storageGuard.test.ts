// Static scan: client sources reach browser storage only through shared/pageScope.ts,
// so a new key belongs to one cc and cannot leak to another on the same address.
// docs/components/browser-state.md. A Vitest file, not a node test: a node test that
// walks web/src would make every web-only diff select the node suite.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { parseSync } from 'vite';
import { SHARED_KEYS } from '@shared/pageScope';

const root = path.resolve(__dirname, '..', '..');
const OWNER = 'shared/pageScope.ts';
const STORAGES = new Set(['localStorage', 'sessionStorage', 'indexedDB']);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== 'e2e' && e.name !== 'test') out.push(...walk(p)); }
    else if (/\.(ts|tsx|js)$/.test(e.name) && !/\.test\.|\.proof\./.test(e.name)) out.push(p);
  }
  return out;
}

type Node = { type: string; [field: string]: unknown };
const isNode = (v: unknown): v is Node => !!v && typeof v === 'object' && typeof (v as Node).type === 'string';

function parse(file: string, source: string): Node {
  const { program, errors } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`${file}: ${errors[0]!.message}`);
  return program as unknown as Node;
}

/** Calls `visit` on every node; a node it returns true for is not descended into. */
function each(node: Node, visit: (n: Node) => boolean | void): void {
  if (visit(node)) return;
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) each(child, visit);
  }
}

/** The storage names a node spells: an identifier, a whole string literal, or a template with no expression. */
function named(n: Node): string | null {
  const text = n.type === 'Identifier' ? n.name
    : n.type === 'Literal' ? n.value
      : n.type === 'TemplateLiteral' && (n.quasis as Node[]).length === 1 ? ((n.quasis as Node[])[0]!.value as { cooked: string }).cooked
        : null;
  return typeof text === 'string' && STORAGES.has(text) ? text : null;
}

/** `localStorage.getItem('<shared key>')`, the one read index.html makes before any module loads. */
function readsSharedKey(n: Node): boolean {
  if (n.type !== 'CallExpression') return false;
  const callee = n.callee as Node;
  const args = n.arguments as Node[];
  return callee.type === 'MemberExpression' && callee.computed === false
    && (callee.object as Node).name === 'localStorage' && (callee.property as Node).name === 'getItem'
    && args.length === 1 && args[0]!.type === 'Literal' && (SHARED_KEYS as readonly unknown[]).includes(args[0]!.value);
}

function storageUses(file: string, source: string, allow: (n: Node) => boolean = () => false): string[] {
  const hits: string[] = [];
  each(parse(file, source), (n) => {
    if (allow(n)) return true;
    const name = named(n);
    if (name) hits.push(`${file}: ${name}`);
  });
  return hits;
}

/** The inline scripts of an HTML page; a <script src> has no source of its own. */
function inlineScripts(html: string): string[] {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return [...doc.querySelectorAll('script:not([src])')].map((s) => s.textContent ?? '');
}

const pageUses = (html: string) => inlineScripts(html).flatMap((s, i) => storageUses(`index.html.${i}.js`, s, readsSharedKey));

describe('browser storage guard', () => {
  it.each([
    ['a direct use', "localStorage.setItem('k', 'v');", 1],
    ['sessionStorage', "sessionStorage.getItem('k');", 1],
    ['indexedDB', "indexedDB.open('x');", 1],
    ['a property of window', 'const s = window.localStorage;', 1],
    ['a name in brackets', "const s = window['localStorage'];", 1],
    ['a template name in brackets', 'const s = window[`localStorage`];', 1],
    ['a destructured global', 'const { sessionStorage: s } = globalThis;', 1],
    ['a comment and a longer string', "// localStorage\nconst s = 'kept in localStorage';", 0],
  ])('positive control: %s is judged by what it names', (_what, source, hits) => {
    for (const file of ['x.ts', 'x.tsx', 'x.js']) expect(storageUses(file, source), file).toHaveLength(hits);
  });

  it('positive control: an index.html script may read a shared key and nothing else', () => {
    const page = (js: string) => `<html><head><script>${js}</script><script type="module" src="/x.js"></script></head></html>`;
    expect(pageUses(page(`localStorage.getItem('${SHARED_KEYS[0]}');`))).toEqual([]);
    for (const js of [
      "localStorage.getItem('code-conductor:sidebar-lens');",
      `localStorage.setItem('${SHARED_KEYS[0]}', 'dark');`,
      `sessionStorage.getItem('${SHARED_KEYS[0]}');`,
      "var k = 'code-conductor:theme'; localStorage.getItem(k);",
    ]) expect(pageUses(page(js)), js).toHaveLength(1);
  });

  it('separation: no client source uses browser storage except through shared/pageScope.ts', () => {
    const files = ['web/src', 'shared', 'web/public'].flatMap((d) => walk(path.join(root, d)))
      .map((f) => path.relative(root, f).split(path.sep).join('/'));
    expect(files.length, 'fixture check: the scan reads client sources').toBeGreaterThan(50);
    expect(files, 'fixture check: the service worker is scanned').toContain('web/public/sw.js');
    const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');
    expect(storageUses(OWNER, read(OWNER)), 'fixture check: the owner is found using it').not.toEqual([]);
    expect(files.filter((f) => f !== OWNER).flatMap((f) => storageUses(f, read(f)))).toEqual([]);
  });

  it('separation: the page\'s own script reads only shared keys', () => {
    const html = fs.readFileSync(path.join(root, 'web', 'index.html'), 'utf8');
    expect(inlineScripts(html).join('\n'), 'fixture check: the theme script is scanned').toContain('localStorage');
    expect(pageUses(html)).toEqual([]);
  });
});
