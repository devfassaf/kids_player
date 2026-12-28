// call-review-fixes.test.mjs — the v1.3.2 independent review's fixes to the call's lock and ring rules (docs/REMOTE_CONTROL.md
// §14.5). Each test is numbered as the review numbered its finding. The pure rules are checked here in node; the glue is
// the DOM and the native side, which node cannot run, so the source guards pin where app.js and callroom.js use them:
//   1 the rest edge rests only on a rest that HOLDS now (restingNow), never on a break still counting down;
//   2 a locked tablet dials no one: the room's `locked` is read synchronously from the held windows, and a reader that fails is locked;
//   3 a new peer link is given the room's look, never the session's 'none';
//   4 a fresh lens runs the room's mute hook before it opens (createLensShare's beforeOpen, set by the room);
//   5 a refused ring ends the native ring, except 'not-foreground' (there the native ring IS the ring) and 'locked' (it never rang);
//   6 a call refused at the gate stops no native ring when the refusal is 'locked': a parent's ring must not be silenced by it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { restingNow, refusalEndsNativeRing, callLockWindows } from '../www/js/remotelogic.js';

test('a lock source may be a LIST of windows, one per profile (v1.3.2, review B1): a null is no window, and each window answers for its own time', () => {
  const ws = callLockWindows({ scheduled: [{ from: 900, until: 1500 }, null, { from: 2000, until: 3000 }, { from: 100, until: 500 }] }, 1000);
  assert.deepEqual(ws, [[900, 1500], [2000, 3000]], 'the list was not read window by window, or a window that is over stayed');
  assert.equal(restingNow({ scheduled: [{ from: 900, until: 1500 }, null] }, 1000), true, 'a rest break in a list does not hold the rest edge');
  assert.equal(restingNow({ scheduled: [{ from: 900, until: 1500 }, null] }, 1500), false, 'a window that is over still holds');
  assert.equal(restingNow({ scheduled: [null, { from: 2000, until: 3000 }] }, 2500), true, 'the second window of a list is not read');
  assert.deepEqual(callLockWindows({ contain: ['x', 5, { from: 'a', until: 3 }] }, 1000), [], 'junk in a list counts as a window');
  assert.deepEqual(callLockWindows({ scheduled: { from: 900, until: 1500 } }, 1000), [[900, 1500]], 'a single window stopped being one');
});
import { scheduledLockWindow } from '../www/js/plan.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const APP = read('www/js/app.js');
const ROOM = read('www/js/callroom.js');
const MIN = 60000;
const NOW = 1_800_000_000_000;

test('1 — the rest edge rests only on a rest that HOLDS now: a break still counting down is not a rest; a due or entered break is', () => {
  const counting = scheduledLockWindow({ now: NOW, armedAt: NOW, afterMin: 10, durationMin: 20 });
  assert.deepEqual(counting, { from: NOW + 10 * MIN, until: NOW + 30 * MIN }, 'the countdown holds a window from its deadline');
  assert.equal(restingNow({ scheduled: counting }, NOW), false, 'a counting break is not a rest yet');
  const due = scheduledLockWindow({ now: NOW, armedAt: NOW - 15 * MIN, afterMin: 10, durationMin: 20 });
  assert.equal(restingNow({ scheduled: due }, NOW), true, 'a break whose deadline has passed holds now');
  const entered = scheduledLockWindow({ now: NOW, armedAt: NOW - 15 * MIN, lockedUntil: NOW + 5 * MIN, afterMin: 10, durationMin: 20 });
  assert.equal(restingNow({ scheduled: entered }, NOW), true, 'an entered break holds until its end');
});

test('1 — a phone\'s standing lock is a rest only once it holds: one that has not begun is not, and nothing at all is not', () => {
  assert.equal(restingNow({ remote: { from: NOW + MIN, until: NOW + 2 * MIN } }, NOW), false, 'a lock that has not begun');
  assert.equal(restingNow({ remote: { from: 0, until: NOW + MIN } }, NOW), true, 'a lock that holds');
  assert.equal(restingNow({ remote: null, scheduled: null }, NOW), false, 'no lock');
  assert.equal(restingNow({}, NOW), false, 'no sources at all');
});

test('5 — a refused ring ends the native ring, except the two answers that must not', () => {
  for (const code of ['call-busy', 'video-off', 'native', 'call-off', 'no-permission', 'busy', 'parent-screen', 'room-full', 'bad', 'error']) {
    assert.equal(refusalEndsNativeRing(code), true, code + ' is a refusal: the ring ends');
  }
  assert.equal(refusalEndsNativeRing('not-foreground'), false, 'not-foreground: the native ring IS the ring, and the caller\'s wake asks again');
  assert.equal(refusalEndsNativeRing('locked'), false, 'locked: a non-parent\'s call under a lock never rang natively');
  for (const junk of [null, undefined, '', 'ok', 0, {}]) {
    assert.equal(refusalEndsNativeRing(junk), false, 'not a refusal: ' + String(junk));
  }
});

test('1 — app.js: the rest edge reads restingNow over the phone\'s lock and the profile\'s break (no longer "either one is set")', () => {
  assert.match(APP, /callRestEdge\(restingNow\(\{ remote: s\.remote, scheduled: s\.scheduled \}, s\.now\)\);/);
  assert.doesNotMatch(APP, /callRestEdge\(!!s\.remote \|\| !!s\.scheduled\)/, 'the old edge read a countdown as a rest');
});

test('2 — the dial reads the lock first, synchronously, before it looks at any pair; a lock that is not read yet reads as locked', () => {
  assert.match(ROOM, /function lockedNow\(\) \{\n    if \(!isFn\(deps\.locked\)\) return false;\n    return safe\(\(\) => deps\.locked\(\) === true, true\);\n  \}/);
  const dial = ROOM.slice(ROOM.indexOf('async function dial(arg)'), ROOM.indexOf('async function hangup('));
  const at = dial.indexOf("if (lockedNow()) return { ok: false, code: 'locked' };");
  assert.ok(at > 0, 'the dial refuses a locked device');
  assert.ok(at < dial.indexOf('pairs.get(deviceId)'), 'and does so before it looks at any pair');
  assert.ok(at < dial.indexOf("makePair(deviceId, 'caller')"), 'and before it makes one');
  assert.match(APP, /let callLockWindowsHeld = null;/);
  assert.match(APP, /function callLockedHereNow\(\) \{\n  return callLockWindowsHeld === null \? true : callLockedAt\(callLockWindowsHeld, Date\.now\(\)\);\n\}/);
  assert.match(APP, /callLockWindowsHeld = windows; \/\/ the synchronous reader/);
  assert.match(APP, /locked: \(\) => callLockedHereNow\(\)/);
});

test('3 — the room\'s media answers the session\'s filter with the room\'s look, so no link is told "none"', () => {
  // v1.3.2 (call-effects): the room's look goes to the lens through pushLook, which gives the EFFECTIVE look (the plain
  // picture while the device's effects are off). The filter answer keeps its promise: it is the room's look, never "none".
  assert.match(ROOM, /setFilterCss: \(\) => \{ pushLook\(\); return true; \}/);
  assert.match(ROOM, /function pushLook\(\) \{\s*safe\(\(\) => \{ if \(isFn\(deps\.media\.setLook\)\) deps\.media\.setLook\(effectiveLook\(look, effects\)\); \}\);\s*\}/);
});

test('4 — the room hands its mute to the lens as the lens opens, and the share runs the hook before the media\'s open', () => {
  assert.match(ROOM, /const share = createLensShare\(deps\.media, \(\) => \{ if \(muted && isFn\(deps\.media\.setMuted\)\) safe\(\(\) => deps\.media\.setMuted\(true\)\); \}\);/);
  assert.match(ROOM, /if \(isFn\(beforeOpen\)\) safe\(\(\) => beforeOpen\(\)\);[^\n]*\n\s+return media\.openLens\(null\);/);
});

test('5 — app.js: every refusal of a ring goes through refusalEndsNativeRing (judged, the room\'s own, and no room at all); a cancel with no ring ends it too', () => {
  assert.match(APP, /if \(judged\) \{ if \(refusalEndsNativeRing\(judged\)\) void callRingStop\(\); return \{ ok: false, code: judged \}; \}/);
  assert.match(APP, /if \(!room\) \{ void callRingStop\(\); return \{ ok: false, code: 'native' \}; \}/);
  assert.match(APP, /if \(refusalEndsNativeRing\(code\)\) void callRingStop\(\);\n    return code === null/);
  assert.match(APP, /const code = callRoom \? callRoom\.cancelRing\(v\.value\.session, from\) : 'no-ring';[\s\S]{0,500}?if \(code !== null\) void callRingStop\(\);/);
});

test('6 — app.js: a call refused at the gate stops the native ring only when refusalEndsNativeRing says so; a locked non-parent\'s call never does', () => {
  assert.match(APP, /if \(refuse\) \{ if \(type === 'call' && refusalEndsNativeRing\(refuse\)\) void callRingStop\(\); return \{ ok: false, code: refuse \}; \}/);
  assert.doesNotMatch(APP, /if \(refuse\) \{ if \(type === 'call'\) void callRingStop\(\);/, 'the old stop silenced a parent\'s ring');
});
