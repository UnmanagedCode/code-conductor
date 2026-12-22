// The JSON stores that hold what the user saved: settings.json, the convention
// stores and workspaces.json. A save must not lose what the file held, whether
// the file is damaged or a second save is running. Public store APIs only.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { freshProjectsRoot, rmrf } from './helpers.mjs';
import {
  getTtsEnabled, setTtsEnabled, setDebugByDefault, updateSystem, removeSystem,
} from '../src/appSettings.ts';
import * as conductor from '../src/conductorConventions.ts';
import * as workspace from '../src/workspaceConventions.ts';
import * as project from '../src/projectConventions.ts';
import { addWorkspace, orchStoreRoot } from '../src/projects.ts';

let home;
beforeEach(async () => { ({ home } = await freshProjectsRoot()); });
afterEach(async () => { await rmrf(home); });

const storeFile = (...parts) => path.join(orchStoreRoot(), ...parts);
const settingsFile = () => storeFile('settings.json');
const conventionsFile = (scope) => storeFile('conventions', `${scope}.json`);
const workspacesFile = () => storeFile('workspaces.json');

async function writeStore(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}
const readDoc = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));

// Whether any file beside `file` (itself included) holds exactly `text`.
async function keptSomewhere(file, text) {
  const dir = path.dirname(file);
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (await fs.readFile(path.join(dir, entry.name), 'utf8') === text) return true;
  }
  return false;
}

const custom = (slug) => ({ slug, name: slug, description: `about ${slug}`, body: `## ${slug}` });

const scopes = [
  ['conductor', conductor],
  ['workspace', workspace],
  ['project', project],
];

const stores = [
  {
    store: 'settings',
    file: settingsFile,
    damaged: '{"tts": {"voice": "kept-voice"',
    save: () => setTtsEnabled(true),
    both: () => Promise.all([setTtsEnabled(true), setDebugByDefault(true)]),
    assertBoth: (doc) => {
      assert.equal(doc.tts?.enabled, true);
      assert.equal(doc.spawn?.debugByDefault, true);
    },
  },
  ...scopes.map(([scope, api]) => ({
    store: `${scope} conventions`,
    file: () => conventionsFile(scope),
    damaged: '{"rules": [{"slug": "kept-rule"',
    save: () => api.addCustomConvention(custom('later-rule')),
    seed: async () => {
      await api.addCustomConvention(custom('c1'));
      await api.addCustomConvention(custom('c2'));
    },
    both: () => Promise.all([
      api.updateCustomConvention('c1', { name: 'one' }),
      api.updateCustomConvention('c2', { name: 'two' }),
    ]),
    assertBoth: (doc) => assert.deepEqual(
      doc.rules.map(r => [r.slug, r.name]), [['c1', 'one'], ['c2', 'two']]),
  })),
  {
    store: 'workspaces',
    file: workspacesFile,
    damaged: '{"workspaces": ["kept-workspace"',
    save: () => addWorkspace('b'),
    both: () => Promise.all([addWorkspace('a'), addWorkspace('b')]),
    assertBoth: (doc) => assert.deepEqual(doc.workspaces, ['a', 'b']),
  },
];

for (const s of stores) {
  test(`${s.store}: a save over a damaged file keeps the damaged bytes`, async () => {
    await writeStore(s.file(), s.damaged);
    await s.save();
    assert.ok(await keptSomewhere(s.file(), s.damaged), 'the damaged file was overwritten');
  });

  test(`${s.store}: two saves at once both land`, async () => {
    await s.seed?.();
    await s.both();
    s.assertBoth(await readDoc(s.file()));
  });
}

const refused = (e) => e.statusCode === 503 && e.code === 'STORE_UNREADABLE';

// Runs `fn` with console.warn collected.
async function warnings(t, fn) {
  const out = [];
  const mock = t.mock.method(console, 'warn', (...a) => { out.push(a.map(String).join(' ')); });
  try { await fn(); }
  finally { mock.mock.restore(); }
  return out;
}

test('settings: an unreadable file gives defaults, refuses saves and is read again once fixed', async (t) => {
  await fs.mkdir(settingsFile(), { recursive: true });
  const warned = await warnings(t, async () => {
    assert.equal(getTtsEnabled(), false);
    await assert.rejects(setTtsEnabled(true), refused);
  });
  assert.ok(warned.some(w => w.includes(settingsFile())), JSON.stringify(warned));
  await fs.rmdir(settingsFile());
  await writeStore(settingsFile(), '{"tts": {"enabled": true}}');
  assert.equal(getTtsEnabled(), true);
});

test('settings: an unreadable file refuses a system edit and removal instead of answering "not found"', async (t) => {
  await fs.mkdir(settingsFile(), { recursive: true });
  await warnings(t, async () => {
    await assert.rejects(updateSystem('box', { label: 'x' }), refused);
    await assert.rejects(removeSystem('box'), refused);
  });
});

test('settings: the file has no trailing newline', async () => {
  await setTtsEnabled(true);
  assert.equal((await fs.readFile(settingsFile(), 'utf8')).endsWith('\n'), false);
});
