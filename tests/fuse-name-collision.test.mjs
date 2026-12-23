// A CREATE WHOSE NAME THE REMOTE ALREADY GIVES TO ANOTHER ENTRY IS REFUSED.
//
// On a case-insensitive remote, `CASE.txt` finds the file stored as `case.txt`
// while the directory listing shows only `case.txt`. The worker is told
// "absent" from the listing, so a create must not land on the other file.
//
// A real `ControlServer` over a real `systemSource` on the reference provider,
// with the daemon's frames sent by hand in the order the kernel causes them: a
// STAT, then a create if it answered ABSENT or a plain write-open if READY.
// `foldingSystem` supplies the case-insensitive remote; the unwrapped provider
// is the case-sensitive one. NOTHING HERE MOUNTS. The clock moves only when a
// test moves it, so what the session learns otherwise stays fresh throughout.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { mkdtemp } from './tmpRegistry.mjs';
import { rmrf } from './rmrf.mjs';
import { foldingSystem } from './foldingSystem.mjs';
import { ProviderSystem } from '../src/systems/providerSystem.ts';
import { READ_DIRS_MAX_ENTRIES } from '../src/systems/system.ts';
import { REFERENCE_PROVIDER } from './referenceProviderHarness.mjs';
import { systemSource } from '../src/systems/fuse/systemSource.ts';
import { KNOWLEDGE_TTL_MS } from '../src/systems/fuse/remoteKnowledge.ts';
import { buildTierTable } from '../src/systems/fuse/tierTable.ts';
import { tierFixtureInput } from './tierFixture.mjs';
import {
  ControlServer, encodeRequest, CCU_OP, CCU_STATUS, CCU_REPLY_LEN,
  CCU_FLAG_FOR_CREATE, CCU_FLAG_FOR_WRITE, CCU_FLAG_REMOVED, CCU_FLAG_RELEASE_ONLY,
} from '../src/systems/fuse/control.ts';

const { STAT, FETCH, DIRTY } = CCU_OP;
const { READY, ABSENT, REFUSED } = CCU_STATUS;
const CREATE = CCU_FLAG_FOR_CREATE | CCU_FLAG_FOR_WRITE;
const WRITE = CCU_FLAG_FOR_WRITE;
const OK = { status: READY, err: 0 };
const GONE = { status: ABSENT, err: 2 };
const EEXIST = { status: REFUSED, err: 17 };
const EIO = { status: REFUSED, err: 5 };
const ROOT_SKIP = process.getuid?.() === 0 && 'root bypasses DAC, so an unreadable directory lists anyway';

// `files` seeds the remote before the session looks at it. `wrapSource`
// composes over the real `systemSource`, to land a change at a chosen instant.
async function rig(t, { fold = false, files = {}, wrapSource = (s) => s, flags = [] } = {}) {
  const box = await fs.realpath(await mkdtemp('cc-collide-'));
  const root = path.join(box, 'srv', 'app');
  const mirror = path.join(box, 'mirror');
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(mirror);
  const abs = (rel) => path.join(root, rel);
  const seed = async (rel, body) => {
    await fs.mkdir(path.dirname(abs(rel)), { recursive: true });
    await fs.writeFile(abs(rel), body);
  };
  for (const [rel, body] of Object.entries(files)) await seed(rel, body);

  const provider = new ProviderSystem({ id: 'ref', launch: { argv: ['node', REFERENCE_PROVIDER, ...flags] } });
  const system = fold ? foldingSystem(provider, root) : provider;
  const ops = [];
  const clock = { t: 0 };
  const counted = new Proxy(system, {
    get(target, key) {
      const v = Reflect.get(target, key, target);
      if (typeof v !== 'function') return v;
      if (key === 'onRemoteChange') return v.bind(target);
      return (...args) => { ops.push(String(key)); return v.apply(target, args); };
    },
  });
  let server, sock;
  t.after(async () => {
    sock?.destroy();
    await server?.close();
    provider.dispose();
    await fs.chmod(abs('d'), 0o700).catch(() => {});   // the unreadable-directory arm's
    await rmrf(box);
  });
  const sockPath = path.join(box, 'control.sock');
  server = await ControlServer.listen({
    socketPath: sockPath, mirror, source: wrapSource(systemSource(counted), abs),
    tiers: buildTierTable(tierFixtureInput({ systemPath: root, mirrorRoot: root })),
    divergedRecord: path.join(box, 'diverged.json'), recoveredDir: path.join(box, 'recovered'),
    now: () => clock.t,
  });
  sock = await new Promise((res, rej) => {
    const s = net.connect(server.socketPath, () => res(s));
    s.once('error', rej);
  });
  const frame = (op, flags, rel) => new Promise((res) => {
    let buf = Buffer.alloc(0);
    const on = (c) => {
      buf = Buffer.concat([buf, c]);
      if (buf.length >= CCU_REPLY_LEN) { sock.off('data', on); res({ status: buf[4], err: buf.readInt32BE(6) }); }
    };
    sock.on('data', on);
    sock.write(encodeRequest(op, flags, abs(rel)));
  });
  const inMirror = (rel) => path.join(mirror, abs(rel));
  const release = (rel) => frame(DIRTY, CCU_FLAG_RELEASE_ONLY, rel);

  const r = {
    system, ops, clock, abs, seed, frame, inMirror, server,
    stat: (rel) => frame(STAT, 0, rel),
    // open(O_CREAT|O_TRUNC) + write + close, as the kernel splits it.
    async write(rel, body) {
      const seen = await frame(STAT, 0, rel);
      const opened = await frame(FETCH, seen.status === ABSENT ? CREATE : WRITE, rel);
      if (opened.status !== READY) return opened;
      await fs.writeFile(inMirror(rel), body);
      const flushed = await frame(DIRTY, WRITE, rel);
      return flushed.status === READY ? release(rel) : flushed;
    },
    // rename(2): both ends are fetched before anything moves; a refused target
    // abandons the source end's claim.
    async rename(from, to) {
      await frame(STAT, 0, to);
      const f = await frame(FETCH, WRITE, from);
      if (f.status !== READY) return f;
      const d = await frame(FETCH, CREATE, to);
      if (d.status !== READY) { await release(from); return d; }
      await fs.rename(inMirror(from), inMirror(to));
      const gone = await frame(DIRTY, CCU_FLAG_REMOVED, from);
      return gone.status === READY ? frame(DIRTY, 0, to) : gone;
    },
    async unlink(rel) {
      const f = await frame(FETCH, WRITE, rel);
      if (f.status !== READY) return f;
      await fs.rm(inMirror(rel));
      return frame(DIRTY, CCU_FLAG_REMOVED, rel);
    },
    // mkdir and symlink: the create FETCH, the local op, the reconcile.
    async make(rel, local) {
      const f = await frame(FETCH, CREATE, rel);
      if (f.status !== READY) return f;
      try { await local(inMirror(rel)); }
      catch (e) { await release(rel); return { status: REFUSED, err: -e.errno }; }
      return frame(DIRTY, 0, rel);
    },
    // link(2): the existing end is a read fetch, and neither end takes a claim.
    async link(from, to) {
      await frame(STAT, 0, to);
      const f = await frame(FETCH, 0, from);
      return f.status === READY ? frame(FETCH, CCU_FLAG_FOR_CREATE, to) : f;
    },
    read: (rel) => fs.readFile(abs(rel), 'utf8'),
    ls: async (rel = '.') => (await fs.readdir(abs(rel))).sort(),
    async opsDuring(fn) { const n = ops.length; await fn(); return ops.slice(n); },
  };
  return r;
}

// PINS THE FIXTURE: the folding remote finds an entry under another case and
// lists only the stored spelling — without both, nothing below means anything.
test('fixture: the folding remote finds CASE.txt but lists only case.txt', async (t) => {
  const r = await rig(t, { fold: true, files: { 'case.txt': 'keep' } });
  assert.equal((await r.system.lstat(r.abs('CASE.txt')))?.kind, 'file');
  assert.deepEqual((await r.system.readDir(r.abs('.'))).map((e) => e.name), ['case.txt']);
  const [dir, own] = await r.system.readDirs([{ path: r.abs('.') }, { path: r.abs('CASE.txt'), statOnly: true }]);
  assert.deepEqual(dir.entries.map((e) => e.name), ['case.txt']);
  assert.equal(own.path, r.abs('CASE.txt'));
  assert.equal(own.stat?.kind, 'file');
});

// PINS: a create under another case answers EEXIST with the remote unchanged,
// records no fault, and leaves the name absent — so a retry is a create again.
test('creating a file under another case is refused EEXIST and leaves the original alone', async (t) => {
  const r = await rig(t, { fold: true, files: { 'case.txt': 'keep' } });
  assert.deepEqual(await r.stat('CASE.txt'), GONE, 'the premise: the worker is told the name is free');
  assert.deepEqual(await r.write('CASE.txt', 'lost'), EEXIST);
  assert.equal(await r.read('case.txt'), 'keep');
  assert.deepEqual(await r.ls(), ['case.txt']);
  assert.equal(r.server.faultAt(r.abs('CASE.txt')), null);
  assert.deepEqual(await r.stat('CASE.txt'), GONE);
  assert.deepEqual(await r.write('CASE.txt', 'lost'), EEXIST, 'a retry got through');
  assert.equal(await r.read('case.txt'), 'keep');
});

// PINS: a refused name is remembered as ABSENT, not as the "exists" its stat
// answered. Removing the temp file stales the directory's listing and nothing
// else, so a remembered "exists" would turn the fallback write into a plain
// open of the other file.
test('a refused rename, its temp file removed, then a plain write: every attempt is refused', async (t) => {
  const r = await rig(t, { fold: true, files: { 'case.txt': 'keep' } });
  assert.deepEqual(await r.write('t.tmp', 'new'), OK);
  assert.deepEqual(await r.rename('t.tmp', 'CASE.txt'), EEXIST);
  assert.deepEqual(await r.unlink('t.tmp'), OK);
  assert.deepEqual(await r.write('CASE.txt', 'new'), EEXIST);
  assert.equal(await r.read('case.txt'), 'keep');
  assert.deepEqual(await r.ls(), ['case.txt']);
});

// PINS: a refusal does not wear off — once everything the session knew has aged
// out, the name is still told absent and a create of it still refused.
test('a retry after the knowledge TTL has passed is still refused', async (t) => {
  const r = await rig(t, { fold: true, files: { 'case.txt': 'keep' } });
  assert.deepEqual(await r.write('CASE.txt', 'lost'), EEXIST);
  r.clock.t += KNOWLEDGE_TTL_MS;
  assert.deepEqual(await r.stat('CASE.txt'), GONE);
  assert.deepEqual(await r.write('CASE.txt', 'lost'), EEXIST);
  assert.equal(await r.read('case.txt'), 'keep');
  assert.deepEqual(await r.ls(), ['case.txt']);
});

// PINS: a hard link onto a taken name is refused as the name being taken, and
// does not open the way for a write to it.
test('a hard link onto a taken name is refused EEXIST and leaves the original alone', async (t) => {
  const r = await rig(t, { fold: true, files: { 'case.txt': 'keep', 'other.txt': 'other' } });
  assert.deepEqual(await r.link('other.txt', 'CASE.txt'), EEXIST);
  assert.deepEqual(await r.write('CASE.txt', 'lost'), EEXIST);
  assert.equal(await r.read('case.txt'), 'keep');
  assert.deepEqual(await r.ls(), ['case.txt', 'other.txt']);
});

// PINS: a rename onto another case is refused before either end is reconciled,
// so the temp file still holds what the worker wrote.
test('renaming onto another case leaves the target intact and the bytes in the temp file', async (t) => {
  const r = await rig(t, { fold: true, files: { 'case.txt': 'keep' } });
  assert.deepEqual(await r.write('t.tmp', 'new'), OK);
  assert.deepEqual(await r.rename('t.tmp', 'CASE.txt'), EEXIST);
  assert.equal(await r.read('case.txt'), 'keep');
  assert.equal(await r.read('t.tmp'), 'new');
  assert.equal(await fs.readFile(r.inMirror('t.tmp'), 'utf8'), 'new');
});

// PINS: a case-only rename is refused with nothing moved.
test('a case-only rename is refused and moves nothing', async (t) => {
  const r = await rig(t, { fold: true, files: { 'case.txt': 'keep' } });
  assert.deepEqual(await r.rename('case.txt', 'Case.txt'), EEXIST);
  assert.deepEqual(await r.ls(), ['case.txt']);
  assert.equal(await r.read('case.txt'), 'keep');
});

// PINS: a refused mkdir or symlink on a taken file name does not open the way
// for a write to it.
test('mkdir and symlink on a taken file name are refused, and so is the write after them', async (t) => {
  const r = await rig(t, { fold: true, files: { 'case.txt': 'keep' } });
  assert.deepEqual(await r.make('CASE.txt', (p) => fs.mkdir(p)), EEXIST);
  assert.deepEqual(await r.write('CASE.txt', 'lost'), EEXIST);
  assert.deepEqual(await r.make('CASE.txt', (p) => fs.symlink('elsewhere', p)), EEXIST);
  assert.deepEqual(await r.write('CASE.txt', 'lost'), EEXIST);
  assert.equal(await r.read('case.txt'), 'keep');
  assert.deepEqual(await r.ls(), ['case.txt']);
});

// PINS: a directory's name under another case stays usable — `mkdir -p` answers
// an EEXIST by stat'ing the name, which must find a directory there — and the files in it are protected as usual.
test('a directory reached under another case takes new files and still protects its own', async (t) => {
  const r = await rig(t, { fold: true, files: { 'src/case.txt': 'keep' } });
  assert.deepEqual(await r.make('Src', (p) => fs.mkdir(p)), EEXIST);
  assert.deepEqual(await r.stat('Src'), OK, 'mkdir -p would fail: the name it was refused reads absent');
  assert.ok((await fs.lstat(r.inMirror('Src'))).isDirectory());
  assert.deepEqual(await r.write('Src/new.txt', 'new'), OK);
  assert.deepEqual(await r.write('Src/CASE.txt', 'lost'), EEXIST);
  assert.deepEqual(await r.ls(), ['src']);
  assert.deepEqual(await r.ls('src'), ['case.txt', 'new.txt']);
  assert.equal(await r.read('src/new.txt'), 'new');
  assert.equal(await r.read('src/case.txt'), 'keep');
});

// PINS: the exact name is never refused on a folding remote, written in place
// or replaced by a rename.
test('overwriting by the exact name lands on a folding remote, directly and by rename', async (t) => {
  const r = await rig(t, { fold: true, files: { 'case.txt': 'keep' } });
  assert.deepEqual(await r.write('case.txt', 'one'), OK);
  assert.equal(await r.read('case.txt'), 'one');
  assert.deepEqual(await r.write('t.tmp', 'two'), OK);
  assert.deepEqual(await r.rename('t.tmp', 'case.txt'), OK);
  assert.equal(await r.read('case.txt'), 'two');
  assert.deepEqual(await r.ls(), ['case.txt']);
});

// PINS: a name the worker was already shown is an ordinary overwrite — a rename
// onto it asks for no listing, so it lands even when none can be had.
test('a rename onto a file the session has seen makes no readDirs call', async (t) => {
  let asked = 0;
  const r = await rig(t, { fold: true, files: { 'case.txt': 'keep' }, wrapSource: (s) => ({
    ...s, readDirs: async () => { asked++; return { error: 'ETRANSPORT: injected' }; },
  }) });
  assert.deepEqual(await r.write('t.tmp', 'new'), OK);
  assert.deepEqual(await r.rename('t.tmp', 'case.txt'), OK);
  assert.equal(asked, 0);
  assert.equal(await r.read('case.txt'), 'new');
  assert.deepEqual(await r.ls(), ['case.txt']);
});

// PINS: where the remote tells the two names apart, so does cc — and telling
// them apart costs a new file nothing beyond its parent and self stats.
test('a case-sensitive remote keeps case.txt and CASE.txt as two files', async (t) => {
  const r = await rig(t, { files: { 'case.txt': 'lower' } });
  assert.deepEqual(await r.stat('CASE.txt'), GONE);
  const created = await r.opsDuring(async () => { assert.deepEqual(await r.frame(FETCH, CREATE, 'CASE.txt'), OK); });
  assert.deepEqual(created, ['lstat', 'lstat']);
  await r.frame(DIRTY, CCU_FLAG_RELEASE_ONLY, 'CASE.txt');

  assert.deepEqual(await r.write('CASE.txt', 'upper'), OK);
  assert.deepEqual([await r.read('case.txt'), await r.read('CASE.txt')], ['lower', 'upper']);
  assert.deepEqual(await r.write('case.txt', 'lower2'), OK);
  assert.deepEqual([await r.read('case.txt'), await r.read('CASE.txt')], ['lower2', 'upper']);
  assert.deepEqual(await r.write('t.tmp', 'upper2'), OK);
  assert.deepEqual(await r.rename('t.tmp', 'CASE.txt'), OK);
  assert.deepEqual([await r.read('case.txt'), await r.read('CASE.txt')], ['lower2', 'upper2']);
});

// PINS: "found by stat, not known to the session" is not by itself a collision.
// A file that appeared under EXACTLY this name is overwritten, whatever the
// name holds — a listing that dropped or mangled one would refuse it here.
test('a file that appears under exactly the created name is overwritten, whatever its name', async (t) => {
  for (const name of ['plain.txt', '.hidden', '-dash', '#l0', ' space ', 'tab\there', 'line\nbreak', 'ends\n', 'back\\slash', 'é-☃-e\u0301', '\ufffd']) {
    await t.test(JSON.stringify(name), async (t) => {
      const r = await rig(t);
      assert.deepEqual(await r.stat(name), GONE);
      await r.seed(name, 'theirs');
      assert.deepEqual(await r.write(name, 'mine'), OK);
      assert.equal(await r.read(name), 'mine');
    });
  }
});

// PINS: an entry gone again by the time cc looks closer is a new file.
test('a name that appears and vanishes before the closer look is created', async (t) => {
  const r = await rig(t, { wrapSource: (s, abs) => ({
    ...s,
    readDirs: async (reqs) => { await fs.rm(abs('brief.txt'), { force: true }); return s.readDirs(reqs); },
  }) });
  assert.deepEqual(await r.stat('brief.txt'), GONE);
  await r.seed('brief.txt', 'theirs');
  assert.deepEqual(await r.frame(FETCH, CREATE, 'brief.txt'), OK);
  await assert.rejects(fs.lstat(r.inMirror('brief.txt')), { code: 'ENOENT' }, 'a vanished file was shaped into the mirror');
  await fs.writeFile(r.inMirror('brief.txt'), 'mine');
  assert.deepEqual(await r.stat('brief.txt'), OK, 'the created file is not held as this session\'s own');
  assert.deepEqual(await r.frame(DIRTY, 0, 'brief.txt'), OK);
  assert.equal(await r.read('brief.txt'), 'mine');
});

// More files in `d` than one `readDirs` lists.
const oversize = async (r) => {
  for (let i = 0; i <= READ_DIRS_MAX_ENTRIES; i++) await fs.writeFile(r.abs(`d/${i}`), '');
};

// PINS: a directory's size does not take the protection away — over the entry
// fence a create and a rename onto another case are refused, the original
// intact, the name still absent and the temp file still holding its bytes.
test('in a directory over READ_DIRS_MAX_ENTRIES another case is refused, by create and by rename', async (t) => {
  const r = await rig(t, { fold: true, files: { 'd/case.txt': 'keep' } });
  await oversize(r);
  const [dir] = await r.system.readDirs([{ path: r.abs('d') }]);
  assert.equal(dir.status, 'over-fence', 'the premise: the directory is over the fence');
  assert.deepEqual(await r.stat('d/CASE.txt'), GONE, 'the premise: the worker is told the name is free');
  assert.deepEqual(await r.write('d/CASE.txt', 'lost'), EEXIST);
  assert.deepEqual(await r.write('d/t.tmp', 'new'), OK);
  assert.deepEqual(await r.rename('d/t.tmp', 'd/CASE.txt'), EEXIST);
  assert.equal(await r.read('d/t.tmp'), 'new');
  assert.deepEqual(await r.unlink('d/t.tmp'), OK);
  assert.deepEqual(await r.write('d/CASE.txt', 'lost'), EEXIST, 'the fallback write got through');
  assert.equal(await r.read('d/case.txt'), 'keep');
  assert.ok(!(await r.ls('d')).includes('CASE.txt'));
});

// PINS: over the fence the second stat still decides for a name the listing
// lacks — nothing there is a new file, and a stat that failed is an EIO.
test('over the fence, a name the listing lacks is decided by the second stat', async (t) => {
  let own = (a) => ({ path: a.path, status: 'unreadable', code: 'EUNKNOWN', error: 'injected' });
  const r = await rig(t, { fold: true, files: { 'd/case.txt': 'keep' }, wrapSource: (s) => ({
    ...s, readDirs: async (reqs) => (await s.readDirs(reqs)).map((a, i) => (i === 1 ? own(a) : a)),
  }) });
  await oversize(r);
  assert.deepEqual(await r.write('d/CASE.txt', 'lost'), EIO);
  assert.deepEqual(await r.stat('d/CASE.txt'), GONE);
  own = (a) => ({ path: a.path, status: 'stat-only', stat: null });
  assert.deepEqual(await r.frame(FETCH, CREATE, 'd/CASE.txt'), OK);
  await assert.rejects(fs.lstat(r.inMirror('d/CASE.txt')), { code: 'ENOENT' }, 'the other file was shaped into the mirror');
  assert.equal(await r.read('d/case.txt'), 'keep');
});

// PINS: without evidence of a collision a create or a rename onto a file that
// appeared under exactly this name lands — in a directory the remote will not
// list, in an oversized one, and in an oversized one whose listing fails (on the
// command route a name holding a tab fails the whole of `list`).
test('a create and a rename onto a file that appeared land, whatever the directory allows to be listed', async (t) => {
  const arms = [
    { name: 'no read permission', skip: ROOT_SKIP, prepare: (r) => fs.chmod(r.abs('d'), 0o300) },
    { name: 'over READ_DIRS_MAX_ENTRIES', prepare: oversize },
    { name: 'over READ_DIRS_MAX_ENTRIES, and its listing fails', flags: ['--no-list-entries'], prepare: async (r) => {
      await oversize(r);
      await fs.writeFile(r.abs('d/tab\there'), '');
      await assert.rejects(r.system.readDir(r.abs('d')), 'the premise: the directory cannot be listed');
    } },
  ];
  for (const arm of arms) {
    await t.test(arm.name, { skip: arm.skip }, async (t) => {
      const r = await rig(t, { files: { 'd/seed': '' }, flags: arm.flags });
      await arm.prepare(r);
      assert.deepEqual(await r.write('d/t.tmp', 'renamed'), OK);
      assert.deepEqual([await r.stat('d/a.txt'), await r.stat('d/b.txt')], [GONE, GONE]);
      await r.seed('d/a.txt', 'theirs');
      await r.seed('d/b.txt', 'theirs');
      assert.deepEqual(await r.write('d/a.txt', 'created'), OK);
      assert.equal(await r.read('d/a.txt'), 'created');
      // The write above staled the listing; the target is fetched with no STAT
      // in front of it, so the mirror still holds nothing there.
      assert.deepEqual(await r.frame(FETCH, WRITE, 'd/t.tmp'), OK);
      assert.deepEqual(await r.frame(FETCH, CREATE, 'd/b.txt'), OK);
      await fs.rename(r.inMirror('d/t.tmp'), r.inMirror('d/b.txt'));
      assert.deepEqual(await r.frame(DIRTY, CCU_FLAG_REMOVED, 'd/t.tmp'), OK);
      assert.deepEqual(await r.frame(DIRTY, 0, 'd/b.txt'), OK);
      assert.equal(await r.read('d/b.txt'), 'renamed');
    });
  }
});

// PINS: when cc cannot ask at all it refuses EIO, and the name is not left
// remembered as existing — the write after the outage is refused as a create.
test('an outage during the check answers EIO and does not open the way for the next write', async (t) => {
  let down = false;
  const r = await rig(t, { fold: true, files: { 'case.txt': 'keep' }, wrapSource: (s) => ({
    ...s, readDirs: async (reqs) => (down ? { error: 'ETRANSPORT: injected' } : s.readDirs(reqs)),
  }) });
  assert.deepEqual(await r.stat('CASE.txt'), GONE);
  down = true;
  assert.deepEqual(await r.write('CASE.txt', 'lost'), EIO);
  down = false;
  assert.deepEqual(await r.stat('CASE.txt'), GONE);
  assert.deepEqual(await r.write('CASE.txt', 'lost'), EEXIST);
  assert.equal(await r.read('case.txt'), 'keep');
  assert.deepEqual(await r.ls(), ['case.txt']);
});

// PINS: a per-path failure that is not a permission refusal is cc failing to
// find out — of the parent's listing or of the second stat — so it answers EIO,
// every time, and leaves nothing behind that lets a later write through.
test('a passing failure of either half of the check answers EIO, and the name stays protected', async (t) => {
  const failing = (code) => (a) => ({ path: a.path, status: 'unreadable', code, error: `${code}: injected` });
  const arms = [
    ['the listing, unclassified', 0, failing('EUNKNOWN')],
    ['the listing, ENOENT', 0, failing('ENOENT')],
    ['the second stat', 1, failing('EUNKNOWN')],
    ['the second stat, permission', 1, failing('EACCES')],
  ];
  for (const [name, half, answer] of arms) {
    await t.test(name, async (t) => {
      let bad = true;
      const r = await rig(t, { fold: true, files: { 'case.txt': 'keep' }, wrapSource: (s) => ({
        ...s, readDirs: async (reqs) => (await s.readDirs(reqs)).map((a, i) => (bad && i === half ? answer(a) : a)),
      }) });
      assert.deepEqual(await r.write('CASE.txt', 'lost'), EIO);
      assert.deepEqual(await r.write('CASE.txt', 'lost'), EIO, 'the retry got through');
      bad = false;
      assert.deepEqual(await r.stat('CASE.txt'), GONE);
      assert.deepEqual(await r.write('CASE.txt', 'lost'), EEXIST);
      assert.equal(await r.read('case.txt'), 'keep');
      assert.deepEqual(await r.ls(), ['case.txt']);
    });
  }
});

// PINS: a file whose whole directory went away during the check answers ENOENT,
// as an overwrite of a vanished file does, and nothing is put back.
test('a parent that vanishes during the check answers ENOENT', async (t) => {
  const r = await rig(t, { files: { 'd/seed': '' }, wrapSource: (s, abs) => ({
    ...s, readDirs: async (reqs) => { await rmrf(abs('d')); return s.readDirs(reqs); },
  }) });
  assert.deepEqual(await r.stat('d/a.txt'), GONE);
  await r.seed('d/a.txt', 'theirs');
  assert.deepEqual(await r.frame(FETCH, CREATE, 'd/a.txt'), GONE);
  assert.deepEqual(await r.ls(), []);
});

// A source held in memory, for a tree this machine does not have: `/` as the
// mirror root, holding a top-level directory `c`. Its stat finds a name in any
// case and its listings give the stored spelling.
function memorySource(seed) {
  const nodes = new Map([['/', { kind: 'dir' }], ...Object.entries(seed).map(([p, body]) =>
    [p, body === null ? { kind: 'dir' } : { kind: 'file', body: Buffer.from(body) }])]);
  const statOf = (n) => (n.kind === 'dir'
    ? { kind: 'dir', size: 4096, mode: 0o755, mtimeMs: 1 }
    : { kind: 'file', size: n.body.length, mode: 0o644, mtimeMs: 1 });
  const find = (p) => nodes.get(p) ?? [...nodes].find(([k]) => k.toLowerCase() === p.toLowerCase())?.[1];
  const stat = (p) => (find(p) ? statOf(find(p)) : null);
  const children = (dir) => (nodes.get(dir)?.kind !== 'dir' ? null : [...nodes]
    .filter(([k]) => k !== '/' && path.posix.dirname(k) === dir)
    .map(([k, n]) => ({ name: path.posix.basename(k), ...statOf(n) })));
  const source = {
    stat: async (p) => stat(p),
    list: async (p) => children(p),
    readDirs: async (reqs) => reqs.map(({ path: p, statOnly }) => (statOnly
      ? { path: p, status: 'stat-only', stat: stat(p) }
      : { path: p, status: 'listed', self: stat(p), children: children(p) })),
    async fetch(p, dest) {
      const n = find(p);
      if (!n) return 'absent';
      await fs.writeFile(dest, n.body);
      return 'ok';
    },
    async remove(p) { nodes.delete(p); return 'ok'; },
    async push(src, p) {
      const st = await fs.lstat(src);
      nodes.set(p, st.isDirectory() ? { kind: 'dir' } : { kind: 'file', body: await fs.readFile(src) });
      return 'ok';
    },
  };
  const read = (p) => nodes.get(p)?.body?.toString();
  return { source, read, names: (dir = '/') => children(dir).map((c) => c.name).sort() };
}

async function rootRig(t, seed, wrapSource = (s) => s) {
  const box = await fs.realpath(await mkdtemp('cc-collide-root-'));
  const mirror = path.join(box, 'mirror');
  await fs.mkdir(mirror);
  const remote = memorySource(seed);
  const clock = { t: 0 };
  let server, sock;
  t.after(async () => {
    sock?.destroy();
    await server?.close();
    await rmrf(box);
  });
  server = await ControlServer.listen({
    socketPath: path.join(box, 'control.sock'), mirror, source: wrapSource(remote.source),
    tiers: buildTierTable(tierFixtureInput({ systemPath: '/c/proj', mirrorRoot: '/' })),
    divergedRecord: path.join(box, 'diverged.json'), recoveredDir: path.join(box, 'recovered'),
    now: () => clock.t,
  });
  sock = await new Promise((res, rej) => {
    const s = net.connect(server.socketPath, () => res(s));
    s.once('error', rej);
  });
  const frame = (op, flags, p) => new Promise((res) => {
    let buf = Buffer.alloc(0);
    const on = (c) => {
      buf = Buffer.concat([buf, c]);
      if (buf.length >= CCU_REPLY_LEN) { sock.off('data', on); res({ status: buf[4], err: buf.readInt32BE(6) }); }
    };
    sock.on('data', on);
    sock.write(encodeRequest(op, flags, p));
  });
  const inMirror = (p) => path.join(mirror, p);
  const release = (p) => frame(DIRTY, CCU_FLAG_RELEASE_ONLY, p);
  return {
    remote, clock, server, frame, inMirror, release,
    stat: (p) => frame(STAT, 0, p),
    async write(p, body) {
      const seen = await frame(STAT, 0, p);
      const opened = await frame(FETCH, seen.status === ABSENT ? CREATE : WRITE, p);
      if (opened.status !== READY) return opened;
      await fs.writeFile(inMirror(p), body);
      const flushed = await frame(DIRTY, WRITE, p);
      return flushed.status === READY ? release(p) : flushed;
    },
    async rename(from, to) {
      await frame(STAT, 0, to);
      const f = await frame(FETCH, WRITE, from);
      if (f.status !== READY) return f;
      const d = await frame(FETCH, CREATE, to);
      if (d.status !== READY) { await release(from); return d; }
      await fs.rename(inMirror(from), inMirror(to));
      const gone = await frame(DIRTY, CCU_FLAG_REMOVED, from);
      return gone.status === READY ? frame(DIRTY, 0, to) : gone;
    },
  };
}

// PINS: with `/` as the mirror root, a top-level directory the listing holds
// resolves, and reads as a directory in the mirror.
test('under mirror root / a listed top-level directory resolves', async (t) => {
  const r = await rootRig(t, { '/c': null, '/c/proj': null });
  assert.deepEqual(await r.stat('/c'), OK);
  assert.ok((await fs.lstat(r.inMirror('/c'))).isDirectory());
  assert.deepEqual(await r.stat('/d'), GONE);
});

// PINS: at `/` and in a top-level directory alike, a new file and a rename land
// and a create or a rename onto another case is refused EEXIST.
test('under mirror root / create and rename are checked at / and below a top-level directory', async (t) => {
  for (const dir of ['/', '/c']) {
    await t.test(dir, async (t) => {
      const at = (name) => path.posix.join(dir, name);
      const r = await rootRig(t, { '/c': null, [at('case.txt')]: 'keep' });
      assert.deepEqual(await r.stat(at('CASE.txt')), GONE);
      assert.deepEqual(await r.write(at('CASE.txt'), 'lost'), EEXIST);
      assert.deepEqual(await r.write(at('t.tmp'), 'new'), OK);
      assert.equal(r.remote.read(at('t.tmp')), 'new');
      assert.deepEqual(await r.rename(at('t.tmp'), at('CASE.txt')), EEXIST);
      assert.deepEqual(await r.rename(at('t.tmp'), at('moved.txt')), OK);
      assert.equal(r.remote.read(at('moved.txt')), 'new');
      assert.equal(r.remote.read(at('t.tmp')), undefined);
      assert.equal(r.remote.read(at('case.txt')), 'keep');
      assert.equal(r.remote.read(at('CASE.txt')), undefined);
    });
  }
});

// PINS: `mkdir` at `/` and in a top-level directory lands on the source; a
// failed push answers EIO; a directory's name in another case is exempt from the
// check, so the local mkdir is what finds it; a rename onto a top-level
// directory is fetched as one, for the kernel to refuse EISDIR.
test('under mirror root / mkdir and a rename onto a top-level directory behave as in any folder', async (t) => {
  let down = false;
  const r = await rootRig(t, { '/c': null }, (s) => ({
    ...s, push: async (src, p, o) => (down ? { error: 'ETRANSPORT: injected' } : s.push(src, p, o)),
  }));
  const mkdir = async (p) => {
    const f = await r.frame(FETCH, CREATE, p);
    if (f.status !== READY) return f;
    try { await fs.mkdir(r.inMirror(p)); }
    catch (e) { await r.release(p); return { status: REFUSED, err: -e.errno }; }
    return r.frame(DIRTY, 0, p);
  };
  assert.deepEqual(await mkdir('/new'), OK);
  assert.deepEqual(await mkdir('/c/new'), OK);
  assert.deepEqual([r.remote.names('/'), r.remote.names('/c')], [['c', 'new'], ['new']]);
  assert.deepEqual(await mkdir('/C'), EEXIST);
  down = true;
  assert.deepEqual(await mkdir('/unpushed'), EIO);
  down = false;

  assert.deepEqual(await r.write('/t.tmp', 'new'), OK);
  await assert.rejects(r.rename('/t.tmp', '/c'), { code: 'EISDIR' });
  assert.equal(r.remote.read('/t.tmp'), 'new');
  assert.deepEqual(r.remote.names('/c'), ['new']);
});

// PINS: applying a fresh listing of `/` — a LIST of it, or the revalidation a
// file tool runs — keeps the top-level directory and a file below it that the
// session created and has not pushed.
test('re-applying the listing of / keeps a top-level directory and a claimed file below it', async (t) => {
  const r = await rootRig(t, { '/c': null });
  assert.deepEqual(await r.stat('/c/mine.txt'), GONE);
  assert.deepEqual(await r.frame(FETCH, CREATE, '/c/mine.txt'), OK);
  await fs.writeFile(r.inMirror('/c/mine.txt'), 'unpushed');
  const kept = async () => assert.equal(await fs.readFile(r.inMirror('/c/mine.txt'), 'utf8'), 'unpushed');

  r.clock.t += KNOWLEDGE_TTL_MS;
  assert.deepEqual(await r.frame(CCU_OP.LIST, 0, '/'), OK);
  await kept();
  r.clock.t += KNOWLEDGE_TTL_MS;
  await r.server.revalidate('/c/mine.txt');
  await kept();
  assert.deepEqual(await r.stat('/c'), OK);
});
