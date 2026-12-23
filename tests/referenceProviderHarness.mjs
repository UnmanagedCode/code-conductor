// Shared fixture for the protocol suites: a ProviderSystem wired to the
// reference provider, in each capability configuration.
//
// EVERY protocol suite runs its battery across all configurations, not just
// whichever one the ambient CC_LOCAL_SYSTEM_PROVIDER happens to select. That is
// what makes `npm test` alone prove the fallback; the whole-suite gate
// (`npm run gate:systems`) then proves that the protocol is SUFFICIENT for the
// rest of the app in each of them.
//
// THIS MATRIX AND THE GATE'S ARE TWO MATRICES, NOT ONE, and deliberately differ.
// This is a UNIT matrix over the TOGGLED capability, so its first entry stays
// `remotes:false` and the remotes tests launch their own providers. The gate's
// first row additionally carries `--remote` (card 2026-0266); do not unify the
// two lists to make them agree. They shrank from three entries to two on card
// 2026-0312 for their OWN reasons, at the same time — a coincidence, not a
// coupling.

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProviderSystem } from '../src/systems/providerSystem.ts';
import { probePtyHelper } from '../src/systems/ptyHost.ts';
import { parseProviderLaunch } from '../src/systems/registry.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const REFERENCE_PROVIDER = path.join(__dirname, '..', 'src', 'systems', 'referenceProvider.ts');

// THE PROVIDER UNDER TEST. Defaults to cc's reference provider; set
// `CC_CONFORMANCE_PROVIDER` to a JSON argv array to run the same battery
// against your own:
//
//   CC_CONFORMANCE_PROVIDER='["python3","my_provider.py"]' \
//     node tests/run.mjs tests/systems-protocol-conformance.test.mjs
//
// WHAT THE SUITE APPENDS to that argv: each entry of `CAPABILITY_CONFIGS`
// below contributes its `flags` to the core battery, and the `remotes` /
// `remoteDescriptors` fixtures launch their own providers with `--remote`,
// `--mirror` and `--exclude` on top. A provider being verified has to accept
// (or map) those flags to be exercised in every configuration.
//
// The suite is NOT shape-neutral, and `docs/systems-protocol.md` §10 says so:
// the core fixtures build an UNBOUND handle, so a provider that serves only
// named targets must answer every core frame `ENOREMOTE` (§8) and loses most of
// the battery. `CC_CONFORMANCE_REMOTE_ID` below is that provider's way in.
export const PROVIDER_ARGV_ENV = 'CC_CONFORMANCE_PROVIDER';

// WHICH TARGET the fixture handles are bound to, for a provider that serves
// named ones. Unset — the default, and every in-repo importer — leaves them
// unbound, exactly as before. This is to the conformance suite what
// `CC_LOCAL_SYSTEM_REMOTE_ID` is to `npm test` (docs/systems-protocol.md §10):
//
//   CC_CONFORMANCE_PROVIDER='["node","my_provider.js","--remote","t=/"]' \
//     CC_CONFORMANCE_REMOTE_ID=t \
//     node tests/run.mjs tests/systems-protocol-conformance.test.mjs
//
// THE ARGV MUST DECLARE THAT SAME ID. cc refuses a remoteId on its own side
// when the handshake reports `remotes:false`, so a bound handle on a provider
// that was not given `--remote` fails most of the battery as bare value diffs.
//
// A fixture that is ABOUT the unbound case passes `{ remoteId: null }`
// explicitly, which wins over this.
export const REMOTE_ID_ENV = 'CC_CONFORMANCE_REMOTE_ID';

// Same parser the registry uses for CC_LOCAL_SYSTEM_PROVIDER — one spelling of
// "a provider launch command", so the gate and the conformance suite cannot
// disagree about what a valid value looks like.
function baseArgv() {
  const spec = process.env[PROVIDER_ARGV_ENV]?.trim();
  return spec ? parseProviderLaunch(spec, PROVIDER_ARGV_ENV) : ['node', REFERENCE_PROVIDER];
}

export function providerArgv(flags = []) {
  return [...baseArgv(), ...flags];
}

// True when the suite is running against cc's own reference provider, so the
// handful of assertions that name it can stay exact for the default run and
// relax for a third-party one.
export const IS_REFERENCE_PROVIDER = !process.env[PROVIDER_ARGV_ENV]?.trim();

// NOTE for a third-party provider: the suite builds its fixtures with node's
// own `fs` and then asks the provider about them, so it verifies a provider
// that reaches THE SAME FILESYSTEM as the test process. Verifying a provider on
// another machine needs the fixtures built over the protocol too — a bigger
// change than this harness, and out of scope until a transport exists.
//
// The UNIT configurations. `caps` is what the handshake must report, so a test
// can assert the negotiation rather than trust the flag —
// `assertNegotiatedCapabilities` below is the one reader, and the one place the
// third-party relaxation lives.
//
// The `--no-list-entries` configuration is the reference provider's alone: a
// third-party provider need not accept the flag, and may advertise
// `listEntries` or not.
//
// `pty` in the first is THIS HOST's answer, not a constant: the reference
// provider advertises it exactly when its python3 runs the pty helper, which is
// the probe below, on the same PATH. The second passes `--no-pty`.
//
// Neither passes `--remote` or `--mirror`, so both report
// `remotes:false`, `remoteListing:false` and `remoteDescriptors:false`. That is a property of THIS
// matrix, not of the gate's — see the divergence note at the top of the file.
// `remotes` and `remoteDescriptors` have their own multi-target/mirror fixtures,
// which register their own systems and work under every configuration here:
// tests/systems-remote-id.test.mjs and
// tests/systems-mirror-advertisement.test.mjs. For `remoteDescriptors` the
// present-behaviour is unreachable through the LOCAL system whatever backs it —
// mirror()'s only consumer is composeSessionRoot, and both its call sites sit
// behind a redirect placement gated on `id !== LOCAL_SYSTEM_ID`.
export const HOST_PTY = (await probePtyHelper()).ok;

export const NO_PTY_FLAG = '--no-pty';

export const NO_LIST_ENTRIES_FLAG = '--no-list-entries';

export const CAPABILITY_CONFIGS = [
  {
    name: 'all capabilities',
    flags: [],
    caps: { processGroupSignal: true, remotes: false, remoteDescriptors: false, remoteListing: false, pty: HOST_PTY, listEntries: true },
  },
  {
    name: 'processGroupSignal:false, pty:false',
    flags: ['--no-process-group-signal', NO_PTY_FLAG],
    caps: { processGroupSignal: false, remotes: false, remoteDescriptors: false, remoteListing: false, pty: false, listEntries: true },
  },
  ...(IS_REFERENCE_PROVIDER ? [{
    name: 'listEntries:false',
    flags: [NO_LIST_ENTRIES_FLAG],
    caps: { processGroupSignal: true, remotes: false, remoteDescriptors: false, remoteListing: false, pty: HOST_PTY, listEntries: false },
  }] : []),
];

// A ProviderSystem over a freshly launched reference provider. The caller
// disposes it; nothing here is shared between tests.
export function makeProviderSystem(flags = [], opts = {}) {
  return new ProviderSystem({
    id: 'ref', launch: { argv: providerArgv(flags) }, remoteId: conformanceRemoteId(), ...opts,
  });
}

// The ONE read of REMOTE_ID_ENV, so a fixture that hand-builds a frame or a
// provider flag binds it the same way `makeProviderSystem` does.
//
// BLANK OR EMPTY IS UNBOUND, and both clauses below are load-bearing for that:
// `ProviderSystem` normalises nothing (`opts.remoteId ?? null` keeps `''`), so
// an unset shell variable would otherwise bind every handle to a nonsense
// target and refuse the whole battery.
export function conformanceRemoteId() {
  return process.env[REMOTE_ID_ENV]?.trim() || null;
}

// The capabilities THIS matrix toggles, derived from the matrix rather than
// named here so a flag added to `CAPABILITY_CONFIGS` extends the assertion too.
export const TOGGLED_CAPABILITIES = Object.keys(CAPABILITY_CONFIGS[0].caps)
  .filter(k => CAPABILITY_CONFIGS.some(c => c.caps[k] !== CAPABILITY_CONFIGS[0].caps[k]));

// The handshake's capability assertion. EXACT for the reference provider: the
// flags it was launched with are the whole of what it advertises.
//
// RELAXED for a third-party provider, on TWO axes — the toggled capabilities
// must still match, except that `pty` is held only to `false` under `--no-pty`
// (a provider may lack terminals entirely, which is optional), and
// `remotes`/`remoteDescriptors`/`remoteListing` may be a SUPERSET. A provider kind that serves many targets (a container id per
// target) advertises `remotes:true` always; making it lie to get through the
// suite would be a test-only divergence in the one field cc negotiates on.
//
// Split out of the suite so both halves are drivable without launching a
// provider (tests/systems-protocol-conformance.test.mjs → T2).
export function assertNegotiatedCapabilities(caps, config, isReference = IS_REFERENCE_PROVIDER) {
  // THE BOUND RUN'S PRECONDITION, checked FIRST so it is the first thing a run
  // reports. cc refuses a `remoteId` on its own side whenever the handshake says
  // `remotes:false`, so a handle bound to a target the launch never declared
  // fails the rest of the battery as bare value diffs naming neither the flag
  // nor the variable — the opacity this contract exists to remove. Folded in
  // here rather than given a call site of its own: this is already the one
  // assertion every configuration makes about the handshake.
  //
  // UNREACHABLE unless CC_CONFORMANCE_REMOTE_ID is set, which no in-repo run
  // does — the default path cannot reach the `assert.fail` below.
  const boundTo = conformanceRemoteId();
  if (boundTo !== null && caps.remotes !== true) {
    assert.fail(
      `${REMOTE_ID_ENV}=${boundTo} binds every fixture handle to the target `
      + `'${boundTo}', but this provider advertises \`remotes:false\` — cc refuses `
      + `the binding on its own side, and every row after this one fails as a `
      + `value diff that names nothing. Launch it with `
      + `--remote ${boundTo}=<absolute root> in ${PROVIDER_ARGV_ENV}, `
      + `or unset ${REMOTE_ID_ENV}.`);
  }
  if (isReference) {
    assert.deepEqual(caps, config.caps, 'the flags the provider was launched with are what it advertises');
    return;
  }
  assert.ok(TOGGLED_CAPABILITIES.length > 0, 'a matrix that toggles nothing pins nothing');
  if (config.flags.includes(NO_PTY_FLAG)) {
    assert.equal(caps.pty, false, `pty: a provider launched with ${NO_PTY_FLAG} advertises no terminals`);
  }
  for (const cap of TOGGLED_CAPABILITIES) {
    // `pty` is held above; `listEntries` is accepted either way.
    if (cap === 'pty' || cap === 'listEntries') continue;
    assert.equal(caps[cap], config.caps[cap],
      `${cap}: the flag the provider was launched with is what it advertises`);
  }
}

// THE ENUMERATION ROWS' GATE (docs/systems-protocol.md §2.2, §10).
// `remoteListing` is optional, so a third-party provider that does not
// advertise it has nothing to verify and gets the rows skipped with this
// reason; one that does is held to them. The reference provider is always
// held to them. Split out so the gate is drivable without a provider.
export const VERIFY_LISTING = 'verify';

export function remoteListingVerdict(caps, isReference = IS_REFERENCE_PROVIDER) {
  return isReference || caps.remoteListing === true
    ? VERIFY_LISTING
    : 'the provider does not advertise remoteListing — optional (§2); nothing to verify';
}

// THE `listEntries` ROWS' GATE, on the pattern of the enumeration rows'.
export const VERIFY_LIST_ENTRIES = 'verify';

export function listEntriesVerdict(caps, isReference = IS_REFERENCE_PROVIDER) {
  return isReference || caps.listEntries === true
    ? VERIFY_LIST_ENTRIES
    : 'the provider does not advertise listEntries — optional (§2); nothing to verify';
}

// THE TERMINAL ROWS' GATE. `pty` is optional, so they run iff the handshake
// advertises it and otherwise skip with this reason — for the reference
// provider too, whose handshake row already holds it to HOST_PTY exactly.
export const VERIFY_PTY = 'verify';

export function ptyVerdict(caps) {
  return caps.pty === true
    ? VERIFY_PTY
    : 'the provider does not advertise pty — optional (§2); no terminal to verify';
}

// One raw `listRemotes` on an up connection, resolving with the id it sent and
// its terminal frame — `remoteList` or `error` — or the `down` error. Bounded,
// so a provider that answers nothing fails BY NAME rather than at the per-file
// kill.
export async function listRemotesRaw(conn, ms = 10_000) {
  const id = conn.nextId('l');
  let timer;
  try {
    const frame = await new Promise((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`no terminal frame for listRemotes ${id} within ${ms} ms — MUST 5`)), ms);
      conn.open(id, {
        frame: (f) => { if (f.type === 'remoteList' || f.type === 'error') resolve(f); },
        down: resolve,
      });
      conn.send({ type: 'listRemotes', id });
    });
    return { id, frame };
  } finally {
    clearTimeout(timer);
    conn.close(id);
  }
}
