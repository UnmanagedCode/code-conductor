// Structural gate: an MCP tool sends to a worker only through
// src/mcp/workerSend.ts, which owns the refusals and the ownership record. No
// other file under src/mcp/ calls the send or ownership methods.
//
// Limit: it sees only a method call spelled `.name(` or `.name?.(`, with any
// whitespace before the parenthesis — a destructured or computed call passes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OWNER = 'src/mcp/workerSend.ts';
const SEND_CALL = /\.(noteDispatch|prompt|promptOrQueueSteer|queueSteerAfterStop)\s*(?:\?\.\s*)?\(/;

const stripComments = (src) => src
  .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, '')
  .replace(/(?<![:'"`])\/\/.*$/gm, '');

async function sourceFiles(rel) {
  const out = [];
  for (const entry of await fs.readdir(path.join(ROOT, rel), { withFileTypes: true })) {
    const child = path.posix.join(rel, entry.name);
    if (entry.isDirectory()) out.push(...await sourceFiles(child));
    else if (entry.name.endsWith('.ts')) out.push(child);
  }
  return out;
}

test('only workerSend.ts sends to a worker from src/mcp/', async () => {
  const found = [];
  for (const rel of await sourceFiles('src/mcp')) {
    const code = stripComments(await fs.readFile(path.join(ROOT, rel), 'utf8'));
    if (SEND_CALL.test(code)) found.push(rel);
  }
  assert.ok(found.includes(OWNER), 'the scan is not seeing the sends in workerSend.ts');
  assert.deepEqual(found, [OWNER]);
});

test('an optional call or whitespace before the parenthesis still counts', () => {
  for (const name of ['noteDispatch', 'prompt', 'promptOrQueueSteer', 'queueSteerAfterStop']) {
    for (const tail of ['(', '?.(', ' (', '\n  (', ' ?. (', '\n  ?.(']) {
      const planted = `await inst.${name}${tail}text);`;
      assert.match(planted, SEND_CALL, JSON.stringify(planted));
    }
  }
});
