// devicesettingslogic.test.mjs — the pure rules of the parent settings' device block (v1.4.0, "מכשירים ושיחות"): which tablets the
// selector offers and in what order, what another tablet's effects switch says, the version note, and every sentence the block
// shows after a press. Pure and node-only: the DOM is ui/settingsdevices.js, pinned by settings-devices-wiring.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SELF_CHOICE, tabletChoices, tabletFxView, addonsVersionNote, callsResultLine, locResultLine,
  selfFxResultLine, selfFxUnreadLine, tabletFxSendLine, tabletOnlyLine, familyStunLine
} from '../www/js/devicesettingslogic.js';
import { fxSwitchView, sendErrorText } from '../www/js/remotelogic.js';

const tab = (id, name, app, extra = {}) => ({ id, self: false, rec: { role: 'controlled', name, app }, ...extra });

test('the selector\'s first choice is THIS device, by its own word', () => {
  assert.equal(SELF_CHOICE, 'self');
});

test('tabletChoices: only OTHER tablets (role controlled, not this device), sorted by name, each with its version gate', () => {
  const list = [
    { id: 'me', self: true, rec: { role: 'controlled', name: 'אני', app: '1.4.0' } },
    tab('t2', 'שני', '1.3.3'),
    tab('t1', 'אחד', '1.4.0'),
    { id: 'p1', self: false, rec: { role: 'controller', name: 'הורה', app: '1.4.0' } },
  ];
  assert.deepEqual(tabletChoices(list), [
    { id: 't1', name: 'אחד', app: '1.4.0', addons: true },
    { id: 't2', name: 'שני', app: '1.3.3', addons: false },
  ]);
});

test('tabletChoices: a device without an id or a record is skipped; an empty name is named by default; equal names sort by id', () => {
  const out = tabletChoices([
    { self: false, rec: { role: 'controlled', name: 'x' } },
    { id: '', self: false, rec: { role: 'controlled', name: 'x' } },
    { id: 'z', self: false },
    { id: 'b', self: false, rec: { role: 'controlled', name: '' } },
    { id: 'a', self: false, rec: { role: 'controlled', name: 'שם' } },
    { id: 'c', self: false, rec: { role: 'controlled', name: 'שם' } },
  ]);
  assert.deepEqual(out.map((c) => c.id), ['b', 'a', 'c'], 'the default name sorts first; equal names by id');
  assert.equal(out[0].name, 'מכשיר');
  assert.equal(out[0].app, '', 'a missing app reads as unknown');
  assert.equal(out[0].addons, false, 'an unknown app is not trusted to honour the switch');
});

test('tabletChoices is TOTAL: an unreadable list is no tablets', () => {
  for (const x of [undefined, null, 'x', {}, 7]) assert.deepEqual(tabletChoices(x), [], String(x));
  assert.deepEqual(tabletChoices([null, 'x', 3, []]), []);
});

test('tabletFxView: another tablet\'s effects switch is what fxSwitchView says for its app, reach and last report', () => {
  const d = tab('t1', 'אחד', '1.4.0', { online: true, stat: { fx: 'on' } });
  assert.deepEqual(tabletFxView(d, false), fxSwitchView({ app: '1.4.0', online: true, stat: { fx: 'on' }, pending: false }));
  const old = tab('t2', 'שני', '1.2.0', { online: true });
  assert.deepEqual(tabletFxView(old, false), fxSwitchView({ app: '1.2.0', online: true, stat: undefined, pending: false }));
  assert.equal(tabletFxView(old, false).show, false, 'an older tablet is not offered the switch');
});

test('tabletFxView is TOTAL on a device it cannot read: it is not offered the switch', () => {
  for (const x of [undefined, null, 'x', {}]) {
    const v = tabletFxView(x, false);
    assert.equal(typeof v, 'object', String(x));
    assert.equal(v.show, false, `an unreadable device (${String(x)}) is not offered the switch`);
  }
});

test('addonsVersionNote: names the tablets below 1.4.0, which do not honour the profile switch; nothing when every tablet does', () => {
  assert.equal(addonsVersionNote([{ id: 'a', name: 'אחד', addons: true }]), null);
  assert.equal(addonsVersionNote([]), null);
  const note = addonsVersionNote([{ id: 'a', name: 'אחד', addons: true }, { id: 'b', name: 'שני', addons: false }]);
  assert.equal(note.kind, 'warn');
  assert.match(note.text, /שני/);
  assert.doesNotMatch(note.text, /אחד/, 'a tablet that honours the switch is not named');
  assert.equal(addonsVersionNote(null), null, 'an unreadable list says nothing');
  // a choice that does not SAY it honours the switch is not trusted: it is named in the note, as a tablet below 1.4.0 is
  assert.match(addonsVersionNote([{ id: 'c', name: 'שלישי' }]).text, /שלישי/, 'a tablet whose add-ons flag is missing is named, never trusted');
});

test('addonsVersionNote: a tablet that reports NO version is not called an old build; it is said that its version is not known', () => {
  const unknown = addonsVersionNote([{ id: 'u', name: 'ארבע', app: '', addons: false }]);
  assert.equal(unknown.kind, 'warn');
  assert.match(unknown.text, /ארבע/);
  assert.match(unknown.text, /לא ידוע/, 'the note says the version is not known');
  assert.doesNotMatch(unknown.text, /בגרסה ישנה/, 'an unknown version is not an old one');
  const old = addonsVersionNote([{ id: 'o', name: 'שלוש', app: '1.3.3', addons: false }]);
  assert.match(old.text, /בגרסה ישנה מ-1\.4\.0/, 'a version below 1.4.0 is said so');
  assert.doesNotMatch(old.text, /לא ידוע/);
  const both = addonsVersionNote([{ id: 'o', name: 'שלוש', app: '1.3.3', addons: false }, { id: 'u', name: 'ארבע', app: '', addons: false }]);
  assert.match(both.text, /שלוש/);
  assert.match(both.text, /ארבע/, 'both are named, each under the right words');
});

test('callsResultLine: a refused grant is said in words; a write that did not land is said; a landed write says nothing', () => {
  assert.match(callsResultLine(true, false).text, /חסרה הרשאה/);
  assert.equal(callsResultLine(true, false).kind, 'err');
  assert.equal(callsResultLine(true, true), null);
  assert.equal(callsResultLine(false, false), null);
  assert.equal(callsResultLine(false, true).text, 'השינוי לא נשמר — נסו שוב');
  assert.equal(callsResultLine(true, null).text, 'השינוי לא נשמר — נסו שוב', 'an unreadable result is never taken for done');
});

test('locResultLine: a refused location grant is said, with where it is asked; the switch shows what the device holds', () => {
  assert.match(locResultLine(true, { armed: false }).text, /הרשאת מיקום/);
  assert.equal(locResultLine(true, { armed: true }), null);
  assert.equal(locResultLine(false, { armed: false }), null);
  assert.equal(locResultLine(false, { armed: true }).kind, 'err');
  assert.equal(locResultLine(true, null).kind, 'err', 'no answer is not a success');
});

test('selfFxResultLine and selfFxUnreadLine: a write that did not store is said; an unread switch is said to be off for now', () => {
  assert.equal(selfFxResultLine({ ok: true }), null);
  assert.equal(selfFxResultLine({ ok: false, code: 'error' }).text, 'לא נשמר — נסו שוב');
  assert.equal(selfFxResultLine(null).kind, 'err');
  assert.equal(selfFxUnreadLine(true).kind, 'warn');
  assert.match(selfFxUnreadLine(true).text, /כבוי כרגע/);
  assert.equal(selfFxUnreadLine(false), null);
  assert.equal(selfFxUnreadLine(undefined), null);
});

test('tabletFxSendLine: a request that did not leave is said with its reason, in the words of the device card', () => {
  assert.equal(tabletFxSendLine({ ok: true }), null);
  assert.equal(tabletFxSendLine({ ok: false, error: 'offline' }).text, 'לא נשלח — ' + sendErrorText('offline'));
  assert.equal(tabletFxSendLine(null).text, 'לא נשלח — ' + sendErrorText('idle'));
  assert.equal(tabletFxSendLine({ ok: false, error: 'offline' }).kind, 'err', 'a request that did not leave is an error line');
  assert.equal(tabletFxSendLine(null).kind, 'err');
});

test('tabletOnlyLine: the calls and location of ANOTHER tablet change only on that tablet — said by its name, or by a plain word', () => {
  assert.match(tabletOnlyLine('טאבלט').text, /טאבלט/);
  assert.match(tabletOnlyLine('').text, /המכשיר/);
  assert.equal(tabletOnlyLine('x').kind, '');
});

test('familyStunLine: a saved family switch says what it now is; a save that did not land is said', () => {
  assert.equal(familyStunLine({ ok: true }, true).text, 'נשמר: שיחות מחוץ לבית דולקות במשפחה');
  assert.equal(familyStunLine({ ok: true }, false).text, 'נשמר: שיחות מחוץ לבית כבויות במשפחה');
  assert.equal(familyStunLine({ ok: true }, true).kind, 'ok');
  assert.equal(familyStunLine({ ok: false }, true).kind, 'err');
  assert.equal(familyStunLine(null, false).text, 'לא נשמר. נסו שוב');
});
