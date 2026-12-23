// The two implementations of `System` must be OBSERVATIONALLY EQUIVALENT.
//
// The whole point of Phase 1's seam is that a caller neither knows nor cares
// which one it holds; the whole point of Phase 3's gate is that the entire app
// runs over either. So every scenario here runs twice — once against the
// in-process LocalSystem, once against a ProviderSystem over the reference
// provider — on its own identical temp tree, and the two answers are compared.
//
// This is what catches a divergence the app's own tests would not: an option
// that means something slightly different on the wire, an error code that only
// one side produces, a cap applied at the wrong end.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { LocalSystem } from '../src/systems/localSystem.ts';
import { READ_DIRS_MAX_ENTRIES, msFromNanos } from '../src/systems/system.ts';
import { CAPABILITY_CONFIGS, makeProviderSystem } from './referenceProviderHarness.mjs';
import { rmrf } from './rmrf.mjs';
import { mkdtemp } from './tmpRegistry.mjs';

// Fields that cannot match by construction: wall-clock duration, and the roots
// the two runs were given.
function normalise(r, root) {
  const scrub = (s) => (typeof s === 'string' ? s.split(root).join('<ROOT>') : s);
  return {
    code: r.code,
    stdout: scrub(r.stdout),
    stderr: scrub(r.stderr),
    output: scrub(r.output),
    timedOut: r.timedOut,
    truncated: r.truncated,
    spawnError: scrub(r.spawnError),
  };
}

// Run one scenario against both implementations and return both answers.
// Each gets its OWN tree, built by `setup`, so a scenario can write freely.
// Under more than one configuration the provider answers must also agree with
// each other; the first is the one returned.
async function both(setup, scenario, configs = [CAPABILITY_CONFIGS[0]]) {
  const run = async (sys) => {
    const dir = await mkdtemp('cc-parity-');
    const root = await fs.realpath(dir);
    try {
      await setup?.(root);
      return await scenario(sys, root);
    } finally { await rmrf(dir); }
  };
  const local = await run(new LocalSystem());
  const answers = [];
  for (const config of configs) {
    const provider = makeProviderSystem(config.flags);
    try { answers.push(await run(provider)); }
    finally { provider.dispose(); }
    assert.deepEqual(answers.at(-1), answers[0], config.name);
  }
  return [local, answers[0]];
}

// For the members whose route a capability picks (`lstat`, `readDir`,
// `readDirs`): every configuration, so both routes are held to `local`.
const onEveryRoute = (setup, scenario) => both(setup, scenario, CAPABILITY_CONFIGS);

// `code`/`message` only: the two implementations report the same FAILURE, not
// necessarily the same prose (one has a node errno, the other a tool's stderr).
async function codeOf(fn) {
  try { await fn(); return { ok: true }; }
  catch (e) { return { ok: false, code: e.code }; }
}

test('exec: the ordinary results agree — streams, exit code, cwd and env', async () => {
  const [a, b] = await both(null, async (sys, root) => ({
    echo: normalise(await sys.exec({ argv: ['echo', 'hello'] }, { cwd: root }), root),
    shell: normalise(await sys.exec({ shell: 'echo out; echo err >&2; exit 5' }, { cwd: root }), root),
    cwd: normalise(await sys.exec({ argv: ['pwd'] }, { cwd: root }), root),
    // A caller-named `env` REPLACES on both. THE DEFAULT IS NOT COMPARED HERE,
    // and co-location is not the reason it would agree: a caller that mutates
    // `process.env` after the provider launched now makes the two DISAGREE on
    // this very machine. The deleted `exec sends the CALLER's environment` test
    // was built on exactly that scenario and, under the old default, asserted
    // the opposite — that both implementations saw the late value. This
    // scenario mutates nothing, so both sides read one unchanging environment.
    //
    // Where the default is pinned instead, on the two-half split the env
    // suite's header sets out: the LIVE half (a late mutation) in
    // tests/systems-exec-env.test.mjs, the STATIC half (what the two
    // environments contain) in tests/systems-docker-boundary.real.test.mjs,
    // since on one machine those contents coincide. The field's ABSENCE on the
    // wire is pinned in the env suite too, and is a claim about the frame
    // rather than about either environment's contents.
    env: normalise(await sys.exec({ argv: ['sh', '-c', 'echo "[$CC_PARITY]"'] }, {
      cwd: root, env: { CC_PARITY: 'v', PATH: process.env.PATH },
    }), root),
  }));
  assert.deepEqual(a, b);
  assert.equal(a.cwd.stdout, '<ROOT>\n');
});

test('exec: a command that cannot start reports the same failure shape on both', async () => {
  const [a, b] = await both(null, async (sys, root) => ({
    missing: normalise(await sys.exec({ argv: ['cc-definitely-not-a-binary'] }, { cwd: root }), root),
    // spawn throws SYNCHRONOUSLY for a NUL byte in an argv entry — a different
    // path from a missing binary, and one both implementations must still turn
    // into a result rather than a throw.
    nul: normalise(await sys.exec({ argv: ['echo', 'a\u0000b'] }, { cwd: root }), root),
    badCwd: normalise(await sys.exec({ argv: ['echo', 'x'] }, { cwd: path.join(root, 'no-such-dir') }), root),
  }));
  for (const key of ['missing', 'nul', 'badCwd']) {
    assert.equal(a[key].code, 1, key);
    assert.equal(a[key].timedOut, false, key);
    assert.ok(a[key].spawnError, `${key}: a failure to launch is a spawnError on both`);
    assert.ok(b[key].spawnError, key);
    assert.equal(a[key].stderr, a[key].spawnError, `${key}: the message fills the empty diagnostic fields`);
    assert.equal(b[key].stderr, b[key].spawnError, key);
  }
  assert.match(a.missing.spawnError, /ENOENT/);
  assert.match(b.missing.spawnError, /ENOENT/);
  assert.match(a.nul.spawnError, /null bytes/);
  assert.match(b.nul.spawnError, /null bytes/);
});

test('exec: the three output controls truncate, drain and fence identically', async () => {
  const spew = { shell: 'for i in $(seq 1 400); do echo 0123456789012345678901234567890123456789; done' };
  const [a, b] = await both(null, async (sys, root) => ({
    tail: normalise(await sys.exec(spew, { cwd: root, cap: 137 }), root),
    head: normalise(await sys.exec(spew, { cwd: root, headCapBytes: 137 }), root),
    fence: normalise(await sys.exec(spew, { cwd: root, maxBufferBytes: 600 }), root),
    // A command that has ALREADY EXITED 0 when its output crosses the fence:
    // the overflow must still be reported as a failure, or a caller that parses
    // output whole reads a clipped parse as the truth.
    fenceAfterSuccess: normalise(await sys.exec({ shell: 'echo abcdefghij' }, { cwd: root, maxBufferBytes: 3 }), root),
    plain: normalise(await sys.exec(spew, { cwd: root }), root),
  }));
  assert.deepEqual(a.tail, b.tail);
  assert.deepEqual(a.plain, b.plain);
  assert.equal(a.tail.stdout.length, 137);
  assert.equal(a.fence.code, 1);
  assert.equal(b.fence.code, 1);
  assert.deepEqual(a.fence.stderr, b.fence.stderr, 'the overflow diagnostic is the same text on both');
  assert.deepEqual(a.fenceAfterSuccess, b.fenceAfterSuccess);
  assert.equal(a.fenceAfterSuccess.code, 1,
    'an overflow is a FAILURE even when the command itself exited 0');
  assert.equal(a.fenceAfterSuccess.truncated, true);
  assert.equal(a.head.truncated, true);
  assert.equal(b.head.truncated, true);
  // The head cap retains WHOLE chunks, so how much lands past the budget
  // depends on chunk arrival — equal exactly is not a property either
  // implementation promises. What both promise is: at least the budget, marked
  // truncated, and the command still ran to completion.
  for (const r of [a.head, b.head]) {
    assert.ok(r.stdout.length >= 137);
    assert.equal(r.code, 0);
  }
});

test('exec: a timeout is 124 + timedOut on both, and stdin:ignore closes stdin on both', async () => {
  const [a, b] = await both(null, async (sys, root) => ({
    timeout: normalise(await sys.exec({ argv: ['sleep', '10'] }, { cwd: root, timeoutMs: 250 }), root),
    ignored: normalise(await sys.exec({ argv: ['cat'] }, { cwd: root, stdin: 'ignore', timeoutMs: 2_000 }), root),
  }));
  assert.deepEqual(a, b);
  assert.equal(a.timeout.code, 124);
  assert.equal(a.timeout.timedOut, true);
  assert.equal(a.ignored.timedOut, false);
});

// PINS: a Buffer stdin reaches the command byte-exact on both — NUL and
// non-UTF-8 bytes through `cat` in byte mode — and an empty Buffer is EOF on
// both rather than a hang.
test('exec: Buffer stdin arrives byte-exact on both, and an empty one is EOF', async () => {
  const nasty = Buffer.from([0x00, 0xff, 0xfe, 0x0a, 0xc3, 0x28, 0x00, 0x41]);
  const [a, b] = await both(null, async (sys, root) => {
    const cat = await sys.exec({ argv: ['cat'] }, { cwd: root, stdin: nasty, encoding: 'buffer', timeoutMs: 10_000 });
    const empty = await sys.exec({ argv: ['cat'] }, { cwd: root, stdin: Buffer.alloc(0), timeoutMs: 10_000 });
    const shell = await sys.exec({ shell: 'wc -c' }, { cwd: root, stdin: nasty, timeoutMs: 10_000 });
    return {
      cat: { code: cat.code, out: cat.stdoutBytes.toString('hex'), err: cat.stderrBytes.length, spawnError: cat.spawnError },
      empty: normalise(empty, root),
      shell: { code: shell.code, out: shell.stdout.trim() },
    };
  });
  assert.deepEqual(a, b);
  assert.equal(a.cat.out, nasty.toString('hex'));
  assert.equal(a.cat.code, 0);
  assert.equal(a.empty.stdout, '');
  assert.equal(a.empty.timedOut, false);
  assert.equal(a.shell.out, String(nasty.length));
});

// PINS: an envOverlay ADDS to the default environment on both, in argv AND
// shell form: a new name appears, an inherited name is overridden, PATH stays.
test('exec: envOverlay adds and overrides on both, in argv and shell form, keeping PATH', async () => {
  const overlay = { CC_PARITY_NEW: `v 'q' $x`, HOME: '/overlay-home' };
  const probe = 'printf "%s|%s|%s" "$CC_PARITY_NEW" "$HOME" "${PATH:+path}"';
  const [a, b] = await both(null, async (sys, root) => ({
    argv: normalise(await sys.exec({ argv: ['sh', '-c', probe] }, { cwd: root, envOverlay: overlay }), root),
    shell: normalise(await sys.exec({ shell: probe }, { cwd: root, envOverlay: overlay }), root),
  }));
  assert.deepEqual(a, b);
  assert.equal(a.argv.stdout, `${overlay.CC_PARITY_NEW}|/overlay-home|path`);
  assert.equal(a.shell.stdout, `${overlay.CC_PARITY_NEW}|/overlay-home|path`);
});

// PINS: in shell form the overlay is applied AFTER the login profile on both,
// so a profile that exports the same name cannot override the caller's value.
test('exec: a shell-form overlay beats the login profile on both', async () => {
  const [a, b] = await both(
    async (root) => {
      await fs.mkdir(path.join(root, 'home'));
      await fs.writeFile(path.join(root, 'home', '.bash_profile'), 'export CC_PARITY_P=from-profile\nexport CC_PARITY_Q=profile-only\n');
    },
    async (sys, root) => normalise(await sys.exec({ shell: 'printf "%s|%s" "$CC_PARITY_P" "$CC_PARITY_Q"' }, {
      cwd: root, env: { ...process.env, HOME: path.join(root, 'home') }, envOverlay: { CC_PARITY_P: 'from-overlay' },
    }), root),
  );
  assert.deepEqual(a, b);
  assert.equal(a.stdout, 'from-overlay|profile-only');
});

// PINS: a missing argv[0] is the SAME never-started failure on both when the
// call carries stdin or an overlay — the provider's wrapped path must not turn
// it into an exit 127 from a shell that started.
test('exec: a missing argv[0] with stdin or an overlay is the same spawn failure on both', async () => {
  const [a, b] = await both(null, async (sys, root) => ({
    stdin: normalise(await sys.exec({ argv: ['cc-definitely-not-a-binary'] }, { cwd: root, stdin: Buffer.from('x') }), root),
    overlay: normalise(await sys.exec({ argv: ['cc-definitely-not-a-binary'] }, { cwd: root, envOverlay: { A: 'b' } }), root),
  }));
  assert.deepEqual(a, b);
  for (const key of ['stdin', 'overlay']) {
    assert.equal(a[key].spawnError, 'spawn cc-definitely-not-a-binary ENOENT', key);
    assert.equal(a[key].code, 1, key);
  }
});

// PINS: a bare argv[0] whose only PATH candidate is a NON-EXECUTABLE file is the
// same EACCES spawn failure on both (an overlay PATH puts the provider on its
// wrapped path), and an executable candidate later on PATH runs on both.
test('exec: a bare name with only non-executable PATH candidates is EACCES on both', async () => {
  const name = 'cc-pathprobe';
  const [a, b] = await both(
    async (root) => {
      await fs.mkdir(path.join(root, 'nonexec'));
      await fs.mkdir(path.join(root, 'exec'));
      await fs.writeFile(path.join(root, 'nonexec', name), '#!/bin/sh\necho nonexec-ran\n', { mode: 0o644 });
      await fs.writeFile(path.join(root, 'exec', name), '#!/bin/sh\necho exec-ran\n', { mode: 0o755 });
    },
    async (sys, root) => ({
      nonexec: normalise(await sys.exec({ argv: [name] }, {
        cwd: root, envOverlay: { PATH: path.join(root, 'nonexec') },
      }), root),
      later: normalise(await sys.exec({ argv: [name] }, {
        cwd: root, envOverlay: { PATH: `${path.join(root, 'nonexec')}:${path.join(root, 'exec')}` },
      }), root),
    }),
  );
  assert.deepEqual(a, b);
  assert.equal(a.nonexec.spawnError, `spawn ${name} EACCES`);
  assert.equal(a.nonexec.stdout, '');
  assert.equal(a.later.spawnError, null);
  assert.equal(a.later.stdout, 'exec-ran\n');
});

// PINS: a timeout with a Buffer stdin is 124 + timedOut on both — the staging
// and the wrapper do not change what a deadline means.
test('exec: a timeout with stdin is 124 + timedOut on both', async () => {
  const [a, b] = await both(null, async (sys, root) => normalise(
    await sys.exec({ argv: ['sleep', '10'] }, { cwd: root, stdin: Buffer.from('in'), timeoutMs: 250 }), root,
  ));
  assert.deepEqual(a, b);
  assert.equal(a.code, 124);
  assert.equal(a.timedOut, true);
});

// PINS: byte mode carries a command's raw output — bytes no UTF-8 decoder
// round-trips — identically on both, with the string fields empty.
test('exec: byte mode returns raw output identically on both', async () => {
  const [a, b] = await both(null, async (sys, root) => {
    const r = await sys.exec({ argv: ['printf', '\\377\\000'] }, { cwd: root, encoding: 'buffer' });
    return { code: r.code, out: r.stdoutBytes.toString('hex'), stdout: r.stdout, output: r.output };
  });
  assert.deepEqual(a, b);
  assert.deepEqual(a, { code: 0, out: 'ff00', stdout: '', output: '' });
});

test('the file operations agree on results AND on error codes', async () => {
  const [a, b] = await onEveryRoute(
    async (root) => {
      await fs.mkdir(path.join(root, 'dir/sub'), { recursive: true });
      await fs.writeFile(path.join(root, 'dir/file'), 'contents\n');
      await fs.symlink(path.join(root, 'dir/file'), path.join(root, 'link'));
      await fs.symlink(path.join(root, 'gone'), path.join(root, 'broken'));
    },
    async (sys, root) => {
      const p = (rel) => path.join(root, rel);
      const st = await sys.stat(p('dir/file'));
      return {
        statFile: { kind: st.kind, size: st.size, mode: st.mode },
        statDir: (await sys.stat(p('dir'))).kind,
        statMissing: await sys.stat(p('nope')),
        statBroken: await sys.stat(p('broken')),
        statLink: (await sys.stat(p('link'))).kind,
        // mtimeMs is dropped for the same reason as in the capability case:
        // two separate trees. The widened-members case asserts it exactly.
        readDir: (await sys.readDir(p('dir'))).sort((x, y) => x.name.localeCompare(y.name))
          .map(({ mtimeMs, ...rest }) => rest),
        readDirOnFile: await codeOf(() => sys.readDir(p('dir/file'))),
        readDirMissing: await codeOf(() => sys.readDir(p('nope'))),
        realpath: (await sys.realpath(p('link'))).replace(root, '<ROOT>'),
        realpathMissing: await codeOf(() => sys.realpath(p('nope'))),
        readFile: await sys.readFile(p('dir/file')),
        readFileBytes: (await sys.readFileBytes(p('dir/file'), { length: 4 })).toString('utf8'),
        readFileMissing: await codeOf(() => sys.readFile(p('nope'))),
        readFileDir: await codeOf(() => sys.readFile(p('dir'))),
        mkdirNested: await codeOf(() => sys.mkdir(p('x/y'))),
        mkdirRecursive: await codeOf(() => sys.mkdir(p('x/y'), { recursive: true })),
        mkdirTwice: await codeOf(() => sys.mkdir(p('x/y'))),
        writeExclusive: await codeOf(() => sys.writeFile(p('dir/file'), 'x', { exclusive: true })),
        unlinkMissing: await codeOf(() => sys.unlink(p('nope'))),
        removeTreeMissing: await codeOf(() => sys.removeTree(p('nope'))),
        // A mode a caller has in hand comes from stat and carries the file-type
        // bits; chmod must MASK them on both rather than one of them rejecting.
        chmod: await (async () => {
          await sys.chmod(p('dir/file'), st.mode | 0o111);
          return (await fs.stat(p('dir/file'))).mode & 0o7777;
        })(),
        chmodMissing: await codeOf(() => sys.chmod(p('nope'), 0o644)),
      };
    },
  );
  assert.deepEqual(a, b);
  assert.equal(a.chmod, 0o755);
  assert.equal(a.chmodMissing.code, 'ENOENT');
  // …and the answers are the RIGHT ones, not merely the same wrong ones.
  assert.equal(a.statMissing, null);
  assert.equal(a.statBroken, null);
  assert.equal(a.statLink, 'file');
  assert.equal(a.readDirOnFile.code, 'ENOTDIR');
  assert.equal(a.readFileDir.code, 'EISDIR');
  assert.equal(a.mkdirNested.code, 'ENOENT');
  assert.equal(a.mkdirTwice.code, 'EEXIST');
  assert.equal(a.writeExclusive.code, 'EEXIST');
  assert.equal(a.unlinkMissing.code, 'ENOENT');
  assert.equal(a.removeTreeMissing.ok, true, 'a forced removal of a missing path is a success on both');
});

test('writeFile agrees on plain, atomic and exclusive, and on what lands on disk', async () => {
  const [a, b] = await both(null, async (sys, root) => {
    const p = (rel) => path.join(root, rel);
    await sys.writeFile(p('plain'), 'one');
    await sys.writeFile(p('plain'), 'two');
    await sys.writeFile(p('atomic'), 'a', { atomic: true });
    await sys.writeFile(p('atomic'), 'b', { atomic: true });
    await sys.writeFile(p('excl'), 'only', { exclusive: true });
    // An atomic write creates the parent, matching writeFileAtomic.
    await sys.writeFile(p('deep/er/file'), 'nested', { atomic: true });
    return {
      plain: await fs.readFile(p('plain'), 'utf8'),
      atomic: await fs.readFile(p('atomic'), 'utf8'),
      excl: await fs.readFile(p('excl'), 'utf8'),
      nested: await fs.readFile(p('deep/er/file'), 'utf8'),
      leftovers: (await fs.readdir(root)).filter(n => n.includes('.tmp')),
      pair: await codeOf(() => sys.writeFile(p('plain'), 'x', { atomic: true, exclusive: true })),
    };
  });
  assert.deepEqual(a, b);
  assert.deepEqual(a.leftovers, [], 'an atomic write leaves no temp file behind');
  assert.equal(a.pair.ok, false, 'both refuse the meaningless combination');
});

test('every capability configuration is observationally equal to the local system', async () => {
  // The gate runs the whole app over each of these; this is the same claim at
  // the unit level, so a divergence names the operation rather than a failing
  // app test three layers up.
  const scenario = async (sys, root) => {
    const p = (rel) => path.join(root, rel);
    await sys.mkdir(p('d'), { recursive: true });
    await sys.writeFile(p('d/f'), 'payload');
    return {
      exec: normalise(await sys.exec({ shell: 'echo a; echo b >&2; exit 3' }, { cwd: root }), root),
      stat: (await sys.stat(p('d/f'))).size,
      read: await sys.readFile(p('d/f')),
      // Two separate temp trees, so mtimeMs cannot match by construction. Its
      // fidelity is asserted per-implementation in the widened-members case.
      dir: (await sys.readDir(p('d'))).map(({ mtimeMs, ...rest }) => rest),
      missing: await codeOf(() => sys.readFile(p('nope'))),
    };
  };
  const run = async (sys) => {
    const dir = await mkdtemp('cc-parity-caps-');
    const root = await fs.realpath(dir);
    try { return await scenario(sys, root); } finally { await rmrf(dir); }
  };
  const expected = await run(new LocalSystem());
  for (const config of CAPABILITY_CONFIGS) {
    const sys = makeProviderSystem(config.flags);
    try {
      await sys.connect();
      assert.deepEqual(await run(sys), expected, config.name);
    } finally { sys.dispose(); }
  }
});

// The same reason the file-operations case above exists, for the members the
// FUSE union's transport added: a symlink the two disagree about, a mode with
// type bits on one side and not the other, or an mtime one of them rounds
// differently is a mirror that answers wrongly about what a file IS.
//
// mtimeMs is NOT in the cross-implementation compare — the two runs build
// separate trees, so the numbers cannot match. It is asserted per run against
// that run's own tree (`mtimeExact` below), through `msFromNanos` from the same
// integer nanoseconds the implementation uses: EXACT whole milliseconds, no
// tolerance, and no second formula that could disagree with the first.
test('lstat, the widened readDir, readlink, symlink, removeEntry and writeFileBytes agree', async () => {
  const BINARY = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x0a, 0x00, 0x80]);
  const [a, b] = await onEveryRoute(
    async (root) => {
      await fs.mkdir(path.join(root, 'dir/sub'), { recursive: true });
      await fs.writeFile(path.join(root, 'dir/file'), 'contents\n');
      await fs.chmod(path.join(root, 'dir/file'), 0o755);
      await fs.symlink('relative/target', path.join(root, 'link'));
      await fs.mkdir(path.join(root, 'empty'));
      await fs.mkdir(path.join(root, 'full'));
      await fs.writeFile(path.join(root, 'full/kid'), 'x');
    },
    async (sys, root) => {
      const p = (rel) => path.join(root, rel);
      // A kind cc's own `SystemEntryKind` cannot name, so `%y`'s b/c/p/s all
      // land on 'other' — the case where a raw local mode would carry type
      // bits the derivation cannot see.
      await sys.exec({ argv: ['mkfifo', p('fifo')] }, { cwd: root });
      const scrub = (x) => (x === null ? null : { ...x, mtimeMs: '<ms>' });
      // THE ORACLE IS THE IMPLEMENTATION'S OWN ARITHMETIC, from the same
      // integer nanoseconds — not `Math.round(fs.Stats.mtimeMs)`, which is the
      // formula `msFromNanos` REPLACED and which disagrees with it on a
      // half-millisecond boundary about once in 5000. An oracle that flakes is
      // not an oracle, and it would have flaked under the very claim it
      // asserts.
      const exact = async (rel) => {
        const got = await sys.lstat(p(rel));
        const st = await fs.lstat(p(rel), { bigint: true });
        return got !== null
          && got.mtimeMs === msFromNanos(Number(st.mtimeNs / 1000000000n), Number(st.mtimeNs % 1000000000n));
      };

      const out = {
        lstatFile: scrub(await sys.lstat(p('dir/file'))),
        lstatDir: scrub(await sys.lstat(p('dir'))),
        // THE WHOLE REASON `lstat` EXISTS BESIDE `stat`: a symlink reported as
        // one, with its target, where `stat` answers about what it points at.
        lstatLink: scrub(await sys.lstat(p('link'))),
        lstatFifo: scrub(await sys.lstat(p('fifo'))),
        lstatMissing: await sys.lstat(p('nope')),
        lstatUnderFile: await sys.lstat(p('dir/file/x')),
        mtimeExact: [await exact('dir/file'), await exact('dir'), await exact('link')],

        readDir: (await sys.readDir(p('dir'))).sort((x, y) => x.name.localeCompare(y.name)).map(scrub),

        readlink: await sys.readlink(p('link')),
        readlinkMissing: await codeOf(() => sys.readlink(p('nope'))),

        removeEntryMissing: await codeOf(() => sys.removeEntry(p('nope'))),
        removeEntryEmptyDir: await codeOf(() => sys.removeEntry(p('empty'))),
        removeEntryFullDir: await codeOf(() => sys.removeEntry(p('full'))),
        // ASSERTED AFTER THE REFUSAL, not just the error: an `rm -rf` in
        // disguise refuses nothing and this is what would catch it.
        fullDirKept: (await sys.readDir(p('full'))).map(scrub),
      };

      // A symlink REPLACES whatever is there, on both — over nothing, over a
      // file, and over an existing link.
      await sys.symlink('one', p('sl'));
      out.symlinkFresh = await sys.readlink(p('sl'));
      await sys.symlink('two', p('sl'));
      out.symlinkOverLink = await sys.readlink(p('sl'));
      await fs.writeFile(p('overme'), 'plain');
      await sys.symlink('three', p('overme'));
      out.symlinkOverFile = await sys.readlink(p('overme'));

      // …AND OVER A REAL DIRECTORY, which is the case the three above cannot
      // reach and the only one where the two ever disagreed. MEASURED before
      // the fix: `ln -sfn -- t d` exits 0 having created `d/t`, so the wire
      // side reported SUCCESS having landed the link somewhere nobody asked
      // for, while `LocalSystem` threw. Both must refuse, with the same code,
      // and the directory must be untouched afterwards.
      await fs.mkdir(p('realdir'));
      await fs.writeFile(p('realdir/kid'), 'x');
      out.symlinkOverDir = await codeOf(() => sys.symlink('four', p('realdir')));
      out.dirSurvived = (await sys.lstat(p('realdir'))).kind;
      out.dirKeptKids = (await sys.readDir(p('realdir'))).map(e => e.name);

      // `removeEntry` on a symlink takes the LINK, never the target.
      await sys.symlink(p('dir/file'), p('doomed'));
      await sys.removeEntry(p('doomed'));
      out.linkGoneTargetStayed = [await sys.lstat(p('doomed')), (await sys.lstat(p('dir/file'))).kind];

      // Bytes a UTF-8 round trip does not survive, and the mode that makes an
      // atomic write preserving.
      await sys.writeFileBytes(p('bin'), BINARY, { atomic: true, mode: 0o750 });
      out.binary = (await sys.readFileBytes(p('bin'))).toString('hex');
      out.binaryMode = (await sys.lstat(p('bin'))).mode.toString(8);
      out.binaryPair = await codeOf(() => sys.writeFileBytes(p('bin'), BINARY, { atomic: true, exclusive: true }));
      return out;
    },
  );
  assert.deepEqual(a, b);

  // …and the answers are the RIGHT ones, not merely the same wrong ones.
  assert.deepEqual(a.lstatLink, { kind: 'symlink', size: 15, mode: 0o120777, mtimeMs: '<ms>', target: 'relative/target' });
  assert.equal(a.lstatFile.mode, 0o100755, 'a FULL mode: permission bits plus the type bits the kind implies');
  assert.equal(a.lstatDir.mode & 0o170000, 0o040000);
  assert.equal(a.lstatFifo.kind, 'other');
  assert.equal(a.lstatFifo.mode & 0o170000, 0, 'a kind cc cannot name reports permission bits alone on BOTH sides');
  assert.equal(a.lstatMissing, null);
  assert.equal(a.lstatUnderFile, null, 'a non-directory component is absence, not a failure to look');
  assert.deepEqual(a.mtimeExact, [true, true, true], 'whole-millisecond mtime, exactly, on both');

  assert.deepEqual(a.readDir.map(e => e.name), ['file', 'sub']);
  assert.equal(a.readDir[0].mode, 0o100755, 'the listing carries the mode, so a child costs no second round trip');
  assert.equal(a.readDir[0].size, 9);
  assert.equal(a.readDir[1].kind, 'dir');
  assert.deepEqual(a.readDir.map(e => e.target), [null, null]);

  assert.equal(a.readlink, 'relative/target');
  assert.equal(a.readlinkMissing.code, 'ENOENT');

  assert.equal(a.removeEntryMissing.ok, true, 'an absent entry is the declared intent already met');
  assert.equal(a.removeEntryEmptyDir.ok, true);
  assert.equal(a.removeEntryFullDir.code, 'ENOTEMPTY');
  assert.deepEqual(a.fullDirKept.map(e => e.name), ['kid'], 'the refusal kept the children');

  assert.deepEqual([a.symlinkFresh, a.symlinkOverLink, a.symlinkOverFile], ['one', 'two', 'three']);
  assert.equal(a.symlinkOverDir.ok, false, 'a symlink silently landed INSIDE the directory instead of refusing');
  assert.equal(a.symlinkOverDir.code, 'EISDIR');
  assert.equal(a.dirSurvived, 'dir');
  assert.deepEqual(a.dirKeptKids, ['kid'], 'the refusal left the directory and its children alone');
  assert.deepEqual(a.linkGoneTargetStayed, [null, 'file']);

  assert.equal(a.binary, BINARY.toString('hex'), 'a NUL and a 0xFF survive the wire unmangled');
  assert.equal(a.binaryMode, '100750', 'the mode rides the atomic write, so a rename does not reset it');
  assert.equal(a.binaryPair.ok, false);
});

// REPAIRED RATHER THAN PINNED. `fs.readlink` of a non-symlink is EINVAL, and
// `readlink -v` says "Invalid argument" — the same failure, observed by both
// sides, which for a while cc answered `EUNKNOWN` to on the wire and `EINVAL`
// to locally.
//
// THE CLOSED-TAXONOMY ARGUMENT FOR KEEPING IT RAN BACKWARDS: the taxonomy is
// closed SO THAT every error a caller acts on is named, so an errno a genuine
// call produces, that a caller acts on, and that cc cannot name is exactly what
// the closure exists to prevent — a caller cannot tell "that is not a symlink" from "the box
// hiccuped". One `FS_ERROR_CODES` entry and one classifier row, and the
// conformance suite's "every code is produced by a real failure" case is
// satisfied by the very call below. A permanent case titled "the one code the
// two do NOT share", inside a suite whose stated invariant is that they agree
// on error codes, was the worse outcome.
test('readlink of a non-symlink is EINVAL on both, not EUNKNOWN on one', async () => {
  const [a, b] = await both(
    async (root) => { await fs.writeFile(path.join(root, 'plain'), 'x'); },
    async (sys, root) => ({
      nonLink: await codeOf(() => sys.readlink(path.join(root, 'plain'))),
      // The control that keeps this about the KIND and not about the path:
      // absence is still ENOENT, and the two must not have collapsed together.
      missing: await codeOf(() => sys.readlink(path.join(root, 'nope'))),
    }),
  );
  assert.deepEqual(a, b);
  assert.equal(a.nonLink.code, 'EINVAL');
  assert.equal(a.missing.code, 'ENOENT');
});

// The path-resolution errnos: LocalSystem surfaces node's real code, so a
// provider that answered EUNKNOWN for either would make the two disagree on a
// path the caller passed.
test('a path that cannot resolve is ENAMETOOLONG or ELOOP on both, not EUNKNOWN on one', async () => {
  const [a, b] = await onEveryRoute(
    async (root) => {
      await fs.symlink('loopB', path.join(root, 'loopA'));
      await fs.symlink('loopA', path.join(root, 'loopB'));
    },
    async (sys, root) => {
      const long = path.join(root, 'x'.repeat(300));
      const loop = path.join(root, 'loopA');
      return {
        statLong: await codeOf(() => sys.stat(long)),
        readFileLong: await codeOf(() => sys.readFile(long)),
        statLoop: await codeOf(() => sys.stat(loop)),
        readFileLoop: await codeOf(() => sys.readFile(loop)),
        // The control: absence is still `null`, so the new codes have not
        // swallowed ENOENT.
        statMissing: await sys.stat(path.join(root, 'nope')),
      };
    },
  );
  assert.deepEqual(a, b);
  assert.equal(a.statLong.code, 'ENAMETOOLONG');
  assert.equal(a.readFileLong.code, 'ENAMETOOLONG');
  assert.equal(a.statLoop.code, 'ELOOP');
  assert.equal(a.readFileLoop.code, 'ELOOP');
  assert.equal(a.statMissing, null);
});

// PINS: a look-up that fails, or a listing that does, gives the same code on
// every route — an unsearchable or unreadable directory (empty ones included),
// a link to a directory and the trailing slash that follows one, a loop and a
// name too long.
test('lstat and readDir agree on their error codes, on every route', async () => {
  const [a, b] = await onEveryRoute(
    async (root) => {
      await fs.mkdir(path.join(root, 'dir'));
      await fs.writeFile(path.join(root, 'dir/file'), '');
      await fs.symlink('dir', path.join(root, 'dirlink'));
      await fs.symlink('loop', path.join(root, 'loop'));
      for (const [name, mode] of [['closed', 0o000], ['unsearchable', 0o600], ['unlistable', 0o100]]) {
        await fs.mkdir(path.join(root, name));
        await fs.chmod(path.join(root, name), mode);
      }
    },
    async (sys, root) => {
      const p = (rel) => `${root}/${rel}`;
      const answer = async (fn) => {
        try {
          const r = await fn();
          if (Array.isArray(r)) return r.map((e) => e.name ?? e.status + (e.code ?? '')).sort();
          return r && r.kind;
        } catch (e) { return e.code; }
      };
      const out = {};
      for (const rel of [
        'closed', 'closed/x', 'unsearchable', 'unsearchable/x', 'unlistable', 'dirlink', 'dirlink/',
        'dir/file/', 'loop', 'loop/x', 'x'.repeat(300), 'nope',
      ]) {
        out[rel] = {
          lstat: await answer(() => sys.lstat(p(rel))),
          readDir: await answer(() => sys.readDir(p(rel))),
          readDirs: await answer(() => sys.readDirs([{ path: p(rel) }, { path: p(rel), statOnly: true }])),
        };
      }
      for (const name of ['closed', 'unsearchable', 'unlistable']) await fs.chmod(p(name), 0o700);
      return out;
    },
  );
  // `local` lists an empty directory it cannot search, where every provider
  // route refuses it; the routes are what agree there.
  const { unsearchable: _local, ...localRest } = a;
  const { unsearchable, ...providerRest } = b;
  assert.deepEqual(localRest, providerRest);
  assert.equal(b.loop.readDir, 'ELOOP');
  assert.equal(b.nope.lstat, null);
  assert.equal(b.dirlink.lstat, 'symlink');
  assert.equal(b['dirlink/'].lstat, 'dir');
  if (process.getuid?.() !== 0) {
    assert.equal(b.closed.readDir, 'EACCES');
    assert.equal(unsearchable.readDir, 'EACCES', 'an empty directory that cannot be searched');
    assert.equal(b['unsearchable/x'].lstat, 'EACCES');
  }
});

// PINS: `readDirs` answers every request in order, each with its own status,
// and the two implementations agree on every status and every field — a real
// directory (`ok`, its children with modes, sizes and link targets), a file
// (`notdir`), a missing path and a path under a file (`absent`), a directory
// cc cannot read (`unreadable`, EACCES), a symlink to a directory (`notdir`,
// NOT followed), names and a link target holding a tab and a newline (carried
// exactly), a directory past READ_DIRS_MAX_ENTRIES (`over-fence`, unlisted),
// and `statOnly` requests (present, absent).
test('readDirs agrees on every status, in request order, on both', async () => {
  const [a, b] = await onEveryRoute(
    async (root) => {
      await fs.mkdir(path.join(root, 'dir/sub'), { recursive: true });
      await fs.writeFile(path.join(root, 'dir/file'), 'contents\n');
      await fs.chmod(path.join(root, 'dir/file'), 0o750);
      await fs.symlink('../elsewhere', path.join(root, 'dir/link'));
      await fs.writeFile(path.join(root, 'dir/tab\tname'), 't');
      await fs.writeFile(path.join(root, 'dir/nl\nname'), 'n');
      await fs.writeFile(path.join(root, 'dir/#looks-like-a-marker'), 'm');
      await fs.symlink('odd\ttarget\nhere', path.join(root, 'dir/oddlink'));
      await fs.mkdir(path.join(root, 'locked'));
      await fs.writeFile(path.join(root, 'locked/kid'), 'x');
      await fs.chmod(path.join(root, 'locked'), 0o000);
      await fs.symlink('dir', path.join(root, 'dirlink'));
      await fs.mkdir(path.join(root, 'big'));
      for (let n = 0; n <= READ_DIRS_MAX_ENTRIES; n++) await fs.writeFile(path.join(root, 'big', `e${n}`), '');
    },
    async (sys, root) => {
      const p = (rel) => path.join(root, rel);
      const scrub = (x) => (x === null ? null : { ...x, mtimeMs: '<ms>' });
      const got = await sys.readDirs([
        { path: p('dir') }, { path: p('dir/file') }, { path: p('nope') }, { path: p('dir/file/x') },
        { path: p('locked') }, { path: p('dirlink') }, { path: p('big') },
        { path: p('dir/sub'), statOnly: true }, { path: p('nope'), statOnly: true },
      ]);
      await fs.chmod(p('locked'), 0o700);
      return got.map((r) => ({
        ...r,
        path: r.path.split(root).join('<ROOT>'),
        ...('self' in r ? { self: scrub(r.self) } : {}),
        ...('stat' in r ? { stat: scrub(r.stat) } : {}),
        ...('entries' in r ? { entries: r.entries.map(scrub).sort((x, y) => x.name.localeCompare(y.name)) } : {}),
      }));
    },
  );
  assert.deepEqual(a, b);

  // …and the answers are the RIGHT ones, not merely the same wrong ones.
  assert.deepEqual(a.map(r => r.status), [
    'ok', 'notdir', 'absent', 'absent', process.getuid() === 0 ? 'ok' : 'unreadable', 'notdir', 'over-fence',
    'stat-only', 'stat-only',
  ]);
  assert.deepEqual(a.map(r => r.path), [
    '<ROOT>/dir', '<ROOT>/dir/file', '<ROOT>/nope', '<ROOT>/dir/file/x', '<ROOT>/locked', '<ROOT>/dirlink',
    '<ROOT>/big', '<ROOT>/dir/sub', '<ROOT>/nope',
  ]);
  const dir = a[0];
  assert.deepEqual(dir.entries.map(e => e.name).sort(),
    ['#looks-like-a-marker', 'file', 'link', 'nl\nname', 'oddlink', 'sub', 'tab\tname'].sort());
  const byName = Object.fromEntries(dir.entries.map(e => [e.name, e]));
  assert.equal(byName.file.mode, 0o100750);
  assert.equal(byName.file.size, 9);
  assert.equal(byName.sub.kind, 'dir');
  assert.equal(byName.link.target, '../elsewhere');
  assert.equal(byName.oddlink.target, 'odd\ttarget\nhere');
  assert.equal(dir.self.kind, 'dir');
  assert.equal(a[1].self.kind, 'file');
  if (process.getuid() !== 0) assert.equal(a[4].code, 'EACCES');
  assert.equal(a[5].self.kind, 'symlink', 'a symlink to a directory is reported as the link, not followed');
  assert.equal(a[5].self.target, 'dir');
  assert.equal(a[6].self.kind, 'dir');
  assert.equal('entries' in a[6], false, 'an over-fence directory is left unlisted');
  assert.equal(a[7].stat.kind, 'dir');
  assert.equal(a[8].stat, null);
});

// PINS THE ENTRY FENCE'S BOUNDARY: a directory holding exactly
// READ_DIRS_MAX_ENTRIES children is `ok` and listed in full on both
// implementations; one more child makes it `over-fence`, with no `entries`, on
// both.
test('readDirs: exactly READ_DIRS_MAX_ENTRIES children is listed in full, one more is over-fence, on both', async () => {
  const [a, b] = await onEveryRoute(
    async (root) => {
      for (const [dir, n] of [['exact', READ_DIRS_MAX_ENTRIES], ['over', READ_DIRS_MAX_ENTRIES + 1]]) {
        await fs.mkdir(path.join(root, dir));
        for (let i = 0; i < n; i++) await fs.writeFile(path.join(root, dir, `e${i}`), '');
      }
    },
    async (sys, root) => (await sys.readDirs([{ path: path.join(root, 'exact') }, { path: path.join(root, 'over') }]))
      .map((r) => ({ status: r.status, entries: 'entries' in r ? r.entries.map((e) => e.name).sort() : null })),
  );
  assert.deepEqual(a, b);
  assert.equal(a[0].status, 'ok');
  assert.deepEqual(a[0].entries, Array.from({ length: READ_DIRS_MAX_ENTRIES }, (_, i) => `e${i}`).sort());
  assert.deepEqual(a[1], { status: 'over-fence', entries: null });
});

// DERIVED FROM THE PROTOTYPE, NOT TRANSCRIBED. A member added to `System`
// without a parity case fails HERE rather than shipping uncovered — which is
// the failure mode a hand-maintained list of members has by construction.
//
// The value is the title of the case that runs it against BOTH implementations,
// and the titles are checked against this file's own bytes, so a row naming a
// case that does not exist is a failure too.
const PARITY_CASES = {
  exec: 'exec: the ordinary results agree — streams, exit code, cwd and env',
  readFile: 'the file operations agree on results AND on error codes',
  readFileBytes: 'the file operations agree on results AND on error codes',
  writeFile: 'writeFile agrees on plain, atomic and exclusive, and on what lands on disk',
  writeFileBytes: 'lstat, the widened readDir, readlink, symlink, removeEntry and writeFileBytes agree',
  stat: 'the file operations agree on results AND on error codes',
  // (also 'a path that cannot resolve is ENAMETOOLONG or ELOOP on both, not EUNKNOWN on one')
  lstat: 'lstat, the widened readDir, readlink, symlink, removeEntry and writeFileBytes agree',
  readDir: 'lstat, the widened readDir, readlink, symlink, removeEntry and writeFileBytes agree',
  readDirs: 'readDirs agrees on every status, in request order, on both',
  readlink: 'lstat, the widened readDir, readlink, symlink, removeEntry and writeFileBytes agree',
  // (also 'readlink of a non-symlink is EINVAL on both, not EUNKNOWN on one')
  symlink: 'lstat, the widened readDir, readlink, symlink, removeEntry and writeFileBytes agree',
  removeEntry: 'lstat, the widened readDir, readlink, symlink, removeEntry and writeFileBytes agree',
  realpath: 'the file operations agree on results AND on error codes',
  mkdir: 'the file operations agree on results AND on error codes',
  removeTree: 'the file operations agree on results AND on error codes',
  unlink: 'the file operations agree on results AND on error codes',
  chmod: 'the file operations agree on results AND on error codes',
  // cc's own machine advertises nothing unconditionally and NOTHING calls it on
  // a `local` handle (LocalSystem.mirror's own header), so there is no shared
  // behaviour to compare. Its wire half is tests/systems-mirror-advertisement.
  mirror: null,
  // Its parity is a whole battery of its own: tests/terminalBattery.mjs runs
  // the same rows against LocalSystem (tests/systems-terminal-local.test.mjs)
  // and against ProviderSystem (tests/systems-protocol-conformance.test.mjs).
  openTerminal: null,
};

test('every member of System has a parity case, derived from the prototype', async () => {
  const members = Object.getOwnPropertyNames(LocalSystem.prototype)
    .filter(n => n !== 'constructor').sort();
  assert.ok(members.length >= 17, `only ${members.length} members enumerated — re-anchor this test`);
  assert.deepEqual(members.filter(m => !(m in PARITY_CASES)), [],
    'a member of System with no parity case');
  assert.deepEqual(Object.keys(PARITY_CASES).filter(m => !members.includes(m)).sort(), [],
    'a parity case naming a member System no longer has');
  // NON-VACUITY: a row may not name a case that does not exist.
  const self = await fs.readFile(new URL(import.meta.url), 'utf8');
  for (const [member, title] of Object.entries(PARITY_CASES)) {
    if (title === null) continue;
    assert.ok(self.includes(`test('${title}'`), `${member} names a case this file does not define: ${title}`);
  }
});
