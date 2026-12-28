// callroomlogic.js — the rules of a GROUP video call (docs/REMOTE_CONTROL.md §14.4, the group part).
//
// What is pinned here: the room's size (four devices, your own included) and the roster's (two others), the wire
// shapes of the roster, the mute state and the request to speak, the ring rule (every ring waits for a tap, a member's
// included; a busy device and a full room refuse), the dials a joiner makes, the banner's words, and
// the window of a request to speak. Every reader is fed junk too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as R from '../www/js/callroomlogic.js';

const ROOM = 's0123456789abcdefghi';
const ROOM2 = 's' + 'z'.repeat(19);
const A = 'd' + 'a'.repeat(19);
const B = 'd' + 'b'.repeat(19);
const C = 'd' + 'c'.repeat(19);
const D = 'd' + 'd'.repeat(19);
const E = 'd' + 'e'.repeat(19);
const throwing = new Proxy({}, { get() { throw new Error('boom'); }, has() { throw new Error('boom'); }, ownKeys() { throw new Error('boom'); } });
const getterThrows = Object.defineProperty({}, 'k', { get() { throw new Error('boom'); }, enumerable: true });
const JUNK = [null, undefined, NaN, 0, 7, -1, Infinity, '', 'x', [], [1, 2], {}, true, false, throwing, getterThrows, () => 1, Symbol('s')];

test('the module imports nothing and names no capture API', () => {
  const src = readFileSync(new URL('../www/js/callroomlogic.js', import.meta.url), 'utf8');
  assert.deepEqual([...src.matchAll(/^\s*import\b/gm)], []);
  for (const name of ['getUserMedia', 'MediaRecorder', 'RTCPeerConnection', 'captureStream', 'getStats', 'geolocation']) {
    assert.ok(!src.includes(name), name);
  }
});

test('the room holds four devices, the roster names two others, and an ask stays open for a minute', () => {
  assert.equal(R.ROOM_MAX, 4);
  assert.equal(R.ROSTER_MAX, 2, 'the room less the sender and the receiver');
  assert.equal(R.ASK_MS, 60000);
  assert.equal(R.ROOM_NAME_MAX, 40);
});

test('readRoster reads back what makeRoster built, and refuses a roster it could not have built', () => {
  const made = R.makeRoster(ROOM, [{ id: B, name: 'נועם' }, { id: C, name: 'אמא' }]);
  assert.deepEqual(made, { k: 'roster', room: ROOM, peers: [{ id: B, name: 'נועם' }, { id: C, name: 'אמא' }] });
  assert.deepEqual(R.readRoster(JSON.parse(JSON.stringify(made))), { ok: true, value: { room: ROOM, peers: [{ id: B, name: 'נועם' }, { id: C, name: 'אמא' }] } });
  assert.deepEqual(R.readRoster({ k: 'roster', room: ROOM, peers: [] }), { ok: true, value: { room: ROOM, peers: [] } });
  // refused whole: a bad room, a wrong kind, a malformed or duplicate peer, more than ROSTER_MAX peers
  const bad = [
    { k: 'roster', room: 'nope', peers: [] },
    { k: 'roster', room: ROOM },
    { k: 'roster', room: ROOM, peers: [{ id: 'x', name: 'a' }] },
    { k: 'roster', room: ROOM, peers: [{ id: B }, { id: B }] },
    { k: 'roster', room: ROOM, peers: [{ id: B }, { id: C }, { id: D }] },
    { k: 'roster', room: ROOM, peers: [null] },
    { k: 'ring', room: ROOM, peers: [] },
    { k: 'roster', room: ROOM, peers: 'B' }
  ];
  for (const x of bad) assert.deepEqual(R.readRoster(x), { ok: false }, JSON.stringify(x));
  for (const j of JUNK) assert.deepEqual(R.readRoster(j), { ok: false });
  assert.equal(R.makeRoster(ROOM, [{ id: B }, { id: C }, { id: D }]), null);
  assert.equal(R.makeRoster('x', []), null);
});

test('a roster name is clipped to 40 code points and stripped of controls and bidi marks', () => {
  const long = 'א'.repeat(60);
  assert.equal(R.readRoster({ k: 'roster', room: ROOM, peers: [{ id: B, name: long }] }).value.peers[0].name, 'א'.repeat(40));
  assert.equal(R.readRoster({ k: 'roster', room: ROOM, peers: [{ id: B, name: '  a\u0001b‮ c  ' }] }).value.peers[0].name, 'a b c');
  assert.equal(R.readRoster({ k: 'roster', room: ROOM, peers: [{ id: B, name: 7 }] }).value.peers[0].name, '');
});

test('readMuteState: a mute or an unmute of the microphone is a boolean, nothing else', () => {
  assert.deepEqual(R.readMuteState({ k: 'mute', on: true }), { ok: true, on: true });
  assert.deepEqual(R.readMuteState({ k: 'mute', on: false }), { ok: true, on: false });
  for (const bad of [{ k: 'mute', on: 'yes' }, { k: 'mute', on: 1 }, { k: 'mute' }, { k: 'unmute', on: false }]) {
    assert.deepEqual(R.readMuteState(bad), { ok: false }, JSON.stringify(bad));
  }
  for (const j of JUNK) assert.deepEqual(R.readMuteState(j), { ok: false });
});

test('readAsk: exactly the request to speak, nothing that merely looks like it', () => {
  assert.equal(R.readAsk({ k: 'ask' }), true);
  for (const bad of [{ k: 'ASK' }, { k: 'mute' }, { k: 'answer' }, {}]) assert.equal(R.readAsk(bad), false, JSON.stringify(bad));
  for (const j of JUNK) assert.equal(R.readAsk(j), false);
});

test('countMembers counts distinct devices and nothing else', () => {
  assert.equal(R.countMembers([A, B, A]), 2);
  assert.equal(R.countMembers([A, 'x', null, 7, ROOM]), 1);
  for (const j of JUNK) assert.equal(R.countMembers(j), 0);
});

test('canInvite: a room with space takes one more device; pending dials count as members', () => {
  assert.equal(R.canInvite([A, B, C], []), true);
  assert.equal(R.canInvite([A, B, C, D], []), false);
  assert.equal(R.canInvite([A, B], [C, D]), false, 'two dials under way fill it');
  assert.equal(R.canInvite([A, A, B], []), true, 'a device counted once');
  assert.equal(R.canInvite(null, null), true);
});

test('judgeJoin: every ring waits for a tap, a member\'s included; a busy device and a full room refuse', () => {
  // a ring that names no room this build can read
  assert.equal(R.judgeJoin({ ringRoom: 'nope', myRoom: null, busy: false, members: [] }), 'bad');
  for (const j of JUNK) assert.equal(R.judgeJoin(j), 'bad', String(typeof j));
  // not in a room: the child taps
  assert.equal(R.judgeJoin({ ringRoom: ROOM, myRoom: null, busy: false, members: [] }), 'ring');
  assert.equal(R.judgeJoin({ ringRoom: ROOM, busy: false, members: [] }), 'ring', 'a missing room is no room');
  // busy wins over everything else: a card is up, or a call is going on
  assert.equal(R.judgeJoin({ ringRoom: ROOM, myRoom: null, busy: true, members: [] }), 'busy');
  assert.equal(R.judgeJoin({ ringRoom: ROOM, myRoom: ROOM, busy: true, members: [A, B] }), 'busy');
  // in ANOTHER room: busy, not a join
  assert.equal(R.judgeJoin({ ringRoom: ROOM2, myRoom: ROOM, busy: false, members: [A, B] }), 'busy');
  // a member's ring for this room waits for the child's tap too (V5, decided 28.12.2026) while the room has space…
  assert.equal(R.judgeJoin({ ringRoom: ROOM, myRoom: ROOM, busy: false, members: [A, B] }), 'ring');
  assert.equal(R.judgeJoin({ ringRoom: ROOM, myRoom: ROOM, busy: false, members: [A, B, C] }), 'ring');
  // …and refused as full when it holds four devices (the local enforcement; a concurrent invite can still overfill)
  assert.equal(R.judgeJoin({ ringRoom: ROOM, myRoom: ROOM, busy: false, members: [A, B, C, D] }), 'room-full');
  assert.equal(R.judgeJoin({ ringRoom: ROOM, myRoom: ROOM, busy: false, members: [A, B, C, D, E] }), 'room-full', 'five is not more than full');
});

test('dialsFor: the roster\'s peers in roster order, minus self, the members held and the dials pending, never over the room', () => {
  const roster = [{ id: B, name: 'נועם' }, { id: C, name: 'אמא' }];
  assert.deepEqual(R.dialsFor({ self: D, roster, members: [A], pending: [] }), [{ id: B, name: 'נועם' }, { id: C, name: 'אמא' }]);
  assert.deepEqual(R.dialsFor({ self: B, roster, members: [A], pending: [] }), [{ id: C, name: 'אמא' }], 'never dial yourself');
  assert.deepEqual(R.dialsFor({ self: D, roster, members: [A, B], pending: [] }), [{ id: C, name: 'אמא' }], 'never dial a member twice');
  assert.deepEqual(R.dialsFor({ self: D, roster, members: [A], pending: [C] }), [{ id: B, name: 'נועם' }], 'a dial already under way');
  // the room holds four: a roster of two cannot push a room of three past four
  assert.deepEqual(R.dialsFor({ self: D, roster, members: [A, E, D], pending: [] }), [{ id: B, name: 'נועם' }]);
  // this device counts as a member even when the caller did not list it: D, A, E make three, so one more fits
  assert.deepEqual(R.dialsFor({ self: D, roster: [{ id: B }, { id: C }], members: [A, E], pending: [] }), [{ id: B, name: '' }]);
  assert.deepEqual(R.dialsFor({ self: D, roster: [{ id: B }, { id: C }], members: [A, E, B], pending: [] }), [], 'four devices already: no dial');
  // junk in the roster is skipped, never dialed
  assert.deepEqual(R.dialsFor({ self: D, roster: [null, { id: 'nope' }, { id: C }], members: [A], pending: [] }), [{ id: C, name: '' }]);
  for (const j of JUNK) assert.deepEqual(R.dialsFor({ self: D, roster: j, members: [A], pending: [] }), []);
  assert.deepEqual(R.dialsFor(), []);
});

test('roomBannerText: nothing for two, the count from three, FULL at four, and junk is nothing', () => {
  assert.equal(R.roomBannerText(0), '');
  assert.equal(R.roomBannerText(1), '');
  assert.equal(R.roomBannerText(2), '');
  assert.equal(R.roomBannerText(3), 'בשיחה: 3 מכשירים');
  assert.equal(R.roomBannerText(4), 'בשיחה: 4 מכשירים · החדר מלא');
  assert.equal(R.roomBannerText(9), 'בשיחה: 4 מכשירים · החדר מלא', 'a count past the room is the room');
  // a finite number is a count (7 is "past the room", so FULL); every other junk, and the non-finite and negative numbers, is nothing
  for (const j of [...JUNK.filter((x) => typeof x !== 'number'), NaN, Infinity, -1]) assert.equal(R.roomBannerText(j), '', typeof j);
});

test('askOpen: open from the moment it is sent for a minute, shut after, never before it was sent', () => {
  const T = 1766200000000;
  assert.equal(R.askOpen(T, T), true);
  assert.equal(R.askOpen(T, T + R.ASK_MS - 1), true);
  assert.equal(R.askOpen(T, T + R.ASK_MS), false);
  assert.equal(R.askOpen(T, T - 1), false, 'a clock that went back closes nothing it never opened');
  for (const j of JUNK) {
    assert.equal(R.askOpen(j, T), false);
    assert.equal(R.askOpen(T, j), false);
  }
});

test('the room\'s state is the most active of its pairs: live over connecting over ringing-in over ringing-out', () => {
  assert.equal(R.roomStateOf(['ringing-out', 'live']), 'live');
  assert.equal(R.roomStateOf(['ringing-out', 'connecting']), 'connecting');
  assert.equal(R.roomStateOf(['ended', 'ringing-in', 'ringing-out']), 'ringing-in');
  assert.equal(R.roomStateOf(['ringing-out']), 'ringing-out');
  assert.equal(R.roomStateOf(['idle', 'ended']), 'idle');
  assert.equal(R.roomStateOf([]), 'idle');
  assert.equal(R.roomStateOf(null), 'idle');
  assert.equal(R.roomStateOf('live'), 'idle', 'a junk list is idle, never a state');
});

test('the rest edge leaves ONCE per rest: a push that finds the tablet still resting is no second leave, and the edge re-arms', () => {
  let held = false;
  const leaves = [];
  const push = (resting) => {
    const s = R.restEdge(held, resting);
    held = s.held;
    if (s.leave) leaves.push(resting);
  };
  push(false);
  push(true);
  push(true);
  push(false);
  push(true);
  assert.equal(leaves.length, 2, 'one leave for each rest, however many pushes find it');
});

test('the rest edge reads junk as not resting, and a held value other than true as not held', () => {
  assert.deepEqual(R.restEdge(false, undefined), { held: false, leave: false });
  assert.deepEqual(R.restEdge(false, 'yes'), { held: false, leave: false });
  assert.deepEqual(R.restEdge(true, 1), { held: false, leave: false });
  assert.deepEqual(R.restEdge(undefined, true), { held: true, leave: true });
  assert.deepEqual(R.restEdge('x', true), { held: true, leave: true });
  assert.deepEqual(R.restEdge(true, true), { held: true, leave: false });
});

