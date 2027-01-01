// The servers store (src/servers/store.ts): `<store>/servers.json` and
// `<store>/servers-dialin.json`, the field rules and refusals, what counts as
// the same address, the servers that dial in and their keys, this cc's own
// name, and the change signal.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { freshProjectsRoot, rmrf } from './helpers.mjs';
import {
  listServers, addServer, updateServer, removeServer, reorderServers, previewServerAddress,
  addDialInServer, renewServerKey, serverByKey, previewServer, ccName, setCcName, onServersChanged, _resetServersCacheForTest,
} from '../src/servers/store.ts';
import { orchStoreRoot } from '../src/projects.ts';
import { isServerId } from '../shared/servers.ts';

process.env.CC_DEFAULT_NAME = 'Workbench';

let home;
let signals = 0;
onServersChanged(() => { signals++; });
beforeEach(async () => { ({ home } = await freshProjectsRoot()); _resetServersCacheForTest(); signals = 0; });
afterEach(async () => { _resetServersCacheForTest(); await rmrf(home); });

const file = () => path.join(orchStoreRoot(), 'servers.json');
const reload = () => { _resetServersCacheForTest(); return listServers(); };
const refusal = (statusCode, code) => (e) => e.statusCode === statusCode && e.code === code;
const input = (over = {}) => ({ name: 'Studio', letters: 'ST', color: 'teal', url: 'http://studio:8787', ...over });

test('the list and its order survive a reload: add, change, reorder and remove', async () => {
  assert.deepEqual(listServers(), [], 'no file is an empty list');
  const a = await addServer(input({ login: { user: 'me', password: 'pw' } }));
  assert.ok(isServerId(a.id), a.id);
  const b = await addServer(input({ name: 'Laptop', letters: 'L', url: 'https://laptop' }));
  assert.deepEqual(reload(), [
    { id: a.id, name: 'Studio', letters: 'ST', color: 'teal', url: 'http://studio:8787', login: { user: 'me', password: 'pw' } },
    { id: b.id, name: 'Laptop', letters: 'L', color: 'teal', url: 'https://laptop', login: null },
  ]);
  await reorderServers([b.id, a.id]);
  assert.deepEqual(reload().map(s => s.id), [b.id, a.id]);
  await updateServer(a.id, { name: 'Attic', url: 'http://attic:9000' });
  assert.deepEqual(reload()[1], { id: a.id, name: 'Attic', letters: 'ST', color: 'teal', url: 'http://attic:9000', login: { user: 'me', password: 'pw' } },
    'the id outlives a changed address');
  await removeServer(b.id);
  assert.deepEqual(reload().map(s => s.id), [a.id]);
});

test('two ports on one host are two servers, and names need not be unique', async () => {
  await addServer(input({ url: 'http://studio:8787' }));
  await addServer(input({ url: 'http://studio:8788' }));
  assert.deepEqual(listServers().map(s => s.url), ['http://studio:8787', 'http://studio:8788']);
});

test('the same address in another spelling is refused: host case, default port, trailing slash', async () => {
  await addServer(input({ url: 'http://studio/cc' }));
  const b = await addServer(input({ url: 'http://other' }));
  for (const url of ['http://STUDIO/cc', 'http://studio:80/cc', 'http://studio/cc/', ' http://studio/cc// ']) {
    await assert.rejects(addServer(input({ url })), refusal(409, 'SERVER_URL_TAKEN'), url);
    await assert.rejects(updateServer(b.id, { url }), refusal(409, 'SERVER_URL_TAKEN'), url);
    assert.throws(() => previewServerAddress(null, { url }), refusal(409, 'SERVER_URL_TAKEN'), url);
  }
});

test('a server may be saved again under its own address', async () => {
  const a = await addServer(input());
  await updateServer(a.id, { url: 'http://STUDIO:8787/', name: 'Renamed' });
  assert.equal(listServers()[0].name, 'Renamed');
});

test('each field out of its rule is refused with its own code', async (t) => {
  const cases = [
    ['SERVER_NAME_INVALID', [{ name: '  ' }, { name: 'x'.repeat(41) }, { name: 7 }, { name: undefined }]],
    ['SERVER_LETTERS_INVALID', [{ letters: ' ' }, { letters: 'ABC' }, { letters: undefined }]],
    ['SERVER_COLOR_UNKNOWN', [{ color: 'mauve' }, { color: undefined }]],
    ['SERVER_URL_INVALID', [
      { url: undefined }, { url: 'studio:8787' }, { url: 'ftp://studio' }, { url: 'http://' }, { url: 'http://studio/?a=1' },
      { url: 'http://studio/?' }, { url: 'http://studio/#x' }, { url: 'http://me:hunter2@studio' }, { url: 'http://me@studio' },
    ]],
    ['SERVER_LOGIN_INVALID', [
      { login: 'me:pw' }, { login: {} }, { login: { user: '', password: 'x' } }, { login: { user: 'a:b', password: 'x' } },
      { login: { user: 'me' } }, { login: { user: 'me', password: 'a\r\nb' } }, { login: { user: 'm\u0000e', password: 'x' } },
    ]],
  ];
  for (const [code, bads] of cases) {
    for (const bad of bads) {
      await t.test(`${code} ${JSON.stringify(bad)}`, () => assert.rejects(addServer(input(bad)), refusal(400, code)));
    }
  }
});

test('a refused address is never quoted in the message, since it may hold a password', async () => {
  await assert.rejects(addServer(input({ url: 'http://me:hunter2@studio' })), (e) => !/hunter2|studio/.test(e.message));
});

test('names are trimmed with inner whitespace collapsed, and letters count code points', async () => {
  const s = await addServer(input({ name: '  My \t studio ', letters: ' 🦊🐻 ' }));
  assert.deepEqual([s.name, s.letters], ['My studio', '🦊🐻']);
});

test('a login is kept when omitted, replaced by a new one, and removed by null', async () => {
  const s = await addServer(input({ login: { user: 'me', password: 'one' } }));
  assert.deepEqual((await updateServer(s.id, { name: 'N' })).login, { user: 'me', password: 'one' });
  assert.deepEqual((await updateServer(s.id, { login: { user: 'me', password: 'two' } })).login, { user: 'me', password: 'two' });
  assert.equal((await updateServer(s.id, { login: null })).login, null);
});

test('an unknown id is refused by change, remove and preview, and an order that is no permutation is refused', async () => {
  const a = await addServer(input());
  await assert.rejects(updateServer('s_00000000', { name: 'x' }), refusal(404, 'SERVER_NOT_FOUND'));
  await assert.rejects(removeServer('s_00000000'), refusal(404, 'SERVER_NOT_FOUND'));
  assert.throws(() => previewServerAddress('s_00000000', {}), refusal(404, 'SERVER_NOT_FOUND'));
  for (const ids of [undefined, [], [a.id, a.id], ['s_00000000']]) {
    await assert.rejects(reorderServers(ids), refusal(400, 'SERVER_ORDER_MISMATCH'));
  }
});

test('an order that repeats one id in place of another is refused, and no server is lost', async () => {
  const a = await addServer(input());
  const b = await addServer(input({ url: 'http://b' }));
  for (const ids of [[a.id, a.id], [b.id, b.id], [a.id, 's_00000000']]) {
    await assert.rejects(reorderServers(ids), refusal(400, 'SERVER_ORDER_MISMATCH'), JSON.stringify(ids));
    assert.deepEqual(listServers(), [a, b]);
    assert.deepEqual(reload(), [a, b], 'nor on disk');
  }
});

test('one landed write signals once; a refused or no-op write signals nothing', async () => {
  const a = await addServer(input());
  assert.equal(signals, 1);
  await updateServer(a.id, { name: 'Studio' });
  await reorderServers([a.id]);
  await assert.rejects(addServer(input()));
  assert.equal(signals, 1);
  await updateServer(a.id, { name: 'Other' });
  assert.equal(signals, 2);
});

test('the own name survives a reload, tidied as a server name is, and leaves the list alone', async () => {
  const a = await addServer(input());
  assert.equal(ccName(), 'Workbench', 'the default until one is given');
  await setCcName('  My \t desk ');
  assert.deepEqual([reload(), ccName()], [[a], 'My desk']);
  await updateServer(a.id, { name: 'Attic' });
  reload();
  assert.equal(ccName(), 'My desk', 'a write of the list keeps it');
});

test('a blank own name goes back to the default, which the file never holds', async () => {
  await setCcName('Desk');
  await setCcName('  ');
  assert.equal(ccName(), 'Workbench');
  assert.deepEqual(JSON.parse(await fs.readFile(file(), 'utf8')), { version: 1, servers: [] });
});

test('a file without an own name loads its servers', async () => {
  await fs.mkdir(orchStoreRoot(), { recursive: true });
  const server = { id: 's_ab12cd34', ...input(), login: null };
  await fs.writeFile(file(), JSON.stringify({ version: 1, servers: [server] }));
  assert.deepEqual([reload(), ccName()], [[server], 'Workbench']);
});

test('an own name out of its rule is refused, and nothing is written', async () => {
  await setCcName('Desk');
  const before = await fs.readFile(file(), 'utf8');
  for (const bad of ['x'.repeat(41), 7, null, undefined]) {
    await assert.rejects(setCcName(bad), refusal(400, 'SERVER_NAME_INVALID'), JSON.stringify(bad));
  }
  assert.deepEqual([ccName(), await fs.readFile(file(), 'utf8'), signals], ['Desk', before, 1]);
});

test('an own name signals once when it changes, and not when it does not', async () => {
  await setCcName('');
  assert.equal(signals, 0, 'it had none');
  await setCcName('Desk');
  await setCcName(' Desk ');
  assert.equal(signals, 1);
  await setCcName('');
  assert.equal(signals, 2);
});

test('an unsubscribed listener hears no further change', async () => {
  let heard = 0;
  const off = onServersChanged(() => { heard++; });
  await addServer(input());
  off();
  await addServer(input({ url: 'http://b' }));
  assert.equal(heard, 1);
});

test('a file that is not a servers document is moved aside, never deleted', async () => {
  await fs.mkdir(orchStoreRoot(), { recursive: true });
  await fs.writeFile(file(), JSON.stringify({ version: 1, servers: [{ id: 'nope' }] }));
  assert.deepEqual(reload(), []);
  const aside = (await fs.readdir(orchStoreRoot())).filter(n => n.startsWith('servers.json.corrupt-'));
  assert.equal(aside.length, 1);
});

const dialInFile = () => path.join(orchStoreRoot(), 'servers-dialin.json');
const dialIn = (over = {}) => ({ name: 'Laptop', letters: 'LA', color: 'blue', ...over });
const exists = (f) => fs.access(f).then(() => true, () => false);

test('both kinds of server share one order through add, remove, reorder and reload', async () => {
  const a = await addServer(input());
  const { server: b } = await addDialInServer(dialIn());
  const c = await addServer(input({ url: 'http://c' }));
  const { server: d } = await addDialInServer(dialIn({ name: 'Phone' }));
  const ids = () => listServers().map(s => s.id);
  assert.deepEqual(ids(), [a.id, b.id, c.id, d.id], 'each added last');
  assert.deepEqual(reload(), [a, b, c, d]);
  await reorderServers([d.id, c.id, b.id, a.id]);
  assert.deepEqual(reload().map(s => s.id), [d.id, c.id, b.id, a.id]);
  await removeServer(c.id);
  await removeServer(d.id);
  assert.deepEqual(reload().map(s => s.id), [b.id, a.id]);
  await assert.rejects(reorderServers([a.id]), refusal(400, 'SERVER_ORDER_MISMATCH'), 'an order needs both kinds');
  await removeServer(b.id);
  assert.deepEqual(reload(), [a]);
  assert.equal(await exists(dialInFile()), false, 'no server that dials in: no file');
});

// Invariant: a cc that knows only servers.json reads, changes and saves it as if no server dialled in.
test('a server that dials in leaves servers.json as it is, and both lists survive that file being changed by an older cc', async () => {
  await setCcName('Desk');
  const a = await addServer(input({ login: { user: 'me', password: 'pw' } }));
  const b = await addServer(input({ url: 'http://b' }));
  const before = await fs.readFile(file(), 'utf8');
  const { server } = await addDialInServer(dialIn());
  await updateServer(server.id, { name: 'Renamed' });
  await renewServerKey(server.id);
  assert.equal(await fs.readFile(file(), 'utf8'), before);
  await reorderServers([server.id, b.id, a.id]);
  const text = JSON.parse(await fs.readFile(file(), 'utf8'));
  assert.deepEqual(text, { version: 1, name: 'Desk', servers: [b, a] }, 'the order of its own servers lands there too');
  // What an older cc saves: one of its servers gone and a new one added.
  const added = { ...a, id: 's_0lder000', url: 'http://added' };
  await fs.writeFile(file(), JSON.stringify({ ...text, servers: [a, added] }));
  assert.deepEqual(reload().map(s => s.id), [server.id, a.id, added.id], 'the gone one is ignored, the new one goes last');
});

test('a server that dials in takes the common changes, and keeps its key through them', async () => {
  const { server, key } = await addDialInServer(dialIn());
  assert.deepEqual([server.url, server.login], [null, null]);
  await updateServer(server.id, { name: ' My  laptop ', letters: 'ML', color: 'teal' });
  const [s] = reload();
  assert.deepEqual([s.name, s.letters, s.color, s.url], ['My laptop', 'ML', 'teal', null]);
  assert.equal(serverByKey(key).id, server.id);
  for (const bad of [{ name: '' }, { letters: 'ABC' }, { color: 'mauve' }]) await assert.rejects(addDialInServer(dialIn(bad)), (e) => e.statusCode === 400);
});

test('a key is known by its hash alone, is replaced by a new one, and goes with its server', async () => {
  const one = await addDialInServer(dialIn());
  const two = await addDialInServer(dialIn());
  assert.notEqual(one.key, two.key);
  assert.doesNotMatch(await fs.readFile(dialInFile(), 'utf8'), new RegExp(`${one.key}|${two.key}`));
  reload();
  assert.equal(serverByKey(one.key).id, one.server.id);
  assert.equal(serverByKey(two.key).id, two.server.id);
  const renewed = await renewServerKey(one.server.id);
  assert.equal(serverByKey(one.key), null, 'the old key');
  assert.equal(serverByKey(renewed).id, one.server.id);
  await removeServer(one.server.id);
  assert.equal(serverByKey(renewed), null);
  for (const bad of [undefined, null, '', 'cck_', one.server.keyHash, two.key.slice(0, -1)]) assert.equal(serverByKey(bad), null);
});

test("each kind refuses the other's fields, by change, preview and add", async () => {
  const a = await addServer(input());
  const { server: d } = await addDialInServer(dialIn());
  const fixed = refusal(409, 'SERVER_KIND_FIXED');
  for (const field of [{ url: 'http://x' }, { login: null }, { login: { user: 'u', password: 'p' } }]) {
    await assert.rejects(updateServer(d.id, field), fixed, JSON.stringify(field));
    assert.throws(() => previewServer(d.id, field), fixed);
    assert.throws(() => previewServerAddress(d.id, field), fixed);
    await assert.rejects(addDialInServer(dialIn(field)), fixed);
  }
  await assert.rejects(renewServerKey(a.id), fixed);
  await assert.rejects(renewServerKey('s_00000000'), refusal(404, 'SERVER_NOT_FOUND'));
  assert.deepEqual(reload(), [a, d]);
});

test('a write of both files signals once', async () => {
  const a = await addServer(input());
  const b = await addServer(input({ url: 'http://b' }));
  const { server: d } = await addDialInServer(dialIn());
  signals = 0;
  await reorderServers([d.id, b.id, a.id]);
  assert.equal(signals, 1);
});

test('a list that cannot be read refuses every change, so neither file is written over a list without its servers', async () => {
  const a = await addServer(input());
  const { server: d } = await addDialInServer(dialIn());
  const before = await fs.readFile(file(), 'utf8');
  await fs.rm(dialInFile());
  await fs.mkdir(dialInFile());
  reload();
  for (const change of [() => addServer(input({ url: 'http://x' })), () => reorderServers([a.id]), () => removeServer(d.id)]) {
    await assert.rejects(change(), refusal(503, 'STORE_UNREADABLE'));
  }
  assert.equal(await fs.readFile(file(), 'utf8'), before);
});

test('changes asked for together each see the list the one before left', async () => {
  const made = await Promise.all([addServer(input()), addDialInServer(dialIn()), addServer(input({ url: 'http://b' })), addDialInServer(dialIn())]);
  const ids = made.map(m => (m.server ?? m).id);
  assert.deepEqual(reload().map(s => s.id), ids);
  await Promise.all([removeServer(ids[0]), removeServer(ids[1])]);
  assert.deepEqual(reload().map(s => s.id), ids.slice(2));
});
