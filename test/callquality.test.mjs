// callquality.js — the quality policy of a live call's outgoing picture (docs/REMOTE_CONTROL.md §14.4).
//
// What is pinned here: the approved shed order (stickers, then the filter's drawing, then resolution and frame rate,
// then the bitrate), audio never in it, the hysteresis (one step per run of samples, down fast and up slow), the
// statistics read from plain rows (the browser's RTCStatsReport is converted in peek.js), the worst-of merge over a
// mesh, the approved sentence word for word, and the rule that an avatar is never shed. Every reader is fed junk too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as Q from '../www/js/callquality.js';

const throwing = new Proxy({}, { get() { throw new Error('boom'); }, has() { throw new Error('boom'); }, ownKeys() { throw new Error('boom'); } });
const getterThrows = Object.defineProperty({}, 'known', { get() { throw new Error('boom'); }, enumerable: true });
const label = (j) => { try { return String(j); } catch { return 'junk'; } };
const JUNK = [null, undefined, NaN, 0, 7, -1, Infinity, '', 'x', [], [1, 2], {}, true, false, throwing, getterThrows, () => 1, Symbol('s')];

const GOOD = { known: true, cpu: false, bandwidth: false, rttMs: 60, lossPct: 0, fps: 15, height: 480 };
const BAD_RTT = { known: true, cpu: false, bandwidth: false, rttMs: 900, lossPct: 0, fps: 15, height: 480 };
const GREY = { known: true, cpu: false, bandwidth: false, rttMs: 300, lossPct: 0, fps: 15, height: 480 };
const CPU = { known: true, cpu: true, bandwidth: false, rttMs: 60, lossPct: 0, fps: 9, height: 480 };
const UNKNOWN = { known: false, cpu: false, bandwidth: false, rttMs: null, lossPct: null, fps: null, height: null };

/** Runs the policy over a sequence of samples; returns the final state and the levels seen after each step. */
function run(samples, start = Q.startQuality()) {
  let s = start;
  const seen = [];
  for (const x of samples) {
    s = Q.nextQuality(s, x);
    seen.push(s.level);
  }
  return { s, seen };
}

test('the module imports nothing and names no capture API, and calls neither stats nor parameters itself', () => {
  const src = readFileSync(new URL('../www/js/callquality.js', import.meta.url), 'utf8');
  assert.deepEqual([...src.matchAll(/^\s*import\b/gm)], []);
  assert.doesNotMatch(src, /\bimport\s*\(/);
  for (const name of ['getUserMedia', 'MediaRecorder', 'RTCPeerConnection', 'getStats', 'setParameters', 'getParameters', 'replaceTrack', 'captureStream', 'geolocation']) {
    assert.ok(!src.includes(name), name);
  }
});

test('the statistics interval is 2 seconds, and the hysteresis is 2 bad samples down and 10 good ones up', () => {
  assert.equal(Q.CALL_STATS_MS, 2000);
  assert.equal(Q.QUALITY_DOWN_SAMPLES, 2);
  assert.equal(Q.QUALITY_UP_SAMPLES, 10);
  assert.equal(Q.QUALITY_FULL_FPS, 15);
  assert.ok(Q.QUALITY_RTT_OK_MS < Q.QUALITY_RTT_BAD_MS);
  assert.ok(Q.QUALITY_LOSS_OK_PCT < Q.QUALITY_LOSS_BAD_PCT);
});

test('the approved child sentence is word for word, with the ASCII apostrophe', () => {
  assert.equal(Q.QUALITY_BUBBLE, "הפיצ'ר לא זמין עכשיו, כי השיחה ירדה באיכות. כשהיא תתייצב, הוא יחזור.");
});

test('the levels are frozen, start at full quality and shed in the approved order', () => {
  assert.ok(Object.isFrozen(Q.QUALITY_LEVELS));
  for (const l of Q.QUALITY_LEVELS) assert.ok(Object.isFrozen(l));
  assert.equal(Q.QUALITY_MAX, Q.QUALITY_LEVELS.length - 1);
  const full = Q.QUALITY_LEVELS[0];
  assert.deepEqual({ ...full }, { stickers: true, filter: true, scale: 1, maxFps: 15, maxBitrate: 0 });
  // the order: a feature is shed before the next one, and the sender's limits only ever get tighter
  const first = (pred) => Q.QUALITY_LEVELS.findIndex(pred);
  const stickersOff = first((l) => !l.stickers);
  const filterOff = first((l) => !l.filter);
  const scaled = first((l) => l.scale > 1);
  const capped = first((l) => l.maxBitrate > 0);
  assert.equal(stickersOff, 1);
  assert.equal(filterOff, 2);
  assert.ok(stickersOff < filterOff && filterOff < scaled && scaled < capped, 'stickers, filter, resolution/fps, bitrate');
  for (let i = 1; i < Q.QUALITY_LEVELS.length; i++) {
    const a = Q.QUALITY_LEVELS[i - 1];
    const b = Q.QUALITY_LEVELS[i];
    assert.ok(b.scale >= a.scale && b.maxFps <= a.maxFps, 'monotone ' + i);
    assert.ok(!b.stickers || a.stickers, 'a feature never comes back by itself at ' + i);
    assert.ok(!b.filter || a.filter, 'a feature never comes back by itself at ' + i);
    if (a.maxBitrate > 0) assert.ok(b.maxBitrate > 0 && b.maxBitrate <= a.maxBitrate, 'bitrate caps only tighten at ' + i);
  }
  // no level carries an audio field: audio is never shed
  for (const l of Q.QUALITY_LEVELS) assert.deepEqual(Object.keys(l).sort(), ['maxBitrate', 'maxFps', 'scale', 'stickers', 'filter'].sort());
});

test('readSample reads the outbound video, the nominated pair (seconds to ms) and the remote fraction lost', () => {
  const rows = [
    { type: 'outbound-rtp', kind: 'video', qualityLimitationReason: 'cpu', framesPerSecond: 9, frameHeight: 360 },
    { type: 'candidate-pair', nominated: true, currentRoundTripTime: 0.12 },
    { type: 'remote-inbound-rtp', kind: 'video', fractionLost: 0.03 }
  ];
  assert.deepEqual(Q.readSample(rows), { known: true, cpu: true, bandwidth: false, rttMs: 120, lossPct: 3, fps: 9, height: 360 });
  // a candidate pair that is not nominated is not the link in use
  assert.equal(Q.readSample([{ type: 'candidate-pair', nominated: false, currentRoundTripTime: 0.9 }]).known, false);
  assert.equal(Q.readSample([{ type: 'candidate-pair', selected: true, currentRoundTripTime: 0.9 }]).rttMs, 900);
  // audio rows are not the picture
  assert.equal(Q.readSample([{ type: 'outbound-rtp', kind: 'audio', qualityLimitationReason: 'cpu' }]).known, false);
  assert.equal(Q.readSample([{ type: 'outbound-rtp', mediaType: 'video', qualityLimitationReason: 'bandwidth' }]).bandwidth, true);
  assert.equal(Q.readSample([{ type: 'outbound-rtp', kind: 'video', qualityLimitationReason: 'bandwidth' }]).bandwidth, true);
  // an impossible value is no value
  assert.equal(Q.readSample([{ type: 'remote-inbound-rtp', kind: 'video', fractionLost: 4 }]).known, false);
  assert.equal(Q.readSample([{ type: 'candidate-pair', nominated: true, currentRoundTripTime: -1 }]).known, false);
  assert.equal(Q.readSample([{ type: 'outbound-rtp', kind: 'video', framesPerSecond: NaN }]).fps, null);
});

test('readSample is total: junk rows and junk shapes give an unknown sample', () => {
  for (const j of JUNK) {
    const s = Q.readSample(j);
    assert.equal(s.known, false);
  }
  assert.equal(Q.readSample([null, 'x', 4, throwing, getterThrows]).known, false);
});

test('mergeSamples takes the WORST of a mesh and skips unknown samples', () => {
  const m = Q.mergeSamples([GOOD, GREY, CPU, UNKNOWN]);
  assert.equal(m.known, true);
  assert.equal(m.cpu, true);
  assert.equal(m.rttMs, 300);
  assert.equal(m.fps, 9);
  assert.equal(Q.mergeSamples([UNKNOWN, null, 3]).known, false);
  assert.equal(Q.mergeSamples(JUNK.filter((j) => !Array.isArray(j))).known, false);
  assert.equal(Q.mergeSamples([{ known: true, rttMs: 'x', lossPct: 4, fps: null }]).lossPct, 4);
});

test('two bad samples in a row step DOWN one level; one bad sample does not', () => {
  const one = run([BAD_RTT]);
  assert.equal(one.s.level, 0);
  assert.equal(one.s.bad, 1);
  const two = run([BAD_RTT, BAD_RTT]);
  assert.equal(two.s.level, 1);
  assert.equal(two.s.bad, 0, 'the streak restarts after a step');
  assert.equal(two.seen.join(','), '0,1');
});

test('a step is never more than one level at a time, and the most shed level holds', () => {
  const many = run(new Array(40).fill(CPU));
  assert.equal(many.s.level, Q.QUALITY_MAX);
  assert.equal(many.seen.every((l, i) => i === 0 || Math.abs(l - many.seen[i - 1]) <= 1), true);
  // at the top, more bad samples change nothing and the streak stays capped
  assert.equal(many.s.bad <= Q.QUALITY_DOWN_SAMPLES, true);
});

test('ten good samples in a row step UP one level, and nine do not', () => {
  const down = run(new Array(2 * 3).fill(CPU)).s; // level 3
  assert.equal(down.level, 3);
  const nine = run(new Array(9).fill(GOOD), down);
  assert.equal(nine.s.level, 3);
  assert.equal(nine.s.good, 9);
  const ten = run(new Array(10).fill(GOOD), down);
  assert.equal(ten.s.level, 2);
  assert.equal(ten.s.good, 0);
});

test('hysteresis: alternating bad and good samples never step down, and a grey sample resets both streaks', () => {
  const alt = run([BAD_RTT, GOOD, BAD_RTT, GOOD, BAD_RTT, GOOD, BAD_RTT, GOOD]);
  assert.equal(alt.s.level, 0);
  const down = run([CPU, CPU]).s;
  // nine good, a grey one, nine good: the grey sample resets the run, so no step up happens
  const broken = run([...new Array(9).fill(GOOD), GREY, ...new Array(9).fill(GOOD)], down);
  assert.equal(broken.s.level, 1);
  assert.equal(broken.seen.includes(0), false);
  // a grey sample between bad ones resets the bad streak too
  const grey = run([BAD_RTT, GREY, BAD_RTT]);
  assert.equal(grey.s.level, 0);
});

test('an UNKNOWN sample changes nothing, not even the streaks', () => {
  const s0 = Q.nextQuality(Q.startQuality(), BAD_RTT);
  const s1 = Q.nextQuality(s0, UNKNOWN);
  assert.equal(s1.bad, 1);
  assert.equal(s1.level, 0);
  assert.equal(s1.changed, false);
  const bad2 = Q.nextQuality(s1, BAD_RTT);
  assert.equal(bad2.level, 1, 'the unknown sample sat between two bad ones and did not reset the run');
});

test('the reasons: cpu, bandwidth, rtt and loss are named, and a good sample names none', () => {
  assert.equal(Q.nextQuality(Q.startQuality(), CPU).why, 'cpu');
  assert.equal(Q.nextQuality(Q.startQuality(), { ...GOOD, bandwidth: true }).why, 'bandwidth');
  assert.equal(Q.nextQuality(Q.startQuality(), BAD_RTT).why, 'rtt');
  assert.equal(Q.nextQuality(Q.startQuality(), { ...GOOD, lossPct: 9 }).why, 'loss');
  assert.equal(Q.nextQuality(Q.startQuality(), GOOD).why, '');
  assert.equal(Q.nextQuality(Q.startQuality(), GREY).why, '');
});

test('a loss or a round trip between the OK and the BAD thresholds is grey, not good (no step up)', () => {
  const down = run([CPU, CPU]).s;
  const grey = run(new Array(20).fill({ ...GOOD, lossPct: Q.QUALITY_LOSS_OK_PCT + 0.5 }), down);
  assert.equal(grey.s.level, 1);
  assert.equal(grey.s.good, 0);
});

test('nextQuality is total: junk states and junk samples give the start state, never a throw', () => {
  for (const j of JUNK) {
    const s = Q.nextQuality(j, j);
    assert.equal(typeof s.level, 'number');
    assert.ok(s.level >= 0 && s.level <= Q.QUALITY_MAX);
    assert.equal(s.changed, false);
  }
  assert.equal(Q.nextQuality({ level: 99, bad: -5, good: 'x' }, UNKNOWN).level, Q.QUALITY_MAX);
  assert.equal(Q.nextQuality({ level: -3 }, UNKNOWN).level, 0);
});

test('levelOf clamps and reads junk as full quality', () => {
  assert.equal(Q.levelOf(3.9), 3);
  assert.equal(Q.levelOf(-2), 0);
  assert.equal(Q.levelOf(100), Q.QUALITY_MAX);
  // a finite number above the top level is the top level; anything else (not a number, not finite) is full quality
  for (const j of JUNK) assert.equal(Q.levelOf(j), typeof j === 'number' && Number.isFinite(j) ? Math.min(Q.QUALITY_MAX, Math.max(0, Math.floor(j))) : 0, label(j));
});

test('shedOf and senderPlanOf read the table; the sender plan carries no audio', () => {
  assert.deepEqual(Q.shedOf(0), { stickers: false, filter: false });
  assert.deepEqual(Q.shedOf(1), { stickers: true, filter: false });
  assert.deepEqual(Q.shedOf(2), { stickers: true, filter: true });
  assert.deepEqual(Q.senderPlanOf(0), { scale: 1, maxFps: 15, maxBitrate: 0 });
  assert.deepEqual(Q.senderPlanOf(Q.QUALITY_MAX), { scale: 2.5, maxFps: 8, maxBitrate: 150000 });
  for (const j of JUNK) assert.deepEqual(Q.senderPlanOf(j), Q.senderPlanOf(Q.levelOf(j)), label(j));
});

test('featureBubble: the sentence only when a feature the child chose is actually shed', () => {
  assert.equal(Q.featureBubble(0, { stickers: true, filter: true }), '');
  assert.equal(Q.featureBubble(1, { stickers: true, filter: false }), Q.QUALITY_BUBBLE);
  assert.equal(Q.featureBubble(1, { stickers: false, filter: true }), '');
  assert.equal(Q.featureBubble(2, { stickers: false, filter: true }), Q.QUALITY_BUBBLE);
  assert.equal(Q.featureBubble(6, {}), '');
  assert.equal(Q.featureBubble(6, null), '');
  // an avatar is never shed, so a child who has only an avatar never reads the sentence
  assert.equal(Q.featureBubble(Q.QUALITY_MAX, { avatar: true }), '');
  for (const j of JUNK) assert.equal(Q.featureBubble(j, j), '');
});

test('pictureMode: an avatar replaces the camera and is never shed to it; the drawing is shed to the camera at level 2', () => {
  assert.equal(Q.pictureMode({ avatar: 'kippah', level: 0, canvasPath: true }), 'avatar');
  assert.equal(Q.pictureMode({ avatar: 'kippah', level: 6, canvasPath: true }), 'avatar', 'an avatar is never shed to the camera');
  assert.equal(Q.pictureMode({ avatar: 'kippah', level: 0, canvasPath: false }), 'blank', 'no canvas: the camera is switched off, never sent');
  assert.equal(Q.pictureMode({ avatar: 'none', level: 0, canvasPath: true }), 'filtered');
  assert.equal(Q.pictureMode({ avatar: 'none', level: 1, canvasPath: true }), 'filtered', 'stickers go first; the drawing stays');
  assert.equal(Q.pictureMode({ avatar: 'none', level: 2, canvasPath: true }), 'raw', 'the drawing is shed: the camera as it is');
  assert.equal(Q.pictureMode({ avatar: 'none', level: 0, canvasPath: false }), 'raw', 'no canvas here: the camera as it is, as in v1.3.0');
  assert.equal(Q.pictureMode({ avatar: '', level: 0, canvasPath: true }), 'filtered', 'an empty name is no avatar');
  assert.equal(Q.pictureMode({ avatar: 'nope', level: 0, canvasPath: true }), 'avatar', 'an unknown avatar draws nothing and sends no camera: the fail-safe');
  for (const j of JUNK) assert.ok(['filtered', 'raw', 'avatar', 'blank'].includes(Q.pictureMode(j)), String(typeof j));
  assert.equal(Q.pictureMode(null), 'raw');
});
