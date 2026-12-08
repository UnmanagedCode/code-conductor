// `readDirs` on the wire: what only the derivation has — its byte fence and its
// parser's refusals. What both implementations answer is compared in
// tests/systems-provider-parity.test.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { READ_DIRS_MAX_BYTES, parseReadDirs } from '../src/systems/providerSystem.ts';
import { READ_DIRS_MAX_ENTRIES } from '../src/systems/system.ts';
import { makeProviderSystem } from './referenceProviderHarness.mjs';
import { mkdtemp } from './tmpRegistry.mjs';
import { rmrf } from './rmrf.mjs';

// PINS: a `readDirs` whose output would pass READ_DIRS_MAX_BYTES fails EFBIG as
// a whole, rather than accumulating in cc or answering with a clipped listing.
// The fixture is symlinks with long targets, under the entry fence, so it is
// the byte fence and not the entry fence that answers.
test('a readDirs past the byte fence fails EFBIG as a whole', async () => {
  const dir = await fs.realpath(await mkdtemp('cc-readdirs-fence-'));
  const sys = makeProviderSystem([]);
  try {
    // TWO directories, each under READ_DIRS_MAX_ENTRIES, together past the
    // byte fence — so neither is answered `over-fence` and the bytes are what
    // the call is refused on.
    const target = 'x'.repeat(4000);
    const perDir = Math.ceil(READ_DIRS_MAX_BYTES / target.length / 2) + 1;
    assert.ok(perDir < READ_DIRS_MAX_ENTRIES, 'the fixture would trip the entry fence instead');
    for (const sub of ['a', 'b']) {
      await fs.mkdir(path.join(dir, sub));
      await Promise.all(Array.from({ length: perDir }, (_, n) => fs.symlink(target, path.join(dir, sub, `l${n}`))));
    }
    await assert.rejects(() => sys.readDirs([{ path: path.join(dir, 'a') }, { path: path.join(dir, 'b') }]),
      { code: 'EFBIG' });
    // The control: the same call under the fence answers.
    const small = await fs.realpath(await mkdtemp('cc-readdirs-small-'));
    try {
      await fs.symlink(target, path.join(small, 'one'));
      const [r] = await sys.readDirs([{ path: small }]);
      assert.equal(r.status, 'ok');
      assert.equal(r.entries[0].target, target);
    } finally { await rmrf(small); }
  } finally { sys.dispose(); await rmrf(dir); }
});

// PINS: the parser refuses output it cannot attribute — a record past the last
// request, a missing request marker, a truncated entry — as EUNKNOWN, never a
// result that silently drops or invents an entry.
test('parseReadDirs refuses output it cannot attribute to the requests', () => {
  const reqs = [{ path: '/a' }];
  const what = 'readDirs test';
  const ok = 'd\t755\t4096\t1.0\0\0a\0#s0\0\0#l0\0\0';
  assert.equal(parseReadDirs(`#r\0${ok}`, reqs, what)[0].status, 'ok');
  for (const [label, out] of [
    ['a trailing record', `#r\0${ok}extra\0`],
    ['no request marker', ok],
    ['a truncated entry', '#r\0d\t755\t4096\t1.0\0\0'],
    ['a second request the caller never made', `#r\0${ok}#r\0#s1\0x\0`],
  ]) {
    assert.throws(() => parseReadDirs(out, reqs, what), { code: 'EUNKNOWN' }, label);
  }
});
