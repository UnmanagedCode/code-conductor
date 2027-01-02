// The dialling end over https (src/servers/uplink.ts openChecked): whoever
// answers gets full control of this cc, so nothing is sent to one whose
// certificate neither the system trusts nor the user accepted.
//
// The certificates of fixtures/certs are valid from 1970 to 9999, for 127.0.0.1.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import tls from 'node:tls';
import { freshProjectsRoot, rmrf, waitFor } from './helpers.mjs';
import { startFakePortal } from './linkRig.mjs';
import { createServerUplink } from '../src/servers/uplink.ts';
import { acceptCertificate, readUplink, setUplink, _resetUplinkCacheForTest } from '../src/servers/uplinkStore.ts';
import { SERVER_TIMING } from '../src/servers/timing.ts';

const pem = (name) => readFileSync(new URL(`./fixtures/certs/${name}`, import.meta.url), 'utf8');
const pair = (n) => ({ key: pem(`front-${n}.key`), cert: pem(`front-${n}.crt`) });
const ONE = pair('one');
const TWO = pair('two');
const printOf = ({ cert }) => new X509Certificate(cert).fingerprint256;
const KEY = `cck_${'k'.repeat(43)}`;

let home, uplink, portal;
const systemTrust = tls.getCACertificates('default');
beforeEach(async () => {
  ({ home } = await freshProjectsRoot());
  _resetUplinkCacheForTest();
  portal = await startFakePortal({ tls: ONE });
});
afterEach(async () => {
  uplink?.stop();
  uplink = null;
  tls.setDefaultCACertificates(systemTrust);
  await portal.close();
  _resetUplinkCacheForTest();
  await rmrf(home);
});

function begin(timing = {}) {
  uplink = createServerUplink({ own: () => ({ address: '127.0.0.1', port: 9, family: 'IPv4' }), timing: { ...SERVER_TIMING, retryMs: 20, uplinkRefusedRetryMs: 20, ...timing }, log: { log() {} } });
  uplink.start();
}
const status = () => uplink.row().status;
const inState = (state) => waitFor(() => status().state === state && status(), { label: `the uplink is ${state}` });
/** Several attempts later. */
const attempts = async (n) => { const from = portal.accepted; await waitFor(() => portal.accepted >= from + n, { label: `${n} more attempts` }); };

// Invariant: the other side sees a connection and no request, neither the upgrade with the key nor a health read.
test('a certificate nobody vouches for stops every attempt before a byte of a request, and its fingerprint is reported', async () => {
  await setUplink({ url: portal.url, key: KEY, login: { user: 'me', password: 'pw' } });
  begin();
  const seen = await inState('certificate');
  assert.equal(seen.fingerprint, printOf(ONE));
  assert.ok(seen.detail);
  await attempts(3);
  assert.deepEqual(portal.seen, []);
});

test('accepted, it connects; another certificate in its place stops it again with nothing sent, until that one is accepted', async () => {
  await setUplink({ url: portal.url, key: KEY });
  begin();
  await acceptCertificate((await inState('certificate')).fingerprint);
  uplink.sync();
  await inState('connected');
  assert.deepEqual([status().fingerprint, uplink.row().certificate], [null, printOf(ONE)]);
  const sent = portal.seen.length;
  portal.setCertificate(TWO);
  portal.links[0].ws.terminate();
  assert.equal((await inState('certificate')).fingerprint, printOf(TWO));
  await attempts(3);
  assert.equal(portal.seen.length, sent);
  await acceptCertificate(printOf(TWO));
  uplink.sync();
  await inState('connected');
});

test('another fingerprint than the one it has does not let it pass', async () => {
  await setUplink({ url: portal.url, key: KEY });
  await acceptCertificate(printOf(TWO));
  begin();
  await inState('certificate');
  await attempts(2);
  assert.deepEqual(portal.seen, []);
});

test('the health read after a failed upgrade checks the certificate too', async () => {
  await setUplink({ url: portal.url, key: KEY });
  await acceptCertificate(printOf(ONE));
  // The front changes hands between the two requests.
  portal.upgrade = 'drop';
  const upgraded = new Promise((resolve) => { const { push } = portal.seen; portal.seen.push = function (...x) { portal.setCertificate(TWO); resolve(); return push.apply(this, x); }; });
  begin({ retryMs: 3_600_000, uplinkRefusedRetryMs: 3_600_000 });
  await upgraded;
  assert.equal((await inState('certificate')).fingerprint, printOf(TWO));
  assert.deepEqual(portal.seen.map(([, url]) => url), ['/api/servers/link']);
});

test('a certificate the system trusts for that host needs no acceptance, also where another one was accepted before', async () => {
  tls.setDefaultCACertificates([...systemTrust, ONE.cert]);
  await setUplink({ url: portal.url, key: KEY });
  begin();
  await inState('connected');
  assert.equal(readUplink().certificate, null);
  await acceptCertificate(printOf(TWO));
  uplink.sync();
  await once(portal.links[0].ws, 'close');
  await inState('connected');
});

test('a trusted certificate for another host is not accepted', async () => {
  tls.setDefaultCACertificates([...systemTrust, ONE.cert]);
  await setUplink({ url: portal.url.replace('127.0.0.1', 'localhost'), key: KEY });
  begin();
  assert.match((await inState('certificate')).detail, /ALTNAME/);
  assert.deepEqual(portal.seen, []);
});
