// A finished turn shows when it ended on its turn-end row, live and when loaded through a
// ring page; an unusable timestamp hides only the time.
import { describe, expect, it } from 'vitest';
import { act } from '@testing-library/react';
import { ConversationModel } from './model';
import { clockTime } from './format';
import { flush, renderModel } from './renderModel';
import { text, turnEnd } from './testkit';

const T = Date.UTC(2026, 0, 5, 9, 30);
const TIME = '[data-item="turn-end"] [data-turn-stats] [data-turn-time]';

describe('turn-end finish time', () => {
  it('a live turn shows its end time in the stats line, in the shared format', async () => {
    // Invariant: a finished live turn shows its end time on its row, in the stats line, in the shared format.
    const m = new ConversationModel();
    const { root } = renderModel(m);
    await flush();
    await act(async () => { m.apply(turnEnd({ endedAt: T })); });
    const t = root.querySelector(`${TIME} time`) as HTMLTimeElement;
    expect(t).not.toBeNull();
    expect(t.dateTime).toBe(new Date(T).toISOString());
    expect(t.textContent).toBe(clockTime(T));
  });

  it('a turn-end loaded through a ring page shows the same time', async () => {
    // Invariant: a turn-end row loaded through scroll-back pages shows the same time.
    const live = new ConversationModel();
    const page = live.renderPage([...text('m1', 0, 'hi'), turnEnd({ endedAt: T })], 'seg1', 'seg1');
    live.prependPage(page, null);
    const { root } = renderModel(live);
    await flush();
    expect(root.querySelector(`${TIME} time`)?.textContent).toBe(clockTime(T));
  });

  it('a missing or unusable timestamp hides only the time', async () => {
    // Invariant: an unusable timestamp hides only the time and never breaks the row.
    for (const fields of [{}, { endedAt: NaN }, { endedAt: 8.64e15 + 1 }]) {
      const m = new ConversationModel();
      m.applyEvents([...text('m1', 0, 'hi'), turnEnd(fields)]);
      const { root } = renderModel(m);
      await flush();
      expect(root.querySelector('[data-item="turn-end"]')?.textContent).toContain('Done');
      expect(root.querySelector('[data-turn-time]')).toBeNull();
    }
  });
});
