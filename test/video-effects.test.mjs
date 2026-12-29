// video-effects.test.mjs — the profile's add-ons switch of video calls (v1.4.0, docs/REMOTE_CONTROL.md §14.4c), its pure rules:
// the value a profile reads (calllogic.profileEffectsRead), the one answer a call room gets from the device's switch AND the
// profile's add-ons (callfx.effectsNow), and the version gate that says which tablets honour the profile's switch
// (remotelogic.addonsSupported). The synced key's tie is pinned in settings.test.mjs. Pure and node-only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { profileEffectsRead, VIDEO_EFFECTS_KEY } from '../www/js/calllogic.js';
import { effectsNow } from '../www/js/callfx.js';
import { addonsSupported, ADDONS_FROM } from '../www/js/remotelogic.js';

const ON = { off: false, unread: false };      // a switch that reads ON
const CHOSEN = { off: true, unread: false };   // an OFF a parent chose
const UNREAD = { off: true, unread: true };    // an OFF nobody chose (a read that failed)

test('the key: one synced value, named once', () => {
  assert.equal(VIDEO_EFFECTS_KEY, 'videoEffects');
});

test('profileEffectsRead: every deciding profile must read ON; a parent\'s OFF beats an unread one; an empty list allows (no child profile)', () => {
  assert.deepEqual(profileEffectsRead([]), { on: true, unread: false }, 'no child profile: nothing to switch off');
  assert.deepEqual(profileEffectsRead([true]), { on: true, unread: false });
  assert.deepEqual(profileEffectsRead([true, true]), { on: true, unread: false });
  assert.deepEqual(profileEffectsRead([true, false]), { on: false, unread: false }, 'one parent OFF is a choice');
  assert.deepEqual(profileEffectsRead([false]), { on: false, unread: false });
  assert.deepEqual(profileEffectsRead([null]), { on: false, unread: true }, 'an unreadable store is unread, never a choice');
  assert.deepEqual(profileEffectsRead([null, false]), { on: false, unread: false }, 'a parent\'s OFF beats an unread profile');
  assert.deepEqual(profileEffectsRead([null, true]), { on: false, unread: true });
});

test('profileEffectsRead is TOTAL: junk is never ON, and a list that is not a list is unread', () => {
  for (const junk of ['true', 1, undefined, {}, 'yes']) {
    assert.deepEqual(profileEffectsRead([junk]), { on: false, unread: true }, `junk ${String(junk)} is unread`);
  }
  for (const notAList of [undefined, null, true, 'x', {}]) {
    assert.deepEqual(profileEffectsRead(notAList), { on: false, unread: true }, 'a list that is not a list is unread');
  }
});

test('effectsNow: the room gets effects only when BOTH the device switch and the profile\'s add-ons are ON — the full matrix', () => {
  const cases = [
    [ON, ON, true, false],
    [CHOSEN, ON, false, false],
    [UNREAD, ON, false, true],
    [ON, CHOSEN, false, false],
    [ON, UNREAD, false, true],
    [CHOSEN, CHOSEN, false, false],
    [CHOSEN, UNREAD, false, false],
    [UNREAD, CHOSEN, false, false],
    [UNREAD, UNREAD, false, true],
  ];
  for (const [device, profile, on, unread] of cases) {
    assert.deepEqual(effectsNow({ device, profile }), { on, unread }, JSON.stringify({ device, profile }));
  }
});

test('effectsNow: a parent\'s choice on either side beats an unread one (the room says what was chosen)', () => {
  assert.equal(effectsNow({ device: CHOSEN, profile: UNREAD }).unread, false, 'the device was switched off by a parent');
  assert.equal(effectsNow({ device: UNREAD, profile: CHOSEN }).unread, false, 'the profile was switched off by a parent');
});

test('effectsNow: an OFF is a parent\'s choice only when it says so outright — a side that says nothing about its cause is unread', () => {
  // the v1.4.0 review: a missing `unread` is "could not be read", never a parent's choice
  assert.deepEqual(effectsNow({ device: { off: true }, profile: ON }), { on: false, unread: true });
  assert.deepEqual(effectsNow({ device: { off: true, unread: false }, profile: ON }), { on: false, unread: false });
  assert.equal(effectsNow({ device: { unread: false }, profile: ON }).on, false, 'a side without `off` is OFF');
});

test('effectsNow is TOTAL and fails CLOSED: only an explicit `false` is an ON, and a non-object is OFF and unread', () => {
  for (const bad of [null, undefined, 'x', 1, [], {}]) {
    assert.deepEqual(effectsNow(bad), { on: false, unread: true }, `input ${String(bad)}`);
    assert.deepEqual(effectsNow({ device: bad, profile: bad }), { on: false, unread: true }, `sides ${String(bad)}`);
  }
  assert.equal(effectsNow({ device: { off: 'false', unread: false }, profile: ON }).on, false, 'a string is not an ON');
  assert.equal(effectsNow({ device: { off: 0, unread: false }, profile: ON }).on, false, 'zero is not an ON');
});

test('effectsNow: the answer is ON exactly when neither side is OFF, and an ON is never unread', () => {
  const sides = [ON, CHOSEN, UNREAD];
  for (const device of sides) for (const profile of sides) {
    const r = effectsNow({ device, profile });
    assert.equal(r.on, !device.off && !profile.off);
    assert.equal(r.on && r.unread, false, 'an ON is never unread');
  }
});

test('addonsSupported: a tablet honours the profile\'s add-ons switch from ADDONS_FROM (1.4.0) on; below it, or unknown, it does not', () => {
  assert.equal(ADDONS_FROM, '1.4.0');
  assert.equal(addonsSupported('1.4.0'), true);
  assert.equal(addonsSupported('1.4.1'), true);
  assert.equal(addonsSupported('2.0.0'), true);
  assert.equal(addonsSupported('1.3.3'), false, 'the release before has no profile add-ons switch');
  assert.equal(addonsSupported('1.3.9'), false);
  assert.equal(addonsSupported(''), false, 'an unknown app version is not trusted');
  assert.equal(addonsSupported(undefined), false);
  assert.equal(addonsSupported(null), false);
});
