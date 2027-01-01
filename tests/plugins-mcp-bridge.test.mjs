// Unit tests for the plugin MCP bridge's success-body handling. createMcpBridge
// is fully dependency-injected, so these drive the handler directly against a
// throwaway node:http child — no bootServer, no real plugin.
//
// Focus: the opt-in raw-text channel. A child may return {text, meta?} instead
// of {result} to have its output emitted as raw, UNESCAPED content blocks. The
// bridge's job is producing the right payload. The wire-level tests mount the
// real MCP router over the same bridge and pin the content[] each body shape
// produces through the real toolsCall.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createMcpBridge } from '../src/plugins/mcpBridge.ts';
import { buildMcpRouter } from '../src/mcp/server.ts';
import { isTextPayload, isTextResult } from '../src/toolContent.ts';
import { validate } from '../src/jsonSchemaSubset.ts';
import { JSON_ECHO_CAP } from '../src/mcp/limits.ts';
import { REFUSAL_SCHEMA } from '../src/mcp/outputSchemas.ts';
import { formatWidgetBlock, splitWidgetResult, WIDGET_MARKER } from '../shared/widget.ts';

const PLUGIN_ID = 'testplug';
const TOOL = `${PLUGIN_ID}__run`;

// Stand up a child that answers every POST with `body`, and hand `fn` both the
// bridge handler bound to it and an MCP router mounted over the same bridge.
// `body` may be swapped between calls via the setter; `opts.tool` merges into
// the manifest tool (e.g. `{outputSchema}` makes it a typed tool). With
// `opts.session`, that sessionId is a live session of project `demo`, and
// `callMcp` calls as it.
async function withChild(body, fn, { tool = {}, session = null } = {}) {
  let current = body;
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      seen.push({ url: req.url, body: JSON.parse(raw) });
      const { status = 200, payload, json = JSON.stringify(payload) } = typeof current === 'function' ? current() : { payload: current };
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(json);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const known = id => (session !== null && id === session ? { project: 'demo', transcriptPlace: { system: 'local' } } : undefined);
  const bridge = createMcpBridge({
    instances: { anyForSession: known },
    listMcpPlugins: () => [{
      id: PLUGIN_ID,
      mcp: {
        endpoint: '/api/mcp',
        timeoutMs: 5000,
        tools: [{ name: 'run', description: 'test tool', inputSchema: { type: 'object' }, audience: 'all', ...tool }],
      },
    }],
    ensureStarted: async () => {},
    portFor: () => port,
    reportUpstreamFailure: () => {},
  });

  const tools = bridge.toolsFor();
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, TOOL);
  const call = (args = {}, { format = 'text', callerKind = 'anonymous' } = {}) => tools[0].handler(args, { callerId: null, format, callerKind });

  const router = buildMcpRouter({
    instances: session === null ? null : { anyForSession: known, liveForSession: known, liveCallerForPublicId: id => (known(id) ? id : null) },
    pluginHost: { init: async () => {}, toolsFor: () => bridge.toolsFor() },
    playbookGate: { check: async ({ args }) => ({ args }) },
  });
  const app = express();
  app.use('/mcp', router);
  const mcpServer = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${mcpServer.address().port}/mcp`;
  let rpcId = 0;
  const rpc = async (format, method, params) => {
    const res = await fetch(`${base}${session === null ? '' : `/${session}`}?format=${format}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    });
    return res.json();
  };
  // The whole JSON-RPC response of a tools/call on the plugin tool.
  const callMcp = (args = {}, { format = 'text' } = {}) => rpc(format, 'tools/call', { name: TOOL, arguments: args });
  const listMcp = async format => (await rpc(format, 'tools/list', {})).result.tools;
  const callRest = async (args = {}) => {
    const res = await fetch(`${base}/tools/${TOOL}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args),
    });
    return { status: res.status, body: await res.json() };
  };
  const listRest = async () => (await fetch(`${base}/tools`)).json();

  try {
    await fn({ call, callMcp, callRest, listMcp, listRest, seen, set: v => { current = v; } });
  } finally {
    await new Promise(resolve => mcpServer.close(resolve));
    await new Promise(resolve => server.close(resolve));
  }
}

test('text as a single string with no meta → a text result, left un-escaped', async () => {
  await withChild({ text: 'line one\nline two' }, async ({ call }) => {
    const r = await call();
    assert.ok(isTextResult(r), 'result is tagged as a text result');
    assert.ok(!isTextPayload(r), 'no metadata-carrying payload');
    assert.equal(r.text, 'line one\nline two');
    // The whole point: a real newline survives, rather than being escaped
    // into the two characters \ and n by JSON.stringify.
    assert.ok(r.text.includes('\n'));
  });
});

test('text as a list → one body per entry, in order', async () => {
  await withChild({ text: ['first', 'second', 'third'] }, async ({ call }) => {
    const r = await call();
    assert.ok(isTextPayload(r));
    assert.deepEqual(r.bodies, ['first', 'second', 'third']);
  });
});

test('a plain {result} body is returned unchanged (back-compat path)', async () => {
  await withChild({ result: { x: 1, nested: ['a'] } }, async ({ call }) => {
    const r = await call();
    assert.equal(isTextPayload(r), false, 'not a text payload');
    assert.deepEqual(r, { x: 1, nested: ['a'] });
  });
});

test('{meta, text} carries meta through alongside the bodies', async () => {
  await withChild({ meta: { page: 'Intro', tokens: 12 }, text: 'the body' }, async ({ call }) => {
    const r = await call();
    assert.ok(isTextPayload(r));
    assert.deepEqual(r.meta, { page: 'Intro', tokens: 12 });
    assert.deepEqual(r.bodies, ['the body']);
  });
});

test('sending both result and text is a contract violation that degrades: text wins', async () => {
  await withChild({ result: { x: 1 }, text: 'raw' }, async ({ call }) => {
    const r = await call();
    assert.ok(isTextResult(r), 'text takes the text path (single string, no meta)');
    assert.equal(r.text, 'raw');
    assert.equal(r.result, undefined, 'the ignored result is not smuggled through');
  });
});

test('meta with no text falls through to the result path and is silently dropped', async () => {
  await withChild({ meta: { page: 'Intro' } }, async ({ call }) => {
    const r = await call();
    assert.equal(isTextPayload(r), false);
    assert.equal(r, undefined, 'no result key → undefined; meta is lost');
  });
});

test('the raw-text path never throws on degenerate text values', async () => {
  await withChild({ text: null }, async ({ call, set }) => {
    const nulled = await call();
    assert.ok(isTextPayload(nulled), 'text:null still selects the payload path');
    assert.deepEqual(nulled.bodies, [], 'zero bodies — meta block only');

    set({ text: 42 });
    const numeric = await call();
    assert.ok(isTextPayload(numeric));
    assert.equal(numeric.bodies.length, 1);
    // The server stringifies each body at emit time (String(b)).
    assert.equal(String(numeric.bodies[0]), '42');
  });
});

test('200 + {error} still throws a plain tool error with no HTTP status', async () => {
  await withChild({ error: 'boom' }, async ({ call }) => {
    const e = await call().then(() => null, err => err);
    assert.ok(e instanceof Error, 'rejects');
    assert.match(e.message, /boom/);
    assert.equal(e.statusCode, undefined, 'tool-level failure carries no status code');
  });
});

const block = text => ({ type: 'text', text });

test('wire: {text} with no meta → exactly one raw text block', async () => {
  await withChild({ text: 'line one\nline two' }, async ({ callMcp }) => {
    const r = (await callMcp()).result;
    assert.ok(!r.isError);
    assert.deepEqual(r.content, [block('line one\nline two')]);
  });
});

test('wire: {meta: null, text} → exactly one raw text block', async () => {
  await withChild({ meta: null, text: 'x' }, async ({ callMcp }) => {
    const r = (await callMcp()).result;
    assert.ok(!r.isError);
    assert.deepEqual(r.content, [block('x')]);
  });
});

test('wire: {meta, text} keeps the compact-JSON meta block then raw bodies', async () => {
  await withChild({ meta: { page: 'Intro' }, text: ['first', 'second'] }, async ({ callMcp }) => {
    const r = (await callMcp()).result;
    assert.ok(!r.isError);
    assert.deepEqual(r.content, [block('{"page":"Intro"}'), block('first'), block('second')]);
  });
});

test('wire: a text list with no meta keeps its null meta block', async () => {
  await withChild({ text: ['a', 'b'] }, async ({ callMcp }) => {
    const r = (await callMcp()).result;
    assert.ok(!r.isError);
    assert.deepEqual(r.content, [block('null'), block('a'), block('b')]);
  });
});

test('wire: {result} stays one compact-JSON block', async () => {
  await withChild({ result: { x: 1 } }, async ({ callMcp }) => {
    const r = (await callMcp()).result;
    assert.ok(!r.isError);
    assert.deepEqual(r.content, [block('{"x":1}')]);
  });
});

// Every legacy body an untyped tool can answer, through text JSON-RPC, against
// the WHOLE result — the agent view must stay byte-identical. One subtest per
// row so no row hides behind another.
const LEGACY_TEXT = [
  ['{result}', { result: { x: 1 } }, { content: [block('{"x":1}')] }],
  ['{text} single string', { text: 'a\nb' }, { content: [block('a\nb')] }],
  ['{meta, text:[…]}', { meta: { p: 1 }, text: ['a', 'b'] }, { content: [block('{"p":1}'), block('a'), block('b')] }],
  ['{text:[…]} no meta', { text: ['a', 'b'] }, { content: [block('null'), block('a'), block('b')] }],
  ['{result, text}: text wins', { result: { x: 1 }, text: 'raw' }, { content: [block('raw')] }],
  ['{meta} only → null', { meta: { p: 1 } }, { content: [block('null')] }],
  ['degenerate {text:42} is stringified', { text: 42 }, { content: [block('null'), block('42')] }],
  ['{error}', { error: 'boom' }, { content: [block('boom'), block('{"error":"boom"}')], isError: true }],
];

test('text format: legacy bodies reply byte-identically', async t => {
  for (const [name, body, expected] of LEGACY_TEXT) {
    await t.test(name, async () => {
      await withChild(body, async ({ callMcp }) => {
        assert.deepEqual((await callMcp()).result, expected);
      });
    });
  }
});

test('text format: an untyped tool is listed with no outputSchema key', async () => {
  await withChild({ result: {} }, async ({ listMcp }) => {
    const entry = (await listMcp('text')).find(t => t.name === TOOL);
    assert.ok(entry, 'listed in text');
    assert.equal('outputSchema' in entry, false);
  });
});

// ---------- typed plugin tools: one reply shape per format ----------

const SCHEMA = {
  type: 'object',
  properties: { items: { type: 'array', items: { type: 'string' } } },
  required: ['items'],
  additionalProperties: false,
};
const TYPED = { tool: { outputSchema: SCHEMA } };

test('request carries the format: text on JSON-RPC; json on JSON-RPC and on REST', async () => {
  await withChild({ text: 'ok' }, async ({ callMcp, seen }) => {
    await callMcp({}, { format: 'text' });
    assert.deepEqual(seen[0].body, { tool: 'run', arguments: {}, caller: { sessionId: null, project: null }, format: 'text' });
  });
  await withChild({ structured: { items: [] } }, async ({ callMcp, callRest, seen }) => {
    await callMcp({}, { format: 'json' });
    await callRest({});
    assert.equal(seen.length, 2);
    for (const s of seen) {
      assert.deepEqual(s.body, { tool: 'run', arguments: {}, caller: { sessionId: null, project: null }, format: 'json' });
    }
  }, TYPED);
});

test('an untyped tool is text-only: absent from json listings, refused before the child is contacted', async () => {
  await withChild({ result: { x: 1 } }, async ({ callMcp, callRest, listMcp, listRest, seen }) => {
    assert.ok((await listMcp('text')).some(t => t.name === TOOL), 'listed in text');
    assert.equal((await listMcp('json')).some(t => t.name === TOOL), false, 'absent from json tools/list');
    assert.equal((await listRest()).some(t => t.name === TOOL), false, 'absent from GET /mcp/tools');

    const rpcRes = await callMcp({}, { format: 'json' });
    assert.equal(rpcRes.result, undefined);
    assert.equal(rpcRes.error.code, -32602);
    assert.equal(rpcRes.error.data.ok, false);
    assert.equal(rpcRes.error.data.code, 'TOOL_UNAVAILABLE_IN_FORMAT');
    assert.match(rpcRes.error.data.reason, /served in text format only/);

    const rest = await callRest({});
    assert.equal(rest.status, 404);
    assert.equal(rest.body.ok, false);
    assert.equal(rest.body.code, 'TOOL_UNAVAILABLE_IN_FORMAT');

    assert.equal(seen.length, 0, 'the child was never contacted');
    // Text still reaches it.
    assert.deepEqual((await callMcp()).result, { content: [block('{"x":1}')] });
    assert.equal(seen.length, 1);
  });
});

test('race guard: a json call on a tool whose manifest declares no outputSchema rejects at the bridge', async () => {
  await withChild({ result: { x: 1 } }, async ({ call, seen }) => {
    const e = await call({}, { format: 'json' }).then(() => null, err => err);
    assert.ok(e instanceof Error, 'rejects');
    assert.equal(e.code, 'TOOL_UNAVAILABLE_IN_FORMAT');
    assert.equal(seen.length, 0, 'the child was never contacted');
  });
});

test('race guard: a call by a caller outside the active manifest\'s audience rejects at the bridge', async () => {
  await withChild({ result: { x: 1 } }, async ({ call, seen }) => {
    const e = await call({}, { callerKind: 'worker' }).then(() => null, err => err);
    assert.ok(e instanceof Error, 'rejects');
    assert.equal(e.code, 'TOOL_UNAVAILABLE_TO_CALLER');
    assert.equal(seen.length, 0, 'the child was never contacted');
    await call({}, { callerKind: 'conductor' });
    await call({}, { callerKind: 'anonymous' });
    assert.equal(seen.length, 2, 'a conductor and an anonymous caller both reach the child');
  }, { tool: { audience: 'conductor' } });
});

test('a typed tool in json: {structured} becomes structuredContent; REST answers the object; listings carry the schema', async () => {
  const s = { items: ['a', 'b'] };
  await withChild({ structured: s }, async ({ callMcp, callRest, listMcp, listRest }) => {
    assert.deepEqual((await callMcp({}, { format: 'json' })).result, { content: [block(JSON.stringify(s))], structuredContent: s });
    assert.deepEqual(await callRest({}), { status: 200, body: s });
    assert.deepEqual((await listMcp('json')).find(t => t.name === TOOL).outputSchema, SCHEMA);
    assert.deepEqual((await listRest()).find(t => t.name === TOOL).outputSchema, SCHEMA);
    assert.equal('outputSchema' in (await listMcp('text')).find(t => t.name === TOOL), false, 'text tools/list carries no outputSchema');
  }, TYPED);
});

test('a typed tool in text: {text} and {meta, text:[…]} render exactly as legacy', async () => {
  await withChild({ text: 'a\nb' }, async ({ callMcp, set }) => {
    assert.deepEqual((await callMcp()).result, { content: [block('a\nb')] });
    set({ meta: { p: 1 }, text: ['a', 'b'] });
    assert.deepEqual((await callMcp()).result, { content: [block('{"p":1}'), block('a'), block('b')] });
  }, TYPED);
});

// The three channels a PLUGIN_REPLY_INVALID reaches, each read down to
// {code, reason, statusCode}.
async function invalidOnJsonRpc(callMcp) {
  const r = (await callMcp({}, { format: 'json' })).result;
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent.ok, false);
  return r.structuredContent;
}
async function invalidOnRest(callRest) {
  const r = await callRest({});
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, false);
  return r.body;
}
async function invalidOnText(callMcp) {
  const r = (await callMcp()).result;
  assert.equal(r.isError, true);
  const body = JSON.parse(r.content[1].text);
  assert.ok(r.content[0].text.endsWith('(HTTP 500)'), r.content[0].text);
  return { code: body.code, reason: body.error, statusCode: body.statusCode };
}
function assertInvalid(got, re) {
  assert.equal(got.code, 'PLUGIN_REPLY_INVALID', JSON.stringify(got));
  assert.equal(got.statusCode, 500);
  assert.match(got.reason, re);
}

test('PLUGIN_REPLY_INVALID: a typed tool answering json with anything but a valid {structured}', async t => {
  const KEYS = /plugin 'testplug' tool 'run': a json-format reply must be \{structured\} only; got keys: /;
  const cases = [
    ['{result}', { result: { items: [] } }, KEYS],
    ['{text}', { text: 'x' }, KEYS],
    ['{structured, text}', { structured: { items: [] }, text: 'x' }, KEYS],
    ['{structured, meta}', { structured: { items: [] }, meta: {} }, KEYS],
    ['{structured, result}', { structured: { items: [] }, result: {} }, KEYS],
    ['a structured array', { structured: [] }, /'structured' must be a JSON object, got array/],
    ['a structured null', { structured: null }, /'structured' must be a JSON object, got null/],
    ['a structured failing its schema', { structured: { items: [1] } }, /'structured' does not match its outputSchema: \$\.items\[0\]: expected string, got integer/],
    ['a structured missing a required property', { structured: {} }, /'structured' does not match its outputSchema: \$: missing required 'items'/],
  ];
  await withChild(null, async ({ callMcp, callRest, set, seen }) => {
    for (const [name, body, re] of cases) {
      await t.test(name, async () => {
        set(body);
        assertInvalid(await invalidOnJsonRpc(callMcp), re);
        assertInvalid(await invalidOnRest(callRest), re);
      });
    }
    assert.equal(seen.length, cases.length * 2, 'every case reached the child');
  }, TYPED);
});

test('PLUGIN_REPLY_INVALID: a typed tool answering text with anything but {text, meta?, widget?}', async t => {
  const KEYS = /plugin 'testplug' tool 'run': a text-format reply must be \{text, meta\?, widget\?\}; got keys: /;
  const cases = [
    ['{result}', { result: { x: 1 } }],
    ['{structured}', { structured: { items: [] } }],
    ['{text, structured}', { text: 'x', structured: { items: [] } }],
    ['{text, result}', { text: 'x', result: {} }],
    ['{meta} only', { meta: { p: 1 } }],
  ];
  await withChild(null, async ({ callMcp, set }) => {
    for (const [name, body] of cases) {
      await t.test(name, async () => {
        set(body);
        assertInvalid(await invalidOnText(callMcp), KEYS);
      });
    }
  }, TYPED);
});

test('PLUGIN_REPLY_INVALID: an untyped tool answering text with {structured}', async () => {
  await withChild({ structured: { x: 1 } }, async ({ callMcp }) => {
    assertInvalid(await invalidOnText(callMcp), /a text-format reply must be \{text, meta\?, widget\?\}; got keys: structured/);
  });
});

test('a plugin error code rides on all three channels; a malformed one is PLUGIN_REPLY_INVALID', async t => {
  await withChild({ error: 'gone', code: 'NOT_FOUND' }, async ({ callMcp, callRest, set }) => {
    await t.test('a valid code', async () => {
      set({ error: 'gone', code: 'NOT_FOUND' });
      const j = await callMcp({}, { format: 'json' });
      assert.deepEqual(j.result.structuredContent, { ok: false, code: 'NOT_FOUND', reason: 'gone' });
      assert.equal(j.result.isError, true);
      assert.deepEqual((await callMcp()).result, { content: [block('gone'), block('{"error":"gone","code":"NOT_FOUND"}')], isError: true });
      assert.deepEqual(await callRest({}), { status: 200, body: { ok: false, code: 'NOT_FOUND', reason: 'gone' } });
    });
    await t.test('no code and no details', async () => {
      set({ error: 'gone' });
      const j = await callMcp({}, { format: 'json' });
      assert.deepEqual(j.result.structuredContent, { ok: false, code: 'TOOL_ERROR', reason: 'gone' });
      assert.equal(j.result.isError, true);
      assert.deepEqual((await callMcp()).result, { content: [block('gone'), block('{"error":"gone"}')], isError: true });
      assert.deepEqual(await callRest({}), { status: 200, body: { ok: false, code: 'TOOL_ERROR', reason: 'gone' } });
    });
    for (const code of ['nope', 42]) {
      await t.test(`code ${JSON.stringify(code)}`, async () => {
        set({ error: 'boom', code });
        const re = new RegExp(`error carries an invalid code ${JSON.stringify(code)} \\(must match .*\\): boom`);
        assertInvalid(await invalidOnJsonRpc(callMcp), re);
        assertInvalid(await invalidOnRest(callRest), re);
        assertInvalid(await invalidOnText(callMcp), re);
      });
    }
  }, TYPED);
});

// True when any object at any depth carries a `truncated` key.
function hasTruncated(v) {
  if (Array.isArray(v)) return v.some(hasTruncated);
  if (v && typeof v === 'object') return 'truncated' in v || Object.values(v).some(hasTruncated);
  return false;
}

test('json: a large structured reply arrives complete on JSON-RPC and REST — no cap, no truncated flag', async () => {
  // 9 strings of 1 MiB: past every 8 MiB JSON ceiling, MCP_RESULT_CHAR_BUDGET and JSON_ECHO_CAP.
  const rows = Array.from({ length: 9 }, (_, i) => String.fromCharCode(97 + i).repeat(1024 * 1024));
  const input = { rows };
  const schema = { type: 'object', properties: { rows: { type: 'array', items: { type: 'string' } } }, required: ['rows'], additionalProperties: false };
  await withChild({ structured: input }, async ({ callMcp, callRest }) => {
    const { result } = await callMcp({}, { format: 'json' });
    assert.equal(result.isError, undefined);
    assert.equal(hasTruncated(result), false);
    assert.deepEqual(result.structuredContent, input);
    assert.equal(result.content.length, 1);
    assert.ok(result.content[0].text === JSON.stringify(input), 'the text block is the whole JSON');
    const rest = await callRest({});
    assert.equal(rest.status, 200);
    assert.equal(hasTruncated(rest.body), false);
    assert.deepEqual(rest.body, input);
  }, { tool: { outputSchema: schema } });
});

// ---------- plugin refusal details ----------

const DETAILS = { retry_after_ms: 1500, available_actions: ['wait', 'end'], fix: { hint: 'x' } };

test('a plugin error\'s details ride untouched on all three channels', async t => {
  await withChild(null, async ({ callMcp, callRest, set }) => {
    for (const [name, body, code] of [
      ['with a code', { error: 'slow down', code: 'RATE_LIMITED', details: DETAILS }, 'RATE_LIMITED'],
      ['with no code → TOOL_ERROR', { error: 'slow down', details: DETAILS }, 'TOOL_ERROR'],
    ]) {
      await t.test(name, async () => {
        set(body);
        const expected = { ok: false, code, reason: 'slow down', details: DETAILS };
        const j = (await callMcp({}, { format: 'json' })).result;
        assert.deepEqual(j.structuredContent, expected);
        assert.equal(j.isError, true);
        assert.deepEqual(validate(REFUSAL_SCHEMA, j.structuredContent), []);
        assert.deepEqual(await callRest({}), { status: 200, body: expected });
        const textBlock = { error: 'slow down', ...(body.code ? { code } : {}), details: DETAILS };
        assert.deepEqual((await callMcp()).result,
          { content: [block('slow down'), block(JSON.stringify(textBlock))], isError: true });
      });
    }
  }, TYPED);
});

test('an untyped tool\'s error details render in its text error block', async () => {
  await withChild({ error: 'slow down', code: 'RATE_LIMITED', details: DETAILS }, async ({ callMcp }) => {
    assert.deepEqual((await callMcp()).result, {
      content: [block('slow down'), block(JSON.stringify({ error: 'slow down', code: 'RATE_LIMITED', details: DETAILS }))],
      isError: true,
    });
  });
});

test('json: a plugin refusal\'s details is never cut; its reason still is', async t => {
  const details = { blob: 'x'.repeat(JSON_ECHO_CAP + 1000), nested: ['z'.repeat(JSON_ECHO_CAP + 1)] };
  await withChild(null, async ({ callMcp, callRest, set }) => {
    await t.test('a long reason is cut and flagged; details stays whole', async () => {
      const reason = 'y'.repeat(JSON_ECHO_CAP + 1000);
      set({ error: reason, code: 'BIG', details });
      const j = (await callMcp({}, { format: 'json' })).result.structuredContent;
      const r = await callRest({});
      assert.equal(r.status, 200);
      for (const got of [j, r.body]) {
        assert.deepEqual(got.details, details);
        assert.ok(got.reason.length < reason.length, 'the reason is cut');
        assert.equal(got.truncated, true);
      }
    });
    await t.test('a short reason: no truncated flag, details whole', async () => {
      set({ error: 'short', code: 'BIG', details });
      const j = (await callMcp({}, { format: 'json' })).result.structuredContent;
      const r = (await callRest({})).body;
      for (const got of [j, r]) {
        assert.deepEqual(got, { ok: false, code: 'BIG', reason: 'short', details });
        assert.equal(hasTruncated(got), false);
      }
    });
  }, TYPED);
});

test('PLUGIN_REPLY_INVALID: an error whose details is not a JSON object', async t => {
  const cases = [[[], 'array'], ['x', 'string'], [null, 'null'], [42, 'number'], [true, 'boolean']];
  const reFor = kind => new RegExp(`error carries an invalid details \\(must be a JSON object, got ${kind}\\): boom`);
  await withChild(null, async ({ callMcp, callRest, set }) => {
    for (const [details, kind] of cases) {
      await t.test(`typed tool, details ${JSON.stringify(details)}`, async () => {
        set({ error: 'boom', code: 'RATE_LIMITED', details });
        assertInvalid(await invalidOnJsonRpc(callMcp), reFor(kind));
        assertInvalid(await invalidOnRest(callRest), reFor(kind));
        assertInvalid(await invalidOnText(callMcp), reFor(kind));
      });
    }
  }, TYPED);
  await withChild(null, async ({ callMcp, set }) => {
    for (const [details, kind] of cases) {
      await t.test(`untyped tool, details ${JSON.stringify(details)}`, async () => {
        set({ error: 'boom', details });
        assertInvalid(await invalidOnText(callMcp), reFor(kind));
      });
    }
  });
});

// ---------- chat widgets ----------

const SID = 'sess-1';
const IN_CHAT = { session: SID };
const WIDGET = { version: 1, path: '/widget/ask', title: 'Deploy?', width: 480, height: 120, fit: 'fixed' };
const WIRE_TOOL = `mcp__code-conductor__${TOOL}`;

// Runs `fn` with console.error captured; hands back the `widget ignored` lines.
async function ignoredLines(fn) {
  const lines = [];
  const orig = console.error;
  console.error = (...args) => { lines.push(args.join(' ')); };
  try { await fn(); } finally { console.error = orig; }
  return lines.filter(l => l.includes('widget ignored'));
}

// Invariant: a valid widget adds exactly one trailing block, for typed and untyped tools alike, and every block before it is what the same reply sends without one.
test('a widget adds one trailing block and leaves the others byte-identical', async t => {
  for (const [kind, opts] of [['untyped', IN_CHAT], ['typed', { ...IN_CHAT, ...TYPED }]]) {
    for (const body of [{ text: 'line one\nline two' }, { meta: null, text: 'x' }, { meta: { p: 1 }, text: ['a', 'b'] }, { text: ['a'] }]) {
      await t.test(`${kind} ${JSON.stringify(body)}`, async () => {
        await withChild(body, async ({ callMcp, set }) => {
          const bare = (await callMcp()).result;
          set({ ...body, widget: { ...WIDGET, unknown: 1 } });
          const shown = (await callMcp()).result;
          assert.ok(!shown.isError);
          assert.deepEqual(shown.content, [...bare.content, block(formatWidgetBlock(WIDGET))]);
          assert.deepEqual(splitWidgetResult(WIRE_TOOL, shown.content, false).content, bare.content);
        }, opts);
      });
    }
  }
});

// Invariant: a reply whose widget declares no height reaches the chat as that widget, still without one.
test('a widget without a height is shown', async () => {
  const { height: _, ...widget } = WIDGET;
  await withChild({ text: 'hi', widget }, async ({ callMcp }) => {
    const { content } = (await callMcp()).result;
    assert.deepEqual(splitWidgetResult(WIRE_TOOL, content, false).widget, widget);
  }, IN_CHAT);
});

// Invariant: a bad widget never fails the call: the reply is sent as if it had none, and the reason is logged with the plugin and tool.
test('a bad widget leaves the reply alone and is logged', async t => {
  for (const [name, widget, reason] of [
    ['a path that leaves the plugin', { ...WIDGET, path: '/../other/x' }, /leaves the plugin/],
    ['an unknown version', { ...WIDGET, version: 2 }, /version/],
    ['no object', 'x', /object/],
  ]) {
    await t.test(name, async () => {
      await withChild({ text: 'hi', widget }, async ({ callMcp }) => {
        let r;
        const lines = await ignoredLines(async () => { r = (await callMcp()).result; });
        assert.ok(!r.isError);
        assert.deepEqual(r.content, [block('hi')]);
        assert.equal(lines.length, 1);
        assert.match(lines[0], /plugin 'testplug' tool 'run'/);
        assert.match(lines[0], reason);
      }, IN_CHAT);
    });
  }
  await t.test('without text', async () => {
    await withChild({ result: { x: 1 }, widget: WIDGET }, async ({ callMcp }) => {
      let r;
      const lines = await ignoredLines(async () => { r = (await callMcp()).result; });
      assert.deepEqual(r.content, [block('{"x":1}')]);
      assert.equal(lines.length, 1);
    }, IN_CHAT);
  });
});

// Invariant: a widget too deeply nested to serialise is ignored like any bad one, and the call's text still arrives.
test('an extremely nested widget leaves the reply alone and is logged', async () => {
  const depth = 200_000;
  const nested = '['.repeat(depth) + ']'.repeat(depth);
  for (const field of ['version', 'fit']) {
    const body = JSON.stringify({ text: 'hi', widget: { ...WIDGET, [field]: 'DEEP' } }).replace('"DEEP"', nested);
    await withChild(() => ({ json: body }), async ({ callMcp }) => {
      let r;
      const lines = await ignoredLines(async () => { r = (await callMcp()).result; });
      assert.ok(!r.isError);
      assert.deepEqual(r.content, [block('hi')]);
      assert.equal(lines.length, 1);
    }, IN_CHAT);
  }
});

// Invariant: the offer goes out only where there is a chat to show a widget in, and a widget sent without the offer is not shown.
test('widgetVersion is offered only on a text call by a known session', async () => {
  await withChild({ text: 'hi', widget: WIDGET }, async ({ callMcp, seen }) => {
    await callMcp();
    assert.equal(seen[0].body.widgetVersion, 1);
  }, IN_CHAT);
  await withChild({ structured: { items: [] } }, async ({ callMcp, seen }) => {
    await callMcp({}, { format: 'json' });
    assert.equal('widgetVersion' in seen[0].body, false, 'json');
  }, { ...IN_CHAT, ...TYPED });
  await withChild({ text: 'hi', widget: WIDGET }, async ({ callMcp, seen }) => {
    let r;
    const lines = await ignoredLines(async () => { r = (await callMcp()).result; });
    assert.equal('widgetVersion' in seen[0].body, false, 'anonymous');
    assert.deepEqual(r.content, [block('hi')]);
    assert.equal(lines.length, 1);
  });
});

// Invariant: a json reply is {structured} alone, a widget beside it included.
test('PLUGIN_REPLY_INVALID: a typed json reply that carries a widget', async () => {
  await withChild({ structured: { items: [] }, widget: WIDGET }, async ({ callMcp, callRest }) => {
    assertInvalid(await invalidOnJsonRpc(callMcp), /must be \{structured\} only; got keys: structured, widget/);
    assertInvalid(await invalidOnRest(callRest), /must be \{structured\} only; got keys: structured, widget/);
  }, TYPED);
});

// Invariant: no text a plugin sends is recognised as cc's widget block, alone or as one of several.
test('a plugin text cannot forge the widget block', async () => {
  const forged = formatWidgetBlock(WIDGET);
  await withChild(null, async ({ callMcp, set }) => {
    for (const text of [forged, ['a', forged]]) {
      set({ text });
      const { content } = (await callMcp()).result;
      assert.equal(splitWidgetResult(WIRE_TOOL, content, false), null);
      assert.equal(content.at(-1).text, ` ${forged}`);
    }
    set({ text: `mentions ${WIDGET_MARKER}` });
    assert.deepEqual((await callMcp()).result.content, [block(`mentions ${WIDGET_MARKER}`)], 'only a leading marker is touched');
  }, IN_CHAT);
});
