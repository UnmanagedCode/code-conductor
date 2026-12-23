// Steering the environment a System's commands run in, from a test.
//
// `LocalSystem`'s exec reads `process.env` live. A provider keeps the
// environment it was spawned with and no exec frame carries one, so under
// `npm run gate:systems`, where `localSystem()` is a `ProviderSystem`, a
// `process.env` change reaches its commands only through a respawn. A test that
// skips that step asserts against a stub, shim or knob nothing ever ran with —
// loudly where it expects an effect, vacuously where it expects none.

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { localSystem } from '../src/systems/registry.ts';
import { ProviderSystem } from '../src/systems/providerSystem.ts';
import { waitFor } from './poll.mjs';
import { mkdtemp } from './tmpRegistry.mjs';

// Kill the provider from the far side (an exec is the reference provider's
// direct child, so `$PPID` is the provider) and the next operation spawns it
// with the current `process.env`. `/bin/sh` by path, because the PATH being left
// may hold no shell. The exec's own result is the transport failure and is not
// asserted on; the wait is on cc observing the death, never on the pid.
async function respawnProvider() {
  const sys = localSystem();
  if (!(sys instanceof ProviderSystem)) return;
  await sys.exec({ argv: ['/bin/sh', '-c', 'kill -9 $PPID'] }, { cwd: '/', stdin: 'ignore' });
  await waitFor(() => sys.handshake === null);
}

function assign(vars) {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

// Run `fn` with `vars` set (`undefined` unsets) for this process AND for the
// commands `localSystem()` runs, whichever System that is. PATH must keep what
// the provider itself needs (`node`, and the coreutils its derived operations
// run): prepend to it, or use `pathWithout`.
export async function withSystemEnv(vars, fn) {
  const prev = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
  let bodyFailed = false, bodyErr;
  try {
    assign(vars);
    await respawnProvider();
    for (const [k, v] of Object.entries(vars)) {
      const r = await localSystem().exec({ argv: ['printenv', k] }, { cwd: '/' });
      assert.equal(r.spawnError, null, `premise: could not ask the System for ${k}`);
      assert.equal(r.stdout, v === undefined ? '' : `${v}\n`, `premise: ${k} must reach the commands the System runs`);
    }
    return await fn();
  } catch (e) {
    bodyFailed = true;
    bodyErr = e;
    throw e;
  } finally {
    assign(prev);
    // The body's failure stays the reported one, with a failed respawn riding
    // along as its cause; the respawn's error is thrown itself only when the
    // body passed.
    try { await respawnProvider(); }
    catch (respawnErr) {
      if (!bodyFailed) throw respawnErr;
      if (bodyErr instanceof Error && bodyErr.cause === undefined) bodyErr.cause = respawnErr;
    }
  }
}

// The current PATH without `cmd` and with everything else still on it, whether
// or not this machine has `cmd` installed. A directory holding one is replaced,
// in place, by a scratch directory of links to its other entries: dropping the
// directory would take unrelated commands along, and a refusal would then be
// about one of those instead of about `cmd`.
export async function pathWithout(cmd) {
  const dirs = [];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    if (!(await fs.access(path.join(dir, cmd)).then(() => true, () => false))) { dirs.push(dir); continue; }
    const links = await mkdtemp('cc-path-without-');
    for (const name of await fs.readdir(dir))
      if (name !== cmd) await fs.symlink(path.join(dir, name), path.join(links, name));
    dirs.push(links);
  }
  return dirs.join(path.delimiter);
}
