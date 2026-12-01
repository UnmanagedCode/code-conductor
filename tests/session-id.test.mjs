// Embedding: one session-id rule for the server's path guard and the host-message validator (shared/sessionId.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { isSessionId } = await import(pathToFileURL(path.join(__dirname, '..', 'shared', 'sessionId.ts')).href);
const server = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'identifiers.ts')).href);

test('isSessionId accepts the id alphabet and refuses everything else', () => {
  for (const ok of ['abc', 'A-b_9', '0d9f8c2e-1111-4222-8333-444455556666']) assert.equal(isSessionId(ok), true, ok);
  for (const bad of ['', '../x', 'a/b', 'a.b', 'a b', 'a\\b', 'a\n', null, undefined, 5, {}]) assert.equal(isSessionId(bad), false, String(bad));
});

test('the server guard is the shared rule', () => {
  assert.ok(server.isSessionId === isSessionId);
});
