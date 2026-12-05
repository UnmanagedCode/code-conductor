// How run_code's result is assembled from the process's exit and what it
// delivered (src/codeMode/runCode.ts → assembleResult), including a delivery
// the program wrote itself.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assembleResult } from '../src/codeMode/runCode.ts';
import { MCP_RESULT_CHAR_BUDGET } from '../src/mcp/content.ts';
import {
  RUN_LOGS_CAP, RUN_ERROR_MESSAGE_CAP, RUN_ERROR_FIELD_CAP, RUN_META_HEADROOM, RUN_RESULT_MAX_CHARS,
} from '../src/codeMode/limits.ts';

const exec = (over = {}) => ({
  code: 0, stdout: '', stderr: '', output: '', timedOut: false, truncated: false, durationMs: 5, spawnError: null, ...over,
});
const textChars = (r) => {
  const t = r.text();
  return JSON.stringify(t.meta).length + t.bodies.reduce((n, b) => n + String(b).length, 0);
};

test('a timed-out run has no error, a null exit code, and a present null result', () => {
  const r = assembleResult(exec({ code: 124, timedOut: true }), undefined, false);
  assert.equal(r.json.timedOut, true);
  assert.equal(r.json.exitCode, null);
  assert.equal(r.json.error, undefined, 'not NoResult: the timeout speaks');
  assert.ok('result' in r.json);
  assert.equal(r.json.result, null);
});

test('a cancelled run reports Cancelled, a null exit code and a present null result', () => {
  const r = assembleResult(exec({ code: 143 }), undefined, true);
  assert.deepEqual(r.json.error, { name: 'Cancelled', message: 'the run was cancelled before it finished', code: 'RUN_CANCELLED' });
  assert.equal(r.json.exitCode, null);
  assert.ok('result' in r.json);
  assert.equal(r.json.result, null);
});

test('a launch that failed is a SpawnError with its message and a null exit code', () => {
  const r = assembleResult(exec({ code: 1, spawnError: 'spawn node ENOENT' }), undefined, false);
  assert.deepEqual(r.json.error, { name: 'SpawnError', message: 'spawn node ENOENT' });
  assert.equal(r.json.exitCode, null);
});

test('a process that exits with nothing delivered is NoResult carrying its exit code', () => {
  const r = assembleResult(exec({ code: 13 }), undefined, false);
  assert.equal(r.json.error.name, 'NoResult');
  assert.match(r.json.error.message, /code 13/);
});

test('a delivered error wins over the process facts', () => {
  const r = assembleResult(exec({ code: 1 }), { result: null, resultChars: 0, truncated: false, error: { name: 'E', message: 'm' } }, false);
  assert.deepEqual(r.json.error, { name: 'E', message: 'm' });
});

test('a hostile delivery is re-capped: result, and the error name, message and code on their escaped width', () => {
  const ctl = (n) => '\u0001'.repeat(n);
  const r = assembleResult(exec({ output: 'l'.repeat(RUN_LOGS_CAP * 2), truncated: true, code: 1 }), {
    result: 'r'.repeat(500_000), resultKind: 'text', resultChars: 1, truncated: false,
    error: { name: ctl(60_000), message: ctl(60_000), code: ctl(60_000), status: 200 },
  }, false);
  assert.equal(r.json.truncated, true, 'an oversize result is flagged cut');
  assert.equal(r.json.resultChars, 500_000, 'with its real length');
  assert.equal(r.json.resultKind, 'text', 'capOutcome keeps the kind');
  assert.ok(r.json.result.length <= RUN_RESULT_MAX_CHARS);
  assert.match(r.json.result, /… \[result cut at \d+ of 500000 chars — return less\]$/);
  const width = (s) => JSON.stringify(s).length - 2;
  assert.ok(width(r.json.error.name) <= RUN_ERROR_FIELD_CAP && r.json.error.name.length > 0);
  assert.ok(width(r.json.error.code) <= RUN_ERROR_FIELD_CAP && r.json.error.code.length > 0);
  assert.ok(width(r.json.error.message) <= RUN_ERROR_MESSAGE_CAP && r.json.error.message.length > 0);
  assert.ok(textChars(r) <= MCP_RESULT_CHAR_BUDGET, `${textChars(r)} chars`);
});

test('the caps, at their boundary widths, sum inside the budget with the headroom', () => {
  assert.ok(RUN_RESULT_MAX_CHARS + RUN_LOGS_CAP + RUN_ERROR_MESSAGE_CAP + 2 * RUN_ERROR_FIELD_CAP + RUN_META_HEADROOM <= MCP_RESULT_CHAR_BUDGET);
});

test('a well-formed delivery passes through unchanged', () => {
  const r = assembleResult(exec(), { result: '{"a":1}', resultKind: 'json', resultChars: 7, truncated: false }, false);
  assert.equal(r.json.result, '{"a":1}');
  assert.equal(r.json.resultKind, 'json');
  assert.equal(r.json.truncated, false);
  assert.equal(r.json.resultChars, undefined);
});

// Pins: assembly passes the kind through and leaves the text unchanged.
test('resultKind rides in the metadata block and the JSON view when a value was returned', async (t) => {
  const rows = [
    ['text', 'a "b"\nc', 7],
    ['json', '{"a":1}', 7],
  ];
  for (const [kind, result, resultChars] of rows) {
    await t.test(kind, () => {
      const r = assembleResult(exec(), { result, resultKind: kind, resultChars, truncated: false }, false);
      assert.equal(r.json.resultKind, kind);
      assert.equal(r.text().meta.resultKind, kind);
      assert.equal(r.text().bodies[0], result);
      assert.equal(r.json.result, result);
    });
  }
});

// Pins: an empty-string return and no return differ only in content[0].
test('an empty-string return keeps resultKind text; no return has none', async (t) => {
  await t.test('empty string', () => {
    const r = assembleResult(exec(), { result: '', resultKind: 'text', resultChars: 0, truncated: false }, false);
    assert.equal(r.text().meta.resultKind, 'text');
    assert.equal(r.text().bodies[0], '');
  });
  await t.test('null result', () => {
    const r = assembleResult(exec(), { result: null, resultChars: 0, truncated: false }, false);
    assert.ok(!('resultKind' in r.text().meta));
    assert.equal(r.text().bodies[0], '');
  });
  await t.test('timeout, nothing delivered', () => {
    const r = assembleResult(exec({ code: 124, timedOut: true }), undefined, false);
    assert.ok(!('resultKind' in r.text().meta));
    assert.equal(r.text().bodies[0], '');
  });
});

test('logsTruncated covers both causes: a cap cut, and output a background process held open', () => {
  assert.equal(assembleResult(exec({ truncated: true }), { result: '1', resultChars: 1, truncated: false }, false).json.logsTruncated, true);
  const held = assembleResult(exec({ outputMayBeIncomplete: true }), { result: '1', resultChars: 1, truncated: false }, false);
  assert.equal(held.json.logsTruncated, true);
  assert.equal(held.json.truncated, false, 'the result itself was not cut');
  assert.equal(assembleResult(exec(), { result: '1', resultChars: 1, truncated: false }, false).json.logsTruncated, undefined);
});
