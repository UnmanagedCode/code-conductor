// The headless result in each --output-format (src/headless/result.ts →
// renderResult): `json` is today's object byte for byte, `stream-json` the
// marked final line, `text` the result text with the error on stderr.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROOT_LOCK_HELD_EXIT } from '../src/rootLock.ts';
import { EXIT_CODES, formatResult, renderResult } from '../src/headless/result.ts';

const RESULT = { reason: 'completed', exitCode: 0, sessionId: 's-1', text: 'hi', costUsd: 0.25, durationMs: 1200, error: null, structured: null };
const FAILED = { reason: 'conductor_error', exitCode: 3, sessionId: null, text: null, costUsd: null, durationMs: null, error: 'it broke', structured: null };

// Invariant: the default output's bytes are unchanged.
test('json renders today\'s one object, byte for byte, with no stderr', () => {
  const o = renderResult(RESULT, 'json');
  assert.equal(o.stdout, '{"reason":"completed","exitCode":0,"sessionId":"s-1","text":"hi","costUsd":0.25,"durationMs":1200,"error":null,"structured":null}\n');
  assert.equal(o.stdout, formatResult(RESULT));
  assert.equal(o.stderr, null);
});

// Invariant: stream-json's final line is one line, marked cc_result first, then
// today's fields in today's order with today's values.
test('stream-json renders one cc_result line: type first, then today\'s keys in order', () => {
  for (const r of [RESULT, FAILED]) {
    const o = renderResult(r, 'stream-json');
    assert.equal(o.stderr, null);
    assert.ok(o.stdout.endsWith('\n'));
    assert.equal(o.stdout.indexOf('\n'), o.stdout.length - 1, 'exactly one line');
    const parsed = JSON.parse(o.stdout);
    assert.deepEqual(Object.keys(parsed), ['type', 'reason', 'exitCode', 'sessionId', 'text', 'costUsd', 'durationMs', 'error', 'structured']);
    assert.deepEqual(parsed, { type: 'cc_result', ...r });
  }
});

// Invariant: text carries only the result text; the error goes to stderr, and
// only when there is one.
test('text renders the result text alone, and an error line on stderr only when there is an error', () => {
  assert.deepEqual(renderResult(RESULT, 'text'), { stdout: 'hi\n', stderr: null });
  const failed = renderResult(FAILED, 'text');
  assert.equal(failed.stdout, '', 'null text leaves stdout empty');
  assert.equal(failed.stderr, 'headless: conductor_error: it broke\n');
  const partial = renderResult({ ...FAILED, text: 'partial' }, 'text');
  assert.equal(partial.stdout, 'partial\n');
  assert.match(partial.stderr, /conductor_error: it broke/);
});

// Invariant: a structured value is the last key of both JSON formats and round-trips.
test('json and stream-json carry a structured value as the last key', () => {
  const r = { ...RESULT, text: 'Done.', structured: { answer: '42' } };
  for (const format of ['json', 'stream-json']) {
    const parsed = JSON.parse(renderResult(r, format, true).stdout);
    assert.deepEqual(parsed.structured, { answer: '42' });
    assert.equal(parsed.text, 'Done.');
    assert.equal(Object.keys(parsed).at(-1), 'structured');
  }
});

// Invariant: a completed schema run's text output is the value alone, `null` included.
test('text prints a completed schema run\'s value as one JSON line, null included', () => {
  for (const structured of [{ a: 1 }, null, 0, '']) {
    assert.deepEqual(renderResult({ ...RESULT, text: 'prose', structured }, 'text', true), { stdout: `${JSON.stringify(structured)}\n`, stderr: null });
  }
  const mismatch = renderResult({ ...RESULT, reason: 'schema_mismatch', exitCode: 5, text: 'prose', error: 'no match' }, 'text', true);
  assert.equal(mismatch.stdout, 'prose\n');
  assert.equal(mismatch.stderr, 'headless: schema_mismatch: no match\n');
});

// Invariant: schema_mismatch's exit code is one no other outcome uses.
test('schema_mismatch exits 5, a code no other outcome uses', () => {
  assert.equal(EXIT_CODES.schema_mismatch, 5);
  for (const [reason, code] of Object.entries(EXIT_CODES)) if (reason !== 'schema_mismatch') assert.notEqual(code, 5, reason);
  assert.notEqual(ROOT_LOCK_HELD_EXIT, 5);
  assert.ok(EXIT_CODES.schema_mismatch < 128, 'below the signal range');
});
