// The screen rule and the permanent service's switch (v1.3.0, docs/REMOTE_CONTROL.md §8.2).
//
// What is pinned: which verbs may act while the app is OFF the screen (SILENT_VERBS and
// screenPlan), and when the native service may be started or stopped (servicePlan). Both are
// pure and total — they run on whatever the mailbox and the native bridge hand them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../www/js/remotelogic.js';

const isWant = (name) => Object.prototype.hasOwnProperty.call(L.WANTS, name);

test('the silent verbs are exactly the device\'s own volume and screen, pinned by name', () => {
  assert.deepEqual([...L.SILENT_VERBS], ['volume', 'screen', 'volmax', 'dim']);
  assert.equal(Object.isFrozen(L.SILENT_VERBS), true);
  assert.deepEqual(L.SILENT_VERBS.filter((v) => L.isCommandType(v)), ['volume', 'screen'], 'two commands');
  assert.deepEqual(L.SILENT_VERBS.filter((v) => isWant(v)), ['volmax', 'dim'], 'two wants');
});

test('every silent verb is a real command or a real want — a typo cannot leave a verb silent by accident', () => {
  for (const v of L.SILENT_VERBS) {
    assert.ok(L.isCommandType(v) || isWant(v), `${v} is in the catalog`);
  }
});

test('off the screen, only the silent verbs run: every other command and want waits for the app', () => {
  // Written out by hand, verb by verb. An expectation computed from SILENT_VERBS would only check the code
  // against itself, so a wrong verb in that list could never fail this test (review F8).
  const RUNS_OFF_SCREEN = ['volume', 'screen', 'volmax', 'dim'];
  const WAITS_OFF_SCREEN = ['ping', 'pause', 'resume', 'next', 'stop', 'home', 'exit', 'refresh', 'play', 'ring', 'say',
    'media', 'peek', 'profile', 'rename', 'call', 'look', 'locate', 'lock', 'contain', 'fx'];
  assert.deepEqual(Object.keys(L.COMMANDS).concat(Object.keys(L.WANTS)).sort(),
    [...RUNS_OFF_SCREEN, ...WAITS_OFF_SCREEN].sort(), 'the catalog is exactly these verbs: a new one is a decision');
  for (const type of RUNS_OFF_SCREEN) assert.equal(L.screenPlan({ type, screenOn: false }), 'run', type);
  for (const type of WAITS_OFF_SCREEN) assert.equal(L.screenPlan({ type, screenOn: false }), 'wait', type);
});

test('screenPlan (N3): a call CANCEL is silent — it wakes nobody — while a ring, a mute and junk still wait for the screen', () => {
  const session = 's' + 'a'.repeat(19);
  assert.equal(L.screenPlan({ type: 'call', value: { action: 'cancel', session }, screenOn: false }), 'run');
  assert.equal(L.screenPlan({ type: 'call', value: { action: 'ring', session, name: 'x' }, screenOn: false }), 'wait');
  assert.equal(L.screenPlan({ type: 'call', value: { action: 'mute', session, on: true }, screenOn: false }), 'wait');
  assert.equal(L.screenPlan({ type: 'call', value: 'cancel', screenOn: false }), 'wait', 'a junk value is not a cancel');
  assert.equal(L.screenPlan({ type: 'call', value: null, screenOn: false }), 'wait');
  assert.equal(L.screenPlan({ type: 'ring', value: { action: 'cancel', session }, screenOn: false }), 'wait', 'only the call verb has a cancel');
  assert.equal(L.screenPlan({ type: 'call', value: { action: 'ring', session, name: 'x' }, screenOn: true }), 'run', 'on the screen everything runs');
});

test('screenPlan: only an explicit "screen off" makes anything wait; an unknown screen state is "on"', () => {
  for (const screenOn of [true, undefined, null, 0, 'no', {}]) {
    assert.equal(L.screenPlan({ type: 'ring', screenOn }), 'run', `screenOn=${String(screenOn)}`);
  }
  assert.equal(L.screenPlan({ type: 'ring', screenOn: false }), 'wait');
  assert.equal(L.screenPlan(), 'run', 'nothing known: the fail direction keeps a parent\'s button live');
  assert.equal(L.screenPlan({ type: 'unknown', screenOn: false }), 'wait', 'a verb outside the catalog is not silent');
});

test('servicePlan: a start is asked only from the screen, and a stop is always allowed', () => {
  const cases = [
    [{ wanted: true, screenOn: true, serviceOn: false }, 'start'],
    [{ wanted: true, screenOn: true, serviceOn: null }, 'start', 'a refused start is asked again'],
    [{ wanted: true, screenOn: true, serviceOn: true }, 'none', 'a held service is left alone'],
    [{ wanted: true, screenOn: true, serviceOn: true, force: true }, 'start', 'the screen coming on re-asks'],
    [{ wanted: true, screenOn: false, serviceOn: false }, 'none', 'never a start from the background'],
    [{ wanted: true, screenOn: false, serviceOn: true, force: true }, 'none', 'not even when forced'],
    [{ wanted: true, screenOn: undefined, serviceOn: false }, 'none'],
    [{ wanted: false, screenOn: true, serviceOn: true }, 'stop', 'the switch is off: stop'],
    [{ wanted: false, screenOn: false, serviceOn: null }, 'stop', 'a stop does not wait for the screen'],
    [{ wanted: false, screenOn: true, serviceOn: false }, 'none', 'nothing running: nothing to stop'],
    [{ wanted: 'yes', screenOn: true, serviceOn: true }, 'stop', 'only a true switch wants the service']
  ];
  for (const [input, want, why] of cases) {
    assert.equal(L.servicePlan(input), want, `${JSON.stringify(input)}${why ? ` — ${why}` : ''}`);
  }
});

test('servicePlan is total, and keeps its two promises for every combination of inputs', () => {
  for (const wanted of [true, false, undefined, 'yes', 1]) {
    for (const screenOn of [true, false, undefined, null]) {
      for (const serviceOn of [true, false, null, undefined]) {
        for (const force of [true, false, undefined, 'yes']) {
          const plan = L.servicePlan({ wanted, screenOn, serviceOn, force });
          assert.ok(['start', 'stop', 'none'].includes(plan), `${plan} for ${JSON.stringify({ wanted, screenOn, serviceOn, force })}`);
          if (plan === 'start') {
            assert.ok(wanted === true && screenOn === true, 'a start only for a wanted service, asked from the screen');
          }
          if (plan === 'stop') {
            assert.notEqual(wanted, true, 'a stop only when the switch is off');
          }
        }
      }
    }
  }
  assert.equal(L.servicePlan(), 'stop', 'nothing known: a stop, which is harmless');
  assert.equal(L.servicePlan({ wanted: true, screenOn: true, serviceOn: true, force: 'yes' }), 'none', 'force must be exactly true');
});
