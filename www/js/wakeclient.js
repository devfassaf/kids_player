// wakeclient.js — the phone's side of the wake (phase 2 of the remote control, §14.3).
//
// Before a command goes to a tablet that is OFFLINE, the phone may ask the family's relay
// (tools/apps-script/wake-relay.gs) to send that tablet a content-free FCM wake. The wake
// carries no command and reads nothing: the woken app opens its mailbox and judges what it
// finds exactly as it always does. The command itself is sent as usual, wake or no wake.
//
// Imports wakelogic.js and wakesettings.js ONLY. It does no I/O of its own: the one request a
// wake makes goes through the injected post(request) → { status, body }, so the app decides
// the transport (the native HTTP bridge, which has no CORS, with fetch as the fallback).
// The wake secret never leaves this module except as the HMAC it keys: it is not in the
// request, not in a result, not in a log line.

import { signWake, newWakeNonce, buildWakeRequest, readWakeReply } from './wakelogic.js';
import { validWakeUrl, validWakeSecret } from './wakesettings.js';

/** A phone sends at most one wake per target in this long. */
export const WAKE_GAP_MS = 60000;
/** One wake attempt (with its one 'replay' retry) is given up after this long. */
export const WAKE_TIMEOUT_MS = 8000;
/** A command that waits for the tablet it has just woken reads the device list this often... */
export const WAKE_ONLINE_STEP_MS = 1000;
/** ...and gives up after this long in all. A closed tablet boots and connects in seconds; past this
 *  bound it is not coming, and the command is not sent (a command lives 20–60 s, so it would expire). */
export const WAKE_ONLINE_MAX_MS = 60000;

/**
 * → 'wake' or 'skip'. A wake only for a target that is known to be OFFLINE (online === false),
 * when the relay is configured, the target published a token, and this phone has not woken it
 * in the last WAKE_GAP_MS. lastWakeAt that is not a number means "never". A last wake stamped
 * in the future (the wall clock went back) does not block the next one: the relay's own rate
 * limit still holds. Junk reads as 'skip'.
 */
export function wakePlan(x) {
  try {
    if (!x || typeof x !== 'object') return 'skip';
    const { lastWakeAt, now, online, configured, hasToken } = x;
    if (online !== false || configured !== true || hasToken !== true) return 'skip';
    if (typeof now !== 'number' || !Number.isFinite(now)) return 'skip';
    if (typeof lastWakeAt === 'number' && Number.isFinite(lastWakeAt)) {
      const gap = now - lastWakeAt;
      if (gap >= 0 && gap < WAKE_GAP_MS) return 'skip';
    }
    return 'wake';
  } catch {
    return 'skip';
  }
}

/**
 * Waits for a tablet that was just woken to report online. `online()` is read at once and then after
 * each step; the sleeping is injected (sleep(ms) → a promise) so a test can run the minute at once.
 * The sleeps add up to at most maxMs (default WAKE_ONLINE_MAX_MS), in steps of stepMs (default
 * WAKE_ONLINE_STEP_MS). → true the moment online() is true, false when it is not in time. Never
 * rejects: a throwing online() or sleep(), or junk input, answers false.
 */
export async function waitForOnline(x) {
  const o = x && typeof x === 'object' ? x : {};
  if (typeof o.online !== 'function' || typeof o.sleep !== 'function') return false;
  const maxMs = typeof o.maxMs === 'number' && Number.isFinite(o.maxMs) && o.maxMs >= 0 ? o.maxMs : WAKE_ONLINE_MAX_MS;
  const stepMs = typeof o.stepMs === 'number' && Number.isFinite(o.stepMs) && o.stepMs > 0 ? o.stepMs : WAKE_ONLINE_STEP_MS;
  let slept = 0;
  for (;;) {
    let up = false;
    try { up = (await o.online()) === true; } catch { return false; }
    if (up) return true;
    const left = maxMs - slept;
    if (left <= 0) return false;
    const step = Math.min(stepMs, left);
    try { await o.sleep(step); } catch { return false; }
    slept += step;
  }
}

// The reply body as the transport hands it: an object, or the JSON text of one.
function replyBody(res) {
  if (!res || typeof res !== 'object') return null;
  let b = Object.prototype.hasOwnProperty.call(res, 'body') ? res.body : res.data;
  if (typeof b === 'string') {
    try { b = JSON.parse(b); } catch { return null; }
  }
  return b && typeof b === 'object' ? b : null;
}

/**
 * Ask the relay for ONE wake → { ok: true, code: 'ok', tries } or { ok: false, code, tries }.
 *   url, secret   the relay (validated here: a bad one is 'unavailable', nothing is posted)
 *   token         the target's FCM token, from its device card
 *   now()         the wall clock in ms (or a number)
 *   randomBytes() → at least 16 random bytes (a fresh nonce per attempt)
 *   post(request) → { status, body } — the ONLY I/O
 *   timeoutMs     the bound for the whole wake (default WAKE_TIMEOUT_MS); past it → 'unavailable'
 *   kind          'call' for a call's wake (v1.3.2): an 'auth' from a relay that predates calls is retried ONCE as a
 *                 plain wake, and that answer is code 'plain'
 *   parent        true for a PARENT's call (v1.3.2): signed and sent beside c:'call' as p:'parent'. Only ever with a
 *                 call: without one it is not sent, and an 'auth' fallback drops it together with the call
 * A 'replay' answer is retried ONCE with a new nonce. Never rejects.
 */
export async function sendWake(x) {
  const o = x && typeof x === 'object' ? x : {};
  const bound = typeof o.timeoutMs === 'number' && o.timeoutMs > 0 ? o.timeoutMs : WAKE_TIMEOUT_MS;
  let tries = 0;
  // set when the caller has been answered 'unavailable' (the bound passed): no attempt is posted after that (E7)
  let abandoned = false;
  const run = async () => {
    const { url, secret, token, now, randomBytes, post } = o;
    if (!validWakeUrl(url) || !validWakeSecret(secret)) return { ok: false, code: 'unavailable' };
    if (typeof post !== 'function' || typeof randomBytes !== 'function') return { ok: false, code: 'unavailable' };
    // A CALL's wake (v1.3.2) carries its kind under the MAC. A relay that predates calls cannot check that MAC,
    // so it answers 'auth'; the same wake then goes again as a PLAIN one — the tablet is woken either way, and only
    // the sound differs. The answer says so ('plain'), because the family must then copy the new relay file.
    let kind = o.kind === 'call' ? 'call' : null;
    // the parent's label is only ever with a call (v1.3.2): a label without one is not sent, and a plain wake names no parent
    let parent = kind === 'call' && o.parent === true;
    let plain = false;
    for (;;) {
      const ts = Math.floor(typeof now === 'function' ? now() : now);
      const nonce = newWakeNonce(randomBytes());
      if (nonce === null || !Number.isFinite(ts)) return { ok: false, code: 'unavailable' };
      const mac = await signWake({ secret, token, ts, nonce, kind, parent });
      if (mac === null) return { ok: false, code: 'bad' };
      const request = buildWakeRequest({ url, token, ts, nonce, mac, kind, parent });
      if (request === null) return { ok: false, code: 'bad' };
      if (abandoned) return { ok: false, code: 'unavailable' }; // answered already: nothing more is sent (E7)
      tries += 1;
      let res;
      try { res = await post(request); } catch { res = null; }
      const r = readWakeReply(replyBody(res));
      if (r.ok) return { ok: true, code: plain ? 'plain' : 'ok' };
      // a relay that predates calls refuses the call's MAC: the same wake goes again as a plain one, the label dropped with the call
      if (r.code === 'auth' && kind === 'call') { kind = null; parent = false; plain = true; continue; }
      if (r.code === 'replay' && tries === 1) continue;
      return { ok: false, code: r.code };
    }
  };
  let timer = null;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => { abandoned = true; resolve({ ok: false, code: 'unavailable' }); }, bound);
  });
  try {
    const r = await Promise.race([run().catch(() => ({ ok: false, code: 'unavailable' })), late]);
    return { ...r, tries };
  } finally {
    clearTimeout(timer);
  }
}

const WAKE_TEXT = Object.freeze({
  ok: 'נשלחה השכמה למכשיר.',
  plain: 'נשלחה השכמה רגילה, בלי צליל שיחה: הממסר עוד לא מעביר שיחות. יש להעתיק אליו את הקובץ המעודכן של הממסר (wake-relay.gs) ולפרוס אותו מחדש.',
  gone: 'ההשכמה לא הגיעה: הכתובת של המכשיר התיישנה. הוא יפרסם כתובת חדשה בפעם הבאה שהאפליקציה תיפתח בו.',
  auth: 'ההשכמה נדחתה: קוד ההשכמה לא תואם לממסר. יש להעתיק שוב את אותו קוד לאפליקציה ולממסר.',
  rate: 'נשלחו יותר מדי השכמות. כדאי לחכות דקה ולנסות שוב.',
  unavailable: 'ממסר ההשכמה לא מוגדר או לא ענה, ולכן לא נשלחה השכמה.',
  fcm: 'Google סירבה לשלוח את ההשכמה למכשיר.',
  replay: 'ההשכמה נדחתה פעמיים כחוזרת, ולא נשלחה.',
  skew: 'ההשכמה לא נשלחה: השעון של המכשיר הזה לא מכוון נכון. כדאי לכוון את התאריך והשעה ולנסות שוב.'
});
const WAKE_TEXT_OTHER = 'ההשכמה לא נשלחה.';
/** The line when a tablet woken for a command did not come online in time: the command is not sent. */
export const WAKE_NOT_ONLINE_TEXT = 'המכשיר לא עלה לקו אחרי ההשכמה, ולכן הפקודה לא נשלחה.';

/** The Hebrew line a parent reads about a wake's outcome. Any unknown code → a generic line. */
export function wakeText(code) {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(WAKE_TEXT, code)
    ? WAKE_TEXT[code] : WAKE_TEXT_OTHER;
}
