// The headless entry at the process boundary (real `node server.ts`): a usage
// error exits 2 before anything boots, and a held or unreadable projects-root
// lock exits 7 — each with exactly one JSON object on stdout (or, per
// --output-format, one cc_result line or the text form); a closed stdout still
// exits with the result's code.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp } from './tmpRegistry.mjs';
import { ROOT_LOCK_DIRNAME } from '../src/rootLock.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_TS = path.resolve(__dirname, '..', 'server.ts');
const HOLDER = path.join(__dirname, 'rootLockHolder.mjs');

async function freshHome(t) {
  const home = await mkdtemp('headless-entry-');
  fs.mkdirSync(path.join(home, 'project'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}
const rootOf = (home) => path.join(home, 'project');
const lockDirOf = (home) => path.join(rootOf(home), '.code-conductor', ROOT_LOCK_DIRNAME);

function run(t, home, args, { stdin = '' } = {}) {
  const child = spawn(process.execPath, [SERVER_TS, ...args], {
    cwd: home,
    env: {
      ...process.env,
      HOME: home,
      PORT: '0',
      HOST: '127.0.0.1',
      PROJECTS_ROOT: rootOf(home),
      CLAUDE_PROJECTS_ROOT: path.join(home, '.claude', 'projects'),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.end(stdin);
  const out = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8').on('data', (c) => { out.stdout += c; });
  child.stderr.setEncoding('utf8').on('data', (c) => { out.stderr += c; });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  return new Promise((resolve) => child.once('close', (code) => resolve({ code, ...out })));
}

// Exactly one line on stdout, and it parses.
function onlyJson(stdout) {
  const lines = stdout.split('\n');
  assert.equal(lines.length, 2, `one line then the newline: ${JSON.stringify(stdout)}`);
  assert.equal(lines[1], '');
  return JSON.parse(lines[0]);
}

// Invariant: every usage error — the `--ui` cases of a headless run or replay
// included — exits 2 with exactly one usage_error object and boots nothing.
const USAGE = [
  ['--mode alone', ['--mode', 'plan']],
  ['both prompt flags', ['--prompt', 'a', '--prompt-file', 'b']],
  ['a flag with no value', ['--prompt']],
  ['a stray argument', ['--prompt', 'a', 'extra']],
  ['an unknown mode', ['--prompt', 'a', '--mode', 'yolo']],
  ['an unreadable prompt file', ['--prompt-file', 'does-not-exist.md']],
  ['a whitespace-only prompt', ['--prompt', '  ']],
  ['an empty stdin prompt', ['--prompt-file', '-']],
  ['--replay with a prompt', ['--replay', '--prompt', 'x']],
  ['--session without --replay', ['--session', 'x']],
  ['an unknown --ui', ['--prompt', 'x', '--ui', 'bogus']],
  ['--replay with an empty --ui', ['--replay', '--ui']],
  ['--session with --ui but no --replay', ['--session', 's', '--ui', 'view']],
  ['a --json-schema that is not JSON', ['--prompt', 'a', '--json-schema', '{nope']],
  ['a --json-schema outside the supported subset', ['--prompt', 'a', '--json-schema', '{"type":"string","minLength":1}']],
  ['a --json-schema file that is missing', ['--prompt', 'a', '--json-schema', '@missing.json']],
  ['--json-schema-retries without --json-schema', ['--prompt', 'a', '--json-schema-retries', '1']],
];
for (const [name, args] of USAGE) {
  test(`usage error, ${name}: exit 2, one usage_error object, nothing booted`, async (t) => {
    const home = await freshHome(t);
    const r = await run(t, home, args);
    assert.equal(r.code, 2, r.stderr);
    assert.deepEqual(onlyJson(r.stdout), {
      reason: 'usage_error', exitCode: 2, sessionId: null, text: null, costUsd: null, durationMs: null,
      error: onlyJson(r.stdout).error, structured: null,
    });
    assert.equal(typeof onlyJson(r.stdout).error, 'string');
    assert.match(r.stderr, /usage: node server\.ts/);
    assert.equal(fs.existsSync(lockDirOf(home)), false, 'no lock was taken');
  });
}

test('a held root: exit 7, a root_held object naming the holder pid', async (t) => {
  const home = await freshHome(t);
  const holder = spawn(process.execPath, [HOLDER, rootOf(home)], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => holder.kill('SIGKILL'));
  await new Promise((resolve, reject) => {
    let buf = '';
    holder.stdout.setEncoding('utf8').on('data', (c) => { buf += c; if (/HELD 1\n/.test(buf)) resolve(); });
    holder.once('exit', () => reject(new Error(`holder exited: ${buf}`)));
  });
  const r = await run(t, home, ['--prompt', 'hello']);
  assert.equal(r.code, 7, r.stderr);
  const res = onlyJson(r.stdout);
  assert.equal(res.reason, 'root_held');
  assert.equal(res.exitCode, 7);
  assert.equal(res.sessionId, null);
  assert.match(res.error, new RegExp(`pid ${holder.pid}\\b`));
});

test('an unreadable top lock record: exit 7, a root_held object naming the record', async (t) => {
  const home = await freshHome(t);
  fs.mkdirSync(lockDirOf(home), { recursive: true });
  const file = path.join(lockDirOf(home), '1.json');
  fs.writeFileSync(file, '{not json');
  const r = await run(t, home, ['--prompt', 'hello']);
  assert.equal(r.code, 7, r.stderr);
  const res = onlyJson(r.stdout);
  assert.equal(res.reason, 'root_held');
  assert.equal(res.exitCode, 7);
  assert.ok(res.error.includes(file), res.error);
});

const HARNESS = path.join(__dirname, 'headlessEntryHarness.mjs');
function harness(t, home, kase, argv = ['--prompt', 'hello']) {
  const child = spawn(process.execPath, [HARNESS, kase, '--', ...argv], {
    env: { ...process.env, HOME: home, PROJECTS_ROOT: rootOf(home), CLAUDE_PROJECTS_ROOT: path.join(home, '.claude', 'projects'), ORCH_IDLE_DRAIN_SETTLE_MS: '20' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8').on('data', (c) => { out.stdout += c; });
  child.stderr.setEncoding('utf8').on('data', (c) => { out.stderr += c; });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  return new Promise((resolve) => child.once('close', (code) => resolve({ code, ...out })));
}

// One catch-all owns the output: whatever rejects or throws, the run still
// writes exactly one object, its reason from how far the run got — and once
// the root exists, its session facts (the harness's fake root is
// `root-session`). Before the spawn there are none.
for (const [kase, reason, code, error, sessionId] of [
  ['boot-throws', 'boot_failed', 1, /boom at boot/, null],
  ['stray-throw', 'conductor_error', 3, /a stray throw/, 'root-session'],
  ['runner-throws', 'conductor_error', 3, /listener wiring failed/, 'root-session'],
  ['signal-then-throw', 'signal', 130, /SIGINT/, 'root-session'],
  // The runner is still waiting on the interrupt, so only the entry's
  // catch-all can report the signal.
  ['signal-then-stray', 'signal', 130, /SIGINT.*a stray throw after the signal/, 'root-session'],
  ['stray-rejection', 'conductor_error', 3, /a stray rejection/, 'root-session'],
]) {
  test(`an unexpected failure (${kase}) still writes one ${reason} object and exits ${code}`, async (t) => {
    const home = await freshHome(t);
    const r = await harness(t, home, kase);
    assert.equal(r.code, code, r.stderr);
    const res = onlyJson(r.stdout);
    assert.equal(res.reason, reason);
    assert.equal(res.exitCode, code);
    assert.match(res.error, error);
    assert.equal(res.sessionId, sessionId);
    assert.equal(typeof res.durationMs, sessionId ? 'number' : 'object', 'a duration once the root exists, null before');
    assert.equal(res.text, sessionId ? 'fake root text' : null);
  });
}

// Node keeps a signal's default action suppressed while any listener exists,
// so once the result is written none of the entry's may remain. The harness
// records the counts at the moment the result is written.
for (const kase of ['completes', 'boot-throws', 'stray-throw', 'stray-rejection', 'signal-then-throw', 'signal-then-stray']) {
  test(`once the result is written (${kase}), no SIGINT/SIGTERM listener remains`, async (t) => {
    const home = await freshHome(t);
    const r = await harness(t, home, kase);
    onlyJson(r.stdout);
    assert.match(r.stderr, /^LISTENERS SIGINT=0 SIGTERM=0$/m, r.stderr);
  });
}

test('a signal while the prompt is still being read from stdin writes a signal object', async (t) => {
  const home = await freshHome(t);
  const child = spawn(process.execPath, [SERVER_TS, '--prompt-file', '-'], {
    cwd: home,
    env: { ...process.env, HOME: home, PORT: '0', HOST: '127.0.0.1', PROJECTS_ROOT: rootOf(home), CLAUDE_PROJECTS_ROOT: path.join(home, '.claude', 'projects') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const out = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8').on('data', (c) => { out.stdout += c; });
  child.stderr.setEncoding('utf8').on('data', (c) => { out.stderr += c; });
  const closed = new Promise((resolve) => child.once('close', (code) => resolve(code)));
  const start = Date.now();
  while (!/reading the prompt from stdin/.test(out.stderr)) {
    assert.ok(Date.now() - start < 30_000, `never started reading stdin: ${out.stderr}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  child.kill('SIGINT');
  const code = await closed;
  assert.equal(code, 130, out.stderr);
  const res = onlyJson(out.stdout);
  assert.equal(res.reason, 'signal');
  assert.equal(res.exitCode, 130);
  assert.equal(fs.existsSync(lockDirOf(home)), false, 'nothing booted');
});

// One cc_result line and nothing else.
function onlyResultLine(stdout) {
  const res = onlyJson(stdout);
  assert.equal(res.type, 'cc_result');
  return res;
}

// Invariant: early failures produce only the final line, in the requested format.
test('a usage error under stream-json: exit 2, exactly one cc_result line', async (t) => {
  const home = await freshHome(t);
  const r = await run(t, home, ['--output-format', 'stream-json', '--prompt', 'a', '--mode', 'yolo']);
  assert.equal(r.code, 2, r.stderr);
  const res = onlyResultLine(r.stdout);
  assert.equal(res.reason, 'usage_error');
  assert.match(res.error, /--mode must be one of/);
  assert.match(r.stderr, /usage: node server\.ts/);
});

test('a usage error under text: exit 2, empty stdout, the error on stderr', async (t) => {
  const home = await freshHome(t);
  const r = await run(t, home, ['--output-format', 'text', '--prompt', '  ']);
  assert.equal(r.code, 2, r.stderr);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /headless: usage_error: the prompt is empty/);
});

for (const [name, args] of [
  ['an unknown format', ['--prompt', 'a', '--output-format', 'xml']],
  ['--include-workers with json', ['--prompt', 'a', '--output-format', 'json', '--include-workers']],
]) {
  test(`a usage error, ${name}: exit 2, one plain json object`, async (t) => {
    const home = await freshHome(t);
    const r = await run(t, home, args);
    assert.equal(r.code, 2, r.stderr);
    const res = onlyJson(r.stdout);
    assert.equal(res.reason, 'usage_error');
    assert.ok(!('type' in res));
  });
}

test('a held root under stream-json: exit 7, one root_held cc_result line', async (t) => {
  const home = await freshHome(t);
  const holder = spawn(process.execPath, [HOLDER, rootOf(home)], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => holder.kill('SIGKILL'));
  await new Promise((resolve, reject) => {
    let buf = '';
    holder.stdout.setEncoding('utf8').on('data', (c) => { buf += c; if (/HELD 1\n/.test(buf)) resolve(); });
    holder.once('exit', () => reject(new Error(`holder exited: ${buf}`)));
  });
  const r = await run(t, home, ['--prompt', 'hello', '--output-format', 'stream-json']);
  assert.equal(r.code, 7, r.stderr);
  assert.equal(onlyResultLine(r.stdout).reason, 'root_held');
});

test('a boot failure under stream-json: exit 1, one boot_failed cc_result line', async (t) => {
  const home = await freshHome(t);
  const r = await harness(t, home, 'boot-throws', ['--prompt', 'hello', '--output-format', 'stream-json']);
  assert.equal(r.code, 1, r.stderr);
  const res = onlyResultLine(r.stdout);
  assert.equal(res.reason, 'boot_failed');
  assert.match(res.error, /boom at boot/);
});

// Invariant: when the result can't be delivered, the process still exits with
// the result's code, says so on stderr, and the dead pipe never reaches the
// catch-all. Deterministic: the child blocks reading its prompt from stdin; the
// test closes the child's stdout and waits for the close before ending stdin,
// so the empty-prompt usage result is written into a pipe with no reader.
test('stdout closed before the result is written: exit 2, the undelivered result named on stderr, no catch-all', async (t) => {
  const home = await freshHome(t);
  const child = spawn(process.execPath, [SERVER_TS, '--output-format', 'stream-json', '--prompt-file', '-'], {
    cwd: home,
    env: { ...process.env, HOME: home, PORT: '0', HOST: '127.0.0.1', PROJECTS_ROOT: rootOf(home), CLAUDE_PROJECTS_ROOT: path.join(home, '.claude', 'projects') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (c) => { stderr += c; });
  const closed = new Promise((resolve) => child.once('close', (code) => resolve(code)));
  const start = Date.now();
  while (!/reading the prompt from stdin/.test(stderr)) {
    assert.ok(Date.now() - start < 30_000, `never started reading stdin: ${stderr}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  const stdoutClosed = new Promise((resolve) => child.stdout.once('close', resolve));
  child.stdout.destroy();
  await stdoutClosed;
  child.stdin.end('');
  const code = await closed;
  assert.equal(code, 2, stderr);
  assert.match(stderr, /the prompt is empty/, 'premise: the usage result was the one written');
  assert.match(stderr, /headless: the result was not delivered: stdout closed \(EPIPE\)/);
  assert.doesNotMatch(stderr, /unexpected failure/);
});

// Invariant: a replay stopped by a signal before it picked a session still ends
// `stopped` (exit 0) with a null sessionId, through the injected start seam.
test('replayMain: a signal before any session is picked ends stopped, exit 0, sessionId null', async (t) => {
  const home = await freshHome(t);
  const r = await harness(t, home, 'replay-signal-before-selection', ['--replay']);
  assert.equal(r.code, 0, r.stderr);
  const res = onlyJson(r.stdout);
  assert.equal(res.reason, 'stopped');
  assert.equal(res.exitCode, 0);
  assert.equal(res.sessionId, null);
  assert.equal(res.error, null);
});
