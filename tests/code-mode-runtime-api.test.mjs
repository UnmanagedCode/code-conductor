// The child-side half of code mode (src/codeMode/runtimeApi.ts) and the run
// registry (src/codeMode/runs.ts), with an injected fetch.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCc, serializeOutcome, AgentError, ConductorError, RUN_TOKEN_HEADER,
} from '../src/codeMode/runtimeApi.ts';
import { createRunRegistry } from '../src/codeMode/runs.ts';
import { RUN_RESULT_CAP, RUN_ERROR_MESSAGE_CAP, RUN_ERROR_FIELD_CAP } from '../src/codeMode/limits.ts';

function recorder(reply) {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const { status = 200, body } = reply(url, calls.at(-1).body);
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
  return { calls, cc: createCc({ url: 'http://h/mcp/sid', token: 'tok', fetch: fetchFn }) };
}

test('cc.<tool>(args) POSTs the REST alias with the run token and returns the JSON body', async () => {
  const { calls, cc } = recorder(() => ({ body: { projects: [1] } }));
  assert.deepEqual(await cc.list_projects({ a: 1 }), { projects: [1] });
  assert.equal(calls[0].url, 'http://h/mcp/sid/tools/list_projects');
  assert.equal(calls[0].init.headers[RUN_TOKEN_HEADER], 'tok');
  assert.deepEqual(calls[0].body, { a: 1 });
});

test('cc.<ns>.<tool> and cc["<id>"].<tool> both name <id>__<tool>, ns underscores read as hyphens', async () => {
  const { calls, cc } = recorder(() => ({ body: {} }));
  await cc.code_kanban.list_cards({});
  await cc['code-kanban'].list_cards({});
  await cc.call('code-kanban__list_cards', {});
  assert.deepEqual(calls.map(c => c.url), Array(3).fill('http://h/mcp/sid/tools/code-kanban__list_cards'));
});

test('cc.call defaults args to {}', async () => {
  const { calls, cc } = recorder(() => ({ body: {} }));
  await cc.call('x');
  assert.deepEqual(calls[0].body, {});
});

test('cc.describe_tools unwraps {tools}', async () => {
  const { calls, cc } = recorder(() => ({ body: { tools: [{ method: 'cc.a' }] } }));
  assert.deepEqual(await cc.describe_tools({ query: 'a' }), [{ method: 'cc.a' }]);
  assert.equal(calls[0].url, 'http://h/mcp/sid/tools/describe_tools');
});

test('a soft refusal (HTTP 200, ok:false) throws a ConductorError with status 200 and its details', async () => {
  const { cc } = recorder(() => ({ body: { ok: false, code: 'PLAYBOOK_UNKNOWN', reason: 'no such', details: { x: 1 } } }));
  await assert.rejects(cc.describe_playbook({}), (e) => {
    assert.ok(e instanceof ConductorError);
    assert.equal(e.name, 'ConductorError');
    assert.equal(e.code, 'PLAYBOOK_UNKNOWN');
    assert.equal(e.reason, 'no such');
    assert.equal(e.status, 200);
    assert.deepEqual(e.details, { x: 1 });
    return true;
  });
});

test('a fault (HTTP >= 400) throws with that status; a non-JSON body becomes HTTP_<status>', async () => {
  const a = recorder(() => ({ status: 404, body: { ok: false, code: 'TOOL_UNKNOWN', reason: 'unknown tool: nope' } }));
  await assert.rejects(a.cc.nope(), { code: 'TOOL_UNKNOWN', status: 404 });
  const b = recorder(() => ({ status: 502, body: '<html>bad gateway</html>' }));
  await assert.rejects(b.cc.x(), { code: 'HTTP_502', status: 502 });
});

test('awaiting cc or a member never treats it as a thenable; symbol keys are undefined', async () => {
  const { cc } = recorder(() => ({ body: {} }));
  assert.equal(cc.then, undefined);
  assert.equal(cc.x.then, undefined);
  assert.equal(cc[Symbol.iterator], undefined);
  assert.equal(await cc, cc);
});

// ── cc.parallel and cc.pipeline ──────────────────────────────────────────────

// A promise the test settles.
function deferred() {
  const d = {};
  d.promise = new Promise((resolve, reject) => { Object.assign(d, { resolve, reject }); });
  return d;
}
const { cc: plain } = recorder(() => ({ body: {} }));

test('cc.parallel runs every function at once and returns the slots in input order', async () => {
  const [a, b] = [deferred(), deferred()];
  const started = [];
  const all = plain.parallel([() => { started.push('a'); return a.promise; }, () => { started.push('b'); return b.promise; }, () => 'now']);
  assert.deepEqual(started, ['a', 'b']);
  b.resolve('B');
  a.resolve('A');
  assert.deepEqual(await all, [{ ok: true, value: 'A' }, { ok: true, value: 'B' }, { ok: true, value: 'now' }]);
});

// Invariant: a failure is in its own slot, and what it says survives the
// program's return.
test('a throw fills its own slot, and its fields survive JSON', async () => {
  const cycle = {}; cycle.self = cycle;
  const rows = [
    [new AgentError({ code: 'AGENT_SCHEMA_MISMATCH', message: 'agent "x": no', output: 'text', sessionId: 'ab12', label: 'x', schemaErrors: ['n: missing'] }),
      { name: 'AgentError', message: 'agent "x": no', code: 'AGENT_SCHEMA_MISMATCH', output: 'text', sessionId: 'ab12', label: 'x', schemaErrors: ['n: missing'] }],
    [new ConductorError('SESSION_UNKNOWN', 'no such', 200), { name: 'ConductorError', message: 'SESSION_UNKNOWN: no such', code: 'SESSION_UNKNOWN', reason: 'no such', status: 200 }],
    [Object.assign(new RangeError('odd'), { big: 1n, cycle, fn: Math.max, gone: undefined, inf: Infinity }), { name: 'RangeError', message: 'odd', big: '1', cycle: '[object Object]', fn: String(Math.max), inf: 'Infinity' }],
    ['just text', { name: 'Error', message: 'just text' }],
    [null, { name: 'Error', message: 'null' }],
  ];
  const slots = await plain.parallel([...rows.map(([e]) => async () => { throw e; }), () => { throw new Error('sync'); }, () => 1]);
  assert.deepEqual(JSON.parse(JSON.stringify(slots)), [...rows.map(([, error]) => ({ ok: false, error })), { ok: false, error: { name: 'Error', message: 'sync' } }, { ok: true, value: 1 }]);
});

// Invariant: items do not wait for each other between stages.
test('cc.pipeline: a fast item is in stage 2 while a slow one is still in stage 1', async () => {
  const slow = deferred();
  const second = deferred();
  const seen = [];
  const all = plain.pipeline(['slow', 'fast'],
    (prev, item, i) => { seen.push(['one', prev, item, i]); return item === 'slow' ? slow.promise : 'FAST'; },
    (prev, item, i) => { seen.push(['two', prev, item, i]); second.resolve(); return `${prev}!`; });
  await second.promise;
  assert.deepEqual(seen, [['one', 'slow', 'slow', 0], ['one', 'fast', 'fast', 1], ['two', 'FAST', 'fast', 1]]);
  slow.resolve('SLOW');
  assert.deepEqual(await all, [{ ok: true, value: 'SLOW!' }, { ok: true, value: 'FAST!' }]);
});

test('cc.pipeline: an item that fails skips its remaining stages and no other item\'s', async () => {
  const later = [];
  const slots = await plain.pipeline([1, 2], (n) => { if (n === 1) throw new Error('bad'); return n; }, (n) => { later.push(n); return n * 10; });
  assert.deepEqual(slots, [{ ok: false, error: { name: 'Error', message: 'bad' } }, { ok: true, value: 20 }]);
  assert.deepEqual(later, [2]);
});

test('wrong input is a TypeError before anything runs, and a promise is told to be wrapped', async () => {
  let ran = 0;
  const fn = () => { ran += 1; };
  await assert.rejects(plain.parallel([fn, Promise.resolve(1)]), (e) => e instanceof TypeError && /\(\) => cc\.agent/.test(e.message));
  for (const call of [() => plain.parallel(fn), () => plain.parallel([fn, null]), () => plain.pipeline('ab', fn), () => plain.pipeline([1]), () => plain.pipeline([1], [fn]), () => plain.pipeline([1], fn, undefined)]) {
    await assert.rejects(call, TypeError);
  }
  assert.equal(ran, 0);
});

// Pins: a string crosses with no quotes or escapes, and resultChars counts the raw length.
test('serializeOutcome: a string is its own text, verbatim', () => {
  const s = 'a "b"\nc\\d — é 😀';
  assert.deepEqual(serializeOutcome({ value: s }), { result: s, resultKind: 'text', resultChars: s.length, truncated: false });
});

// Pins: non-strings keep their encoding exactly; only a primitive string is text.
test('serializeOutcome: any other value is its JSON text, kind json', async (t) => {
  const rows = [
    [{ a: [1] }, '{"a":[1]}'],
    [[1, 'x'], '[1,"x"]'],
    [42, '42'],
    [true, 'true'],
    [null, 'null'],
    [new String('x'), '"x"'],
  ];
  for (const [value, text] of rows) {
    await t.test(text, () => {
      assert.deepEqual(serializeOutcome({ value }), { result: text, resultKind: 'json', resultChars: text.length, truncated: false });
    });
  }
});

// Pins: '' is kept as a returned value.
test('serializeOutcome: an empty string is an empty text result, not no result', () => {
  assert.deepEqual(serializeOutcome({ value: '' }), { result: '', resultKind: 'text', resultChars: 0, truncated: false });
});

// Pins: no resultKind key when nothing was returned.
test('serializeOutcome: no return value is a null result', async (t) => {
  const rows = [['undefined', undefined], ['a function', () => 1], ['a symbol', Symbol('s')]];
  for (const [name, value] of rows) {
    await t.test(name, () => {
      assert.deepEqual(serializeOutcome({ value }), { result: null, resultChars: 0, truncated: false });
    });
  }
});

// Pins: the cap and resultChars measure the text shown, per kind.
test('serializeOutcome: a result over the cap is cut with a marker, truncated, and its full length', async (t) => {
  await t.test('text', () => {
    const o = serializeOutcome({ value: 'x'.repeat(RUN_RESULT_CAP + 500) });
    const full = RUN_RESULT_CAP + 500;
    assert.equal(o.truncated, true);
    assert.equal(o.resultChars, full);
    assert.equal(o.resultKind, 'text');
    assert.ok(o.result.startsWith('xxx'));
    assert.ok(o.result.endsWith(`… [result cut at ${RUN_RESULT_CAP} of ${full} chars — return less]`));
  });
  await t.test('json', () => {
    const o = serializeOutcome({ value: ['x'.repeat(RUN_RESULT_CAP)] });
    assert.equal(o.truncated, true);
    assert.equal(o.resultChars, RUN_RESULT_CAP + 4);
    assert.equal(o.resultKind, 'json');
    assert.ok(o.result.startsWith('["xxx'));
  });
});

// Pins: the raw cut is surrogate-safe. The 'a' prefix puts the cut inside a pair.
test('serializeOutcome: a cut never splits a surrogate pair', () => {
  const o = serializeOutcome({ value: 'a' + '😀'.repeat(RUN_RESULT_CAP) });
  assert.equal(o.truncated, true);
  assert.doesNotMatch(o.result, /[\ud800-\udbff](?![\udc00-\udfff])/);
});

test('serializeOutcome: a non-serializable value is a TypeError outcome, not a crash', () => {
  assert.equal(serializeOutcome({ value: 1n }).error.name, 'TypeError');
  const circular = {}; circular.self = circular;
  assert.equal(serializeOutcome({ value: circular }).error.name, 'TypeError');
});

test('serializeOutcome: a thrown ConductorError keeps name, code and status; the message is capped', () => {
  const e = new ConductorError('X_CODE', 'y'.repeat(RUN_ERROR_MESSAGE_CAP * 2), 200);
  const o = serializeOutcome({ thrown: e });
  assert.equal(o.result, null);
  assert.equal(o.error.name, 'ConductorError');
  assert.equal(o.error.code, 'X_CODE');
  assert.equal(o.error.status, 200);
  assert.equal(o.error.message.length, RUN_ERROR_MESSAGE_CAP);
});

test('serializeOutcome: a thrown error\'s name and code are capped too', () => {
  const e = Object.assign(new Error('m'), { name: 'N'.repeat(60_000), code: 'C'.repeat(60_000) });
  const o = serializeOutcome({ thrown: e });
  assert.equal(o.error.name.length, RUN_ERROR_FIELD_CAP);
  assert.equal(o.error.code.length, RUN_ERROR_FIELD_CAP);
});

test('serializeOutcome: a thrown non-Error is stringified', () => {
  assert.deepEqual(serializeOutcome({ thrown: 'boom' }).error, { name: 'Error', message: 'boom' });
});

test('run registry: the first delivery wins, close revokes and returns it', () => {
  const runs = createRunRegistry();
  const token = runs.open('caller', 'run-1');
  assert.deepEqual(runs.get(token), { callerId: 'caller', runId: 'run-1' });
  const body = { result: '1', resultChars: 1, truncated: false };
  assert.equal(runs.deliver(token, body), 'ok');
  assert.equal(runs.deliver(token, { ...body, result: '2' }), 'delivered');
  assert.deepEqual(runs.close(token), body);
  assert.equal(runs.get(token), undefined);
  assert.equal(runs.deliver(token, body), 'unknown');
  assert.equal(runs.close(token), undefined);
});

test('run registry: tokens are distinct per run and unknown tokens are unknown', () => {
  const runs = createRunRegistry();
  assert.equal(runs.get(runs.open('a')).runId, null, 'a foreground run has no run id');
  assert.notEqual(runs.open('a'), runs.open('a'));
  assert.equal(runs.get('nope'), undefined);
  assert.equal(runs.deliver('nope', { result: null, resultChars: 0, truncated: false }), 'unknown');
});

function memberCc(reply, members) {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    const { status = 200, body } = reply(url);
    return new Response(JSON.stringify(body), { status });
  };
  return { calls, cc: createCc({ url: 'http://h/mcp/sid', token: 'tok', fetch: fetchFn, members }) };
}
const lookupBody = (path) => ({ id: 'x', path, baseUrl: null, caller: { sessionId: 's', project: null }, members: [] });

// PINS: a snapshot member is dispatched through the member path — by dot and by cc.call —
// (lookup GET, never a tool POST); a sibling name on the same namespace stays a plain tool POST; `import` is no longer special.
test('a snapshot member takes the member path via cc.ns.m and cc.call; other names POST as tools', async () => {
  const { calls, cc } = memberCc((url) => url.includes('/run-modules/')
    ? { status: 404, body: { ok: false, code: 'TOOL_UNKNOWN', reason: 'gone' } } : { body: { ok: true } },
  new Map([['plug', new Set(['m'])]]));
  for (const run of [() => cc.plug.m({}), () => cc.call('plug__m', {})]) {
    await assert.rejects(run(), (e) => e.code === 'TOOL_UNKNOWN' && e.reason.startsWith('unknown tool: plug__m'));
  }
  assert.deepEqual(calls.map(c => c.url), ['http://h/mcp/sid/run-modules/plug'], 'lookup memoized, no tool POST');
  await cc.plug.other({});
  await cc.x.import({ a: 1 });
  assert.deepEqual(calls.slice(1).map(c => [c.init.method, c.url]), [
    ['POST', 'http://h/mcp/sid/tools/plug__other'],
    ['POST', 'http://h/mcp/sid/tools/x__import'],
  ]);
});

// PINS: the snapshot Map is keyed safely — an id like `constructor` hits no prototype member; `then` and symbols stay undefined.
test('a constructor id in the snapshot is safe; then and symbols are undefined on cc and namespaces', async () => {
  const { calls, cc } = memberCc(() => ({ body: {} }), new Map([['other', new Set(['m'])]]));
  await cc.call('constructor__toString', {});
  assert.equal(calls.at(-1).url, 'http://h/mcp/sid/tools/constructor__toString');
  assert.equal(cc.then, undefined);
  assert.equal(cc.other.then, undefined);
  assert.equal(cc[Symbol.iterator], undefined);
  assert.equal(cc.other[Symbol.iterator], undefined);
});
