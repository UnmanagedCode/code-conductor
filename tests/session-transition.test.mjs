// What may overlap what on one session: every held state against every arrival
// (CELLS), and every state reachable by admitted steps (the walk).
//
// A "no" cell is level `entry`: the state is held through SessionTransition and
// the arrival comes in through the entry point production uses, which refuses
// with its own code and text and changes nothing. A "yes" cell is level
// `class`: a SessionTransition holding the state admits the arrival.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { bootServer, api, waitFor, freshProjectsRoot, rmrf, seedSessionJsonl } from './helpers.mjs';
import { SwitchLauncher } from './switchLauncher.mjs';
import { hold } from './transitionHolds.mjs';
import { settleSessionWrites } from '../src/sessionStore.ts';
import { localPlace, sessionFilePath } from '../src/projects.ts';
import { addCustomModel } from '../src/appSettings.ts';
import { SessionTransition } from '../src/sessionTransition.ts';

const SCENARIO = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'scenario-resume-strict.json');

const HELD = ['rewind-preparing', 'rewind-replacing', 'prune', 'switch-replacing', 'switch-settling',
  'respawn', 'renewal-armed', 'renewal-clearing', 'renewal-reseeding', 'fork', 'resume', 'carry-over'];
const ARRIVALS = ['rewind', 'prune', 'model-switch', 'fork', 'respawn', 'resume',
  'renew', 'request-renewal', 'prompt', 'change-effort', 'terminate', 'cc-restart'];

const N = 'no:entry';
const Y = 'yes:class';
// One row per held state, one cell per arrival, in the order of ARRIVALS.
const CELLS = [
  ['rewind-preparing',  N, N, N, N, N, N, N, N, N, Y, Y, Y],
  ['rewind-replacing',  N, N, N, N, N, N, N, N, N, Y, Y, Y],
  ['prune',             N, N, N, N, N, N, N, N, N, Y, Y, Y],
  ['switch-replacing',  N, N, N, N, N, N, N, N, N, N, Y, Y],
  ['switch-settling',   N, N, N, N, N, N, N, N, N, N, Y, Y],
  ['respawn',           N, N, N, Y, N, N, Y, Y, Y, Y, Y, Y],
  ['renewal-armed',     N, N, N, N, Y, Y, Y, N, Y, Y, Y, Y],
  ['renewal-clearing',  N, N, N, N, Y, Y, Y, N, Y, Y, Y, Y],
  ['renewal-reseeding', N, N, N, N, Y, Y, Y, N, Y, Y, Y, Y],
  ['fork',              N, N, N, N, Y, Y, Y, Y, Y, Y, Y, Y],
  ['resume',            N, N, N, Y, N, Y, Y, Y, Y, Y, Y, Y],
  ['carry-over',        Y, Y, Y, Y, Y, Y, Y, Y, Y, Y, Y, Y],
];
const cells = CELLS.flatMap(([held, ...row]) => row.map((cell, i) => {
  const [answer, level] = cell.split(':');
  return { held, arrival: ARRIVALS[i], answer, level };
}));

// Invariant: the table covers every pair once, and every refusal is proved
// through a real entry point.
test('the cell table lists every pair once, with every "no" at level entry', (t) => {
  const pairs = cells.map((c) => `${c.held} × ${c.arrival}`);
  assert.deepEqual([...pairs].sort(), HELD.flatMap((h) => ARRIVALS.map((a) => `${h} × ${a}`)).sort());
  assert.deepEqual(cells.filter((c) => (c.answer === 'no') !== (c.level === 'entry')), []);
  const count = (level) => cells.filter((c) => c.level === level).length;
  t.diagnostic(`cells: ${cells.length} — ${count('entry')} entry, ${count('class')} class`);
  assert.deepEqual([count('entry'), count('class')], [75, 69]);
});

// ── class ────────────────────────────────────────────────────────────────────

const PAIR = { from: 'a', to: 'b', fromBackend: 'claude', toBackend: 'ollama' };

// Each held state on a bare SessionTransition: how it is entered, and the
// question that shows it is still held.
function holding(held) {
  let resuming = false;
  const t = new SessionTransition({ resuming: () => resuming });
  const renewal = (...steps) => { const r = t.openRenewal(); for (const s of steps) r[s](); };
  const enter = {
    'rewind-preparing': () => { t.beginRewind(); },
    'rewind-replacing': () => { t.beginRewind().replacing(); },
    'prune': () => { t.beginPrune(); },
    'switch-replacing': () => { t.beginSwitch(PAIR); },
    'switch-settling': () => { t.beginSwitch(PAIR).confirmed(); },
    'respawn': () => { t.beginRespawn(); },
    'renewal-armed': () => renewal(),
    'renewal-clearing': () => renewal('clearing'),
    'renewal-reseeding': () => renewal('clearing', 'reseeding'),
    'fork': () => { t.holdFork(); },
    'resume': () => { resuming = true; },
    'carry-over': () => { t.carryOver(); },
  };
  enter[held]();
  return t;
}

const STILL = {
  'respawn': (t) => t.comingBack,
  'renewal-armed': (t) => t.renewing,
  'renewal-clearing': (t) => t.renewing,
  'renewal-reseeding': (t) => t.renewing,
  'fork': (t) => t.blockedBy('fork') === 'fork',
  'resume': (t) => t.blockedBy('respawn') !== null,
  'carry-over': (t) => t.exitIgnored,
  'rewind-preparing': (t) => t.comingBack,
  'rewind-replacing': (t) => t.deathExpected,
  'prune': (t) => t.wakeWaits,
  'switch-replacing': (t) => t.switchPair !== null,
  'switch-settling': (t) => t.switchPair !== null,
};

const ADMIT = {
  'rewind': (t) => t.beginRewind(),
  'prune': (t) => t.beginPrune(),
  'model-switch': (t) => t.beginSwitch(PAIR),
  'fork': (t) => t.holdFork(),
  'respawn': (t) => t.beginRespawn(),
  'renew': (t) => t.openRenewal(),
  // Not operations of the class: a resume asks `comingBack`, and nothing
  // refuses a Terminate or a cc restart.
  'resume': (t) => assert.equal(t.comingBack, false),
  'request-renewal': () => {},
  'prompt': () => {},
  'change-effort': () => {},
  'terminate': (t) => t.carryOver(),
  'cc-restart': (t) => t.carryOver(),
};
const ASKS_NOTHING = new Set(['resume', 'terminate', 'cc-restart']);

// Invariant: every admitted arrival is admitted by the class, and admitting it
// does not drop what was already held.
for (const { held, arrival } of cells.filter((c) => c.level === 'class')) {
  test(`class: ${arrival} is admitted while ${held}`, () => {
    const t = holding(held);
    if (!ASKS_NOTHING.has(arrival)) assert.equal(t.blockedBy(arrival), null);
    const handle = ADMIT[arrival](t);
    // A renewal is named ahead of a fork: end it to see the fork under it.
    if (held === 'fork' && arrival === 'renew') handle.end();
    assert.ok(STILL[held](t), `${held} is no longer held`);
  });
}

// ── walk ─────────────────────────────────────────────────────────────────────

// Drives one SessionTransition along a path of admitted steps, keeping what it
// should now be holding.
function replay(steps) {
  const model = { replacement: null, respawn: null, fork: null, renewal: null, resume: false, carried: false };
  const t = new SessionTransition({ resuming: () => model.resume });
  for (const step of steps) step(t, model);
  return { t, model };
}

// The CELLS rows that describe what the model holds. A closing replacement has
// no row: it refuses what a preparing rewind does, except the arrivals that are
// taken again once prompts are.
const CLOSING_TAKES = new Set(['prompt', 'renew', 'request-renewal', 'change-effort']);
function rowsOf(model) {
  const rows = [];
  const r = model.replacement;
  if (r && r.phase !== 'closing') {
    rows.push(r.kind === 'prune' ? 'prune' : `${r.kind === 'model-switch' ? 'switch' : 'rewind'}-${r.phase}`);
  }
  if (model.respawn) rows.push('respawn');
  if (model.fork) rows.push('fork');
  if (model.renewal) rows.push(`renewal-${model.renewal.phase}`);
  if (model.resume) rows.push('resume');
  if (model.carried) rows.push('carry-over');
  return rows;
}

const refusedByTable = (model, arrival) => {
  const rows = rowsOf(model);
  if (model.replacement?.phase === 'closing' && !CLOSING_TAKES.has(arrival)) rows.push('rewind-preparing');
  return rows.some((h) => cells.find((c) => c.held === h && c.arrival === arrival).answer === 'no');
};

// The steps open from a state: every admitted operation, and every phase step
// of what is held.
function stepsFrom(t, model) {
  const steps = [];
  const admitted = (op) => !refusedByTable(model, op);
  const begin = (kind, phase, make) => (tr, m) => { m.replacement = { kind, phase, handle: make(tr) }; };
  if (admitted('rewind')) steps.push(['rewind', begin('rewind', 'preparing', (tr) => tr.beginRewind())]);
  if (admitted('prune')) steps.push(['prune', begin('prune', 'replacing', (tr) => tr.beginPrune())]);
  if (admitted('model-switch')) steps.push(['switch', begin('model-switch', 'replacing', (tr) => tr.beginSwitch(PAIR))]);
  if (admitted('fork')) steps.push(['fork', (tr, m) => { m.fork = tr.holdFork(); }]);
  if (admitted('respawn')) steps.push(['respawn', (tr, m) => { m.respawn = tr.beginRespawn(); }]);
  if (admitted('renew')) {
    steps.push(['renew', (tr, m) => {
      const handle = tr.openRenewal();
      if (m.renewal?.handle !== handle) m.renewal = { phase: 'armed', handle };
    }]);
  }
  if (admitted('resume') && !model.resume) steps.push(['resume', (tr, m) => { m.resume = true; }]);
  if (!model.carried) steps.push(['carry-over', (tr, m) => { tr.carryOver(); m.carried = true; }]);

  const r = model.replacement;
  const move = (phase, call) => (tr, m) => { m.replacement.handle[call](); m.replacement.phase = phase; };
  // A carried-over session refuses the step past the checks.
  if (r?.kind === 'rewind' && r.phase === 'preparing' && !model.carried) steps.push(['replacing', move('replacing', 'replacing')]);
  if (r?.kind === 'model-switch' && r.phase === 'replacing') steps.push(['confirmed', move('settling', 'confirmed')]);
  if (r && r.phase !== 'closing' && r.phase !== 'preparing') steps.push(['closing', move('closing', 'closing')]);
  if (r) steps.push(['end', (tr, m) => { m.replacement.handle.end(); m.replacement = null; }]);
  if (model.respawn) steps.push(['respawned', (tr, m) => { m.respawn.end(); m.respawn = null; }]);
  if (model.fork) steps.push(['forked', (tr, m) => { m.fork.end(); m.fork = null; }]);
  if (model.resume) steps.push(['resumed', (tr, m) => { m.resume = false; }]);
  if (model.renewal) {
    const next = { armed: 'clearing', clearing: 'reseeding' }[model.renewal.phase];
    if (next) {
      steps.push([next, (tr, m) => {
        m.renewal.handle[next]();
        m.renewal.phase = next;
      }]);
    }
    steps.push(['renewed', (tr, m) => { m.renewal.handle.end(); m.renewal = null; }]);
  }
  return steps;
}

const signature = (m) => JSON.stringify([m.replacement?.kind, m.replacement?.phase, !!m.respawn,
  !!m.fork, m.renewal?.phase, m.resume, m.carried]);

const OPS = ['rewind', 'prune', 'model-switch', 'fork', 'respawn', 'renew', 'request-renewal', 'prompt', 'change-effort'];
const BEGINS = ['rewind', 'prune', 'model-switch', 'fork', 'respawn', 'renew'];

// Invariant: from nothing, no sequence of admitted steps reaches a state where
// the class disagrees with the table, a refused operation can still be begun,
// or a question fails to answer.
test('every reachable state refuses exactly what the table refuses', (t) => {
  const seen = new Set();
  const queue = [[]];
  let states = 0;
  while (queue.length) {
    const path_ = queue.shift();
    const { t: transition, model } = replay(path_);
    const sig = signature(model);
    if (seen.has(sig)) continue;
    seen.add(sig);
    states += 1;
    for (const op of OPS) {
      assert.equal(transition.blockedBy(op) !== null, refusedByTable(model, op), `${op} in ${sig}`);
    }
    for (const op of BEGINS.filter((o) => transition.blockedBy(o) !== null)) {
      assert.throws(() => ADMIT[op](transition), Error, `${op} begun in ${sig}`);
    }
    for (const q of ['comingBack', 'deathExpected', 'exitIgnored', 'dropWaits', 'renewing', 'wakeWaits', 'leaving']) {
      assert.equal(typeof transition[q], 'boolean', `${q} in ${sig}`);
    }
    assert.equal(transition.switchPair !== null, model.replacement?.kind === 'model-switch', sig);
    assert.equal(transition.startRefusal()?.code ?? null, model.carried ? 'SERVER_RESTARTING' : null, sig);
    assert.equal(transition.deliveryWaits, !!model.respawn || refusedByTable(model, 'prompt'), `deliveryWaits in ${sig}`);
    const renewal = model.renewal?.phase ?? null;
    assert.equal(transition.clearing, renewal === 'clearing', sig);
    assert.equal(transition.heldForRestart,
      !!model.respawn || !!model.replacement || (renewal !== null && renewal !== 'armed'), sig);
    for (const [, step] of stepsFrom(transition, model)) queue.push([...path_, step]);
  }
  t.diagnostic(`${states} states reached`);
});

// ── entry ────────────────────────────────────────────────────────────────────

let ctx, baseUrl, instances, launcher, home, live, stopped, conductorSid;
let resumeSeq = 0;

const userLine = (uuid, text) => ({ type: 'user', uuid, message: { role: 'user', content: text } });
const reply = (uuid, text) => ({ type: 'assistant', uuid, message: { id: `m-${uuid}`, role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } });
const TWO_TURNS = [userLine('u1', 'p1'), reply('a1', 'one'), userLine('u2', 'p2'), reply('a2', 'two')];

before(async () => {
  launcher = new SwitchLauncher();
  ctx = await bootServer({ scenarioPath: SCENARIO, claudeLauncher: launcher });
  ({ baseUrl, instances } = ctx);
  const root = await freshProjectsRoot();
  home = root.home;
  await api(baseUrl, 'POST', '/api/projects', { name: 'p' });
  await addCustomModel({ label: 'beta:cloud', model: 'beta:cloud', backend: 'ollama', contextWindow: 100_000 });
  const worker = async () => {
    const sid = `cc11cc22-0000-4000-8000-${String(++resumeSeq).padStart(12, '0')}`;
    await seedSessionJsonl(localPlace(path.join(root.projectsRoot, 'p')), sid, TWO_TURNS);
    launcher.plan.push({ hold: true });
    const r = await api(baseUrl, 'POST', '/api/instances', { project: 'p', mode: 'bypassPermissions', resume: sid, persistent: true });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const inst = instances.get(r.body.id);
    await waitFor(() => inst.status === 'idle' && inst.proc);
    return inst;
  };
  live = await worker();
  stopped = await worker();
  await stopped.kill({ graceMs: 50 });
  const c = await api(baseUrl, 'POST', '/api/instances', {
    project: '.conduct', role: 'conductor', playbookEnforcement: 'warn', mode: 'bypassPermissions',
  });
  await waitFor(() => instances.get(c.body.id).sessionId);
  conductorSid = instances.get(c.body.id).sessionId;
});
after(async () => {
  if (live?.proc) live.proc.kill('SIGKILL');
  await ctx.close();
  await settleSessionWrites();
  await rmrf(home);
});

// The held states, put on `inst`; each returns its release.
function holdOn(inst, held) {
  switch (held) {
    case 'rewind-preparing': return hold(inst, 'rewind');
    case 'rewind-replacing': return hold(inst, 'rewind-replacing');
    case 'prune': return hold(inst, 'prune');
    case 'switch-replacing': return hold(inst, 'switch');
    case 'switch-settling': {
      const sw = inst.transition.beginSwitch(PAIR);
      sw.confirmed();
      return () => { sw.closing(); sw.end(); };
    }
    case 'renewal-armed': return hold(inst, 'renewal');
    case 'renewal-clearing':
    case 'renewal-reseeding': {
      const renewal = inst.openRenewal();
      renewal.clearing();
      if (held === 'renewal-reseeding') renewal.reseeding();
      return () => renewal.end();
    }
    // The manager's claim, as a create({resume}) holds it.
    case 'resume': {
      instances._resumingPublicIds.add(inst.sessionId);
      return () => instances._resumingPublicIds.delete(inst.sessionId);
    }
    default: return hold(inst, held);
  }
}

const ROTATING = (what) => `a context ${what} is in progress on this session — retry once it completes`;
const RELAUNCH = 'a relaunch is in progress on this session — retry once it settles';

// What a thrown refusal of a rewrite or fork carries.
const rewriteRefused = (busy) => (held) => {
  if (held === 'prune') return { statusCode: 409, code: 'SESSION_ROTATING', message: ROTATING('prune') };
  if (held.startsWith('renewal')) return { statusCode: 409, code: 'SESSION_ROTATING', message: ROTATING('renewal') };
  if (held === 'respawn') return { statusCode: 409, code: undefined, message: RELAUNCH };
  if (held === 'resume') {
    return { statusCode: 409, code: undefined, message: `session ${stopped.sessionId} is being resumed — retry once that settles` };
  }
  return { statusCode: 409, code: undefined, message: busy };
};

async function mcpRenew(args, caller) {
  const res = await fetch(`${baseUrl}/mcp/${encodeURIComponent(caller)}?format=text`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'renew_session', arguments: args } }),
  });
  const { result } = await res.json();
  assert.equal(result.isError ?? false, false, result.content?.[0]?.text);
  const { code, reason } = JSON.parse(result.content[0].text);
  return { code, reason };
}

const thrown = async (fn) => {
  try { await fn(); } catch (e) { return { statusCode: e.statusCode, code: e.code, message: e.message }; }
  return 'admitted';
};

// Each refusable arrival: the session it is sent to, how it comes in, and what
// it is refused with in each held state.
const ENTRY = {
  'rewind': {
    on: () => stopped,
    send: (i) => thrown(() => i.rewindToUserMessage(1, 'p2')),
    refusal: rewriteRefused('another rewind/fork is in progress'),
  },
  'prune': {
    on: () => stopped,
    send: (i) => thrown(() => i.pruneSession({ cutTurnIndex: 1 })),
    refusal: rewriteRefused('another rewind/fork/prune is in progress'),
  },
  'model-switch': {
    on: () => stopped,
    send: (i) => thrown(() => i.switchModel({ model: 'beta:cloud', backend: 'ollama', effort: null })),
    refusal: rewriteRefused('another rewind/fork/prune/model switch is in progress'),
  },
  'fork': {
    on: () => stopped,
    send: (i) => thrown(() => i.forkAtUserMessage(1, 'p2')),
    refusal: rewriteRefused('another rewind/fork/prune is in progress'),
  },
  'respawn': {
    on: () => stopped,
    send: (i) => thrown(() => instances.respawn(i.id)),
    refusal: (held) => ({ statusCode: 409, code: undefined,
      message: held === 'resume' ? `session ${stopped.sessionId} is being resumed — retry once that settles` : RELAUNCH }),
  },
  'resume': {
    on: () => stopped,
    send: (i) => thrown(() => instances.create({ project: 'p', mode: 'bypassPermissions', resume: i.sessionId })),
    refusal: () => ({ statusCode: 409, code: undefined,
      message: `session ${stopped.sessionId} is already attached to a running instance (a relaunch is in flight)` }),
  },
  'renew': {
    on: () => live,
    send: (i) => mcpRenew({ summary: 's' }, i.sessionId),
    refusal: () => ({ code: 'SESSION_ROTATING',
      reason: `${ROTATING('prune')}, then call renew_session again.` }),
  },
  'request-renewal': {
    on: () => live,
    send: (i) => mcpRenew({ sessionId: i.sessionId }, conductorSid),
    refusal: (held) => {
      if (held.startsWith('switch')) {
        return { code: 'SESSION_SWITCHING_MODEL',
          reason: 'session is restarting to switch model a on claude → b on ollama; no prompt was sent — retry once it is idle.' };
      }
      return { code: 'SESSION_ROTATING', reason: held.startsWith('renewal')
        ? 'a context rotation is already in progress on that worker — retry once it completes.'
        : 'the session is being rewritten (rewind or prune); nothing was sent or changed — retry once it completes.' };
    },
  },
  'prompt': {
    on: () => stopped,
    send: (i) => thrown(() => i.prompt('x')),
    refusal: (held) => ({ statusCode: 409, code: undefined, message: held.startsWith('switch')
      ? 'session is switching model — retry once it settles'
      : 'session is being rewritten (rewind/prune) — retry in a moment' }),
  },
  'change-effort': {
    on: () => stopped,
    send: (i) => thrown(() => i.setEffort('low')),
    refusal: () => ({ statusCode: 409, code: undefined, message: 'cannot change effort while the session is switching model' }),
  },
};

async function observe(inst) {
  return {
    transcript: await readFile(sessionFilePath(inst.transcriptPlace, inst.backingSessionId), 'utf8'),
    backingId: inst.backingSessionId,
    proc: inst.proc,
    instances: instances.byId.size,
    renewals: instances._sessionRenew.pending.size,
    effort: inst.effort,
  };
}

// Invariant: each refused arrival is refused by its own entry point, with its
// code and text, and leaves no trace.
for (const { held, arrival } of cells.filter((c) => c.level === 'entry')) {
  test(`entry: ${arrival} is refused while ${held}`, async () => {
    const spec = ENTRY[arrival];
    const inst = spec.on();
    const release = holdOn(inst, held);
    let frames = 0;
    const count = () => { frames += 1; };
    try {
      const before_ = await observe(inst);
      inst.on('status', count);
      inst.on('event', count);
      const answer = await spec.send(inst);
      inst.off('status', count);
      inst.off('event', count);
      assert.deepEqual(answer, spec.refusal(held));
      assert.equal(frames, 0, 'no frame was sent');
      assert.deepEqual(await observe(inst), before_);
    } finally { release(); }
  });
}
