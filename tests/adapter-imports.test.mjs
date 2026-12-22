import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADAPTERS, EXCEPTIONS, adapterImports, compareToExceptions, under } from './adapterImports.mjs';
import { readTree } from './importCycles.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tree = readTree(repoRoot);

// Planted source is a string resolved against the real tree's paths.
const plant = (file, source) => adapterImports(new Map([[file, source]]), tree);

test('the real server tree imports no adapter beyond EXCEPTIONS', () => {
  const { violations, stale } = compareToExceptions(adapterImports(tree), EXCEPTIONS);
  assert.deepEqual(violations, [], 'only server.ts may import an adapter — move the helper both sides need into a plain file under src/');
  assert.deepEqual(stale, [], 'EXCEPTIONS is stale — delete the entries whose import is gone');
  for (const entry of Object.values(ADAPTERS).flat()) {
    assert.ok([...tree.keys()].some(f => under(f, entry)), `ADAPTERS entry ${entry} names no scanned file`);
  }
});

test('a planted import of an adapter is found, with its kind', async (t) => {
  const planted = {
    static: {
      named: "import { a } from './mcp/tools.ts';",
      'multi-line': "import {\n  a,\n  b,\n} from './mcp/tools.ts';",
      'side effect': "import './mcp/tools.ts';",
      'export *': "export * from './mcp/tools.ts';",
      'inline type': "import { type T } from './mcp/tools.ts';",
      'second statement on a line': "const a = 1; import { b } from './mcp/tools.ts';",
    },
    dynamic: {
      'one line': "const m = await import('./mcp/tools.ts');",
      'multi-line': "const m = await import(\n  './mcp/tools.ts'\n);",
      'typeof import()': "let m: typeof import('./mcp/tools.ts');",
    },
    type: {
      named: "import type { T } from './mcp/tools.ts';",
      'multi-line': "import type {\n  A,\n} from './mcp/tools.ts';",
      default: "import type T from './mcp/tools.ts';",
      'export type': "export type { T } from './mcp/tools.ts';",
    },
  };
  for (const [kind, cases] of Object.entries(planted)) {
    for (const [name, source] of Object.entries(cases)) {
      await t.test(`${kind}: ${name}`, () => {
        assert.deepEqual(plant('src/planted.ts', source), [`src/planted.ts -> src/mcp/tools.ts (${kind})`]);
      });
    }
  }
  for (const target of ['src/routes.ts', 'src/routes/errors.ts', 'src/wsHub.ts']) {
    await t.test(`target ${target}`, () => {
      const spec = `./${target.slice('src/'.length)}`;
      assert.deepEqual(plant('src/planted.ts', `import '${spec}';`), [`src/planted.ts -> ${target} (static)`]);
    });
  }
});

test('a planted import from another adapter, shared/ or migrations/ is found', async (t) => {
  const cases = [
    ['src/routes/planted.ts', '../mcp/tools.ts'],
    ['src/mcp/planted.ts', '../wsHub.ts'],
    ['src/wsHub.ts', './routes.ts'],
    ['shared/planted.ts', '../src/mcp/tools.ts'],
    ['migrations/planted.ts', '../src/mcp/tools.ts'],
  ];
  for (const [file, spec] of cases) {
    await t.test(file, () => {
      const found = plant(file, `import '${spec}';`);
      assert.equal(found.length, 1);
      assert.ok(found[0].startsWith(`${file} -> `), found[0]);
    });
  }
});

test('allowed imports are not reported', async (t) => {
  const cases = {
    'server.ts': ['server.ts', "import './src/mcp/tools.ts';\nimport './src/routes.ts';"],
    "an adapter's own files": ['src/routes.ts', "import './routes/errors.ts';"],
    'an adapter importing a plain file': ['src/routes/planted.ts', "import '../httpError.ts';"],
    'a line comment': ['src/planted.ts', "// import './mcp/tools.ts';"],
    'a block comment': ['src/planted.ts', "/*\nimport './mcp/tools.ts';\n*/"],
    'template text': ['src/planted.ts', "const s = `\nimport './mcp/tools.ts';\n`;"],
  };
  for (const [name, [file, source]] of Object.entries(cases)) {
    await t.test(name, () => assert.deepEqual(plant(file, source), []));
  }
});

test('an import the scanner cannot follow throws, naming the file', async (t) => {
  const unreadable = {
    'missing file': "import './missing.ts';",
    'no extension': "import './mcp/tools';",
    '.js spelling': "import './mcp/tools.js';",
    directory: "import './mcp';",
    'parent directory': "import '..';",
    '@shared/': "import '@shared/basics.ts';",
    'absolute path': "import '/src/mcp/tools.ts';",
    'file: URL': "import 'file:///src/mcp/tools.ts';",
    '# subpath': "import '#mcp';",
    'computed import': 'await import(spec);',
    'template literal import': 'await import(`./mcp/tools.ts`);',
    'concatenated import': "await import('./mcp/' + name);",
    'require()': "require('./mcp/tools.ts');",
    'require() on a marked line': "require(spec); // server-imports: external",
  };
  for (const [name, source] of Object.entries(unreadable)) {
    await t.test(name, () => assert.throws(() => plant('src/planted.ts', source), /src\/planted\.ts/));
  }
  await t.test('a computed import marked external is skipped', () => {
    assert.deepEqual(plant('src/planted.ts', 'await import(spec); // server-imports: external'), []);
  });
});

test('an exception allows one importer, target and kind, and an unused one is stale', async (t) => {
  const entry = 'src/a.ts -> src/mcp/tools.ts (type)';
  const exceptions = { [entry]: 'reason' };
  await t.test('the listed import passes', () => {
    assert.deepEqual(compareToExceptions([entry], exceptions), { violations: [], stale: [] });
  });
  const others = {
    importer: 'src/b.ts -> src/mcp/tools.ts (type)',
    target: 'src/a.ts -> src/mcp/server.ts (type)',
    kind: 'src/a.ts -> src/mcp/tools.ts (static)',
  };
  for (const [name, other] of Object.entries(others)) {
    await t.test(`another ${name} is a violation`, () => {
      assert.deepEqual(compareToExceptions([entry, other], exceptions).violations, [other]);
    });
  }
  await t.test('an entry with no import is stale', () => {
    assert.deepEqual(compareToExceptions([], exceptions).stale, [entry]);
  });
});
