// readAgentNames: a session's SendMessage name from the CLI's registry, only
// when the file provably belongs to the running process. A wrong name messages
// the wrong session, so every doubt is "no entry".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { readAgentNames } from '../src/cliSessionRegistry.ts';
import { mkdtemp } from './tmpRegistry.mjs';

const SID = 'aaaa1111-0000-4000-8000-000000000001';
const OTHER_SID = 'aaaa1111-0000-4000-8000-000000000002';

// pid → ppid. 100 is cc's recorded pid; 101 its child, 102 its grandchild, 103 a
// second child; 200 is unrelated.
const TREE = { 100: 1, 101: 100, 102: 101, 103: 100, 200: 1 };
const startOf = (pid) => `start-${pid}`;
const procStatFrom = (tree) => (pid) =>
  pid in tree ? { ppid: tree[pid], starttime: startOf(pid), state: 'S' } : null;
const procStat = procStatFrom(TREE);

const session = (over = {}) => ({ id: 'i1', pid: 100, backingSessionId: SID, ...over });
const entry = (pid, over = {}) => ({
  pid, procStart: startOf(pid), sessionId: SID, name: `agent-${pid}`, messagingSocketPath: `/s/${pid}.sock`, ...over,
});

async function registry(entries) {
  const dir = await mkdtemp('cli-reg-');
  for (const e of entries) await fsp.writeFile(path.join(dir, `${e.pid}.json`), JSON.stringify(e));
  return dir;
}
const read = async (entries, sessions = [session()], opts = {}) =>
  Object.fromEntries(await readAgentNames(sessions, { dir: await registry(entries), procStat, ...opts }));

test('the file of cc\'s own pid names the session verbatim', async () => {
  assert.deepEqual(await read([entry(100, { name: 'conduct-06 é' })]), { i1: 'conduct-06 é' });
});

test('a file under a child or grandchild of cc\'s pid is found', async () => {
  assert.deepEqual(await read([entry(101)]), { i1: 'agent-101' });
  assert.deepEqual(await read([entry(102)]), { i1: 'agent-102' });
});

test('a dead pid\'s leftover file never wins, in either directory order', async () => {
  const live = entry(100);
  const dead = entry(999);
  for (const order of [[live, dead], [dead, live]]) {
    const dir = await registry(order);
    const list = fsp.readdir;
    fsp.readdir = async () => order.map(e => `${e.pid}.json`);
    try {
      assert.deepEqual(Object.fromEntries(await readAgentNames([session()], { dir, procStat })), { i1: 'agent-100' });
    } finally { fsp.readdir = list; }
  }
  assert.deepEqual(await read([dead]), {});
});

test('a zombie\'s file names nothing', async () => {
  const zombie = (pid) => ({ ...procStat(pid), state: 'Z' });
  assert.deepEqual(await read([entry(100)], [session()], { procStat: zombie }), {});
});

test('a reused pid (same sessionId, different procStart) names nothing', async () => {
  assert.deepEqual(await read([entry(100, { procStart: 'earlier' })]), {});
});

test('a verified process outside cc\'s pid names nothing', async () => {
  assert.deepEqual(await read([entry(200)]), {});
});

test('the nearer of two processes wins; two at one depth name nothing', async () => {
  assert.deepEqual(await read([entry(102), entry(101)]), { i1: 'agent-101' });
  assert.deepEqual(await read([entry(101), entry(103)]), {});
  assert.deepEqual(await read([entry(101), entry(103), entry(100)]), { i1: 'agent-100' });
});

test('a file for another session under cc\'s pid names nothing', async () => {
  assert.deepEqual(await read([entry(100, { sessionId: OTHER_SID })]), {});
});

test('a file with no messaging socket names nothing', async () => {
  for (const messagingSocketPath of [undefined, '', 7]) {
    assert.deepEqual(await read([entry(100, { messagingSocketPath })]), {});
  }
});

test('a bad file names nothing and does not cost a healthy session its name', async () => {
  const healthy = session({ id: 'i2', pid: 200, backingSessionId: OTHER_SID });
  const bad = {
    'invalid JSON': '{"pid":100,',
    'null': 'null',
    'an array': JSON.stringify([entry(100)]),
    'a numeric name': JSON.stringify(entry(100, { name: 7 })),
    'an empty name': JSON.stringify(entry(100, { name: '' })),
    'a control character': JSON.stringify(entry(100, { name: 'a\nagentName b' })),
    'another body pid': JSON.stringify(entry(100, { pid: 101 })),
  };
  for (const [label, body] of Object.entries(bad)) {
    const dir = await registry([entry(200, { sessionId: OTHER_SID })]);
    await fsp.writeFile(path.join(dir, '100.json'), body);
    const names = await readAgentNames([session(), healthy], { dir, procStat });
    assert.deepEqual(Object.fromEntries(names), { i2: 'agent-200' }, label);
  }
});

test('a missing or unreadable directory yields an empty map', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const dir = await mkdtemp('cli-reg-');
  assert.equal((await readAgentNames([session()], { dir: path.join(dir, 'absent'), procStat })).size, 0);
  assert.equal(warn.mock.callCount(), 0, 'absence is ordinary');
  const file = path.join(dir, 'file');
  await fsp.writeFile(file, '');
  assert.equal((await readAgentNames([session()], { dir: file, procStat })).size, 0);
  assert.equal(warn.mock.callCount(), 1);
});

test('with no /proc every session is unnamed', async () => {
  assert.deepEqual(await read([entry(100)], [session()], { procStat: () => null }), {});
});

test('sessions without a pid or backing id do not touch the disk', async (t) => {
  const list = t.mock.method(fsp, 'readdir');
  const names = await readAgentNames([session({ pid: null }), session({ backingSessionId: null })], { procStat });
  assert.equal(names.size, 0);
  assert.equal(list.mock.callCount(), 0);
});

test('no key file is opened, nor any file of an unrelated pid', async (t) => {
  const dir = await registry([entry(100), entry(200)]);
  await fsp.writeFile(path.join(dir, '100.abc123.key'), 'secret');
  const opened = [];
  const { readFile, open } = fsp;
  t.mock.method(fsp, 'readFile', (p, ...a) => { opened.push(String(p)); return readFile(p, ...a); });
  t.mock.method(fsp, 'open', (p, ...a) => { opened.push(String(p)); return open(p, ...a); });
  const names = await readAgentNames([session()], { dir, procStat });
  assert.deepEqual(Object.fromEntries(names), { i1: 'agent-100' });
  assert.deepEqual(opened, [path.join(dir, '100.json')]);
});
