// The name a cc has until its user gives it one (src/servers/defaultName.ts), and what docker passes for it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { defaultCcName } from '../src/servers/defaultName.ts';
import { SERVER_NAME_MAX } from '../shared/servers.ts';

test('the given name wins over the computer name, tidied as a typed one is', () => {
  assert.equal(defaultCcName('  My \t box ', 'studio'), 'My box');
  assert.equal(defaultCcName('localhost', 'studio'), 'localhost', 'a given name is taken as it is');
});

test('without a given name it is the computer name, without its domain', () => {
  assert.equal(defaultCcName('', 'studio'), 'studio');
  assert.equal(defaultCcName(' ', 'studio.example.test'), 'studio');
});

test('a computer name that says nothing gives a fixed name instead', () => {
  for (const hostname of ['', 'localhost', 'LOCALHOST', 'localhost.localdomain', '.local']) {
    assert.equal(defaultCcName('', hostname), 'Code Conductor', JSON.stringify(hostname));
  }
});

test('an overlong name is cut to what a typed one may have', () => {
  const long = 'x'.repeat(SERVER_NAME_MAX + 20);
  assert.equal(defaultCcName(long, 'studio'), 'x'.repeat(SERVER_NAME_MAX));
  assert.equal(defaultCcName('', long), 'x'.repeat(SERVER_NAME_MAX));
  assert.equal(defaultCcName(`${'x'.repeat(SERVER_NAME_MAX - 1)} y`, ''), 'x'.repeat(SERVER_NAME_MAX - 1), 'no space is left at the cut');
});

// Invariant: in docker the computer name is a container id that changes on every recreate, so it is never what a user sees.
test('compose.yaml passes CC_HOSTNAME as the default name, else the compose project name', () => {
  const compose = fs.readFileSync(new URL('../docker/compose.yaml', import.meta.url), 'utf8');
  const lines = compose.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('CC_DEFAULT_NAME:'));
  assert.deepEqual(lines, ['CC_DEFAULT_NAME: ${CC_HOSTNAME:-${COMPOSE_PROJECT_NAME:-code-conductor}}']);
});
