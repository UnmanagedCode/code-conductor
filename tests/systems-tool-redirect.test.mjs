// The redirection policy: which tool call crosses to the system, which is
// refused, and what the worker is told.
//
// THE INVARIANT UNDER TEST IS BOUNDARY CONSISTENCY. A tool that half-redirects
// — a path visible from one side and not the other — is what makes a model
// distrust its own tool results and report the environment as broken. So every
// tool that can observe or mutate the system's tree is either fully redirected
// or refused by name; nothing is left to fall through to a local path that
// happens to exist.
//
// The fixture is disjoint on purpose: ONLY-ON-SYSTEM.txt exists only in the
// system's tree and ONLY-ON-CC.txt only in cc's session root, so a command or a
// read that landed on the wrong machine fails these assertions instead of
// quietly passing.

import { test, beforeEach, afterEach } from 'node:test';
import { getEventListeners } from 'node:events';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import os from 'node:os';
import { freshProjectsRoot, rmrf, waitFor } from './helpers.mjs';
import { bindRemoteSystem } from './remoteSystem.mjs';
import { disposeSystemHandles, systemById } from '../src/systems/registry.ts';
import { fileURLToPath } from 'node:url';
import { mkdtemp } from './tmpRegistry.mjs';
import { addSystem } from '../src/appSettings.ts';
import { SessionRedirect, FILE_TOOLS } from '../src/systems/toolRedirect.ts';
import { redirectTierOptions, redirectOutputOptions } from './tierFixture.mjs';

const RECORDER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'recordingProvider.mjs');

let home, remote, redirect, root, events;

async function build({ flags = [], shellCommandTimeoutMs, maxOutputBytes } = {}) {
  ({ home } = await freshProjectsRoot());
  remote = await bindRemoteSystem({ flags });
  root = path.join(home, 'session-root');
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, 'ONLY-ON-CC.txt'), 'cc side\n');
  await fs.writeFile(path.join(remote.root, 'ONLY-ON-SYSTEM.txt'), 'system side\n');
  events = [];
  redirect = new SessionRedirect({
    system: await systemById(remote.id, null, 'test'),
    systemId: remote.id,
    systemPath: remote.root,
    ...redirectTierOptions({ systemPath: remote.root }),
    ...redirectOutputOptions(),
    forwarderUrl: 'http://127.0.0.1:1/api/instances/x/bash-forward',
    emit: (ev) => events.push(ev),
    ...(shellCommandTimeoutMs === undefined ? {} : { shellCommandTimeoutMs }),
    ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
  });
}

beforeEach(async () => { await build(); });
afterEach(async () => {
  await redirect.close();
  disposeSystemHandles();
  await rmrf(home);
});

const onSystem = (rel) => path.join(remote.root, rel);
const inSession = (rel) => path.join(root, rel);
const pre = (tool, input) => redirect.preToolUse(tool, input);
const post = (tool, input, response = {}) => redirect.postToolUse(tool, input, response);
const bash = (command) => redirect.runForwarded(command, {});

// PINS: `Bash` becomes an invocation of the local forwarder that carries the
// ORIGINAL command — the one rewrite the whole redirection rests on.
test('Bash is rewritten into the forwarder, carrying the original command', async () => {
  const d = await pre('Bash', { command: "echo 'it\\'s here' && ls", description: 'x' });
  assert.equal(d.decision, 'allow');
  assert.match(d.updatedInput.command, /bashForwarder\.ts/);
  assert.match(d.updatedInput.command, /--url 'http:/);
  // The other input fields survive: updatedInput REPLACES the input, so
  // dropping one would silently change the call.
  assert.equal(d.updatedInput.description, 'x');
});

// NOTHING of the tool's own timeout travels on the forwarder's argv, and cc
// needs it for nothing: at the tool timeout the CLI DETACHES the forwarder
// rather than killing it, so the command keeps running under cc's own ceiling.
// A kill, when one comes, closes the socket — cc's cancellation channel, which
// needs no number.
//
// THE ARGV IS WHERE THIS IS OBSERVABLE AT ALL, which is this test's reason to
// exist: re-adding the flag would change no far-side behaviour cc can see, so
// only the argv can catch it coming back.
//
// EVERY SHAPE THAT COULD PRODUCE A FLAG is asserted here, not just one: there
// is no `Number.isFinite(timeout) && timeout > 0` guard to drop the others, so
// a partial restoration would put `--timeout Infinity` on a
// real argv.
test('neither a tool timeout nor an agent id rides out on the argv', async () => {
  const argvFor = async (input) =>
    (await pre('Bash', { command: 'echo hi', ...input })).updatedInput.command;

  for (const input of [{ timeout: 45_000 }, { timeout: 1500.7 }, { timeout: '2000' },
                       {}, { timeout: 0 }, { timeout: -5 }, { timeout: 'soon' },
                       { timeout: null }, { timeout: 'Infinity' }]) {
    assert.doesNotMatch(await argvFor(input), /--timeout/,
      `${JSON.stringify(input)} must not put a timeout on the wire`);
    // THE `--agent` HALF, and it is not decoration: the forwarder's `parseArgs`
    // BREAKS AT THE FIRST UNRECOGNISED TOKEN and folds everything after it into
    // the command. Measured against the shipped script: an argv carrying
    // `--agent a1 -- echo hi` posts `{"command":"--agent a1 -- echo hi"}` — the
    // body still has exactly one key and exactly the right SHAPE, so
    // tests/systems-bash-forwarder.test.mjs's exact-body assertion passes while
    // the far side runs the wrong command. The argv is the only layer that can
    // catch it.
    assert.doesNotMatch(await argvFor(input), /--agent/,
      `${JSON.stringify(input)} must not put an agent id on the wire either`);
  }
  // The command itself still rides, so this is not passing by producing no argv.
  assert.match(await argvFor({ timeout: 45_000 }), /echo hi/);
});

// PINS: a forwarded command runs on the SYSTEM, not on cc. Both directions are
// asserted, so a forwarder that quietly ran locally cannot pass.
test('a forwarded command runs on the system and not on cc', async () => {
  const hit = await bash('cat ONLY-ON-SYSTEM.txt');
  assert.equal(hit.code, 0);
  assert.equal(hit.stdout, 'system side\n');

  const miss = await bash('cat ONLY-ON-CC.txt');
  assert.notEqual(miss.code, 0);
});

// THE PARITY, at the layer a worker actually meets it: neither `cd` nor
// `export` carries between two redirected commands, because every command runs
// in its own shell — which is what a local session already does (measured on
// CLI 2.1.258 — a local Bash call persists nothing and the harness announces
// the cwd reset).
test('nothing carries between two redirected commands — every one starts at the project root', async () => {
  await fs.mkdir(onSystem('sub'), { recursive: true });
  await bash('cd sub');
  assert.equal((await bash('pwd')).stdout.trim(), remote.root,
    'the second command starts at the project root, not where the first ended');

  await bash('export CC_PROBE=carried');
  assert.equal((await bash('echo "[$CC_PROBE]"')).stdout.trim(), '[]',
    'nothing an agent exports reaches its next command');
});

// A sink that records what arrived and WHEN, relative to the promise settling.
function recordingSink(state) {
  const seen = [];
  return {
    seen,
    sink: {
      notice: (t) => seen.push({ k: 'notice', t, settled: state.settled }),
      out: (t) => seen.push({ k: 'out', t, settled: state.settled }),
      err: (t) => seen.push({ k: 'err', t, settled: state.settled }),
    },
    textOf: (k) => seen.filter(x => x.k === k).map(x => x.t).join(''),
  };
}

// PINS: a forwarded command's output reaches the sink BEFORE the command
// finishes, and what the sink received is byte-identical to the aggregate. This
// is the whole of what "the worker sees output as it arrives" means one layer
// down. Asserted by ORDER against the promise settling, not by wall clock.
test('a forwarded command streams its output before it finishes', async () => {
  const state = { settled: false };
  const { seen, sink, textOf } = recordingSink(state);
  const p = redirect.runForwarded(
    'printf "part1\n"; printf "e1\n" >&2; sleep 0.4; printf "part2\n"',
    { sink },
  );
  const r = await p;
  state.settled = true;

  assert.ok(seen.some(x => !x.settled && x.t.includes('part1')),
    'the first half arrived while the command was still running');
  assert.equal(textOf('out'), r.stdout, 'and the stream is byte-identical to the aggregate');
  assert.equal(textOf('err'), r.stderr);
  assert.equal(r.stdout, 'part1\npart2\n');
  assert.equal(r.code, 0);
});

// T7 — THE NOTICE ARRIVES LAST, and the ORDER is part of the content: what a
// worker needs to be told is that its `cd` was discarded, and that cannot be
// known until the command has ended.
//
// NOT CLAIMING that the CLI's own wording matches cc's. The CLI prints its own
// line when ITS shell's cwd moves; cc's string is its own and is pinned here.
test('the cwd notice reaches the sink AFTER the command output, and carries cc\'s own wording', async () => {
  await fs.mkdir(onSystem('sub'), { recursive: true });
  const state = { settled: false };
  const { seen, sink } = recordingSink(state);
  const r = await redirect.runForwarded('cd sub; echo after', { sink });
  state.settled = true;

  assert.equal(seen.at(-1).k, 'notice', 'the notice is the LAST thing the sink saw');
  assert.ok(seen.some(x => x.k === 'out' && x.t.includes('after')), 'the output came first');
  assert.equal(r.notice, seen.at(-1).t, 'and it is the same notice the aggregate carries');
  assert.ok(r.notice.startsWith('[cc] '), r.notice);
  assert.ok(r.notice.includes(`ended in ${path.join(remote.root, 'sub')}`), r.notice);
  assert.ok(r.notice.includes(`starts at ${remote.root}`), r.notice);
  assert.ok(r.notice.includes(`system '${remote.id}'`), r.notice);
});

// T7's SILENCE HALF, and it is not decoration: a notice on every command is
// noise, and noise is itself a divergence from a local session, where nothing is
// said unless the cwd actually moved.
test('a command that does not move the cwd is told nothing', async () => {
  assert.equal((await bash('echo plain')).notice, null);
  assert.equal((await bash('pwd')).notice, null);
  // A `cd` in a SUBSHELL never moves the command's own cwd, so there is nothing
  // to report — the notice reads the shell's answer, not the command's text.
  await fs.mkdir(onSystem('sub'), { recursive: true });
  assert.equal((await bash('(cd sub && pwd)')).notice, null);
  // THE POSITIVE CONTROL, in the same test: without it every assertion above is
  // satisfied by a notice channel that never fires at all.
  assert.notEqual((await bash('cd sub')).notice, null,
    'a command that really did move IS reported');
});

// PINS: cc's own failure text reaches the sink too. The route no longer writes
// the aggregate — it has already streamed — so a failure that only landed in
// the return value would reach the worker as an empty result.
test('a command that kills the shell reports its failure through the sink', async () => {
  const state = { settled: false };
  const { sink, textOf } = recordingSink(state);
  const r = await redirect.runForwarded('exit', { sink });
  state.settled = true;

  assert.notEqual(r.code, 0);
  assert.equal(textOf('err'), r.stderr, 'the sink carries the same diagnostic as the aggregate');
  assert.match(textOf('err'), /cc:/);
});

// PINS B3 AT THE REDIRECT LAYER: a runaway command reaches the WORKER as a
// named failure on stderr and a non-zero exit — the channel a worker reads —
// rather than as an orchestrator that ran out of heap and took every other
// session with it.
test('a runaway command is refused by name instead of exhausting the orchestrator', async () => {
  await build({ maxOutputBytes: 8192 });
  const r = await bash('head -c 200000 /dev/zero | base64');
  assert.notEqual(r.code, 0, 'a fence is a FAILURE, not a truncated success');
  assert.match(r.stderr, /output exceeded the 8192-byte limit/);
  // And the session is still usable.
  assert.equal((await bash('echo alive')).stdout, 'alive\n');
});

// PINS B1 AT THE REDIRECT LAYER: an interrupt cancels THAT call and nothing
// else. The unrelated concurrent command completes normally, and the cancelled
// one does not run to completion on the system.
//
// WHAT IT PINS IS THE EFFECT, not a call stopped short: instrumented, this
// test's cancellation throws at the re-check AFTER `exec` returns, and the
// reference provider is measured to have SPAWNED the `touch` and killed it
// before it ran.
//
// THE WRITE THEREFORE SITS BEHIND A DELAY THE COMMAND MUST SURVIVE, and the
// witness is read past it:
//   - Its absence below is the kill landing inside a 400 ms budget stated in the
//     command text, rather than outrunning the ~10 ms a bare `touch` takes to
//     start and run. That ~10 ms was the entire margin of the no-delay form, and
//     is why it went red on the gate. 400 ms is a CHOICE, not a maximum:
//     `interrupting the in-flight command stops it on the system` below and
//     `cancelling the in-flight command actually stops it` in
//     tests/systems-shell-framing.test.mjs both abort once the command is seen to start, so their budget is the
//     full 400 ms less one `waitFor` poll, and `close()
//     reaps a command that is still in flight` measures 1500 ms. Raise it
//     before suspecting the invariant.
//   - Effects the command produced BEFORE the kill are CORRECT — cancellation is
//     a kill, not a rollback — so the no-delay form asserted something the wire
//     contract never promised. Not running to COMPLETION is what it promises.
//   - RESIDUAL, bounded but not closed: the absence is still satisfiable by a
//     command that never crossed at all. The spawn measurement above bounds
//     that; closing it would mean waiting for the command to start, which is the
//     collapse into `interrupting the in-flight command stops it on the
//     system` that the next comment rules out.
//   - DELIBERATELY NOT CAUGHT: a mutant deferring the kill by less than the
//     budget survives here. Measured at 50 ms — it survives both changed tests
//     and the four siblings, and it KILLS the no-delay form, which was
//     therefore going red on a kill the contract permits. Restoring that
//     sensitivity means restoring the flake; they are one property, not two.
//     What stays pinned is that the kill HAPPENS (the no-relay mutant dies six
//     ways) and that its latency is BOUNDED — ~400 ms here, ~400 ms / 1500 ms at
//     the siblings above — so an unboundedly slow kill is still caught. A real
//     kill-latency SLO would be a new requirement carrying its own number.
test('a cancelled call does not run to completion, and a concurrent one is untouched', async () => {
  const witness = onSystem('QUEUED_RAN');
  const inFlight = redirect.runForwarded('sleep 0.4; echo survivor', {});
  const ac = new AbortController();
  const queued = redirect.runForwarded(`sleep 0.4; touch ${JSON.stringify(witness)}`, { signal: ac.signal });
  ac.abort();

  const cancelled = await queued;
  assert.notEqual(cancelled.code, 0, 'the cancelled call reports a failure');
  const survived = await inFlight;
  assert.equal(survived.code, 0, 'the unrelated in-flight command was untouched');
  assert.equal(survived.stdout, 'survivor\n');
  // Past when the command would have written it, had it survived the cancel.
  await new Promise(r => setTimeout(r, 500));
  await assert.rejects(fs.stat(witness), 'the cancelled command did not run to completion on the system');
});

// PINS B2: interrupting the IN-FLIGHT command stops it on the system — in both
// capability modes, including the fallback where there is no live stream to
// close. A worker's interrupt that leaves the command running is not an
// interrupt.
//
// ITS BOUNDARY TWIN is `interrupting one call stops it inside the container and
// leaves a concurrent call alone` in tests/systems-docker-boundary.real.test.mjs
// — the same shape, witnessed from inside the container instead of on cc's own
// filesystem. That suite is opt-in behind `RUN_DOCKER_SYSTEM=1` and is in
// neither gated command, so a change made here alone sits red there unnoticed.
// Change one, change both.
//
// NOT the same claim as the EFFECT test above, and the difference is what
// each test puts between ISSUING the call and CANCELLING it. That one puts
// nothing there — it aborts on the next statement, so it never establishes that
// the command started. This one waits until the command is seen running (its STARTED marker exists), and its boundary twin goes
// further still and waits for the far-side process to appear. So the RE-FRAMED
// test has no boundary twin and needs none: a boundary copy of a cancel that
// nothing saw start would have its marker's absence satisfied by a command that
// never ran, which is the vacuity that file's own NON-VACUITY wait exists to
// remove.
test('interrupting the in-flight command stops it on the system', async () => {
  const witness = onSystem('STILL_RUNNING');
  const started = onSystem('STARTED');
  const ac = new AbortController();
  const running = redirect.runForwarded(`touch ${JSON.stringify(started)}; sleep 0.4; touch ${JSON.stringify(witness)}`, { signal: ac.signal });
  // Interrupt as soon as the command is seen running on the system, not after a guessed delay.
  await waitFor(() => fs.stat(started), { timeout: 5000 });
  ac.abort();
  const r = await running;
  assert.notEqual(r.code, 0);
  await new Promise(r2 => setTimeout(r2, 500));
  await assert.rejects(fs.stat(witness), 'the interrupted command is not still running');
});

// PINS T5 — THE ACTUAL REAL-WORLD SHAPE, not just the guards. A long build is
// in flight and STREAMING; a second call is issued alongside it; that second
// call's caller is interrupted.
//
// LIVE, not merely started: the test waits for the long command's first bytes to
// reach cc before issuing the second, so the cancellation lands against a
// command that is genuinely mid-flight rather than one still being handed over.
//
// Every claim is witnessed on the SYSTEM's filesystem, because cc's own return
// value cannot tell "was not run" from "was run and its result discarded":
// `ProviderShell`'s pre-crossing check and its post-exec re-check throw the SAME
// `cancelled()`, so the caller sees one indistinguishable failure whether the
// call was stopped before it crossed or crossed and had its result thrown away.
// B's write sits behind a delay it must survive for the reason the EFFECT test
// above carries in full: read immediately, its absence is a ~10 ms race, and an
// effect landing before the kill would be correct anyway.
test('cancelling one call leaves a live concurrent command untouched', async () => {
  const seen = [];
  const sink = { notice: (t) => seen.push(['notice', t]), out: () => {}, err: () => {} };

  const streamed = [];
  const inFlight = redirect.runForwarded(
    "printf 'A1\n'; sleep 1; printf 'A2\n'; touch A_DONE",
    { sink: { ...sink, out: (t) => streamed.push(t) } },
  );
  await waitFor(() => streamed.join('').includes('A1'), { timeout: 5000 });

  const ac = new AbortController();
  const cancelledCall = redirect.runForwarded('sleep 0.4; touch B_WITNESS', { signal: ac.signal, sink });
  ac.abort();

  const b = await cancelledCall;
  assert.equal(b.code, 1, 'the cancelled call reports a failure');
  assert.match(b.stderr, /interrupt|cancel/i, b.stderr);

  const a = await inFlight;
  assert.equal(a.code, 0, `the unrelated in-flight command completed normally: ${a.stderr}`);
  assert.equal(a.stdout, 'A1\nA2\n', 'with ALL of its output, not a truncated prefix');

  // The system's own account: A ran to completion, and B did not. `await
  // inFlight` above already cost ~1s, past B's would-be write at ~+0.4s.
  assert.ok(await fs.stat(onSystem('A_DONE')).catch(() => null), 'A finished on the system');
  await assert.rejects(fs.stat(onSystem('B_WITNESS')), 'B did not run to completion on the system');

  // And nothing was reset — the cancelled command's `exec` was killed and no
  // state was shared for anyone to lose — so a notice here would tell a worker
  // it lost state it never had.
  assert.equal(a.notice, null);
  assert.equal(b.notice, null);
  assert.deepEqual(seen.filter(([k]) => k === 'notice'), []);
  const after = await bash('echo "[$CC_PROBE_UNSET]"');
  assert.equal(after.notice, null, 'and the next command is not told about a reset either');
});

// PINS: exit codes are the command's own, not the forwarder's.
test('a forwarded command reports the real exit code', async () => {
  assert.equal((await bash('true')).code, 0);
  assert.equal((await bash('false')).code, 1);
  assert.equal((await bash('ls /definitely-not-here')).code, 2);
  assert.equal((await bash("bash -c 'exit 7'")).code, 7);
});







// PINS THE SECOND GUARD on the one non-negotiable invariant: if Glob or Grep
// ever reaches the hook — the injected `permissions.deny` having failed, or the
// CLI's tool profile having changed — it is REFUSED by name, not allowed to
// answer about cc's session root. A search answering about the wrong machine is
// exactly the leak that makes a worker distrust every other tool result.
// PINS: a file tool aimed INSIDE the project is allowed with nothing added and
// nothing rewritten — the union serves it, so there is no pull, no push and no
// translation. These tools are hooked to REFUSE the paths the union does not
// serve (tests/systems-file-tool-refusals.test.mjs); this is the other half,
// and without it a hook that denied everything would pass that file.
//
// ENUMERATED FROM THE EXPORTED MAP rather than transcribed, so a fifth file
// tool is covered here the moment it is declared.
test('file tools pass through untouched inside the project', async () => {
  await build();
  for (const [tool, key] of Object.entries(FILE_TOOLS)) {
    const d = await redirect.preToolUse(tool, { [key]: path.join(remote.root, 'src/app.js') });
    assert.deepEqual(d, { decision: 'allow' }, tool);
    // And no note on the way back: there is no write-back to report.
    assert.equal(await redirect.postToolUse(tool, { [key]: path.join(remote.root, 'src/app.js') }, {}), null, tool);
  }
});

test('Glob and Grep are refused by name if they ever reach the hook', async () => {
  for (const tool of ['Glob', 'Grep']) {
    const d = await pre(tool, { pattern: '**/*.js' });
    assert.equal(d.decision, 'deny', tool);
    assert.match(d.reason, /Bash/, 'and it names the tool that answers about the right machine');
    assert.match(d.reason, new RegExp(remote.id));
  }
});





// T3 — `SessionRedirect.close()` REAPS AN IN-FLIGHT COMMAND in one-shot mode,
// which is the only mode. A close that reached SHELLS alone would reach
// nothing, because in one-shot mode there is no shell between it and the
// running `exec`.
//
// MEASURED, identical rig, with a witness file that only appears if the command
// completes: closing a shell gave `code=1` and the command did NOT complete;
// reaching no shell gave `code=0` WITH THE COMMAND'S OUTPUT, having run to
// completion on the far side 1.2s after the session was torn down.
//
// THE WITNESS IS THE FAR SIDE'S OWN FILESYSTEM. cc's bookkeeping cannot tell
// teardown from forgetting: `close()` drops its handle either way, so any
// assertion about cc's own state reads clean while the command is still running
// on someone else's machine. Only a file the command writes AFTER a delay can.
//
// NOT CLAIMING: any ordering between the abort and the command's own exit, nor
// that the far-side process is gone by any particular instant — only that the
// command did not run to completion.
test('close() reaps a command that is still in flight', async () => {
  const witness = onSystem('LATE_WITNESS');
  const streamed = [];
  const inFlight = redirect.runForwarded(
    `printf 'RUNNING\\n'; sleep 1.2; touch ${JSON.stringify(witness)}; echo late`,
    { sink: { notice: () => {}, out: (t) => streamed.push(t), err: () => {} } },
  );
  // GENUINELY IN FLIGHT, not merely issued: the first bytes have crossed back to
  // cc, so the command is running on the system when close() lands.
  await waitFor(() => streamed.join('').includes('RUNNING'), { timeout: 5000 });

  await redirect.close();
  const r = await inFlight;
  assert.notEqual(r.code, 0, `the caller is told the command failed: ${JSON.stringify(r)}`);

  // Past when the command would have written it, had it survived teardown.
  await new Promise(res => setTimeout(res, 1500));
  await assert.rejects(fs.stat(witness),
    'the command must not have run to completion on the far side after close()');

  // And close() is idempotent, which instance exit and kill both rely
  // on: they can each reach it for the same session.
  await redirect.close();
});

// PINS THAT `runForwarded` DETACHES WHAT IT ATTACHED. It relays two abort
// sources into a per-call controller, and the `removeEventListener` loop in its
// `finally` is what keeps the SESSION-lived controller from accumulating one
// listener per command the session has ever run. That leak was measured before
// the fix: `AbortSignal.any([caller, session])` grew heapUsed linearly with the
// command count, while this shape stayed flat — and the identical shape WITHOUT
// the removal grew just as `any` did, which is what isolates the removal as the
// thing that matters.
//
// THE CALLER'S SIGNAL IS THE OBSERVABLE, and it is enough: both sources are
// detached by the SAME loop, so deleting it leaves a listener on both. The
// session controller is private to `SessionRedirect` and cannot be reached from
// here; the caller's is handed in by this test.
//
// THE EVENT-NAME FORM IS REQUIRED. `getEventListeners(sig, 'abort')` reads 1 for
// one ordinary listener and 0 after its removal; the no-name form
// `getEventListeners(sig)` reads 0 either way, so an assertion written with it
// would pass whether or not the removal ran.
//
// BOTH OUTCOMES, because the removal is in a `finally` and a pin on the success
// path alone would not notice it moving into the `try`.
//
// NOT CLAIMING the absence of a leak — that is a heap measurement, and it is
// recorded in the comment at the call site rather than asserted here. What is
// asserted is the mechanism the measurement identified.
test('runForwarded leaves no abort listener on its caller signal, on either outcome', async () => {
  const ok = new AbortController();
  assert.equal(getEventListeners(ok.signal, 'abort').length, 0, 'the premise: a fresh signal has none');
  const good = await redirect.runForwarded('echo fine', { signal: ok.signal });
  assert.equal(good.code, 0, good.stderr);
  assert.equal(getEventListeners(ok.signal, 'abort').length, 0,
    'a command that SUCCEEDED detached its relay');

  // The failure path through the same `finally`: a command that destroys its own
  // framing throws inside the try and is caught, and must detach just the same.
  const bad = new AbortController();
  const failed = await redirect.runForwarded('exit', { signal: bad.signal });
  assert.notEqual(failed.code, 0, 'the premise: this command failed');
  assert.equal(getEventListeners(bad.signal, 'abort').length, 0,
    'and a command that FAILED detached its relay too');

  // And a signal that actually FIRES: `{once:true}` detaches a listener that
  // ran, so this half would pass even without the removal — it is here so the
  // three shapes are not confused for one another by a later reader.
  const aborted = new AbortController();
  const running = redirect.runForwarded('sleep 5', { signal: aborted.signal });
  await new Promise(r => setTimeout(r, 120));
  aborted.abort();
  await running;
  assert.equal(getEventListeners(aborted.signal, 'abort').length, 0);
});

// PINS THE HALF THAT MAKES THE FIX ABOVE SAFE, and it is not hypothetical: a
// REWIND/RESPAWN calls `close()` too (`_wipeForResume`, src/instances/prune.ts) — the CLI's prefix is
// rewritten, so whatever was running belongs to a conversation the worker no
// longer has — and the SAME redirect then serves the next turn. A teardown lever
// that stayed pulled would make every command after any rewind fail ECANCELLED
// the instant it was issued, on every remote session.
//
// FOUND BY THIS SUITE'S SIBLING, not by reasoning: the first version of the fix
// aborted a single controller once, and six end-to-end tests in
// tests/systems-remote-worker.test.mjs went red with
// `cc: the command was cancelled by its caller`.
//
// NOT CLAIMING that anything survives the close — nothing does, deliberately.
test('a redirect keeps working after close(), because a rewind calls it too', async () => {
  assert.equal((await bash('echo before')).stdout.trim(), 'before');
  await redirect.close();
  const after = await bash('echo after');
  assert.equal(after.code, 0, after.stderr);
  assert.equal(after.stdout.trim(), 'after', 'the next command runs normally, not ECANCELLED');
});


// ── A WIDE MIRROR: the two things it would silently break ──────────────────
//
// One field — the map's far end — must not be three things at once: the mapping
// anchor, the shell's cwd, and the needle the Bash annotation looks for.
// Widening it to a mirror root repurposes all three. These pin the two that are
// outright defects.

// A redirect whose mirror is the whole filesystem, with the project still where
// it was. The provider is recorded so an assertion can be made on the frame cc
// actually sent rather than on a command appearing to succeed.
async function wideRedirect() {
  const rec = path.join(await mkdtemp('cc-wire-'), 'frames.jsonl');
  await addSystem({ id: 'widebox', label: 'wide', launch: ['node', RECORDER, '--record', rec] });
  const image = path.join(home, 'wide-image');
  await fs.mkdir(image, { recursive: true });
  const wide = new SessionRedirect({
    system: await systemById('widebox', null, 'test'),
    systemId: 'widebox',
    systemPath: remote.root,
    // `/` is the widest mirror there is, and the one every one of these
    // assertions is degenerate without.
    ...redirectTierOptions({ systemPath: remote.root, mirrorRoot: '/' }),
    ...redirectOutputOptions(),
    forwarderUrl: 'http://127.0.0.1:1/api/instances/x/bash-forward',
    emit: () => {},
  });
  return { wide, rec, image };
}


// PINS 8c: EVERY COMMAND runs from the PROJECT root under a wide mirror, not
// from the mirror root. Asserted on the `exec` frame's `cwd` ON THE WIRE — a
// direct measurement of the binding, where `pwd` succeeding would only show that
// some directory existed on a machine where every directory does.
//
// TWO COMMANDS, not one, and the second follows a `cd`: under a wide mirror the
// binding and the carry would fail differently, and a single command cannot tell
// "seeded at the project root" from "carried from the project root".
//
// NOT CLAIMING: that the shell runs there; the framing suite owns that.
test('a wide mirror still runs every command at the project root', async () => {
  const { wide, rec } = await wideRedirect();
  try {
    await wide.runForwarded('cd /', {});
    await wide.runForwarded('true', {});
    const frames = (await fs.readFile(rec, 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l));
    const cwds = frames.filter(f => f.type === 'exec').map(f => f.cwd);
    assert.ok(cwds.length >= 2, `two commands ran: ${JSON.stringify(cwds)}`);
    for (const cwd of cwds) {
      assert.equal(cwd, remote.root, 'every command ran at the project root, never at the mirror root');
    }
    assert.ok(!cwds.includes('/'), 'and never at `/`');
  } finally { await wide.close(); }
});


// ── HOST-ONLY OUTPUT PATHS IN A Bash COMMAND ────────────────────────────────
//
// The CLI writes a backgrounded or timed-out Bash command's `.output` under
// CLAUDE_CODE_TMPDIR and an oversized result under its config dir's
// `tool-results/` — both on cc's host. A forwarded Bash naming either acts on a
// different path on the system, so it is refused before forwarding, pointing at
// the Read tool, which reaches it.

const GUARD_TMP = '/store/session-tmp/inst-1';
const GUARD_RESULTS = '/cfg/.claude/projects/-srv-app/0b7a9a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b/tool-results';

const guarded = (dirs = [GUARD_RESULTS]) => new SessionRedirect({
  system: { execOneShot: async () => ({ code: 0, stdout: '', stderr: '' }) },
  systemId: 'prod-box', systemPath: '/srv/app',
  ...redirectTierOptions({ systemPath: '/srv/app' }),
  ...redirectOutputOptions({ sessionTmpDir: GUARD_TMP, ownToolResultDirs: () => dirs }),
  forwarderUrl: 'http://127.0.0.1:1/api/instances/x/bash-forward',
  emit: () => {},
});

const assertHostOnlyRefusal = (d, token, prefix) => {
  assert.equal(d.decision, 'deny', JSON.stringify(d));
  assert.equal(d.updatedInput, undefined, 'a refused command is not rewritten');
  assert.ok(d.reason.includes(`'${token}'`), `the full token is quoted: ${d.reason}`);
  assert.ok(d.reason.includes(`'${prefix}'`), `the prefix is quoted: ${d.reason}`);
  assert.match(d.reason, /Bash runs on (system )?'prod-box'/);
  assert.match(d.reason, /ORCHESTRATOR/);
  assert.match(d.reason, /\bRead\b/);
  assert.match(d.reason, /\boffset\b/);
  assert.match(d.reason, /\blimit\b/);
  assert.match(d.reason, /NOT the file being absent/);
  assert.doesNotMatch(d.reason, /\b(Glob|Grep)\b/, 'it points only at a tool that exists');
};

// G1 — PINS: a command naming the session tmp dir is refused before it is
// forwarded, and the refusal names a working alternative.
test('G1: a Bash command naming the session tmp dir is refused, pointing at Read', async () => {
  const token = `${GUARD_TMP}/claude-1000/-srv-app/sid/tasks/a.output`;
  assertHostOnlyRefusal(await guarded().preToolUse('Bash', { command: `tail -n 50 ${token}` }), token, GUARD_TMP);
});

// G2 — PINS: both prefix families are guarded, the tool-results one included.
test('G2: a Bash command naming its own tool-results dir is refused, pointing at Read', async () => {
  const token = `${GUARD_RESULTS}/toolu_01.txt`;
  assertHostOnlyRefusal(await guarded().preToolUse('Bash', { command: `cat "${token}" | head` }), token, GUARD_RESULTS);
});

// G3 — PINS: every other command is rewritten exactly as before, including one
// that names a prefix-sharing sibling or ANOTHER session's tool-results dir.
test('G3: commands naming no guarded prefix are rewritten unchanged', async () => {
  const r = guarded();
  for (const command of [
    'ls -la',
    `cat ${GUARD_TMP}0/x.output`,
    'cat /store/session-tmp/inst-10/x',
    'cat /cfg/.claude/projects/-srv-app/9f8e7d6c-5b4a-4321-8fed-cba987654321/tool-results/x.txt',
  ]) {
    const d = await r.preToolUse('Bash', { command });
    assert.equal(d.decision, 'allow', command);
    assert.match(d.updatedInput.command, /bashForwarder\.ts/, command);
  }
  assert.deepEqual(await r.preToolUse('Bash', { command: '' }), { decision: 'allow' });
});

// G4 — PINS: the own tool-results dirs are read on every call, so a backing id
// minted after construction — a launch, a /clear, a prune — is guarded too.
test('G4: a tool-results dir added after construction is guarded on the next call', async () => {
  const dirs = [];
  const r = guarded(dirs);
  const token = `${GUARD_RESULTS}/toolu_02.txt`;
  assert.equal((await r.preToolUse('Bash', { command: `cat ${token}` })).decision, 'allow');
  dirs.push(GUARD_RESULTS);
  assertHostOnlyRefusal(await r.preToolUse('Bash', { command: `cat ${token}` }), token, GUARD_RESULTS);
});

// PINS THE OWN-BASH INVALIDATION: a forwarded command's settle calls the
// session's `invalidateKnowledge` exactly once on every outcome — success, a
// non-zero exit, a command that broke its own framing, an abort — and before
// `runForwarded` resolves, so the result never reaches the CLI ahead of it. A
// file-tool decision does not call it.
test('runForwarded invalidates the session knowledge once per command, on every outcome, before it resolves', async () => {
  let n = 0;
  const r = new SessionRedirect({
    system: await systemById(remote.id, null, 'test'),
    systemId: remote.id,
    systemPath: remote.root,
    ...redirectTierOptions({ systemPath: remote.root }),
    ...redirectOutputOptions(),
    forwarderUrl: 'http://127.0.0.1:1/api/instances/x/bash-forward',
    emit: () => {},
    invalidateKnowledge: () => { n++; },
  });
  const seenAtResolve = (p) => p.then((res) => ({ res, n }));
  try {
    const ok = await seenAtResolve(r.runForwarded('echo fine', {}));
    assert.equal(ok.res.code, 0, ok.res.stderr);
    assert.equal(ok.n, 1, 'a successful command did not invalidate before resolving');

    const nonzero = await seenAtResolve(r.runForwarded('exit 3', {}));
    assert.notEqual(nonzero.res.code, 0);
    assert.equal(nonzero.n, 2, 'a failing command did not invalidate');

    const broken = await seenAtResolve(r.runForwarded('exit', {}));
    assert.notEqual(broken.res.code, 0, 'the premise: this command failed');
    assert.equal(broken.n, 3, 'a command that broke its framing did not invalidate');

    const ac = new AbortController();
    const running = seenAtResolve(r.runForwarded('sleep 5', { signal: ac.signal }));
    await new Promise(res => setTimeout(res, 120));
    assert.equal(n, 3, 'invalidated while the command was still running');
    ac.abort();
    assert.equal((await running).n, 4, 'an aborted command did not invalidate');

    await r.preToolUse('Read', { file_path: path.join(remote.root, 'ONLY-ON-SYSTEM.txt') });
    await r.preToolUse('Bash', { command: 'true' });
    assert.equal(n, 4, 'a hook decision invalidated');
  } finally { await r.close(); }
});

// ── H: the per-tool revalidation, bounded ───────────────────────────────────
//
// A real ControlServer over a deterministic source, wired the way
// `attachRemote` wires it: `revalidate` → `ControlServer.revalidate`,
// `invalidateKnowledge` → `ControlServer.invalidateAll`. What the session KNOWS
// is observed through STAT frames on its socket and the source calls they make.

async function hSession({ readDirs } = {}) {
  const { ControlServer, encodeRequest, CCU_OP, CCU_REPLY_LEN } = await import('../src/systems/fuse/control.ts');
  const { localDirSource } = await import('../src/systems/fuse/remoteSource.ts');
  const box = await mkdtemp('cc-redirect-h-');
  const src = path.join(box, 'remote');
  await fs.mkdir(path.join(src, 'srv/app/a/b'), { recursive: true });
  await fs.writeFile(path.join(src, 'srv/app/a/b/f.txt'), 'f');
  await fs.mkdir(path.join(box, 'mirror'));
  const tier = redirectTierOptions({ systemPath: '/srv/app' });
  const calls = { list: 0, readDirs: 0, asked: [] };
  const base = localDirSource(src);
  const source = {
    ...base,
    list: (p) => { calls.list++; return base.list(p); },
    readDirs: (r) => { calls.readDirs++; calls.asked.push(r.map(q => q.path)); return (readDirs ?? base.readDirs)(r); },
  };
  const sockPath = path.join(box, 'control.sock');
  const server = await ControlServer.listen({
    socketPath: sockPath, divergedRecord: `${sockPath}.diverged.json`, recoveredDir: `${sockPath}.recovered`,
    mirror: path.join(box, 'mirror'), source, tiers: tier.tiers, log: () => {},
  });
  const reasons = [];
  const h = { pending: null };
  const r = new SessionRedirect({
    system: { execOneShot: async () => ({ code: 0, stdout: '', stderr: '' }) },
    systemId: 'prod-box', systemPath: '/srv/app',
    ...tier, ...redirectOutputOptions(),
    forwarderUrl: 'http://127.0.0.1:1/api/instances/x/bash-forward',
    emit: () => {},
    revalidate: (p) => (h.pending = server.revalidate(p)),
    invalidateKnowledge: (why) => { reasons.push(why); server.invalidateAll(why); },
  });
  const sock = await new Promise((res, rej) => {
    const s = net.connect(sockPath, () => res(s));
    s.once('error', rej);
  });
  const stat = (p) => new Promise((res) => {
    let buf = Buffer.alloc(0);
    const on = (c) => {
      buf = Buffer.concat([buf, c]);
      if (buf.length >= CCU_REPLY_LEN) { sock.off('data', on); res(buf[4]); }
    };
    sock.on('data', on);
    sock.write(encodeRequest(CCU_OP.STAT, 0, p));
  });
  const close = async () => { sock.destroy(); await r.close(); await server.close(); await rmrf(box); };
  Object.assign(h, { r, server, calls, reasons, stat, src, close });
  return h;
}

// PINS: each file tool on a project-tier path makes EXACTLY ONE readDirs, over
// the whole servable chain from the topmost project-tier ancestor down to the
// file's parent — and is allowed.
test('H: a project-tier file tool makes exactly one readDirs over the whole servable chain', async () => {
  const h = await hSession();
  try {
    for (const tool of Object.keys(FILE_TOOLS)) {
      const before = h.calls.readDirs;
      const d = await h.r.preToolUse(tool, { [FILE_TOOLS[tool]]: '/srv/app/a/b/f.txt' });
      assert.deepEqual(d, { decision: 'allow' }, tool);
      assert.equal(h.calls.readDirs - before, 1, `${tool} made ${h.calls.readDirs - before} readDirs`);
      assert.deepEqual(h.calls.asked.at(-1), ['/srv/app', '/srv/app/a', '/srv/app/a/b'], tool);
    }
  } finally { await h.close(); }
});

// PINS: a path the union does not serve — refused by the tier gate, allowed as
// a host path, relative — and a tool that is not a file tool make NO readDirs,
// and their decisions are unchanged by H.
test('H: a non-project or refused path, and a non-file tool, make no readDirs', async () => {
  const h = await hSession();
  try {
    for (const [tool, input, decision] of [
      ['Read', { file_path: '/srv/other/x' }, 'deny'],
      ['Read', { file_path: '/home/wk/.claude/settings.json' }, 'deny'],
      ['Read', { file_path: '/store/attachments/app/up.png' }, 'allow'],
      ['Write', { file_path: 'relative.txt' }, 'deny'],
      ['Bash', { command: 'ls' }, 'allow'],
    ]) {
      const d = await h.r.preToolUse(tool, input);
      assert.equal(d.decision, decision, `${tool} ${JSON.stringify(input)}`);
    }
    assert.equal(h.calls.readDirs, 0, `readDirs was called for ${JSON.stringify(h.calls.asked)}`);
  } finally { await h.close(); }
});

// PINS THE BOUND AND THE EXACT FALLBACK. With a readDirs that does not answer,
// preToolUse resolves `allow` AT REVALIDATE_TIMEOUT_MS on the clock — not a
// tick before, and without staling the session early — and staled everything
// the session knows, naming the timeout. When the late answer then lands it is
// DISCARDED: a STAT of a path K held fresh before the tool asks the source
// again (a fallback that left K fresh, or a late answer that was stored, would
// each answer it from K).
test('H: a revalidation that never answers allows at REVALIDATE_TIMEOUT_MS, stales K, and its late answer is discarded', async (t) => {
  const { REVALIDATE_TIMEOUT_MS } = await import('../src/systems/toolRedirect.ts');
  const { localDirSource } = await import('../src/systems/fuse/remoteSource.ts');
  let release;
  const gate = new Promise((res) => { release = res; });
  let answer;
  const h = await hSession({ readDirs: async (r) => { const a = await answer(r); await gate; return a; } });
  answer = localDirSource(h.src).readDirs;
  const flush = () => new Promise((res) => setImmediate(res));
  try {
    assert.equal(await h.stat('/srv/app/a/b/f.txt'), 0 /* READY */);
    const listed = h.calls.list;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let settled = null;
    const p = h.r.preToolUse('Read', { file_path: '/srv/app/a/b/f.txt' }).then((d) => { settled = d; });
    await flush();
    t.mock.timers.tick(REVALIDATE_TIMEOUT_MS - 1);
    await flush();
    assert.equal(settled, null, 'preToolUse resolved before REVALIDATE_TIMEOUT_MS');
    assert.equal(h.reasons.length, 0, 'the session was staled before the bound');
    t.mock.timers.tick(1);
    await p;
    t.mock.timers.reset();
    assert.deepEqual(settled, { decision: 'allow' }, 'a slow revalidation refused the tool');
    assert.equal(h.reasons.length, 1);
    assert.match(h.reasons[0], new RegExp(`took longer than ${REVALIDATE_TIMEOUT_MS}ms`));
    assert.equal(h.calls.readDirs, 1);
    // The late answer lands now, before any STAT re-learns the chain.
    release();
    await h.pending;
    assert.equal(await h.stat('/srv/app/a/b/f.txt'), 0);
    assert.equal(h.calls.list, listed + 1, 'K answered the STAT: the fallback left it fresh, or the late answer was stored');
  } finally { t.mock.timers.reset(); release(); await h.close(); }
});

// PINS: a revalidation that FAILS still allows the tool, and stales everything
// the session knows, naming the failure.
test('H: a revalidation that fails still allows, and stales the session', async () => {
  const h = await hSession({ readDirs: async () => ({ error: 'ETRANSPORT: the provider is gone' }) });
  try {
    assert.equal(await h.stat('/srv/app/a/b/f.txt'), 0);
    const listed = h.calls.list;
    assert.deepEqual(await h.r.preToolUse('Read', { file_path: '/srv/app/a/b/f.txt' }), { decision: 'allow' });
    assert.equal(h.reasons.length, 1);
    assert.match(h.reasons[0], /failed: ETRANSPORT: the provider is gone/);
    await h.stat('/srv/app/a/b/f.txt');
    assert.equal(h.calls.list, listed + 1, 'a failed revalidation left K fresh');
  } finally { await h.close(); }
});

// PINS: a revalidation that throws SYNCHRONOUSLY is a failure like any other —
// the tool is still allowed and the session is staled, naming it — never a
// rejected hook.
test('H: a revalidation that throws synchronously still allows, and stales the session', async () => {
  const reasons = [];
  const r = new SessionRedirect({
    system: { execOneShot: async () => ({ code: 0, stdout: '', stderr: '' }) },
    systemId: 'prod-box', systemPath: '/srv/app',
    ...redirectTierOptions({ systemPath: '/srv/app' }), ...redirectOutputOptions(),
    forwarderUrl: 'http://127.0.0.1:1/api/instances/x/bash-forward',
    emit: () => {},
    revalidate: () => { throw new Error('no control server method'); },
    invalidateKnowledge: (why) => { reasons.push(why); },
  });
  try {
    assert.deepEqual(await r.preToolUse('Read', { file_path: '/srv/app/f.txt' }), { decision: 'allow' });
    assert.equal(reasons.length, 1);
    assert.match(reasons[0], /failed: no control server method/);
  } finally { await r.close(); }
});
