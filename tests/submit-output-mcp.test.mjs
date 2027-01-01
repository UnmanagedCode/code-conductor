// The `submit_output` tool over /mcp: who is offered it, what a call answers
// and stores, and that it outlives a context renewal.

import './shortSettle.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootServer, api, waitFor, instForSession } from './helpers.mjs';
import { runCodeRest } from './codeModeClient.mjs';

const fx = (n) => path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', n);

const SCHEMA = { type: 'object', additionalProperties: false, required: ['n'], properties: { n: { type: 'integer' } } };

async function boot(t, scenario = 'scenario-basic.json') {
  const srv = await bootServer({ scenarioPath: fx(scenario) });
  t.after(() => srv.close());
  await api(srv.baseUrl, 'POST', '/api/projects', { name: 'p' });
  const spawn = async (outputSchema) => {
    const inst = await srv.instances.create({ project: 'p', mode: 'bypassPermissions', outputSchema });
    await waitFor(() => inst.status === 'idle' && inst.proc);
    return inst;
  };
  return { ...srv, spawn };
}

// One JSON-RPC request as `sid` (anonymous when null), in the format the CLI uses by default.
async function rpc(srv, sid, method, params, format = 'text') {
  const res = await fetch(`${srv.baseUrl}/mcp${sid ? `/${encodeURIComponent(sid)}` : ''}?format=${format}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return res.json();
}
const listed = async (srv, sid, format) => (await rpc(srv, sid, 'tools/list', undefined, format)).result.tools;
const submit = async (srv, sid, args) => (await rpc(srv, sid, 'tools/call', { name: 'submit_output', arguments: args })).result;

// Invariant: a schema session's tools/list carries the tool, always loaded, and
// nobody else's listing does.
test('only a schema session\'s own text listing offers submit_output', async (t) => {
  const srv = await boot(t);
  const schema = await srv.spawn(SCHEMA);
  const plain = await srv.spawn();
  const tool = (await listed(srv, schema.sessionId)).find((x) => x.name === 'submit_output');
  assert.deepEqual(tool, schema.submission.tool);
  assert.deepEqual(tool._meta, { 'anthropic/alwaysLoad': true });
  const names = async (sid, format) => (await listed(srv, sid, format)).map((x) => x.name);
  assert.ok(!(await names(plain.sessionId)).includes('submit_output'), 'another session');
  assert.ok(!(await names(null)).includes('submit_output'), 'an anonymous caller');
  assert.ok(!(await names(schema.sessionId, 'json')).includes('submit_output'), 'format=json');
  const rest = await api(srv.baseUrl, 'GET', `/mcp/${encodeURIComponent(schema.sessionId)}/tools`);
  assert.ok(!rest.body.some((x) => x.name === 'submit_output'), 'the REST listing');
  assert.equal((await submit(srv, plain.sessionId, { n: 1 })).isError, true, 'another session cannot call it');
});

// Invariant: the tool is not part of the programs' API.
test('a run_code program calling submit_output gets TOOL_UNKNOWN and stores nothing', async (t) => {
  const srv = await boot(t);
  const inst = await srv.spawn(SCHEMA);
  const { body } = await runCodeRest(srv, inst.sessionId, `
    try { await cc.submit_output({ n: 1 }); return 'stored'; } catch (e) { return e.code; }`);
  assert.ok(JSON.stringify(body).includes('TOOL_UNKNOWN'), JSON.stringify(body));
  assert.equal(inst.submission.accepted, null);
});

// Invariant: a caller's field names reach the submission untouched, whatever
// cc's own tools do with arguments of those names.
test('fields named sessionId, resume, provenance and forward arrive unchanged', async (t) => {
  const srv = await boot(t);
  const str = { type: 'string' };
  const inst = await srv.spawn({
    type: 'object', additionalProperties: false, required: ['sessionId', 'resume', 'provenance', 'forward'],
    properties: {
      sessionId: str, resume: str,
      provenance: { type: 'object', additionalProperties: { type: 'string' } },
      forward: { type: 'object', additionalProperties: false, properties: { sessionId: str } },
    },
  });
  // A prefix of a live session, which cc's tools would expand.
  const prefix = inst.sessionId.slice(0, 8);
  const args = { sessionId: prefix, resume: prefix, provenance: { a: prefix }, forward: { sessionId: prefix } };
  assert.deepEqual(await submit(srv, inst.sessionId, args), { content: [{ type: 'text', text: 'Accepted.' }] });
  assert.deepEqual(inst.submission.accepted, { value: args });
});

// Invariant: a rejected call is an error result listing every error.
test('an invalid call is answered with isError and all the errors, wrapped paths from $.value', async (t) => {
  const srv = await boot(t);
  const inst = await srv.spawn({ type: 'array', items: { type: 'integer' } });
  assert.deepEqual(await submit(srv, inst.sessionId, { value: ['a', 'b'] }), {
    content: [{ type: 'text', text: '$.value[0]: expected integer, got string\n$.value[1]: expected integer, got string' }],
    isError: true,
  });
  assert.equal(inst.submission.accepted, null);
  assert.deepEqual(await submit(srv, inst.sessionId, { value: [1] }), { content: [{ type: 'text', text: 'Accepted.' }] });
  assert.deepEqual(inst.submission.accepted, { value: [1] });
});

// Invariant: the schema and the accepted value belong to the session, not to one
// context of it.
test('the tool and the accepted value survive a context renewal', async (t) => {
  const srv = await boot(t, 'scenario-renew.json');
  const inst = await srv.spawn(SCHEMA);
  const sid = inst.sessionId;
  const backing = inst.backingSessionId;
  await submit(srv, sid, { n: 7 });
  await rpc(srv, sid, 'tools/call', { name: 'renew_session', arguments: { summary: 'carry on' } });
  await rpc(srv, null, 'tools/call', { name: 'send_prompt', arguments: { sessionId: sid, text: 'go' } });
  await waitFor(() => instForSession(srv.instances, sid)?.backingSessionId !== backing);
  assert.ok((await listed(srv, sid)).some((x) => x.name === 'submit_output'));
  assert.deepEqual(instForSession(srv.instances, sid).submission.accepted, { value: { n: 7 } });
});
