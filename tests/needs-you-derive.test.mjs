// Pure derivations behind the needs-you strip and the waiting-on-you ring
// (shared/needsYou.ts). No DOM.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.resolve(__dirname, '..', 'shared');
const N = await import(pathToFileURL(path.join(PUB, 'needsYou.ts')).href);
const { deriveConductors } = await import(pathToFileURL(path.join(PUB, 'conductors.ts')).href);

const cond = (sid, o = {}) => ({
  id: `inst-${sid}`, project: '.conduct', sessionId: sid, status: 'idle', createdAt: 1000, ...o,
});
const handInst = (sid, o = {}) => ({
  id: `inst-${sid}`, project: 'p', sessionId: sid, status: 'idle', conducted: false, rootSessionId: null, createdAt: 1000, ...o,
});
const workerInst = (sid, owner, o = {}) => ({
  id: `inst-${sid}`, project: 'p', sessionId: sid, status: 'idle', conducted: true, rootSessionId: owner, createdAt: 1000, ...o,
});

function strip(instances, conductRows = []) {
  const conductors = deriveConductors({ conductRows, instances });
  return N.deriveStrip({ conductors: conductors.live, instances });
}
const sids = (entries) => entries.map(e => e.sessionId);
const groupOf = (g, sid) => ['waiting', 'running', 'finished'].filter(k => g[k].some(e => e.sessionId === sid));

test('awaitingUser wins over every run state: a conductor re-invoked by a callback, or on a worker, is listed once, under waiting', () => {
  const g = strip([
    cond('T', { status: 'turn', awaitingUser: 'question', awaitingUserSource: 'text' }),
    cond('W', { status: 'idle', awaitingWake: true, awaitingUser: 'plan', awaitingUserSource: 'tool' }),
    cond('I', { status: 'idle', awaitingUser: 'question', awaitingUserSource: 'tool' }),
  ]);
  assert.deepEqual(groupOf(g, 'T'), ['waiting']);
  assert.deepEqual(groupOf(g, 'W'), ['waiting']);
  assert.deepEqual(groupOf(g, 'I'), ['waiting']);
});

test('idle without a pending wake is finished; idle on a worker, turn, spawning and displayStatus running over idle are running', () => {
  const g = strip([
    cond('F', { status: 'idle' }),
    cond('W', { status: 'idle', awaitingWake: true }),
    cond('T', { status: 'turn' }),
    cond('S', { status: 'spawning' }),
    cond('D', { status: 'idle', displayStatus: 'running' }),
  ]);
  assert.deepEqual(groupOf(g, 'F'), ['finished']);
  for (const sid of ['W', 'T', 'S', 'D']) assert.deepEqual(groupOf(g, sid), ['running'], sid);
});

test('stripGroupOf reads the dot status it is given and nothing else', () => {
  assert.equal(N.stripGroupOf({ live: true, status: 'running', awaitingWake: false, awaitingUser: null }), 'running');
  assert.equal(N.stripGroupOf({ live: true, status: 'idle', awaitingWake: false, awaitingUser: null }), 'finished');
  assert.equal(N.stripGroupOf({ live: false, status: 'idle', awaitingWake: false, awaitingUser: 'question' }), null);
});

test('exited and crashed sessions are never listed, even with awaitingUser set', () => {
  const g = strip([
    cond('X', { status: 'exited', awaitingUser: 'question', awaitingUserSource: 'tool' }),
    cond('C', { status: 'crashed', awaitingUser: 'plan', awaitingUserSource: 'tool' }),
    handInst('hx', { status: 'exited', awaitingUser: 'question', awaitingUserSource: 'text' }),
    handInst('hc', { status: 'crashed' }),
  ]);
  assert.ok(N.isStripEmpty(g));
});

test('a disk-only conductor is never listed, even when its disk row reports awaitingUser', () => {
  const g = strip([], [{ sessionId: 'D', title: 'disk', awaitingUser: 'question', awaitingUserSource: 'tool', lastActivity: 5 }]);
  assert.ok(N.isStripEmpty(g));
});

test('a busy hand-spawned session is Running, not Finished; idle is Finished; an ask is Waiting', () => {
  const g = strip([
    handInst('hw', { awaitingUser: 'question', awaitingUserSource: 'text' }),
    handInst('hf'),
    handInst('ht', { status: 'turn' }),
    handInst('hs', { status: 'spawning' }),
    handInst('hd', { status: 'idle', displayStatus: 'running' }),
    handInst('hj', { status: 'idle', waitingOnJob: true }),
    handInst('ha', { status: 'idle', awaitingWake: true }),
  ]);
  assert.deepEqual(sids(g.running), ['ht', 'hs', 'hd', 'hj', 'ha']);
  assert.deepEqual(sids(g.waiting), ['hw']);
  assert.deepEqual(sids(g.finished), ['hf']);
  for (const sid of ['ht', 'hs', 'hd', 'hj', 'ha']) assert.deepEqual(groupOf(g, sid), ['running'], sid);
});

test('Running: conductors first, then busy hand-spawned sessions newest first; a busy conducted worker is never listed', () => {
  const g = strip([
    cond('C', { status: 'turn' }),
    handInst('hOld', { status: 'turn', createdAt: 100 }),
    handInst('hNew', { status: 'turn', createdAt: 50, lastResponseAt: 9000 }),
    workerInst('w', 'C', { status: 'turn' }),
    workerInst('wh', 'hNew', { status: 'turn' }),
  ]);
  assert.deepEqual(sids(g.running), ['C', 'hNew', 'hOld']);
  assert.deepEqual(groupOf(g, 'w'), [], 'a conductor\'s busy worker');
  assert.deepEqual(groupOf(g, 'wh'), [], 'a hand-spawned session\'s busy worker');
  assert.deepEqual(sids(g.finished), []);
});

test('conducted workers never appear in any status, even with awaitingUser forced on', () => {
  const g = strip([
    cond('A', { status: 'turn' }),
    workerInst('w1', 'A'),
    workerInst('w2', 'A', { status: 'turn' }),
    workerInst('w3', 'A', { awaitingUser: 'question', awaitingUserSource: 'tool' }),
    workerInst('w4', null, { awaitingUser: 'plan', awaitingUserSource: 'tool' }),
  ]);
  const all = [...g.waiting, ...g.running, ...g.finished];
  assert.deepEqual(sids(all), ['A']);
});

test('a .conduct normal instance counts as a conductor; a hand-spawned session that owns workers is still hand-spawned', () => {
  const g = strip([
    cond('T', { status: 'turn' }),
    handInst('h', { status: 'turn' }),
    workerInst('w', 'h'),
    handInst('h2'),
  ]);
  assert.deepEqual(sids(g.running), ['T', 'h'], 'conductors first, then the hand-spawned owner');
  assert.equal(g.running[0].conductor, true);
  assert.equal(g.running[1].conductor, false);
  assert.deepEqual(groupOf(g, 'w'), []);
  assert.deepEqual(sids(g.finished), ['h2']);
  assert.equal(g.finished[0].conductor, false);
});

test('within a group: conductors in the given order first, then hand-spawned sessions newest first', () => {
  const instances = [
    handInst('hOld', { createdAt: 100 }),
    cond('cOld', { createdAt: 200 }),
    handInst('hNew', { createdAt: 50, lastResponseAt: 9000 }),
    cond('cNew', { createdAt: 5000 }),
  ];
  const conductors = deriveConductors({ instances });
  const g = N.deriveStrip({ conductors: conductors.live, instances });
  assert.deepEqual(sids(g.finished), ['cNew', 'cOld', 'hNew', 'hOld']);
  const flipped = N.deriveStrip({ conductors: [...conductors.live].reverse(), instances });
  assert.deepEqual(sids(flipped.finished), ['cOld', 'cNew', 'hNew', 'hOld'], 'conductor order is the given order');
});

test('entries carry the conductor label (title, then first prompt, then sid prefix) and their instanceId', () => {
  const g = strip([
    cond('aaaaaaaaaaaa', { title: 'Alpha' }),
    cond('bbbbbbbbbbbb', { firstPrompt: 'fix   the\nthing' }),
    cond('cccccccccccc'),
    handInst('hhhhhhhhhhhh', { firstPrompt: 'hand prompt' }),
  ]);
  const by = new Map(g.finished.map(e => [e.sessionId, e]));
  assert.equal(by.get('aaaaaaaaaaaa').label, 'Alpha');
  assert.equal(by.get('bbbbbbbbbbbb').label, 'fix the thing');
  assert.equal(by.get('cccccccccccc').label, 'cccccccc…');
  assert.equal(by.get('hhhhhhhhhhhh').label, 'hand prompt');
  assert.equal(by.get('aaaaaaaaaaaa').instanceId, 'inst-aaaaaaaaaaaa');
});

test('askLabel names the three asks distinctly: tool question, tool plan, text ask', () => {
  assert.equal(N.askLabel('question', 'tool'), 'question');
  assert.equal(N.askLabel('plan', 'tool'), 'plan approval');
  assert.equal(N.askLabel('question', 'text'), 'asked in text');
});

test('runLabel: on a worker, idle, running for turn and running, else the raw status', () => {
  assert.equal(N.runLabel('idle', true), 'on a worker');
  assert.equal(N.runLabel('idle', false), 'idle');
  assert.equal(N.runLabel('turn', false), 'running');
  assert.equal(N.runLabel('running', false), 'running');
  assert.equal(N.runLabel('spawning', false), 'spawning');
});

// Invariant: a session whose coming wake is a background program's own reads as
// waiting on a program, whatever else it waits on, and only while idle with a wake coming.
test('a background program is named wherever the wait is shown', () => {
  const wait = { status: 'idle', awaitingWake: true, backgroundRuns: [{ runId: 'run-1', title: 'Nightly digest', startedAt: 1, timeoutMs: 60_000, state: 'running' }] };
  assert.equal(N.waitingOn('idle', true, false, true), 'run');
  assert.equal(N.waitingOn('idle', true, true, true), 'run', 'over a job');
  assert.equal(N.waitingOn('idle', true, true, false), 'worker');
  assert.equal(N.waitingOn('turn', true, false, true), null);
  assert.equal(N.waitingOn('idle', false, false, true), null);
  const g = strip([cond('C', wait), handInst('H', wait)]);
  assert.deepEqual(sids(g.running), ['C', 'H']);
  for (const e of g.running) assert.equal(N.entryReason(e, 'running'), N.runLabel('idle', true, false, true), e.sessionId);
  assert.notEqual(N.runLabel('idle', true, false, true), N.runLabel('idle', true, false, false));
  assert.ok(N.needsYouTitle({ ...g.running[0], awaitingUser: 'question', awaitingUserSource: 'tool' }).endsWith(N.runLabel('idle', true, false, true)));
});

test('entry reasons: ask · run when waiting, working / on a worker when running, turn ended when finished', () => {
  const e = (o) => ({ status: 'idle', awaitingWake: false, awaitingUser: null, awaitingUserSource: null, ...o });
  assert.equal(N.entryReason(e({ awaitingUser: 'plan', awaitingUserSource: 'tool' }), 'waiting'), 'plan approval · idle');
  assert.equal(N.entryReason(e({ status: 'turn', awaitingUser: 'question', awaitingUserSource: 'text' }), 'waiting'), 'asked in text · running');
  assert.equal(N.entryReason(e({ awaitingWake: true, awaitingUser: 'question', awaitingUserSource: 'tool' }), 'waiting'), 'question · on a worker');
  assert.equal(N.entryReason(e({ status: 'turn' }), 'running'), 'working');
  assert.equal(N.entryReason(e({ awaitingWake: true }), 'running'), 'on a worker');
  assert.equal(N.entryReason(e({}), 'finished'), 'turn ended');
  assert.equal(N.needsYouTitle(e({ awaitingUser: 'plan', awaitingUserSource: 'tool' })), 'waiting on you (plan approval) · idle');
  assert.equal(N.needsYouTitle(e({ status: 'turn', awaitingUser: 'question', awaitingUserSource: 'text' })), 'waiting on you (asked in text) · running');
});

// Invariant: the unread flag adds `· unread` to the Finished reason only; the
// other groups' reasons ignore it.
test('entry reasons: the unread flag reads `turn ended · unread` in Finished and nowhere else', () => {
  const e = (o) => ({ status: 'idle', awaitingWake: false, awaitingUser: null, awaitingUserSource: null, ...o });
  assert.equal(N.entryReason(e({}), 'finished', true), 'turn ended · unread');
  assert.equal(N.entryReason(e({}), 'finished', false), 'turn ended');
  assert.equal(N.entryReason(e({ awaitingUser: 'plan', awaitingUserSource: 'tool' }), 'waiting', true), 'plan approval · idle');
  assert.equal(N.entryReason(e({ status: 'turn' }), 'running', true), 'working');
});

test('no playbook assumption: rows differing only in playbook and stage group and label identically', () => {
  const variants = [
    { playbook: null, stage: null },
    { playbook: 'anything', stage: 'whatever' },
    { playbook: 'plugin-x/weird', stage: 'write-it-up ✎' },
    { playbook: '', stage: 'x' },
  ];
  const shape = (v) => {
    const g = strip([
      cond('A', { title: 'A', status: 'turn', ...v }),
      cond('B', { title: 'B', awaitingUser: 'plan', awaitingUserSource: 'tool', ...v }),
      handInst('h', { title: 'h', ...v }),
      workerInst('w', 'A', { ...v }),
    ]);
    const pick = (es) => es.map(e => [e.sessionId, e.label]);
    return { waiting: pick(g.waiting), running: pick(g.running), finished: pick(g.finished) };
  };
  const base = shape(variants[0]);
  for (const v of variants.slice(1)) assert.deepEqual(shape(v), base, JSON.stringify(v));
});

test('isStripEmpty holds for no instances and for conducted workers only; a busy hand-spawned session makes it non-empty', () => {
  assert.ok(N.isStripEmpty(strip([])));
  assert.ok(N.isStripEmpty(strip([workerInst('w1', 'X'), workerInst('w2', 'X', { status: 'turn' })])));
  assert.equal(N.isStripEmpty(strip([handInst('h1', { status: 'turn' })])), false);
  assert.equal(N.isStripEmpty(strip([handInst('h')])), false);
});

// Invariant: every entry carries the close facts (project, worktree, persistent, synthetic) the strip's × sends, for a conductor and a hand-spawned session in a worktree.
test('entries carry projectName, worktreeName, persistent and synthetic for the strip ×', () => {
  const wt = { worktreeName: 'wt', branch: 'cc/wt', baseBranch: 'main' };
  const g = strip([
    cond('C', { persistent: true }),
    cond('D'),
    handInst('H', { worktree: wt, persistent: true }),
    handInst('T'),
  ], [{ sessionId: 'C', lastActivity: 1 }]);
  const entry = (sid) => [...g.waiting, ...g.running, ...g.finished].find(e => e.sessionId === sid);
  const facts = (e) => ({ projectName: e.projectName, worktreeName: e.worktreeName, persistent: e.persistent, synthetic: e.synthetic });
  assert.deepEqual(facts(entry('C')), { projectName: '.conduct', worktreeName: null, persistent: true, synthetic: false }, 'a conductor with a listed transcript');
  assert.deepEqual(facts(entry('D')), { projectName: '.conduct', worktreeName: null, persistent: false, synthetic: true }, 'a conductor with no listed transcript');
  assert.deepEqual(facts(entry('H')), { projectName: 'p', worktreeName: 'wt', persistent: true, synthetic: false }, 'a persistent hand-spawned session in a worktree');
  assert.deepEqual(facts(entry('T')), { projectName: 'p', worktreeName: null, persistent: false, synthetic: true }, 'a normal hand-spawned session is synthetic');
});

test('topLevelEntries and deriveStrip agree on a running hand session: it is listed under Running', () => {
  const instances = [handInst('H', { status: 'turn' })];
  const conductors = deriveConductors({ instances }).live;
  assert.deepEqual(sids(N.topLevelEntries({ conductors, instances })), ['H']);
  assert.deepEqual(groupOf(N.deriveStrip({ conductors, instances }), 'H'), ['running']);
});

test('topLevelEntries excludes conducted workers and dead sessions, and lists conductors before hand sessions', () => {
  const instances = [
    handInst('H1', { createdAt: 1 }),
    workerInst('W', 'C'),
    handInst('X', { status: 'exited' }),
    handInst('Z', { status: 'crashed' }),
    cond('C'),
    handInst('H2', { createdAt: 5 }),
  ];
  const conductors = deriveConductors({ instances }).live;
  assert.deepEqual(sids(N.topLevelEntries({ conductors, instances })), ['C', 'H2', 'H1']);
});

// Background Bash jobs: `waitingOnJob` (list()'s display-only tree flag) holds an
// idle session out of Finished exactly as a held wake does, and reads "on a job".
test('waitingOn: worker beats job, and only an idle session waits on either', () => {
  assert.equal(N.waitingOn('idle', true, false), 'worker');
  assert.equal(N.waitingOn('idle', false, true), 'job');
  assert.equal(N.waitingOn('idle', true, true), 'worker', 'a held wake wins');
  assert.equal(N.waitingOn('idle', false, false), null);
  for (const s of ['turn', 'running', 'spawning', 'exited']) {
    assert.equal(N.waitingOn(s, true, true), null, s);
  }
});

test('an idle conductor waiting on a job is running, not finished, and reads "on a job"', () => {
  const g = strip([
    cond('J', { status: 'idle', waitingOnJob: true }),
    cond('B', { status: 'idle', waitingOnJob: true, awaitingWake: true }),
    cond('F', { status: 'idle', waitingOnJob: false }),
  ]);
  assert.deepEqual(groupOf(g, 'J'), ['running']);
  assert.deepEqual(groupOf(g, 'F'), ['finished']);
  const reason = (sid) => N.entryReason(g.running.find(e => e.sessionId === sid), 'running');
  assert.equal(reason('J'), 'on a job');
  assert.equal(reason('B'), 'on a worker', 'both flags: the held wake wins');
});

test('a hand-spawned idle session waiting on a job is not finished', () => {
  const g = strip([handInst('h', { status: 'idle', waitingOnJob: true }), handInst('f', { status: 'idle' })]);
  assert.deepEqual(groupOf(g, 'h'), ['running'], 'a job keeps it out of Finished');
  assert.deepEqual(groupOf(g, 'f'), ['finished']);
  assert.equal(N.entryReason(g.running.find(e => e.sessionId === 'h'), 'running'), 'on a job');
});

test('a non-idle session with waitingOnJob never reads "on a job"', () => {
  const e = (o) => ({ status: 'idle', awaitingWake: false, waitingOnJob: true, awaitingUser: null, awaitingUserSource: null, ...o });
  assert.equal(N.entryReason(e({ status: 'turn' }), 'running'), 'working');
  assert.equal(N.entryReason(e({ status: 'running' }), 'running'), 'working');
  assert.equal(N.runLabel('running', false, true), 'running');
  assert.equal(N.runLabel('idle', false, true), 'on a job');
  assert.equal(N.runLabel('idle', true, true), 'on a worker');
  assert.equal(N.needsYouTitle(e({ awaitingUser: 'plan', awaitingUserSource: 'tool' })), 'waiting on you (plan approval) · on a job');
  assert.equal(N.stripGroupOf({ live: true, status: 'idle', awaitingWake: false, waitingOnJob: true, awaitingUser: null }), 'running');
});

// Invariant: the strip population excludes a section lead in every run state and keeps the lead and a hand session.
test('a section lead is in no strip group in any run state; the lead and a hand session are', () => {
  for (const status of ['idle', 'turn']) {
    const g = strip([
      cond('L'),
      handInst('HS', { status: 'turn' }),
      cond('SL', { conducted: true, rootSessionId: 'L', status }),
    ]);
    assert.deepEqual(groupOf(g, 'SL'), [], `section lead (${status}) is listed nowhere`);
    assert.deepEqual(groupOf(g, 'L').length, 1, 'the lead is listed');
    assert.deepEqual(groupOf(g, 'HS').length, 1, 'the hand session is listed');
  }
});
