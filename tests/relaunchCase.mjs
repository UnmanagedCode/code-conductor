// The rig for tests that replace a session's process while something waits on it:
// a real server and real Instances, the test playing the CLI (a
// ControllableLauncher child per launch), and an operation held on a gate the
// test opens.
//
// This module is NOT named `*.test.mjs`, so run.mjs's discover() ignores it.

import assert from 'node:assert/strict';
import path from 'node:path';
import { bootServer, api, waitFor, instForSession, seedSessionJsonl } from './helpers.mjs';
import { ControllableLauncher } from './controllableLauncher.mjs';
import { listen, textOf, endTurn } from './playedCli.mjs';
import { quiesceHub } from './hubQuiesce.mjs';
import { placeUnder } from './placeUnder.mjs';
import { localPlace } from '../src/projects.ts';
import { ensureConductProject, CONDUCT_PROJECT_NAME } from '../src/conduct.ts';
import { addCustomModel } from '../src/appSettings.ts';
import { WAKE_CALLBACK_MARKER } from '../shared/wakeCallback.ts';

const userLine = (uuid, text) => ({ type: 'user', uuid, message: { role: 'user', content: text } });
const reply = (uuid, text) => ({ type: 'assistant', uuid, message: { id: `m-${uuid}`, role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } });
const TWO_TURNS = [userLine('u1', 'p1'), reply('a1', 'one'), userLine('u2', 'p2'), reply('a2', 'two')];

let seeds = 0;

// `server` passes through to bootServer.
export async function boot(t, server = {}) {
  const launcher = new ControllableLauncher();
  const launch = launcher.launch.bind(launcher);
  launcher.launch = (spec) => { const child = launch(spec); listen(child); return child; };
  const ctx = await bootServer({ claudeLauncher: launcher, ...server });
  const { instances, baseUrl } = ctx;
  const hub = instances._idleHub;
  const gates = [];
  const running = [];
  t.after(async () => {
    for (const open of gates) open();
    for (const child of launcher.children) if (!child._exited) child.crash('test over');
    await Promise.allSettled(running);
    await ctx.close();
  });
  await api(baseUrl, 'POST', '/api/projects', { name: 'p' });

  // An operation the test starts and settles later.
  const track = (p) => { running.push(p); p.catch(() => {}); return p; };

  // A session resumed from a two-prompt transcript, idle.
  async function session({ project = 'p', persistent = true, ...extra } = {}) {
    if (project === CONDUCT_PROJECT_NAME) await ensureConductProject();
    const sid = `ee11ee22-0000-4000-8000-${String(++seeds).padStart(12, '0')}`;
    await seedSessionJsonl(localPlace(path.join(ctx.projectsRoot, project)), sid, TWO_TURNS);
    const inst = await instances.create({ project, resume: sid, mode: 'bypassPermissions', persistent, ...extra });
    await waitFor(() => inst.status === 'idle' && inst.proc);
    inst._relaunchGraceMs = 30;
    return inst;
  }
  const conductor = (extra = {}) => session({ project: CONDUCT_PROJECT_NAME, playbookEnforcement: 'warn', ...extra });

  async function dispatch(caller, target) {
    const res = await fetch(`${baseUrl}/mcp/${encodeURIComponent(caller.sessionId)}?format=text`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'send_prompt', arguments: { sessionId: target.sessionId, text: 'go' } } }),
    });
    const { result } = await res.json();
    assert.equal(result.isError ?? false, false, result.content?.[0]?.text);
    await waitFor(() => target.status === 'turn');
  }

  // A conductor, and a session below it that it has prompted, mid-turn.
  async function pair({ cond = {}, work = {} } = {}) {
    const c = await conductor(cond);
    const w = await session(work);
    placeUnder(w, c);
    await dispatch(c, w);
    return { c, w };
  }

  // Holds the next call of `target[method]` until `open()`, before the real call
  // or, with `after`, once it has run; with `fail`, the held call then throws
  // instead of running.
  function holdNext(target, method, { fail = null, after = false } = {}) {
    let open;
    const opened = new Promise((r) => { open = r; });
    let enter;
    const entered = new Promise((r) => { enter = r; });
    let called = false;
    const orig = target[method];
    target[method] = async function held(...args) {
      target[method] = orig;
      const result = after ? await orig.apply(target, args) : undefined;
      called = true;
      enter();
      await opened;
      if (fail) throw new Error(fail);
      return after ? result : orig.apply(target, args);
    };
    gates.push(open);
    return { open, entered: () => waitFor(() => called, { label: `${method} to be called` }).then(() => entered) };
  }

  // Every wake written to any CLI, with the child that got it.
  const wakes = () => launcher.children.flatMap((child) => child.sent
    .map((m) => ({ child, text: textOf(m) }))
    .filter((w) => w.text.includes(WAKE_CALLBACK_MARKER)));

  async function finish(worker) {
    endTurn(worker);
    await waitFor(() => worker.status === 'idle');
    await quiesceHub(hub);
  }

  // Exactly one wake, written to the conductor's current process, and no second
  // one at the end of the turn it opens.
  async function deliveredOnce(cond) {
    await waitFor(() => wakes().length >= 1, { label: 'the wake' });
    assert.equal(wakes()[0].child, cond.proc, 'written to the current process');
    endTurn(cond);
    await waitFor(() => cond.status === 'idle');
    await quiesceHub(hub);
    assert.equal(wakes().length, 1, 'exactly one wake');
    return wakes()[0].text;
  }

  async function kept(cond) {
    await quiesceHub(hub);
    assert.equal(wakes().length, 0, 'nothing sent');
    assert.equal(hub._deferredWakes.get(cond.id)?.length, 1, 'the wake is kept');
  }

  async function nothingLeft(cond) {
    await quiesceHub(hub);
    assert.equal(wakes().length, 0, 'nothing sent');
    assert.equal(hub._deferredWakes.has(cond.id), false, 'no held wake');
    assert.equal(hub._inFlight.has(cond.id), false, 'no wake in flight');
    assert.equal(instances.isIdleCaller(cond.id), false, 'the conductor waits on nothing');
  }

  const rest = (method, urlPath, body) => track(api(baseUrl, method, urlPath, body));
  const rewind = (i) => rest('POST', `/api/instances/${i.id}/rewind`, { userMessageIndex: 1, text: 'p2' });
  const prune = (i) => rest('POST', `/api/instances/${i.id}/prune`, { cutTurnIndex: 1 });
  const respawn = (i) => rest('POST', `/api/instances/${i.id}/respawn`);
  const remove = (i) => rest('DELETE', `/api/instances/${i.id}`);

  // Starts `op` and holds it in its gap: the old process gone, the new one not
  // yet launched.
  async function gap(cond, op) {
    const held = holdNext(cond, 'launch');
    const running_ = op(cond);
    await held.entered();
    assert.equal(cond.proc, null, 'premise: the conductor has no process');
    return { open: held.open, done: running_ };
  }

  async function ok(done) {
    const res = await done;
    assert.ok(res.status < 300, JSON.stringify(res.body));
  }

  async function die(cond) {
    cond.proc.crash('fatal: conductor died');
    await waitFor(() => !cond.proc);
  }

  async function respawned(cond) {
    await ok(respawn(cond));
    await waitFor(() => cond.proc && cond.status !== 'spawning');
  }

  return { ...ctx, launcher, hub, track, session, conductor, dispatch, pair, holdNext, wakes, finish,
    deliveredOnce, kept, nothingLeft, rewind, prune, respawn, remove, gap, ok, die, respawned };
}

// Calls an MCP tool as `caller`; the JSON-RPC body. `r` is what boot() returned.
export async function callAs(r, caller, name, args) {
  const res = await fetch(`${r.baseUrl}/mcp/${encodeURIComponent(caller.sessionId)}?format=text`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  return res.json();
}

// A worker spawned by `caller` through spawn_instance, idle.
export async function worker(r, caller, args = {}) {
  const body = await callAs(r, caller, 'spawn_instance', { project: 'p', mode: 'bypassPermissions', ...args });
  const { sessionId } = JSON.parse(body.result.content[0].text);
  assert.ok(sessionId, JSON.stringify(body));
  return waitFor(() => {
    const inst = instForSession(r.instances, sessionId);
    return inst?.status === 'idle' && inst;
  });
}

export const sectionLead = (r, caller) => worker(r, caller, {
  project: CONDUCT_PROJECT_NAME, playbook: 'section-lead', stage: 'section-lead',
});
export const freeform = { playbook: 'freeform', stage: 'freeform' };

export async function ollamaModels() {
  for (const model of ['alpha:cloud', 'beta:cloud']) {
    await addCustomModel({ label: model, model, backend: 'ollama', contextWindow: 100_000 });
  }
}
export const ALPHA = { model: 'alpha:cloud', backend: 'ollama' };
export const TO_BETA = { model: 'beta:cloud', backend: 'ollama', effort: null };
