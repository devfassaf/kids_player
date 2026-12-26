// The overt peek (docs/REMOTE_CONTROL.md §14.2) — every DECISION about it, as pure functions.
//
// This module imports NOTHING and touches no browser API, so the rules that decide whether a
// child's camera may run, when it stops, what the child sees and which Drive files may ever be
// deleted are node-tested. The one module that actually captures is www/js/peek.js; this file
// is what tells it what to do.
//
// The standing rules, each pinned by test/peeklogic.test.mjs:
//  - a peek starts ONLY on a tablet whose parent armed it on that device (never synced, off
//    after every start of the app), while the app is on the screen, with the permissions
//    already granted (a permission dialog on the child's screen would be the first thing the
//    child sees of it), and with no other screen covering the indication;
//  - the indication is shown for as long as anything is captured, and never hidden by code;
//  - a peek lasts at most PEEK_MAX_MS, whoever asked for it;
//  - a clip is deleted only when it carries the peek tag, the peek name AND is older than the
//    cutoff, and never when the backup's own id cannot be read (fail toward keeping).

/** The longest a peek may run — the clip's length. The parent may stop it sooner. */
export const PEEK_MAX_MS = 120 * 1000;
/** The chime sounds at the start, at the stop, and again this often while anything is captured. */
export const PEEK_CHIME_EVERY_MS = 30 * 1000;
/** How long a clip stays in Drive before a device deletes it for good. */
export const PEEK_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** How long the parent's phone waits for the tablet's answer to a live offer. */
export const PEEK_ANSWER_WAIT_MS = 20 * 1000;
/** How long either side waits for its ICE host candidates before sending what it has. */
export const PEEK_GATHER_MAX_MS = 3000;
/** How many old clips one sweep may delete (the v1.0.58 rule: bound the loop). */
export const PEEK_SWEEP_MAX = 25;
/** The app-made Drive folder that holds the clips — its own, never the backup's or a message's. */
export const PEEK_FOLDER_NAME = 'הצצות KidsPlayer';
/** The appProperties tag every clip carries (a clip is listed, kept or swept by THIS tag only). */
export const PEEK_TAG_KEY = 'kpPeek';
export const PEEK_TAG_VALUE = '1';
/** The tag that marks the folder itself, so a second install finds the same one. */
export const PEEK_FOLDER_TAG_KEY = 'kpPeekFolder';
/** Every clip's name starts with this. A file with the tag but another name is not a clip. */
export const PEEK_NAME_PREFIX = 'kids-player-peek-';
/** The extension of a clip. It is SEALED (not a video a Drive preview can play), so it says so. */
export const PEEK_NAME_EXT = '.kpclip';
/** The two signalling nodes of one peek, under its session: the phone's offer, the tablet's answer. */
export const PEEK_OFFER = 'phoneoffer';
export const PEEK_ANSWER = 'tabanswer';
/** How often each side looks for the other's node while the exchange is open. */
export const PEEK_POLL_MS = 1500;
/** The MIME type a sealed clip is stored under — a binary, never a video a viewer should guess at. */
export const PEEK_CLIP_MIME = 'application/octet-stream';
// The folder's type is NOT named in this file: Drive's folder type is named once, in gdrivepub.js,
// and the Drive door hands it in as an argument (the one-name rule of test/invariants.test.mjs).

/** What a tablet's peek can be doing. `armed` is the parent's switch on that device. */
export const PEEK_STATES = Object.freeze(['off', 'armed', 'capturing']);

/** Why a capture ended — the activity log says it, in the parent's words. */
export const PEEK_END_REASONS = Object.freeze(['parent', 'timeout', 'background', 'covered', 'error', 'disarmed']);

const SESSION_RE = /^s[0-9a-z]{19}$/;
const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);

/** A peek's session id — the mailbox folder its live signalling lives in. 20 characters. */
export function isPeekSession(s) {
  return typeof s === 'string' && SESSION_RE.test(s);
}

/**
 * The value of a `peek` command, read from the wire. `start` must name its session (the
 * tablet answers offers for that session only, and no other); `stop` needs nothing.
 * → { action: 'start', session } | { action: 'stop' } | null for anything else.
 */
export function readPeekValue(x) {
  if (!isObj(x)) return null;
  if (x.action === 'stop') return { action: 'stop' };
  if (x.action === 'start' && isPeekSession(x.session)) return { action: 'start', session: x.session };
  return null;
}

/**
 * The tablet's judgement of a `peek` command. `start` is allowed only when every condition
 * holds, and the FIRST one that fails names the answer the parent sees. `stop` is always an
 * ok: a stop with nothing to stop is not a failure, and the caller says what really happened.
 *
 * Inputs are plain booleans the caller computes from the app's own state:
 *   supported — the WebView has the capture APIs (a browser or an old build does not);
 *   armed     — the parent switched the peek on, on THIS device, since the app last started;
 *   foreground— the app is the one on the screen (not paused, not in picture-in-picture);
 *   capturing — a peek is already running;
 *   callActive — a video call is on this device: its lens is the call's, and a peek opened
 *               beside it would be a second camera on the same device at once (C8);
 *   covered   — another screen is up that would hide the indication (a site viewer, a
 *               fullscreen video);
 *   permitted — the camera AND the microphone are granted to the app right now.
 */
export function judgePeek({ action, supported = false, armed = false, foreground = false, capturing = false, callActive = false, covered = false, permitted = false } = {}) {
  if (action === 'stop') return { ok: true, code: 'ok' };
  if (action !== 'start') return { ok: false, code: 'bad' };
  if (supported !== true) return { ok: false, code: 'native' };
  if (armed !== true) return { ok: false, code: 'not-armed' };
  if (foreground !== true) return { ok: false, code: 'not-foreground' };
  if (capturing === true) return { ok: false, code: 'peeking' };
  if (callActive === true) return { ok: false, code: 'in-call' };
  if (covered === true) return { ok: false, code: 'covered' };
  if (permitted !== true) return { ok: false, code: 'no-permission' };
  return { ok: true, code: 'ok' };
}

/**
 * The indication, as one plan. `visible` is TRUE for exactly as long as anything is captured
 * — that equivalence is the safety rule, pinned both ways. The text is what the child reads
 * on the banner: what is happening and how long is left.
 */
export function indicatorPlan({ capturing = false, msLeft = 0 } = {}) {
  if (capturing !== true) return { visible: false, text: '' };
  const left = Number.isFinite(msLeft) ? Math.max(0, Math.min(PEEK_MAX_MS, Math.floor(msLeft))) : PEEK_MAX_MS;
  return { visible: true, text: 'הצצה פעילה — ההורים רואים ושומעים עכשיו · נשארו ' + clockText(left) };
}

/** 125000 → "2:05". Total: junk reads as 0:00. */
export function clockText(ms) {
  const s = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

/**
 * Whether a live offer may be answered: only for the session this tablet is capturing RIGHT
 * NOW. An offer for an older session, or for one not yet started, is noise.
 */
export function answerOffer({ session = null, capturing = false, current = null } = {}) {
  return capturing === true && isPeekSession(session) && session === current;
}

/**
 * The file name of a clip. The start time, in UTC, so two clips never share a name and a
 * sorted list is a sorted timeline. Total: a junk time names the clip "undated".
 */
export function clipFileName(startedAt) {
  const t = Number.isFinite(startedAt) ? new Date(startedAt) : null;
  const stamp = t && !Number.isNaN(t.getTime())
    ? t.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
    : 'undated';
  return PEEK_NAME_PREFIX + stamp + PEEK_NAME_EXT;
}

/** Is this Drive file one of OUR clips? The name AND the tag must both say so. */
export function isPeekClip(file) {
  return isObj(file)
    && typeof file.id === 'string' && file.id.length > 0
    && typeof file.name === 'string' && file.name.startsWith(PEEK_NAME_PREFIX)
    && isObj(file.appProperties) && file.appProperties[PEEK_TAG_KEY] === PEEK_TAG_VALUE;
}

/**
 * The clips a parent sees, newest first. Anything that is not a clip is dropped here, so the
 * list the phone draws can never show a message, the backup or a stranger's file.
 * → [{ id, name, at (ms), size (bytes) }]
 */
export function readPeekList(files) {
  if (!Array.isArray(files)) return [];
  const out = [];
  for (const f of files) {
    if (!isPeekClip(f)) continue;
    const at = Date.parse(f.createdTime);
    const size = Number(f.size);
    out.push({
      id: f.id,
      name: f.name,
      at: Number.isFinite(at) ? at : 0,
      size: Number.isFinite(size) && size >= 0 ? Math.floor(size) : 0
    });
  }
  out.sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out;
}

/**
 * Which clips the sweep deletes now, oldest first, at most `max`.
 *
 * Every condition is checked HERE, never left to the Drive query that found the files:
 *  - the clip tag and the clip name (isPeekClip);
 *  - created before the cutoff (Drive's own stamp — never a device's clock);
 *  - not the backup's id, and not any id the caller protects;
 *  - and FAIL TOWARD KEEPING: a cutoff that is not a number, or a protect list that is not
 *    an array (= the backup's id could not be read), deletes NOTHING.
 */
export function peekRetentionPlan(files, cutoffMs, { protect, max = PEEK_SWEEP_MAX } = {}) {
  // `protect` has NO default: a caller that did not say which ids are the backup's gets nothing deleted
  if (!Number.isFinite(cutoffMs) || !Array.isArray(protect) || !Array.isArray(files)) return [];
  const keep = new Set(protect.filter((x) => typeof x === 'string' && x));
  const due = [];
  for (const f of files) {
    if (!isPeekClip(f) || keep.has(f.id)) continue;
    const at = Date.parse(f.createdTime);
    if (!Number.isFinite(at) || at >= cutoffMs) continue;
    due.push({ id: f.id, at });
  }
  due.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const cap = Number.isFinite(max) && max > 0 ? Math.floor(max) : PEEK_SWEEP_MAX;
  return due.slice(0, cap).map((x) => x.id);
}

/** The cutoff a sweep at `now` deletes before. Junk → NaN, and the plan above deletes nothing. */
export function peekCutoff(now) {
  return Number.isFinite(now) ? now - PEEK_KEEP_MS : NaN;
}

/** The tablet's state as the phone reads it. Junk and absence read as 'off' — the safe answer. */
export function readPeekState(x) {
  return PEEK_STATES.includes(x) ? x : 'off';
}

/* ---------------- what the tablet says and what the parent's phone reads ---------------- */

const BASE36 = '0123456789abcdefghijklmnopqrstuvwxyz';

/**
 * A new peek's session id from 19 random bytes → 's' + 19 base36 characters (20 in all, the
 * shape the database rules require). The byte-to-character map is a modulo, which is biased
 * by 1/256 — harmless for an id that only names a mailbox folder and is never a secret.
 * → the id, or null when fewer than 19 bytes were given.
 */
export function newPeekSession(bytes) {
  if (!bytes || typeof bytes.length !== 'number' || bytes.length < 19) return null;
  let s = 's';
  for (let i = 0; i < 19; i++) s += BASE36[bytes[i] % 36];
  return isPeekSession(s) ? s : null;
}

/** The Drive query that finds EVERY clip. It names the tag, never the folder: two devices
 *  that each made the folder at once leave two, and a sweep that looked in one would strand
 *  the other's clips for ever. */
export function peekClipsQuery() {
  return "appProperties has { key='" + PEEK_TAG_KEY + "' and value='" + PEEK_TAG_VALUE + "' } and trashed = false";
}

/** A folder type is spliced into a Drive query, so only a plain MIME type is ever accepted. */
const plainMime = (m) => typeof m === 'string' && /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(m);

/** The Drive query that finds the clips folder (by its own tag — never by its name). A folder
 *  type that is not a plain MIME type → null: nothing is searched for, and nothing is made. */
export function peekFolderQuery(folderMime) {
  if (!plainMime(folderMime)) return null;
  return "mimeType = '" + folderMime + "' and appProperties has { key='" + PEEK_FOLDER_TAG_KEY + "' and value='1' } and trashed = false";
}

/** The metadata the app creates the clips folder with (null for a folder type that is not plain). */
export function peekFolderMetadata(folderMime) {
  if (!plainMime(folderMime)) return null;
  return { name: PEEK_FOLDER_NAME, mimeType: folderMime, appProperties: { [PEEK_FOLDER_TAG_KEY]: '1' } };
}

/** The metadata a sealed clip is uploaded with: its name, its MIME type, the clip tag, and
 *  the folder when there is one. */
export function peekClipMetadata({ name, folderId = null } = {}) {
  const m = { name: String(name), mimeType: PEEK_CLIP_MIME, appProperties: { [PEEK_TAG_KEY]: PEEK_TAG_VALUE } };
  if (typeof folderId === 'string' && folderId) m.parents = [folderId];
  return m;
}

/**
 * Which folder NEW clips go into: the OLDEST live folder carrying the folder tag, so two
 * devices that each made one at once converge on the first — or null (none, or nothing
 * readable). A folder found by its tag and not its name, so a parent who renames it loses
 * nothing.
 */
export function pickPeekFolder(files, folderMime) {
  if (!Array.isArray(files) || !plainMime(folderMime)) return null;
  let best = null;
  let bestAt = Infinity;
  for (const f of files) {
    if (!isObj(f) || typeof f.id !== 'string' || !f.id) continue;
    if (f.mimeType !== folderMime || f.trashed === true) continue;
    if (!isObj(f.appProperties) || f.appProperties[PEEK_FOLDER_TAG_KEY] !== '1') continue;
    const at = Date.parse(f.createdTime);
    const t = Number.isFinite(at) ? at : Infinity;
    if (best === null || t < bestAt || (t === bestAt && f.id < best)) { best = f.id; bestAt = t; }
  }
  return best;
}

/** The moment a clip is kept until, for the phone's "נשמר עד" line — or null for junk. */
export function peekKeepUntil(createdAtMs) {
  const at = Number.isFinite(createdAtMs) ? createdAtMs : NaN;
  return Number.isFinite(at) ? at + PEEK_KEEP_MS : null;
}

/**
 * The MIME type a clip plays as, read from its first bytes: an MP4 carries "ftyp" at byte 4; anything
 * else is WebM, which is what the recorder writes on the devices this runs on. The clip's name says
 * nothing about its container (the seal names the file, not the type), so the phone looks. Junk
 * reads as WebM too — a clip is never refused for its type alone; the player decides.
 */
export function peekClipType(bytes) {
  const ftyp = !!bytes && bytes.length >= 8
    && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
  return ftyp ? 'video/mp4' : 'video/webm';
}

