// selfchecklogic.js — the pure rules of the device's own self-check (v1.3.2; docs/REMOTE_CONTROL.md §10, the parent's tab).
//
// Imports only remotelogic.js (the engine's database rows keep their own reading, diagnoseLine).
// The probes that touch the device, Drive, YouTube and the relay are INJECTED: selfcheck.js builds the
// real ones and app.js hands them to the tab. This file judges what the probes answer, orders the rows,
// writes the report a parent copies or shares, and never lets a probe's free text reach that report:
// every line is a label of this file plus a code from a fixed table, or a version or a percentage that
// passed its own check. A token, a key or an address cannot be written into it.
//
// The press runs the 'device' and 'links' groups and never a sound or a wake. The links check is not free of effect: it spends one YouTube unit (REMOTE_CONTROL.md §10.1), and the device group only reads the tablet. The 'sound' group (a test ring, a wake of the device itself) is run only by its own buttons, one at a time.

import { diagnoseLine } from './remotelogic.js';

/** The test ring is short: a parent hears the tune, not a siren. */
export const SELF_RING_MS = 4000;
/** Below this level a battery that is not charging is said to be low (a wake can be deferred there). */
export const BATTERY_LOW_PCT = 15;

export const SELF_CHECK_GROUPS = Object.freeze([
  Object.freeze({ id: 'database', title: 'מסד הנתונים (בדיקה שנמחקת מיד)' }),
  Object.freeze({ id: 'device', title: 'המכשיר (בדיקת מצב)' }),
  Object.freeze({ id: 'links', title: 'חיבורים (מכסה אחת של YouTube)' }),
  Object.freeze({ id: 'sound', title: 'צליל והשכמה — משמיעים צליל במכשיר' })
]);

/**
 * The groups the press runs by itself: no sound and no wake. The name is kept from v1.3.2 (tests pin it), but the
 * 'links' group spends one YouTube quota unit (REMOTE_CONTROL.md §10.1); the 'device' group only reads. The sound group is never among them.
 */
export const READ_ONLY_GROUPS = Object.freeze(['device', 'links']);

/** The checks of each probe group, in the order they run and are shown. */
export const CHECK_ORDER = Object.freeze({
  device: Object.freeze(['version', 'notif', 'media', 'admin', 'location', 'fcm', 'battery']),
  links: Object.freeze(['drive', 'youtube', 'relay']),
  sound: Object.freeze(['ring', 'wake'])
});

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
const judged = (level, detail) => ({ level, detail });

/** The Hebrew title of a group, or '' for an id this build does not know. */
export function groupTitle(id) {
  const g = SELF_CHECK_GROUPS.find((x) => x.id === id);
  return g ? g.title : '';
}

// ---- the judges: one per probe. Each takes what the probe answered and says level + detail. ----
// A doubt is never an ok: an unreadable answer is a skip, a probe that failed is a fail.

/** The app's own version string, if it is one. Free text is not a version. */
export function judgeVersion(v) {
  return typeof v === 'string' && /^[0-9A-Za-z.+-]{1,24}$/.test(v) ? judged('ok', v) : judged('skip', 'unknown');
}

/** The wake's notification grant: only a literal true is a grant. */
export function judgeNotif(granted) {
  if (granted === true) return judged('ok', 'granted');
  if (granted === false) return judged('warn', 'denied');
  return judged('skip', 'unread');
}

/** Camera and microphone: both literal trues are a grant; the probe answers false on doubt, so a false is a warning. */
export function judgeMedia(m) {
  if (!isObj(m)) return judged('skip', 'unread');
  return m.camera === true && m.microphone === true ? judged('ok', 'granted') : judged('warn', 'denied');
}

/** The device-admin switch (screen off from afar): a feature a parent may not use, so off is a warning, not a fault. */
export function judgeAdmin(active) {
  if (active === true) return judged('ok', 'on');
  if (active === false) return judged('warn', 'off');
  return judged('skip', 'unread');
}

/** The location grant: optional. Off is a skip, never a warning. */
export function judgeLocation(granted) {
  if (granted === true) return judged('ok', 'granted');
  if (granted === false) return judged('skip', 'optional');
  return judged('skip', 'unread');
}

/** The wake token. Without it a closed tablet cannot be woken from afar. */
export function judgeFcm(token) {
  return typeof token === 'string' && token !== '' ? judged('ok', 'present') : judged('warn', 'none');
}

/** The battery from deviceStatus: a whole percentage 0..100. Low and not charging warns; the boundary is BATTERY_LOW_PCT. */
export function judgeBattery(s) {
  if (!isObj(s) || !Number.isInteger(s.batt) || s.batt < 0 || s.batt > 100) return judged('skip', 'unread');
  if (s.batt < BATTERY_LOW_PCT && s.chg !== true) return judged('warn', 'low');
  return judged('ok', String(s.batt));
}

/**
 * The native device status (platform.deviceStatus → { battery, charging }) as the reading judgeBattery takes (batt, chg).
 * The native side writes -1 for a level it cannot read (KidsNativePlugin: `int battery = -1`), and that stays UNREAD here,
 * never a level. Anything that is not an object reads as null: no reading. (E1: the battery row never read before, because
 * the probe handed judgeBattery the native object, whose keys are battery and charging.)
 */
export function batteryReading(native) {
  if (!isObj(native)) return null;
  return { batt: Number.isInteger(native.battery) ? native.battery : -1, chg: native.charging === true };
}

/** The Google Drive account (a read that never asks): signed in is ok; not signed in is a warning (the backup is off). */
export function judgeDrive(r) {
  if (isObj(r) && r.ok === true) return judged('ok', 'valid');
  if (isObj(r) && r.error === 'no-token') return judged('warn', 'signin');
  return judged('fail', 'error');
}

/** The YouTube key, probed with one unit: no key is the normal keyless mode, not a fault. */
export function judgeYoutube(x) {
  if (!isObj(x)) return judged('fail', 'error');
  if (x.key !== true) return judged('skip', 'nokey');
  const r = x.result;
  if (!isObj(r)) return judged('fail', 'error');
  if (isObj(r.data)) return judged('ok', 'valid');
  if (r.error === 'quota') return judged('warn', 'quota');
  if (r.error === 'invalid') return judged('fail', 'invalid');
  return judged('fail', 'http');
}

/** The wake relay: configured (both values valid) or not. Reaching it is the wake check's business. */
export function judgeRelay(x) {
  return isObj(x) && x.configured === true ? judged('ok', 'configured') : judged('warn', 'missing');
}

/**
 * The test ring: true when the tune was started. 'busy' when a call's ring is sounding already: the test does not run
 * then (it would silence the child's ring), and the line says so (A5). Anything else is no sound.
 */
export function judgeRing(started) {
  if (started === 'busy') return judged('skip', 'busy');
  return started === true ? judged('ok', 'played') : judged('fail', 'nosound');
}

/**
 * The relay's answer to the self-wake, by its code (wakeclient.sendWake). Every code has its own line. 'unset' is not a
 * relay's answer: the probe says it when this device holds no relay address or secret, so no wake was sent. That is a
 * check that did not run (a skip), never a failed wake; the relay's own row already warns that it is not set up.
 */
const WAKE_JUDGE = Object.freeze({
  unset: ['skip', 'unset'],
  ok: ['ok', 'sent'],
  plain: ['ok', 'sent'],
  unavailable: ['fail', 'relay'],
  auth: ['fail', 'auth'],
  rate: ['warn', 'rate'],
  fcm: ['fail', 'fcm'],
  gone: ['warn', 'gone'],
  replay: ['warn', 'replay'],
  skew: ['warn', 'skew'],
  bad: ['fail', 'bad'],
  'no-token': ['fail', 'no-token']
});
export function judgeWake(r) {
  const code = isObj(r) && typeof r.code === 'string' ? r.code : '';
  if (hasOwn(WAKE_JUDGE, code)) {
    const [level, detail] = WAKE_JUDGE[code];
    return judged(level, detail);
  }
  return judged('fail', 'error');
}

const JUDGES = Object.freeze({
  version: judgeVersion,
  notif: judgeNotif,
  media: judgeMedia,
  admin: judgeAdmin,
  location: judgeLocation,
  fcm: judgeFcm,
  battery: judgeBattery,
  drive: judgeDrive,
  youtube: judgeYoutube,
  relay: judgeRelay,
  ring: judgeRing,
  wake: judgeWake
});

const GROUP_OF = Object.freeze(Object.fromEntries(
  Object.entries(CHECK_ORDER).flatMap(([g, ids]) => ids.map((id) => [id, g]))
));

// ---- running the probes ----

/** The longest a single check may take: a stalled call must not hold the press (and its button) for ever. */
export const CHECK_TIMEOUT_MS = 15000;
const TIMED_OUT = Symbol('timed-out');

/** The answer of a probe whose check did not run in this build (no bridge for it): its row says "not checked", as a warning. */
export const NOT_RUN = Symbol('not-run');

/**
 * A platform answer that carries its own `ok` (platform.js): the answer itself when the check ran (ok === true); NOT_RUN
 * when this build cannot run it ('nobridge', or an answer without a literal ok); a THROW when the call failed ('failed'),
 * which runOneCheck turns into a fail with its fixed reason (§10.1: a probe that throws is ❌).
 */
export function ranOf(answer) {
  if (isObj(answer) && answer.ok === true) return answer;
  if (isObj(answer) && answer.error === 'failed') throw new Error('the check failed');
  return NOT_RUN;
}

/** ranOf for one field of an answer: NOT_RUN passes through, anything else is pick(answer). */
export function ranValue(answer, pick) {
  const a = ranOf(answer);
  return a === NOT_RUN ? NOT_RUN : pick(a);
}

/**
 * The one database row the press makes when the database check could not run at all: 'no-engine' (the database address
 * cannot be read, so there is no engine to ask) or anything else, which is an error the press caught. Its line is a fixed
 * phrase (checkLine), and it is one line in its group, as the panel promises.
 */
export function dbRunRow(detail) {
  return { id: 'run', group: 'database', level: 'fail', detail: detail === 'no-engine' ? 'no-engine' : 'error' };
}

/**
 * One check, by its name → { id, group, level, detail }. The probe is called once. A probe that throws is a
 * fail (its message is not kept); a probe that does not answer within the bound is a WARNING (a slow network
 * is not a broken device); a probe that is missing is a skip; a name this build does not know is a skip with
 * no group. Never rejects.
 */
export async function runOneCheck(probes, id, { timeoutMs = CHECK_TIMEOUT_MS } = {}) {
  if (typeof id !== 'string' || !hasOwn(GROUP_OF, id)) return { id: String(id), group: '', level: 'skip', detail: 'unknown' };
  const group = GROUP_OF[id];
  const probe = isObj(probes) && typeof probes[id] === 'function' ? probes[id] : null;
  if (!probe) return { id, group, level: 'skip', detail: 'missing' };
  const bound = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : CHECK_TIMEOUT_MS;
  let raw;
  let timer = null;
  try {
    const limit = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), bound); });
    raw = await Promise.race([Promise.resolve().then(() => probe()), limit]);
  } catch {
    return { id, group, level: 'fail', detail: 'error' };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
  if (raw === TIMED_OUT) return { id, group, level: 'warn', detail: 'timeout' };
  if (raw === NOT_RUN) return { id, group, level: 'warn', detail: 'unchecked' };
  let j;
  try {
    j = JUDGES[id](raw);
  } catch {
    j = judged('fail', 'error');
  }
  return { id, group, level: j.level, detail: j.detail };
}

/**
 * The checks of the given groups, in order (the sound group is never run here unless asked for). They run AT
 * ONCE: a stalled probe is bounded by its own timeout, so the press waits for the slowest check, not the sum.
 */
export async function runChecks(probes, groups = READ_ONLY_GROUPS, opts = {}) {
  const ids = [];
  for (const g of SELF_CHECK_GROUPS) {
    if (!Array.isArray(groups) || !groups.includes(g.id) || !hasOwn(CHECK_ORDER, g.id)) continue;
    ids.push(...CHECK_ORDER[g.id]);
  }
  return Promise.all(ids.map((id) => runOneCheck(probes, id, opts || {})));
}

// ---- what a parent reads ----

const LABEL = Object.freeze({
  version: 'גרסת האפליקציה',
  notif: 'התראות מותרות',
  media: 'מצלמה ומיקרופון (לשיחות ולהצצה)',
  admin: 'מנהל המכשיר (כיבוי מסך מרחוק)',
  location: 'מיקום (איתור מרחוק)',
  fcm: 'אסימון השכמה (Firebase)',
  battery: 'סוללה',
  drive: 'חשבון Google Drive (גיבוי והקלטות)',
  youtube: 'מפתח YouTube',
  relay: 'ממסר ההשכמה',
  ring: 'צלצול ניסיון',
  wake: 'העירה למכשיר עצמו'
});

/** The phrase of one (check, level, detail): a fixed table, so a probe's free text can never be copied. */
const PHRASE = Object.freeze({
  'notif|ok|granted': 'מאושרות',
  'notif|warn|denied': 'חסומות — השכמה והתראת שיחה לא יוצגו',
  'notif|skip|unread': 'לא נקרא כאן',
  'media|ok|granted': 'מאושרות',
  'media|warn|denied': 'לא מאושרות — צפייה והשיחות לא יעבדו',
  'media|skip|unread': 'לא נקרא כאן',
  'admin|ok|on': 'פעיל',
  'admin|warn|off': 'לא פעיל — כיבוי מסך מרחוק לא זמין (אופציונלי)',
  'admin|skip|unread': 'לא נקרא כאן',
  'location|ok|granted': 'מאושר',
  'location|skip|optional': 'לא מאושר — אופציונלי, איתור מיקום לא זמין',
  'location|skip|unread': 'לא נקרא כאן',
  'version|skip|unknown': 'לא ידועה',
  'fcm|ok|present': 'קיים',
  'fcm|warn|none': 'אין — המכשיר לא יתעורר מרחוק כשהוא סגור',
  'battery|warn|low': 'נמוכה ולא בטעינה — מערכת חיסכון עלולה לדחות השכמה',
  'battery|skip|unread': 'לא נקרא כאן',
  'drive|ok|valid': 'מחובר',
  'drive|warn|signin': 'לא מחובר לחשבון — אין גיבוי והקלטות',
  'youtube|ok|valid': 'המפתח תקין',
  'youtube|skip|nokey': 'אין מפתח — הסרטונים נטענים דרך RSS ו-oEmbed',
  'youtube|warn|quota': 'המכסה היומית נגמרה',
  'youtube|fail|invalid': 'המפתח לא תקין',
  'youtube|fail|http': 'השרת לא ענה כראוי',
  'relay|ok|configured': 'מוגדר',
  'relay|warn|missing': 'לא מוגדר — השכמה מרחוק לא תעבוד',
  'ring|ok|played': 'הצליל הופעל, האם נשמע?',
  'ring|fail|nosound': 'הצליל לא הופעל — אין מערכת שמע זמינה',
  'ring|skip|busy': 'צליל שיחה מצלצל עכשיו — הבדיקה לא רצה, כדי לא להשתיק אותו',
  'wake|ok|sent': 'נשלחה, האם הופיעה התראה?',
  'wake|skip|unset': 'לא נבדקה — ממסר ההשכמה לא מוגדר במכשיר הזה',
  'wake|fail|relay': 'הממסר לא ענה, או שההתקנה שלו לא הושלמה',
  'wake|fail|auth': 'קוד ההשכמה לא תואם לממסר',
  'wake|warn|rate': 'נשלחו יותר מדי השכמות — לחכות דקה',
  'wake|fail|fcm': 'Google לא שלחה את ההשכמה',
  'wake|warn|gone': 'כתובת המכשיר התיישנה',
  'wake|warn|replay': 'נדחתה כחוזרת',
  'wake|warn|skew': 'השעון של המכשיר לא מכוון',
  'wake|fail|bad': 'הבקשה נדחתה',
  'wake|fail|no-token': 'אין אסימון השכמה'
});

const MARK = Object.freeze({ ok: '✅', warn: '⚠️', fail: '❌', skip: '➖' });
const KIND = Object.freeze({ ok: 'ok', warn: 'warn', fail: 'err', skip: '' });
const FALLBACK = Object.freeze({ ok: 'תקין', warn: 'שים לב', fail: 'נכשלה', skip: 'לא נבדק כאן' });
const clip = (s, n) => String(s).slice(0, n);

/** One row as the parent reads it → { text, kind }. Database rows keep the engine's own reading. Junk → { text: '', kind: '' }. */
export function checkLine(row) {
  if (!isObj(row) || typeof row.id !== 'string') return { text: '', kind: '' };
  // the database check that could not run at all (the press caught it): one line, the pure layer's own
  if (row.group === 'database' && row.id === 'run') {
    return { text: MARK.fail + ' מסד הנתונים — ' + (row.detail === 'no-engine' ? 'הכתובת לא נקראת — הבדיקה לא רצה' : 'לא נבדק: שגיאה'), kind: KIND.fail };
  }
  if (row.group === 'database') return diagnoseLine(row);
  const level = hasOwn(MARK, row.level) ? row.level : 'fail';
  const kind = KIND[level];
  if (!hasOwn(LABEL, row.id)) return { text: MARK[level] + ' ' + clip(row.id, 30) + ' — ' + FALLBACK[level], kind };
  const label = LABEL[row.id];
  // a check that did not answer in time: a warning that says to try again, whichever check it was
  if (row.level === 'warn' && row.detail === 'timeout') return { text: MARK.warn + ' ' + label + ' — לא ענה בזמן, נסו שוב', kind: KIND.warn };
  // a probe that threw (runOneCheck's catch): the one fixed reason, whichever check it was
  if (row.level === 'fail' && row.detail === 'error') return { text: MARK.fail + ' ' + label + ' — לא נבדק: שגיאה', kind: KIND.fail };
  // a check this build cannot run (no bridge for it, or an answer with no literal ok): not checked, a warning, never a grade
  if (row.level === 'warn' && row.detail === 'unchecked') return { text: MARK.warn + ' ' + label + ' — לא נבדק כאן', kind: KIND.warn };
  // the two details that are not a phrase: a version (checked again here) and a percentage (digits only)
  if (row.id === 'version' && level === 'ok') {
    const v = judgeVersion(row.detail);
    return { text: MARK.ok + ' ' + label + ' — ' + (v.level === 'ok' ? v.detail : PHRASE['version|skip|unknown']), kind };
  }
  if (row.id === 'battery' && level === 'ok') {
    const pct = typeof row.detail === 'string' && /^\d{1,3}$/.test(row.detail) ? Number(row.detail) : NaN;
    return { text: MARK.ok + ' ' + label + ' — ' + (pct <= 100 ? pct + '%' : FALLBACK.ok), kind };
  }
  const key = row.id + '|' + level + '|' + (typeof row.detail === 'string' ? row.detail : '');
  const phrase = hasOwn(PHRASE, key) ? PHRASE[key] : FALLBACK[level];
  return { text: MARK[level] + ' ' + label + ' — ' + phrase, kind };
}

/** A local time as the report writes it: DD.MM.YYYY HH:MM. Junk → ''. */
export function stampText(ms) {
  const d = new Date(typeof ms === 'number' ? ms : NaN);
  if (!Number.isFinite(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * The report a parent copies or shares: a title, the time (digits and separators only), and the rows in the
 * order they are given, each under its group's title. Junk rows are left out. The report carries no free text.
 */
export function reportText({ when = '', rows = [] } = {}) {
  const lines = ['KidsPlayer — בדיקה עצמית'];
  const stamp = String(when).replace(/[^0-9 .:/-]/g, '').slice(0, 24).trim();
  if (stamp) lines.push('זמן: ' + stamp);
  let current = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isObj(row) || typeof row.id !== 'string') continue;
    if (row.group !== current) {
      current = row.group;
      lines.push('', '[' + (groupTitle(row.group) || 'אחר') + ']');
    }
    lines.push(checkLine(row).text);
  }
  return lines.join('\n');
}
