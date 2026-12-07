// THE PATH-SCOPED CHANGE BUS: a `ProviderSystem` tells whoever shares the
// handle which paths its path-known writes named (`onRemoteChange`,
// src/systems/system.ts), and a FUSE session's control server stales what it
// knows about them (src/systems/fuse/control.ts). Over the reference provider,
// so every write here really lands.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { makeProviderSystem } from './referenceProviderHarness.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { rmrf } from './rmrf.mjs';
import { LocalSystem } from '../src/systems/localSystem.ts';
import { systemSource } from '../src/systems/fuse/systemSource.ts';
import { ControlServer, encodeRequest, CCU_OP, CCU_STATUS, CCU_FLAG_FOR_CREATE, CCU_FLAG_FOR_WRITE, CCU_REPLY_LEN } from '../src/systems/fuse/control.ts';
import { buildTierTable } from '../src/systems/fuse/tierTable.ts';
import { tierFixtureInput } from './tierFixture.mjs';

describe('ProviderSystem.onRemoteChange', () => {
  let sys, root, got, unsubscribe;
  before(async () => {
    sys = makeProviderSystem();
    await sys.connect();
    root = await fs.realpath(await mkdtemp('cc-bus-'));
    got = [];
    unsubscribe = sys.onRemoteChange((c) => got.push([...c.paths]));
  });
  after(async () => { unsubscribe?.(); sys?.dispose(); await rmrf(root); });

  const take = () => got.splice(0);

  // PINS: every path-known mutator publishes exactly the one path it named,
  // once.
  test('each path-known write publishes exactly its path', async () => {
    const f = path.join(root, 'f.txt');
    const b = path.join(root, 'b.bin');
    const d = path.join(root, 'dir');
    const l = path.join(root, 'link');
    const t = path.join(root, 'tree');
    const rows = [
      ['writeFile', f, () => sys.writeFile(f, 'x')],
      ['writeFileBytes', b, () => sys.writeFileBytes(b, Buffer.from([0, 1]))],
      ['chmod', f, () => sys.chmod(f, 0o600)],
      ['mkdir', d, () => sys.mkdir(d)],
      ['symlink', l, () => sys.symlink('f.txt', l)],
      ['unlink', l, () => sys.unlink(l)],
      ['removeEntry', b, () => sys.removeEntry(b)],
      ['removeTree', t, async () => { await fs.mkdir(path.join(t, 'x'), { recursive: true }); take(); return sys.removeTree(t); }],
    ];
    for (const [name, p, op] of rows) {
      take();
      await op();
      assert.deepEqual(take(), [[p]], `${name} published the wrong paths`);
    }
  });

  // PINS: commands and reads publish nothing — a command's paths are not
  // known, and the stdin staging write `exec` does is cc's own plumbing. (Its
  // cleanup after a command that did NOT exit cleanly goes through
  // `removeEntry` and publishes; every command here exits cleanly.)
  test('exec, execOneShot and every read publish nothing', async () => {
    const f = path.join(root, 'r.txt');
    await fs.writeFile(f, 'r');
    await fs.symlink('r.txt', path.join(root, 'rl'));
    take();
    await sys.exec({ argv: ['touch', path.join(root, 'by-exec')] }, { cwd: root });
    await sys.exec({ shell: 'cat > /dev/null' }, { cwd: root, stdin: Buffer.from('staged input') });
    await sys.execOneShot({ shell: 'true' }, { cwd: root, stdin: 'ignore' });
    await sys.readFile(f);
    await sys.readFileBytes(f);
    await sys.stat(f);
    await sys.lstat(f);
    await sys.readDir(root);
    await sys.readlink(path.join(root, 'rl'));
    await sys.realpath(f);
    assert.deepEqual(take(), []);
  });

  // PINS: a write that FAILS still publishes — it may have changed the tree —
  // and the publication lands before the caller's own continuation runs.
  test('a rejected write publishes, before the caller resumes', async () => {
    const p = path.join(root, 'no', 'such', 'parent');
    take();
    let seenAtResume = -1;
    await assert.rejects(sys.mkdir(p).catch((e) => { seenAtResume = got.length; throw e; }));
    assert.equal(seenAtResume, 1, 'the caller resumed before the publication');
    assert.deepEqual(take(), [[p]]);

    const f = path.join(root, 'ok.txt');
    let atResolve = -1;
    await sys.writeFile(f, 'y').then(() => { atResolve = got.length; });
    assert.equal(atResolve, 1, 'a successful write resumed its caller before publishing');
    take();
  });

  // PINS: the unsubscribe stops delivery, and a second listener is independent.
  test('unsubscribe stops delivery to that listener only', async () => {
    const other = [];
    const off = sys.onRemoteChange((c) => other.push(c.paths));
    off();
    take();
    await sys.writeFile(path.join(root, 'u.txt'), 'u');
    assert.equal(other.length, 0, 'an unsubscribed listener was called');
    assert.equal(take().length, 1);
  });

  // PINS: the bus is PER HANDLE — a bound view is its own subscription set, so
  // another remote behind the same connection does not hear this one's writes.
  test("a bound view does not hear the owner's writes", async () => {
    const view = sys.bindRemote('elsewhere');
    const heard = [];
    const off = view.onRemoteChange((c) => heard.push(c.paths));
    try {
      await sys.writeFile(path.join(root, 'v.txt'), 'v');
      assert.deepEqual(heard, []);
    } finally { off(); take(); }
  });
});

// PINS: `systemSource` carries the bus through as `onChange` exactly when its
// System publishes, so a session over the in-process LocalSystem subscribes to
// nothing.
test('systemSource exposes onChange only over a publishing System', async () => {
  const sys = makeProviderSystem();
  try {
    const src = systemSource(sys);
    assert.equal(typeof src.onChange, 'function');
    const heard = [];
    const off = src.onChange((ps) => heard.push(ps));
    const dir = await fs.realpath(await mkdtemp('cc-bus-src-'));
    try {
      await sys.writeFile(path.join(dir, 'x'), 'x');
      assert.deepEqual(heard, [[path.join(dir, 'x')]]);
      off();
      await sys.writeFile(path.join(dir, 'x'), 'y');
      assert.equal(heard.length, 1, "systemSource's unsubscribe did not reach the System");
    } finally { await rmrf(dir); }
  } finally { sys.dispose(); }
  assert.equal(systemSource(new LocalSystem()).onChange, undefined);
});

// ── TWO SESSIONS ON ONE BINDING ─────────────────────────────────────────────

function call(sock, op, flags, p) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const onData = (c) => {
      buf = Buffer.concat([buf, c]);
      if (buf.length < CCU_REPLY_LEN) return;
      sock.off('data', onData); sock.off('error', reject);
      resolve({ status: buf[4], err: buf.readInt32BE(6) });
    };
    sock.on('data', onData);
    sock.once('error', reject);
    sock.write(encodeRequest(op, flags, p));
  });
}

// PINS THE CROSS-SESSION CHANNEL: two control servers over the SAME handle, as
// two sessions on one `(system, remoteId)` binding are. A push through session
// A stales session B's listing of the parent, so B's next STAT of the new file
// re-lists and sees it instead of answering ABSENT from a pre-push listing.
test("a union push in one session stales the parent listing in another", async () => {
  const sys = makeProviderSystem();
  const box = await fs.realpath(await mkdtemp('cc-bus-2s-'));
  const src = path.join(box, 'srv', 'app');
  await fs.mkdir(path.join(src, 'd'), { recursive: true });
  await fs.writeFile(path.join(src, 'd', 'a.txt'), 'a');
  const tiers = buildTierTable(tierFixtureInput({ systemPath: src, mirrorRoot: src }));
  const lists = { A: 0, B: 0 };
  const servers = [], socks = [];
  const session = async (name) => {
    const mirror = path.join(box, `mirror-${name}`);
    await fs.mkdir(mirror);
    const inner = systemSource(sys);
    const socketPath = path.join(box, `${name}.sock`);
    const server = await ControlServer.listen({
      socketPath, mirror, tiers, divergedRecord: `${socketPath}.diverged.json`, recoveredDir: `${socketPath}.recovered`,
      source: { ...inner, list: (p) => { lists[name]++; return inner.list(p); } },
      now: () => 0, log: () => {},
    });
    servers.push(server);
    const sock = await new Promise((res, rej) => { const c = net.connect(socketPath, () => res(c)); c.once('error', rej); });
    socks.push(sock);
    return { sock, mirror };
  };
  try {
    await sys.connect();
    const A = await session('A');
    const B = await session('B');
    assert.equal((await call(B.sock, CCU_OP.STAT, 0, path.join(src, 'd', 'a.txt'))).status, CCU_STATUS.READY);
    assert.equal(lists.B, 1);
    const made = path.join(src, 'd', 'made.txt');
    assert.equal((await call(B.sock, CCU_OP.STAT, 0, made)).status, CCU_STATUS.ABSENT, 'the premise: B knows it absent');
    assert.equal(lists.B, 1, 'the premise: from its listing');

    assert.equal((await call(A.sock, CCU_OP.FETCH, CCU_FLAG_FOR_CREATE | CCU_FLAG_FOR_WRITE, made)).status, CCU_STATUS.READY);
    await fs.writeFile(path.join(A.mirror, made), 'from A');
    assert.equal((await call(A.sock, CCU_OP.DIRTY, 0, made)).status, CCU_STATUS.READY);
    assert.equal(await fs.readFile(made, 'utf8'), 'from A', 'the premise: the push landed');

    assert.equal((await call(B.sock, CCU_OP.STAT, 0, made)).status, CCU_STATUS.READY,
      "B answered from its pre-push listing — A's push did not reach it");
    assert.equal(lists.B, 2, 'B did not re-list the parent');
  } finally {
    for (const s of socks) s.destroy();
    for (const s of servers) await s.close();
    sys.dispose();
    await rmrf(box);
  }
});
