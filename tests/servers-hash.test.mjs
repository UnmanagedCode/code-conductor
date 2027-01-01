// The hash the portal's page uses for a server's place (shared/servers.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseServerHash, serverHash } from '../shared/servers.ts';

const ID = 's_ab12cd34';

test('round trip: any place of a server survives the hash the portal shows it under', () => {
  for (const hash of ['', '#session=8f1c-2', '#settings', '#settings/servers', '#plugin/code-editor/?ccPath=a/b#x', '#commits/a%20b/w%2Ft', '#/', '#server/s_00000000/session=x']) {
    assert.deepEqual(parseServerHash(serverHash(ID, hash)), { id: ID, hash }, JSON.stringify(hash));
  }
});

test('the written form: the server first, then its own hash without the #', () => {
  assert.equal(serverHash(ID, '#session=abc'), `#server/${ID}/session=abc`);
  assert.equal(serverHash(ID, ''), `#server/${ID}`);
  assert.deepEqual(parseServerHash(`#server/${ID}/`), { id: ID, hash: '' });
});

test('not a server: a malformed id, and every place of this cc, parse to null', () => {
  for (const hash of ['', '#', '#session=abc', '#settings/servers', '#server', '#server/', '#server/x', '#server/s_AB12CD34/session=a', '#server/s_ab12cd345', '#servers/s_ab12cd34', '#plugin/server/s_ab12cd34']) {
    assert.equal(parseServerHash(hash), null, JSON.stringify(hash));
  }
});
