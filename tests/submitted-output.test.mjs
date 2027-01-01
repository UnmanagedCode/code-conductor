// The per-session submission (src/submittedOutput.ts): the tool it describes,
// and what a call stores or answers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSubmission } from '../src/submittedOutput.ts';
import { SCHEMA_ERROR_LINES } from '../src/headless/structured.ts';

const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, properties, required });

// Invariant: an object schema the API takes is the tool's input schema as given.
test('an object schema is the input schema as given, and the accepted value is the arguments', () => {
  const schema = obj({ answer: { type: 'string' }, 'a.b-c_9': { type: 'integer' } });
  const s = createSubmission(schema);
  assert.equal(s.tool.inputSchema, schema);
  assert.equal(s.submit({ answer: '42', 'a.b-c_9': 1 }), null);
  assert.deepEqual(s.accepted, { value: { answer: '42', 'a.b-c_9': 1 } });
});

// Invariant: the tool is callable in plan mode and never deferred.
test('the tool is read-only and always loaded', () => {
  const { tool } = createSubmission({ type: 'string' });
  assert.equal(tool.name, 'submit_output');
  assert.deepEqual(tool.annotations, { readOnlyHint: true });
  assert.deepEqual(tool._meta, { 'anthropic/alwaysLoad': true });
});

// Invariant: a schema that cannot be a tool's input schema sits under `value`,
// and the caller gets the bare value back.
const WRAPPED = [
  ['a list', { type: 'array', items: { type: 'integer' } }, [1, 2]],
  ['a union with null', { type: ['object', 'null'], additionalProperties: false }, null],
  ['an odd property name', obj({ 'odd key é': { type: 'string' } }), { 'odd key é': 'x' }],
  ['a property name over 64 characters', obj({ ['k'.repeat(65)]: { type: 'string' } }), { ['k'.repeat(65)]: 'x' }],
  ['a bare anyOf', { anyOf: [{ const: 'a' }, { const: 'b' }] }, 'b'],
  ['an object with one refused property name among accepted ones', obj({ answer: { type: 'string' }, 'my key': { type: 'integer' } }), { answer: '42', 'my key': 1 }],
];
for (const [name, schema, value] of WRAPPED) {
  test(`${name} is wrapped under value and unwrapped again`, () => {
    const s = createSubmission(schema);
    assert.deepEqual(s.tool.inputSchema, { type: 'object', additionalProperties: false, properties: { value: schema }, required: ['value'] });
    assert.equal(s.submit({ value }), null);
    assert.deepEqual(s.accepted, { value });
  });
}

// Invariant: a rejected call answers with every error, at paths into what was sent.
test('a rejected call returns all errors, wrapped paths starting at $.value', () => {
  const s = createSubmission({ type: 'array', items: obj({ n: { type: 'integer' } }) });
  assert.deepEqual(s.submit({ value: [{ n: 'x' }, {}] }), ["$.value[0].n: expected integer, got string", "$.value[1]: missing required 'n'"]);
  assert.deepEqual(s.submit({}), ["$: missing required 'value'"]);
  assert.equal(s.accepted, null);
});

// Invariant: the errors of a rejected call are capped.
test('the errors of a rejected call are capped', () => {
  const s = createSubmission({ type: 'array', items: { type: 'integer' } });
  const errors = s.submit({ value: Array.from({ length: SCHEMA_ERROR_LINES + 5 }, () => 'x') });
  assert.equal(errors.length, SCHEMA_ERROR_LINES + 1);
  assert.deepEqual(s.errors, errors);
});

// Invariant: before any call the errors say no call was made; the last accepted
// call wins, and a later rejected one keeps it.
test('no call is an error of its own, the last accepted call counts, a rejected one keeps it', () => {
  const s = createSubmission(obj({ n: { type: 'integer' } }));
  assert.equal(s.accepted, null);
  assert.deepEqual(s.errors, ['no `submit_output` call was made']);
  assert.equal(s.submit({ n: 1 }), null);
  assert.equal(s.submit({ n: 2 }), null);
  assert.notEqual(s.submit({ n: 'three' }), null);
  assert.deepEqual(s.accepted, { value: { n: 2 } });
});
