// ONE PASS OF THE /proc SCAN, run exactly as it ships — `scanPassArgs` under
// this node, as its own process — against a fixture directory standing in for
// /proc, with no sudo.
//
// PINS (S1): the stat fields are counted from the LAST ')', so no process name
// can hide its process or shift its start time.
// PINS (S2): each field fails on its own: an unreadable one is empty, and costs
// neither the row's other fields nor the neighbouring rows.
// PINS (S3): the two identities are read from whole NUL-separated `environ`
// entries, and no value can forge a field or a row.
// PINS (S4): a pass that cannot list its proc root exits non-zero, printing nothing.
// PINS (S5): a pass over the real /proc enumerates itself with no external command.
// PINS (S6): NODE_OPTIONS in cc's own environment reaches neither uid pass.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { mkdtemp } from './tmpRegistry.mjs';
import * as procScan from '../src/systems/fuse/procScan.ts';

const { parseScan, passEnumerated, realProcScan } = procScan;

function pass(proc, env = process.env) {
  return new Promise((resolve) => {
    execFile(process.execPath, procScan.scanPassArgs(proc), { env },
      (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
}

// `/proc/<pid>/stat` with `starttime` as field 22.
const stat = (pid, comm, starttime) =>
  `${pid} (${comm}) S ${Array.from({ length: 18 }, (_, i) => i).join(' ')} ${starttime} 0 0\n`;

// `procs` maps pid → { comm, start, ns, environ }; an absent key is an absent file.
async function fixture(procs) {
  const root = await mkdtemp('cc-proc-scan-');
  for (const [pid, p] of Object.entries(procs)) {
    await fs.mkdir(path.join(root, pid, 'ns'), { recursive: true });
    if (p.start) await fs.writeFile(path.join(root, pid, 'stat'), stat(pid, p.comm ?? 'sh', p.start));
    if (p.ns) await fs.symlink(p.ns, path.join(root, pid, 'ns', 'mnt'));
    if (p.environ !== undefined) await fs.writeFile(path.join(root, pid, 'environ'), p.environ);
  }
  return root;
}

const environ = (id, rundir) => `PATH=/bin\0CC_FUSE_INSTANCE_ID=${id}\0CC_FUSE_RUNDIR=${rundir}\0`;

async function rowsOf(procs) {
  const { code, stdout, stderr } = await pass(await fixture(procs));
  assert.equal(code, 0, stderr);
  return parseScan(stdout);
}

describe('one pass of the /proc scan', () => {
  test('a process name holding newlines, spaces and parentheses hides nothing', async () => {
    assert.deepEqual(await rowsOf({
      100: { comm: 'a) S 1\n2 (b) c', start: '5001', ns: 'mnt:[1]', environ: environ('i', '/run/i') },
    }), [{ pid: 100, starttime: '5001', nsMnt: 'mnt:[1]', instanceId: 'i', rundir: '/run/i' }]);
  });

  test('a pid with no stat is skipped and its neighbours are not', async () => {
    const rows = await rowsOf({ 100: { start: '1', ns: 'mnt:[1]' }, 101: { ns: 'mnt:[1]' }, 102: { start: '3', ns: 'mnt:[1]' } });
    assert.deepEqual(rows.map(r => r.pid), [100, 102]);
  });

  test('an unreadable namespace link leaves the other fields', async () => {
    assert.deepEqual(await rowsOf({ 100: { start: '1', environ: environ('i', '/run/i') } }),
      [{ pid: 100, starttime: '1', nsMnt: '', instanceId: 'i', rundir: '/run/i' }]);
  });

  test('an unreadable environ leaves the other fields', {
    skip: process.getuid?.() === 0 && 'root bypasses DAC, so 0000 constrains nothing',
  }, async () => {
    const root = await fixture({ 100: { start: '1', ns: 'mnt:[1]', environ: environ('i', '/run/i') } });
    await fs.chmod(path.join(root, '100', 'environ'), 0o000);
    const { code, stdout, stderr } = await pass(root);
    assert.equal(code, 0, stderr);
    assert.deepEqual(parseScan(stdout), [{ pid: 100, starttime: '1', nsMnt: 'mnt:[1]', instanceId: '', rundir: '' }]);
  });

  test('a run directory is read only from its own environ entry', async () => {
    const [row] = await rowsOf({
      100: { start: '1', ns: 'mnt:[1]', environ: 'OTHER=x\nCC_FUSE_RUNDIR=/x\0CC_FUSE_INSTANCE_ID=i\0' },
    });
    assert.equal(row.rundir, '');
    assert.equal(row.instanceId, 'i');
  });

  test('invalid UTF-8 in another variable is harmless', async () => {
    const [row] = await rowsOf({
      100: { start: '1', environ: Buffer.concat([Buffer.from('BAD='), Buffer.from([0xff, 0xc3, 0x00]), Buffer.from(environ('i', '/run/i'))]) },
    });
    assert.deepEqual([row.instanceId, row.rundir], ['i', '/run/i']);
  });

  test('an identity value holding a tab or newline comes back empty and forges no row', async () => {
    assert.deepEqual(await rowsOf({
      100: { start: '1', ns: 'mnt:[1]', environ: environ('i\n999\t9\tmnt:[1]\ti\t/run/i', '/run/a\tb') },
    }), [{ pid: 100, starttime: '1', nsMnt: 'mnt:[1]', instanceId: '', rundir: '' }]);
  });

  // Newline alone, one field at a time. Unscrubbed, the first row would split into
  // a second one that parses: pid 999 with the run directory as its start time.
  test('an identity value holding only a newline comes back empty and forges no row', async (t) => {
    const base = { pid: 100, starttime: '1', nsMnt: 'mnt:[1]' };
    for (const [name, id, rundir, expected] of [
      ['instance id', 'i\n999', '/run/i', { ...base, instanceId: '', rundir: '/run/i' }],
      ['run directory', 'i', '/run/i\n999', { ...base, instanceId: 'i', rundir: '' }],
    ]) {
      await t.test(name, async () => {
        assert.deepEqual(await rowsOf({ 100: { start: '1', ns: 'mnt:[1]', environ: environ(id, rundir) } }), [expected]);
      });
    }
  });

  test('a longer variable name that starts the same way supplies no field', async (t) => {
    const decoys = 'CC_FUSE_INSTANCE_ID_X=evil\0CC_FUSE_RUNDIR_X=/evil\0';
    for (const [name, env, expected] of [
      ['alone', decoys, ['', '']],
      ['ahead of the real entries', decoys + environ('i', '/run/i'), ['i', '/run/i']],
    ]) {
      await t.test(name, async () => {
        const [row] = await rowsOf({ 100: { start: '1', environ: env } });
        assert.deepEqual([row.instanceId, row.rundir], expected);
      });
    }
  });

  test('a proc root that cannot be listed exits non-zero with no output', async () => {
    const { code, stdout } = await pass(path.join(await mkdtemp('cc-proc-scan-'), 'absent'));
    assert.notEqual(code, 0);
    assert.equal(stdout, '');
  });

  test('a pass over the real /proc enumerates itself with nothing on PATH', async () => {
    const { stdout, stderr } = await pass(undefined, { PATH: '/nonexistent' });
    assert.equal(passEnumerated(stdout), true, stderr);
  });
});

describe('the shipping scan under a hostile NODE_OPTIONS', () => {
  const FORGED = '999999999\t1\tmnt:[forged]\t\t';
  for (const [name, preload] of [
    ['a preload that throws', 'throw new Error("hostile preload");'],
    ['a preload that prints a row', `console.log(${JSON.stringify(FORGED)});`],
  ]) {
    test(`${name} reaches neither pass`, async () => {
      const dir = await mkdtemp('cc-proc-scan-');
      await fs.writeFile(path.join(dir, 'preload.cjs'), preload);
      // Stands in for `sudo -n <cmd…>` and passes its whole environment on, so
      // the privileged pass is not spared by a sudoers env_reset.
      await fs.writeFile(path.join(dir, 'sudo'), '#!/bin/sh\nshift\nexec "$@"\n', { mode: 0o755 });
      const saved = { PATH: process.env.PATH, NODE_OPTIONS: process.env.NODE_OPTIONS };
      let result;
      try {
        process.env.PATH = `${dir}:${saved.PATH}`;
        process.env.NODE_OPTIONS = `--require ${path.join(dir, 'preload.cjs')}`;
        result = await realProcScan();
      } finally {
        for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      assert.equal(result.ok, true);
      assert.equal(result.raw.includes(FORGED), false, 'the preload wrote into the row stream');
    });
  }
});
