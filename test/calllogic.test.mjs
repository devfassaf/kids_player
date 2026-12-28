// calllogic.js — the pure rules of the live video call (v1.3.0, docs/REMOTE_CONTROL.md §14).
//
// What is pinned here: the signalling node names, the timings, the reactions and the filter
// presets exactly; the `call` command's reader agreeing with remotelogic.js's catalog; the
// order in which a callee refuses a ring; the whole state machine; every sentence a parent or
// a child reads; which devices may be called; and what a chat line may carry. Every reader is
// fed junk too — each value here comes off the wire or a peer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as C from '../www/js/calllogic.js';
import * as L from '../www/js/remotelogic.js';

const SESSION = 's0123456789abcdefghi';
const throwing = new Proxy({}, { get() { throw new Error('boom'); }, has() { throw new Error('boom'); }, ownKeys() { throw new Error('boom'); } });
const getterThrows = Object.defineProperty({}, 'action', { get() { throw new Error('boom'); }, enumerable: true });
const JUNK = [null, undefined, NaN, 0, 7, -1, Infinity, '', 'x', [], [1, 2], {}, true, false, throwing, getterThrows, () => 1, Symbol('s')];

test('the module imports only remotelogic.js (its answer table) and callfx.js (the filter table), both pure, and names no capture API', () => {
  const src = readFileSync(new URL('../www/js/calllogic.js', import.meta.url), 'utf8');
  assert.deepEqual([...src.matchAll(/^\s*import\b[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]), ['./remotelogic.js', './callfx.js']);
  assert.doesNotMatch(src, /\bimport\s*\(/);
  for (const name of ['getUserMedia', 'MediaRecorder', 'RTCPeerConnection', 'RTCSessionDescription', 'RTCIceCandidate', 'captureStream', 'enumerateDevices', 'mediaDevices', 'geolocation']) {
    assert.ok(!src.includes(name), name);
  }
});

test('the signalling node names have the shape the database rules require', () => {
  assert.equal(C.CALL_OFFER, 'calloffer');
  assert.equal(C.CALL_ANSWER, 'callanswer');
  assert.equal(C.CALL_HANGUP, 'callhangup');
  const names = [C.CALL_OFFER, C.CALL_ANSWER, C.CALL_HANGUP];
  assert.equal(new Set(names).size, 3);
  for (const n of names) {
    assert.match(n, /^[a-z][0-9a-z]+$/);
    assert.ok(n.length >= 8 && n.length <= 40, n);
  }
});

test('the timings and the lengths', () => {
  assert.equal(C.CALL_RING_MS, 40000);
  assert.equal(C.CALL_CONNECT_MS, 25000);
  assert.equal(C.CALL_MAX_MS, 3600000);
  assert.equal(C.CALL_NAME_MAX, 40);
  assert.equal(C.CALL_CHAT_MAX, 300);
});

test('the reactions are exactly the eight, in order, and frozen', () => {
  assert.deepEqual([...C.CALL_EMOJI], ['❤️', '\u{1F602}', '\u{1F44F}', '\u{1F62E}', '\u{1F622}', '\u{1F389}', '\u{1F44D}', '\u{1F31F}']);
  assert.deepEqual([...C.CALL_EMOJI], ['❤️', '😂', '👏', '😮', '😢', '🎉', '👍', '🌟']);
  assert.ok(Object.isFrozen(C.CALL_EMOJI));
});

test('the filter presets are exactly the five, in order, frozen; filterCss reads them', () => {
  assert.deepEqual(Object.keys(C.CALL_FILTERS), ['none', 'bw', 'sepia', 'warm', 'soft']);
  assert.deepEqual(JSON.parse(JSON.stringify(C.CALL_FILTERS)), {
    none: { label: 'רגיל', css: 'none' },
    bw: { label: 'שחור־לבן', css: 'grayscale(1)' },
    sepia: { label: 'ספיה', css: 'sepia(0.9)' },
    warm: { label: 'חם', css: 'sepia(0.25) saturate(1.4)' },
    soft: { label: 'רך', css: 'blur(1.2px) brightness(1.05)' }
  });
  assert.ok(Object.isFrozen(C.CALL_FILTERS));
  for (const k of Object.keys(C.CALL_FILTERS)) assert.ok(Object.isFrozen(C.CALL_FILTERS[k]), k);
  for (const k of Object.keys(C.CALL_FILTERS)) assert.equal(C.filterCss(k), C.CALL_FILTERS[k].css);
  for (const j of [...JUNK, 'toString', '__proto__', 'constructor', 'BW', 'unknown']) assert.equal(C.filterCss(j), 'none');
});

test('readCallValue reads a ring, a cancel and a parent\'s mute, clips the name, refuses the rest', () => {
  assert.deepEqual(C.readCallValue({ action: 'ring', session: SESSION, name: 'אבא' }), { ok: true, value: { action: 'ring', session: SESSION, name: 'אבא', room: SESSION } });
  assert.deepEqual(C.readCallValue({ action: 'ring', session: SESSION }), { ok: true, value: { action: 'ring', session: SESSION, name: '', room: SESSION } });
  // v1.3.2: a ring of a GROUP names the call it joins; a ring without one is a call of its own
  const ROOM = 's' + 'b'.repeat(19);
  assert.deepEqual(C.readCallValue({ action: 'ring', session: SESSION, name: 'אבא', room: ROOM }), { ok: true, value: { action: 'ring', session: SESSION, name: 'אבא', room: ROOM } });
  assert.deepEqual(C.readCallValue({ action: 'cancel', session: SESSION, name: 'x' }), { ok: true, value: { action: 'cancel', session: SESSION } });
  // v1.3.2: a parent's mute of one device in the call; there is NO unmute on the wire (a child unmutes by a tap)
  assert.deepEqual(C.readCallValue({ action: 'mute', session: SESSION }), { ok: true, value: { action: 'mute', session: SESSION } });
  const long = 'א'.repeat(60);
  assert.equal(C.readCallValue({ action: 'ring', session: SESSION, name: long }).value.name, 'א'.repeat(40));
  assert.equal(C.readCallValue({ action: 'ring', session: SESSION, name: '  a\u0001b  ' }).value.name, 'a b');
  for (const bad of [{ action: 'ring' }, { action: 'ring', session: 'S0123456789abcdefghi' }, { action: 'ring', session: SESSION + 'x' }, { action: 'hangup', session: SESSION }, { session: SESSION }, { action: 'mute' }, { action: 'unmute', session: SESSION }, { action: 'ring', session: SESSION, room: 'junk' }, { action: 'ring', session: SESSION, room: 7 }]) {
    assert.deepEqual(C.readCallValue(bad), { ok: false });
  }
  for (const j of JUNK) assert.deepEqual(C.readCallValue(j), { ok: false });
  assert.deepEqual(C.readCallValue({ action: 'ring', session: SESSION, get name() { throw new Error('boom'); } }), { ok: false });
});

test('readCallValue agrees exactly with remotelogic COMMANDS.call.read', () => {
  const read = L.COMMANDS.call.read;
  const inputs = [
    { action: 'ring', session: SESSION, name: 'אמא' },
    { action: 'ring', session: SESSION },
    { action: 'ring', session: SESSION, name: 'אמא', room: 's' + 'b'.repeat(19) },
    { action: 'ring', session: SESSION, room: 'junk' },
    { action: 'ring', session: SESSION, room: 7 },
    { action: 'mute', session: SESSION },
    { action: 'mute' },
    { action: 'unmute', session: SESSION },
    { action: 'ring', session: SESSION, name: 7 },
    { action: 'ring', session: SESSION, name: ['x'] },
    { action: 'ring', session: SESSION, name: '\u0000 ' + 'ב'.repeat(80) + '\u007f' },
    { action: 'ring', session: SESSION, name: '😀'.repeat(50) },
    { action: 'cancel', session: SESSION },
    { action: 'cancel', session: SESSION, name: 'x' },
    { action: 'cancel' },
    { action: 'ring', session: 's123' },
    { action: 'ring', session: 7 },
    { action: 'other', session: SESSION },
    { session: SESSION },
    { action: 'RING', session: SESSION },
    null, undefined, 0, 'ring', [], [{ action: 'ring', session: SESSION }], {}
  ];
  for (const x of inputs) assert.deepEqual(C.readCallValue(x), read(x), JSON.stringify(x));
});

test('judgeRing: each refusal alone, and nothing refused', () => {
  const ok = { native: false, on: true, videoOn: true, hasCamera: true, foreground: true, busy: false, permitted: true };
  assert.equal(C.judgeRing(ok), null);
  assert.equal(C.judgeRing({ ...ok, native: true }), 'native');
  assert.equal(C.judgeRing({ ...ok, on: false }), 'call-off');
  assert.equal(C.judgeRing({ ...ok, hasCamera: false }), 'native');
  assert.equal(C.judgeRing({ ...ok, foreground: false }), 'not-foreground');
  assert.equal(C.judgeRing({ ...ok, busy: true }), 'call-busy');
  // a missing `native` and a missing `busy` do not refuse
  assert.equal(C.judgeRing({ on: true, videoOn: true, hasCamera: true, foreground: true, permitted: true }), null);
});

test('judgeRing (C7): a revoked camera or microphone grant refuses the ring — no prompt in front of the child', () => {
  const ok = { native: false, on: true, videoOn: true, hasCamera: true, foreground: true, busy: false, permitted: true };
  assert.equal(C.judgeRing({ ...ok, permitted: false }), 'no-permission');
  // a grant that was never read is no grant
  const { permitted, ...unread } = ok;
  assert.equal(permitted, true);
  assert.equal(C.judgeRing(unread), 'no-permission');
  // the order: every earlier refusal keeps its word, and busy is judged before the grant
  assert.equal(C.judgeRing({ ...ok, permitted: false, busy: true }), 'call-busy');
  assert.equal(C.judgeRing({ ...ok, permitted: false, foreground: false }), 'not-foreground');
  assert.equal(C.judgeRing({ ...ok, permitted: false, on: false }), 'call-off');
  assert.equal(C.judgeRing({ ...ok, permitted: false, native: true }), 'native');
});

test('judgeRing: strict booleans — truthy is not true', () => {
  const ok = { native: false, on: true, videoOn: true, hasCamera: true, foreground: true, busy: false, permitted: true };
  for (const v of [1, 'true', {}, [], 'yes']) {
    assert.equal(C.judgeRing({ ...ok, on: v }), 'call-off');
    assert.equal(C.judgeRing({ ...ok, hasCamera: v }), 'native');
    assert.equal(C.judgeRing({ ...ok, foreground: v }), 'not-foreground');
    assert.equal(C.judgeRing({ ...ok, permitted: v }), 'no-permission');
    assert.equal(C.judgeRing({ ...ok, native: v }), null);
    assert.equal(C.judgeRing({ ...ok, busy: v }), null);
  }
});

test('judgeRing: the first failing check wins', () => {
  const ok = { native: false, on: true, videoOn: true, hasCamera: true, foreground: true, busy: false, permitted: true };
  assert.equal(C.judgeRing({ ...ok, native: true, on: false }), 'native');
  assert.equal(C.judgeRing({ ...ok, on: false, hasCamera: false }), 'call-off');
  assert.equal(C.judgeRing({ ...ok, hasCamera: false, foreground: false }), 'native');
  assert.equal(C.judgeRing({ ...ok, foreground: false, busy: true }), 'not-foreground');
  assert.equal(C.judgeRing({ ...ok, on: false, busy: true }), 'call-off');
  assert.equal(C.judgeRing({ native: true, on: false, hasCamera: false, foreground: false, busy: true }), 'native');
  assert.equal(C.judgeRing({ native: false, on: false, hasCamera: false, foreground: false, busy: true }), 'call-off');
});

test('judgeRing and judgeCancel are total, and their words are answer codes', () => {
  for (const j of JUNK) {
    assert.equal(C.judgeRing(j), 'call-off');
    assert.equal(C.judgeCancel(j), 'no-ring');
  }
  assert.equal(C.judgeRing(), 'call-off');
  assert.equal(C.judgeCancel(), 'no-ring');
  assert.equal(C.judgeRing({ get native() { throw new Error('x'); }, on: true, videoOn: true, hasCamera: true, foreground: true, permitted: true }), null);
  assert.equal(C.judgeCancel({ ringing: true }), null);
  for (const v of [false, 1, 'true', null]) assert.equal(C.judgeCancel({ ringing: v }), 'no-ring');
  // every refusal word IS a key of remotelogic's answer table, so a refusal is never sent unnamed
  for (const w of ['native', 'call-off', 'not-foreground', 'call-busy', 'no-permission', 'no-ring']) {
    assert.match(w, /^[a-z][a-z-]*$/);
    assert.ok(Object.prototype.hasOwnProperty.call(L.ACK_CODES, w), w + ' is an ACK_CODES key');
    assert.notEqual(C.endReasonText(w), 'השיחה הסתיימה', w);
  }
});

test('nextCallState: the whole transition table', () => {
  const table = [
    ['idle', 'dial', 'ringing-out'],
    ['idle', 'ring-in', 'ringing-in'],
    ['ringing-out', 'answer-in', 'connecting'],
    ['ringing-out', 'decline', 'ended'],
    ['ringing-out', 'cancel', 'ended'],
    ['ringing-out', 'timeout', 'ended'],
    ['ringing-in', 'accept', 'connecting'],
    ['ringing-in', 'decline', 'ended'],
    ['ringing-in', 'cancel', 'ended'],
    ['ringing-in', 'timeout', 'ended'],
    ['connecting', 'connected', 'live'],
    ['connecting', 'timeout', 'ended'],
    ['connecting', 'error', 'ended'],
    ['connecting', 'hangup', 'ended'],
    ['connecting', 'peer-gone', 'ended'],
    ['live', 'hangup', 'ended'],
    ['live', 'peer-gone', 'ended'],
    ['live', 'error', 'ended'],
    ['live', 'cap', 'ended'],
    ['ended', 'reset', 'idle']
  ];
  for (const [s, e, n] of table) assert.equal(C.nextCallState(s, e), n, `${s} --${e}-->`);
  for (const s of ['ringing-out', 'ringing-in', 'connecting', 'live', 'ended']) {
    assert.equal(C.nextCallState(s, 'background'), 'ended', s);
    assert.equal(C.nextCallState(s, 'off'), 'ended', s);
  }
  assert.equal(C.nextCallState('idle', 'background'), 'idle');
  assert.equal(C.nextCallState('idle', 'off'), 'idle');
  assert.deepEqual([...C.CALL_STATES], ['idle', 'ringing-out', 'ringing-in', 'connecting', 'live', 'ended']);
});

test('nextCallState: every unlisted pair keeps the state; junk is total', () => {
  const events = ['dial', 'ring-in', 'answer-in', 'decline', 'cancel', 'timeout', 'accept', 'connected', 'error', 'hangup', 'peer-gone', 'cap', 'background', 'off', 'reset'];
  const listed = new Set([
    'idle/dial', 'idle/ring-in', 'ringing-out/answer-in', 'ringing-out/decline', 'ringing-out/cancel', 'ringing-out/timeout',
    'ringing-in/accept', 'ringing-in/decline', 'ringing-in/cancel', 'ringing-in/timeout',
    'connecting/connected', 'connecting/timeout', 'connecting/error', 'connecting/hangup', 'connecting/peer-gone',
    'live/hangup', 'live/peer-gone', 'live/error', 'live/cap', 'ended/reset'
  ]);
  for (const s of C.CALL_STATES) {
    for (const e of events) {
      if (listed.has(`${s}/${e}`) || (s !== 'idle' && (e === 'background' || e === 'off'))) continue;
      assert.equal(C.nextCallState(s, e), s, `${s} --${e}-->`);
    }
    for (const j of [...JUNK, 'toString', '__proto__']) assert.equal(C.nextCallState(s, j), s);
  }
  assert.equal(C.nextCallState('live', 'connected'), 'live');
  assert.equal(C.nextCallState('idle', 'accept'), 'idle');
  for (const j of [null, undefined, 7, 'nope', 'toString', '__proto__']) assert.equal(C.nextCallState(j, 'dial'), j);
});

test('endReasonText: every reason, and the default', () => {
  const want = {
    hangup: 'השיחה נסגרה', declined: 'השיחה נדחתה', cancelled: 'השיחה בוטלה', timeout: 'אף אחד לא ענה',
    error: 'השיחה נפלה בגלל תקלה ברשת', background: 'האפליקציה ברקע — השיחה נסגרה', off: 'השיחות כובו במכשיר הזה',
    'peer-gone': 'הצד השני יצא מהשיחה', cap: 'השיחה הגיעה לזמן המרבי', 'call-busy': 'המכשיר עסוק כרגע',
    native: 'במכשיר הזה אין שיחות וידאו', 'call-off': 'השיחות כבויות במכשיר שהתבקש',
    'not-foreground': 'המכשיר לא פתוח כרגע', 'no-ring': 'אין צלצול פעיל לבטל'
  };
  for (const [k, v] of Object.entries(want)) assert.equal(C.endReasonText(k), v, k);
  for (const j of [...JUNK, 'toString', '__proto__', 'nope']) assert.equal(C.endReasonText(j), 'השיחה הסתיימה');
});

test('endReasonText (C12): a locked callee\'s refusal shows its own text; the call table names no-ack, write, no-media and covered', () => {
  assert.equal(C.endReasonText('locked'), L.refusalText('locked'));
  assert.equal(C.endReasonText('locked'), 'לא בוצע — המכשיר נעול כרגע', 'the refusal, in the answer table\'s words');
  assert.equal(C.endReasonText('parent-screen'), L.refusalText('parent-screen'));
  assert.equal(C.endReasonText('no-permission'), L.refusalText('no-permission'));
  assert.equal(C.endReasonText('busy'), L.refusalText('busy'));
  assert.equal(C.endReasonText('no-ack'), 'הטאבלט לא ענה, וייתכן שהוא לא מחובר — השיחה לא התחילה');
  assert.equal(C.endReasonText('write'), 'הבקשה לא נשלחה. בדקו את החיבור ונסו שוב');
  assert.equal(C.endReasonText('no-media'), 'המצלמה או המיקרופון לא נפתחו במכשיר הזה — נסו שוב');
  assert.equal(C.endReasonText('covered'), 'מסך אחר כיסה את האפליקציה — השיחה נסגרה');
  // 'ok' is never a reason to show, and a code neither table names is the generic sentence
  assert.equal(C.endReasonText('ok'), 'השיחה הסתיימה');
  assert.equal(C.endReasonText('not-a-code'), 'השיחה הסתיימה');
  for (const code of C.CALLEE_REFUSALS) assert.notEqual(C.endReasonText(code), 'השיחה הסתיימה', code);
  for (const code of ['no-ack', 'write', 'no-media', 'covered']) assert.notEqual(C.endReasonText(code), 'השיחה הסתיימה', code);
});

test('refusedByCallee (C3): only the callee\'s own refusals mean that nothing rang', () => {
  // v1.3.2: 'room-full' joined the list — a full room refuses a join, so nothing rang (the joiner's answer, not a hang-up);
  // 'video-off' too — the callee's profile switch refused the ring before anything rang
  const own = ['native', 'call-off', 'not-foreground', 'call-busy', 'no-permission', 'bad', 'parent-screen', 'busy', 'locked', 'unsupported', 'room-full', 'video-off'];
  assert.deepEqual([...C.CALLEE_REFUSALS], own);
  for (const code of own) assert.equal(C.refusedByCallee(code), true, code);
  // every other answer may have left a ring up on the callee: no receipt, a failed write, a slow handler…
  for (const code of ['no-ack', 'write', 'slow', 'error', 'background', 'no-media', 'expired', 'clock', 'dup', 'ok', 'timeout', '', 'toString']) {
    assert.equal(C.refusedByCallee(code), false, code);
  }
  for (const j of JUNK) assert.equal(C.refusedByCallee(j), false);
  for (const code of own) assert.ok(Object.prototype.hasOwnProperty.call(L.ACK_CODES, code), code + ' has its sentence');
});

test('formatMmSs', () => {
  assert.equal(C.formatMmSs(0), '0:00');
  assert.equal(C.formatMmSs(999), '0:00');
  assert.equal(C.formatMmSs(5000), '0:05');
  assert.equal(C.formatMmSs(125000), '2:05');
  assert.equal(C.formatMmSs(600000), '10:00');
  assert.equal(C.formatMmSs(3600000), '60:00');
  for (const j of [...JUNK, -5000, -Infinity, '125000']) assert.equal(C.formatMmSs(j), '0:00');
});

test('callBannerText for every state', () => {
  assert.equal(C.callBannerText('live', 65000), 'שיחה פעילה — שני הצדדים רואים ושומעים · 1:05');
  assert.equal(C.callBannerText('live', NaN), 'שיחה פעילה — שני הצדדים רואים ושומעים · 0:00');
  assert.equal(C.callBannerText('live'), 'שיחה פעילה — שני הצדדים רואים ושומעים · 0:00');
  assert.equal(C.callBannerText('ringing-out', 1000), 'מתקשר…');
  assert.equal(C.callBannerText('ringing-in', 1000), 'שיחה נכנסת…');
  assert.equal(C.callBannerText('connecting', 1000), 'מתחבר…');
  assert.equal(C.callBannerText('idle', 1000), '');
  assert.equal(C.callBannerText('ended', 1000), '');
  for (const j of JUNK) assert.equal(C.callBannerText(j, 1000), '');
});

const id = (c) => 'd' + c.repeat(19);

test('callableDevices: filtering — self, TV, bad ids, no name; role; clip', () => {
  const recs = [
    { id: id('a'), rec: { name: 'טאבלט', role: 'controlled' } },
    { id: id('b'), rec: { name: 'הטלפון של אבא', role: 'parent' } },
    { id: id('c'), rec: { name: 'טלוויזיה', tv: true } },
    { id: id('d'), rec: { name: 'אני' } },
    { id: 'D' + 'e'.repeat(19), rec: { name: 'bad id' } },
    { id: id('f') + 'x', rec: { name: 'too long' } },
    { id: id('g'), rec: { name: '   ' } },
    { id: id('h'), rec: { name: 7 } },
    { id: id('i'), rec: null },
    { id: id('j'), rec: { name: 'ג'.repeat(60), role: 'admin', tv: 'true' } },
    null, 7, 'x'
  ];
  const out = C.callableDevices(recs, id('d'));
  // a parent's phone (id b) IS offered: its inbox obeys a call (remote.js), and only a call
  assert.deepEqual(out.map((d) => d.id).sort(), [id('a'), id('b'), id('j')]);
  const j = out.find((d) => d.id === id('j'));
  assert.equal(j.name, 'ג'.repeat(40));
  assert.equal(j.role, 'controlled');
  assert.equal(out.find((d) => d.id === id('b')).role, 'parent');
  for (const d of out) assert.deepEqual(Object.keys(d), ['id', 'name', 'role']);
});

test('callableDevices: a parent device is callable and says so by its role; a TV never is', () => {
  const recs = [
    { id: id('a'), rec: { name: 'אמא', role: 'parent' } },
    { id: id('b'), rec: { name: 'אבא', role: 'parent', tv: false } },
    { id: id('c'), rec: { name: 'טאבלט', role: 'controlled' } },
    { id: id('d'), rec: { name: 'בלי תפקיד' } },
    { id: id('e'), rec: { name: 'טלוויזיה', role: 'parent', tv: true } }
  ];
  const out = C.callableDevices(recs, null);
  assert.deepEqual(out.map((d) => d.id), [id('b'), id('a'), id('d'), id('c')]);
  assert.deepEqual(out.map((d) => d.role), ['parent', 'parent', 'controlled', 'controlled']);
  assert.deepEqual(C.callableDevices({ [id('a')]: { name: 'אמא', role: 'parent' } }, null).map((d) => d.id), [id('a')]);
});

test('callableDevices: sorted by Hebrew name, a map is accepted, at most 50', () => {
  const map = { [id('a')]: { name: 'גלעד' }, [id('b')]: { name: 'אביגיל' }, [id('c')]: { name: 'בני' } };
  assert.deepEqual(C.callableDevices(map, null).map((d) => d.name), ['אביגיל', 'בני', 'גלעד']);
  assert.deepEqual(C.callableDevices(Object.entries(map).map(([k, rec]) => ({ id: k, rec })), id('c')).map((d) => d.name), ['אביגיל', 'גלעד']);
  const many = [];
  for (let i = 0; i < 80; i++) many.push({ id: 'd' + String(i).padStart(19, '0'), rec: { name: 'מכשיר ' + String(i).padStart(2, '0') } });
  const out = C.callableDevices(many, null);
  assert.equal(out.length, 50);
  assert.equal(out[0].name, 'מכשיר 00');
});

test('callableDevices is total', () => {
  for (const j of JUNK) assert.deepEqual(C.callableDevices(j, id('a')), []);
  const bad = [{ id: id('a'), get rec() { throw new Error('x'); } }, { id: id('b'), rec: { get name() { throw new Error('x'); } } }, { id: id('c'), rec: { name: 'ok', get tv() { throw new Error('x'); } } }];
  assert.deepEqual(C.callableDevices(bad, null), [{ id: id('c'), name: 'ok', role: 'controlled' }]);
});

test('callCapableRecords (C9): a tablet on an app before the calls is neither offered nor counted', () => {
  const recs = [
    { id: id('a'), rec: { name: 'ישן', app: '1.2.1' } },
    { id: id('b'), rec: { name: 'חדש', app: '1.3.0' } },
    { id: id('c'), rec: { name: 'בלי גרסה' } },
    { id: id('d'), rec: { name: 'גרסה חדשה', app: '1.4.2' } },
    { id: id('e'), rec: { name: 'גרסה לא מובנת', app: 'x' } },
    { id: id('f'), rec: null }
  ];
  const capable = C.callCapableRecords(recs);
  assert.deepEqual(capable.map((r) => r.id), [id('b'), id('d')]);
  assert.deepEqual(capable[0], recs[1], 'the pair is passed on as it was');
  // the picker and the home count read the same list: an old tablet is neither offered nor counted
  assert.deepEqual(C.callableDevices(capable, id('z')).map((d) => d.name).sort(), ['גרסה חדשה', 'חדש']);
  assert.equal(C.callableDevices(C.callCapableRecords([recs[0]]), id('z')).length, 0, 'a fleet of old tablets: no call button');
  // a plain map is read the same way
  assert.deepEqual(C.callCapableRecords({ [id('a')]: { name: 'ישן', app: '1.2.1' }, [id('b')]: { name: 'חדש', app: '1.3.0' } }).map((r) => r.id), [id('b')]);
  for (const j of JUNK) assert.deepEqual(C.callCapableRecords(j), []);
});

test('readChatText strips controls and bidi characters, trims, clips by code points', () => {
  assert.equal(C.readChatText('  שלום  '), 'שלום');
  assert.equal(C.readChatText('a\u0000b\u001fc\u007fd'), 'abcd');
  assert.equal(C.readChatText('‮abc‪‫‬‭⁦⁧⁨⁩'), 'abc');
  assert.equal(C.readChatText('line\nbreak'), 'linebreak');
  assert.equal(C.readChatText('‏ ok ‎'), '‏ ok ‎'); // marks are not overrides
  const long = 'שלום עולם '.repeat(40); // 400 characters
  assert.equal(long.length, 400);
  const out = C.readChatText(long);
  assert.equal(Array.from(out).length, 300);
  assert.ok(long.startsWith(out));
  const emoji = '😀'.repeat(400);
  assert.equal(Array.from(C.readChatText(emoji)).length, 300);
  for (const j of JUNK) if (typeof j !== 'string') assert.equal(C.readChatText(j), '');
});

test('readReaction', () => {
  for (const e of C.CALL_EMOJI) assert.equal(C.readReaction(e), e);
  for (const j of [...JUNK, '❤', '❤️❤️', ' ❤️', '💩', 'heart']) assert.equal(C.readReaction(j), null);
});

test('callLogLine', () => {
  assert.equal(C.callLogLine('ring-in', { name: 'אבא' }), 'שיחה נכנסת מאבא');
  assert.equal(C.callLogLine('accepted', { name: 'אבא' }), 'שיחה נענתה');
  assert.equal(C.callLogLine('started', { name: 'סבתא' }), 'שיחה יזומה אל סבתא');
  assert.equal(C.callLogLine('ended', { reason: 'declined' }), 'שיחה נסגרה — השיחה נדחתה');
  assert.equal(C.callLogLine('ended', {}), 'שיחה נסגרה — השיחה הסתיימה');
  assert.equal(C.callLogLine('ring-in', {}), 'שיחה נכנסת ממכשיר אחר');
  assert.equal(C.callLogLine('started', { name: '   ' }), 'שיחה יזומה אל מכשיר אחר');
  assert.equal(C.callLogLine('started', { name: 'ד'.repeat(60) }), 'שיחה יזומה אל ' + 'ד'.repeat(40));
  assert.equal(C.callLogLine('started'), 'שיחה יזומה אל מכשיר אחר');
  for (const j of JUNK) {
    assert.equal(C.callLogLine(j, { name: 'x' }), '');
    assert.equal(typeof C.callLogLine('ended', j), 'string');
    assert.equal(C.callLogLine('ring-in', j), 'שיחה נכנסת ממכשיר אחר');
  }
  assert.equal(C.callLogLine('ended', { get reason() { throw new Error('x'); } }), 'שיחה נסגרה — השיחה הסתיימה');
});

// v1.3.2: the per-profile video-calls switch (docs/REMOTE_CONTROL.md §14.4)
test('videoCallsAllowed: every profile that decides must be ON; an empty list allows; anything else refuses', () => {
  assert.equal(C.videoCallsAllowed([]), true, 'no child profile: nothing to switch off');
  assert.equal(C.videoCallsAllowed([true]), true);
  assert.equal(C.videoCallsAllowed([true, true]), true);
  assert.equal(C.videoCallsAllowed([true, false]), false, 'one OFF refuses');
  assert.equal(C.videoCallsAllowed([false]), false);
  for (const junk of ['true', 1, null, undefined, {}, 'yes']) assert.equal(C.videoCallsAllowed([junk]), false, String(junk));
  for (const notAList of [undefined, null, true, 'x', {}]) assert.equal(C.videoCallsAllowed(notAList), false, 'not a list refuses');
});

test('videoDecidingIds: an open profile decides alone; the picker and a closed app read every profile; junk counts as OFF; an unreadable list is null', () => {
  assert.deepEqual(C.videoDecidingIds('p1', null), ['p1']);
  assert.deepEqual(C.videoDecidingIds('p1', [{ id: 'p2' }]), ['p1'], 'the open profile decides, not the list');
  assert.deepEqual(C.videoDecidingIds(null, [{ id: 'p1' }, { id: 'p2' }]), ['p1', 'p2']);
  assert.deepEqual(C.videoDecidingIds('', [{ id: 'p1' }]), ['p1'], 'an empty id is no open profile');
  assert.deepEqual(C.videoDecidingIds(null, []), [], 'no profile at all: nothing decides');
  assert.deepEqual(C.videoDecidingIds(null, [{ id: 'p1' }, null, { name: 'no id' }, { id: '' }]), ['p1', null, null, null],
    'junk stays in the list as null, so it counts as OFF and never as absent');
  for (const bad of [undefined, null, 'list', {}]) assert.equal(C.videoDecidingIds(null, bad), null, 'an unreadable list answers null');
});

test('judgeRing (v1.3.2): the profile\'s own switch comes after the device\'s, and only a stored true lets a ring in', () => {
  const ok = { native: false, on: true, videoOn: true, hasCamera: true, foreground: true, busy: false, permitted: true };
  assert.equal(C.judgeRing({ ...ok, videoOn: false }), 'video-off');
  assert.equal(C.judgeRing({ ...ok, videoOn: undefined }), 'video-off', 'a switch that was not read refuses');
  for (const v of ['true', 1, null, {}]) assert.equal(C.judgeRing({ ...ok, videoOn: v }), 'video-off', String(v));
  assert.equal(C.judgeRing({ ...ok, on: false, videoOn: false }), 'call-off', 'the device switch is judged first');
  assert.equal(C.judgeRing({ ...ok, native: true, videoOn: false }), 'native', 'a native call is judged before the switch');
  assert.equal(C.judgeRing({ ...ok, videoOn: false, hasCamera: false }), 'video-off', 'the switch is judged before the camera');
  assert.equal(C.judgeRing({ ...ok, videoOn: false, busy: true }), 'video-off', 'and before the busy check');
});

test('the two new sentences (v1.3.2): a ring the switch refused reads as a decline; a call the switch ended says so', () => {
  assert.equal(C.endReasonText('video-off'), 'השיחה נדחתה');
  assert.equal(C.endReasonText('profile-off'), 'השיחות כבויות לפרופיל הזה כרגע');
});
