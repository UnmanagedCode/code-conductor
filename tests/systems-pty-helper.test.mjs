// The pty host (src/systems/ptyHost.ts + src/systems/ptyHelper.py) below the
// System layer: the node ↔ helper framing, the once-per-process probe, the
// login-shell default, what the helper reports for a program it could not
// exec — and the helper's stdio protocol driven RAW, with no ptyHost, the way a
// provider running a copy of it does (docs/systems-protocol.md §5, "The pty
// helper").

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as ptyHost from '../src/systems/ptyHost.ts';
import {
  HelperFrameDecoder, PTY_HELPER_PATH, encodeHelperFrame, posixLoginShell, probePtyHelper, spawnPty,
} from '../src/systems/ptyHost.ts';
import { rmrf } from './rmrf.mjs';
import { patternBytes } from './terminalBattery.mjs';
import { mkdtemp } from './tmpRegistry.mjs';

// PINS: frames survive any chunking — one per byte, several per chunk — and an
// empty payload is a frame, not a gap.
test('helper frames round-trip whatever the chunking', () => {
  const frames = [
    ['S', Buffer.alloc(0)],
    ['o', Buffer.from('hello\r\n')],
    ['x', Buffer.from(JSON.stringify({ code: 0, signal: null }))],
    ['o', Buffer.alloc(70_000, 0x78)],
  ];
  const wire = Buffer.concat(frames.map(([t, p]) => encodeHelperFrame(t, p)));
  assert.equal(wire.length, frames.reduce((n, [, p]) => n + 5 + p.length, 0), '1 type byte + u32 length + payload');
  assert.equal(wire.readUInt32BE(1), 0, 'the length is big-endian');
  const expect = frames.map(([type, payload]) => ({ type, payload }));

  const whole = new HelperFrameDecoder().push(wire);
  assert.deepEqual(whole, expect, 'one chunk carrying every frame');

  const dec = new HelperFrameDecoder();
  const split = [];
  for (let i = 0; i < 40; i++) split.push(...dec.push(wire.subarray(i, i + 1)));
  split.push(...dec.push(wire.subarray(40)));
  assert.deepEqual(split, expect, 'a byte at a time, then the rest');
});

// PINS: the probe runs ONCE per interpreter name — the same promise every time
// — and a different name is a different probe.
test('the probe is memoised per interpreter name', () => {
  assert.equal(probePtyHelper(), probePtyHelper());
  assert.equal(probePtyHelper({ python: 'python3' }), probePtyHelper());
  assert.notEqual(probePtyHelper({ python: 'python3-absent-cc-helper-test' }), probePtyHelper());
});

// PINS: an interpreter that is not there is a reason, not a throw, and the
// reason names it.
test('an absent interpreter probes ok:false with a reason naming it', async () => {
  const r = await probePtyHelper({ python: 'python3-absent-cc-helper-test-2' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /python3-absent-cc-helper-test-2 not found on PATH/);
});

const probe = await probePtyHelper();
const NO_HELPER = probe.ok ? false : `this host cannot run the pty helper: ${probe.reason}`;

// PINS: a good probe answers the interpreter's ABSOLUTE path, which is what a
// terminal then spawns.
test('a good probe answers an absolute interpreter path', { skip: NO_HELPER }, () => {
  assert.ok(path.isAbsolute(probe.interpreter), probe.interpreter);
});

// PINS: the default program is the user's shell, as a login shell.
test('the login shell is the user\'s shell with -l', () => {
  const [shell, flag, ...rest] = posixLoginShell();
  assert.ok(path.isAbsolute(shell), shell);
  assert.equal(flag, '-l');
  assert.deepEqual(rest, []);
});

// PINS: the helper reports WHY a program could not be exec'd, by errno name —
// a directory is EACCES, as execvp says — and nothing starts.
test('a program the helper cannot exec fails with its errno name', { skip: NO_HELPER }, async () => {
  const dir = await mkdtemp('cc-pty-helper-');
  try {
    const cwd = await fs.realpath(dir);
    const got = await new Promise((resolve) => {
      spawnPty({ interpreter: probe.interpreter, cwd, argv: [cwd], env: process.env, programEnv: {}, cols: 80, rows: 24 }, {
        onStarted: () => resolve('started'),
        onData: () => {},
        onExit: () => resolve('exited'),
        onWritten: () => {},
        onFailed: (code, message) => resolve({ code, message }),
      });
    });
    assert.equal(got.code, 'EACCES', JSON.stringify(got));
    assert.ok(got.message.includes(cwd), 'the message names the program');
  } finally {
    await rmrf(dir);
  }
});

// ── The helper's stdio protocol, raw ────────────────────────────────

const WAIT_MS = 10_000;

// The helper under `python3 -I`, in `cwd`, with this process's environment as
// its base — its frames decoded as they arrive.
function driveHelper(cwd, argv) {
  const child = spawn(probe.interpreter, ['-I', PTY_HELPER_PATH, '80', '24', '--', ...argv],
    { cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  const decoder = new HelperFrameDecoder();
  const frames = [];
  const waiters = new Set();
  child.stdout.on('data', (chunk) => {
    frames.push(...decoder.push(chunk));
    for (const w of waiters) w();
  });
  child.stdin.on('error', () => {});
  const exited = new Promise((r) => child.on('close', (code, signal) => r({ code, signal })));
  // Resolves with pred's first truthy answer over the frames so far.
  const waitFor = (pred, what, ms = WAIT_MS) => new Promise((resolve, reject) => {
    const check = () => {
      const v = pred(frames);
      if (!v) return;
      waiters.delete(check);
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => {
      waiters.delete(check);
      reject(new Error(`${what}: not within ${ms}ms; frames so far: ${frames.map((f) => f.type).join('')}`));
    }, ms);
    waiters.add(check);
    check();
  });
  const bounded = (p, what, ms = WAIT_MS) => {
    let timer;
    return Promise.race([p.finally(() => clearTimeout(timer)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: not within ${ms}ms`)), ms); })]);
  };
  // The process ending: unlike 'close', it does not wait for a paused stdout.
  const gone = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
  return {
    frames, waitFor,
    // Stop and restart READING the helper's stdout.
    pause: () => child.stdout.pause(),
    resume: () => child.stdout.resume(),
    gone: () => bounded(gone, 'the helper ending'),
    // Read no faster than `rate` bytes per second.
    throttle: (rate) => child.stdout.on('data', (chunk) => {
      child.stdout.pause();
      setTimeout(() => child.stdout.resume(), chunk.length / rate * 1000);
    }),
    send: (type, payload = Buffer.alloc(0)) => child.stdin.write(encodeHelperFrame(type, Buffer.from(payload))),
    end: () => child.stdin.end(),
    exited: () => bounded(exited, 'the helper exiting'),
    // A row that failed midway must not leave the helper holding the file open.
    kill: () => {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      for (const s of [child.stdin, child.stdout, child.stderr]) s.destroy();
    },
    output: () => Buffer.concat(frames.filter((f) => f.type === 'o').map((f) => f.payload)).toString('latin1'),
  };
}

// A fresh dir, and the helper started in it with `argv`; killed afterwards
// whatever the row did.
async function withHelper(argv, fn) {
  const dir = await mkdtemp('cc-pty-helper-raw-');
  const cwd = await fs.realpath(dir);
  const h = driveHelper(cwd, argv);
  try { return await fn(h, cwd); }
  finally {
    h.kill();
    await rmrf(dir);
  }
}

const exists = (p) => fs.access(p).then(() => true, () => false);
const START_PROBE = ['sh', '-c', 'touch STARTED'];

// PINS: EOF before the `v` frame is the owner closing before the start — the
// helper exits 0 having started nothing and reported nothing.
test('a helper whose stdin ends before the v frame starts nothing and exits 0', { skip: NO_HELPER }, async () => {
  await withHelper(START_PROBE, async (h, cwd) => {
    h.end();
    assert.deepEqual(await h.exited(), { code: 0, signal: null });
    assert.deepEqual(h.frames.map((f) => f.type), [], 'not even S');
    assert.equal(await exists(path.join(cwd, 'STARTED')), false, 'the program never ran');
  });
});

// PINS: anything but a well-formed `v` as the FIRST frame is refused with an
// `e` frame carrying EPROTO, and the program never starts. One test per case:
// the runner's per-test teardown would close a subtest's fixtures under it.
for (const [what, type, payload] of [
  ['a d frame', 'd', 'x'],
  // Well-formed as an overlay, so only the TYPE check can refuse it.
  ['a d frame whose payload is a JSON object', 'd', '{}'],
  ['a v that is not JSON', 'v', '{'],
  ['a v that is a JSON array', 'v', '[]'],
  ['a v with a non-string value', 'v', '{"A":1}'],
]) {
  test(`a first frame that is not a well-formed v is refused EPROTO and starts nothing: ${what}`, { skip: NO_HELPER }, async () => {
    await withHelper(START_PROBE, async (h, cwd) => {
      h.send(type, payload);
      // The helper's first report decides it: `e`, or `S` / `x` for a start.
      const first = await h.waitFor((fs_) => fs_.find((f) => 'eSx'.includes(f.type)), 'the helper\'s first report');
      assert.equal(first.type, 'e', `the first report is a refusal (got ${first.type})`);
      assert.equal(JSON.parse(first.payload.toString('utf8')).code, 'EPROTO');
      assert.equal(h.frames.some((f) => f.type === 'S'), false, 'nothing started');
      h.end();
      await h.exited();
      assert.equal(await exists(path.join(cwd, 'STARTED')), false, 'the program never ran');
    });
  });
}

// PINS THE DRAIN REPORT as a stdio contract: `w` frames count `d` bytes
// written INTO the terminal, not bytes received — while the program reads
// nothing their sum stays below what was sent; once it reads, the sum reaches
// exactly what was sent, never more — and every `w` carries a u32 n ≥ 1.
test('w frames report d bytes written into the terminal, not received, and every byte is reported', { skip: NO_HELPER }, async () => {
  const N = 256 * 1024;
  const data = patternBytes(N);
  await withHelper(['sh', '-c', `stty raw -echo; echo READY; while [ ! -e GO ]; do sleep 0.01; done; head -c ${N} | sha256sum`], async (h, cwd) => {
    h.send('v', '{}');
    await h.waitFor(() => h.output().includes('READY'), 'READY');
    for (let at = 0; at < N; at += 16 * 1024) h.send('d', data.subarray(at, at + 16 * 1024));
    const reported = () => {
      let sum = 0;
      for (const f of h.frames.filter((x) => x.type === 'w')) {
        assert.equal(f.payload.length, 4, 'a w payload is a u32');
        const n = f.payload.readUInt32BE(0);
        assert.ok(n >= 1, `a w reports at least one byte (got ${n})`);
        sum += n;
        assert.ok(sum <= N, `the reports never exceed the d bytes sent (${sum} > ${N})`);
      }
      return sum;
    };
    // Far more than the terminal can hold was sent, so most of it cannot have
    // been written.
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(reported() < N, `while the program reads nothing, less than was sent is reported (${reported()})`);
    await fs.writeFile(path.join(cwd, 'GO'), '');
    // The exit decides it too: once the program has gone, nothing more is written.
    await h.waitFor((fs_) => reported() === N || fs_.some((f) => f.type === 'x'), `w frames totalling ${N}`);
    assert.equal(reported(), N, 'once the program reads, every byte sent is reported');
    await h.waitFor((fs_) => fs_.some((f) => f.type === 'x'), 'the exit');
    assert.equal(reported(), N, 'and not one byte more by the end');
    const digest = /([0-9a-f]{64}) {2}-/.exec(h.output())?.[1];
    assert.equal(digest, createHash('sha256').update(data).digest('hex'), 'the bytes arrived intact');
    h.end();
    await h.exited();
  });
});

// PINS ptyHost's helper input window: of a write far larger than
// HELPER_INPUT_WINDOW_BYTES, a helper that reports nothing written receives
// EXACTLY the window's worth of `d` bytes — that is what bounds the helper's
// own queue — and a `w` report of n lets exactly n more through.
//
// Against tests/fixtures/fakePtyHelper.mjs, which runs no program: each resize
// is a barrier behind every `d` sent before it.
test('ptyHost holds the d bytes a helper has not reported written to its window', async () => {
  const W = ptyHost.HELPER_INPUT_WINDOW_BYTES;
  assert.equal(typeof W, 'number', 'HELPER_INPUT_WINDOW_BYTES is exported');
  const GRANT_BYTES = 1000;
  const dir = await mkdtemp('cc-pty-helper-window-');
  try {
    const cwd = await fs.realpath(dir);
    const record = path.join(cwd, 'record');
    const interpreter = path.join(cwd, 'fake-python');
    const fake = path.join(import.meta.dirname, 'fixtures', 'fakePtyHelper.mjs');
    await fs.writeFile(interpreter, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} ${JSON.stringify(record)} ${GRANT_BYTES} "$@"\n`,
      { mode: 0o755 });
    let proc;
    const written = [];
    await new Promise((resolve, reject) => {
      proc = spawnPty({ interpreter, cwd, argv: ['unused'], env: process.env, programEnv: {}, cols: 80, rows: 24 }, {
        onStarted: resolve,
        onData: () => {},
        onWritten: (n) => {
          written.push(n);
          // After ptyHost has sent what the report let through.
          setImmediate(() => proc.resize(80, 25));
        },
        onExit: () => reject(new Error('the fake helper exited')),
        onFailed: (code, message) => reject(new Error(`${code}: ${message}`)),
      });
    });
    try {
      proc.write(Buffer.alloc(3 * W, 0x61));
      proc.resize(80, 24);
      const lines = async () => (await fs.readFile(record, 'utf8').catch(() => '')).split('\n').filter(Boolean);
      const until = Date.now() + 5_000;
      while ((await lines()).length < 2 && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(await lines(), [`R ${W}`, `R ${W + GRANT_BYTES}`],
        'one window while nothing is reported, then exactly the reported bytes more');
      assert.deepEqual(written, [GRANT_BYTES], 'the report reached onWritten');
    } finally {
      proc.close();
    }
  } finally {
    await rmrf(dir);
  }
});

// ── While the helper's stdout is not read ───────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (p) => fs.readFile(p, 'utf8').catch(() => '');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const FLOOD = 'while :; do head -c 4096 /dev/zero; echo >>N; done';

async function until(pred, what) {
  const end = Date.now() + WAIT_MS;
  while (!await pred()) {
    assert.ok(Date.now() < end, `${what}: not within ${WAIT_MS}ms`);
    await sleep(10);
  }
}

// Starts the program with nothing reading, and resolves with its pid once its
// progress file has stopped changing: it is blocked writing to the terminal.
async function startUnread(h, cwd, progress) {
  h.pause();
  h.send('v', '{}');
  let last = '';
  let since = 0;
  await until(async () => {
    const now = await read(path.join(cwd, progress));
    if (now !== last) { last = now; since = Date.now(); }
    return now !== '' && Date.now() - since >= 500;
  }, 'the program blocking on its output');
  return Number(await read(path.join(cwd, 'PID')));
}

// PINS: with its output unread the program stops making progress (the helper
// takes no more from the terminal), yet `r` still resizes it and `d` still
// reaches it — ^C ends it before reading resumes.
test('a resize and ^C take effect while the output is not read', { skip: NO_HELPER }, async () => {
  const size = '(while :; do stty size </dev/tty >S.tmp && mv S.tmp SIZE; sleep 0.05; done) >/dev/null 2>&1 &';
  await withHelper(['sh', '-c', `echo $$ >PID; ${size} ${FLOOD}`], async (h, cwd) => {
    const pid = await startUnread(h, cwd, 'N');
    const r = Buffer.alloc(4);
    r.writeUInt16BE(100, 0);
    r.writeUInt16BE(40, 2);
    h.send('r', r);
    await until(async () => (await read(path.join(cwd, 'SIZE'))) === '40 100\n', 'the resize');
    h.send('d', '\x03');
    await until(() => !alive(pid), '^C ending the program');
    h.resume();
    await h.waitFor((fs_) => fs_.some((f) => f.type === 'x'), 'the exit');
    assert.equal(h.frames.at(-1).type, 'x', 'x is the last frame');
    const written = h.frames.filter((f) => f.type === 'w').reduce((n, f) => n + f.payload.readUInt32BE(0), 0);
    assert.equal(written, 1, 'the one d byte is reported written');
    h.end();
    await h.exited();
  });
});

// PINS: EOF with the output unread ends the helper and the running program
// without waiting for a reader.
test('a close while the output is not read ends the helper and the program', { skip: NO_HELPER }, async () => {
  await withHelper(['sh', '-c', `echo $$ >PID; ${FLOOD}`], async (h, cwd) => {
    const pid = await startUnread(h, cwd, 'N');
    h.end();
    assert.deepEqual(await h.gone(), { code: 0, signal: null });
    await until(() => !alive(pid), 'the program ending');
  });
});

// PINS: EOF after the program has exited, its last output still unread, ends
// the helper without killing anything: a background job that ignores the
// hangup survives, as it does when a program exits and its output is read.
test('a close after the program exited, output unread, ends the helper and spares a background job', { skip: NO_HELPER }, async () => {
  const job = '(trap "" HUP; i=0; while [ ! -e PING ] && [ $i -lt 1000 ]; do i=$((i+1)); sleep 0.01; done; [ -e PING ] && touch PONG) >/dev/null 2>&1 &';
  await withHelper(['sh', '-c', `echo $$ >PID; ${job} ${FLOOD}`], async (h, cwd) => {
    const pid = await startUnread(h, cwd, 'N');
    process.kill(pid, 'SIGKILL');
    await until(() => !alive(pid), 'the helper reaping the program');
    h.end();
    assert.deepEqual(await h.gone(), { code: 0, signal: null });
    await fs.writeFile(path.join(cwd, 'PING'), '');
    await until(() => exists(path.join(cwd, 'PONG')), 'the background job answering');
  });
});

// PINS: a program that exits while its output is unread loses none of it,
// however long reading stays stopped: every line it finished writing arrives
// once, in order, before `x`, which is the last frame. The pause after the
// exit outlasts the helper's DRAIN_MAX_S (1 s).
test('output waiting when the program exits all arrives, in order, before x', { skip: NO_HELPER }, async () => {
  const lines = `stty raw -echo; echo $$ >PID; i=0; while :; do i=$((i+1)); printf '%0512d\\n' $i; echo $i >DONE; done`;
  await withHelper(['sh', '-c', lines], async (h, cwd) => {
    const pid = await startUnread(h, cwd, 'DONE');
    const done = Number(await read(path.join(cwd, 'DONE')));
    process.kill(pid, 'SIGKILL');
    await until(() => !alive(pid), 'the helper reaping the program');
    await sleep(1_200);
    h.resume();
    const x = await h.waitFor((fs_) => fs_.find((f) => f.type === 'x'), 'the exit');
    assert.equal(JSON.parse(x.payload.toString('utf8')).signal, 'SIGKILL');
    assert.equal(h.frames.at(-1), x, 'x is the last frame');
    const got = h.output().split('\n');
    got.pop(); // empty, or the line the kill cut short
    assert.ok(got.length >= done, `every finished line arrived (${got.length} of ${done})`);
    got.forEach((l, i) => assert.equal(Number(l), i + 1, 'no line lost, doubled or reordered'));
    h.end();
    await h.exited();
  });
});

// PINS: a job still printing after the program exits does not hold back `x`,
// also when the reader is slower than the job.
test('a background job that keeps printing does not hold back the exit from a slow reader', { skip: NO_HELPER }, async () => {
  await withHelper(['sh', '-c', 'set -m; yes & sleep 0.2; exit 0'], async (h) => {
    h.throttle(400_000);
    h.send('v', '{}');
    const x = await h.waitFor((fs_) => fs_.find((f) => f.type === 'x'), 'the exit');
    assert.deepEqual(JSON.parse(x.payload.toString('utf8')), { code: 0, signal: null });
    h.end();
    await h.exited();
  });
});

// PINS: stopping and restarting the reader mid-stream changes not one byte of
// the output.
test('output read with pauses arrives byte for byte', { skip: NO_HELPER }, async () => {
  const data = patternBytes(4 * 1024 * 1024);
  await withHelper(['sh', '-c', 'stty raw -echo; while [ ! -e GO ]; do sleep 0.01; done; cat DATA'], async (h, cwd) => {
    await fs.writeFile(path.join(cwd, 'DATA'), data);
    await fs.writeFile(path.join(cwd, 'GO'), '');
    h.send('v', '{}');
    const got = () => h.frames.reduce((n, f) => n + (f.type === 'o' ? f.payload.length : 0), 0);
    for (let at = 1; at <= 8; at++) {
      await h.waitFor(() => got() >= at * 256 * 1024, `output past ${at * 256} KiB`);
      h.pause();
      await sleep(20);
      h.resume();
    }
    const x = await h.waitFor((fs_) => fs_.find((f) => f.type === 'x'), 'the exit');
    assert.deepEqual(JSON.parse(x.payload.toString('utf8')), { code: 0, signal: null });
    assert.equal(h.frames.at(-1), x, 'x is the last frame');
    const out = Buffer.concat(h.frames.filter((f) => f.type === 'o').map((f) => f.payload));
    assert.equal(createHash('sha256').update(out).digest('hex'), createHash('sha256').update(data).digest('hex'));
    h.end();
    await h.exited();
  });
});
