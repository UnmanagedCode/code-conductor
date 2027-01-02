// The cc this one dials (src/servers/uplinkStore.ts): `<store>/server-uplink.json`,
// its field rules and refusals, what an omitted field keeps, and when an accepted
// certificate stops counting.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { freshProjectsRoot, rmrf } from './helpers.mjs';
import { acceptCertificate, readUplink, removeUplink, setUplink, _resetUplinkCacheForTest } from '../src/servers/uplinkStore.ts';
import { orchStoreRoot } from '../src/projects.ts';

let home;
beforeEach(async () => { ({ home } = await freshProjectsRoot()); _resetUplinkCacheForTest(); });
afterEach(async () => { _resetUplinkCacheForTest(); await rmrf(home); });

const KEY = `cck_${'a'.repeat(43)}`;
const KEY2 = `cck_${'-_'.repeat(21)}Z`;
const PRINT = Array.from({ length: 32 }, () => 'AB').join(':');
const file = () => path.join(orchStoreRoot(), 'server-uplink.json');
const reload = () => { _resetUplinkCacheForTest(); return readUplink(); };
const refusal = (statusCode, code) => (e) => e.statusCode === statusCode && e.code === code;

test('it survives a reload, and removing it removes the file', async () => {
  assert.equal(readUplink(), null);
  await setUplink({ url: 'https://Work.example:443/cc/', key: KEY, login: { user: 'me', password: 'pw' } });
  const stored = { url: 'https://work.example/cc', login: { user: 'me', password: 'pw' }, key: KEY, certificate: null };
  assert.deepEqual(reload(), stored);
  await acceptCertificate(PRINT);
  assert.deepEqual(reload(), { ...stored, certificate: PRINT });
  await removeUplink();
  assert.equal(reload(), null);
  await assert.rejects(fs.access(file()));
});

test('the first one needs an address and a key; after that an omitted field keeps its value, and a null login removes it', async () => {
  await assert.rejects(setUplink({ key: KEY }), refusal(400, 'SERVER_URL_INVALID'));
  await assert.rejects(setUplink({ url: 'http://work' }), refusal(400, 'UPLINK_KEY_INVALID'));
  assert.equal(readUplink(), null);
  await setUplink({ url: 'http://work', key: KEY });
  assert.equal(readUplink().login, null);
  await setUplink({ login: { user: 'me', password: 'pw' } });
  await setUplink({ key: KEY2 });
  await setUplink({ url: 'http://work/cc' });
  assert.deepEqual(reload(), { url: 'http://work/cc', login: { user: 'me', password: 'pw' }, key: KEY2, certificate: null });
  await setUplink({ login: null });
  assert.equal(reload().login, null);
});

test('a field out of its rule is refused with its code and changes nothing; no refusal quotes a value', async () => {
  await setUplink({ url: 'http://work', key: KEY });
  const before = readUplink();
  const cases = [
    ['SERVER_URL_INVALID', { url: 'ftp://work' }], ['SERVER_URL_INVALID', { url: 'http://zaphod:hunter2@work' }], ['SERVER_URL_INVALID', { url: null }],
    ['SERVER_LOGIN_INVALID', { login: { user: 'zaphod:', password: 'hunter2' } }],
    ['UPLINK_KEY_INVALID', { key: '' }], ['UPLINK_KEY_INVALID', { key: null }], ['UPLINK_KEY_INVALID', { key: 'hunter2' }], ['UPLINK_KEY_INVALID', { key: `${KEY}a` }],
  ];
  for (const [code, input] of cases) {
    await assert.rejects(setUplink(input), (e) => refusal(400, code)(e) && !/hunter2|zaphod/.test(e.message), JSON.stringify(input));
  }
  assert.deepEqual(reload(), before);
});

test('an accepted certificate counts for its origin: another path keeps it, another scheme, host or port drops it', async () => {
  await assert.rejects(acceptCertificate(PRINT), refusal(404, 'UPLINK_NOT_SET'));
  await setUplink({ url: 'https://work/cc', key: KEY });
  for (const bad of [undefined, '', 'AB', PRINT.toLowerCase(), `${PRINT}:AB`]) await assert.rejects(acceptCertificate(bad), refusal(400, 'UPLINK_FINGERPRINT_INVALID'));
  for (const [url, kept] of [['https://work/other', true], ['https://work:444/other', false], ['https://elsewhere:444/other', false], ['http://elsewhere:444/other', false]]) {
    await acceptCertificate(PRINT);
    await setUplink({ url });
    assert.equal(reload().certificate, kept ? PRINT : null, url);
  }
});

test('a file that is not an uplink is moved aside', async () => {
  await fs.mkdir(orchStoreRoot(), { recursive: true });
  for (const [i, bad] of [{ version: 1 }, { version: 1, url: 'nope', login: null, key: KEY, certificate: null }, { version: 1, url: 'http://work', login: null, key: KEY, certificate: 'x' }].entries()) {
    await fs.writeFile(file(), JSON.stringify(bad));
    assert.equal(reload(), null, JSON.stringify(bad));
    await assert.rejects(fs.access(file()), `case ${i} is moved`);
  }
});
