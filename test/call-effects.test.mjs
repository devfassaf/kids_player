// call-effects.test.mjs — the device's CALL-EFFECTS switch (v1.3.2, docs/REMOTE_CONTROL.md §14.4b), its pure rules:
// the stored value, the look the picture gets, the wire shape of the `fx` standing request, the version gate, the
// status word, the pending rule of the phone's switch, and the call room's own gate (a single room with fake media;
// the reactions and the bubble of a LIVE call are pinned in callroom.test.mjs). Pure and node-only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CALL_FILTERS, CALL_TINTS, CALL_OVERLAYS, CALL_AVATARS, CALL_LOOK_DEFAULT, CALL_FX_OFF_VALUE,
  effectsOffOf, effectiveLook, lookOf, fxOffRefusalCode
} from '../www/js/callfx.js';
import { createCallRoom } from '../www/js/callroom.js';
import { QUALITY_BUBBLE } from '../www/js/callquality.js';
import { CALL_EMOJI, EFFECTS_OFF_LINE, EFFECTS_UNREAD_LINE, effectsOffLine } from '../www/js/calllogic.js';
import {
  WANTS, makeWant, readWant, readStatus, ACK_CODES, refusalText, fxSupported, FX_FROM, wantPending,
  WANT_UNCONFIRMED_MS, fxSwitchView
} from '../www/js/remotelogic.js';

const T0 = 1_800_000_000_000;
const DEV = 'd' + 'a'.repeat(19);

/* ---------------- the stored switch ---------------- */

test("the stored value: '1' is OFF; absent, '0' and any junk are allowed (the device's default)", () => {
  assert.equal(CALL_FX_OFF_VALUE, '1');
  assert.equal(effectsOffOf('1'), true);
  for (const v of [null, undefined, '0', '', 'off', 'true', 1, true, 0, {}, [], '01']) {
    assert.equal(effectsOffOf(v), false, 'a stored ' + JSON.stringify(v) + ' is not an OFF');
  }
});

/* ---------------- the look the picture gets ---------------- */

test('effects OFF: the picture gets the plain look for EVERY choice the tables hold, and the child\'s look is not changed', () => {
  const looks = [];
  for (const filter of Object.keys(CALL_FILTERS)) {
    for (const tint of Object.keys(CALL_TINTS)) {
      for (const overlay of Object.keys(CALL_OVERLAYS)) {
        for (const avatar of Object.keys(CALL_AVATARS)) looks.push({ filter, tint, overlay, avatar });
      }
    }
  }
  const every = Object.keys(CALL_FILTERS).length * Object.keys(CALL_TINTS).length
    * Object.keys(CALL_OVERLAYS).length * Object.keys(CALL_AVATARS).length;
  assert.equal(looks.length, every, 'the sweep covers every combination of the tables');
  for (const chosen of looks) {
    assert.deepEqual(effectiveLook(chosen, false), CALL_LOOK_DEFAULT, JSON.stringify(chosen));
    // the chosen look itself is a value the function reads and does not mutate
    assert.deepEqual(chosen, lookOf(chosen), 'the input is a valid look and is left as it was');
  }
});

test('effects ON, or no switch given: the picture gets the child\'s look, read the way lookOf reads it', () => {
  const chosen = { filter: 'sepia', tint: 'rose', overlay: 'star', avatar: 'kippah' };
  assert.deepEqual(effectiveLook(chosen, true), lookOf(chosen));
  assert.deepEqual(effectiveLook(chosen), lookOf(chosen), 'an absent switch is allowed');
  assert.deepEqual(effectiveLook(chosen, 'no'), lookOf(chosen), 'only an explicit false turns effects off');
  assert.deepEqual(effectiveLook(undefined, true), CALL_LOOK_DEFAULT, 'a missing look is the default');
});

test('effects OFF is total: junk looks and junk switches never throw and never leak an effect', () => {
  for (const junk of [null, undefined, 0, 'x', [], { filter: 9 }, { avatar: { id: 'kippah' } }]) {
    assert.deepEqual(effectiveLook(junk, false), CALL_LOOK_DEFAULT);
  }
});

/* ---------------- the standing request's wire shape (WANTS.fx) ---------------- */

test('the fx want is exactly {off: boolean}: anything else is refused before it reaches the wire', () => {
  assert.equal(typeof WANTS.fx.label, 'string');
  assert.deepEqual(WANTS.fx.read({ off: true }), { ok: true, value: { off: true } });
  assert.deepEqual(WANTS.fx.read({ off: false }), { ok: true, value: { off: false } });
  for (const bad of [null, undefined, 'off', 1, [], {}, { off: 'yes' }, { off: 1 }, { off: null }, { off: true, extra: 1 },
    { on: true }, { off: true, on: false }]) {
    assert.equal(WANTS.fx.read(bad).ok, false, 'refused: ' + JSON.stringify(bad));
  }
});

test('makeWant and readWant carry the fx shape both ways, and the name is checked against its node', () => {
  const w = makeWant('fx', { off: true }, { at: T0, from: DEV });
  assert.ok(w, 'a valid request is built');
  assert.deepEqual(readWant('fx', JSON.parse(JSON.stringify(w))), { k: 'fx', x: { off: true }, at: T0, from: DEV });
  assert.equal(makeWant('fx', { off: 'yes' }, { at: T0, from: DEV }), null, 'a junk value is never built');
  assert.equal(readWant('fx', { ...w, k: 'lock' }), null, 'a want found under another name is refused');
  assert.equal(readWant('fx', { ...w, x: { off: 'yes' } }), null, 'a junk value on the wire is refused by the tablet');
});

/* ---------------- the version gate ---------------- */

test('the switch is offered from 1.3.2 on: 1.3.1 (even a -dev build) and anything unreadable are not', () => {
  assert.equal(FX_FROM, '1.3.2', 'the gate is pinned by name');
  for (const v of ['1.3.2', '1.3.3', '1.4.0', '2.0.0']) assert.equal(fxSupported(v), true, v);
  for (const v of ['1.3.1', '1.3.1-dev', '1.3.0', '1.2.1', '1.3', '', 'junk', null, undefined]) {
    assert.equal(fxSupported(v), false, String(v));
  }
});

/* ---------------- the status word and the refusal text ---------------- */

test('the status carries the switch as on or off; anything else (an older tablet) is null, never a guess', () => {
  assert.equal(readStatus({ v: 1, at: T0, fx: 'off' }).fx, 'off');
  assert.equal(readStatus({ v: 1, at: T0, fx: 'on' }).fx, 'on');
  assert.equal(readStatus({ v: 1, at: T0 }).fx, null, 'a status with no word says nothing');
  for (const junk of ['OFF', 'true', 1, null, {}]) assert.equal(readStatus({ v: 1, at: T0, fx: junk }).fx, null, JSON.stringify(junk));
});

test('v1.3.2 (review B6) — the status carries the tablet\'s screen: only an explicit false is dark; a tablet that says nothing reads as null, and never waits', () => {
  assert.equal(readStatus({ v: 1, at: T0, screen: false }).screen, false);
  assert.equal(readStatus({ v: 1, at: T0, screen: true }).screen, true);
  assert.equal(readStatus({ v: 1, at: T0 }).screen, null, 'an older tablet says nothing');
  for (const junk of ['off', 'false', 0, 1, null, {}]) assert.equal(readStatus({ v: 1, at: T0, screen: junk }).screen, null, JSON.stringify(junk));
});

test('a look sent while the switch is off is refused with its own sentence, never a success', () => {
  assert.ok(Object.hasOwn(ACK_CODES, 'fx-off'));
  assert.equal(ACK_CODES['fx-off'], 'האפקטים כבויים במכשיר הזה לפי בחירת ההורה');
  assert.equal(refusalText('fx-off'), 'לא בוצע — האפקטים כבויים במכשיר הזה לפי בחירת ההורה');
});

test('a look sent while the switch is off says WHY: an OFF nobody chose is refused as fx-unread, with its own sentence', () => {
  assert.equal(fxOffRefusalCode(true), 'fx-unread', 'an OFF that no parent chose (the boot read failed)');
  assert.equal(fxOffRefusalCode(false), 'fx-off', "a parent's OFF");
  assert.equal(fxOffRefusalCode(undefined), 'fx-off', "nothing said is a parent's OFF, the same as the default");
  const UNREAD = 'האפקטים כבויים במכשיר הזה כרגע, כי המכשיר לא הצליח לקרוא את ההגדרה שלו';
  assert.equal(ACK_CODES['fx-unread'], UNREAD);
  assert.equal(refusalText('fx-unread'), 'לא בוצע — ' + UNREAD);
  assert.ok(!UNREAD.includes('לפי בחירת ההורה'), 'the unread sentence never says that a parent chose it');
  for (const unread of [true, false, undefined, null, 'yes', 1]) {
    assert.ok(Object.hasOwn(ACK_CODES, fxOffRefusalCode(unread)), 'a catalogue code for ' + String(unread));
  }
});

/* ---------------- the phone's pending rule ---------------- */

test('wantPending: a request on its way and not yet judged is pending; a judged, failed or replaced one is not', () => {
  const at = 10_000;
  assert.equal(wantPending({ sent: { state: 'queued', at }, online: false }), true, 'queued');
  assert.equal(wantPending({ sent: { state: 'sending', at }, online: true }), true, 'sending');
  assert.equal(wantPending({ sent: { state: 'sent', at }, ack: null, online: true, statAt: at + 1000 }), true, 'sent, not yet acted on');
  assert.equal(wantPending({ sent: { state: 'sent', at }, ack: { at, st: 'applied' }, online: true, statAt: at + 1 }), false, 'applied');
  assert.equal(wantPending({ sent: { state: 'sent', at }, ack: { at: at + 5, st: 'applied' }, online: true, statAt: at + 6 }), false, 'replaced by a newer stamp');
  assert.equal(wantPending({ sent: { state: 'failed', at }, online: true }), false, 'failed');
  assert.equal(wantPending({ sent: { state: 'replaced', at }, online: true }), false, 'replaced while queued');
  assert.equal(wantPending({ sent: { state: 'sent', at }, online: true, statAt: at + WANT_UNCONFIRMED_MS + 1 }), false,
    'after the 15 s it is no longer pending: the phone says the device did not confirm, and the switch may be pressed again');
  assert.equal(wantPending({ sent: { state: 'sent', at }, online: true, statAt: at + WANT_UNCONFIRMED_MS }), true, 'at the 15 s it is still pending');
  assert.equal(wantPending(null), false);
  assert.equal(wantPending({}), false);
});

/* ---------------- the call room's own gate (one room, fake media) ---------------- */

function fakeClock() {
  return { now: () => 1000, setTimeout: () => 1, clearTimeout: () => {} };
}

function singleRoom() {
  const looks = [];
  const shown = [];
  const reactions = [];
  const media = {
    openLens: async () => ({}),
    closeLens: () => {},
    createPeer: () => ({}),
    setMuted: () => {},
    setLook: (l) => { looks.push(l); },
    quality: () => ({ level: 0, bubble: QUALITY_BUBBLE, why: null }),
    onQuality: () => {}
  };
  const ui = {
    showRing: () => {}, hideRing: () => {}, showCall: (s) => { shown.push(s); }, hideCall: () => {}, setBanner: () => {},
    attachLocal: () => {}, attachRemote: () => {}, addChat: () => {}, showReaction: (e, mine) => { reactions.push([e, mine]); },
    stopNativeRing: () => {}
  };
  const room = createCallRoom({
    media,
    sig: { put: () => ({ ok: true }), get: () => ({ ok: true }), remove: () => {} },
    send: () => true,
    clock: fakeClock(),
    ui,
    log: () => {},
    status: () => ({ native: false, on: true, videoOn: true, hasCamera: true, foreground: true, busy: false, permitted: true }),
    selfName: () => 'A',
    selfId: () => DEV,
    random: (n) => new Uint8Array(n),
    locked: () => false
  });
  return { room, looks, shown, reactions };
}

test('the room: effects OFF gives the picture the plain look now, and keeps the child\'s look for when effects come back', () => {
  const { room, looks } = singleRoom();
  assert.equal(room.snapshot().effects, true, 'a new room starts with the device\'s state: allowed');
  room.setLook({ filter: 'sepia', tint: 'sky' });
  assert.equal(looks.at(-1).filter, 'sepia');

  assert.equal(room.setEffects(false), false, 'the new state is reported');
  assert.deepEqual(looks.at(-1), CALL_LOOK_DEFAULT, 'the picture is plain at once');
  assert.equal(room.snapshot().effects, false);
  assert.equal(room.look().filter, 'sepia', 'the child\'s own look is kept for when effects come back');

  room.setLook({ avatar: 'kippah' });
  assert.deepEqual(looks.at(-1), CALL_LOOK_DEFAULT, 'a look chosen while off is not applied to the picture either');
  assert.equal(room.look().avatar, 'kippah');

  assert.equal(room.setEffects(true), true);
  assert.equal(room.snapshot().effects, true);
  assert.equal(looks.at(-1).avatar, 'kippah', 'turning effects back on gives the picture the look kept');
});

test('the room: a reaction is refused while effects are OFF, and no reaction is shown here', () => {
  const { room, reactions } = singleRoom();
  room.setEffects(false);
  assert.equal(room.sendReaction(CALL_EMOJI[0]), false);
  assert.deepEqual(reactions, [], 'nothing is shown for a reaction that was not sent');
});

test('the room: the switch takes any value that is not an explicit false as on, and a refused room has the same method', () => {
  const { room } = singleRoom();
  assert.equal(room.setEffects(undefined), true, 'an absent value is the default: allowed');
  assert.equal(room.setEffects(false), false);
  assert.equal(room.setEffects('no'), true, 'only an explicit false turns effects off');
});

test('the room says WHY it is OFF: an OFF from a read that failed is unread until the switch is set again; a parent\'s OFF never is', () => {
  const { room } = singleRoom();
  assert.equal(room.snapshot().effectsUnread, false, 'a new room is allowed, and says nothing');
  room.setEffects(false, true);
  assert.equal(room.snapshot().effects, false);
  assert.equal(room.snapshot().effectsUnread, true, 'the OFF of a failed read is unread');
  room.setEffects(false);
  assert.equal(room.snapshot().effectsUnread, false, 'an OFF with no flag is a parent\'s');
  room.setEffects(false, true);
  room.setEffects(true, true);
  assert.equal(room.snapshot().effects, true);
  assert.equal(room.snapshot().effectsUnread, false, 'an ON is never unread, whatever the flag says');
});

/* ---------------- the phone's switch: what the card shows (fxSwitchView) ---------------- */

test('the phone\'s switch shows the tablet\'s REPORTED state, never the request, and is pressable only when it can be answered', () => {
  assert.deepEqual(fxSwitchView({ app: '1.3.2', online: true, stat: { fx: 'on' }, pending: false }),
    { show: true, checked: true, disabled: false, note: null });
  assert.deepEqual(fxSwitchView({ app: '1.3.2', online: true, stat: { fx: 'off' }, pending: false }),
    { show: true, checked: false, disabled: false, note: null });
  // a request on its way: the box keeps the REPORTED state and is disabled until the tablet answers
  assert.deepEqual(fxSwitchView({ app: '1.3.2', online: true, stat: { fx: 'on' }, pending: true }),
    { show: true, checked: true, disabled: true, note: null });
  assert.deepEqual(fxSwitchView({ app: '1.3.2', online: true, stat: { fx: 'off' }, pending: true }),
    { show: true, checked: false, disabled: true, note: null });
  // offline: no state is believed, and the card says why
  assert.deepEqual(fxSwitchView({ app: '1.3.2', online: false, stat: null, pending: false }),
    { show: true, checked: false, disabled: true, note: 'המכשיר לא מחובר — אי אפשר לשנות את האפקטים כרגע.' });
  // online, but no state reported yet
  assert.deepEqual(fxSwitchView({ app: '1.3.2', online: true, stat: { fx: null }, pending: false }),
    { show: true, checked: false, disabled: true, note: 'מצב האפקטים במכשיר עוד לא התקבל.' });
  // a word that is not on or off is not a state
  assert.equal(fxSwitchView({ app: '1.3.2', online: true, stat: { fx: 'maybe' }, pending: false }).disabled, true);
});

test('a tablet below 1.3.2 gets no switch: the card says why, and no state is shown', () => {
  for (const app of ['1.3.1', '1.3.1-dev', '1.2.1', '', undefined, null]) {
    const v = fxSwitchView({ app, online: true, stat: { fx: 'off' }, pending: false });
    assert.equal(v.show, false, String(app));
    assert.equal(v.checked, false, String(app));
    assert.equal(v.disabled, true, String(app));
    assert.match(v.note, /1\.3\.2/, 'the note names the version it needs');
  }
  assert.equal(fxSwitchView({ app: '1.3.2-dev', online: true, stat: { fx: 'off' } }).show, true, 'a 1.3.2 build gets the switch');
});

test('fxSwitchView is total: junk in never throws, and with no version it shows no switch', () => {
  for (const junk of [undefined, null, 0, 'x', [], {}, { app: 9 }, { app: '1.3.2', stat: 'off' }]) {
    const v = fxSwitchView(junk);
    assert.equal(typeof v.show, 'boolean', JSON.stringify(junk));
    assert.equal(typeof v.disabled, 'boolean', JSON.stringify(junk));
  }
  assert.equal(fxSwitchView(null).show, false);
  assert.equal(fxSwitchView({ app: '1.3.2', online: true, stat: 'off' }).disabled, true, 'a status that is not an object is no state');
});

/* ---------------- the line the call screen shows while OFF ---------------- */

test('the line the call screen shows while the switch is OFF: only an explicit false shows it, with its words, and it agrees with the look', () => {
  assert.equal(EFFECTS_OFF_LINE, 'האפקטים כבויים לפי בחירת ההורה', 'the words a child reads');
  assert.equal(effectsOffLine(false), EFFECTS_OFF_LINE);
  // every other value is allowed, as an absent stored value is: the controls stay and the screen says nothing
  for (const v of [true, undefined, null, 0, 1, '', 'no', 'false', {}, [], NaN]) {
    assert.equal(effectsOffLine(v), '', 'an effects value of ' + String(v) + ' shows no line');
  }
  // the line and the look come from one switch reading: where the look is plain because of the switch, the line says why
  const chosen = { filter: 'bw', tint: 'rose', overlay: 'star', avatar: 'kippah' };
  for (const v of [true, false, undefined, null, 'no']) {
    assert.equal(effectsOffLine(v) !== '', effectiveLook(chosen, v).filter !== chosen.filter, 'effects ' + String(v));
  }
});

test('the line for an OFF that no parent chose (the boot read failed) is its own sentence, never the parent\'s', () => {
  assert.equal(EFFECTS_UNREAD_LINE, 'האפקטים כבויים כרגע, כי לא הצלחנו לקרוא את ההגדרה במכשיר', 'the words a child reads when the setting could not be read');
  assert.notEqual(EFFECTS_UNREAD_LINE, EFFECTS_OFF_LINE);
  assert.equal(EFFECTS_UNREAD_LINE.includes('בחירת ההורה'), false, 'no parent chose it, so no sentence says so');
  assert.equal(effectsOffLine(false, true), EFFECTS_UNREAD_LINE);
  assert.equal(effectsOffLine(false, false), EFFECTS_OFF_LINE, 'a parent\'s own OFF keeps its line');
  assert.equal(effectsOffLine(false), EFFECTS_OFF_LINE, 'no flag is a parent\'s OFF, as before');
  // the flag speaks only about an OFF: an ON or an absent value shows no line, whatever the flag says
  for (const v of [true, undefined, null, 'no', 0]) {
    assert.equal(effectsOffLine(v, true), '', 'effects ' + String(v) + ' with unread shows no line');
  }
  // only exactly true is an unread OFF
  for (const u of [1, 'true', {}, null, undefined]) {
    assert.equal(effectsOffLine(false, u), EFFECTS_OFF_LINE, 'unread ' + String(u) + ' is not an unread OFF');
  }
});
