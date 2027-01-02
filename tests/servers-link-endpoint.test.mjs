// Where a portal takes links (src/servers/links.ts): who is let in, every
// refusal and its order, one link per server on the list, and what ends one.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { bootServer, waitFor } from './helpers.mjs';
import { startFakeOtherCc } from './fakeOtherCc.mjs';
import { dialLink, startNetwork } from './linkRig.mjs';
import { bootPortal, FAST } from './serversRig.mjs';
import { BOOT_ID } from '../src/bootId.ts';
import { addDialInServer, listServers, removeServer, renewServerKey, setCcName, updateServer } from '../src/servers/store.ts';

// A check that does not time out under load.
const TIMING = { ...FAST, probeTimeoutMs: 5000 };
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

test('a wrong or missing key is refused, also with another protocol', async () => {
  const old = key;
  key = await renewServerKey(id);
  for (const bad of [undefined, '', old, `${key}a`, listServers()[0].keyHash]) await refused(403, 'LINK_KEY_REFUSED', { key: bad });
  await refused(403, 'LINK_KEY_REFUSED', { key: old, protocol: 'cc-link.99' });
});

test('the portal itself is told so, also with a key no server has', async () => {
  for (const unknown of [undefined, `${key}a`]) await refused(409, 'LINK_IS_SELF', { key: unknown, bootId: BOOT_ID });
});

test('the portal itself is refused as itself, and another protocol as such, also while a link is open', async () => {
  const link = await linked();
  await refused(409, 'LINK_IS_SELF', { bootId: BOOT_ID, protocol: 'cc-link.99' });
  await refused(400, 'LINK_VERSION', { protocol: 'cc-link.99' });
  assert.ok(link.isOpen());
});

test('a newcomer with the key replaces a living link at once: what ran over the old one is cut, and its close leaves the new one alone', async () => {
  const next = await startFakeOtherCc();
  try {
    const first = await linked();
    const held = portal.serverLinks.get(id);
    const res = await fetch(`${portal.baseUrl}/servers/${id}/endless`);
    const reader = res.body.getReader();
    assert.ok((await reader.read()).value.length > 0);
    const cut = assert.rejects(async () => { while (!(await reader.read()).done) { /* more */ } }, 'cut, not ended as if complete');
    const second = await linked({ port: next.port });
    const now = portal.serverLinks.get(id);
    assert.ok(now !== null && now !== held);
    await Promise.all([first.closed, cut]);
    const before = next.requests.length;
    assert.equal((await fetch(`${portal.baseUrl}/servers/${id}/echo`)).status, 200);
    assert.ok(next.requests.slice(before).some(r => r.url === '/echo'), 'the new cc answers');
    assert.equal(portal.serverLinks.get(id), now);
    assert.ok(second.isOpen());
  } finally { await next.close(); }
});

test('a link that fell silent is replaced at once', async () => {
  const network = await startNetwork({ target: Number(new URL(portal.baseUrl).port) });
  try {
    await linked({}, network.url);
    const silent = portal.serverLinks.get(id);
    network.freeze();
    await dial();
    const now = portal.serverLinks.get(id);
    assert.ok(now !== null && now !== silent, 'by the time the newcomer is connected');
    await portal.inState(id, 'ok');
  } finally { await network.close(); }
});

test('of several that arrive at once one link is left, and the portal forwards to it', async () => {
  const all = await Promise.all(Array.from({ length: 4 }, () => dial()));
  await waitFor(() => all.filter(l => l.isOpen()).length === 1, { label: 'the others are closed' });
  await portal.inState(id, 'ok');
  assert.equal((await fetch(`${portal.baseUrl}/servers/${id}/echo`)).status, 200);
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
