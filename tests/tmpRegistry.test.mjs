// Pins the deeper safety gates in tmpRegistry.mjs / safeStoreRoot.mjs that are
// unreachable through the normal mkdtemp()-only entry point — the registry is
// seeded directly via _forTesting to prove each check actually refuses (and
// survives) a malformed entry, not just that the happy path is unused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp, realpathSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdtempSync, cleanupAll, _forTesting } from './tmpRegistry.mjs';
import { _forTesting as storeRootTesting, ensureSafeStoreEnv } from './safeStoreRoot.mjs';

const REAL_TMP = realpathSync(os.tmpdir());
// An mkdtemp-shaped suffix of this process's own, for the entries a test must
// create by hand: a fixed name is shared with every other run on this machine.
const UNIQUE = randomBytes(3).toString('hex');

async function exists(p) {
  try { await fsp.lstat(p); return true; } catch { return false; }
}

// F2: assertVerified() must actually gate cleanupAll — not just be dead code
// that happens to always be true by the time cleanup runs.
test('cleanupAll refuses to delete anything when the safe-root invariant is not established, then resumes once it is', async () => {
  const dir = await mkdtemp('cc-f2-guard-');
  storeRootTesting.resetVerified();
  try {
    await assert.rejects(() => cleanupAll(), /safe test-run root was never established/);
    assert.equal(await exists(dir), true, 'refused cleanup must leave the registered dir untouched');
  } finally {
    ensureSafeStoreEnv(); // re-establish verified=true for the rest of this file/process
  }
  // Now that the invariant holds again, the SAME still-registered dir is removed.
  await cleanupAll();
  assert.equal(await exists(dir), false, 'cleanupAll must resume deleting once verified again');
});

test('mkdtempSync registers into the same registry and cleanupAll removes it', async () => {
  const dir = mkdtempSync('cc-sync-reg-');
  assert.equal(_forTesting.registry.has(path.resolve(dir)), true, 'the sync mint must be tracked');
  assert.equal(await exists(dir), true);
  await cleanupAll();
  assert.equal(await exists(dir), false, 'cleanupAll must remove a sync-minted dir');
  assert.equal(_forTesting.registry.has(path.resolve(dir)), false, 'the entry is dropped once removed');
});

test('mkdtemp and mkdtempSync refuse a missing or empty prefix', async () => {
  const before = _forTesting.registry.size;
  assert.throws(() => mkdtempSync(), /non-empty prefix string required/);
  assert.throws(() => mkdtempSync(''), /non-empty prefix string required/);
  await assert.rejects(() => mkdtemp(), /non-empty prefix string required/);
  await assert.rejects(() => mkdtemp(''), /non-empty prefix string required/);
  assert.equal(_forTesting.registry.size, before, 'a refused mint registers nothing');
});

// F3: validateForDeletion's direct-child / shape / symlink checks, each
// isolated so only ONE check fails per case, driven through cleanupAll so we
// also prove a bad entry never blocks cleanup of a good one alongside it.
test('validateForDeletion refuses a symlink, a non-direct-child, and a wrong-shape entry — each survives — while a good entry alongside them is still removed', async () => {
  const symlinkTarget = await mkdtemp('cc-f3-symlink-target-');
  const symlinkPath = path.join(REAL_TMP, `cc-f3-link-${UNIQUE}`);
  const shapePath = path.join(REAL_TMP, `cc-f3-shape-${UNIQUE}TOOLONG`);
  let nestOuter;
  let nestedPath;
  let goodDir;

  try {
    await fsp.symlink(symlinkTarget, symlinkPath, 'dir');

    // NOT via mkdtemp(): the outer dir must stay unregistered, or cleanupAll's
    // own legitimate (recursive) removal of it would wipe the nested entry
    // out from under this test before the nested entry's own turn comes up.
    nestOuter = await fsp.mkdtemp(path.join(REAL_TMP, 'cc-f3-nest-outer-'));
    nestedPath = path.join(nestOuter, 'cc-f3-nested-AbCdEf');
    await fsp.mkdir(nestedPath);

    await fsp.mkdir(shapePath);

    goodDir = await mkdtemp('cc-f3-good-');

    _forTesting.registry.set(symlinkPath, 'cc-f3-link-');
    _forTesting.registry.set(nestedPath, 'cc-f3-nested-');
    _forTesting.registry.set(shapePath, 'cc-f3-shape-');

    await assert.rejects(() => cleanupAll(), (err) => {
      assert.ok(err instanceof AggregateError, `expected an AggregateError, got ${err}`);
      assert.equal(err.errors.length, 3);
      assert.ok(err.errors.some((e) => /is a symlink/.test(e.message)));
      assert.ok(err.errors.some((e) => /not a direct child/.test(e.message)));
      assert.ok(err.errors.some((e) => /doesn't match the mkdtemp shape/.test(e.message)));
      return true;
    });

    assert.equal(await exists(symlinkPath), true, 'the symlink entry must survive');
    assert.equal(await exists(nestedPath), true, 'the non-direct-child entry must survive');
    assert.equal(await exists(shapePath), true, 'the wrong-shape entry must survive');
    assert.equal(await exists(goodDir), false, 'a good entry alongside bad ones must still be removed');
  } finally {
    // Refused entries stay registered (see cleanupAll) so the exit backstop
    // can still retry them — this test owns removing both the malformed
    // artifacts it created directly AND their now-stale registry entries.
    _forTesting.registry.delete(symlinkPath);
    if (nestedPath) _forTesting.registry.delete(nestedPath);
    _forTesting.registry.delete(shapePath);
    await fsp.rm(symlinkPath, { force: true });
    await fsp.rm(symlinkTarget, { recursive: true, force: true });
    if (nestOuter) await fsp.rm(nestOuter, { recursive: true, force: true });
    await fsp.rm(shapePath, { recursive: true, force: true });
  }
});

// The one software path a validation refusal doesn't cover: rmrf() itself
// rejecting (EBUSY/EACCES under contention) on an entry that PASSED
// validation. That entry must stay in the registry — recoverable by the
// exit backstop — rather than vanishing into an already-cleared map, and a
// good entry alongside it must still be removed in the same pass.
test('an rmrf failure leaves its entry registered for the backstop, without blocking a good entry alongside it', async () => {
  const busyDir = await mkdtemp('cc-f5-busy-');
  await fsp.mkdir(path.join(busyDir, 'child'));
  await fsp.chmod(busyDir, 0o000); // deny read+execute on busyDir itself — fs.rm can't readdir it to remove the child

  const goodDir = await mkdtemp('cc-f5-good-');

  try {
    await assert.rejects(() => cleanupAll(), (err) => {
      assert.ok(err instanceof AggregateError, `expected an AggregateError, got ${err}`);
      assert.equal(err.errors.length, 1);
      assert.match(err.errors[0].message, /EACCES|EPERM/);
      return true;
    });

    assert.equal(await exists(busyDir), true, 'a failed rmrf must leave the dir on disk');
    assert.ok(
      _forTesting.registry.has(path.resolve(busyDir)),
      'a failed rmrf must leave the entry in the registry for the backstop to retry',
    );
    assert.equal(await exists(goodDir), false, 'a good entry alongside an rmrf failure must still be removed');
  } finally {
    await fsp.chmod(busyDir, 0o700);
    _forTesting.registry.delete(path.resolve(busyDir));
    await fsp.rm(busyDir, { recursive: true, force: true });
  }
});

// F3 (direct): validateForDeletion itself, not just through cleanupAll's
// aggregation, so the exact refusal reason for each malformed shape is pinned
// independently of how cleanupAll happens to report it.
test('validateForDeletion throws a specific, distinguishable reason per malformed entry', async () => {
  const symlinkTarget = await mkdtemp('cc-f3b-symlink-target-');
  const symlinkPath = path.join(REAL_TMP, `cc-f3b-link-${UNIQUE}`);
  const shapePath = path.join(REAL_TMP, `cc-f3b-shape-${UNIQUE}TOOLONG`);
  let nestOuter;
  let nestedPath;

  try {
    await fsp.symlink(symlinkTarget, symlinkPath, 'dir');

    nestOuter = await fsp.mkdtemp(path.join(REAL_TMP, 'cc-f3b-nest-outer-')); // unregistered — see note above
    nestedPath = path.join(nestOuter, 'cc-f3b-nested-Zz9Yy8');
    await fsp.mkdir(nestedPath);

    await fsp.mkdir(shapePath);

    assert.throws(
      () => _forTesting.validateForDeletion(symlinkPath, 'cc-f3b-link-'),
      /is a symlink/,
    );
    assert.throws(
      () => _forTesting.validateForDeletion(nestedPath, 'cc-f3b-nested-'),
      /not a direct child/,
    );
    assert.throws(
      () => _forTesting.validateForDeletion(shapePath, 'cc-f3b-shape-'),
      /doesn't match the mkdtemp shape/,
    );
  } finally {
    await fsp.rm(symlinkPath, { force: true });
    await fsp.rm(symlinkTarget, { recursive: true, force: true });
    if (nestOuter) await fsp.rm(nestOuter, { recursive: true, force: true });
    await fsp.rm(shapePath, { recursive: true, force: true });
  }
});
