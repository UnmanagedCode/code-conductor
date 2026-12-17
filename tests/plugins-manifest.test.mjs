import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { validateManifest, readManifest, claudePluginPaths, MENU_ITEMS_MAX, MENU_LABEL_MAX, MENU_PATH_MAX } from '../src/plugins/manifest.ts';
// Namespace import: validateToolsReport is reached through it, so the file loads before that export exists.
import * as manifestModule from '../src/plugins/manifest.ts';
import { PLUGIN_ICONS } from '../shared/pluginIcons.ts';
import { readFixtureManifest } from './plugin-helpers.mjs';
import { localSystem } from '../src/systems/registry.ts';
import { mkdtemp } from './tmpRegistry.mjs';

// readManifest reads a plugin's checkout THROUGH the project's System — a
// manifest is a file in a project tree. These fixtures are on cc's own machine,
// so they read through the built-in `local` handle (which, under the systems
// gate, is itself the wire protocol).
const sys = () => localSystem();

function base(overrides = {}) {
  return {
    id: 'my-plugin', name: 'My Plugin', version: '1.0.0', pluginApi: 1,
    ...overrides,
  };
}

test('minimal manifest (no backend) validates and normalizes', () => {
  const r = validateManifest(base());
  assert.equal(r.errors, undefined);
  assert.deepEqual(r.manifest, { id: 'my-plugin', name: 'My Plugin', version: '1.0.0', pluginApi: 1 });
});

test('the fixture manifest validates', async () => {
  const r = validateManifest(await readFixtureManifest());
  assert.equal(r.errors, undefined);
  assert.equal(r.manifest.id, 'fake-plugin');
  // The fixture declares "scope": "project" the way code-hub's shipped manifest
  // does, so this whole file's plugin fixtures exercise the tolerate-and-drop
  // path end to end rather than a scope-less manifest.
  assert.equal(r.manifest.mcp.scope, undefined, 'mcp.scope is tolerated on input and dropped at normalization');
  assert.equal(r.manifest.mcp.timeoutMs, 30000);
  assert.equal(r.manifest.frontend.navLabel, 'Fake');
});

test('id rules: shape, charset, length', () => {
  for (const id of ['Bad', '1abc', 'has_underscore', 'a'.repeat(41), '', undefined]) {
    const r = validateManifest(base({ id }));
    assert.ok(r.errors?.some(e => e.includes("'id'")), `id=${id} should be rejected`);
  }
  assert.equal(validateManifest(base({ id: 'a-b-c9' })).errors, undefined);
});

test('required top-level fields', () => {
  assert.ok(validateManifest(base({ name: '' })).errors.some(e => e.includes("'name'")));
  assert.ok(validateManifest(base({ version: 7 })).errors.some(e => e.includes("'version'")));
  assert.ok(validateManifest(base({ pluginApi: '1' })).errors.some(e => e.includes("'pluginApi'")));
});

test('unsupported pluginApi is flagged incompatible, not merely invalid', () => {
  const r = validateManifest(base({ pluginApi: 2 }));
  assert.equal(r.incompatible, true);
  assert.ok(r.errors[0].includes('unsupported pluginApi 2'));
});

test("unknown top-level keys rejected, including the retired 'settings'", () => {
  assert.ok(validateManifest(base({ bogus: 1 })).errors.some(e => e.includes("unknown key 'bogus'")));
  // `settings` was never validated and never read — same treatment as the
  // retired 'scaffolds' key below.
  assert.ok(validateManifest(base({ settings: {} })).errors.some(e => e === "unknown key 'settings'"));
});

test('conventions: contributions-only manifest (no backend) validates and normalizes', () => {
  const conventions = [{ slug: 'vis-check', name: 'Visual check', description: 'verify UX', file: 'conventions/vis.md', scope: 'project' }];
  const r = validateManifest(base({ conventions }));
  assert.equal(r.errors, undefined);
  assert.deepEqual(r.manifest.conventions, conventions);
  assert.equal(r.manifest.backend, undefined);
});

test('conventions: invalid shapes rejected', () => {
  const g = (entry) => validateManifest(base({ conventions: [entry] }));
  assert.ok(g({ slug: 'Bad', name: 'n', description: 'd', file: 'g.md', scope: 'project' }).errors.some(e => e.includes('.slug')));
  assert.ok(g({ slug: 'ok', name: '', description: 'd', file: 'g.md', scope: 'project' }).errors.some(e => e.includes('.name')));
  assert.ok(g({ slug: 'ok', name: 'n', description: '', file: 'g.md', scope: 'project' }).errors.some(e => e.includes('.description')));
  assert.ok(g({ slug: 'ok', name: 'n', description: 'd', file: 'g.txt', scope: 'project' }).errors.some(e => e.includes("must end with '.md'")));
  assert.ok(g({ slug: 'ok', name: 'n', description: 'd', file: '../escape.md', scope: 'project' }).errors.some(e => e.includes("no '..'")));
  assert.ok(g({ slug: 'ok', name: 'n', description: 'd', file: '/abs.md', scope: 'project' }).errors.some(e => e.includes("no '..'")));
  assert.ok(g({ slug: 'ok', name: 'n', description: 'd', file: 'g.md', scope: 'project', bogus: 1 }).errors.some(e => e.includes("unknown key 'conventions[0].bogus'")));
  assert.ok(validateManifest(base({ conventions: [] })).errors.some(e => e.includes('non-empty array')));
  const dup = [{ slug: 's', name: 'n', description: 'd', file: 'a.md', scope: 'project' }, { slug: 's', name: 'n', description: 'd', file: 'b.md', scope: 'project' }];
  assert.ok(validateManifest(base({ conventions: dup })).errors.some(e => e.includes("duplicate convention slug 's'")));
});

test('conventions: scope is required and explicit', () => {
  const mk = (scope) => validateManifest(base({ conventions: [{ slug: 'ok', name: 'n', description: 'd', file: 'g.md', ...(scope !== undefined ? { scope } : {}) }] }));
  // Missing scope → required error (no silent default).
  assert.ok(mk(undefined).errors.some(e => e.includes("'conventions[0].scope' is required")));
  assert.ok(mk('').errors.some(e => e.includes("'conventions[0].scope' is required")));
  // project → valid.
  assert.equal(mk('project').errors, undefined);
  // conductor → valid.
  assert.equal(mk('conductor').errors, undefined);
});

test('conventions: workspace scope rejected as not-yet-supported', () => {
  const mk = (scope) => validateManifest(base({ conventions: [{ slug: 'ok', name: 'n', description: 'd', file: 'g.md', scope }] }));
  assert.ok(mk('workspace').errors.some(e => e === 'scope "workspace" not yet supported (only "project", "conductor" are currently accepted)'));
  // An unrecognised value gets the standard invalid-enum error, not the planned-scope hint.
  const bogus = mk('galaxy');
  assert.ok(bogus.errors.some(e => e.includes("'conventions[0].scope' must be one of: project, conductor")));
  assert.ok(!bogus.errors.some(e => e.includes('not yet supported')));
});

test('conventions: scaffold facet — fragment-only, scaffold-only, both; "at least one" enforced', () => {
  // fragment only (no scaffold facet) — unchanged shape.
  const fragOnly = validateManifest(base({ conventions: [{ slug: 'frag', name: 'n', description: 'd', file: 'conventions/g.md', scope: 'project' }] }));
  assert.equal(fragOnly.errors, undefined);
  assert.equal(fragOnly.manifest.conventions[0].scaffold, undefined);

  // scaffold only (no fragment file) — inline text.
  const scaffoldOnly = validateManifest(base({ conventions: [{ slug: 'sc', name: 'n', description: 'd', scope: 'project', scaffold: { text: 'go build the wrapper' } }] }));
  assert.equal(scaffoldOnly.errors, undefined);
  assert.equal(scaffoldOnly.manifest.conventions[0].file, undefined);
  assert.deepEqual(scaffoldOnly.manifest.conventions[0].scaffold, { text: 'go build the wrapper' });

  // both facets, scaffold via file (mirrors code-playwright's real shape).
  const both = validateManifest(base({ conventions: [{ slug: 'harness', name: 'Harness', description: 'd', file: 'conventions/harness.md', scope: 'project', scaffold: { file: 'scaffold/harness.md' } }] }));
  assert.equal(both.errors, undefined);
  assert.deepEqual(both.manifest.conventions[0], { slug: 'harness', name: 'Harness', description: 'd', file: 'conventions/harness.md', scope: 'project', scaffold: { file: 'scaffold/harness.md' } });
  assert.equal(both.manifest.backend, undefined); // no backend required

  // neither fragment nor scaffold → rejected.
  assert.ok(validateManifest(base({ conventions: [{ slug: 'empty', name: 'n', description: 'd', scope: 'project' }] }))
    .errors.some(e => e.includes("requires at least one of 'file' or 'scaffold'")));
});

test('conventions: scaffold facet invalid shapes rejected', () => {
  const sc = (scaffold) => validateManifest(base({ conventions: [{ slug: 'ok', name: 'n', description: 'd', scope: 'project', scaffold }] }));
  // both text+file
  assert.ok(sc({ text: 't', file: 's.md' }).errors.some(e => e.includes("scaffold' requires exactly one of 'text' or 'file'")));
  // neither
  assert.ok(sc({}).errors.some(e => e.includes("scaffold' requires exactly one of 'text' or 'file'")));
  // empty text
  assert.ok(sc({ text: '   ' }).errors.some(e => e.includes("scaffold.text' must be a non-empty string")));
  // bad file shape
  assert.ok(sc({ file: 's.txt' }).errors.some(e => e.includes("must end with '.md'")));
  assert.ok(sc({ file: '../x.md' }).errors.some(e => e.includes("no '..'")));
  // unknown key in facet
  assert.ok(sc({ text: 't', bogus: 1 }).errors.some(e => e.includes("unknown key 'conventions[0].scaffold.bogus'")));
  // non-object facet
  assert.ok(sc('nope').errors.some(e => e.includes("scaffold' must be an object")));
});

test("scaffolds: the retired top-level 'scaffolds' key is now unknown", () => {
  assert.ok(validateManifest(base({ scaffolds: [{ slug: 's', name: 'n', description: 'd', text: 't' }] }))
    .errors.some(e => e === "unknown key 'scaffolds'"));
});

test('readManifest: missing convention fragment / scaffold file → invalid', async () => {
  const dir = await mkdtemp('manif-frag-');
  try {
    const manifest = base({
      conventions: [{ slug: 'g', name: 'n', description: 'd', file: 'conventions/g.md', scope: 'project', scaffold: { file: 'scaffold/g.md' } }],
    });
    await fs.writeFile(path.join(dir, 'conductor.plugin.json'), JSON.stringify(manifest));
    // Files do not exist yet → invalid, both refs reported.
    let r = await readManifest(sys(), dir);
    assert.ok(r.errors.some(e => e.includes("conventions 'g' file")), 'missing convention fragment is a load error');
    assert.ok(r.errors.some(e => e.includes("conventions 'g' scaffold file")), 'missing scaffold file is a load error');
    // Create them → valid.
    await fs.mkdir(path.join(dir, 'conventions'), { recursive: true });
    await fs.writeFile(path.join(dir, 'conventions', 'g.md'), '## G\n');
    await fs.mkdir(path.join(dir, 'scaffold'), { recursive: true });
    await fs.writeFile(path.join(dir, 'scaffold', 'g.md'), 'do the thing\n');
    r = await readManifest(sys(), dir);
    assert.equal(r.errors, undefined);
    assert.equal(r.manifest.conventions[0].slug, 'g');
    assert.deepEqual(r.manifest.conventions[0].scaffold, { file: 'scaffold/g.md' });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('readManifest: a convention fragment with a malformed skill marker → invalid; a well-formed one loads', async () => {
  const dir = await mkdtemp('manif-skill-');
  try {
    const manifest = base({
      conventions: [{ slug: 'g', name: 'n', description: 'd', file: 'conventions/g.md', scope: 'project', scaffold: { file: 'scaffold/g.md' } }],
    });
    await fs.writeFile(path.join(dir, 'conductor.plugin.json'), JSON.stringify(manifest));
    await fs.mkdir(path.join(dir, 'conventions'), { recursive: true });
    await fs.mkdir(path.join(dir, 'scaffold'), { recursive: true });
    // A scaffold file is never split, so a marker-shaped line there is inert.
    await fs.writeFile(path.join(dir, 'scaffold', 'g.md'), '<!-- cc:skill -->\n');
    for (const [bad, re] of [
      ['## G\n<!-- cc:skill -->\nbody\n', /empty description/],
      ['## G\n<!-- cc:skill:named d -->\nbody\n', /only a core may/],
      ['## G\n<!-- cc:skill d -->\n', /empty skill body/],
    ]) {
      await fs.writeFile(path.join(dir, 'conventions', 'g.md'), bad);
      const r = await readManifest(sys(), dir);
      assert.ok(r.errors?.some(e => e.includes("conventions 'g' file 'conventions/g.md'") && re.test(e)), JSON.stringify(r.errors));
    }
    await fs.writeFile(path.join(dir, 'conventions', 'g.md'), '## G\n<!-- cc:skill d -->\nbody\n');
    const r = await readManifest(sys(), dir);
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// Only a marker PARSE error invalidates a plugin. A fragment that exists but
// cannot be read at load (EACCES, a transient System error) keeps the plugin
// loadable, as before skill parts: its body is skipped at compose time.
test('readManifest: an existing but unreadable convention fragment does not invalidate the plugin', async () => {
  const dir = await mkdtemp('manif-skill-eacces-');
  try {
    await fs.writeFile(path.join(dir, 'conductor.plugin.json'), JSON.stringify(base({
      conventions: [{ slug: 'g', name: 'n', description: 'd', file: 'conventions/g.md', scope: 'project' }],
    })));
    await fs.mkdir(path.join(dir, 'conventions'), { recursive: true });
    await fs.writeFile(path.join(dir, 'conventions', 'g.md'), '## G\n<!-- cc:skill -->\nbody\n');
    const fragment = path.join(dir, 'conventions', 'g.md');
    const real = sys();
    let refused = 0;
    const unreadable = new Proxy(real, {
      get(t, k) {
        if (k === 'readFile') {
          return async (p, ...rest) => {
            if (p === fragment) { refused++; throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), { code: 'EACCES' }); }
            return t.readFile(p, ...rest);
          };
        }
        const v = t[k];
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const r = await readManifest(unreadable, dir);
    assert.ok(refused > 0, 'fixture check: the fragment read was attempted and refused');
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    assert.equal(r.manifest.conventions[0].slug, 'g');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('frontend and mcp require backend', () => {
  const noBackend = base({ frontend: { path: '/' } });
  assert.ok(validateManifest(noBackend).errors.some(e => e.includes("'frontend' requires 'backend'")));
  const noBackendMcp = base({ mcp: { endpoint: '/mcp', tools: [{ name: 't', description: 'd', inputSchema: { type: 'object' } }] } });
  assert.ok(validateManifest(noBackendMcp).errors.some(e => e.includes("'mcp' requires 'backend'")));
});

test('backend validation: start required, readyWhen must compile, healthPath shape', () => {
  assert.ok(validateManifest(base({ backend: {} })).errors.some(e => e.includes("'backend.start'")));
  assert.ok(validateManifest(base({ backend: { start: 'x', readyWhen: '(' } })).errors.some(e => e.includes('not a valid regex')));
  assert.ok(validateManifest(base({ backend: { start: 'x', healthPath: 'health' } })).errors.some(e => e.includes("'backend.healthPath'")));
  assert.equal(validateManifest(base({ backend: { start: 'npm start', healthPath: '/h', readyWhen: 'listening' } })).errors, undefined);
});

test('frontend defaults: path=/, navLabel=name and keepAlive=false', () => {
  const r = validateManifest(base({ backend: { start: 'x' }, frontend: {} }));
  assert.equal(r.errors, undefined);
  assert.deepEqual(r.manifest.frontend, { path: '/', navLabel: 'My Plugin', keepAlive: false });
});

test('frontend.keepAlive: true is accepted and normalized', () => {
  const r = validateManifest(base({ backend: { start: 'x' }, frontend: { keepAlive: true } }));
  assert.equal(r.errors, undefined);
  assert.equal(r.manifest.frontend.keepAlive, true);
});

test('a non-boolean frontend.keepAlive marks the manifest invalid', async (t) => {
  for (const [label, value] of [['the string "true"', 'true'], ['1', 1], ['null', null]]) {
    await t.test(label, () => {
      const r = validateManifest(base({ backend: { start: 'x' }, frontend: { keepAlive: value } }));
      assert.deepEqual(r.errors, ["'frontend.keepAlive' must be a boolean"]);
    });
  }
});

test('frontend.icon: every allow-listed name is accepted and kept', async (t) => {
  for (const name of PLUGIN_ICONS) {
    await t.test(name, () => {
      const r = validateManifest(base({ backend: { start: 'x' }, frontend: { icon: name } }));
      assert.equal(r.errors, undefined);
      assert.equal(r.manifest.frontend.icon, name);
    });
  }
});

test('frontend.icon absent: the normalized frontend has no icon key', () => {
  const r = validateManifest(base({ backend: { start: 'x' }, frontend: {} }));
  assert.equal(Object.hasOwn(r.manifest.frontend, 'icon'), false);
});

const UNKNOWN_ICON_WARNING = `'frontend.icon' "rocket-ship" is not a built-in icon of this cc; the generic plug is shown`;

test('an unknown non-empty frontend.icon loads with a warning and no icon key', () => {
  // Invariant: I9
  const r = validateManifest(base({ backend: { start: 'x' }, frontend: { icon: 'rocket-ship' } }));
  assert.equal(r.errors, undefined);
  assert.equal(Object.hasOwn(r.manifest.frontend, 'icon'), false);
  assert.deepEqual(r.warnings, [UNKNOWN_ICON_WARNING]);
});

test('a non-string, empty or blank frontend.icon is still an error', async (t) => {
  // Invariant: I9
  for (const [label, value] of [['the empty string', ''], ['blanks', '  '], ['42', 42], ['null', null], ['an array', []], ['an object', {}]]) {
    await t.test(label, () => {
      const r = validateManifest(base({ backend: { start: 'x' }, frontend: { icon: value } }));
      assert.deepEqual(r.errors, ["'frontend.icon' must be a non-empty string"]);
    });
  }
});

test('a manifest with no findings has warnings: [] and a known icon adds none', () => {
  // Invariant: I9
  assert.deepEqual(validateManifest(base()).warnings, []);
  assert.deepEqual(validateManifest(base({ backend: { start: 'x' }, frontend: { icon: 'package' } })).warnings, []);
});

test('frontend.category is trimmed and its inner whitespace collapsed', () => {
  // Invariant: I1
  const r = validateManifest(base({ backend: { start: 'x' }, frontend: { category: '  Dev \t  tools ' } }));
  assert.equal(r.errors, undefined);
  assert.equal(r.manifest.frontend.category, 'Dev tools');
});

test('frontend.category absent: the normalized frontend has no category key', () => {
  // Invariant: I1
  const r = validateManifest(base({ backend: { start: 'x' }, frontend: {} }));
  assert.equal(r.errors, undefined);
  assert.equal(Object.hasOwn(r.manifest.frontend, 'category'), false);
});

test('an empty, blank or non-string frontend.category marks the manifest invalid', async (t) => {
  // Invariant: I1
  for (const [label, value] of [['the empty string', ''], ['blanks', '   '], ['42', 42], ['null', null], ['an array', []], ['an object', {}]]) {
    await t.test(label, () => {
      const r = validateManifest(base({ backend: { start: 'x' }, frontend: { category: value } }));
      assert.deepEqual(r.errors, ["'frontend.category' must be a non-empty string"]);
    });
  }
});

test('a top-level category is an unknown key', () => {
  // Invariant: I1
  const r = validateManifest(base({ category: 'Planning' }));
  assert.deepEqual(r.errors, ["unknown key 'category'"]);
});

test('mcp normalization: timeoutMs cap at 120000; scope accepted but dropped', () => {
  const mcp = { endpoint: '/api/mcp', timeoutMs: 999999, tools: [{ name: 't', description: 'd', inputSchema: { type: 'object' } }] };
  const r = validateManifest(base({ backend: { start: 'x' }, mcp }));
  assert.equal(r.errors, undefined);
  assert.equal(r.manifest.mcp.scope, undefined, 'never normalized onto PluginMcp — nothing reads it');
  assert.equal(r.manifest.mcp.timeoutMs, 120000);

  // Shipped manifests declare mcp.scope (code-hub) — it must still validate
  // clean. THIS is the assertion that fails if someone later drops 'scope'
  // from the mcp accepted-key list.
  assert.equal(validateManifest(base({ backend: { start: 'x' }, mcp: { ...mcp, scope: 'project' } })).errors, undefined);
  // And an unrecognised value is tolerated too, precisely because the value is
  // read nowhere — validating it would imply it means something.
  assert.equal(validateManifest(base({ backend: { start: 'x' }, mcp: { ...mcp, scope: 'porject' } })).errors, undefined);
});

test('mcp tools: name shape, duplicates, empty list', () => {
  const backend = { start: 'x' };
  const tool = (name) => ({ name, description: 'd', inputSchema: { type: 'object' } });
  assert.ok(validateManifest(base({ backend, mcp: { endpoint: '/m', tools: [] } })).errors.some(e => e.includes("'mcp.tools'")));
  assert.ok(validateManifest(base({ backend, mcp: { endpoint: '/m', tools: [tool('bad name')] } })).errors.some(e => e.includes('name')));
  assert.ok(validateManifest(base({ backend, mcp: { endpoint: '/m', tools: [tool('a'), tool('a')] } })).errors.some(e => e.includes("duplicate tool name 'a'")));
});

test('inputSchema subset: combinators, nested properties, non-object root rejected', () => {
  const mk = (inputSchema) => base({ backend: { start: 'x' }, mcp: { endpoint: '/m', tools: [{ name: 't', description: 'd', inputSchema }] } });
  assert.ok(validateManifest(mk({ type: 'string' })).errors.some(e => e.includes("must be 'object'")));
  assert.ok(validateManifest(mk({ type: 'object', oneOf: [] })).errors.some(e => e.includes("unsupported 'oneOf'")));
  assert.ok(validateManifest(mk({ type: 'object', properties: { x: { $ref: '#/x' } } })).errors.some(e => e.includes("unsupported '$ref'")));
  assert.ok(validateManifest(mk({ type: 'object', properties: { x: { type: 'object', properties: {} } } })).errors.some(e => e.includes("nested 'properties'")));
  assert.ok(validateManifest(mk({ type: 'object', properties: { x: { type: 'array', items: { type: 'string', minLength: 2 } } } })).errors.some(e => e.includes("items' supports only 'type'")));
});

test('inputSchema subset: boolean additionalProperties accepted and ignored', () => {
  const mk = (inputSchema) => base({ backend: { start: 'x' }, mcp: { endpoint: '/m', tools: [{ name: 't', description: 'd', inputSchema }] } });
  assert.equal(validateManifest(mk({ type: 'object', additionalProperties: false, properties: { x: { type: 'string' } } })).errors, undefined);
  assert.equal(validateManifest(mk({ type: 'object', additionalProperties: true })).errors, undefined);
  assert.ok(validateManifest(mk({ type: 'object', additionalProperties: {} })).errors.some(e => e.includes('additionalProperties')));
});

test('inputSchema subset: full validateArgs vocabulary accepted', () => {
  const schema = {
    type: 'object',
    required: ['a'],
    properties: {
      a: { type: 'string', minLength: 1, maxLength: 5, pattern: '^x' },
      b: { type: 'integer', minimum: 0, maximum: 10 },
      c: { type: ['string', 'null'], enum: ['x', 'y', null] },
      d: { type: 'array', items: { type: 'string' } },
    },
  };
  const r = validateManifest(base({ backend: { start: 'x' }, mcp: { endpoint: '/m', tools: [{ name: 't', description: 'd', inputSchema: schema }] } }));
  assert.equal(r.errors, undefined);
});

// A manifest whose single tool carries `extra` (e.g. {outputSchema}).
const withTool = extra => base({ backend: { start: 'x' }, mcp: { endpoint: '/m', tools: [{ name: 't', description: 'd', inputSchema: { type: 'object' }, ...extra }] } });

test('outputSchema: optional; carried onto the tool when valid, no key when undeclared', () => {
  const schema = { type: 'object', properties: { items: { type: 'array', items: { type: 'string' } } }, required: ['items'], additionalProperties: false };
  const typed = validateManifest(withTool({ outputSchema: schema }));
  assert.equal(typed.errors, undefined);
  assert.deepEqual(typed.manifest.mcp.tools[0].outputSchema, schema);
  const untyped = validateManifest(withTool({}));
  assert.equal(untyped.errors, undefined);
  assert.equal('outputSchema' in untyped.manifest.mcp.tools[0], false);
});

test('audience: omitted normalizes to all; each declared value is kept', () => {
  assert.equal(validateManifest(withTool({})).manifest.mcp.tools[0].audience, 'all');
  for (const audience of ['all', 'conductor', 'worker']) {
    const r = validateManifest(withTool({ audience }));
    assert.equal(r.errors, undefined);
    assert.equal(r.manifest.mcp.tools[0].audience, audience);
  }
});

test('audience: a value outside TOOL_AUDIENCES refuses the plugin', async t => {
  for (const bad of ['admin', 'Conductor', '', 7, null, ['conductor']]) {
    await t.test(JSON.stringify(bad), () => {
      const r = validateManifest(withTool({ audience: bad }));
      assert.deepEqual(r.errors, ["'mcp.tools[0].audience' must be one of: all, conductor, worker"]);
    });
  }
});

test('mcp.tools[]: an unknown key is rejected; every accepted key together validates clean', () => {
  const typo = validateManifest(withTool({ audiance: 'conductor' }));
  assert.deepEqual(typo.errors, ["unknown key 'mcp.tools[0].audiance'"]);
  const schema = { type: 'object', properties: {}, additionalProperties: false };
  const full = validateManifest(withTool({ outputSchema: schema, audience: 'worker' }));
  assert.equal(full.errors, undefined);
});

test('outputSchema: anyOf and nested properties accepted (wider than inputSchema)', () => {
  const schema = {
    type: 'object', additionalProperties: false,
    properties: {
      card: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' } }, required: ['id'] },
      state: { anyOf: [{ type: 'string', enum: ['open', 'done'] }, { type: 'null' }] },
      n: { type: ['integer', 'null'], description: 'a count' },
      v: { const: 1 },
    },
  };
  const r = validateManifest(withTool({ outputSchema: schema }));
  assert.equal(r.errors, undefined, JSON.stringify(r.errors));
  assert.deepEqual(r.manifest.mcp.tools[0].outputSchema, schema);
});

test('outputSchema: rejected outside the subset', async t => {
  const cases = [
    ['$ref', { type: 'object', additionalProperties: false, properties: { a: { $ref: '#/x' } } }],
    ['oneOf', { type: 'object', additionalProperties: false, oneOf: [{ type: 'object', additionalProperties: false }] }],
    ['an unknown keyword', { type: 'object', additionalProperties: false, properties: { a: { type: 'string', pattern: '^x' } } }],
    ['an object without additionalProperties', { type: 'object', properties: { a: { type: 'string' } } }],
    ['a nested object without additionalProperties', { type: 'object', additionalProperties: false, properties: { a: { type: 'object' } } }],
    ['a non-object', 'object'],
    ["root type 'array'", { type: 'array', items: { type: 'string' } }],
    ["root type ['object','null']", { type: ['object', 'null'], additionalProperties: false }],
    ['no root type', { additionalProperties: false, properties: {} }],
    ['non-object properties', { type: 'object', additionalProperties: false, properties: ['a'] }, /properties must be an object/],
  ];
  for (const [name, outputSchema, re] of cases) {
    await t.test(name, () => {
      const r = validateManifest(withTool({ outputSchema }));
      assert.ok(r.errors, `${name}: the manifest is invalid`);
      assert.ok(r.errors.some(e => e.includes('mcp.tools[0].outputSchema') && (!re || re.test(e))), JSON.stringify(r.errors));
    });
  }
});

test('readManifest: absent → null, bad JSON → errors, invalid keeps id for display', async () => {
  const dir = await mkdtemp('manif-');
  try {
    assert.equal(await readManifest(sys(), dir), null);
    await fs.writeFile(path.join(dir, 'conductor.plugin.json'), '{nope');
    assert.ok((await readManifest(sys(), dir)).errors[0].includes('not valid JSON'));
    await fs.writeFile(path.join(dir, 'conductor.plugin.json'), JSON.stringify(base({ name: '' })));
    const r = await readManifest(sys(), dir);
    assert.ok(r.errors.length > 0);
    assert.equal(r.id, 'my-plugin');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── roles ────────────────────────────────────────────────────────────────
test('roles: contributions-only manifest (no backend) validates and normalizes', () => {
  const roles = [
    { slug: 'captain', name: 'Captain', binding: { kind: 'tier', tier: 'powerful' } },
    { slug: 'scribe', name: 'Scribe', binding: { backend: 'claude', model: 'claude-opus-4-8' } },
  ];
  const r = validateManifest(base({ roles }));
  assert.equal(r.errors, undefined);
  assert.deepEqual(r.manifest.roles, roles);
  assert.equal(r.manifest.backend, undefined);
});

test('roles: invalid shapes rejected', () => {
  const g = (entry) => validateManifest(base({ roles: [entry] }));
  assert.ok(g({ slug: 'Bad', name: 'n', binding: { kind: 'tier', tier: 'fast' } }).errors.some(e => e.includes('.slug')));
  assert.ok(g({ slug: 'ok', name: '', binding: { kind: 'tier', tier: 'fast' } }).errors.some(e => e.includes('.name')));
  assert.ok(g({ slug: 'ok', name: 'n' }).errors.some(e => e.includes('.binding')));                          // missing binding
  assert.ok(g({ slug: 'ok', name: 'n', binding: { kind: 'tier', tier: 'nope' } }).errors.some(e => e.includes('.tier')));   // unknown tier
  assert.ok(g({ slug: 'ok', name: 'n', binding: { backend: 'claude', model: 'nope' } }).errors.some(e => e.includes('.model'))); // unknown model
  // Only the identity `claude` backend may be named: every other registry row is
  // user-local (its models exist only in this user's settings).
  assert.ok(g({ slug: 'ok', name: 'n', binding: { backend: 'ollama', model: 'x:cloud' } }).errors.some(e => e.includes('.backend')));
  assert.ok(g({ slug: 'ok', name: 'n', binding: { backend: 'my-proxy', model: 'x:v1' } }).errors.some(e => e.includes('.backend')));
  // …and that holds for the LEGACY key too (a pre-registry manifest naming a
  // user-local backend is still refused).
  assert.ok(g({ slug: 'ok', name: 'n', binding: { kind: 'ollama', model: 'x:cloud' } }).errors.some(e => e.includes('.kind')));
  assert.ok(g({ slug: 'ok', name: 'n', binding: { kind: 'tier', tier: 'fast', extra: 1 } }).errors.some(e => e.includes('.extra'))); // stray key
});

// A manifest lives in a third-party repo we can't migrate, so the pre-registry
// `{kind:'claude',model}` shape is accepted and normalized rather than marking the
// whole plugin invalid on upgrade.
test('roles: a LEGACY {kind:"claude",model} binding is accepted and normalized to {backend}', () => {
  const r = validateManifest(base({ roles: [
    { slug: 'legacy', name: 'Legacy', binding: { kind: 'claude', model: 'claude-opus-4-8' } },
  ] }));
  assert.equal(r.errors, undefined, JSON.stringify(r.errors));
  assert.deepEqual(r.manifest.roles[0].binding, { backend: 'claude', model: 'claude-opus-4-8' },
    'translated on read — downstream only ever sees the current shape');
  // An unknown model under the legacy key still errors, on the legacy key's name.
  const bad = validateManifest(base({ roles: [
    { slug: 'legacy', name: 'Legacy', binding: { kind: 'claude', model: 'claude-retired-9' } },
  ] }));
  assert.ok(bad.errors.some(e => e.includes('.model')));
});

test('roles: duplicate slug within the array rejected', () => {
  const roles = [
    { slug: 'dup', name: 'A', binding: { kind: 'tier', tier: 'fast' } },
    { slug: 'dup', name: 'B', binding: { kind: 'tier', tier: 'fast' } },
  ];
  assert.ok(validateManifest(base({ roles })).errors.some(e => e.includes("duplicate role slug 'dup'")));
});

test('roles: empty array rejected', () => {
  assert.ok(validateManifest(base({ roles: [] })).errors.some(e => e.includes("'roles' must be a non-empty array")));
});

test('claudePlugin: accepted forms normalize and are preserved', () => {
  // `data..v2` / `a..b` contain `..` as a substring but not as a path segment —
  // legitimate, must be accepted.
  for (const v of ['claude', 'adapters/x', '.', 'data..v2', 'a..b/root']) {
    const r = validateManifest(base({ claudePlugin: v }));
    assert.equal(r.errors, undefined, `claudePlugin=${v} should be accepted`);
    assert.equal(r.manifest.claudePlugin, v);
  }
});

test('claudePlugin: surrounding whitespace is trimmed in the normalized value', () => {
  const r = validateManifest(base({ claudePlugin: '  claude  ' }));
  assert.equal(r.errors, undefined);
  assert.equal(r.manifest.claudePlugin, 'claude');
});

test('claudePlugin: absent → key omitted from normalized manifest', () => {
  const r = validateManifest(base());
  assert.equal(r.errors, undefined);
  assert.ok(!('claudePlugin' in r.manifest));
});

test('claudePlugin: bad shapes rejected', () => {
  for (const v of ['/abs/path', '../escape', 'a/../b', 42, '', '   ']) {
    assert.ok(
      validateManifest(base({ claudePlugin: v })).errors?.some(e => e.includes('claudePlugin')),
      `claudePlugin=${JSON.stringify(v)} should be rejected`,
    );
  }
});

test('claudePlugin: skills-only manifest (no backend) validates', () => {
  const r = validateManifest(base({ claudePlugin: 'claude' }));
  assert.equal(r.errors, undefined);
  assert.equal(r.manifest.backend, undefined);
  assert.equal(r.manifest.claudePlugin, 'claude');
});

test('claudePluginPaths: [] when absent, [str] when present', () => {
  assert.deepEqual(claudePluginPaths(validateManifest(base()).manifest), []);
  assert.deepEqual(claudePluginPaths(validateManifest(base({ claudePlugin: 'claude' })).manifest), ['claude']);
});

test('playbooks: contributions-only manifest (no backend) validates; validateManifest attaches no body', () => {
  const playbooks = [{ slug: 'release', file: 'playbooks/release.json' }];
  const r = validateManifest(base({ playbooks }));
  assert.equal(r.errors, undefined);
  assert.deepEqual(r.manifest.playbooks, playbooks);
  assert.equal('body' in r.manifest.playbooks[0], false, 'validateManifest stays pure — only readManifest reads the file');
});

test('playbooks: invalid shapes rejected', () => {
  const errs = (playbooks) => validateManifest(base({ playbooks })).errors ?? [];
  assert.ok(errs([]).includes("'playbooks' must be a non-empty array"));
  assert.ok(errs({ slug: 'x', file: 'x.json' }).includes("'playbooks' must be a non-empty array"));
  assert.ok(errs(['x']).includes("'playbooks[0]' must be an object"));
  assert.ok(errs([{ slug: 'x', file: 'x.json', name: 'X' }]).includes("unknown key 'playbooks[0].name'"),
    'the body owns name/description; the manifest must not restate them');
  assert.ok(errs([{ slug: 'Bad', file: 'x.json' }]).some(e => e.startsWith("'playbooks[0].slug' is required")));
  assert.ok(errs([{ slug: 'a/b', file: 'x.json' }]).some(e => e.startsWith("'playbooks[0].slug' is required")),
    'a slug may not carry the namespace separator');
  assert.ok(errs([{ slug: 'x', file: 'a.json' }, { slug: 'x', file: 'b.json' }]).includes("duplicate playbook slug 'x'"));
  assert.ok(errs([{ slug: 'x' }]).includes("'playbooks[0].file' is required (relative .json path)"));
  assert.ok(errs([{ slug: 'x', file: 'x.md' }]).includes("'playbooks[0].file' must end with '.json'"));
  assert.ok(errs([{ slug: 'x', file: '/abs/x.json' }]).includes("'playbooks[0].file' must be a relative path with no '..' segment"));
  assert.ok(errs([{ slug: 'x', file: '../x.json' }]).includes("'playbooks[0].file' must be a relative path with no '..' segment"));
});

test('readManifest: a missing playbook file → invalid naming slug + file; a present one → body attached verbatim', async () => {
  const dir = await mkdtemp('manif-pb-');
  try {
    const manifest = base({ playbooks: [{ slug: 'release', file: 'playbooks/release.json' }] });
    await fs.writeFile(path.join(dir, 'conductor.plugin.json'), JSON.stringify(manifest));
    let r = await readManifest(sys(), dir);
    assert.deepEqual(r.errors, ["playbooks 'release' file 'playbooks/release.json' not found"]);
    assert.equal(r.id, 'my-plugin', 'the invalid manifest keeps its id for display');
    // Deliberately NOT valid JSON: the manifest reader attaches the body
    // verbatim and leaves parsing to the shared playbook loader.
    const body = '{ not json, but the loader decides that\n';
    await fs.mkdir(path.join(dir, 'playbooks'), { recursive: true });
    await fs.writeFile(path.join(dir, 'playbooks', 'release.json'), body);
    r = await readManifest(sys(), dir);
    assert.equal(r.errors, undefined);
    assert.deepEqual(r.manifest.playbooks, [{ slug: 'release', file: 'playbooks/release.json', body }]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('claudePlugin: a backslash `..` segment is refused, `data..v2` still accepted', () => {
  for (const v of ['..\\x', 'a\\..\\..\\b']) {
    const r = validateManifest(base({ claudePlugin: v }));
    assert.ok(r.errors, `claudePlugin=${v} should be refused`);
  }
  assert.equal(validateManifest(base({ claudePlugin: 'data..v2' })).errors, undefined);
});

// ── menuItems ──────────────────────────────────────────────────────────────

const fe = { backend: { start: 'x' }, frontend: {} };
const item = (over = {}) => ({ label: 'Board', scope: 'project', path: '/board', ...over });
const withItems = (menuItems) => validateManifest(base({ ...fe, menuItems }));
/** The rejection names the offending field and yields no manifest. */
function assertRefused(r, field) {
  assert.equal(r.manifest, undefined);
  assert.ok(r.errors?.some(e => field.test(e)), `an error names ${field}: ${JSON.stringify(r.errors)}`);
}

test('menuItems: valid entries normalize — label trimmed, manifest order and both scopes kept', () => {
  const r = withItems([item({ label: '  Board  ' }), item({ label: 'Diff', scope: 'worktree', path: '/diff' }), item({ label: 'Issues', path: '/issues' })]);
  assert.equal(r.errors, undefined);
  assert.deepEqual(r.manifest.menuItems, [
    { label: 'Board', scope: 'project', path: '/board' },
    { label: 'Diff', scope: 'worktree', path: '/diff' },
    { label: 'Issues', scope: 'project', path: '/issues' },
  ]);
});

test('menuItems: absent → key omitted from the normalized manifest', () => {
  const r = validateManifest(base(fe));
  assert.equal(r.errors, undefined);
  assert.equal('menuItems' in r.manifest, false);
});

test('menuItems: requires frontend', () => {
  const r = validateManifest(base({ backend: { start: 'x' }, menuItems: [item()] }));
  assertRefused(r, /menuItems/);
});

test('menuItems: not an array, an empty array, or more than MENU_ITEMS_MAX entries is refused; exactly MENU_ITEMS_MAX is accepted', async (t) => {
  for (const [name, v] of [['a string', 'x'], ['an object', item()], ['null', null], ['empty', []], ['over the cap', Array.from({ length: MENU_ITEMS_MAX + 1 }, () => item())]]) {
    await t.test(name, () => assertRefused(withItems(v), /menuItems/));
  }
  await t.test('exactly the cap', () => {
    const r = withItems(Array.from({ length: MENU_ITEMS_MAX }, () => item()));
    assert.equal(r.errors, undefined);
    assert.equal(r.manifest.menuItems.length, MENU_ITEMS_MAX);
  });
});

test('menuItems: malformed entries are refused', async (t) => {
  const rows = [
    ['a string entry', 'x'], ['a null entry', null], ['an array entry', []],
    ['an unknown key', item({ icon: 'x' })],
    ['a missing label', { scope: 'project', path: '/a' }],
    ['a missing scope', { label: 'A', path: '/a' }],
    ['a missing path', { label: 'A', scope: 'project' }],
    ['a non-string label', item({ label: 5 })],
    ['a non-string path', item({ path: 5 })],
  ];
  for (const [name, entry] of rows) {
    await t.test(name, () => assertRefused(withItems([item(), entry]), /menuItems\[1\]/));
  }
});

test('menuItems: label — blank or over MENU_LABEL_MAX is refused; exactly MENU_LABEL_MAX is accepted', async (t) => {
  for (const [name, label] of [['empty', ''], ['blank', '   '], ['over the cap', 'a'.repeat(MENU_LABEL_MAX + 1)]]) {
    await t.test(name, () => assertRefused(withItems([item({ label })]), /menuItems\[0\]\.label/));
  }
  await t.test('exactly the cap', () => {
    assert.equal(withItems([item({ label: 'a'.repeat(MENU_LABEL_MAX) })]).errors, undefined);
  });
  await t.test('the cap counts the trimmed label', () => {
    assert.equal(withItems([item({ label: ` ${'a'.repeat(MENU_LABEL_MAX)} ` })]).errors, undefined);
  });
});

test("menuItems: scope must be exactly 'project' or 'worktree'", async (t) => {
  for (const scope of ['workspace', 'Project', '', null]) {
    await t.test(JSON.stringify(scope), () => assertRefused(withItems([item({ scope })]), /menuItems\[0\]\.scope/));
  }
});

test('menuItems: unsafe paths are refused', async (t) => {
  const paths = ['board', '', '//evil.com/x', '/a//b', '/..', '/a/../b', '/./a', '/a/.', 'https://evil.com', 'javascript:alert(1)',
    '/a?x=1', '/a#x', '/%2e%2e/x', '/a%2Fb', '/a\\b', '/a b', '/a\nb', '/' + 'a'.repeat(MENU_PATH_MAX)];
  for (const p of paths) {
    await t.test(JSON.stringify(p), () => assertRefused(withItems([item({ path: p })]), /menuItems\[0\]\.path/));
  }
});

test('menuItems: safe paths are accepted', async (t) => {
  const paths = ['/', '/board', '/board/', '/a.b/c..d', "/x-y_z~!$&'()*+,;=:@", '/' + 'a'.repeat(MENU_PATH_MAX - 1)];
  for (const p of paths) {
    await t.test(JSON.stringify(p).slice(0, 40), () => {
      const r = withItems([item({ path: p })]);
      assert.equal(r.errors, undefined);
      assert.equal(r.manifest.menuItems[0].path, p);
    });
  }
});

test('menuItems: one bad entry invalidates the whole manifest', () => {
  const r = withItems([item(), item({ label: 'B', path: '/b' }), item({ path: '/../x' })]);
  assertRefused(r, /menuItems\[2\]\.path/);
});

// ── handles ────────────────────────────────────────────────────────────────

const be = { backend: { start: 'x' } };
const handle = (over = {}) => ({ kind: 'file', endpoint: '/api/cc-open', ...over });
const handlesErrs = (handles, extra = be) => validateManifest(base({ ...extra, handles })).errors ?? [];

// PINS: a valid `handles` survives normalization as exactly [{kind, endpoint}].
test('handles: a valid declaration survives on the manifest', () => {
  const r = validateManifest(base({ ...be, handles: [handle()] }));
  assert.equal(r.errors, undefined);
  assert.deepEqual(r.manifest.handles, [{ kind: 'file', endpoint: '/api/cc-open' }]);
});

// PINS: absent `handles` leaves the key off the normalized manifest.
test('handles: absent → key omitted', () => {
  assert.equal('handles' in validateManifest(base(be)).manifest, false);
});

// PINS: a kind cc's registry does not list makes the plugin invalid — a plugin cannot invent a kind.
test('handles: an unknown kind is refused, naming the registry', () => {
  for (const kind of ['folder', 'File', '', 5, undefined, 'hasOwnProperty']) {
    const r = validateManifest(base({ ...be, handles: [handle({ kind })] }));
    assert.equal(r.manifest, undefined, String(kind));
    assert.ok(r.errors.includes("'handles[0].kind' must be one of: file"), JSON.stringify(r.errors));
  }
});

// PINS: each documented refusal, one row per error.
test('handles: bad shapes are refused with their documented errors', () => {
  for (const v of ['x', null, {}, []]) assert.ok(handlesErrs(v).includes("'handles' must be a non-empty array"), JSON.stringify(v));
  assert.ok(handlesErrs([handle()], {}).includes("'handles' requires 'backend'"));
  for (const v of ['x', null, []]) assert.ok(handlesErrs([handle(), v]).includes("'handles[1]' must be an object"), JSON.stringify(v));
  assert.ok(handlesErrs([handle({ label: 'x' })]).includes("unknown key 'handles[0].label'"));
  assert.ok(handlesErrs([handle(), handle({ endpoint: '/other' })]).includes("duplicate handles kind 'file'"));
  assert.ok(!handlesErrs([handle()]).some(e => e.startsWith('duplicate')));
});

// PINS: the endpoint follows the menuItems path rule, under its own label.
test('handles: endpoint must be a safe /-led backend path', async (t) => {
  for (const endpoint of ['api', '', '//evil.com/x', '/a//b', '/..', '/a/./b', '/a?x=1', '/a#x', '/a%2Fb', '/a b', 'https://x', 5, undefined, '/' + 'a'.repeat(MENU_PATH_MAX)]) {
    await t.test(JSON.stringify(endpoint)?.slice(0, 40) ?? 'undefined', () => {
      const errs = handlesErrs([handle({ endpoint })]);
      assert.ok(errs.some(e => e.startsWith("'handles[0].endpoint' must be a '/'-led path on the backend")), JSON.stringify(errs));
    });
  }
  for (const endpoint of ['/', '/api/cc-open', '/' + 'a'.repeat(MENU_PATH_MAX - 1)]) {
    assert.deepEqual(handlesErrs([handle({ endpoint })]), [], endpoint);
  }
});

const member = (over = {}) => ({
  name: 'connect', description: 'Connect to a thing.',
  inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
  outputSchema: { type: 'object', properties: { page: { type: 'string' } }, required: ['page'], additionalProperties: false }, ...over,
});
const rc = (over = {}, members = [member()]) => ({ runCode: { module: 'run-code/index.mjs', members, ...over } });
const rcErrs = (v) => validateManifest(base(v)).errors ?? [];

// PINS: a valid runCode normalizes to exactly {module, members[name, description, inputSchema, outputSchema?]}, trimmed, backend-free.
test('runCode: a valid declaration is preserved (module trimmed), needs no backend', () => {
  for (const mod of ['run-code/index.mjs', 'mod.js', 'data..v2/x.mjs']) {
    const r = validateManifest(base(rc({ module: mod })));
    assert.equal(r.errors, undefined, mod);
    assert.deepEqual(r.manifest.runCode, { module: mod, members: [member()] });
  }
  assert.equal(validateManifest(base(rc({ module: '  a/b.mjs  ' }))).manifest.runCode.module, 'a/b.mjs');
});

// PINS: absent runCode leaves the key off the normalized manifest.
test('runCode: absent → key omitted', () => {
  assert.ok(!('runCode' in validateManifest(base()).manifest));
});

// PINS: each refusal names its path (one case per error family).
test('runCode: bad shapes are rejected with an error naming the path', () => {
  for (const v of ['x', 5, null, []]) assert.ok(rcErrs({ runCode: v }).includes("'runCode' must be an object"), JSON.stringify(v));
  assert.ok(rcErrs({ runCode: { module: 'a.mjs', members: [member()], extra: 1 } }).includes("unknown key 'runCode.extra'"));
  assert.ok(rcErrs(rc({}, [member({ examples: [] })])).includes("unknown key 'runCode.members[0].examples'"));
  for (const v of ['', '   ', 42]) assert.ok(rcErrs(rc({ module: v })).includes("'runCode.module' must be a non-empty relative path"), JSON.stringify(v));
  for (const v of ['/abs/x.mjs', '../x.mjs', 'a/../x.mjs']) assert.ok(rcErrs(rc({ module: v })).includes("'runCode.module' must be a relative path with no '..' segment"), v);
  for (const v of ['x.ts', 'x', 'x.mjs.txt', 'dir/']) assert.ok(rcErrs(rc({ module: v })).includes("'runCode.module' must end with '.mjs' or '.js'"), v);
  assert.ok(rcErrs({ runCode: { members: [member()] } }).some(e => e.startsWith("'runCode.module' is required")));
  for (const m of [undefined, [], 'x']) assert.ok(rcErrs(rc({ members: m })).includes("'runCode.members' is required (non-empty array)"), JSON.stringify(m));
  assert.ok(rcErrs(rc({}, ['x'])).includes("'runCode.members[0]' must be an object"));
  for (const name of [undefined, '', '1x', 'a-b', 'then', 5]) {
    assert.ok(rcErrs(rc({}, [member({ name })])).some(e => e.startsWith("'runCode.members[0].name' is required and must match ^[A-Za-z_][A-Za-z0-9_]*$")), String(name));
  }
  assert.ok(rcErrs(rc({}, [member(), member()])).includes("duplicate runCode member 'connect'"));
  for (const d of [undefined, '', '  ', 5]) assert.ok(rcErrs(rc({}, [member({ description: d })])).includes("'runCode.members[0].description' is required (non-empty string)"), String(d));
  assert.ok(rcErrs(rc({}, [member({ returns: 'x' })])).includes("unknown key 'runCode.members[0].returns'"));
  for (const s of [undefined, 'x', [], null]) assert.ok(rcErrs(rc({}, [member({ inputSchema: s })])).includes("'runCode.members[0].inputSchema' is required (object)"), JSON.stringify(s));
});

// PINS: the member's inputSchema obeys the mcp tool inputSchema subset, reported under its own label.
test('runCode: an inputSchema outside the supported subset is refused under the member label', () => {
  const errs = rcErrs(rc({}, [member({ inputSchema: { type: 'object', properties: { a: { type: 'string', oneOf: [] } } } })]));
  assert.ok(errs.some(e => e.includes('runCode.members[0].inputSchema')), JSON.stringify(errs));
});

// PINS: outputSchema follows the mcp tool rule — optional, strict output subset, root type object.
test('runCode: outputSchema is optional; a bad one is refused under the member label like a tool\'s', () => {
  const { outputSchema: _o, ...noOut } = member();
  const r = validateManifest(base(rc({}, [noOut])));
  assert.equal(r.errors, undefined);
  assert.ok(!('outputSchema' in r.manifest.runCode.members[0]));
  assert.ok(rcErrs(rc({}, [member({ outputSchema: { type: 'string' } })])).includes("'runCode.members[0].outputSchema.type' must be 'object'"));
  assert.ok(rcErrs(rc({}, [member({ outputSchema: 'x' })])).some(e => e.startsWith("'runCode.members[0].outputSchema'")));
});

// PINS: the retired key is just an unknown key.
test('runCodeModule is an unknown key', () => {
  assert.ok(rcErrs({ runCodeModule: 'run-code/index.mjs' }).includes("unknown key 'runCodeModule'"));
});

// PINS: no namespace member is reserved — an mcp tool named `import` is valid; one named like a
// member of the SAME plugin is a collision, refused at load (not shadowed).
test('runCode: an mcp tool named `import` is valid; a member named like one of the plugin\'s own tools is invalid', () => {
  const mcp = (name) => ({
    backend: { start: 'node server.mjs' },
    mcp: { endpoint: '/mcp', tools: [{ name, description: 'd', inputSchema: { type: 'object' } }] },
  });
  assert.equal(validateManifest(base(mcp('import'))).errors, undefined);
  const ok = validateManifest(base({ ...mcp('other'), ...rc() }));
  assert.equal(ok.errors, undefined);
  const bad = validateManifest(base({ ...mcp('connect'), ...rc() }));
  assert.ok(bad.errors?.includes("'runCode.members[0].name' 'connect' is also an mcp tool of this plugin"), JSON.stringify(bad.errors));
});

// PINS: the module file's existence is checked at readManifest; present loads.
test('runCode: a manifest whose module file is missing is invalid at readManifest; present loads', async () => {
  const dir = await mkdtemp('cc-rcm-');
  await fs.writeFile(path.join(dir, 'conductor.plugin.json'), JSON.stringify(base(rc())));
  let r = await readManifest(sys(), dir);
  assert.deepEqual(r.errors, ["runCode.module 'run-code/index.mjs' not found"]);
  await fs.mkdir(path.join(dir, 'run-code'));
  await fs.writeFile(path.join(dir, 'run-code', 'index.mjs'), 'export default () => 1;');
  r = await readManifest(sys(), dir);
  assert.equal(r.errors, undefined);
  assert.equal(r.manifest.runCode.module, 'run-code/index.mjs');
});

// PINS: a member named like an Object.prototype own property is refused with an error naming the path.
test('runCode: a member named after an Object.prototype property is invalid', () => {
  for (const name of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', 'isPrototypeOf']) {
    assert.ok(rcErrs(rc({}, [member({ name })])).some(e => e.startsWith("'runCode.members[0].name'")), name);
  }
  assert.equal(validateManifest(base(rc({}, [member({ name: 'tostring' })]))).errors, undefined);
});

// PINS: an inputSchema `pattern` that does not compile makes the manifest invalid, for a member and for an mcp tool, naming the property path.
test('inputSchema: an uncompilable pattern is refused under the property path (member and tool)', () => {
  const bad = { type: 'object', properties: { a: { type: 'string', pattern: '(' } } };
  const m = rcErrs(rc({}, [member({ inputSchema: bad })]));
  assert.ok(m.some(e => e.startsWith("'runCode.members[0].inputSchema.properties.a.pattern'")), JSON.stringify(m));
  const t = validateManifest(base({ backend: { start: 'x' }, mcp: { endpoint: '/m', tools: [{ name: 't', description: 'd', inputSchema: bad }] } })).errors ?? [];
  assert.ok(t.some(e => e.startsWith("'mcp.tools[0].inputSchema.properties.a.pattern'")), JSON.stringify(t));
});

// ── Dynamic tools: mcp.toolsEndpoint and the backend's tools report ──────────

const dynMcp = (extra = {}) => ({ endpoint: '/api/mcp', toolsEndpoint: '/tools', ...extra });
const dynErrs = (mcp) => validateManifest(base({ backend: { start: 'x' }, mcp })).errors ?? [];

// PINS: a toolsEndpoint-only mcp is the dynamic opt-in form; it normalizes with toolsEndpoint and no `tools` key.
test('mcp.toolsEndpoint alone validates; the normalized mcp carries it and no tools key', () => {
  const r = validateManifest(base({ backend: { start: 'x' }, mcp: dynMcp({ timeoutMs: 500 }) }));
  assert.equal(r.errors, undefined, JSON.stringify(r.errors));
  assert.deepEqual(r.manifest.mcp, { endpoint: '/api/mcp', timeoutMs: 500, toolsEndpoint: '/tools' });
  assert.equal('tools' in r.manifest.mcp, false);
});

// PINS: static tools and toolsEndpoint are mutually exclusive.
test('mcp.tools together with mcp.toolsEndpoint is invalid', () => {
  const errs = dynErrs(dynMcp({ tools: [{ name: 't', description: 'd', inputSchema: { type: 'object' } }] }));
  assert.ok(errs.includes("'mcp.tools' and 'mcp.toolsEndpoint' are mutually exclusive — declare one"), JSON.stringify(errs));
});

// PINS: an mcp with neither tools nor toolsEndpoint is invalid, naming both forms.
test('mcp with neither tools nor toolsEndpoint is invalid', () => {
  const errs = dynErrs({ endpoint: '/api/mcp' });
  assert.ok(errs.includes("'mcp' needs exactly one of 'tools' (static) or 'toolsEndpoint' (reported by the backend)"), JSON.stringify(errs));
});

// PINS: toolsEndpoint follows the plugin path rule (the handles[].endpoint rule).
test('mcp.toolsEndpoint must be a plugin path', async t => {
  for (const bad of ['tools', '/a/../b', '/a?b', '', 7]) {
    await t.test(JSON.stringify(bad), () => {
      const errs = dynErrs(dynMcp({ toolsEndpoint: bad }));
      assert.ok(errs.some(e => e.startsWith("'mcp.toolsEndpoint' must be a '/'-led path on the backend")), JSON.stringify(errs));
    });
  }
});

// PINS: the static form is unchanged — no toolsEndpoint key, and an empty static list is still refused with the same message.
test('static mcp.tools is unchanged: no toolsEndpoint key, and an empty list is still refused', async () => {
  const r = validateManifest(await readFixtureManifest());
  assert.deepEqual(Object.keys(r.manifest.mcp).sort(), ['endpoint', 'timeoutMs', 'tools']);
  const errs = dynErrs({ endpoint: '/m', tools: [] });
  assert.ok(errs.includes("'mcp.tools' is required (non-empty array)"), JSON.stringify(errs));
});

const goodTool = (extra = {}) => ({ name: 't', description: 'd', inputSchema: { type: 'object' }, ...extra });

// PINS: a report is held to every rule a static mcp.tools[] entry is, plus the runCode-member collision.
test('validateToolsReport refuses what a static tool list refuses, and a runCode collision', async t => {
  const OUT = { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: false };
  const cases = [
    ['a non-object body', [], /tools report must be a JSON object/],
    ['null body', null, /tools report must be a JSON object/],
    ['tools not an array', { tools: {} }, /'tools' is required \(array\)/],
    ['an extra top-level key', { tools: [], more: 1 }, /unknown key 'more'/],
    ['a bad name', { tools: [goodTool({ name: 'bad name' })] }, /'tools\[0\]\.name'/],
    ['a duplicate name', { tools: [goodTool(), goodTool()] }, /duplicate tool name 't'/],
    ['an empty description', { tools: [goodTool({ description: ' ' })] }, /'tools\[0\]\.description'/],
    ['an inputSchema using oneOf', { tools: [goodTool({ inputSchema: { type: 'object', oneOf: [] } })] }, /'tools\[0\]\.inputSchema' uses unsupported 'oneOf'/],
    ['an outputSchema with a non-object root', { tools: [goodTool({ outputSchema: { type: 'array', items: { type: 'string' } } })] }, /'tools\[0\]\.outputSchema/],
    ['an outputSchema without additionalProperties', { tools: [goodTool({ outputSchema: { type: 'object', properties: {} } })] }, /'tools\[0\]\.outputSchema'/],
    ['a bad audience', { tools: [goodTool({ audience: 'everyone' })] }, /'tools\[0\]\.audience' must be one of/],
    ['an unknown tool key', { tools: [goodTool({ extra: 1 })] }, /unknown key 'tools\[0\]\.extra'/],
    ['a runCode member collision', { tools: [goodTool({ name: 'shared' })] }, /'tools\[0\]\.name' 'shared' is also a runCode member of this plugin/],
  ];
  for (const [name, body, re] of cases) {
    await t.test(name, () => {
      const r = manifestModule.validateToolsReport(body, ['shared']);
      assert.ok(r.errors, `${name}: refused`);
      assert.equal(r.tools, undefined);
      assert.ok(r.errors.some(e => re.test(e)), JSON.stringify(r.errors));
    });
  }
  await t.test('a valid typed tool passes alongside', () => {
    const r = manifestModule.validateToolsReport({ tools: [goodTool({ outputSchema: OUT })] }, ['shared']);
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    assert.deepEqual(r.tools[0].outputSchema, OUT);
  });
});

// PINS: an empty report is valid (the empty-set decision), and an omitted audience normalizes to `all`.
test('validateToolsReport: an empty set is valid; an omitted audience normalizes to all', () => {
  assert.deepEqual(manifestModule.validateToolsReport({ tools: [] }, []), { tools: [] });
  const r = manifestModule.validateToolsReport({ tools: [goodTool(), goodTool({ name: 'c', audience: 'conductor' })] }, []);
  assert.deepEqual(r.tools.map(t => t.audience), ['all', 'conductor']);
});

// PINS: with a dynamic manifest the manifest-time runCode collision check has no static names, so a member named anything validates.
test('runCode members validate against a dynamic mcp (no static names to collide with)', () => {
  const r = validateManifest(base({
    backend: { start: 'x' }, mcp: dynMcp(),
    runCode: { module: 'rc.mjs', members: [{ name: 'echo', description: 'd', inputSchema: { type: 'object' } }] },
  }));
  assert.equal(r.errors, undefined, JSON.stringify(r.errors));
});
