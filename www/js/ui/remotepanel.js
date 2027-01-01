// ui/remotepanel.js — the parent screen's "שליטה מרחוק" tab (v1.2.0).
//
// LAYER: ui. It imports remotehost (the engine's owner), remotelogic and medialogic (EVERY
// sentence and every value check — this file is DOM that no node test runs, so it decides
// nothing), db + search (READ-ONLY, for the "play a video" picker), modal and toast. What
// only app.js knows or may do — this device's profiles, what a remote parent left switched
// on here, opening a file picker, talking to the family's Drive — arrives through `deps`.
//
// HOW IT PAINTS: while a tablet plays, the engine reports a change several times a second
// (the playhead, an ack, a status). So every control is BUILT ONCE per device and only text
// is patched afterwards — a repaint that rebuilt a card would throw away the message a
// parent is typing and close the section they had opened. Device cards are keyed by device
// id and reconciled by hand; nothing here uses innerHTML (names and titles come from other
// devices).
//
// WHAT IT IS NOT: nothing here is hidden. The only control for a camera or a microphone is the
// arming row on THIS device, behind the parent code (peek.js); a phone's peek button sends one
// verb, start or stop, which the tablet judges (remotelogic.COMMANDS) and shows under a banner.
// Everything a button below does is shown on the child's screen in the open. The one recording
// this tab handles is the PARENT's own: a video or a voice note made on THIS phone, by the
// person holding it (in the phone's camera app — the app records nothing itself), and sent to
// the child's screen, where it is only played.

import {
  remote, remoteNow, remoteWatch, enableRemote, rotateRemoteKey, disableRemote,
  readRemoteDedup, writeRemoteDedup, readRemoteDbUrl, writeRemoteDbUrl
} from '../remotehost.js';
import {
  COMMANDS, DEDUP_MAX_SEC, DIM_MIN_PCT, statusSummary, statusChips, agoText, sentText, wantText, linkText,
  enableResultText, rotateResultText, disableResultText, urlResultText, localHeldText,
  auditLine, sendErrorText, minutesToMs, cardLeaves, deviceRowOrder, deviceAutoOpen, deviceRowState,
  siteLockSupported, pageLockSupported, SITE_ID_RE,
  peekOffer, peekPhaseText, peekArmText, peekSelfText, peekRefusalText, peekClipLine, peekClipErrorText, peekWaitText,
  locateSupported, screenSupported, fxSwitchView, wantPending
} from '../remotelogic.js';
import { mediaSendRefusal, mediaErrorText, mediaChosenText, mediaKeptAfterSend } from '../medialogic.js';
import { mapUrl, formatAccuracy, locateRefusalText } from '../locationlogic.js';
import { validWakeUrl, validWakeSecret, newWakeSecret } from '../wakesettings.js';
import * as db from '../db.js';
import { rankItems } from '../search.js';
import { CALL_FILTERS, CALL_AVATARS } from '../callfx.js';
import { confirmKid } from './modal.js';
import { toast } from './toast.js';
import { h, setText, setMsg, msgLine, showIf } from './dom.js';
import { SELF_CHECK_GROUPS, READ_ONLY_GROUPS, runChecks, runOneCheck, checkLine, reportText, stampText, dbRunRow } from '../selfchecklogic.js';

const PAINT_COALESCE_MS = 60;
const CLOCK_TICK_MS = 1000;   // "לפני 12 שנ׳" and the lock countdowns move by themselves
const HELD_EVERY_TICKS = 5;   // how often "what is held on THIS device" is re-read
const SEARCH_DEBOUNCE_MS = 250;
const RING_SEC = 10;          // how long "find the device" rings (the tablet bounds it to 3..60)
const PICK_LIMIT = 12;
const LOG_ROWS = 30;
// A slider the parent just moved is not pulled back by the tablet's next status.
const FOLLOW_HOLD_MS = 8000;

const INTRO = 'שליטה מהמכשיר הזה במכשירים האחרים של המשפחה: השהיה, נעילה, עוצמת שמע, הודעה ועוד. '
  + 'המכשירים מזהים זה את זה דרך הגיבוי ב-Google Drive של המשפחה — בלי קודים ובלי סיסמאות — '
  + 'וכל מה שעובר ביניהם מוצפן מקצה לקצה. כל פעולה מוצגת לילד על המסך; אין כאן שום דבר נסתר.';
const NO_DEVICES = 'עדיין לא נמצאו מכשירים אחרים. פתחו את האפליקציה במכשיר של הילד — באותו חשבון Google '
  + 'ועם גיבוי פעיל — והוא יופיע כאן תוך כמה שניות.';
const MEDIA_HINT = 'סרטון קצר או הודעה קולית מכם, שמוצגים על המסך של המכשיר. ההקלטה עולה ל-Google Drive של המשפחה, '
  + 'והקלטות בנות יותר מיום נמחקות ממנו בשליחה הבאה. האפליקציה עצמה לא מצלמת ולא מקליטה: הצילום נעשה במצלמה של הטלפון הזה. '
  + 'בפעם הראשונה הטלפון עשוי לבקש הרשאה למצלמה, כדי לפתוח את מצלמת המערכת.';
// The overt peek (v1.3.0): what the parent is told, and the viewer phases in which a peek runs.
const PEEK_HINT = 'הצצה גלויה: הטאבלט מציג הודעה על המסך ומשמיע צליל בזמן ההצצה, והיא נעצרת לבד אחרי שתי דקות לכל היותר. '
  + 'ההצצה פועלת רק כשהאפליקציה על המסך של הטאבלט, ורק אם אושרה שם.';
// the phases in which a peek runs on the tablet (its stop button stays), and those in which it is still opening (a second start is refused)
const PEEK_RUNNING = Object.freeze(['starting', 'connecting', 'live', 'nolink']);
const PEEK_OPENING = Object.freeze(['starting', 'connecting', 'live']);
const RECONNECTING = 'מתחבר מחדש…';
const PICK_DEVICE = 'בחרו מכשיר מהרשימה כדי לשלוט בו.';
const RECORDING_WAITS = '📎 הקלטה ממתינה';
const OFFLINE_HINT = 'המכשיר לא מחובר עכשיו. פקודה רגעית (השהיה, הודעה, צלצול) לא תגיע אליו; '
  + 'נעילה או עמעום מסך יחולו כשהאפליקציה תיפתח בו — אם הם עדיין בתוקף.';

/* ---------------- location, device admin, wake (v1.3.0): the pure parts of this tab ---------------- */

const WAKE_BAD_URL = 'כתובת הממסר לא תקינה: צריכה להיות כתובת https של Google Apps Script שמסתיימת ב-/exec';
const WAKE_BAD_SECRET = 'הסוד צריך להיות בדיוק 32 תווים: ספרות ואותיות a עד f באנגלית קטנות';

/** The wake form's own check, made BEFORE anything is handed on → a refusal line, or null to go ahead. */
export function wakeFormRefusal(url, secret) {
  if (!validWakeUrl(url)) return { text: WAKE_BAD_URL, kind: 'err' };
  if (!validWakeSecret(secret)) return { text: WAKE_BAD_SECRET, kind: 'err' };
  return null;
}

/** The answer of d.wake.save → its line. Only `ok === true` is "saved". */
export function wakeSaveText(r) {
  if (r && r.ok === true) return { text: 'נשמר ✓', kind: 'ok' };
  const code = r && typeof r.code === 'string' ? r.code : '';
  if (code === 'bad-url') return { text: WAKE_BAD_URL, kind: 'err' };
  if (code === 'bad-secret') return { text: WAKE_BAD_SECRET, kind: 'err' };
  return { text: 'לא נשמר — נסו שוב', kind: 'err' };
}

/** Whether the relay is set up, from d.wake.settings(). It says yes or no, and nothing of the values. */
export function wakeStatusText(s) {
  const set = !!s && typeof s.url === 'string' && s.url !== '' && typeof s.secret === 'string' && s.secret !== '';
  return set ? 'הקפצה כשהאפליקציה סגורה: מוגדרת ✓' : 'הקפצה כשהאפליקציה סגורה: לא מוגדרת';
}

/**
 * One answer of d.location.history() → what the list shows: { rows: [{ text, href }], note, skipped }.
 * A failed read is SAID — never shown as an empty list ("what could not be read is never taken for
 * empty"). Rows newest first; a row's link is there only when it is an https map address.
 */
export function locationHistoryView(r) {
  if (!r || r.ok !== true || !Array.isArray(r.rows)) {
    return { rows: [], note: { text: 'לא ניתן לקרוא את רשימת המיקומים עכשיו: ' + locateRefusalText(r && r.code), kind: 'err' }, skipped: '' };
  }
  const list = r.rows.filter((x) => x && typeof x === 'object' && typeof x.at === 'number' && Number.isFinite(x.at))
    .slice().sort((a, b) => b.at - a.at);
  const rows = list.map((x) => {
    const href = mapUrl(x.lat, x.lon);
    // the device that read it (v1.3.0 review), a dash for a point saved before points named one
    const dev = typeof x.dev === 'string' && x.dev.trim() ? x.dev.trim() : '—';
    return { text: (typeof x.text === 'string' ? x.text : '') + ' · ' + dev + ' · ' + formatAccuracy(x.acc), href: /^https:\/\/www\.google\.com\/maps\?q=/.test(href) ? href : '' };
  });
  const n = typeof r.skipped === 'number' && Number.isFinite(r.skipped) ? Math.floor(r.skipped) : 0;
  const skipped = n === 1 ? 'נקודה אחת לא נקראה' : n > 1 ? `${n} נקודות לא נקראו` : '';
  return { rows, note: rows.length ? null : { text: 'עדיין אין מיקומים שמורים', kind: '' }, skipped };
}

const NOTIFY_MISSING = 'לא זמין בגרסה הזו';

/** The answer of d.notify.request() → its line. Only `granted === true` is a grant. */
export function notifyResultText(r) {
  return r && r.granted === true
    ? { text: 'ההרשאה ניתנה', kind: 'ok' }
    : { text: 'ההרשאה לא ניתנה — אפשר לתת אותה בהגדרות האפליקציה', kind: 'err' };
}

/** The notifications row's own line (v1.3.1, plan item 9). The grant held NOW decides it when it is known: a grant
 *  given since the last press is news, and a refusal from an earlier press is not. The last press's answer speaks
 *  only while the grant is unknown (not read). Only a literal boolean is a grant. */
export function notifyRowText(granted, note) {
  if (granted === true) return { text: 'התראות פעילות ✓', kind: 'ok' };
  if (granted === false) return { text: 'התראות כבויות: בלי הרשאה לא מוצגת התראת השירות ולא מגיעה התראת ההתעוררות. אפשר לתת אותה בהגדרות האפליקציה', kind: 'err' };
  return note || null;
}

/** The device-admin status line, from d.admin.status() (null / unread = unknown). */
export function adminStatusText(active) {
  return 'מנהל המכשיר: ' + (active === true ? 'פעיל' : active === false ? 'לא פעיל' : 'לא ידוע');
}

/** The note under "הפעלת מנהל המכשיר" when the system's activation screen did not open, from the
 *  platform's answer { started, error? }: a device on a pinned screen says WHY, so the parent is told
 *  what to release first, and any other failure keeps the plain sentence. */
export function adminRefusalNote(r) {
  if (r && r.error === 'locked') {
    return { text: 'המכשיר נעול כרגע, ולכן אי אפשר לפתוח את מסך ההפעלה — שחררו את הנעילה עם קוד ההורים ונסו שוב', kind: 'err' };
  }
  return { text: 'לא ניתן לפתוח את מסך ההפעלה של המערכת', kind: 'err' };
}

let root = null;
let deps = {};
let visible = false;
let paintTimer = null;
let clock = null;
let urlEngine = null;         // the engine the address form was last read under (see paint)
let urlLoaded = '';           // what that form's field was last given (see loadUrl)
let urlReadOk = false;        // the address form was READ in full in this visit (loadUrl): a save writes only after a read has answered (saveUrl)
let ticks = 0;
let held = [];          // what a remote parent left on, on THIS device
let els = null;         // the static skeleton
let lastLogSig = '';
let peekWho = '';            // the device the live view was started for (the live box's label)
let peekUrl = null;          // the playable address of the clip on screen — given back when it leaves
// THIS device's own switches (the peek, the location, the device admin) are open: remote control is
// usable here and this is a child's device. Written in paintSelf only — the one gate for all three.
let selfOpen = false;
let adminActive;             // undefined = not read yet; true / false; null = could not be read
let adminNote = null;        // why the activation screen did not open — said until the visit ends or a press opens it
let notifyNote = null;       // the answer to the last notifications request — said until the visit ends
let notifyGranted;           // undefined = not read yet; true / false: the notification grant of THIS device, read now; null = could not be read
let callsGranted;            // undefined = not read yet; true / false: the camera and the microphone of THIS device; null = could not be read
let callsGrantNote = null;   // the answer to the last grant request — said until the visit ends
const cards = new Map(); // deviceId → card
// THE COLLAPSED LIST (v1.4.3): every device is a row, and ONE device's controls are open under the list.
let openId = null;       // the device whose controls are on screen | null
let openChosen = false;  // the parent opened or closed a device in this visit (deviceAutoOpen stands down)
let rowOrder = null;     // the order this visit settled on, once its list was whole (deviceRowOrder) | null
const names = new Map(); // deviceId → name (for the activity log)
let pickIndex = null;    // { pid, seq, videos } — the "play a video" picker's index

/* the DOM helpers (h, setText, setMsg, msgLine, showIf) are imported from ./dom.js — one set of rules, shared with the settings' device block */

function schedulePaint() {
  if (!visible || paintTimer !== null) return;
  paintTimer = setTimeout(() => { paintTimer = null; paint(); }, PAINT_COALESCE_MS);
}

/** One press = one action: the button sleeps until its action settled. */
async function run(btn, fn) {
  if (btn.disabled) return;
  btn.disabled = true;
  try { await fn(); } catch { toast('הפעולה נכשלה — נסו שוב', 'err'); } finally {
    btn.disabled = false;
    schedulePaint();
  }
}

function button(label, { cls = '', act = '' } = {}) {
  return h('button', { class: 'btn btn-small' + (cls ? ' ' + cls : ''), type: 'button', data: act ? { act } : null, text: label });
}

function numField(label, { value = 0, max = 1440 } = {}) {
  const input = h('input', { class: 'input rc-num', type: 'number', inputmode: 'numeric', min: 0, max, step: 1, value });
  return { input, wrap: h('label', { class: 'rc-field' }, [h('span', { class: 'rc-field-label', text: label }), input]) };
}

function slider(label, { value = 50, step = 5, min = 0 } = {}) {
  const input = h('input', { class: 'rc-range', type: 'range', min, max: 100, step, value });
  const out = h('span', { class: 'rc-range-val', text: value + '%' });
  const sync = () => setText(out, input.value + '%');
  input.addEventListener('input', () => { input.dataset.touched = String(Date.now()); sync(); });
  const set = (v) => { input.value = String(v); sync(); };
  /** Show the tablet's own value — unless the parent is holding, or just moved, the slider. */
  const follow = (v) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return;
    if (document.activeElement === input) return;
    if (Date.now() - (Number(input.dataset.touched) || 0) < FOLLOW_HOLD_MS) return;
    const snapped = String(Math.max(min, Math.min(100, Math.round(v / step) * step)));
    if (input.value !== snapped) set(snapped);
  };
  return { input, set, follow, wrap: h('label', { class: 'rc-field rc-field-range' }, [h('span', { class: 'rc-field-label', text: label }), input, out]) };
}

function checkRow(label) {
  const input = h('input', { type: 'checkbox' });
  input.addEventListener('change', () => { input.dataset.touched = String(Date.now()); });
  const follow = (v) => {
    if (typeof v !== 'boolean' || document.activeElement === input) return;
    if (Date.now() - (Number(input.dataset.touched) || 0) < FOLLOW_HOLD_MS) return;
    if (input.checked !== v) input.checked = v;
  };
  return { input, follow, wrap: h('label', { class: 'switch-row rc-switch' }, [input, h('span', { text: label })]) };
}

function section(title, kids) {
  return h('details', { class: 'rc-sec' }, [h('summary', { text: title }), h('div', { class: 'rc-sec-body' }, kids)]);
}

/* ---------------- sending ---------------- */

/** A momentary command. The line under the card's buttons follows it: sent → done. */
async function sendCmd(c, type, value) {
  const label = COMMANDS[type].label;
  c.lastCmd = null;
  c.note = { text: label + ' — שולח…', kind: '' };
  paint();
  const e = await remote();
  const r = e ? await e.send(c.id, type, value) : { ok: false, error: 'idle' };
  c.lastCmd = r && r.cmdId ? r.cmdId : null;
  // a request that never became an entry (the feature is off, a refused value) has no
  // "sent" line to follow — its reason is said here instead
  c.note = c.lastCmd ? null : { text: `${label} — לא נשלח: ${sendErrorText(r && r.error)}`, kind: 'err' };
  return !!c.lastCmd;
}

/** A desired state (lock, containment, dimming). */
async function sendWant(c, name, value) {
  c.wantErr[name] = null;
  const e = await remote();
  const r = e ? await e.setWant(c.id, name, value) : { ok: false, error: 'idle' };
  if (!r || r.ok !== true) c.wantErr[name] = sendErrorText(r && r.error);
}

function wantLine(c, e, name) {
  if (c.wantErr[name]) return { text: 'לא נשלח — ' + c.wantErr[name], kind: 'err' };
  return wantText(e.wantInfo(c.id, name));
}

function cmdBtn(c, type, label, valueFn = null, { cls = '', confirm = null, onSent = null } = {}) {
  const b = button(label, { cls, act: type });
  b.addEventListener('click', () => run(b, async () => {
    const value = valueFn ? valueFn() : undefined;
    if (value === null) return; // the form itself said what is missing
    if (confirm && !(await confirmKid(confirm(c)))) return;
    // `onSent` only when the request really left: a refused one keeps the form as it was,
    // so the parent can try again without retyping
    if ((await sendCmd(c, type, value)) && onSent) onSent();
  }));
  return b;
}

function wantBtn(c, name, label, valueFn, { cls = '', act = '' } = {}) {
  const b = button(label, { cls, act: act || 'want-' + name });
  b.addEventListener('click', () => run(b, async () => {
    const value = valueFn();
    if (value === null) return;
    await sendWant(c, name, value);
  }));
  return b;
}

/* ---------------- a device card ---------------- */

function makeCard(id) {
  const c = { id, role: null, online: false, lastCmd: null, note: null, wantErr: {}, profileId: null, folder: null, name: '', mediaFile: null, w: {} };
  c.dot = h('span', { class: 'rc-dot', 'aria-hidden': 'true' });
  c.nameEl = h('span', { class: 'rc-dev-name', dir: 'auto' });
  c.summary = h('span', { class: 'rc-dev-summary', dir: 'auto' });
  c.badge = h('span', { class: 'rc-row-badge' });
  c.state = h('span', { class: 'rc-row-state' });
  // THE ROW: all that is seen of a device until it is chosen. Its controls are c.root, under the list.
  c.row = h('button', { class: 'rc-row', type: 'button', 'aria-expanded': 'false', data: { dev: id, act: 'dev-row' } }, [
    c.dot, h('span', { class: 'rc-row-main' }, [c.nameEl, c.summary, c.badge]), c.state,
    h('span', { class: 'rc-row-chev', 'aria-hidden': 'true', text: '‹' })
  ]);
  c.row.addEventListener('click', () => toggleOpen(id));
  c.title = h('span', { class: 'rc-dev-name', dir: 'auto' });
  c.model = h('span', { class: 'rc-dev-model', dir: 'auto' });
  c.chips = h('div', { class: 'rc-chips' });
  c.controls = h('div', { class: 'rc-controls' });
  // HIDDEN, NEVER REBUILT: a closed device keeps the recording chosen in it and whatever was typed in it
  c.root = h('section', { class: 'rc-dev hidden', data: { dev: id } }, [
    h('header', { class: 'rc-dev-head' }, [c.title, c.model]), c.chips, c.controls
  ]);
  return c;
}

/** A press on a row: that device's controls open and any other device's close; a press on the open one closes it. */
function toggleOpen(id) {
  openChosen = true;
  openId = openId === id ? null : id;
  applyOpen();
}

/** ONE device's controls are on screen at most. Closing only hides. */
function applyOpen() {
  for (const c of cards.values()) {
    const open = c.id === openId;
    showIf(c.root, open);
    c.row.classList.toggle('rc-row-open', open);
    if (c.row.getAttribute('aria-expanded') !== String(open)) c.row.setAttribute('aria-expanded', String(open));
  }
  if (els && els.devPick) showIf(els.devPick, openId === null && cards.size > 1);
}

/** The word at the row's end follows the connection; the row itself stays where it is. */
function paintRowState(c, online) {
  const st = deviceRowState({ role: c.role, online });
  setText(c.state, st.word);
  const cls = 'rc-row-state rc-row-state-' + st.kind;
  if (c.state.className !== cls) c.state.className = cls;
  c.row.classList.toggle('rc-row-off', st.kind === 'off');
  setText(c.badge, c.mediaFile ? RECORDING_WAITS : '');
}

/** A device leaves the tab: its row, its controls, and the choice of it. */
function dropCard(c) {
  c.row.remove();
  c.root.remove();
  if (openId === c.id) openId = null;
}

function forgetBtn(c) {
  const b = button('🗑 הסרה מהרשימה', { cls: 'btn-danger', act: 'forget' });
  b.addEventListener('click', () => run(b, async () => {
    const ok = await confirmKid({
      emoji: '🗑', title: 'להסיר את המכשיר מהרשימה?',
      text: `"${c.name}" יוסר מהרשימה. אם האפליקציה עדיין מותקנת בו ומחוברת לחשבון של המשפחה, הוא יחזור בפעם הבאה שיפתחו אותה.`,
      ok: 'הסרה', cancel: 'ביטול', danger: true
    });
    if (!ok) return;
    const e = await remote();
    const r = e ? await e.forget(c.id) : { ok: false };
    toast(r && r.ok ? 'המכשיר הוסר מהרשימה' : 'ההסרה נכשלה — בדקו את החיבור ונסו שוב', r && r.ok ? 'ok' : 'err');
  }));
  return b;
}

/**
 * "Play a video" searches THIS device's copy of the library of the profile that is open on
 * the TABLET — profile ids are the family's, and the Drive backup carries every library.
 * READ-ONLY ON PURPOSE: a profile this device never opened has no sources record, and the
 * app's own way to get one MINTS a provisional scope (the v1.0.81 rule) — a search box must
 * never write. Such a profile is searched in its personal scope alone.
 * The index is kept per (profile, write generation): `loadMergeIndex` costs ~0.5s on a full
 * library and this runs per keystroke. Only { key, title } leaves here — the tablet looks
 * the key up in ITS OWN library and applies its own rules (a wrapped gift, a folder lock).
 */
async function searchLibrary(profileId, query, limit) {
  if (typeof profileId !== 'string' || !profileId) return [];
  const seq = db.dataVersion();
  if (!pickIndex || pickIndex.pid !== profileId || pickIndex.seq !== seq) {
    const scopes = [];
    try {
      const src = await db.getSources(profileId);
      if (src && typeof src.libraryId === 'string' && src.libraryId) scopes.push(src.libraryId);
    } catch { /* the personal scope alone */ }
    scopes.push(db.profScope(profileId));
    const videos = [];
    for (const s of scopes) {
      try {
        for (const rec of (await db.loadMergeIndex(s)).values()) if (rec.state === 'live') videos.push(rec);
      } catch { /* an unreadable scope is an empty one */ }
    }
    pickIndex = { pid: profileId, seq, videos };
  }
  return rankItems(query, pickIndex.videos, { minLength: 2, limit }).map(({ item }) => ({ key: item.key, title: item.title || '' }));
}

function pickRow(c, r) {
  const b = h('button', { class: 'rc-pick', type: 'button', data: { key: r.key }, text: '▶ ' + (r.title || 'סרטון') });
  b.addEventListener('click', () => run(b, () => sendCmd(c, 'play', { key: r.key })));
  return b;
}

function playSection(c) {
  const w = c.w;
  w.pickInput = h('input', {
    class: 'input', type: 'search', maxlength: 60, autocomplete: 'off', placeholder: 'שם של סרטון', 'aria-label': 'חיפוש סרטון לניגון'
  });
  w.pickMsg = h('p', { class: 'hint rc-pick-msg' });
  w.pickList = h('div', { class: 'rc-pick-list' });
  let timer = null;
  let seq = 0;
  const search = async () => {
    const my = ++seq;
    const q = w.pickInput.value.trim();
    if (q.length < 2) { w.pickList.replaceChildren(); setText(w.pickMsg, ''); return; }
    if (!c.profileId) {
      w.pickList.replaceChildren();
      setText(w.pickMsg, 'במכשיר פתוח עכשיו מסך בחירת הפרופיל — אין ספרייה לחפש בה');
      return;
    }
    let rows = [];
    try { rows = await searchLibrary(c.profileId, q, PICK_LIMIT); } catch { rows = []; }
    if (my !== seq) return; // a newer keystroke owns the list
    const list = Array.isArray(rows) ? rows.filter((r) => r && typeof r.key === 'string') : [];
    w.pickList.replaceChildren(...list.map((r) => pickRow(c, r)));
    setText(w.pickMsg, list.length ? '' : 'לא נמצא סרטון בשם הזה בעותק של הספרייה שבמכשיר הזה');
  };
  w.pickInput.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, SEARCH_DEBOUNCE_MS); });
  return section('🎬 ניגון סרטון', [
    h('p', { class: 'hint', text: 'חיפוש בספרייה של הפרופיל שפתוח עכשיו במכשיר. סרטון שעדיין עטוף כמתנה, או שנמצא מחוץ לנעילה שהמכשיר נמצא בה, לא ינוגן.' }),
    w.pickInput, w.pickMsg, w.pickList
  ]);
}

function volumeSection(c) {
  const w = c.w;
  // step 1: the slider FOLLOWS the level the tablet reports (a 15-step stream reads 27%,
  // 33%…), and a coarser step would snap that to another number — pressing "set" without
  // touching the slider would then walk the volume down a notch
  w.vol = slider('עוצמה', { step: 1 });
  return section('🔊 עוצמת שמע', [
    w.vol.wrap,
    h('div', { class: 'row-btns' }, [cmdBtn(c, 'volume', 'קביעת העוצמה', () => ({ pct: Number(w.vol.input.value) }))]),
    h('p', { class: 'hint rc-sub', text: 'קביעה חד-פעמית: אחריה הילד יכול לשנות את העוצמה שוב בכפתורי העוצמה של המכשיר.' })
  ]);
}

/** The call's look on a child's device (v1.3.2, REMOTE_CONTROL.md §14.4a): its filter, or its symbol avatar that replaces the
 *  camera picture. The tablet judges the verb (commandGate: refused under ANY lock); a tablet older than 1.3.2 does not know
 *  the verb and refuses it as an invalid command, which the card says — never a silent success. The tint and the corner
 *  emoji are the child's own choice on the call's look sheet, so they are not sent from here. */
function lookSection(c) {
  const w = c.w;
  // v1.3.2 — the call-effects switch (WANTS.fx). It shows the TABLET'S reported state (fxSwitchView, paintCallEffects);
  // a press turns the box back at once and sends the request, and the box moves only when the tablet reports it.
  w.fxRow = checkRow('אפקטים בשיחות');
  w.fxNote = msgLine();
  w.fxFb = msgLine();
  w.fxRow.input.addEventListener('change', () => {
    const wantOn = w.fxRow.input.checked; // the box showed the request for one moment
    w.fxRow.input.checked = !wantOn;      // back to the tablet's state: it changes only when the tablet reports it
    w.fxRow.input.disabled = true;        // one request at a time (the next paint decides when the box is pressable again)
    sendWant(c, 'fx', { off: !wantOn }).catch(() => {}).finally(() => schedulePaint());
  });
  const filters = Object.keys(CALL_FILTERS).map((id) =>
    cmdBtn(c, 'look', CALL_FILTERS[id].label, () => ({ what: 'filter', id })));
  const avatars = Object.keys(CALL_AVATARS).map((id) =>
    cmdBtn(c, 'look', CALL_AVATARS[id].label, () => ({ what: 'avatar', id })));
  return section('✨ המראה בשיחה', [
    w.fxRow.wrap,
    w.fxNote,
    w.fxFb,
    h('p', { class: 'hint rc-sub', text: 'פילטר לתמונה של הילד, ודמות שמחליפה את התמונה. נשמר במכשיר עד שמשנים.' }),
    h('div', { class: 'row-btns' }, filters),
    h('div', { class: 'row-btns' }, avatars)
  ]);
}

function lockSection(c) {
  const w = c.w;
  w.lockAfter = numField('בעוד כמה דקות לנעול (0 = עכשיו)', { value: 0, max: 720 });
  w.lockFor = numField('לכמה דקות (0 = עד שמשחררים)', { value: 30, max: 1440 });
  w.lockTablet = checkRow('לנעול את כל המכשיר — בלי לצאת לאפליקציות אחרות');
  w.lockFb = msgLine();
  return section('😴 נעילת מנוחה', [
    h('p', { class: 'hint', text: 'מסך מנוחה שמכסה את האפליקציה. כשהנעילה מתוזמנת, הילד רואה ספירה לאחור עד שהיא מתחילה. תמיד אפשר לשחרר אותה גם במכשיר עצמו, עם קוד ההורים.' }),
    w.lockAfter.wrap, w.lockFor.wrap, w.lockTablet.wrap,
    h('p', { class: 'hint rc-sub', text: 'נעילת כל המכשיר נשענת על "הצמדת מסך" של אנדרואיד: הפעלה מחדש של המכשיר משחררת אותה.' }),
    h('div', { class: 'row-btns' }, [
      wantBtn(c, 'lock', '🔒 נעילה', () => ({
        on: true,
        afterMs: minutesToMs(w.lockAfter.input.value, { max: 720 }),
        durationMs: minutesToMs(w.lockFor.input.value, { max: 1440 }),
        tablet: w.lockTablet.input.checked
      }), { cls: 'btn-primary', act: 'lock-on' }),
      wantBtn(c, 'lock', '🔓 שחרור', () => ({ on: false }), { act: 'lock-off' })
    ]),
    w.lockFb
  ]);
}

function containSection(c) {
  const w = c.w;
  w.containFor = numField('לכמה דקות (0 = עד שמשחררים)', { value: 0, max: 1440 });
  w.containFb = msgLine();
  w.containFolder = wantBtn(c, 'contain', '📁 נעילה לתיקייה', () => {
    // said under the buttons, never a press that silently does nothing
    if (!c.folder) { c.wantErr.contain = 'במכשיר לא פתוחה עכשיו תיקייה'; return null; }
    return { mode: 'folder', folderId: c.folder.id, durationMs: minutesToMs(w.containFor.input.value) };
  }, { act: 'contain-folder' });
  // A lock to ONE approved website. The phone names the site by its id from the profile's own
  // list (the same rows the tablet keeps): there is no address field, so no typed URL can reach
  // the tablet. A tablet on an older app is refused in paintSiteLock — it would read the mode as
  // a release and answer "done".
  w.containSiteNote = msgLine();
  w.containSite = h('select', { class: 'input rc-site', 'aria-label': 'האתר שהילד ינעל עליו' });
  w.containSite.addEventListener('focus', () => { refreshSiteChoices(c).catch(() => {}); });
  w.containSiteBtn = wantBtn(c, 'contain', '🌐 נעילה לאתר', () => {
    if (!c.profileId) { c.wantErr.contain = 'במכשיר לא נבחר פרופיל עכשיו'; return null; }
    const siteId = w.containSite.value;
    if (!SITE_ID_RE.test(siteId)) { c.wantErr.contain = 'אין אתר מאושר לנעול עליו — הוסיפו אתר בלשונית מקורות'; return null; }
    return { mode: 'site', siteId, durationMs: minutesToMs(w.containFor.input.value) };
  }, { act: 'contain-site' });
  // the same approved site, locked to the PAGE the child is on when the lock arrives: the TABLET names
  // that page (the phone cannot see it), and a tablet that is not on the site refuses it (v1.3.0)
  w.containPageBtn = wantBtn(c, 'contain', '🌐 נעילה לדף שהילד נמצא בו', () => {
    if (!c.profileId) { c.wantErr.contain = 'במכשיר לא נבחר פרופיל עכשיו'; return null; }
    const siteId = w.containSite.value;
    if (!SITE_ID_RE.test(siteId)) { c.wantErr.contain = 'אין אתר מאושר לנעול עליו — הוסיפו אתר בלשונית מקורות'; return null; }
    return { mode: 'site', siteId, grain: 'page', durationMs: minutesToMs(w.containFor.input.value) };
  }, { act: 'contain-page' });
  return section('🔒 נעילה לאפליקציה, לתיקייה או לאתר', [
    h('p', { class: 'hint', text: 'הילד נשאר בתוך האפליקציה, או רק בתיקייה שפתוחה אצלו עכשיו, ולא יכול לצאת. השחרור — מכאן, או במכשיר עצמו עם קוד ההורים.' }),
    w.containFor.wrap,
    h('p', { class: 'hint', text: 'נעילה לאתר: הילד נשאר באתר מאושר אחד, בכל הדפים שלו. נעילה לדף: הילד נשאר בדף שהוא נמצא בו עכשיו בטאבלט ובדפים שבתוכו, והטאבלט הוא שקובע איזה דף. אם הילד לא באתר הזה כרגע, נעילה לדף לא תיכנס. האתרים לבחירה הם אלה שברשימת המקורות של הפרופיל.' }),
    w.containSite,
    w.containSiteNote,
    h('div', { class: 'row-btns' }, [w.containSiteBtn, w.containPageBtn]),
    h('div', { class: 'row-btns' }, [
      wantBtn(c, 'contain', '🔒 נעילה לאפליקציה', () => ({ mode: 'app', durationMs: minutesToMs(w.containFor.input.value) }), { act: 'contain-app' }),
      w.containFolder,
      wantBtn(c, 'contain', '🔓 שחרור', () => ({ mode: 'off' }), { act: 'contain-off' })
    ]),
    w.containFb
  ]);
}

/** The approved websites of the profile the child's tablet is on, from this phone's own copy. */
async function refreshSiteChoices(c) {
  const sel = c.w.containSite;
  if (!sel) return;
  const pid = c.profileId;
  let rows = [];
  if (pid) {
    try {
      rows = (await db.listSiteEntries(db.profScope(pid)))
        .filter((e) => e && e.kind === 'shortcut')
        .sort((a, b) => (a.order || 0) - (b.order || 0));
    } catch { rows = []; }
  }
  if (c.profileId !== pid) return; // the child's profile changed while this was read
  const keep = sel.value;
  const options = rows.length
    ? rows.map((r) => h('option', { value: r.entryId, text: r.title || r.url || 'אתר' }))
    : [h('option', { value: '', text: pid ? 'אין אתרים מאושרים בפרופיל הזה' : 'במכשיר לא נבחר פרופיל' })];
  sel.replaceChildren(...options);
  if (rows.some((r) => r.entryId === keep)) sel.value = keep;
}

/** A site lock needs a tablet whose app knows the mode. An older one would read it as a release. */
function paintSiteLock(c, d) {
  const w = c.w;
  if (!w.containSiteBtn) return;
  const ok = siteLockSupported(d.rec.app);
  // a PAGE lock needs 1.3.0: an older tablet would read the request as a lock on the whole site
  const pageOk = pageLockSupported(d.rec.app);
  w.containSiteBtn.disabled = !ok;
  w.containPageBtn.disabled = !pageOk;
  w.containSite.disabled = !ok;
  setMsg(w.containSiteNote, !ok ? {
    text: 'נעילה לאתר דורשת שהמכשיר יעודכן לגרסה 1.2.1 לפחות. בגרסה הישנה הנעילה לא הייתה חלה בכלל.',
    kind: 'err'
  } : !pageOk ? {
    text: 'נעילה לדף דורשת שהמכשיר יעודכן לגרסה 1.3.0 לפחות. בגרסה הישנה הנעילה הייתה חלה על כל האתר, לא על הדף.',
    kind: 'err'
  } : null);
}

/** v1.3.2 — the call-effects switch and its lines, from the tablet's own report (fxSwitchView). The request's own line
 *  (sent, waiting, "sent but not confirmed — send again") comes from wantLine, as for every standing request. */
function paintCallEffects(c, d, e) {
  const w = c.w;
  if (!w.fxRow) return;
  const view = fxSwitchView({
    app: d.rec.app,
    online: d.online === true,
    // v1.3.2 (review B5): the tablet's LAST reported state, online or not — an away tablet shows what it reported, and stays disabled
    stat: d.stat,
    pending: wantPending(e.wantInfo(c.id, 'fx'))
  });
  showIf(w.fxRow.wrap, view.show);
  w.fxRow.input.checked = view.checked;
  w.fxRow.input.disabled = view.disabled;
  setMsg(w.fxNote, view.note ? { text: view.note, kind: view.show ? 'warn' : 'err' } : null);
  setMsg(w.fxFb, wantLine(c, e, 'fx'));
}

/* ---------------- the overt peek (v1.3.0) — what a parent sees of a tablet's peek ----------------
 * The tablet decides every start (its switch, the screen, the cover); this tab only asks, and says
 * what the viewer and the tablet report. No capture API is named here: the viewer is handed in. */

/** Per device: start a peek from this phone. The live box above the list shows what follows. */
function peekSection(c) {
  const w = c.w;
  w.peekStatus = msgLine();
  w.peekStart = button('👁 הצצה', { cls: 'btn-primary', act: 'peek-start' });
  w.peekStart.addEventListener('click', () => run(w.peekStart, async () => {
    if (!deps.peek || !deps.peek.viewer) return;
    peekWho = c.name || 'מכשיר';
    const r = await deps.peek.viewer.start(c.id);
    // a refusal that never reached the live box (it shows there once the viewer has started) is said on this card
    const shown = deps.peek.viewer.phase() === 'refused';
    c.peekNote = (r && r.ok === true) || shown ? null : peekRefusalText(r && r.code);
  }));
  return section('👁 הצצה גלויה', [
    h('p', { class: 'hint', text: PEEK_HINT }),
    w.peekStatus,
    h('div', { class: 'row-btns' }, [w.peekStart])
  ]);
}

/** The card's line and start button: what the tablet's own switch says, read from its status. */
function paintPeek(c, d) {
  const w = c.w;
  if (!w || !w.peekStart || !deps.peek) return;
  const stat = d.online ? d.stat : null;
  const offer = peekOffer({ version: d.rec.app, state: stat ? stat.peek : 'off', known: !!stat });
  const phase = deps.peek.viewer ? deps.peek.viewer.phase() : 'idle';
  w.peekStart.disabled = !offer.enabled || PEEK_OPENING.includes(phase);
  setMsg(w.peekStatus, c.peekNote ? { text: c.peekNote, kind: 'err' } : { text: offer.text, kind: '' });
}

/* ---------------- location and screen-off (v1.3.0) — asked from this phone, judged by the tablet ---------------- */

/** Per device: read its location once, or turn its screen off. Both go out through the card's own send path. */
function locateSection(c) {
  const w = c.w;
  w.locNote = msgLine();
  w.locateBtn = cmdBtn(c, 'locate', '📍 איתור מיקום', () => ({ action: 'now' }), { cls: 'btn-primary' });
  w.screenBtn = cmdBtn(c, 'screen', '🌑 כיבוי המסך', () => ({ action: 'off' }));
  return section('📍 מיקום ומסך', [
    h('p', { class: 'hint', text: 'איתור מיקום: המכשיר קורא את המיקום שלו פעם אחת, מציג על המסך הודעה שההורים ביקשו, '
      + 'ושומר את הנקודה בדרייב של המשפחה. הוא עונה רק אם איתור המיקום הופעל בו, עם קוד ההורים. הנקודות מופיעות ב"היסטוריית מיקומים".' }),
    h('p', { class: 'hint rc-sub', text: 'כיבוי המסך: עובד רק אם "מנהל המכשיר" הופעל בטאבלט עצמו.' }),
    w.locNote,
    h('div', { class: 'row-btns' }, [w.locateBtn, w.screenBtn])
  ]);
}

/** The two buttons follow the tablet: an older app cannot do either, and its status says what is switched on there. */
function paintLocate(c, d) {
  const w = c.w;
  if (!w || !w.locateBtn) return;
  const locOk = locateSupported(d.rec.app);
  const scrOk = screenSupported(d.rec.app);
  w.locateBtn.disabled = !locOk;
  w.screenBtn.disabled = !scrOk;
  const stat = d.online ? d.stat : null;
  const lines = [];
  if (!locOk || !scrOk) lines.push('איתור מיקום וכיבוי המסך דורשים שהמכשיר יעודכן לגרסה 1.3.0 לפחות.');
  else if (stat) {
    if (stat.loc !== 'armed') lines.push('איתור המיקום כבוי במכשיר. מפעילים אותו במכשיר עצמו, בלשונית "שליטה מרחוק", עם קוד ההורים.');
    if (stat.admin !== true) lines.push('מנהל המכשיר לא פעיל בו, ולכן כיבוי המסך לא יבוצע.');
  }
  setMsg(w.locNote, lines.length ? { text: lines.join(' '), kind: !locOk || !scrOk ? 'err' : 'warn' } : null);
}

/** The phone's list of points, above the device list. Read when the tab comes on screen and on "רענון". */
function locHistoryBox() {
  const on = !!deps.location && typeof deps.location.history === 'function';
  els.locNote = msgLine();
  els.locSkipped = h('p', { class: 'hint' });
  els.locList = h('ul', { class: 'rc-log' });
  const refresh = button('רענון', { act: 'loc-history' });
  refresh.addEventListener('click', () => run(refresh, () => loadLocHistory()));
  els.locBox = h('div', { class: on ? 'rc-box' : 'rc-box hidden' }, [
    h('h3', { class: 'rc-h', text: 'היסטוריית מיקומים' }),
    h('p', { class: 'hint', text: 'המיקומים שהמכשירים שמרו בדרייב של המשפחה, מהחדש לישן. כל נקודה נשמרת 30 יום.' }),
    els.locNote, els.locSkipped, els.locList,
    h('div', { class: 'row-btns' }, [refresh])
  ]);
  return els.locBox;
}

async function loadLocHistory() {
  if (!els || !els.locBox || !deps.location || typeof deps.location.history !== 'function') return;
  setMsg(els.locNote, { text: 'קוראים את הרשימה מ-Drive…', kind: '' });
  let r = null;
  try { r = await deps.location.history(); } catch { r = null; }
  const view = locationHistoryView(r);
  els.locList.replaceChildren(...view.rows.map((row) => h('li', { dir: 'auto' }, [
    h('span', { text: row.text }),
    row.href ? mapLink(row.href) : null
  ])));
  setMsg(els.locNote, view.note);
  setText(els.locSkipped, view.skipped);
}

/** A point's map link: opened by the app (deps.location.open — the native opener, https only), never by the page itself. */
function mapLink(url) {
  const a = h('a', { href: url, text: ' · מפה' });
  a.addEventListener('click', (ev) => {
    ev.preventDefault();
    try {
      if (deps.location && typeof deps.location.open === 'function') Promise.resolve(deps.location.open(url)).catch(() => {});
    } catch { /* nothing opens; the page never navigates away */ }
  });
  return a;
}

/* ---------------- THIS device: its location switch and its device admin (v1.3.0) ----------------
 * They sit beside the peek's arming, in the same box, behind the same door: the parent code that
 * opens this tab, and selfOpen (written in paintSelf) — never a second gate of their own. */

function readSelfCalls() {
  try { return !!deps.calls && typeof deps.calls.on === 'function' && deps.calls.on() === true; } catch { return false; }
}

/** The camera and the microphone of THIS device, read again when the tab opens (null = could not be read). */
async function readSelfGrants() {
  if (!deps || !deps.calls || typeof deps.calls.grants !== 'function') return;
  let g = null;
  try { g = await deps.calls.grants(); } catch { g = null; }
  callsGranted = typeof g === 'boolean' ? g : null;
}

/** The notification grant of THIS device, read again when the tab opens (null = could not be read). */
async function readSelfNotify() {
  if (!deps || !deps.notify || typeof deps.notify.granted !== 'function') return;
  let g = null;
  try { g = await deps.notify.granted(); } catch { g = null; }
  notifyGranted = typeof g === 'boolean' ? g : null;
}

/** The switch-on press asks for the notification grant (v1.3.1, plan item 9): once the switch is on, in the same
 *  press, and NOT awaited — a system prompt must not hold the watch back. Its answer lands on the notifications row. */
function askNotifyOnEnable() {
  if (!deps || !deps.notify || typeof deps.notify.request !== 'function') return;
  Promise.resolve()
    .then(() => deps.notify.request())
    .then((r) => { notifyNote = notifyResultText(r); }, () => { notifyNote = notifyResultText(null); })
    .then(() => readSelfNotify())
    .then(schedulePaint, schedulePaint);
}

function readSelfArmed() {
  try { return !!deps.location && typeof deps.location.armed === 'function' && deps.location.armed() === true; } catch { return false; }
}

async function readSelfAdmin() {
  if (!deps.admin || typeof deps.admin.status !== 'function') return;
  let r = null;
  try { r = await deps.admin.status(); } catch { r = null; }
  adminActive = r && typeof r.active === 'boolean' ? r.active : null;
}

function selfDeviceRows() {
  els.selfLocInput = h('input', { type: 'checkbox', data: { act: 'self-loc' } });
  els.selfLocMsg = msgLine();
  els.selfLocInput.addEventListener('change', async () => {
    const input = els.selfLocInput;
    const want = input.checked;
    if (!selfOpen || !deps.location || typeof deps.location.setArmed !== 'function') { input.checked = readSelfArmed(); return; }
    input.disabled = true;
    let now = null;
    try { now = await deps.location.setArmed(want); } catch { now = null; }
    input.disabled = false;
    // the switch answers { armed, refused? } (a bare boolean from an older wiring is read the same way)
    const armed = typeof now === 'boolean' ? now : now && typeof now.armed === 'boolean' ? now.armed : null;
    if (now && typeof now === 'object' && now.refused === 'no-permission') {
      setMsg(els.selfLocMsg, { text: 'לא הופעל: אין הרשאת מיקום במכשיר', kind: 'err' });
      input.checked = false;
      schedulePaint();
      return;
    }
    setMsg(els.selfLocMsg, armed === want ? null : { text: 'השינוי לא נשמר — נסו שוב', kind: 'err' });
    input.checked = readSelfArmed();
    schedulePaint();
  });
  els.selfLoc = h('div', { class: 'hidden' }, [
    h('label', { class: 'switch-row rc-switch' }, [els.selfLocInput, h('span', { text: 'איתור מיקום במכשיר הזה' })]),
    h('p', { class: 'hint rc-sub', text: 'המתג נשמר במכשיר הזה. הוא נבדק בכל בקשה של ההורים, ובכל קריאה של המיקום מוצגת על המסך הודעה.' }),
    els.selfLocMsg
  ]);

  els.selfAdminState = msgLine();
  els.selfAdminBtn = button('הפעלת מנהל המכשיר', { act: 'self-admin' });
  els.selfAdminBtn.addEventListener('click', () => run(els.selfAdminBtn, async () => {
    if (!selfOpen || !deps.admin || typeof deps.admin.request !== 'function') return;
    let r = null;
    try { r = await deps.admin.request(); } catch { r = null; }
    adminNote = r && r.started === true ? null : adminRefusalNote(r);
    await readSelfAdmin();
  }));
  els.selfAdmin = h('div', { class: 'hidden' }, [
    h('p', { class: 'hint', text: 'ההפעלה נעשית בטאבלט עצמו, במסך של המערכת. היא מאפשרת להורים לכבות את המסך של הטאבלט מרחוק.' }),
    els.selfAdminState,
    h('div', { class: 'row-btns' }, [els.selfAdminBtn])
  ]);
  els.selfCallsInput = h('input', { type: 'checkbox', data: { act: 'self-calls' } });
  els.selfCallsMsg = msgLine();
  els.selfCallsInput.addEventListener('change', async () => {
    const input = els.selfCallsInput;
    const want = input.checked;
    if (!selfOpen || !deps.calls || typeof deps.calls.setOn !== 'function') { input.checked = readSelfCalls(); return; }
    input.disabled = true;
    let now = null;
    try { now = await deps.calls.setOn(want); } catch { now = null; }
    input.disabled = false;
    // turning ON asks the camera and the microphone; a refusal leaves the switch OFF, and says why
    const refusedGrants = want === true && now === false;
    setMsg(els.selfCallsMsg, refusedGrants
      ? { text: 'לא הופעל: חסרה הרשאה למצלמה או למיקרופון במכשיר', kind: 'err' }
      : now === want ? null : { text: 'השינוי לא נשמר — נסו שוב', kind: 'err' });
    input.checked = readSelfCalls();
    await readSelfGrants();
    schedulePaint();
  });
  // the grants: calls need the camera and the microphone of THIS device. The switch asks for them when it is
  // turned ON; this row asks again (a press, behind the parent code) when they are still missing.
  els.selfCallsGrantMsg = msgLine();
  els.selfCallsGrantBtn = button('בקשת הרשאות מצלמה ומיקרופון', { act: 'self-calls-grant' });
  els.selfCallsGrantBtn.addEventListener('click', () => run(els.selfCallsGrantBtn, async () => {
    if (!selfOpen || !deps.calls || typeof deps.calls.askGrants !== 'function') return;
    let ok = null;
    try { ok = await deps.calls.askGrants(); } catch { ok = null; }
    callsGrantNote = ok === true
      ? { text: 'ההרשאות ניתנו — השיחות יכולות להתחיל', kind: 'ok' }
      : { text: 'חסרה הרשאה למצלמה או למיקרופון. אפשר לתת אותה בהגדרות האפליקציה במכשיר', kind: 'err' };
    await readSelfGrants();
    schedulePaint();
  }));
  els.selfCalls = h('div', { class: 'hidden' }, [
    h('label', { class: 'switch-row rc-switch' }, [els.selfCallsInput, h('span', { text: 'שיחות וידאו במכשיר הזה' })]),
    h('p', { class: 'hint rc-sub', text: 'פועלות כברירת מחדל. כיבוי המתג מונע שיחות נכנסות ויוצאות מהמכשיר הזה. שיחה מתחילה רק אחרי לחיצה על המסך של כל צד.' }),
    els.selfCallsMsg,
    els.selfCallsGrantMsg,
    h('div', { class: 'row-btns' }, [els.selfCallsGrantBtn])
  ]);
  // 🔔 notifications: what lets the phone wake this tablet. The system prompt opens ONLY on a press.
  els.selfNotifyMsg = msgLine();
  els.selfNotifyBtn = button('בקש הרשאת התראות', { act: 'self-notify' });
  els.selfNotifyBtn.addEventListener('click', () => run(els.selfNotifyBtn, async () => {
    if (!selfOpen || !deps.notify || typeof deps.notify.request !== 'function') return;
    let r = null;
    try { r = await deps.notify.request(); } catch { r = null; }
    notifyNote = notifyResultText(r);
    await readSelfNotify();
    schedulePaint();
  }));
  els.selfNotify = h('div', { class: 'hidden' }, [
    h('h4', { class: 'rc-field-label', text: '🔔 התראות' }),
    h('p', { class: 'hint', text: 'ההתראה מאפשרת להעיר את הטאבלט מהטלפון (Android 13 ומעלה)' }),
    els.selfNotifyMsg,
    h('div', { class: 'row-btns' }, [els.selfNotifyBtn])
  ]);
  return [els.selfLoc, els.selfCalls, els.selfNotify, els.selfAdmin];
}

function paintSelfDevice() {
  if (!els || !els.selfLoc) return;
  const locOn = selfOpen && !!deps.location && typeof deps.location.armed === 'function';
  showIf(els.selfLoc, locOn);
  if (locOn && document.activeElement !== els.selfLocInput && !els.selfLocInput.disabled) {
    const armed = readSelfArmed();
    if (els.selfLocInput.checked !== armed) els.selfLocInput.checked = armed;
  }
  const callsRow = selfOpen && !!deps.calls && typeof deps.calls.on === 'function';
  showIf(els.selfCalls, callsRow);
  if (callsRow && document.activeElement !== els.selfCallsInput && !els.selfCallsInput.disabled) {
    const on = readSelfCalls();
    if (els.selfCallsInput.checked !== on) els.selfCallsInput.checked = on;
  }
  // the grant row: the request is offered while the grants are missing (or not read yet), and says what the system holds
  if (callsRow) {
    showIf(els.selfCallsGrantBtn, callsGranted !== true);
    const held = callsGranted === true ? { text: 'ההרשאות ניתנו ✓', kind: 'ok' }
      : callsGranted === false ? { text: 'חסרה הרשאה למצלמה או למיקרופון — השיחות לא יצלצלו עד שתינתן', kind: 'err' } : null;
    setMsg(els.selfCallsGrantMsg, callsGrantNote || held);
  }
  // the notifications row is drawn behind the gate even without deps.notify: then it says it is not available
  showIf(els.selfNotify, selfOpen);
  const notifyOk = !!deps.notify && typeof deps.notify.request === 'function';
  if (!notifyOk) els.selfNotifyBtn.disabled = true; // with deps.notify, run() alone owns the button while a request is open
  // the grant as it stands decides the line; the request is offered while it is missing (a held grant needs no press)
  showIf(els.selfNotifyBtn, notifyGranted !== true);
  setMsg(els.selfNotifyMsg, !notifyOk ? { text: NOTIFY_MISSING, kind: '' } : notifyRowText(notifyGranted, notifyNote));
  const adminOn = selfOpen && !!deps.admin && typeof deps.admin.status === 'function';
  showIf(els.selfAdmin, adminOn);
  if (!adminOn) return;
  setMsg(els.selfAdminState, adminNote || { text: adminStatusText(adminActive), kind: adminActive === true ? 'ok' : '' });
  showIf(els.selfAdminBtn, adminActive !== true);
}

/* ---------------- calls outside the home network (v1.3.0, an experiment) — the FAMILY's switch ---------------- */

/** The switch as this device holds it (app.js reads it from the synced account setting). Total: a missing dependency is OFF. */
function stunOnNow() {
  try { return !!deps.stun && typeof deps.stun.on === 'function' && deps.stun.on() === true; } catch { return false; }
}

/** The save's answer in words: a write that did not go through is said, and the switch keeps showing what the device holds. */
function stunSaveText(r, want) {
  if (r && r.ok === true) {
    return { text: want ? 'נשמר: שיחות מחוץ לבית דולקות במשפחה' : 'נשמר: שיחות מחוץ לבית כבויות במשפחה', kind: 'ok' };
  }
  return { text: 'לא נשמר. נסו שוב', kind: 'err' };
}

/** The switch shows what this device holds. A repaint never writes it, and never takes a focused switch away. */
function paintStun() {
  if (!els || !els.stunInput || !deps.stun) return;
  const on = stunOnNow();
  if (document.activeElement !== els.stunInput && els.stunInput.checked !== on) els.stunInput.checked = on;
  setMsg(els.stunStatus, { text: on ? 'דולק במשפחה' : 'כבוי במשפחה', kind: '' });
}

/** Each visit reads the family's value again (another device may have changed it), then paints it. */
async function refreshStun() {
  if (!els || !els.stunInput || !deps.stun || typeof deps.stun.refresh !== 'function') return;
  try { await deps.stun.refresh(); } catch { /* the switch shows what it holds */ }
  schedulePaint();
}

function stunBox() {
  els.stunStatus = msgLine();
  els.stunMsg = msgLine();
  els.stunInput = h('input', { type: 'checkbox', data: { act: 'stun' } });
  els.stunInput.addEventListener('change', async () => {
    const input = els.stunInput;
    if (!deps.stun || typeof deps.stun.setOn !== 'function') { input.checked = stunOnNow(); return; }
    const want = input.checked === true;
    input.disabled = true;
    let r = null;
    try { r = await deps.stun.setOn(want); } catch { r = null; }
    input.disabled = false;
    setMsg(els.stunMsg, stunSaveText(r, want));
    paintStun();
  });
  return h('div', { class: deps.stun ? 'rc-box' : 'rc-box hidden' }, [
    section('📞 שיחות מחוץ לבית (ניסוי)', [
      h('p', { class: 'hint', text: 'כשהמתג דולק, כל מכשירי המשפחה מבקשים מכתובת ציבורית אחת של Cloudflare (STUN) את כתובתם החיצונית, '
        + 'וכך שיחות וידאו יכולות להתחבר גם מחוץ לרשת הביתית. התמונה והקול עוברים ישירות בין המכשירים ולא דרך שרת. '
        + 'הכתובת הציבורית של כל מכשיר נחשפת לשרת STUN ולמכשיר שמתקשר איתו. אם הרשת חוסמת חיבור ישיר, השיחה לא תתחבר. '
        + 'ברירת מחדל: כבוי. השינוי נכנס לתוקף בשיחה הבאה.' }),
      h('label', { class: 'switch-row rc-switch' }, [els.stunInput, h('span', { text: 'שיחות מחוץ לבית' })]),
      els.stunStatus, els.stunMsg
    ])
  ]);
}

/* ---------------- the wake relay (v1.3.0) — this phone's settings, the secret never shown ---------------- */

function wakeBox() {
  els.wakeStatus = msgLine();
  els.wakeUrl = h('input', {
    class: 'input rc-url', type: 'url', dir: 'ltr', inputmode: 'url', autocomplete: 'off', spellcheck: 'false',
    placeholder: 'https://script.google.com/macros/s/…/exec', 'aria-label': 'כתובת הממסר'
  });
  els.wakeUrl.addEventListener('input', () => { els.wakeUrl.dataset.dirty = '1'; });
  els.wakeSecret = h('input', {
    class: 'input', type: 'password', dir: 'ltr', autocomplete: 'off', spellcheck: 'false', maxlength: 32,
    'aria-label': 'הסוד של הממסר (32 תווים)'
  });
  els.wakeMsg = msgLine();
  // A new secret is MADE here, never invented by a person. It is shown once, to be copied into the
  // relay's Script Properties; it is saved only by the save button below.
  els.wakeFresh = h('input', {
    class: 'input hidden', type: 'text', dir: 'ltr', readonly: true, autocomplete: 'off', spellcheck: 'false',
    style: 'user-select: text; -webkit-user-select: text;', 'aria-label': 'הסוד החדש להעתקה'
  });
  els.wakeFreshHint = h('p', { class: 'hint hidden', text: 'העתיקו את הסוד הזה ל-Apps Script כ-WAKE_SECRET לפני שמירה' });
  const dice = button('🎲 סוד חדש', { act: 'wake-new-secret' });
  dice.addEventListener('click', () => {
    let fresh = null;
    try { fresh = newWakeSecret(crypto.getRandomValues(new Uint8Array(16))); } catch { fresh = null; }
    if (!fresh) { setMsg(els.wakeMsg, { text: 'לא ניתן ליצור סוד במכשיר הזה', kind: 'err' }); return; }
    els.wakeSecret.value = fresh;
    els.wakeFresh.value = fresh;
    showIf(els.wakeFresh, true);
    showIf(els.wakeFreshHint, true);
    setMsg(els.wakeMsg, null);
    try { els.wakeFresh.select(); } catch { /* selecting is a convenience */ }
  });
  const save = button('שמירה', { act: 'wake-save' });
  save.addEventListener('click', () => run(save, async () => {
    if (!deps.wake || typeof deps.wake.save !== 'function') return;
    const url = els.wakeUrl.value.trim();
    const secret = els.wakeSecret.value.trim();
    const no = wakeFormRefusal(url, secret);
    if (no) { setMsg(els.wakeMsg, no); return; }
    let r = null;
    try { r = await deps.wake.save(url, secret); } catch { r = null; }
    setMsg(els.wakeMsg, wakeSaveText(r));
    if (r && r.ok === true) { els.wakeSecret.value = ''; els.wakeUrl.dataset.dirty = ''; hideFreshSecret(); }
    await paintWake();
  }));
  els.wakeBox = h('div', { class: deps.wake ? 'rc-box' : 'rc-box hidden' }, [
    section('🔔 הקפצה כשהאפליקציה סגורה', [
      h('p', { class: 'hint', text: 'כדי שפקודה תגיע גם כשהאפליקציה סגורה במכשיר, הטלפון הזה מבקש הקפצה דרך ממסר של המשפחה '
        + '(Google Apps Script). מדביקים כאן את כתובת הממסר ואת הסוד בן 32 התווים שהוגדר בו. הסוד נשמר בגיבוי של המשפחה ולא מוצג כאן.' }),
      els.wakeStatus, els.wakeUrl, els.wakeSecret, els.wakeFresh, els.wakeFreshHint,
      h('div', { class: 'row-btns' }, [dice, save]), els.wakeMsg
    ])
  ]);
  return els.wakeBox;
}

/** d.wake.settings() may answer a value or a Promise: always awaited, and a failure reads as "not set up". */
async function readWake() {
  try { return deps.wake && typeof deps.wake.settings === 'function' ? await deps.wake.settings() : null; } catch { return null; }
}

let wakeSeq = 0; // the newest read owns the status line

/** The status line only: it says whether the relay is set up, never what it holds. */
async function paintWake() {
  if (!els || !els.wakeStatus || !deps.wake) return;
  const my = ++wakeSeq;
  const s = await readWake();
  if (my !== wakeSeq || !els || !els.wakeStatus) return;
  setMsg(els.wakeStatus, { text: wakeStatusText(s), kind: '' });
}

/** With each visit the address field shows what is stored, unless something was typed into it; the secret field stays empty. */
async function loadWakeForm() {
  if (!els || !els.wakeUrl || !deps.wake) return;
  const s = await readWake();
  if (!els || !els.wakeUrl) return;
  if (document.activeElement !== els.wakeUrl && els.wakeUrl.dataset.dirty !== '1') {
    els.wakeUrl.value = s && typeof s.url === 'string' ? s.url : '';
  }
  await paintWake();
}

/** Leaving the tab: a secret typed and not saved does not wait in the field, and the answer leaves with the visit. */
function clearWakeForm() {
  if (!els || !els.wakeSecret) return;
  els.wakeSecret.value = '';
  hideFreshSecret();
  setMsg(els.wakeMsg, null);
}

/** The made secret is shown once: it leaves the screen after a save and with the visit. */
function hideFreshSecret() {
  if (!els || !els.wakeFresh) return;
  els.wakeFresh.value = '';
  showIf(els.wakeFresh, false);
  showIf(els.wakeFreshHint, false);
}

/** The live box, above the device list: whichever peek this phone is viewing. It is shown in every
 *  phase but idle — a refusal too, so the parent reads why nothing started. */
function peekLiveBox() {
  els.peekWho = h('p', { class: 'hint rc-peek-who' });
  els.peekPhase = msgLine();
  // the clip's wait: the entry line when the tablet accepts, then the outcome (peekwait.js)
  els.peekClip = msgLine();
  els.peekVideo = h('video', { class: 'rc-peek-video hidden', autoplay: true, playsinline: true, 'aria-label': 'תצוגה חיה מהטאבלט' });
  els.peekStop = button('⏹ עצירת ההצצה', { cls: 'btn-danger', act: 'peek-stop' });
  els.peekStop.addEventListener('click', () => run(els.peekStop, async () => {
    if (deps.peek && deps.peek.viewer) await deps.peek.viewer.stop();
  }));
  els.peekLive = h('div', { class: 'rc-box hidden' }, [
    h('h3', { class: 'rc-h', text: 'הצצה חיה' }), els.peekWho, els.peekVideo, els.peekPhase, els.peekClip,
    h('div', { class: 'row-btns' }, [els.peekStop])
  ]);
  return els.peekLive;
}

/** The live box follows the viewer: its phase in words, the picture while it is live, and stop
 *  while a peek runs. The viewer's own changes come in through remotePanelRefresh. */
function paintLive() {
  if (!els || !els.peekLive || !deps.peek || !deps.peek.viewer) return;
  const phase = deps.peek.viewer.phase();
  const on = phase !== 'idle';
  showIf(els.peekLive, on);
  if (!on) { if (els.peekVideo.srcObject) els.peekVideo.srcObject = null; return; }
  setText(els.peekWho, peekWho ? 'במכשיר: ' + peekWho : '');
  const why = typeof deps.peek.viewer.reason === 'function' ? deps.peek.viewer.reason() : null;
  setMsg(els.peekPhase, { text: peekPhaseText(phase, why), kind: phase === 'refused' ? 'err' : '' });
  // the clip's wait (peekwait.js): the entry line, then its outcome; a clip that failed or never came is said as an error
  const wait = typeof deps.peek.wait === 'function' ? deps.peek.wait() : null;
  const waitKind = wait && typeof wait.kind === 'string' ? wait.kind : '';
  const waitLine = peekWaitText(waitKind);
  setMsg(els.peekClip, { text: waitLine, kind: waitKind === 'failed' || waitKind === 'expired' ? 'err' : '' });
  showIf(els.peekClip, waitLine !== '');
  showIf(els.peekVideo, phase === 'live');
  showIf(els.peekStop, PEEK_RUNNING.includes(phase));
}

/** The viewer's picture, bound at mount: the stream while it is live, nothing once the peek ends. */
function setLivePicture(stream) {
  if (!els || !els.peekVideo) return;
  els.peekVideo.srcObject = stream || null;
  if (stream) els.peekVideo.play().catch(() => { /* a stricter device waits for the parent's tap */ });
}

/** This device's own switch, for a CHILD's device only. It sits in the parent tab, behind the parent
 *  code, so a child cannot reach it: arming is the parent's act, made on the tablet itself. */
function peekArmRow() {
  els.selfPeekState = msgLine();
  els.selfPeekBtn = button('', { cls: 'btn-primary', act: 'self-peek' });
  els.selfPeekBtn.addEventListener('click', () => run(els.selfPeekBtn, async () => {
    if (!deps.peek || !deps.peek.self) return;
    const on = deps.peek.self.state() !== 'off';
    const r = on ? await deps.peek.self.disarm() : await deps.peek.self.arm();
    setMsg(els.selfPeekState, { text: peekArmText(r), kind: r && r.ok === true ? '' : 'err' });
  }));
  els.selfPeek = h('div', { class: 'rc-peek-arm hidden' }, [
    h('p', { class: 'hint', text: 'אישור ההצצה כאן מאפשר להורים להתחיל הצצה מהטלפון שלהם. המערכת תבקש הרשאה למצלמה ולמיקרופון, '
      + 'ובכל הצצה הילד יראה הודעה על המסך ושמע צליל. האישור נשמר במכשיר הזה: לא צריך לאשר אותו שוב אחרי הפעלה מחדש, עד שמכבים אותו כאן, או עד שמכבים את השליטה מרחוק או מחליפים את מפתח המשפחה.' }),
    els.selfPeekState,
    h('div', { class: 'row-btns' }, [els.selfPeekBtn])
  ]);
  return els.selfPeek;
}

function paintSelfPeek(parent) {
  if (!els || !els.selfPeek) return;
  const on = !!deps.peek && !!deps.peek.self && !parent;
  showIf(els.selfPeek, on);
  if (!on) return;
  const state = deps.peek.self.state();
  setText(els.selfPeekBtn, state === 'off' ? 'אישור הצצה במכשיר הזה' : 'ביטול האישור');
  setMsg(els.selfPeekState, { text: peekSelfText(state, deps.peek.self.why()), kind: '' });
}

/** The clips the family's Drive keeps for 30 days: listed here, played only here. */
function clipsBox() {
  els.clipsNote = msgLine();
  els.clipsList = h('div', { class: 'rc-clips' });
  els.clipsPlayer = h('video', { class: 'rc-peek-video hidden', controls: true, playsinline: true, 'aria-label': 'הצצה שמורה' });
  const refresh = button('רענון הרשימה', { act: 'peek-clips' });
  refresh.addEventListener('click', () => run(refresh, () => loadPeekClips()));
  const close = button('סגירת ההצצה', { act: 'peek-clip-close' });
  close.addEventListener('click', () => closePeekClip());
  els.clipsBox = h('div', { class: deps.peek ? 'rc-box' : 'rc-box hidden' }, [
    h('h3', { class: 'rc-h', text: 'הצצות שמורות' }),
    h('p', { class: 'hint', text: 'הצצה נשמרת מוצפנת ב-Drive של המשפחה ל-30 יום, ואז נמחקת. אפשר להשמיע אותה רק מהטלפונים של ההורים.' }),
    els.clipsNote, els.clipsList, els.clipsPlayer,
    h('div', { class: 'row-btns' }, [refresh, close])
  ]);
  return els.clipsBox;
}

/** The list is read when the tab comes on screen, and again on the refresh button. */
async function loadPeekClips() {
  if (!els || !els.clipsBox || !deps.peek || typeof deps.peek.clips !== 'function') return;
  setMsg(els.clipsNote, { text: 'קוראים את הרשימה מ-Drive…', kind: '' });
  const list = await deps.peek.clips();
  if (list === null) {
    els.clipsList.replaceChildren();
    setMsg(els.clipsNote, { text: 'לא ניתן לקרוא את הרשימה עכשיו. נסו שוב בעוד רגע', kind: 'err' });
    return;
  }
  setMsg(els.clipsNote, list.length ? null : { text: 'אין הצצות שמורות', kind: '' });
  els.clipsList.replaceChildren(...list.map(clipRow));
}

function clipRow(clip) {
  const play = button('▶ הפעלה', { act: 'peek-clip-play' });
  play.addEventListener('click', () => run(play, () => playPeekClip(clip)));
  return h('div', { class: 'rc-clip' }, [h('span', { class: 'rc-clip-line', text: peekClipLine(clip) }), play]);
}

async function playPeekClip(clip) {
  if (!deps.peek || typeof deps.peek.openClip !== 'function') return;
  const r = await deps.peek.openClip(clip);
  if (!r || r.ok !== true || !r.url) { setMsg(els.clipsNote, { text: peekClipErrorText(r && r.code), kind: 'err' }); return; }
  closePeekClip();
  setMsg(els.clipsNote, null);
  peekUrl = r.url;
  els.clipsPlayer.src = r.url;
  showIf(els.clipsPlayer, true);
  els.clipsPlayer.play().catch(() => { /* the parent's own tap starts it */ });
}

/** The clip on screen leaves: its playback stops and its playable address is given back. */
function closePeekClip() {
  if (peekUrl) {
    try { URL.revokeObjectURL(peekUrl); } catch { /* already given back */ }
    peekUrl = null;
  }
  if (!els || !els.clipsPlayer) return;
  try { els.clipsPlayer.pause(); } catch { /* not playing */ }
  els.clipsPlayer.removeAttribute('src');
  els.clipsPlayer.load();
  showIf(els.clipsPlayer, false);
}

function messageSection(c) {
  const w = c.w;
  w.sayText = h('textarea', { class: 'input rc-say', rows: 3, maxlength: 300, placeholder: 'למשל: עוד חמש דקות אוכלים 🍽️', 'aria-label': 'הודעה לילד' });
  w.saySpeak = checkRow('להקריא את ההודעה בקול');
  w.sayErr = msgLine();
  return section('💬 הודעה לילד', [
    h('p', { class: 'hint', text: 'ההודעה קופצת על כל המסך של המכשיר, והסרטון מושהה עד שהילד מאשר שקרא.' }),
    w.sayText, w.saySpeak.wrap,
    h('div', { class: 'row-btns' }, [
      cmdBtn(c, 'say', 'שליחת ההודעה', () => {
        const text = w.sayText.value.trim();
        setMsg(w.sayErr, text ? null : { text: 'כתבו קודם הודעה', kind: 'err' });
        return text ? { text, speak: w.saySpeak.input.checked } : null;
      }, { cls: 'btn-primary', onSent: () => { w.sayText.value = ''; } })
    ]),
    w.sayErr
  ]);
}

/**
 * A RECORDED message. The file comes from the phone's own camera app or its file picker
 * (deps.media.pick — a view opens neither), goes to the family's Drive (deps.media.upload)
 * and only its Drive id travels to the tablet, as a sealed `media` command.
 */
function mediaSection(c) {
  const w = c.w;
  w.mediaAuto = checkRow('לנגן מיד, בלי לחכות שהילד ילחץ');
  w.mediaMsg = msgLine();
  const pick = (label, source) => {
    const b = button(label, { act: 'media-' + source });
    // not run(): a picker that is cancelled never answers, and its button must not sleep for ever
    b.addEventListener('click', async () => {
      let file = null;
      try { file = await deps.media.pick(source); } catch { file = null; }
      if (!file) return;
      c.mediaFile = file;
      setMsg(w.mediaMsg, mediaChosenText(file));
      schedulePaint();   // the row says that a recording waits in this device
    });
    return b;
  };
  const send = button('שליחת ההקלטה', { cls: 'btn-primary', act: 'media' });
  send.addEventListener('click', () => run(send, async () => {
    const file = c.mediaFile;
    // BEFORE anything is uploaded: a recording does not travel to Drive for a tablet that
    // is not there to show it
    const no = mediaSendRefusal({ file, online: c.online });
    if (no) { setMsg(w.mediaMsg, { text: mediaErrorText(no), kind: 'err' }); return; }
    setMsg(w.mediaMsg, { text: 'מעלה ל-Drive… זה יכול לקחת דקה', kind: '' });
    const up = await deps.media.upload(file);
    if (!up || up.ok !== true) { setMsg(w.mediaMsg, { text: mediaErrorText(up && up.error), kind: 'err' }); return; }
    // recordings older than a day leave the family's Drive now — measured from the moment
    // Drive stamped on this upload, not waited for, and it never throws
    deps.media.sweep(up.at);
    const sent = await sendCmd(c, 'media', { file: up.id, auto: w.mediaAuto.input.checked });
    // sent: it leaves. Not sent: the line under the buttons says why, and it stays chosen.
    // A recording chosen WHILE this one was on its way is the chosen one either way.
    c.mediaFile = mediaKeptAfterSend({ sent, sentFile: file, chosen: c.mediaFile });
    setMsg(w.mediaMsg, c.mediaFile ? mediaChosenText(c.mediaFile) : null);
    schedulePaint();
  }));
  return section('🎥 הודעה מוקלטת', [
    h('p', { class: 'hint', text: MEDIA_HINT }),
    h('div', { class: 'row-btns' }, [pick('🎥 צילום סרטון', 'camera'), pick('📂 בחירת קובץ', 'file')]),
    w.mediaMsg, w.mediaAuto.wrap,
    h('div', { class: 'row-btns' }, [send])
  ]);
}

function moreSection(c) {
  const w = c.w;
  w.profile = h('select', { class: 'input rc-select', 'aria-label': 'פרופיל' });
  // from the first choice on, the list stays where the parent put it (syncProfiles)
  w.profile.addEventListener('change', () => { w.profile.dataset.picked = '1'; });
  // the slider cannot even point below the floor the tablet applies
  w.dim = slider('בהירות', { value: 100, min: DIM_MIN_PCT });
  w.dimFb = msgLine();
  w.rename = h('input', { class: 'input', type: 'text', maxlength: 40, placeholder: 'שם חדש למכשיר', 'aria-label': 'שם חדש למכשיר' });
  w.moreErr = msgLine();
  return section('⚙️ עוד פעולות', [
    h('div', { class: 'row-btns' }, [
      cmdBtn(c, 'ring', '🔔 איתור המכשיר', () => ({ sec: RING_SEC })),
      cmdBtn(c, 'refresh', '🔄 רענון הספרייה'),
      cmdBtn(c, 'ping', '📶 בדיקת חיבור')
    ]),
    h('p', { class: 'hint rc-sub', text: `איתור: המכשיר מצלצל בקול מלא כ-${RING_SEC} שניות ומציג הודעה גדולה. לחיצה על "מצאנו" במכשיר מפסיקה את הצלצול מיד.` }),
    h('div', { class: 'rc-inline' }, [
      w.profile,
      cmdBtn(c, 'profile', 'החלפת פרופיל', () => {
        // said under the buttons, never a press that silently does nothing
        const id = w.profile.value;
        setMsg(w.moreErr, id ? null : { text: 'אין פרופיל לבחור בו — רשימת הפרופילים במכשיר הזה ריקה', kind: 'err' });
        return id ? { id } : null;
      })
    ]),
    h('p', { class: 'hint rc-sub', text: 'עמעום: מנמיך את בהירות המסך בתוך האפליקציה. 100% = בלי עמעום.' }),
    w.dim.wrap,
    h('div', { class: 'row-btns' }, [
      wantBtn(c, 'dim', 'קביעת הבהירות', () => {
        const pct = Number(w.dim.input.value);
        return { pct: pct >= 100 ? 0 : Math.max(DIM_MIN_PCT, pct) }; // 0 = follow the system; never a black screen
      }, { act: 'dim-set' }),
      wantBtn(c, 'dim', 'ביטול העמעום', () => { w.dim.set(100); return { pct: 0 }; }, { act: 'dim-clear' })
    ]),
    w.dimFb,
    h('div', { class: 'rc-inline' }, [
      w.rename,
      cmdBtn(c, 'rename', 'שינוי השם', () => {
        const name = w.rename.value.trim();
        setMsg(w.moreErr, name ? null : { text: 'כתבו קודם שם', kind: 'err' });
        return name ? { name } : null;
      }, { onSent: () => { w.rename.value = ''; } })
    ]),
    w.moreErr,
    h('div', { class: 'row-btns' }, [
      cmdBtn(c, 'exit', '🚪 סגירת האפליקציה במכשיר', null, {
        cls: 'btn-danger',
        confirm: (card) => ({
          emoji: '🚪', title: 'לסגור את האפליקציה במכשיר?',
          text: `האפליקציה תיסגר ב"${card.name}". כדי לשלוט בו שוב יהיה צריך לפתוח אותה שם.`,
          ok: 'סגירה', cancel: 'ביטול', danger: true
        })
      }),
      forgetBtn(c)
    ])
  ]);
}

function buildControls(c, controlled) {
  c.w = {};
  c.note = null;
  c.peekNote = null;
  c.lastCmd = null;
  c.wantErr = {};
  c.mediaFile = null;
  if (!controlled) { c.controls.replaceChildren(h('div', { class: 'row-btns' }, [forgetBtn(c)])); return; }
  const w = c.w;
  w.offline = h('p', { class: 'hint rc-offline hidden', text: OFFLINE_HINT });
  w.fb = msgLine();
  const quick = h('div', { class: 'row-btns rc-quick' }, [
    cmdBtn(c, 'pause', '⏸ השהיה'), cmdBtn(c, 'resume', '▶ המשך'), cmdBtn(c, 'next', '⏭ הבא'),
    cmdBtn(c, 'stop', '⏹ עצירה'), cmdBtn(c, 'home', '🏠 בית')
  ]);
  c.controls.replaceChildren(
    w.offline, quick, w.fb,
    playSection(c), volumeSection(c), lookSection(c), lockSection(c), containSection(c), messageSection(c), mediaSection(c), peekSection(c), locateSection(c), moreSection(c)
  );
}

function syncChips(box, list) {
  while (box.children.length > list.length) box.lastChild.remove();
  list.forEach((t, i) => {
    let n = box.children[i];
    if (!n) { n = h('span', { class: 'rc-chip', dir: 'auto' }); box.append(n); }
    setText(n, t);
  });
}

function syncProfiles(sel, current) {
  let list = [];
  try { list = typeof deps.profiles === 'function' ? deps.profiles() : []; } catch { list = []; }
  list = (Array.isArray(list) ? list : []).filter((p) => p && typeof p.id === 'string');
  const sig = list.map((p) => p.id + '\u0001' + (p.name || '')).join('\u0002');
  if (sel.dataset.sig !== sig) {
    const keep = sel.value;
    sel.replaceChildren(...list.map((p) => h('option', { value: p.id, text: ((p.emoji || '') + ' ' + (p.name || 'פרופיל')).trim() })));
    sel.dataset.sig = sig;
    if (keep && list.some((p) => p.id === keep)) sel.value = keep;
    else sel.dataset.picked = '';
  }
  // until the parent picks one, the list points at a profile OTHER than the open one
  if (sel.dataset.picked !== '1' && document.activeElement !== sel) {
    const other = list.find((p) => p.id !== current);
    if (other && sel.value !== other.id) sel.value = other.id;
  }
}

/** The "lock to the open folder" button says which folder that is — or that there is none. */
function paintFolderLock(c) {
  setText(c.w.containFolder, c.folder ? `📁 נעילה לתיקייה "${c.folder.title || 'הנוכחית'}"` : '📁 נעילה לתיקייה (אין תיקייה פתוחה)');
  c.w.containFolder.classList.toggle('rc-dim', !c.folder);
}

/**
 * A device missing from a list that is NOT WHOLE YET (the registry is read again after every
 * trip to the background): its card stays, with whatever the parent chose or typed in it,
 * and says only what is known — it is not being heard from. Nothing the tablet said earlier
 * is left on it as if it were news, and nothing is aimed at a folder or a profile it may
 * have left.
 */
function holdCard(c) {
  setText(c.summary, RECONNECTING);
  syncChips(c.chips, []);
  if (c.role !== 'controlled') return;
  if (c.dot.className !== 'rc-dot rc-dot-off') c.dot.className = 'rc-dot rc-dot-off';
  c.online = false;
  c.profileId = null;
  c.folder = null;
  showIf(c.w.offline, true);
  paintFolderLock(c);
  paintRowState(c, false);
}

function updateCard(c, d, e, now) {
  c.name = d.rec.name || 'מכשיר';
  names.set(c.id, c.name);
  const controlled = d.rec.role === 'controlled';
  setText(c.nameEl, c.name);
  setText(c.title, c.name);
  setText(c.model, [d.rec.model, d.rec.app ? 'v' + d.rec.app : ''].filter(Boolean).join(' · '));
  const dot = 'rc-dot ' + (controlled ? (d.online ? 'rc-dot-on' : 'rc-dot-off') : 'rc-dot-parent');
  if (c.dot.className !== dot) c.dot.className = dot;
  setText(c.summary, controlled ? statusSummary(d.stat, now) : 'מכשיר של הורה — לא נשלט מרחוק');
  // a tablet that is not connected told us things that may no longer be true
  syncChips(c.chips, controlled && d.online ? statusChips(d.stat, now) : []);
  if (c.role !== d.rec.role) { c.role = d.rec.role; buildControls(c, controlled); }
  paintRowState(c, d.online === true);
  if (!controlled) return;

  const w = c.w;
  const stat = d.online ? d.stat : null;
  c.profileId = stat && stat.profile ? stat.profile.id : null;
  c.folder = stat && stat.folder && stat.folder.id ? stat.folder : null;
  c.online = d.online === true;
  showIf(w.offline, !c.online);

  let fb = c.note;
  if (!fb && c.lastCmd) {
    const entry = e.sent().find((x) => x.cmdId === c.lastCmd);
    if (entry) {
      const t = sentText(entry);
      fb = { text: `${COMMANDS[entry.type].label} — ${t.text}`, kind: t.kind };
    }
  }
  setMsg(w.fb, fb);
  setMsg(w.lockFb, wantLine(c, e, 'lock'));
  setMsg(w.containFb, wantLine(c, e, 'contain'));
  setMsg(w.dimFb, wantLine(c, e, 'dim'));
  paintSiteLock(c, d);
  paintCallEffects(c, d, e);
  paintPeek(c, d);
  paintLocate(c, d);
  if (c.sitesFor !== c.profileId) { c.sitesFor = c.profileId; refreshSiteChoices(c).catch(() => {}); }

  if (stat) {
    w.vol.follow(stat.vol);
    w.dim.follow(stat.dim > 0 ? stat.dim : 100);
  }
  paintFolderLock(c);
  syncProfiles(w.profile, c.profileId);
}

/* ---------------- the panel's own parts ---------------- */

function paintSetup(s) {
  const phase = s.phase;
  showIf(els.setup, phase === 'unconfigured' || phase === 'nocrypto' || phase === 'off');
  showIf(els.setupUrl, phase === 'unconfigured');
  showIf(els.enable, phase === 'off');
  if (phase === 'unconfigured') {
    setText(els.setupText, 'כדי להפעיל שליטה מרחוק צריך מסד נתונים של Firebase — חינמי, בלי כרטיס אשראי. '
      + 'ההוראות נמצאות בקובץ docs/REMOTE_SETUP.md. אחרי שיצרתם אותו, הדביקו כאן את הכתובת שלו:');
  } else if (phase === 'nocrypto') {
    setText(els.setupText, 'המכשיר הזה לא תומך בהצפנה ששליטה מרחוק דורשת. עדכנו את "Android System WebView" מחנות האפליקציות ונסו שוב.');
  } else if (phase === 'off') {
    setText(els.setupText, 'השליטה מרחוק כבויה. ההפעלה חלה על כל מכשירי המשפחה שמחוברים לאותו חשבון Google; '
      + 'מכשיר שלא רוצים לשלוט בו (הטלפון של ההורים) מסמנים למטה כ"מכשיר של הורה".');
  }
}

function paintSelf(s) {
  const usable = s.phase === 'off' || s.phase === 'ready';
  showIf(els.selfBody, usable);
  const heldText = localHeldText(held);
  showIf(els.selfHeld, !!heldText);
  setText(els.selfHeldText, heldText);
  showIf(els.self, usable || !!heldText);
  selfOpen = false;
  if (!usable) { paintSelfDevice(); return; }
  if (document.activeElement !== els.selfName && els.selfName.dataset.dirty !== '1') {
    const v = s.customName || '';
    if (els.selfName.value !== v) els.selfName.value = v;
  }
  const ph = s.name || '';
  if (els.selfName.getAttribute('placeholder') !== ph) els.selfName.setAttribute('placeholder', ph);
  const parent = s.role === 'parent';
  if (document.activeElement !== els.selfParent && els.selfParent.checked !== parent) els.selfParent.checked = parent;
  paintSelfPeek(parent);
  selfOpen = !parent;
  paintSelfDevice();
}

function paintDevices(e, s) {
  const on = !!e && s.phase === 'ready';
  showIf(els.devWrap, on);
  if (!on) {
    for (const c of cards.values()) dropCard(c);
    cards.clear();
    return;
  }
  const now = e.serverNow();
  const list = e.listDevices().filter((d) => !d.self);
  const byId = new Map(list.map((d) => [d.id, d]));
  const brief = list.map((d) => ({ id: d.id, role: d.rec.role, online: d.online, name: d.rec.name }));
  // THE ORDER IS SETTLED ONCE A VISIT, on its first WHOLE list (connected first), and a row that
  // was shown never moves after that (remotelogic.deviceRowOrder): the status arrives every few
  // seconds, and a row that jumps under a finger sends the press to another child's device.
  const order = deviceRowOrder(brief, rowOrder);
  if (s.listed) rowOrder = order;
  const seen = new Set();
  let prev = null;
  for (const id of order) {
    const d = byId.get(id);
    seen.add(id);
    let c = cards.get(id);
    if (!c) { c = makeCard(id); cards.set(id, c); els.devPanel.append(c.root); }
    // put the row where the order has it, moving only a row that is NOT already there:
    // re-appending a node drops the focus of whatever is inside it
    const at = prev ? prev.row.nextSibling : els.devList.firstChild;
    if (at !== c.row) els.devList.insertBefore(c.row, at);
    updateCard(c, d, e, now);
    prev = c;
  }
  // ONLY A WHOLE LIST CAN SAY A DEVICE LEFT (remotelogic.cardLeaves). A card dropped with a
  // list that was still being read took the parent's recording with it — the camera app
  // and the file picker are both a trip to the background, and the list is read again
  // from nothing after every one.
  for (const [id, c] of [...cards]) {
    if (seen.has(id)) continue;
    if (cardLeaves({ listed: false, whole: s.listed })) { dropCard(c); cards.delete(id); }
    else holdCard(c);
  }
  const auto = deviceAutoOpen({ list: brief, whole: s.listed, chosen: openChosen });
  if (auto && openId === null && cards.has(auto)) openId = auto;
  applyOpen();
  setText(els.devCount, list.length ? String(list.length) : '');
  showIf(els.devEmpty, list.length === 0);
  setText(els.devEmpty, s.pubSynced ? NO_DEVICES : 'מחפש את מכשירי המשפחה…');
}

function paintLog(e, now) {
  if (!els.log.open) return;
  const list = e.audit().slice(0, LOG_ROWS);
  const sig = list.length + ':' + (list[0] ? list[0].at + list[0].t + list[0].dir + list[0].code : '') + ':' + Math.floor(now / 30000);
  if (sig === lastLogSig) return;
  lastLogSig = sig;
  const rows = [];
  for (const entry of list) {
    const text = auditLine(entry, (id) => names.get(id) || '');
    if (text) rows.push(h('li', { dir: 'auto', text: `${text} · ${agoText(now - entry.at)}` }));
  }
  els.logList.replaceChildren(...rows);
  showIf(els.logEmpty, rows.length === 0);
}

function paintAdvanced(e, s) {
  const ready = !!e && s.phase === 'ready';
  const shown = s.phase === 'off' || s.phase === 'ready';
  showIf(els.adv, shown);
  // An answer inside a section that is not on the screen was seen by nobody, and is not
  // kept for the moment the section comes back (where the build ships no database,
  // removing the address takes this whole section away — until an address arrives, from
  // anywhere — and "the address was removed" would greet the one that replaced it).
  if (!shown) { setMsg(els.urlMsg, null); setMsg(els.dedupMsg, null); }
  showIf(els.advReady, ready);
  if (ready) paintLog(e, e.serverNow());
}

function paint() {
  if (!root || !visible || !els) return;
  const e = remoteNow();
  const s = e ? e.state() : { phase: 'idle' };
  // The host builds a NEW engine for one reason only: the database address changed. When
  // that was not this tab's own save (which says so itself, in saveUrl) it was another
  // device's, landing with a backup pull under an open tab — a parent comes back to this
  // screen from the phone. The address form must not go on showing, and offering to save,
  // the address before it; nor the answer that was given about that one ("removed", beside
  // the address that replaced it). Once per engine: never on a timer, which would take
  // away what is being typed.
  if (e !== urlEngine) { urlEngine = e; setMsg(els.urlMsg, null); loadUrl().catch(() => {}); }
  setMsg(els.link, linkText(s));
  paintSetup(s);
  paintSelf(s);
  paintDevices(e, s);
  paintLive();
  paintWake().catch(() => {});
  paintStun();
  paintAdvanced(e, s);
}

async function readHeld() {
  let list = [];
  try { list = typeof deps.localRestrictions === 'function' ? await deps.localRestrictions() : []; } catch { list = []; }
  held = Array.isArray(list) ? list : [];
}

/* ---------------- the advanced section (loaded when it is opened) ---------------- */

async function loadDedup() {
  const cfg = await readRemoteDedup();
  for (const [type, input] of Object.entries(els.dedup)) {
    if (document.activeElement !== input) input.value = String(cfg[type]);
  }
}

/**
 * The address field follows what is stored — unless it holds something that was TYPED into
 * it and is not saved yet. Focus alone is not an edit: a field somebody once tapped, and
 * that still shows the address it was given, must not go on showing an address the family
 * has left (its Save would write that one back, for every device).
 */
async function loadUrl() {
  let u;
  try { u = await readRemoteDbUrl(); } catch {
    // pre-release review: a store that could not be READ is not an empty address (readRemoteDbUrl rejects). The field keeps what it shows,
    // and a save is refused until a read has answered: the blank form of an unreadable store must never be saved as "no database"
    urlReadOk = false;
    setText(els.urlHint, 'לא ניתן לקרוא כרגע את כתובת מסד הנתונים מהאחסון של המכשיר. לא נשמר דבר — נסו שוב.');
    return;
  }
  urlReadOk = true;
  const own = u.own || '';
  if (document.activeElement !== els.urlInput || els.urlInput.value === urlLoaded) { els.urlInput.value = own; urlLoaded = own; }
  setText(els.urlHint, u.own
    ? 'המשפחה משתמשת במסד נתונים משלה. מחיקת הכתובת מחזירה למסד הנתונים שמגיע עם האפליקציה.'
    : u.builtin
      ? 'ריק = מסד הנתונים שמגיע עם האפליקציה (משותף לכל המשתמשים, ולכן מוגבל במספר החיבורים). אפשר להדביק כאן כתובת של מסד נתונים משלכם — ההוראות ב-docs/REMOTE_SETUP.md.'
      : 'לא הוגדר מסד נתונים. ההוראות ליצירה חינמית ב-docs/REMOTE_SETUP.md.');
}

/**
 * The family has ONE database address and this tab two fields for it: the setup box while
 * nothing is configured, and "our own database" under the advanced settings. What either
 * button was answered is therefore THE answer about the address. The other field's older
 * answer leaves the screen — found by hand: "the address was removed" stayed beside
 * "saved" — and the advanced field and its hint show what is stored NOW, whichever field
 * stored it (after an address saved in the setup box they still said "none defined").
 */
async function saveUrl(input, line) {
  // pre-release review: a form that no read has answered shows nothing the family has, and a save of it would write that blank to every
  // device (a blank address = the build's database). Refused until loadUrl has read the store.
  if (!urlReadOk) { setMsg(line, { text: 'לא נשמר: הכתובת לא נקראה מהאחסון. נסו שוב.', kind: 'err' }); return; }
  const answer = urlResultText(await writeRemoteDbUrl(input.value));
  urlEngine = remoteNow(); // the engine THIS save built is not news to paint, which would take the answer below for an old one
  setMsg(els.notice, null);
  setMsg(els.urlMsg, null);
  setMsg(line, answer);
  await loadUrl();
}

/**
 * The advanced forms are read again with every visit. The page keeps this tab's DOM
 * between visits, and what the two forms show can change under them: a backup pull brings
 * another device's address or windows. A form that still shows the old values writes the
 * old values back the moment it is saved — for the address, that is the whole family
 * pointed back at a database it had left.
 */
function reloadForms() {
  loadDedup().catch(() => {});
  loadUrl().catch(() => {});
}

function buildAdvanced() {
  els.dedup = {};
  const dedupRows = [];
  for (const [type, def] of Object.entries(COMMANDS)) {
    const f = numField(def.label, { value: def.dedup, max: DEDUP_MAX_SEC });
    f.input.dataset.type = type;
    els.dedup[type] = f.input;
    dedupRows.push(f.wrap);
  }
  els.dedupMsg = msgLine();
  const dedupSave = button('שמירת החלונות', { act: 'dedup-save' });
  dedupSave.addEventListener('click', () => run(dedupSave, async () => {
    const cfg = {};
    for (const [type, input] of Object.entries(els.dedup)) cfg[type] = Number(input.value);
    await writeRemoteDedup(cfg);
    await loadDedup();
    setMsg(els.dedupMsg, { text: 'נשמר ✓', kind: 'ok' });
  }));
  const dedup = h('details', { class: 'rc-sec' }, [
    h('summary', { text: '⏱ אותה לחיצה פעמיים' }),
    h('div', { class: 'rc-sec-body' }, [
      h('p', { class: 'hint', text: 'כמה שניות אותה פקודה, עם אותו ערך, נחשבת "אותה לחיצה" ומבוצעת פעם אחת בלבד. 0 = כל שליחה מבוצעת. השינוי חל מיד על מה שנשלח מהמכשיר הזה, ומגיע לשאר מכשירי ההורים עם הגיבוי.' }),
      h('div', { class: 'rc-grid' }, dedupRows),
      h('div', { class: 'row-btns' }, [dedupSave]), els.dedupMsg
    ])
  ]);
  dedup.addEventListener('toggle', () => { if (dedup.open) loadDedup().catch(() => {}); });

  els.urlInput = h('input', {
    class: 'input rc-url', type: 'url', dir: 'ltr', inputmode: 'url', autocomplete: 'off', spellcheck: 'false',
    placeholder: 'https://my-project-default-rtdb.firebaseio.com', 'aria-label': 'כתובת מסד הנתונים של המשפחה'
  });
  els.urlHint = h('p', { class: 'hint' });
  els.urlMsg = msgLine();
  const urlSave = button('שמירת הכתובת', { act: 'url-save' });
  urlSave.addEventListener('click', () => run(urlSave, () => saveUrl(els.urlInput, els.urlMsg)));
  const url = h('details', { class: 'rc-sec' }, [
    h('summary', { text: '🗄 מסד נתונים משלנו' }),
    h('div', { class: 'rc-sec-body' }, [els.urlHint, els.urlInput, h('div', { class: 'row-btns' }, [urlSave]), els.urlMsg])
  ]);
  url.addEventListener('toggle', () => { if (url.open) loadUrl().catch(() => {}); });

  // v1.3.2 — the self-check (selfchecklogic.js, docs/REMOTE_CONTROL.md §10.1). The press runs the database check and the
  // device and link checks, and never a sound. The sound group has its own two buttons, one press each, behind a
  // warning. The report is the rows on screen, copied or shared: the app sends it nowhere.
  els.diagList = h('ul', { class: 'rc-log' });
  const diagRows = []; // every row on screen, in order: the report is made from exactly these
  const paintDiag = () => {
    const items = [];
    for (const g of SELF_CHECK_GROUPS) {
      const rows = diagRows.filter((r) => r.group === g.id);
      if (!rows.length) continue;
      items.push(h('li', { class: 'rc-diag-head', text: g.title }));
      for (const row of rows) {
        const t = checkLine(row);
        if (t.text) items.push(h('li', { class: 'rc-diag' + (t.kind ? ' ' + t.kind : ''), dir: 'auto', text: t.text }));
      }
    }
    els.diagList.replaceChildren(...(items.length ? items : [h('li', { text: 'הבדיקה לא החזירה תוצאות' })]));
  };
  const keepSound = (row) => {
    const at = diagRows.findIndex((r) => r.group === 'sound' && r.id === row.id);
    if (at >= 0) diagRows[at] = row; else diagRows.push(row);
    paintDiag();
  };
  const diagBtn = button('🔍 הרצת הבדיקה', { act: 'diagnose' });
  diagBtn.addEventListener('click', () => run(diagBtn, async () => {
    els.diagList.replaceChildren(h('li', { text: 'בודק…' }));
    // a database check that cannot run is one line in its group, never a list stuck on "בודק…"
    let dbRows = [];
    try {
      const e = await remote();
      // no engine (the database address cannot be read) is one database line that says so, never an empty group
      dbRows = e ? await e.diagnose() : [dbRunRow('no-engine')];
    } catch {
      dbRows = [dbRunRow('error')];
    }
    const checked = await runChecks(deps.checks, READ_ONLY_GROUPS);
    const sound = diagRows.filter((r) => r.group === 'sound'); // a sound check made earlier stays on screen
    diagRows.length = 0;
    for (const row of Array.isArray(dbRows) ? dbRows : []) {
      if (row && typeof row === 'object') diagRows.push({ ...row, group: 'database' });
    }
    diagRows.push(...checked, ...sound);
    paintDiag();
  }));
  const ringBtn = button('🔔 צלצול ניסיון', { act: 'diag-ring' });
  ringBtn.addEventListener('click', () => run(ringBtn, async () => keepSound(await runOneCheck(deps.checks, 'ring'))));
  const wakeBtn = button('📳 העירה למכשיר עצמו', { act: 'diag-wake' });
  wakeBtn.addEventListener('click', () => run(wakeBtn, async () => keepSound(await runOneCheck(deps.checks, 'wake'))));
  const reportNow = () => reportText({ when: stampText(Date.now()), rows: diagRows });
  const copyBtn = button('📋 העתקת הדוח', { act: 'diag-copy' });
  copyBtn.addEventListener('click', () => run(copyBtn, async () => {
    if (!diagRows.length) { toast('עדיין אין דוח — הריצו את הבדיקה קודם', 'warn'); return; }
    // the copy and the share come in through deps.report (app.js), like every other device verb: this tab never imports platform.js
    if (!(deps.report && typeof deps.report.copy === 'function')) { toast('ההעתקה לא זמינה במכשיר הזה', 'warn'); return; }
    const how = await deps.report.copy(reportNow(), 'הדוח');
    if (how === 'none') toast('ההעתקה לא הצליחה', 'warn'); else toast('הדוח הועתק', 'ok');
  }));
  const shareBtn = button('📤 שיתוף הדוח', { act: 'diag-share' });
  shareBtn.addEventListener('click', () => run(shareBtn, async () => {
    if (!diagRows.length) { toast('עדיין אין דוח — הריצו את הבדיקה קודם', 'warn'); return; }
    if (!(deps.report && typeof deps.report.share === 'function')) { toast('השיתוף לא זמין במכשיר הזה', 'warn'); return; }
    const how = await deps.report.share(reportNow(), 'בדיקה עצמית KidsPlayer');
    // a share that failed, or one that only copied the report (no share sheet here), says so: the parent expected a sheet
    if (how === 'none') toast('השיתוף לא הצליח', 'warn');
    else if (how === 'clipboard') toast('השיתוף לא זמין במכשיר הזה — הדוח הועתק ללוח', 'warn');
  }));
  const diag = h('details', { class: 'rc-sec' }, [
    h('summary', { text: '🔍 בדיקה עצמית' }),
    h('div', { class: 'rc-sec-body' }, [
      h('p', { class: 'hint', text: 'הבדיקה בודקת את המכשיר, את החיבורים ואת מסד הנתונים האמיתי. "הרצת הבדיקה" לא משמיעה צליל ולא מעירה את המכשיר. היא כותבת למסד הנתונים רק בדיקה שנמחקת מיד, ומשתמשת במכסה אחת של YouTube. בדיקת המכשיר קוראת את מצבו בלבד ולא משנה את העוצמה.' }),
      h('div', { class: 'row-btns' }, [diagBtn]),
      els.diagList,
      h('div', { class: 'rc-diag-sound' }, [
        h('p', { class: 'hint rc-warn', text: '⚠️ הכפתורים האלה משמיעים צליל או מעירים את המכשיר. לחצו רק כשאתם מוכנים לשמוע. להשכמה: לחצו "העירה", ואז צאו מהאפליקציה (כפתור הבית), וההתראה תופיע במכשיר.' }),
        h('div', { class: 'row-btns' }, [ringBtn, wakeBtn])
      ]),
      h('div', { class: 'row-btns' }, [copyBtn, shareBtn])
    ])
  ]);

  els.logList = h('ul', { class: 'rc-log' });
  els.logEmpty = h('p', { class: 'hint', text: 'עדיין אין פעילות.' });
  els.log = h('details', { class: 'rc-sec' }, [
    h('summary', { text: '📋 יומן פעילות' }),
    h('div', { class: 'rc-sec-body' }, [
      h('p', { class: 'hint', text: 'מה נשלח מהמכשיר הזה ומה התקבל בו. היומן נשמר במכשיר הזה בלבד.' }),
      els.logEmpty, els.logList
    ])
  ]);
  els.log.addEventListener('toggle', () => { lastLogSig = ''; schedulePaint(); });

  const rotate = button('🔁 איפוס הצימוד', { act: 'rotate' });
  rotate.addEventListener('click', () => run(rotate, async () => {
    const ok = await confirmKid({
      emoji: '🔁', title: 'לאפס את הצימוד?',
      text: 'נוצר מפתח חדש למשפחה. כל מכשיר שעדיין מחובר לחשבון Google של המשפחה יתחבר מחדש לבד, כשיפתחו בו את האפליקציה. מכשיר שנמכר, אבד או הוצא מהחשבון — נשאר בחוץ.',
      ok: 'איפוס', cancel: 'ביטול', danger: true
    });
    if (!ok) return;
    setMsg(els.notice, { text: 'מאפס… קורא את הגיבוי מ-Google Drive', kind: '' });
    setMsg(els.notice, rotateResultText(await rotateRemoteKey()));
  }));
  const disable = button('⏻ כיבוי השליטה מרחוק', { cls: 'btn-danger', act: 'disable' });
  disable.addEventListener('click', () => run(disable, async () => {
    const ok = await confirmKid({
      emoji: '⏻', title: 'לכבות את השליטה מרחוק?',
      text: 'הכיבוי חל על כל מכשירי המשפחה. נעילות והגבלות שכבר הופעלו במכשירים נשארות עד שמשחררים אותן שם, עם קוד ההורים.',
      ok: 'כיבוי', cancel: 'ביטול', danger: true
    });
    if (!ok) return;
    setMsg(els.notice, disableResultText(await disableRemote()));
  }));
  els.advReady = h('div', { class: 'rc-adv-ready' }, [
    dedup, diag, els.log,
    h('p', { class: 'hint rc-sub', text: 'איפוס הצימוד מוציא מהמשפחה מכשיר שכבר לא שלכם. כיבוי מפסיק את השליטה מרחוק בכל המכשירים.' }),
    h('div', { class: 'row-btns' }, [rotate, disable])
  ]);
  els.adv = h('details', { class: 'opt-details rc-adv hidden' }, [h('summary', { text: 'הגדרות מתקדמות' }), url, els.advReady]);
}

function buildSkeleton() {
  els = {};
  els.link = msgLine();
  els.notice = msgLine();

  els.setupText = h('p', { class: 'hint' });
  els.setupUrlInput = h('input', {
    class: 'input rc-url', type: 'url', dir: 'ltr', inputmode: 'url', autocomplete: 'off', spellcheck: 'false',
    placeholder: 'https://my-project-default-rtdb.firebaseio.com', 'aria-label': 'כתובת מסד הנתונים'
  });
  const setupUrlSave = button('שמירת הכתובת', { cls: 'btn-primary', act: 'setup-url-save' });
  setupUrlSave.addEventListener('click', () => run(setupUrlSave, () => saveUrl(els.setupUrlInput, els.notice)));
  els.setupUrl = h('div', { class: 'rc-inline' }, [els.setupUrlInput, setupUrlSave]);
  els.enable = h('button', { class: 'btn btn-primary', type: 'button', data: { act: 'enable' }, text: 'הפעלת שליטה מרחוק' });
  els.enable.addEventListener('click', () => run(els.enable, async () => {
    setMsg(els.notice, { text: 'מפעיל… קורא את הגיבוי מ-Google Drive', kind: '' });
    const r = await enableRemote();
    setMsg(els.notice, enableResultText(r));
    // v1.3.1 (plan item 9): the notification grant is asked IN THIS PRESS, once the switch is on. The service's
    // notice and the wake both need it on Android 13+.
    if (r && r.ok) askNotifyOnEnable();
    if (r && r.ok && visible) await remoteWatch(true);
  }));
  els.setup = h('div', { class: 'rc-box hidden' }, [els.setupText, els.setupUrl, els.enable]);

  els.selfName = h('input', { class: 'input', type: 'text', maxlength: 40, 'aria-label': 'שם המכשיר הזה' });
  els.selfName.addEventListener('input', () => { els.selfName.dataset.dirty = '1'; });
  const nameSave = button('שמירה', { act: 'self-name-save' });
  nameSave.addEventListener('click', () => run(nameSave, async () => {
    const e = await remote();
    if (!e) return;
    await e.setName(els.selfName.value.trim());
    els.selfName.dataset.dirty = '';
    toast('שם המכשיר נשמר');
  }));
  els.selfParent = h('input', { type: 'checkbox', data: { act: 'self-parent' } });
  els.selfParent.addEventListener('change', async () => {
    const want = els.selfParent.checked ? 'parent' : 'controlled';
    try { const e = await remote(); if (e) await e.setRole(want); } catch { /* the next paint shows the real role */ }
    schedulePaint();
  });
  els.selfBody = h('div', null, [
    h('div', { class: 'rc-field' }, [h('span', { class: 'rc-field-label', text: 'השם שהמכשירים האחרים רואים' }), h('div', { class: 'rc-inline' }, [els.selfName, nameSave])]),
    h('label', { class: 'switch-row rc-switch' }, [els.selfParent, h('span', { text: 'זה מכשיר של הורה — לא לשלוט בו מרחוק' })]),
    h('p', { class: 'hint rc-sub', text: 'מכשיר של הורה לא מקבל פקודות ולא מדווח מה מתנגן בו, אבל אפשר לשלוט ממנו בשאר המכשירים. שיחות ממנו מצלצלות גם בשעת מנוחה.' }),
    peekArmRow(),
    ...selfDeviceRows()
  ]);
  els.selfHeldText = h('p', { class: 'form-msg rc-line warn' });
  const release = button('שחרור כל ההגבלות במכשיר הזה', { cls: 'btn-danger', act: 'self-release' });
  release.addEventListener('click', () => run(release, async () => {
    const done = typeof deps.localRelease === 'function' ? await deps.localRelease() : null;
    await readHeld();
    // a release that did not store the call-effects switch is not "released" (v1.3.2 review, B4)
    if (done && done.ok === false) toast('לא כל ההגבלות שוחררו: כיבוי האפקטים בשיחות לא נשמר, נסו שוב', 'warn');
    else toast('ההגבלות במכשיר הזה שוחררו');
  }));
  els.selfHeld = h('div', { class: 'rc-held hidden' }, [els.selfHeldText, h('div', { class: 'row-btns' }, [release])]);
  els.self = h('div', { class: 'rc-box hidden' }, [h('h3', { class: 'rc-h', text: 'המכשיר הזה' }), els.selfBody, els.selfHeld]);

  els.devCount = h('span', { class: 'list-count' });
  els.devEmpty = h('p', { class: 'list-empty hidden' });
  els.devList = h('div', { class: 'rc-devices' });
  els.devPick = h('p', { class: 'hint rc-dev-pick hidden', text: PICK_DEVICE });
  els.devPanel = h('div', { class: 'rc-dev-panel' });
  els.devWrap = h('div', { class: 'hidden' }, [
    h('div', { class: 'list-head' }, [h('h3', { class: 'rc-h', text: 'מכשירי המשפחה' }), els.devCount]),
    els.devEmpty, els.devList, els.devPick, els.devPanel
  ]);

  buildAdvanced();
  root.replaceChildren(h('p', { class: 'hint', text: INTRO }), els.link, els.notice, els.setup, peekLiveBox(), els.devWrap, clipsBox(), locHistoryBox(), wakeBox(), stunBox(), els.self, els.adv);
}

/* ---------------- public ---------------- */

/**
 * Build the tab into `rootEl`. `d`:
 *   profiles() → [{ id, name, emoji }]        this device's profiles (ids are the family's)
 *   localRestrictions() → ['lock'|'dim'|'fx'|'fx-unread']   what a phone left on, on this device
 *   localRelease()                             — release all of them (we are behind the code)
 *   media: { pick(source) → File | null        the file picker ('file') or the camera app ('camera')
 *            upload(file) → { ok, id, at } | { ok: false, error }   into the family's Drive
 *            sweep(at) }                       old recordings leave that Drive (never throws)
 *   location: { armed() → boolean, setArmed(on) → Promise<boolean>,   THIS device's location switch
 *               history() → { ok: true, rows, skipped } | { ok: false, code },   the phone's list
 *               open(url) }                    a point's https map link, opened by the app
 *   admin: { status() → { active } | null, request() → { started } }   THIS device's device admin
 *   calls: { on() → boolean, setOn(on) → Promise<boolean>,            THIS device's video-call switch (ON by default)
 *            grants() → Promise<boolean|null>, askGrants() → Promise<boolean> }   the camera and microphone of THIS device
 *   stun: { on() → boolean, setOn(on) → Promise<{ ok, on }>, refresh() → Promise<boolean>   the FAMILY's experiment switch for calls outside the home network (a synced account setting, OFF by default)
 *   wake: { settings() → { url, secret } (or a Promise of it), save(url, secret) → { ok, code? } }
 *   Each of the four may be absent: its rows are then not shown. None is called before the parent code.
 * → { show, hide, refresh }
 */
export function mountRemotePanel(rootEl, d) {
  root = rootEl;
  deps = d && typeof d === 'object' ? d : {};
  buildSkeleton();
  // the viewer's picture goes into the live box, which belongs to this tab
  if (deps.peek && typeof deps.peek.bindPicture === 'function') deps.peek.bindPicture(setLivePicture);
  // the clip list is read again on its own (a clip that has just come from the tablet is in it): the wait's ready bubble asks for this
  return { show: showPanel, hide: hidePanel, refresh: schedulePaint, refreshClips: () => loadPeekClips().catch(() => { /* the list line says it could not be read */ }) };
}

/** The tab came on screen: hold the family view open and keep the clock texts moving. */
async function showPanel() {
  if (!root) return;
  if (!visible) {
    visible = true;
    ticks = 0;
    clock = setInterval(() => {
      ticks += 1;
      if (ticks % HELD_EVERY_TICKS === 0) Promise.all([readHeld(), readSelfAdmin()]).then(schedulePaint, schedulePaint);
      else schedulePaint();
    }, CLOCK_TICK_MS);
    reloadForms();
  }
  paint();
  await readHeld();
  // the tab can be left during that read: watching must not be switched back ON after
  // hidePanel switched it off (a tablet would keep publishing for a screen nobody sees)
  if (!visible) return;
  schedulePaint();
  try { await remoteWatch(true); } catch { /* never throws by contract */ }
  schedulePaint();
  // the kept clips are read when the tab comes on screen (the refresh button reads them again)
  if (visible) loadPeekClips().catch(() => { /* the list line says that it could not be read */ });
  // v1.3.0: the location list, this device's admin state and the wake form are read with each visit
  if (visible) {
    loadLocHistory().catch(() => { /* the list line says that it could not be read */ });
    readSelfAdmin().then(schedulePaint, schedulePaint);
    readSelfGrants().then(schedulePaint, schedulePaint);
    readSelfNotify().then(schedulePaint, schedulePaint);
    loadWakeForm().catch(() => {});
    refreshStun();
  }
}

/** The tab (or the whole parent screen) was left: stop watching — a tablet nobody looks at
 *  goes back to publishing nothing. */
function hidePanel() {
  if (!visible) return;
  visible = false;
  if (clock !== null) { clearInterval(clock); clock = null; }
  if (paintTimer !== null) { clearTimeout(paintTimer); paintTimer = null; }
  // The answer to a PRESS belongs to the visit it was pressed in: found again an hour
  // later, "pause — done ✓✓" reads as news. (What a standing request is doing — a lock, a
  // dimming — is state, not news: those lines are rebuilt from the engine on every paint.)
  for (const c of cards.values()) { c.note = null; c.lastCmd = null; }
  setMsg(els.notice, null);
  setMsg(els.urlMsg, null);
  setMsg(els.dedupMsg, null);
  // a peek's refusal on a card belongs to its visit too; a clip on screen leaves with the tab
  // (its playback stops and its object address is given back)
  for (const c of cards.values()) c.peekNote = null;
  // The next visit starts collapsed and settles its own order (v1.4.3). A device that holds a recording
  // that was chosen and not sent stays open: that recording must not go out of sight.
  rowOrder = null;
  openChosen = false;
  if (!(cards.has(openId) && cards.get(openId).mediaFile)) openId = null;
  applyOpen();
  closePeekClip();
  adminNote = null;
  notifyNote = null;
  callsGrantNote = null;
  clearWakeForm();
  if (els && els.stunMsg) setMsg(els.stunMsg, null);
  remoteWatch(false).catch(() => {});
}
