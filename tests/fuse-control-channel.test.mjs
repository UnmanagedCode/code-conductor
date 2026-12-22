// CC'S HALF OF THE CONTROL CHANNEL, over a real unix socket.
//
// The daemon's half is proven by the compiled policy driver
// (`fuse-union-policy.test.mjs`); this is the other side of the same wire, and
// it is deterministic — a temp source tree, a temp mirror, and frames written
// by hand. What it does NOT cover is the socket under libfuse's multithreaded
// loop and a daemon blocking on a reply, which are real-gate arms (R6).
//
// THE INVARIANT UNDER ALL OF IT: the handler touches the MIRROR and the SOURCE
// ROOT and never the mount. A FUSE thread is blocked on the reply to the frame
// being served, so a handler that stat'd anything under the union would be
// waiting on itself.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { promises as fs, openSync, closeSync, readFileSync, constants as fsConstants } from 'node:fs';
import { mkdtemp } from './tmpRegistry.mjs';
import { padPathTo, waitFor } from './helpers.mjs';
import { ControlServer, encodeRequest, decodeRequests, encodeReply,
         CCU_OP, CCU_STATUS, CCU_FLAG_FOR_CREATE, CCU_FLAG_FOR_WRITE, CCU_FLAG_REMOVED, CCU_FLAG_MODE_SET, CCU_MAGIC, CCU_REPLY_LEN } from '../src/systems/fuse/control.ts';
import { localDirSource } from '../src/systems/fuse/remoteSource.ts';
import { buildTierTable } from '../src/systems/fuse/tierTable.ts';
import { tierFixtureInput } from './tierFixture.mjs';
import { KNOWLEDGE_TTL_MS } from '../src/systems/fuse/remoteKnowledge.ts';

// THE MISS PATH, EVERY FRAME. Each read of this clock moves a whole TTL on, so
// nothing the control server records is fresh at its next frame and every case
// here drives the source exactly as a cold session does — which is what lets a
// case change the source between frames and expect the next one to see it.
// What a FRESH entry answers is pinned in tests/fuse-remote-knowledge.test.mjs
// and the knowledge describe of tests/fuse-control-channel.test.mjs.
function neverFresh() {
  let t = 0;
  return () => (t += KNOWLEDGE_TTL_MS);
}

const ENOENT = 2, EIO = 5, EACCES = 13;

// One request, one reply, on its own connection.
// `raw` lets a caller drive the helper with bytes of its own — used by the
// clean-FIN case, which needs a frame the server refuses to act on.
function call(sock, op, flags, p, raw) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    // Both listeners come OFF on either outcome — this helper runs once per
    // assertion on one long-lived socket, and a leaked `once('error')` per call
    // trips node's max-listeners warning by the eleventh test.
    const done = (fn, v) => {
      sock.off('data', onData); sock.off('error', onErr);
      sock.off('end', onEnd); sock.off('close', onEnd);
      fn(v);
    };
    const onErr = (e) => done(reject, e);
    // A SERVER-SIDE `destroy()` IS A CLEAN FIN, NOT AN `error`.
    // `ControlServer.close()` destroys every live connection, so a frame in
    // flight across a teardown ends this stream with no error event at all —
    // and settling on `data`/`error` alone hangs until the runner's timeout,
    // which reads as a wedged handler rather than as the close it is.
    const onEnd = () => done(reject, new Error(`control socket closed with no reply to op ${op} '${p}'`));
    const onData = (c) => {
      buf = Buffer.concat([buf, c]);
      if (buf.length < CCU_REPLY_LEN) return;
      done(resolve, { magic: buf.readUInt32BE(0), status: buf[4], err: buf.readInt32BE(6), raw: buf });
    };
    sock.on('data', onData);
    sock.on('error', onErr);
    sock.on('end', onEnd);
    sock.on('close', onEnd);
    sock.write(raw ?? encodeRequest(op, flags, p));
  });
}

const connect = (p) => new Promise((resolve, reject) => {
  const s = net.connect(p, () => resolve(s));
  s.once('error', reject);
});

describe('the control channel, cc side', () => {
  let box, srcRoot, mirror, sockPath, server, sock, logs, tiers;

  before(async () => {
    box = await mkdtemp('cc-ctl-');
    srcRoot = path.join(box, 'remote');
    mirror = path.join(box, 'mirror');
    sockPath = path.join(box, 'control.sock');
    await fs.mkdir(path.join(srcRoot, 'srv', 'app'), { recursive: true });
    await fs.mkdir(mirror, { recursive: true });
    logs = [];
    // THE PRODUCT'S OWN TABLE, not a transcribed one: the server's job is to
    // materialise exactly what the daemon would serve, and a hand-written table
    // here would let a derivation change pass unnoticed in the test that reads
    // it. `/srv/app/secrets` is an advertised exclude, so it renders `fail`.
    tiers = buildTierTable(tierFixtureInput({
      systemPath: '/srv/app', mirrorRoot: '/srv/app', exclude: ['/srv/app/secrets'],
    }));
    server = await ControlServer.listen({ now: neverFresh(),
      socketPath: sockPath, divergedRecord: `${sockPath}.diverged.json`, recoveredDir: `${sockPath}.recovered`, mirror, source: localDirSource(srcRoot), tiers,
      log: (l) => logs.push(l),
    });
    sock = await connect(sockPath);
  });
  after(async () => { sock?.destroy(); await server?.close(); });

  const at = (p) => path.join(srcRoot, p);
  const inMirror = (p) => path.join(mirror, p);

  // PINS: STAT mirrors the METADATA and moves no bytes. A stub `truncate`d to
  // the source's size is sparse, so a `stat` inside the chroot answers
  // truthfully and a directory listing costs no transfer; the bytes arrive on
  // FETCH. Dies if #shape copies content, or drops the size.
  test('STAT shapes a sparse stub with the source size, mode and mtime', async () => {
    await fs.writeFile(at('/srv/app/big.bin'), Buffer.alloc(4096, 7));
    await fs.chmod(at('/srv/app/big.bin'), 0o640);
    const want = await fs.stat(at('/srv/app/big.bin'));

    const r = await call(sock, CCU_OP.STAT, 0, '/srv/app/big.bin');
    assert.equal(r.magic, CCU_MAGIC);
    assert.equal(r.status, CCU_STATUS.READY);
    const got = await fs.stat(inMirror('/srv/app/big.bin'));
    assert.equal(got.size, 4096, 'the stub reports the source size');
    assert.equal(got.mode & 0o777, 0o640, 'and the source mode');
    assert.equal(Math.floor(got.mtimeMs), Math.floor(want.mtimeMs), 'and the source mtime');
    assert.equal((await fs.readFile(inMirror('/srv/app/big.bin'))).every(b => b === 0), true,
      'and NO bytes crossed — the stub is sparse zeroes until FETCH');
  });

  // PINS: an absent source is ABSENT+ENOENT *and* removes the stale mirror
  // entry, so a file deleted on the remote stops being visible locally rather
  // than lingering until the session ends.
  test('STAT on a vanished source is ABSENT and unmirrors the stale entry', async () => {
    await fs.writeFile(at('/srv/app/gone.txt'), 'x');
    await call(sock, CCU_OP.STAT, 0, '/srv/app/gone.txt');
    await fs.access(inMirror('/srv/app/gone.txt'));

    await fs.rm(at('/srv/app/gone.txt'));
    const r = await call(sock, CCU_OP.STAT, 0, '/srv/app/gone.txt');
    assert.equal(r.status, CCU_STATUS.ABSENT);
    assert.equal(r.err, ENOENT, 'cc chooses the errno, not the daemon');
    await assert.rejects(() => fs.access(inMirror('/srv/app/gone.txt')), 'the stale mirror entry survived');
  });

  // PINS: LIST creates the directory, shapes every child, and REMOVES mirror
  // children the source no longer has. Without the removal `readdir` shows
  // ghosts. Dies if the `want` set is dropped.
  test('LIST shapes every child and removes the ones the source lost', async () => {
    await fs.mkdir(at('/srv/app/d'), { recursive: true });
    await fs.writeFile(at('/srv/app/d/a.txt'), 'aa');
    await fs.writeFile(at('/srv/app/d/b.txt'), 'bb');
    await call(sock, CCU_OP.LIST, 0, '/srv/app/d');
    assert.deepEqual((await fs.readdir(inMirror('/srv/app/d'))).sort(), ['a.txt', 'b.txt']);

    await fs.rm(at('/srv/app/d/b.txt'));
    const r = await call(sock, CCU_OP.LIST, 0, '/srv/app/d');
    assert.equal(r.status, CCU_STATUS.READY);
    assert.deepEqual(await fs.readdir(inMirror('/srv/app/d')), ['a.txt'], 'b.txt lingered as a ghost');
  });

  test('LIST of a directory the source does not have is ABSENT', async () => {
    const r = await call(sock, CCU_OP.LIST, 0, '/srv/app/nope');
    assert.equal(r.status, CCU_STATUS.ABSENT);
    assert.equal(r.err, ENOENT);
  });

  // PINS: FETCH always copies, with no revalidation shortcut, so freshness at
  // open is exact — the contract the per-open revalidate rests on.
  // Dies if FETCH skips the copy when the stub's size already matches.
  test('FETCH copies the bytes, and copies them AGAIN when the source changes', async () => {
    await fs.writeFile(at('/srv/app/f.txt'), 'first');
    await call(sock, CCU_OP.FETCH, 0, '/srv/app/f.txt');
    assert.equal(await fs.readFile(inMirror('/srv/app/f.txt'), 'utf8'), 'first');

    // Same LENGTH, different bytes: a size-and-mtime shortcut would miss it.
    await fs.writeFile(at('/srv/app/f.txt'), 'SECON');
    await fs.utimes(at('/srv/app/f.txt'), new Date(0), new Date(0));
    const r = await call(sock, CCU_OP.FETCH, 0, '/srv/app/f.txt');
    assert.equal(r.status, CCU_STATUS.READY);
    assert.equal(await fs.readFile(inMirror('/srv/app/f.txt'), 'utf8'), 'SECON');
  });

  // PINS: `for_create` asks about the PARENT, because the path itself
  // legitimately does not exist yet — the create is what will make it.
  test('FETCH for_create makes the parent and does not refuse the absent child', async () => {
    const r = await call(sock, CCU_OP.FETCH, CCU_FLAG_FOR_CREATE, '/srv/app/d/new.txt');
    assert.equal(r.status, CCU_STATUS.READY, 'a create into an existing parent must be allowed');
    await fs.access(inMirror('/srv/app/d'));

    const r2 = await call(sock, CCU_OP.FETCH, CCU_FLAG_FOR_CREATE, '/srv/app/no/such/parent.txt');
    assert.equal(r2.status, CCU_STATUS.ABSENT, 'but a create with no parent on the source is not');
  });

  // PINS: DIRTY pushes back CARRYING THE MODE. An atomic write ends in a
  // rename, and a rename hands the replacement fresh permissions — so an
  // edited shell script silently loses its executable bit without this.
  test('DIRTY pushes the mirror copy back, executable bit and all', async () => {
    await fs.writeFile(at('/srv/app/run.sh'), '#!/bin/sh\nold\n');
    await call(sock, CCU_OP.FETCH, 0, '/srv/app/run.sh');
    await fs.writeFile(inMirror('/srv/app/run.sh'), '#!/bin/sh\nnew\n');
    await fs.chmod(inMirror('/srv/app/run.sh'), 0o755);

    const r = await call(sock, CCU_OP.DIRTY, 0, '/srv/app/run.sh');
    assert.equal(r.status, CCU_STATUS.READY);
    assert.equal(await fs.readFile(at('/srv/app/run.sh'), 'utf8'), '#!/bin/sh\nnew\n');
    assert.equal((await fs.stat(at('/srv/app/run.sh'))).mode & 0o777, 0o755, 'the mode did not cross');
  });

  // PINS THE CREATE WINDOW, and it is a defect the real gate found (R3): a file
  // created through the union exists in the MIRROR from `create` and on the
  // SOURCE only once `release` pushes it. libfuse issues a `getattr`
  // immediately after every `create`, so cc is asked about the path inside that
  // window — and answering ABSENT there fails the create AND deletes the file
  // the worker just wrote, because #stat removes what the source no longer has.
  test('a file created through the union survives the getattr before its push', async () => {
    const p = '/srv/app/created.txt';
    // The create: FETCH with for_create, on a path the source does not have.
    const created = await call(sock, CCU_OP.FETCH, CCU_FLAG_FOR_CREATE, p);
    assert.equal(created.status, CCU_STATUS.READY);
    // The daemon then writes it into the mirror, exactly as pt_create does.
    await fs.writeFile(inMirror(p), 'written but not pushed');

    const after = await call(sock, CCU_OP.STAT, 0, p);
    assert.equal(after.status, CCU_STATUS.READY, 'the post-create getattr reported the file absent');
    assert.equal(await fs.readFile(inMirror(p), 'utf8'), 'written but not pushed',
      'the stale-entry removal deleted a file that was never on the source');

    // A LIST of the parent must not reap it as a ghost either.
    await call(sock, CCU_OP.LIST, 0, '/srv/app');
    await fs.access(inMirror(p));

    // And once the push lands, the protection is dropped: the path is now the
    // source's, so a later deletion there is an ordinary stale entry again.
    assert.equal((await call(sock, CCU_OP.DIRTY, 0, p)).status, CCU_STATUS.READY);
    assert.equal(await fs.readFile(at(p), 'utf8'), 'written but not pushed');
    await fs.rm(at(p));
    assert.equal((await call(sock, CCU_OP.STAT, 0, p)).status, CCU_STATUS.ABSENT);
    await assert.rejects(() => fs.access(inMirror(p)), 'the entry stayed protected after its push');
  });

  // PINS the self-healing half: a locally created path whose mirror file has
  // gone leaves nothing to protect, so it must stop being reported present.
  test('a created-then-unlinked path stops being reported present', async () => {
    const p = '/srv/app/ephemeral.txt';
    assert.equal((await call(sock, CCU_OP.FETCH, CCU_FLAG_FOR_CREATE, p)).status, CCU_STATUS.READY);
    await fs.writeFile(inMirror(p), 'x');
    assert.equal((await call(sock, CCU_OP.STAT, 0, p)).status, CCU_STATUS.READY);
    await fs.rm(inMirror(p));                       // as pt_unlink would
    assert.equal((await call(sock, CCU_OP.STAT, 0, p)).status, CCU_STATUS.ABSENT);
  });

  // ── THE FOUR DATA-LOSS ROUTES ─────────────────────────────────────────────
  //
  // All four had one root cause: the mirror is BOTH a cache cc manages and the
  // statement of what the worker did, and cc was inferring the second from the
  // first. Each test names the mutation it must die under, because a route
  // closed by a design change with no test that dies without it is not closed.

  // (a) THE WRITE WINDOW. Writes go straight into the mirror inode through the
  // worker's fd, so between the open's FETCH and the release's DIRTY there is
  // NO FRAME AT THAT PATH — nothing for the per-path queue to order. Unless the
  // claim holds them off, any STAT, second FETCH, or LIST of the parent
  // re-shapes the open inode to the source's size and destroys the unpushed
  // bytes.
  //
  // DIES UNDER: dropping the `#claimHolds` guard from `#stat`, from `#fetch`,
  // or the `#claimed.has(child)` skip from `#list`.
  test('(a) a claimed path is not re-shaped by a STAT, a LIST or a second FETCH', async () => {
    const p = '/srv/app/one.txt';
    await fs.writeFile(at(p), 'SOURCE-SHORT\n');

    // The open: a writable handle takes the claim — AND STILL MATERIALISES.
    // A worker opening an existing file for write needs its current bytes, so
    // the claim check must read the state BEFORE this frame's own claim. If it
    // did not, every write-open would see an empty file.
    await fs.rm(inMirror(p), { force: true });
    assert.equal((await call(sock, CCU_OP.FETCH, CCU_FLAG_FOR_WRITE, p)).status, CCU_STATUS.READY);
    assert.equal(await fs.readFile(inMirror(p), 'utf8'), 'SOURCE-SHORT\n',
      'the taking FETCH short-circuited and never materialised');
    // The worker writes through its fd — more bytes than the source has.
    const written = 'WORKER-WROTE-MUCH-MORE-THAN-THE-SOURCE-HAS\n';
    await fs.writeFile(inMirror(p), written);

    // Every frame that would clobber it, including a LIST of the parent, which
    // is a DIFFERENT queue key and so never serialises against the write.
    assert.equal((await call(sock, CCU_OP.STAT, 0, p)).status, CCU_STATUS.READY);
    assert.equal((await call(sock, CCU_OP.LIST, 0, '/srv/app')).status, CCU_STATUS.READY);
    assert.equal((await call(sock, CCU_OP.FETCH, 0, p)).status, CCU_STATUS.READY);
    assert.equal(await fs.readFile(inMirror(p), 'utf8'), written,
      'the unpushed bytes were destroyed while the handle was open');

    // …and the release pushes what the worker actually wrote, not a mix.
    assert.equal((await call(sock, CCU_OP.DIRTY, 0, p)).status, CCU_STATUS.READY);
    assert.equal(await fs.readFile(at(p), 'utf8'), written);

    // NON-VACUITY: once the claim is released the cache resumes, so the guard
    // is scoped to the window and not a blanket "never re-shape".
    await fs.writeFile(at(p), 'SOURCE-CHANGED\n');
    assert.equal((await call(sock, CCU_OP.FETCH, 0, p)).status, CCU_STATUS.READY);
    assert.equal(await fs.readFile(inMirror(p), 'utf8'), 'SOURCE-CHANGED\n');
  });

  // (b) A TRANSIENT READ ERROR IS NOT ABSENCE. `stat`/`list` swallowing every
  // errno into `null` makes the handler unmirror a live entry, and the
  // reconcile then deletes the SOURCE file. A single failed `readdir` takes the
  // whole directory with it.
  //
  // DIES UNDER: `isSourceError` collapsed back into `null`, in `#stat`,
  // `#list` or `#fetch`.
  test('(b) a source that fails once refuses, and removes nothing', async () => {
    const p = '/srv/app/flaky.txt';
    await fs.writeFile(at(p), 'REAL\n');
    let failStat = 0, failList = 0;
    const base = localDirSource(srcRoot);
    const flaky = {
      ...base,
      stat: async (q) => (failStat-- > 0 ? { error: 'EMFILE: too many open files' } : base.stat(q)),
      list: async (q) => (failList-- > 0 ? { error: 'EMFILE: too many open files' } : base.list(q)),
    };
    const srv = await ControlServer.listen({ now: neverFresh(),
      socketPath: path.join(box, 'flaky.sock'), divergedRecord: `${path.join(box, 'flaky.sock')}.diverged.json`, recoveredDir: `${path.join(box, 'flaky.sock')}.recovered`, mirror, source: flaky, tiers, log: () => {},
    });
    const c = await connect(srv.socketPath);
    try {
      await call(c, CCU_OP.FETCH, 0, p);                       // materialise it
      assert.equal(await fs.readFile(inMirror(p), 'utf8'), 'REAL\n');

      // A STAT miss asks by LISTING the parent and falls back to the path's
      // own stat when that fails, so the source cannot answer only when both
      // fail.
      failList = 1; failStat = 1;
      const r = await call(c, CCU_OP.STAT, 0, p);
      assert.equal(r.status, CCU_STATUS.REFUSED, 'a read error was reported as absence');
      assert.equal(r.err, EIO);
      assert.equal(await fs.readFile(inMirror(p), 'utf8'), 'REAL\n',
        'the mirror entry was removed on a transient read error');

      failList = 1;
      const l = await call(c, CCU_OP.LIST, 0, '/srv/app');
      assert.equal(l.status, CCU_STATUS.REFUSED);
      assert.equal(await fs.readFile(inMirror(p), 'utf8'), 'REAL\n',
        'a failed readdir unmirrored the whole directory');

      // …and the SOURCE file is untouched throughout, which is the loss.
      assert.equal(await fs.readFile(at(p), 'utf8'), 'REAL\n');
    } finally { c.destroy(); await srv.close(); }
  });

  // (c) A RE-MATERIALISE BETWEEN THE MUTATION AND THE RECONCILE. The daemon
  // unlinks `mirror/p` and sends DIRTY; a STAT arriving between them is a
  // separate queue entry and re-creates `p` as a sparse zero-stub, which the
  // reconcile then copies onto the source — `rm` reporting success, the dirent
  // surviving, the bytes zeroed.
  //
  // DIES UNDER: dropping the `#claimHolds` guard from `#stat`, or inferring the
  // removal from the mirror instead of reading the REMOVED bit.
  test('(c) a STAT between the unlink and its reconcile cannot resurrect the path', async () => {
    const p = '/srv/app/doomed-c.txt';
    await fs.writeFile(at(p), 'REAL-CONTENT\n');
    assert.equal((await call(sock, CCU_OP.FETCH, CCU_FLAG_FOR_WRITE, p)).status, CCU_STATUS.READY);
    await fs.rm(inMirror(p));                                   // as pt_unlink would

    // THE INTERLOPER, and what it must answer: the source still has the file,
    // but the worker has removed it from the mirror, so a claimed path with no
    // mirror entry is ABSENT — reported from the claim, never re-created. A
    // zero-stub here is what the reconcile would then copy onto the source.
    const mid = await call(sock, CCU_OP.STAT, 0, p);
    assert.equal(mid.status, CCU_STATUS.ABSENT);
    await assert.rejects(() => fs.access(inMirror(p)),
      'the claimed path was re-stubbed between the unlink and its reconcile');
    assert.equal(await fs.readFile(at(p), 'utf8'), 'REAL-CONTENT\n',
      'the source was touched before the reconcile said so');

    assert.equal((await call(sock, CCU_OP.DIRTY, CCU_FLAG_REMOVED, p)).status, CCU_STATUS.READY);
    await assert.rejects(() => fs.access(at(p)), 'the deletion did not land');
  });

  // (d) TEARDOWN MUST NOT MANUFACTURE AN ABSENCE. `close()` destroys sockets
  // but does not stop an already-dequeued handler, and teardown's next act is
  // `rm -rf` of the run directory — so a handler running across it saw a mirror
  // that was being deleted.
  //
  // DIES UNDER: dropping the `#inflight` drain from `close()`, or the
  // `#closing` refusal from `#handle`.
  test('(d) close() waits for an in-flight handler and refuses anything after it', async () => {
    const p = '/srv/app/inflight.txt';
    await fs.writeFile(at(p), 'BEFORE\n');
    // `held` is resolved in the `finally` below whatever happens, so a failing
    // assertion cannot leave the handler blocked. It is given a deadline of its
    // own too, so the handler cannot outlive the test even if `release` is
    // somehow never reached.
    // `unref`'d, or the deadline itself keeps the event loop alive after the
    // test returns and the FILE never reports.
    let release; const held = Promise.race([
      new Promise((r) => { release = r; }),
      new Promise((r) => { setTimeout(r, 20_000).unref(); }),
    ]);
    let started; const entered = new Promise((r) => { started = r; });
    let pushed = false;
    const base = localDirSource(srcRoot);
    const slow = {
      ...base,
      push: async (src, q) => { started(); await held; pushed = true; return base.push(src, q); },
    };
    const srv = await ControlServer.listen({ now: neverFresh(),
      socketPath: path.join(box, 'slow.sock'), divergedRecord: `${path.join(box, 'slow.sock')}.diverged.json`, recoveredDir: `${path.join(box, 'slow.sock')}.recovered`, mirror, source: slow, tiers, log: () => {},
    });
    const c = await connect(srv.socketPath);
    const c2 = await connect(srv.socketPath);
    let closing = Promise.resolve();
    try {
      await call(c, CCU_OP.FETCH, CCU_FLAG_FOR_WRITE, p);
      await fs.writeFile(inMirror(p), 'IN FLIGHT\n');
      // Caught at creation: `close()` destroys the socket after the drain, so
      // whether this reply lands is a race the test does not need to win — the
      // assertion is that the HANDLER ran to completion before close returned.
      const inFlight = call(c, CCU_OP.DIRTY, 0, p).catch((e) => e);
      // DETERMINISTIC: wait until the handler is genuinely inside `push`
      // before closing. Racing `close()` against the frame's arrival would
      // pass with an empty in-flight map and prove nothing.
      await entered;

      let closed = false;
      closing = srv.close().then(() => { closed = true; });
      await new Promise((r) => setTimeout(r, 30));

      // THE `#closing` HALF, on a SECOND connection opened before the close.
      // Two earlier cuts were wrong: one connected after `close()` resolved,
      // by which time the listener was gone and the arm was dead code; the
      // other reused `c`, whose reply chain is serialised behind the blocked
      // handler, so the frame could not be dispatched until after the drain.
      // A separate socket dispatches immediately, which is the state that
      // matters — a frame arriving mid-drain must not start against a mirror
      // about to be deleted.
      const late = await call(c2, CCU_OP.STAT, 0, '/srv/app/two.txt').catch(() => null);
      assert.ok(late, 'the late frame got no reply at all');
      assert.equal(late.status, CCU_STATUS.REFUSED, 'a frame ran after close() began');
      assert.equal(late.err, EIO);
      assert.equal(closed, false, 'close() returned while a handler was still running');
      assert.equal(pushed, false);

      release();
      await closing;
      assert.equal(pushed, true, 'the in-flight handler was abandoned rather than drained');
      await inFlight;
      assert.equal(await fs.readFile(at(p), 'utf8'), 'IN FLIGHT\n');


    } finally {
      // RELEASED HERE, NOT ONLY ON THE HAPPY PATH. On the happy path alone any
      // failing assertion above skips `release()`, and `srv.close()` then awaits
      // the drain of a handler that can never finish — so the test WEDGES
      // instead of failing, and a mutation prover gets TIMEOUT rather than a
      // graded verdict. In CI that hangs rather than reds, which is worse than a
      // failure. A test whose cleanup depends on its own assertions passing
      // cannot fail cleanly.
      release();
      await Promise.race([closing, new Promise((r) => { setTimeout(r, 5000).unref(); })]);
      c.destroy(); c2.destroy();
      await srv.close().catch(() => {});
    }
  });

  // F6 — THE CLAIM SURVIVES A flush, and is released only by the close.
  // `flush` fires once per `close` of a DUPLICATED descriptor while the
  // original handle stays open. Releasing the claim there left the next write
  // batch on that handle unprotected and reopened the whole destruction
  // window — so a DIRTY carrying FOR_WRITE reconciles without releasing.
  //
  // DIES UNDER: `#dirty` releasing unconditionally, or `pt_flush` sending a
  // bare DIRTY.
  test('a flush reconciles without releasing the claim; the close releases it', async () => {
    const p = '/srv/app/dup.log';
    await fs.writeFile(at(p), 'ORIGINAL\n');
    assert.equal((await call(sock, CCU_OP.FETCH, CCU_FLAG_FOR_WRITE, p)).status, CCU_STATUS.READY);

    // The worker writes and a duplicate closes: flush pushes, handle open.
    await fs.writeFile(inMirror(p), 'FIRST BATCH\n');
    assert.equal((await call(sock, CCU_OP.DIRTY, CCU_FLAG_FOR_WRITE, p)).status, CCU_STATUS.READY);
    assert.equal(await fs.readFile(at(p), 'utf8'), 'FIRST BATCH\n');

    // THE CLAIM MUST STILL HOLD: the next write batch goes into the same
    // inode, and a STAT arriving now must not re-shape it.
    await fs.writeFile(inMirror(p), 'FIRST BATCH\nSECOND BATCH\n');
    assert.equal((await call(sock, CCU_OP.STAT, 0, p)).status, CCU_STATUS.READY);
    assert.equal(await fs.readFile(inMirror(p), 'utf8'), 'FIRST BATCH\nSECOND BATCH\n',
      'the second write batch was destroyed — the claim did not survive the flush');

    // The close releases, and pushes what the handle finally held.
    assert.equal((await call(sock, CCU_OP.DIRTY, 0, p)).status, CCU_STATUS.READY);
    assert.equal(await fs.readFile(at(p), 'utf8'), 'FIRST BATCH\nSECOND BATCH\n');

    // NON-VACUITY: released, so the cache is managing the path again.
    await fs.writeFile(at(p), 'SOURCE MOVED ON\n');
    assert.equal((await call(sock, CCU_OP.FETCH, 0, p)).status, CCU_STATUS.READY);
    assert.equal(await fs.readFile(inMirror(p), 'utf8'), 'SOURCE MOVED ON\n');
  });

  // F2 — A CLAIM SURVIVES ONLY A READY. A FETCH that fails must leave none, or
  // the path becomes a blackhole: STAT answers ABSENT from the claim, LIST
  // skips shaping the child, a read-only open short-circuits READY and then
  // fails ENOENT, and a read sends no DIRTY, so nothing ever releases it.
  //
  // DIES UNDER: removing the `reply[4] !== READY` release from `#fetch`.
  test('a FETCH that fails leaves no claim behind', async () => {
    const p = '/srv/app/nodir/new.txt';
    // for_create with an absent PARENT: the frame fails.
    const r = await call(sock, CCU_OP.FETCH, CCU_FLAG_FOR_CREATE | CCU_FLAG_FOR_WRITE, p);
    assert.equal(r.status, CCU_STATUS.ABSENT);

    // The source gains the file later — through any channel.
    await fs.mkdir(path.dirname(at(p)), { recursive: true });
    await fs.writeFile(at(p), 'ARRIVED LATER\n');

    // …and it must be reachable. A leaked claim made this ABSENT for the rest
    // of the session whatever the source held.
    assert.equal((await call(sock, CCU_OP.STAT, 0, p)).status, CCU_STATUS.READY);
    assert.equal((await call(sock, CCU_OP.FETCH, 0, p)).status, CCU_STATUS.READY);
    assert.equal(await fs.readFile(inMirror(p), 'utf8'), 'ARRIVED LATER\n');
  });

  // P1 — A THROW OUT OF THE BODY RELEASES THE CLAIM TOO. The wrapper's whole
  // selling point is that a failure path added later cannot forget, and only
  // its REPLY arm was driven — the `catch` arm was unmeasured, so a throw left
  // the per-path blackhole the wrapper exists to prevent.
  //
  // DIES UNDER: deleting `this.#claimed.delete(p)` from the catch arm.
  test('a FETCH whose source THROWS leaves no claim behind', async () => {
    const p = '/srv/app/thrower.txt';
    await fs.writeFile(at(p), 'REAL\n');
    let boom = 0;
    const base = localDirSource(srcRoot);
    const throwy = {
      ...base,
      // REJECTS rather than returning {error}: an exception is not a value the
      // handler inspects, so it takes a different path out of the body.
      stat: async (q) => { if (boom-- > 0) throw new Error('EIO: source exploded'); return base.stat(q); },
    };
    const srv = await ControlServer.listen({ now: neverFresh(),
      socketPath: path.join(box, 'throwy.sock'), divergedRecord: `${path.join(box, 'throwy.sock')}.diverged.json`, recoveredDir: `${path.join(box, 'throwy.sock')}.recovered`, mirror, source: throwy, tiers, log: () => {},
    });
    const c = await connect(srv.socketPath);
    try {
      boom = 1;
      const r = await call(c, CCU_OP.FETCH, CCU_FLAG_FOR_WRITE, p);
      assert.equal(r.status, CCU_STATUS.REFUSED, 'a throw was not reported');

      // THE PATH MUST STILL BE REACHABLE. A leaked claim makes STAT answer
      // ABSENT from it whatever the source holds, for the rest of the session.
      assert.equal((await call(c, CCU_OP.STAT, 0, p)).status, CCU_STATUS.READY,
        'the throw leaked a claim — this path is now a blackhole');
      assert.equal((await call(c, CCU_OP.FETCH, 0, p)).status, CCU_STATUS.READY);
      assert.equal(await fs.readFile(inMirror(p), 'utf8'), 'REAL\n');
    } finally { c.destroy(); await srv.close(); }
  });

  // P2 — A LIST OF A CLAIMED DIRECTORY WHOSE SOURCE ENTRY HAS VANISHED must not
  // unmirror it. Route (a) LISTs the PARENT of a claimed file, which is a
  // different guard; this is the arm where the claimed path is the directory
  // being listed, and the mirror entry the worker holds is what gets destroyed.
  //
  // DIES UNDER: dropping `if (this.#claimHeld(p)) return READY;` from #list's
  // `kids === null` arm.
  test('a LIST of a claimed directory the source lost keeps the mirror entry', async () => {
    const d = '/srv/app/claimeddir';
    await fs.mkdir(at(d), { recursive: true });
    await fs.writeFile(path.join(at(d), 'inside.txt'), 'HELD\n');

    // The worker claims the directory, as `rmdir`/`mkdir` on it would.
    assert.equal((await call(sock, CCU_OP.FETCH, CCU_FLAG_FOR_WRITE, d)).status, CCU_STATUS.READY);
    await fs.mkdir(inMirror(d), { recursive: true });
    await fs.writeFile(path.join(inMirror(d), 'worker.txt'), 'UNPUSHED\n');

    // The source loses it out from under the claim.
    await fs.rm(at(d), { recursive: true, force: true });

    const r = await call(sock, CCU_OP.LIST, 0, d);
    assert.equal(r.status, CCU_STATUS.READY, 'a claimed directory was reported absent');
    assert.equal(await fs.readFile(path.join(inMirror(d), 'worker.txt'), 'utf8'), 'UNPUSHED\n',
      'the claimed directory the worker holds was unmirrored');

    // NON-VACUITY: an UNCLAIMED directory the source lost is still unmirrored,
    // so the guard is scoped to the claim and not a blanket "never unmirror".
    const e = '/srv/app/looseddir';
    await fs.mkdir(at(e), { recursive: true });
    assert.equal((await call(sock, CCU_OP.LIST, 0, e)).status, CCU_STATUS.READY);
    await fs.rm(at(e), { recursive: true, force: true });
    assert.equal((await call(sock, CCU_OP.LIST, 0, e)).status, CCU_STATUS.ABSENT);
    await assert.rejects(() => fs.access(inMirror(e)));
  });

  // P3 — THE UNCLAIMED-ABSENT DIRTY ARM, in both directions. It is REACHABLE:
  // a worker that unlinks a file it still holds open (`exec 3>f; rm f; exec
  // 3>&-`) sends DIRTY+REMOVED from the unlink, which releases the claim, and
  // then the close's flush/release send a bit-clear DIRTY at a path that is now
  // absent AND unclaimed. That op's reconcile already landed, so READY is the
  // truthful answer and REFUSED would fail an op that succeeded.
  //
  // The CLAIMED complement is the opposite answer: cc was holding the entry for
  // a worker and has lost it, which is cc's own failure and must refuse.
  //
  // DIES UNDER: swapping either arm's answer for the other's.
  test('a bit-clear DIRTY at an absent mirror entry: READY if unclaimed, REFUSED if claimed', async () => {
    const p = '/srv/app/reclaimed.txt';
    await fs.writeFile(at(p), 'ORIGINAL\n');

    // UNCLAIMED — the unlink already reconciled this path.
    assert.equal((await call(sock, CCU_OP.FETCH, CCU_FLAG_FOR_WRITE, p)).status, CCU_STATUS.READY);
    await fs.rm(inMirror(p));
    assert.equal((await call(sock, CCU_OP.DIRTY, CCU_FLAG_REMOVED, p)).status, CCU_STATUS.READY);
    // …and now the still-open handle closes.
    const late = await call(sock, CCU_OP.DIRTY, 0, p);
    assert.equal(late.status, CCU_STATUS.READY,
      'an op whose reconcile already landed was told it failed');

    // CLAIMED — cc is holding the entry and has lost it. That is cc's failure,
    // and the worker must hear about it rather than believe the write landed.
    const q = '/srv/app/lostbycc.txt';
    await fs.writeFile(at(q), 'ORIGINAL\n');
    assert.equal((await call(sock, CCU_OP.FETCH, CCU_FLAG_FOR_WRITE, q)).status, CCU_STATUS.READY);
    await fs.rm(inMirror(q));
    const held = await call(sock, CCU_OP.DIRTY, 0, q);
    assert.equal(held.status, CCU_STATUS.REFUSED, 'cc losing a claimed entry was reported as success');
    assert.equal(held.err, EIO);
  });

  // ── THE RECONCILE ─────────────────────────────────────────────────────────
  //
  // `DIRTY` means "the mirror at P is authoritative — make the source match
  // it", and that generality is what lets every mutating op land through ONE
  // frame instead of a frame per op. These are its branches. Each one is a
  // project-tier mutation that, before this, changed the mirror and reached the
  // system never.

  // mkdir. Dies if the reconcile only handles files.
  test('DIRTY lands a directory the mirror gained', async () => {
    const p = '/srv/app/newdir';
    // A mkdir is a create claim, which is what declares the directory's mode.
    await call(sock, CCU_OP.FETCH, CCU_FLAG_FOR_CREATE | CCU_FLAG_FOR_WRITE, p);
    await fs.mkdir(inMirror(p), { recursive: true });
    await fs.chmod(inMirror(p), 0o750);
    const r = await call(sock, CCU_OP.DIRTY, 0, p);
    assert.equal(r.status, CCU_STATUS.READY);
    const st = await fs.lstat(at(p));
    assert.equal(st.isDirectory(), true, 'the directory never reached the source');
    assert.equal(st.mode & 0o777, 0o750);
  });

  // unlink. Dies if an absent mirror entry is treated as "nothing to do" —
  // which is what let `rm` report success while the file resurrected.
  test('DIRTY lands a deletion the mirror made', async () => {
    const p = '/srv/app/doomed.txt';
    await fs.writeFile(at(p), 'still here');
    await call(sock, CCU_OP.FETCH, 0, p);
    await fs.rm(inMirror(p));                       // as pt_unlink would
    const r = await call(sock, CCU_OP.DIRTY, CCU_FLAG_REMOVED, p);
    assert.equal(r.status, CCU_STATUS.READY);
    await assert.rejects(() => fs.access(at(p)), 'the file survived on the source');
  });

  // rmdir, and the reason the removal is NON-RECURSIVE. The mirror may be
  // sparser than the source, so a source directory with children the worker
  // never saw must refuse rather than be deleted — and the op then fails.
  test('DIRTY refuses to delete a source directory the mirror never fully held', async () => {
    const p = '/srv/app/deep';
    await fs.mkdir(at(p), { recursive: true });
    await fs.writeFile(path.join(at(p), 'unseen.txt'), 'never mirrored');
    await fs.mkdir(inMirror(p), { recursive: true });
    await fs.rmdir(inMirror(p));                    // as pt_rmdir would
    const r = await call(sock, CCU_OP.DIRTY, CCU_FLAG_REMOVED, p);
    assert.equal(r.status, CCU_STATUS.REFUSED, 'a subtree the worker never saw was deleted');
    assert.equal(r.err, EIO);
    await fs.access(path.join(at(p), 'unseen.txt'));
    // …and an EMPTY one does land, so the refusal above is the non-empty case
    // and not a blanket inability.
    const q = '/srv/app/empty';
    await fs.mkdir(at(q), { recursive: true });
    await fs.mkdir(inMirror(q), { recursive: true });
    await fs.rmdir(inMirror(q));
    assert.equal((await call(sock, CCU_OP.DIRTY, CCU_FLAG_REMOVED, q)).status, CCU_STATUS.READY);
    await assert.rejects(() => fs.access(at(q)));
  });

  // rename, which is two reconciles: the old name is absent from the mirror and
  // the new one is present, exactly as `pt_rename` pushes both ends.
  test('DIRTY on both ends lands a rename', async () => {
    const from = '/srv/app/before.txt', to = '/srv/app/after.txt';
    await fs.writeFile(at(from), 'moved bytes');
    await call(sock, CCU_OP.FETCH, 0, from);
    await fs.rename(inMirror(from), inMirror(to));  // as pt_rename would
    assert.equal((await call(sock, CCU_OP.DIRTY, CCU_FLAG_REMOVED, from)).status, CCU_STATUS.READY);
    assert.equal((await call(sock, CCU_OP.DIRTY, 0, to)).status, CCU_STATUS.READY);
    await assert.rejects(() => fs.access(at(from)), 'the old name survived');
    assert.equal(await fs.readFile(at(to), 'utf8'), 'moved bytes');
  });

  // chmod and utimens: the reconcile carries mode AND times, because "make the
  // source match the mirror entry" is what it means.
  test('DIRTY lands a mode and an mtime change', async () => {
    const p = '/srv/app/perm.sh';
    await fs.writeFile(at(p), '#!/bin/sh\n');
    await call(sock, CCU_OP.FETCH, 0, p);
    await fs.chmod(inMirror(p), 0o755);
    await fs.utimes(inMirror(p), new Date(60_000), new Date(60_000));
    assert.equal((await call(sock, CCU_OP.DIRTY, 0, p)).status, CCU_STATUS.READY);
    const st = await fs.stat(at(p));
    assert.equal(st.mode & 0o777, 0o755);
    assert.equal(Math.floor(st.mtimeMs), 60_000);
  });

  // symlink, the fourth kind RemoteStat can express.
  test('DIRTY lands a symlink, and re-points one that moved', async () => {
    const p = '/srv/app/newlink';
    await fs.symlink('one.txt', inMirror(p));
    assert.equal((await call(sock, CCU_OP.DIRTY, 0, p)).status, CCU_STATUS.READY);
    assert.equal(await fs.readlink(at(p)), 'one.txt');
    await fs.rm(inMirror(p)); await fs.symlink('two.txt', inMirror(p));
    assert.equal((await call(sock, CCU_OP.DIRTY, 0, p)).status, CCU_STATUS.READY);
    assert.equal(await fs.readlink(at(p)), 'two.txt');
  });

  // A source entry of the WRONG KIND is replaced, not adjusted — a file that
  // became a directory in the mirror cannot be chmod'd into one on the source.
  test('DIRTY replaces a source entry whose kind changed', async () => {
    const p = '/srv/app/wasfile';
    await fs.writeFile(at(p), 'a file');
    await fs.rm(inMirror(p), { force: true });
    await fs.mkdir(inMirror(p), { recursive: true });
    assert.equal((await call(sock, CCU_OP.DIRTY, 0, p)).status, CCU_STATUS.READY);
    assert.equal((await fs.lstat(at(p))).isDirectory(), true);
  });

  // PINS: a mirror entry of the WRONG KIND is replaced, not adjusted — a
  // directory that became a file on the source cannot be chmod'd into one.
  test('a kind change replaces the mirror entry', async () => {
    await fs.mkdir(at('/srv/app/flip'), { recursive: true });
    await call(sock, CCU_OP.STAT, 0, '/srv/app/flip');
    assert.equal((await fs.lstat(inMirror('/srv/app/flip'))).isDirectory(), true);

    await fs.rmdir(at('/srv/app/flip'));
    await fs.writeFile(at('/srv/app/flip'), 'now a file');
    await call(sock, CCU_OP.STAT, 0, '/srv/app/flip');
    assert.equal((await fs.lstat(inMirror('/srv/app/flip'))).isFile(), true);
  });

  test('a symlink is mirrored as a symlink, and re-pointed when it moves', async () => {
    await fs.symlink('a.txt', at('/srv/app/link'));
    await call(sock, CCU_OP.STAT, 0, '/srv/app/link');
    assert.equal(await fs.readlink(inMirror('/srv/app/link')), 'a.txt');

    await fs.rm(at('/srv/app/link'));
    await fs.symlink('b.txt', at('/srv/app/link'));
    await call(sock, CCU_OP.STAT, 0, '/srv/app/link');
    assert.equal(await fs.readlink(inMirror('/srv/app/link')), 'b.txt');
  });

  // PINS: AN EXCLUDED PATH IS NOT MATERIALISED, NAME OR METADATA. The daemon
  // suppresses a `fail` child from a listing on the way out; this is the half
  // that keeps it from being written to this machine at all — its size, mode
  // and mtime are exactly what the exclusion withholds, and a `#shape`d stub
  // would put all three in the mirror and the name in the parent's readdir.
  //
  // Dies if `#list` drops the tier filter, or if `#handle` stops refusing a
  // non-project path.
  test('an excluded child is neither served nor shaped into the mirror', async () => {
    await fs.mkdir(at('/srv/app/secrets'), { recursive: true });
    await fs.writeFile(at('/srv/app/secrets/key.pem'), 'PRIVATE-KEY-BYTES');
    await fs.writeFile(at('/srv/app/ordinary.txt'), 'fine');

    // Asked about directly: refused, and cc chooses the errno.
    const direct = await call(sock, CCU_OP.STAT, 0, '/srv/app/secrets/key.pem');
    assert.equal(direct.status, CCU_STATUS.REFUSED);
    assert.equal(direct.err, EACCES);

    // And reached as a CHILD of a directory that IS served: the listing must
    // carry the sibling and not the excluded one.
    const listed = await call(sock, CCU_OP.LIST, 0, '/srv/app');
    assert.equal(listed.status, CCU_STATUS.READY);
    const names = await fs.readdir(inMirror('/srv/app'));
    assert.ok(names.includes('ordinary.txt'), names.join(','));
    assert.ok(!names.includes('secrets'), `the excluded name reached the mirror: ${names.join(',')}`);
    await assert.rejects(() => fs.access(inMirror('/srv/app/secrets')));
  });

  // PINS: the serialisation key is the PATH, so a STAT waits on an in-flight
  // FETCH of the same path. With the op in the key it does not, and #shape's
  // truncate re-shapes the mirror copy to the source's size underneath a
  // writable handle — destroying bytes the DIRTY then pushes as a mangled copy.
  test('a STAT waits on an in-flight FETCH of the same path', async () => {
    const p = '/srv/app/slow.txt';
    await fs.writeFile(at(p), 'SOURCE-BYTES');
    // A source whose fetch is slow enough to overlap, wrapping the real one so
    // everything else about it stays the product's.
    const base = localDirSource(srcRoot);
    let fetching = false, overlapped = false;
    const slow = {
      ...base,
      async fetch(q, dest) {
        fetching = true;
        await new Promise(r => setTimeout(r, 60));
        const out = await base.fetch(q, dest);
        fetching = false;
        return out;
      },
      async stat(q) { if (fetching && q === p) overlapped = true; return base.stat(q); },
    };
    const s2 = await ControlServer.listen({ now: neverFresh(),
      socketPath: path.join(box, 'ctl2.sock'), divergedRecord: `${path.join(box, 'ctl2.sock')}.diverged.json`, recoveredDir: `${path.join(box, 'ctl2.sock')}.recovered`, mirror, source: slow, tiers, log: (l) => logs.push(l),
    });
    const c2 = await connect(s2.socketPath);
    try {
      const fetch = call(c2, CCU_OP.FETCH, 0, p);
      await waitFor(() => fetching, { timeout: 5000 });
      const stat = await Promise.race([
        call(c2, CCU_OP.STAT, 0, p).then(() => 'stat-first'),
        fetch.then(() => 'fetch-first'),
      ]);
      assert.equal(stat, 'fetch-first', 'a STAT overtook an in-flight FETCH of the same path');
      assert.equal(overlapped, false, 'the STAT reached the source while the FETCH was still running');
    } finally { c2.destroy(); await s2.close(); }
  });

  // PINS: the handler writes ONLY inside the mirror. The daemon's paths come
  // from the kernel and are normalised, so this is a belt on a brace — but the
  // mirror is the one directory cc writes on a worker's behalf.
  test('a path escaping the mirror is REFUSED, not clamped', async () => {
    const r = await call(sock, CCU_OP.STAT, 0, '/../../escape');
    assert.equal(r.status, CCU_STATUS.REFUSED);
    assert.equal(r.err, EACCES);
    await assert.rejects(() => fs.access(path.join(box, 'escape')));
  });

  test('an unknown op is REFUSED with EIO and logged', async () => {
    const before = logs.length;
    const r = await call(sock, 99, 0, '/srv/app');
    assert.equal(r.status, CCU_STATUS.REFUSED);
    assert.equal(r.err, EIO);
    assert.ok(logs.slice(before).some(l => l.includes('unknown op 99')), logs.slice(before).join('|'));
  });

  // PINS: replies leave in REQUEST ORDER even though the handlers are async.
  // A daemon thread reads exactly one reply per request off a stream; reorder
  // them and every answer after the first is attributed to the wrong path.
  test('pipelined requests are answered in order', async () => {
    await fs.writeFile(at('/srv/app/one'), '1');
    await fs.writeFile(at('/srv/app/two'), '22');
    const s2 = await connect(sockPath);
    try {
      const replies = [];
      s2.on('data', (c) => { for (let i = 0; i + CCU_REPLY_LEN <= c.length; i += CCU_REPLY_LEN) replies.push(c[i + 4]); });
      s2.write(Buffer.concat([
        encodeRequest(CCU_OP.STAT, 0, '/srv/app/one'),
        encodeRequest(CCU_OP.STAT, 0, '/srv/app/nope'),
        encodeRequest(CCU_OP.STAT, 0, '/srv/app/two'),
      ]));
      await new Promise((r) => { const t = setInterval(() => { if (replies.length >= 3) { clearInterval(t); r(); } }, 5); });
      assert.deepEqual(replies.slice(0, 3), [CCU_STATUS.READY, CCU_STATUS.ABSENT, CCU_STATUS.READY]);
    } finally { s2.destroy(); }
  });

  // PINS: a frame cc cannot act on kills the CONNECTION. The stream is out of
  // frame, so every later byte would be misread — answering and continuing
  // would serve the worker files it never asked about.
  test('a bad magic drops the connection rather than resyncing', async () => {
    const s3 = await connect(sockPath);
    const closed = new Promise((r) => s3.once('close', r));
    const bad = encodeRequest(CCU_OP.STAT, 0, '/srv/app');
    bad[0] ^= 0xff;
    s3.write(bad);
    await closed;
    assert.ok(logs.some(l => l.includes('bad magic')), logs.join('|'));
    s3.destroy();
  });

  // PINS THE HELPER, and it is the only case that does deterministically.
  //
  // `ControlServer` answers a frame it cannot act on by DESTROYING the socket,
  // which is a clean FIN with no reply and no `error` event — exactly what
  // `close()` produces for a frame in flight across a teardown. A `call()` that
  // listened for `data` and `error` alone never settled on it and the case hung
  // until the runner's 60 s timeout, which reads as a wedged handler rather
  // than as the close it is.
  //
  // The one in-flight case elsewhere in this file concedes in its own comment
  // that the reply/FIN order is a race, so reverting the fix reds it only in
  // the minority outcome — and a flaky red is not a pin. Here the server
  // destroys before writing anything, with certainty.
  //
  // DIES UNDER: reverting `call()` to `data`/`error` only — the promise then
  // never settles and this case times out instead of passing.
  test('a call that gets a clean FIN and no reply REJECTS, rather than hanging', async () => {
    const s5 = await connect(sockPath);
    try {
      const bad = encodeRequest(CCU_OP.STAT, 0, '/srv/app');
      bad[0] ^= 0xff;
      // Driven THROUGH the helper, because the helper is the subject.
      await assert.rejects(
        () => call(s5, CCU_OP.STAT, 0, '/srv/app', bad),
        /closed with no reply/,
        'a server-side destroy must settle the call, not leave it pending');
    } finally { s5.destroy(); }
  });

  // PINS: the codec's own round trip, so a decode change that happens to match
  // a matching encode change is still caught by the C-side vectors.
  test('a frame split across two writes is reassembled', async () => {
    const s4 = await connect(sockPath);
    try {
      const frame = encodeRequest(CCU_OP.STAT, 0, '/srv/app/one');
      const got = new Promise((r) => s4.once('data', (c) => r(c)));
      s4.write(frame.subarray(0, 5));
      await new Promise((r) => setTimeout(r, 10));
      s4.write(frame.subarray(5));
      const c = await got;
      assert.equal(c[4], CCU_STATUS.READY);
    } finally { s4.destroy(); }
  });

  test('decodeRequests leaves a partial frame in `rest` and refuses an over-long path', () => {
    const frame = encodeRequest(CCU_OP.STAT, 0, '/abc');
    const d = decodeRequests(frame.subarray(0, 6));
    assert.deepEqual(d.frames, []);
    assert.equal(d.rest.length, 6);
    const over = Buffer.alloc(8);
    over.writeUInt32BE(CCU_MAGIC, 0);
    over.writeUInt16BE(65535, 6);
    assert.match(decodeRequests(over).error, /path length 65535 exceeds/);
  });

  test('encodeReply lays the fourteen bytes out big-endian', () => {
    const b = encodeReply(CCU_STATUS.ABSENT, ENOENT);
    assert.equal(b.length, CCU_REPLY_LEN);
    assert.deepEqual([...b], [0x43, 0x43, 0x55, 0x31, 1, 0, 0, 0, 0, 2, 0, 0, 0, 0]);
  });
});

describe('localDirSource — the fake remote', () => {
  let root, box;
  before(async () => {
    box = await mkdtemp('cc-src-');
    root = path.join(box, 'remote');
    await fs.mkdir(path.join(root, 'a'), { recursive: true });
    await fs.writeFile(path.join(root, 'a', 'f'), 'hello');
  });

  // PINS: a path that escapes the root is a REFUSAL, not a clamp. A silent
  // clamp would serve a different file than the one asked about.
  test('a path escaping the root is refused, not clamped', async () => {
    const s = localDirSource(root);
    // AN ERROR, NOT `null`. `null` means the source genuinely has nothing at
    // that path, and the handler removes the mirror entry on it — so an escape
    // answered `null` would unmirror on the way to refusing.
    assert.deepEqual(Object.keys(await s.stat('/../../etc/passwd')), ['error']);
    assert.deepEqual(Object.keys(await s.list('/../..')), ['error']);
    assert.equal(await s.fetch('/../../etc/passwd', path.join(box, 'stolen')), 'refused');
    assert.deepEqual(Object.keys(await s.push(path.join(root, 'a/f'), '/../../escaped')), ['error']);
    assert.deepEqual(Object.keys(await s.remove('/../../escaped')), ['error']);
    await assert.rejects(() => fs.access(path.join(box, 'stolen')));
  });

  test('the root itself is addressable as /', async () => {
    const s = localDirSource(root);
    assert.equal((await s.stat('/')).kind, 'dir');
    assert.deepEqual((await s.list('/')).map(c => c.name), ['a']);
  });

  // PINS: a device, fifo or socket has no faithful mirror representation, and
  // a regular file standing in for one would answer wrongly about what it is.
  test('a kind with no faithful mirror representation is reported absent', async () => {
    const s = localDirSource(root);
    const { execFileSync } = await import('node:child_process');
    execFileSync('mkfifo', [path.join(root, 'pipe')]);
    assert.equal(await s.stat('/pipe'), null);
    assert.deepEqual((await s.list('/')).map(c => c.name).sort(), ['a'], 'and is omitted from a listing');
  });
});

// ── THE ADDRESS HAS NO LENGTH BUDGET ───────────────────────────────────────
//
// The socket FILE still lives at `<rundir>/control.sock`, whose depth follows
// the store root's. What changed is the ADDRESS handed to bind(2)/connect(2):
// `/proc/self/fd/<dirfd>/control.sock`, formed from an O_PATH-style directory
// fd each side opens for itself. `sun_path` caps the address at 107 usable
// bytes and the cap binds BOTH ends, so the round trip below — not just the
// listen — is what proves it.
describe('the control socket binds and connects at any store-root depth', () => {
  let box, deep, srcRoot, mirror, sockPath, tiers;

  before(async () => {
    box = await mkdtemp('cc-ctl-deep-');
    // PAST THE CLIFF BY CONSTRUCTION, never by reasoning about headroom: the
    // DIRECTORY alone is longer than sun_path, so the socket path inside it
    // cannot be under the limit however the basename is spelled.
    deep = await padPathTo(box, 130);
    srcRoot = path.join(box, 'remote');
    mirror = path.join(box, 'mirror');
    sockPath = path.join(deep, 'control.sock');
    await fs.mkdir(path.join(srcRoot, 'srv', 'app'), { recursive: true });
    await fs.mkdir(mirror, { recursive: true });
    tiers = buildTierTable(tierFixtureInput({ systemPath: '/srv/app', mirrorRoot: '/srv/app' }));
    assert.ok(Buffer.byteLength(sockPath) > 107,
      `the fixture socket path is ${Buffer.byteLength(sockPath)} bytes — not over sun_path, so this block is vacuous`);
  });

  // T8 — T7'S PREMISE, and the thing that stops this whole block going vacuous
  // the day someone shortens the padding. A bare listen on the SAME real path
  // must still be EINVAL, and the errno is neither ENAMETOOLONG nor anything
  // else self-describing.
  //
  // PINS: the fixture path really is over the cliff, at the syscall.
  test('T8: a bare listen on the same real path is still EINVAL', async () => {
    const srv = net.createServer();
    const err = await new Promise((resolve) => {
      srv.once('error', resolve);
      srv.listen(sockPath, () => resolve(null));
    });
    srv.close();
    assert.ok(err, 'net.Server.listen accepted a path longer than sun_path — the premise is gone');
    assert.equal(err.code, 'EINVAL', err.message);
  });

  // T7 — THE CENTRAL PROPERTY, at the actual syscall and with no FUSE
  // and no sudo. `ControlServer.listen` must bind at a path no bind(2) can
  // take; a client forming its OWN fd address must complete a real frame; and
  // `close()` must still unlink the socket from the REAL path.
  //
  // PINS: bind, connect and unlink are all independent of the store root's
  // depth. Dies if either end addresses `socketPath` directly, and if close()
  // stops removing the real file.
  test('T7: ControlServer listens past sun_path, serves a real frame, and unlinks on close', async () => {
    const server = await ControlServer.listen({ now: neverFresh(),
      socketPath: sockPath, divergedRecord: `${sockPath}.diverged.json`, recoveredDir: `${sockPath}.recovered`, mirror, source: localDirSource(srcRoot), tiers, log: () => {},
    });
    let dirfd = -1, sock;
    try {
      await fs.writeFile(path.join(srcRoot, 'srv', 'app', 'deep.txt'), 'deep');
      // THE CLIENT FORMS ITS OWN ADDRESS. The daemon does exactly this per
      // connect (`control_connect` in union.c) rather than holding an fd: it
      // reconnects lazily per FUSE worker thread and again after any framing
      // error, so an fd with a lifetime rule would have to outlive all of it.
      dirfd = openSync(path.dirname(sockPath), fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
      sock = await connect(`/proc/self/fd/${dirfd}/${path.basename(sockPath)}`);
      const r = await call(sock, CCU_OP.STAT, 0, '/srv/app/deep.txt');
      assert.equal(r.magic, CCU_MAGIC);
      assert.equal(r.status, CCU_STATUS.READY, `status ${r.status} errno ${r.err}`);
      // THE FRAME WAS REALLY SERVED, which is the half a listen-only assertion
      // cannot see: the round trip drove a materialise. (The mirror is a short
      // sibling, deliberately — only the SOCKET sits at the deep path, and it
      // is the socket's address that this block is about.)
      assert.equal((await fs.stat(path.join(mirror, 'srv/app/deep.txt'))).size, 4);
      await fs.stat(sockPath);
    } finally {
      sock?.destroy();
      if (dirfd >= 0) closeSync(dirfd);
      await server.close();
    }
    await assert.rejects(() => fs.stat(sockPath), 'close() left the socket file behind at the real path');
  });

  // T9 — THE CLOSE ORDERING, deterministically. `close()` must close `#dirfd`
  // only AFTER `await server.close()` resolves, because libuv unlinks the pipe
  // by THE ADDRESS IT BOUND WITH — `/proc/self/fd/<n>/control.sock` — resolved
  // in cc's own fd table AT UNLINK TIME. Close the fd first and that address
  // resolves to whatever later takes the number, so the unlink can land on
  // ANOTHER session's `control.sock`.
  //
  // WHY THE OBVIOUS TEST CANNOT WORK, recorded so nobody rebuilds it. The
  // hazard needs an intervening `open()` between the early `closeSync` and the
  // unlink — and MEASURED, that window contains no yield point at all: libuv
  // performs the unlink SYNCHRONOUSLY inside `server.close()` (a probe found
  // the file already gone on the statement after the call, before any
  // microtask, `nextTick`, `setImmediate` or timer). No in-process JS can be
  // scheduled into it, so a single-threaded test cannot steal the descriptor
  // and a spin loop would only ever be green-either-way.
  //
  // SO PIN THE CAUSE, NOT THE RACY CONSEQUENCE. Renaming the socket's parent
  // after bind is the instrument: the dirfd is on the INODE, so the bound
  // address still resolves, while `opts.socketPath` goes stale — which takes
  // `close()`'s own `fsp.rm` out of the picture and leaves libuv's unlink as
  // the ONLY thing that can remove the file. It succeeds if and only if the
  // dirfd is still open when `server.close()` runs.
  //
  // PINS: the dirfd outlives `server.close()`. Dies under a mutant moving
  // `closeSync(#dirfd)` ahead of it — the one T7 cannot see, because with a
  // single server the explicit `fsp.rm` on the real path produces an identical
  // end state. (That `rm` is deliberate and measured-redundant on the happy
  // path; it is what keeps this reorder latent instead of catastrophic, so do
  // not "simplify" it away.)
  test('T9: close() unlinks through a dirfd that is still open, not one already released', async () => {
    const box2 = await mkdtemp('cc-ctl-order-');
    const live = path.join(box2, 'live');
    const mirror2 = path.join(box2, 'mirror');
    await fs.mkdir(live, { recursive: true });
    await fs.mkdir(mirror2, { recursive: true });
    const sockPath = path.join(live, 'control.sock');

    const server = await ControlServer.listen({ now: neverFresh(),
      socketPath: sockPath, divergedRecord: `${sockPath}.diverged.json`, recoveredDir: `${sockPath}.recovered`, mirror: mirror2, source: localDirSource(box2), tiers, log: () => {},
    });
    await fs.stat(sockPath);

    // THE INSTRUMENT. After this the recorded path names nothing.
    const moved = path.join(box2, 'moved');
    await fs.rename(live, moved);
    const movedSock = path.join(moved, 'control.sock');
    // Both preconditions asserted, because the whole attribution rests on
    // them: the socket travelled with its parent, and `close()`'s `fsp.rm`
    // now has a stale path and cannot be what removes it.
    await fs.stat(movedSock);
    await assert.rejects(() => fs.stat(sockPath),
      'the recorded socketPath still resolves, so fsp.rm could remove the file and this test proves nothing');

    await server.close();

    await assert.rejects(() => fs.stat(movedSock),
      'the socket survived close() — libuv could not unlink through the bound address, so the dirfd was already released when it tried');
  });
});

// READ-ONLY REMOTE ENTRIES UNDER A WIDE MIRROR ROOT. With `mirrorRoot: '/'` the
// remote's `/`, `/root` and `/usr` are 0555/0550, and cc runs as a non-root
// uid. THE MIRROR'S DIRECTORIES ALWAYS CARRY OWNER rwx (`source | 0o700`) so cc
// can write into them; FILE modes stay the source's, and a read-only mirror
// file is refreshed by rename from a scratch dir, never opened for write.
// Root bypasses DAC, so every arm skips there rather than passing vacuously.
describe('read-only remote ancestors under a wide mirror root', {
  skip: process.getuid?.() === 0 && 'root bypasses DAC, so 0555 constrains nothing and the arms would pass vacuously',
}, () => {
  const modeOf = async (p) => (await fs.stat(p)).mode & 0o777;

  // Owner rwx back on a whole tree so tmpRegistry's cleanup is not blocked.
  async function openUp(dir) {
    const st = await fs.lstat(dir).catch(() => null);
    if (!st || st.isSymbolicLink()) return;
    if (!st.isDirectory()) { await fs.chmod(dir, 0o644).catch(() => {}); return; }
    await fs.chmod(dir, 0o755).catch(() => {});
    for (const n of await fs.readdir(dir).catch(() => [])) await openUp(path.join(dir, n));
  }

  // Source: `/` 0555, `/root` 0550 (CentOS's real mode), `/root/cc` 0755 holding
  // a.txt, a 0444 ro.txt and an empty `sub`. `wrap` lets an arm override what
  // the source reports; `logs` captures the server's log lines.
  async function fixture({ wrap } = {}) {
    const box = await mkdtemp('cc-ctl-ro-');
    const srcRoot = path.join(box, 'remote');
    const mirror = path.join(box, 'mirror');
    const cc = path.join(srcRoot, 'root', 'cc');
    await fs.mkdir(path.join(cc, 'sub'), { recursive: true });
    await fs.mkdir(mirror, { recursive: true });
    await fs.writeFile(path.join(cc, 'a.txt'), 'alpha');
    await fs.writeFile(path.join(cc, 'ro.txt'), 'readonly-1');
    await fs.chmod(path.join(cc, 'ro.txt'), 0o444);
    await fs.chmod(path.join(srcRoot, 'root'), 0o550);
    await fs.chmod(srcRoot, 0o555);
    const tiers = buildTierTable(tierFixtureInput({ systemPath: '/root/cc', mirrorRoot: '/' }));
    const logs = [];
    const base = localDirSource(srcRoot);
    const server = await ControlServer.listen({ now: neverFresh(),
      socketPath: path.join(box, 'control.sock'), divergedRecord: `${path.join(box, 'control.sock')}.diverged.json`, recoveredDir: `${path.join(box, 'control.sock')}.recovered`, mirror, source: wrap ? wrap(base) : base, tiers,
      log: (l) => logs.push(l),
    });
    const socks = [];
    const open = async () => { const s = await connect(path.join(box, 'control.sock')); socks.push(s); return s; };
    const sock = await open();
    // Edit the SOURCE by lifting its read-only bits for the edit and restoring them.
    const editSource = async (dir, fn) => {
      const was = await modeOf(dir);
      await fs.chmod(dir, 0o755);
      try { await fn(); } finally { await fs.chmod(dir, was); }
    };
    const close = async () => {
      for (const s of socks) s.destroy();
      await server.close();
      await openUp(box);
    };
    return { box, srcRoot, mirror, cc, sock, open, editSource, close, logs, refresh: `${mirror}.refresh` };
  }

  // PINS: the walk to a project under a read-only root is READY at every level
  // and every mirror dir is `source | 0o700` — 0555 → 0755, 0550 → 0750 (so the
  // rule is OR-ing owner rwx, not "set 0755") — so cc can write into them.
  test('M1: STAT down the walk to /root/cc is READY and every mirror dir carries owner rwx', async () => {
    const f = await fixture();
    try {
      for (const p of ['/', '/root', '/root/cc']) {
        const r = await call(f.sock, CCU_OP.STAT, 0, p);
        assert.equal(r.status, CCU_STATUS.READY, `STAT '${p}': status ${r.status} errno ${r.err}`);
      }
      assert.equal(await modeOf(f.mirror), 0o755, '0555 | 0700');
      assert.equal(await modeOf(path.join(f.mirror, 'root')), 0o750, '0550 | 0700');
      assert.equal(await modeOf(path.join(f.mirror, 'root', 'cc')), 0o755);
    } finally { await f.close(); }
  });

  // PINS: LIST with no prior STAT shapes children into the mirror dirs, removes a
  // mirror-only ghost, and leaves the dirs widened.
  test('M2: LIST of read-only dirs shapes children, removes ghosts, and widens the dirs', async () => {
    const f = await fixture();
    try {
      await fs.mkdir(path.join(f.mirror, 'root'));
      await fs.writeFile(path.join(f.mirror, 'root', 'ghost.txt'), 'x');
      assert.equal((await call(f.sock, CCU_OP.LIST, 0, '/')).status, CCU_STATUS.READY);
      assert.equal((await call(f.sock, CCU_OP.LIST, 0, '/root')).status, CCU_STATUS.READY);
      assert.deepEqual(await fs.readdir(path.join(f.mirror, 'root')), ['cc'], 'cc shaped, ghost removed');
      assert.equal(await modeOf(f.mirror), 0o755);
      assert.equal(await modeOf(path.join(f.mirror, 'root')), 0o750);
    } finally { await f.close(); }
  });

  // PINS (regression): the whole scenario — read a file and create+push a new
  // one through ancestors that are read-only on the source.
  test('M3: FETCH reads, and FETCH-for-create then DIRTY lands a new file, beneath read-only ancestors', async () => {
    const f = await fixture();
    try {
      for (const p of ['/', '/root', '/root/cc']) await call(f.sock, CCU_OP.STAT, 0, p);
      const r = await call(f.sock, CCU_OP.FETCH, 0, '/root/cc/a.txt');
      assert.equal(r.status, CCU_STATUS.READY, `errno ${r.err}`);
      assert.equal(await fs.readFile(path.join(f.mirror, 'root/cc/a.txt'), 'utf8'), 'alpha');

      const c = await call(f.sock, CCU_OP.FETCH, CCU_FLAG_FOR_CREATE | CCU_FLAG_FOR_WRITE, '/root/cc/new.txt');
      assert.equal(c.status, CCU_STATUS.READY, `errno ${c.err}`);
      await fs.writeFile(path.join(f.mirror, 'root/cc/new.txt'), 'fresh');
      const d = await call(f.sock, CCU_OP.DIRTY, 0, '/root/cc/new.txt');
      assert.equal(d.status, CCU_STATUS.READY, `errno ${d.err}`);
      assert.equal(await fs.readFile(path.join(f.cc, 'new.txt'), 'utf8'), 'fresh');
    } finally { await f.close(); }
  });

  // PINS: a 0444 file keeps 0444, and a changed one is REPLACED BY RENAME (a new
  // inode) from the scratch dir `<mirror>.refresh`, which is left empty — cc
  // never opens a read-only mirror file for write, so a reader holding the old
  // inode is undisturbed and no temp file is ever visible in the mirror.
  test('M4: a read-only FILE is fetched, then replaced by rename after a change, and stays 0444', async () => {
    const f = await fixture();
    try {
      const mp = path.join(f.mirror, 'root/cc/ro.txt');
      const first = await call(f.sock, CCU_OP.FETCH, 0, '/root/cc/ro.txt');
      assert.equal(first.status, CCU_STATUS.READY, `errno ${first.err}`);
      assert.equal(await fs.readFile(mp, 'utf8'), 'readonly-1');
      assert.equal(await modeOf(mp), 0o444);

      const sp = path.join(f.cc, 'ro.txt');
      await fs.chmod(sp, 0o644);
      await fs.writeFile(sp, 'readonly-two-longer');
      // A WHOLE-SECOND mtime: a fractional one reads back with sub-ms noise that
      // can floor to a different ms than cc stamps, making the FETCH's own shape
      // re-stub and reuse the stub's freed inode.
      const t = new Date(Math.ceil(Date.now() / 1000) * 1000 + 5000);
      await fs.utimes(sp, t, t);
      await fs.chmod(sp, 0o444);
      assert.equal((await call(f.sock, CCU_OP.STAT, 0, '/root/cc/ro.txt')).status, CCU_STATUS.READY);
      // Compared against the STUB's inode, not an earlier one: a freed inode is
      // reused by the next create, so only the live predecessor is a safe guard.
      const stubIno = (await fs.stat(mp)).ino;
      const second = await call(f.sock, CCU_OP.FETCH, 0, '/root/cc/ro.txt');
      assert.equal(second.status, CCU_STATUS.READY, `errno ${second.err}`);
      assert.equal(await fs.readFile(mp, 'utf8'), 'readonly-two-longer');
      assert.equal(await modeOf(mp), 0o444);
      assert.notEqual((await fs.stat(mp)).ino, stubIno, 'the file was rewritten in place instead of replaced by rename');
      assert.deepEqual(await fs.readdir(f.refresh).catch(() => null), [], 'the scratch dir holds a leftover temp file');
    } finally { await f.close(); }
  });

  // PINS: a source-removed entry under a read-only source dir is ABSENT *and*
  // gone from the mirror, and the dir stays widened.
  test('M5: STAT of a removed path under a read-only dir is ABSENT and unmirrors it', async () => {
    const f = await fixture();
    try {
      await f.editSource(path.join(f.srcRoot, 'root'), () => fs.writeFile(path.join(f.srcRoot, 'root', 'gone.txt'), 'x'));
      for (const p of ['/', '/root', '/root/gone.txt']) {
        assert.equal((await call(f.sock, CCU_OP.STAT, 0, p)).status, CCU_STATUS.READY, p);
      }
      await fs.access(path.join(f.mirror, 'root/gone.txt'));
      await f.editSource(path.join(f.srcRoot, 'root'), () => fs.rm(path.join(f.srcRoot, 'root', 'gone.txt')));
      const r = await call(f.sock, CCU_OP.STAT, 0, '/root/gone.txt');
      assert.equal(r.status, CCU_STATUS.ABSENT);
      await assert.rejects(() => fs.lstat(path.join(f.mirror, 'root/gone.txt')), { code: 'ENOENT' });
      assert.equal(await modeOf(path.join(f.mirror, 'root')), 0o750);
    } finally { await f.close(); }
  });

  // PINS: a kind change of a child of the read-only `/` is replaced, and the
  // parent stays widened.
  test('M6: a file that becomes a dir under a read-only `/` is replaced and the parent stays widened', async () => {
    const f = await fixture();
    try {
      await f.editSource(f.srcRoot, () => fs.writeFile(path.join(f.srcRoot, 'thing'), 'x'));
      for (const p of ['/', '/thing']) assert.equal((await call(f.sock, CCU_OP.STAT, 0, p)).status, CCU_STATUS.READY, p);
      assert.ok((await fs.lstat(path.join(f.mirror, 'thing'))).isFile());
      await f.editSource(f.srcRoot, async () => {
        await fs.rm(path.join(f.srcRoot, 'thing'));
        await fs.mkdir(path.join(f.srcRoot, 'thing'));
      });
      assert.equal((await call(f.sock, CCU_OP.STAT, 0, '/thing')).status, CCU_STATUS.READY);
      assert.ok((await fs.lstat(path.join(f.mirror, 'thing'))).isDirectory());
      assert.equal(await modeOf(f.mirror), 0o755);
    } finally { await f.close(); }
  });

  // PINS: an unmirror that cannot happen is LOGGED, naming the path — not
  // swallowed. A mirror dir the worker chmod'd read-only (before its DIRTY
  // re-widens it) refuses the removal of a child; the reply is still ABSENT.
  test('(b) #unmirror logs a removal it cannot perform', async () => {
    const f = await fixture();
    try {
      await fs.mkdir(path.join(f.cc, 'd'));
      await fs.writeFile(path.join(f.cc, 'd', 'x'), 'x');
      for (const p of ['/', '/root', '/root/cc', '/root/cc/d', '/root/cc/d/x']) {
        assert.equal((await call(f.sock, CCU_OP.STAT, 0, p)).status, CCU_STATUS.READY, p);
      }
      await fs.chmod(path.join(f.mirror, 'root/cc/d'), 0o555);
      await fs.rm(path.join(f.cc, 'd', 'x'));
      const r = await call(f.sock, CCU_OP.STAT, 0, '/root/cc/d/x');
      assert.equal(r.status, CCU_STATUS.ABSENT);
      assert.ok(f.logs.some(l => l.includes('could not unmirror') && l.includes('root/cc/d/x')),
        `no unmirror failure was logged: ${JSON.stringify(f.logs)}`);
    } finally { await f.close(); }
  });

  // PINS (c1–c3): a request whose ancestors cc has not shaped yet still
  // materialises — the missing mirror chain is created, not refused.
  test('(c1) FETCH-for-create two levels below an unshaped ancestor creates the chain', async () => {
    const f = await fixture();
    try {
      await call(f.sock, CCU_OP.STAT, 0, '/');
      const r = await call(f.sock, CCU_OP.FETCH, CCU_FLAG_FOR_CREATE | CCU_FLAG_FOR_WRITE, '/root/cc/sub/new.txt');
      assert.equal(r.status, CCU_STATUS.READY, `errno ${r.err}`);
      assert.ok((await fs.stat(path.join(f.mirror, 'root/cc/sub'))).isDirectory());
    } finally { await f.close(); }
  });

  test('(c2) LIST of a project dir with only `/` shaped is READY and shapes its children', async () => {
    const f = await fixture();
    try {
      await call(f.sock, CCU_OP.STAT, 0, '/');
      const r = await call(f.sock, CCU_OP.LIST, 0, '/root/cc');
      assert.equal(r.status, CCU_STATUS.READY, `errno ${r.err}`);
      assert.deepEqual((await fs.readdir(path.join(f.mirror, 'root/cc'))).sort(), ['a.txt', 'ro.txt', 'sub']);
    } finally { await f.close(); }
  });

  test('(c3) STAT of a file with only `/` shaped is READY and shapes the stub', async () => {
    const f = await fixture();
    try {
      await call(f.sock, CCU_OP.STAT, 0, '/');
      const r = await call(f.sock, CCU_OP.STAT, 0, '/root/cc/a.txt');
      assert.equal(r.status, CCU_STATUS.READY, `errno ${r.err}`);
      assert.equal((await fs.stat(path.join(f.mirror, 'root/cc/a.txt'))).size, 5);
    } finally { await f.close(); }
  });

  // PINS (d): a source dir reporting a mode with no owner bits (0333, which a
  // real source dir could not be listed at, so the source reports it) is
  // mirrored as 0733 and LIST can still read it and remove a ghost from it.
  test('(d) a source dir reported 0333 is mirrored 0733 and LIST still cleans it', async () => {
    const lie = (p) => p === '/root/cc/w';
    const f = await fixture({
      wrap: (base) => ({
        ...base,
        stat: async (p) => { const s = await base.stat(p); return s && !('error' in s) && lie(p) ? { ...s, mode: 0o333 } : s; },
        list: async (p) => {
          const kids = await base.list(p);
          return Array.isArray(kids) ? kids.map(k => lie(path.posix.join(p, k.name)) ? { ...k, mode: 0o333 } : k) : kids;
        },
      }),
    });
    try {
      await fs.mkdir(path.join(f.cc, 'w'));
      for (const p of ['/', '/root', '/root/cc', '/root/cc/w']) {
        assert.equal((await call(f.sock, CCU_OP.STAT, 0, p)).status, CCU_STATUS.READY, p);
      }
      assert.equal(await modeOf(path.join(f.mirror, 'root/cc/w')), 0o733);
      await fs.writeFile(path.join(f.mirror, 'root/cc/w/ghost'), 'x');
      assert.equal((await call(f.sock, CCU_OP.LIST, 0, '/root/cc/w')).status, CCU_STATUS.READY);
      assert.deepEqual(await fs.readdir(path.join(f.mirror, 'root/cc/w')), []);
      assert.equal(await modeOf(path.join(f.mirror, 'root/cc/w')), 0o733);
    } finally { await f.close(); }
  });

  // THE DIRECTORY-MODE ARMS. A worker's chmod/mkdir/utimens on a directory
  // reaches the source as a DIRTY, but the mirror directory always carries
  // owner rwx — so the mirror's mode is NOT what to push. A mode is sent only
  // on DECLARED intent: CCU_FLAG_MODE_SET (the worker's chmod) or a create
  // claim (the worker's mkdir); anything else (utimens) ensures the directory
  // exists and sends no chmod. After the push the mirror directory is widened
  // again.
  const walkTo = async (f, p) => {
    for (const q of ['/', '/root', '/root/cc', p]) assert.equal((await call(f.sock, CCU_OP.STAT, 0, q)).status, CCU_STATUS.READY, q);
  };

  // PINS: a worker `chmod 555 d` lands 0555 on the source, the mirror directory
  // is re-widened, and a child that later appears there still shapes into it.
  test('M7: a worker chmod 555 pushes 0555 and the mirror dir is re-widened', async () => {
    const f = await fixture();
    try {
      await fs.mkdir(path.join(f.cc, 'd'));
      await walkTo(f, '/root/cc/d');
      const md = path.join(f.mirror, 'root/cc/d');
      await call(f.sock, CCU_OP.FETCH, CCU_FLAG_FOR_WRITE, '/root/cc/d');   // the op's ROUTE claim
      await fs.chmod(md, 0o555);                                              // the daemon's fchmodat
      const r = await call(f.sock, CCU_OP.DIRTY, CCU_FLAG_MODE_SET, '/root/cc/d');
      assert.equal(r.status, CCU_STATUS.READY, `errno ${r.err}`);
      assert.equal(await modeOf(path.join(f.cc, 'd')), 0o555, 'the remote gets the worker\'s exact mode');
      assert.equal(await modeOf(md), 0o755, 'the mirror dir is widened again');
      await f.editSource(path.join(f.cc, 'd'), () => fs.writeFile(path.join(f.cc, 'd', 'child'), 'kid'));
      const l = await call(f.sock, CCU_OP.LIST, 0, '/root/cc/d');
      assert.equal(l.status, CCU_STATUS.READY, `errno ${l.err}`);
      assert.deepEqual(await fs.readdir(md), ['child']);
    } finally { await f.close(); }
  });

  // PINS: `touch d` (utimens, no flags, no create claim) on a remote-0555
  // directory leaves it 0555 — cc's widened bits never reach the remote.
  test('M9: a utimens-style DIRTY of a read-only remote dir sends no chmod', async () => {
    const f = await fixture();
    try {
      await fs.mkdir(path.join(f.cc, 'd'));
      await fs.chmod(path.join(f.cc, 'd'), 0o555);
      await walkTo(f, '/root/cc/d');
      const md = path.join(f.mirror, 'root/cc/d');
      assert.equal(await modeOf(md), 0o755, 'precondition: the mirror dir is widened');
      await call(f.sock, CCU_OP.FETCH, CCU_FLAG_FOR_WRITE, '/root/cc/d');
      const t = new Date(Date.now() + 5000);
      await fs.utimes(md, t, t);
      const r = await call(f.sock, CCU_OP.DIRTY, 0, '/root/cc/d');
      assert.equal(r.status, CCU_STATUS.READY, `errno ${r.err}`);
      assert.equal(await modeOf(path.join(f.cc, 'd')), 0o555, 'cc pushed its widened mode to the remote');
      assert.equal(await modeOf(md), 0o755);
    } finally { await f.close(); }
  });

  // PINS: `mkdir -m 555 nd` — a create claim — lands 0555 on the source and
  // re-widens the mirror directory.
  test('M10: a worker mkdir of a 0555 dir pushes 0555 and the mirror dir is widened', async () => {
    const f = await fixture();
    try {
      for (const q of ['/', '/root', '/root/cc']) await call(f.sock, CCU_OP.STAT, 0, q);
      const c = await call(f.sock, CCU_OP.FETCH, CCU_FLAG_FOR_CREATE | CCU_FLAG_FOR_WRITE, '/root/cc/nd');
      assert.equal(c.status, CCU_STATUS.READY, `errno ${c.err}`);
      const md = path.join(f.mirror, 'root/cc/nd');
      await fs.mkdir(md, { mode: 0o555 });                                    // the daemon's mkdirat
      const r = await call(f.sock, CCU_OP.DIRTY, 0, '/root/cc/nd');
      assert.equal(r.status, CCU_STATUS.READY, `errno ${r.err}`);
      assert.equal(await modeOf(path.join(f.cc, 'nd')), 0o555);
      assert.equal(await modeOf(md), 0o755);
    } finally { await f.close(); }
  });

  // PINS: `chmod 755 d` on a remote-0555 dir whose mirror is already 0755 — a
  // local no-op — still lands 0755 on the remote. A scheme that compared the
  // mirror mode against `true | 0o700` would read it as "no chmod" and lose it.
  test('M11: a worker chmod 755 of a remote-0555 dir lands 0755', async () => {
    const f = await fixture();
    try {
      await fs.mkdir(path.join(f.cc, 'd'));
      await fs.chmod(path.join(f.cc, 'd'), 0o555);
      await walkTo(f, '/root/cc/d');
      await call(f.sock, CCU_OP.FETCH, CCU_FLAG_FOR_WRITE, '/root/cc/d');
      await fs.chmod(path.join(f.mirror, 'root/cc/d'), 0o755);
      const r = await call(f.sock, CCU_OP.DIRTY, CCU_FLAG_MODE_SET, '/root/cc/d');
      assert.equal(r.status, CCU_STATUS.READY, `errno ${r.err}`);
      assert.equal(await modeOf(path.join(f.cc, 'd')), 0o755);
    } finally { await f.close(); }
  });

  // PINS: a shape never chmods a directory whose claim is held. A worker's
  // chmod takes the claim (its FETCH FOR_WRITE) BEFORE the daemon's fchmodat,
  // so a shape that widened the mirror dir after that would put `source|0700`
  // where the worker's mode is, and the MODE_SET DIRTY would push cc's bits to
  // the remote. FETCH FOR_WRITE of a dir is the deterministic way to reach a
  // shape with the claim already held; the DIRTY then lands the worker's mode.
  test('M12: a shape under a held claim leaves the dir mode alone, and the MODE_SET push carries it', async () => {
    const f = await fixture();
    try {
      await fs.mkdir(path.join(f.cc, 'd'));
      await walkTo(f, '/root/cc/d');
      const md = path.join(f.mirror, 'root/cc/d');
      await fs.chmod(md, 0o555);                                              // the daemon's fchmodat has landed
      const c = await call(f.sock, CCU_OP.FETCH, CCU_FLAG_FOR_WRITE, '/root/cc/d');
      assert.equal(c.status, CCU_STATUS.READY, `errno ${c.err}`);
      assert.equal(await modeOf(md), 0o555, 'a shape widened a directory the worker holds a claim on');
      const r = await call(f.sock, CCU_OP.DIRTY, CCU_FLAG_MODE_SET, '/root/cc/d');
      assert.equal(r.status, CCU_STATUS.READY, `errno ${r.err}`);
      assert.equal(await modeOf(path.join(f.cc, 'd')), 0o555, 'the worker\'s chmod was lost');
      assert.equal(await modeOf(md), 0o755);
    } finally { await f.close(); }
  });

  // PINS: a parent LIST's re-stub of a READ-ONLY mirror file waits for an
  // in-flight replacement of that same file and never overwrites it: the LIST
  // is queued behind the fetch (it does not finish while the fetch is held),
  // and once both are done the file holds the fetched bytes, not a sparse stub.
  // The wait is one short real tick-window (50 ms): the LIST normally finishes
  // in a few ms when nothing serialises it, and the blocked case can never
  // fail this on timing.
  test('M13: a parent LIST does not re-stub a read-only file over an in-flight fetch of it', async () => {
    let gate = null, reached = null, open = null;
    const f = await fixture({
      wrap: (base) => ({
        ...base,
        fetch: async (p, dest) => {
          if (gate && p === '/root/cc/ro.txt') { reached(); await gate.promise; }
          return base.fetch(p, dest);
        },
      }),
    });
    try {
      await walkTo(f, '/root/cc/ro.txt');                                     // a v1 stub, read-only
      const sp = path.join(f.cc, 'ro.txt');
      // ONE mtime for every version, so only the SIZE tells a LIST the stub is
      // stale. A fetch stamps the file with the mtime it saw before copying; if
      // the versions differed in mtime too, a LIST arriving after the fetch
      // would (legitimately, and silently) re-stub, and the outcome would
      // depend on ordering rather than on the lock.
      const stamp = new Date(Math.ceil(Date.now() / 1000) * 1000 + 5000);
      const bump = async (text) => {
        await fs.chmod(sp, 0o644); await fs.writeFile(sp, text);
        await fs.utimes(sp, stamp, stamp); await fs.chmod(sp, 0o444);
      };
      await bump('version-two');
      gate = { promise: new Promise(r => { open = r; }) };
      const seen = new Promise(r => { reached = r; });
      const fetching = call(f.sock, CCU_OP.FETCH, 0, '/root/cc/ro.txt');
      fetching.catch(() => {});                                               // a failed assert below must not orphan it
      await seen;                                                             // the fetch holds the file
      await bump('version-three-is-longer');                           // the LIST will see a newer source
      const other = await f.open();
      const listing = call(other, CCU_OP.LIST, 0, '/root/cc');
      listing.catch(() => {});
      const done = await Promise.race([listing.then(() => 'listed'), new Promise(r => setTimeout(() => r('waiting'), 50))]);
      assert.equal(done, 'waiting', 'the LIST re-stubbed the file while a fetch of it was in flight');
      open();
      assert.equal((await fetching).status, CCU_STATUS.READY);
      assert.equal((await listing).status, CCU_STATUS.READY);
      // The fetch copies the source as it is when the gate opens (v3), so the
      // bytes are the fetched ones; a sparse stub would read as zeros.
      assert.equal(await fs.readFile(path.join(f.mirror, 'root/cc/ro.txt'), 'utf8'), 'version-three-is-longer',
        'the fetched bytes were overwritten by a sparse stub');
    } finally { open?.(); await f.close(); }
  });

  // PINS (regression): a WRITABLE existing mirror file is re-shaped and
  // re-fetched IN PLACE — same inode, new content — and only a read-only one
  // goes through the scratch rename. The inode is what the revalidate
  // fingerprint is recorded against, so the hot path must keep it.
  test('M14: a writable mirror file is re-shaped and re-fetched in place (same inode)', async () => {
    const f = await fixture();
    try {
      const mp = path.join(f.mirror, 'root/cc/a.txt');
      assert.equal((await call(f.sock, CCU_OP.FETCH, 0, '/root/cc/a.txt')).status, CCU_STATUS.READY);
      const ino = (await fs.stat(mp)).ino;
      const sp = path.join(f.cc, 'a.txt');
      await fs.writeFile(sp, 'alpha-changed-and-longer');
      const t = new Date(Date.now() + 5000); await fs.utimes(sp, t, t);
      assert.equal((await call(f.sock, CCU_OP.STAT, 0, '/root/cc/a.txt')).status, CCU_STATUS.READY);
      assert.equal((await fs.stat(mp)).ino, ino, 're-shape replaced a writable file instead of truncating it in place');
      assert.equal((await call(f.sock, CCU_OP.FETCH, 0, '/root/cc/a.txt')).status, CCU_STATUS.READY);
      assert.equal((await fs.stat(mp)).ino, ino, 're-fetch replaced a writable file instead of overwriting it in place');
      assert.equal(await fs.readFile(mp, 'utf8'), 'alpha-changed-and-longer');
    } finally { await f.close(); }
  });
});

// ── REMOTE KNOWLEDGE: what a fresh K answers without asking ────────────────
//
// The cases above run with a clock that makes every entry stale at its next
// frame (`neverFresh`). These freeze the clock instead, so what the server
// recorded is fresh, and count every source call — the remote round trips K
// exists to save. The source is `localDirSource` behind a counter; the
// subscription case adds an `onChange` of its own.
describe('remote knowledge — STAT and LIST from a fresh K', () => {
  let box, srcRoot, mirror, tiers, clock, calls, server, sock, published;
  const at = (p) => path.join(srcRoot, p);
  const inMirror = (p) => path.join(mirror, p);
  const count = () => ({ ...calls });
  const delta = (before) => Object.fromEntries(
    Object.keys(calls).map(k => [k, calls[k] - before[k]]).filter(([, v]) => v !== 0));

  async function start({ subscribe = false, wrap = (s) => s, epochPage } = {}) {
    box = await mkdtemp('cc-ctl-k-');
    srcRoot = path.join(box, 'remote');
    mirror = path.join(box, 'mirror');
    await fs.mkdir(path.join(srcRoot, 'srv', 'app', 'd'), { recursive: true });
    await fs.mkdir(path.join(srcRoot, 'srv', 'app', 'e'), { recursive: true });
    await fs.mkdir(mirror, { recursive: true });
    tiers = buildTierTable(tierFixtureInput({ systemPath: '/srv/app', mirrorRoot: '/srv/app', exclude: [] }));
    clock = { t: 0 };
    calls = { stat: 0, list: 0, fetch: 0, push: 0, remove: 0, readDirs: 0 };
    published = new Set();
    const base = localDirSource(srcRoot);
    const counted = {
      stat: (p) => { calls.stat++; return base.stat(p); },
      list: (p) => { calls.list++; return base.list(p); },
      fetch: (p, d) => { calls.fetch++; return base.fetch(p, d); },
      push: (s, p, o) => { calls.push++; return base.push(s, p, o); },
      remove: (p) => { calls.remove++; return base.remove(p); },
      readDirs: (r) => { calls.readDirs++; return base.readDirs(r); },
      ...(subscribe ? { onChange: (l) => { published.add(l); return () => published.delete(l); } } : {}),
    };
    const sockPath = path.join(box, 'control.sock');
    server = await ControlServer.listen({
      socketPath: sockPath, divergedRecord: `${sockPath}.diverged.json`, recoveredDir: `${sockPath}.recovered`,
      mirror, source: wrap(counted), tiers, log: () => {}, now: () => clock.t, epochPage,
    });
    sock = await connect(sockPath);
  }
  async function stop() { sock?.destroy(); await server?.close(); }

  // PINS: a STAT miss under a servable parent is ONE `list` of the parent and
  // no stat; the same path again within the TTL is NO source call — and the
  // answer one tick before the TTL is still K's, at the TTL it asks again.
  test('a STAT miss lists the parent once; the same STAT within T asks nothing', async () => {
    await start();
    try {
      await fs.writeFile(at('/srv/app/d/a.txt'), 'aa');
      let c = count();
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/d/a.txt')).status, CCU_STATUS.READY);
      assert.deepEqual(delta(c), { list: 1 }, 'a miss is one listing of the parent');
      assert.equal((await fs.stat(inMirror('/srv/app/d/a.txt'))).size, 2, 'and the path was shaped from it');

      clock.t = KNOWLEDGE_TTL_MS - 1;
      c = count();
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/d/a.txt')).status, CCU_STATUS.READY);
      assert.deepEqual(delta(c), {}, 'a STAT within T reached the source');

      clock.t = KNOWLEDGE_TTL_MS;
      c = count();
      await call(sock, CCU_OP.STAT, 0, '/srv/app/d/a.txt');
      assert.deepEqual(delta(c), { list: 1 }, 'a STAT at T did not ask again');
    } finally { await stop(); }
  });

  // PINS: the negative lookup — after one listing, an ABSENT sibling is
  // answered ABSENT/ENOENT with no source call, and a stale mirror entry at it
  // is removed just as a source answer would remove it.
  test('an absent sibling after a LIST is ABSENT with no source call', async () => {
    await start();
    try {
      await fs.writeFile(at('/srv/app/d/a.txt'), 'aa');
      assert.equal((await call(sock, CCU_OP.LIST, 0, '/srv/app/d')).status, CCU_STATUS.READY);
      await fs.mkdir(path.dirname(inMirror('/srv/app/d/CLAUDE.md')), { recursive: true });
      await fs.writeFile(inMirror('/srv/app/d/CLAUDE.md'), 'stale');
      const c = count();
      const r = await call(sock, CCU_OP.STAT, 0, '/srv/app/d/CLAUDE.md');
      assert.equal(r.status, CCU_STATUS.ABSENT);
      assert.equal(r.err, ENOENT);
      assert.deepEqual(delta(c), {}, 'an absent sibling of a listed directory reached the source');
      await assert.rejects(() => fs.lstat(inMirror('/srv/app/d/CLAUDE.md')), 'the stale mirror entry survived');
    } finally { await stop(); }
  });

  // PINS: a LIST answered from a listing K learned through a child's STAT asks
  // nothing — and still SHAPES every child into the mirror, which the STAT did
  // not, since the daemon answers readdir from the mirror directory.
  test('a LIST after a child STAT asks nothing and still shapes every child', async () => {
    await start();
    try {
      await fs.writeFile(at('/srv/app/d/a.txt'), 'aa');
      await fs.writeFile(at('/srv/app/d/b.txt'), 'bbb');
      await call(sock, CCU_OP.STAT, 0, '/srv/app/d/a.txt');
      const c = count();
      assert.equal((await call(sock, CCU_OP.LIST, 0, '/srv/app/d')).status, CCU_STATUS.READY);
      assert.deepEqual(delta(c), {}, 'a LIST with a fresh listing reached the source');
      assert.deepEqual((await fs.readdir(inMirror('/srv/app/d'))).sort(), ['a.txt', 'b.txt']);
      assert.equal((await fs.stat(inMirror('/srv/app/d/b.txt'))).size, 3);
    } finally { await stop(); }
  });

  // PINS: a path whose parent is not project tier is asked by its OWN stat —
  // nothing above the mirror root is cc's to list.
  test('a STAT whose parent is not servable stats the path itself', async () => {
    await start();
    try {
      const c = count();
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app')).status, CCU_STATUS.READY);
      assert.deepEqual(delta(c), { stat: 1 });
      const c2 = count();
      await call(sock, CCU_OP.STAT, 0, '/srv/app');
      assert.deepEqual(delta(c2), {}, 'the single-path answer was not kept');
    } finally { await stop(); }
  });

  // PINS: a parent whose listing FAILS is not a refusal of a child its own stat
  // can answer: the STAT falls back to the path's stat, and its siblings are
  // asked one at a time (no second listing) until the mark ages.
  test('a failed parent listing falls back to the path stat and marks the parent unlistable', async () => {
    let failList = true;
    await start({ wrap: (s) => ({ ...s, list: (p) => (failList && p === '/srv/app/d' ? (calls.list++, { error: 'E2BIG: over the fence' }) : s.list(p)) }) });
    try {
      await fs.writeFile(at('/srv/app/d/a.txt'), 'aa');
      await fs.writeFile(at('/srv/app/d/b.txt'), 'b');
      let c = count();
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/d/a.txt')).status, CCU_STATUS.READY);
      assert.deepEqual(delta(c), { list: 1, stat: 1 });
      c = count();
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/d/b.txt')).status, CCU_STATUS.READY);
      assert.deepEqual(delta(c), { stat: 1 }, 'an unlistable parent was listed again within T');
      c = count();
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/d/nope')).status, CCU_STATUS.ABSENT);
      assert.deepEqual(delta(c), { stat: 1 });
      clock.t = KNOWLEDGE_TTL_MS;
      failList = false;
      c = count();
      await call(sock, CCU_OP.STAT, 0, '/srv/app/d/b.txt');
      assert.deepEqual(delta(c), { list: 1 }, 'the unlistable mark outlived T');
    } finally { await stop(); }
  });

  // PINS: `invalidateAll` sends the next STAT to the source — and the claim
  // short-circuit still comes first, asking nothing for a claimed path.
  test('invalidateAll sends the next STAT to the source; a claimed path still asks nothing', async () => {
    await start();
    try {
      await fs.writeFile(at('/srv/app/d/a.txt'), 'aa');
      await fs.writeFile(at('/srv/app/d/held.txt'), 'h');
      await call(sock, CCU_OP.STAT, 0, '/srv/app/d/a.txt');
      assert.equal((await call(sock, CCU_OP.FETCH, CCU_FLAG_FOR_WRITE, '/srv/app/d/held.txt')).status, CCU_STATUS.READY);
      await fs.rm(at('/srv/app/d/a.txt'));
      server.invalidateAll();
      let c = count();
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/d/held.txt')).status, CCU_STATUS.READY);
      assert.deepEqual(delta(c), {}, 'a claimed STAT asked the source');
      c = count();
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/d/a.txt')).status, CCU_STATUS.ABSENT,
        'the STAT after invalidateAll answered from pre-bump knowledge');
      assert.deepEqual(delta(c), { list: 1 });
    } finally { await stop(); }
  });

  // PINS: `invalidatePaths([p])` stales p and its parent's listing and nothing
  // else — a sibling directory's listing still answers.
  test('invalidatePaths stales the path and its parent listing only', async () => {
    await start();
    try {
      await fs.writeFile(at('/srv/app/d/a.txt'), 'aa');
      await fs.writeFile(at('/srv/app/e/z.txt'), 'z');
      await call(sock, CCU_OP.STAT, 0, '/srv/app/d/a.txt');
      await call(sock, CCU_OP.STAT, 0, '/srv/app/e/z.txt');
      await fs.writeFile(at('/srv/app/d/new.txt'), 'n');
      server.invalidatePaths(['/srv/app/d/new.txt']);
      let c = count();
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/d/new.txt')).status, CCU_STATUS.READY,
        "the invalidated path's parent listing still answered ABSENT");
      assert.deepEqual(delta(c), { list: 1 });
      c = count();
      await call(sock, CCU_OP.STAT, 0, '/srv/app/e/z.txt');
      assert.deepEqual(delta(c), {}, "a sibling directory's listing was staled");
    } finally { await stop(); }
  });

  // PINS: this session's OWN write is re-learned, not re-asked: after a push the
  // STAT of the path costs nothing and answers the pushed size; after a
  // declared removal it is ABSENT with no source call.
  test("the session's own push and removal are recorded, not re-asked", async () => {
    await start();
    try {
      const p = '/srv/app/d/w.txt';
      await fs.writeFile(at(p), 'old');
      assert.equal((await call(sock, CCU_OP.FETCH, CCU_FLAG_FOR_WRITE, p)).status, CCU_STATUS.READY);
      await fs.writeFile(inMirror(p), 'new-and-longer');
      assert.equal((await call(sock, CCU_OP.DIRTY, 0, p)).status, CCU_STATUS.READY);
      let c = count();
      assert.equal((await call(sock, CCU_OP.STAT, 0, p)).status, CCU_STATUS.READY);
      assert.deepEqual(delta(c), {}, 'a STAT right after the push asked the source');
      assert.equal((await fs.stat(inMirror(p))).size, 'new-and-longer'.length);

      assert.equal((await call(sock, CCU_OP.FETCH, CCU_FLAG_FOR_WRITE, p)).status, CCU_STATUS.READY);
      await fs.rm(inMirror(p));
      assert.equal((await call(sock, CCU_OP.DIRTY, CCU_FLAG_REMOVED, p)).status, CCU_STATUS.READY);
      c = count();
      assert.equal((await call(sock, CCU_OP.STAT, 0, p)).status, CCU_STATUS.ABSENT);
      assert.deepEqual(delta(c), {}, 'a STAT right after the removal asked the source');
    } finally { await stop(); }
  });

  // PINS: a push stales the parent's listing in K, so a sibling the push did
  // not name is asked again rather than answered from a pre-push listing.
  test("the session's own push stales its parent's listing", async () => {
    await start();
    try {
      const p = '/srv/app/d/w.txt';
      await fs.writeFile(at(p), 'old');
      assert.equal((await call(sock, CCU_OP.FETCH, CCU_FLAG_FOR_CREATE | CCU_FLAG_FOR_WRITE, '/srv/app/d/made.txt')).status, CCU_STATUS.READY);
      await call(sock, CCU_OP.STAT, 0, p);
      await fs.writeFile(inMirror('/srv/app/d/made.txt'), 'm');
      assert.equal((await call(sock, CCU_OP.DIRTY, 0, '/srv/app/d/made.txt')).status, CCU_STATUS.READY);
      const c = count();
      await call(sock, CCU_OP.STAT, 0, '/srv/app/d/other');
      assert.deepEqual(delta(c), { list: 1 }, "the push left its parent's listing fresh");
    } finally { await stop(); }
  });

  // PINS: the server subscribes to its source's change channel for its whole
  // life — a published path stales what K knows about it — and drops the
  // subscription on close.
  test('a published change stales the path; close() unsubscribes', async () => {
    await start({ subscribe: true });
    try {
      assert.equal(published.size, 1, 'the server did not subscribe');
      await fs.writeFile(at('/srv/app/d/a.txt'), 'aa');
      await call(sock, CCU_OP.STAT, 0, '/srv/app/d/a.txt');
      await fs.rm(at('/srv/app/d/a.txt'));
      for (const l of published) l(['/srv/app/d/a.txt']);
      const c = count();
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/d/a.txt')).status, CCU_STATUS.ABSENT);
      assert.deepEqual(delta(c), { list: 1 });
    } finally { await stop(); }
    assert.equal(published.size, 0, 'close() left the subscription attached');
  });

  // ── H and Read FETCH from K ─────────────────────────────────────────────
  const READ = 0, FOR_WRITE = CCU_FLAG_FOR_WRITE;

  // PINS: a Read FETCH within T takes the source's stat from K — 0 source
  // stats — and copies nothing while K's size and mtime match the mirror's;
  // when K learns a new mtime (here through H), the next Read FETCH copies
  // once and still stats nothing.
  test('a Read FETCH within T makes 0 source stats, and 1 fetch only when size or mtime moved', async () => {
    await start();
    try {
      await fs.writeFile(at('/srv/app/d/a.txt'), 'aa');
      let c = count();
      assert.equal((await call(sock, CCU_OP.FETCH, READ, '/srv/app/d/a.txt')).status, CCU_STATUS.READY);
      assert.deepEqual(delta(c), { stat: 1, fetch: 1 }, 'a cold Read FETCH');
      c = count();
      assert.equal((await call(sock, CCU_OP.FETCH, READ, '/srv/app/d/a.txt')).status, CCU_STATUS.READY);
      assert.deepEqual(delta(c), {}, 'a Read FETCH within T asked the source');
      await fs.utimes(at('/srv/app/d/a.txt'), new Date(), new Date(Date.now() + 60_000));
      await server.revalidate('/srv/app/d/a.txt');
      c = count();
      assert.equal((await call(sock, CCU_OP.FETCH, READ, '/srv/app/d/a.txt')).status, CCU_STATUS.READY);
      assert.deepEqual(delta(c), { fetch: 1 }, 'a moved mtime K learned did not copy exactly once');
    } finally { await stop(); }
  });

  // PINS: a WRITE FETCH keeps its exact source stat even when K is fresh.
  test('a Write FETCH still makes 1 source stat', async () => {
    await start();
    try {
      await fs.writeFile(at('/srv/app/d/a.txt'), 'aa');
      await call(sock, CCU_OP.FETCH, READ, '/srv/app/d/a.txt');
      const c = count();
      assert.equal((await call(sock, CCU_OP.FETCH, FOR_WRITE, '/srv/app/d/a.txt')).status, CCU_STATUS.READY);
      assert.equal(delta(c).stat, 1, 'a Write FETCH answered from K');
    } finally { await stop(); }
  });

  // PINS: a change cc did not make is invisible to a Read FETCH within T until
  // H runs — and after H the next Read FETCH serves the NEW bytes.
  test('an external change, then H, then the next Read FETCH serves the new bytes', async () => {
    await start();
    try {
      await fs.writeFile(at('/srv/app/d/a.txt'), 'old');
      await call(sock, CCU_OP.FETCH, READ, '/srv/app/d/a.txt');
      assert.equal(await fs.readFile(inMirror('/srv/app/d/a.txt'), 'utf8'), 'old');
      await fs.writeFile(at('/srv/app/d/a.txt'), 'new and longer');
      await server.revalidate('/srv/app/d/a.txt');
      assert.equal((await call(sock, CCU_OP.FETCH, READ, '/srv/app/d/a.txt')).status, CCU_STATUS.READY);
      assert.equal(await fs.readFile(inMirror('/srv/app/d/a.txt'), 'utf8'), 'new and longer');
    } finally { await stop(); }
  });

  // PINS THE WHOLE-CHAIN RULE: a directory another writer created under an
  // ancestor whose listing is still FRESH is ABSENT to this session until H —
  // and H lists the fresh ancestor anyway, so afterwards both the directory
  // and the file in it STAT READY with no further source call.
  test('a directory another session created under a fresh ancestor is READY after H', async () => {
    const asked = [];
    await start({ wrap: (s) => ({ ...s, readDirs: (r) => { asked.push(r.map(q => q.path)); return s.readDirs(r); } }) });
    try {
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/newdir')).status, CCU_STATUS.ABSENT);
      await fs.mkdir(at('/srv/app/newdir'));
      await fs.writeFile(at('/srv/app/newdir/f.txt'), 'f');
      // A SIBLING ONLY THE FRESH ANCESTOR'S OWN LISTING CAN ANSWER — the new
      // directory's listing carries its own entry, so it alone would not
      // distinguish "the whole chain" from "only what K holds stale".
      await fs.writeFile(at('/srv/app/sibling.txt'), 's');
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/newdir')).status, CCU_STATUS.ABSENT,
        'the premise: the ancestor listing is fresh, so the new directory is unknown');
      let c = count();
      await server.revalidate('/srv/app/newdir/f.txt');
      assert.deepEqual(delta(c), { readDirs: 1 }, 'H is one batch call');
      assert.deepEqual(asked.at(-1), ['/srv/app', '/srv/app/newdir'], 'H skipped the fresh ancestor');
      c = count();
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/newdir')).status, CCU_STATUS.READY);
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/newdir/f.txt')).status, CCU_STATUS.READY);
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/sibling.txt')).status, CCU_STATUS.READY,
        'the fresh ancestor was not re-listed');
      assert.deepEqual(delta(c), {}, 'H left the chain unknown');
    } finally { await stop(); }
  });

  // PINS: H asks for exactly the servable chain, top-down, ending at the
  // parent; a directory K marks unlistable is not listed, and when it is the
  // parent the file is asked for alone; a path that is not project tier asks
  // nothing.
  test('H asks for the servable chain, skips an unlistable directory, and asks nothing off the project tier', async () => {
    const seen = [];
    let failList = false;
    await start({ wrap: (s) => ({
      ...s,
      readDirs: (r) => { seen.push(r); return s.readDirs(r); },
      list: (p) => (failList ? (calls.list++, { error: 'over the fence' }) : s.list(p)),
    }) });
    try {
      await fs.mkdir(at('/srv/app/d/e'), { recursive: true });
      await server.revalidate('/srv/app/d/e/f.txt');
      assert.deepEqual(seen.at(-1), [{ path: '/srv/app' }, { path: '/srv/app/d' }, { path: '/srv/app/d/e' }]);
      failList = true;
      clock.t = KNOWLEDGE_TTL_MS;
      await call(sock, CCU_OP.STAT, 0, '/srv/app/d/e/f.txt');
      await server.revalidate('/srv/app/d/e/f.txt');
      assert.deepEqual(seen.at(-1), [{ path: '/srv/app' }, { path: '/srv/app/d' }, { path: '/srv/app/d/e/f.txt', statOnly: true }],
        'the unlistable parent was listed, or its file was not asked for alone');
      const n = seen.length;
      await server.revalidate('/srv/other/x');
      await server.revalidate('/srv/app');
      assert.equal(seen.length, n, 'a path with no servable parent asked the source');
    } finally { await stop(); }
  });

  // PINS: an `over-fence` answer marks the directory unlistable, so the next
  // STAT of its child is the child's own stat, not a listing.
  test('an over-fence directory is marked unlistable by H', async () => {
    await start({ wrap: (s) => ({
      ...s,
      readDirs: async (r) => (await s.readDirs(r)).map(a => (a.path === '/srv/app/d'
        ? { path: a.path, status: 'over-fence', self: a.self } : a)),
    }) });
    try {
      await fs.writeFile(at('/srv/app/d/a.txt'), 'aa');
      await server.revalidate('/srv/app/d/a.txt');
      const c = count();
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/d/a.txt')).status, CCU_STATUS.READY);
      assert.deepEqual(delta(c), { stat: 1 }, 'an over-fence directory was listed');
    } finally { await stop(); }
  });

  // PINS H's EXACTNESS WHEN IT CANNOT LIST A DIRECTORY K ALREADY KNOWS: a chain
  // directory with a fresh listing in K that H now finds `over-fence` or
  // `unreadable` keeps no answer from that older listing — a child the source
  // gained since is READY on the next STAT, from the source, not ABSENT from K.
  for (const [label, answer] of [
    ['over-fence', (a) => ({ path: a.path, status: 'over-fence', self: a.self })],
    ['unreadable', (a) => ({ path: a.path, status: 'unreadable', code: 'EACCES', error: 'EACCES: permission denied' })],
  ]) {
    test(`a directory H finds ${label} keeps no answer from its older listing`, async () => {
      let refuse = false;
      await start({ wrap: (s) => ({
        ...s,
        readDirs: async (r) => (await s.readDirs(r)).map(a => (refuse && a.path === '/srv/app/d' ? answer(a) : a)),
      }) });
      try {
        await fs.writeFile(at('/srv/app/d/a.txt'), 'aa');
        assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/d/new.txt')).status, CCU_STATUS.ABSENT,
          'the premise: K holds a fresh listing of d without new.txt');
        await fs.writeFile(at('/srv/app/d/new.txt'), 'n');
        refuse = true;
        await server.revalidate('/srv/app/d/new.txt');
        assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/d/new.txt')).status, CCU_STATUS.READY,
          `a ${label} directory's older listing answered its new child`);
      } finally { await stop(); }
    });
  }

  // PINS H THROUGH A SYMLINKED DIRECTORY: the kernel follows `link` to `real`,
  // a directory H's lexical chain never names. After H for `link/…`, a STAT and
  // a Read FETCH under `real` see what the source gained or rewrote since K's
  // earlier fresh listing of `real`, and the mirror's `link` entry is still the
  // symlink — a non-directory on the chain is never recorded as an empty
  // directory nor applied to the mirror.
  test('H through a symlinked directory: the target directory is not answered from an older listing, and the link survives', async () => {
    await start();
    try {
      await fs.mkdir(at('/srv/app/real'));
      await fs.writeFile(at('/srv/app/real/file.txt'), 'old');
      await fs.symlink('real', at('/srv/app/link'));
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/link')).status, CCU_STATUS.READY);
      assert.ok((await fs.lstat(inMirror('/srv/app/link'))).isSymbolicLink(), 'the premise: the link is mirrored as a link');
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/real/new.txt')).status, CCU_STATUS.ABSENT,
        'the premise: K holds a fresh listing of real without new.txt');
      assert.equal((await call(sock, CCU_OP.FETCH, 0, '/srv/app/real/file.txt')).status, CCU_STATUS.READY);
      assert.equal(await fs.readFile(inMirror('/srv/app/real/file.txt'), 'utf8'), 'old');

      await fs.writeFile(at('/srv/app/real/new.txt'), 'n');
      await fs.writeFile(at('/srv/app/real/file.txt'), 'rewritten');
      await server.revalidate('/srv/app/link/file.txt');

      assert.ok((await fs.lstat(inMirror('/srv/app/link'))).isSymbolicLink(), "H removed the mirror's symlink entry");
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/link')).status, CCU_STATUS.READY);
      assert.equal((await call(sock, CCU_OP.STAT, 0, '/srv/app/real/new.txt')).status, CCU_STATUS.READY,
        "a file created in the link's target was answered from the older listing");
      assert.equal((await call(sock, CCU_OP.FETCH, 0, '/srv/app/real/file.txt')).status, CCU_STATUS.READY);
      assert.equal(await fs.readFile(inMirror('/srv/app/real/file.txt'), 'utf8'), 'rewritten',
        "a file rewritten in the link's target served its old bytes");
    } finally { await stop(); }
  });

  // PINS: H applies what it learned to the mirror — a child the source gained
  // is shaped, one it lost is removed — but a CLAIMED child is left alone, and
  // the daemon's epoch is bumped once K holds the answers.
  test('H shapes the mirror from the listing, leaves a claimed child alone, and bumps the epoch', async () => {
    const { EPOCH_PAGE_BYTES } = await import('../src/systems/fuse/control.ts');
    const pageDir = await mkdtemp('cc-ctl-h-epoch-');
    const page = path.join(pageDir, 'epoch');
    await fs.writeFile(page, Buffer.alloc(EPOCH_PAGE_BYTES));
    await start({ epochPage: page });
    try {
      await fs.writeFile(at('/srv/app/d/gone.txt'), 'g');
      await fs.writeFile(at('/srv/app/d/held.txt'), 'h');
      await call(sock, CCU_OP.LIST, 0, '/srv/app/d');
      assert.equal((await call(sock, CCU_OP.FETCH, FOR_WRITE, '/srv/app/d/held.txt')).status, CCU_STATUS.READY);
      await fs.rm(at('/srv/app/d/gone.txt'));
      await fs.rm(at('/srv/app/d/held.txt'));
      await fs.writeFile(at('/srv/app/d/new.txt'), 'nnn');
      const before = await fs.readFile(page, 'hex');
      await server.revalidate('/srv/app/d/x');
      assert.deepEqual((await fs.readdir(inMirror('/srv/app/d'))).sort(), ['held.txt', 'new.txt'],
        'the listing was not applied, or a claimed child was removed');
      assert.equal((await fs.stat(inMirror('/srv/app/d/new.txt'))).size, 3);
      assert.notEqual(await fs.readFile(page, 'hex'), before, 'H did not bump the epoch');
    } finally { await stop(); await fs.rm(pageDir, { recursive: true, force: true }); }
  });

  // PINS: an answer that arrives after an invalidation issued while it was in
  // flight is discarded — K is not repopulated by it, and the mirror is not
  // shaped from it.
  test('a revalidation answer that lands after invalidateAll is discarded', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    await start({ wrap: (s) => ({ ...s, readDirs: async (r) => { const a = await s.readDirs(r); await gate; return a; } }) });
    try {
      await fs.writeFile(at('/srv/app/d/a.txt'), 'aa');
      const h = server.revalidate('/srv/app/d/a.txt');
      await waitFor(() => calls.readDirs === 1);
      server.invalidateAll();
      release();
      await h;
      const c = count();
      await call(sock, CCU_OP.STAT, 0, '/srv/app/d/a.txt');
      assert.deepEqual(delta(c), { list: 1 }, 'the late answer was stored, so the STAT asked nothing');
    } finally { await stop(); }
  });

});

describe('the epoch page — cc bumps it on its own invalidation, and only there', () => {
  let box;
  before(async () => { box = await mkdtemp('cc-ctl-epoch-'); });
  after(async () => { await fs.rm(box, { recursive: true, force: true }); });

  const listenAt = async (name, epochPage) => {
    const sockPath = path.join(box, `${name}.sock`);
    const server = await ControlServer.listen({
      socketPath: sockPath, divergedRecord: `${sockPath}.diverged.json`, recoveredDir: `${sockPath}.recovered`,
      mirror: box, source: localDirSource(box), tiers: [], log: () => {}, epochPage,
    });
    return { server, sockPath };
  };
  const page = async (name) => {
    const { EPOCH_PAGE_BYTES } = await import('../src/systems/fuse/control.ts');
    const p = path.join(box, `${name}.epoch`);
    await fs.writeFile(p, Buffer.alloc(EPOCH_PAGE_BYTES), { mode: 0o600 });
    return p;
  };
  const fdsAt = async (target) => {
    const out = [];
    for (const fd of await fs.readdir('/proc/self/fd')) {
      const to = await fs.readlink(`/proc/self/fd/${fd}`).catch(() => null);
      if (to === target) out.push(fd);
    }
    return out;
  };

  // PINS: `invalidateAll()` writes a NEW value into the page before it returns
  // (read back synchronously, with no await between), and `invalidatePaths()`
  // writes nothing — a path-scoped change reaches the daemon's cache by expiry,
  // not by staling every entry of every tgid.
  test('invalidateAll writes the page synchronously; invalidatePaths leaves it alone', async () => {
    const p = await page('bump');
    const { server } = await listenAt('bump', p);
    try {
      const zero = readFileSync(p).toString('hex');
      server.invalidatePaths(['/srv/app/x', '/srv/app']);
      assert.equal(readFileSync(p).toString('hex'), zero, 'a path-scoped invalidation bumped the page');
      server.invalidateAll();
      const one = readFileSync(p).toString('hex');
      assert.notEqual(one, zero, 'invalidateAll returned without writing the page');
      server.invalidateAll();
      assert.notEqual(readFileSync(p).toString('hex'), one, 'a second invalidateAll wrote the same value');
      assert.equal(one.length, zero.length, 'the bump changed the page size');
    } finally { await server.close(); }
  });

  // PINS: a page `listen()` cannot open refuses the listen, and the refusal
  // releases what `listen()` already made — the socket file is gone and the
  // same path listens again.
  test('an epoch page that cannot be opened refuses listen() and leaves no socket behind', async () => {
    const missing = path.join(box, 'no-such.epoch');
    await assert.rejects(() => listenAt('refused', missing), { code: 'ENOENT' });
    await assert.rejects(() => fs.access(path.join(box, 'refused.sock')), 'the refused listen left its socket file');
    const { server } = await listenAt('refused', await page('refused'));
    await server.close();
  });

  // PINS: `close()` releases the page's fd — none of this process's fds still
  // names the page after it.
  test('close() releases the epoch page fd', async () => {
    const p = await page('fd');
    const { server } = await listenAt('fd', p);
    assert.equal((await fdsAt(p)).length, 1, 'listen() did not hold exactly one fd on the page');
    await server.close();
    assert.deepEqual(await fdsAt(p), [], 'close() leaked the epoch page fd');
  });
});
