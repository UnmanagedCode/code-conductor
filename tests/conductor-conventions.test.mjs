// Tests for conductor conventions: compose (core + enabled + footer),
// global selection state, custom-convention CRUD, the composed role prompt,
// the REST surface, and the list_conductor_conventions MCP tool.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootServer, api, freshProjectsRoot, rmrf, registerLocalProject} from './helpers.mjs';
import {
  SEED_CONVENTIONS, getCatalog, getSelection, setSelection,
  addCustomConvention, deleteCustomConvention, composeConduct, composeCurrentConduct,
  setPluginConductorConventionsProvider, composeConductParts,
} from '../src/conductorConventions.ts';
import { composeWorkspaceParts, SEED_CONVENTIONS as WORKSPACE_SEEDS } from '../src/workspaceConventions.ts';
import { splitSkillPart } from '../shared/skillPart.ts';
import { loadPlaybooks, SEED_PLAYBOOK_IDS } from '../src/playbooks.ts';

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCENARIO = path.join(__dirname, 'fixtures', 'scenario-instance.json');

let ctx, baseUrl, instances, home, projectsRoot;

before(async () => { ctx = await bootServer({ scenarioPath: SCENARIO }); ({ baseUrl, instances } = ctx); });
after(async () => { await ctx.close(); });
beforeEach(async () => {
  const r = await freshProjectsRoot();
  home = r.home; projectsRoot = r.projectsRoot;
  ctx.projectsRoot = r.projectsRoot; ctx.claudeProjectsRoot = r.claudeProjectsRoot;
});
afterEach(async () => {
  await instances.shutdown();
  instances._idleSubscribers?.clear();
  await rmrf(home);
});

// ── Catalog + compose (unit) ─────────────────────────────────────────────────

test('SEED_CONVENTIONS has 9 built-in conventions with metadata (no inline body)', () => {
  assert.equal(SEED_CONVENTIONS.length, 9);
  for (const m of SEED_CONVENTIONS) {
    assert.ok(m.slug && m.name && m.description);
    assert.equal(m.body, undefined);
  }
});

test('getCatalog loads bodies from conventions/conductor/*.md, builtin:true', async () => {
  const cat = await getCatalog();
  assert.equal(cat.length, 9);
  for (const m of cat) {
    assert.equal(m.builtin, true);
    assert.ok(m.body && m.body.startsWith('## '), `${m.slug} has a heading body`);
  }
});

test('composeConduct(all) = core + all convention bodies + footer', async () => {
  const all = SEED_CONVENTIONS.map(m => m.slug);
  const doc = await composeConduct(all);
  assert.ok(doc.startsWith('# Conductor role'), 'core first');
  assert.match(doc, /## MCP toolbelt/, 'core section');
  assert.match(doc, /## Canonical workflow/);
  assert.match(doc, /## Worker lifecycle/);
  assert.match(doc, /generated from `conventions\/conductor\/core\.md`/, 'footer last');
});

// Invariant: the call-form instruction has exactly one home, the toolbelt.
test('the call-name rule is stated once, inside the MCP toolbelt section', async () => {
  const RULE = '`mcp__code-conductor__<name>`';
  const doc = await composeConduct(SEED_CONVENTIONS.map(m => m.slug));
  assert.equal(doc.split(RULE).length - 1, 1, 'stated exactly once in the composed doc');
  const start = doc.indexOf('## MCP toolbelt');
  const end = doc.indexOf('\n## ', start + 1);
  const at = doc.indexOf(RULE);
  assert.ok(start >= 0 && at > start && (end < 0 || at < end), 'inside the MCP toolbelt section');

  const dir = path.join(__dirname, '..', 'conventions', 'conductor');
  const homes = [];
  for (const f of (await fs.readdir(dir)).filter(f => f.endsWith('.md'))) {
    if ((await fs.readFile(path.join(dir, f), 'utf8')).includes(RULE)) homes.push(f);
  }
  assert.deepEqual(homes, ['core.md'], 'only core.md carries it');
});

// Invariant: pins the Model-choice bullet's conditioned wording — not the
// property across the whole doc.
test('Model choice conditions the tier on the stage not pinning model', async () => {
  const doc = await composeConduct(SEED_CONVENTIONS.map(m => m.slug));
  const line = doc.split('\n').find(l => l.startsWith('- **Model choice.**'));
  assert.ok(line, 'the Model choice bullet is composed');
  assert.doesNotMatch(line, /^- \*\*Model choice\.\*\* Pass /);
  assert.ok(line.includes('Omit `model` where the stage pins it'), 'pinned model is omitted');
});

// Invariant: every composed spawn_instance example that passes `model` names a
// playbook stage that does not pin `model` — a literal example copied into a
// pinned stage is the ARG_PIN_CONFLICT the Model-choice bullet guards against.
test('every spawn_instance example passing model names a stage that leaves model unpinned', async () => {
  const doc = await composeConduct(SEED_CONVENTIONS.map(m => m.slug));
  const { playbooks } = await loadPlaybooks();
  const examples = [...doc.matchAll(/spawn_instance\(\{([^}]*)\}\)/g)].map(m => m[1])
    .filter(args => /\bmodel\s*:/.test(args));
  assert.ok(examples.length > 0, 'at least one example passes model (non-vacuity)');
  for (const args of examples) {
    const pb = playbooks.get(args.match(/\bplaybook\s*:\s*'([^']+)'/)?.[1]);
    const stage = pb?.stages[args.match(/\bstage\s*:\s*'([^']+)'/)?.[1]];
    assert.ok(stage, `names a loaded playbook stage: ${args}`);
    const policy = stage.tools.spawn_instance;
    assert.ok(!(typeof policy === 'object' && 'model' in policy.pin), `stage leaves model unpinned: ${args}`);
  }
});

test('composeConduct([]) = core + footer only (no convention headings)', async () => {
  const doc = await composeConduct([]);
  assert.ok(doc.startsWith('# Conductor role'));
  assert.doesNotMatch(doc, /## Canonical workflow/);
  assert.match(doc, /## Talking to the user/, 'core-hoisted section');
  assert.match(doc, /generated from `conventions\/conductor\/core\.md`/);
});

// ── The generated playbook listing ───────────────────────────────────────────
//
// The listing is GENERATED from the definitions, never hand-written alongside
// them. These are the only guard on its CONTENT — elsewhere it is checked for
// presence and position only — so a broken prompt section fails silently in the
// product.

test('the composed prompt lists every built-in playbook by id and description', async () => {
  const { playbooks } = await loadPlaybooks();
  // Bound to the code-owned list, not a hardcoded count: the built-in set is
  // expected to change, and a literal here would just have to be edited again.
  assert.ok(playbooks.size >= SEED_PLAYBOOK_IDS.length, 'fixture guard: built-ins must have loaded');
  const doc = await composeConduct(['playbooks']);
  for (const pb of playbooks.values()) {
    // The id AND its own description — a listing carrying ids alone would leave
    // the conductor unable to choose between them without a second call.
    assert.match(doc, new RegExp(`\`${pb.id}\` — ${escapeRe(pb.description)}`),
      `${pb.id} must appear with its description`);
  }
  assert.match(doc, /describe_playbook/, 'and must point at where the graph lives');
  // The graph itself must NOT be in the prompt — that is what the tool is for.
  assert.doesNotMatch(doc, /entryStages|"require"|transitions/);
});

test('a newly authored playbook reaches the prompt with no second edit', async () => {
  const before = await composeConduct(['playbooks']);
  assert.doesNotMatch(before, /house-flow/);

  const dir = path.join(projectsRoot, '.code-conductor', 'playbooks');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'house-flow.json'), JSON.stringify({
    id: 'house-flow', name: 'House flow', description: 'the house way of working',
    entryStages: ['go'], stages: { go: { tools: { spawn_instance: 'allow' } } }, transitions: [],
  }));

  const after = await composeConduct(['playbooks']);
  assert.match(after, /`house-flow` — the house way of working/,
    'the listing follows the definitions; nothing here is hand-maintained');
});

// The listing is a CATALOG of what exists, not a rendering of any one graph. A
// stage `description` is per-session prompt cost for a playbook the conductor
// may never drive; it belongs to the preferred playbook's own convention.
test('a per-stage description never reaches the composed prompt listing', async () => {
  const sentinel = 'ZZQX-per-stage-sentinel-never-in-the-prompt-ZZQX';
  const dir = path.join(projectsRoot, '.code-conductor', 'playbooks');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'sentinel-flow.json'), JSON.stringify({
    id: 'sentinel-flow', name: 'Sentinel flow', description: 'the top-level catalog line',
    entryStages: ['go'],
    stages: { go: { description: sentinel, tools: { spawn_instance: 'allow' } } },
    transitions: [],
  }));

  const doc = await composeConduct(['playbooks']);
  // Guard: the playbook DID load, so the absence below is a real exclusion and
  // not just a definition that never made it into the listing at all.
  assert.match(doc, /`sentinel-flow` — the top-level catalog line/,
    'fixture guard: the playbook must be in the listing');
  assert.equal(doc.includes(sentinel), false,
    'per-stage descriptions are recurring prompt cost — they stay out of the catalog listing');
});

test('the listing is absent when the playbooks convention is off', async () => {
  const doc = await composeConduct(['canonical-workflow']);
  assert.doesNotMatch(doc, /Available playbooks/,
    'a session with the convention off must not pay for the listing');
});

// ── Selection (unit) ─────────────────────────────────────────────────────────

test('default selection = all built-in slugs (store absent)', async () => {
  const sel = await getSelection();
  assert.deepEqual([...sel].sort(), SEED_CONVENTIONS.map(m => m.slug).sort());
});

test('setSelection persists; composeCurrentConduct honours it', async () => {
  await setSelection(['canonical-workflow']);
  assert.deepEqual(await getSelection(), ['canonical-workflow']);
  const doc = await composeCurrentConduct();
  assert.match(doc, /## Canonical workflow/);
  assert.doesNotMatch(doc, /## Worker lifecycle/);
});

test('setSelection with an unknown slug → 400', async () => {
  await assert.rejects(() => setSelection(['nope']), e => { assert.equal(e.statusCode, 400); return true; });
});

// ── Custom convention CRUD (unit) ────────────────────────────────────────────

test('addCustomConvention appears in catalog; enabling it composes its body', async () => {
  await addCustomConvention({ slug: 'house-style', name: 'House style', description: 'd', body: '## House style\n- be nice' });
  const cat = await getCatalog();
  assert.equal(cat.length, 10);
  assert.equal(cat.find(c => c.slug === 'house-style').builtin, false);
  await setSelection(['house-style']);
  const doc = await composeCurrentConduct();
  assert.match(doc, /## House style/);
});

test('deleteCustomConvention drops the slug from the enabled selection', async () => {
  await addCustomConvention({ slug: 'temp-mod', name: 'Temp', description: 'd', body: '## Temp' });
  await setSelection(['canonical-workflow', 'temp-mod']);
  await deleteCustomConvention('temp-mod');
  assert.deepEqual(await getSelection(), ['canonical-workflow']);
  assert.ok(!(await getCatalog()).some(c => c.slug === 'temp-mod'));
});

// ── Composed doc reflects selection (delivered as .conduct/CONVENTIONS.md) ────

test('PUT selection changes what composeCurrentConduct() produces; no file is written', async () => {
  await api(baseUrl, 'POST', '/api/projects/.conduct/ensure');
  // Default: all conventions present in the composed doc.
  assert.match(await composeCurrentConduct(), /## Worker lifecycle/);

  const r = await api(baseUrl, 'PUT', '/api/settings/conventions/conductor/selection', {
    enabled: ['canonical-workflow'],
  });
  assert.equal(r.status, 200);
  const content = await composeCurrentConduct();
  assert.match(content, /## Canonical workflow/);
  assert.doesNotMatch(content, /## Worker lifecycle/);
  // Core + footer always present.
  assert.ok(content.startsWith('# Conductor role'));
  assert.match(content, /generated from `conventions\/conductor\/core\.md`/);

  // A selection change only mutates the convention store — delivery happens at
  // spawn (src/routes.ts has nothing to regenerate here), so the doc itself is
  // still absent. Kills a mutant that writes it from the PUT handler, which
  // would put a second writer on the file the pre-spawn materializer owns.
  await assert.rejects(fs.stat(path.join(projectsRoot, '.conduct', 'CONVENTIONS.md')),
    'PUT selection must not write the role doc');
});

// ── REST API ───────────────────────────────────────────────────────────────

test('GET /api/settings/conventions/conductor returns core + 9 conventions + enabled', async () => {
  const r = await api(baseUrl, 'GET', '/api/settings/conventions/conductor');
  assert.equal(r.status, 200);
  assert.ok(r.body.core && r.body.core.name);
  assert.equal(r.body.conventions.length, 9);
  assert.equal(r.body.enabled.length, 9); // default all-on
  for (const m of r.body.conventions) assert.equal(m.builtin, true);
});

test('POST creates a custom convention (201); PUT /:slug updates; DELETE removes', async () => {
  const add = await api(baseUrl, 'POST', '/api/settings/conventions/conductor', {
    slug: 'rest-mod', name: 'REST mod', description: 'via REST', body: '## REST mod',
  });
  assert.equal(add.status, 201);
  assert.equal(add.body.convention.slug, 'rest-mod');
  assert.equal(add.body.convention.builtin, false);

  const upd = await api(baseUrl, 'PUT', '/api/settings/conventions/conductor/rest-mod', {
    name: 'REST mod v2', description: 'updated',
  });
  assert.equal(upd.status, 200);
  assert.equal(upd.body.convention.name, 'REST mod v2');

  const del = await api(baseUrl, 'DELETE', '/api/settings/conventions/conductor/rest-mod');
  assert.equal(del.status, 200);
  const list = await api(baseUrl, 'GET', '/api/settings/conventions/conductor');
  assert.ok(!list.body.conventions.find(m => m.slug === 'rest-mod'));
});

test('PUT/DELETE a built-in convention → 400; PUT selection with unknown slug → 400', async () => {
  const put = await api(baseUrl, 'PUT', '/api/settings/conventions/conductor/canonical-workflow', { name: 'X' });
  assert.equal(put.status, 400);
  const del = await api(baseUrl, 'DELETE', '/api/settings/conventions/conductor/canonical-workflow');
  assert.equal(del.status, 400);
  const sel = await api(baseUrl, 'PUT', '/api/settings/conventions/conductor/selection', { enabled: ['nope'] });
  assert.equal(sel.status, 400);
});

// ── MCP tool ─────────────────────────────────────────────────────────────────

test('list_conductor_conventions MCP tool returns conventions with enabled flag, no body', async () => {
  const { buildTools } = await import('../src/mcp/tools.ts');
  const tool = buildTools().find(t => t.name === 'list_conductor_conventions');
  assert.ok(tool, 'list_conductor_conventions tool registered');
  // `{conventions}` since card 2026-0282 — see the project-scope twin in
  // tests/project-conventions.test.mjs and the degrade arms in
  // tests/conventions-listing-degrade.test.mjs.
  const result = await tool.handler({}, { instances });
  assert.deepEqual(Object.keys(result), ['conventions'], 'healthy: conventions only, no incomplete');
  assert.ok(Array.isArray(result.conventions));
  assert.equal(result.conventions.length, 9);
  for (const m of result.conventions) {
    assert.ok(m.slug && m.name && m.description);
    assert.equal(m.builtin, true);
    assert.equal(m.enabled, true); // default all-on
    assert.equal(m.body, undefined);
  }
});

// ── Plugin-contributed conductor conventions ──────────────────────────────
// Exercises the provider seam directly (no real plugin host): the
// fragment-catalog extraProvider (conductorConventions), mirroring the equivalent
// project-conventions.test.mjs section. The provider is a module-level
// singleton — set per test, reset after.

afterEach(() => {
  setPluginConductorConventionsProvider(null);
});

test('plugin conductor conventions merge into the catalog with namespaced slugs', async () => {
  setPluginConductorConventionsProvider(async () => [
    { slug: 'my-plugin/extra-rule', name: 'Extra rule', description: 'd', body: '## Extra rule\n- x', plugin: 'my-plugin' },
  ]);
  const cat = await getCatalog();
  const entry = cat.find(m => m.slug === 'my-plugin/extra-rule');
  assert.ok(entry, 'plugin conductor convention present in catalog');
  assert.equal(entry.builtin, false);
  assert.equal(entry.plugin, 'my-plugin');
  // Built-ins still present alongside.
  assert.ok(cat.some(m => m.slug === 'canonical-workflow'));
});

test('a catalog-available plugin conductor convention is ON by default, minus pluginOff', async () => {
  setPluginConductorConventionsProvider(async () => [
    { slug: 'my-plugin/extra-rule', name: 'Extra rule', description: 'd', body: '## Extra rule\n- x', plugin: 'my-plugin' },
  ]);
  // Store absent: base = all seeds, plus the available plugin convention on-by-default.
  const sel = await getSelection();
  assert.ok(sel.includes('my-plugin/extra-rule'), 'plugin convention on by default');
  assert.deepEqual([...sel].filter(s => !s.includes('/')).sort(), SEED_CONVENTIONS.map(m => m.slug).sort(), 'all seeds still present');

  // Unchecking it records the off-switch and excludes it; seeds untouched.
  await setSelection([...SEED_CONVENTIONS.map(m => m.slug)]);
  const after = await getSelection();
  assert.ok(!after.includes('my-plugin/extra-rule'), 'excluded once turned off');
});

test('a plugin conductor convention composes into the conductor role prompt', async () => {
  setPluginConductorConventionsProvider(async () => [
    { slug: 'my-plugin/extra-rule', name: 'Extra rule', description: 'd', body: '## Extra rule\n- x', plugin: 'my-plugin' },
  ]);
  const enabled = await getSelection(); // on by default
  assert.ok(enabled.includes('my-plugin/extra-rule'));
  const doc = await composeConduct(enabled);
  assert.match(doc, /## Extra rule/);
});

// ── Shipped skill parts ──────────────────────────────────────────────────────

const SHIPPED_CONDUCTOR = path.join(__dirname, '..', 'conventions', 'conductor');
const ALL_SEEDS = SEED_CONVENTIONS.map(s => s.slug);
const pointers = (text) => new Set([...text.matchAll(/`cc-conductor:([a-z0-9-]+)`/g)].map(m => m[1]));

test('Shipped skill parts: core delivers plan-mode as a skill; the inline section keeps the argue/code-mode rules and the pointer', async () => {
  const raw = await fs.readFile(path.join(SHIPPED_CONDUCTOR, 'core.md'), 'utf8');
  const { inline, skill } = splitSkillPart(raw, { explicitName: 'required' });
  assert.equal(skill?.name, 'plan-mode');
  assert.match(skill.description, /^Use when /);
  const section = inline.slice(inline.indexOf('## Your own plan mode'), inline.indexOf('## MCP toolbelt'));
  assert.ok(section.length > 0 && inline.indexOf('## Core rule') < inline.indexOf('## Your own plan mode'));
  for (const kept of ['`cc-conductor:plan-mode`', 'Plan mode is where you argue', 'In code mode']) {
    assert.ok(section.includes(kept), `inline section keeps ${kept}`);
  }
  for (const moved of ['functional spec', 'orchestration plan', 'durable file']) {
    assert.ok(skill.body.includes(moved), `skill body has ${moved}`);
    assert.ok(!inline.includes(moved), `inline part no longer has ${moved}`);
  }
  assert.ok((await composeConduct([])).includes('`cc-conductor:plan-mode`'), 'core is always on');
});

test('Shipped skill parts: capturing-learnings keeps the trigger, pointer and sign-off rule inline and the procedure in the skill', async () => {
  const raw = await fs.readFile(path.join(SHIPPED_CONDUCTOR, 'capturing-learnings.md'), 'utf8');
  const { inline, skill } = splitSkillPart(raw);
  assert.match(skill?.description ?? '', /^Use when /);
  assert.ok(inline.startsWith('## Capturing learnings'));
  for (const kept of ['`cc-conductor:capturing-learnings`', "without the user's sign-off"]) {
    assert.ok(inline.includes(kept), `inline part keeps ${kept}`);
  }
  for (const moved of ['Worth keeping', 'relay', 'persist']) {
    assert.ok(skill.body.includes(moved), `skill body has ${moved}`);
    assert.ok(!inline.includes(moved), `inline part no longer has ${moved}`);
  }
});

test('Shipped skill parts: every pointer in the doc resolves to a delivered skill and every skill is pointed at', async () => {
  const all = await composeConductParts(ALL_SEEDS);
  assert.deepEqual([...pointers(all.text)].sort(), all.skills.map(s => s.name).sort());
  const off = await composeConductParts(ALL_SEEDS.filter(s => s !== 'capturing-learnings'));
  assert.ok(!pointers(off.text).has('capturing-learnings'));
  assert.ok(!off.skills.some(s => s.name === 'capturing-learnings'));
  assert.deepEqual([...pointers(off.text)].sort(), off.skills.map(s => s.name).sort());
});

test('Shipped skill parts (workspace): every pointer in the doc resolves to a delivered skill and every skill is pointed at', async () => {
  const workspacePointers = (text) => new Set([...text.matchAll(/`cc-workspace:([a-z0-9-]+)`/g)].map(m => m[1]));
  const all = await composeWorkspaceParts(WORKSPACE_SEEDS.map(s => s.slug));
  assert.ok(workspacePointers(all.text).has('guards'), 'guards on: the doc points at cc-workspace:guards');
  assert.ok(all.skills.some(s => s.name === 'guards'), 'guards on: the skill is delivered');
  assert.deepEqual([...workspacePointers(all.text)].sort(), all.skills.map(s => s.name).sort());
  const off = await composeWorkspaceParts(WORKSPACE_SEEDS.map(s => s.slug).filter(s => s !== 'guards'));
  assert.ok(!workspacePointers(off.text).has('guards'), 'guards off: no pointer');
  assert.ok(!off.skills.some(s => s.name === 'guards'), 'guards off: no skill');
  assert.deepEqual([...workspacePointers(off.text)].sort(), off.skills.map(s => s.name).sort());
});
