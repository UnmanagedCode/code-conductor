// Invariant: every live turn end carries the time cc processed its `result`,
// per turn, on both the live feed and the ring that a reload reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { Instance } from '../src/instances.ts';
import { mkdtemp } from './tmpRegistry.mjs';

const resultLine = () => JSON.stringify({
  type: 'result', subtype: 'success', stop_reason: 'end_turn',
  duration_ms: 10, total_cost_usd: 0.0001, is_error: false,
  usage: { input_tokens: 0, output_tokens: 0 },
});

test('turn_end carries the clock time of its result, per turn, on the feed and the ring', async () => {
  const cwd = await mkdtemp('cc-turn-end-time-');
  try {
    const inst = new Instance({
      id: 'inst-1', project: 'demo', cwd, mode: 'bypassPermissions',
      effort: 'medium', thinking: 'medium', model: 'claude-opus-4-8',
    });
    inst.sessionId = 'sess-1';
    const events = [];
    inst.on('event', (ev) => events.push(ev));
    const T1 = Date.UTC(2026, 0, 5, 9, 30);
    const T2 = T1 + 61_000;
    inst._now = () => T1;
    inst._handleStdoutLine(resultLine());
    inst._now = () => T2;
    inst._handleStdoutLine(resultLine());
    const live = events.filter((e) => e.kind === 'turn_end').map((e) => e.endedAt);
    assert.deepEqual(live, [T1, T2]);
    const ring = inst.ring.toArray().filter((e) => e.kind === 'turn_end').map((e) => e.endedAt);
    assert.deepEqual(ring, [T1, T2]);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
