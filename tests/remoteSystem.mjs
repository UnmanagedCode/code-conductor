// The fixture every remote-placement test binds to: a registered system reached
// over the wire protocol by the reference provider.
//
// The reference provider IS this machine, spoken the long way round, which is
// what makes "remote" testable without a transport. What keeps the tests honest
// is that the system's path space is disjoint from cc's: a project's tree lives
// under a temp dir that is NOT inside PROJECTS_ROOT, so any code that composes a
// path from projectsRoot() lands somewhere the tree is not, and the assertion
// fails instead of accidentally succeeding.

import path from 'node:path';
import { promises as fs } from 'node:fs';
import { execFile as execFileCb } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp } from './tmpRegistry.mjs';
import { addSystem } from '../src/appSettings.ts';
import { disposeSystemHandles } from '../src/systems/registry.ts';
import { waitFor } from './poll.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const FLAKY_PROVIDER = path.join(__dirname, 'fixtures', 'flakyProvider.mjs');
const FAKE_PROVIDER = path.join(__dirname, 'fake-provider.mjs');
export const REFERENCE_PROVIDER = path.join(__dirname, '..', 'src', 'systems', 'referenceProvider.ts');

// The FLAKY wrapper's launch argv: the same real provider behind a passthrough
// that dies mid-operation. The behaviour is in the ARGV, so it is baked into the
// registry row — a test swaps a healthy system for a flaky one with
// `updateSystem(id, { launch: flakyLaunch({...}) })`, which disposes the live
// handle, so the next operation gets the flaky process rather than a handle
// spawned before the test configured anything.
export function flakyLaunch({ budget, dieOn, dieStderr, errorFrame, errorCode, flags = [] } = {}) {
  return [
    'node', FLAKY_PROVIDER,
    ...(budget === undefined ? [] : ['--budget', String(budget)]),
    ...(dieOn === undefined ? [] : ['--die-on', dieOn]),
    ...(dieStderr === undefined ? [] : ['--die-stderr', dieStderr]),
    ...(errorFrame === undefined ? [] : ['--error-frame', errorFrame]),
    ...(errorCode === undefined ? [] : ['--error-code', errorCode]),
    ...flags,
  ];
}

export function referenceLaunch(...flags) {
  return ['node', REFERENCE_PROVIDER, ...flags];
}

// A registered system whose provider completes the handshake and then answers
// NOTHING — accepted operations, no terminating frame, no death, no protocol
// violation. Nothing in ProviderConnection's supervision fires on it, so the
// only thing that settles an operation is the ceiling.
//
// `fake-provider.mjs --mode wedge` already IS that behaviour, so this wraps it
// rather than adding a second fixture. Swap a healthy row to it with
// `updateSystem(id, { launch: wedgeLaunch() })` exactly as `flakyLaunch` is
// swapped in: the handshake still succeeds, so registration and resolution both
// pass the door and the stall happens inside the operation.
export function wedgeLaunch() {
  return ['node', FAKE_PROVIDER, '--mode', 'wedge'];
}

// A provider that answers an exec with `timedOut:true` and a code that is NOT
// 124 — the PROVIDER-REPORTED timeout, as opposed to cc's own abandon timer.
// That is the path this serves.
//
// It does NOT separate a cc-side guard reading the flag from one reading the
// code: ExecOutputCollector returns `code: timedOut ? 124 : …`, so the pair is
// fused before any consumer sees it (measured — this fixture sends `code:1` and
// `exec` resolves `code:124`). See the header on its test in
// tests/systems-op-timeout.test.mjs.
export function timedOutCode1Launch() {
  return ['node', FAKE_PROVIDER, '--mode', 'timedout-code1'];
}

// The registered SYSTEM's id, which is not a remote's: one system serves many
// remotes, and the two are different keys.
export const SYSTEM_ID = 'refbox';

// Register the reference provider as a non-local system and return a temp
// directory on it to place trees under. `flags` reach the provider, so a test
// can run the same fixture with a capability turned off.
export async function bindRemoteSystem({ id = SYSTEM_ID, flags = [] } = {}) {
  const rec = await addSystem({ id, label: 'Reference box', launch: referenceLaunch(...flags) });
  const root = await fs.realpath(await mkdtemp('cc-remote-'));
  return { id: rec.id, root };
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// Dispose every handle and wait until the recording providers listed in
// `pidsFile` (recordingProvider.mjs `--pids`) have exited. `dispose` does not
// wait, and a provider still draining its stdin appends to its transcript.
export async function disposeAndAwaitProviders(pidsFile) {
  const pids = (await fs.readFile(pidsFile, 'utf8')).split('\n').filter(Boolean).map(Number);
  if (pids.length === 0) throw new Error(`no provider recorded its pid in ${pidsFile}`);
  disposeSystemHandles();
  await waitFor(() => !pids.some(alive), { label: `providers ${pids.join(', ')} exited` });
}

export const git = (cwd, ...args) => new Promise((resolve, reject) => {
  execFileCb('git', ['-C', cwd, ...args], { encoding: 'utf8' }, (err, stdout, stderr) => {
    if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); } else resolve({ stdout, stderr });
  });
});

// A committed git repo at `dir`, built with the real git binary — the fixture a
// remote adopt or a remote worktree needs to already exist on the system.
export async function seedRepo(dir) {
  await fs.mkdir(dir, { recursive: true });
  await git(dir, 'init', '-q');
  await git(dir, 'config', 'user.email', 'test@example.com');
  await git(dir, 'config', 'user.name', 'Test');
  await fs.writeFile(path.join(dir, 'README.md'), '# fixture\n');
  await git(dir, 'add', '-A');
  await git(dir, 'commit', '-q', '-m', 'initial');
  return dir;
}

// Every path under `dir`, with its bytes — the "byte-identical" comparison D11
// needs, taken before and after a delete.
export async function snapshotTree(dir) {
  const out = new Map();
  async function walk(rel) {
    const abs = path.join(dir, rel);
    for (const e of await fs.readdir(abs, { withFileTypes: true })) {
      const r = path.join(rel, e.name);
      if (e.isDirectory()) { out.set(r + '/', null); await walk(r); }
      else out.set(r, await fs.readFile(path.join(dir, r)).catch(() => null));
    }
  }
  await walk('');
  return out;
}

export function assertTreeUnchanged(assert, before, after, msg) {
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort(), `${msg} (entries)`);
  for (const [k, v] of before) {
    const b = after.get(k);
    if (v === null) { assert.equal(b, null, `${msg} (${k} kind)`); continue; }
    assert.ok(b && Buffer.compare(v, b) === 0, `${msg} (${k} bytes)`);
  }
}

// A System whose `git` spells absolute paths in a form cc does not hold
// (`Z:/…` where cc holds `/…`), while relative answers (`../../`, `.git`, an
// empty line) pass through. Wraps `exec` on the live handle's prototype and
// applies only to `rev-parse` and `worktree list` on system `sysId`, so a
// provider-backed local system is untouched. ASSUMES A POSIX TEST HOST: the
// rewritten `Z:/…` is what `requireAbsolute` rejects there.
//
// `ignorePathFormat` drops `--path-format=relative` before the real git runs,
// simulating a git that answers an absolute path anyway.
export async function withForeignGitSpelling(sysId, body, { ignorePathFormat = false } = {}) {
  const { liveSystemProto } = await import('./systemHandle.mjs');
  const { systemById } = await import('../src/systems/registry.ts');
  const proto = liveSystemProto(await systemById(sysId, null, 'test'));
  const orig = proto.exec;
  proto.exec = async function (spec, opts) {
    let argv = spec?.argv ?? [];
    const isGit = argv[0] === 'git' || path.basename(String(argv[0])) === 'git';
    const wanted = isGit && this.id === sysId
      && (argv.includes('rev-parse') || (argv.includes('worktree') && argv.includes('list')));
    if (!wanted) return orig.call(this, spec, opts);
    if (ignorePathFormat) argv = argv.filter(a => a !== '--path-format=relative');
    const r = await orig.call(this, { ...spec, argv }, opts);
    const rewrite = (s) => String(s ?? '').split('\n')
      .map(l => l.startsWith('/') ? `Z:${l}` : l.startsWith('worktree /') ? `worktree Z:${l.slice('worktree '.length)}` : l)
      .join('\n');
    return { ...r, stdout: rewrite(r.stdout), output: rewrite(r.output) };
  };
  try { return await body(); } finally { proto.exec = orig; }
}
