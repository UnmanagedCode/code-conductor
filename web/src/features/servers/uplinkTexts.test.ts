// What Settings says about the connection this cc opens: each failure names what to do about it, in words a user knows.
import { describe, expect, it } from 'vitest';
import type { UplinkRow, UplinkState } from '@shared/wireRows';
import { uplinkPlace, uplinkText } from './uplinkTexts';

const OWN = 'Laptop';
const PRINT = 'AA:BB';
type Over = Partial<Omit<UplinkRow, 'status'>> & { name?: string | null; detail?: string | null };
const row = (state: UplinkState, { name = null, detail = null, ...rest }: Over = {}): UplinkRow =>
  ({ url: 'http://desk.example:8787/cc', hasLogin: false, certificate: null, status: { state, name, detail, fingerprint: state === 'certificate' ? PRINT : null }, ...rest });

/** The failures that are tried again after SERVER_RETRY_MS, the others after UPLINK_REFUSED_RETRY_MS (docs/protocol/servers-link.md → Uplink states). */
const FAST: readonly UplinkState[] = ['unreachable', 'outdated', 'not_cc'];

/** Every state, with what the server says in it (src/servers/uplink.ts, src/servers/probe.ts), and the key word of its remedy. */
const CASES: [UplinkState, Over, RegExp | null][] = [
  ['connecting', {}, null],
  ['connected', {}, null],
  ['unreachable', { detail: 'connect ECONNREFUSED 192.0.2.7:8787' }, /Check that cc runs/],
  ['unreachable', { detail: 'the connection was lost' }, /Check that cc runs/],
  ['unreachable', { detail: 'it takes no connections now' }, /Check that cc runs/],
  ['unreachable', { detail: 'the address answers but passes no WebSocket on' }, /Check that cc runs/],
  ['login_refused', { detail: 'HTTP 401' }, /Press Edit/],
  ['login_refused', { detail: 'HTTP 401', hasLogin: true }, /stored.*Press Edit/],
  ['certificate', { detail: 'DEPTH_ZERO_SELF_SIGNED_CERT' }, /Compare this fingerprint/],
  ['certificate', { detail: 'DEPTH_ZERO_SELF_SIGNED_CERT', certificate: 'CC:DD' }, /do not accept/],
  ['key_refused', {}, /Get a new key.*Edit/],
  ['self', { detail: 'this address leads back here' }, /Edit/],
  ['outdated', { detail: 'it speaks another version of the link' }, /Update/],
  ['outdated', { detail: 'it takes no connections from other ccs yet' }, /Update/],
  ['not_cc', { detail: 'HTTP 404' }, /Check the address/],
  ['not_cc', { detail: "the answer is not a cc's" }, /Check the address/],
];

it('the other cc goes by its name, and until that is known by the host and port of the address', () => {
  expect([uplinkPlace(row('connected', { name: 'Desk' })), uplinkPlace(row('unreachable'))]).toEqual(['Desk', 'desk.example:8787']);
});

describe.each(CASES)('%s %j', (state, over, remedy) => {
  it('a failure says what to do about it and how soon this cc tries again by itself; anything else says neither', () => {
    const { text, retries } = uplinkText(OWN, row(state, over));
    if (remedy) expect(text).toMatch(remedy);
    expect(!!text).toBe(!!remedy);
    if (!remedy) expect(retries).toBeUndefined();
    else expect(retries).toMatch(FAST.includes(state) ? /every few seconds/ : /about once a minute/);
  });

  // Invariant: the two computers go by their names, and no internal word reaches the user.
  it.each([null, 'Desk'])('it names both ccs and uses no internal word (name known: %s)', (name) => {
    const said = Object.values(uplinkText(OWN, row(state, { ...over, name }))).join(' ');
    expect(said).not.toMatch(/\b(Main|Home|this cc|another cc|portal|uplink|link)\b/i);
    expect(said).not.toMatch(/null|undefined/);
  });
});

it('a certificate that changed is told in other words than a first one, and accepted with another button', () => {
  const [first, changed] = [null, 'CC:DD'].map((certificate) => uplinkText(OWN, row('certificate', { certificate })));
  expect(first!.accept && changed!.accept).toBeTruthy();
  for (const part of ['label', 'text', 'accept'] as const) expect(changed![part], part).not.toBe(first![part]);
});
