// The `fileOp` mark (docs/systems-protocol.md §5), measured on the wire: cc's
// own short file commands carry it and nothing else does. No result can show
// this — an unaware provider answers the same either way.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProviderSystem } from '../src/systems/providerSystem.ts';
import { mkdtemp } from './tmpRegistry.mjs';
import { rmrf } from './rmrf.mjs';

const RECORDER = fileURLToPath(new URL('./fixtures/recordingProvider.mjs', import.meta.url));

// PINS: every derived command but `removeTree` carries `fileOp: true`; the
// health check, `removeTree` and every command of a caller's carry no such field.
test('cc marks its own short file commands, and nothing else', async () => {
  const dir = await fs.realpath(await mkdtemp('cc-fileop-'));
  const record = path.join(dir, 'wire.ndjson');
  // `--no-list-entries` so that `lstat`, `readDir` and `readDirs` are commands;
  // `--remote` because only a bound handle runs the health check; `--pty-fake`
  // so the terminal's frame is recorded without a terminal to open.
  const sys = new ProviderSystem({
    id: 'ref', remoteId: 'a',
    launch: { argv: ['node', RECORDER, '--record', record, '--pty-fake', 'epty', '--no-list-entries', '--remote', 'a=/'] },
  });
  try {
    const sent = async () => (await fs.readFile(record, 'utf8').catch(() => '')).split('\n')
      .filter(Boolean).map((l) => JSON.parse(l)).filter((f) => f.type === 'exec');
    // The `exec` frames one operation put on the wire, at least one of them.
    const framesOf = async (name, op) => {
      const before = (await sent()).length;
      await op();
      const frames = (await sent()).slice(before);
      assert.ok(frames.length > 0, `${name}: no exec frame was seen`);
      return frames;
    };
    const f = path.join(dir, 'f');
    await fs.writeFile(f, 'x');
    await fs.symlink('f', path.join(dir, 'l'));

    const marked = {
      stat: () => sys.stat(f),
      lstat: () => sys.lstat(f),
      readDir: () => sys.readDir(dir),
      readDirs: () => sys.readDirs([{ path: dir }]),
      readlink: () => sys.readlink(path.join(dir, 'l')),
      symlink: () => sys.symlink('f', path.join(dir, 'l2')),
      removeEntry: () => sys.removeEntry(path.join(dir, 'l2')),
      realpath: () => sys.realpath(f),
      mkdir: () => sys.mkdir(path.join(dir, 'd')),
      chmod: () => sys.chmod(f, 0o600),
      unlink: () => sys.unlink(f),
    };
    const unmarked = {
      'health check': () => sys.assertRemoteKnown(),
      removeTree: () => sys.removeTree(path.join(dir, 'd')),
      exec: () => sys.exec({ argv: ['true'] }, { cwd: dir }),
      execOneShot: () => sys.execOneShot({ argv: ['true'] }, { cwd: dir }),
      shell: () => sys.shell({ cwd: dir }).run('true'),
      terminal: () => assert.rejects(
        () => sys.openTerminal({ cwd: dir, cols: 80, rows: 24, term: 'xterm' }, { onData() {}, onExit() {} }),
        { code: 'EPTY' }),
    };
    // The health check goes first: it runs once per connection.
    for (const [name, op] of Object.entries(unmarked)) {
      for (const frame of await framesOf(name, op)) {
        assert.equal('fileOp' in frame, false, `${name} is not marked: ${JSON.stringify(frame)}`);
      }
    }
    for (const [name, op] of Object.entries(marked)) {
      for (const frame of await framesOf(name, op)) {
        assert.equal(frame.fileOp, true, `${name} is marked: ${JSON.stringify(frame)}`);
      }
    }
  } finally {
    sys.dispose();
    await rmrf(dir);
  }
});
