// What a remote union session COSTS the provider, counted in System calls.
//
// Each session is wired the way `attachRemote` wires a live one: a
// `ControlServer` over `systemSource` of the session's System view, and a
// `SessionRedirect` whose `revalidate` is that server's H and whose
// `invalidateKnowledge` is its `invalidateAll`. Every session shares ONE
// reference-provider `ProviderSystem` — one binding — so whatever one session
// does through the handle (its Bash, its writes, the handle's change bus) is
// visible to the others exactly as in production.
//
// A Read is driven in the order the kernel drives it: the CLI's PreToolUse hook
// first, then a STAT per path component from the mirror root down, then the
// FETCH. A background view (the CLI's git indicator, its config watch) is a
// STAT with no hook in front of it.
//
// "Provider ops" are the calls a session's source makes on its System view;
// each is one provider round trip.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { mkdtemp } from './tmpRegistry.mjs';
import { rmrf } from './rmrf.mjs';
import { ProviderSystem } from '../src/systems/providerSystem.ts';
import { REFERENCE_PROVIDER } from './referenceProviderHarness.mjs';
import { systemSource } from '../src/systems/fuse/systemSource.ts';
import { ControlServer, encodeRequest, CCU_OP, CCU_STATUS, CCU_REPLY_LEN } from '../src/systems/fuse/control.ts';
import { KNOWLEDGE_TTL_MS } from '../src/systems/fuse/remoteKnowledge.ts';
import { SessionRedirect } from '../src/systems/toolRedirect.ts';
import { redirectTierOptions, redirectOutputOptions } from './tierFixture.mjs';

const { READY, ABSENT } = CCU_STATUS;

// A System view that counts what is asked of it and forwards to the shared
// handle. `ops` is every call; `lists` counts single-directory listings by path
// — the re-lists a background view pays.
function countingView(system) {
  const ops = [];
  const lists = new Map();
  const view = new Proxy(system, {
    get(target, key) {
      const v = Reflect.get(target, key, target);
      if (typeof v !== 'function') return v;
      if (key === 'onRemoteChange' || key === 'dispose') return v.bind(target);
      return (...args) => {
        ops.push(String(key));
        if (key === 'readDir') lists.set(args[0], (lists.get(args[0]) ?? 0) + 1);
        return v.apply(target, args);
      };
    },
  });
  return { view, ops, lists };
}

// One binding — a shared handle on the reference provider — and a project
// root on it holding `f.txt` at depth 1 and `a/b/f.txt` at depth 3.
async function binding(t) {
  const box = await fs.realpath(await mkdtemp('cc-round-trips-'));
  const root = path.join(box, 'app');
  await fs.mkdir(path.join(root, 'a/b'), { recursive: true });
  await fs.writeFile(path.join(root, 'f.txt'), 'one');
  await fs.writeFile(path.join(root, 'a/b/f.txt'), 'three');
  const system = new ProviderSystem({ id: 'ref', launch: { argv: ['node', REFERENCE_PROVIDER] } });
  const clock = { t: 0 };
  const sessions = [];
  t.after(async () => {
    for (const s of sessions) await s.close();
    system.dispose();
    await rmrf(box);
  });
  let n = 0;
  async function session() {
    const id = n++;
    const dir = path.join(box, `s${id}`);
    await fs.mkdir(path.join(dir, 'mirror'), { recursive: true });
    const counted = countingView(system);
    const tier = redirectTierOptions({ systemPath: root });
    const sockPath = path.join(dir, 'control.sock');
    const server = await ControlServer.listen({
      socketPath: sockPath, divergedRecord: `${sockPath}.diverged.json`, recoveredDir: `${sockPath}.recovered`,
      mirror: path.join(dir, 'mirror'), source: systemSource(counted.view), tiers: tier.tiers,
      now: () => clock.t, log: () => {},
    });
    const redirect = new SessionRedirect({
      system, systemId: system.id, systemPath: root,
      ...tier, ...redirectOutputOptions(),
      forwarderUrl: 'http://127.0.0.1:1/api/instances/x/bash-forward',
      emit: () => {},
      revalidate: (p) => server.revalidate(p),
      invalidateKnowledge: (why) => server.invalidateAll(why),
    });
    const sock = await new Promise((res, rej) => {
      const s = net.connect(sockPath, () => res(s));
      s.once('error', rej);
    });
    const frame = (op, p) => new Promise((res) => {
      let buf = Buffer.alloc(0);
      const on = (c) => {
        buf = Buffer.concat([buf, c]);
        if (buf.length >= CCU_REPLY_LEN) { sock.off('data', on); res(buf[4]); }
      };
      sock.on('data', on);
      sock.write(encodeRequest(op, 0, p));
    });
    const mirrorPath = (p) => path.join(dir, 'mirror', p);
    const s = {
      ...counted,
      server,
      // A background view: a STAT with no hook in front of it.
      stat: (p) => frame(CCU_OP.STAT, p),
      // A Read, in kernel order. Answers the final status and the bytes the
      // union serves.
      async read(p) {
        await s.hook(p);
        return s.walk(path.relative(root, p).split(path.sep));
      },
      // The CLI's PreToolUse hook for a Read of `p`.
      async hook(p) {
        const d = await redirect.preToolUse('Read', { file_path: p });
        assert.equal(d.decision, 'allow', `the Read of ${p} was refused`);
      },
      // The kernel's walk from the mirror root along `rel` — the components it
      // actually visits, a followed symlink's target included — then the FETCH.
      async walk(rel) {
        let status = READY;
        for (let i = 0; i <= rel.length && status === READY; i++) {
          status = await frame(CCU_OP.STAT, path.join(root, ...rel.slice(0, i)));
        }
        if (status !== READY) return { status, bytes: null };
        const p = path.join(root, ...rel);
        const fetched = await frame(CCU_OP.FETCH, p);
        assert.equal(fetched, READY, `the FETCH of ${p} answered ${fetched}`);
        return { status, bytes: await fs.readFile(mirrorPath(p), 'utf8') };
      },
      mirrorPath,
      // The session's own Bash, forwarded and settled through the product path.
      bash: async (command) => {
        const r = await redirect.runForwarded(command, {});
        assert.equal(r.code, 0, r.stderr);
      },
      opsDuring: async (fn) => { const before = counted.ops.length; await fn(); return counted.ops.slice(before); },
      close: async () => { sock.destroy(); await redirect.close(); await server.close(); },
    };
    sessions.push(s);
    return s;
  }
  return { root, clock, session };
}

// PINS: a cold Read one level under the project root costs at most 4 provider
// round trips, hook to FETCH — the chain is learnt in one batch, not a stat per
// component.
test('a cold depth-1 Read costs at most 4 provider ops', async (t) => {
  const b = await binding(t);
  const s = await b.session();
  let r;
  const ops = await s.opsDuring(async () => { r = await s.read(path.join(b.root, 'f.txt')); });
  assert.deepEqual(r, { status: READY, bytes: 'one' });
  t.diagnostic(`cold depth-1 Read: ${ops.length} ops (${ops.join(', ')})`);
  assert.ok(ops.length <= 4, `a cold depth-1 Read cost ${ops.length} ops: ${ops.join(', ')}`);
});

// PINS: depth is not a round-trip multiplier — a cold Read two directories
// deeper costs at most one op more than a cold depth-1 Read.
test('a cold depth-3 Read costs at most one op more than depth 1', async (t) => {
  const b = await binding(t);
  const one = await b.session();
  const three = await b.session();
  const d1 = await one.opsDuring(() => one.read(path.join(b.root, 'f.txt')));
  let r;
  const d3 = await three.opsDuring(async () => { r = await three.read(path.join(b.root, 'a/b/f.txt')); });
  assert.deepEqual(r, { status: READY, bytes: 'three' });
  t.diagnostic(`cold Read: depth 1 ${d1.length} ops, depth 3 ${d3.length} ops (${d3.join(', ')})`);
  assert.ok(d3.length <= d1.length + 1,
    `depth 3 cost ${d3.length} ops (${d3.join(', ')}) against depth 1's ${d1.length} (${d1.join(', ')})`);
});

// PINS: re-reading an unchanged file within the knowledge TTL costs at most one
// op — the hook's revalidation — and moves no bytes.
test('a re-read within the TTL costs at most 1 provider op', async (t) => {
  const b = await binding(t);
  const s = await b.session();
  const p = path.join(b.root, 'a/b/f.txt');
  await s.read(p);
  b.clock.t += KNOWLEDGE_TTL_MS - 1;
  let r;
  const ops = await s.opsDuring(async () => { r = await s.read(p); });
  assert.deepEqual(r, { status: READY, bytes: 'three' });
  t.diagnostic(`warm re-read: ${ops.length} ops (${ops.join(', ')})`);
  assert.ok(ops.length <= 1, `a warm re-read cost ${ops.length} ops: ${ops.join(', ')}`);
});

// PINS THE OWN-BASH ROW: after the session's own Bash creates, rewrites or
// removes a file, the very next answer — a background STAT with no hook, and a
// Read — is the new one, with no clock movement at all.
test("the session's own Bash touch, rewrite and rm are seen at once, by a background STAT and by a Read", async (t) => {
  const b = await binding(t);
  const s = await b.session();
  const fresh = path.join(b.root, 'new.txt');
  const f = path.join(b.root, 'f.txt');
  assert.equal(await s.stat(fresh), ABSENT);
  await s.read(f);

  await s.bash(`printf made > '${fresh}'`);
  assert.equal(await s.stat(fresh), READY, "a background view missed the session's own create");
  assert.deepEqual(await s.read(fresh), { status: READY, bytes: 'made' });

  await s.bash(`printf rewritten > '${f}'`);
  assert.deepEqual(await s.read(f), { status: READY, bytes: 'rewritten' });

  await s.bash(`rm '${fresh}'`);
  assert.equal(await s.stat(fresh), ABSENT, "a background view missed the session's own rm");
  assert.equal((await s.read(fresh)).status, ABSENT);
});

// PINS THE OTHER-SESSION ROW: a change another session (or anything outside
// this one) makes is answered from K by a background view inside the TTL —
// that is the T bound, and it costs nothing — but a Read sees it at once,
// because its hook re-learns the chain.
test("another session's touch and rewrite reach a Read at once, through the hook", async (t) => {
  const b = await binding(t);
  const s = await b.session();
  const other = await b.session();
  const fresh = path.join(b.root, 'a/theirs.txt');
  const f = path.join(b.root, 'a/b/f.txt');
  assert.equal(await s.stat(fresh), ABSENT);
  await s.read(f);

  await other.bash(`printf theirs > '${fresh}' && printf changed-by-them > '${f}'`);
  const quiet = await s.opsDuring(async () => {
    assert.equal(await s.stat(fresh), ABSENT, 'the premise: a background view inside the TTL answers from K');
  });
  assert.deepEqual(quiet, [], 'a background STAT inside the TTL asked the provider');
  assert.deepEqual(await s.read(fresh), { status: READY, bytes: 'theirs' });
  assert.deepEqual(await s.read(f), { status: READY, bytes: 'changed-by-them' });
});

// PINS THE OTHER-SESSION ROW THROUGH A SYMLINKED DIRECTORY: a Read of
// `link/f.txt` — the hook naming the link, the kernel walking into its target
// `real` — sees another session's rewrite and create under `real` at once,
// though this session holds a fresh listing of `real` from before them, and
// the mirror's `link` entry is still a symlink afterwards.
test("another session's change under a symlinked directory reaches a Read through the link", async (t) => {
  const b = await binding(t);
  await fs.mkdir(path.join(b.root, 'real'));
  await fs.writeFile(path.join(b.root, 'real/f.txt'), 'old');
  await fs.symlink('real', path.join(b.root, 'link'));
  const s = await b.session();
  const other = await b.session();
  assert.deepEqual(await s.read(path.join(b.root, 'real/f.txt')), { status: READY, bytes: 'old' });
  assert.equal(await s.stat(path.join(b.root, 'real/new.txt')), ABSENT);
  assert.equal(await s.stat(path.join(b.root, 'link')), READY);

  await other.bash(`printf rewritten > '${path.join(b.root, 'real/f.txt')}' && printf n > '${path.join(b.root, 'real/new.txt')}'`);
  await s.hook(path.join(b.root, 'link/f.txt'));
  assert.ok((await fs.lstat(s.mirrorPath(path.join(b.root, 'link')))).isSymbolicLink(), "H removed the mirror's link");
  assert.equal(await s.stat(path.join(b.root, 'link')), READY);
  assert.deepEqual(await s.walk(['real', 'f.txt']), { status: READY, bytes: 'rewritten' });
  await s.hook(path.join(b.root, 'link/new.txt'));
  assert.deepEqual(await s.walk(['real', 'new.txt']), { status: READY, bytes: 'n' });
});

// THE MULTI-AGENT INVARIANT. N sessions share one binding; each runs its own
// Bash at a fixed period and has background views polling D directories. Each
// session's re-lists stay bounded by D × (W/T + W/B + 1) over a window W, and
// are the SAME whether 1 or 8 sessions share the binding: another session's
// Bash costs this one nothing. Counts are taken on a shared fake clock, with
// every Bash really forwarded through the shared handle.
test('each session re-lists D × (1/T + its own Bash rate), independent of how many sessions share the binding', async (t) => {
  const T = KNOWLEDGE_TTL_MS;
  const W = 6 * T;
  const B = (3 * T) / 2;          // each session's own Bash period
  const P = T / 10;               // the background views' poll period

  async function run(N) {
    const b = await binding(t);
    const views = [b.root, path.join(b.root, 'a'), path.join(b.root, 'a/b')];
    const ss = [];
    for (let i = 0; i < N; i++) ss.push(await b.session());
    for (b.clock.t = 0; b.clock.t <= W; b.clock.t += P) {
      if (b.clock.t > 0 && b.clock.t % B === 0) {
        await Promise.all(ss.map((s, i) => s.bash(`touch '${path.join(b.root, `s${i}.marker`)}'`)));
      }
      for (const s of ss) for (const v of views) assert.equal(await s.stat(v), READY);
    }
    return ss.map((s) => Object.fromEntries([...s.lists].map(([p, c]) => [path.relative(b.root, p) || '.', c])));
  }

  const [alone] = await run(1);
  const crowd = await run(8);
  const D = Object.keys(alone).length;
  t.diagnostic(`re-lists over W=${W}ms, T=${T}ms, B=${B}ms: alone ${JSON.stringify(alone)}; session 0 of 8 ${JSON.stringify(crowd[0])}`);
  assert.ok(D > 0, 'the premise: the background views re-list something');
  for (const [dir, c] of Object.entries(alone)) {
    assert.ok(c <= W / T + W / B + 1, `'${dir}' was re-listed ${c} times alone, past W/T + W/B + 1`);
    assert.ok(c > W / T + 1, `'${dir}' was re-listed ${c} times alone: the session's own Bash did not re-list it`);
  }
  crowd.forEach((lists, i) => assert.deepEqual(lists, alone, `session ${i} of 8 re-listed differently from a session alone`));
});
