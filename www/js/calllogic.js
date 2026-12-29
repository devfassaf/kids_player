// Live video calls between the family's own devices (v1.3.0, docs/REMOTE_CONTROL.md §14) —
// every DECISION about a call, as pure functions.
//
// This module imports only remotelogic.js's answer table (ACK_CODES and refusalText: pure, and
// the words a refused call is said in) and touches no browser API: whether a ring may be shown, how a
// call moves from state to state, what each side reads on its banner and in the activity log,
// which devices may be called, and what a chat line or a reaction may carry are node-tested in
// test/calllogic.test.mjs. Opening the lens (camera + microphone) and the peer link is the
// capture module's job; this file only tells it what to do.
//
// Every export is TOTAL: junk in (null, numbers, arrays, objects whose getters throw) gives
// the safe default out, never an exception.

import { ACK_CODES, refusalText, callsSupported } from './remotelogic.js';
import { CALL_FILTERS, CALL_TINTS, CALL_OVERLAYS, CALL_AVATARS, CALL_LOOK_DEFAULT, filterCss } from './callfx.js';

// The filter presets and the look's tables live in callfx.js (pure data, shared with the picture's drawing): re-exported
// here so the call's rules and the call's screens keep one name for them (ui/callpanel.js imports this module only).
export { CALL_FILTERS, CALL_TINTS, CALL_OVERLAYS, CALL_AVATARS, CALL_LOOK_DEFAULT, filterCss };

/** The signalling nodes of one call, under its session (the database rules' name shape). */
export const CALL_OFFER = 'calloffer';
export const CALL_ANSWER = 'callanswer';
export const CALL_HANGUP = 'callhangup';

/** How long an incoming ring waits for an answer before the callee's card goes away. */
export const CALL_RING_MS = 40000;
/** From an accept to a connected call; longer and the call is abandoned. */
export const CALL_CONNECT_MS = 25000;
/** A safety cap on one call. */
export const CALL_MAX_MS = 3600000;
/** The receipt wait of one ring send (v1.3.2), read by app.js's callSend. Here, so the reach window can be checked against it. */
export const CALL_ACK_WAIT_MS = 12000;
/** A backgrounded tablet is woken for a ring, and the ring is asked once more after this long (v1.3.2). */
export const CALL_WAKE_WAIT_MS = 15000;
/**
 * The REACH window (v1.3.2): from the first send of a ring until the tablet has taken it. Its longest path, in the
 * order the dial runs the waits: the wake (WAKE_TIMEOUT_MS, 8 s), the wait for a closed tablet to come online
 * (WAKE_ONLINE_MAX_MS, 60 s), the first receipt (CALL_ACK_WAIT_MS, 12 s), a forced wake for a tablet that answered
 * not-foreground (WAKE_TIMEOUT_MS, 8 s), the wait before the re-ask (CALL_WAKE_WAIT_MS, 15 s) and the re-send's
 * receipt (CALL_ACK_WAIT_MS, 12 s): 115 s, which test/call-ring-rules.test.mjs pins. The transport's own timeouts
 * are not added: a network that fails there ends the call with its own code. The ring's CALL_RING_MS starts only
 * once the tablet has taken it, so a closed tablet still gets its full 40 seconds.
 */
export const CALL_REACH_MS = 120000;

/**
 * The ring's melody (v1.3.2): one cycle of {hz, ms} notes — a rise, a held top, a fall, and a rest (hz 0). The
 * tablet's NATIVE ring (CallRingService.java) carries the same two tables, and test/call-ring.test.mjs compares
 * them, so both sounds are the same tune.
 */
export const CALL_RING_NOTES = Object.freeze([
  Object.freeze({ hz: 523.25, ms: 120 }), // C5
  Object.freeze({ hz: 659.25, ms: 120 }), // E5
  Object.freeze({ hz: 783.99, ms: 120 }), // G5
  Object.freeze({ hz: 1046.5, ms: 360 }), // C6, held
  Object.freeze({ hz: 783.99, ms: 120 }), // G5
  Object.freeze({ hz: 659.25, ms: 120 }), // E5
  Object.freeze({ hz: 0, ms: 500 }) // rest
]);
/** One full cycle of the melody, in ms. */
export const CALL_RING_CYCLE_MS = CALL_RING_NOTES.reduce((s, n) => s + n.ms, 0);

/**
 * The notes of a ring of ringMs as [{ at, hz, ms }], `at` counted from the ring's first moment (rests included, so
 * a caller may skip hz 0). TOTAL: anything but a positive number is an empty ring, and a ring never runs past
 * CALL_RING_MS — the last note is cut to fit.
 */
export function callRingPlan(ringMs) {
  const total = typeof ringMs === 'number' && Number.isFinite(ringMs) && ringMs > 0
    ? Math.min(ringMs, CALL_RING_MS) : 0;
  const out = [];
  for (let base = 0; base < total; base += CALL_RING_CYCLE_MS) {
    let at = base;
    for (const n of CALL_RING_NOTES) {
      if (at >= total) break;
      out.push({ at, hz: n.hz, ms: Math.min(n.ms, total - at) });
      at += n.ms;
    }
  }
  return out;
}
/** Lengths, counted in code points. */
export const CALL_NAME_MAX = 40;
export const CALL_CHAT_MAX = 300;

/** The floating reactions, in the order the bar shows them. */
export const CALL_EMOJI = Object.freeze([
  '❤️', // red heart
  '\u{1F602}', // face with tears of joy
  '\u{1F44F}', // clapping hands
  '\u{1F62E}', // face with open mouth
  '\u{1F622}', // crying face
  '\u{1F389}', // party popper
  '\u{1F44D}', // thumbs up
  '\u{1F31F}' // glowing star
]);

const SESSION_RE = /^s[0-9a-z]{19}$/;
const DEVICE_RE = /^d[0-9a-z]{19}$/;
const CALLABLE_MAX = 50;
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);

/** Reads one property; a throwing getter reads as undefined. */
function prop(o, k) {
  try { return o[k]; } catch { return undefined; }
}

/** The same clip remotelogic.clipText applies: controls → space, trim, cut by code points. */
function clip(s, max) {
  if (typeof s !== 'string') return '';
  const t = s.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  const cps = Array.from(t);
  return cps.length > max ? cps.slice(0, max).join('') : t;
}

/**
 * The value of a `call` command, read from the wire. Agrees EXACTLY with the `call` entry of
 * remotelogic.COMMANDS (pinned by a test): the session must have the session shape, then
 * `cancel` → { action, session }, `mute` → { action, session } (a parent's mute; there is no unmute, by
 * design), `ring` → { action, session, name, room } with the name clipped ('' allowed) and the room the
 * session of the group's first call (a ring without one is a call of its own: room = session). Anything
 * else → { ok: false }.
 */
export function readCallValue(x) {
  try {
    const action = isObj(x) ? x.action : null;
    const session = isObj(x) && typeof x.session === 'string' ? x.session : '';
    if (!SESSION_RE.test(session)) return { ok: false };
    if (action === 'cancel') return { ok: true, value: { action: 'cancel', session } };
    if (action === 'mute') return { ok: true, value: { action: 'mute', session } };
    if (action === 'ring') {
      const room = isObj(x) && x.room !== undefined ? x.room : null;
      if (room !== null && (typeof room !== 'string' || !SESSION_RE.test(room))) return { ok: false };
      return { ok: true, value: { action: 'ring', session, name: clip(x.name, CALL_NAME_MAX), room: room === null ? session : room } };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

/**
 * Whether the callee may show a ring. null = yes; otherwise the FIRST failing check names the
 * answer (each word is an ACK_CODES key in remotelogic.js). The order:
 *   1. native     — a TV box, or a device that cannot be called      → 'native'
 *   2. on         — calls are switched off on this device (the parent's switch) → 'call-off'
 *   3. videoOn    — the profile's own video switch (v1.3.2): only true lets a ring in → 'video-off'
 *   4. hasCamera  — no camera to answer with                         → 'native'
 *   5. foreground — the app is not the one on the screen              → 'not-foreground'
 *   6. busy       — a peek is capturing, a remote card or the siren holds the screen, or a dialog is open → 'call-busy'
 *   7. permitted  — the camera AND the microphone are granted right now → 'no-permission'
 * Strict booleans: `native` and `busy` refuse only on `true`; `on`, `videoOn`, `hasCamera`, `foreground`
 * and `permitted` refuse on anything but `true`. A refused ring answers with its word above, and the caller is told: declined.
 */
export function judgeRing(arg) {
  const o = isObj(arg) ? arg : {};
  if (prop(o, 'native') === true) return 'native';
  if (prop(o, 'on') !== true) return 'call-off';
  // v1.3.2: the profile's own switch (the active profile's, or every profile's in the picker): only a true lets a ring in
  if (prop(o, 'videoOn') !== true) return 'video-off';
  if (prop(o, 'hasCamera') !== true) return 'native';
  if (prop(o, 'foreground') !== true) return 'not-foreground';
  if (prop(o, 'busy') === true) return 'call-busy';
  // a grant revoked since the arming: a ring must not open Android's prompt in front of the child
  if (prop(o, 'permitted') !== true) return 'no-permission';
  // `busy` refuses only on `true`: a missing busy flag is an idle device
  return null;
}

/** A cancel is answered ok only while a ring of this session is pending on the callee. */
export function judgeCancel(arg) {
  const o = isObj(arg) ? arg : {};
  return prop(o, 'ringing') === true ? null : 'no-ring';
}

/**
 * The answers a callee gives when IT refused the ring (judgeRing, and the tablet's own gate for the
 * `call` command). Only these mean that nothing rang. Any other answer — no receipt, a write that
 * failed, a slow handler, a failure — may have left a ring up on the callee, so the caller ends the
 * call the way a withdrawal does: the hang-up is written and the ring is cancelled.
 */
export const CALLEE_REFUSALS = Object.freeze(['native', 'call-off', 'not-foreground', 'call-busy', 'no-permission', 'bad', 'parent-screen', 'busy', 'locked', 'unsupported', 'room-full', 'video-off']);

/** The per-profile switch "לאפשר שיחות וידאו" (v1.3.2): its settings name. An absent value is ON (the default). */
export const VIDEO_CALLS_KEY = 'videoCalls';

/**
 * Whether the profiles that decide NOW allow calls: one boolean per profile, true when its switch is on. Every one
 * must be on. A device with no profile open decides for all of its profiles (the picker); a device with no child
 * profile at all has nothing to switch off, so an empty list allows. Anything that is not an array refuses.
 */
export function videoCallsAllowed(states) {
  if (!Array.isArray(states)) return false;
  return states.every((s) => s === true);
}

/** The per-profile switch "תוספות לשיחות וידאו" (v1.4.0, docs/REMOTE_CONTROL.md §14.4c): every add-on of a video call — the
 *  background and its tint, the filters, the corner overlay, the symbol avatar and the floating reactions — in ONE switch.
 *  Its settings name. An absent value is ON (what every device did before 1.4.0); a stored `false` is OFF; junk reads as OFF. */
export const VIDEO_EFFECTS_KEY = 'videoEffects';

/**
 * The add-ons' switch of the profiles that decide NOW (v1.4.0): `states` holds one entry per deciding profile — true (ON), false
 * (OFF) or null (its switch could not be READ). Any OFF is a parent's choice and refuses the add-ons, as videoCallsAllowed refuses a
 * call. An unread switch refuses them too, but it is reported as UNREAD, never as a choice nobody made, and a choice wins over it.
 * An empty list (no child profile) has nothing to switch off and allows. A list that is not a list is unread. TOTAL.
 */
export function profileEffectsRead(states) {
  if (!Array.isArray(states)) return { on: false, unread: true };
  if (states.length === 0) return { on: true, unread: false };
  if (states.some((s) => s === false)) return { on: false, unread: false };
  if (states.some((s) => s !== true)) return { on: false, unread: true };
  return { on: true, unread: false };
}

/**
 * The profiles whose switches are read for a decision (v1.3.2), as the ids to read — in the order given. An active
 * profile decides alone. With none open (the picker, and a CLOSED app, which has none either) every profile on the
 * device decides, so one profile switched off refuses a ring that reaches the picker. A profile entry without an id
 * stays in the list as `null`: junk counts as OFF, never as "no profile". A list that is not a list answers `null` —
 * an unreadable profile list must not read as "no profiles, so nothing to switch off".
 */
export function videoDecidingIds(activeId, profiles) {
  if (typeof activeId === 'string' && activeId !== '') return [activeId];
  if (!Array.isArray(profiles)) return null;
  return profiles.map((p) => (p && typeof p.id === 'string' && p.id !== '' ? p.id : null));
}

/** Whether a refusal code is one of the callee's own (CALLEE_REFUSALS). */
export function refusedByCallee(code) {
  return typeof code === 'string' && CALLEE_REFUSALS.includes(code);
}

export const CALL_STATES = Object.freeze(['idle', 'ringing-out', 'ringing-in', 'connecting', 'live', 'ended']);

// The whole transition table. 'answer-in' = the caller learns the callee's answer;
// 'connected' = the peer link reached its connected state on either side.
const TRANSITIONS = Object.freeze({
  idle: Object.freeze({ dial: 'ringing-out', 'ring-in': 'ringing-in' }),
  'ringing-out': Object.freeze({ 'answer-in': 'connecting', decline: 'ended', cancel: 'ended', timeout: 'ended', background: 'ended', off: 'ended' }),
  'ringing-in': Object.freeze({ accept: 'connecting', decline: 'ended', cancel: 'ended', timeout: 'ended', background: 'ended', off: 'ended' }),
  // a hang-up or a departure while the link is still being made ends the call as what it is
  connecting: Object.freeze({ connected: 'live', timeout: 'ended', error: 'ended', hangup: 'ended', 'peer-gone': 'ended', background: 'ended', off: 'ended' }),
  live: Object.freeze({ hangup: 'ended', 'peer-gone': 'ended', error: 'ended', cap: 'ended', background: 'ended', off: 'ended' }),
  ended: Object.freeze({ reset: 'idle', background: 'ended', off: 'ended' })
});

/** The next state. TOTAL: an unlisted (state, event) pair keeps the state as it is. */
export function nextCallState(state, event) {
  if (typeof state !== 'string' || !hasOwn(TRANSITIONS, state)) return state;
  const row = TRANSITIONS[state];
  return typeof event === 'string' && hasOwn(row, event) ? row[event] : state;
}

const DEFAULT_END_TEXT = 'השיחה הסתיימה';

const END_TEXT = Object.freeze({
  hangup: 'השיחה נסגרה',
  declined: 'השיחה נדחתה',
  cancelled: 'השיחה בוטלה',
  timeout: 'אף אחד לא ענה',
  error: 'השיחה נפלה בגלל תקלה ברשת',
  background: 'האפליקציה ברקע — השיחה נסגרה',
  off: 'השיחות כובו במכשיר הזה',
  'peer-gone': 'הצד השני יצא מהשיחה',
  cap: 'השיחה הגיעה לזמן המרבי',
  covered: 'מסך אחר כיסה את האפליקציה — השיחה נסגרה',
  'call-busy': 'המכשיר עסוק כרגע',
  native: 'במכשיר הזה אין שיחות וידאו',
  'call-off': 'השיחות כבויות במכשיר שהתבקש',
  'not-foreground': 'המכשיר לא פתוח כרגע',
  'no-ring': 'אין צלצול פעיל לבטל',
  'no-ack': 'הטאבלט לא ענה, וייתכן שהוא לא מחובר — השיחה לא התחילה',
  write: 'הבקשה לא נשלחה. בדקו את החיבור ונסו שוב',
  'no-media': 'המצלמה או המיקרופון לא נפתחו במכשיר הזה — נסו שוב',
  // a rest break (scheduled, or a remote lock) on THIS device: only this device leaves; the others stay in the call
  rest: 'השיחה נסגרה — המכשיר במנוחה',
  // v1.3.2: the profile's switch. A refused ring reads as the callee's decline; a call the switch ends reads as its own sentence
  'video-off': 'השיחה נדחתה',
  'profile-off': 'השיחות כבויות לפרופיל הזה כרגע',
  // v1.3.2: a room that is full refuses a join (the refusal is the joiner's answer, nothing rang)
  'room-full': 'החדר מלא — בשיחה יכולים להיות עד 4 מכשירים',
});

/**
 * Why a call ended (or was refused), in the family's words. A reason the call table does not name
 * but the answer table does (a locked callee's `locked`, `no-permission`, `busy`…) is said the way
 * that table says it (refusalText); anything else is the generic sentence.
 */
export function endReasonText(reason) {
  if (typeof reason !== 'string') return DEFAULT_END_TEXT;
  if (hasOwn(END_TEXT, reason)) return END_TEXT[reason];
  if (reason !== 'ok' && hasOwn(ACK_CODES, reason)) return refusalText(reason);
  return DEFAULT_END_TEXT;
}

/** 125000 → "2:05". Negative, non-finite or junk → "0:00". */
export function formatMmSs(ms) {
  const s = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

/** The banner each side shows while its camera may be on. '' = no banner. */
export function callBannerText(state, elapsedMs) {
  if (state === 'live') return 'שיחה פעילה — שני הצדדים רואים ושומעים · ' + formatMmSs(elapsedMs);
  if (state === 'ringing-out') return 'מתקשר…';
  if (state === 'ringing-in') return 'שיחה נכנסת…';
  if (state === 'connecting') return 'מתחבר…';
  return '';
}

/**
 * The devices this one may call: [{ id, name, role }], sorted by name (Hebrew collation), at
 * most 50. `records` is [{ id, rec }] or a plain map id → record. Excluded: this device, a TV, an id
 * without the device shape, a record with no usable name. A PARENT's device IS callable (role
 * 'parent'): it runs the call's inbox like a tablet does (remote.js: calls only, nothing else).
 */
/** The [id, record] pairs of `records` ([{ id, rec }] or a plain map id → record), read totally. */
function pairsOf(records) {
  try {
    if (Array.isArray(records)) return records.map((e) => (isObj(e) ? [prop(e, 'id'), prop(e, 'rec')] : [null, null]));
    if (isObj(records)) return Object.keys(records).map((k) => [k, prop(records, k)]);
  } catch {
    // a records object that throws when read is no records at all
  }
  return [];
}

/**
 * The records a call may be OFFERED from: only the devices whose app has the calls (remotelogic's
 * callsSupported: 1.3.0 on). An older tablet answers `unsupported` only after this device's own lens
 * has opened, so it is never offered (C9). Same shape as the input: [{ id, rec }].
 */
export function callCapableRecords(records) {
  try {
    // an array is filtered as it is: the entries keep what the registry gave them (self, stat, online)
    if (Array.isArray(records)) return records.filter((e) => callsSupported(prop(prop(e, 'rec'), 'app')));
    return pairsOf(records)
      .filter(([, rec]) => callsSupported(prop(rec, 'app')))
      .map(([id, rec]) => ({ id, rec }));
  } catch {
    return [];
  }
}

/**
 * The same list without `exclude`'s ids: a call's members, when a device is added to a call that is up (the picker
 * lists only the devices that may still be invited). `exclude` junk excludes nothing.
 */
export function callableDevices(records, selfId, exclude = null) {
  const pairs = pairsOf(records);
  const out = [];
  const seen = new Set();
  const skip = new Set(Array.isArray(exclude) ? exclude : []);
  for (const [id, rec] of pairs) {
    if (typeof id !== 'string' || !DEVICE_RE.test(id) || id === selfId || seen.has(id) || skip.has(id)) continue;
    if (!isObj(rec) || prop(rec, 'tv') === true) continue;
    const name = clip(prop(rec, 'name'), CALL_NAME_MAX);
    if (!name) continue;
    seen.add(id);
    out.push({ id, name, role: prop(rec, 'role') === 'parent' ? 'parent' : 'controlled' });
  }
  out.sort((a, b) => a.name.localeCompare(b.name, 'he') || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out.slice(0, CALLABLE_MAX);
}

/** The control tray of a live call stays up this long after its last touch (ms); then it hides itself. */
export const CALL_TRAY_MS = 5000;

/** Whether the control tray is up at `now`, given the moment it was last touched (null = never). Total: junk is hidden. */
export function trayVisible(lastTouchAt, now) {
  if (typeof lastTouchAt !== 'number' || typeof now !== 'number') return false;
  // NaN and Infinity fail the comparisons below on their own, so no separate finiteness check is needed
  return now >= lastTouchAt && now - lastTouchAt < CALL_TRAY_MS;
}

/** A press that moves less than this far (px, straight-line) is a tap; more is a drag (the child's own picture moves). */
export const CALL_TAP_SLOP_PX = 10;

/** Whether a press that moved (dx, dy) px was a tap. Total: junk is not a tap, so it never closes the menu by mistake. */
export function isCallTap(dx, dy) {
  if (typeof dx !== 'number' || typeof dy !== 'number') return false;
  return Math.hypot(dx, dy) < CALL_TAP_SLOP_PX;
}

/**
 * Where the child's own picture (the self-view) sits after a drag: its top-left corner, kept whole inside the screen with `margin`
 * px to every edge. (x, y) is the corner the drag asked for; (w, h) the picture's size; (vw, vh) the screen. Returns null for any
 * junk, so the caller keeps the place it had. Total.
 */
export function clampSelfView(x, y, w, h, vw, vh, margin) {
  const nums = [x, y, w, h, vw, vh, margin];
  if (nums.some((n) => typeof n !== 'number' || !Number.isFinite(n))) return null;
  const m = Math.max(0, margin);
  const maxX = Math.max(m, vw - w - m);
  const maxY = Math.max(m, vh - h - m);
  return { x: Math.min(maxX, Math.max(m, x)), y: Math.min(maxY, Math.max(m, y)) };
}

/**
 * The line the call's screen shows while the device's call-effects switch is OFF (v1.3.2, docs/REMOTE_CONTROL.md §14.4b). It tells
 * the child WHY the effects controls are not there. It speaks of the switch and never of the picture: the quality bubble stays
 * empty while OFF (callroom.js), so this line is the only text a switch-off adds to the call's screen.
 */
export const EFFECTS_OFF_LINE = 'האפקטים כבויים לפי בחירת ההורה';

/**
 * The same kind of line for an OFF that no parent chose: the boot read of the switch FAILED (callfx.fxUnreadAtBoot), so the device is
 * OFF by its fail-closed default. It says that the setting could not be read, and never that a parent chose it.
 */
export const EFFECTS_UNREAD_LINE = 'האפקטים כבויים כרגע, כי לא הצלחנו לקרוא את ההגדרה במכשיר';

/**
 * The line for a call snapshot's `effects` value and its `effectsUnread` flag. Only an explicit `false` is OFF (the rule callfx.js's
 * effectiveLook uses): anything else is '' and an absent value keeps the controls and says nothing. An OFF whose `unread` is true
 * says EFFECTS_UNREAD_LINE; any other OFF says EFFECTS_OFF_LINE. Total.
 */
export function effectsOffLine(effectsOn, unread) {
  if (effectsOn !== false) return '';
  return unread === true ? EFFECTS_UNREAD_LINE : EFFECTS_OFF_LINE;
}

/**
 * How the other members' pictures share the call's screen: 'none' (no picture yet), 'solo' (one: all of it), 'pair' (two,
 * side by side) or 'grid' (three or four). A junk count is 'none'.
 */
export function tileLayoutOf(n) {
  const v = typeof n === 'number' && Number.isFinite(n) ? Math.floor(n) : 0;
  if (v <= 0) return 'none';
  if (v === 1) return 'solo';
  if (v === 2) return 'pair';
  return 'grid';
}

/** The name on a member's picture: its device name (cut like every name of a call), or the family's word for a nameless one. */
export function tileNameOf(name) {
  return clip(name, CALL_NAME_MAX) || 'מכשיר במשפחה';
}

/** The words a member's picture shows about its microphone and its request, in order: 'מושתק', then 'מבקש לדבר'. */
export function memberBadgesOf(member) {
  const out = [];
  if (prop(member, 'muted') === true) out.push('מושתק');
  if (prop(member, 'asking') === true) out.push('מבקש לדבר');
  return out;
}

/** One section of the look sheet: its title, the look field its options set, and the options ({ id, label }). */
function lookSection(title, key, table, ids) {
  return Object.freeze({
    title,
    key,
    options: Object.freeze(ids.map((id) => Object.freeze({ id, label: table[id].label })))
  });
}

/** The look sheet's sections, in the order the screen shows them. The avatar is three sections: none, the boys' symbols and
 *  the girls' symbols (a symbol's `group`). Frozen data: the same on every call. */
const LOOK_SECTIONS = Object.freeze([
  lookSection('צביעת הרקע', 'tint', CALL_TINTS, Object.keys(CALL_TINTS)),
  lookSection('מדבקה בפינה', 'overlay', CALL_OVERLAYS, Object.keys(CALL_OVERLAYS)),
  lookSection('דמות (במקום התמונה)', 'avatar', CALL_AVATARS, Object.keys(CALL_AVATARS).filter((id) => (CALL_AVATARS[id].group || null) === null)),
  lookSection('לבנים', 'avatar', CALL_AVATARS, Object.keys(CALL_AVATARS).filter((id) => CALL_AVATARS[id].group === 'boys')),
  lookSection('לבנות', 'avatar', CALL_AVATARS, Object.keys(CALL_AVATARS).filter((id) => CALL_AVATARS[id].group === 'girls'))
]);

export function lookSheetSections() {
  return LOOK_SECTIONS;
}

/** What a parent's screen says when a member's device refused the mute it was sent. Called for a refusal only. */
export function muteRefusedText(code) {
  if (code === 'no-call') return 'המכשיר הזה לא בשיחה איתכם כרגע';
  if (code === 'parent-only') return 'רק מכשיר הורה יכול להשתיק מכשיר בשיחה';
  return endReasonText(code);
}

/**
 * A chat line, cleaned: ASCII controls and the bidi override/isolate characters removed,
 * trimmed, cut to CALL_CHAT_MAX code points. Non-text → ''.
 */
export function readChatText(x) {
  if (typeof x !== 'string') return '';
  const t = x.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, '').trim();
  const cps = Array.from(t);
  return cps.length > CALL_CHAT_MAX ? cps.slice(0, CALL_CHAT_MAX).join('') : t;
}

/** A reaction is one of CALL_EMOJI exactly, or nothing. */
export function readReaction(x) {
  return typeof x === 'string' && CALL_EMOJI.includes(x) ? x : null;
}

/** A short line for the activity log. Unknown event → ''. */
export function callLogLine(event, opts) {
  const o = isObj(opts) ? opts : {};
  const name = clip(prop(o, 'name'), CALL_NAME_MAX) || 'מכשיר אחר';
  if (event === 'ring-in') return 'שיחה נכנסת מ' + name;
  if (event === 'accepted') return 'שיחה נענתה';
  if (event === 'started') return 'שיחה יזומה אל ' + name;
  if (event === 'ended') return 'שיחה נסגרה — ' + endReasonText(prop(o, 'reason'));
  return '';
}
