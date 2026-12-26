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

/** Filter presets for the outgoing picture. `css` is a canvas filter string. */
export const CALL_FILTERS = Object.freeze({
  none: Object.freeze({ label: 'רגיל', css: 'none' }),
  bw: Object.freeze({ label: 'שחור־לבן', css: 'grayscale(1)' }),
  sepia: Object.freeze({ label: 'ספיה', css: 'sepia(0.9)' }),
  warm: Object.freeze({ label: 'חם', css: 'sepia(0.25) saturate(1.4)' }),
  soft: Object.freeze({ label: 'רך', css: 'blur(1.2px) brightness(1.05)' })
});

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

/** The css string of a preset; an unknown name → 'none'. */
export function filterCss(name) {
  return typeof name === 'string' && hasOwn(CALL_FILTERS, name) ? CALL_FILTERS[name].css : 'none';
}

/**
 * The value of a `call` command, read from the wire. Agrees EXACTLY with the `call` entry of
 * remotelogic.COMMANDS (pinned by a test): the session must have the session shape, then
 * `cancel` → { action, session }, `ring` → { action, session, name } with the name clipped
 * ('' allowed). Anything else → { ok: false }.
 */
export function readCallValue(x) {
  try {
    const action = isObj(x) ? x.action : null;
    const session = isObj(x) && typeof x.session === 'string' ? x.session : '';
    if (!SESSION_RE.test(session)) return { ok: false };
    if (action === 'cancel') return { ok: true, value: { action: 'cancel', session } };
    if (action === 'ring') return { ok: true, value: { action: 'ring', session, name: clip(x.name, CALL_NAME_MAX) } };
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
 *   3. hasCamera  — no camera to answer with                         → 'native'
 *   4. foreground — the app is not the one on the screen              → 'not-foreground'
 *   5. busy       — another call (or a peek) is already running       → 'call-busy'
 *   6. permitted  — the camera AND the microphone are granted right now → 'no-permission'
 * Strict booleans: `native` and `busy` refuse only on `true`; `on`, `hasCamera`, `foreground`
 * and `permitted` refuse on anything but `true`.
 */
export function judgeRing(arg) {
  const o = isObj(arg) ? arg : {};
  if (prop(o, 'native') === true) return 'native';
  if (prop(o, 'on') !== true) return 'call-off';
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
export const CALLEE_REFUSALS = Object.freeze(['native', 'call-off', 'not-foreground', 'call-busy', 'no-permission', 'bad', 'parent-screen', 'busy', 'locked', 'unsupported']);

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
  'no-media': 'המצלמה או המיקרופון לא נפתחו במכשיר הזה — נסו שוב'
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

export function callableDevices(records, selfId) {
  const pairs = pairsOf(records);
  const out = [];
  const seen = new Set();
  for (const [id, rec] of pairs) {
    if (typeof id !== 'string' || !DEVICE_RE.test(id) || id === selfId || seen.has(id)) continue;
    if (!isObj(rec) || prop(rec, 'tv') === true) continue;
    const name = clip(prop(rec, 'name'), CALL_NAME_MAX);
    if (!name) continue;
    seen.add(id);
    out.push({ id, name, role: prop(rec, 'role') === 'parent' ? 'parent' : 'controlled' });
  }
  out.sort((a, b) => a.name.localeCompare(b.name, 'he') || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out.slice(0, CALLABLE_MAX);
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
