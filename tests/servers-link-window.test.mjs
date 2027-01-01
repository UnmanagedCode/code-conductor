// The receive window of a link (tuneWindows, src/servers/linkSession.ts) during
// one endless download over a simulated line, in simulated time: minutes of it
// run at once, and the same way every time.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { tuneWindows, LINK_WINDOW_MAX, LINK_WINDOW_MIN } from '../src/servers/linkSession.ts';

const KB = 1024, MB = 1024 * KB, SECOND = 1000;
const FRAME = 16 * KB;

/** A line with `rtt` ms and `rate` bytes per second, both changeable while it runs, and a sender that always has more to send. */
function startDownload({ rtt, rate }) {
  const ws = new EventEmitter();
  const line = { rtt, rate, now: 0, window: LINK_WINDOW_MIN, widest: 0, received: 0 };
  const events = [];
  const at = (time, fn) => {
    let i = events.length;
    while (i > 0 && events[i - 1].time > time) i--;
    events.splice(i, 0, { time, fn });
  };
  // Towards the receiver everything queues; the other way nothing does.
  let free = 0;
  const toReceiver = (bytes, fn) => {
    free = Math.max(free, line.now) + SECOND * bytes / line.rate;
    at(free + line.rtt / 2, fn);
  };
  const toSender = (fn) => at(line.now + line.rtt / 2, fn);

  let sent = 0, limit = LINK_WINDOW_MIN, granted = LINK_WINDOW_MIN;
  const send = () => {
    while (sent < limit) {
      const bytes = Math.min(FRAME, limit - sent);
      sent += bytes;
      toReceiver(bytes, () => {
        line.received += bytes;
        ws.emit('message', { length: bytes + 9 });
        grant();
      });
    }
  };
  // As nghttp2: a window goes out again once half of it was used.
  const grant = () => {
    const next = line.received + line.window;
    if (next - granted < line.window / 2) return;
    granted = next;
    toSender(() => { limit = Math.max(limit, next); send(); });
  };
  const session = {
    destroyed: false,
    setLocalWindowSize(size) { line.window = size; line.widest = Math.max(line.widest, size); },
    settings(_settings, done) { toSender(() => toReceiver(9, done)); },
    ping(done) {
      const started = line.now;
      toSender(() => toReceiver(17, () => done(null, line.now - started)));
      return true;
    },
  };
  tuneWindows(ws, session, new Set(), () => line.now);
  send();
  /** Lets `ms` pass and answers the bytes per second that arrived meanwhile. */
  line.run = (ms) => {
    const until = line.now + ms, before = line.received;
    while (events.length > 0 && events[0].time <= until) {
      const { time, fn } = events.shift();
      line.now = time;
      fn();
    }
    line.now = until;
    return (line.received - before) / (ms / SECOND);
  };
  return line;
}

const SLOW = [['400 kbit/s', 50 * KB], ['2 Mbit/s', 250 * KB]];
for (const [name, rate] of SLOW) {
  // Invariant: a window above the smallest only adds waiting time for every small answer there.
  test(`on a line of ${name} the window stays the smallest through ten minutes of one download, and the line stays busy`, () => {
    const line = startDownload({ rtt: 50, rate });
    const arrived = line.run(600 * SECOND);
    assert.ok(line.widest <= LINK_WINDOW_MIN, `it reached ${line.widest}`);
    assert.ok(arrived > 0.95 * rate, `${arrived} bytes per second`);
  });
}

test('on a fast line it grows within seconds to what the line needs, and stays there', () => {
  const line = startDownload({ rtt: 50, rate: 20 * MB });
  line.run(2 * SECOND);
  for (let i = 0; i < 10; i++) {
    const arrived = line.run(10 * SECOND);
    assert.ok(arrived > 0.9 * line.rate, `${arrived} bytes per second`);
  }
  assert.ok(line.widest <= LINK_WINDOW_MAX / 2, 'no larger than a line of this speed and length can use');
});

test('a line whose round trip gets longer during a download has a window for it within a minute', () => {
  const line = startDownload({ rtt: 50, rate: 20 * MB });
  line.run(10 * SECOND);
  line.rtt = 300;
  line.run(60 * SECOND);
  const arrived = line.run(20 * SECOND);
  assert.ok(arrived > 0.5 * line.rate, `${arrived} bytes per second`);
});

test('a line that gets slow during a download is back at the smallest window once the queue is gone, and stays there', () => {
  const line = startDownload({ rtt: 50, rate: 20 * MB });
  line.run(10 * SECOND);
  const queued = line.window;
  line.rate = 250 * KB;
  line.run(3 * SECOND * queued / line.rate);
  line.widest = 0;
  line.run(300 * SECOND);
  assert.ok(line.window <= LINK_WINDOW_MIN && line.widest <= LINK_WINDOW_MIN, `it reached ${line.widest}`);
});
