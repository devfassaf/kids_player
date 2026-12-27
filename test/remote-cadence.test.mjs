// remote-cadence.test.mjs — the tablet's poll cadence (R6), pure. The rule is cadenceFor(); the bound
// keeps a momentary command from expiring on arrival. The engine's own behaviour — two engines on a
// virtual clock — is in remote.test.mjs ("R6: an idle tablet on the polling fallback …").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cadenceFor, IDLE_POLL_MS, IDLE_AFTER_MS, POLL_MS, COMMANDS, SEND_TIMEOUT_MS
} from '../www/js/remotelogic.js';
import { TICK_MS } from '../www/js/remote.js';

const T = 10 * 60 * 1000; // any monotonic reading
const quiet = { inUse: false, watched: false };
const LONG = T + 60 * 60 * 1000;

test('a tablet is "use" for IDLE_AFTER_MS after its last touch, and idle from that moment on', () => {
  assert.equal(cadenceFor({ now: T, lastTouchAt: T, ...quiet }), 'use', 'the touch itself');
  assert.equal(cadenceFor({ now: T + IDLE_AFTER_MS - 1, lastTouchAt: T, ...quiet }), 'use', 'one millisecond before the window closes');
  assert.equal(cadenceFor({ now: T + IDLE_AFTER_MS, lastTouchAt: T, ...quiet }), 'idle', 'the window closed');
  assert.equal(cadenceFor({ now: LONG, lastTouchAt: T, ...quiet }), 'idle', 'and stays idle');
  assert.ok(IDLE_AFTER_MS >= 60 * 1000, 'a child who sets the tablet down is not idle a moment later');
});

test('anything that uses the tablet is "use", whatever the touch time says', () => {
  assert.equal(cadenceFor({ now: LONG, lastTouchAt: T, inUse: true, watched: false }), 'use', 'a video, a call, a card or a modal on the screen');
  assert.equal(cadenceFor({ now: LONG, lastTouchAt: T, inUse: false, watched: true }), 'use', 'a parent is watching the tablet');
  assert.equal(cadenceFor({ now: LONG, lastTouchAt: T, inUse: true, watched: true }), 'use');
});

test('every doubt answers "use" — the faster poll, the status quo', () => {
  assert.equal(cadenceFor({ now: LONG, lastTouchAt: NaN, ...quiet }), 'use', 'no touch time yet');
  assert.equal(cadenceFor({ now: LONG, lastTouchAt: undefined, ...quiet }), 'use', 'no touch time at all');
  assert.equal(cadenceFor({ now: NaN, lastTouchAt: T, ...quiet }), 'use', 'no clock');
  assert.equal(cadenceFor({ now: Infinity, lastTouchAt: T, ...quiet }), 'use', 'an infinite clock is no clock');
  assert.equal(cadenceFor({ now: LONG, lastTouchAt: null, ...quiet }), 'use', 'null is not zero: a touch time that is not a number is "use"');
  assert.equal(cadenceFor({ now: LONG, lastTouchAt: T, inUse: undefined, watched: false }), 'use', 'the in-use read gave no answer');
  assert.equal(cadenceFor({ now: LONG, lastTouchAt: T, inUse: 0, watched: false }), 'use', 'a flag that is not a boolean is not "nobody"');
  assert.equal(cadenceFor({ now: LONG, lastTouchAt: T, inUse: false, watched: null }), 'use', 'a watch that is not a boolean is not "nobody"');
  assert.equal(cadenceFor({ now: T, lastTouchAt: LONG, ...quiet }), 'use', 'a clock that went backwards is not believed');
  assert.equal(cadenceFor(), 'use', 'nothing at all');
});

test('the idle gap is slower than the in-use gap — and not so slow that a command waits out its life', () => {
  assert.ok(IDLE_POLL_MS > POLL_MS, 'the whole point of the cadence');
  assert.ok(IDLE_POLL_MS <= 15 * 1000, 'the bound below is the real ceiling; this is the readable one');
});

test('an idle poll never lets a momentary command expire on arrival: its wait, the tick and TWO sends fit inside the shortest life', () => {
  const shortest = Math.min(...Object.values(COMMANDS).map((c) => c.ttl));
  // ping is the shortest life. A send can take two timeouts: rtdb.write retries on the other route
  // after a timeout (outside the ALT_ROUTE_PROBE_MS window), so the bound counts two sends (v1.3.1).
  assert.ok(shortest >= 30 * 1000, 'the catalog floor this bound was drawn against (ping, 30 s since v1.3.1)');
  assert.ok(IDLE_POLL_MS + TICK_MS + 2 * SEND_TIMEOUT_MS < shortest,
    `idle wait ${IDLE_POLL_MS} + tick ${TICK_MS} + two sends of ${SEND_TIMEOUT_MS} must stay under the shortest life ${shortest}`);
});
