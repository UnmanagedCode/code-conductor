// The listing derivations on the wire, so every provider here is launched
// `--no-list-entries`: what only they have — the operands
// `find` is given, `readDirs`'s byte fence and its parser's refusals. What both implementations answer is compared in
// tests/systems-provider-parity.test.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseReadDirs } from '../src/systems/providerSystem.ts';
import { READ_DIRS_MAX_BYTES, READ_DIRS_MAX_ENTRIES } from '../src/systems/system.ts';
import { makeProviderSystem, providerArgv } from './referenceProviderHarness.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { rmrf } from './rmrf.mjs';

const RECORDER = fileURLToPath(new URL('./recordingProvider.mjs', import.meta.url));

// A provider whose PATH finds a `find` that records its arguments before running
// the real one, behind a recorder that counts the frames cc sends it.
async function withRecordedFind(fn) {
  const box = await fs.realpath(await mkdtemp('cc-findshim-'));
  const argsLog = path.join(box, 'find.log');
  const wireLog = path.join(box, 'wire.log');
  const real = execFileSync('sh', ['-c', 'command -v find'], { encoding: 'utf8' }).trim();
  await fs.writeFile(path.join(box, 'find'),
    `#!/bin/sh\n{ printf '%s\\037' "$@"; printf '\\036'; } >> '${argsLog}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const sys = makeProviderSystem([], { launch: { argv: [
    'env', `PATH=${box}:${process.env.PATH}`, 'node', RECORDER, '--log', wireLog, '--', ...providerArgv(['--no-list-entries']),
  ] } });
  const read = (f) => fs.readFile(f, 'utf8').catch((e) => { if (e.code === 'ENOENT') return ''; throw e; });
  // What one call sent: the argv of every `find` it ran, and its `exec` frames.
  const sent = async (call) => {
    await fs.rm(argsLog, { force: true });
    const execs = async () => (await read(wireLog)).split('\n').filter((l) => l.includes('\tc2p\texec:')).length;
    const before = await execs();
    const result = await call();
    const finds = (await read(argsLog)).split('\x1e').slice(0, -1).map((r) => r.split('\x1f').slice(0, -1));
    return { result, finds, execs: (await execs()) - before };
  };
  try {
    await sys.connect();
    return await fn(sys, sent);
  } finally {
    sys.dispose();
    await rmrf(box);
  }
}

// PINS: neither listing of `/` hands `find` an operand with a leading `//`, and
// both still name exactly what `/` holds.
test('a listing of / never gives find a leading //', async () => {
  await withRecordedFind(async (sys, sent) => {
    const want = (await fs.readdir('/')).sort();
    const one = await sent(() => sys.readDir('/'));
    const batch = await sent(() => sys.readDirs([{ path: '/' }]));
    for (const { finds } of [one, batch]) {
      assert.ok(finds.length > 0, 'the premise: the shim saw the find');
      assert.deepEqual(finds.map((a) => a[0]).filter((o) => o.startsWith('//')), []);
    }
    assert.deepEqual(one.result.map((e) => e.name).sort(), want);
    const [r] = batch.result;
    assert.equal(r.path, '/');
    assert.equal(r.status, 'ok');
    assert.equal(r.self.kind, 'dir');
    assert.deepEqual(r.entries.map((e) => e.name).sort(), want);
  });
});

// PINS: away from `/` the operands and formats reaching `find` are these, byte
// for byte, and each listing call is one `exec`. A provider may match them.
test('a listing below / reaches find unchanged, in one exec per call', async () => {
  const dir = await fs.realpath(await mkdtemp('cc-findsame-'));
  try {
    await fs.writeFile(path.join(dir, 'f'), '');
    await withRecordedFind(async (sys, sent) => {
      const one = await sent(() => sys.readDir(dir));
      assert.deepEqual(one.finds, [
        [`${dir}/.`, '-mindepth', '1', '-maxdepth', '1', '-printf', '%y\\t%m\\t%s\\t%T@\\t%l\\t%f\\n'],
      ]);
      assert.equal(one.execs, 1);
      const batch = await sent(() => sys.readDirs([{ path: dir }, { path: path.join(dir, 'f'), statOnly: true }]));
      const fields = '%y\\t%m\\t%s\\t%T@\\0%l\\0%f\\0';
      assert.deepEqual(batch.finds, [
        [dir, '-maxdepth', '0', '-printf', fields],
        [`${dir}/.`, '-mindepth', '1', '-maxdepth', '1', '-printf', '.'],
        [`${dir}/.`, '-mindepth', '1', '-maxdepth', '1', '-printf', fields],
        [path.join(dir, 'f'), '-maxdepth', '0', '-printf', fields],
      ]);
      assert.equal(batch.execs, 1);
    });
  } finally { await rmrf(dir); }
});

// PINS: a `readDirs` whose output would pass READ_DIRS_MAX_BYTES fails EFBIG as
// a whole, rather than accumulating in cc or answering with a clipped listing.
// The fixture is symlinks with long targets, under the entry fence, so it is
// the byte fence and not the entry fence that answers.
test('a readDirs past the byte fence fails EFBIG as a whole', async () => {
  const dir = await fs.realpath(await mkdtemp('cc-readdirs-fence-'));
  const sys = makeProviderSystem(['--no-list-entries']);
  try {
    // TWO directories, each under READ_DIRS_MAX_ENTRIES, together past the
    // byte fence — so neither is answered `over-fence` and the bytes are what
    // the call is refused on.
    const target = 'x'.repeat(4000);
    const perDir = Math.ceil(READ_DIRS_MAX_BYTES / target.length / 2) + 1;
    assert.ok(perDir < READ_DIRS_MAX_ENTRIES, 'the fixture would trip the entry fence instead');
    for (const sub of ['a', 'b']) {
      await fs.mkdir(path.join(dir, sub));
      await Promise.all(Array.from({ length: perDir }, (_, n) => fs.symlink(target, path.join(dir, sub, `l${n}`))));
    }
    await assert.rejects(() => sys.readDirs([{ path: path.join(dir, 'a') }, { path: path.join(dir, 'b') }]),
      { code: 'EFBIG' });
    // The control: the same call under the fence answers.
    const small = await fs.realpath(await mkdtemp('cc-readdirs-small-'));
    try {
      await fs.symlink(target, path.join(small, 'one'));
      const [r] = await sys.readDirs([{ path: small }]);
      assert.equal(r.status, 'ok');
      assert.equal(r.entries[0].target, target);
    } finally { await rmrf(small); }
  } finally { sys.dispose(); await rmrf(dir); }
});

// PINS: the parser refuses output it cannot attribute — a record past the last
// request, a missing request marker, a truncated entry — as EUNKNOWN, never a
// result that silently drops or invents an entry.
test('parseReadDirs refuses output it cannot attribute to the requests', () => {
  const reqs = [{ path: '/a' }];
  const what = 'readDirs test';
  const ok = 'd\t755\t4096\t1.0\0\0a\0#s0\0\0#l0\0\0';
  assert.equal(parseReadDirs(`#r\0${ok}`, reqs, what)[0].status, 'ok');
  for (const [label, out] of [
    ['a trailing record', `#r\0${ok}extra\0`],
    ['no request marker', ok],
    ['a truncated entry', '#r\0d\t755\t4096\t1.0\0\0'],
    ['a second request the caller never made', `#r\0${ok}#r\0#s1\0x\0`],
  ]) {
    assert.throws(() => parseReadDirs(out, reqs, what), { code: 'EUNKNOWN' }, label);
  }
});
