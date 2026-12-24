// THE REAL DRIVER'S UNMOUNT PATH, with no sudo, no namespace and no mount:
// `createRealMountDriver` with its one command handed to an injected `output`
// that strips only the privilege prefix and runs the rest — the shipping script
// with the shipping positionals — with stub `umount` and `timeout` first on PATH.
//
// PINS (U1): each path is tried plain then lazy before the next path is
// touched, one that cannot be unmounted does not stop the others, and each
// result lands on its own path.
// PINS (U2): a result the script never reported is `failed`, and output that
// arrived before a kill is kept.
// PINS (U3): every try has its own 10 s, and the outer limit is their sum.
// PINS (U4): an empty list runs no command.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { mkdtemp } from './tmpRegistry.mjs';
import * as driverModule from '../src/systems/fuse/driver.ts';

const { createRealMountDriver } = driverModule;

// Both stubs log their argv as one NUL-terminated, tab-joined entry. `umount`
// fails plain for a path holding `busy`, and always for one holding `impossible`.
const LOG_ARGV = 'log() { printf "%s" "$1" >> "$STUB_LOG"; shift; for a; do printf "\\t%s" "$a" >> "$STUB_LOG"; done; printf "\\0" >> "$STUB_LOG"; }';
const STUBS = {
  umount: `#!/bin/sh\n${LOG_ARGV}\nlog umount "$@"\nfor mp; do :; done
case "$mp" in *impossible*) exit 32;; *busy*) [ "$1" = -l ] || exit 32;; esac\n`,
  timeout: `#!/bin/sh\n${LOG_ARGV}\nlog timeout "$@"\nshift\nexec "$@"\n`,
};

async function localOutput() {
  const dir = await mkdtemp('cc-driver-umount-');
  const log = path.join(dir, 'log');
  await fs.writeFile(log, '');
  for (const [name, text] of Object.entries(STUBS)) await fs.writeFile(path.join(dir, name), text, { mode: 0o755 });
  const limits = [];
  return {
    limits,
    entries: async () => (await fs.readFile(log, 'utf8')).split('\0').filter(Boolean).map(e => e.split('\t')),
    output: (cmd, args, timeoutMs) => {
      assert.deepEqual([cmd, ...args.slice(0, 4)], ['sudo', '-n', 'nsenter', '--mount=/proc/4242/ns/mnt', '--']);
      limits.push(timeoutMs);
      return new Promise((resolve, reject) => {
        execFile(args[4], args.slice(5), { env: { PATH: `${dir}:${process.env.PATH}`, STUB_LOG: log } },
          (err, stdout) => (err ? reject(err) : resolve(stdout)));
      });
    },
  };
}

const PATHS = ['/r/a b\nc', '/r/busy', '/r/impossible', '/r/last'];

describe('the real driver\'s unmount', () => {
  test('each path gets plain then lazy before the next, and its own result', async () => {
    const seam = await localOutput();
    const results = await createRealMountDriver({ output: seam.output }).umountIn(4242, PATHS);
    assert.deepEqual(results, ['plain', 'lazy', 'failed', 'plain']);
    assert.deepEqual((await seam.entries()).filter(e => e[0] === 'umount').map(e => e.slice(1)), [
      [PATHS[0]],
      [PATHS[1]], ['-l', PATHS[1]],
      [PATHS[2]], ['-l', PATHS[2]],
      [PATHS[3]],
    ]);
  });

  test('a path with no reported result is failed', async (t) => {
    const rows = [
      ['cut off after one line', 'plain\n', ['plain', 'failed', 'failed']],
      ['cut off inside a line', 'plain\nla', ['plain', 'failed', 'failed']],
      ['no output at all', '', ['failed', 'failed', 'failed']],
    ];
    for (const [name, out, expected] of rows) {
      await t.test(name, async () => {
        const driver = createRealMountDriver({ output: async () => out });
        assert.deepEqual(await driver.umountIn(4242, ['/a', '/b', '/c']), expected);
      });
    }
  });

  test('the shipping runner keeps what arrived before a failure, a timeout or no start', async (t) => {
    const { capture } = driverModule;
    await t.test('non-zero exit', async () => assert.equal(await capture('/bin/sh', ['-c', 'echo plain; exit 1'], 5000), 'plain\n'));
    await t.test('timed out', async () => assert.equal(await capture('/bin/sh', ['-c', 'echo plain; exec sleep 30'], 500), 'plain\n'));
    await t.test('could not be started', async () => assert.equal(await capture('/nonexistent/cc-no-such-binary', [], 5000), ''));
  });

  test('every try runs under its own 10 s, and the outer limit is their sum', async () => {
    const seam = await localOutput();
    await createRealMountDriver({ output: seam.output }).umountIn(4242, PATHS);
    const entries = await seam.entries();
    const tries = entries.filter(e => e[0] === 'umount');
    assert.deepEqual(entries.filter(e => e[0] === 'timeout'), tries.map(e => ['timeout', '10', ...e]));
    assert.deepEqual(seam.limits, [PATHS.length * 2 * 10_000]);
  });

  test('an empty list runs no command', async () => {
    const seam = await localOutput();
    assert.deepEqual(await createRealMountDriver({ output: seam.output }).umountIn(4242, []), []);
    assert.deepEqual(seam.limits, []);
  });
});
