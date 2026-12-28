// callquality-bounds.test.mjs — the boundaries, the streaks and the readers of the call-quality policy (v1.3.2 review; the
// survivors of the planted-regression sweep on callquality.js, T4). Every threshold is pinned at its exact value and beside it,
// so a moved constant or a `<` written for a `<=` turns a test red. The behaviour the pins protect is documented in
// docs/REMOTE_CONTROL.md §14.4 and in the header of callquality.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Q from '../www/js/callquality.js';

/** A known sample with the given round trip (ms) and loss (%); the other fields are a healthy call's. */
const at = (rttMs, lossPct = 0) => ({ known: true, cpu: false, bandwidth: false, rttMs, lossPct, fps: 15, height: 480 });

test('T4 streaks: a bad sample breaks the up-streak; a step up reports the change; there is no step below level 0; the step from 1 back to 0 happens', () => {
  assert.equal(Q.nextQuality({ level: 1, bad: 0, good: 5 }, at(900)).good, 0, 'a bad sample ends the run of good ones');
  assert.equal(Q.nextQuality({ level: 2, bad: 0, good: 9 }, at(60)).changed, true, 'a step up says it changed');
  assert.equal(Q.nextQuality({ level: 0, bad: 0, good: 9 }, at(60)).level, 0, 'level 0 has no step up below it');
  assert.equal(Q.nextQuality({ level: 1, bad: 0, good: 9 }, at(60)).level, 0, 'the step from 1 back to 0 happens');
});

test('T4 thresholds at their exact values: 250 ms and 2 % are good; 400 ms and 5 % are grey, not bad; just beyond them they are bad', () => {
  assert.equal(Q.nextQuality({ level: 1, bad: 0, good: 9 }, at(250)).level, 0, 'a round trip of exactly 250 ms is good');
  assert.equal(Q.nextQuality({ level: 1, bad: 0, good: 9 }, at(60, 2)).level, 0, 'a loss of exactly 2 % is good');
  for (const grey of [at(400), at(60, 5)]) {
    const r = Q.nextQuality({ level: 0, bad: 1, good: 0 }, grey);
    assert.equal(r.bad, 0, 'exactly at the bad threshold is grey: the bad streak resets');
    assert.equal(r.level, 0, 'and the level holds');
    assert.equal(r.why, '', 'a grey sample names no reason');
  }
  assert.equal(Q.nextQuality({ level: 0, bad: 1, good: 0 }, at(401)).level, 1, 'a round trip just above 400 ms is bad');
  assert.equal(Q.nextQuality({ level: 0, bad: 1, good: 0 }, at(60, 5.1)).level, 1, 'a loss just above 5 % is bad');
});

test('T4 the grey band: 380 ms and 4 % are neither good nor bad, and a good run beside them is broken; 220 ms and 1.5 % are good', () => {
  const grey380 = Q.nextQuality({ level: 1, bad: 1, good: 3 }, at(380));
  assert.deepEqual([grey380.level, grey380.bad, grey380.good, grey380.why], [1, 0, 0, ''], '380 ms is grey: nothing moves, both streaks reset');
  const grey4 = Q.nextQuality({ level: 1, bad: 1, good: 3 }, at(60, 4));
  assert.deepEqual([grey4.level, grey4.bad, grey4.good, grey4.why], [1, 0, 0, ''], '4 % is grey');
  assert.equal(Q.nextQuality({ level: 1, bad: 0, good: 9 }, at(220)).level, 0, '220 ms is good: the run reaches its step');
  assert.equal(Q.nextQuality({ level: 1, bad: 0, good: 9 }, at(60, 1.5)).level, 0, '1.5 % is good: the run reaches its step');
});

test('T4 the readers: a nominated pair alone makes a sample known, with its round trip in ms; the mesh keeps the worst loss, any bandwidth limit and the lowest height, in either order', () => {
  const pairOnly = Q.readSample([{ type: 'candidate-pair', nominated: true, currentRoundTripTime: 0.25 }]);
  assert.equal(pairOnly.known, true, 'the round trip alone is a reading');
  assert.equal(pairOnly.rttMs, 250, 'seconds in the report, milliseconds out');
  assert.equal(Q.mergeSamples([{ known: true, lossPct: 1 }, { known: true, lossPct: 6 }]).lossPct, 6, 'the mesh keeps the worst loss');
  assert.equal(Q.mergeSamples([{ known: true, lossPct: 6 }, { known: true, lossPct: 1 }]).lossPct, 6, 'the worst loss, whichever link comes first');
  assert.equal(Q.mergeSamples([{ known: true, bandwidth: false }, { known: true, bandwidth: true }]).bandwidth, true, 'any bandwidth limit counts');
  assert.equal(Q.mergeSamples([{ known: true, bandwidth: true }, { known: true, bandwidth: false }]).bandwidth, true, 'whichever link carries it');
  assert.equal(Q.mergeSamples([{ known: true, height: 720 }, { known: true, height: 360 }]).height, 360, 'the lowest height');
});

test('T4 unknown and precedence: an object without known:true is no sample; a CPU limit is named before a bandwidth one; a step down names its reason', () => {
  const r = Q.nextQuality({ level: 1, bad: 0, good: 9 }, {});
  assert.deepEqual([r.level, r.good, r.changed], [1, 9, false], 'an object with no known:true changes nothing');
  assert.equal(Q.nextQuality({ level: 0, bad: 1, good: 0 }, { ...at(60), cpu: true, bandwidth: true }).why, 'cpu', 'CPU is named before bandwidth');
  assert.equal(Q.nextQuality({ level: 0, bad: 1, good: 0 }, at(900)).why, 'rtt', 'the step down names the round trip');
  assert.equal(Q.nextQuality({ level: 0, bad: 1, good: 0 }, at(60, 9)).why, 'loss', 'and the loss');
});

test('T4 the table: every level\'s limits, frozen as a product decision (levels 3 and 5 included)', () => {
  assert.deepEqual(Q.QUALITY_LEVELS.map((l) => ({ ...l })), [
    { stickers: true, filter: true, scale: 1, maxFps: 15, maxBitrate: 0 },
    { stickers: false, filter: true, scale: 1, maxFps: 15, maxBitrate: 0 },
    { stickers: false, filter: false, scale: 1, maxFps: 15, maxBitrate: 0 },
    { stickers: false, filter: false, scale: 1.5, maxFps: 12, maxBitrate: 0 },
    { stickers: false, filter: false, scale: 2, maxFps: 10, maxBitrate: 0 },
    { stickers: false, filter: false, scale: 2, maxFps: 10, maxBitrate: 300000 },
    { stickers: false, filter: false, scale: 2.5, maxFps: 8, maxBitrate: 150000 }
  ]);
});
