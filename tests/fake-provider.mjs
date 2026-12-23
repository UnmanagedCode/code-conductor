// A deliberately misbehaving provider, for the supervision tests.
//
// Hand-written against docs/systems-protocol.md and importing NOTHING from
// `src/` — which is also a small proof that the wire contract is writable from
// the document alone.
//
//   node tests/fake-provider.mjs --mode <mode> [--count-file <p>] [--code <CODE>]
//                                  [--pid-file <p>]
//
// Modes:
//   ok            behaves (used as the "restarted successfully" half)
//   boom          exits 3 before saying hello
//   silent        never answers the handshake
//   bad-version   answers with a protocol version cc does not speak
//   garbage       says hello, then emits a line that is not JSON
//   conn-error    says hello, then emits an id-less error frame
//   crash-once    says hello; exits on the FIRST launch's first request, behaves on later ones
//   wedge         says hello, accepts every request, answers nothing
//   double-exit   says hello, answers an exec with TWO exit frames
//   timedout-code1
//                 says hello, answers an exec with `timedOut:true` and a
//                 code that is NOT 124 — a timeout the PROVIDER reports,
//                 rather than one cc's own abandon timer produces. The frame
//                 is wire-legal, but cc does not pass the pair through:
//                 ExecOutputCollector returns `code: timedOut ? 124 : …`, so
//                 a consumer sees 124 either way and this mode cannot be used
//                 to tell a flag-keyed cc-side guard from a code-keyed one.
//   legacy-hello  says hello carrying the pre-card-2026-0312 `system` descriptor
//                 — a field cc no longer reads and MUST ignore rather than refuse
//   early-frame   sends an id-carrying frame BEFORE its hello
//   double-hello  answers the handshake twice IN ONE WRITE, so the violation
//                 lands between the handshake resolving and cc recording it
//   late-hello    answers the handshake, then sends a second hello later
//   bad-b64       says hello, then answers an exec with a CORRUPTED payload
//   no-datab64    says hello, then answers with a payload frame that has none
//   deaf          says hello, then IGNORES stdin EOF — a provider in breach of
//                 the MUST that says a provider exits when its stdin closes
//   list-script   says hello advertising `listEntries`, then answers each
//                 `listEntries` with the frames its first path spells: `/` plus
//                 the URI-encoded JSON array, sent on that id as they stand
//   flood-read    says hello, then answers a readFile with FAR more data than
//                 was asked for and never an `end` — the shape that makes cc's
//                 own accumulation, not the far side, the thing that runs out
//                 of memory

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i === -1 ? dflt : argv[i + 1];
};
const mode = opt('--mode', 'ok');
const countFile = opt('--count-file', null);
const code = opt('--code', 'EPROTO');
// How a test learns this process's pid without an exec — `deaf` spawns nothing.
const pidFile = opt('--pid-file', null);
if (pidFile) writeFileSync(pidFile, String(process.pid));

// Launch counter: how a test proves cc did (or did not) attempt a restart.
let launch = 1;
if (countFile) {
  let prev = 0;
  try { prev = Number(readFileSync(countFile, 'utf8').trim()) || 0; } catch { prev = 0; }
  launch = prev + 1;
  writeFileSync(countFile, String(launch));
}

const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
process.stdout.on('error', () => process.exit(0));

if (mode === 'boom') process.exit(3);

let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let nl;
  while ((nl = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) handle(JSON.parse(line));
  }
});
// Every other mode honours the EOF-exit MUST; `deaf` breaks it deliberately and
// holds its event loop open so cc's SIGKILL fallback is the only way it dies.
if (mode === 'deaf') setInterval(() => {}, 1_000);
else process.stdin.on('end', () => process.exit(0));

function handle(f) {
  if (f.type === 'hello') {
    if (mode === 'silent') return;
    // A frame for an id BEFORE the handshake: cc must refuse it, not route it.
    if (mode === 'early-frame') {
      send({ type: 'stdout', id: 'ghost', seq: 0, dataB64: Buffer.from('too soon').toString('base64') });
    }
    const hello = {
      type: 'hello',
      protocol: mode === 'bad-version' ? 99 : 1,
      provider: `fake-${mode}/0.1.0`,
      capabilities: { processGroupSignal: true, ...(mode === 'list-script' ? { listEntries: true } : {}) },
      // A provider written before the descriptor was deleted still sends it.
      ...(mode === 'legacy-hello'
        ? { system: { os: 'linux', pathSep: '/', shell: '/bin/bash', home: '/root' } }
        : {}),
    };
    if (mode === 'double-hello') {
      // ONE write, so both frames arrive in one chunk: cc must not record a
      // handshake it has already torn down.
      process.stdout.write(`${JSON.stringify(hello)}\n${JSON.stringify(hello)}\n`);
    } else {
      send(hello);
      if (mode === 'late-hello') setTimeout(() => send(hello), 30);
    }
    if (mode === 'garbage') setTimeout(() => process.stdout.write('this is not a frame\n'), 30);
    if (mode === 'conn-error') setTimeout(() => send({ type: 'error', code, message: 'the fake reports a channel fault' }), 30);
    return;
  }
  // wedge / garbage / conn-error answer NOTHING, so an operation is still open
  // when the misbehaviour below lands on it.
  if (mode === 'wedge' || mode === 'garbage' || mode === 'conn-error' || mode === 'late-hello') return;
  if (mode === 'crash-once' && launch === 1) { process.exit(4); }
  if (mode === 'list-script' && f.type === 'listEntries') {
    const script = f.paths[0].path.slice(1).split('/')[0];
    for (const frame of JSON.parse(decodeURIComponent(script))) send({ ...frame, id: f.id });
    return;
  }
  // The behaving path: enough of the protocol for a restart to be observable.
  if (f.type === 'exec') {
    if (mode === 'bad-b64' || mode === 'no-datab64') {
      // Valid JSON, valid line, unusable payload: a lenient decode would keep
      // the readable prefix (or nothing at all) and report exit 0.
      send(mode === 'bad-b64'
        ? { type: 'stdout', id: f.id, seq: 0, dataB64: 'SEVMTE8=!!corrupted' }
        : { type: 'stdout', id: f.id, seq: 0 });
      send({ type: 'exit', id: f.id, code: 0, signal: null, timedOut: false });
      return;
    }
    if (mode === 'timedout-code1') {
      // Nothing on stdout: a command the far side abandoned mid-flight has no
      // answer to hand back, which is the whole reason its code is not data.
      send({ type: 'exit', id: f.id, code: 1, signal: null, timedOut: true });
      return;
    }
    send({ type: 'stdout', id: f.id, seq: 0, dataB64: Buffer.from(`fake launch ${launch}\n`).toString('base64') });
    send({ type: 'exit', id: f.id, code: 0, signal: null, timedOut: false });
    if (mode === 'double-exit') send({ type: 'exit', id: f.id, code: 77, signal: null, timedOut: false });
    return;
  }
  if (f.type === 'readFile') {
    if (mode === 'flood-read') {
      // A megabyte at a time, forever, whatever `length` said. A provider is
      // not trusted to honour it — and a file can also grow between the stat
      // and the read — so the CONSUMER has to bound what it keeps.
      send({ type: 'readFileResult', id: f.id, size: 8, mode: 0o100644, isBinary: false });
      const mb = Buffer.alloc(1024 * 1024, 0x78).toString('base64');
      let seq = 0;
      const pump = () => {
        if (process.stdout.destroyed) return;
        for (let i = 0; i < 8; i++) send({ type: 'data', id: f.id, seq: seq++, dataB64: mb });
        setTimeout(pump, 5);
      };
      pump();
      return;
    }
    const data = Buffer.from(`fake launch ${launch}`);
    send({ type: 'readFileResult', id: f.id, size: data.length, mode: 0o100644, isBinary: false });
    send({ type: 'data', id: f.id, seq: 0, dataB64: data.toString('base64') });
    send({ type: 'end', id: f.id });
    return;
  }
  if (countFile && f.type === 'end') appendFileSync(countFile, '');
}
