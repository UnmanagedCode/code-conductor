// Phase B (card 2026-0146): buildArchive's mid-turn branch correlates the
// ring head into the replayed archive by content — (kind, msgId, blockIdx)
// or a tool_result's toolUseId — instead of anchoring on the echo ordinal,
// which used to collapse almost all reconstructible history on a session
// with few outer prompts and one long turn. The echo anchor stays as the
// fallback for when no correlator resolves.
//
// Pure unit tests over buildArchive: no server, no instance — just a real
// jsonl on disk (buildArchive replays through loadPersistedTranscript,
// which reads via sessionFilePath) and a hand-built stub ring, the same
// pattern as the buildArchive probes in tests/events-endpoint.test.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { freshProjectsRoot, rmrf } from './helpers.mjs';
import { sessionFilePath, localPlace} from '../src/projects.ts';
import { buildArchive } from '../src/eventArchive.ts';
import { replayPersistedLine, modelSwitchEvent } from '../src/transcript.ts';
import { readNudgeText } from '../src/conductorReadNudge.ts';
import { taskNotificationEvent } from '../src/taskNotification.ts';

const SID = 'aaaaaaaa-1111-2222-3333-444444444444';

async function writeJsonl(cwd, sessionId, lines) {
  const file = sessionFilePath( localPlace(cwd), sessionId);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
}

// One prompt + one assistant message with 12 text blocks. Replay produces
// user_echo(0), then per block i: text_delta(1+2i), text_end(2+2i) — so
// block 7's text_end sits at flat index 16. Shared by T15/T16/T18/T19.
function textBlockLines() {
  const blocks = Array.from({ length: 12 }, (_, i) => ({ type: 'text', text: `block ${i}` }));
  return [
    { type: 'user', uuid: 'u0', message: { role: 'user', content: 'prompt 0' } },
    { type: 'assistant', uuid: 'a0', message: { id: 'm0', role: 'assistant', content: blocks } },
  ];
}

test('T15: a mid-turn head is correlated by content', async () => {
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/t15';
    await writeJsonl(cwd, SID, textBlockLines());
    // Ring head names the archive's block-7 text_end by content.
    // trimmedBefore:60 is deliberately NOT the archive index (16) — the two
    // seq spaces are non-identity, so a test that happened to compute its
    // expectation the same way the implementation does would pin nothing.
    const ring = [{ kind: 'text_end', msgId: 'm0', blockIdx: 7, _seq: 60 }];
    const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 60, userEchoCount: 1 });
    assert.equal(arch.events.length, 25, 'flat archive: 1 echo + 12 blocks * 2 events');
    assert.equal(arch.cut, 16, 'cut lands exactly on block 7\'s text_end, correlated by content');
    assert.equal(arch.gap, false, 'a correlated cut is an exact stitch — no gap');
  } finally {
    await rmrf(r.home);
  }
});

test('T16: replay-absent kinds (message_start/turn_end/assistant_message) are skipped, not treated as a miss', async () => {
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/t16';
    await writeJsonl(cwd, SID, textBlockLines());
    // The ring's own head is a message_start/turn_end pair the CLI never
    // persists — replay can't produce them, so correlating them directly
    // would always miss. The walk must skip past them to the next event.
    const ring = [
      { kind: 'message_start', msgId: 'mLive', _seq: 58 },
      { kind: 'turn_end', _seq: 59 },
      { kind: 'text_end', msgId: 'm0', blockIdx: 7, _seq: 60 },
    ];
    const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 60, userEchoCount: 1 });
    assert.equal(arch.cut, 16, 'still correlates via the first replay-producible ring event');
    assert.equal(arch.gap, false);
  } finally {
    await rmrf(r.home);
  }
});

test('B-2: a ring LEADING with assistant_message alone is skipped, not treated as a miss', async () => {
  // T16 above covers message_start + turn_end but never exercises
  // assistant_message as the ring's very first (and only preceding) event —
  // the third RING_ONLY_KINDS member. An assistant_message carries a msgId
  // but no numeric blockIdx, so if it were NOT skipped, correlationKey would
  // return null, correlateRingHead would abandon on the very first event
  // (never reaching the correlatable text_end below it), and the fallback
  // echo anchor would take over. Phase A makes this ring shape common: A1
  // emits an assistant_message per forwarded sub-agent envelope, so a trim
  // can readily land the head on exactly this kind.
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/t16b';
    await writeJsonl(cwd, SID, textBlockLines());
    const ring = [
      { kind: 'assistant_message', msgId: 'mLive', blockIdx: 0, message: { id: 'mLive', role: 'assistant', content: [] }, _seq: 58 },
      { kind: 'text_end', msgId: 'm0', blockIdx: 7, _seq: 60 },
    ];
    const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 60, userEchoCount: 1 });
    assert.equal(arch.cut, 16, 'still correlates via the text_end below the leading assistant_message');
    assert.equal(arch.gap, false);
  } finally {
    await rmrf(r.home);
  }
});

test('T17: a tool_result head correlates by toolUseId', async () => {
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/t17';
    await writeJsonl(cwd, SID, [
      ...textBlockLines(),
      { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [
        { type: 'tool_use', id: 'tu1', name: 'Agent', input: {} },
      ] } },
      { type: 'user', uuid: 'u1', message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'tu1', content: 'done', is_error: false },
      ] } },
    ]);
    const ring = [{ kind: 'tool_result', toolUseId: 'tu1', content: 'done', isError: false, _seq: 70 }];
    const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 70, userEchoCount: 1 });
    assert.equal(arch.events.length, 28, 'flat archive: 25 (T15 shape) + tool_use_start + tool_use + tool_result');
    assert.equal(arch.cut, 27, 'cut lands on the tool_result, correlated by toolUseId, not by msgId/blockIdx');
    assert.equal(arch.gap, false);
  } finally {
    await rmrf(r.home);
  }
});

// A live call_usage (one per API call, ring-retained, never replayed) carries a
// msgId but no blockIdx, so it has no correlation key. As the ring head it must
// be skipped like the other replay-absent kinds, not abandon the cut.
test('T28: a call_usage head is skipped and the cut correlates on the tool_result after it', async () => {
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/t28';
    await writeJsonl(cwd, SID, [
      ...textBlockLines(),
      { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [
        { type: 'tool_use', id: 'tu1', name: 'Read', input: {} },
      ] } },
      { type: 'user', uuid: 'u1', message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'tu1', content: 'done', is_error: false },
      ] } },
    ]);
    const ring = [
      { kind: 'call_usage', msgId: 'm1', outputTokens: 460, thinkingTokens: 73, promptTokens: 27_492, growthTokens: null, parentToolUseId: null, _seq: 69 },
      { kind: 'tool_result', toolUseId: 'tu1', content: 'done', isError: false, _seq: 70 },
    ];
    const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 69, userEchoCount: 1 });
    assert.equal(arch.cut, 27, 'cut lands on the tool_result, past the uncorrelatable call_usage');
    assert.equal(arch.gap, false);
  } finally {
    await rmrf(r.home);
  }
});

test('T18: a miss abandons correlation outright — it does not keep scanning the ring', async () => {
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/t18';
    await writeJsonl(cwd, SID, textBlockLines());
    // ring[0] names content NEVER persisted (foreign msgId) — the walk must
    // abandon right there rather than skipping ahead to ring[1], which WOULD
    // correlate (same block-7 text_end as T15/T16).
    const ring = [
      { kind: 'text_delta', msgId: 'mLive', blockIdx: 0, text: 'live', _seq: 59 },
      { kind: 'text_end', msgId: 'm0', blockIdx: 7, _seq: 60 },
    ];
    const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 60, userEchoCount: 1 });
    // Fallback echo anchor: userEchoCount(1) - 1 = anchor 0, includeAnchorEcho
    // true → cut = the 0th echo's index (0) + 1 = 1.
    assert.equal(arch.cut, 1, 'falls back to the echo-ordinal anchor, not the ring[1] correlator hit');
    assert.equal(arch.gap, true, 'the fallback path always marks a gap');
  } finally {
    await rmrf(r.home);
  }
});

test('B-3: cutFromEchoAnchor with a negative anchor clamps to 0, not "no match found"', async () => {
  // The echo-anchor fallback's `anchor` goes negative exactly when the ring
  // head is mid-turn, its content was never persisted (a correlation miss),
  // AND there is no echo anywhere in the ring on the session's very FIRST
  // turn: anchor = (no firstEcho ? userEchoCount : ...) - 1 = 0 - 1 = -1.
  // cutFromEchoAnchor's `if (anchor < 0) return 0` must catch this — without
  // it, the scan's `seen` counter (starting at 0) never equals -1, so no
  // echo ever matches and the function falls through to its "archive has
  // fewer prompts than the anchor" branch, returning flat.length: the ENTIRE
  // archive, which the ring already covers (trimmedBefore is well above it
  // here), duplicating every event instead of serving none of it.
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/b3';
    await writeJsonl(cwd, SID, textBlockLines());
    const ring = [
      { kind: 'text_delta', msgId: 'mLive', blockIdx: 0, text: 'live', _seq: 5 },
    ];
    const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 100, userEchoCount: 0 });
    assert.equal(arch.events.length, 25, 'flat archive: 1 echo + 12 blocks * 2 events');
    assert.equal(arch.cut, 0, 'anchor<0 clamps to 0 — nothing is safe to serve, not "serve everything"');
  } finally {
    await rmrf(r.home);
  }
});

test('T19: the trimmedBefore clamp stays strict — cut === trimmedBefore is healthy, not a gap', async () => {
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/t19';
    await writeJsonl(cwd, SID, textBlockLines());
    const ring = [{ kind: 'text_end', msgId: 'm0', blockIdx: 7, _seq: 60 }];
    // cut (16) === trimmedBefore (16): the healthy, turn-aligned case.
    const healthy = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 16, userEchoCount: 1 });
    assert.equal(healthy.cut, 16);
    assert.equal(healthy.gap, false, 'cut === trimmedBefore must NOT mark a spurious gap');
    // cut (16) > trimmedBefore (10): the clamp genuinely discards content.
    const clamped = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 10, userEchoCount: 1 });
    assert.equal(clamped.cut, 10);
    assert.equal(clamped.gap, true, 'cut > trimmedBefore is a real, markable loss');
  } finally {
    await rmrf(r.home);
  }
});

// ---------------------------------------------------------------------------
// Card 2026-0414: `correlateRingHead` returned on the first non-RING_ONLY_KINDS
// ring event, hit or miss, conflating "replay structurally never emits this
// kind" (a skip — keep looking) with "this event's content is genuinely absent
// from the archive" (a real abandon). The skip set listed three kinds; the ring
// retains ten replay never produces, so a head of any of the other seven forced
// the echo-ordinal fallback and discarded the whole turn body.
//
// Fixture below is the shared textBlockLines(): block 7's text_end sits at flat
// index 16. The two possible answers are far apart and independently pinned by
// T15 (correlated → cut 16, gap false) and T18 (echo-anchor fallback → cut 1,
// gap true), so the predicted values are not guesses.

// Independent oracle for correlationKey, re-implemented here on purpose:
// importing the implementation's own would let a mutation to it pass unnoticed.
const keyOf = ev => {
  if (ev.kind === 'tool_result' && typeof ev.toolUseId === 'string') return `tr ${ev.toolUseId}`;
  if (ev.kind === 'system' && (ev.subtype === 'model_changed' || ev.subtype === 'model_switch_failed')
      && typeof ev.data?.switchId === 'string' && ev.data.switchId) return `msw ${ev.data.switchId}`;
  if (ev.kind === 'hook_context' && typeof ev.toolUseId === 'string') return `hc ${ev.hookEvent} ${ev.toolUseId} ${ev.text}`;
  if (ev.kind === 'system' && ev.subtype === 'task_notification' && ev.data?.notified === true && typeof ev.toolUseId === 'string') return `tn ${ev.toolUseId} ${ev.data.status}`;
  if (ev.kind === 'turn_boundary' && typeof ev.toolUseId === 'string') return `tb ${ev.toolUseId} ${ev.status}`;
  return typeof ev.msgId === 'string' && typeof ev.blockIdx === 'number'
    ? `${ev.kind} ${ev.msgId} ${ev.blockIdx}` : null;
};

// Criterion 5: the served archive slice and the ring must never both carry the
// same wire content. Applied to every row of tables A and B and to T24.
function assertNoDuplication(arch, ring, label) {
  const ringKeys = new Set(ring.map(keyOf).filter(k => k != null));
  for (const ev of arch.events.slice(0, arch.cut)) {
    const k = keyOf(ev);
    assert.ok(k == null || !ringKeys.has(k),
      `${label}: archive slice event ${k} is also in the ring — duplicated across the seam`);
  }
}

const RING_TAIL = { kind: 'text_end', msgId: 'm0', blockIdx: 7, _seq: 60 };

// Table A — head-kind invariance. Transcript, ring tail, trimmedBefore and
// userEchoCount are all held fixed; ONLY ring[0] varies. Every one of these
// kinds is emitted live but never by replayPersistedLine, so the head scan must
// step over it and correlate on the tail.
//
// PINS: a ring head of any kind replay cannot produce does not change the cut.
const SKIPPABLE_HEADS = [
  ['(none — tail only)', null],
  ['tool_use_input_delta', { kind: 'tool_use_input_delta', msgId: 'mLive', blockIdx: 3, toolUseId: 'tuLive', partialJson: '{"a"', _seq: 59 }],
  ['system[hook_pending]', { kind: 'system', subtype: 'hook_pending', _seq: 59 }],
  // A foreground or stopped task's notification: replay never emits it.
  ['system[task_notification, not notified]', { kind: 'system', subtype: 'task_notification', toolUseId: 'tuFg', data: { task_id: 'tFg', status: 'completed', notified: false }, _seq: 59 }],
  // An identity (Claude↔Claude) switch's notice carries no ledger `switchId`:
  // it has no persisted twin, unlike a restart switch's divider.
  ['system[model_changed, identity]', { kind: 'system', subtype: 'model_changed', data: { from: 'a', to: 'b' }, _seq: 59 }],
  ['raw', { kind: 'raw', line: 'not json', _seq: 59 }],
  ['hook', { kind: 'hook', event: 'PreToolUse', _seq: 59 }],
  ['control_response', { kind: 'control_response', requestId: 'r1', ok: true, _seq: 59 }],
  ['overage_message_queued', { kind: 'overage_message_queued', _seq: 59 }],
];

for (const [label, head] of SKIPPABLE_HEADS) {
  test(`T20[${label}]: a ring head of a kind replay never emits is skipped — the cut is invariant to it`, async () => {
    const r = await freshProjectsRoot();
    try {
      const cwd = '/fake/t20';
      await writeJsonl(cwd, SID, textBlockLines());
      const ring = head ? [head, RING_TAIL] : [RING_TAIL];
      const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 60, userEchoCount: 1 });
      assert.equal(arch.cut, 16, `head=${label}: must correlate on the tail's block-7 text_end`);
      assert.equal(arch.gap, false, `head=${label}: a correlated cut is an exact stitch — no gap`);
      assertNoDuplication(arch, ring, `head=${label}`);
    } finally {
      await rmrf(r.home);
    }
  });
}

// Table B — the anti-over-widening guard. These are NOT defect coverage: they
// pass both before and after the fix. They exist to go red if anyone widens the
// skip set past the audited ten. `tool_use_start` and the `thinking_*` family
// ARE emitted by replayPersistedLine (src/transcript.ts), so skipping past one
// would step over its archive twin and duplicate it; `text_delta` is the
// genuine abandon — a correlatable key that misses the index.
//
// PINS: an event replay CAN emit abandons correlation on a miss; it is never
// skipped.
const ABANDONING_HEADS = [
  ['text_delta', { kind: 'text_delta', msgId: 'mLive', blockIdx: 0, text: 'live', _seq: 59 }],
  ['tool_use_start', { kind: 'tool_use_start', msgId: 'mLive', blockIdx: 0, toolUseId: 'tuLive', name: 'Bash', _seq: 59 }],
  ['thinking_end', { kind: 'thinking_end', msgId: 'mLive', blockIdx: 0, _seq: 59 }],
];

for (const [label, head] of ABANDONING_HEADS) {
  test(`T21[${label}]: a replay-producible head that misses the archive abandons — it is not skipped`, async () => {
    const r = await freshProjectsRoot();
    try {
      const cwd = '/fake/t21';
      await writeJsonl(cwd, SID, textBlockLines());
      const ring = [head, RING_TAIL];
      const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 60, userEchoCount: 1 });
      assert.equal(arch.cut, 1, `head=${label}: must fall back to the echo anchor, not skip to the tail`);
      assert.equal(arch.gap, true, `head=${label}: the fallback path always marks a gap`);
      assertNoDuplication(arch, ring, `head=${label}`);
    } finally {
      await rmrf(r.home);
    }
  });
}

// The `system` carve-out's other direction. `soft_interrupted` is a subtype
// replay emits (T23 owns the full set), so a head with it may have an archive
// counterpart and must abandon. Its own fixture: inserting the interrupt line
// into the shared one would shift every index in T20/T21.
//
// PINS: a `system`/`soft_interrupted` head is not skipped.
test('T22: a system[soft_interrupted] head abandons — replay emits that subtype', async () => {
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/t22';
    const [prompt, assistant] = textBlockLines();
    // isInterruptMarkerContent (src/parser.ts) matches a LONE text block with
    // exactly this text, so replay emits system@1 and block 7's text_end moves
    // to 17. It adds no user_echo, so echo ordinals are unchanged.
    await writeJsonl(cwd, SID, [
      prompt,
      { type: 'user', uuid: 'ui', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
      assistant,
    ]);
    const ring = [
      { kind: 'system', subtype: 'soft_interrupted', _seq: 59 },
      { kind: 'text_end', msgId: 'm0', blockIdx: 7, _seq: 60 },
    ];
    const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 60, userEchoCount: 1 });
    assert.equal(arch.events[1].kind, 'system', 'fixture check: replay emits a system event at flat index 1');
    assert.equal(arch.events[17].kind, 'text_end', 'fixture check: block 7\'s text_end moved to flat index 17');
    assert.equal(arch.cut, 1, 'a soft_interrupted head may be in the archive — abandon, do not skip');
    assert.equal(arch.gap, true);
    // Concrete duplication exhibit: an unqualified `system` carve-out would cut
    // at 17 and hand the client the archive's system@1 while the ring serves it
    // too. correlationKey gives a system event no key, so the keyOf oracle
    // cannot see this one — assert on the kind directly.
    assert.ok(!arch.events.slice(0, arch.cut).some(ev => ev.kind === 'system'),
      'the served archive slice must not carry the system event the ring also serves');
  } finally {
    await rmrf(r.home);
  }
});

// A correlated hit at archive index 0. T15/T17/T20 all pin hits well above
// zero (16/27/16), so none of them can see the difference between "no hit" and
// "hit at index 0" — a falsy test in place of the null test reads both as -1.
// Reachable whenever the jsonl's first event-bearing line is an assistant
// message (a fork, a resume, a compaction continuation): flat[0] is then a
// text_delta the ring head can name directly. Fixture puts the echo AFTER that
// message so the fallback's answer (25) is far from the correlated one (0) and
// the two are distinguishable on the cut as well as on the gap.
//
// PINS: a ring head whose correlation key matches flat[0] yields cut === 0 and
// gap === false — index 0 is a hit, not a miss.
test('T24: a correlated hit at archive index 0 is a hit, not a miss', async () => {
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/t24';
    const [prompt, assistant] = textBlockLines();
    await writeJsonl(cwd, SID, [
      assistant,
      prompt,
      { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'after' }] } },
    ]);
    const ring = [{ kind: 'text_delta', msgId: 'm0', blockIdx: 0, text: 'block 0', _seq: 60 }];
    const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 60, userEchoCount: 1 });
    assert.equal(arch.events.length, 27, 'fixture check: 12 blocks * 2 + echo + 1 block * 2');
    assert.equal(arch.events[0].kind, 'text_delta', 'fixture check: flat[0] is the event the ring head names');
    assert.equal(arch.events[0].blockIdx, 0, 'fixture check: flat[0] is block 0');
    assert.equal(arch.events[24].kind, 'user_echo', 'fixture check: the only echo sits at 24, so the fallback would answer 25');
    assert.equal(arch.cut, 0, 'index 0 is a genuine correlator hit — serve nothing below the ring head, do not fall back');
    assert.equal(arch.gap, false, 'a correlated cut is an exact stitch — no gap, even at index 0');
    assertNoDuplication(arch, ring, 'T24');
  } finally {
    await rmrf(r.home);
  }
});

// The loop-exhaust exit. Every event in the ring is one replay never emits, so
// the scan skips all of them and runs off the end without ever computing a key.
// That must abandon to the echo fallback: the ring holds no content the archive
// can be stitched to, so the exact seam is unknowable and the served page owes
// the client a gap marker. Returning a cut here instead would withhold evicted
// history with NO gap marker — this card's original symptom wearing a different
// hat. The widened ten-member skip set makes an all-skipped ring MORE reachable
// than before, not less.
//
// PINS: a ring consisting solely of never-persisted events abandons to the echo
// fallback — both the fallback cut and gap === true.
test('T25: a ring of only never-persisted events abandons to the echo fallback', async () => {
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/t25';
    await writeJsonl(cwd, SID, textBlockLines());
    // Spans the skip set and the system carve-out; not one of them can yield a
    // correlatable key, so the loop exhausts.
    const ring = [
      { kind: 'message_start', msgId: 'mLive', _seq: 57 },
      { kind: 'tool_use_input_delta', msgId: 'mLive', blockIdx: 2, toolUseId: 'tuLive', partialJson: '{"a"', _seq: 58 },
      { kind: 'system', subtype: 'hook_pending', _seq: 59 },
      { kind: 'overage_message_queued', _seq: 60 },
    ];
    const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 60, userEchoCount: 1 });
    assert.equal(arch.events.length, 25, 'fixture check: 1 echo + 12 blocks * 2');
    assert.equal(arch.cut, 1, 'exhausting the scan falls back to the echo anchor (echo 0 + 1), not to a cut of its own');
    assert.equal(arch.gap, true, 'nothing correlated, so the seam is unknowable — the page MUST be marked as gapped');
    assertNoDuplication(arch, ring, 'T25');
  } finally {
    await rmrf(r.home);
  }
});

// Tripwire for the carve-out's soundness condition. `neverPersisted` in
// src/eventArchive.ts skips `system` at every subtype EXCEPT
// `soft_interrupted`, a notified `task_notification` and a
// model-switch divider (`model_changed`/`model_switch_failed` carrying a ledger
// `switchId`), on the premise that replay emits exactly those. If another one is
// ever added, skipping it would silently duplicate it across the archive/ring
// seam — nothing else in the codebase would notice. This test is what makes that
// loud.
//
// PINS: the set of `system` subtypes the replay path can construct is exactly
// {model_changed, model_switch_failed, soft_interrupted, task_notification}.
test('T23: tripwire — replay constructs `system` for exactly four subtypes', async () => {
  const srcDir = new URL('../src/', import.meta.url);
  const readWhole = async (url) => {
    const src = await fs.readFile(new URL(url, srcDir), 'utf8');
    assert.ok(src.length > 0, `extraction failed: ${url} is empty — the scan below would prove nothing`);
    return src;
  };
  const readBody = async (url, decl) => {
    const src = await readWhole(url);
    const start = src.indexOf(decl);
    assert.notEqual(start, -1, `extraction failed: ${decl} not found — the scan below would prove nothing`);
    // Top-level functions in this codebase close with `}` at column 0.
    const end = src.indexOf('\n}\n', start);
    assert.ok(end > start, `extraction failed: no closing brace for ${decl}`);
    return src.slice(start, end);
  };

  // src/transcript.ts is scanned WHOLE, not narrowed to replayPersistedLine's
  // body: every function in that file is replay-side, so the scoping concern
  // that narrows the parser.ts scan does not apply, and a `system` built by a
  // helper elsewhere in the file — which a body-scoped scan would miss while
  // replay genuinely emitted the new subtype — is caught here. src/parser.ts
  // stays scoped to consolidateUserContent, the one replay-reachable event
  // constructor it owns; whole-file there would sweep up the LIVE parser's many
  // `system` sites, which say nothing about what replay emits. Likewise
  // src/taskNotification.ts is scoped to taskNotificationEvent, the
  // constructor replay reaches through taskNotificationFromEnqueue.
  // src/hookContext.ts is scanned whole: replay reaches it through
  // hookContextEventsFromAttachment, and it builds no `system` event today.
  //
  // Residual limit, stated honestly: this catches a literal `kind: 'system'`
  // inside these scopes. A construction in a non-literal form (a subtype held
  // in a variable, a kind spread in from an object) or in a fifth file reached
  // from the replay path still escapes the regexes. The positive controls below
  // narrow that gap but do not close it.
  const bodies = [
    await readWhole('transcript.ts'),
    await readBody('parser.ts', 'export function consolidateUserContent('),
    await readWhole('hookContext.ts'),
    await readBody('taskNotification.ts', 'export function taskNotificationEvent('),
  ];

  let sites = 0;
  const found = [];
  for (const body of bodies) {
    sites += (body.match(/kind: 'system'/g) ?? []).length;
    for (const m of body.matchAll(/kind: 'system',\s*subtype: '([A-Za-z0-9_]+)'/g)) found.push(m[1]);
  }
  const subtypes = [...new Set(found)].sort();

  // Non-vacuity FIRST: a regex that silently matches nothing would make every
  // assertion below trivially true and this guard would be dead while green.
  assert.ok(sites > 0, 'scan found no `kind: \'system\'` construction in the replay path — the extraction or the regex broke, not the invariant');
  // Every site must be subtype-readable, or a new one could hide from the set
  // assertion below. Compares MATCH COUNT to site count, not unique-subtype
  // count: today's two sites legitimately share one subtype.
  assert.equal(found.length, sites, `scan found ${sites} \`system\` construction(s) in the replay path but only ${found.length} with an adjacent subtype — replay now builds a system event whose subtype this scan cannot read, so the set below no longer covers every site`);

  assert.deepEqual(subtypes, ['model_changed', 'model_switch_failed', 'soft_interrupted', 'task_notification'],
    `the \`system\` subtypes replay emits changed (${subtypes.join(', ')}). \`neverPersisted\` in src/eventArchive.ts skips \`system\` at every subtype except \`soft_interrupted\`, a notified \`task_notification\` and a model-switch divider on the premise that replay emits exactly those; a new subtype skipped there will duplicate across the archive/ring seam. Narrow the carve-out.`);

  // Positive control for the ledger splice: replay's divider always carries the
  // `switchId` the carve-out keys on, for both outcomes.
  for (const ok of [true, false]) {
    const div = modelSwitchEvent({ id: 'sw1', at: '', segment: 's', afterUuid: null, from: 'a', to: 'b', ok, error: 'e' }, { replayed: true });
    assert.equal(div.kind, 'system');
    assert.equal(div.subtype, ok ? 'model_changed' : 'model_switch_failed');
    assert.equal(div.data.switchId, 'sw1', 'a replayed divider must carry its switchId or neverPersisted would skip it');
  }

  // Positive control: the scanned literal is the one actually emitted.
  const emitted = replayPersistedLine({
    type: 'user', uuid: 'uc',
    message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
  });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].kind, 'system');
  assert.equal(emitted[0].subtype, 'soft_interrupted');

  // A hook context replays as its own kind, not as a `system` subtype.
  const nudged = replayPersistedLine(contextAttachmentLine('tuC'));
  assert.equal(nudged.length, 1);
  assert.equal(nudged[0].kind, 'hook_context');

  const notified = replayPersistedLine(enqueueLine('tuC'));
  assert.equal(notified.length, 1);
  assert.equal(notified[0].kind, 'system');
  assert.equal(notified[0].subtype, 'task_notification');
  assert.equal(notified[0].data.notified, true, 'replay only ever emits a notified task_notification');
});

// ── hook_context across the seam ─────────────────────────────────────────────
// The CLI persists a hook's `additionalContext` as a `hook_additional_context`
// attachment — a tool hook's between the tool_use line and its tool_result
// line, a UserPromptSubmit one right after its prompt line; replay turns each
// context string back into the `hook_context` event the live path emitted.
function contextAttachmentLine(toolUseID, { text = readNudgeText(8), hookEvent = 'PreToolUse', tool = 'mcp__code-conductor__project_read', uuid = `att-${toolUseID}` } = {}) {
  return {
    type: 'attachment', uuid, isSidechain: false,
    attachment: {
      type: 'hook_additional_context', content: [text],
      hookName: hookEvent === 'UserPromptSubmit' ? hookEvent : `${hookEvent}:${tool}`, toolUseID, hookEvent,
    },
  };
}
const toolContextHead = (toolUseId, text, _seq) => ({
  kind: 'hook_context', hookEvent: 'PreToolUse', toolUseId, toolName: 'mcp__code-conductor__project_read', text, _seq,
});

// textBlockLines() + one tool call carrying the given context lines.
function toolCallLines(toolUseId, contextLines) {
  const [prompt, assistant] = textBlockLines();
  return [
    prompt,
    assistant,
    { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [
      { type: 'tool_use', id: toolUseId, name: 'mcp__code-conductor__project_read', input: {} },
    ] } },
    ...contextLines,
    { type: 'user', uuid: 'u1', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: toolUseId, content: 'file bytes' },
    ] } },
  ];
}

// PINS: a tool `hook_context` ring head whose twin is in the archive correlates
// by its call — an exact cut, no gap, no duplication.
test('T26: a tool hook_context head present in the archive correlates', async () => {
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/t26';
    await writeJsonl(cwd, SID, toolCallLines('tuN', [contextAttachmentLine('tuN')]));
    const ring = [
      toolContextHead('tuN', readNudgeText(8), 59),
      { kind: 'tool_result', toolUseId: 'tuN', _seq: 60 },
    ];
    const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 59, userEchoCount: 1 });
    // 1 echo + 24 text events, then tool_use_start + tool_use at 25/26.
    assert.equal(arch.events[27].kind, 'hook_context', 'fixture check: replay emits the context at flat index 27');
    assert.equal(arch.events[28].kind, 'tool_result', 'fixture check: its tool_result follows at 28');
    assert.equal(arch.cut, 27, 'cut lands exactly on the archived hook_context');
    assert.equal(arch.gap, false, 'a correlated cut is an exact stitch — no gap');
    assertNoDuplication(arch, ring, 'T26');
  } finally {
    await rmrf(r.home);
  }
});

// PINS: a tool `hook_context` head that misses the archive abandons to the echo
// fallback — `neverPersisted` does not skip it.
test('T27: a tool hook_context head missing from the archive abandons — it is not skipped', async () => {
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/t27';
    await writeJsonl(cwd, SID, textBlockLines());
    const ring = [toolContextHead('tuMissing', readNudgeText(8), 59), RING_TAIL];
    const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 60, userEchoCount: 1 });
    assert.equal(arch.cut, 1, 'a hook_context head may be in the archive — abandon to the echo anchor, do not skip to the tail');
    assert.equal(arch.gap, true);
    assertNoDuplication(arch, ring, 'T27');
  } finally {
    await rmrf(r.home);
  }
});

// PINS: the context's text is part of its key — two contexts on one call (cc's
// and a user hook's) each correlate to their own twin, not to the first.
test('T33: two contexts on one call correlate to their own twins', async () => {
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/t33';
    await writeJsonl(cwd, SID, toolCallLines('tuTwo', [
      contextAttachmentLine('tuTwo', { text: 'first context', uuid: 'att-a' }),
      contextAttachmentLine('tuTwo', { text: 'second context', uuid: 'att-b' }),
    ]));
    const ring = [
      toolContextHead('tuTwo', 'second context', 59),
      { kind: 'tool_result', toolUseId: 'tuTwo', _seq: 60 },
    ];
    const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 59, userEchoCount: 1 });
    assert.equal(arch.events[27].text, 'first context', 'fixture check: the first context at 27');
    assert.equal(arch.events[28].text, 'second context', 'fixture check: the second at 28');
    assert.equal(arch.cut, 28, 'the head correlates to its own twin, keeping the first context in the archive');
    assert.equal(arch.gap, false);
    assertNoDuplication(arch, ring, 'T33');
  } finally {
    await rmrf(r.home);
  }
});

// PINS: a UserPromptSubmit `hook_context` keys null, so at the ring head it
// abandons to the echo fallback — which lands just after its turn's echo and so
// serves each recall once, even when two prompts got identical recall text (a
// text key would hit the earlier prompt's twin first).
test('T34: a UserPromptSubmit hook_context head abandons; identical recall on two prompts is served once each', async () => {
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/t34';
    const recall = 'identical recall';
    const ups = (uuid) => contextAttachmentLine(`hook-${uuid}`, { hookEvent: 'UserPromptSubmit', text: recall, uuid });
    await writeJsonl(cwd, SID, [
      { type: 'user', uuid: 'u0', message: { role: 'user', content: 'prompt 0' } },
      ups('att-0'),
      { type: 'assistant', uuid: 'a0', message: { id: 'm0', role: 'assistant', content: [{ type: 'text', text: 'answer 0' }] } },
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'prompt 1' } },
      ups('att-1'),
      { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'answer 1' }] } },
    ]);
    const ring = [
      { kind: 'hook_context', hookEvent: 'UserPromptSubmit', toolUseId: null, toolName: null, text: recall, _seq: 59 },
      { kind: 'text_end', msgId: 'm1', blockIdx: 0, _seq: 60 },
    ];
    const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 59, userEchoCount: 2 });
    // echo0, recall, text_delta, text_end, echo1, recall, text_delta, text_end.
    assert.deepEqual(arch.events.map(e => e.kind),
      ['user_echo', 'hook_context', 'text_delta', 'text_end', 'user_echo', 'hook_context', 'text_delta', 'text_end'], 'fixture check');
    assert.equal(arch.cut, 5, 'the cut lands just after the second prompt\'s echo');
    assert.equal(arch.gap, true, 'the echo fallback marks a gap');
    const served = arch.events.slice(0, arch.cut).filter(e => e.kind === 'hook_context');
    assert.equal(served.length, 1, 'the archive serves the first prompt\'s recall once; the ring serves the second\'s');
  } finally {
    await rmrf(r.home);
  }
});

// ── task_notification across the seam ────────────────────────────────────────
// The CLI writes a background task's notification as a `queue-operation`
// `enqueue` at completion time; replay turns it back into the same
// `system`/`task_notification` event the parser emitted live, keyed by the
// task's tool_use_id and status. The content below is a real CLI 2.1.286
// enqueue (tests/fixtures/task-notification.transcript.jsonl, case C1) with its
// ids replaced.
function enqueueLine(toolUseId) {
  return {
    type: 'queue-operation', operation: 'enqueue', timestamp: '2026-10-01T18:56:26.021Z', sessionId: SID,
    content: `<task-notification>\n<task-id>byncs4grx</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<output-file>/tmp/claude-UID/-workspace-project/${SID}/tasks/byncs4grx.output</output-file>\n<status>completed</status>\n<summary>Background command "bg ok" completed (exit code 0)</summary>\n</task-notification>`,
  };
}
const notifiedHead = (toolUseId) => ({
  ...taskNotificationEvent({
    taskId: 'byncs4grx', toolUseId, status: 'completed', outputFile: '', name: 'bg ok', exitCode: 0,
    summary: 'Background command "bg ok" completed (exit code 0)', notified: true,
  }),
  _seq: 59,
});

// PINS: a notified `task_notification` head whose enqueue is in the archive
// correlates by `tn <toolUseId> <status>` — an exact cut, no gap, no duplication.
test('T28: a notified task_notification head present in the archive correlates by toolUseId and status', async () => {
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/t28';
    const [prompt, assistant] = textBlockLines();
    await writeJsonl(cwd, SID, [
      prompt,
      assistant,
      enqueueLine('tuBg'),
      { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'after' }] } },
      // The delivery line: replay marks a turn boundary there, not a second notification.
      { type: 'user', uuid: 'u1', message: { role: 'user', content: enqueueLine('tuBg').content } },
    ]);
    const ring = [notifiedHead('tuBg'), { kind: 'text_delta', msgId: 'm1', blockIdx: 0, text: 'after', _seq: 60 }];
    const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 59, userEchoCount: 1 });
    assert.equal(arch.events[25].subtype, 'task_notification', 'fixture check: replay emits the notification at flat index 25');
    assert.equal(arch.events.filter(ev => ev.subtype === 'task_notification').length, 1, 'fixture check: the delivery line adds none');
    assert.equal(arch.cut, 25, 'cut lands exactly on the archived notification');
    assert.equal(arch.gap, false, 'a correlated cut is an exact stitch — no gap');
    assertNoDuplication(arch, ring, 'T28');
  } finally {
    await rmrf(r.home);
  }
});

// PINS: a notified `task_notification` head that misses the archive abandons to
// the echo fallback — `neverPersisted` does not skip it.
test('T29: a notified task_notification head missing from the archive abandons — it is not skipped', async () => {
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/t29';
    await writeJsonl(cwd, SID, textBlockLines());
    const ring = [notifiedHead('tuMissing'), RING_TAIL];
    const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 60, userEchoCount: 1 });
    assert.equal(arch.cut, 1, 'a notified head may be in the archive — abandon to the echo anchor, do not skip to the tail');
    assert.equal(arch.gap, true);
    assertNoDuplication(arch, ring, 'T29');
  } finally {
    await rmrf(r.home);
  }
});

// A background Agent can notify more than once for one tool use. Each
// notification is its own archive entry, so the key must carry the status:
// keyed on the tool_use_id alone, both heads would resolve to the first.
//
// PINS: two notified heads sharing a toolUseId but not a status each correlate
// to their own archived notification — an exact cut, no gap, no duplication.
test('T30: notifications sharing a toolUseId correlate by status', async (t) => {
  const failedLine = () => {
    const line = enqueueLine('tuAg');
    return { ...line, content: line.content.replace('<status>completed</status>', '<status>failed</status>') };
  };
  for (const [status, at, tail] of [['completed', 25, 'm1'], ['failed', 28, 'm2']]) {
    await t.test(status, async () => {
      const r = await freshProjectsRoot();
      try {
        const cwd = `/fake/t30-${status}`;
        const [prompt, assistant] = textBlockLines();
        await writeJsonl(cwd, SID, [
          prompt,
          assistant,
          enqueueLine('tuAg'),
          { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'between' }] } },
          failedLine(),
          { type: 'assistant', uuid: 'a2', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'after' }] } },
        ]);
        const head = notifiedHead('tuAg');
        head.data = { ...head.data, status };
        const ring = [head, { kind: 'text_delta', msgId: tail, blockIdx: 0, text: 'x', _seq: 60 }];
        const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 59, userEchoCount: 1 });
        assert.equal(arch.events[25].data?.status, 'completed', 'fixture check: the first notification sits at 25');
        assert.equal(arch.events[28].data?.status, 'failed', 'fixture check: the second sits at 28');
        assert.equal(arch.cut, at, `the ${status} head cuts at its own notification`);
        assert.equal(arch.gap, false);
        assertNoDuplication(arch, ring, `T30[${status}]`);
      } finally {
        await rmrf(r.home);
      }
    });
  }
});

// The delivery user line starts an unprompted turn, and replay marks it with a
// `turn_boundary` (src/transcript.ts). After a cc restart the ring holds that
// replayed history, so a trim can leave one at the ring head.
//
// PINS: a `turn_boundary` ring head correlates to its archive twin by
// `tb <toolUseId> <status>` — an exact cut, no gap, no duplication.
test('T31: a turn_boundary ring head correlates to its archive twin', async () => {
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/t31';
    const [prompt, assistant] = textBlockLines();
    await writeJsonl(cwd, SID, [
      prompt,
      assistant,
      enqueueLine('tuBg'),
      { type: 'user', uuid: 'u1', turnOrigin: 'task_notification', message: { role: 'user', content: enqueueLine('tuBg').content } },
      { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'after' }] } },
    ]);
    const ring = [
      { kind: 'turn_boundary', toolUseId: 'tuBg', status: 'completed', parentToolUseId: null, _seq: 59 },
      { kind: 'text_delta', msgId: 'm1', blockIdx: 0, text: 'after', _seq: 60 },
    ];
    const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 59, userEchoCount: 1 });
    assert.equal(arch.events[25].subtype, 'task_notification', 'fixture check: replay emits the notification at flat index 25');
    assert.equal(arch.cut, 26, 'cut lands exactly on the archived turn boundary, right after the notification');
    assert.equal(arch.events[26].kind, 'turn_boundary');
    assert.equal(arch.gap, false, 'a correlated cut is an exact stitch — no gap');
    assertNoDuplication(arch, ring, 'T31');
  } finally {
    await rmrf(r.home);
  }
});

// A background Agent notifies once each time it stops, so its tool use can
// start more than one unprompted turn. Each boundary is its own archive entry,
// so the key must carry the status, as `tn`'s does (T30).
//
// PINS: two turn_boundary heads sharing a toolUseId but not a status each
// correlate to their own archived boundary — an exact cut, no gap, no duplication.
test('T32: turn boundaries sharing a toolUseId correlate by status', async (t) => {
  const withStatus = (line, status) => ({ ...line, content: line.content.replace('<status>completed</status>', `<status>${status}</status>`) });
  const delivery = (status, uuid) =>
    ({ type: 'user', uuid, turnOrigin: 'task_notification', message: { role: 'user', content: withStatus(enqueueLine('tuAg'), status).content } });
  for (const [status, at, tail] of [['completed', 26, 'm1'], ['failed', 30, 'm2']]) {
    await t.test(status, async () => {
      const r = await freshProjectsRoot();
      try {
        const cwd = `/fake/t32-${status}`;
        const [prompt, assistant] = textBlockLines();
        await writeJsonl(cwd, SID, [
          prompt,
          assistant,
          enqueueLine('tuAg'),
          delivery('completed', 'u1'),
          { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'between' }] } },
          withStatus(enqueueLine('tuAg'), 'failed'),
          delivery('failed', 'u2'),
          { type: 'assistant', uuid: 'a2', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'after' }] } },
        ]);
        const head = { kind: 'turn_boundary', toolUseId: 'tuAg', status, parentToolUseId: null, _seq: 59 };
        const ring = [head, { kind: 'text_delta', msgId: tail, blockIdx: 0, text: 'x', _seq: 60 }];
        const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 59, userEchoCount: 1 });
        assert.equal(arch.events[26].status, 'completed', 'fixture check: the first boundary sits at 26');
        assert.equal(arch.events[30].status, 'failed', 'fixture check: the second sits at 30');
        assert.equal(arch.cut, at, `the ${status} head cuts at its own boundary`);
        assert.equal(arch.gap, false);
        assertNoDuplication(arch, ring, `T32[${status}]`);
      } finally {
        await rmrf(r.home);
      }
    });
  }
});

// Names an event the same way on both sides of the archive/ring seam.
const seamKey = ev => `${ev.kind}:${ev.toolUseId ?? ev.userIndex}`;

// PINS: a live plan card goes out after the results of tools that ran ahead of
// its ExitPlanMode, while replay puts it right after the call. A ring that opens
// between the two holds the card itself, so the archive does not serve it again.
test('T35: a plan_request the ring holds is not served from the archive too', async () => {
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/t35';
    const call = (id, name, input) => ({ type: 'assistant', uuid: `a-${id}`, message: { id: 'mp', role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
    await writeJsonl(cwd, SID, [
      { type: 'user', uuid: 'u0', message: { role: 'user', content: 'prompt 0' } },
      call('tuEarlier', 'ExitPlanMode', { plan: 'earlier' }),
      call('tuRead', 'Read', { file_path: '/x' }),
      call('tuExit', 'ExitPlanMode', { plan: 'recorded' }),
      { type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tuRead', content: 'ok' }] } },
    ]);
    const ring = [
      { kind: 'tool_result', toolUseId: 'tuRead', _seq: 60 },
      { kind: 'plan_request', toolUseId: 'tuExit', plan: 'submitted', planPath: null, _seq: 61 },
    ];
    const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 60, userEchoCount: 1 });
    const served = arch.events.slice(0, arch.cut);
    assert.equal(arch.gap, false);
    assert.deepEqual(served.filter(ev => ev.kind === 'plan_request').map(ev => ev.toolUseId), ['tuEarlier']);
    assert.ok(served.some(ev => ev.kind === 'tool_use' && ev.toolUseId === 'tuExit'), 'the call itself is still served');
    assert.deepEqual(served.concat(ring).map(seamKey), [
      'user_echo:0',
      'tool_use_start:tuEarlier', 'tool_use:tuEarlier', 'plan_request:tuEarlier',
      'tool_use_start:tuRead', 'tool_use:tuRead',
      'tool_use_start:tuExit', 'tool_use:tuExit',
      'tool_result:tuRead', 'plan_request:tuExit',
    ], 'archive prefix then ring: every event once, none missing');
  } finally {
    await rmrf(r.home);
  }
});

// PINS: the cut moves by exactly the cards left out below it. Two held cards sit
// below the cut here, and the ring's third card has its twin above it, so the
// archive prefix still ends right where the ring begins.
test('T35b: several held plan cards leave no event doubled or missing at the seam', async () => {
  const r = await freshProjectsRoot();
  try {
    const cwd = '/fake/t35b';
    const call = (id, name, input) => ({ type: 'assistant', uuid: `a-${id}`, message: { id: 'mp', role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
    await writeJsonl(cwd, SID, [
      { type: 'user', uuid: 'u0', message: { role: 'user', content: 'prompt 0' } },
      call('tuRead', 'Read', { file_path: '/x' }),
      call('tuExitA', 'ExitPlanMode', { plan: 'a' }),
      call('tuExitB', 'ExitPlanMode', { plan: 'b' }),
      call('tuGrep', 'Grep', { pattern: 'x' }),
      { type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tuRead', content: 'ok' }] } },
      call('tuExitC', 'ExitPlanMode', { plan: 'c' }),
    ]);
    const ring = [
      { kind: 'tool_result', toolUseId: 'tuRead', _seq: 60 },
      { kind: 'plan_request', toolUseId: 'tuExitA', plan: 'a', planPath: null, _seq: 61 },
      { kind: 'plan_request', toolUseId: 'tuExitB', plan: 'b', planPath: null, _seq: 62 },
      { kind: 'tool_use_start', toolUseId: 'tuExitC', name: 'ExitPlanMode', _seq: 63 },
      { kind: 'tool_use', toolUseId: 'tuExitC', name: 'ExitPlanMode', input: { plan: 'c' }, _seq: 64 },
      { kind: 'plan_request', toolUseId: 'tuExitC', plan: 'c', planPath: null, _seq: 65 },
    ];
    const arch = await buildArchive({ place: localPlace(cwd), sessionId: SID, ring, trimmedBefore: 60, userEchoCount: 1 });
    assert.equal(arch.gap, false);
    assert.deepEqual(arch.events.slice(0, arch.cut).concat(ring).map(seamKey), [
      'user_echo:0',
      'tool_use_start:tuRead', 'tool_use:tuRead', 'tool_use_start:tuExitA', 'tool_use:tuExitA',
      'tool_use_start:tuExitB', 'tool_use:tuExitB', 'tool_use_start:tuGrep', 'tool_use:tuGrep',
      'tool_result:tuRead', 'plan_request:tuExitA', 'plan_request:tuExitB',
      'tool_use_start:tuExitC', 'tool_use:tuExitC', 'plan_request:tuExitC',
    ], 'archive prefix then ring: every event once, none missing');
  } finally {
    await rmrf(r.home);
  }
});
