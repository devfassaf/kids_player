// callgroup.test.mjs — the group call's screen helpers (v1.3.2, docs/REMOTE_CONTROL.md §14.4): the pure rules that
// ui/callpanel.js draws with. Pinned here: when the control tray is up, how the pictures share the screen, what a picture
// is named and what it says, the look sheet's sections (every tint, overlay and symbol offered once), the words of a
// refused mute, and the picker's exclusion of a call's members. The screen itself (the DOM, the pictures, the tray's timer)
// is a device item (docs/TESTING.md, "Group call (v1.3.2)").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CALL_TRAY_MS, CALL_NAME_MAX, trayVisible, tileLayoutOf, tileNameOf, memberBadgesOf, lookSheetSections, muteRefusedText,
  callableDevices, endReasonText, CALL_TINTS, CALL_OVERLAYS, CALL_AVATARS, CALL_LOOK_DEFAULT
} from '../www/js/calllogic.js';

test('the control tray is up for CALL_TRAY_MS after a touch, and hidden at the edge and on junk', () => {
  assert.equal(CALL_TRAY_MS, 5000);
  assert.equal(trayVisible(1000, 1000), true, 'up at the touch itself');
  assert.equal(trayVisible(1000, 1000 + CALL_TRAY_MS - 1), true, 'up until the last millisecond');
  assert.equal(trayVisible(1000, 1000 + CALL_TRAY_MS), false, 'hidden at the edge');
  assert.equal(trayVisible(1000, 999), false, 'a time before the touch is not a touch');
  assert.equal(trayVisible(null, 1000), false, 'never touched: hidden');
  assert.equal(trayVisible(1000, undefined), false);
  assert.equal(trayVisible(NaN, 1000), false);
  assert.equal(trayVisible(Infinity, Infinity), false);
});

test('the pictures share the screen by their count: none, solo, pair, then a grid for three or four', () => {
  assert.deepEqual([0, 1, 2, 3, 4].map(tileLayoutOf), ['none', 'solo', 'pair', 'grid', 'grid']);
  assert.equal(tileLayoutOf(-3), 'none');
  assert.equal(tileLayoutOf(NaN), 'none');
  assert.equal(tileLayoutOf('2'), 'none', 'a count that is not a number is no picture');
  assert.equal(tileLayoutOf(2.9), 'pair', 'a fraction counts down');
});

test('a picture is named by its device, cut like a call name, or by the family\'s word for a nameless device', () => {
  assert.equal(tileNameOf('נועם'), 'נועם');
  assert.equal(tileNameOf(''), 'מכשיר במשפחה');
  assert.equal(tileNameOf(undefined), 'מכשיר במשפחה');
  assert.equal(tileNameOf('א'.repeat(CALL_NAME_MAX + 60)).length, CALL_NAME_MAX, 'cut to the call name limit');
});

test('a picture\'s words: muted and asking, in that order, and only a true flag shows', () => {
  assert.deepEqual(memberBadgesOf({ muted: false, asking: false }), []);
  assert.deepEqual(memberBadgesOf({ muted: true }), ['מושתק']);
  assert.deepEqual(memberBadgesOf({ asking: true }), ['מבקש לדבר']);
  assert.deepEqual(memberBadgesOf({ muted: true, asking: true }), ['מושתק', 'מבקש לדבר']);
  assert.deepEqual(memberBadgesOf(null), []);
  assert.deepEqual(memberBadgesOf({ muted: 'yes' }), [], 'a flag that is not true is not a word');
});

test('the look sheet offers every tint, overlay and symbol once, in its order; the symbols are three groups (none, boys, girls)', () => {
  const secs = lookSheetSections();
  assert.deepEqual(secs.map((s) => s.key), ['tint', 'overlay', 'avatar', 'avatar', 'avatar']);
  assert.deepEqual(secs.map((s) => s.title), ['צביעת הרקע', 'מדבקה בפינה', 'דמות (במקום התמונה)', 'לבנים', 'לבנות']);
  const ids = (key) => secs.filter((s) => s.key === key).flatMap((s) => s.options.map((o) => o.id));
  assert.deepEqual(ids('tint').slice().sort(), Object.keys(CALL_TINTS).sort());
  assert.deepEqual(ids('overlay').slice().sort(), Object.keys(CALL_OVERLAYS).sort());
  assert.deepEqual(ids('avatar').slice().sort(), Object.keys(CALL_AVATARS).sort(), 'every symbol is offered');
  assert.equal(new Set(ids('avatar')).size, ids('avatar').length, 'and none twice');
  assert.deepEqual(secs[2].options.map((o) => o.id), ['none'], 'the first symbol group is "none"');
  for (const o of secs[3].options) assert.equal(CALL_AVATARS[o.id].group, 'boys');
  for (const o of secs[4].options) assert.equal(CALL_AVATARS[o.id].group, 'girls');
  for (const s of secs) for (const o of s.options) assert.equal(typeof o.label, 'string', o.id);
  assert.ok(Object.isFrozen(secs), 'frozen: the same on every call');
  assert.ok(Object.keys(CALL_LOOK_DEFAULT).includes('avatar'), 'the look fields the sheet sets are the look\'s own');
});

test('a refused mute is said in the family\'s words; the call table\'s own sentences stay for the rest', () => {
  assert.equal(muteRefusedText('no-call'), 'המכשיר הזה לא בשיחה איתכם כרגע');
  assert.equal(muteRefusedText('parent-only'), 'רק מכשיר הורה יכול להשתיק מכשיר בשיחה');
  assert.equal(muteRefusedText('no-ack'), endReasonText('no-ack'));
  assert.equal(muteRefusedText('write'), endReasonText('write'));
});

test('the picker lists no member of the call: an excluded id is not offered, and a junk list excludes nothing', () => {
  const A = 'd' + 'a'.repeat(19);
  const B = 'd' + 'b'.repeat(19);
  const C = 'd' + 'c'.repeat(19);
  const rec = (name) => ({ name, role: 'controlled', app: '1.3.2', tv: false });
  const records = { [A]: rec('אבא'), [B]: rec('בת'), [C]: rec('בן') };
  const ids = (list) => list.map((d) => d.id);
  assert.deepEqual(ids(callableDevices(records, A)).slice().sort(), [B, C].sort(), 'this device is never listed');
  assert.deepEqual(ids(callableDevices(records, A, [B])), [C]);
  assert.deepEqual(ids(callableDevices(records, A, [B, C])), []);
  assert.deepEqual(ids(callableDevices(records, A, 'junk')).slice().sort(), [B, C].sort(), 'a junk list excludes nothing');
  assert.deepEqual(ids(callableDevices(records, A, null)).slice().sort(), [B, C].sort());
});
