// Pure derivations behind the sidebar's Conductors lens and ownership colour
// (shared/conductors.ts, shared/conductorColor.ts). No DOM.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.resolve(__dirname, '..', 'shared');
const M = await import(pathToFileURL(path.join(PUB, 'conductors.ts')).href);
const { conductorColor } = await import(pathToFileURL(path.join(PUB, 'conductorColor.ts')).href);

const HSL = /^hsl\((\d+) (\d+)% (\d+)%\)$/;

test('conductorColor is deterministic and lands on one of 12 hue slots', () => {
  const ids = ['a', 'sid-1', '0d9f8c2e-1111-4222-8333-444455556666', 'zzzzzzzz'];
  const sl = new Set();
  for (const id of ids) {
    const c = conductorColor(id);
    assert.equal(conductorColor(id), c, 'same id → same colour');
    const m = HSL.exec(c);
    assert.ok(m, `hsl() form: ${c}`);
    const hue = Number(m[1]);
    assert.ok(hue % 30 === 0 && hue >= 0 && hue <= 330, `hue ${hue} is a 30° slot`);
    sl.add(`${m[2]}/${m[3]}`);
  }
  assert.equal(sl.size, 1, 'saturation and lightness are fixed across ids');
});

test('conductorColor reaches every slot', () => {
  const hues = new Set();
  for (let i = 0; i < 500; i++) hues.add(HSL.exec(conductorColor(`session-${i}`))[1]);
  assert.equal(hues.size, 12);
});

const inst = (o) => ({ project: 'p', worktree: null, status: 'idle', rootSessionId: null, ...o });

test('deriveConductors splits live from inactive by instance status', () => {
  const { live, inactive } = M.deriveConductors({
    conductRows: [{ sessionId: 'disk', lastActivity: 5 }],
    instances: [
      inst({ id: 'i1', project: '.conduct', sessionId: 'live', status: 'turn', createdAt: 1 }),
      inst({ id: 'i2', project: '.conduct', sessionId: 'ex', status: 'exited', createdAt: 2 }),
      inst({ id: 'i3', project: '.conduct', sessionId: 'cr', status: 'crashed', createdAt: 3 }),
      inst({ id: 'i4', project: 'other', sessionId: 'notconduct' }),
    ],
  });
  assert.deepEqual(live.map(c => c.sessionId), ['live']);
  assert.deepEqual(new Set(inactive.map(c => c.sessionId)), new Set(['disk', 'ex', 'cr']));
  assert.equal(inactive.find(c => c.sessionId === 'ex').instanceId, 'i2', 'a dead conductor keeps its instanceId');
  assert.equal(inactive.find(c => c.sessionId === 'disk').instanceId, null);
});

// Invariant: a conductor row carries its instance's armed auto-resume and
// queued count; a disk-only conductor reads none.
test('deriveConductors carries autoResumeAt and queuedCount from the instance; a disk-only row reads null and 0', () => {
  const { live, inactive } = M.deriveConductors({
    conductRows: [{ sessionId: 'disk', lastActivity: 5 }, { sessionId: 'both', lastActivity: 4 }],
    instances: [
      inst({ id: 'i1', project: '.conduct', sessionId: 'both', status: 'idle', autoResumeAt: 1234, queuedCount: 3 }),
      inst({ id: 'i2', project: '.conduct', sessionId: 'fresh', status: 'turn', autoResumeAt: 99, queuedCount: 1 }),
    ],
  });
  const both = live.find(c => c.sessionId === 'both');
  assert.equal(both.autoResumeAt, 1234);
  assert.equal(both.queuedCount, 3);
  const fresh = live.find(c => c.sessionId === 'fresh');
  assert.equal(fresh.autoResumeAt, 99, 'an instance-only conductor too');
  assert.equal(fresh.queuedCount, 1);
  const disk = inactive.find(c => c.sessionId === 'disk');
  assert.equal(disk.autoResumeAt, null);
  assert.equal(disk.queuedCount, 0);
});

test('archived conduct rows appear in neither group; a running conductor is placed by its instance', () => {
  const { live, inactive } = M.deriveConductors({
    conductRows: [
      { sessionId: 'arch-new', archived: true, lastActivity: 90 },
      { sessionId: 'plain-new', lastActivity: 70 },
      { sessionId: 'arch-mid', archived: true, lastActivity: 50 },
      { sessionId: 'plain-old', lastActivity: 10 },
      { sessionId: 'arch-live', archived: true, lastActivity: 5 },
    ],
    instances: [inst({ id: 'al', project: '.conduct', sessionId: 'arch-live', status: 'idle', createdAt: 1 })],
  });
  assert.deepEqual(inactive.map(c => c.sessionId), ['plain-new', 'plain-old']);
  assert.deepEqual(live.map(c => c.sessionId), ['arch-live'], 'a running conductor is never hidden');
});

test('both groups order newest activity first', () => {
  const { live, inactive } = M.deriveConductors({
    conductRows: [
      { sessionId: 'L1', lastActivity: 100 },
      { sessionId: 'L2', lastActivity: 10 },
      { sessionId: 'D1', lastActivity: 50 },
      { sessionId: 'D2', lastActivity: 70 },
    ],
    instances: [
      // disk activity 100 beats the instance's createdAt 20
      inst({ id: 'a', project: '.conduct', sessionId: 'L1', createdAt: 20 }),
      // lastResponseAt 300 beats disk activity 10
      inst({ id: 'b', project: '.conduct', sessionId: 'L2', createdAt: 5, lastResponseAt: 300 }),
      inst({ id: 'c', project: '.conduct', sessionId: 'L3', createdAt: 200 }),
      inst({ id: 'd', project: '.conduct', sessionId: 'D3', status: 'exited', createdAt: 60 }),
    ],
  });
  assert.deepEqual(live.map(c => c.sessionId), ['L2', 'L3', 'L1']);
  assert.deepEqual(inactive.map(c => c.sessionId), ['D2', 'D3', 'D1']);
});

// A conductor's activity is the LATER of its disk row and its live instance
// (lastResponseAt ?? createdAt). Each case is built so the max, and only the
// max, decides the order against a single-source neighbour.
test('a conductor\'s activity is the later of its disk row and its instance — whichever side is later decides the order', async (t) => {
  await t.test('disk activity is the later one', () => {
    const { live } = M.deriveConductors({
      conductRows: [{ sessionId: 'X', lastActivity: 500 }],
      instances: [
        inst({ id: 'x', project: '.conduct', sessionId: 'X', createdAt: 100 }), // instance alone: 100
        inst({ id: 'y', project: '.conduct', sessionId: 'Y', createdAt: 300 }),
      ],
    });
    assert.deepEqual(live.map(c => c.sessionId), ['X', 'Y'], 'X ranks by its disk 500, not its instance 100');
    assert.equal(live[0].lastActivity, 500);
  });
  await t.test('instance activity is the later one', () => {
    const { live } = M.deriveConductors({
      conductRows: [{ sessionId: 'Z', lastActivity: 100 }],                      // disk alone: 100
      instances: [
        inst({ id: 'z', project: '.conduct', sessionId: 'Z', createdAt: 50, lastResponseAt: 600 }),
        inst({ id: 'w', project: '.conduct', sessionId: 'W', createdAt: 400 }),
      ],
    });
    assert.deepEqual(live.map(c => c.sessionId), ['Z', 'W'], 'Z ranks by its instance 600, not its disk 100');
    assert.equal(live[0].lastActivity, 600);
  });
});

test('conductorTitle prefers the title, falls back to the first prompt flagged untitled, then the sid prefix', () => {
  assert.deepEqual(M.conductorTitle({ sessionId: 'abcdefghij', title: '  Ship it ', firstPrompt: 'x' }), { text: 'Ship it', untitled: false });
  assert.deepEqual(M.conductorTitle({ sessionId: 'abcdefghij', title: '  ', firstPrompt: 'do\n  the\tthing' }), { text: 'do the thing', untitled: true });
  assert.equal(M.conductorTitle({ sessionId: 's', firstPrompt: 'y'.repeat(200) }).text.length, 80);
  assert.deepEqual(M.conductorTitle({ sessionId: 'abcdefghij' }), { text: 'abcdefgh…', untitled: true });
});

test('workersOf counts only live instances owned by that conductor', () => {
  // Invariant: a conductor's workers are the instances whose live direct owner is it; a live section lead's worker is the section lead's, not the root's.
  const instances = [
    inst({ id: 'w1', sessionId: 'w1', rootSessionId: 'A' }),
    inst({ id: 'w2', sessionId: 'w2', rootSessionId: 'A', project: 'q' }), // nested worker of an ordinary worker: same root owner
    inst({ id: 'h', sessionId: 'h', rootSessionId: null }),                 // hand-spawned
    inst({ id: 'd', sessionId: 'd', rootSessionId: null, status: 'exited', conducted: true }), // dead
    inst({ id: 'b', sessionId: 'b', rootSessionId: 'B' }),                  // another conductor
    inst({ id: 'i-SL', sessionId: 'SL', project: '.conduct', conducted: true, rootSessionId: 'A' }), // a live section lead of A
    inst({ id: 'sw', sessionId: 'sw', conducted: true, rootSessionId: 'A', callerInstanceId: 'i-SL' }), // the section lead's worker
  ];
  assert.deepEqual(M.workersOf('A', instances).map(i => i.id), ['w1', 'w2', 'i-SL']);
  assert.deepEqual(M.workersOf('SL', instances).map(i => i.id), ['sw']);
});

test('conductorProjects is the sorted distinct projects of live owned workers', () => {
  assert.deepEqual(M.conductorProjects([
    inst({ project: 'zeta' }), inst({ project: 'alpha' }), inst({ project: 'zeta' }),
  ]), ['alpha', 'zeta']);
  assert.deepEqual(M.conductorProjects([]), []);
});

test('conductorChips puts live projects first by name, then idle spawned projects newest first', () => {
  const chips = M.conductorChips({
    workers: [inst({ project: 'zeta' }), inst({ project: 'alpha' })],
    spawned: [
      { project: 'older', lastSpawnAt: '2026-01-01T00:00:00.000Z' },
      { project: 'zeta', lastSpawnAt: '2026-04-01T00:00:00.000Z' },
      { project: 'newer', lastSpawnAt: '2026-03-01T00:00:00.000Z' },
    ],
    registered: new Set(['alpha', 'zeta', 'older', 'newer']),
  });
  assert.deepEqual(chips, [
    { project: 'alpha', live: true, worktrees: [] },
    { project: 'zeta', live: true, worktrees: [] },
    { project: 'newer', live: false, worktrees: [] },
    { project: 'older', live: false, worktrees: [] },
  ], 'zeta has a live worker, so it is one live chip and never an idle duplicate');
});

test('conductorChips orders idle chips with an equal lastSpawnAt by name', () => {
  const tie = '2026-01-01T00:00:00.000Z';
  const chips = M.conductorChips({
    workers: [],
    spawned: [{ project: 'zulu', lastSpawnAt: tie }, { project: 'bravo', lastSpawnAt: tie }, { project: 'mike', lastSpawnAt: tie }],
    registered: new Set(['zulu', 'bravo', 'mike']),
  });
  assert.deepEqual(chips.map(c => c.project), ['bravo', 'mike', 'zulu']);
});

test('conductorChips drops an idle project that is no longer registered, never a live one', () => {
  const chips = M.conductorChips({
    workers: [inst({ project: 'live-gone' })],
    spawned: [
      { project: 'kept', lastSpawnAt: '2026-01-01T00:00:00.000Z' },
      { project: 'removed', lastSpawnAt: '2026-02-01T00:00:00.000Z' },
    ],
    registered: new Set(['kept']),
  });
  assert.deepEqual(chips, [{ project: 'live-gone', live: true, worktrees: [] }, { project: 'kept', live: false, worktrees: [] }]);
});

test('conductorChips carries each project\'s recorded worktrees: an idle chip its own entry\'s, a live chip its same-project entry\'s, else none', () => {
  const chips = M.conductorChips({
    workers: [inst({ project: 'live-rec' }), inst({ project: 'live-norec' })],
    spawned: [
      { project: 'live-rec', lastSpawnAt: '2026-03-01T00:00:00.000Z', worktrees: ['wt-l'] },
      { project: 'idle-rec', lastSpawnAt: '2026-02-01T00:00:00.000Z', worktrees: ['wt-a', 'wt-b'] },
      { project: 'idle-nofield', lastSpawnAt: '2026-01-01T00:00:00.000Z' },
    ],
    registered: new Set(['live-rec', 'live-norec', 'idle-rec', 'idle-nofield']),
  });
  assert.deepEqual(chips, [
    { project: 'live-norec', live: true, worktrees: [] },
    { project: 'live-rec', live: true, worktrees: ['wt-l'] },
    { project: 'idle-rec', live: false, worktrees: ['wt-a', 'wt-b'] },
    { project: 'idle-nofield', live: false, worktrees: [] },
  ]);
});

test('worktreeOwnership is none / single / mixed over all owners in the place', () => {
  const owners = M.ownersByPlace([
    inst({ project: 'p', worktree: { worktreeName: 'solo' }, rootSessionId: 'A' }),
    inst({ project: 'p', worktree: { worktreeName: 'solo' }, rootSessionId: 'A' }),
    inst({ project: 'p', worktree: { worktreeName: 'solo' }, rootSessionId: null }),
    inst({ project: 'p', worktree: { worktreeName: 'mix' }, rootSessionId: 'A' }),
    inst({ project: 'p', worktree: { worktreeName: 'mix' }, rootSessionId: 'B' }),
    inst({ project: 'p', worktree: { worktreeName: 'hand' }, rootSessionId: null }),
    inst({ project: 'p', rootSessionId: 'C' }),
  ], i => i.rootSessionId ?? null);
  assert.deepEqual(M.worktreeOwnership(owners.get('p:solo')), { kind: 'single', owner: 'A' });
  assert.deepEqual(M.worktreeOwnership(owners.get('p:mix')), { kind: 'mixed' });
  assert.deepEqual(M.worktreeOwnership(owners.get('p:hand')), { kind: 'none' });
  assert.deepEqual([...owners.get('p')], ['C'], 'the main checkout is keyed by the bare project');
});

test('ownersByPlace buckets by the owner function it is given: the root owner and the direct owner differ at the same place', () => {
  // Invariant: ownersByPlace reads owners only through its owner function, skipping an instance it maps to null.
  const instances = [
    inst({ id: 'i-SL', sessionId: 'SL', project: '.conduct', conducted: true, rootSessionId: 'L' }),
    inst({ id: 'lw', project: 'p', worktree: { worktreeName: 'wt' }, conducted: true, rootSessionId: 'L' }),
    inst({ id: 'sw', project: 'p', worktree: { worktreeName: 'wt' }, conducted: true, rootSessionId: 'L', callerInstanceId: 'i-SL' }),
    inst({ id: 'h', project: 'p', worktree: { worktreeName: 'wt' }, rootSessionId: null }),
  ];
  const root = M.ownersByPlace(instances, i => i.rootSessionId ?? null);
  const direct = M.ownersByPlace(instances, i => M.liveDirectOwnerOf(i, instances));
  assert.deepEqual([...root.get('p:wt')], ['L']);
  assert.deepEqual([...direct.get('p:wt')].sort(), ['L', 'SL']);
  assert.deepEqual(M.worktreeOwnership(root.get('p:wt')), { kind: 'single', owner: 'L' });
  assert.deepEqual(M.worktreeOwnership(direct.get('p:wt')), { kind: 'mixed' });
  assert.equal(M.ownersByPlace(instances, () => null).size, 0);
});

test('stageText is verbatim and opaque', () => {
  assert.equal(M.stageText({ playbook: 'triage-lab', stage: 'write-it-up ✎' }), 'triage-lab · write-it-up ✎');
  assert.equal(M.stageText({ playbook: 'forge', stage: null }), 'forge');
  assert.equal(M.stageText({ playbook: null, stage: null }), null);
  assert.equal(M.stageText({}), null);
});

// Invariant: deriveConductors lists exactly the non-conducted `.conduct` sessions.
test('a conducted .conduct session (a section lead) is no conductor; a non-conducted one with no owner still is', () => {
  const { live, inactive } = M.deriveConductors({
    conductRows: [
      { sessionId: 'SL', conducted: true, lastActivity: 3 },
      { sessionId: 'X', conducted: true, lastActivity: 2 },
      { sessionId: 'D', lastActivity: 1 },
    ],
    instances: [
      inst({ id: 'iL', project: '.conduct', sessionId: 'L', createdAt: 9 }),
      inst({ id: 'iH', project: '.conduct', sessionId: 'H', conducted: false, rootSessionId: null, createdAt: 8 }),
      inst({ id: 'iSL', project: '.conduct', sessionId: 'SL', conducted: true, rootSessionId: 'L', createdAt: 7 }),
      inst({ id: 'iW', project: 'p', sessionId: 'W', conducted: true, rootSessionId: 'L' }),
      inst({ id: 'iSW', project: 'q', sessionId: 'SW', conducted: true, rootSessionId: 'L' }),
    ],
  });
  assert.deepEqual(live.map(c => c.sessionId), ['L', 'H']);
  assert.deepEqual(inactive.map(c => c.sessionId), ['D']);
  // An exited conducted instance whose disk row lacks `conducted` is placed by the instance: in neither group.
  const dead = M.deriveConductors({
    conductRows: [{ sessionId: 'E', lastActivity: 1 }],
    instances: [inst({ id: 'iE', project: '.conduct', sessionId: 'E', status: 'exited', conducted: true, rootSessionId: null })],
  });
  assert.deepEqual([...dead.live, ...dead.inactive].map(c => c.sessionId), []);
});

// Invariant: an equal pair renders once; an unequal pair renders both, verbatim.
test('stageText shows a playbook and its same-named stage once', () => {
  assert.equal(M.stageText({ playbook: 'section-lead', stage: 'section-lead' }), 'section-lead');
  assert.equal(M.stageText({ playbook: 'freeform', stage: 'freeform' }), 'freeform');
  assert.equal(M.stageText({ playbook: 'relay', stage: 'review' }), 'relay · review');
});

test('ownerLabel prefers a conductor title, then a live instance label, then the sid prefix', () => {
  const conductors = { live: [{ sessionId: 'A', title: 'Alpha' }], inactive: [] };
  const instances = [inst({ sessionId: 'H', firstPrompt: 'hand  owner' })];
  assert.equal(M.ownerLabel('A', { conductors, instances }), 'Alpha');
  assert.equal(M.ownerLabel('H', { conductors, instances }), 'hand owner');
  assert.equal(M.ownerLabel('abcdefghijk', { conductors, instances }), 'abcdefgh…');
});

test('deriveConductors carries awaitingUser and awaitingUserSource from the live instance', () => {
  const { live } = M.deriveConductors({
    conductRows: [{ sessionId: 'A', lastActivity: 1 }],
    instances: [
      { id: 'iA', project: '.conduct', sessionId: 'A', status: 'idle', awaitingUser: 'plan', awaitingUserSource: 'tool' },
      { id: 'iB', project: '.conduct', sessionId: 'B', status: 'turn', awaitingUser: 'question', awaitingUserSource: 'text' },
      { id: 'iC', project: '.conduct', sessionId: 'C', status: 'idle' },
    ],
  });
  const by = new Map(live.map(c => [c.sessionId, c]));
  assert.equal(by.get('A').awaitingUser, 'plan');
  assert.equal(by.get('A').awaitingUserSource, 'tool');
  assert.equal(by.get('B').awaitingUser, 'question');
  assert.equal(by.get('B').awaitingUserSource, 'text');
  assert.equal(by.get('C').awaitingUser, null);
  assert.equal(by.get('C').awaitingUserSource, null);
});

test('a disk-only conductor row has null awaitingUser even when its disk row reports one', () => {
  const { inactive } = M.deriveConductors({
    conductRows: [{ sessionId: 'D', lastActivity: 1, awaitingUser: 'question', awaitingUserSource: 'tool' }],
  });
  assert.equal(inactive[0].awaitingUser, null);
  assert.equal(inactive[0].awaitingUserSource, null);
});

test('onDisk says whether the .conduct list carries the conductor\'s transcript', () => {
  const { live, inactive } = M.deriveConductors({
    conductRows: [{ sessionId: 'disk', lastActivity: 1 }, { sessionId: 'both', lastActivity: 2 }],
    instances: [
      inst({ id: 'b', project: '.conduct', sessionId: 'both', createdAt: 1 }),
      inst({ id: 'o', project: '.conduct', sessionId: 'only', createdAt: 1 }),
    ],
  });
  const all = new Map([...live, ...inactive].map(c => [c.sessionId, c]));
  assert.equal(all.get('disk').onDisk, true, 'disk-only');
  assert.equal(all.get('both').onDisk, true, 'disk row merged with an instance');
  assert.equal(all.get('only').onDisk, false, 'instance-only');
});

test('instancePersistent comes from a live instance; a disk-only row is false', () => {
  const { live, inactive } = M.deriveConductors({
    conductRows: [
      { sessionId: 'disk', lastActivity: 1, persistent: true },
      { sessionId: 'both', lastActivity: 2 },
    ],
    instances: [
      inst({ id: 'b', project: '.conduct', sessionId: 'both', persistent: true }),
      inst({ id: 'o', project: '.conduct', sessionId: 'only', persistent: true }),
      inst({ id: 'n', project: '.conduct', sessionId: 'normal', persistent: false }),
    ],
  });
  const persistent = Object.fromEntries([...live, ...inactive].map(c => [c.sessionId, c.instancePersistent]));
  assert.deepEqual(persistent, { disk: false, both: true, only: true, normal: false });
});

test('hasSessionId is true exactly for an instance that has a session', () => {
  assert.equal(M.hasSessionId({ sessionId: 'sid-1' }), true);
  for (const sessionId of [null, '']) assert.equal(M.hasSessionId({ sessionId }), false, JSON.stringify(sessionId));
});

test('isLiveConductor reads the row\'s live flag: a live conductor is, an exited or disk-only one is not', () => {
  const { live, inactive } = M.deriveConductors({
    conductRows: [{ sessionId: 'D', lastActivity: 1 }],
    instances: [
      { id: 'i-L', sessionId: 'L', project: '.conduct', status: 'idle' },
      { id: 'i-E', sessionId: 'E', project: '.conduct', status: 'exited' },
    ],
  });
  assert.deepEqual(live.map(c => [c.sessionId, M.isLiveConductor(c)]), [['L', true]]);
  assert.deepEqual(inactive.map(c => [c.sessionId, M.isLiveConductor(c)]).sort(), [['D', false], ['E', false]]);
});

test('projectLabel renames only the conductor project', () => {
  assert.equal(M.projectLabel(M.CONDUCT_PROJECT), M.CONDUCTOR_LABEL);
  assert.equal(M.projectLabel('.conduct'), 'Conductor');
  assert.equal(M.projectLabel('demo'), 'demo');
});

// Invariant: the direct owner is the spawner exactly when it is a live, conducted `.conduct` instance with a session; otherwise the root owner.
test('directOwnerOf is a live conducted .conduct spawner with a session, else the root owner', () => {
  const sl = (o = {}) => inst({ id: 'i-SL', sessionId: 'SL', project: '.conduct', conducted: true, rootSessionId: 'L', ...o });
  const sw = (o = {}) => inst({ id: 'sw', sessionId: 'sw', conducted: true, rootSessionId: 'L', callerInstanceId: 'i-SL', ...o });
  assert.equal(M.directOwnerOf(sw(), [sl(), sw()]), 'SL', 'a live section lead');
  const toRoot = {
    'an exited spawner': [sl({ status: 'exited' })],
    'a crashed spawner': [sl({ status: 'crashed' })],
    'a conducted spawner outside .conduct': [sl({ project: 'p' })],
    'a non-conducted .conduct spawner': [sl({ conducted: false })],
    'a spawner with no session': [sl({ sessionId: null })],
    'a caller id that names no instance': [sl({ id: 'i-other' })],
  };
  for (const [why, spawners] of Object.entries(toRoot)) assert.equal(M.directOwnerOf(sw(), [...spawners, sw()]), 'L', why);
  assert.equal(M.directOwnerOf(sw({ callerInstanceId: undefined }), [sl()]), 'L', 'no caller');
  assert.equal(M.directOwnerOf(sw({ callerInstanceId: null }), [sl()]), 'L', 'a null caller');
  assert.equal(M.directOwnerOf(sw({ callerInstanceId: 'i-gone', rootSessionId: null }), []), null, 'no spawner and no owner');
});

// Invariant: liveDirectOwnerOf is null whenever the server reports no owner (a dead or hand-spawned instance), and directOwnerOf otherwise.
test('liveDirectOwnerOf is null without a reported owner, even with a live section-lead spawner', () => {
  const sl = inst({ id: 'i-SL', sessionId: 'SL', project: '.conduct', conducted: true, rootSessionId: 'L' });
  const dead = inst({ id: 'sw', sessionId: 'sw', conducted: true, status: 'exited', rootSessionId: null, callerInstanceId: 'i-SL' });
  assert.equal(M.directOwnerOf(dead, [sl, dead]), 'SL', 'the ungated rule still names the section lead');
  assert.equal(M.liveDirectOwnerOf(dead, [sl, dead]), null);
  const live = { ...dead, status: 'idle', rootSessionId: 'L' };
  assert.equal(M.liveDirectOwnerOf(live, [sl, live]), 'SL');
  const plain = inst({ id: 'lw', conducted: true, rootSessionId: 'L' });
  assert.equal(M.liveDirectOwnerOf(plain, [sl, plain]), 'L');
});

// Invariant: a section lead's row is its conducted disk row (when listed) overlaid with its instance, as a top-level conductor's is.
test('sectionLeadRow overlays the instance on the section lead\'s conducted disk row', () => {
  const sl = inst({
    id: 'i-SL', sessionId: 'SL', project: '.conduct', conducted: true, rootSessionId: 'L', title: 'Live title', firstPrompt: 'inst prompt',
    displayStatus: 'busy', awaitingUser: 'plan', awaitingUserSource: 'tool', awaitingWake: true, waitingOnJob: true, backgroundRuns: [{ runId: 'run-1', title: 'Nightly digest', startedAt: 1, timeoutMs: 60_000, state: 'running' }],
    persistent: true, autoResumeAt: 77, queuedCount: 2, lastResponseAt: 500,
  });
  const disk = [
    { sessionId: 'other', conducted: true, title: 'nope', lastActivity: 9 },
    { sessionId: 'SL', conducted: true, title: 'Disk title', firstPrompt: 'disk prompt', lastActivity: 900 },
  ];
  const row = M.sectionLeadRow(sl, disk);
  assert.deepEqual(row, {
    sessionId: 'SL', title: 'Live title', firstPrompt: 'disk prompt', lastActivity: 900, onDisk: true,
    instanceId: 'i-SL', instanceStatus: 'idle', instanceDisplayStatus: 'busy', instanceAwaitingWake: true, instanceWaitingOnJob: true, instanceOnRun: true,
    awaitingUser: 'plan', awaitingUserSource: 'tool', instancePersistent: true, autoResumeAt: 77, queuedCount: 2, live: true,
  });
  const bare = M.sectionLeadRow({ ...sl, title: null }, []);
  assert.equal(bare.onDisk, false);
  assert.equal(bare.title, null);
  assert.equal(bare.firstPrompt, 'inst prompt');
  assert.equal(bare.lastActivity, 500);
  assert.equal(M.sectionLeadRow({ ...sl, title: null }, disk).title, 'Disk title', 'the disk title stands when the instance has none');
  assert.equal(M.sectionLeadRow({ ...sl, status: 'exited' }, disk).live, false);
});

// A1/A5 (embedding): the top-level session of a tree is the topmost non-conducted ancestor.
test('rootSessionOf: a conducted session reports its recorded root, a top-level one itself', () => {
  assert.equal(M.rootSessionOf({ conducted: true, rootSessionId: 'root-1', sessionId: 'w-1' }), 'root-1');
  assert.equal(M.rootSessionOf({ conducted: true, rootSessionId: null, sessionId: 'w-1' }), null, 'a broken lineage has no root');
  assert.equal(M.rootSessionOf({ conducted: true, sessionId: 'w-1' }), null, 'an absent root is null');
  assert.equal(M.rootSessionOf({ conducted: false, rootSessionId: 'other', sessionId: 'top-1' }), 'top-1');
  assert.equal(M.rootSessionOf({ sessionId: 'top-2' }), 'top-2');
  assert.equal(M.rootSessionOf({ conducted: false, sessionId: null }), null);
});
