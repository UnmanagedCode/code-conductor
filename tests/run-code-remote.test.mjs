// run_code for a worker whose project is on another system, end to end: a real
// session on the reference provider, the program on this machine. What its own
// imports are refused: tests/run-code-modules.test.mjs.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { bootServer, waitFor } from './helpers.mjs';
import { quiesceHub } from './hubQuiesce.mjs';
import { bindRemoteSystem, seedRepo } from './remoteSystem.mjs';
import { SCENARIO_BASIC, spawnIdle, runCodeRest, pidAlive } from './codeModeClient.mjs';
import { startRun, callTool, parseRunWake, wakesOf } from './backgroundRunCase.mjs';
import { adoptProject } from '../src/projects.ts';
import { disposeSystemHandles } from '../src/systems/registry.ts';

let srv, remote, signals, signalUrl;
const ready = [];

before(async () => {
  srv = await bootServer({ scenarioPath: SCENARIO_BASIC });
  remote = await bindRemoteSystem();
  const tree = await seedRepo(path.join(remote.root, 'far-proj'));
  const adopted = await adoptProject('far-proj', tree, { system: remote.id });
  assert.equal(adopted.ok, true, JSON.stringify(adopted));
  assert.equal((await fetch(`${srv.baseUrl}/api/projects`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'near-proj' }),
  })).ok, true);
  // A program of this session cannot write a file to say it is up: it calls here.
  signals = http.createServer((req, res) => {
    ready.push(Number(new URL(req.url, 'http://x').searchParams.get('pid')));
    res.end();
  });
  await new Promise(resolve => signals.listen(0, '127.0.0.1', resolve));
  signalUrl = `http://127.0.0.1:${signals.address().port}`;
});
after(async () => {
  await new Promise(resolve => signals.close(resolve));
  await srv.close();
  disposeSystemHandles();
});

const remoteCaller = () => spawnIdle(srv, 'far-proj');

async function report(inst, runId) {
  await waitFor(() => wakesOf(inst, runId).length >= 1, { label: 'the wake' });
  await quiesceHub(srv.instances._idleHub);
  assert.equal(wakesOf(inst, runId).length, 1, 'exactly one wake');
  return parseRunWake(wakesOf(inst, runId)[0]);
}

test('a foreground program runs, and its calls run as the session', async () => {
  const inst = await remoteCaller();
  assert.notEqual(inst.transcriptPlace.system, 'local', 'premise: a session on another system');
  const { body } = await runCodeRest(srv, inst.sessionId, `
    const { projects } = await cc.list_projects();
    let barred;
    try { await cc.call('spawn_instance', { project: 'near-proj' }); } catch (e) { barred = e.code; }
    return [projects.map(p => p.name).includes('far-proj'), barred];`);
  assert.equal(body.error, undefined, JSON.stringify(body));
  assert.deepEqual(JSON.parse(body.result), [true, 'TOOL_UNAVAILABLE_TO_CALLER']);
});

test('a foreground program past its timeoutMs is killed', async () => {
  const inst = await remoteCaller();
  const { body } = await runCodeRest(srv, inst.sessionId, 'setInterval(() => {}, 1e6); await new Promise(() => {});', { timeoutMs: 1500 });
  assert.equal(body.timedOut, true, JSON.stringify(body));
  assert.equal(body.exitCode, null);
});

test('a background program is reported once with its result', async () => {
  const inst = await remoteCaller();
  const { runId } = await startRun(srv, inst.sessionId, 'return (await cc.list_projects()).projects.length > 0;');
  const { meta, result } = await report(inst, runId);
  assert.equal(meta.error, undefined, JSON.stringify(meta));
  assert.equal(result, 'true');
});

test('cancel_run stops the process and is reported once as RUN_CANCELLED', async () => {
  const inst = await remoteCaller();
  ready.length = 0;
  const { runId } = await startRun(srv, inst.sessionId,
    `await fetch(${JSON.stringify(signalUrl)} + '/?pid=' + process.pid); setInterval(() => {}, 1e6); await new Promise(() => {});`);
  const pid = await waitFor(() => ready[0]);
  assert.ok(pidAlive(pid), 'premise: the program is running');
  const { body } = await callTool(srv, inst.sessionId, 'cancel_run', { runId });
  assert.deepEqual(body, { runId, cancelling: true });
  const { meta } = await report(inst, runId);
  assert.equal(meta.error.code, 'RUN_CANCELLED');
  await waitFor(() => !pidAlive(pid));
});

test('tools/list and the REST listing give this session its own run_code description, a local one the local text', async () => {
  const [far, near] = [await remoteCaller(), await spawnIdle(srv, 'near-proj')];
  const runCodeOf = (tools) => tools.find(t => t.name === 'run_code').description;
  const listings = async (sid) => {
    const rpc = async (format) => {
      const res = await fetch(`${srv.baseUrl}/mcp/${sid}?format=${format}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      return runCodeOf((await res.json()).result.tools);
    };
    const rest = await (await fetch(`${srv.baseUrl}/mcp/${sid}/tools`)).json();
    return { text: await rpc('text'), json: await rpc('json'), rest: runCodeOf(rest) };
  };
  for (const [name, d] of Object.entries(await listings(far.sessionId))) {
    assert.ok(d.includes("cc's own machine"), `${name}: the remote text`);
    assert.ok(!d.includes('the working directory is your checkout'), `${name}: not the local text`);
  }
  for (const [name, d] of Object.entries(await listings(near.sessionId))) {
    assert.ok(d.includes('the working directory is your checkout'), `${name}: the local text`);
    assert.ok(!d.includes("cc's own machine"), `${name}: not the remote text`);
  }
});
