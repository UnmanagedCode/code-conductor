// The client sources as syntax trees, for the tests that pin which module may
// touch a browser global or import a feature (the *Guard.test.ts files of web/src).
import fs from 'node:fs';
import path from 'node:path';
import { parseSync } from 'vite';

export const root = path.resolve(__dirname, '..', '..', '..');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== 'e2e' && e.name !== 'test') out.push(...walk(p)); }
    else if (/\.(ts|tsx|js)$/.test(e.name) && !/\.test\.|\.proof\./.test(e.name)) out.push(p);
  }
  return out;
}

/** Every client source file, repo-relative with `/` separators; tests excluded. */
export const clientSources = (): string[] => ['web/src', 'shared', 'web/public'].flatMap((d) => walk(path.join(root, d)))
  .map((f) => path.relative(root, f).split(path.sep).join('/'));

export const readSource = (file: string): string => fs.readFileSync(path.join(root, file), 'utf8');

export type Node = { type: string; [field: string]: unknown };
const isNode = (v: unknown): v is Node => !!v && typeof v === 'object' && typeof (v as Node).type === 'string';

export function parse(file: string, source: string): Node {
  const { program, errors } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`${file}: ${errors[0]!.message}`);
  return program as unknown as Node;
}

/** Calls `visit` on every node; a node it returns true for is not descended into. */
export function each(node: Node, visit: (n: Node) => boolean | void): void {
  if (visit(node)) return;
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) each(child, visit);
  }
}

/** The text a node spells: an identifier, a whole string literal, or a template with no expression; else null. */
export function spelled(n: Node): string | null {
  const text = n.type === 'Identifier' ? n.name
    : n.type === 'Literal' ? n.value
      : n.type === 'TemplateLiteral' && (n.quasis as Node[]).length === 1 ? ((n.quasis as Node[])[0]!.value as { cooked: string }).cooked
        : null;
  return typeof text === 'string' ? text : null;
}
