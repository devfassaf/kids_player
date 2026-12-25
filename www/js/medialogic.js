// medialogic.js — the pure half of "a recorded message from the parent" (v1.2.0).
//
// LAYER: pure. It imports NOTHING (a test holds that), so node runs every rule in it.
//
// WHAT THE FEATURE IS. A parent picks — or records with the PHONE'S OWN camera app — a
// short video or a voice note. The file is uploaded to the family's Google Drive, the
// child's tablet is told its Drive id through the remote-control mailbox (a sealed `media`
// command, remotelogic.COMMANDS), fetches it with its own Drive sign-in, and shows it on a
// card.
//
// WHAT IT IS NOT. Nothing here, and nothing that uses it, records anything: the tablet's side
// of this only PLAYS. The recording is made by a person, on the device in their hand, in the
// system's own camera — the app is handed a finished file. The app's camera and microphone
// permissions serve the overt peek (peek.js); this camera app also needs CAMERA on first use
// (docs/REMOTE_CONTROL.md §4.6, §7.1).
//
// WHY DRIVE AND NOT THE MAILBOX. The mailbox is a free, shared, size-capped database; the
// family's Drive is theirs, already signed in on every device of the family (the backup
// lives there), and reachable ONLY as the family's own Google account. The app's scope is
// `drive.file`: it can read back nothing but files this app itself created — so a `media`
// command can only ever show a file this app put there.
//
// THE ONE DANGEROUS THING IN THIS FILE is retentionPlan: it names files to DELETE, in the
// Drive that also holds the family's backup. It is written so that the backup cannot be
// named — see the function.

/* ---------------- limits ---------------- */

/** The largest recording accepted. A phone camera writes roughly 2 MB a second, so this is
 *  a clip of about half a minute — or a voice note of any sensible length. Both ends hold
 *  the limit: the phone before it uploads, the tablet before it fetches. */
export const MEDIA_MAX_BYTES = 64 * 1024 * 1024;

/** Drive's own guidance: one request for a file up to 5 MB, an upload SESSION above it. */
export const MEDIA_ONE_REQUEST_MAX = 5 * 1024 * 1024;

/** A recording outlives its message by a day, then the sender's next upload removes it.
 *  (The command that names it is worthless after two minutes; the day is for a tablet
 *  that was slow, and for a parent who wants to find the file.) */
export const MEDIA_KEEP_MS = 24 * 60 * 60 * 1000;

/** At most this many old recordings are removed in one pass. */
export const MEDIA_SWEEP_MAX = 25;

/** How long the tablet waits for the recording before it answers "shown" anyway. Inside
 *  this window the answer is the TRUE one — "plays" or "cannot be played here"; past it
 *  the card is up, still loading, and what happens next is said on the card alone.
 *  Together with the question that comes before it (drivemedia INFO_TIMEOUT_MS) it must
 *  stay well under the engine's handler ceiling (remote.js HANDLER_TIMEOUT_MS) — a test
 *  holds the three together, or a slow Drive would be reported as "the tablet was slow". */
export const MEDIA_ANSWER_WAIT_MS = 4000;

/** The bytes are here; how long the player may stay SILENT about them. Past it the message
 *  is offered anyway and the player's own events say what became of it — some WebViews
 *  read a file only once it is asked to play. Never a card that waits for ever. */
export const MEDIA_DECODE_WAIT_MS = 15 * 1000;

/** How long a TRANSFER may take: two minutes, plus the time its size needs on a slow line
 *  (64 KB a second — a weak mobile uplink). A fixed five minutes cut a full-size recording
 *  on anything under ~1.8 Mbit/s, and a cut upload starts again from nothing (review
 *  finding). It still bounds the BODY: a transfer that stalls is cut, not waited on for ever. */
export const MEDIA_TRANSFER_BASE_MS = 2 * 60 * 1000;
export const MEDIA_TRANSFER_FLOOR_BPS = 64 * 1024;

/** → ms. A size nobody can read is given the LONGEST wait: a wait that is too long delays
 *  bad news, one that is too short cuts a recording that was arriving. */
export function mediaTransferTimeoutMs(size) {
  const n = typeof size === 'number' ? size : NaN;
  const bytes = Number.isFinite(n) && n > 0 ? Math.min(n, MEDIA_MAX_BYTES) : MEDIA_MAX_BYTES;
  return MEDIA_TRANSFER_BASE_MS + Math.ceil((bytes / MEDIA_TRANSFER_FLOOR_BPS) * 1000);
}

export const MEDIA_NAME_PREFIX = 'kids-player-message-';

/**
 * The tag a recording carries in Drive (`appProperties`, private to this app). It is NOT
 * the backup's tag, on purpose: the backup is found by searching for `kpApp`, and a
 * recording that carried `kpApp` too would turn up in that search — enough of them and
 * the backup falls off the first page, reads as "no backup", and a second database file
 * is created over the family's real one (the failure drive.js exists to prevent).
 */
export const MEDIA_TAG_KEY = 'kpMsg';
export const MEDIA_TAG_VALUE = '1';
/** The backup's own tag keys: a file that carries either is never a recording. */
const BACKUP_TAG_KEYS = Object.freeze(['kpApp', 'kpKind']);

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/* ---------------- ids ---------------- */

// A Drive file id goes into a URL PATH. Letters, digits, `_` and `-` only — nothing that
// could end the path, start a query or climb out of `/files/`. (The same shape is the
// `media` command's own check, remotelogic.COMMANDS — a test holds the two together.)
const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,100}$/;
export function isDriveId(s) { return typeof s === 'string' && DRIVE_ID_RE.test(s); }

/* ---------------- what may be sent ---------------- */

const EXT = Object.freeze({
  mp4: ['video', 'video/mp4'], m4v: ['video', 'video/mp4'], mov: ['video', 'video/quicktime'],
  webm: ['video', 'video/webm'], mkv: ['video', 'video/x-matroska'], '3gp': ['video', 'video/3gpp'],
  m4a: ['audio', 'audio/mp4'], mp3: ['audio', 'audio/mpeg'], aac: ['audio', 'audio/aac'],
  ogg: ['audio', 'audio/ogg'], oga: ['audio', 'audio/ogg'], opus: ['audio', 'audio/ogg'],
  wav: ['audio', 'audio/wav'], amr: ['audio', 'audio/amr'], '3ga': ['audio', 'audio/3gpp'],
  flac: ['audio', 'audio/flac']
});
// a MIME type as it may be written into a request header: no space, no CR/LF, no `;`
const MIME_RE = /^(video|audio)\/[a-z0-9][a-z0-9.+-]{0,60}$/;
// The one type a SEALED blob is sent as (the overt peek's clip): opaque bytes, never a recording.
// It is accepted only where a caller says the bytes are sealed (multipartEnds' `opaque` option).
export const OPAQUE_MIME = 'application/octet-stream';

function extOf(name) {
  const n = typeof name === 'string' ? name : '';
  const dot = n.lastIndexOf('.');
  return dot > 0 ? n.slice(dot + 1).toLowerCase() : ''; // a name that ENDS in its dot has the extension ''
}

function cleanMime(type) {
  const t = typeof type === 'string' ? type.split(';')[0].trim().toLowerCase() : '';
  return t === 'application/ogg' ? 'audio/ogg' : t;
}

/**
 * 'video' | 'audio' | null. The file's own TYPE decides; its extension only when the type
 * is missing or says nothing (a picker on Android hands over '' or octet-stream for files
 * it does not know). A real type that is neither — a picture, a document — is refused
 * whatever the name says.
 */
export function mediaKind(type, name) {
  const t = cleanMime(type);
  if (MIME_RE.test(t)) return t.startsWith('video/') ? 'video' : 'audio';
  if (t && t !== 'application/octet-stream') return null;
  const ext = extOf(name);
  return own(EXT, ext) ? EXT[ext][0] : null;
}

/** The type the file is uploaded under — its own when that is a media type, else the one
 *  its extension names. Never taken from the file as free text (it is written into a
 *  header). null when there is none: the file is not something this feature sends. */
export function mediaMime(type, name) {
  const t = cleanMime(type);
  if (MIME_RE.test(t)) return t;
  if (t && t !== 'application/octet-stream') return null;
  const ext = extOf(name);
  return own(EXT, ext) ? EXT[ext][1] : null;
}

/**
 * May this file be sent? → { ok: true, kind, mime, size } | { ok: false, error }.
 * error: 'type' (not a video or a recording) · 'empty' · 'size' (over MEDIA_MAX_BYTES).
 */
export function mediaAccept(file) {
  const f = file && typeof file === 'object' ? file : {};
  const kind = mediaKind(f.type, f.name);
  const mime = mediaMime(f.type, f.name);
  if (!mime) return { ok: false, error: 'type' }; // no type ⇔ no kind: the two readers above refuse together
  const size = Number(f.size);
  if (!Number.isFinite(size) || size <= 0) return { ok: false, error: 'empty' };
  if (size > MEDIA_MAX_BYTES) return { ok: false, error: 'size' };
  return { ok: true, kind, mime, size: Math.floor(size) };
}

/** "3.4MB" / "640KB" — for the line under the picker. */
export function mediaSizeText(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1024 * 1024) return (Math.round((n / (1024 * 1024)) * 10) / 10) + 'MB';
  return Math.max(1, Math.round(n / 1024)) + 'KB';
}

/**
 * The parent pressed "send". May it go ahead? → null, or why not (a mediaErrorText key).
 * The device is asked LAST and before anything is uploaded: a recording must not travel
 * to the family's Drive for a tablet that is not there to show it (the command that names
 * it lives two minutes).
 */
export function mediaSendRefusal({ file = null, online = false } = {}) {
  if (!file) return 'none';
  const a = mediaAccept(file);
  if (!a.ok) return a.error;
  return online === true ? null : 'offline';
}

/** What the parent tab says about the file that was chosen. */
export function mediaChosenText(file) {
  const a = mediaAccept(file);
  if (!a.ok) return { text: mediaErrorText(a.error), kind: 'err' };
  return { text: (a.kind === 'video' ? 'סרטון' : 'הקלטת קול') + ' · ' + mediaSizeText(a.size) + ' — מוכן לשליחה', kind: '' };
}

/**
 * A send has ended. Which recording stays chosen? → that File, or null.
 *   - the one that was SENT leaves: it is on its way;
 *   - one that was NOT sent stays chosen (the line under the buttons says why);
 *   - one the parent chose WHILE the first was on its way is the chosen one now, whatever
 *     became of the first. It used to be dropped unsent when the first went through, and
 *     to be described by the first one's line when it did not (review finding);
 *   - a choice that was cleared meanwhile (the device's card was rebuilt) stays cleared:
 *     nothing is put back behind a line that says nothing is chosen. (No rule of its own:
 *     what is chosen NOW is what stays, and nothing is.)
 */
export function mediaKeptAfterSend({ sent = false, sentFile = null, chosen = null } = {}) {
  if (chosen !== sentFile) return chosen;
  return sent === true ? null : chosen;
}

const pad2 = (n) => String(n).padStart(2, '0');

/** The file's name in Drive: what it is, and when (UTC) — a parent who opens their Drive
 *  can tell these apart from everything else there. Starts with MEDIA_NAME_PREFIX, which
 *  retentionPlan requires before it will name a file for deletion. */
export function mediaFileName(kind, at, name) {
  const d = new Date(Number.isFinite(Number(at)) && Number(at) > 0 ? Number(at) : 0);
  const stamp = `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}-${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}`;
  const ext = extOf(name);
  const tail = own(EXT, ext) ? '.' + ext : (kind === 'video' ? '.mp4' : '.m4a');
  return MEDIA_NAME_PREFIX + (kind === 'video' ? 'video' : 'audio') + '-' + stamp + tail;
}

/** The Drive metadata of a recording being uploaded. */
export function mediaMetadata({ kind, mime, name, at } = {}) {
  return { name: mediaFileName(kind, at, name), mimeType: mime, appProperties: { [MEDIA_TAG_KEY]: MEDIA_TAG_VALUE } };
}

/* ---------------- the upload ---------------- */

const BOUNDARY_RE = /^[A-Za-z0-9]{16,60}$/;

/**
 * The two text ends of a `multipart/related` upload (Drive's one-request form): the
 * metadata part and the opening of the media part before the file, the closing boundary
 * after it → { contentType, head, tail }, or null for a boundary or a type that cannot be
 * written into a header. The file itself goes between them UNTOUCHED, as bytes.
 */
export function multipartEnds(meta, mime, boundary, opts) {
  if (!isObj(meta) || typeof mime !== 'string') return null;
  // a recording's own type is video or audio, as it always was; only SEALED bytes (a clip) go as the opaque type
  const opaque = !!opts && opts.opaque === true;
  if (opaque ? mime !== OPAQUE_MIME : !MIME_RE.test(mime)) return null;
  if (typeof boundary !== 'string' || !BOUNDARY_RE.test(boundary)) return null;
  return {
    contentType: 'multipart/related; boundary=' + boundary,
    head: '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(meta)
      + '\r\n--' + boundary + '\r\nContent-Type: ' + mime + '\r\n\r\n',
    tail: '\r\n--' + boundary + '--'
  };
}

const SESSION_PREFIX = 'https://www.googleapis.com/upload/drive/v3/files?';

/** The address an upload session answered with — used only if it is Drive's own upload
 *  endpoint. The family's recording is about to be sent to it. */
export function isUploadSession(url) {
  return typeof url === 'string' && url.startsWith(SESSION_PREFIX) && url.length < 2000 && !/\s/.test(url);
}

/**
 * What Drive answered to an upload → { ok: true, id, at } | { ok: false, error }.
 * `at` is the time DRIVE stamped on the file (ms), or null — it is the only clock the
 * retention sweep trusts. error: 'auth' (401) · 'quota' (the family's Drive is full) ·
 * 'network' (no answer) · 'refused' (anything else).
 */
export function readUploadResult(status, data) {
  if ((status === 200 || status === 201) && isObj(data) && isDriveId(data.id)) {
    // Drive's time is a STRING; Date.parse would happily read a bare number as a date too
    const at = typeof data.createdTime === 'string' ? Date.parse(data.createdTime) : NaN;
    return { ok: true, id: data.id, at: Number.isFinite(at) && at > 0 ? at : null };
  }
  if (status === 0) return { ok: false, error: 'network' };
  if (status === 401) return { ok: false, error: 'auth' };
  if (status === 403 && storageFull(data)) return { ok: false, error: 'quota' };
  return { ok: false, error: 'refused' };
}

/**
 * Is this 403 "the family's Drive is FULL"? Drive answers 403 for a RATE limit too, and the
 * rate limit's own message speaks of a "quota" — a parent was then told there is no room in
 * a Drive that has plenty (review finding). So it is the REASON Drive names for storage
 * that counts; the message is read only in an answer that names no reason at all.
 */
function storageFull(data) {
  const e = isObj(data) && isObj(data.error) ? data.error : null;
  if (!e) return false;
  const reasons = (Array.isArray(e.errors) ? e.errors : [])
    .map((x) => (isObj(x) && typeof x.reason === 'string' ? x.reason : ''))
    .filter(Boolean);
  if (reasons.length) return reasons.includes('storageQuotaExceeded');
  return typeof e.message === 'string' && /storage quota/i.test(e.message);
}

const ERROR_TEXT = Object.freeze({
  type: 'אפשר לשלוח רק סרטון או הקלטת קול',
  empty: 'הקובץ ריק',
  size: 'ההקלטה גדולה מדי (עד 64MB — כחצי דקה של צילום). צלמו קצר יותר',
  'no-token': 'המכשיר הזה לא מחובר ל-Drive — התחברו בהגדרות ← גיבוי וסנכרון',
  auth: 'החיבור ל-Drive פג — נסו שוב',
  quota: 'אין מקום פנוי ב-Drive של המשפחה',
  network: 'אין חיבור — ההקלטה לא עלתה',
  offline: 'המכשיר של הילד לא מחובר עכשיו — ההקלטה לא נשלחה',
  none: 'בחרו קודם סרטון או הקלטה'
});

/** Why a recording was not sent, as the parent reads it. An unknown reason is the generic
 *  sentence, never the raw word. */
export function mediaErrorText(error) {
  return typeof error === 'string' && own(ERROR_TEXT, error) ? ERROR_TEXT[error] : 'ההעלאה ל-Drive נכשלה — נסו שוב';
}

/* ---------------- the tablet's side ---------------- */

/**
 * What Drive said about the file a `media` command names →
 *   { state: 'ok', info: { id, kind, mime, size } }
 *   { state: 'absent' }      — a 404, or the file is in the trash: it is GONE
 *   { state: 'foreign' }     — it exists, but it is not a recording this feature made
 *   { state: 'unreadable' }  — we could not ask (no answer, 401, 5xx, a sign-in page)
 * "Could not ask" is never "not there": the parent is told to try again, not that the
 * recording is missing.
 *
 * `foreign` is the gate that keeps a `media` command to what it is for. `drive.file`
 * already limits this app to files it created — but it created the family's BACKUP too,
 * and a command must not be a way to hand that to a media player.
 */
export function readMediaInfo(status, data) {
  if (status === 404) return { state: 'absent' };
  if (status !== 200 || !isObj(data)) return { state: 'unreadable' };
  if (data.trashed === true) return { state: 'absent' };
  const tags = isObj(data.appProperties) ? data.appProperties : {};
  if (!isDriveId(data.id) || tags[MEDIA_TAG_KEY] !== MEDIA_TAG_VALUE || BACKUP_TAG_KEYS.some((k) => own(tags, k))) return { state: 'foreign' };
  const mime = cleanMime(data.mimeType);
  if (!MIME_RE.test(mime)) return { state: 'foreign' };
  const size = Number(data.size); // Drive writes the size as a string
  if (!Number.isFinite(size) || size <= 0 || size > MEDIA_MAX_BYTES) return { state: 'foreign' };
  return { state: 'ok', info: { id: data.id, kind: mime.startsWith('video/') ? 'video' : 'audio', mime, size: Math.floor(size) } };
}

/** The receipt code for a recording the tablet will NOT show, or null to go on.
 *  (The codes and their sentences are remotelogic.ACK_CODES.) */
export function mediaRefusal(state) {
  if (state === 'ok') return null;
  if (state === 'no-token') return 'no-drive';
  if (state === 'absent' || state === 'foreign') return 'no-file';
  return 'drive';
}

/**
 * The tablet waited MEDIA_ANSWER_WAIT_MS for the recording. What does it answer?
 * → null: show the card ('ready' — it plays; 'loading' — still on its way, the card says so)
 * → a receipt code: nothing is shown, and the parent is told why.
 * Anything else is an error, never a card: a card for something that is not there is a
 * child looking at a spinner.
 */
export function mediaFirstAnswer(first) {
  if (first === 'ready' || first === 'loading') return null;
  if (first === 'fetch') return 'drive';
  if (first === 'play') return 'no-play';
  return 'error';
}

/**
 * The recording finished arriving, or failed to → the card's phase. Whatever is not a known
 * "it plays" or "still on its way" is a failure: a card never promises a recording that is
 * not there.
 */
export function mediaLoadedPhase(how) {
  if (how === 'ready' || how === 'loading') return how;
  return how === 'fetch' ? 'failed-fetch' : 'failed-play';
}

/**
 * What the recording is ON THIS DEVICE → 'video' | 'audio'. A clip whose picture this
 * device cannot decode (a phone's high-efficiency codec on an older tablet) still plays its
 * sound: it is then shown as what it is here, a voice message, never as a black frame.
 * `videoWidth` is the player's own report — 0 until it knows of a picture it can show.
 * While the recording is still on its way nothing is known of its picture, so it is what
 * Drive said it is; and a voice message never becomes a video.
 */
export function mediaShownKind({ kind, phase, videoWidth } = {}) {
  if (kind === 'audio') return 'audio';
  if (phase === 'loading') return 'video';
  return typeof videoWidth === 'number' && videoWidth > 0 ? 'video' : 'audio';
}

const CARD_TEXT = Object.freeze({
  video: Object.freeze({ ready: 'ההורים שלחו לכם סרטון', play: '▶ לצפייה', playing: '' }),
  audio: Object.freeze({ ready: 'ההורים שלחו לכם הודעה קולית', play: '▶ להאזנה', playing: 'ההודעה מתנגנת 🔊' })
});

/**
 * What the card shows in each phase → { emoji, text, play, showPlayer }.
 * `play` is the label of the play button, or null when there is nothing to press;
 * `showPlayer` is whether the video frame is on the card (a voice note has none).
 * Phases: loading · ready · playing · ended · failed-fetch · failed-play. An unknown
 * phase is "loading": the one view that promises nothing.
 */
export function mediaCardView({ kind, phase } = {}) {
  const k = kind === 'audio' ? 'audio' : 'video';
  const t = CARD_TEXT[k];
  const emoji = k === 'video' ? '🎬' : '🎤';
  const frame = k === 'video';
  if (phase === 'ready') return { emoji, text: t.ready, play: t.play, showPlayer: frame };
  if (phase === 'playing') return { emoji, text: t.playing, play: null, showPlayer: frame };
  if (phase === 'ended') return { emoji, text: 'רוצים שוב?', play: '🔁 שוב', showPlayer: frame };
  if (phase === 'failed-fetch') return { emoji: '😕', text: 'לא הצלחנו להביא את ההודעה', play: null, showPlayer: false };
  if (phase === 'failed-play') return { emoji: '😕', text: 'המכשיר הזה לא מצליח לנגן את ההודעה', play: null, showPlayer: false };
  return { emoji, text: 'ההודעה בדרך…', play: null, showPlayer: false };
}

const PHASE_ON = Object.freeze({ playing: 'playing', pause: 'ready', ended: 'ended', error: 'failed-play' });

/**
 * The player said something → the card's next phase, or null (nothing changes).
 * A pause is "ready" again — the button comes back — whoever paused: the app going to the
 * background, the siren, the system taking the sound away. (At the natural end a player
 * says "pause" and then "ended"; the second is the one that stays.)
 */
export function mediaPhaseOn(event) {
  return typeof event === 'string' && own(PHASE_ON, event) ? PHASE_ON[event] : null;
}

/**
 * The card was painted again. Where must a TV remote's OK land? → 'play' | 'close' | null
 * (the focus stays where it is). `play`: the card has a play button now; `hadPlay`: it had
 * one before this paint; `active`: where the focus is — 'play', 'close', or anything else.
 *   - on ▶ the moment it appears (a recording that became ready, or ended);
 *   - a focus that is not on the card — or sits on a ▶ that has just left it — comes to the
 *     button that IS there: a focused button nobody can see is a remote that does nothing;
 *   - otherwise the focus is the child's own, and stays.
 */
export function mediaCardFocus({ play = false, hadPlay = false, active = null } = {}) {
  const has = play === true;
  const onCard = active === 'close' || (active === 'play' && has);
  if ((has && hadPlay !== true) || !onCard) return has ? 'play' : 'close';
  return null;
}

/* ---------------- retention ---------------- */

/**
 * The moment before which a recording is old. Measured on DRIVE's clock — the creation
 * time Drive has just stamped on OUR upload — never on this device's: a phone whose date
 * is a day ahead would otherwise remove a recording the tablet has not fetched yet.
 * null = no trustworthy time, so nothing is removed this time.
 */
export function sweepCutoff(uploadedAt, keepMs = MEDIA_KEEP_MS) {
  const at = Number(uploadedAt);
  const keep = Number(keepMs);
  if (!Number.isFinite(at) || keep < 0) return null;
  const cutoff = at - keep;
  return cutoff > 0 ? cutoff : null; // also every junk the line above let through: NaN and −∞ are not > 0
}

/** The search that lists old recordings — by the recordings' own tag, so the backup (which
 *  does not carry it) is not even in the answer. */
export function sweepQuery(cutoff) {
  const at = Number(cutoff);
  if (!Number.isFinite(at) || at <= 0) return null;
  return `appProperties has { key='${MEDIA_TAG_KEY}' and value='${MEDIA_TAG_VALUE}' } and trashed = false and createdTime < '${new Date(at).toISOString()}'`;
}

/** What Drive answered to that search → { ok: true, files } | { ok: false }. A list that
 *  could not be read is not an empty list — though for a sweep both mean "remove nothing". */
export function readSweepList(status, data) {
  return status === 200 && isObj(data) && Array.isArray(data.files) ? { ok: true, files: data.files } : { ok: false };
}

/**
 * Which files to DELETE, oldest first → an array of ids (at most `max`).
 *
 * ⚠️ This runs in the Drive that holds the family's backup, and Drive's delete is
 * permanent. So a file is named only if EVERY one of these holds, each checked HERE and
 * not left to the search that produced the list:
 *   - it carries the recordings' tag, and NEITHER of the backup's tag keys;
 *   - its name starts with the recordings' prefix;
 *   - Drive's own creation time on it is readable and BEFORE the cutoff;
 *   - its id is not one the caller protects (the backup's cached id).
 * A file that fails any of them — or cannot be read — is left alone. There is no "else".
 */
export function retentionPlan(files, cutoff, { max = MEDIA_SWEEP_MAX, protect = [] } = {}) {
  const limit = Number(cutoff);
  if (!Array.isArray(files) || !Number.isFinite(limit) || limit <= 0) return [];
  const kept = new Set(Array.isArray(protect) ? protect : []);
  const old = [];
  for (const f of files) {
    if (!isObj(f) || !isDriveId(f.id) || kept.has(f.id)) continue;
    const tags = isObj(f.appProperties) ? f.appProperties : {};
    if (tags[MEDIA_TAG_KEY] !== MEDIA_TAG_VALUE || BACKUP_TAG_KEYS.some((k) => own(tags, k))) continue;
    if (typeof f.name !== 'string' || !f.name.startsWith(MEDIA_NAME_PREFIX)) continue;
    const made = typeof f.createdTime === 'string' ? Date.parse(f.createdTime) : NaN;
    if (!Number.isFinite(made) || made >= limit) continue;
    old.push({ id: f.id, made });
  }
  old.sort((a, b) => a.made - b.made || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const n = Math.floor(Number(max));
  return old.slice(0, Number.isFinite(n) && n > 0 ? n : 0).map((o) => o.id);
}
