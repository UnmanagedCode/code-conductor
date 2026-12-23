// cc's side of `listEntries` (docs/systems-protocol.md §6.1): which route
// `lstat`, `readDir` and `readDirs` take, what each route carries, and what cc
// does with an answer it cannot use. That both routes give the same results
// for every other entry is tests/systems-provider-parity.test.mjs's.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProviderSystem } from '../src/systems/providerSystem.ts';
import { ReferenceProvider, parseProviderArgs } from '../src/systems/referenceProvider.ts';
import { READ_DIRS_MAX_BYTES, READ_DIRS_MAX_ENTRIES } from '../src/systems/system.ts';
import { PROTOCOL_VERSION } from '../src/systems/protocol.ts';
import { REFERENCE_PROVIDER } from './referenceProviderHarness.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { rmrf } from './rmrf.mjs';
import { waitFor } from './poll.mjs';

const RECORDER = fileURLToPath(new URL('./fixtures/recordingProvider.mjs', import.meta.url));
const WIRE_COUNTER = fileURLToPath(new URL('./recordingProvider.mjs', import.meta.url));
const FAKE = fileURLToPath(new URL('./fake-provider.mjs', import.meta.url));

async function withDir(fn) {
  const dir = await fs.realpath(await mkdtemp('cc-listentries-'));
  try { return await fn(dir); } finally { await rmrf(dir); }
}

async function withSystem(argv, opts, fn) {
  const sys = new ProviderSystem({ id: 'ref', launch: { argv }, ...opts });
  try { return await fn(sys); } finally { sys.dispose(); }
}

// The frames the three look-ups put on the wire against the reference provider.
async function lookupFrames(flags, dir) {
  const record = path.join(dir, 'wire.ndjson');
  await fs.writeFile(path.join(dir, 'f'), '');
  return withSystem(['node', RECORDER, '--record', record, ...flags], {}, async (sys) => {
    await sys.lstat(path.join(dir, 'f'));
    await sys.readDir(dir);
    await sys.readDirs([{ path: dir }, { path: path.join(dir, 'f'), statOnly: true }]);
    return (await fs.readFile(record, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  });
}

// PINS: where `listEntries` is offered, each look-up is that request — `readDir`
// following with `/.`, only `readDirs` naming the entry fence — and no command.
test('a provider offering listEntries is asked with it', async () => {
  await withDir(async (dir) => {
    const frames = await lookupFrames([], dir);
    assert.equal(frames.filter((f) => f.type === 'exec').length, 0);
    const f = path.join(dir, 'f');
    assert.deepEqual(frames.filter((x) => x.type === 'listEntries').map(({ paths, maxEntries }) => ({ paths, maxEntries })), [
      { paths: [{ path: f }], maxEntries: undefined },
      { paths: [{ path: `${dir}/.`, list: true }], maxEntries: undefined },
      { paths: [{ path: dir, list: true }, { path: f }], maxEntries: READ_DIRS_MAX_ENTRIES },
    ]);
  });
});

// PINS: without it, each look-up is its command and no such frame is sent.
test('a provider not offering listEntries is sent the commands, and no such frame', async () => {
  await withDir(async (dir) => {
    const frames = await lookupFrames(['--no-list-entries'], dir);
    assert.equal(frames.filter((f) => f.type === 'listEntries').length, 0);
    assert.deepEqual(frames.filter((f) => f.type === 'exec').map((f) => f.argv[2]), ['find', 'find', 'sh']);
  });
});

// PINS: `listEntries` carries a name and a symlink target holding a tab or a
// newline exactly: `lstat` returns the target, `readDir` the name, as on disk.
test('listEntries carries a tab or a newline in a name or a link target exactly', async () => {
  await withDir(async (dir) => {
    await fs.writeFile(path.join(dir, 'n\tm'), '');
    await fs.writeFile(path.join(dir, 'n\nm'), '');
    await fs.symlink('a\tb', path.join(dir, 'tab-link'));
    await fs.symlink('a\nb', path.join(dir, 'nl-link'));
    await withSystem(['node', REFERENCE_PROVIDER], {}, async (sys) => {
      assert.equal((await sys.lstat(path.join(dir, 'tab-link'))).target, 'a\tb');
      assert.equal((await sys.lstat(path.join(dir, 'nl-link'))).target, 'a\nb');
      const kids = await sys.readDir(dir);
      assert.deepEqual(kids.map((c) => c.name).sort(), ['n\nm', 'n\tm', 'nl-link', 'tab-link'].sort());
      assert.equal(kids.find((c) => c.name === 'tab-link').target, 'a\tb');
      assert.equal(kids.find((c) => c.name === 'nl-link').target, 'a\nb');
    });
  });
});

// PINS: the commands cannot carry a tab in a link target, nor a tab or a newline
// in a name, so on that route `lstat` and `readDir` fail `EUNKNOWN`.
test('the commands refuse a tab in a link target, and a tab or a newline in a name', async () => {
  await withDir(async (dir) => {
    await fs.symlink('a\tb', path.join(dir, 'tab-link'));
    const names = path.join(dir, 'names');
    await fs.mkdir(names);
    await fs.writeFile(path.join(names, 'n\tm'), '');
    await fs.writeFile(path.join(names, 'n\nm'), '');
    await withSystem(['node', REFERENCE_PROVIDER, '--no-list-entries'], {}, async (sys) => {
      await assert.rejects(() => sys.lstat(path.join(dir, 'tab-link')), { code: 'EUNKNOWN' }, 'tab target');
      await assert.rejects(() => sys.readDir(names), { code: 'EUNKNOWN' }, 'tab and newline names');
    });
  });
});

// PINS: a time before 1970 is `EUNKNOWN` on both routes, for `lstat` and
// `readDirs` alike.
test('both routes refuse a time before 1970', async () => {
  await withDir(async (dir) => {
    const old = path.join(dir, 'old');
    await fs.writeFile(old, '');
    // A `Date`: a negative number means "now" to `utimes`.
    await fs.utimes(old, new Date(-100_000), new Date(-100_000));
    assert.ok((await fs.stat(old)).mtimeMs < 0, 'the premise: the file predates 1970');
    for (const flags of [[], ['--no-list-entries']]) {
      await withSystem(['node', REFERENCE_PROVIDER, ...flags], {}, async (sys) => {
        await assert.rejects(() => sys.lstat(old), { code: 'EUNKNOWN' }, `old ${flags}`);
        await assert.rejects(() => sys.readDirs([{ path: old }]), { code: 'EUNKNOWN' }, `old ${flags}`);
      });
    }
  });
});

const scripted = (frames) => `/${encodeURIComponent(JSON.stringify(frames))}`;
const ENTRY = { mode: 0o100644, size: 1, mtimeSec: 1, mtimeNsec: 0 };
const result = { type: 'pathResult', entry: ENTRY };
const end = { type: 'end' };
const child = { type: 'entry', nameB64: 'eA==', ...ENTRY };

// PINS: an answer cc cannot attribute fails that call `EUNKNOWN`, and the
// connection serves the next one.
test('an unattributable answer is EUNKNOWN, and the connection stays up', async (t) => {
  const bad = {
    'a result with neither an entry nor a code': [{ type: 'pathResult' }, end],
    'no result': [end],
    'two results for one path': [result, result, end],
    'an entry after the last result': [result, child, end],
    'a child with no name': [{ ...child, nameB64: undefined }, result, end],
    'a name that is not base64': [{ ...child, nameB64: '!!' }, result, end],
    'a negative time': [{ type: 'pathResult', entry: { ...ENTRY, mtimeSec: -1 } }, end],
    'a fractional size': [{ type: 'pathResult', entry: { ...ENTRY, size: 1.5 } }, end],
    'a symlink with no target': [{ type: 'pathResult', entry: { ...ENTRY, mode: 0o120777 } }, end],
    'a target on a file': [{ type: 'pathResult', entry: { ...ENTRY, targetB64: 'eA==' } }, end],
  };
  await withSystem(['node', FAKE, '--mode', 'list-script'], {}, async (sys) => {
    for (const [name, frames] of Object.entries(bad)) {
      await t.test(name, async () => {
        await assert.rejects(() => sys.lstat(scripted(frames)), { code: 'EUNKNOWN' });
        assert.equal((await sys.lstat(scripted([result, end]))).kind, 'file', 'the next call is answered');
      });
    }
  });
});

// PINS: `readDirs` fails `EFBIG` as a whole once the names and targets it was
// sent pass the byte fence, with every directory under the entry fence.
test('a readDirs past the byte fence fails EFBIG as a whole', async () => {
  await withDir(async (dir) => {
    const target = 'x'.repeat(4000);
    const perDir = Math.ceil(READ_DIRS_MAX_BYTES / target.length / 2) + 1;
    assert.ok(perDir < READ_DIRS_MAX_ENTRIES, 'the fixture would trip the entry fence instead');
    for (const sub of ['a', 'b']) {
      await fs.mkdir(path.join(dir, sub));
      await Promise.all(Array.from({ length: perDir }, (_, n) => fs.symlink(target, path.join(dir, sub, `l${n}`))));
    }
    await withSystem(['node', REFERENCE_PROVIDER], {}, async (sys) => {
      await assert.rejects(() => sys.readDirs([{ path: path.join(dir, 'a') }, { path: path.join(dir, 'b') }]),
        { code: 'EFBIG' });
      const [r] = await sys.readDirs([{ path: path.join(dir, 'a') }]);
      assert.equal(r.status, 'ok', 'under the fence the same directory answers');
    });
  });
});

// PINS: a request the provider never answers fails `ETIMEDOUT`, and cc sends
// `close` for it.
test('an unanswered listEntries is ETIMEDOUT, and closed', async () => {
  await withDir(async (dir) => {
    const log = path.join(dir, 'frames.log');
    const argv = ['node', WIRE_COUNTER, '--log', log, '--', 'node', FAKE, '--mode', 'list-script'];
    await withSystem(argv, { defaultOpTimeoutMs: 200 }, async (sys) => {
      await assert.rejects(() => sys.lstat(scripted([])), { code: 'ETIMEDOUT' });
      await waitFor(async () => {
        const rows = (await fs.readFile(log, 'utf8')).split('\n').map((l) => l.split('\t'));
        const asked = rows.find((r) => r[2] === 'listEntries');
        return rows.some((r) => r[2] === 'close' && r[3] === asked?.[3]);
      });
    });
  });
});

// PINS: after `close` the reference provider writes nothing more for that id,
// part way through a listing.
test('the reference provider stops writing once a listEntries is closed', async () => {
  await withDir(async (dir) => {
    for (const [sub, n] of [['cancelled', 100], ['control', 200]]) {
      await fs.mkdir(path.join(dir, sub));
      for (let i = 0; i < n; i++) await fs.writeFile(path.join(dir, sub, `f${i}`), '');
    }
    const written = [];
    let controlDone;
    const done = new Promise((resolve) => { controlDone = resolve; });
    const list = (id, sub) => provider.handle({ type: 'listEntries', id, paths: [{ path: path.join(dir, sub), list: true }] });
    const provider = new ReferenceProvider(parseProviderArgs([]), (frame) => {
      written.push(frame);
      // At the first child: close it, then ask for twice the work, so that a
      // listing still running would have finished before that one does.
      if (frame.id === 'q1' && written.length === 2) {
        provider.handle({ type: 'close', id: 'q1' });
        list('q2', 'control');
      }
      if (frame.id === 'q2' && frame.type === 'end') controlDone();
    }, (msg) => assert.fail(msg));
    provider.handle({ type: 'hello', protocol: PROTOCOL_VERSION, client: 't' });
    list('q1', 'cancelled');
    await done;
    assert.deepEqual(written.filter((f) => f.id === 'q1').map((f) => f.type), ['entry']);
  });
});
