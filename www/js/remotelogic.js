// remotelogic.js — the PURE half of remote control (v1.2.0). No imports, no I/O, no DOM.
//
// A parent's phone controls a child's tablet through a Firebase Realtime Database that this
// app treats as an UNTRUSTED MAILBOX: every payload is end-to-end encrypted with a family
// key that only devices able to read the family's own Google Drive ever hold (see
// docs/REMOTE_CONTROL.md §4). Everything in THIS file is the part that can be reasoned
// about without a network: what a valid command looks like, when it is too old to act on,
// when a repeat counts as the same press, how a desired state resolves against the clock,
// and how the wire protocol (server-sent events) is parsed.
//
// TOTALITY IS THE RULE HERE, exactly as in plan.js: every reader takes whatever arrived —
// junk, a peer's newer format, a hostile blob that happened to decrypt — and answers a
// normalized value or null. Nothing in this file throws on input.
//
// FAIL DIRECTION: a command that cannot be proven fresh and well-formed is DROPPED. The
// status quo (nothing happens on the child's tablet) is always the safe answer.

export const REMOTE_PROTO = 1;

/* ---------------- time windows (ms) ---------------- */

/** How far in the FUTURE a sender's stamp may sit before we call it nonsense. Both sides
 *  estimate the SERVER clock, so honest stamps agree to within a round trip; this only has
 *  to absorb a bad estimate, never a wrong device clock. */
export const MAX_FUTURE_MS = 90 * 1000;
/** A parent screen that is watching refreshes its lease this often… */
export const LEASE_REFRESH_MS = 30 * 1000;
/** …and a lease older than this is over: the tablet stops publishing its status. */
export const LEASE_TTL_MS = 75 * 1000;
/** While leased: publish on change, but never more often than this… */
export const STATUS_MIN_GAP_MS = 2 * 1000;
/** …and at least this often, so "connected" stays true while nothing changes. */
export const STATUS_HEARTBEAT_MS = 20 * 1000;
/** A status younger than this (and foreground) reads as "connected now". */
export const ONLINE_WINDOW_MS = 50 * 1000;
/** Polling fallback cadence (plain REST GETs do not count as Firebase connections). */
export const POLL_MS = 5 * 1000;
/** The polling fallback's gap on a CHILD'S TABLET while nothing uses it (R6). It is bounded by the
 *  shortest momentary command life (ping, 30 s since v1.3.1): IDLE_POLL_MS + TICK_MS + SEND_TIMEOUT_MS stays under
 *  it, pinned in test/remote-cadence.test.mjs. A parent's phone never uses it — its inbox rings. */
export const IDLE_POLL_MS = 10 * 1000;
/** Nothing touched, nothing playing, no card or call, no parent watching — for this long: idle. */
export const IDLE_AFTER_MS = 2 * 60 * 1000;

/**
 * PURE: how a tablet samples its inbox on the POLLING fallback (R6): 'use' is the faster poll,
 * 'idle' the slower one. A stream is pushed and has no cadence, so the engine asks only there.
 * Every doubt answers 'use': an unknown touch time, a flag that is not a boolean, a clock that
 * went backwards, a card or a call on the screen, a parent watching the device.
 */
export function cadenceFor({ now, lastTouchAt, inUse, watched } = {}) {
  if (!Number.isFinite(now) || !Number.isFinite(lastTouchAt)) return 'use';
  if (typeof inUse !== 'boolean' || typeof watched !== 'boolean') return 'use';
  if (inUse || watched) return 'use';
  // a clock that went backwards gives a negative gap: below the window, so 'use' by the comparison
  return now - lastTouchAt >= IDLE_AFTER_MS ? 'idle' : 'use';
}
/** A stream that delivered NOTHING — not even a keep-alive — for this long is dead. */
export const STREAM_STALE_MS = 90 * 1000;
/** After this many consecutive stream failures the device polls instead… */
export const STREAM_FAILS_BEFORE_POLL = 3;
/** …and tries the stream again after this long. */
export const STREAM_RETRY_MS = 5 * 60 * 1000;
/** A send that got no HTTP answer within this is "not sent" (the parent decides to retry). */
export const SEND_TIMEOUT_MS = 6 * 1000;
/** Re-measure the server clock offset when the last measurement is older than this. */
export const OFFSET_MAX_AGE_MS = 10 * 60 * 1000;
/**
 * REPLAY FLOOR: a command stamped more than this far BEHIND the newest command this device
 * has handled is refused outright, whatever the clock says. It is what makes replay
 * protection independent of the clock: the handled-ids list only has to remember this
 * window, and everything older is refused by the floor instead of by "now".
 * Must cover the longest command life plus the future tolerance (test-pinned).
 */
export const REPLAY_WINDOW_MS = 10 * 60 * 1000;
/**
 * Ciphertext ceilings (base64url characters) — the SAME numbers the database rules enforce
 * (firebase/database.rules.json) and the emulator mirrors; a test pins all three together.
 * A sealed payload over the ceiling is refused HERE, with a reason, instead of by a 401
 * from the rules that would read as "the database is misconfigured".
 */
export const ENVELOPE_MAX_C = 6000;
export const ENVELOPE_MAX_C_SIG = 24000;
/** The clock probe must land within this of the server's own clock (rules: `now`). */
export const CLOCK_RULE_WINDOW_MS = 5000;

/* ---------------- ids ---------------- */

const B36 = '0123456789abcdefghijklmnopqrstuvwxyz';

function defaultRandomBytes(n) {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/** `n` characters of [0-9a-z] from random bytes. Identifiers only — NEVER key material
 *  (the modulo makes four symbols a hair likelier; irrelevant for a label, wrong for a key). */
export function randomToken(n, randomBytes = defaultRandomBytes) {
  const bytes = randomBytes(n);
  let s = '';
  for (let i = 0; i < n; i++) s += B36[bytes[i] % 36];
  return s;
}

/** Every id starts with a LETTER on purpose: Firebase turns an object whose keys are all
 *  integers into an ARRAY on the way back, and an id made only of digits would trip that. */
export function newDeviceId(randomBytes) { return 'd' + randomToken(19, randomBytes); }
export function newSessionId(randomBytes) { return 's' + randomToken(19, randomBytes); }

/**
 * A command id is TIME-SORTABLE: 'c' + 9 base-36 digits of the server clock + 11 random.
 * The embedded time is HOUSEKEEPING ONLY (ordering an inbox, pruning old acks without
 * decrypting them). Freshness is decided by the stamp INSIDE the encrypted payload — the id
 * is public and anyone holding the mailbox address could mint one.
 */
export function newCmdId(serverNow, randomBytes) {
  const t = Math.max(0, Math.floor(Number(serverNow) || 0));
  return 'c' + t.toString(36).padStart(9, '0').slice(-9) + randomToken(11, randomBytes);
}

export function cmdIdTime(id) {
  if (!isId(id) || id[0] !== 'c' || id.length !== 21) return 0;
  const t = parseInt(id.slice(1, 10), 36);
  return Number.isFinite(t) ? t : 0;
}

const ID_RE = /^[a-z][0-9a-z]{7,39}$/;
export function isId(s) { return typeof s === 'string' && ID_RE.test(s); }

const FID_RE = /^[0-9a-f]{64}$/;
/** The family's mailbox address: 64 hex chars derived from the family key (remotecrypto). */
export function isFid(s) { return typeof s === 'string' && FID_RE.test(s); }

/** A signalling session: EXACTLY the rules' `$session` shape — 's' and 19 base-36 characters. */
const SIG_SESSION_RE = /^s[0-9a-z]{19}$/;
export function isSigSession(s) { return typeof s === 'string' && SIG_SESSION_RE.test(s); }

/* ---------------- paths + binding ---------------- */

/**
 * Every node this feature touches, relative to the database root. One place, so the rules
 * file (firebase/database.rules.json), the emulator and the engine cannot drift apart.
 *
 *   f/<fid>/pub/dev/<dev>          registry: who is in the family
 *   f/<fid>/pub/stat/<dev>         live status (only while a parent screen is watching)
 *   f/<fid>/pub/ack/<dev>/<cmd>    "executed" receipts
 *   f/<fid>/to/<dev>/cmd/<cmd>     momentary commands (the tablet's inbox)
 *   f/<fid>/to/<dev>/want/<name>   desired state, last-writer-wins by the inner stamp
 *   f/<fid>/to/<dev>/watch         the parent's "I am looking" lease
 *   f/<fid>/to/<dev>/clk           server-clock probe (a bare number)
 *   f/<fid>/sig/<session>/<k>      device-to-device signalling (peek now, calls later)
 */
export function remotePaths(fid) {
  if (!isFid(fid)) return null;
  const root = 'f/' + fid;
  const ok = (...ids) => ids.every(isId);
  return {
    root,
    pub: root + '/pub',
    dev: (d) => (ok(d) ? `${root}/pub/dev/${d}` : null),
    stat: (d) => (ok(d) ? `${root}/pub/stat/${d}` : null),
    acks: (d) => (ok(d) ? `${root}/pub/ack/${d}` : null),
    ack: (d, c) => (ok(d, c) ? `${root}/pub/ack/${d}/${c}` : null),
    inbox: (d) => (ok(d) ? `${root}/to/${d}` : null),
    cmd: (d, c) => (ok(d, c) ? `${root}/to/${d}/cmd/${c}` : null),
    want: (d, n) => (ok(d) && isWantName(n) ? `${root}/to/${d}/want/${n}` : null),
    watch: (d) => (ok(d) ? `${root}/to/${d}/watch` : null),
    clk: (d) => (ok(d) ? `${root}/to/${d}/clk` : null),
    sig: (s, k) => (isSigSession(s) && ok(k) ? `${root}/sig/${s}/${k}` : null)
  };
}

/**
 * The ADDITIONAL AUTHENTICATED DATA an envelope is sealed with: the node it belongs to.
 *
 * Encryption alone would let anyone who learned the mailbox address MOVE a valid envelope —
 * yesterday's "unlock" into today's inbox, one tablet's command into its sibling's. Binding
 * the ciphertext to (kind, device, id) makes every such transplant fail to decrypt, so the
 * only replay left is the SAME node, which the id-dedup and the freshness stamp close.
 */
export function aadFor(kind, ...ids) {
  return ['kp' + REMOTE_PROTO, String(kind)].concat(ids.map(String)).join('/');
}

/* ---------------- small total helpers ---------------- */

const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);

function clampInt(n, lo, hi, fallback) {
  // typeof first: Number(null) === 0 and Number('') === 0 would smuggle "never written"
  // in as a real zero (the plan.screenOffMinutes trap).
  if (typeof n !== 'number' && typeof n !== 'string') return fallback;
  if (n === '') return fallback;
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(hi, Math.max(lo, Math.round(v)));
}

/** Clip by CODE POINT, never by UTF-16 unit — a slice can cut a surrogate pair in half and
 *  the receiving side would render a replacement glyph (the normalizeProfileName lesson).
 *  Control characters become spaces: this text is drawn on another device's screen. */
export function clipText(s, max) {
  if (typeof s !== 'string') return '';
  const t = s.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  const cps = Array.from(t);
  return cps.length > max ? cps.slice(0, max).join('') : t;
}

/** Stable JSON (sorted keys) — the dedup signature and the "did the status change" test
 *  must not depend on the order a peer happened to build an object in. */
export function canonical(v) {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (typeof v === 'object') {
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

/** Percent 0..100, or `fallback` for junk. */
export function clampPct(n, fallback = null) { return clampInt(n, 0, 100, fallback); }

/**
 * The dimmest a screen may be told to go. The native side floors a request at the SAME
 * number (KidsNativePlugin.BRIGHTNESS_MIN_PCT — a test holds the two together, because the
 * bridge answers "applied" only when the window got exactly what was asked): below it a
 * tablet looks switched off, and a child who cannot see the screen cannot be shown why.
 */
export const DIM_MIN_PCT = 5;

/** The dimming a device may hold: 0 = none (the screen follows the system), otherwise
 *  DIM_MIN_PCT..100. Junk is "none" — the one unsafe reading of a bad value is a dark screen. */
export function dimLevel(pct) {
  const n = clampInt(pct, 0, 100, 0);
  return n >= 1 ? Math.max(DIM_MIN_PCT, n) : 0;
}

/** The volume a tablet may actually have under a parent's ceiling. Junk ceiling ⇒ no
 *  ceiling: a corrupted policy must never mute a tablet nobody limited. */
export function applyVolumeCeiling(pct, max) {
  const p = clampPct(pct, 0);
  const m = clampPct(max, 100);
  return Math.min(p, m);
}

/* ---------------- the command catalog ---------------- */

const none = () => ({ ok: true, value: null });
// the shape of a Drive file id — it ends up in a URL path on the tablet (medialogic.isDriveId
// is the same test; this module imports nothing, so the two are held together by a test)
const DRIVE_FILE_RE = /^[A-Za-z0-9_-]{10,100}$/;

/**
 * MOMENTARY commands — one-shots that are worthless late. `ttl` is how long after sending
 * one may still act; `dedup` the DEFAULT "same press" window in seconds (the parent can
 * tune it per type, see readDedupConfig). `read` normalizes the value or refuses it.
 *
 * Adding a type here is a product decision: it becomes something a phone can make a
 * child's tablet do. Camera, microphone and location are deliberately NOT commands — an
 * overt capture is armed on the tablet itself (docs/REMOTE_CONTROL.md §4).
 */
export const COMMANDS = Object.freeze({
  ping:    { ttl: 30000,  dedup: 0,  label: 'בדיקת חיבור', read: none },
  pause:   { ttl: 30000,  dedup: 2,  label: 'השהיה', read: none },
  resume:  { ttl: 30000,  dedup: 2,  label: 'המשך ניגון', read: none },
  next:    { ttl: 30000,  dedup: 2,  label: 'הסרטון הבא', read: none },
  stop:    { ttl: 30000,  dedup: 3,  label: 'עצירה וחזרה לתיקייה', read: none },
  home:    { ttl: 30000,  dedup: 3,  label: 'חזרה למסך הבית', read: none },
  exit:    { ttl: 30000,  dedup: 10, label: 'יציאה מהאפליקציה', read: none },
  refresh: { ttl: 300000, dedup: 10, label: 'רענון הספרייה', read: none },
  play: {
    ttl: 30000, dedup: 3, label: 'ניגון סרטון',
    read: (x) => {
      const key = isObj(x) && typeof x.key === 'string' ? x.key.trim() : '';
      return key && key.length <= 200 ? { ok: true, value: { key } } : { ok: false };
    }
  },
  volume: {
    ttl: 30000, dedup: 0, label: 'עוצמת שמע',
    read: (x) => {
      const pct = isObj(x) ? clampPct(x.pct) : null;
      return pct === null ? { ok: false } : { ok: true, value: { pct } };
    }
  },
  ring: {
    ttl: 60000, dedup: 8, label: 'איתור המכשיר',
    read: (x) => ({ ok: true, value: { sec: clampInt(isObj(x) ? x.sec : null, 3, 60, 10) } })
  },
  say: {
    ttl: 120000, dedup: 5, label: 'הודעה',
    read: (x) => {
      const text = clipText(isObj(x) ? x.text : '', 300);
      if (!text) return { ok: false };
      return { ok: true, value: { text, speak: isObj(x) && x.speak === true } };
    }
  },
  // A recording the PARENT made. The value is only the NAME of a file in the family's own
  // Drive; the tablet fetches it with its own sign-in and plays nothing but a file this app
  // put there (medialogic.js, docs/REMOTE_CONTROL.md §4.6). This command records nothing,
  // on either device. `dedup: 0` — every send is a NEW file in Drive, so no two sends
  // carry the same value and no window could ever join them: the list of windows a parent
  // sees must not promise one.
  media: {
    ttl: 120000, dedup: 0, label: 'הודעה מוקלטת',
    read: (x) => {
      const file = isObj(x) && typeof x.file === 'string' ? x.file : '';
      return DRIVE_FILE_RE.test(file) ? { ok: true, value: { file, auto: x.auto === true } } : { ok: false };
    }
  },
  // The overt peek (docs/REMOTE_CONTROL.md §14.2). `start` names the session its live view
  // will signal in; `stop` needs nothing. The tablet judges every start (peeklogic.judgePeek:
  // armed on THAT device, app on the screen, nothing covering the indication, permissions
  // already granted). dedup 0: each start is its own peek — a second press while one runs is
  // answered `peeking`, never joined. This file imports nothing, so the value rule here is
  // the same as peeklogic.readPeekValue (a test pins that the two agree).
  peek: {
    ttl: 30000, dedup: 0, label: 'הצצה',
    read: (x) => {
      const action = isObj(x) ? x.action : null;
      if (action === 'stop') return { ok: true, value: { action: 'stop' } };
      if (action === 'start' && isObj(x) && typeof x.session === 'string' && /^s[0-9a-z]{19}$/.test(x.session)) {
        return { ok: true, value: { action: 'start', session: x.session } };
      }
      return { ok: false };
    }
  },
  profile: {
    ttl: 30000, dedup: 5, label: 'החלפת פרופיל',
    read: (x) => {
      const id = isObj(x) && typeof x.id === 'string' ? x.id.trim() : '';
      return id && id.length <= 80 ? { ok: true, value: { id } } : { ok: false };
    }
  },
  rename: {
    ttl: 300000, dedup: 0, label: 'שינוי שם המכשיר',
    read: (x) => {
      const name = clipText(isObj(x) ? x.name : '', 40);
      return name ? { ok: true, value: { name } } : { ok: false };
    }
  },
  // A live video call between two devices of the family (docs/REMOTE_CONTROL.md §14.4). `ring`
  // asks the other device to show an incoming call — judged THERE (calllogic.judgeRing: call
  // switched on on that device, the app on the screen, not busy, a camera). `cancel` withdraws a
  // ring nobody answered. The media never travels as a command: it is negotiated in sealed
  // sig/<session> nodes, and a lens opens only after a tap on EACH side. dedup 0: every ring is
  // its own call — a second press is never joined to the first.
  // v1.3.2 (docs/REMOTE_CONTROL.md §14.4): `mute` is a PARENT's mute of a device in the call (there is no unmute
  // on the wire: a child unmutes by a tap on the device itself). A `ring` may carry `room`, the session of the
  // group's first call (a ring without one is a call of its own: room = session). Agrees with calllogic.readCallValue.
  call: {
    ttl: 30000, dedup: 0, label: 'שיחת וידאו',
    read: (x) => {
      const action = isObj(x) ? x.action : null;
      const session = isObj(x) && typeof x.session === 'string' ? x.session : '';
      if (!/^s[0-9a-z]{19}$/.test(session)) return { ok: false };
      if (action === 'cancel') return { ok: true, value: { action: 'cancel', session } };
      if (action === 'mute') return { ok: true, value: { action: 'mute', session } };
      if (action === 'ring') {
        const room = isObj(x) && x.room !== undefined ? x.room : null;
        if (room !== null && (typeof room !== 'string' || !/^s[0-9a-z]{19}$/.test(room))) return { ok: false };
        return { ok: true, value: { action: 'ring', session, name: clipText(x.name, 40), room: room === null ? session : room } };
      }
      return { ok: false };
    }
  },
  // v1.3.2: a parent changes the picture of a child's call on THIS device — its filter or its symbol avatar. The
  // value's names are checked by callfx.readLookValue (the tables are there); this entry checks the shape only,
  // since this file imports nothing. Refused under ANY lock (commandGate). Persisted on the device.
  look: {
    ttl: 30000, dedup: 0, label: 'מראה השיחה',
    read: (x) => {
      const what = isObj(x) ? x.what : null;
      const id = isObj(x) && typeof x.id === 'string' ? x.id : '';
      if ((what !== 'filter' && what !== 'avatar') || !/^[a-z]{2,12}$/.test(id)) return { ok: false };
      return { ok: true, value: { what, id } };
    }
  },
  // The parent's remote SCREEN-OFF (§14.3): the tablet's device-admin right, which a person must
  // have switched on by hand on the tablet. `off` is the only action; the tablet refuses it
  // without the right (`noadmin`), and the answer says so.
  screen: {
    ttl: 30000, dedup: 3, label: 'כיבוי המסך',
    read: (x) => (isObj(x) && x.action === 'off' ? { ok: true, value: { action: 'off' } } : { ok: false })
  },
  // The on-demand location read (§14.3): the tablet reads its position ONCE, only while its
  // location switch is armed on the tablet, shows a banner for the read, and writes a sealed
  // point into the family's own Drive — the phone lists the history from there. dedup 10: a
  // second press inside the window is the same read, not a second one.
  locate: {
    ttl: 60000, dedup: 10, label: 'איתור מיקום',
    read: () => ({ ok: true, value: { action: 'now' } })
  }
});

export function isCommandType(t) {
  return typeof t === 'string' && Object.prototype.hasOwnProperty.call(COMMANDS, t);
}

/**
 * THE SILENT VERBS (v1.3.0, docs/REMOTE_CONTROL.md §8.2). What a parent may do to a tablet
 * whose app is OFF THE SCREEN — backgrounded, or with its screen dark — without waking the
 * app: the device's own volume (level, ceiling, button lock) and its own screen (off, dim).
 * Every other verb wakes the app once and runs when the child has it on the screen again.
 * Frozen and pinned by name: a verb joins this list only in a review.
 */
export const SILENT_VERBS = Object.freeze(['volume', 'screen', 'volmax', 'dim']);

/**
 * A call's CANCEL is silent too (v1.3.2, REMOTE_CONTROL.md §14.5): it names no verb of its own and only ends a ring that is
 * already sounding, and a cancel that woke the tablet would contradict "a cancel never wakes anyone". Only the shape
 * `{ action: 'cancel' }` of the `call` verb is silent: a ring, a mute, or junk is not.
 */
export function isSilentCallCancel(type, value) {
  return type === 'call' && isObj(value) && value.action === 'cancel';
}

/**
 * → 'run' (now) | 'wait' (the app must come to the screen first; the command stays in the
 * mailbox until then). Total: only an explicit `screenOn: false` makes anything wait — an
 * unknown screen state is "on", the fail direction that keeps a parent's button live.
 */
export function screenPlan({ type, value, screenOn } = {}) {
  if (screenOn !== false) return 'run';
  return SILENT_VERBS.includes(type) || isSilentCallCancel(type, value) ? 'run' : 'wait';
}

/**
 * THE PERMANENT SERVICE (v1.3.0, docs/REMOTE_CONTROL.md §8.2): what the device does with its native
 * service now. → 'start' | 'stop' | 'none'. `wanted` is the one switch (a controlled device whose remote
 * control is on). A stop is always allowed. A start is asked only FROM THE SCREEN (Android refuses a
 * background start), and not again while the last ask is believed to hold, unless `force` (the screen
 * coming on asks for it: a service the system dropped is started again). `serviceOn`: true = the last
 * start held; false = nothing running (never asked, or stopped); null = the last start was refused
 * (asked again at the next screen-on or state change).
 */
export function servicePlan({ wanted, screenOn, serviceOn, force } = {}) {
  if (wanted !== true) return serviceOn === false ? 'none' : 'stop';
  if (screenOn !== true) return 'none';
  if (serviceOn === true && force !== true) return 'none';
  return 'start';
}

const H = 60 * 60 * 1000;

/**
 * DESIRED STATE — anything sustained. A want is applied ONCE, when the tablet first sees a
 * stamp newer than the last one it acted on, and only if it is still valid then; after that
 * the tablet's OWN mechanism holds the state (the break screen, the containment lock, the
 * volume policy). That is what keeps the hard promise: **a lock can always be released with
 * the parent code on the tablet itself**, and a release made there is never re-imposed by a
 * stale want — the want was consumed.
 *
 * Durations travel as DURATIONS (`afterMs`, `durationMs`), never as a wall-clock time: the
 * sender's clock and the tablet's can disagree by hours, and both estimate the server's.
 */
export const WANTS = Object.freeze({
  lock: {
    label: 'נעילת מנוחה',
    read: (x) => {
      if (!isObj(x)) return { ok: false };
      if (x.on !== true) return { ok: true, value: { on: false } };
      return {
        ok: true,
        value: {
          on: true,
          afterMs: clampInt(x.afterMs, 0, 12 * H, 0),
          durationMs: clampInt(x.durationMs, 0, 24 * H, 0), // 0 = until the parent releases
          tablet: x.tablet === true
        }
      };
    }
  },
  contain: {
    label: 'נעילה לאפליקציה, לתיקייה או לאתר',
    read: (x) => {
      if (!isObj(x)) return { ok: false };
      // the ONE release is {mode:'off'} (the phone's 🔓). Any other mode this build cannot read is REFUSED, never read as "off":
      // a request it cannot read must not take a lock away (v1.3.2 — what could not be read is never taken for empty)
      if (x.mode === 'off') return { ok: true, value: { mode: 'off' } };
      if (x.mode !== 'app' && x.mode !== 'folder' && x.mode !== 'site') return { ok: false };
      const folderId = typeof x.folderId === 'string' ? x.folderId.trim() : '';
      // a folder lock with no folder is not a lock (the evalContainment rule) — refuse it
      // here rather than hand the tablet something it would read as "off"
      if (x.mode === 'folder' && (!folderId || folderId.length > 200)) return { ok: false };
      // a site lock names an APPROVED site by its id, never an address: the tablet looks it up
      // in its own list of the active profile, and refuses an id it does not hold (no-site)
      const siteId = typeof x.siteId === 'string' ? x.siteId.trim() : '';
      if (x.mode === 'site' && !SITE_ID_RE.test(siteId)) return { ok: false };
      // v1.3.0 — the grain of a site lock. Absent (every 1.2.1 phone) = the whole site. 'page' = the
      // page the child is on when the lock arrives, which the TABLET names. Any other grain is
      // refused: a lock whose scope cannot be read must never be applied as the wider one.
      if (x.mode === 'site' && x.grain !== undefined && x.grain !== 'host' && x.grain !== 'page') return { ok: false };
      return {
        ok: true,
        value: {
          mode: x.mode,
          folderId: x.mode === 'folder' ? folderId : null,
          ...(x.mode === 'site' ? { siteId } : {}),
          ...(x.mode === 'site' && x.grain === 'page' ? { grain: 'page' } : {}),
          durationMs: clampInt(x.durationMs, 0, 24 * H, 0)
        }
      };
    }
  },
  volmax: {
    label: 'תקרת עוצמת שמע',
    read: (x) => {
      if (!isObj(x)) return { ok: false };
      return { ok: true, value: { max: clampPct(x.max, 100), lockKeys: x.lockKeys === true } };
    }
  },
  dim: {
    label: 'עמעום מסך',
    // 0 = off (follow the system). DIM_MIN_PCT..100 = the app window's brightness — a
    // request below the floor is RAISED to it here, before any app code sees it
    read: (x) => (isObj(x) ? { ok: true, value: { pct: dimLevel(x.pct) } } : { ok: false })
  },
  // THE CALL-EFFECTS SWITCH of the device (v1.3.2, docs/REMOTE_CONTROL.md §14.4b): `{off: true}` turns every picture effect
  // and every reaction of a call OFF on this device, kept there, and `{off: false}` turns them back on. EXACTLY that shape:
  // a value with any other key, or a non-boolean `off`, is refused here and never reaches the tablet — a value the tablet
  // cannot read is never taken for "on" or "off".
  fx: {
    label: 'אפקטים בשיחות',
    read: (x) => (isObj(x) && Object.keys(x).length === 1 && typeof x.off === 'boolean'
      ? { ok: true, value: { off: x.off } }
      : { ok: false })
  }
});

export function isWantName(n) {
  return typeof n === 'string' && Object.prototype.hasOwnProperty.call(WANTS, n);
}

/* ---------------- payloads: build + read ---------------- */

/**
 * A "same press" window as it travels inside a command: whole seconds in
 * [0, DEDUP_MAX_SEC], or null for anything else. STRICT on purpose (a number, an integer,
 * in range): what is not one is "the sender said nothing", and the receiver's own setting
 * decides — junk must never read as 0 ("every repeat acts") nor be clamped into a window
 * nobody chose.
 */
export function dedupWindowSec(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= DEDUP_MAX_SEC ? v : null;
}

/**
 * Build the plaintext of a command, or null when the type/value is not sendable.
 *
 * `dedupSec` — the SENDER's window for this type — travels with the command (`dw`). The
 * parent tunes the windows on the phone in their hand, and the tablet that judges the
 * repeat may not have read the family's settings since: they reach it through the Drive
 * backup, which a tablet that never leaves the foreground does not pull for hours. Sealed
 * with the rest of the command, so only a device of the family can say it.
 */
export function makeCommand(type, value, { at, from, dedupSec } = {}) {
  if (!isCommandType(type) || !isId(from)) return null;
  const r = COMMANDS[type].read(value);
  if (!r.ok) return null;
  const stamp = Number(at);
  if (!Number.isFinite(stamp) || stamp <= 0) return null;
  const cmd = { v: REMOTE_PROTO, t: type, x: r.value, at: Math.floor(stamp), ttl: COMMANDS[type].ttl, from };
  const dw = dedupWindowSec(dedupSec);
  if (dw !== null) cmd.dw = dw;
  return cmd;
}

/**
 * Read a decrypted command. null = not a command this build can act on.
 * The TTL is the catalog's OWN ceiling for the type, never trusted from the wire upward: a
 * sender may shorten a command's life, it can never make one immortal.
 */
export function readCommand(o) {
  if (!isObj(o) || o.v !== REMOTE_PROTO || !isCommandType(o.t)) return null;
  const at = Number(o.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  const r = COMMANDS[o.t].read(o.x);
  if (!r.ok) return null;
  const cap = COMMANDS[o.t].ttl;
  const ttl = clampInt(o.ttl, 1000, cap, cap);
  // `dw`: the sender's own "same press" window, or null = this device's setting decides
  return { t: o.t, x: r.value, at: Math.floor(at), ttl, from: isId(o.from) ? o.from : null, dw: dedupWindowSec(o.dw) };
}

export function makeWant(name, value, { at, from } = {}) {
  if (!isWantName(name) || !isId(from)) return null;
  const r = WANTS[name].read(value);
  if (!r.ok) return null;
  const stamp = Number(at);
  if (!Number.isFinite(stamp) || stamp <= 0) return null;
  return { v: REMOTE_PROTO, k: name, x: r.value, at: Math.floor(stamp), from };
}

/** The name is checked against the NODE it was found under: an envelope is already bound to
 *  its node by the AAD, and this is the same promise one layer up. */
export function readWant(name, o) {
  if (!isWantName(name) || !isObj(o) || o.v !== REMOTE_PROTO || o.k !== name) return null;
  const at = Number(o.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  const r = WANTS[name].read(o.x);
  if (!r.ok) return null;
  return { k: name, x: r.value, at: Math.floor(at), from: isId(o.from) ? o.from : null };
}

export function makeLease({ at, from, ttl = LEASE_TTL_MS } = {}) {
  const stamp = Number(at);
  if (!isId(from) || !Number.isFinite(stamp) || stamp <= 0) return null;
  return { v: REMOTE_PROTO, at: Math.floor(stamp), ttl: clampInt(ttl, 5000, 5 * 60 * 1000, LEASE_TTL_MS), from };
}

export function readLease(o) {
  if (!isObj(o) || o.v !== REMOTE_PROTO) return null;
  const at = Number(o.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  return { at: Math.floor(at), ttl: clampInt(o.ttl, 5000, 5 * 60 * 1000, LEASE_TTL_MS), from: isId(o.from) ? o.from : null };
}

/** Is a parent screen looking at this tablet right now? A lease stamped in the future beyond
 *  the tolerance is nonsense and reads as no lease (never as an eternal one). */
export function leaseLive(lease, serverNow) {
  if (!lease) return false;
  const age = serverNow - lease.at;
  return age > -MAX_FUTURE_MS && age <= lease.ttl;
}

export const ACK_CODES = Object.freeze({
  ok: 'בוצע ✓',
  expired: 'הגיע מאוחר מדי',
  clock: 'שעוני המכשירים לא מסונכרנים — נסו שוב',
  dup: 'לחיצה כפולה — בוצע פעם אחת',
  bad: 'פקודה לא תקינה',
  unsupported: 'הגרסה במכשיר לא מכירה את הפקודה',
  'no-video': 'אין סרטון פעיל במכשיר',
  'not-found': 'הסרטון לא נמצא בפרופיל הפעיל',
  end: 'אין סרטון נוסף בתור',
  locked: 'המכשיר נעול כרגע',
  'parent-screen': 'מסך ההורים פתוח במכשיר',
  busy: 'חלון פתוח במכשיר — נסו שוב בעוד רגע',
  'no-profile': 'לא נבחר פרופיל במכשיר',
  'no-such-profile': 'הפרופיל לא נמצא במכשיר',
  gift: 'הסרטון עדיין עטוף כמתנה',
  'outside-lock': 'הסרטון מחוץ לנעילה שהמכשיר נמצא בה',
  'no-folder': 'התיקייה לא נמצאה במכשיר',
  'no-site': 'האתר לא ברשימה המאושרת של הפרופיל במכשיר',
  // a PAGE lock (v1.3.0): the child is not on a page of the chosen site when the lock arrives
  'no-page': 'הילד לא נמצא עכשיו בדף של האתר הזה במכשיר',
  // a LOOK sent while the device's call effects are OFF (WANTS.fx, v1.3.2): the choice is not applied here, and the
  // parent is told why — never a success over a picture that stays plain
  'fx-off': 'האפקטים כבויים במכשיר הזה לפי בחירת ההורה',
  // the same OFF when no parent chose it (the boot read of the switch failed): its own sentence, never "by the parent's choice"
  'fx-unread': 'האפקטים כבויים במכשיר הזה כרגע, כי המכשיר לא הצליח לקרוא את ההגדרה שלו',
  // v1.4.0: the same refusal when the PROFILE's add-ons switch is the OFF (the device's own switch is ON): a parent's choice, or one nobody made
  'fx-profile': 'האפקטים כבויים לפרופיל הזה לפי בחירת ההורה',
  'fx-profile-unread': 'האפקטים כבויים כרגע, כי המכשיר לא הצליח לקרוא את ההגדרה של הפרופיל',
  native: 'לא נתמך במכשיר הזה',
  // the overt peek (v1.3.0): every refusal the tablet can give a start, in the order it judges
  'not-armed': 'ההצצה לא מאושרת במכשיר — ההורים צריכים להפעיל אותה בטאבלט עם קוד ההורים',
  'not-foreground': 'האפליקציה לא על המסך במכשיר',
  peeking: 'ההצצה כבר פועלת במכשיר',
  'in-call': 'שיחה פעילה במכשיר — ההצצה לא יכולה להתחיל',
  covered: 'מסך אחר פתוח במכשיר — ההצצה לא יכולה להתחיל',
  'no-permission': 'המכשיר לא אישר מצלמה ומיקרופון לאפליקציה',
  'no-media': 'המצלמה או המיקרופון לא נפתחו במכשיר — נסו שוב',
  // a parent's stop (or a disarm) that came while the camera was opening: the start never began.
  // Not 'ended': that word is a standing request's ending (WANT_ENDINGS), and the two never overlap
  stopped: 'ההצצה נעצרה לפני שהתחילה',
  // the live call (v1.3.0): the calls' own refusals, in the order the tablet judges a ring
  // (calllogic.judgeRing / judgeCancel). `native` and `not-foreground` are shared above.
  // v1.3.2: a ring the callee refused under its profile's switch (the same sentence as a decline)
  'video-off': 'השיחה נדחתה',
  'call-off': 'השיחות כבויות במכשיר הזה — ההורים מדליקים אותן במסך ההורים',
  'call-busy': 'המכשיר בשיחה או בהצצה כרגע — נסו שוב בעוד רגע',
  'no-ring': 'אין צלצול פעיל במכשיר לבטל',
  // v1.3.2: the group call (up to 4 devices) and the parent's mute. `room-full` is the joining device's own refusal
  // when its call already has 4 devices; `no-call` a mute sent to a device that is not in that call; `parent-only` a
  // mute that did not come from a parent's device.
  'room-full': 'החדר מלא — בשיחה יכולים להיות עד 4 מכשירים',
  'no-call': 'המכשיר לא נמצא בשיחה הזאת',
  'parent-only': 'השתקה מרחוק אפשרית רק ממכשיר של הורה',
  // a recorded message (the `media` command): why the tablet did not show it
  'no-drive': 'המכשיר לא מחובר ל-Drive של המשפחה',
  'no-file': 'ההקלטה לא נמצאה ב-Drive של המשפחה',
  drive: 'המכשיר לא הצליח לקרוא מ-Drive — נסו שוב',
  'no-play': 'המכשיר לא מצליח לנגן את ההקלטה',
  // the location read (v1.3.0, §14.3): every refusal a `locate` can end with. The sentences are
  // locationlogic.LOCATE_REFUSAL_TEXT's, word for word — this module imports nothing, so a test
  // pins the two tables equal. A locate's code is `loc-` + the locationlogic key (locateAckCode).
  'loc-native': 'במכשיר הזה אין מיקום',
  'loc-not-armed': 'איתור המיקום כבוי במכשיר שהתבקש',
  'loc-not-foreground': 'המכשיר לא פתוח כרגע',
  'loc-no-permission': 'אין הרשאת מיקום במכשיר שהתבקש',
  'loc-covered': 'משהו מכסה את האפליקציה במכשיר (שיחה, סרטון במסך מלא או אתר פתוח) — נסו שוב כשייסגר',
  'loc-busy': 'המכשיר כבר קורא את המיקום — נסו שוב בעוד רגע',
  'loc-queued': 'המיקום נקרא, והשמירה בדרייב עדיין נמשכת — הוא יופיע בהיסטוריה כשתסתיים',
  'loc-timeout': 'לא התקבל מיקום בזמן — ייתכן שהמכשיר בתוך מבנה; נסו שוב',
  'loc-disabled': 'שירותי המיקום כבויים במכשיר — צריך להדליק אותם בהגדרות המכשיר',
  'loc-error': 'לא הצלחנו לקרוא את המיקום',
  // the device-administrator screen-off (v1.3.0): the tablet was never made a device administrator
  noadmin: 'מנהל המכשיר לא פעיל במכשיר — ההורים צריכים להפעיל אותו בטאבלט עם קוד ההורים',
  // the tablet's own handler did not answer within its ceiling. It may still finish — so
  // this is neither "done" nor "not done", and it is never said as either
  slow: 'המכשיר לא ענה בזמן — ייתכן שהפעולה בוצעה',
  error: 'שגיאה בביצוע'
});

/** Answers that are said AS THEY ARE, with no "not done" in front: a swallowed double press
 *  was done (by the first press), and a slow handler may yet be. */
// 'loc-queued': the location WAS read and its save goes on after the answer (v1.3.0 review)
const SAID_AS_IS = Object.freeze(['dup', 'slow', 'loc-queued']);

/**
 * The code a FAILED action is reported under: one of the catalog's, and never 'ok'. What
 * the app's own handler answered is not trusted to be either. A code nobody knows could
 * not be kept until its receipt is written (noteResult keeps known codes only), so a
 * session that ended under the write lost the answer; and a failure that calls itself
 * 'ok' would reach the parent as "done ✓".
 */
export function failureCode(code) {
  return typeof code === 'string' && code !== 'ok' && Object.prototype.hasOwnProperty.call(ACK_CODES, code) ? code : 'error';
}

/**
 * How a want that WAS applied can end on the device itself, with no newer request: the
 * parent's code released it there, its timer ran out, or a parent replaced it there with a
 * lock of their own. The device reports the word in its status (`want[name].st`, in place
 * of 'applied'); the phone that asked says the sentence. A lock a child opened with a code
 * they were never meant to know is exactly the thing a parent must not read as "done ✓✓".
 */
export const WANT_ENDINGS = Object.freeze({
  released: 'שוחרר במכשיר עצמו, עם קוד ההורים',
  ended: 'הסתיים',
  changed: 'הוחלף במכשיר עצמו, עם קוד ההורים'
});

export function isWantEnding(word) {
  return typeof word === 'string' && Object.prototype.hasOwnProperty.call(WANT_ENDINGS, word);
}

export function makeAck({ at, ok, code, from } = {}) {
  const stamp = Number(at);
  if (!isId(from) || !Number.isFinite(stamp) || stamp <= 0) return null;
  const c = typeof code === 'string' && Object.prototype.hasOwnProperty.call(ACK_CODES, code) ? code : (ok ? 'ok' : 'error');
  return { v: REMOTE_PROTO, at: Math.floor(stamp), ok: ok === true && c === 'ok', code: c, from };
}

export function readAck(o) {
  if (!isObj(o) || o.v !== REMOTE_PROTO) return null;
  const at = Number(o.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  const code = typeof o.code === 'string' && Object.prototype.hasOwnProperty.call(ACK_CODES, o.code) ? o.code : 'error';
  // `ok` is DERIVED from the code: a blob claiming ok:true with a failure code must not
  // paint a green tick on the parent's screen
  return { at: Math.floor(at), ok: code === 'ok', code, from: isId(o.from) ? o.from : null };
}

/** The sentence the parent reads under a command. */
export function ackText(ack) {
  if (!ack) return '';
  return ACK_CODES[ack.code] || ACK_CODES.error;
}

/**
 * How a device's "no" reads, wherever it is shown (the feedback line, a desired state, the
 * activity log): "not done — <why>". THREE exceptions (SAID_AS_IS) — the third, 'loc-queued', is a
 * location that WAS read while its save still runs: a repeat the "same press"
 * window swallowed is not a failure — the first press DID it — and a handler that ran out
 * of time may still finish, so "not done" would be a guess. Both are said as what they
 * are. An unknown code is the generic error, never the raw word.
 */
export function refusalText(code) {
  if (SAID_AS_IS.includes(code)) return ACK_CODES[code];
  return 'לא בוצע — ' + (typeof code === 'string' && Object.prototype.hasOwnProperty.call(ACK_CODES, code) && code !== 'ok'
    ? ACK_CODES[code] : ACK_CODES.error);
}

/**
 * May this command act on the screen the tablet is showing NOW? → null (go ahead), or the
 * ACK code that says why not. The handler still answers for what only it can know (is a
 * video mounted, does the key exist) — this is the part that is a RULE, not a lookup:
 *
 *  - `parentScreen`: the parent screen, or its code screen, is open ON THE TABLET — a
 *    parent is holding it. Nothing may navigate or start a video under their hands.
 *    Sound, volume, a message and a lock still obey: none of them moves the screen.
 *  - `locked`: a rest break is on screen. A break that a remote "resume" could end would
 *    not be a break, so everything that STARTS a video or leaves the lock screen is
 *    refused; pausing, stopping and leaving the app are not. A CALL is refused under a lock too,
 *    unless its sender is a parent's device (`callerParent`, the rule of 27.12.2026): a rest keeps
 *    every other device's call away, and a parent may still reach the tablet.
 *  - `busy`: the tablet is in the middle of something that owns the screen for a moment —
 *    the loading screen of a profile being opened, or a dialog waiting for an answer. New
 *    content put under it would be a video playing behind a question (or, for the loading
 *    screen, a watch page stacked on a view that is about to be reset). The same set as
 *    `locked`, for the same reason: silence, a stop and leaving the app need no screen.
 *  - `hasProfile`: no child is chosen yet (the picker) — there is no library to act on.
 *
 * The order is the answer a parent can act on first: an open parent screen explains more
 * than "busy", "busy" more than "locked", and "locked" more than "no profile".
 */
// `call` (v1.3.0): a ring is refused under the parent's screen, and under a busy card like any other
// change of what the child is doing. Under a LOCK it is refused too — unless its sender is a parent's
// device (`callerParent`, the rule of 27.12.2026): a rest keeps every other device's call away, and a
// parent may still reach the tablet.
const MOVES_SCREEN = Object.freeze(['play', 'next', 'stop', 'home', 'profile', 'exit', 'call']);
const STARTS_VIDEO = Object.freeze(['play', 'resume', 'next']);
const CHANGES_CONTENT = Object.freeze([...STARTS_VIDEO, 'home', 'profile', 'call']);
const NEEDS_PROFILE = Object.freeze(['play', 'pause', 'resume', 'next', 'stop', 'home', 'refresh']);

export function commandGate(type, { parentScreen = false, locked = false, hasProfile = true, busy = false, callerParent = false, callLocked = false } = {}) {
  if (!isCommandType(type)) return 'unsupported';
  if (parentScreen === true && (MOVES_SCREEN.includes(type) || STARTS_VIDEO.includes(type))) return 'parent-screen';
  if (busy === true && CHANGES_CONTENT.includes(type)) return 'busy';
  if (locked === true && CHANGES_CONTENT.includes(type) && !(type === 'call' && callerParent === true)) return 'locked';
  // v1.3.2: the call's own lock check over EVERY lock the tablet is under (the rest break, a phone's lock, a folder or
  // site lock: the windows of callLockWindows). A call from a device that is not a parent's is refused under any of them.
  if (callLocked === true && type === 'call' && callerParent !== true) return 'locked';
  // v1.3.2: a look (the call's filter or avatar) is refused under ANY lock, a parent's included: it is a change of
  // what the child's picture shows, and "respect every lock" is the rule, not a parent's exception.
  if ((locked === true || callLocked === true) && type === 'look') return 'locked';
  if (hasProfile !== true && NEEDS_PROFILE.includes(type)) return 'no-profile';
  return null;
}

/**
 * The call's LOCK WINDOWS (v1.3.2, docs/REMOTE_CONTROL.md §14.5). The tablet keeps the instants it is locked as
 * [from, until) pairs of absolute ms in its native store, so the native ring can refuse a call from a device that
 * is not a parent's WITHOUT the app open. FOREVER is the largest integer that JSON and Java both read exactly: a
 * lock that holds until released is a window that never ends.
 */
export const CALL_LOCK_FOREVER = Number.MAX_SAFE_INTEGER;

// One window as a [from, until) pair, or null: both numbers, finite, from >= 0 and until after from.
function callLockPair(w) {
  if (!isObj(w)) return null;
  const { from, until } = w;
  if (!Number.isFinite(from) || !Number.isFinite(until) || from < 0 || until <= from) return null;
  return [from, until];
}

/**
 * PURE: the windows a call's ring must respect, from the tablet's three lock sources (`scheduled` the rest break,
 * `remote` a phone's standing lock, `contain` a folder, sites or site lock), each `{from, until}` or absent. A window
 * that is over at `now` is dropped, and so is one that is empty or backwards. -> [[from, until], …]
 */
export function callLockWindows(sources, now = Date.now()) {
  const s = isObj(sources) ? sources : {};
  const out = [];
  for (const key of ['scheduled', 'remote', 'contain']) {
    // a source is one window, or a LIST of them (v1.3.2 review B1: with no profile chosen, every profile's rest break and containment)
    const list = Array.isArray(s[key]) ? s[key] : [s[key]];
    for (const w of list) {
      const pair = callLockPair(w);
      if (pair && pair[1] > now) out.push(pair);
    }
  }
  return out;
}

/** PURE: does a window list hold `now`? [from, until): `from` is inside, `until` is outside. Junk holds nothing. */
export function callLockedAt(windows, now) {
  if (!Array.isArray(windows) || !Number.isFinite(now)) return false;
  return windows.some((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])
    && p[0] <= now && now < p[1]);
}

/**
 * PURE (v1.3.2, decision 2): is this tablet RESTING at `now` — its phone's standing lock, or its profile's rest break,
 * HOLDING then? The rest edge (app.js pushCallLock) reads this and nothing softer: a break still COUNTING DOWN, or a lock
 * that has not begun, is not a rest yet. The native ring's windows keep the predicted ones (callLockWindows); the edge must
 * not, or a call that is up when a countdown is armed would end at the arming, and a call started during the countdown
 * would never end at the break.
 */
export function restingNow({ remote = null, scheduled = null } = {}, now = Date.now()) {
  return callLockedAt(callLockWindows({ remote, scheduled }, now), now);
}

/**
 * PURE (v1.3.2, review findings 5–6): does a REFUSED call end this device's native ring? CallRingService has no session id,
 * so the stop is the device's own: a refusal ends the ring a wake may have started ("a refused call ends it", CLAUDE.md).
 * Two refusals do not: 'not-foreground' — the app is not on the screen, so the native ring IS the ring, and the caller's
 * own wake asks again; and 'locked' — a non-parent's call under a lock never rang natively (CallRingService refused it
 * silently), so a stop would silence a parent's ring. Anything that is not a refusal code ends nothing.
 */
export function refusalEndsNativeRing(code) {
  return typeof code === 'string' && code !== '' && code !== 'ok' && code !== 'not-foreground' && code !== 'locked';
}

/**
 * PURE: the window a phone's standing lock holds, from the tablet's own record `{startAt, until, tablet}` (app.js
 * `remote:lock`). `until` 0 is until released and reads as the forever end. Off, expired or junk → null; a lock
 * that has not begun yet keeps its start.
 */
export function remoteLockWindow(lock, now = Date.now()) {
  const ev = evalRemoteLock(lock, now);
  if (ev.phase === 'off') return null; // evalRemoteLock reports an expired lock as 'off' too
  const until = Number(lock.until);
  return { from: Number(lock.startAt), until: until === 0 ? CALL_LOCK_FOREVER : until };
}

/**
 * "Turn remote control on" — what to do with what the backup pull found.
 *
 * The family key travels to the other devices inside the Drive backup and nowhere else, so:
 *  - no backup on this device      → 'need-backup' (a key that cannot travel pairs nothing);
 *  - a key is already in the family's settings → 'adopt' (another device switched the
 *    feature on first — minting a second key would split the family into two mailboxes);
 *  - none, and the backup was READ  → 'mint';
 *  - none, but the backup could not be read → 'retry'. Minting blind is the dangerous
 *    direction: by last-writer-wins it would replace the key every other device uses, and
 *    they would all fall silent until their next pull.
 */
export function enablePlan({ hasKey = false, backupOn = false, pulled = false } = {}) {
  if (backupOn !== true) return 'need-backup';
  if (hasKey === true) return 'adopt';
  return pulled === true ? 'mint' : 'retry';
}

/** The shape of an owner binding: SHA-256 in lowercase hex (remotecrypto.keyOwnerBinding, ownerBinding). */
export const OWNER_BINDING_RE = /^[0-9a-f]{64}$/;

/**
 * PURE (isolation, R7/R8): which Google account a family key belongs to, judged on THIS device.
 *   'none'      no family key here — nothing to protect
 *   'unknown'   a key is here, and this device cannot say which account it is signed into
 *   'unclaimed' no binding yet (every key minted before owners existed), or a binding an OLDER build
 *               wrote (`legacy`, the account's binding without the key): its owner is unproven until
 *               the account's own document is seen holding the same key
 *   'mine'      bound to this account AND to this key: `mine` is keyOwnerBinding(account, key)
 *   'foreign'   bound to ANOTHER account, or to another key: inert here, never uploaded to any document
 * v1.3.1 binds the key itself (review item 1): a merge that puts one device's key beside another
 * account's binding cannot make the key look like this account's.
 */
export function ownerVerdict({ key = '', bound = '', mine = '', legacy = '' } = {}) {
  if (typeof key !== 'string' || key === '') return 'none';
  if (typeof mine !== 'string' || !OWNER_BINDING_RE.test(mine)) return 'unknown';
  if (typeof bound !== 'string' || bound === '') return 'unclaimed';
  if (bound === mine) return 'mine';
  if (typeof legacy === 'string' && OWNER_BINDING_RE.test(legacy) && bound === legacy) return 'unclaimed';
  return 'foreign';
}

/**
 * PURE: what a push does with the family key entries. `needRemote` is answered BEFORE the read:
 * a key whose owner is unproven or foreign needs the account's own document, so
 * the merge keeps the entries the account already holds instead of overwriting them with this
 * device's withheld bag. After the read, `claim` means the account's document holds this exact
 * key — the key is the account's, so this device writes its binding and the push carries it.
 */
export function familyKeyPushPlan({ verdict = 'none', key = '', documentKey = '' } = {}) {
  if (verdict === 'none' || verdict === 'mine') return { needRemote: false, withhold: false, claim: false };
  if (verdict === 'unclaimed' && key !== '' && documentKey === key) return { needRemote: true, withhold: false, claim: true };
  return { needRemote: true, withhold: true, claim: false };
}

export const ROLES = Object.freeze(['controlled', 'parent']);

/** The registry card of one device. Every field is display text or a flag — clipped and
 *  typed here, so the screen that draws it can never be handed a megabyte or an object. */
export function readDeviceRecord(o) {
  if (!isObj(o) || o.v !== REMOTE_PROTO) return null;
  const at = Number(o.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  return {
    at: Math.floor(at),
    name: clipText(o.name, 40),
    model: clipText(o.model, 60),
    // an unknown role reads as CONTROLLED — the default, and the one that shows the device
    role: o.role === 'parent' ? 'parent' : 'controlled',
    app: clipText(o.app, 20),
    tv: o.tv === true,
    // v1.3.0 — the device's FCM registration token, so a parent's phone can WAKE a closed app
    // (§14.3). Written with the card, which is what an offline device leaves behind. A bounded
    // string or null: a token can wake the device, not read it, and nothing else travels here.
    fcm: typeof o.fcm === 'string' && o.fcm.length > 0 && o.fcm.length <= 300 ? o.fcm : null
  };
}

export function makeDeviceRecord(rec, { at } = {}) {
  const r = readDeviceRecord({ ...(isObj(rec) ? rec : {}), v: REMOTE_PROTO, at });
  return r ? { v: REMOTE_PROTO, ...r } : null;
}

/**
 * The live status a tablet publishes while a parent is watching. Read TOTALLY: this object
 * is drawn straight onto the parent's screen.
 */
export function readStatus(o) {
  if (!isObj(o) || o.v !== REMOTE_PROTO) return null;
  const at = Number(o.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  const play = isObj(o.play) && typeof o.play.key === 'string' && o.play.key
    ? {
      key: o.play.key.slice(0, 200),
      title: clipText(o.play.title, 120),
      pos: clampInt(o.play.pos, 0, 360000, 0),
      dur: clampInt(o.play.dur, 0, 360000, 0),
      paused: o.play.paused === true
    } : null;
  const lock = isObj(o.lock)
    ? {
      forever: o.lock.forever === true,
      // SERVER-clock times, so the parent's countdown does not depend on either device clock
      until: clampInt(o.lock.until, 0, Number.MAX_SAFE_INTEGER, 0),
      startsAt: clampInt(o.lock.startsAt, 0, Number.MAX_SAFE_INTEGER, 0),
      remote: o.lock.remote === true,
      tablet: o.lock.tablet === true
    } : null;
  const contain = isObj(o.contain) && typeof o.contain.mode === 'string'
    ? {
      mode: clipText(o.contain.mode, 10),
      title: clipText(o.contain.title, 60),
      until: clampInt(o.contain.until, 0, Number.MAX_SAFE_INTEGER, 0)
    } : null;
  const want = {};
  if (isObj(o.want)) {
    for (const n of Object.keys(WANTS)) {
      const w = o.want[n];
      if (!isObj(w)) continue;
      const wat = Number(w.at);
      if (!Number.isFinite(wat) || wat <= 0) continue;
      want[n] = { at: Math.floor(wat), st: clipText(w.st, 20) };
    }
  }
  return {
    at: Math.floor(at),
    fg: o.fg === true,
    mode: o.mode === 'poll' ? 'poll' : 'sse',
    app: clipText(o.app, 20),
    profile: isObj(o.profile) && typeof o.profile.id === 'string'
      ? { id: o.profile.id.slice(0, 80), name: clipText(o.profile.name, 40) } : null,
    view: clipText(o.view, 20),
    folder: isObj(o.folder) && typeof o.folder.id === 'string' && o.folder.id
      ? { id: o.folder.id.slice(0, 200), title: clipText(o.folder.title, 60) } : null,
    play,
    vol: clampPct(o.vol),
    volMax: clampPct(o.volMax, 100),
    keys: o.keys === true,
    dim: clampInt(o.dim, 0, 100, 0),
    batt: clampPct(o.batt),
    chg: o.chg === true,
    lock,
    contain,
    kiosk: o.kiosk === true,
    // the overt peek on this device (v1.3.0): what it is doing. Anything else reads as 'off'
    // — the safe answer, and the one a parent's screen must not take for "capturing".
    peek: o.peek === 'capturing' || o.peek === 'armed' ? o.peek : 'off',
    // why the LAST capture ended (the phone writes the same line into its log) — or null
    peekWhy: typeof o.peekWhy === 'string' && hasOwn(PEEK_END_TEXT, o.peekWhy) ? o.peekWhy : null,
    // v1.3.0 — the live call, the device-admin right and the location switch on this device. An
    // unrecognised value reads as the safe answer: no call, no admin right, no location switch.
    // The call word: 'on' (calls switched on here, idle), 'ringing', 'live', or 'off' (the parent's switch).
    call: o.call === 'on' || o.call === 'ringing' || o.call === 'live' ? o.call : 'off',
    // v1.3.2 — the call-effects switch of THIS device (WANTS.fx): 'on' or 'off'. Anything else — an older tablet that
    // reports nothing — is null: the phone then shows the switch unchecked and disabled, with the note that the device has not reported yet (fxSwitchView).
    fx: o.fx === 'on' || o.fx === 'off' ? o.fx : null,
    // v1.3.2 (review B6): the tablet's screen as it reports it — true, false, or null for a tablet that says nothing
    // (an older build). Only an explicit false can make a request wait (remote.js wantInfo → screenWait); null never does.
    screen: o.screen === true ? true : o.screen === false ? false : null,
    admin: o.admin === true,
    loc: o.loc === 'armed' ? 'armed' : 'off',
    want
  };
}

export function makeStatus(st, { at } = {}) {
  const r = readStatus({ ...(isObj(st) ? st : {}), v: REMOTE_PROTO, at });
  return r ? { v: REMOTE_PROTO, ...r } : null;
}

/** "Connected now": a recent status that says the app is in the foreground. */
export function deviceOnline(stat, serverNow) {
  if (!stat || stat.fg !== true) return false;
  const age = serverNow - stat.at;
  return age > -MAX_FUTURE_MS && age <= ONLINE_WINDOW_MS;
}

/* ---------------- verdicts ---------------- */

export const DEDUP_MAX_SEC = 600;

/** The default "same press" window per command type, in seconds (0 = every send acts). */
export const DEDUP_DEFAULT_SEC = Object.freeze(
  Object.fromEntries(Object.entries(COMMANDS).map(([t, c]) => [t, c.dedup]))
);

/**
 * The parent's own dedup windows, stored as a JSON STRING in the synced settings (a string
 * because settings.mergeSettingEntry breaks an exact-timestamp tie by comparing
 * String(value) — and every object stringifies to "[object Object]", which would make the
 * merge order-dependent). Anything unreadable falls back to the defaults, per type.
 */
export function readDedupConfig(raw) {
  let o = null;
  if (typeof raw === 'string' && raw) { try { o = JSON.parse(raw); } catch { o = null; } }
  else if (isObj(raw)) o = raw;
  const out = {};
  for (const t of Object.keys(COMMANDS)) {
    out[t] = clampInt(isObj(o) ? o[t] : null, 0, DEDUP_MAX_SEC, DEDUP_DEFAULT_SEC[t]);
  }
  return out;
}

export function writeDedupConfig(cfg) { return JSON.stringify(readDedupConfig(cfg)); }

/**
 * May this command act? The ONE gate every received command passes.
 *
 *  - `dup-id`     the very same command was already handled (a redelivery, or a replay of
 *                 the node by someone holding only the mailbox address);
 *  - `old`        stamped at or below the REPLAY FLOOR — older than anything this device
 *                 still remembers handling. Refused whatever the clock says, so a clock
 *                 that was pushed backwards cannot make last week's command "fresh";
 *  - `future`     stamped beyond the tolerance ahead of the server clock — nonsense;
 *  - `expired`    older than its life: a late "pause" or "ring" is a surprise, not a control;
 *  - `dup-window` the same press again inside the parent's window for this type — the
 *                 window the command itself carries (the sender's setting, current as of
 *                 the press), else this device's own copy of the family's setting.
 *
 * `seen`: { cmdId: innerStamp }. `floor`: number. `recent`: { signature: lastRunAt }. All
 * device-local and persisted — a restart must not make yesterday's inbox executable again.
 */
export function commandVerdict({ cmd, cmdId, serverNow, seen, floor, recent, dedup } = {}) {
  if (!cmd || !isId(cmdId)) return { run: false, reason: 'bad' };
  const now = Number(serverNow);
  if (!Number.isFinite(now)) return { run: false, reason: 'bad' };
  if (isObj(seen) && Object.prototype.hasOwnProperty.call(seen, cmdId)) return { run: false, reason: 'dup-id' };
  const fl = Number(floor);
  if (Number.isFinite(fl) && fl > 0 && cmd.at <= fl) return { run: false, reason: 'old' };
  const age = now - cmd.at;
  if (age < -MAX_FUTURE_MS) return { run: false, reason: 'future' };
  if (age > cmd.ttl) return { run: false, reason: 'expired' };
  const own = clampInt(isObj(dedup) ? dedup[cmd.t] : null, 0, DEDUP_MAX_SEC, DEDUP_DEFAULT_SEC[cmd.t]);
  const carried = dedupWindowSec(cmd.dw);
  const win = (carried === null ? own : carried) * 1000;
  if (win > 0 && isObj(recent)) {
    const last = Number(recent[commandSignature(cmd)]);
    if (Number.isFinite(last) && now - last >= 0 && now - last < win) return { run: false, reason: 'dup-window' };
  }
  return { run: true, reason: 'ok' };
}

export function commandSignature(cmd) { return cmd.t + '|' + canonical(cmd.x); }

const SEEN_MAX = 300;

/**
 * Remember that a command was handled — whatever the verdict was (an expired command must
 * not be re-judged for ever either). Pure: returns a NEW { seen, recent, floor }.
 *
 * ⚠️ THE MEMORY IS KEYED TO THE COMMANDS' OWN STAMPS, NEVER TO THE CLOCK. An id is kept
 * while its stamp is above the floor, and the floor only ever RISES — to "the newest stamp
 * handled, minus REPLAY_WINDOW_MS". So forgetting an id and refusing its stamp are the same
 * event, and there is no moment at which a forgotten command could be delivered again.
 * (The first design expired ids by "now": a device whose clock estimate was pushed back
 * would then have accepted a command it had already forgotten.)
 *
 * `future: true` (the verdict said the stamp is ahead of the clock): the id is remembered
 * but must NOT raise the floor — one nonsense stamp would otherwise make every honest
 * command after it "old".
 */
export function noteCommand(state, { cmd, cmdId, serverNow, ran = false, future = false } = {}) {
  const prevSeen = isObj(state) ? state.seen : null;
  const prevRecent = isObj(state) ? state.recent : null;
  const now = Number(serverNow) || 0;
  let floor = isObj(state) && Number.isFinite(Number(state.floor)) ? Math.max(0, Number(state.floor)) : 0;
  const seen = {};
  for (const [id, at] of Object.entries(isObj(prevSeen) ? prevSeen : {})) {
    if (Number.isFinite(Number(at))) seen[id] = Number(at);
  }
  if (isId(cmdId) && cmd) {
    seen[cmdId] = cmd.at;
    if (!future) floor = Math.max(floor, cmd.at - REPLAY_WINDOW_MS);
  }
  for (const id of Object.keys(seen)) {
    if (seen[id] <= floor) delete seen[id]; // the floor refuses these from now on
  }
  // bounded: a flood must not grow the store. Whatever is dropped by COUNT lifts the floor
  // to its own stamp, so it stays refused.
  const ids = Object.keys(seen);
  if (ids.length > SEEN_MAX) {
    ids.sort((a, b) => seen[a] - seen[b]);
    for (const id of ids.slice(0, ids.length - SEEN_MAX)) {
      floor = Math.max(floor, seen[id]);
      delete seen[id];
    }
    for (const id of Object.keys(seen)) {
      if (seen[id] <= floor) delete seen[id];
    }
  }
  // The "same press" window is a courtesy, not a defence — it may use the clock.
  const recent = {};
  for (const [sig, at] of Object.entries(isObj(prevRecent) ? prevRecent : {})) {
    if (now - Number(at) < DEDUP_MAX_SEC * 1000 && now - Number(at) >= 0) recent[sig] = Number(at);
  }
  if (ran && cmd) recent[commandSignature(cmd)] = now;
  return { seen, recent, floor };
}

/** How many results are kept (the newest, by id — ids sort by time). */
export const RESULTS_MAX = 60;

/**
 * Remember HOW a handled command ended — next to the fact that it was handled. Pure:
 * returns a NEW { cmdId: code }.
 *
 * `seen` alone makes a command run at most once; it says nothing about what to answer.
 * Without this, a receipt whose write was lost (the network dropped under the answer, the
 * app was killed between "ran" and "answered") was lost for good: on the next look the
 * command was "already handled", was deleted in silence, and the phone read "no answer"
 * for something that had run. With it, the same look re-sends the recorded answer.
 *
 * Kept only for ids still in `seen` — once an id is forgotten the replay floor refuses its
 * stamp, so nobody can ask for its receipt again — and bounded by count besides.
 */
export function noteResult(res, seen, cmdId, code) {
  const live = isObj(seen) ? seen : {};
  const out = {};
  for (const [id, c] of Object.entries(isObj(res) ? res : {})) {
    if (typeof c === 'string' && isId(id) && Object.prototype.hasOwnProperty.call(live, id)) out[id] = c;
  }
  if (isId(cmdId) && typeof code === 'string' && Object.prototype.hasOwnProperty.call(ACK_CODES, code)) out[cmdId] = code;
  const ids = Object.keys(out);
  if (ids.length > RESULTS_MAX) {
    ids.sort();
    for (const id of ids.slice(0, ids.length - RESULTS_MAX)) delete out[id];
  }
  return out;
}

/**
 * Should a want be applied? Only when its stamp is NEWER than the last one this tablet
 * acted on for that name — which is also what defeats "delete the node, then replay last
 * week's lock": the replay's stamp is not newer.
 *
 * A stamp AHEAD of the clock beyond the tolerance is refused and NOT consumed: accepting
 * it would move "the last stamp acted on" into the future, and every honest want after it
 * would read as stale until real time caught up.
 */
export function wantVerdict({ want, lastAt, serverNow } = {}) {
  if (!want) return 'bad';
  const now = Number(serverNow);
  if (!Number.isFinite(now)) return 'bad';
  if (want.at - now > MAX_FUTURE_MS) return 'future';
  const last = Number(lastAt) || 0;
  return want.at > last ? 'apply' : 'stale';
}

/**
 * The stamp a NEW desired state carries: the server clock — but always LATER than every
 * stamp this device knows that node has already held: what it sent there last, what still
 * waits in its queue, what the tablet reports having acted on.
 *
 * The tablet applies a want only when its stamp is NEWER than the last one it acted on
 * (wantVerdict), so a stamp that is not newer is a press that silently does nothing. Two
 * presses in one millisecond, or a clock estimate corrected backwards by a second between
 * them, were exactly that: "release" pressed after "lock", both written, and the tablet
 * kept the lock while the phone said "sent ✓".
 *
 * A known stamp more than MAX_FUTURE_MS AHEAD of the clock is not chased: it is nonsense
 * (written on a clock estimate that was wrong), the tablet refuses it as 'future', and
 * stamping past it would carry the poison forward for ever.
 */
export function nextWantStamp(serverNow, ...known) {
  const now = typeof serverNow === 'number' && Number.isFinite(serverNow) ? Math.floor(serverNow) : 0;
  let at = now;
  for (const k of known) {
    if (typeof k !== 'number' || !Number.isFinite(k) || k - now > MAX_FUTURE_MS) continue;
    if (k >= at) at = Math.floor(k) + 1;
  }
  return at;
}

/**
 * Resolve a `lock` want against the server clock.
 *  → { kind:'clear' }                           release
 *  → { kind:'expired' }                         its whole window already passed (the tablet
 *                                               was off) — do nothing, never lock "late"
 *  → { kind:'set', startInMs, remainingMs, forever, tablet }
 * `startInMs` > 0 is the "N more minutes, then rest" countdown.
 */
export function lockPlan(want, serverNow) {
  if (!want || !isObj(want.x)) return { kind: 'bad' };
  if (want.x.on !== true) return { kind: 'clear' };
  const now = Number(serverNow);
  if (!Number.isFinite(now)) return { kind: 'bad' };
  const start = want.at + (want.x.afterMs || 0);
  const forever = !(want.x.durationMs > 0);
  if (!forever && now >= start + want.x.durationMs) return { kind: 'expired' };
  // A stamp from the "future" (inside the tolerance) must not stretch the lock: the start
  // is never placed later than the sender asked for, counted from NOW.
  const startInMs = Math.min(Math.max(0, start - now), want.x.afterMs || 0);
  const remainingMs = forever ? 0 : Math.min(want.x.durationMs, start + want.x.durationMs - Math.max(start, now));
  return { kind: 'set', startInMs, remainingMs, forever, tablet: want.x.tablet === true };
}

/** Resolve a `contain` want the same way. → clear | expired | set{mode, folderId, remainingMs, forever} */
export function containPlan(want, serverNow) {
  if (!want || !isObj(want.x)) return { kind: 'bad' };
  // the one release is 'off'; a mode this build does not know is REFUSED by this rule too, never read as a release (v1.3.2).
  // The catalog read refuses it first (readWant), so the engine never gets here with one — this line holds on its own.
  if (want.x.mode === 'off') return { kind: 'clear' };
  if (want.x.mode !== 'app' && want.x.mode !== 'folder' && want.x.mode !== 'site') return { kind: 'bad' };
  const now = Number(serverNow);
  if (!Number.isFinite(now)) return { kind: 'bad' };
  const forever = !(want.x.durationMs > 0);
  if (!forever && now >= want.at + want.x.durationMs) return { kind: 'expired' };
  const remainingMs = forever ? 0 : Math.min(want.x.durationMs, want.at + want.x.durationMs - now);
  const plan = { kind: 'set', mode: want.x.mode, folderId: want.x.folderId || null, remainingMs, forever };
  if (want.x.mode === 'site') {
    plan.siteId = want.x.siteId;
    // a want from before v1.3.0 has no grain: the whole site, as it always was (no key is added for it)
    if (want.x.grain === 'page') plan.grain = 'page';
  }
  return plan;
}

/** The shape of an approved site's id: the tablet's own shortcut ids, `sc:` + 8 hex digits. */
export const SITE_ID_RE = /^sc:[0-9a-f]{8}$/;

/** The first app version that can lock a child to an approved website (the `site` mode). */
export const SITE_LOCK_FROM = '1.2.1';

/** The first app version that can lock a child to the PAGE they are on (the `page` grain of a site lock). */
export const PAGE_LOCK_FROM = '1.3.0';

function semver(s) {
  const m = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})(?:[-+].*)?$/.exec(typeof s === 'string' ? s.trim() : '');
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/**
 * May a SITE lock be sent to a tablet on this app version? An app that predates the mode reads
 * an unknown `contain` mode as a RELEASE (WANTS.contain.read) and acknowledges it as done — so
 * the phone must refuse to send it, never send and hope. An unknown version is refused too.
 */
export function siteLockSupported(appVersion) {
  return versionAtLeast(appVersion, SITE_LOCK_FROM);
}

/**
 * May a PAGE lock be sent to a tablet on this app version? Before 1.3.0 the tablet reads a site lock
 * without its grain, so a page request would lock the WHOLE site and be acknowledged as done. The
 * phone therefore disables the page button below PAGE_LOCK_FROM, and for an unknown version too.
 */
export function pageLockSupported(appVersion) {
  return versionAtLeast(appVersion, PAGE_LOCK_FROM);
}

/** Why a peek ENDED, in the parent's words — the activity log's line for it. The reasons are
 *  peeklogic.PEEK_END_REASONS; a test pins that the two lists are the same. */
export const PEEK_END_TEXT = Object.freeze({
  parent: 'הסתיימה בעצירה של ההורים',
  timeout: 'הסתיימה אחרי שתי דקות',
  background: 'הסתיימה: האפליקציה ירדה מהמסך',
  covered: 'הסתיימה: מסך אחר נפתח במכשיר',
  disarmed: 'הסתיימה: ההצצה כובתה במכשיר',
  error: 'הסתיימה בשגיאה'
});

export function peekEndText(reason) {
  return hasOwn(PEEK_END_TEXT, reason) ? PEEK_END_TEXT[reason] : PEEK_END_TEXT.error;
}

/**
 * What the parent's phone may offer for the overt peek on ONE tablet — decided here so the
 * panel only draws it. `known` is false until a status has been read from that tablet: the
 * honest answer then is "no word yet", never "off". An older app gets no peek at all.
 * → { enabled, text }.
 */
export function peekOffer({ version = '', state = 'off', known = false } = {}) {
  if (!peekSupported(version)) return { enabled: false, text: 'ההצצה זמינה מגרסה ' + PEEK_FROM + ' ומעלה של האפליקציה — עדכנו את הטאבלט' };
  if (known !== true) return { enabled: false, text: 'עוד אין מידע מהטאבלט על ההצצה — פתחו את הלשונית כדי לקבל אותו' };
  if (state === 'capturing') return { enabled: false, text: 'הצצה פועלת עכשיו בטאבלט' };
  if (state === 'armed') return { enabled: true, text: 'ההצצה מאושרת בטאבלט — אפשר להתחיל' };
  return { enabled: false, text: 'ההצצה לא מאושרת בטאבלט — ההורים צריכים להפעיל אותה שם, עם קוד ההורים' };
}

/* ---------------- the overt peek, in the parent's words (v1.3.0) ----------------
 * Pure: the panel shows only what these say, and a test reads every one of them. None names a
 * capture API — what the parent reads is what the tablet SHOWS (the banner, the chime), never
 * what the app can do. */

/* The viewer's own refusals: a start that never reached the tablet, or a tablet that did not answer.
 * Every code the tablet can give a start is in ACK_CODES above — one set of words for every refusal. */
const PEEK_LOCAL_REFUSAL = Object.freeze({
  'no-ack': 'הטאבלט לא ענה, וייתכן שהוא לא מחובר. ההצצה לא התחילה',
  write: 'הבקשה לא נשלחה. בדקו את החיבור ונסו שוב',
  ended: 'ההצצה הסתיימה לפני שהתחילה',
  error: 'ההצצה לא התחילה'
});

/** Why a peek did not start, in words. 'ok' is never a refusal; an unknown code reads as the plain "did not start". */
export function peekRefusalText(code) {
  if (code !== 'ok' && hasOwn(ACK_CODES, code)) return ACK_CODES[code];
  return hasOwn(PEEK_LOCAL_REFUSAL, code) ? PEEK_LOCAL_REFUSAL[code] : PEEK_LOCAL_REFUSAL.error;
}

/** The viewer's phase in words. idle — and any phase not named here — says nothing. */
export function peekPhaseText(phase, why = '') {
  switch (phase) {
    case 'starting': return 'מפעיל את ההצצה בטאבלט…';
    case 'connecting': return 'מתחבר לתצוגה החיה…';
    case 'live': return 'ההצצה חיה. הטאבלט מציג הודעה על המסך';
    case 'nolink': return 'אין תצוגה חיה כרגע: מחוץ לרשת הבית, או שההצצה כבר נעצרה בטאבלט. ההקלטה תגיע ל-Drive ותופיע ברשימה';
    case 'ended': return 'ההצצה הסתיימה. ההקלטה נשלחת ל-Drive ותופיע ברשימה כשתהיה מוכנה';
    case 'refused': return peekRefusalText(why);
    default: return '';
  }
}

/** What the tablet's own switch answered (arm → 'armed', disarm → 'ok'), in words. */
export function peekArmText(r) {
  const code = r && typeof r === 'object' ? r.code : '';
  if (code === 'armed') return 'ההצצה מאושרת במכשיר הזה. היא תישאר מאושרת עד כיבוי ידני, או עד הפעלה מחדש של האפליקציה';
  if (code === 'ok') return 'ההצצה כובתה במכשיר הזה';
  if (code === 'denied') return 'לא ניתנה הרשאה למצלמה ולמיקרופון, וההצצה לא אושרה';
  if (code === 'native') return 'ההצצה לא נתמכת במכשיר הזה';
  return 'לא בוצע. נסו שוב';
}

/** The tablet's switch and the last peek that ended on it, in words (this device's own row). */
export function peekSelfText(state, why = null) {
  if (state === 'capturing') return 'הצצה פועלת עכשיו. הטאבלט מציג הודעה על המסך ומשמיע צליל.';
  const last = why ? ' ' + peekEndText(why) + '.' : '';
  if (state === 'armed') return 'ההצצה מאושרת. ההורים יכולים להתחיל אותה מהטלפון שלהם.' + last;
  return 'ההצצה כבויה במכשיר הזה. כדי להפעיל אותה, אשרו כאן: המערכת תבקש הרשאה למצלמה ולמיקרופון.' + last;
}

/** One clip's line in the parent's list: when it was made, how big, until when it is kept. */
export function peekClipLine(clip) {
  const at = clip && Number.isFinite(clip.at) && clip.at > 0 ? clip.at : 0;
  const when = at ? new Date(at).toLocaleString('he-IL', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'בלי תאריך';
  const size = clip && Number.isFinite(clip.size) && clip.size > 0 ? (clip.size / 1048576).toFixed(1) + ' MB' : '';
  const keep = clip && Number.isFinite(clip.keepUntil) && clip.keepUntil > 0
    ? 'נשמרת עד ' + new Date(clip.keepUntil).toLocaleDateString('he-IL') : '';
  return [when, size, keep].filter(Boolean).join(' · ');
}

/** A clip that would not play: the download, or the family key that opens it. */
export function peekClipErrorText(code) {
  if (code === 'download') return 'לא הצלחנו להוריד את ההצצה מ-Drive. נסו שוב';
  if (code === 'open') return 'ההצצה לא נפתחה, כי המפתח של המשפחה לא זמין עכשיו';
  return 'לא ניתן להפעיל את ההצצה עכשיו';
}

/** The first app version that can run the overt peek (the tablet's `peek` command, and the
 *  phone's section for it). Its release number is the user's to confirm at release. */
export const PEEK_FROM = '1.3.0';

/** May a peek be sent to a tablet on this app version? An unknown version is refused too —
 *  an old tablet would answer `bad` (or nothing), and the parent would be told nothing about
 *  a camera that was never asked. */
export function peekSupported(appVersion) {
  return versionAtLeast(appVersion, PEEK_FROM);
}

/** The v1.3.0 features that a phone may send to a tablet (docs/REMOTE_CONTROL.md §14.3–§14.4).
 *  Each has its own name, so a future release can move one without moving the others. An
 *  unknown version is refused — an old tablet answers `bad`, or nothing, and the parent would
 *  be told nothing about a call or a location that was never asked. */
export const CALLS_FROM = '1.3.0';
export const SCREEN_FROM = '1.3.0';
export const LOCATE_FROM = '1.3.0';
export function callsSupported(appVersion) { return versionAtLeast(appVersion, CALLS_FROM); }

/**
 * The kind of wake a command needs before it can reach a tablet (v1.3.2, §14.3): 'call' for a RING — the
 * relay's {c:'call'} request, which makes the tablet's own call ring sound (CallRingService) instead of the plain
 * notification — and null for everything else. A call's cancel is null too: remotehost decides that a cancel
 * needs no wake at all. Total.
 */
export function callWakeKind(type, value) {
  return type === 'call' && isObj(value) && value.action === 'ring' ? 'call' : null;
}
export function screenSupported(appVersion) { return versionAtLeast(appVersion, SCREEN_FROM); }
export function locateSupported(appVersion) { return versionAtLeast(appVersion, LOCATE_FROM); }

/** The first app version whose tablet holds the call-effects switch (WANTS.fx, REMOTE_CONTROL.md §14.4b). The release
 *  number is the user's to confirm: package.json stays 1.3.1 in this tree, so a 1.3.1 build — a -dev one included — is
 *  older than this and is NOT offered the switch. An unknown version is not offered it either. */
export const FX_FROM = '1.3.2';
export function fxSupported(appVersion) { return versionAtLeast(appVersion, FX_FROM); }

/** The first app version that honours the profile's add-ons switch (calllogic.VIDEO_EFFECTS_KEY, docs/REMOTE_CONTROL.md §14.4c).
 *  A tablet below it never reads that switch, so its calls keep the device's own effects switch alone: the parent's settings
 *  say so for each such tablet. An unknown version is not known to honour it either. */
export const ADDONS_FROM = '1.4.0';
export function addonsSupported(appVersion) { return versionAtLeast(appVersion, ADDONS_FROM); }

/** Is `appVersion` (x.y.z) at least `minVersion`? A version that cannot be read is at least nothing. */
function versionAtLeast(appVersion, minVersion) {
  const v = semver(appVersion);
  const min = semver(minVersion);
  if (!v || !min) return false;
  for (let i = 0; i < 3; i++) if (v[i] !== min[i]) return v[i] > min[i];
  return true;
}

/**
 * The tablet's OWN record of a remote lock, evaluated against its local clock.
 * `lock` = { startAt, until, tablet } in LOCAL milliseconds; `until` 0 = until released.
 *  → { phase:'off'|'counting'|'locked', msLeft, forever, tablet, expired }
 * Junk reads as OFF — a corrupted record must never lock a tablet (the exitLockOn rule).
 */
export function evalRemoteLock(lock, now = Date.now()) {
  const off = { phase: 'off', msLeft: 0, forever: false, tablet: false, expired: false };
  if (!isObj(lock)) return off;
  const startAt = Number(lock.startAt);
  const until = Number(lock.until);
  if (!Number.isFinite(startAt) || startAt <= 0 || !Number.isFinite(until) || until < 0) return off;
  const tablet = lock.tablet === true;
  if (until > 0 && now >= until) return { ...off, expired: true };
  if (now < startAt) return { phase: 'counting', msLeft: startAt - now, forever: false, tablet, expired: false };
  if (until === 0) return { phase: 'locked', msLeft: 0, forever: true, tablet, expired: false };
  return { phase: 'locked', msLeft: until - now, forever: false, tablet, expired: false };
}

/** Build that local record from a `lockPlan` of kind 'set'. */
export function remoteLockRecord(plan, now = Date.now()) {
  if (!plan || plan.kind !== 'set') return null;
  const startAt = now + Math.max(0, plan.startInMs || 0);
  return { startAt, until: plan.forever ? 0 : startAt + Math.max(0, plan.remainingMs || 0), tablet: plan.tablet === true };
}

/**
 * Had this lock actually BEGUN at `now` — was the tablet resting under it — as opposed to
 * still counting down toward its start? True for a lock whose time has since run out: it
 * DID hold. Junk ⇒ false: a record evalRemoteLock reads as "off" never held anything.
 */
export function remoteLockStarted(lock, now = Date.now()) {
  if (!isObj(lock)) return false;
  const startAt = Number(lock.startAt);
  const until = Number(lock.until);
  if (!Number.isFinite(startAt) || startAt <= 0 || !Number.isFinite(until) || until < 0) return false;
  return now >= startAt;
}

/**
 * THE TABLET RESTED — so the profile's own break does not fall on the child the moment a
 * parent's lock opens.
 *
 * The profile's screen-time break (plan.evalScheduledLock) counts from `armedAt`, the
 * child's first video, on the wall clock — and it went on counting THROUGH a lock set from
 * a phone. A child locked for an hour came out of it straight into "the tablet is resting
 * for 20 minutes"; worse, a parent who pressed "release" watched the tablet stay locked —
 * by the other break — while the phone said "released" (review finding).
 *
 * → the armed stamp to judge the break with: `armedAt` itself, or 0 ("not armed — the next
 * video starts a fresh countdown") when the device came out of a remote lock AFTER the
 * stamp was written. Exactly what the break's own end does to the stamp
 * (clearScheduledLock) — for every profile at once, without having to know them.
 *
 * A rest stamped in the FUTURE is not believed: it was written by a clock that has since
 * been set back, and believing it would void every countdown — the breaks would silently
 * stop — until the clock caught up with it. TOTAL; junk in ⇒ the stamp as it is, or 0.
 * (`Number(null)` is 0: a stamp that was never written reads as "not armed", as it must.)
 */
export function armedAfterRest(armedAt, restedAt, now = Date.now()) {
  const armed = Number(armedAt);
  if (!Number.isFinite(armed) || armed <= 0) return 0;
  const rested = Number(restedAt);
  // (NaN compares false both ways: a "rest" that is not a number voids nothing)
  return rested <= now && armed <= rested ? 0 : armed;
}

/* ---------------- a device whose volume is not its own ---------------- */

/**
 * "Find the tablet" forces the volume to 100 and puts the old level back when the siren
 * ends. A ring that NEVER got there — the app was closed, killed or crashed while it
 * sounded — leaves `record` ({ back }) on disk, and the next launch settles it:
 * → the level to put back (0..99), or null = nothing is owed.
 *
 * ONLY EVER DOWNWARD. The level is put back while the stream is still LOUDER than it was
 * before the ring; one a person has since turned down further is theirs, and stays. So a
 * record can never make a tablet louder — whatever it holds, however old it is. A stream
 * that cannot be read (-1, null: a browser, an old build) is not moved on a guess, and
 * junk in the record is no record.
 */
export function ringLeftover(record, volume) {
  if (!isObj(record) || !Number.isFinite(record.back)) return null;
  const back = Math.round(record.back);
  if (back < 0) return null;
  if (!Number.isFinite(volume)) return null;
  return volume > back ? back : null;
}

/**
 * A TV box behind a television has no volume of its own: Android reports the stream as
 * FIXED, and setting it is a silent no-op — the call "succeeds" and nothing moves. Should
 * the tablet therefore answer "not supported" instead of "done"?
 *
 *   request { kind: 'level' }                  — the momentary "volume" command
 *   request { kind: 'policy', max, lockKeys }  — the standing ceiling / button lock
 *   facts   — platform.deviceStatus(), or null when it could not be read
 *
 * A LEVEL, a real CEILING (max below 100) and a BUTTON LOCK cannot be honoured there. The
 * lock was first let through ("the keys still reach the app") and that was wrong twice
 * over (review finding): on a television the SYSTEM handles the volume keys and they never
 * reach the foreground app, and what a lock holds natively is a LEVEL — one this device
 * cannot set. It answered "done" over a volume that kept moving.
 * The one thing NEVER refused is a RELEASE (no ceiling AND no lock): a release that answers
 * "not supported" would leave a parent unable to take a limit off. TOTAL, and every doubt
 * answers "go ahead": unreadable facts are the common case (a browser, an old build), and
 * refusing there would break volume everywhere.
 */
export function fixedVolumeRefuses(request, facts) {
  if (!isObj(facts) || facts.volumeFixed !== true) return false;
  if (!isObj(request)) return false;
  if (request.kind === 'level') return true;
  if (request.kind !== 'policy') return false;
  // only a literal true is a lock — the reading the native side gives the same field
  if (request.lockKeys === true) return true;
  // typeof first: Number(null) is 0, and a missing ceiling must not read as "mute it"
  return typeof request.max === 'number' && Number.isFinite(request.max) && request.max < 100;
}

/* ---------------- a card over a playing video ---------------- */

/**
 * A card from the parent is coming up. Is the video paused now, and which video do the
 * cards remember as the one to carry on with? → { pause, heldKey }
 *
 *   - a video PLAYING right now is paused and becomes the held one — under EVERY card, not
 *     only the first. One that had started again under a card already up (a parent's
 *     "play", a headset key) was left playing when the siren came, and the siren's full
 *     volume played it (review finding);
 *   - nothing is playing: the FIRST card remembers "nothing", and a later card keeps what
 *     the cards before it hold — overwriting that would forget the video to carry on with.
 * TOTAL; a doubt pauses nothing and remembers nothing new.
 */
export function cardHoldPlan({ playingKey = null, heldKey = null, cardsUp = 0 } = {}) {
  if (typeof playingKey === 'string' && playingKey) return { pause: true, heldKey: playingKey };
  const kept = typeof heldKey === 'string' && heldKey ? heldKey : null;
  return { pause: false, heldKey: typeof cardsUp === 'number' && cardsUp > 0 ? kept : null };
}

/**
 * A message or the siren covered the screen and the app paused the video under it. The
 * last such card is gone — does the video carry on?
 *
 * Only the very video the card paused (`heldKey` is null when nothing was playing), only
 * while it is still the one in the player and still paused, never onto a rest screen, and
 * never over a pause a PERSON made meanwhile: a child who pressed pause under the card —
 * or a parent who sent "pause" from the phone — decided, and a dismissed message must not
 * undo that. TOTAL; every doubt answers "leave it paused" (a silent video costs one tap,
 * a video that starts by itself is sound nobody asked for).
 */
export function overlayResume({
  heldKey = null, currentKey = null, live = false, locked = false, playing = false, userPaused = false
} = {}) {
  if (typeof heldKey !== 'string' || !heldKey || heldKey !== currentKey) return false;
  if (live !== true || locked !== false) return false;
  return playing === false && userPaused === false;
}

/**
 * "Pause" / "carry on" from the phone → what the tablet does with the video on screen:
 *
 *   'pause'        — ALWAYS, even when nothing is playing. The pause is marked as a
 *                    PERSON's, and the mark is what keeps a silent video silent: under a
 *                    parent's card the app itself paused the video and starts it again when
 *                    the card is dismissed (overlayResume), and a call that ends resumes a
 *                    video nobody marked (v1.0.72). A "pause" that found nothing playing,
 *                    did nothing and answered "done" was undone a moment later (review
 *                    finding).
 *   'resume'       — start it, and clear the mark
 *   'resume-later' — a card from the parent covers the screen. The video stays silent
 *                    under it — that is what the card's hold is for, and under the siren
 *                    it would play at full volume — and starts when the last card is gone.
 *   'none'         — it is playing already
 *
 * TOTAL. `held` is "a parent's card holds the video right now".
 */
export function transportPlan({ wantPlaying = false, playing = false, held = false } = {}) {
  if (wantPlaying !== true) return 'pause';
  if (playing === true) return 'none';
  return held === true ? 'resume-later' : 'resume';
}

/**
 * A card from the parent had to CLOSE the website the child had open: the site viewer is a
 * native view laid over the whole app, and a card drawn in the app would sit under it,
 * unseen (review finding — a message nobody could read, a siren nobody could stop). The
 * last card is gone — does the site come back?
 *
 *   'locked-site' — the tablet is locked to ONE site: that site reopens, locked. Otherwise
 *                   a message would have been a way out of the lock.
 *   'reopen'      — an ordinary visit: the page the child was on reopens, if the screen
 *                   under the card is still the one it was opened from
 *   'none'        — the screen is no longer the child's to browse on (`blocked`: a break,
 *                   a parent's screen, a dialog, a profile loading, another viewer), or
 *                   there is no page to go back to
 *
 * TOTAL; every doubt answers 'none' — a site that opens by itself over whatever the tablet
 * is doing now is worse than a site the child taps again.
 */
export function siteReturnPlan({ url = null, sameView = false, blocked = false, siteLock = false } = {}) {
  if (blocked !== false) return 'none';
  if (siteLock === true) return 'locked-site';
  return typeof url === 'string' && url !== '' && sameView === true ? 'reopen' : 'none';
}

/* ---------------- status publishing ---------------- */

/**
 * Should the tablet publish its status now?
 *
 * There is NO standing heartbeat: a tablet nobody is looking at writes nothing (the free
 * tier's download and connection budgets are shared by every family using the public
 * build). `force` is the two writes a session always makes — came to the foreground, went
 * to the background — which is what "last seen" is drawn from.
 */
export function statusPublishPlan({ now, lastAt = 0, lastSig = null, sig = null, leased = false, force = false } = {}) {
  if (force) return true;
  if (!leased) return false;
  const gap = now - lastAt;
  if (gap < 0) return true; // the clock moved backwards — do not stall on it
  if (sig !== lastSig) return gap >= STATUS_MIN_GAP_MS;
  return gap >= STATUS_HEARTBEAT_MS;
}

/* ---------------- transport helpers ---------------- */

/** Reconnect delay: 1s, 2s, 4s … capped at 30s, with ±25% jitter so a family's devices that
 *  dropped together do not reconnect in lockstep. */
export function backoffMs(attempt, rnd = Math.random) {
  const n = Math.max(0, Math.min(10, Math.floor(Number(attempt) || 0)));
  const base = Math.min(30000, 1000 * 2 ** n);
  const r = Number(rnd());
  const jitter = Number.isFinite(r) ? (Math.min(1, Math.max(0, r)) - 0.5) * 0.5 : 0;
  return Math.round(base * (1 + jitter));
}

/**
 * Should a subscription stream or poll? `fails` consecutive stream failures push it to
 * polling (the connection cap of the free tier is the expected cause); after a rest it
 * tries the stream again.
 */
export function transportMode({ fails = 0, pollingSince = 0, now = Date.now() } = {}) {
  if (pollingSince > 0) return now - pollingSince >= STREAM_RETRY_MS ? 'sse' : 'poll';
  return fails >= STREAM_FAILS_BEFORE_POLL ? 'poll' : 'sse';
}

const SSE_MAX_BUFFER = 2 * 1024 * 1024;

/**
 * An incremental server-sent-events parser (the WHATWG framing): feed it text chunks as
 * they arrive, get back the events completed so far.
 *
 * Hand-rolled rather than `EventSource` on purpose: over `fetch` we see the HTTP status
 * (a rules denial is a 401, not a silent retry loop), can abort, own the backoff, and can
 * run the very same code under node with a fake fetch.
 *
 * A chunk may end in the middle of a line, in the middle of a multi-byte character (the
 * caller decodes with a streaming TextDecoder) or between the \r and the \n of one line
 * ending — the lone trailing \r is therefore held back until the next chunk decides.
 */
export function createSseParser() {
  let buf = '';
  let event = '';
  let data = [];
  return {
    push(chunk) {
      const out = [];
      buf += typeof chunk === 'string' ? chunk : '';
      if (buf.length > SSE_MAX_BUFFER) {
        // a line that never ends is not a stream we can use — say so instead of growing
        buf = ''; event = ''; data = [];
        return [{ event: 'error', data: 'overflow' }];
      }
      for (;;) {
        const m = /\r\n|\n|\r/.exec(buf);
        if (!m) break;
        if (m[0] === '\r' && m.index === buf.length - 1) break;
        const line = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        if (line === '') {
          if (data.length) out.push({ event: event || 'message', data: data.join('\n') });
          event = ''; data = [];
          continue;
        }
        if (line[0] === ':') continue; // a comment line
        const c = line.indexOf(':');
        const field = c < 0 ? line : line.slice(0, c);
        let value = c < 0 ? '' : line.slice(c + 1);
        if (value[0] === ' ') value = value.slice(1);
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
      }
      return out;
    }
  };
}

/**
 * Set a child WITHOUT ever touching a prototype. The keys of a mailbox are a stranger's to
 * choose, and `o['__proto__'] = v` is not an assignment: it re-parents the object and
 * leaves NO key behind — the junk would sit in the database invisible, never counted and
 * never swept.
 */
function setKey(o, k, v) {
  if (k === '__proto__') Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  else o[k] = v;
}

function setAt(node, segs, value) {
  if (!segs.length) {
    if (value === undefined || value === null) return null;
    // ⚠️ THE DATABASE HANDS AN OBJECT WHOSE KEYS ARE ALL INTEGERS BACK AS AN ARRAY (null in
    // the holes). Our own ids all start with a letter, so ours never do — a stranger's
    // "0", "1", "2" do, and as an array the whole branch used to read as "not an object":
    // empty, with the junk under it never seen and never deleted. It is turned back into
    // the object it is.
    const v = Array.isArray(value) ? { ...value } : value;
    if (isObj(v)) {
      // normalize a whole written subtree: empty objects do not exist in this database
      const o = {};
      for (const [k, c] of Object.entries(v)) {
        const child = setAt(null, [], c);
        if (child !== null) setKey(o, k, child);
      }
      return Object.keys(o).length ? o : null;
    }
    return v;
  }
  const base = isObj(node) ? { ...node } : {};
  const [head, ...rest] = segs;
  // (`base[head]` of a name the node does not HAVE may be an inherited value — `__proto__`
  // reads Object.prototype, `constructor` a function. Harmless, and it needs no guard: the
  // next level only ever COPIES what it is handed (`{ ...node }` takes own enumerable keys,
  // and those have none) and never writes into it. Pinned by the __proto__ test.)
  const child = setAt(base[head], rest, value);
  if (child === null) delete base[head]; else setKey(base, head, child);
  return Object.keys(base).length ? base : null;
}

const pathSegs = (p) => String(p == null ? '' : p).split('/').filter(Boolean);

/**
 * Apply one Realtime-Database stream event to a local copy of the subscribed subtree.
 * `put` REPLACES the node at `path`; `patch` merges each key of `data` under it (a key may
 * itself be a multi-segment path). null deletes; an emptied parent disappears with it.
 * Returns the NEW root (the old one is never mutated) — unknown kinds return it unchanged.
 */
export function applyDbEvent(root, kind, path, data) {
  const base = pathSegs(path);
  if (kind === 'put') return setAt(root === undefined ? null : root, base, data);
  if (kind === 'patch') {
    if (!isObj(data)) return root === undefined ? null : root;
    let r = root === undefined ? null : root;
    for (const [k, v] of Object.entries(data)) r = setAt(r, base.concat(pathSegs(k)), v);
    return r;
  }
  return root === undefined ? null : root;
}

/* ---------------- device-local lists ---------------- */

/** Append to the audit log, newest first, bounded. Entries are small plain objects. */
export function auditPush(list, entry, max = 100) {
  const arr = Array.isArray(list) ? list.filter(isObj) : [];
  if (!isObj(entry)) return arr.slice(0, max);
  return [entry].concat(arr).slice(0, Math.max(1, max));
}

/**
 * The sender's queue of desired states that could not be written (the parent's phone was
 * offline). ONLY wants queue — a momentary command that did not go out is reported as "not
 * sent" and forgotten, so a "ring now" can never fire an hour later. A newer want for the
 * same (device, name) replaces the queued one.
 */
export function outboxPut(list, item) {
  const arr = Array.isArray(list) ? list.filter((i) => isObj(i) && isId(i.to) && isWantName(i.name)) : [];
  if (!isObj(item) || !isId(item.to) || !isWantName(item.name)) return arr;
  return arr.filter((i) => !(i.to === item.to && i.name === item.name)).concat([item]).slice(-40);
}

export function outboxDrop(list, to, name) {
  return (Array.isArray(list) ? list : []).filter((i) => isObj(i) && !(i.to === to && i.name === name));
}

/**
 * Whatever the store held for the queue becomes a valid queue (the normalizeState rule):
 * one entry per (device, name), each a want that still READS. A stored `null`, a string, an
 * item with no target — any of them used to reach the flush as it was, throw inside it and
 * stall the queue behind it for good. An entry that does not survive this is dropped; it
 * could never have been sent. (WHO it is for is outboxPut's own check — an entry with no
 * target is refused there, for a stored queue and a live one alike.)
 */
export function readOutbox(raw) {
  let out = [];
  for (const i of Array.isArray(raw) ? raw : []) {
    if (!isObj(i) || !readWant(i.name, i.want)) continue;
    out = outboxPut(out, { to: i.to, name: i.name, want: i.want });
  }
  return out;
}

/* ---------------- words ---------------- */

/** "לפני 3 דק׳" — for last-seen and ack lines. Negative / junk reads as "עכשיו". */
export function agoText(ms) {
  const s = Math.floor((Number(ms) || 0) / 1000);
  if (!(s >= 5)) return 'עכשיו';
  if (s < 60) return `לפני ${s} שנ׳`;
  const m = Math.floor(s / 60);
  if (m < 60) return `לפני ${m} דק׳`;
  const h = Math.floor(m / 60);
  if (h < 24) return `לפני ${h} שע׳`;
  const d = Math.floor(h / 24);
  return d === 1 ? 'אתמול' : `לפני ${d} ימים`;
}

/** m:ss, or h:mm:ss past an hour — the playhead and countdowns. */
export function clockText(ms) {
  const total = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

/** What the child's countdown badge says ("N more minutes, then rest"). */
export function countdownText(msLeft) {
  const ms = Number(msLeft) || 0;
  if (ms <= 0) return '';
  if (ms > 60000) return `⏳ עוד ${Math.ceil(ms / 60000)} דק׳ ונחים`;
  return `⏳ עוד ${clockText(ms)} ונחים`;
}

/** One-line summary of a tablet for the device list. */
export function statusSummary(stat, serverNow) {
  if (!stat) return 'עדיין לא התקבל מצב';
  if (!deviceOnline(stat, serverNow)) {
    return (stat.fg ? 'נראה לאחרונה ' : 'האפליקציה נסגרה או עברה לרקע · ') + agoText(serverNow - stat.at);
  }
  if (stat.lock && (stat.lock.forever || stat.lock.until > serverNow) && !(stat.lock.startsAt > serverNow)) {
    return stat.lock.forever ? 'נעול עד שחרור 🔒' : `נעול · נשארו ${clockText(stat.lock.until - serverNow)} 🔒`;
  }
  if (stat.play) return (stat.play.paused ? '⏸ ' : '▶ ') + (stat.play.title || 'סרטון');
  if (stat.view === 'profiles' || !stat.profile) return 'במסך בחירת הפרופיל';
  if (stat.view === 'parent' || stat.view === 'pin') return 'במסך ההורים';
  // where in the app the child is; the folder's own name is a chip (statusChips). An
  // unknown screen reads as the home screen — the only safe thing to say about a name a
  // newer app invented.
  return 'מחובר · ' + (typeof stat.view === 'string' && hasOwn(VIEW_WORDS, stat.view) ? VIEW_WORDS[stat.view] : 'במסך הבית');
}

const VIEW_WORDS = Object.freeze({
  folder: 'בתוך תיקייה',
  search: 'במסך החיפוש',
  sites: 'באתרים המאושרים'
});

/* ---------------- words for the parent's remote tab ---------------- */
// Every sentence the remote tab shows about a request, a device or the connection is decided
// here, so it can be tested — the tab itself (ui/remotepanel.js) is DOM that no node test
// runs. Each answer is { text, kind } with kind '' | 'ok' | 'warn' | 'err' (the .form-msg
// classes). ALL of them are total: they are fed whatever the engine and a peer's status
// happened to hold.

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const line = (text = '', kind = '') => ({ text, kind });

const SEND_ERRORS = Object.freeze({
  denied: 'מסד הנתונים דחה את הכתיבה — בדקו את חוקי האבטחה',
  network: 'אין חיבור לאינטרנט',
  timeout: 'אין מענה מהשרת',
  bad: 'ערך לא תקין',
  off: 'השליטה מרחוק כבויה',
  idle: 'השליטה מרחוק עדיין לא מוכנה — נסו שוב בעוד רגע',
  unconfigured: 'לא הוגדרה כתובת למסד הנתונים',
  nocrypto: 'המכשיר הזה לא תומך בהצפנה הנדרשת'
});

/** Why a request never left this device. */
export function sendErrorText(error) {
  return typeof error === 'string' && hasOwn(SEND_ERRORS, error) ? SEND_ERRORS[error] : 'השליחה נכשלה';
}

/**
 * The line under a button the parent pressed — the TWO signals the feature promises:
 * "sent" (the mailbox took it) and "done" (the tablet answered). A tablet that answered
 * "no" is said in its own words; one that never answered is said too, never left as "sent".
 */
export function sentText(entry) {
  if (!isObj(entry)) return line();
  switch (entry.state) {
    case 'sending': return line('שולח…');
    case 'sent': return line('נשלח ✓', 'ok');
    case 'done':
      if (entry.ack && entry.ack.ok === true) return line('בוצע ✓✓', 'ok');
      // a swallowed double press, or a location read whose save still runs, is not a warning
      return line(refusalText(entry.ack ? entry.ack.code : ''), entry.ack && (entry.ack.code === 'dup' || entry.ack.code === 'loc-queued') ? '' : 'warn');
    case 'noack': return line('נשלח, אבל המכשיר לא אישר ביצוע', 'warn');
    case 'failed': return line('לא נשלח — ' + sendErrorText(entry.error), 'err');
    default: return line();
  }
}

/** A connected tablet that has not acted on a request this long after it was sent never got
 *  it. Longer than a handler's own ceiling (10 s), so a slow one is never accused. */
export const WANT_UNCONFIRMED_MS = 15 * 1000;

/**
 * The same, for a desired state (engine.wantInfo). A want can WAIT in the queue (the only
 * thing that ever does), and the tablet's word is about the NEWEST stamp it acted on — so
 * an answer to a later stamp than ours means somebody replaced our request, not that ours
 * was done.
 */
export function wantText(info) {
  const s = isObj(info) ? info.sent : null;
  if (!isObj(s)) return line();
  if (s.state === 'sending') return line('שולח…');
  if (s.state === 'failed') return line('לא נשלח', 'err');
  if (s.state === 'queued') return line('ממתין בתור — יישלח כשהחיבור יחזור', 'warn');
  // it waited in the queue, and by the time it could go out somebody had asked the tablet
  // for something NEWER: ours was never written over theirs
  if (s.state === 'replaced') return line('הוחלף בבקשה חדשה יותר');
  const ack = isObj(info.ack) ? info.ack : null;
  if (!ack || !(ack.at >= s.at)) {
    // THE TABLET IS THERE AND HAS NOT ACTED ON IT. Its status was written well after our
    // request and still names an older one: the request never reached it — or somebody who
    // knows the mailbox address put an older request back over it (REMOTE_CONTROL.md §4.4).
    // "Sent ✓" would be a lie that lasts for ever; the parent is told to press again.
    const statAt = Number(info.statAt);
    if (info.online === true && Number.isFinite(statAt) && statAt - s.at > WANT_UNCONFIRMED_MS) {
      // v1.3.2 (review B6): a request the tablet holds until its screen comes on (screenWait, remote.js wantInfo) is not refused and
      // not lost — "send again" would be wrong, so the line says what the tablet is waiting for
      if (info.screenWait === true) return line('נשלח — המכשיר ימתין להדלקת המסך', 'warn');
      return line('נשלח, אבל המכשיר לא אישר — שלחו שוב', 'warn');
    }
    // v1.3.2 (review B5): a tablet that is away has not seen the request YET — the line says it waits for the tablet, not "sent ✓"
    if (info.online === false) return line('נשלח — ימתין לחיבור המכשיר', 'warn');
    return line('נשלח ✓', 'ok');
  }
  if (ack.at > s.at) return line('הוחלף בבקשה חדשה יותר');
  if (ack.st === 'applied') return line('בוצע ✓✓', 'ok');
  // it WAS done, and then ended on the device itself — neither a success to keep
  // announcing nor a failure of the request
  if (isWantEnding(ack.st)) return line(WANT_ENDINGS[ack.st]);
  return line(refusalText(ack.st), 'warn');
}

/**
 * A desired state that is still PENDING: sent (or queued, or on its way) and not answered by the tablet for that stamp.
 * The card disables its switch while this holds, so a parent cannot press it again on top of a request that has not been
 * judged yet. The WANT_UNCONFIRMED_MS window is read from the TABLET'S own status stamp (statAt), and only while the tablet
 * is online: once the tablet has reported a status more than that long after the send, the request is no longer pending,
 * the line says the device did not confirm, and the switch is pressable again to send it once more. While the tablet is
 * offline the request stays pending until it is answered. Total.
 */
export function wantPending(info) {
  const s = isObj(info) ? info.sent : null;
  if (!isObj(s) || !(s.state === 'sending' || s.state === 'queued' || s.state === 'sent')) return false;
  const ack = isObj(info.ack) ? info.ack : null;
  if (ack && ack.at >= s.at) return false;
  const statAt = Number(info.statAt);
  if (info.online === true && Number.isFinite(statAt) && statAt - s.at > WANT_UNCONFIRMED_MS) return false;
  return true;
}

/** The phone's call-effects switch (v1.3.2, WANTS.fx): what the card shows, and whether it can be pressed. The switch shows
 *  the TABLET'S reported state (status.fx), never the request: while a request is on its way it is disabled, and it stays
 *  disabled until the tablet has reported a state at all. A tablet below FX_FROM does not get the switch (a note says why). */
export function fxSwitchView(input) {
  const { app, online, stat, pending } = isObj(input) ? input : {};
  if (!fxSupported(app)) {
    return { show: false, checked: false, disabled: true, note: 'אפקטים בשיחות דורשים שהמכשיר יעודכן לגרסה 1.3.2 לפחות. בגרסה הישנה אי אפשר לכבות אותם מכאן.' };
  }
  const reported = isObj(stat) ? stat.fx : null;
  const known = reported === 'on' || reported === 'off';
  let note = null;
  if (online !== true) note = 'המכשיר לא מחובר — אי אפשר לשנות את האפקטים כרגע.';
  else if (!known) note = 'מצב האפקטים במכשיר עוד לא התקבל.';
  return { show: true, checked: reported === 'on', disabled: online !== true || !known || pending === true, note };
}

/** This device's own connection, from engine.state(). */
export function linkText(s) {
  if (!isObj(s)) return line();
  if (s.phase === 'unconfigured') return line(SEND_ERRORS.unconfigured, 'warn');
  if (s.phase === 'nocrypto') return line(SEND_ERRORS.nocrypto, 'err');
  if (s.phase === 'off') return line('כבוי');
  if (s.phase !== 'ready') return line('מתחיל…');
  if (s.link === 'denied') return line('מסד הנתונים דוחה את הגישה — בדקו את חוקי האבטחה', 'err');
  if (s.link === 'offline') {
    const q = Number(s.queued) > 0 ? ` · ${Math.floor(Number(s.queued))} בקשות ממתינות` : '';
    return line('אין חיבור לאינטרנט' + q, 'warn');
  }
  if (s.link !== 'online') return line('מתחבר…');
  // a branch of the family's mailbox holds more than this device will read: somebody who
  // knows its address filled it. A tablet empties its own inbox by itself; the shared half
  // is only ever emptied by resetting the pairing — which also moves the family to an
  // address that somebody does not know.
  if (s.flood === true) return line('תיבת הדואר של המשפחה הוצפה — אפסו את הצימוד', 'err');
  // connected, but the server's clock could not be measured yet: nothing is judged, and
  // nothing this device stamps can be trusted, until it is (remote.js, the clock)
  if (s.clock === false) return line('ממתין לשעון השרת…', 'warn');
  // the stream was refused (a network that blocks it, or the shared connection limit):
  // everything still works, a few seconds slower — worth saying, not worth alarming
  const slow = s.mode === 'poll' || s.pubMode === 'poll';
  return line(slow ? 'מחובר ✓ (עדכון כל כמה שניות)' : 'מחובר ✓', 'ok');
}

/** What pressing "turn on" ended in (remotehost.enableRemote). */
export function enableResultText(r) {
  if (!isObj(r)) return line('ההפעלה נכשלה — נסו שוב', 'err');
  if (r.ok === true) {
    if (r.adopted === true) return line('המכשיר הצטרף לשליטה מרחוק של המשפחה ✓', 'ok');
    if (r.pushed !== true) {
      return line('הופעל במכשיר הזה, אבל עדיין לא נשמר בגיבוי — המכשירים האחרים יתחברו אחרי הגיבוי הבא', 'warn');
    }
    return line('השליטה מרחוק הופעלה ✓ במכשירים האחרים: פתחו את האפליקציה, או חזרו למסך הבית, כדי שיתחברו', 'ok');
  }
  if (r.reason === 'need-backup') {
    return line('צריך קודם להפעיל גיבוי ל-Google Drive (בלשונית "הגדרות"). כך המכשירים של המשפחה מזהים זה את זה — בלי קודים ובלי סיסמאות.', 'warn');
  }
  if (r.reason === 'retry') return line('לא הצלחנו לקרוא את הגיבוי מ-Google Drive. בדקו את החיבור לאינטרנט ונסו שוב.', 'err');
  // v1.3.1 (review item 12): the key is there but the family's backup does not hold it under this account yet
  if (r.reason === 'unproven') return line('השליטה מרחוק לא הופעלה: המפתח עדיין לא אומת מול הגיבוי ב-Google Drive. נסו שוב כשהחיבור לאינטרנט יציב.', 'err');
  if (r.reason === 'nocrypto') return line(SEND_ERRORS.nocrypto, 'err');
  // a key bound to ANOTHER Google account is not enabled over from here (remotehost.enableRemote writes nothing): the switch-off sentence
  if (r.reason === 'account') return line('השליטה מרחוק במכשיר הזה קשורה לחשבון Google אחר, ולכן לא הופעלה מכאן. שום דבר לא השתנה במכשירי המשפחה הנוכחית.', 'warn');
  return line('ההפעלה נכשלה — נסו שוב', 'err');
}

/** What "reset the pairing" ended in (remotehost.rotateRemoteKey). */
export function rotateResultText(r) {
  if (!isObj(r)) return line('האיפוס נכשל — נסו שוב', 'err');
  if (r.ok === true) {
    return r.pushed === true
      ? line('הצימוד אופס ✓ כל מכשיר של המשפחה יתחבר מחדש כשיפתחו בו את האפליקציה. מכשיר שכבר לא בחשבון Google של המשפחה נשאר בחוץ.', 'ok')
      : line('הצימוד אופס במכשיר הזה, אבל עדיין לא נשמר בגיבוי — עד אז המכשירים האחרים לא יתחברו', 'warn');
  }
  // the same three refusals as switching on: the backup must be readable first
  if (r.reason === 'need-backup' || r.reason === 'retry' || r.reason === 'nocrypto') return enableResultText(r);
  return line('האיפוס נכשל — נסו שוב', 'err');
}

/** What "turn remote control off" ended in (remotehost.disableRemote). */
export function disableResultText(r) {
  // a key bound to ANOTHER Google account is not this account's to switch off (remotehost.disableRemote writes nothing)
  if (isObj(r) && r.reason === 'account') {
    return line('השליטה מרחוק במכשיר הזה קשורה לחשבון Google אחר, ולכן לא כובתה מכאן. שום דבר לא השתנה במכשירי המשפחה הנוכחית.', 'warn');
  }
  if (isObj(r) && r.reason === 'retry') {
    return line('לא הצלחנו לזהות את חשבון Google של המכשיר. בדקו את החיבור לאינטרנט ונסו שוב.', 'err');
  }
  if (!isObj(r) || r.ok !== true) return line('הכיבוי נכשל — נסו שוב', 'err');
  return r.pushed === true
    ? line('השליטה מרחוק כובתה בכל מכשירי המשפחה ✓', 'ok')
    : line('כובתה במכשיר הזה, אבל עדיין לא נשמר בגיבוי — המכשירים האחרים ימשיכו עד הגיבוי הבא', 'warn');
}

/** What saving the family's own database address ended in (remotehost.writeRemoteDbUrl). */
export function urlResultText(r) {
  if (!isObj(r) || r.ok !== true) {
    return line('זו לא כתובת של Firebase Realtime Database. היא נראית כך: https://my-project-default-rtdb.firebaseio.com', 'err');
  }
  // A removal has its own words — and, like a save, it says so when the other devices were
  // not told: they stay on the address this one has just left, in another mailbox.
  if (!r.url) {
    return r.pushed === true
      ? line('הכתובת נמחקה — חוזרים למסד הנתונים שמגיע עם האפליקציה', 'ok')
      : line('הכתובת נמחקה במכשיר הזה. כדי ששאר המכשירים יחזרו גם הם למסד הנתונים שמגיע עם האפליקציה צריך גיבוי פעיל ל-Google Drive', 'warn');
  }
  return r.pushed === true
    ? line('הכתובת נשמרה ✓ כל מכשירי המשפחה יעברו אליה אחרי הגיבוי הבא', 'ok')
    : line('הכתובת נשמרה במכשיר הזה. כדי שתגיע לשאר המכשירים צריך גיבוי פעיל ל-Google Drive', 'warn');
}

// v1.3.2 (A1): the call-effects switch is a restriction set from afar too, so this device's release-all button names it
const HELD_WORDS = Object.freeze({ lock: 'נעילת מנוחה', volume: 'הגבלת עוצמת שמע', dim: 'עמעום מסך', fx: 'כיבוי האפקטים בשיחות' });

/**
 * What a remote parent left switched on ON THIS DEVICE (app.remoteLocalRestrictions) — the
 * sentence above the "release everything here" button. '' when nothing is held.
 */
// v1.3.2 (A2): an OFF that no parent chose (the boot read of the switch failed) is held on this tablet, and was NOT set from afar,
// so it has its own sentence and is never worded as "turned on remotely"
const UNREAD_HELD = 'האפקטים בשיחות כבויים כרגע, כי המכשיר לא הצליח לקרוא את ההגדרה שלו';

export function localHeldText(list) {
  const items = Array.isArray(list) ? list : [];
  const words = items.filter((k) => typeof k === 'string' && hasOwn(HELD_WORDS, k)).map((k) => HELD_WORDS[k]);
  const parts = [];
  if (words.length) parts.push('הופעלו מרחוק במכשיר הזה: ' + [...new Set(words)].join(' · '));
  if (items.includes('fx-unread')) parts.push(UNREAD_HELD);
  return parts.join('. ');
}

/**
 * May the parent's tab take a device's card off the screen? ONLY A WHOLE LIST CAN SAY A
 * DEVICE LEFT. The registry is read again from nothing every time the app comes back from
 * the background — and choosing a recording IS a trip to the background (the camera app,
 * the file picker). The card that was thrown away with that empty list took the recording
 * just made with it, a fresh card was drawn a second later, and "send" answered that no
 * recording was chosen (field report on v1.2.0; no browser run leaves the foreground).
 * Every doubt KEEPS the card: one kept too long says "reconnecting", one dropped too early
 * loses what the parent chose or typed in it.
 */
export function cardLeaves({ listed, whole } = {}) {
  return listed === false && whole === true;
}

/* ---------------- the parent's tab: the collapsed device list (v1.4.3) ---------------- */

/** Where a device's row stands: a connected child's device, a child's device that is not connected, a parent's device. */
export function deviceRowRank(d) {
  if (!isObj(d) || d.role !== 'controlled') return 2;
  return d.online === true ? 0 : 1;
}

/**
 * The order of the rows in the parent's tab → [id]. `list` is [{ id, role, online, name }].
 * With no settled order: connected first, then not connected, then the parents' devices; by name
 * inside each group. `settled` is the order this VISIT already showed: A ROW THAT WAS SHOWN NEVER
 * MOVES. A status arrives every few seconds, and a row that jumps as a finger comes down sends the
 * lock to another child's tablet. Only the dot and the word on the row follow the connection. A
 * device that joins later goes below the rows already shown.
 */
export function deviceRowOrder(list, settled) {
  const rows = (Array.isArray(list) ? list : []).filter((d) => isObj(d) && typeof d.id === 'string' && d.id);
  const name = (d) => (typeof d.name === 'string' ? d.name : '');
  const fresh = (a, b) => deviceRowRank(a) - deviceRowRank(b) || name(a).localeCompare(name(b)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const have = new Set(rows.map((d) => d.id));
  const kept = [];
  for (const id of Array.isArray(settled) ? settled : []) {
    if (have.has(id) && !kept.includes(id)) kept.push(id);
  }
  const late = rows.filter((d) => !kept.includes(d.id)).sort(fresh).map((d) => d.id);
  return [...new Set([...kept, ...late])];
}

/**
 * The device that opens by itself → its id | null. Only when the list is WHOLE, the parent has not
 * opened or closed a device in this visit, and the family has exactly ONE device to control: there
 * is nothing to choose between. Every doubt opens nothing.
 */
export function deviceAutoOpen({ list, whole, chosen } = {}) {
  if (whole !== true || chosen !== false) return null;
  const mine = (Array.isArray(list) ? list : []).filter((d) => isObj(d) && d.role === 'controlled' && typeof d.id === 'string' && d.id);
  return mine.length === 1 ? mine[0].id : null;
}

/** The word at the end of a row, and its look. A device that is not heard from is never "connected". */
export function deviceRowState({ role, online } = {}) {
  if (role !== 'controlled') return { word: 'הורה', kind: 'parent' };
  return online === true ? { word: 'מחובר', kind: 'on' } : { word: 'לא מחובר', kind: 'off' };
}

const CONTAIN_WORDS = Object.freeze({
  app: 'נעול בתוך האפליקציה', folder: 'נעול בתיקייה', sites: 'נעול באתרי האינטרנט', site: 'נעול באתר'
});

/**
 * The small facts under a device's headline, in reading order. → string[] (possibly
 * empty). Only what the status actually carries is said: an unknown battery is no chip,
 * never "0%".
 */
export function statusChips(stat, serverNow) {
  if (!isObj(stat)) return [];
  const now = Number(serverNow) || 0;
  const out = [];
  if (stat.profile && stat.profile.name) out.push('👤 ' + stat.profile.name);
  if (stat.folder && stat.folder.title) out.push('📁 ' + stat.folder.title);
  if (stat.play && stat.play.dur > 0) {
    // Between two reports a playing video moves on. The position is carried forward by the
    // report's age — never past the end, and only while the report can still be "now" — or
    // the parent watches a clock that stands still and then jumps twenty seconds.
    const age = now - (Number(stat.at) || 0);
    const moving = stat.play.paused === false && stat.fg === true && age > 0 && age <= ONLINE_WINDOW_MS;
    const pos = moving ? Math.min(stat.play.dur, stat.play.pos + age / 1000) : stat.play.pos;
    out.push(`${clockText(pos * 1000)} / ${clockText(stat.play.dur * 1000)}`);
  }
  const lock = stat.lock;
  if (lock && lock.startsAt > now) out.push(`⏳ נעילה בעוד ${clockText(lock.startsAt - now)}`);
  const c = stat.contain;
  if (c && hasOwn(CONTAIN_WORDS, c.mode)) {
    out.push('🔒 ' + CONTAIN_WORDS[c.mode] + (c.title ? ' "' + c.title + '"' : '')
      + (c.until > now ? ` · נשארו ${clockText(c.until - now)}` : ''));
  }
  const ceiling = typeof stat.volMax === 'number' && stat.volMax < 100 ? `תקרה ${stat.volMax}%` : '';
  const keys = stat.keys === true ? 'כפתורים נעולים' : '';
  if (typeof stat.vol === 'number') {
    out.push(`🔊 ${stat.vol}%` + (ceiling ? ` (${ceiling})` : '') + (keys ? ' · ' + keys : ''));
  } else if (ceiling || keys) {
    // the level could not be read (the device says so, it does not say "0%") — the limits
    // a parent set are still theirs to see
    out.push('🔊 ' + [ceiling, keys].filter(Boolean).join(' · '));
  }
  if (stat.dim > 0) out.push(`🔅 ${stat.dim}%`);
  if (typeof stat.batt === 'number') out.push(`🔋 ${stat.batt}%` + (stat.chg === true ? ' ⚡' : ''));
  return out;
}

const DIAG_LABELS = Object.freeze({
  config: 'כתובת מסד הנתונים',
  crypto: 'הצפנה במכשיר',
  key: 'מפתח המשפחה',
  clock: 'שעון השרת',
  roundtrip: 'כתיבה וקריאה מוצפנות',
  rules: 'חוקי האבטחה',
  'rules-write': 'כתיבה מחוץ לתיבת המשפחה חסומה',
  'rules-read': 'קריאה של כל מסד הנתונים חסומה',
  'rules-shape': 'מבנה הנתונים נאכף',
  'rules-keys': 'שמות הצמתים נאכפים',
  'rules-fx': 'אפקטים בשיחות מותרים בחוקים',
  'rules-clock': 'זיוף שעון חסום',
  stream: 'ערוץ עדכונים חי',
  route: 'אופן הכתיבה'
});

const DIAG_OPEN = Object.freeze({
  'rules-write': 'כל אחד יכול לכתוב למסד הנתונים! הדביקו את חוקי האבטחה מהקובץ firebase/database.rules.json',
  'rules-read': 'כל אחד יכול לקרוא את מסד הנתונים! הדביקו את חוקי האבטחה מהקובץ firebase/database.rules.json',
  'rules-shape': 'חוקי האבטחה לא מעודכנים — הדביקו מחדש את firebase/database.rules.json',
  'rules-keys': 'חוקי האבטחה לא מעודכנים — הדביקו מחדש את firebase/database.rules.json',
  'rules-clock': 'חוקי האבטחה לא מעודכנים — הדביקו מחדש את firebase/database.rules.json'
});

/** The rows whose refusal means the rules do not yet admit a name this app needs (detail 'denied', v1.3.2). */
const DIAG_DENIED = Object.freeze({
  'rules-fx': 'חוקי האבטחה לא מעודכנים — אפקטים בשיחות לא יישלחו. הדביקו מחדש את firebase/database.rules.json'
});

/**
 * The fixed reasons a row's detail may stand for when the row has no sentence of its own. The engine sets only these
 * codes, or an HTTP status; any other detail is left out of the line, so no free text can reach the screen or the report.
 */
const DIAG_DETAIL = Object.freeze({
  denied: 'אין הרשאה',
  unconfigured: 'הכתובת לא הוגדרה',
  network: 'אין חיבור לרשת',
  timeout: 'פסק הזמן',
  overflow: 'התשובה גדולה מדי',
  parse: 'התשובה לא מובנת',
  http: 'השרת החזיר שגיאה',
  bad: 'הבקשה נדחתה',
  error: 'שגיאה'
});

/** The reason of a skipped row, by the engine's code: the rules group that could not run after a failed clock. */
const DIAG_SKIP = Object.freeze({
  clock: 'לא נבדקו: מדידת השעון נכשלה'
});

/** The text of a row's detail: a fixed code's reason, or an HTTP status in its own shape; anything else is ''. */
function diagDetailText(detail) {
  if (hasOwn(DIAG_DETAIL, detail)) return DIAG_DETAIL[detail];
  return /^HTTP [1-5]\d\d$/.test(detail) ? detail : '';
}

/** One row of the self-check (engine.diagnose) as the parent reads it. */
export function diagnoseLine(row) {
  if (!isObj(row) || typeof row.id !== 'string') return line();
  const label = hasOwn(DIAG_LABELS, row.id) ? DIAG_LABELS[row.id] : row.id.slice(0, 30);
  const detail = typeof row.detail === 'string' ? row.detail : '';
  // how the writes travel is information, not a check: never a ✅ and never "not checked"
  if (row.id === 'route') return line('ℹ️ ' + label + (detail === 'override' ? ' (מסלול חלופי)' : ''));
  if (row.level === 'ok') return line('✅ ' + label, 'ok');
  if (row.level === 'skip') return line('➖ ' + label + ' — ' + (hasOwn(DIAG_SKIP, detail) ? DIAG_SKIP[detail] : 'לא נבדק כאן'));
  if (detail === 'denied' && hasOwn(DIAG_DENIED, row.id)) {
    return line((row.level === 'fail' ? '❌ ' : '⚠️ ') + DIAG_DENIED[row.id], row.level === 'fail' ? 'err' : 'warn');
  }
  if (detail === 'open' && hasOwn(DIAG_OPEN, row.id)) {
    return line((row.level === 'fail' ? '❌ ' : '⚠️ ') + DIAG_OPEN[row.id], row.level === 'fail' ? 'err' : 'warn');
  }
  if (row.id === 'stream') return line('⚠️ ' + label + ' — פועל במצב גיבוי (עדכון כל כמה שניות)', 'warn');
  const why = diagDetailText(detail);
  return line((row.level === 'fail' ? '❌ ' : '⚠️ ') + label + (why ? ' — ' + why : ''), row.level === 'fail' ? 'err' : 'warn');
}

/** One row of the activity log: who asked what of whom, and how it ended. */
export function auditLine(entry, nameOf = () => '') {
  if (!isObj(entry) || typeof entry.t !== 'string') return '';
  const isWant = entry.t.startsWith('want:');
  const type = isWant ? entry.t.slice(5) : entry.t;
  const label = isWant
    ? (hasOwn(WANTS, type) ? WANTS[type].label : '')
    : (hasOwn(COMMANDS, type) ? COMMANDS[type].label : '');
  if (!label) return '';
  const other = entry.dir === 'in' ? entry.from : entry.to;
  let who = '';
  try { who = clipText(nameOf(other), 40); } catch { who = ''; }
  const code = typeof entry.code === 'string' ? entry.code : '';
  let result;
  // the tablet's own line when a peek ENDS (the parent did not ask for it, or the app stopped
  // it): 'ended:<reason>' — so the log says why a camera went off, in the parent's words
  const endReason = !isWant && type === 'peek' && entry.dir === 'in' && code.startsWith('ended:') ? code.slice(6) : null;
  // the live call's own lines on this device (app.js callLog ← calllogic.callLogLine): the code
  // IS the sentence ("שיחה נכנסת מ…", "שיחה נסגרה — …"), never an answer code — shown as it is
  const callLine = !isWant && type === 'call' && entry.dir === 'in' && !hasOwn(ACK_CODES, code) && code.startsWith('שיחה ')
    ? clipText(code, 120) : '';
  if (endReason !== null) {
    result = peekEndText(endReason);
  } else if (callLine) {
    result = callLine;
  } else if (entry.dir === 'in') {
    result = isWant && isWantEnding(code) ? WANT_ENDINGS[code]
      : entry.ok === true ? 'בוצע' : refusalText(code);
  } else {
    result = entry.ok === true ? (code === 'queued' ? 'ממתין בתור' : 'נשלח') : 'לא נשלח — ' + sendErrorText(code);
  }
  return (entry.dir === 'in' ? '⬇ ' : '⬆ ') + label
    + (who ? (entry.dir === 'in' ? ' · מאת ' : ' · אל ') + who : '') + ' · ' + result;
}

/** Minutes typed into a duration box → a whole number in [0, max]; junk is `fallback`. */
export function minutesToMs(minutes, { max = 24 * 60, fallback = 0 } = {}) {
  return clampInt(minutes, 0, max, fallback) * 60000;
}
