// callroomlogic.js — the rules of a GROUP video call (docs/REMOTE_CONTROL.md §14.4, the group part): up to four
// devices, your own included, every device linked to every other device (a mesh: N−1 links per device). PURE: imports
// nothing and names no browser API. callroom.js (the controller) asks these rules and never decides by itself.
//
// THE RULES (approved on 27.12.2026; the tap rule changed on 28.12.2026, review V5):
//   - a ring carries the call's ROOM: the session of the group's first pair (a ring without one is a call of its own);
//   - EVERY ring is answered with a tap, a member's included: the room's id is a session id that every family device can
//     read (the rings sit in the shared mailboxes), so a ring that names it proves nothing. A joiner's dials reach the
//     members, and each member's child taps to accept, as for any call;
//   - a device in another call refuses (busy); a full room (ROOM_MAX devices) refuses a new device ('room-full');
//   - a joiner dials the members the inviter's ROSTER names, and nobody else: the roster lists the inviter's other
//     live links (at most ROSTER_MAX, since the room holds ROOM_MAX devices).
// Every reader is total: junk in, the refusal out.

/** The most devices in one call, your own included. */
export const ROOM_MAX = 4;
/** The members a roster may list: the room less the sender and the receiver. */
export const ROSTER_MAX = ROOM_MAX - 2;
/** A "request to speak" stays open this long, then it closes by itself (TUNE). */
export const ASK_MS = 60 * 1000;
/** A member's name, clipped as calllogic's ring name is (40 code points). */
export const ROOM_NAME_MAX = 40;

const ROOM_RE = /^s[0-9a-z]{19}$/;
const DEVICE_RE = /^d[0-9a-z]{19}$/;

const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);

/** One property; a throwing getter reads as undefined. */
function prop(o, k) {
  try { return o[k]; } catch { return undefined; }
}

const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

/** The room's id (a session id), or false. */
export function isRoomId(x) {
  return typeof x === 'string' && ROOM_RE.test(x);
}

/** A device's id, or false. */
export function isDeviceId(x) {
  return typeof x === 'string' && DEVICE_RE.test(x);
}

/** A member's name as it travels: controls and bidi marks out, whitespace collapsed, 40 code points at most. */
function clipName(x) {
  if (typeof x !== 'string') return '';
  const t = x.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim();
  const cps = [...t];
  return cps.length > ROOM_NAME_MAX ? cps.slice(0, ROOM_NAME_MAX).join('') : t;
}

/**
 * The peers a roster names, read from the wire. { k: 'roster', room, peers: [{ id, name }] }. A roster with a
 * malformed entry, a duplicate, or more than ROSTER_MAX entries is refused whole: a peer that sends one is broken.
 */
export function readRoster(x) {
  try {
    if (!isObj(x) || prop(x, 'k') !== 'roster') return { ok: false };
    const room = prop(x, 'room');
    const list = prop(x, 'peers');
    if (!isRoomId(room) || !Array.isArray(list) || list.length > ROSTER_MAX) return { ok: false };
    const seen = new Set();
    const peers = [];
    for (const p of list) {
      const id = isObj(p) ? prop(p, 'id') : undefined;
      if (!isDeviceId(id) || seen.has(id)) return { ok: false };
      seen.add(id);
      peers.push({ id, name: clipName(prop(p, 'name')) });
    }
    return { ok: true, value: { room, peers } };
  } catch {
    return { ok: false };
  }
}

/** The roster a device sends, or null when its input is not a roster this build can send. */
export function makeRoster(room, peers) {
  if (!isRoomId(room) || !Array.isArray(peers) || peers.length > ROSTER_MAX) return null;
  const out = [];
  const seen = new Set();
  for (const p of peers) {
    const id = isObj(p) ? prop(p, 'id') : undefined;
    if (!isDeviceId(id) || seen.has(id)) return null;
    seen.add(id);
    out.push({ id, name: clipName(prop(p, 'name')) });
  }
  return { k: 'roster', room, peers: out };
}

/** A parent's mute or a child's unmute of THIS device's microphone, as the other side reports it: { k: 'mute', on }. */
export function readMuteState(x) {
  try {
    if (!isObj(x) || prop(x, 'k') !== 'mute' || typeof prop(x, 'on') !== 'boolean') return { ok: false };
    return { ok: true, on: prop(x, 'on') };
  } catch {
    return { ok: false };
  }
}

/** A child's "request to speak" (בקשה לדבר), as it travels: { k: 'ask' }. */
export function readAsk(x) {
  try {
    return isObj(x) && prop(x, 'k') === 'ask';
  } catch {
    return false;
  }
}

/** The distinct valid device ids in a list (junk, or a list with no ids, counts as none). */
export function countMembers(ids) {
  if (!Array.isArray(ids)) return 0;
  const set = new Set();
  for (const id of ids) if (isDeviceId(id)) set.add(id);
  return set.size;
}

/** Whether the room can take one more device: fewer than ROOM_MAX members (pending dials count as members). */
export function canInvite(members, pending) {
  const all = [...(Array.isArray(members) ? members : []), ...(Array.isArray(pending) ? pending : [])];
  return countMembers(all) < ROOM_MAX;
}

/**
 * What a device does with a ring. An arg is { ringRoom, myRoom, busy, members }.
 *   'bad'       — the ring names no room this build can read;
 *   'busy'      — this device is in a call or a card is up, or it is in ANOTHER room;
 *   'ring'      — the child taps to answer. Every ring that is not refused waits for the tap, a member's included
 *                 (V5, decided 28.12.2026: the room's id is readable by every family device, so a ring that names it
 *                 proves nothing);
 *   'room-full' — a member's ring, but the room already holds ROOM_MAX devices.
 * A junk arg is 'bad'.
 */
export function judgeJoin(arg) {
  try {
    if (!isObj(arg)) return 'bad';
    const ringRoom = prop(arg, 'ringRoom');
    const myRoom = prop(arg, 'myRoom');
    if (!isRoomId(ringRoom)) return 'bad';
    if (prop(arg, 'busy') === true) return 'busy';
    if (myRoom === null || myRoom === undefined) return 'ring';
    if (myRoom !== ringRoom) return 'busy';
    return countMembers(prop(arg, 'members')) >= ROOM_MAX ? 'room-full' : 'ring';
  } catch {
    return 'bad';
  }
}

/**
 * The devices THIS device dials after it joins: the roster's peers, in roster order, minus itself, the members it
 * already has, and the dials already pending; never more than the room has space for.
 */
export function dialsFor({ self, roster, members, pending } = {}) {
  if (!Array.isArray(roster)) return [];
  // this device is a member of the room it dials from, whether or not the caller listed it
  const taken = new Set([self, ...(Array.isArray(members) ? members : []), ...(Array.isArray(pending) ? pending : [])].filter(isDeviceId));
  const out = [];
  for (const p of roster) {
    const id = isObj(p) ? prop(p, 'id') : undefined;
    if (!isDeviceId(id) || id === self || taken.has(id)) continue;
    if (taken.size >= ROOM_MAX) break;
    taken.add(id);
    out.push({ id, name: clipName(prop(p, 'name')) });
  }
  return out;
}

/** The banner of a group call: nothing for a call of two (the usual one), the count from three, and FULL at four. */
export function roomBannerText(n) {
  const v = num(n);
  const c = v === null ? 0 : Math.min(ROOM_MAX, Math.max(0, Math.floor(v)));
  if (c <= 2) return '';
  return c >= ROOM_MAX ? 'בשיחה: 4 מכשירים · החדר מלא' : `בשיחה: ${c} מכשירים`;
}

/**
 * The state of the whole room from its pairs' states (v1.3.2): the most active one stands, in this order
 * (live, connecting, ringing-in, ringing-out); none is 'idle'. A junk list is 'idle'.
 */
const ROOM_STATE_ORDER = Object.freeze(['live', 'connecting', 'ringing-in', 'ringing-out']);
export function roomStateOf(states) {
  try {
    if (!Array.isArray(states)) return 'idle';
    for (const s of ROOM_STATE_ORDER) if (states.includes(s)) return s;
    return 'idle';
  } catch {
    return 'idle';
  }
}
/** Whether a "request to speak" sent at `askedAt` is still open at `now` (both on the same clock). */
export function askOpen(askedAt, now) {
  const a = num(askedAt);
  const t = num(now);
  return a !== null && t !== null && t >= a && t - a < ASK_MS;
}

/**
 * The rest break's edge (v1.3.2, decision 2): this tablet's calls leave the room ONCE, at the first push that finds it resting
 * (the phone's rest lock or the profile's own break); the edge re-arms when the rest is over. → { held, leave }: `held` is what
 * the caller keeps for the next push, and `leave` says whether THIS push ends this device's calls. TOTAL: junk reads as not
 * resting, and a held value other than `true` reads as not held.
 */
export function restEdge(held, resting) {
  if (resting !== true) return { held: false, leave: false };
  return { held: true, leave: held !== true };
}
