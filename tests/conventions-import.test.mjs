// withConventionsImport (src/conventionsImport.ts): the bytes
// the import writers put in a given CLAUDE.md or CLAUDE.local.md, or null for no write.
// The update-time classifier relies on it being exactly the writer's content.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { withConventionsImport, ensureClaudeMdImport, ensureProjectConventionsImport } from '../src/conventionsImport.ts';
import { localSystem } from '../src/systems/registry.ts';
import { mkdtemp } from './tmpRegistry.mjs';

const read = (p) => fs.readFile(p, 'utf8');
const exists = (p) => fs.access(p).then(() => true, () => false);

test('withConventionsImport(): the writer\'s content per CLAUDE.md state', async (t) => {
  const rows = [
    ['absent -> the import alone', null, '@CONVENTIONS.md\n'],
    ['not imported -> the import prepended to every byte', '# Notes\nsee CONVENTIONS.md\n', '@CONVENTIONS.md\n# Notes\nsee CONVENTIONS.md\n'],
    ['empty -> the import prepended', '', '@CONVENTIONS.md\n'],
    ['imported -> no write', '# Notes\n@CONVENTIONS.md\n', null],
    ['imported on an indented line -> no write', '  @CONVENTIONS.md  \n', null],
  ];
  for (const [title, input, expected] of rows) {
    await t.test(title, () => assert.equal(withConventionsImport(input), expected));
  }
});

test('withConventionsImport(): CRLF input gets a CRLF import line; an existing CRLF import is no write', () => {
  assert.equal(withConventionsImport('# Notes\r\nbody\r\n'), '@CONVENTIONS.md\r\n# Notes\r\nbody\r\n');
  assert.equal(withConventionsImport('# Notes\r\n@CONVENTIONS.md\r\n'), null);
});

// INVARIANT (regeneration rules 1-2): a project's import lives in the tracked
// CLAUDE.md when it is already there, and otherwise in the untracked
// CLAUDE.local.md — the tracked file is never written.
test('ensureProjectConventionsImport: CLAUDE.md already imports -> nothing written, no CLAUDE.local.md', async () => {
  const dir = await mkdtemp('cc-imp-a-');
  await fs.writeFile(path.join(dir, 'CLAUDE.md'), '# mine\n@CONVENTIONS.md\n');
  await ensureProjectConventionsImport(localSystem(), dir);
  assert.equal(await read(path.join(dir, 'CLAUDE.md')), '# mine\n@CONVENTIONS.md\n');
  assert.equal(await exists(path.join(dir, 'CLAUDE.local.md')), false);
});

test('ensureProjectConventionsImport: CLAUDE.md lacks it -> CLAUDE.local.md carries the import, CLAUDE.md is byte-unchanged', async () => {
  const dir = await mkdtemp('cc-imp-b-');
  await fs.writeFile(path.join(dir, 'CLAUDE.md'), '# mine\n');
  await ensureProjectConventionsImport(localSystem(), dir);
  assert.equal(await read(path.join(dir, 'CLAUDE.md')), '# mine\n');
  assert.equal(await read(path.join(dir, 'CLAUDE.local.md')), '@CONVENTIONS.md\n');
});

test('ensureProjectConventionsImport: no CLAUDE.md -> it stays absent', async () => {
  const dir = await mkdtemp('cc-imp-c-');
  await ensureProjectConventionsImport(localSystem(), dir);
  assert.equal(await exists(path.join(dir, 'CLAUDE.md')), false);
  assert.equal(await read(path.join(dir, 'CLAUDE.local.md')), '@CONVENTIONS.md\n');
});

test('ensureProjectConventionsImport: an existing CRLF CLAUDE.local.md gets a CRLF line prepended, every byte kept', async () => {
  const dir = await mkdtemp('cc-imp-d-');
  await fs.writeFile(path.join(dir, 'CLAUDE.local.md'), '# local\r\nbody\r\n');
  await ensureProjectConventionsImport(localSystem(), dir);
  assert.equal(await read(path.join(dir, 'CLAUDE.local.md')), '@CONVENTIONS.md\r\n# local\r\nbody\r\n');
});

test('ensureProjectConventionsImport: the line already in CLAUDE.local.md -> no write (mtime kept)', async () => {
  const dir = await mkdtemp('cc-imp-e-');
  const local = path.join(dir, 'CLAUDE.local.md');
  await fs.writeFile(local, '@CONVENTIONS.md\n# x\n');
  const old = new Date(2020, 0, 1);
  await fs.utimes(local, old, old);
  await ensureProjectConventionsImport(localSystem(), dir);
  assert.equal((await fs.stat(local)).mtimeMs, old.getTime());
  assert.equal(await read(local), '@CONVENTIONS.md\n# x\n');
});

// INVARIANT: `.conduct` keeps the CLAUDE.md channel.
test('ensureClaudeMdImport writes CLAUDE.md and never CLAUDE.local.md', async () => {
  const dir = await mkdtemp('cc-imp-f-');
  await ensureClaudeMdImport(localSystem(), dir);
  assert.equal(await read(path.join(dir, 'CLAUDE.md')), '@CONVENTIONS.md\n');
  assert.equal(await exists(path.join(dir, 'CLAUDE.local.md')), false);
});
