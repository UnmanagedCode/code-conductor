// Where a portal takes links (src/servers/links.ts): who is let in, every
// refusal and its order, one link per server on the list, and what ends one.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { bootServer, waitFor } from './helpers.mjs';
import { startFakeOtherCc } from './fakeOtherCc.mjs';
import { dialLink, startNetwork } from './linkRig.mjs';
import { bootPortal, FAST } from './serversRig.mjs';
import { BOOT_ID } from '../src/bootId.ts';
import { addDialInServer, listServers, removeServer, renewServerKey, setCcName, updateServer } from '../src/servers/store.ts';

// A check that does not time out under load; the challenge is what these tests wait for.
const TIMING = { ...FAST, probeTimeoutMs: 5000, linkChallengeMs: 300 };
let portal, other;
const open = [];
before(async () => { portal = await bootPortal({ serverTiming: TIMING }); other = await startFakeOtherCc(); });
after(async () => { await portal.close(); await other.close(); });
let id, key;
beforeEach(async () => { ({ server: { id }, key } = await addDialInServer({ name: 'Laptop', letters: 'LA', color: 'teal' })); });
afterEach(async () => { for (const l of open.splice(0)) l.end?.destroy(); await portal.removeAll(); });

async function dial(over = {}, base = portal.baseUrl) {
  const link = await dialLink(base, { key, port: other.port, ...over });
  open.push(link);
  return link;
}
const linked = async (over, base) => {
  const link = await dial(over, base);
  assert.ok(link.ws, `expected a link, got ${JSON.stringify(link)}`);
  await portal.inState(id, 'ok');
  return link;
};
const refused = async (status, code, over, base) => {
  const { ws, status: got, body } = await dial(over, base);
  assert.deepEqual([ws, got, body?.code], [undefined, status, code]);
  assert.ok(body.error);
};

test('a cc with the key is connected, and the portal forwards to it over the link', async () => {
  const names = [];
  await setCcName('Büro');
  try {
    await linked({ onName: (n) => names.push(n) });
    const r = await fetch(`${portal.baseUrl}/servers/${id}/echo`);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).headers.host, 'localhost');
    assert.ok(names.length > 0 && names.every(n => n === 'Büro'), 'every connection says who the portal is');
    await setCcName('Desk');
    await waitFor(() => names.at(-1) === 'Desk', { label: 'the next check carries the new name' });
  } finally { await setCcName(''); }
});

test('a wrong or missing key is refused, whatever else the request holds', async () => {
  const old = key;
  key = await renewServerKey(id);
  for (const bad of [undefined, '', old, `${key}a`, listServers()[0].keyHash]) await refused(403, 'LINK_KEY_REFUSED', { key: bad });
  await refused(403, 'LINK_KEY_REFUSED', { key: old, bootId: BOOT_ID, protocol: 'cc-link.99' });
});

test('the portal itself is refused as itself, and another protocol as such, also while a link is open', async () => {
  const link = await linked();
  await refused(409, 'LINK_IS_SELF', { bootId: BOOT_ID, protocol: 'cc-link.99' });
  await refused(400, 'LINK_VERSION', { protocol: 'cc-link.99' });
  assert.ok(link.isOpen());
});

// Invariant: two ccs with one key never take turns; the first keeps the entry while it lives.
test('a second cc with the same key is refused each time it tries, and the first stays connected', async () => {
  const first = await linked();
  const before = portal.serverLinks.get(id);
  for (let i = 0; i < 4; i++) await refused(409, 'LINK_IN_USE');
  assert.ok(first.isOpen());
  assert.equal(portal.serverLinks.get(id), before);
  first.end.destroy();
  await linked();
});

test('of several that arrive at once one gets in', async () => {
  const all = await Promise.all(Array.from({ length: 4 }, () => dial()));
  assert.deepEqual(all.map(l => (l.ws ? 'open' : l.body.code)).sort(), ['LINK_IN_USE', 'LINK_IN_USE', 'LINK_IN_USE', 'open']);
});

test('a link that fell silent gives way to a new one after the challenge, and not before', async () => {
  const network = await startNetwork({ target: Number(new URL(portal.baseUrl).port) });
  try {
    await linked({}, network.url);
    const silent = portal.serverLinks.get(id);
    network.freeze();
    const began = performance.now();
    const next = await dial();
    assert.ok(next.ws);
    assert.ok(performance.now() - began >= TIMING.linkChallengeMs - 20);
    assert.notEqual(portal.serverLinks.get(id), silent);
    await portal.inState(id, 'ok');
  } finally { await network.close(); }
});

// Arrivals take turns: judged side by side, both would find the silent link gone.
test('of two that arrive together while the old link is silent one gets in, and the other is told that the entry is in use', async () => {
  const network = await startNetwork({ target: Number(new URL(portal.baseUrl).port) });
  try {
    await linked({}, network.url);
    network.freeze();
    const both = await Promise.all([dial(), dial()]);
    assert.deepEqual(both.map(l => (l.ws ? 'open' : l.body.code)).sort(), ['LINK_IN_USE', 'open']);
    await portal.inState(id, 'ok');
    assert.ok(both.find(l => l.ws).isOpen(), 'the one that got in stays');
  } finally { await network.close(); }
});

const ENTRY_CHANGES = [['gets a new key', () => renewServerKey(id)], ['is removed', () => removeServer(id)]];
for (const [what, change] of ENTRY_CHANGES) {
  test(`a newcomer that waits out the challenge is refused when the server ${what} meanwhile, and no link is left`, async () => {
    // Only the change ends this challenge, and no check makes the old link speak.
    const slow = await bootServer({ home: portal.tmpHome, keepHome: true, serverTiming: { ...TIMING, linkChallengeMs: 3_600_000, pollMs: 3_600_000 } });
    try {
      const silent = await dial({ autoPong: false }, slow.baseUrl);
      await waitFor(() => slow.serverMonitor.row(listServers().find(s => s.id === id)).status.state === 'ok');
      const asked = once(silent.ws, 'ping');
      const newcomer = refused(403, 'LINK_KEY_REFUSED', {}, slow.baseUrl);
      await asked;
      await change();
      await newcomer;
      await silent.closed;
      assert.equal(slow.serverLinks.get(id), null);
    } finally { await slow.close(); }
  });
}

test('a newcomer that leaves while the old link is tried changes nothing, and the next one is not kept waiting for it', async () => {
  // Nothing but an answer or the newcomer's leaving ends this challenge, and no check makes the old link speak.
  const slow = await bootServer({ home: portal.tmpHome, keepHome: true, serverTiming: { ...TIMING, linkChallengeMs: 3_600_000, pollMs: 3_600_000 } });
  try {
    const first = await dial({ autoPong: false }, slow.baseUrl);
    const row = () => slow.serverMonitor.row(listServers().find(s => s.id === id)).status.state;
    await waitFor(() => row() === 'ok');
    const held = slow.serverLinks.get(id);
    let asked = 0;
    first.ws.on('ping', () => { asked++; });
    const network = await startNetwork({ target: Number(new URL(slow.baseUrl).port) });
    const left = dial({}, network.url).then(() => 'answered', () => 'left');
    await waitFor(() => asked === 1);
    await network.close();
    assert.equal(await left, 'left');
    const next = dial({}, slow.baseUrl);
    await waitFor(() => asked === 2, { label: 'the next one has its turn' });
    first.ws.pong();
    assert.equal((await next).body.code, 'LINK_IN_USE');
    assert.equal(slow.serverLinks.get(id), held);
    assert.ok(first.isOpen());
  } finally { await slow.close(); }
});

test('a new key and a removal end the link at once; that cc is then told its key is refused', async () => {
  const one = await linked();
  const old = key;
  key = await renewServerKey(id);
  await one.closed;
  await refused(403, 'LINK_KEY_REFUSED', { key: old });
  const two = await linked();
  await updateServer(id, { name: 'Renamed' });
  assert.ok(two.isOpen(), 'another change of its entry leaves the link alone');
  await removeServer(id);
  await two.closed;
  await refused(403, 'LINK_KEY_REFUSED');
});

test('a new key and a removal each end a download that runs over the link', async () => {
  for (const change of [() => renewServerKey(id), () => removeServer(id)]) {
    await linked();
    const res = await fetch(`${portal.baseUrl}/servers/${id}/endless`);
    const reader = res.body.getReader();
    assert.ok((await reader.read()).value.length > 0);
    const cut = assert.rejects(async () => { while (!(await reader.read()).done) { /* more */ } }, 'cut, not ended as if complete');
    const next = await change();
    await cut;
    if (next) key = next;
  }
});

test('a headless-family portal and one that stops take no links', async () => {
  const headless = await bootServer({ home: portal.tmpHome, keepHome: true, focus: { sessionId: null }, serverTiming: TIMING });
  try { await refused(503, 'LINK_OFF', {}, headless.baseUrl); } finally { await headless.close(); }
  const link = await linked();
  portal.serverLinks.stop();
  await link.closed;
  await refused(503, 'LINK_OFF');
  portal.serverLinks.start();
  await linked();
});
