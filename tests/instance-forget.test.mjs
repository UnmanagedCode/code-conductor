// What a session leaves behind when it leaves the registry: one top-level test
// per state × exit-path cell, each run over every way that path is taken.
//
// `persistent exits` is the control column: that session does NOT leave, so its
// row, scroll-back, wake edges and directories must all still be there.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootServer, api, waitFor, freshProjectsRoot, rmrf, seedSessionJsonl } from './helpers.mjs';
import { SwitchLauncher } from './switchLauncher.mjs';
import { quiesceHub } from './hubQuiesce.mjs';
import { settleSessionWrites } from '../src/sessionStore.ts';
import { sessionTmpDir } from '../src/instances.ts';
import { localPlace } from '../src/projects.ts';
import { conventionSkillsDir } from '../src/conventionSkills.ts';
import { noteOwner } from './placeUnder.mjs';

const SCENARIO = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'scenario-instance.json');
let ctx, baseUrl, instances, launcher, home;
before(async () => {
  launcher = new SwitchLauncher();
  ctx = await bootServer({ scenarioPath: SCENARIO, claudeLauncher: launcher });
  ({ baseUrl, instances } = ctx);
});
after(async () => { await ctx.close(); });
beforeEach(async () => {
  ({ home, projectsRoot: ctx.projectsRoot } = await freshProjectsRoot());
  launcher.plan = [];
  await api(baseUrl, 'POST', '/api/projects/.conduct/ensure');
  for (const name of ['p', 'q']) await api(baseUrl, 'POST', '/api/projects', { name });
});
afterEach(async () => {
  await instances.shutdown(); await settleSessionWrites(); await rmrf(home);
});

async function spawn({ project = 'p', persistent = false, hold = false, ...extra } = {}) {
  if (hold) launcher.plan.push({ hold: true });
  const r = await api(baseUrl, 'POST', '/api/instances', { project, mode: 'bypassPermissions', persistent, ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const inst = instances.get(r.body.id);
  await waitFor(() => inst.status === 'idle');
  return inst;
}
const stop = (i) => i.kill({ graceMs: 50 });
const crash = async (i) => { i.proc.kill('SIGKILL'); await waitFor(() => !i.proc); };
const remove = (i) => instances.remove(i.id);
const removeProject = (i) => instances.removeAllForProject(i.project);

// Exit path → how a session takes it: [name, persistent, already dead, run].
const LEAVES = {
  removed: [['normal', false, false, remove], ['persistent', true, false, remove], ['persistent, already stopped', true, true, remove]],
  'project deleted': [['normal', false, false, removeProject], ['persistent', true, false, removeProject], ['persistent, already stopped', true, true, removeProject]],
  'normal session exits': [['stopped', false, false, stop], ['crashed', false, false, crash]],
};
const STAYS = [['stopped', stop], ['crashed', crash]];

function cell(state, exit, fn) { test(`cell: ${state} × ${exit}`, fn); }
// Runs `check` over every variant of a leaving path, on a session `arrange`d first.
function leaving(state, arrange, check, { project } = {}) {
  for (const [exit, variants] of Object.entries(LEAVES)) {
    cell(state, exit, async (t) => {
      for (const [name, persistent, dead, run] of variants) {
        await t.test(name, async () => {
          const inst = await spawn({ persistent, project });
          const facts = await arrange(inst);
          if (dead) await stop(inst);
          await run(inst);
          assert.equal(instances.get(inst.id), undefined, 'left the registry');
          await check(inst, facts);
        });
      }
    });
  }
}
function staying(state, arrange, check) {
  cell(state, 'persistent session exits', async (t) => {
    for (const [name, run] of STAYS) {
      await t.test(name, async () => {
        const inst = await spawn({ persistent: true });
        const facts = await arrange(inst);
        await run(inst);
        assert.equal(instances.get(inst.id), inst, 'still listed');
        await check(inst, facts, name);
      });
    }
  });
}

// ── scroll-back ─────────────────────────────────────────────────────────────
const mark = (inst) => { inst._emitUi({ kind: 'system', subtype: 'stderr', data: { line: 'MARK' } }); };
const paged = (inst) => {
  const pager = instances.pagerFor(inst.id);
  assert.ok(pager, 'a pane still showing it can page');
  assert.ok(pager.ringSnapshot().some(e => e.data?.line === 'MARK'), 'its ring is intact');
};
leaving('scroll-back', mark, paged);
staying('scroll-back', mark, paged);

// ── idle wakes ──────────────────────────────────────────────────────────────
async function owned(inst) {
  const owner = await spawn({ project: 'q' });
  const sent = [];
  owner.prompt = async (t) => { sent.push(t); };
  noteOwner(instances, owner.sessionId, inst.sessionId, 600_000);
  instances._idleHub.onTurnStart(inst.id);
  assert.ok(instances._idleSubscribers.get(inst.id)?.has(owner.id), 'premise: armed');
  return { owner, sent };
}
leaving('idle wakes', owned, async (inst, { owner }) => {
  await quiesceHub(instances._idleHub);
  assert.equal(instances._idleSubscribers.has(inst.id), false, 'nothing armed on it');
  assert.deepEqual(instances.ownedWakeTargetsOf(owner.id), [], 'no owner edge to it');
});
staying('idle wakes', owned, async (inst, { owner, sent }, how) => {
  await quiesceHub(instances._idleHub);
  if (how === 'crashed') { assert.equal(sent.length, 1); assert.match(sent[0], /EXITED/); }
  assert.deepEqual(instances._idleHub.ownersOf(inst.id), [owner.id], 'the ownership edge stays');
});
// O owns C owns G, all in `p`; C ended its turn while G still runs, so O's wake
// is held on C. G stops at once and C, O only at the grace deadline.
cell('idle wakes', 'project deleted, as one group', async (t) => {
  for (const persistent of [true, false]) {
    await t.test(persistent ? 'persistent' : 'normal', async () => {
      const O = await spawn({ persistent, hold: true });
      const C = await spawn({ persistent, hold: true });
      const G = await spawn({ persistent });
      const sent = [];
      for (const x of [O, C]) x.prompt = async (text) => { sent.push(text); };
      noteOwner(instances, O.sessionId, C.sessionId, 600_000);
      noteOwner(instances, C.sessionId, G.sessionId, 600_000);
      G._setStatus('turn'); C._setStatus('turn');
      C._setStatus('idle'); C._emitUi({ kind: 'turn_end' });
      assert.ok(instances._idleHub._holding.has(C.id), 'premise: O\'s wake is held on C');
      const order = [];
      for (const x of [O, C, G]) x.on('session_exited', () => order.push(x));
      await removeProject(G);
      await quiesceHub(instances._idleHub);
      assert.equal(order[0], G, 'premise: the worker stopped first');
      assert.deepEqual(sent, [], 'no session being deleted was woken');
      for (const x of [O, C, G]) assert.equal(instances._idleSubscribers.has(x.id), false);
    });
  }
});

// ── directories ─────────────────────────────────────────────────────────────
async function dirs(inst) {
  inst._redirect = { close: async () => {} };
  const made = [sessionTmpDir(inst.id), conventionSkillsDir(inst.id)];
  assert.equal(inst._conventionSkillsDir, made[1]);
  for (const d of made) { await fs.mkdir(d, { recursive: true }); await fs.writeFile(path.join(d, 'f'), 'x'); }
  return made;
}
leaving('directories', dirs, (_inst, made) => assert.deepEqual(made.filter(existsSync), []));
staying('directories', dirs, (_inst, made) => assert.deepEqual(made.filter(existsSync), made, 'kept for a respawn'));
cell('directories', 'cc shuts down', async () => {
  const made = await dirs(await spawn());
  await instances.shutdown();
  assert.deepEqual(made.filter(existsSync), []);
});

// ── pending renewal ─────────────────────────────────────────────────────────
const renew = (inst) => { instances.armSessionRenew(inst.id, { summary: 's' }); };
const noRenewal = (inst) => {
  assert.equal(instances._sessionRenew.pending.has(inst.id), false);
  assert.equal(inst.transition.wakeWaits, false); assert.equal(inst.transition.renewing, false);
};
leaving('pending renewal', renew, noRenewal);
staying('pending renewal', renew, noRenewal);

// ── overage deadline ────────────────────────────────────────────────────────
const pause = (inst) => {
  instances._autoResumeTimers.set(inst.id, Date.now() + 3_600_000);
  inst.autoResumeAt = Math.round(Date.now() / 1000) + 3600;
};
leaving('overage deadline', pause, (inst) => assert.equal(instances._autoResumeTimers.has(inst.id), false));
staying('overage deadline', pause, (inst) => assert.equal(instances._autoResumeTimers.has(inst.id), true, 'reports "skipped" when due'));

// ── renewal nudge ───────────────────────────────────────────────────────────
// Its sweep runs only while some session has a nudge owed.
const live = new Set();
leaving('renewal nudge', async (inst) => {
  instances.idleNudgeTimers = { setInterval: () => { const h = {}; live.add(h); return h; }, clearInterval: (h) => live.delete(h) };
  const r = await api(baseUrl, 'POST', '/api/settings/models/prefs', { conductorIdleNudge: { enabled: true, value: 50 } });
  assert.equal(r.status, 200);
  instances.emit('event', { id: inst.id, ev: { kind: 'turn_end' } });
  assert.equal(live.size, 1, 'premise: a nudge is owed');
}, () => assert.equal(live.size, 0), { project: '.conduct' });

// ── the operation itself ────────────────────────────────────────────────────
test('forgetting a session twice changes nothing more', async () => {
  const inst = await spawn({ persistent: true }); const other = await spawn();
  mark(inst); const made = await dirs(inst); const kept = await dirs(other);
  const { owner } = await owned(other);
  await instances.remove(inst.id);
  const statuses = []; const note = (s) => statuses.push(s.id);
  instances.on('status', note);
  try { instances._forget(inst); } finally { instances.off('status', note); }
  paged(inst);
  assert.deepEqual(made.filter(existsSync), []);
  assert.deepEqual(statuses, []);
  assert.equal(instances.get(other.id), other);
  assert.deepEqual(kept.filter(existsSync), kept);
  assert.ok(instances._idleSubscribers.get(other.id).has(owner.id));
});

test('a project deletion that fails on one session still removes the others and leaves no mark', async () => {
  const bad = await spawn({ persistent: true }); const good = await spawn({ persistent: true, hold: true });
  bad.ringSnapshot = () => { throw new Error('boom'); };
  await assert.rejects(removeProject(good), /boom/);
  assert.equal(instances.get(good.id), undefined, 'the slower session was waited for and removed');
  assert.equal(instances.get(bad.id), bad, 'the failed one is still listed');
  assert.equal(instances._removing.size, 0);
  delete bad.ringSnapshot;
  assert.equal(await removeProject(bad), 1, 'and a retry removes it');
});

test('a directory that cannot be deleted is reported, and the session still leaves', async (t) => {
  const inst = await spawn({ persistent: true });
  const [tmp] = await dirs(inst);
  inst._conventionSkillsDir = 'bad\0path';
  const warn = t.mock.method(console, 'warn', () => {});
  await instances.remove(inst.id);
  assert.equal(instances.get(inst.id), undefined);
  assert.equal(existsSync(tmp), false);
  assert.ok(warn.mock.calls.some(c => /could not reclaim bad/.test(String(c.arguments[0]))));
});

test('a normal session being rewound keeps its row, wake edges and temp directory', async () => {
  const sid = 'ee11ff33-0000-4000-8000-00000000f0f0';
  const line = (type, uuid, message) => ({ type, uuid, message });
  await seedSessionJsonl(localPlace(path.join(ctx.projectsRoot, 'p')), sid, [1, 2].flatMap(i => [
    line('user', `u${i}`, { role: 'user', content: `p${i}` }),
    line('assistant', `a${i}`, { id: `m${i}`, role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }),
  ]));
  const inst = await spawn({ resume: sid });
  inst._relaunchGraceMs = 30;
  // launch() rebuilds the generated skills, so only the temp directory can show a clean-up.
  const [tmp] = await dirs(inst); const { owner } = await owned(inst);
  const proc = inst.proc;
  const r = await api(baseUrl, 'POST', `/api/instances/${inst.id}/rewind`, { userMessageIndex: 1, text: 'p2' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.notEqual(inst.proc, proc, 'premise: the process was replaced');
  assert.equal(instances.get(inst.id), inst);
  assert.ok(existsSync(tmp));
  assert.deepEqual(instances._idleHub.ownersOf(inst.id), [owner.id]);
});
