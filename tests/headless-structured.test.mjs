// The --json-schema contract's code (src/headless/structured.ts): reading the
// schema, extracting the root's final message as JSON, capping the errors.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  readJsonSchema, checkStructuredOutput, capSchemaErrors, SCHEMA_ERROR_LINES, SCHEMA_ERROR_LINE_CHARS,
} from '../src/headless/structured.ts';

const SCHEMA = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false };

// Invariant: inline JSON parses as is; `@path` goes through readFile with the path.
test('readJsonSchema parses an inline schema and reads @path through readFile', async () => {
  assert.deepEqual(await readJsonSchema(JSON.stringify(SCHEMA)), { kind: 'schema', schema: SCHEMA });
  const seen = [];
  const readFile = async (p) => { seen.push(p); return JSON.stringify(SCHEMA); };
  assert.deepEqual(await readJsonSchema('@s.json', { readFile }), { kind: 'schema', schema: SCHEMA });
  assert.deepEqual(seen, ['s.json']);
});

// Invariant: every unusable schema is a usage error naming --json-schema.
const BAD = [
  ['invalid inline JSON', '{nope', {}],
  ['invalid JSON in a file', '@s.json', { readFile: async () => '{nope' }, /@s\.json/],
  ['an unreadable file', '@gone.json', { readFile: async () => { throw new Error('ENOENT'); } }, /gone\.json/],
  ['@ alone', '@', {}],
  ['a keyword outside the subset', '{"type":"string","minLength":1}', {}, /minLength/],
  ['$schema', '{"$schema":"http://json-schema.org/draft-07/schema#","type":"string"}', {}, /\$schema/],
  ['an object schema without additionalProperties', '{"type":"object"}', {}, /additionalProperties/],
  ['a string schema', '"string"', {}],
  ['an array schema', '[]', {}],
];
for (const [name, source, opts, detail] of BAD) {
  test(`readJsonSchema refuses ${name}`, async () => {
    const r = await readJsonSchema(source, opts);
    assert.equal(r.kind, 'usage', JSON.stringify(r));
    assert.match(r.message, /--json-schema/);
    if (detail) assert.match(r.message, detail);
  });
}

// Invariant: the message is bare JSON, or exactly one json fence filling it.
test('checkStructuredOutput accepts bare JSON and one json fence filling the message', () => {
  assert.deepEqual(checkStructuredOutput(SCHEMA, '  {"answer":"42"}\n'), { ok: true, value: { answer: '42' } });
  assert.deepEqual(checkStructuredOutput(SCHEMA, '```json\n{"answer":"42"}\n```'), { ok: true, value: { answer: '42' } });
  assert.deepEqual(checkStructuredOutput({ type: 'integer' }, '42'), { ok: true, value: 42 });
});

const REFUSED = [
  ['null text', null],
  ['whitespace', '  \n '],
  ['prose', 'The answer is 42.'],
  ['prose before a fence', 'Here:\n```json\n{"answer":"42"}\n```'],
  ['two fences', '```json\n{"answer":"42"}\n```\n```json\n{"answer":"43"}\n```'],
  ['a plain fence', '```\n{"answer":"42"}\n```'],
  ['valid JSON that fails the schema', '{"answer":42}'],
];
for (const [name, text] of REFUSED) {
  test(`checkStructuredOutput refuses ${name}`, () => {
    const r = checkStructuredOutput(SCHEMA, text);
    assert.equal(r.ok, false);
    assert.ok(r.errors.length > 0);
    if (name.startsWith('valid')) assert.deepEqual(r.errors, ['$.answer: expected string, got integer']);
  });
}

// Invariant: the root gets a bounded error list.
test('capSchemaErrors keeps the first SCHEMA_ERROR_LINES, cuts long lines, counts the rest', () => {
  const many = Array.from({ length: 25 }, (_, i) => `e${i}`);
  const capped = capSchemaErrors(many);
  assert.equal(capped.length, SCHEMA_ERROR_LINES + 1);
  assert.deepEqual(capped.slice(0, SCHEMA_ERROR_LINES), many.slice(0, SCHEMA_ERROR_LINES));
  assert.match(capped.at(-1), /15 more/);
  assert.deepEqual(capSchemaErrors(['a'.repeat(1000)]), [`${'a'.repeat(SCHEMA_ERROR_LINE_CHARS)}…`]);
  assert.deepEqual(capSchemaErrors(['x', 'y']), ['x', 'y']);
});
