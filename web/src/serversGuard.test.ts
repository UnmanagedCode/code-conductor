// Static scan: the client knows the servers feature only where the shell places it and where
// Settings renders its section; everything else goes through a general seam (app/shell.ts,
// state/ccPage.ts, app/events.ts). docs/components/servers-ui.md → Boundary.
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { clientSources, each, parse, readSource, spelled, type Node } from '@/test/sourceScan';

const SERVERS = 'web/src/features/servers';
const SETTINGS = 'web/src/features/settings';
/** The only files outside the feature that import it. */
const IMPORTERS = ['web/src/App.tsx', 'web/src/features/settings/ServersSection.tsx', 'web/src/main.tsx'];

const IMPORTING = new Set(['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'ImportExpression', 'TSImportType']);

/** The module a specifier in `file` names, repo-relative; a package keeps its name. */
function resolved(file: string, specifier: string): string {
  if (specifier.startsWith('@/')) return path.posix.join('web/src', specifier.slice(2));
  if (specifier.startsWith('@shared/')) return path.posix.join('shared', specifier.slice(8));
  return specifier.startsWith('.') ? path.posix.join(path.posix.dirname(file), specifier) : specifier;
}

/** Every module `file` imports, types included. */
function imports(file: string, source: string): string[] {
  const found: string[] = [];
  each(parse(file, source), (n) => {
    const from = IMPORTING.has(n.type) && ((n.source ?? n.argument) as Node | null | undefined);
    const specifier = from ? spelled(from) : null;
    if (specifier !== null) found.push(resolved(file, specifier));
  });
  return found;
}

const reaches = (file: string, source: string, dir: string) => imports(file, source).some((m) => m === dir || m.startsWith(`${dir}/`));

describe('servers feature boundary', () => {
  it.each([
    ['an alias import', "import { a } from '@/features/servers/places';", true],
    ['the feature itself', "import { a } from '@/features/servers';", true],
    ['a type import', "import type { A } from '@/features/servers/api';", true],
    ['a type named in place', "type A = import('@/features/servers/api').A;", true],
    ['a side-effect import', "import '@/features/servers/places';", true],
    ['a relative import', "import { a } from '../servers/places';", true],
    ['a re-export', "export { a } from '@/features/servers/places';", true],
    ['a re-export of all', "export * from '@/features/servers/places';", true],
    ['a lazy import', "const m = () => import('@/features/servers/places');", true],
    ['a neighbour with a longer name', "import { a } from '@/features/serversOther/x';", false],
    ['the shared module of that name', "import { a } from '@shared/servers';", false],
    ['a comment and a string', "// '@/features/servers/places'\nconst s = '@/features/servers/places';", false],
  ])('positive control: %s is judged by the module it names', (_what, source, hit) => {
    for (const file of ['web/src/features/x/a.ts', 'web/src/features/x/a.tsx']) expect(reaches(file, source, SERVERS), file).toBe(hit);
  });

  it('one way in: exactly the listed files outside features/servers import it', () => {
    const files = clientSources();
    expect(files.length, 'fixture check: the scan reads client sources').toBeGreaterThan(50);
    expect(files.filter((f) => !f.startsWith(`${SERVERS}/`) && reaches(f, readSource(f), SERVERS)).sort()).toEqual(IMPORTERS);
  });

  it('one direction: features/servers imports nothing from features/settings', () => {
    const files = clientSources().filter((f) => f.startsWith(`${SERVERS}/`));
    expect(files, 'fixture check: the feature is scanned').toContain(`${SERVERS}/actions.ts`);
    expect(files.filter((f) => reaches(f, readSource(f), SETTINGS))).toEqual([]);
  });
});
