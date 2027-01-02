// Forwarding against a REAL second cc (fixtures/otherCc.mjs), which has no
// CC_BASE_PATH: everything a browser uses works under /servers/<id>/, with the portal
// at the root and with the portal itself under a base path.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { CAN_BE_SERVER_MARKER } from '../src/webBuild.ts';
import { bootPortal, FAST } from './serversRig.mjs';
import { otherDist, startOtherCc, usableUnderItsMount } from './realCcChecks.mjs';

// A real cc on a loaded machine may take its time to answer a check.
const timing = { ...FAST, probeTimeoutMs: 5000 };
const get = (url) => fetch(url, { redirect: 'manual' });

let other, dist;
before(async () => {
  dist = await otherDist();
  other = await startOtherCc({ dist });
});
after(async () => { await other.stop(); });

for (const base of ['', '/p/q']) {
  const at = base ? `with the portal under ${base}` : 'with the portal at the root';
  test(`a real cc is usable under its mount, ${at}`, async (t) => {
    const portal = await bootPortal({ basePath: base, serverTiming: timing });
    try {
      const s = await portal.add({ url: other.url });
      await usableUnderItsMount(t, { portal, s, other, base });
      await portal.removeAll();
    } finally { await portal.close(); }
  });
}

test('the same cc on a build without the marker is outdated and not forwarded, and is again once the marker is back', async () => {
  const portal = await bootPortal({ serverTiming: timing });
  const marker = path.join(dist, CAN_BE_SERVER_MARKER);
  try {
    const s = await portal.add({ url: other.url });
    await fs.rm(marker);
    await portal.inState(s.id, 'outdated');
    const r = await get(`${s.url}/`);
    assert.deepEqual([r.status, (await r.json()).code], [502, 'SERVER_OUTDATED']);
    await fs.writeFile(marker, 'x');
    await portal.inState(s.id, 'ok');
    assert.equal((await get(`${s.url}/`)).status, 200);
    await portal.removeAll();
  } finally { await portal.close(); }
});
