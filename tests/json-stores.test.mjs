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
import {
  addWorkspace, listWorkspaces, removeWorkspace, renameWorkspace, setProjectWorkspace,
  registerProject, writeProjectMeta, orchStoreRoot,
} from '../src/projects.ts';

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

const customNames = async (api) => (await api.getCatalog()).filter(r => !r.builtin).map(r => r.name);

for (const [scope, api] of scopes) {
  const file = () => conventionsFile(scope);
  const stored = '{"rules": [{"slug": "kept", "name": "kept", "description": "d", "body": "b"}]}';

  test(`${scope} conventions: an unreadable file reads as empty, refuses saves and is read again once fixed`, async (t) => {
    await fs.mkdir(file(), { recursive: true });
    const warned = await warnings(t, async () => {
      assert.deepEqual(await customNames(api), []);
      await assert.rejects(api.addCustomConvention(custom('new')), refused);
      await assert.rejects(api.updateCustomConvention('kept', { name: 'x' }), refused);
    });
    assert.ok(warned.some(w => w.includes(file())), JSON.stringify(warned));
    await fs.rmdir(file());
    await writeStore(file(), stored);
    assert.deepEqual(await customNames(api), ['kept']);
  });

  test(`${scope} conventions: a damaged file stays in place through reads and is read again once corrected`, async (t) => {
    const damaged = stored.slice(0, -1);
    await writeStore(file(), damaged);
    await warnings(t, async () => { assert.deepEqual(await customNames(api), []); });
    assert.equal(await fs.readFile(file(), 'utf8'), damaged);
    await fs.writeFile(file(), stored);
    assert.deepEqual(await customNames(api), ['kept']);
  });
}

for (const [scope, api] of scopes.filter(([, api]) => api.setSelection)) {
  test(`${scope} conventions: a selection save and a custom save at once both land`, async () => {
    await Promise.all([api.setSelection([]), api.addCustomConvention(custom('added'))]);
    const doc = await readDoc(conventionsFile(scope));
    assert.deepEqual(doc.rules?.map(r => r.slug), ['added']);
    assert.ok(doc.disabled?.length > 0, 'the selection was lost');
  });
}

// A registered local project assigned to `workspace`, with its record's path.
async function member(name, workspaceName) {
  const tree = path.join(home, name);
  await fs.mkdir(tree, { recursive: true });
  await registerProject(name, { kind: 'local', path: await fs.realpath(tree) });
  await writeProjectMeta(name, { workspace: workspaceName });
  return storeFile('projects', name, 'project.json');
}

test('workspaces: an unreadable registry reads as empty, refuses saves and is read again once fixed', async (t) => {
  await fs.mkdir(workspacesFile(), { recursive: true });
  const warned = await warnings(t, async () => {
    assert.deepEqual(await listWorkspaces(), []);
    await assert.rejects(addWorkspace('new'), refused);
  });
  assert.ok(warned.some(w => w.includes(workspacesFile())), JSON.stringify(warned));
  await fs.rmdir(workspacesFile());
  await writeStore(workspacesFile(), '{"workspaces": ["kept"]}');
  assert.deepEqual(await listWorkspaces(), ['kept']);
});

test('workspaces: a damaged registry stays in place through reads and is read again once corrected', async (t) => {
  const damaged = '{"workspaces": ["kept"]';
  await writeStore(workspacesFile(), damaged);
  await warnings(t, async () => { assert.deepEqual(await listWorkspaces(), []); });
  assert.equal(await fs.readFile(workspacesFile(), 'utf8'), damaged);
  await fs.writeFile(workspacesFile(), '{"workspaces": ["kept"]}');
  assert.deepEqual(await listWorkspaces(), ['kept']);
});

test('workspaces: an unreadable registry refuses remove and rename before any member record changes', async (t) => {
  const record = await member('p', 'old');
  const before = await fs.readFile(record, 'utf8');
  await fs.mkdir(workspacesFile(), { recursive: true });
  await warnings(t, async () => {
    await assert.rejects(removeWorkspace('old'), refused);
    assert.equal(await fs.readFile(record, 'utf8'), before);
    await assert.rejects(renameWorkspace('old', 'new'), refused);
    assert.equal(await fs.readFile(record, 'utf8'), before);
  });
});

test('workspaces: assigning a project over an unreadable registry succeeds and warns', async (t) => {
  await member('p', 'old');
  await fs.mkdir(workspacesFile(), { recursive: true });
  const warned = await warnings(t, async () => {
    assert.deepEqual(await setProjectWorkspace('p', 'next'), { name: 'p', workspace: 'next' });
  });
  assert.ok(warned.some(w => /'p'.*'next'.*STORE_UNREADABLE|'p'.*'next'.*cannot be read/.test(w)), JSON.stringify(warned));
});

test('workspaces: a failed save over a damaged registry leaves it under its own name', async (t) => {
  const damaged = '{"workspaces": ["kept"]';
  await writeStore(workspacesFile(), damaged);
  const warned = await warnings(t, async () => {
    assert.deepEqual(await listWorkspaces(), []);
    const full = t.mock.method(fs, 'writeFile', async () => { throw Object.assign(new Error('ENOSPC: full'), { code: 'ENOSPC' }); });
    try { await assert.rejects(addWorkspace('new'), { code: 'ENOSPC' }); }
    finally { full.mock.restore(); }
    assert.equal(await fs.readFile(workspacesFile(), 'utf8'), damaged);
    assert.deepEqual((await fs.readdir(orchStoreRoot())).filter(n => n.includes('.corrupt-')), []);
  });
  const again = await warnings(t, async () => { await listWorkspaces(); });
  assert.ok(again.some(w => w.includes(workspacesFile())), JSON.stringify({ warned, again }));
});
