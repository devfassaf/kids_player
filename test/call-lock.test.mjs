// call-lock.test.mjs — the LOCK WINDOWS a call's ring obeys (v1.3.2, docs/REMOTE_CONTROL.md §14.5).
//
// A call from a device that is not a parent's must not ring a tablet that is under a lock of ANY kind — the
// rest break, a lock a phone set, a folder or site lock (the user's decision: "כל נעילה"). The tablet keeps
// the windows in which it is locked, so the native ring can refuse without the app open: each window is a
// [from, until) pair of absolute ms. These tests pin the pure rules that make the windows (and the JS gate
// that reads the same windows): what holds, when it ends, and what is never a window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CALL_LOCK_FOREVER, callLockWindows, callLockedAt, commandGate, remoteLockWindow } from '../www/js/remotelogic.js';
import { scheduledLockWindow, containLockWindow } from '../www/js/plan.js';

const MIN = 60000;
const NOW = 1_800_000_000_000;

test('the forever end is the largest integer that JSON and Java both read exactly', () => {
  assert.equal(CALL_LOCK_FOREVER, Number.MAX_SAFE_INTEGER);
});

test('a lock that holds now is one window [from, until); a window that is over at now is dropped', () => {
  assert.deepEqual(callLockWindows({ remote: { from: 0, until: NOW + MIN } }, NOW), [[0, NOW + MIN]]);
  assert.deepEqual(callLockWindows({ remote: { from: 0, until: NOW } }, NOW), []);
  assert.deepEqual(callLockWindows({ remote: { from: 0, until: NOW - 1 } }, NOW), []);
});

test('a lock that has not begun is a window from its start; an empty or backwards window is dropped', () => {
  const later = { from: NOW + 5 * MIN, until: NOW + 6 * MIN };
  assert.deepEqual(callLockWindows({ remote: later }, NOW), [[NOW + 5 * MIN, NOW + 6 * MIN]]);
  assert.deepEqual(callLockWindows({ remote: { from: NOW + MIN, until: NOW + MIN } }, NOW), []);
  assert.deepEqual(callLockWindows({ remote: { from: NOW + MIN, until: NOW + MIN - 1 } }, NOW), []);
});

test('a lock with no end holds until released: its window reaches the forever end', () => {
  assert.deepEqual(callLockWindows({ contain: { from: 0, until: CALL_LOCK_FOREVER } }, NOW), [[0, CALL_LOCK_FOREVER]]);
});

test('the three sources each give at most one window, so the list holds at most three', () => {
  const w = callLockWindows({
    scheduled: { from: 0, until: NOW + MIN },
    remote: { from: NOW + 2 * MIN, until: NOW + 3 * MIN },
    contain: { from: 0, until: CALL_LOCK_FOREVER }
  }, NOW);
  assert.equal(w.length, 3);
  assert.ok(w.some((p) => p[0] === 0 && p[1] === NOW + MIN));
  assert.ok(w.some((p) => p[0] === NOW + 2 * MIN && p[1] === NOW + 3 * MIN));
  assert.ok(w.some((p) => p[0] === 0 && p[1] === CALL_LOCK_FOREVER));
});

test('junk is no window: no sources, a missing or non-numeric stamp, NaN, a negative start, a null argument', () => {
  assert.deepEqual(callLockWindows({}, NOW), []);
  assert.deepEqual(callLockWindows({ remote: null, scheduled: null, contain: null }, NOW), []);
  assert.deepEqual(callLockWindows({ remote: { from: '0', until: NOW + MIN } }, NOW), []);
  assert.deepEqual(callLockWindows({ remote: { from: 0, until: NaN } }, NOW), []);
  assert.deepEqual(callLockWindows({ remote: { from: -1, until: NOW + MIN } }, NOW), []);
  assert.deepEqual(callLockWindows({ remote: { from: 0 } }, NOW), []);
  assert.deepEqual(callLockWindows(null, NOW), []);
  assert.deepEqual(callLockWindows(undefined, NOW), []);
});

test('callLockedAt: from is inside and until is outside; no windows, or a junk list, holds nothing', () => {
  const w = [[NOW, NOW + MIN]];
  assert.equal(callLockedAt(w, NOW), true);
  assert.equal(callLockedAt(w, NOW + MIN - 1), true);
  assert.equal(callLockedAt(w, NOW + MIN), false);
  assert.equal(callLockedAt(w, NOW - 1), false);
  assert.equal(callLockedAt([], NOW), false);
  assert.equal(callLockedAt(null, NOW), false);
  assert.equal(callLockedAt([[NOW]], NOW), false);
});

test('callLockedAt: a window that never ends holds at any time', () => {
  assert.equal(callLockedAt([[0, CALL_LOCK_FOREVER]], 1), true);
  assert.equal(callLockedAt([[0, CALL_LOCK_FOREVER]], NOW), true);
});

test("a phone's lock: its own start and end; until 0 is until released; a finished, counting-down-to-nothing or junk record is judged", () => {
  assert.deepEqual(remoteLockWindow({ startAt: NOW - MIN, until: NOW + MIN, tablet: false }, NOW), { from: NOW - MIN, until: NOW + MIN });
  assert.deepEqual(remoteLockWindow({ startAt: NOW - MIN, until: 0, tablet: true }, NOW), { from: NOW - MIN, until: CALL_LOCK_FOREVER });
  assert.deepEqual(remoteLockWindow({ startAt: NOW + MIN, until: NOW + 2 * MIN }, NOW), { from: NOW + MIN, until: NOW + 2 * MIN });
  assert.equal(remoteLockWindow({ startAt: NOW - 2 * MIN, until: NOW - MIN }, NOW), null);
  assert.equal(remoteLockWindow(null, NOW), null);
  assert.equal(remoteLockWindow({ startAt: 'x', until: 0 }, NOW), null);
});

test('the rest break: a window from its deadline for its length while it counts down or is due, and its own end once it holds', () => {
  const armedAt = NOW - 30 * MIN; // armed 30 min ago, after 60 min: due in 30 min
  const due = armedAt + 60 * MIN;
  const dur = 20;
  assert.deepEqual(scheduledLockWindow({ now: NOW, armedAt, afterMin: 60, durationMin: dur }), { from: due, until: due + dur * MIN });
  // due and not entered yet (the app was closed when the deadline passed): the same window, its start already past
  assert.deepEqual(scheduledLockWindow({ now: due + MIN, armedAt, afterMin: 60, durationMin: dur }), { from: due, until: due + dur * MIN });
  // entered: the lock's own end
  assert.deepEqual(scheduledLockWindow({ now: due + MIN, armedAt, lockedUntil: due + 21 * MIN, afterMin: 60, durationMin: dur }), { from: 0, until: due + 21 * MIN });
  // the stamp has run out: nothing holds
  assert.equal(scheduledLockWindow({ now: due + 25 * MIN, armedAt, lockedUntil: due + 21 * MIN, afterMin: 60, durationMin: dur }), null);
});

test('the rest break holds no window when it is off, not armed yet, or its settings are junk', () => {
  assert.equal(scheduledLockWindow({ now: NOW, armedAt: 0, afterMin: 60, durationMin: 20 }), null);
  assert.equal(scheduledLockWindow({ now: NOW, armedAt: NOW, afterMin: 0, durationMin: 20 }), null);
  assert.equal(scheduledLockWindow({ now: NOW, armedAt: NOW - MIN, afterMin: 'x', durationMin: 20 }), null);
  assert.equal(scheduledLockWindow({}), null);
});

test('a folder or site lock holds from now until its end; until 0 is until released; an inactive or expired one holds nothing', () => {
  assert.deepEqual(containLockWindow({ now: NOW, mode: 'folder', folderId: 'f1', until: NOW + MIN }), { from: 0, until: NOW + MIN });
  assert.deepEqual(containLockWindow({ now: NOW, mode: 'folder', folderId: 'f1', until: 0 }), { from: 0, until: CALL_LOCK_FOREVER });
  assert.deepEqual(containLockWindow({ now: NOW, mode: 'site', siteUrl: 'https://example.com/', siteGrain: 'host', until: 0 }), { from: 0, until: CALL_LOCK_FOREVER });
  assert.equal(containLockWindow({ now: NOW, mode: 'folder', folderId: 'f1', until: NOW - 1 }), null);
  assert.equal(containLockWindow({ now: NOW, mode: 'folder', folderId: null, until: 0 }), null);
  assert.equal(containLockWindow({ now: NOW, mode: null }), null);
});

test("a call under ANY lock is refused unless its sender is a parent's device; no other verb reads this (v1.3.2)", () => {
  assert.equal(commandGate('call', { callLocked: true, callerParent: false }), 'locked');
  assert.equal(commandGate('call', { callLocked: true, callerParent: true }), null);
  assert.equal(commandGate('call', { callLocked: false }), null);
  assert.equal(commandGate('call', { locked: true, callerParent: false }), 'locked');
  assert.equal(commandGate('play', { callLocked: true }), null);
});
