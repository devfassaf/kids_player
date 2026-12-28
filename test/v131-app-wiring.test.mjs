// v131-app-wiring.test.mjs — source guards for the app.js changes of v1.3.1 that node cannot run.
//
// app.js is a browser module (it imports the whole page), so these read its text, the way
// remote-wiring.test.mjs does. Each guard names the review item it holds (PLAN-1.3.1.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const APP = readFileSync(new URL('../www/js/app.js', import.meta.url), 'utf8');

/** A top-level function, from its header to the first line that is exactly "}" (the house style). */
function topLevel(marker) {
  const at = APP.indexOf(marker);
  if (at < 0) return '';
  const end = APP.indexOf('\n}\n', at);
  return end < 0 ? '' : APP.slice(at, end + 2);
}

test('item 4: the clip sweep counts retention on the SERVER clock, measured by this session, never the device clock', () => {
  const body = topLevel('function sweepPeekClips(');
  assert.ok(body.length > 0, 'sweepPeekClips is found');
  assert.ok(!/Date\.now\(/.test(body), 'the device clock decides what a retention sweep deletes — a device a day fast would delete clips a day young');
  assert.ok(/remoteNow\(\)/.test(body) && /serverNow\(\)/.test(body), 'the server clock is the one the sweep reads');
  assert.ok(/state\(\)\.clock === true/.test(body), 'a clock this session has not measured reads as NO clock, and nothing is removed');
  assert.ok(/driveMedia\.sweepClips\(now\)/.test(body), 'the sweep is handed the server time it was measured with');
});

test('item 7: a call dialled while this device is capturing a peek is refused before anything is raised or sent', () => {
  const dial = topLevel('async function callDial(');
  assert.ok(dial.length > 0, 'callDial is found');
  const refuse = dial.indexOf("peekCapture.state() === 'capturing'");
  assert.ok(refuse >= 0, 'callDial asks the peek capture whether it is capturing');
  assert.ok(refuse < dial.indexOf('remoteHoldVideo'), 'the refusal comes BEFORE the caller\'s call card is raised');
  // v1.3.2: the dial is the room's (callroom.dial); the session engine's dial went with the session engine
  assert.ok(refuse < dial.indexOf('room.dial('), 'the refusal comes BEFORE the dial is sent');
});

test('item 7 (decision): a ring under the rest lock stays allowed — the callee\'s facts carry no lock', () => {
  const facts = topLevel('async function callStatus(');
  assert.ok(facts.length > 0, 'callStatus is found');
  assert.ok(!/lock/i.test(facts), 'callStatus reads no lock: judgeRing does not refuse a ring under the rest lock (the decision in PLAN-1.3.1.md)');
});
