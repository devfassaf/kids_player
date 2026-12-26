// The one-shot location read (docs/REMOTE_CONTROL.md §14.3) — every DECISION about it, as pure functions.
//
// This module imports NOTHING and touches no browser API, so the rules that decide whether a
// child's tablet may read its position, what a stored point looks like, what the child and the
// parent read, and which Drive files the retention sweep may ever delete are node-tested by
// test/locationlogic.test.mjs. Sealing a point with the family key is the caller's job; nothing
// here seals, sends or stores anything.
//
// The standing rules:
//  - a read happens ONLY on a tablet whose location switch was armed on that device (behind the
//    parent code), while the app is on the screen, with the permission already granted;
//  - one point per request, one small file per point, in the family's own Drive;
//  - a point file is deleted only when its name is a point name AND Drive's own creation time
//    says it is older than LOC_KEEP_MS; a file whose age cannot be read is KEPT, and a protected
//    id (the backup's) is never named, whatever its name says.
//
// Every export is TOTAL: junk in (null, NaN, strings, arrays, objects whose getters throw) gives
// the safe default out, never an exception.

/** The appProperties tag value a point file carries. Differs from kpMsg, kpApp, kpKind, kpPeek. */
export const LOC_TAG = 'kpLoc';
/** Every point file's name starts with this (and never with a message's or a clip's prefix). */
export const LOC_PREFIX = 'kids-player-loc-';
/** A point file is SEALED JSON, not a readable .json, so its extension says so. */
export const LOC_EXT = '.kploc';
/** How long a point stays in Drive before a device deletes it. */
export const LOC_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** How many old points one sweep may delete (bound the loop). */
export const LOC_SWEEP_MAX = 25;
/** A last-known fix younger than this is reused instead of waking the hardware again. */
export const LOC_FRESH_MS = 120000;
/** The longest the tablet waits for ONE fix (the native read is bounded at LOC_NATIVE_TIMEOUT_MS;
 *  this JS-side bound covers a bridge that never answers). A late fix is a 'timeout'. */
export const LOC_READ_WAIT_MS = 6500;
/** The native read's own bound (KidsNativePlugin.LOC_TIMEOUT_MS, pinned equal by a test). */
export const LOC_NATIVE_TIMEOUT_MS = 6000;
/** How long the answer waits for the upload. Past it the tablet answers 'queued' and the upload
 *  goes on; its outcome is written to the tablet's own activity log. The read, the seal and this
 *  wait together stay under the engine's 10 s handler budget (test-pinned). */
export const LOC_UPLOAD_WAIT_MS = 2500;
/** The longest device name a point carries. */
export const LOC_DEV_MAX = 40;
/** Where a fix came from. Anything else reads as 'gps'. */
export const LOC_SOURCES = Object.freeze(['gps', 'network', 'last']);

/** The accuracy that means "unknown": a point with a junk accuracy still exists, marked so. */
const ACC_UNKNOWN = 100000;
/** The latest time a JS Date can hold; a later `at` could not be printed. */
const MAX_TIME = 8.64e15;
const TOKEN_RE = /^[0-9a-z]{6,16}$/;
const FILE_RE = /^kids-player-loc-([1-9][0-9]{0,15})-([0-9a-z]{6,16})\.kploc$/;

const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
const isNum = (n) => typeof n === 'number' && Number.isFinite(n);
/** Read one field without ever throwing (a getter that throws reads as undefined). */
function get(o, k) {
  if (!o || (typeof o !== 'object' && typeof o !== 'function')) return undefined;
  try { return o[k]; } catch { return undefined; }
}

const round6 = (n) => Math.round(n * 1e6) / 1e6;
/** A device's display name as a point carries it: control characters out, trimmed, at most
 *  LOC_DEV_MAX characters → the name, or '' for anything that is not text. */
export function pointDevName(s) {
  if (typeof s !== 'string') return '';
  const t = s.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  const cps = Array.from(t);
  return cps.length > LOC_DEV_MAX ? cps.slice(0, LOC_DEV_MAX).join('').trim() : t;
}
const isAt = (at) => Number.isInteger(at) && at > 0 && at < MAX_TIME;
const validLat = (v) => isNum(v) && v >= -90 && v <= 90;
const validLon = (v) => isNum(v) && v >= -180 && v <= 180;

/**
 * One point, read from anything (the device's fix or a decrypted file).
 * → { v: 1, lat, lon, acc, at, src } with ONLY these fields (plus `dev`, the tablet's display
 * name, when one is given — an older point has none and still opens), or null when the
 * coordinates or the time are not usable. lat/lon are rounded to 6 decimals; a junk accuracy is
 * "unknown".
 */
export function pointRecord(x) {
  if (!isObj(x)) return null;
  const lat = get(x, 'lat');
  const lon = get(x, 'lon');
  const at = get(x, 'at');
  if (!validLat(lat) || !validLon(lon) || !isAt(at)) return null;
  const rawAcc = get(x, 'acc');
  const acc = isNum(rawAcc) ? Math.max(0, Math.min(ACC_UNKNOWN, rawAcc)) : ACC_UNKNOWN;
  const rawSrc = get(x, 'src');
  const src = LOC_SOURCES.includes(rawSrc) ? rawSrc : 'gps';
  // `+ 0` folds -0 into 0, so a point on the equator does not serialise as "-0"
  const rec = { v: 1, lat: round6(lat) + 0, lon: round6(lon) + 0, acc, at, src };
  const dev = pointDevName(get(x, 'dev'));
  if (dev) rec.dev = dev;
  return rec;
}

/**
 * The file name of a point: the time first (a sorted list is a timeline), then a random token
 * so two points in the same millisecond never share a name. → the name, or null.
 */
export function pointFileName(x) {
  const at = get(x, 'at');
  const token = get(x, 'token');
  if (!isAt(at) || typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  return LOC_PREFIX + String(at) + '-' + token + LOC_EXT;
}

/** Is this a point file's name? Only prefix + digits + '-' + token + LOC_EXT passes. */
export function pointFileOk(name) {
  return typeof name === 'string' && FILE_RE.test(name);
}

/**
 * The tablet's judgement of a `locate` command → null when the read may happen, else the code
 * of the FIRST condition that fails, in this order:
 *   1. native     — `native === true` refuses: a TV box or a device without location hardware;
 *   2. not-armed  — the location switch is not armed on THIS device;
 *   3. not-foreground — the app is not the one on the screen (the banner would not be seen);
 *   4. no-permission  — the location permission is not granted right now (asking would put a
 *                       system dialog on the child's screen instead);
 *   5. covered    — something covers the banner (a ringing or live call, a video in fullscreen,
 *                   an open website): a read
 *                   the child cannot see announced does not happen. Only `covered === false`
 *                   passes — an unknown answer is "covered".
 * Strict booleans: only `true` passes a positive check.
 */
export function judgeLocate(x) {
  if (get(x, 'native') === true) return 'native';
  if (get(x, 'armed') !== true) return 'not-armed';
  if (get(x, 'foreground') !== true) return 'not-foreground';
  if (get(x, 'permitted') !== true) return 'no-permission';
  if (get(x, 'covered') !== false) return 'covered';
  return null;
}

/** What the parent reads for each refusal or failure of a read. */
export const LOCATE_REFUSAL_TEXT = Object.freeze({
  'native': 'במכשיר הזה אין מיקום',
  'not-armed': 'איתור המיקום כבוי במכשיר שהתבקש',
  'not-foreground': 'המכשיר לא פתוח כרגע',
  'no-permission': 'אין הרשאת מיקום במכשיר שהתבקש',
  'covered': 'משהו מכסה את האפליקציה במכשיר (שיחה, סרטון במסך מלא או אתר פתוח) — נסו שוב כשייסגר',
  'busy': 'המכשיר כבר קורא את המיקום — נסו שוב בעוד רגע',
  'queued': 'המיקום נקרא, והשמירה בדרייב עדיין נמשכת — הוא יופיע בהיסטוריה כשתסתיים',
  'timeout': 'לא התקבל מיקום בזמן — ייתכן שהמכשיר בתוך מבנה; נסו שוב',
  'disabled': 'שירותי המיקום כבויים במכשיר — צריך להדליק אותם בהגדרות המכשיר',
  'error': 'לא הצלחנו לקרוא את המיקום'
});

/** The sentence for a refusal code; anything unknown reads as the generic error. */
export function locateRefusalText(code) {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(LOCATE_REFUSAL_TEXT, code)
    ? LOCATE_REFUSAL_TEXT[code]
    : LOCATE_REFUSAL_TEXT.error;
}

/** The ACK code a `locate` ends with: `loc-` + the refusal's key. remotelogic.ACK_CODES carries
 *  the same sentence under that code (a test pins the two equal). Anything unknown is the generic
 *  location error — never the peek's or the camera's words, which a locate must not show. */
export function locateAckCode(code) {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(LOCATE_REFUSAL_TEXT, code)
    ? 'loc-' + code
    : 'loc-error';
}

/**
 * Whether the last-known fix is fresh enough to answer with: taken strictly less than LOC_FRESH_MS
 * ago. A fix stamped in the FUTURE is never reused (its clock cannot be trusted): the hardware is
 * asked again instead, which costs one read.
 */
export function useLastFix(x) {
  const lastAt = get(x, 'lastAt');
  const now = get(x, 'now');
  if (!isNum(lastAt) || !isNum(now)) return false;
  const age = now - lastAt;
  return age > 0 && age < LOC_FRESH_MS;
}

/**
 * Which point files the launch sweep deletes now, oldest first, at most `max`.
 * `files` = [{ id, name, createdAt }] where createdAt is Drive's creation time in ms (or null).
 * An entry is deleted only when ALL hold:
 *  - its id is a non-empty string and not in protectedIds (the backup's id is never named);
 *  - its name is a point file's name (pointFileOk);
 *  - createdAt is a number (an age that cannot be measured KEEPS the file);
 *  - now - createdAt > keepMs (strictly older than the cutoff).
 * Fail toward keeping: a junk now/keepMs/files, or a protectedIds that is given but not an
 * array, deletes nothing. → { delete: [ids] }.
 */
export function locateRetentionPlan(x) {
  const none = { delete: [] };
  const files = get(x, 'files');
  const now = get(x, 'now');
  const rawKeep = get(x, 'keepMs');
  const rawMax = get(x, 'max');
  const rawProt = get(x, 'protectedIds');
  const keepMs = rawKeep === undefined ? LOC_KEEP_MS : rawKeep;
  if (!Array.isArray(files) || !isNum(now) || !isNum(keepMs) || keepMs < 0) return none;
  if (rawProt !== undefined && !Array.isArray(rawProt)) return none;
  const prot = new Set((rawProt || []).filter((p) => typeof p === 'string'));
  const cap = isNum(rawMax) && rawMax >= 1 ? Math.floor(rawMax) : LOC_SWEEP_MAX;
  const due = [];
  for (const f of files) {
    if (!isObj(f)) continue;
    const id = get(f, 'id');
    const createdAt = get(f, 'createdAt');
    if (typeof id !== 'string' || !id || prot.has(id)) continue;
    if (!pointFileOk(get(f, 'name'))) continue;
    if (!isNum(createdAt) || !(now - createdAt > keepMs)) continue;
    due.push({ id, createdAt });
  }
  due.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const ids = [];
  for (const d of due) {
    if (ids.length >= cap) break;
    if (!ids.includes(d.id)) ids.push(d.id);
  }
  return { delete: ids };
}

const pad2 = (n) => String(n).padStart(2, '0');

/** 'DD.MM.YYYY HH:MM' of a time shifted by whole minutes, by UTC arithmetic only ('' if invalid). */
function stampText(at, offsetMin) {
  const d = new Date(at + offsetMin * 60000);
  if (Number.isNaN(d.getTime())) return '';
  return pad2(d.getUTCDate()) + '.' + pad2(d.getUTCMonth() + 1) + '.' + d.getUTCFullYear()
    + ' ' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes());
}

/**
 * The history the parent's phone draws: newest first, one row per (at, lat, lon), at most
 * `limit` rows (clamped to [1, 500], junk → 200). Points that are not valid are skipped.
 * `utcOffsetMin` is the phone's offset from UTC in minutes (junk → 0; clamped to ±24 h).
 * → [{ at, lat, lon, acc, src, dev, text, mapUrl }] — `dev` is the device's name, '' for an older point
 */
export function historyRows(points, opts) {
  if (!Array.isArray(points)) return [];
  const rawLimit = get(opts, 'limit');
  const rawOff = get(opts, 'utcOffsetMin');
  const limit = isNum(rawLimit) ? Math.max(1, Math.min(500, Math.floor(rawLimit))) : 200;
  const off = isNum(rawOff) ? Math.max(-1440, Math.min(1440, rawOff)) : 0;
  const recs = [];
  for (const p of points) {
    const r = pointRecord(p);
    if (r) recs.push(r);
  }
  recs.sort((a, b) => b.at - a.at);
  const seen = new Set();
  const out = [];
  for (const r of recs) {
    if (out.length >= limit) break;
    const key = r.at + '|' + r.lat + '|' + r.lon;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ at: r.at, lat: r.lat, lon: r.lon, acc: r.acc, src: r.src, dev: r.dev || '', text: stampText(r.at, off), mapUrl: mapUrl(r.lat, r.lon) });
  }
  return out;
}

/** A Google Maps link to a point (https only), or '' for coordinates that are not valid. */
export function mapUrl(lat, lon) {
  if (!validLat(lat) || !validLon(lon)) return '';
  return 'https://www.google.com/maps?q=' + lat.toFixed(6) + ',' + lon.toFixed(6);
}

/** What the child reads on the banner while the tablet reads its location, and after. */
export function locationBannerText(kind) {
  if (kind === 'read') return 'המכשיר קורא את המיקום עכשיו — ההורים ביקשו';
  if (kind === 'done') return 'המיקום נשמר בדרייב המשפחתי';
  return '';
}

/** 'דיוק ±12 מטר', or 'דיוק לא ידוע' for an accuracy that is junk or the "unknown" value. */
export function formatAccuracy(acc) {
  return isNum(acc) && acc >= 0 && acc < ACC_UNKNOWN ? 'דיוק ±' + Math.round(acc) + ' מטר' : 'דיוק לא ידוע';
}

/**
 * A point as the bytes that are sealed: the UTF-8 JSON text of its record (the exact encoding
 * locationsession.readLocationPoint seals). → a Uint8Array, or null for a point that is not valid.
 */
export function encodePoint(x) {
  const rec = pointRecord(x);
  if (!rec) return null;
  try { return new TextEncoder().encode(JSON.stringify(rec)); } catch { return null; }
}

/**
 * The inverse, for opened bytes: strict UTF-8, JSON, then pointRecord. → the record, or null for
 * anything that is not one point (not bytes, not UTF-8, not JSON, not a valid point).
 */
export function decodePoint(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > 4096) return null;
  try {
    return pointRecord(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  } catch {
    return null;
  }
}

const TOKEN_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';

/**
 * A point file's token from random bytes: `len` characters of [0-9a-z] (len clamped to 6..16,
 * junk → 8). A byte of 252 or more is skipped, so every character is equally likely.
 * → the token, or null when the bytes run out first.
 */
export function pointToken(bytes, len) {
  const n = isNum(len) ? Math.max(6, Math.min(16, Math.floor(len))) : 8;
  if (!(bytes instanceof Uint8Array)) return null;
  let out = '';
  for (const b of bytes) {
    if (out.length >= n) break;
    if (b < 252) out += TOKEN_ALPHABET[b % 36];
  }
  return out.length === n ? out : null;
}
