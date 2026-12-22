// The dynamic preferred-playbook convention: selection state, the generated
// rendering, and its composition into the conductor role prompt.
//
// The property under test is DRIFT-IMPOSSIBILITY. The convention body is
// generated from the playbook definition at compose time, so there is nothing to
// keep in sync — mutate a definition and the rendering must follow. Every drift
// test therefore mutates a definition file and recomposes; a test that asserted
// only against fixed text would pass just as happily against a hand-authored
// body, which is the bug this surface exists to prevent.
//
// Fixtures are USER-OVERLAY playbooks (<store>/playbooks/*.json), never the
// built-in seeds: a drift test mutates the definition it composes from, and the
// seeds are committed files in a working tree the whole run shares. Each
// overlay lives under the test's own store root instead, so the mutation is
// invisible to every concurrent file.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootServer, api, freshProjectsRoot, rmrf } from './helpers.mjs';
import {
  SEED_CONVENTIONS, setSelection, composeCurrentConduct,
  getDefaultPlaybookSelection, setDefaultPlaybook, defaultPlaybookConvention, playbookListing,
} from '../src/conductorConventions.ts';
import { renderPlaybookConvention } from '../src/playbookConvention.ts';
import { loadPlaybooks, DEFAULT_PLAYBOOK_ID, SEED_PLAYBOOK_IDS, PLAYBOOKS_DIR } from '../src/playbooks.ts';
import { orchStoreRoot } from '../src/projects.ts';
import * as m0028 from '../migrations/0028-tri-state-default-playbook.mjs';
import * as m0033 from '../migrations/0033-drop-convention-enabled-allow-list.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCENARIO = path.join(__dirname, 'fixtures', 'scenario-instance.json');
const CONVENTIONS_DIR = path.join(__dirname, '..', 'conventions', 'conductor');
const ALL_SLUGS = SEED_CONVENTIONS.map(m => m.slug);
// Any seed that is NOT the shipped default — derived, so a future flip of
// DEFAULT_PLAYBOOK_ID cannot turn a fallback-vs-explicit contrast into a
// comparison of the default against itself. Pattern per
// tests/playbook-enforcement-default.test.mjs:38.
const OTHER_PLAYBOOK_ID = SEED_PLAYBOOK_IDS.find(id => id !== DEFAULT_PLAYBOOK_ID);

let ctx, baseUrl, instances, home;

before(async () => { ctx = await bootServer({ scenarioPath: SCENARIO }); ({ baseUrl, instances } = ctx); });
after(async () => { await ctx.close(); });
beforeEach(async () => {
  const r = await freshProjectsRoot();
  home = r.home;
  ctx.projectsRoot = r.projectsRoot; ctx.claudeProjectsRoot = r.claudeProjectsRoot;
});
afterEach(async () => {
  await instances.shutdown();
  instances._idleSubscribers?.clear();
  await rmrf(home);
});

// ── fixture helpers ──────────────────────────────────────────────────────────

const FIXTURE_ID = 'driftpb';

// A two-stage overlay playbook exercising every render branch: authored stage
// descriptions, workers:"many", an `on`-driven edge and a bare
// (send_prompt-driven) one. It also carries `tools`/`needs` so the fixture stays
// a realistic definition the validator accepts; of those, only alpha's
// `spawn_instance` pin is rendered.
function fixture({ alphaDesc, betaDesc }) {
  return {
    id: FIXTURE_ID,
    name: 'Drift fixture',
    description: 'Overlay playbook used by the drift proof.',
    entryStages: ['alpha'],
    stages: {
      alpha: {
        description: alphaDesc,
        tools: { spawn_instance: { pin: { mode: 'plan' } }, set_mode: 'deny' },
      },
      beta: {
        description: betaDesc,
        needs: [{ stage: 'alpha', position: ['*'], liveness: 'any' }],
        workers: 'many',
        tools: { spawn_instance: 'allow' },
      },
    },
    transitions: [
      { from: 'alpha', to: 'beta', on: 'approve_plan' },
      { from: 'beta', to: 'alpha' },
    ],
  };
}

async function writeFixture(def) {
  const dir = path.join(orchStoreRoot(), 'playbooks');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${FIXTURE_ID}.json`), JSON.stringify(def, null, 2));
}

// Render the fixture the way a spawn would: through the selection + the real
// load path, not by handing the renderer an object built in the test.
async function renderFixture(def) {
  await writeFixture(def);
  await setDefaultPlaybook({ mode: 'playbook', id: FIXTURE_ID });
  return defaultPlaybookConvention();
}

const storeJson = async () => JSON.parse(
  await fs.readFile(path.join(orchStoreRoot(), 'conventions', 'conductor.json'), 'utf8'));

// ── selection state ──────────────────────────────────────────────────────────

test('the selection is unset by default; all three states round-trip', async () => {
  assert.deepEqual(await getDefaultPlaybookSelection(), { mode: 'unset' });
  assert.deepEqual(await setDefaultPlaybook({ mode: 'playbook', id: 'solo' }), { mode: 'playbook', id: 'solo' });
  assert.deepEqual(await getDefaultPlaybookSelection(), { mode: 'playbook', id: 'solo' });
  assert.deepEqual(await setDefaultPlaybook({ mode: 'none' }), { mode: 'none' });
  assert.deepEqual(await getDefaultPlaybookSelection(), { mode: 'none' });
  assert.deepEqual(await setDefaultPlaybook({ mode: 'unset' }), { mode: 'unset' });
  assert.deepEqual(await getDefaultPlaybookSelection(), { mode: 'unset' });
});

// THE load-bearing store test. Every behavioural assertion below reads through
// getDefaultPlaybookSelection(), so a two-state store that aliased unset↔none
// could still satisfy them by accident; this one reads the raw JSON. Absence is
// the ONLY representation of unset, and the opt-out is a tagged object — never a
// null or an empty string that a read site would have to interpret.
test('the three states are distinct on disk', async () => {
  // Stored first, so unset has a key to remove.
  await setDefaultPlaybook({ mode: 'none' });
  await setDefaultPlaybook({ mode: 'unset' });
  let store = await storeJson();
  assert.equal(Object.hasOwn(store, 'defaultPlaybook'), false, 'unset persists NO key');

  await setDefaultPlaybook({ mode: 'none' });
  store = await storeJson();
  assert.deepEqual(store.defaultPlaybook, { mode: 'none' }, 'none is a tagged object, not null');

  await setDefaultPlaybook({ mode: 'playbook', id: 'solo' });
  store = await storeJson();
  assert.deepEqual(store.defaultPlaybook, { mode: 'playbook', id: 'solo' }, 'an id is tagged too, not a bare string');
});

test('an unknown playbook id is refused 400 and does not change the stored value', async () => {
  await setDefaultPlaybook({ mode: 'playbook', id: 'solo' });
  await assert.rejects(() => setDefaultPlaybook({ mode: 'playbook', id: 'nope' }), e => {
    assert.equal(e.statusCode, 400);
    assert.match(e.message, /unknown playbook id 'nope'/);
    return true;
  });
  assert.deepEqual(await getDefaultPlaybookSelection(), { mode: 'playbook', id: 'solo' });
});

test('an unknown mode is refused 400 and does not change the stored value', async () => {
  await setDefaultPlaybook({ mode: 'none' });
  await assert.rejects(() => setDefaultPlaybook({ mode: 'nope' }), e => {
    assert.equal(e.statusCode, 400);
    return true;
  });
  assert.deepEqual(await getDefaultPlaybookSelection(), { mode: 'none' });
});

test('a user-overlay playbook is selectable (one catalog, not a second discovery layer)', async () => {
  await writeFixture(fixture({ alphaDesc: 'A.', betaDesc: 'B.' }));
  assert.deepEqual(await setDefaultPlaybook({ mode: 'playbook', id: FIXTURE_ID }),
    { mode: 'playbook', id: FIXTURE_ID });
});

test('setting the default leaves the convention selection untouched', async () => {
  const offSwitches = SEED_CONVENTIONS.map(m => m.slug).filter(s => s !== 'playbooks');
  await setSelection(['playbooks']);
  await setDefaultPlaybook({ mode: 'playbook', id: 'solo' });
  const store = await storeJson();
  assert.deepEqual(store.disabled, offSwitches, 'the selection sits on the same store and is not disturbed');
  assert.deepEqual(store.defaultPlaybook, { mode: 'playbook', id: 'solo' });
});

// A fallback naming a playbook that does not load would render nothing at all,
// which is exactly the silent failure the whole surface exists to avoid.
test('the fallback names a real, loadable built-in playbook', async () => {
  // The product decision, pinned literally once: every other assertion reads
  // through the constant and would follow it to any other seed.
  assert.equal(DEFAULT_PLAYBOOK_ID, 'relay');
  assert.ok(SEED_PLAYBOOK_IDS.includes(DEFAULT_PLAYBOOK_ID), 'the fallback is a built-in seed');
  const { playbooks } = await loadPlaybooks();
  assert.ok(playbooks.has(DEFAULT_PLAYBOOK_ID), 'the fallback resolves through the real catalog');
});

// ── composition ──────────────────────────────────────────────────────────────

// A fresh install has never chosen, and must still ship with a baseline graph.
test('unset ⇒ the built-in default playbook is composed into the prompt', async () => {
  const doc = await composeCurrentConduct();
  assert.ok(doc.includes(`## Preferred playbook — \`${DEFAULT_PLAYBOOK_ID}\``), 'the fallback section is present');
  // Read from the definition, so this cannot pass on the header alone.
  const { playbooks } = await loadPlaybooks();
  for (const [name, stage] of Object.entries(playbooks.get(DEFAULT_PLAYBOOK_ID).stages)) {
    assert.ok(doc.includes(`- **${name}**`), `stage ${name} listed`);
    assert.ok(doc.includes(stage.description), `stage ${name} description present`);
  }
});

// End-to-end for migration 0028's decision, through the REAL reader rather than
// the raw JSON the migration test asserts on: a store written before the
// tri-state existed lands on the built-in default, not on the opt-out.
test('a pre-tri-state store migrates to unset and composes the built-in default', async () => {
  const file = path.join(orchStoreRoot(), 'conventions', 'conductor.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ enabled: ALL_SLUGS, defaultPlaybook: null }));
  await m0028.run({ root: path.dirname(orchStoreRoot()) });
  assert.deepEqual(await getDefaultPlaybookSelection(), { mode: 'unset' }, 'unset, NOT {mode:"none"}');
  assert.ok((await composeCurrentConduct()).includes(`## Preferred playbook — \`${DEFAULT_PLAYBOOK_ID}\``));
});

// The explicit opt-out is NOT unset: collapsing the two would render the
// fallback at exactly the moment the user asked for nothing.
test('explicit none ⇒ no convention in the composed prompt', async () => {
  await setDefaultPlaybook({ mode: 'none' });
  const doc = await composeCurrentConduct();
  assert.ok(!doc.includes('## Preferred playbook'), 'section absent');
});

test('an explicitly selected id beats the fallback', async () => {
  // Must differ from DEFAULT_PLAYBOOK_ID, or this only proves the fallback
  // beats itself.
  await setDefaultPlaybook({ mode: 'playbook', id: OTHER_PLAYBOOK_ID });
  const doc = await composeCurrentConduct();
  assert.ok(doc.includes(`## Preferred playbook — \`${OTHER_PLAYBOOK_ID}\``), 'the selected playbook is composed');
  assert.ok(!doc.includes(`## Preferred playbook — \`${DEFAULT_PLAYBOOK_ID}\``), 'the fallback did not win');
});

test('default selected ⇒ its stages and per-stage descriptions are in the composed prompt', async () => {
  await setDefaultPlaybook({ mode: 'playbook', id: DEFAULT_PLAYBOOK_ID });
  const doc = await composeCurrentConduct();
  assert.ok(doc.includes(`## Preferred playbook — \`${DEFAULT_PLAYBOOK_ID}\``), 'section present');
  // LOAD-BEARING ORDER. The section deliberately omits the playbook's
  // description and a describe_playbook pointer because the listing above
  // carries both; met cold, it would cost the conductor the very round-trip this
  // surface exists to remove.
  // Presence FIRST: a bare indexOf comparison passes vacuously when the listing
  // is absent (-1 < any index) — which is the forbidden state, not the safe one.
  assert.ok(doc.includes('**Available playbooks**'), 'the listing is present at all');
  assert.ok(doc.indexOf('**Available playbooks**') < doc.indexOf('## Preferred playbook'),
    'the available-playbooks listing precedes the preferred-playbook section');
  const { playbooks } = await loadPlaybooks();
  const pb = playbooks.get(DEFAULT_PLAYBOOK_ID);
  for (const [name, stage] of Object.entries(pb.stages)) {
    assert.ok(doc.includes(`- **${name}**`), `stage ${name} listed`);
    assert.ok(doc.includes(stage.description), `stage ${name} description present`);
  }
});

test('the convention rides the playbooks convention toggle', async () => {
  await setDefaultPlaybook({ mode: 'playbook', id: 'solo' });
  await setSelection(ALL_SLUGS.filter(s => s !== 'playbooks'));
  assert.ok(!(await composeCurrentConduct()).includes('## Preferred playbook'), 'absent with playbooks off');
  await setSelection(ALL_SLUGS);
  assert.ok((await composeCurrentConduct()).includes('## Preferred playbook'), 'present with playbooks on');
});

// The SYMPTOM of card 2026-0120 no longer reproduces, and this is where that is
// pinned — through the real read path, with the real seeds, which is what makes
// it different from the synthetic-seed proof in
// tests/conventions-selection-compose.test.mjs (N1/N2).
//
// The store below is the exact fixture that used to lose the section: an
// allow-list frozen before `playbooks` was seeded. Under the deny-list
// (card 2026-0123) `enabled` is not a selection key at all, so nothing is
// switched off and the section is there BEFORE any migration runs — which is
// the whole point: migrations 0015 and 0029 each existed only to repair one
// instance of this, and no future seed needs a third. Migration 0033 then
// removes the dead key without disturbing what is composed.
//
// NOT CLAIMING: that 0029 was wrong, or is no longer replayable — it stays in
// the chain and its own tests still pin it.
test('a pre-playbooks-slug store no longer loses the section — the freeze class is retired', async () => {
  const preSlugs = SEED_CONVENTIONS.map(m => m.slug).filter(s => s !== 'playbooks');
  const file = path.join(orchStoreRoot(), 'conventions', 'conductor.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({
    enabled: preSlugs,
    defaultPlaybook: { mode: 'playbook', id: 'solo' },
  }));

  const before = await composeCurrentConduct();
  assert.ok(before.includes('## Preferred playbook — `solo`'),
    'the never-listed seed is on despite the frozen allow-list, with no migration run');
  assert.ok(before.includes('**Available playbooks**'), 'and so is the listing it gates');

  // Non-vacuity: it is the deny-list, not an unconditional "always compose it",
  // that puts the section there — an explicit off-switch still removes it.
  await fs.writeFile(file, JSON.stringify({
    disabled: ['playbooks'],
    defaultPlaybook: { mode: 'playbook', id: 'solo' },
  }));
  assert.ok(!(await composeCurrentConduct()).includes('## Preferred playbook'),
    'an explicit off-switch does still drop the section');

  // And migration 0033 retires the dead key without changing what composes.
  await fs.writeFile(file, JSON.stringify({
    enabled: preSlugs,
    defaultPlaybook: { mode: 'playbook', id: 'solo' },
  }));
  assert.equal((await m0033.run({ root: path.dirname(orchStoreRoot()) })).applied, true);
  const store = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.ok(!('enabled' in store), 'the allow-list key is gone');
  assert.equal(await composeCurrentConduct(), before, 'and the composed doc is byte-identical across the migration');
});

test('a selected id that no longer resolves omits the section rather than failing the spawn', async () => {
  await writeFixture(fixture({ alphaDesc: 'A.', betaDesc: 'B.' }));
  await setDefaultPlaybook({ mode: 'playbook', id: FIXTURE_ID });
  await fs.rm(path.join(orchStoreRoot(), 'playbooks', `${FIXTURE_ID}.json`));
  assert.equal(await defaultPlaybookConvention(), '');
  await assert.doesNotReject(composeCurrentConduct());
});

// ── the drift proof ──────────────────────────────────────────────────────────

test('drift proof: changing a stage description changes the rendered convention', async () => {
  const before = await renderFixture(fixture({
    alphaDesc: 'Brief the alpha worker and end the turn.',
    betaDesc: 'Read the beta result.',
  }));
  assert.ok(before.includes('Brief the alpha worker and end the turn.'));

  const after = await renderFixture(fixture({
    alphaDesc: 'Brief the alpha worker, then wait for its sentinel.',
    betaDesc: 'Read the beta result.',
  }));
  assert.ok(after.includes('Brief the alpha worker, then wait for its sentinel.'), 'new text rendered');
  assert.ok(!after.includes('Brief the alpha worker and end the turn.'), 'old text gone');
});


test('drift proof: the composed prompt (not just the renderer) follows a definition edit', async () => {
  await renderFixture(fixture({ alphaDesc: 'First wording.', betaDesc: 'B.' }));
  assert.ok((await composeCurrentConduct()).includes('First wording.'));
  await writeFixture(fixture({ alphaDesc: 'Second wording.', betaDesc: 'B.' }));
  const doc = await composeCurrentConduct();
  assert.ok(doc.includes('Second wording.'), 'recomposed from the edited definition');
  assert.ok(!doc.includes('First wording.'), 'no cached body');
});

// ── rendering ────────────────────────────────────────────────────────────────

test('authored descriptions are passed through VERBATIM — never reflowed or truncated', async () => {
  // Long, punctuated, and backticked: everything a "helpful" renderer would be
  // tempted to normalise. One home for this text is the definition.
  const long = 'Spawn the worker in a fresh worktree — brief it with the scoped goal, the constraints, '
    + 'and the `IMPLEMENTATION_COMPLETE` sentinel — then end your turn; on its wake, decide whether the '
    + 'sentinel is genuine before you treat any of the work as reviewable, and re-brief in place if it is not.';
  const out = await renderFixture(fixture({ alphaDesc: long, betaDesc: 'B.' }));
  assert.ok(out.includes(long), 'the exact authored string appears in the rendering');
  assert.ok(!out.includes('…'), 'nothing was elided');
});

test('capacity and both transition drivers are rendered from the definition', async () => {
  const out = await renderFixture(fixture({ alphaDesc: 'A.', betaDesc: 'B.' }));
  assert.ok(out.includes('- **alpha** (pins mode="plan") — A.'), 'workers:"one" carries no capacity flag');
  assert.ok(out.includes('- **beta** (many workers) — B.'), 'workers:"many" flag');
  assert.ok(out.includes('`alpha → beta` on `approve_plan`'), 'declared driver');
  assert.ok(out.includes('`beta → alpha` on `send_prompt`'), 'bare edge defaults to send_prompt');
});

// Invariant: pins are generated from the definition, and both flags compose in
// one parenthetical.
test('drift proof: a pin edit changes the rendered convention', async () => {
  const def = fixture({ alphaDesc: 'A.', betaDesc: 'B.' });
  const before = await renderFixture(def);
  assert.ok(before.includes('- **alpha** (pins mode="plan") — A.'), 'initial pin rendered');

  def.stages.alpha.tools.spawn_instance = { pin: { mode: 'plan', model: 'planner' } };
  def.stages.beta.tools.spawn_instance = { pin: { mode: 'bypassPermissions' } };
  const after = await renderFixture(def);
  assert.ok(after.includes('- **alpha** (pins mode="plan", model="planner") — A.'), 'added pin rendered');
  assert.ok(after.includes('- **beta** (many workers; pins mode="bypassPermissions") — B.'),
    'capacity and pin flags share one parenthetical');
});

// Invariant: the rendered pins come from the exact `spawn_instance` entry. Another
// tool's pin, ordered first in `tools`, is a legal definition the renderer must
// not pick up.
test('only the spawn_instance pin renders when another tool\'s pin precedes it', async () => {
  const def = fixture({ alphaDesc: 'A.', betaDesc: 'B.' });
  def.stages.alpha.tools = {
    set_mode: { pin: { mode: 'acceptEdits' } },
    spawn_instance: { pin: { mode: 'bypassPermissions' } },
  };
  const out = await renderFixture(def);
  assert.ok(out.includes('- **alpha** (pins mode="bypassPermissions") — A.'), 'spawn_instance pin rendered');
  assert.ok(!out.includes('acceptEdits'), "the other tool's pin value is absent");
});

// Invariant: every spawn_instance pin in a shipped definition appears on its
// stage's line, and no unpinned stage is marked pinned.
test('every built-in stage\'s spawn_instance pins render on its stage line', async () => {
  const files = (await fs.readdir(PLAYBOOKS_DIR)).filter(f => f.endsWith('.json'));
  const { playbooks } = await loadPlaybooks();
  let modelPins = 0;
  for (const file of files) {
    const id = path.basename(file, '.json');
    const pb = playbooks.get(id);
    assert.ok(pb, `${file} loads as playbook '${id}'`);
    const lines = renderPlaybookConvention(pb).split('\n');
    for (const [name, stage] of Object.entries(pb.stages)) {
      const line = lines.find(l => l.startsWith(`- **${name}**`));
      assert.ok(line, `${id}.${name} has a stage line`);
      const pin = stage.tools.spawn_instance?.pin;
      if (pin) {
        assert.ok(line.includes('pins '), `${id}.${name} is marked pinned`);
        for (const [arg, v] of Object.entries(pin)) {
          assert.ok(line.includes(`${arg}=${JSON.stringify(v)}`), `${id}.${name} renders ${arg}`);
        }
        if ('model' in pin) modelPins++;
      } else {
        assert.ok(!line.includes('pins '), `${id}.${name} is not marked pinned`);
      }
    }
  }
  assert.ok(modelPins > 0, 'at least one built-in stage pins model (non-vacuity)');
});

// Invariant: only spawn_instance pins leak from `tools`, never allow/deny policy.
test('facts a refusal volunteers are left in the payload, not copied into the prompt', async () => {
  // allow/deny policy → TOOL_DENIED_IN_STAGE, `needs` → NEEDS_UNSATISFIED,
  // spawnability → STAGE_NOT_SPAWNABLE (and list_playbooks' spawnableStages).
  // Each arrives at point of use and cannot go stale under a live worker;
  // snapshotting them here would be a copy that can. The `spawn_instance` pin
  // is the one `tools` fact rendered, and only as its values.
  const out = await renderFixture(fixture({ alphaDesc: 'A.', betaDesc: 'B.' }));
  assert.ok(!out.includes('policy:'), 'no tools policy summary');
  assert.ok(!out.includes('spawn_instance'), 'no policy entries by tool name');
  assert.ok(!out.includes('set_mode'), 'a denied tool is not named');
  assert.ok(!out.includes('deny'), 'no deny verdict');
  assert.ok(!out.includes('needs:'), 'no needs summary');
  assert.ok(!out.includes('(spawnable'), 'no spawnability marker');
});

test('the rendering does not echo what the playbooks listing already carries', async () => {
  // The listing sits directly above this section in the same prompt.
  const out = await renderFixture(fixture({ alphaDesc: 'A.', betaDesc: 'B.' }));
  assert.ok(!out.includes('Overlay playbook used by the drift proof.'), 'no top-level description echo');
  assert.ok(!out.includes('describe_playbook'), 'no second pointer at the authority');
});


test('transition descriptions are rendered when authored', async () => {
  const def = fixture({ alphaDesc: 'A.', betaDesc: 'B.' });
  def.transitions[0].description = 'This edge needs a fresh spawn.';
  const out = await renderFixture(def);
  assert.ok(out.includes('`alpha → beta` — This edge needs a fresh spawn.'));
});

// ── the system-prompt gate: no duplication of the authored fragments ──────────

const NGRAM = 8;
const shingles = (text) => {
  const words = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ');
  const out = new Set();
  for (let i = 0; i + NGRAM <= words.length; i++) out.add(words.slice(i, i + NGRAM).join(' '));
  return out;
};

// Everything else the composed prompt carries about playbooks: the two authored
// fragments AND the generated available-playbooks listing, which sits directly
// above this section. Omitting the listing is how a section that echoes it
// passes a duplication test.
async function fragmentShingles() {
  const bodies = await Promise.all(['canonical-workflow.md', 'playbooks.md']
    .map(f => fs.readFile(path.join(CONVENTIONS_DIR, f), 'utf8')));
  return shingles([...bodies, await playbookListing()].join('\n'));
}

test('the renderer\'s own prose duplicates nothing in canonical-workflow.md / playbooks.md', async () => {
  // Neutral stage text isolates the SCAFFOLD — the headings, labels, scope and
  // closure lines this module authors. Authored stage descriptions are verbatim
  // pass-throughs it does not own (see the next test).
  const out = await renderFixture(fixture({
    alphaDesc: 'Fixture stage alpha does nothing observable.',
    betaDesc: 'Fixture stage beta does nothing observable either.',
  }));
  const frag = await fragmentShingles();
  const overlap = [...shingles(out)].filter(s => frag.has(s));
  assert.deepEqual(overlap, [], 'scaffold shares no 8-word run with the authored fragments');
});

// EMPTY, and it stays empty. It was a frozen ceiling of 3 shingles while
// canonical-workflow.md still carried the review→refine mechanics that
// solo/relay's review+refine descriptions also carry; 2026-0068 deleted that
// prose, so the authored fragments and the built-in descriptions now share no
// 8-word run at all. What a non-empty diff proves is narrower than "one home":
// only that a fragment and a stage description now share text VERBATIM. The
// shared-worktree hazard, for one, legitimately appears in both — the doc's
// universal form and each `review` description's pair form — and passes because
// it is reworded, not because it is stated once. Verbatim overlap is the
// mechanical floor; the editorial gate is the grep audit. Fix the duplication
// the diff names, never the list.
const KNOWN_OVERLAP = [];

test('the built-ins duplicate nothing in the authored fragments', async () => {
  const frag = await fragmentShingles();
  const { playbooks } = await loadPlaybooks();
  const seen = new Set();
  for (const pb of playbooks.values()) {
    for (const s of shingles(renderPlaybookConvention(pb))) if (frag.has(s)) seen.add(s);
  }
  const unexpected = [...seen].filter(s => !KNOWN_OVERLAP.includes(s)).sort();
  assert.deepEqual(unexpected, [], 'no duplication beyond the frozen list');
});

// ── REST ─────────────────────────────────────────────────────────────────────

test('GET conductor conventions carries the playbook catalog and the selected default', async () => {
  const r = await api(baseUrl, 'GET', '/api/settings/conventions/conductor');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body.playbooks) && r.body.playbooks.length > 0, 'catalog listed');
  assert.ok(r.body.playbooks.some(p => p.id === 'solo'), 'built-ins listed');
  assert.deepEqual(r.body.playbookErrors, [], 'load errors reported');
  assert.deepEqual(r.body.defaultPlaybook, { mode: 'unset' });
  // The picker labels its unset row from this, so it must be the shipped
  // constant rather than a second copy of the id on either side of the wire.
  assert.equal(r.body.defaultPlaybookFallback, DEFAULT_PLAYBOOK_ID);
});

test('PUT default-playbook round-trips all three states and refuses an unknown id', async () => {
  const put = (defaultPlaybook) =>
    api(baseUrl, 'PUT', '/api/settings/conventions/conductor/default-playbook', { defaultPlaybook });
  const get = async () =>
    (await api(baseUrl, 'GET', '/api/settings/conventions/conductor')).body.defaultPlaybook;

  let r = await put({ mode: 'playbook', id: 'relay' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.defaultPlaybook, { mode: 'playbook', id: 'relay' });
  assert.deepEqual(await get(), { mode: 'playbook', id: 'relay' });

  r = await put({ mode: 'none' });
  assert.equal(r.status, 200);
  assert.deepEqual(await get(), { mode: 'none' }, 'the opt-out survives a round-trip as itself');

  r = await put({ mode: 'unset' });
  assert.equal(r.status, 200);
  assert.deepEqual(await get(), { mode: 'unset' });

  // Must not be swallowed by the /:slug route — that would 404 as an unknown
  // convention instead of validating the id.
  r = await put({ mode: 'playbook', id: 'nope' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /unknown playbook id 'nope'/);
});

test('PUT default-playbook with no `defaultPlaybook` key is a 400, not a silent change', async () => {
  await api(baseUrl, 'PUT', '/api/settings/conventions/conductor/default-playbook',
    { defaultPlaybook: { mode: 'playbook', id: 'solo' } });
  const r = await api(baseUrl, 'PUT', '/api/settings/conventions/conductor/default-playbook', {});
  assert.equal(r.status, 400);
  assert.match(r.body.error, /defaultPlaybook is required/);
  assert.deepEqual((await api(baseUrl, 'GET', '/api/settings/conventions/conductor')).body.defaultPlaybook,
    { mode: 'playbook', id: 'solo' }, 'the selection survived the malformed request');
});
