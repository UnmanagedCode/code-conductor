// Structural gate: a JSON store cc owns goes through src/jsonDocument.ts, so
// every src/ file that names writeFileAtomic is listed here with its reason. A
// new file fails until it is listed; an entry that no longer names it fails too.
//
// Limit: it sees only writeFileAtomic. A store written with any plain `fs`
// write call passes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const ALLOWED = {
  'src/claudeShellEnv.ts': 'a generated shell file, not a store',
  'src/conduct.ts': 'generated conductor documents, not a store',
  'src/headless/lastRun.ts': 'one record of the last headless run, replaced whole',
  'src/instances/rewind.ts': 'CLI transcripts',
  'src/jsonDocument.ts': 'the shared JSON store writer',
  'src/plugins/store.ts': 'the plugin stores, with their own save chains',
  'src/projectRegistry.ts': 'project records (one call, writeProjectRecord), which has no lock or queue: two changes to one project at once can lose one',
  'src/projects.ts': 're-export',
  'src/sessionEdit.ts': 'CLI transcripts',
  'src/sessionPrune.ts': 'CLI transcripts',
  'src/sessionStore.ts': 'sessions.json, with its own lock and backup',
  'src/systems/localSystem.ts': 'the definition',
  'src/worktrees.ts': 'worktree records',
};

const stripComments = (src) => src
  .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, '')
  .replace(/(?<![:'"`])\/\/.*$/gm, '');

async function sourceFiles(rel = 'src') {
  const out = [];
  for (const entry of await fs.readdir(path.join(ROOT, rel), { withFileTypes: true })) {
    const child = path.posix.join(rel, entry.name);
    if (entry.isDirectory()) out.push(...await sourceFiles(child));
    else if (entry.name.endsWith('.ts')) out.push(child);
  }
  return out;
}

const code = async (rel) => stripComments(await fs.readFile(path.join(ROOT, rel), 'utf8'));

test('only the listed src/ files name writeFileAtomic', async () => {
  const found = [];
  for (const rel of await sourceFiles()) {
    if (/\bwriteFileAtomic\b/.test(await code(rel))) found.push(rel);
  }
  assert.ok(found.includes('src/systems/localSystem.ts'), 'the scan is not seeing the source');
  assert.deepEqual(found.sort(), Object.keys(ALLOWED).sort(),
    'a JSON store goes through jsonDocument(); otherwise list the file with its reason');
});

test('the project registry writes atomically only for a project record', async () => {
  const calls = (await code('src/projectRegistry.ts')).match(/\bwriteFileAtomic\(/g) ?? [];
  assert.equal(calls.length, 1, 'workspaces.json goes through jsonDocument()');
});

test('a comment naming writeFileAtomic does not count, code does', () => {
  assert.doesNotMatch(stripComments('// writeFileAtomic\n  /* writeFileAtomic\n */\nx(); // writeFileAtomic'), /writeFileAtomic/);
  assert.match(stripComments("const u = 'http://h'; await writeFileAtomic(p, u);"), /writeFileAtomic/);
});
