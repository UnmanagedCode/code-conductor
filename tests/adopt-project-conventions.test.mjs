// ADOPT OFFERS THE PROJECT-CONVENTIONS CHOICE (card 2026-0959). `adopt_project`
// and `POST /api/projects/external` take the same `conventions` /
// `noProjectConventions` pair create takes: given, they replace the adopted
// tree's CONVENTIONS.md marker; omitted (or `[]`), the tree's own marker stays.
// A picked convention with a setup step returns its `scaffold` on success only.
// A bad selection is a soft refusal ({ok:false, code, reason}), never a 4xx,
// and refuses BEFORE anything is registered or written.
//
// One top-level test per row: the root afterEach shuts the instance manager
// down around subtests.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bootServer, api, freshProjectsRoot, rmrf } from './helpers.mjs';
import { readProjectRecord } from '../src/projects.ts';
import { adoptProject as fsAdoptProject } from '../src/projectLifecycle.ts';
import { adoptProject as mcpAdoptProject } from '../src/mcp/handlers.ts';
import { setPluginConventionsProvider, composeProjectScaffold } from '../src/projectConventions.ts';
import { buildMarker } from '../src/projectClaudeMd.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCENARIO = path.join(__dirname, 'fixtures', 'scenario-instance.json');

const git = (cwd, ...args) => new Promise((resolve, reject) => {
  execFileCb('git', ['-C', cwd, ...args], { encoding: 'utf8' }, (err, stdout, stderr) => {
    if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); } else resolve({ stdout, stderr });
  });
});

let ctx, baseUrl, instances, home;

before(async () => { ctx = await bootServer({ scenarioPath: SCENARIO }); ({ baseUrl, instances } = ctx); });
after(async () => { await ctx.close(); });
beforeEach(async () => {
  const r = await freshProjectsRoot();
  home = r.home;
  ctx.projectsRoot = r.projectsRoot;
  ctx.claudeProjectsRoot = r.claudeProjectsRoot;
  setPluginConventionsProvider(async () => [
    { slug: 'fake-plug/setup', name: 'Setup', description: 'has a setup step', body: '', scaffold: 'Run the fake setup' },
    { slug: 'fake-plug/plain', name: 'Plain', description: 'body only', body: 'Plain body.' },
  ]);
});
afterEach(async () => {
  setPluginConventionsProvider(null);
  await instances.shutdown();
  instances._idleSubscribers?.clear();
  await rmrf(home);
});

async function makeOutsideRepo(dirName = 'outside-repo') {
  const repoPath = path.join(home, dirName);
  await fs.mkdir(repoPath, { recursive: true });
  await git(repoPath, 'init', '-q', '-b', 'main');
  await git(repoPath, 'config', 'user.email', 'test@example.com');
  await git(repoPath, 'config', 'user.name', 'test');
  await git(repoPath, 'config', 'commit.gpgsign', 'false');
  await fs.writeFile(path.join(repoPath, 'README.md'), '# outside repo\n');
  await git(repoPath, 'add', '.');
  await git(repoPath, 'commit', '-q', '-m', 'initial');
  return { repoPath, real: await fs.realpath(repoPath) };
}

const conventionsPath = (dir) => path.join(dir, 'CONVENTIONS.md');
const readConventions = (dir) => fs.readFile(conventionsPath(dir), 'utf8');
const line1 = async (dir) => (await readConventions(dir)).split('\n', 1)[0];
const seed = (dir, marker) => fs.writeFile(conventionsPath(dir), `${marker}\n\nseeded body\n`);
const MARKER_TESTING = '<!-- cc:conventions testing-guidelines -->';

async function withWarns(fn) {
  const lines = [];
  const orig = console.warn;
  console.warn = (...args) => { lines.push(args.map(String).join(' ')); };
  try { return { value: await fn(), lines }; }
  finally { console.warn = orig; }
}
const census = (lines) => {
  const out = {};
  for (const l of lines) {
    const k = l.includes(':') ? l.slice(0, l.indexOf(':')) : l;
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
};

// Snapshot of everything a refused adopt must leave alone.
async function snapshot(dir) {
  const read = (p) => fs.readFile(p, 'utf8').catch(() => null);
  const exists = (p) => fs.access(p).then(() => true, () => false);
  return {
    conventions: await read(conventionsPath(dir)),
    exclude: await read(path.join(dir, '.git', 'info', 'exclude')),
    claudeLocal: await exists(path.join(dir, 'CLAUDE.local.md')),
    dotCc: await exists(path.join(dir, '.code-conductor')),
  };
}

async function assertRefusedUntouched(name, res, code) {
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.code, code);
  assert.equal('scaffold' in res, false);
  assert.equal(await readProjectRecord(name), null, 'nothing was registered');
  return res;
}

// PINS: omitted fields keep the marker the tree already carries (today's behaviour).
test('adopt with neither field keeps the marker the tree already has', async () => {
  const { repoPath, real } = await makeOutsideRepo();
  await seed(real, MARKER_TESTING);
  const res = await mcpAdoptProject({ name: 'app', path: repoPath });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(await line1(real), MARKER_TESTING);
  assert.equal('scaffold' in res, false);
});

// PINS: a markerless tree adopted with nothing given stays unset.
test('adopt with neither field leaves a markerless tree unset', async () => {
  const { repoPath, real } = await makeOutsideRepo();
  const res = await mcpAdoptProject({ name: 'app', path: repoPath });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(await line1(real), '<!-- cc:conventions -->');
  assert.equal('scaffold' in res, false);
});

// PINS: `[]` is unset on create, so it keeps here too rather than overwriting.
test('an empty conventions array keeps the existing marker', async () => {
  const { repoPath, real } = await makeOutsideRepo();
  await seed(real, MARKER_TESTING);
  const res = await mcpAdoptProject({ name: 'app', path: repoPath, conventions: [] });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(await line1(real), MARKER_TESTING);
});

// PINS: a given selection replaces the marker, in request order, and the
// document is recomposed from it (not just the marker swapped).
test('adopt with conventions replaces the existing marker with exactly those slugs, in order', async () => {
  const { repoPath, real } = await makeOutsideRepo();
  await seed(real, MARKER_TESTING);
  const res = await mcpAdoptProject({ name: 'app', path: repoPath, conventions: ['documentation-guidelines', 'design-guidelines'] });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(await line1(real), '<!-- cc:conventions documentation-guidelines,design-guidelines -->');
  assert.match(await readConventions(real), /## Design guidelines/);
});

// PINS: the none flag writes the none marker over an existing selection.
test('noProjectConventions: true writes the none marker over an existing selection', async () => {
  const { repoPath, real } = await makeOutsideRepo();
  await seed(real, MARKER_TESTING);
  const res = await mcpAdoptProject({ name: 'app', path: repoPath, noProjectConventions: true });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(await line1(real), buildMarker({ mode: 'none' }));
});

// PINS: scaffold appears iff a picked convention has a setup step; its framing
// names adoption; both markers land.
test('scaffold is returned only when a picked convention has a setup step', async () => {
  const a = await makeOutsideRepo('repo-a');
  const resA = await mcpAdoptProject({ name: 'A', path: a.repoPath, conventions: ['fake-plug/plain'] });
  assert.equal(resA.ok, true, JSON.stringify(resA));
  assert.equal('scaffold' in resA, false);
  assert.equal(await line1(a.real), '<!-- cc:conventions fake-plug/plain -->');

  const b = await makeOutsideRepo('repo-b');
  const slugs = ['design-guidelines', 'fake-plug/setup'];
  const resB = await mcpAdoptProject({ name: 'B', path: b.repoPath, conventions: slugs });
  assert.equal(resB.ok, true, JSON.stringify(resB));
  assert.ok(resB.scaffold.includes('Run the fake setup'));
  assert.ok(resB.scaffold.includes('was adopted'));
  assert.equal(resB.scaffold, await composeProjectScaffold('B', slugs, { adopted: true }));
  assert.equal(await line1(b.real), `<!-- cc:conventions ${slugs.join(',')} -->`);
});

// PINS: the scaffold framing stays "created" for create (default arm).
test('composeProjectScaffold frames a created project unless told it was adopted', async () => {
  const created = await composeProjectScaffold('P', ['fake-plug/setup']);
  assert.ok(created.startsWith('Project "P" was created with these scaffolding steps.'));
  const adopted = await composeProjectScaffold('P', ['fake-plug/setup'], { adopted: true });
  assert.ok(adopted.startsWith('Project "P" was adopted (an existing directory) with these scaffolding steps.'));
});

// PINS: a refusal from adopt itself carries no scaffold and writes nothing.
test('a refused adopt carries no scaffold and leaves the tree\'s marker alone', async () => {
  const first = await makeOutsideRepo('first');
  assert.equal((await mcpAdoptProject({ name: 'app', path: first.repoPath })).ok, true);
  const second = await makeOutsideRepo('second');
  await seed(second.real, MARKER_TESTING);
  const before = await readConventions(second.real);

  const res = await mcpAdoptProject({ name: 'app', path: second.repoPath, conventions: ['fake-plug/setup'] });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.code, 'PROJECT_EXISTS');
  assert.equal('scaffold' in res, false);
  assert.equal(await readConventions(second.real), before);
});

// PINS: an unknown slug refuses before registration, wiring or the write.
test('an unknown slug refuses INVALID_CONVENTIONS before anything is registered or written', async () => {
  const { repoPath, real } = await makeOutsideRepo();
  await seed(real, MARKER_TESTING);
  const before = await snapshot(real);
  const res = await mcpAdoptProject({ name: 'app', path: repoPath, conventions: ['no-such-convention'] });
  await assertRefusedUntouched('app', res, 'INVALID_CONVENTIONS');
  assert.match(res.reason, /no-such-convention/);
  assert.deepEqual(await snapshot(real), before);
});

// PINS: the none/slugs conflict keeps create's own code.
test('noProjectConventions with conventions refuses CONVENTIONS_NONE_WITH_SLUGS, writing nothing', async () => {
  const { repoPath, real } = await makeOutsideRepo();
  const before = await snapshot(real);
  const res = await mcpAdoptProject({ name: 'app', path: repoPath, conventions: ['design-guidelines'], noProjectConventions: true });
  await assertRefusedUntouched('app', res, 'CONVENTIONS_NONE_WITH_SLUGS');
  assert.deepEqual(await snapshot(real), before);
});

// PINS: a wrong-typed conventions field is a soft refusal.
test('a non-array conventions refuses INVALID_CONVENTIONS, writing nothing', async () => {
  const { repoPath, real } = await makeOutsideRepo();
  const before = await snapshot(real);
  const res = await mcpAdoptProject({ name: 'app', path: repoPath, conventions: 'design-guidelines' });
  await assertRefusedUntouched('app', res, 'INVALID_CONVENTIONS');
  assert.deepEqual(await snapshot(real), before);
});

// PINS: a wrong-typed flag is a soft refusal.
test('a non-boolean noProjectConventions refuses INVALID_CONVENTIONS, writing nothing', async () => {
  const { repoPath, real } = await makeOutsideRepo();
  const before = await snapshot(real);
  const res = await mcpAdoptProject({ name: 'app', path: repoPath, noProjectConventions: 'yes' });
  await assertRefusedUntouched('app', res, 'INVALID_CONVENTIONS');
  assert.deepEqual(await snapshot(real), before);
});

async function staleFixture() {
  const old = await makeOutsideRepo('moved-away');
  assert.equal((await fsAdoptProject('app', old.repoPath)).ok, true);
  await rmrf(old.repoPath);
  return makeOutsideRepo('new-home');
}

// PINS: the relocate branch's delivery call site takes the selection.
test('a relocate of a stale record writes the selection and returns the scaffold', async () => {
  const fresh = await staleFixture();
  const sel = { conventions: ['design-guidelines', 'fake-plug/setup'] };
  const first = await mcpAdoptProject({ name: 'app', path: fresh.repoPath, ...sel });
  assert.equal(first.code, 'PROJECT_EXISTS_STALE', JSON.stringify(first));
  assert.equal('scaffold' in first, false);
  const res = await mcpAdoptProject({ name: 'app', path: fresh.repoPath, onStaleRecord: 'relocate', ...sel });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(await line1(fresh.real), '<!-- cc:conventions design-guidelines,fake-plug/setup -->');
  assert.ok(res.scaffold.includes('Run the fake setup'));
});

// PINS: the register path (replace reaches it) takes the selection.
test('a replace of a stale record writes the selection', async () => {
  const fresh = await staleFixture();
  const res = await mcpAdoptProject({ name: 'app', path: fresh.repoPath, onStaleRecord: 'replace', conventions: ['design-guidelines'] });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(await line1(fresh.real), '<!-- cc:conventions design-guidelines -->');
});

const throwingProvider = () => setPluginConventionsProvider(async () => { throw new Error('plugin host down'); });

// PINS: one warning per adopt with a selection over a degraded catalog, naming the project.
test('a degraded catalog logs one adoptProject line naming the project when a selection is given', async () => {
  throwingProvider();
  const { repoPath } = await makeOutsideRepo();
  const { value, lines } = await withWarns(() => mcpAdoptProject({ name: 'warned', path: repoPath, conventions: ['design-guidelines'] }));
  assert.equal(value.ok, true, JSON.stringify(value));
  assert.equal(census(lines).adoptProject, 1, lines.join('\n'));
  const line = lines.find(l => l.startsWith('adoptProject:'));
  assert.match(line, /degraded/i);
  assert.ok(line.includes("'warned'"));
});

// PINS: no selection → no new line (today's behaviour).
test('a degraded catalog logs no adoptProject line when no selection is given', async () => {
  throwingProvider();
  const { repoPath } = await makeOutsideRepo();
  const { value, lines } = await withWarns(() => mcpAdoptProject({ name: 'quiet', path: repoPath }));
  assert.equal(value.ok, true, JSON.stringify(value));
  assert.equal(census(lines).adoptProject, undefined, lines.join('\n'));
});

// PINS: a healthy catalog logs nothing, so the degraded conjunct is load-bearing.
test('a healthy catalog logs no adoptProject line when a selection is given', async () => {
  const { repoPath } = await makeOutsideRepo();
  const { value, lines } = await withWarns(() => mcpAdoptProject({ name: 'healthy', path: repoPath, conventions: ['design-guidelines'] }));
  assert.equal(value.ok, true, JSON.stringify(value));
  assert.equal(census(lines).adoptProject, undefined, lines.join('\n'));
});

// PINS: an explicit none names no slug, so neither clause of the warning applies.
test('none over a degraded catalog logs no adoptProject line', async () => {
  throwingProvider();
  const { repoPath } = await makeOutsideRepo();
  const { value, lines } = await withWarns(() => mcpAdoptProject({ name: 'nonesel', path: repoPath, noProjectConventions: true }));
  assert.equal(value.ok, true, JSON.stringify(value));
  assert.equal(census(lines).adoptProject, undefined, lines.join('\n'));
});

// PINS: the line is emitted on success only.
test('a refused adopt over a degraded catalog logs no adoptProject line', async () => {
  const first = await makeOutsideRepo('first');
  assert.equal((await mcpAdoptProject({ name: 'app', path: first.repoPath })).ok, true);
  throwingProvider();
  const second = await makeOutsideRepo('second');
  const { value, lines } = await withWarns(() => mcpAdoptProject({ name: 'app', path: second.repoPath, conventions: ['design-guidelines'] }));
  assert.equal(value.code, 'PROJECT_EXISTS');
  assert.equal(census(lines).adoptProject, undefined, lines.join('\n'));
});

// PINS: the route passes `conventions` through and carries `scaffold` in the 201.
test('POST /api/projects/external passes conventions through: 201 carries scaffold and the marker is written', async () => {
  const { repoPath, real } = await makeOutsideRepo();
  const r = await api(baseUrl, 'POST', '/api/projects/external', { name: 'app', path: repoPath, conventions: ['fake-plug/setup'] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.ok(r.body.scaffold.includes('Run the fake setup'));
  assert.equal(await line1(real), '<!-- cc:conventions fake-plug/setup -->');
});

// PINS: the route passes `noProjectConventions` through.
test('POST /api/projects/external passes noProjectConventions through', async () => {
  const { repoPath, real } = await makeOutsideRepo();
  const r = await api(baseUrl, 'POST', '/api/projects/external', { name: 'app', path: repoPath, noProjectConventions: true });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(await line1(real), buildMarker({ mode: 'none' }));
});

// PINS: an invalid selection stays inside adopt's never-4xx contract.
test('POST /api/projects/external answers an invalid selection 200 {ok:false, code}', async () => {
  const { repoPath } = await makeOutsideRepo();
  const r = await api(baseUrl, 'POST', '/api/projects/external', { name: 'app', path: repoPath, conventions: ['design-guidelines'], noProjectConventions: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, false);
  assert.equal(r.body.code, 'CONVENTIONS_NONE_WITH_SLUGS');
  assert.equal(await readProjectRecord('app'), null);
});

// With the seed fragments unreadable, composing the catalog fails with a plain
// (non-400) error. CC_CONVENTIONS_DIR names an empty scratch dir for the call.
async function withUnreadableSeeds(fn) {
  const empty = path.join(home, 'no-seeds');
  await fs.mkdir(empty, { recursive: true });
  const prev = process.env.CC_CONVENTIONS_DIR;
  process.env.CC_CONVENTIONS_DIR = empty;
  try { return await fn(); }
  finally { if (prev === undefined) delete process.env.CC_CONVENTIONS_DIR; else process.env.CC_CONVENTIONS_DIR = prev; }
}

// PINS: only a 400 selection/scaffold error becomes a soft refusal; any other
// failure propagates and nothing is registered.
test('a non-400 failure composing the selection is rethrown, not refused as INVALID_CONVENTIONS', async () => {
  const { repoPath } = await makeOutsideRepo();
  await withUnreadableSeeds(async () => {
    await assert.rejects(
      () => mcpAdoptProject({ name: 'app', path: repoPath, conventions: ['design-guidelines'] }),
      (e) => { assert.notEqual(e?.statusCode, 400); assert.notEqual(e?.code, 'INVALID_CONVENTIONS'); return true; },
    );
  });
  assert.equal(await readProjectRecord('app'), null, 'nothing was registered');
});

// PINS: the same failure over HTTP is a server error, not adopt's 200 soft refusal.
test('POST /api/projects/external answers a non-400 composition failure with a 5xx', async () => {
  const { repoPath } = await makeOutsideRepo();
  const r = await withUnreadableSeeds(() => api(baseUrl, 'POST', '/api/projects/external', { name: 'app', path: repoPath, conventions: ['design-guidelines'] }));
  assert.ok(r.status >= 500, `${r.status} ${JSON.stringify(r.body)}`);
  assert.equal(await readProjectRecord('app'), null);
});
