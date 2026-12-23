// The NDJSON codec and the error taxonomy, at the unit level.
//
// The codec is the one piece BOTH ends of the protocol share, so a bug here is
// a bug in every provider anyone ever writes. The behaviour that matters is not
// "it parses valid frames" — it is what it does with the invalid ones, because
// that is where a channel either fails loudly or starts answering questions
// from a stream it has already proved it cannot read.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  FS_ERROR_CODES, MAX_LINE_BYTES, NO_CAPABILITIES, NdjsonDecoder, PROTOCOL_ERROR_CODES, PROTOCOL_VERSION,
  REMOTE_ID_MAX, SystemError, classifySpawnError, classifyStderr, decodeFrame, encodeFrame, execFailure,
  isBase64, isSystemErrorCode, readCapabilities, readRemoteList, remoteIdDefect,
} from '../src/systems/protocol.ts';
import * as protocol from '../src/systems/protocol.ts';
import { validateRemoteId } from '../src/projects.ts';

const push = (dec, s) => dec.push(Buffer.from(s, 'utf8'));

test('a frame round-trips, and one chunk may carry several', () => {
  const dec = new NdjsonDecoder();
  const line = encodeFrame({ type: 'exec', id: 'e1', cwd: '/tmp', argv: ['echo', 'hi'] });
  assert.equal(line.endsWith('\n'), true, 'every frame is newline-terminated');
  assert.equal(line.includes('\n'), true);
  const frames = push(dec, line + encodeFrame({ type: 'end', id: 'e1' }));
  assert.deepEqual(frames.map(f => f.type), ['exec', 'end']);
  assert.deepEqual(frames[0].argv, ['echo', 'hi']);
});

test('a frame split across chunks is held until its newline arrives', () => {
  const dec = new NdjsonDecoder();
  assert.deepEqual(push(dec, '{"type":"exi'), [], 'a partial line yields nothing');
  assert.ok(dec.pending > 0, 'the partial line is held, not dropped');
  const frames = push(dec, 't","id":"e1","code":0}\n');
  assert.deepEqual(frames.map(f => f.type), ['exit']);
  assert.equal(dec.pending, 0);
});

test('a multi-byte character split across a chunk boundary still decodes', () => {
  // The split point is found on RAW BYTES, which is only safe because 0x0A
  // cannot occur inside a UTF-8 multi-byte sequence — decoding per chunk would
  // turn this into two replacement characters.
  const dec = new NdjsonDecoder();
  const bytes = Buffer.from(encodeFrame({ type: 'stdout', id: 'e1', seq: 0, dataB64: '', note: 'héllo — ✓' }), 'utf8');
  const cut = Math.floor(bytes.length / 2);
  assert.deepEqual(dec.push(bytes.subarray(0, cut)), []);
  const frames = dec.push(bytes.subarray(cut));
  assert.equal(frames[0].note, 'héllo — ✓');
});

test('blank lines between frames are whitespace, not frames and not errors', () => {
  const dec = new NdjsonDecoder();
  const frames = push(dec, `\n\r\n${encodeFrame({ type: 'end', id: 'x' })}\n`);
  assert.deepEqual(frames.map(f => f.type), ['end']);
});

test('a malformed line is FATAL — EPROTO, and the buffer is dropped', () => {
  // Not skipped: a stream that has proved it cannot be framed cannot be trusted
  // for anything later on it either.
  const dec = new NdjsonDecoder();
  assert.throws(() => push(dec, 'this is not json\n'), (e) => e instanceof SystemError && e.code === 'EPROTO');
  assert.equal(dec.pending, 0, 'the unparseable buffer is dropped, not carried into the next push');
});

test('a JSON value that is not an object, and an object with no type, are EPROTO', () => {
  for (const bad of ['[1,2,3]', '"a string"', '42', 'null', '{"id":"e1"}', '{"type":"","id":"e1"}', '{"type":7}']) {
    assert.throws(() => decodeFrame(bad), (e) => e instanceof SystemError && e.code === 'EPROTO', bad);
  }
});

test('an unknown frame type decodes fine — that is the extension point', () => {
  // Unknown types are ignored by both ends, which is how the contract grows
  // without a protocol version bump.
  const f = decodeFrame('{"type":"somethingNew","id":"x","extra":1}');
  assert.equal(f.type, 'somethingNew');
  assert.equal(f.extra, 1);
  // …and the payload rule does NOT reach it. The rule is keyed on the four
  // frame types whose meaning IS their payload; a future type may carry a
  // `dataB64` cc knows nothing about, and rejecting it would close the
  // extension point the line above opens.
  const g = decodeFrame('{"type":"somethingNew","id":"x","dataB64":"!!not base64"}');
  assert.equal(g.dataB64, '!!not base64');
  // Nor does it reach a KNOWN type that carries no payload.
  assert.equal(decodeFrame('{"type":"exit","id":"x","code":0,"dataB64":"!!"}').code, 0);
});

test('canonical base64 is what isBase64 accepts, and nothing else', () => {
  for (const good of ['', 'AAAA', 'SEVMTE8=', 'SEVMTE9P', 'YQ==']) {
    assert.equal(isBase64(good), true, JSON.stringify(good));
  }
  for (const bad of [
    'SEVMTE8',        // length not a multiple of 4
    '!!!!',           // outside the alphabet
    'AB=C',           // padding that is not at the end
    'SEVM TE8=',      // whitespace
    'SEVMTE8===',     // over-padded
    'SEVMTE8=!!junk', // the shape that matters: a valid prefix then garbage,
                      // which a lenient decoder returns the prefix of
  ]) {
    assert.equal(isBase64(bad), false, JSON.stringify(bad));
  }
});

test('a payload frame with a corrupted or missing dataB64 is EPROTO — on every payload type', () => {
  // A payload is part of its frame. `Buffer.from(s,'base64')` stops at the first
  // unreadable character and returns the prefix, so decoding leniently turns a
  // corrupted chunk into a SILENT PARTIAL ANSWER: a writeFile that reports
  // success having dropped its tail, or a command whose stdout is quietly
  // truncated with exit 0. Checked here, once, for both ends and both
  // directions — `stdout`/`stderr`/`data` come from the provider, `data` and a
  // terminal's `input` go to it.
  for (const type of ['stdout', 'stderr', 'data', 'input']) {
    assert.throws(
      () => decodeFrame(`{"type":"${type}","id":"x","seq":0,"dataB64":"SEVMTE8=!!corrupted"}`),
      (e) => e instanceof SystemError && e.code === 'EPROTO' && /invalid base64/.test(e.message),
      `${type}: a corrupted payload`,
    );
    assert.throws(
      () => decodeFrame(`{"type":"${type}","id":"x","seq":0}`),
      (e) => e instanceof SystemError && e.code === 'EPROTO' && /no dataB64/.test(e.message),
      `${type}: an absent payload`,
    );
    assert.throws(
      () => decodeFrame(`{"type":"${type}","id":"x","seq":0,"dataB64":null}`),
      (e) => e.code === 'EPROTO',
      `${type}: a non-string payload`,
    );
    // A zero-byte payload is legitimate — an empty chunk, or a zero-length read.
    assert.equal(decodeFrame(`{"type":"${type}","id":"x","seq":0,"dataB64":""}`).dataB64, '');
  }
});

test('a spawn failure names its errno as a TOKEN, not as strerror text', () => {
  // `spawn /bin/sh ENOENT` carries no 'No such file or directory', so the
  // stderr classifier cannot read it — which is why a command that never
  // started gets its own reader. A vanished cwd depends on this being ENOENT
  // rather than an opaque failure.
  assert.equal(classifySpawnError('spawn /bin/sh ENOENT'), 'ENOENT');
  assert.equal(classifySpawnError('spawn EACCES'), 'EACCES');
  assert.equal(classifySpawnError('Error: spawn ENOTDIR'), 'ENOTDIR');
  // An over-long cwd: what `spawn` reports for a path past PATH_MAX.
  assert.equal(classifySpawnError('spawn ENAMETOOLONG'), 'ENAMETOOLONG');
  assert.equal(classifySpawnError('something nobody has seen before'), 'EUNKNOWN');
  // THE BOUNDARY RULE, which only a message carrying an unknown code that
  // CONTAINS a known one can show: a plain substring search would answer EACCES
  // for both of these, naming a permissions fault that did not happen and
  // hiding the real one.
  assert.equal(classifySpawnError('spawn /x EACCESX'), 'EUNKNOWN', 'a longer code is not EACCES');
  assert.equal(classifySpawnError('spawn /x XEACCES'), 'EUNKNOWN', 'nor is a suffixed one');
  assert.equal(classifySpawnError('spawn /x ENOENTFOO'), 'EUNKNOWN');
  // Adjacent punctuation is still a boundary — the errno is a whole word, not a
  // whole message.
  assert.equal(classifySpawnError("spawn '/x': ENOENT."), 'ENOENT');
});

test('a line past the framing fence is EPROTO, even before its newline arrives', () => {
  const dec = new NdjsonDecoder({ maxLineBytes: 64 });
  assert.throws(() => push(dec, 'x'.repeat(65) + '\n'), (e) => e.code === 'EPROTO');
  const dec2 = new NdjsonDecoder({ maxLineBytes: 64 });
  // No newline at all: an endless line must be caught by the fence rather than
  // buffered forever.
  assert.throws(() => push(dec2, 'x'.repeat(65)), (e) => e.code === 'EPROTO');
  assert.equal(MAX_LINE_BYTES > 0, true);
});

test('classifyStderr maps every well-known message, and nothing else', () => {
  assert.equal(classifyStderr("stat: cannot statx '/nope': No such file or directory"), 'ENOENT');
  assert.equal(classifyStderr("cat: ro: Permission denied"), 'EACCES');
  assert.equal(classifyStderr("mkdir: cannot create directory 'd': File exists"), 'EEXIST');
  assert.equal(classifyStderr("bfs: error: '/tmp/f/.': Not a directory."), 'ENOTDIR');
  assert.equal(classifyStderr("cat: /tmp: Is a directory"), 'EISDIR');
  assert.equal(classifyStderr("cp: error writing 'x': No space left on device"), 'ENOSPC');
  assert.equal(classifyStderr("rm: cannot remove '/d': Directory not empty"), 'ENOTEMPTY');
  assert.equal(classifyStderr('readlink: /tmp/plain: Invalid argument'), 'EINVAL');
  assert.equal(classifyStderr("stat: cannot statx '/x': File name too long"), 'ENAMETOOLONG');
  assert.equal(classifyStderr("stat: cannot statx '/l': Too many levels of symbolic links"), 'ELOOP');
  assert.equal(classifyStderr('something nobody has seen before'), 'EUNKNOWN',
    'an unmatched failure is EUNKNOWN — cc never guesses at a message it does not know');
  assert.equal(classifyStderr(''), 'EUNKNOWN');
});

// A CODE AND ITS CLASSIFIER ROW MOVE TOGETHER. The membership half is the
// "taxonomy is closed" case above; this is the other half, derived rather than
// transcribed: an FS code that nothing in STDERR_TABLE can produce would be a
// name cc can never actually answer with, and the reverse — a row for a code
// the taxonomy dropped — is a silent EUNKNOWN.
test('every FS code except the catch-all is reachable through classifyStderr', () => {
  const reachable = new Set(FS_ERROR_CODES.filter(c => c !== 'EUNKNOWN')
    .map(c => [c, SAMPLE_STDERR[c]]).filter(([, m]) => m !== undefined)
    .map(([c, m]) => [c, classifyStderr(m)]).filter(([c, got]) => c === got).map(([c]) => c));
  assert.deepEqual(FS_ERROR_CODES.filter(c => c !== 'EUNKNOWN' && !reachable.has(c)), [],
    'an FS code with no classifier row (or no sample here) — add both, not one');
});

// One real strerror() tail per FS code. Sourced from the tools' own output, not
// invented: these are what the derived commands actually print under LC_ALL=C.
const SAMPLE_STDERR = {
  ENOENT: "stat: cannot statx '/nope': No such file or directory",
  EACCES: 'cat: ro: Permission denied',
  EEXIST: "mkdir: cannot create directory 'd': File exists",
  ENOTDIR: "find: '/tmp/f/.': Not a directory",
  EISDIR: 'cat: /tmp: Is a directory',
  ENOSPC: "cp: error writing 'x': No space left on device",
  ENOTEMPTY: "rm: cannot remove '/d': Directory not empty",
  EINVAL: 'readlink: /tmp/plain: Invalid argument',
  ENAMETOOLONG: "stat: cannot statx '/x': File name too long",
  ELOOP: "stat: cannot statx '/l': Too many levels of symbolic links",
};

test('an unmatched failure carries its exit code and its RAW stderr, verbatim', () => {
  const e = execFailure("stat '/x'", 3, 'weird tool said no\n');
  assert.equal(e.code, 'EUNKNOWN');
  assert.equal(e.exitCode, 3);
  assert.equal(e.stderr, 'weird tool said no\n');
  assert.match(e.message, /weird tool said no/, 'the raw text reaches the user, not a tidy summary');
});

test('capability negotiation: a missing key is false, an unknown key is ignored', () => {
  assert.deepEqual(readCapabilities(undefined), NO_CAPABILITIES);
  assert.deepEqual(readCapabilities({ processGroupSignal: true, somethingFuture: true }),
    { ...NO_CAPABILITIES, processGroupSignal: true });
  assert.deepEqual(readCapabilities({ remotes: true }), { ...NO_CAPABILITIES, remotes: true },
    'a system that serves many targets says so, and says nothing else');
  assert.deepEqual(readCapabilities({ processGroupSignal: 'yes' }), NO_CAPABILITIES,
    'only a literal true enables a capability');
});

// PINS: `pty` is negotiated like every other capability — only a literal true
// enables it, absence is false — and on its own, coupled to nothing.
test('pty is read only as a literal true, and alone', () => {
  assert.equal(NO_CAPABILITIES.pty, false);
  assert.deepEqual(readCapabilities({ pty: true }), { ...NO_CAPABILITIES, pty: true });
  assert.equal(readCapabilities({ pty: 'yes' }).pty, false);
  assert.equal(readCapabilities({ processGroupSignal: true, remotes: true }).pty, false);
});

// PINS: `listEntries` is read only as a literal true, and alone.
test('listEntries is read only as a literal true, and alone', () => {
  assert.equal(NO_CAPABILITIES.listEntries, false);
  assert.deepEqual(readCapabilities({ listEntries: true }), { ...NO_CAPABILITIES, listEntries: true });
  assert.equal(readCapabilities({ listEntries: 'yes' }).listEntries, false);
  assert.equal(readCapabilities({ pty: true }).listEntries, false);
});

// PINS: the pty frames are ordinary frames to the codec, `EPTY` is a protocol
// code, and the credit window is a whole number of chunks.
test('the pty frames decode, and EPTY is a protocol-level code', () => {
  for (const line of [
    '{"type":"ptyStarted","id":"t1"}',
    '{"type":"resize","id":"t1","cols":100,"rows":40}',
    '{"type":"ack","id":"t1","bytes":65536}',
    '{"type":"input","id":"t1","dataB64":"aGkK"}',
    '{"type":"exec","id":"t1","cwd":"/","pty":{"cols":80,"rows":24,"term":"xterm","envOverlay":{"A":"1"}}}',
  ]) {
    assert.deepEqual(decodeFrame(line), JSON.parse(line), line);
  }
  assert.ok(PROTOCOL_ERROR_CODES.includes('EPTY'));
  assert.equal(FS_ERROR_CODES.includes('EPTY'), false, 'a channel property, not a filesystem errno');
  assert.equal(isSystemErrorCode('EPTY'), true);
  assert.equal(protocol.PTY_WINDOW_BYTES % protocol.CHUNK_BYTES, 0);
  assert.ok(protocol.PTY_WINDOW_BYTES > protocol.CHUNK_BYTES, 'more than one chunk can be in flight');
  assert.ok(protocol.PTY_DIM_MAX <= 0xffff, 'a dimension fits the u16 the helper packs it into');
});

test('remoteListing is read only alongside remotes — a single-target provider has no remoteIds to list', async (t) => {
  await t.test('remoteListing without remotes is read as neither', () => {
    assert.deepEqual(readCapabilities({ remoteListing: true }), NO_CAPABILITIES);
  });
  await t.test('remoteListing with remotes is read as both', () => {
    assert.deepEqual(readCapabilities({ remotes: true, remoteListing: true }),
      { ...NO_CAPABILITIES, remotes: true, remoteListing: true });
  });
  await t.test('only a literal true enables it', () => {
    assert.deepEqual(readCapabilities({ remotes: true, remoteListing: 'yes' }),
      { ...NO_CAPABILITIES, remotes: true });
  });
});

// §2.2's validity table, as `readRemoteList` executes it. Each row a subtest,
// so one red run shows every row rather than the first.
test('readRemoteList accepts an empty list, and ignores unknown fields on the frame and on entries', async (t) => {
  await t.test('an empty list is a valid "no target is configured right now"', () => {
    assert.deepEqual(readRemoteList({ type: 'remoteList', id: 'l1', remotes: [] }), { ok: true, remoteIds: [] });
  });
  await t.test('unknown fields on the frame and on an entry are inert', () => {
    assert.deepEqual(
      readRemoteList({ type: 'remoteList', id: 'l1', extra: 1, remotes: [{ remoteId: 'a', label: { nested: [1] } }, { remoteId: 'b.c_d' }] }),
      { ok: true, remoteIds: ['a', 'b.c_d'] });
  });
  await t.test('an id of exactly REMOTE_ID_MAX characters is valid', () => {
    const id = 'x'.repeat(REMOTE_ID_MAX);
    assert.deepEqual(readRemoteList({ remotes: [{ remoteId: id }] }), { ok: true, remoteIds: [id] });
  });
});

test('readRemoteList refuses the whole answer rather than salvaging a partial list', async (t) => {
  const refuses = (remotes, needle) => {
    const got = readRemoteList(remotes === undefined ? {} : { remotes });
    assert.equal(got.ok, false, `accepted ${JSON.stringify(remotes)}`);
    assert.equal('remoteIds' in got, false, 'a refusal carries no ids');
    assert.ok(got.reason.includes(needle), `the reason names ${needle}: ${got.reason}`);
  };
  await t.test('remotes absent', () => refuses(undefined, 'absent'));
  await t.test('remotes null', () => refuses(null, 'null'));
  await t.test('remotes an object', () => refuses({}, '{}'));
  await t.test('remotes a string', () => refuses('a', '"a"'));
  await t.test('an entry null', () => refuses([{ remoteId: 'a' }, null], 'remotes[1]'));
  await t.test('an entry an array', () => refuses([[]], 'remotes[0]'));
  await t.test('an entry a bare string', () => refuses([{ remoteId: 'a' }, 'b'], 'remotes[1]'));
  await t.test('remoteId missing', () => refuses([{ name: 'a' }], 'remotes[0]'));
  await t.test('remoteId not a string', () => refuses([{ remoteId: 7 }], 'remotes[0]'));
  await t.test('remoteId empty', () => refuses([{ remoteId: '' }], 'remotes[0]'));
  await t.test('remoteId with a space', () => refuses([{ remoteId: 'a b' }], 'remotes[0]'));
  await t.test('remoteId with a tab', () => refuses([{ remoteId: 'tab\there' }], 'remotes[0]'));
  await t.test('remoteId with a NUL', () => refuses([{ remoteId: 'nul\0' }], 'remotes[0]'));
  await t.test('remoteId past REMOTE_ID_MAX', () => refuses([{ remoteId: 'x'.repeat(REMOTE_ID_MAX + 1) }], 'remotes[0]'));
  await t.test('a duplicate id', () => refuses([{ remoteId: 'a' }, { remoteId: 'b' }, { remoteId: 'a' }], 'remotes[2]'));
  await t.test('one bad entry after a good one returns no ids at all', () => {
    const got = readRemoteList({ remotes: [{ remoteId: 'a' }, { remoteId: 'a b' }] });
    assert.deepEqual(Object.keys(got).sort(), ['ok', 'reason']);
    assert.equal(got.ok, false);
    assert.ok(got.reason.includes('remotes[1]') && got.reason.includes('"a b"'), got.reason);
  });
});

// PINS THE SINGLE SOURCE: an id is accepted on the wire exactly when the Remote
// field accepts it, so a listed id can always be put back into that field.
test('remoteIdDefect is the one rule validateRemoteId and readRemoteList share', async (t) => {
  const samples = [
    '', 'a', 'ctr-a', 'b.c_d', 'user@host', 'x'.repeat(REMOTE_ID_MAX), 'x'.repeat(REMOTE_ID_MAX + 1),
    'a b', 'tab\there', 'nl\nhere', 'nul\0', 'del\u007f',
  ];
  for (const id of samples) {
    await t.test(JSON.stringify(id).slice(0, 40), () => {
      const field = (() => { try { return validateRemoteId(id) === id; } catch { return false; } })();
      const wire = readRemoteList({ remotes: [{ remoteId: id }] }).ok;
      assert.equal(wire, field, `the Remote field ${field ? 'accepts' : 'refuses'} it and the wire ${wire ? 'accepts' : 'refuses'} it`);
      assert.equal(remoteIdDefect(id) === null, field);
    });
  }
});

// PINS THE DECODE HALF of the no-descriptor rule: an unknown FIELD on a KNOWN
// frame survives decoding untouched rather than being rejected. Separate from
// the unknown-capability-key and unknown-frame-type rules — this one is about a
// frame cc fully understands carrying more than cc reads.
//
// NOT CLAIMING that anything downstream reads the field; the handshake half is
// tests/systems-provider-supervision.test.mjs's.
test('an unknown field on a KNOWN frame decodes, it is not refused', () => {
  const f = decodeFrame(JSON.stringify({
    type: 'hello', protocol: 1, provider: 'legacy/0.1.0',
    capabilities: { processGroupSignal: true },
    system: { os: 'linux', pathSep: '/', shell: '/bin/bash', home: '/root' },
    somethingCcHasNeverHeardOf: { nested: [1, 2, 3] },
  }));
  assert.equal(f.type, 'hello');
  assert.equal(f.provider, 'legacy/0.1.0');
  assert.deepEqual(f.system, { os: 'linux', pathSep: '/', shell: '/bin/bash', home: '/root' },
    'the deleted descriptor rides through the decoder untouched');
  assert.deepEqual(f.somethingCcHasNeverHeardOf, { nested: [1, 2, 3] });
});

test('the taxonomy is closed: every named code is recognised and nothing else is', () => {
  for (const c of [...PROTOCOL_ERROR_CODES, ...FS_ERROR_CODES]) assert.equal(isSystemErrorCode(c), true, c);
  for (const c of ['EWHATEVER', '', null, 7]) assert.equal(isSystemErrorCode(c), false, String(c));
  assert.equal(PROTOCOL_VERSION, 1);
});

// PINS §3's cc → provider table against the `ClientFrame` union in
// src/systems/protocol.ts. In kind with the §8 pin below — and here for the same
// reason that one gives: a test in the conformance suite that opens our docs is
// broken for the third parties §10 sells that battery to, who clone it without
// them.
//
// SOURCE BYTES ARE AN INPUT HERE, and that is what this pin costs. `ClientFrame`
// is a TYPE, erased at runtime, so there is nothing to import; a runtime array
// beside it would be a THIRD place to keep in sync and would leave this green
// for a frame added to the union and not to the array. So the declaration is
// read instead: `export type ClientFrame = … ;` for the members, and each
// member's `type: '<literal>'` for the wire name. Renaming an interface is fine
// (members resolve by name) and reflowing the union is fine (the whole `=`…`;`
// block is read); deleting the `export` keyword, or writing a member's `type`
// field as anything but a single-quoted literal, re-anchors this test.
//
// MEASURED separable, five CONSTRUCTED doc stimuli, one at a time, each RUN and
// each observed dying at the named assertion rather than merely reddening:
//   dropped row      → "missing from §3's table: detach"
//   phantom row      → "in §3's table but not in the ClientFrame union: teleport"
//   DUPLICATED row   → "§3 has 11 rows for 10 client frames" — the count check,
//                      which the other two are blind to
//   de-backticked    → "located the §3 block but parsed no frame rows"
//   renamed heading  → "could not locate §3's cc → provider block"
// It arrived GREEN — both inputs already agreed — so this stands in for a
// red-proof. The SOURCE half is proved the other way, by the synthetic-input
// test above, because perturbing the real declaration is off limits.
// TAKES THE SOURCE AS AN ARGUMENT so the parse itself is drivable on synthetic
// input — the only way to prove what it does with a malformed declaration
// without perturbing the real file, which is off limits.
function clientFrameTypes(src) {
  const union = /export type ClientFrame =([^;]*);/.exec(src);
  if (!union) return { members: [], types: [], unresolved: [] };
  const members = [...union[1].matchAll(/\b(\w+Frame)\b/g)].map((m) => m[1]);
  const types = [];
  const unresolved = [];
  for (const name of members) {
    // BOUNDED TO THE INTERFACE'S OWN BODY. `[^{]*\{` stops at the first brace
    // after the name, which is this declaration's; `[^}]*` then cannot leave it.
    // Unbounded, the lazy match walks into the NEXT interface and hands back its
    // literal, so a frame missing its own is reported as a doc-table mismatch
    // naming an innocent neighbour.
    const body = new RegExp(`export interface ${name}\\b[^{]*\\{([^}]*)\\}`).exec(src);
    const decl = body && /\btype:\s*'([^']+)'/.exec(body[1]);
    if (decl) types.push(decl[1]); else unresolved.push(name);
  }
  return { members, types, unresolved };
}

// PINS THE DIAGNOSIS, not just the red. A frame whose own declaration carries no
// `type: '…'` must be REPORTED AS THAT — not silently resolved to the next
// interface's literal, which reds the pin below as `extra: [<neighbour>]` and
// blames the doc table, which is innocent. Where the whole subject is an
// error message naming the wrong cause, a pin that names the wrong cause is the
// same defect one layer up.
test('the §3 pin resolves each frame to its OWN type literal, never a neighbour\'s', () => {
  const src = [
    'export interface AlphaFrame { id: string }',
    "export interface BetaFrame { type: 'beta'; id: string }",
    'export type ClientFrame = | AlphaFrame | BetaFrame;',
  ].join('\n');
  const got = clientFrameTypes(src);
  assert.deepEqual(got.members, ['AlphaFrame', 'BetaFrame'], 'both union members were read');
  assert.deepEqual(got.unresolved, ['AlphaFrame'],
    'the frame with no literal of its own is named — not given its neighbour\'s');
  assert.deepEqual(got.types, ['beta'], 'and no phantom type is invented for it');
});

test('§3 of docs/systems-protocol.md names exactly the ClientFrame union', () => {
  const src = readFileSync(new URL('../src/systems/protocol.ts', import.meta.url), 'utf8');
  const { members, types: declared, unresolved } = clientFrameTypes(src);
  assert.ok(members.length > 0,
    'could not read the `export type ClientFrame = … ;` members — re-anchor this test');
  assert.deepEqual(unresolved, [],
    `in the ClientFrame union but no \`type: '…'\` literal in their own declaration: ${unresolved.join(', ')}`);

  const doc = readFileSync(new URL('../docs/systems-protocol.md', import.meta.url), 'utf8');
  const start = doc.indexOf('### cc → provider');
  // End at the next heading of any depth, exactly as the §8 pin bounds its own
  // block, so a restructure reds here instead of swallowing the provider → cc
  // table below.
  const after = start === -1 ? -1 : doc.slice(start + 1).search(/\n#{2,} /);
  const end = after === -1 ? -1 : start + 1 + after;
  assert.ok(start !== -1 && end > start,
    'could not locate §3\'s cc → provider block in docs/systems-protocol.md — re-anchor this test');
  const listed = [...doc.slice(start, end).matchAll(/^\| `(\w+)`/gm)].map((m) => m[1]);
  assert.ok(listed.length > 0, 'located the §3 block but parsed no frame rows — re-anchor the row regex');

  const missing = declared.filter((t) => !listed.includes(t));
  const extra = listed.filter((t) => !declared.includes(t));
  assert.deepEqual(missing, [], `in the ClientFrame union but missing from §3's table: ${missing.join(', ')}`);
  assert.deepEqual(extra, [], `in §3's table but not in the ClientFrame union: ${extra.join(', ')}`);
  // LAST, for the reason the §8 pin gives: set equality holding while the counts
  // differ means the table repeats a row, which the two diffs above are blind to.
  assert.equal(listed.length, declared.length,
    `§3 has ${listed.length} rows for ${declared.length} client frames, and names the right set — so a row repeats`);
});

// PINS §8's protocol-level table against PROTOCOL_ERROR_CODES. Doc bytes are an
// INPUT here: §8's heading text and its `| `ECODE` |` row format are load-bearing,
// and renaming or reformatting either reds this test. That is the accepted cost.
//
// DO NOT move this into tests/systems-protocol-conformance.test.mjs. §10 of the
// doc sells that battery to third parties as "YOUR provider, same battery, no
// test edits"; they clone it without our docs, so a test in it that opens
// docs/systems-protocol.md is broken for exactly that audience.
test('§8 of docs/systems-protocol.md names exactly PROTOCOL_ERROR_CODES', () => {
  const doc = readFileSync(new URL('../docs/systems-protocol.md', import.meta.url), 'utf8');
  const start = doc.indexOf('### Protocol-level');
  // End at the next heading of `##` depth or deeper, so a restructure that changes
  // §8's successor level reds here instead of silently swallowing the FS-code table
  // below. The `##` floor is load-bearing: a bare `#` would also match the shell
  // comments inside this doc's own fenced blocks.
  const after = start === -1 ? -1 : doc.slice(start + 1).search(/\n#{2,} /);
  const end = after === -1 ? -1 : start + 1 + after;
  assert.ok(start !== -1 && end > start,
    'could not locate §8 protocol-level block in docs/systems-protocol.md — re-anchor this test');
  const listed = [...doc.slice(start, end).matchAll(/^\| `(E[A-Z]+)`/gm)].map((m) => m[1]);
  // MEASURED separable, via a CONSTRUCTED stimulus: de-backticking all eight
  // rows at once locates the block yet parses nothing and reaches here; a single
  // de-backticked row dies earlier at `missing`. Not a pin on single-row drift.
  assert.ok(listed.length > 0, 'located the §8 block but parsed no code rows — re-anchor the row regex');
  const missing = PROTOCOL_ERROR_CODES.filter((c) => !listed.includes(c));
  const extra = listed.filter((c) => !PROTOCOL_ERROR_CODES.includes(c));
  assert.deepEqual(missing, [], `in PROTOCOL_ERROR_CODES but missing from §8's table: ${missing.join(', ')}`);
  assert.deepEqual(extra, [], `in §8's table but not in PROTOCOL_ERROR_CODES: ${extra.join(', ')}`);
  // LAST, because it is the least diagnostic of the three: set equality holding
  // while the counts differ means the table repeats a row, which is the one
  // corruption the two differences above are blind to.
  const dupes = [...new Set(listed.filter((c, i) => listed.indexOf(c) !== i))];
  assert.equal(listed.length, PROTOCOL_ERROR_CODES.length,
    `§8 has ${listed.length} rows for ${PROTOCOL_ERROR_CODES.length} codes, and names the right set — `
    + `so a row is repeated: ${dupes.join(', ') || '(none found; the row regex matched something extra)'}`);
});
