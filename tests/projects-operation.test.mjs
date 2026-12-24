// projectsOperation (src/projectsChanged.ts) turns an operation's writes into
// one `projects` signal when the outermost operation ends, whether it returns
// or throws, and none when it wrote nothing; a created project signals only
// once it is whole.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { freshProjectsRoot, rmrf } from './helpers.mjs';
import { markProjectsChanged, onProjectsChanged, projectsOperation } from '../src/projectsChanged.ts';
import { createProject } from '../src/projects.ts';

let signals = 0;
/** Runs inside the listener, so it sees the state at the moment of the signal. */
let atSignal = null;
let named = [];
onProjectsChanged((projects) => { signals++; named = [...projects].sort(); atSignal?.(); });

const { home, projectsRoot } = await freshProjectsRoot();
after(async () => { await rmrf(home); });

test('a write outside any operation signals at once', () => {
  const before = signals;
  markProjectsChanged('a');
  assert.equal(signals - before, 1);
  assert.deepEqual(named, ['a']);
  markProjectsChanged();
  assert.equal(signals - before, 2);
  assert.deepEqual(named, [], 'a change to no project\'s facts names none');
});

// PINS: one signal carries every project its operation changed, nested ones
// included, and nothing from an operation running beside it.
test('an operation signals the names of all the projects it changed, each once', async () => {
  const seen = [];
  atSignal = () => { seen.push(named); };
  let release;
  const gate = new Promise((r) => { release = r; });
  try {
    const slow = projectsOperation(async () => { markProjectsChanged('slow'); await gate; });
    await projectsOperation(async () => {
      markProjectsChanged('b');
      await projectsOperation(async () => { markProjectsChanged('a'); markProjectsChanged('b'); });
      markProjectsChanged();
    });
    release();
    await slow;
  } finally { atSignal = null; }
  assert.deepEqual(seen, [['a', 'b'], ['slow']]);
});

test('nested operations signal once, when the outermost ends', async () => {
  const before = signals;
  await projectsOperation(async () => {
    markProjectsChanged();
    await projectsOperation(async () => { markProjectsChanged(); });
    assert.equal(signals - before, 0, 'nothing before the outermost operation ends');
  });
  assert.equal(signals - before, 1);
});

test('an operation that throws after a write signals once; one that throws or returns before any write signals none', async () => {
  let before = signals;
  await assert.rejects(projectsOperation(async () => { markProjectsChanged(); throw new Error('after the write'); }), /after the write/);
  assert.equal(signals - before, 1, 'a write that landed before the throw');
  before = signals;
  await assert.rejects(projectsOperation(async () => { throw new Error('refused'); }), /refused/);
  assert.equal(await projectsOperation(async () => 'no-op'), 'no-op');
  assert.equal(signals - before, 0, 'a refusal and a no-op');
});

test('a created project signals once, after its repository and CLAUDE.md exist', async () => {
  const seen = [];
  const dir = path.join(projectsRoot, 'whole');
  atSignal = () => { seen.push([existsSync(path.join(dir, '.git')), existsSync(path.join(dir, 'CLAUDE.md'))]); };
  try {
    const created = await createProject('whole');
    assert.equal(created.path, dir);
  } finally {
    atSignal = null;
  }
  assert.deepEqual(seen, [[true, true]]);
});
