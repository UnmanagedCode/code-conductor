// The src/jsonDocument.ts contract: what a read and a save do with an absent, a
// valid, a damaged and an unreadable file, and how saves are serialised.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import nodeFs, { promises as fs } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { jsonDocument } from '../src/jsonDocument.ts';
import { mkdtemp } from './tmpRegistry.mjs';
import { rmrf } from './rmrf.mjs';

let dir;
let file;
beforeEach(async () => { dir = await mkdtemp('cc-json-doc-'); file = path.join(dir, 'doc.json'); });
afterEach(async () => { await rmrf(dir); });

const make = (cached) => jsonDocument({
  file: () => file,
  empty: () => ({ items: [] }),
  parse: raw => Array.isArray(raw?.items) ? { items: [...raw.items] } : null,
  serialize: doc => doc.items.length ? JSON.stringify(doc) : null,
  cached,
});
const add = item => d => { d.items.push(item); return item; };
const bytes = () => fs.readFile(file, 'utf8');
const asides = async () => (await fs.readdir(dir)).filter(n => n.startsWith('doc.json.corrupt-'));
const unreadable = e => e.statusCode === 503 && e.code === 'STORE_UNREADABLE' && /EISDIR/.test(e.message);
function warnings(t) {
  const out = [];
  t.mock.method(console, 'warn', (...a) => { out.push(a.map(String).join(' ')); });
  return out;
}

const DAMAGE = [
  ['bad JSON', '{"items": ["kept"'],
  ['another kind of document', '{"other": 1}'],
  ['an empty file', ''],
];

for (const cached of [true, false]) {
  const kind = cached ? 'cached' : 'uncached';

  test(`${kind}: an absent file reads as empty and a save creates it`, async (t) => {
    const warned = warnings(t);
    const doc = make(cached);
    assert.deepEqual(doc.read(), { items: [] });
    assert.deepEqual(await doc.mutate(add('a')), { result: 'a', changed: true });
    assert.deepEqual(JSON.parse(await bytes()), { items: ['a'] });
    assert.deepEqual(warned, []);
  });

  test(`${kind}: a valid file is read and a save builds on it`, async () => {
    await fs.writeFile(file, '{"items": ["a"]}');
    const doc = make(cached);
    assert.deepEqual(doc.read(), { items: ['a'] });
    await doc.mutate(add('b'));
    assert.deepEqual(doc.read(), { items: ['a', 'b'] });
    assert.deepEqual(JSON.parse(await bytes()), { items: ['a', 'b'] });
  });

  test(`${kind}: an unreadable file reads as empty, warns once, and recovers`, async (t) => {
    const warned = warnings(t);
    await fs.mkdir(file);
    const doc = make(cached);
    for (let i = 0; i < 3; i++) assert.deepEqual(doc.read(), { items: [] });
    assert.equal(warned.length, 1);
    assert.ok(warned[0].includes(file) && /EISDIR/.test(warned[0]), warned[0]);
    await fs.rmdir(file);
    await fs.writeFile(file, '{"items": ["back"]}');
    assert.deepEqual(doc.read(), { items: ['back'] });
  });

  test(`${kind}: a save over an unreadable file is refused and changes nothing`, async (t) => {
    warnings(t);
    await fs.mkdir(file);
    let called = false;
    await assert.rejects(make(cached).mutate(() => { called = true; }), unreadable);
    assert.equal(called, false);
    assert.ok((await fs.stat(file)).isDirectory());
    assert.deepEqual(await asides(), []);
  });

  test(`${kind}: a damaged file that cannot be moved aside refuses the save and stays`, async (t) => {
    warnings(t);
    t.mock.method(Date, 'now', () => 1234);
    await fs.mkdir(path.join(`${file}.corrupt-1234`, 'occupied'), { recursive: true });
    await fs.writeFile(file, '{"items"');
    const doc = make(cached);
    assert.deepEqual(doc.read(), { items: [] });
    await assert.rejects(doc.mutate(add('a')), e => e.code === 'STORE_UNREADABLE');
    assert.equal(await bytes(), '{"items"');
  });

  test(`${kind}: a refusing change and a change of nothing write nothing, and the next save runs`, async () => {
    const original = '{"items":   ["a"]}';
    await fs.writeFile(file, original);
    const doc = make(cached);
    await assert.rejects(doc.mutate(d => { d.items.push('x'); throw new Error('no'); }), /^Error: no$/);
    assert.deepEqual(await doc.mutate(() => 7), { result: 7, changed: false });
    assert.equal(await bytes(), original);
    assert.deepEqual(doc.read(), { items: ['a'] });
    await doc.mutate(add('b'));
    assert.deepEqual(JSON.parse(await bytes()), { items: ['a', 'b'] });
  });
}

for (const [damage, text] of DAMAGE) {
  test(`cached, ${damage}: the first read moves the file aside with its bytes and names both paths`, async (t) => {
    const warned = warnings(t);
    await fs.writeFile(file, text);
    const doc = make(true);
    assert.deepEqual(doc.read(), { items: [] });
    const [aside, ...more] = await asides();
    assert.deepEqual(more, []);
    assert.equal(await fs.readFile(path.join(dir, aside), 'utf8'), text);
    await assert.rejects(fs.access(file));
    assert.equal(warned.length, 1);
    assert.ok(warned[0].includes(`${file} `) && warned[0].includes(path.join(dir, aside)), warned[0]);
  });

  test(`uncached, ${damage}: reads give defaults, warn once and leave the file`, async (t) => {
    const warned = warnings(t);
    await fs.writeFile(file, text);
    const doc = make(false);
    for (let i = 0; i < 3; i++) assert.deepEqual(doc.read(), { items: [] });
    assert.equal(warned.length, 1);
    assert.ok(warned[0].includes(file), warned[0]);
    assert.equal(await bytes(), text);
    assert.deepEqual(await asides(), []);
  });

  test(`uncached, ${damage}: a save moves exactly one copy aside and writes the new document`, async (t) => {
    warnings(t);
    await fs.writeFile(file, text);
    await make(false).mutate(add('a'));
    const [aside, ...more] = await asides();
    assert.deepEqual(more, []);
    assert.equal(await fs.readFile(path.join(dir, aside), 'utf8'), text);
    assert.deepEqual(JSON.parse(await bytes()), { items: ['a'] });
  });

  test(`uncached, ${damage}: a refused or empty save leaves the file where it is`, async (t) => {
    warnings(t);
    await fs.writeFile(file, text);
    const doc = make(false);
    await assert.rejects(doc.mutate(() => { throw new Error('no'); }));
    assert.equal((await doc.mutate(() => {})).changed, false);
    assert.equal(await bytes(), text);
    assert.deepEqual(await asides(), []);
  });
}

test('uncached: a damaged read followed by a valid one gives the document, and new damage warns again', async (t) => {
  const warned = warnings(t);
  const doc = make(false);
  await fs.writeFile(file, '{');
  assert.deepEqual(doc.read(), { items: [] });
  await fs.writeFile(file, '{"items": ["a"]}');
  assert.deepEqual(doc.read(), { items: ['a'] });
  await fs.writeFile(file, '{');
  assert.deepEqual(doc.read(), { items: [] });
  assert.equal(warned.length, 2);
});

test('a failed write leaves the cached value', async () => {
  await fs.writeFile(file, '{"items": ["a"]}');
  const doc = make(true);
  assert.deepEqual(doc.read(), { items: ['a'] });
  await fs.rm(file);
  await fs.mkdir(path.join(file, 'occupied'), { recursive: true });
  await assert.rejects(doc.mutate(add('b')));
  assert.deepEqual(doc.read(), { items: ['a'] });
});

test('a document that serializes to null deletes the file', async () => {
  await fs.writeFile(file, '{"items": ["a"]}');
  const doc = make(false);
  assert.equal((await doc.mutate(d => { d.items.length = 0; })).changed, true);
  await assert.rejects(fs.access(file));
  assert.equal((await doc.mutate(() => {})).changed, false);
});

test('saves started together run in call order and all land', async () => {
  const doc = make(false);
  await Promise.all(['a', 'b', 'c'].map(item => doc.mutate(add(item))));
  assert.deepEqual(JSON.parse(await bytes()), { items: ['a', 'b', 'c'] });
});

test('a cached document follows the path: another file is read afresh', async () => {
  await fs.writeFile(file, '{"items": ["first"]}');
  const doc = make(true);
  assert.deepEqual(doc.read(), { items: ['first'] });
  file = path.join(dir, 'other.json');
  await fs.writeFile(file, '{"items": ["second"]}');
  assert.deepEqual(doc.read(), { items: ['second'] });
});

// Makes the next atomic write fail, after running `first`.
function failWrite(t, first = async () => {}) {
  const write = fs.writeFile.bind(fs);
  const mock = t.mock.method(fs, 'writeFile', async () => {
    mock.mock.restore();
    await first(write);
    throw Object.assign(new Error('ENOSPC: full'), { code: 'ENOSPC' });
  });
}

test('uncached: a failed save over a damaged file never overwrites one that appeared meanwhile', async (t) => {
  const warned = warnings(t);
  await fs.writeFile(file, '{');
  failWrite(t, write => write(file, '{"items": ["theirs"]}'));
  await assert.rejects(make(false).mutate(add('a')), { code: 'ENOSPC' });
  assert.equal(await bytes(), '{"items": ["theirs"]}');
  const [aside, ...more] = await asides();
  assert.deepEqual(more, []);
  assert.equal(await fs.readFile(path.join(dir, aside), 'utf8'), '{');
  assert.ok(warned.at(-1).includes(path.join(dir, aside)), warned.at(-1));
});

test('uncached: a damaged file is put back where hard links are unavailable', async (t) => {
  warnings(t);
  await fs.writeFile(file, '{');
  failWrite(t);
  const link = t.mock.method(nodeFs, 'linkSync', () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); });
  syncBuiltinESMExports();
  try {
    await assert.rejects(make(false).mutate(add('a')), { code: 'ENOSPC' });
    assert.equal(link.mock.callCount(), 1);
  } finally {
    link.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await bytes(), '{');
  assert.deepEqual(await asides(), []);
});
