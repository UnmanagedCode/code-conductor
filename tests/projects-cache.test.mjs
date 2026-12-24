// The project listing's facts cache (src/projectsCache.ts): when a read is
// answered with what is known, when it waits, and when a measurement that lands
// is announced. The rules are driven on a cache of the test's own, with a
// measurement it holds and a mocked clock; the last two groups drive GET
// /api/projects and real sockets. bootServer() sets a zero lifetime, where every
// read waits for live data.

import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { bootServer, api, freshProjectsRoot, rmrf, registerLocalProject, waitFor } from './helpers.mjs';
import * as projectsCache from '../src/projectsCache.ts';
import { unreachableFacts } from '../src/projectFacts.ts';
import { localSystem } from '../src/systems/registry.ts';
import { liveSystemProto } from './systemHandle.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCENARIO = path.join(__dirname, 'fixtures', 'scenario-instance.json');

function git(cwd, ...args) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', cwd, ...args], { encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); }
      else resolve({ stdout, stderr });
    });
  });
}

async function makeRealRepo(projectsRoot, name) {
  const repoPath = path.join(projectsRoot, name);
  await fs.mkdir(repoPath, { recursive: true });
  await registerLocalProject(name, repoPath);
  await git(repoPath, 'init', '-q', '-b', 'main');
  await git(repoPath, 'config', 'user.email', 'test@example.com');
  await git(repoPath, 'config', 'user.name', 'test');
  await git(repoPath, 'config', 'commit.gpgsign', 'false');
  await fs.writeFile(path.join(repoPath, 'README.md'), '# test\n');
  await git(repoPath, 'add', '.');
  await git(repoPath, 'commit', '-q', '-m', 'initial');
  return repoPath;
}

// ── The rules, on a cache of the test's own ───────────────────────────────────

const TTL = 2_000;
const BOUND = 10_000;
const P = { name: 'p', system: 'local', remoteId: null, path: '/srv/p', workspace: null };
const factsWith = (over = {}) => ({
  systemUnreachable: null, gitRefusal: null, isGitRepo: true, unbornHead: false, selection: { mode: 'unset' },
  mergeStatus: { ahead: null, behind: null, upstream: null }, worktrees: new Map(), ...over,
});
const upstreamAt = (behind) => factsWith({ mergeStatus: { ahead: 0, behind, upstream: 'origin/main' } });
/** Let every settled promise run its continuations. */
const drain = () => new Promise((r) => { setImmediate(r); });

/**
 * A cache whose measurements the test answers: `runs[i].land(facts)` or
 * `.miss(reason)`. `frames` counts what a hub would send. The clock only moves
 * through `tick`.
 */
function rig(t, { ttlMs = TTL } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const runs = [];
  const r = { runs, frames: 0 };
  const measure = (p, { signal }) => new Promise((resolve) => {
    runs.push({ p, signal, land: (facts) => resolve({ facts }), miss: (reason) => resolve({ missed: reason }) });
  });
  r.cache = projectsCache.createFactsCache({ measure, ttlMs, boundMs: () => BOUND, onOutdated: () => { r.frames++; } });
  /**
   * A read of a project listed at `asOf`, just now unless said otherwise, and
   * whether it has been answered yet.
   */
  r.read = (p = P, asOf) => {
    const got = { done: false, value: null };
    r.cache.read(p, asOf).then((v) => { got.done = true; got.value = v; });
    return got;
  };
  r.tick = async (ms) => { t.mock.timers.tick(ms); await drain(); };
  /** Known facts, measured and then aged past their lifetime. */
  r.seeded = async (facts = upstreamAt(0)) => {
    const first = r.read();
    await drain();
    runs[0].land(facts);
    await drain();
    assert.equal(first.done, true);
    await r.tick(TTL + 1);
  };
  return r;
}
const behindOf = (got) => got.value.facts.mergeStatus.behind;

describe('when a read waits', () => {
  // PINS: the first read of a project waits for its measurement, reads arriving
  // meanwhile share it, and reads within its lifetime are served from it.
  test('a first read waits, concurrent reads share one measurement, and a young result is served as is', async (t) => {
    const r = rig(t);
    const reads = [r.read(), r.read(), r.read()];
    await drain();
    assert.deepEqual([r.runs.length, reads.map((x) => x.done)], [1, [false, false, false]]);
    r.runs[0].land(upstreamAt(3));
    await drain();
    assert.deepEqual(reads.map(behindOf), [3, 3, 3]);
    await r.tick(TTL - 1);
    const later = r.read();
    await drain();
    assert.deepEqual([behindOf(later), later.value.notRefreshed, r.runs.length, r.frames], [3, null, 1, 0]);
  });

  // PINS: facts past their lifetime are served at once while one measurement
  // refreshes them in the background.
  test('older facts are served at once while the refresh is held', async (t) => {
    const r = rig(t);
    await r.seeded();
    const reads = [r.read(), r.read()];
    await drain();
    assert.deepEqual(reads.map((x) => [x.done, behindOf(x), x.value.notRefreshed]), [[true, 0, null], [true, 0, null]]);
    assert.equal(r.runs.length, 2, 'one refresh for both');
  });

  // PINS: after an invalidation a read waits for a measurement that STARTED
  // after it, however young the facts and whatever was already running.
  test('an invalidated project is measured again before it is answered', async (t) => {
    const r = rig(t);
    await r.seeded();
    r.read();
    await drain();
    r.cache.invalidate('p');
    const after = r.read();
    await drain();
    assert.equal(after.done, false);
    assert.equal(r.runs[1].signal.aborted, true, 'the measurement that predates the change is given up');
    r.runs[1].land(upstreamAt(8));
    await drain();
    assert.equal(after.done, false, 'and its result is dropped');
    assert.equal(r.frames, 0, 'without a frame');
    r.runs[2].land(upstreamAt(9));
    await drain();
    assert.equal(behindOf(after), 9);
    assert.equal(r.runs.length, 3);
  });

  // PINS: a read already waiting when its project changes is answered with a
  // measurement from after the change, not the one it was waiting for.
  test('a read waiting across an invalidation gets the later measurement', async (t) => {
    const r = rig(t);
    const waiting = r.read();
    await drain();
    r.cache.invalidate('p');
    r.runs[0].land(upstreamAt(1));
    await drain();
    assert.equal(waiting.done, false);
    r.runs[1].land(upstreamAt(2));
    await drain();
    assert.equal(behindOf(waiting), 2);
  });

  // PINS: one project's invalidation leaves another's facts served.
  test('invalidating one project leaves the others cached', async (t) => {
    const r = rig(t);
    const q = { ...P, name: 'q', path: '/srv/q' };
    r.read(); r.read(q);
    await drain();
    for (const run of r.runs) run.land(upstreamAt(0));
    await drain();
    r.cache.invalidate('p');
    const [mine, other] = [r.read(), r.read(q)];
    await drain();
    assert.deepEqual([mine.done, other.done], [false, true]);
    assert.deepEqual(r.runs.map((x) => x.p.name), ['p', 'q', 'p']);
  });

  // PINS: facts belong to the place they were measured on. Another path, target
  // or system is a project nothing is known about, never one served older facts.
  for (const [what, moved] of Object.entries({
    path: { path: '/srv/elsewhere' }, target: { remoteId: 'b' }, system: { system: 'box' },
  })) {
    test(`a project whose ${what} differs is unknown`, async (t) => {
      const r = rig(t);
      await r.seeded();
      const there = r.read({ ...P, ...moved });
      await drain();
      assert.equal(there.done, false);
      r.runs[1].miss('late');
      await drain();
      assert.equal(typeof there.value.facts.systemUnreachable, 'string', 'and the old facts do not stand in when it is not measured');
      assert.equal(there.value.facts.isGitRepo, undefined);
    });
  }

  // PINS: a project has one placement at a time. One that went elsewhere and came
  // back is unknown there again: a miss does not bring back what was measured
  // before it left.
  test('a project that moved away and back is not answered with what was measured before', async (t) => {
    const r = rig(t);
    await r.seeded(upstreamAt(5));
    r.read({ ...P, path: '/srv/elsewhere' });
    await drain();
    r.runs[1].land(upstreamAt(6));
    await drain();
    r.cache.invalidate('p');
    const back = r.read();
    await drain();
    assert.equal(back.done, false);
    r.runs[2].miss('did not arrive');
    await drain();
    assert.deepEqual([back.value.facts.systemUnreachable, back.value.facts.isGitRepo, back.value.notRefreshed], ['did not arrive', undefined, null]);
  });

  // PINS: a measurement of the old placement still running when the project is
  // read at its new one answers nobody there, and is not announced.
  test('a measurement of the old placement never lands in the new one', async (t) => {
    const r = rig(t);
    await r.seeded(upstreamAt(0));
    r.read();
    await drain();
    const there = r.read({ ...P, path: '/srv/elsewhere' });
    await drain();
    r.runs[1].land(upstreamAt(5));
    await drain();
    assert.deepEqual([there.done, r.frames], [false, 0]);
    r.runs[2].land(upstreamAt(6));
    await drain();
    assert.equal(behindOf(there), 6);
    const again = r.read({ ...P, path: '/srv/elsewhere' });
    await drain();
    assert.deepEqual([behindOf(again), r.runs.length, r.frames], [6, 3, 0]);
  });

  // PINS: a read of a project listed before its registration last changed is
  // answered for where it was, and touches nothing the current placement has:
  // its running refresh still lands, is announced and is served.
  test('a read listed before a move leaves the new placement\'s facts and refresh alone', async (t) => {
    const r = rig(t);
    const before = r.cache.asOf();
    r.cache.forget('p');
    await r.seeded(upstreamAt(1));
    r.read();
    await drain();
    const stale = r.read({ ...P, path: '/srv/before' }, before);
    await drain();
    r.runs[1].land(upstreamAt(2));
    await drain();
    assert.equal(r.frames, 1);
    const now = r.read();
    await drain();
    assert.deepEqual([now.done && behindOf(now), stale.done, r.runs.length], [2, false, 3]);
    r.runs[2].land(upstreamAt(9));
    await drain();
    assert.deepEqual([behindOf(stale), r.frames], [9, 1]);
  });

  // PINS: the same when that read is the first after the move: the current
  // placement is cached and announced as ever, and the old one never is, not
  // even when its answer came at the deadline and its result later.
  test('a read listed before a move does not take the new placement\'s place by arriving first', async (t) => {
    const r = rig(t);
    const before = r.cache.asOf();
    r.cache.forget('p');
    const stale = r.read({ ...P, path: '/srv/before' }, before);
    await drain();
    const first = r.read();
    await drain();
    r.runs[1].land(upstreamAt(1));
    await drain();
    assert.equal(behindOf(first), 1);
    await r.tick(BOUND);
    assert.equal(typeof stale.value.facts.systemUnreachable, 'string');
    r.runs[0].land(upstreamAt(9));
    await drain();
    assert.equal(r.frames, 0, 'the old placement is not announced');
    const aged = r.read();
    await drain();
    assert.deepEqual([behindOf(aged), r.runs.length], [1, 3], 'served at once, one refresh behind it');
    r.runs[2].land(upstreamAt(2));
    await drain();
    const now = r.read();
    await drain();
    assert.deepEqual([r.frames, behindOf(now), r.runs.length], [1, 2, 3]);
  });

  // PINS: with no lifetime every read waits for live data.
  test('a zero lifetime never serves what is known', async (t) => {
    const r = rig(t, { ttlMs: 0 });
    const first = r.read();
    await drain();
    r.runs[0].land(upstreamAt(1));
    await drain();
    assert.equal(first.done, true);
    const second = r.read();
    await drain();
    assert.equal(second.done, false);
    r.runs[1].land(upstreamAt(2));
    await drain();
    assert.equal(behindOf(second), 2);
  });
});

describe('when a measurement is announced', () => {
  // PINS: a refresh that lands changed is announced once however many reads were
  // served without it, and the reads that announcement causes measure nothing.
  test('one frame for a changed refresh, and the read it causes starts no measurement', async (t) => {
    const r = rig(t);
    await r.seeded();
    r.read(); r.read(); r.read();
    await drain();
    r.runs[1].land(upstreamAt(1));
    await drain();
    assert.equal(r.frames, 1);
    const again = [r.read(), r.read(), r.read()];
    await drain();
    assert.deepEqual(again.map(behindOf), [1, 1, 1]);
    assert.deepEqual([r.runs.length, r.frames], [2, 1]);
  });

  // PINS: nothing is announced when the refresh finds what was served, nor when
  // every read waited for the result.
  test('no frame for an unchanged refresh, nor for a result nobody was answered without', async (t) => {
    const r = rig(t);
    await r.seeded(factsWith({ worktrees: new Map([['w\0' + 1, { ahead: 1, behind: 0 }]]) }));
    r.read();
    await drain();
    r.runs[1].land(factsWith({ worktrees: new Map([['w\0' + 1, { ahead: 1, behind: 0 }]]) }));
    await drain();
    assert.equal(r.frames, 0);
    r.cache.invalidate('p');
    r.read();
    await drain();
    r.runs[2].land(upstreamAt(7));
    await drain();
    assert.equal(r.frames, 0);
  });

  // PINS: which differences a client can see. A reason that is only worded
  // differently is not one; a reason that appears or goes is.
  const wt = (v) => factsWith({ worktrees: new Map([['w', v]]) });
  for (const [what, before, after, frames] of [
    ['a repo that stopped being one', factsWith(), factsWith({ isGitRepo: false }), 1],
    ['a first commit', factsWith({ unbornHead: true }), factsWith(), 1],
    ['an upstream', factsWith(), upstreamAt(0), 1],
    ['a worktree\'s divergence', wt({ ahead: 0, behind: 0 }), wt({ ahead: 1, behind: 0 }), 1],
    ['a worktree git dropped', wt({ ahead: 0, behind: 0 }), wt(null), 1],
    ['a worktree nothing is known about', factsWith(), wt({ ahead: null, behind: null }), 0],
    ['a convention selection', factsWith(), factsWith({ selection: { mode: 'none' } }), 1],
    ['a system that went away', factsWith(), unreachableFacts('gone'), 1],
    ['a system still away for a reworded reason', unreachableFacts('gone 1'), unreachableFacts('gone 2'), 0],
    ['an unreadable file reworded', factsWith({ selection: { error: 'a' } }), factsWith({ selection: { error: 'b' } }), 0],
    ['an ownership refusal', factsWith(), factsWith({ isGitRepo: undefined, gitRefusal: 'no' }), 1],
  ]) {
    test(`${what}: ${frames ? 'one frame' : 'no frame'}`, async (t) => {
      const r = rig(t);
      await r.seeded(before);
      r.read();
      await drain();
      r.runs[1].land(after);
      await drain();
      assert.equal(r.frames, frames);
    });
  }
});

describe('a measurement that misses its deadline', () => {
  // PINS: a miss establishes nothing: known facts stay, labelled with the
  // reason, until a measurement succeeds — announced when the label comes and
  // when it goes, and not again while the misses go on.
  test('known facts stay, labelled, with one frame when the label appears and one when it goes', async (t) => {
    const r = rig(t);
    await r.seeded();
    r.read();
    await drain();
    r.runs[1].miss('did not arrive 1');
    await drain();
    assert.equal(r.frames, 1);
    for (const i of [2, 3]) {
      await r.tick(TTL + 1);
      const got = r.read();
      await drain();
      assert.deepEqual([behindOf(got), got.value.notRefreshed], [0, `did not arrive ${i - 1}`], 'the latest reason');
      r.runs[i].miss(`did not arrive ${i}`);
      await drain();
    }
    assert.equal(r.frames, 1);
    await r.tick(TTL + 1);
    r.read();
    await drain();
    r.runs[4].land(upstreamAt(0));
    await drain();
    assert.equal(r.frames, 2);
    const healed = r.read();
    await drain();
    assert.equal(healed.value.notRefreshed, null);
  });

  // PINS: with nothing known a miss reads as unreachable with the reason; the
  // next reads get that at once and never wait the deadline out again.
  test('with nothing known the row is unreachable, and later reads do not wait again', async (t) => {
    const r = rig(t);
    const first = r.read();
    await drain();
    r.runs[0].miss('did not arrive');
    await drain();
    assert.deepEqual([first.value.facts.systemUnreachable, first.value.facts.isGitRepo, first.value.notRefreshed], ['did not arrive', undefined, null]);
    await r.tick(TTL + 1);
    const second = r.read();
    await drain();
    assert.equal(second.value.facts.systemUnreachable, 'did not arrive');
    assert.equal(r.runs.length, 2, 'and one more try runs behind it');
    r.runs[1].land(upstreamAt(0));
    await drain();
    assert.equal(r.frames, 1);
  });

  // PINS: a read waits no longer than the deadline even when the measurement
  // runs on; that result still lands, and corrects what was answered with one frame.
  test('a read is answered at the deadline and the late result corrects it with one frame', async (t) => {
    const r = rig(t);
    const reads = [r.read(), r.read()];
    await drain();
    await r.tick(BOUND - 1);
    assert.deepEqual(reads.map((x) => x.done), [false, false]);
    await r.tick(1);
    assert.deepEqual(reads.map((x) => x.done && typeof x.value.facts.systemUnreachable), ['string', 'string']);
    assert.equal(r.frames, 0, 'both were answered with exactly that');
    await r.tick(TTL + 1);
    const third = r.read();
    await drain();
    assert.equal(third.done, true);
    assert.equal(r.runs.length, 1, 'the running measurement is joined, not doubled');
    assert.equal(r.runs[0].signal.aborted, false);
    r.runs[0].land(upstreamAt(4));
    await drain();
    assert.equal(r.frames, 1);
    const fixed = r.read();
    await drain();
    assert.deepEqual([behindOf(fixed), fixed.value.notRefreshed, r.runs.length], [4, null, 1]);
  });

  // PINS: clients that were answered DIFFERENTLY from one measurement are each
  // corrected: the result matching the last answer does not hide that an earlier
  // one is now wrong.
  test('a client served before the deadline and one served after it are both corrected', async (t) => {
    const r = rig(t);
    await r.seeded(upstreamAt(0));
    r.read();
    await drain();
    await r.tick(BOUND);
    assert.equal(r.frames, 1, 'the label appeared');
    const labelled = r.read();
    await drain();
    assert.equal(typeof labelled.value.notRefreshed, 'string');
    r.runs[1].land(upstreamAt(0));
    await drain();
    assert.equal(r.frames, 2, 'and went');
  });

  // PINS: a change cc made is never answered with the facts from before it as if
  // they were current, even when the new measurement misses.
  test('after an invalidation a miss serves the earlier facts labelled, never bare', async (t) => {
    const r = rig(t);
    await r.seeded();
    r.cache.invalidate('p');
    const got = r.read();
    await drain();
    r.runs[1].miss('did not arrive');
    await drain();
    assert.deepEqual([behindOf(got), got.value.notRefreshed], [0, 'did not arrive']);
  });

  // PINS: a registration change reaches the reads already waiting: when their
  // renewed measurement misses, they do not fall back on the earlier facts.
  test('a read waiting when its project is forgotten is not answered with the earlier facts', async (t) => {
    const r = rig(t);
    await r.seeded();
    r.cache.invalidate('p');
    const waiting = r.read();
    await drain();
    r.cache.forget('p');
    await drain();
    assert.deepEqual([waiting.done, r.runs.length], [false, 3], 'measured again from after the change');
    r.runs[2].miss('did not arrive');
    await drain();
    assert.deepEqual([waiting.value.facts.systemUnreachable, waiting.value.facts.isGitRepo, waiting.value.notRefreshed], ['did not arrive', undefined, null]);
  });

  // PINS: a read's own wait is bounded however often its project changes.
  test('repeated invalidations do not extend a read past its deadline', async (t) => {
    const r = rig(t);
    const got = r.read();
    await drain();
    for (let i = 0; i < 4; i++) {
      await r.tick(BOUND / 4);
      assert.equal(got.done, i === 3);
      r.cache.invalidate('p');
      await drain();
    }
    assert.equal(typeof got.value.facts.systemUnreachable, 'string');
  });

  // PINS: an established failure is an answer: it replaces the facts.
  test('a dead system replaces the known facts', async (t) => {
    const r = rig(t);
    await r.seeded();
    r.read();
    await drain();
    r.runs[1].land(unreachableFacts('provider exited'));
    await drain();
    const got = r.read();
    await drain();
    assert.deepEqual([got.value.facts.systemUnreachable, got.value.facts.isGitRepo, got.value.notRefreshed], ['provider exited', undefined, null]);
  });
});

// ── Through GET /api/projects and real sockets ────────────────────────────────

// Shared server for integration tests; unit tests don't use it.
let ctx, instances, home, projectsRoot;
before(async () => { ctx = await bootServer({ scenarioPath: SCENARIO }); ({ instances } = ctx); });
after(async () => { await ctx.close(); });
beforeEach(async () => {
  const r = await freshProjectsRoot();
  home = r.home;
  projectsRoot = r.projectsRoot;
  ctx.projectsRoot = r.projectsRoot;
  ctx.claudeProjectsRoot = r.claudeProjectsRoot;
});
afterEach(async () => { await instances.shutdown(); await rmrf(home); });

describe('several clients on one warm listing', () => {
  const connect = async () => {
    const ws = new WebSocket(ctx.wsUrl);
    const frames = [];
    ws.on('message', (raw) => { frames.push(JSON.parse(raw.toString())); });
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    let probes = 0;
    return {
      /** `projects` frames so far: counted once the server answered a probe on the same socket. */
      async frames() {
        const reqId = `probe-${++probes}`;
        ws.send(JSON.stringify({ t: 'subscribe', id: 'no-such-instance', reqId }));
        await waitFor(() => frames.some((m) => m.t === 'ack' && m.reqId === reqId));
        return frames.filter((m) => m.t === 'projects').length;
      },
      close: () => ws.close(),
    };
  };
  /** Holds every probe until `open()`; `ran` counts them. */
  async function withHeldProbes(body) {
    const proto = liveSystemProto(localSystem());
    const orig = proto.exec;
    const h = { ran: 0, ended: 0 };
    let gate = new Promise((r) => { h.open = r; });
    proto.exec = async function (spec, opts) {
      h.ran++;
      await gate;
      try { return await orig.call(this, spec, opts); } finally { h.ended++; }
    };
    h.hold = () => { gate = new Promise((r) => { h.open = r; }); };
    try { return await body(h); } finally { h.open(); proto.exec = orig; }
  }
  const list = async () => (await api(ctx.baseUrl, 'GET', '/api/projects')).body;
  const LIFETIME = 300;

  // PINS: a `projects` frame goes out only on an actual change. Three clients
  // that all read at once, and read again on every frame, are sent none while
  // nothing changed and exactly one each when a project did — and the reads that
  // frame causes neither measure again nor send another.
  test('clients that re-read on every frame settle: no change no frame, one change one frame', async () => {
    const repo = await makeRealRepo(projectsRoot, 'moving');
    await makeRealRepo(projectsRoot, 'still');
    const clients = await Promise.all([connect(), connect(), connect()]);
    const sent = async () => Promise.all(clients.map((c) => c.frames()));
    const aged = () => new Promise((r) => { setTimeout(r, LIFETIME + 20); });
    try {
      projectsCache._resetForTest(LIFETIME);
      await Promise.all(clients.map(list));
      const start = await sent();
      await withHeldProbes(async (h) => {
        const refresh = async () => {
          await aged();
          h.hold();
          const [before, ended] = [h.ran, h.ended];
          const rows = await Promise.all(clients.map(list));
          await waitFor(() => h.ran === before + 2);
          h.open();
          await waitFor(() => h.ended === ended + 2);
          return rows;
        };
        for (let i = 0; i < 2; i++) await refresh();
        assert.deepEqual(await sent(), start, 'nothing changed');

        await git(repo, 'checkout', '-q', '--orphan', 'fresh');
        const rows = await refresh();
        assert.deepEqual(rows.map((r) => r.find((p) => p.name === 'moving').unbornHead), [false, false, false], 'all three were served what was known');
        await waitFor(async () => (await sent()).every((n, i) => n > start[i]));
        const ran = h.ran;
        const again = await Promise.all(clients.map(list));
        assert.deepEqual(again.map((r) => r.find((p) => p.name === 'moving').unbornHead), [true, true, true]);
        assert.equal(h.ran, ran, 'the read a frame causes measures nothing');
        assert.deepEqual(await sent(), start.map((n) => n + 1));
      });
    } finally {
      projectsCache._resetForTest(0);
      for (const c of clients) c.close();
    }
  });

  // PINS: the row's own field for known facts that could not be refreshed: null
  // while they could, the reason once a refresh missed its deadline.
  test('a row whose refresh missed its deadline keeps its facts and says so in `notRefreshed`', async () => {
    await makeRealRepo(projectsRoot, 'slow');
    let miss = false;
    const { measureProjectFacts } = await import('../src/projectFacts.ts');
    projectsCache._resetForTest(1, async (p, opts) => (miss ? { missed: 'did not arrive' } : measureProjectFacts(p, opts)));
    try {
      const [first] = await list();
      assert.deepEqual([first.isGitRepo, first.notRefreshed], [true, null]);
      miss = true;
      await waitFor(async () => (await list())[0].notRefreshed === 'did not arrive');
      const [row] = await list();
      assert.deepEqual([row.isGitRepo, row.systemUnreachable], [true, null]);
    } finally { projectsCache._resetForTest(0); }
  });
});

test('concurrent GET /api/projects requests return consistent data (coalescing)', async () => {
  await makeRealRepo(projectsRoot, 'demo');
  await api(ctx.baseUrl, 'POST', '/api/projects', { name: 'demo' });

  // Fire several requests in parallel — they should all receive the same
  // result; the in-flight coalescing ensures only one git fan-out runs.
  const results = await Promise.all(
    Array.from({ length: 6 }, () => api(ctx.baseUrl, 'GET', '/api/projects')),
  );

  for (const r of results) {
    assert.equal(r.status, 200);
    assert.equal(r.body.length, 1);
    assert.equal(r.body[0].name, 'demo');
    assert.equal(r.body[0].isGitRepo, true);
  }

  // All responses should be structurally identical.
  const first = JSON.stringify(results[0].body);
  for (const r of results.slice(1)) {
    assert.equal(JSON.stringify(r.body), first, 'all concurrent responses are identical');
  }
});

test('GET /api/projects returns correct shape with cached git facts', async () => {
  await makeRealRepo(projectsRoot, 'alpha');
  await api(ctx.baseUrl, 'POST', '/api/projects', { name: 'alpha' });

  const first = await api(ctx.baseUrl, 'GET', '/api/projects');
  assert.equal(first.status, 200);
  assert.equal(first.body[0].isGitRepo, true);
  assert.ok(Array.isArray(first.body[0].worktrees));
  assert.ok('mergeStatus' in first.body[0]);

  // Second sequential call — exercises the code path, verifies shape.
  const second = await api(ctx.baseUrl, 'GET', '/api/projects');
  assert.equal(second.status, 200);
  assert.equal(second.body[0].isGitRepo, true);
});

test('cache invalidated after DELETE worktree — subsequent fetch returns fresh state', async () => {
  await makeRealRepo(projectsRoot, 'demo');
  await api(ctx.baseUrl, 'POST', '/api/projects', { name: 'demo' });

  // Create an instance with worktree:true so the orchestrator creates a git
  // worktree and registers it.
  const spawn = await api(ctx.baseUrl, 'POST', '/api/instances', {
    project: 'demo', mode: 'bypassPermissions', worktree: true,
  });
  assert.equal(spawn.status, 201);
  const worktreeName = spawn.body.worktree.worktreeName;

  // Warm the path — verify the worktree is present.
  const before = await api(ctx.baseUrl, 'GET', '/api/projects');
  assert.equal(before.status, 200);
  assert.equal(before.body[0].worktrees.length, 1, 'worktree present before delete');

  // Kill the live instance so DELETE doesn't refuse due to an attached proc.
  await api(ctx.baseUrl, 'DELETE', `/api/instances/${spawn.body.id}`);

  // DELETE must invalidate the cache synchronously (before sending 200) so
  // the immediately following GET cannot race a stale entry.
  const del = await api(ctx.baseUrl, 'DELETE', `/api/projects/demo/worktrees/${worktreeName}`);
  assert.equal(del.status, 200);

  const after = await api(ctx.baseUrl, 'GET', '/api/projects');
  assert.equal(after.status, 200);
  assert.equal(after.body[0].worktrees.length, 0, 'worktree absent after delete + cache invalidation');
});

test('cache invalidated after DELETE project — subsequent fetch returns empty list', async () => {
  await makeRealRepo(projectsRoot, 'beta');
  await api(ctx.baseUrl, 'POST', '/api/projects', { name: 'beta' });

  const before = await api(ctx.baseUrl, 'GET', '/api/projects');
  assert.equal(before.body.length, 1);

  await api(ctx.baseUrl, 'DELETE', '/api/projects/beta');

  const after = await api(ctx.baseUrl, 'GET', '/api/projects');
  assert.equal(after.status, 200);
  assert.equal(after.body.length, 0, 'project absent after delete + cache invalidation');
});
