// call-ring-rules.test.mjs — the pure rules of a call's RING (v1.3.2, docs/REMOTE_CONTROL.md §14.4): the
// melody's timeline, which the in-app ring plays and the native ring must match (calllogic.callRingPlan), and the
// kind of wake a command needs before it can reach a tablet (remotelogic.callWakeKind). Both are total: junk in,
// a safe answer out, never a throw.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CALL_RING_MS, CALL_RING_NOTES, CALL_RING_CYCLE_MS, CALL_REACH_MS, CALL_ACK_WAIT_MS, CALL_WAKE_WAIT_MS, callRingPlan } from '../www/js/calllogic.js';
import { WAKE_TIMEOUT_MS, WAKE_ONLINE_MAX_MS } from '../www/js/wakeclient.js';
import { callWakeKind } from '../www/js/remotelogic.js';

const HZ = new Set(CALL_RING_NOTES.map((n) => n.hz));
const SESSION = 's' + 'd'.repeat(19);

test('the ring plan is a contiguous timeline from 0: no gap, no overlap, and it ends exactly at the ring length (v1.3.2)', () => {
  for (const ms of [1, 500, 1479, 1480, 1481, 5000, CALL_RING_MS]) {
    const plan = callRingPlan(ms);
    assert.ok(plan.length > 0, 'a positive ring has no notes for ' + ms);
    let at = 0;
    for (const n of plan) {
      assert.equal(n.at, at, `a gap or an overlap at ${n.at} ms in a ${ms} ms ring`);
      assert.ok(n.ms > 0, `a note of no length in a ${ms} ms ring`);
      at += n.ms;
    }
    assert.equal(at, ms, `a ${ms} ms ring plays ${at} ms`);
  }
});

test('a ring never plays past CALL_RING_MS, however long it was asked for (v1.3.2)', () => {
  const plan = callRingPlan(CALL_RING_MS * 3);
  const last = plan[plan.length - 1];
  assert.equal(last.at + last.ms, CALL_RING_MS, 'the ring ran past its length');
});

test('a short ring is cut to fit: the last note ends with the ring (v1.3.2)', () => {
  assert.deepEqual(callRingPlan(200).map((n) => [n.at, n.hz, n.ms]), [[0, 523.25, 120], [120, 659.25, 80]]);
});

test("the plan repeats the melody cycle by cycle, keeps its rests, and plays only the in-app ring's notes (v1.3.2)", () => {
  const plan = callRingPlan(CALL_RING_MS);
  const cycle = CALL_RING_NOTES.length;
  assert.equal(plan[cycle].at, CALL_RING_CYCLE_MS, 'the second cycle does not start where the first one ends');
  assert.equal(plan[cycle].hz, plan[0].hz, 'the second cycle is not the same melody');
  for (const n of plan) assert.ok(HZ.has(n.hz), 'a note the in-app ring does not play: ' + n.hz);
  assert.ok(plan.some((n) => n.hz === 0), 'the rests are gone — the melody would run its notes together');
});

test('a ring length that cannot be read is an EMPTY plan, never a throw: a silent ring, not a guessed one (v1.3.2)', () => {
  for (const junk of [undefined, null, 0, -1, NaN, Infinity, -Infinity, '40000', {}, [], true]) {
    assert.deepEqual(callRingPlan(junk), [], 'a junk ring length made notes: ' + String(junk));
  }
});

test('a call\'s RING is the one command that needs a call wake; a cancel and every other command need none (v1.3.2)', () => {
  assert.equal(callWakeKind('call', { action: 'ring', session: SESSION, name: 'אמא' }), 'call');
  assert.equal(callWakeKind('call', { action: 'cancel', session: SESSION }), null, 'a cancel took a call wake — it withdraws a ring that is over');
  for (const type of ['volume', 'screen', 'pause', 'play', 'peek', 'media', 'locate', 'contain', 'message', undefined]) {
    assert.equal(callWakeKind(type, { action: 'ring', session: SESSION }), null, `${String(type)} took a call wake`);
  }
});

test('no note of a ring is of no length, and none starts at or after the ring ends, for every whole length up to two seconds: a note that starts exactly at the end is not a note (v1.3.2)', () => {
  for (let ms = 1; ms <= 2000; ms++) {
    for (const n of callRingPlan(ms)) {
      assert.ok(n.ms > 0, `a note of no length (${n.ms} ms, at ${n.at}) in a ${ms} ms ring`);
      assert.ok(n.at < ms, `a note starts at ${n.at} ms, after a ${ms} ms ring ends`);
    }
  }
});

test('callWakeKind is total: junk in, null out, and the action is matched exactly (v1.3.2)', () => {
  for (const value of [undefined, null, 'ring', 0, [], true, { action: 'Ring' }, { action: 'ring ' }]) {
    assert.equal(callWakeKind('call', value), null, `${JSON.stringify(value)} asked for a call wake`);
  }
  assert.equal(callWakeKind(), null);
  assert.equal(callWakeKind(null, null), null);
});

test('the ring tune is pinned note for note: changing it is a product decision, not a refactor (v1.3.2)', () => {
  assert.deepEqual(CALL_RING_NOTES.map((n) => [n.hz, n.ms]), [
    [523.25, 120], [659.25, 120], [783.99, 120], [1046.5, 360], [783.99, 120], [659.25, 120], [0, 500]
  ]);
});

test('the reach window outlasts the waits the dial performs, in order: wake, online, receipt, forced wake, re-ask, receipt (v1.3.2)', () => {
  const chain = WAKE_TIMEOUT_MS + WAKE_ONLINE_MAX_MS + CALL_ACK_WAIT_MS // the first send
    + WAKE_TIMEOUT_MS + CALL_WAKE_WAIT_MS + CALL_ACK_WAIT_MS; // the forced wake, the wait, the re-send
  assert.equal(chain, 115000, 'the waits the dial performs changed — re-derive CALL_REACH_MS from them (calllogic.js)');
  assert.ok(CALL_REACH_MS >= chain, `a ring taken at ${chain} ms would find its caller gone (reach ${CALL_REACH_MS} ms)`);
});
