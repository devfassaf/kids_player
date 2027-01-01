// remote.js — the remote-control ENGINE (v1.2.0).
//
// One instance per app. The same engine plays both parts:
//   CONTROLLED (a child's tablet): keeps one subscription on its own inbox, judges every
//     command and desired state that arrives, hands the survivors to the app, and answers
//     with a receipt. While a parent screen is watching, it publishes its status.
//   PARENT (the remote tab is open): keeps one subscription on the family's public half
//     (registry, status, receipts), refreshes a "watching" lease on every controlled
//     device, and sends.
//
// ⚠️ EVERYTHING THIS MODULE TOUCHES IS INJECTED — the database client, the device-local
// store, the family key, the app's status and the handlers that actually pause a video.
// It imports only the pure logic and the crypto. That is not ceremony: it is what lets
// test/remote.test.mjs run TWO engines against one emulated database with the real
// transport and the real cipher, end to end, in node — the only place the pipeline
// "phone taps → tablet acts → phone sees ✓" can be exercised before a device exists.
//
// THE TRUST BOUNDARY IS `open()`. Nothing read from the database is acted on, displayed or
// even counted unless it decrypts with the family key AT THE NODE IT WAS FOUND
// (remotecrypto + remotelogic.aadFor). Everything else in the mailbox is noise and is
// deleted or ignored. No code path below executes a handler for a payload that did not
// come out of `open()` and then through `commandVerdict` / `wantVerdict`.
//
// NOTHING PUBLIC THROWS: every method resolves to a result, and a failure anywhere leaves
// the tablet exactly as it was (the platform.js rule — fail toward the status quo).

import {
  REMOTE_PROTO, COMMANDS, WANTS, ENVELOPE_MAX_C, STREAM_STALE_MS, STREAM_FAILS_BEFORE_POLL,
  STREAM_RETRY_MS, POLL_MS, IDLE_POLL_MS, cadenceFor, LEASE_REFRESH_MS, OFFSET_MAX_AGE_MS, MAX_FUTURE_MS,
  newDeviceId, newCmdId, cmdIdTime, randomToken, isId, remotePaths, aadFor, canonical, clipText,
  makeCommand, readCommand, makeWant, readWant, makeLease, readLease, leaseLive,
  makeAck, readAck, makeDeviceRecord, readDeviceRecord, makeStatus, readStatus, deviceOnline, callWakeKind,
  readDedupConfig, commandVerdict, noteCommand, noteResult, failureCode, wantVerdict, nextWantStamp, lockPlan,
  containPlan, statusPublishPlan, backoffMs, transportMode, applyDbEvent, auditPush, outboxPut,
  outboxDrop, readOutbox, isWantName, isWantEnding, screenPlan
} from './remotelogic.js';
import * as remotecrypto from './remotecrypto.js';

const STATE_KEY = 'remote:state';
const AUDIT_KEY = 'remote:audit';
/** One housekeeping pass this often while the app is in the foreground. */
export const TICK_MS = 2000;
/** A sent command with no receipt this long after its life ended reads "no answer". */
const ACK_GRACE_MS = 4000;
const OUTBOX_RETRY_MS = 10 * 1000;
/** A command waiting for the screen is looked at again this often, so that its life can run out here. */
const DEFER_RECHECK_MS = 5 * 1000;
/** How many woken command ids are remembered (one wake per id) before the set is emptied. */
const WAKE_MEMORY = 64;
/** A device that could not announce itself (it woke before the Wi-Fi did) tries again this often. */
const HELLO_RETRY_MS = 10 * 1000;
const ACK_PRUNE_AGE_MS = 10 * 60 * 1000;
const SENT_KEEP = 30;
const STALE_MAX_MS = 10 * 60 * 1000;
/** A stream that stayed open this long was a working one (see the reconnect backoff). */
export const STABLE_OPEN_MS = 30 * 1000;
/** Ceilings on what one pass will chew through — a flooded mailbox must not pin the CPU. */
const JUNK_PER_PASS = 50;
/** …and on how many registry cards a watcher opens. Past it the list a parent sees may be
 *  missing real devices, so it is SAID, as the flood it is (state().flood). */
export const MAX_DEVICES = 2000;
/** A clock probe that failed is tried again this often (a successful one every OFFSET_MAX_AGE_MS). */
const CLOCK_RETRY_MS = 30 * 1000;
/**
 * A clock probe is only as exact as its round trip is short: the server's stamp was taken
 * somewhere between the request leaving and the answer arriving, and we assume the middle.
 * One that took longer than this was not a slow network — the request has a 6 s timeout —
 * it was a page that got SUSPENDED mid-flight (screen off, WebView throttled) and resumed
 * minutes later, and its "middle" would put the clock off by half of that. Such a
 * measurement is thrown away and taken again.
 */
const CLOCK_MAX_RTT_MS = 10 * 1000;
/** The app's own callbacks are bounded: a handler that never answers must not stall the inbox. */
const HANDLER_TIMEOUT_MS = 10 * 1000;
const STATUS_TIMEOUT_MS = 4 * 1000;
/**
 * The device's wall clock moving this far against a clock nobody can set is not drift:
 * it was SET — a child in the settings, or the network correcting it.
 */
const CLOCK_JUMP_MS = 2000;
/** While the network demonstrably answers, an unmeasured clock is asked for this often. */
const CLOCK_EVIDENCE_MS = 3000;
/** A polled branch larger than this is not a mailbox, it is a flood (a real one is a few KB). */
const POLL_MAX_BYTES = 512 * 1024;
/** pollAck (v1.3.0): the fixed step between two reads of one receipt, and the longest wait. */
export const ACK_POLL_STEP_MS = 500;
export const ACK_POLL_MAX_MS = 12000;
/** pollAck (C10): the longest single read of a receipt — a read that hangs is cut here, and the next step reads again. */
export const ACK_READ_MAX_MS = 3000;
/** pollAck (C10): what a read or a step answers once the caller has stopped asking (its AbortSignal). */
const POLL_ABORTED = Symbol('pollAck: the caller stopped asking');
/** A flooded command branch is emptied blind — at most this often. */
const FLOOD_PURGE_MS = 60 * 1000;
/** …and a branch that cannot be read is asked for again more and more rarely, up to this. */
const FLOOD_POLL_MAX_MS = 5 * 60 * 1000;
/** A store that could not be READ at start-up is asked again this often, this many times. */
const INIT_RETRY_MS = 10 * 1000;
const INIT_RETRIES = 6;

const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
/** What `bounded` answers for a callback that did not answer IN TIME (not: one that threw). */
const LATE = Symbol('late');
/** The device's word for a standing request, from what the app's handler answered. */
const wordOf = (r) => (r && r.ok === true ? 'applied' : failureCode(r && r.code));
const offlineAnswer = (r) => !!r && !r.ok && r.status === 0 && (r.error === 'network' || r.error === 'timeout');
/** What a watcher knows about the family: every device's card and status — and whether
 *  there were more cards than it will open (MAX_DEVICES). Forgotten with the watch. */
const emptyView = () => ({ dev: {}, stat: {}, crowded: false, listed: false });

/**
 * A clock for INTERVALS: it moves with real time and nobody can set it. On the scale of
 * Date.now() as of the moment it was made, so "0" still means "long ago" to every
 * `now - last >= gap` in this file.
 */
function monotonicClock() {
  const perf = typeof performance !== 'undefined' && performance && typeof performance.now === 'function' ? performance : null;
  if (!perf) return () => Date.now();
  const base = Date.now() - perf.now();
  return () => base + perf.now();
}

export function createRemote(deps = {}) {
  const {
    net = null,
    store,
    readFamilyKey = async () => '',
    readDedup = async () => null,
    deviceInfo = async () => ({}),
    appStatus = async () => ({}),
    // the child is using this device now (a video, a call, a card on the screen), read at every tick.
    // The default says YES — the faster poll — so an engine built without it behaves as before.
    inUse = () => true,
    runCommand = async () => ({ ok: false, code: 'unsupported' }),
    applyWant = async () => ({ ok: false, code: 'unsupported' }),
    onChange = () => {},
    // v1.3.0: the app is woken for a command that waits for the screen — once per command id
    wakeScreen = () => {},
    cryptoApi = remotecrypto,
    env = {}
  } = deps;
  const nowLocal = env.now || (() => Date.now());
  // INTERVALS ARE NEVER MEASURED ON THE WALL CLOCK. "Thirty seconds since the last lease",
  // "five seconds since the last poll", "ten minutes since the clock was checked" used to be
  // Date.now() differences — and a wall clock can be SET. Wound back an hour (a child in the
  // settings; the network correcting a wrong clock) every one of them went negative: no
  // poll, no lease, no clock check, for an hour. `mono` only ever moves forward. (A caller
  // that injects `now` and nothing else gets that for both — it owns its time.)
  const mono = env.mono || (env.now ? nowLocal : monotonicClock());
  const setT = env.setTimeout || ((fn, ms) => setTimeout(fn, ms));
  const clearT = env.clearTimeout || ((id) => clearTimeout(id));
  const rnd = env.random || Math.random;
  const randomBytes = env.randomBytes || undefined;

  /* ---------------- state ---------------- */

  /** 'idle' → not initialised. 'unconfigured' → this build has no database address.
   *  'nocrypto' → no WebCrypto. 'off' → the family has not switched the feature on.
   *  'ready' → a family key is loaded. */
  let phase = 'idle';
  /** What the LAST network exchange said: 'unknown' | 'online' | 'offline' | 'denied'. */
  let link = 'unknown';
  let foreground = false;
  let familyKey = null;
  let fam = null;            // { fid, encKey, paths }
  let st = null;             // the persisted device-local blob
  let info = { model: '', app: '', tv: false, fcm: null };   // fcm: the wake token, 1–300 chars or null (§14.3)
  let dedup = readDedupConfig(null);
  let auditList = [];

  let gen = 0;               // bumped on every teardown; async continuations compare and bail
  let tickTimer = null;
  let clockGate = Promise.resolve();
  let clockBusyGen = -1;     // the generation a clock probe is in flight for
  let clockOk = false;       // THIS session measured the server's clock, and nothing moved since
  let clockAt = 0;           // when it did (monotonic)
  let clockTriedAt = 0;      // the last attempt (monotonic)
  let clockFails = 0;        // attempts in a row that got no usable answer
  let skewRef = null;        // wall clock minus monotonic clock, as of the last look

  let inbox = null;          // subscription on our own inbox
  let lease = null;
  let leaseNonce = '';
  let wantNonce = {};
  let wantDeferred = {}; // name -> the nonce of a want left waiting for the screen (v1.3.0): the tick does not re-read it
  let handledLocal = new Set();
  let junkKeys = new Set();  // inbox nodes known to be noise, still waiting to be deleted
  let inboxRun = { running: false, dirty: false };
  let owed = new Map();      // command id → the answer whose receipt is not in the mailbox yet
  let owedTriedAt = 0;       // when writing one last failed at the network (monotonic)
  let floodPurgedAt = 0;
  let lastStatusAt = 0;
  let lastStatusSig = null;
  let lastStatStamp = 0;     // the stamp of the last status / registry card this process wrote:
  let lastDevStamp = 0;      // a device's own stamps only ever move forward
  let statusRun = null;      // the in-flight status publish
  let statusWant = null;     // { force, nudge } asked for while one was in flight
  let helloDone = false;     // this session's registry card + "I am here" were written
  let helloBusy = false;
  let helloTriedAt = 0;

  let watching = false;
  let wantWatch = false;     // the last thing asked for: watch() sets it BEFORE it waits (see watch())
  let pub = null;            // subscription on the family's public half
  let pubRun = { running: false, dirty: false };
  let view = emptyView();
  // The NEWEST stamp each device ever put on its card and on its status (processPub). Not
  // part of the view on purpose: the view is emptied when the tab is left and when the app
  // goes to the background, and the rule that reads these has to hold across exactly those
  // moments. Never emptied: a device keeps its id whichever family it speaks in, and its
  // stamps are the server's clock, so they only ever go forward.
  const newest = { dev: {}, stat: {} };
  let leasedAt = {};
  let lastLeaseAt = 0;
  let lastOutboxAt = 0;
  // v1.3.0 — the SCREEN, apart from the connection: a permanent device keeps its connection with
  // the screen dark. Off the screen a command that needs it WAITS in the mailbox (screenPlan) and
  // the app is woken once for it; deferredKeys are the commands waiting now.
  let screenOn = true;
  let deferredKeys = new Set();
  let deferredTriedAt = 0;
  const wokenKeys = new Set();
  let sent = [];
  let wantsOut = {};
  const wantLanes = new Map(); // "device/name" → the tail of that node's write queue
  let flushing = null;         // the outbox flush in flight (there is never a second)

  let initPromise = null;
  let initRetryTimer = null;
  let initRetries = 0;
  let saveChain = Promise.resolve();
  let keyChain = Promise.resolve();
  const inflight = new Set(); // sealed writes on the wire right now

  const safe = async (fn) => { try { return await fn(); } catch { return null; } };
  /**
   * Run one of the APP's callbacks with a ceiling. → its value; `undefined` when it threw;
   * LATE when it did not answer in time. The callback may still finish afterwards — we stop
   * waiting, and `onLate` is told what it finally said (`undefined` if it finally threw).
   */
  const bounded = (fn, ms, onLate) => new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (settled) return; settled = true; clearT(timer); resolve(v); };
    const late = (v) => {
      if (typeof onLate !== 'function') return;
      try { onLate(v); } catch { /* a late answer has nobody to throw at */ }
    };
    const timer = setT(() => finish(LATE), ms);
    Promise.resolve().then(fn).then(
      (v) => { if (settled) late(v); else finish(v); },
      () => { if (settled) late(undefined); else finish(undefined); }
    );
  });
  const notify = (what) => { try { onChange(what); } catch { /* a listener must not break the engine */ } };

  /**
   * THE WALL CLOCK CAN BE SET UNDER A RUNNING SESSION, and `st.offset` is only "the server's
   * time minus the wall clock AS IT WAS when measured". So every reading of the server's
   * time first holds the wall clock against the one nobody can set:
   *   - set BACK: the server's time did not move, so the offset is corrected by exactly the
   *     jump, at once;
   *   - set FORWARD: indistinguishable from a device that slept (a monotonic clock may
   *     stand still while it does), where the offset is still RIGHT — so it is left alone.
   * Either way this session's clock is "not measured" again until a new probe lands, and
   * until then nothing is judged and nothing is announced (processInbox, hello, publishOnce).
   *
   * THE REFERENCE OUTLIVES A SESSION (it is taken by a measurement and by nothing else): a
   * clock set back while the app was in the background is corrected at the first reading
   * after it returns, exactly like one set back under a running session. Before the first
   * measurement of the process there is nothing to hold the wall clock against.
   */
  function settleClock() {
    if (skewRef === null || !st) return;
    const skew = nowLocal() - mono();
    const jump = skew - skewRef;
    if (!(Math.abs(jump) >= CLOCK_JUMP_MS)) return;
    skewRef = skew;
    if (jump < 0) { st.offset = Math.round(st.offset - jump); save(); }
    clockOk = false;
    if (phase === 'ready' && foreground && fam) measureClock();
    // (deferred: this runs inside readings a repaint may have asked for)
    Promise.resolve().then(() => notify('state'));
  }
  const serverNow = () => { settleClock(); return nowLocal() + (st ? st.offset : 0); };

  function freshFam(tag) {
    return { tag, seen: {}, recent: {}, floor: 0, res: {}, wantAt: {}, wantSt: {}, outbox: [] };
  }

  /** Whatever the store held — a previous version's blob, junk, nothing — becomes a valid
   *  state. A device identity is only ever MINTED here, never accepted malformed. */
  function normalizeState(raw) {
    const o = isObj(raw) ? raw : {};
    const f = isObj(o.fam) ? o.fam : {};
    return {
      v: 1,
      // 'd' + 19: what newDeviceId mints — and the only shape the database's rules admit
      deviceId: isId(o.deviceId) && o.deviceId[0] === 'd' && o.deviceId.length === 20 ? o.deviceId : newDeviceId(randomBytes),
      role: o.role === 'parent' ? 'parent' : 'controlled',
      name: clipText(typeof o.name === 'string' ? o.name : '', 40),
      offset: Number.isFinite(Number(o.offset)) ? Math.round(Number(o.offset)) : 0,
      fam: {
        tag: typeof f.tag === 'string' ? f.tag : '',
        seen: isObj(f.seen) ? f.seen : {},
        recent: isObj(f.recent) ? f.recent : {},
        floor: Number.isFinite(Number(f.floor)) ? Number(f.floor) : 0,
        // receipts still OWED (see settle()): only for ids still remembered, only known codes
        res: noteResult(f.res, f.seen),
        wantAt: isObj(f.wantAt) ? f.wantAt : {},
        wantSt: isObj(f.wantSt) ? f.wantSt : {},
        // every entry is something the flush can actually send, or it is not kept: one
        // corrupt entry used to throw on every flush, for ever, and pin "1 request waiting"
        outbox: readOutbox(f.outbox)
      }
    };
  }

  /** Writes the engine's state, one write at a time, in order. → true when it is on disk (or there is no store to write to),
   *  false when the store refused it. The caller that MUST know reads it (the command gate: a command whose id is not on disk
   *  does not run); the rest may ignore it, as they always did (v1.3.2). */
  function save() {
    if (!st || !store) return saveChain.then(() => true);
    const snapshot = JSON.parse(JSON.stringify(st));
    const written = saveChain.then(() => store.set(STATE_KEY, snapshot)).then(() => true, () => false);
    saveChain = written; // never rejects, so the chain stays usable after a refusal
    return written;
  }

  /** cmdId → { resolve }: a phone waiting for the receipt of a command it sent (awaitAck). */
  const ackWaiters = new Map();
  function wakeAck(cmdId, ack) {
    const w = ackWaiters.get(cmdId);
    if (!w) return;
    ackWaiters.delete(cmdId);
    w.resolve(ack);
  }

  function audit(entry) {
    auditList = auditPush(auditList, entry);
    if (store) {
      const snapshot = auditList.slice();
      saveChain = saveChain.then(() => store.set(AUDIT_KEY, snapshot)).catch(() => {});
    }
    notify('audit');
  }

  function noteNet(r) {
    if (!r) return;
    const next = r.ok ? 'online'
      : (r.status === 401 || r.status === 403) ? 'denied'
        : r.status === 0 && (r.error === 'network' || r.error === 'timeout') ? 'offline'
          : link;
    if (next === link) return;
    const was = link;
    link = next;
    notify('state');
    // The network just answered and this session still has no clock (a tablet wakes
    // before its Wi-Fi does): ask NOW, not at the next retry — until the clock is measured
    // this device judges nothing and announces nothing. Not after a refusal: a database
    // that denies the probe would be asked again after every other exchange.
    if (next === 'online' && was !== 'denied') measureSoon();
  }

  function measureSoon() {
    if (clockOk || phase !== 'ready' || !foreground || !fam) return;
    clockFails = 0; // back to the fast pace: something just got through
    if (mono() - clockTriedAt < CLOCK_EVIDENCE_MS) return;
    measureClock();
  }

  const displayName = () => (st && st.name) || info.model || 'מכשיר';

  /* ---------------- sealed I/O ---------------- */

  async function putSealed(path, aad, value, max = ENVELOPE_MAX_C) {
    if (!fam || !path || value === null || value === undefined) return { ok: false, status: 0, data: null, error: 'bad' };
    const g = gen;
    const envelope = await cryptoApi.seal(fam.encKey, aad, value);
    if (!envelope) return { ok: false, status: 0, data: null, error: 'seal' };
    if (envelope.c.length > max) return { ok: false, status: 0, data: null, error: 'too-big' };
    // torn down while sealing (went to the background, the key changed): what was about to
    // be written belongs to a session that no longer exists — and, after a key change, to a
    // mailbox this device has just cleaned its traces out of
    if (g !== gen) return { ok: false, status: 0, data: null, error: 'gone' };
    const p = net.put(path, envelope);
    inflight.add(p);
    const r = await p;
    inflight.delete(p);
    noteNet(r);
    return r;
  }

  const openAt = (aad, envelope) => (fam ? cryptoApi.open(fam.encKey, aad, envelope) : Promise.resolve(undefined));
  const removeQuiet = (path) => { if (path) net.remove(path).then(noteNet, () => {}); };

  /* ---------------- subscriptions ---------------- */

  /**
   * One subscribed node: a stream while streams work, plain polling when they do not
   * (the free tier caps simultaneous streams; REST reads are not counted), and a stream
   * retry every few minutes. Driven entirely by tick() — it owns no timer of its own.
   *
   * A node that holds more than a mailbox ever does could not be READ at all (the
   * stream's first event overflowed, or a poll passed its ceiling): `onFlood` is told,
   * and from then on the node is only polled — with a ceiling, more and more rarely —
   * because every attempt to stream it downloads megabytes before it gives up.
   */
  function makeSub(path, onTree, onFlood) {
    let tree = null;
    let handle = null;
    let connSeq = 0;
    let mode = 'sse';
    let fails = 0;
    let attempt = 0;
    let nextAt = 0;
    let openedAt = 0;
    let pollingSince = 0;
    let lastPollAt = 0;
    let pollGap = POLL_MS;
    let baseGapMs = POLL_MS; // the gap between polls when nothing is in flight (the cadence sets it)
    let floodBacked = false; // a flooded node's backoff is kept until a poll reads
    let polling = false;
    let staleMs = STREAM_STALE_MS;
    let live = false;
    let synced = false;
    let flooded = false;
    let stopped = false;

    function flood() {
      flooded = true;
      live = false;
      if (!pollingSince) pollingSince = mono();
      mode = 'poll';
      // the database ANSWERED — with more than a mailbox holds. That is a flood, not a
      // dead network: the link is up, and it is the flood that gets said (linkText)
      noteNet({ ok: true });
      if (typeof onFlood === 'function') { try { onFlood(); } catch { /* best effort */ } }
    }

    function connect() {
      if (stopped || handle) return;
      const my = ++connSeq;
      let over = false;
      const h = net.stream(path, {
        staleMs,
        onOpen: () => {
          if (my !== connSeq || stopped) return;
          // (`fails` is NOT forgiven here: a stream earns that by HOLDING — see onClose)
          pollingSince = 0; mode = 'sse'; live = true;
          openedAt = mono();
          noteNet({ ok: true });
          notify('state');
        },
        onEvent: (kind, p, data) => {
          if (my !== connSeq || stopped) return;
          tree = applyDbEvent(tree, kind, p, data);
          synced = true;
          onTree();
        },
        onClose: (c) => {
          over = true;
          if (my !== connSeq || stopped) return;
          handle = null;
          if (mode === 'sse') live = false;
          // a stream that opened, never heard a single keep-alive and went quiet: this
          // server's keep-alives are sparser than our patience — widen it, do not flap
          if (c.reason === 'stale' && c.opened && c.beats === 0) staleMs = Math.min(staleMs * 2, STALE_MAX_MS);
          if (c.opened && mono() - openedAt >= STABLE_OPEN_MS) {
            // a stream that HELD: whatever came before is forgiven, and it earns a fast reconnect
            fails = 0;
            attempt = 0;
          } else {
            // Never opened — or opened and was cut straight away, which is the same thing
            // to a child waiting for a command: a path that cannot HOLD a stream (an idle
            // timeout shorter than the keep-alive). That used to count as a success, so
            // such a path reconnected for ever and never reached the polling built for it.
            fails++;
            if (!c.opened) noteNet({ ok: false, status: c.status, error: c.status === 0 ? 'network' : 'http' });
          }
          nextAt = mono() + backoffMs(attempt, rnd);
          attempt++;
          if (c.reason === 'overflow') flood();
          if (fails >= STREAM_FAILS_BEFORE_POLL && !pollingSince) { pollingSince = mono(); mode = 'poll'; }
          notify('state');
          // the stream is gone: read the node now, so a command written in the silence is not left
          // for the renewal (v1.3.1, review item 13). A flood, or a poll that took over, reads on its own.
          if (mode === 'sse') void catchUp();
        }
      });
      if (!over) handle = h;
    }

    async function poll(now) {
      polling = true;
      lastPollAt = now;
      const my = connSeq;
      const r = await net.get(path, { maxBytes: POLL_MAX_BYTES });
      polling = false;
      if (stopped || mode !== 'poll' || my !== connSeq) return;
      if (!r.ok && r.error === 'overflow') {
        // answered — with more than a mailbox holds. Not parsed, and asked for again more
        // and more rarely: every look at a flood comes off the family's monthly allowance
        pollGap = Math.min(pollGap * 2, FLOOD_POLL_MAX_MS);
        floodBacked = true;
        flood();
        notify('state');
        return;
      }
      noteNet(r);
      live = !!r.ok;
      if (!r.ok) return;
      pollGap = baseGapMs;
      floodBacked = false;
      // readable again: the stream is worth one try straight away
      if (flooded) { flooded = false; pollingSince = mono() - STREAM_RETRY_MS; }
      tree = applyDbEvent(null, 'put', '/', r.data);
      synced = true;
      onTree();
    }

    /** The cadence (R6) sets the gap between polls. A flood's backoff is never lowered by it. */
    function setBaseGap(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return;
      baseGapMs = ms;
      if (!floodBacked) pollGap = ms;
    }

    /**
     * A stream that just CLOSED may have carried a command written while nothing listened:
     * a silent stream the device gave up on, or a renewal still on the wire. No event will
     * ever bring that command, so the close itself reads the node — at once, not after the
     * renewal's backoff (v1.3.1, review item 13). The read is applied only while nothing newer
     * is in charge: a renewal that opened meanwhile delivers the whole node as its first event,
     * a poll that took over reads on its own, and an older read that lands late is dropped.
     */
    let catchSeq = 0;
    async function catchUp() {
      if (stopped || flooded) return;
      const my = connSeq;
      const seq = ++catchSeq;
      const r = await net.get(path, { maxBytes: POLL_MAX_BYTES });
      if (stopped || my !== connSeq || seq !== catchSeq || handle || mode !== 'sse') return;
      if (!r.ok && r.error === 'overflow') {
        // answered, with more than a mailbox holds: the same flood the poll would meet
        pollGap = Math.min(pollGap * 2, FLOOD_POLL_MAX_MS);
        floodBacked = true;
        flood();
        notify('state');
        return;
      }
      // data only: the link is still judged by the stream's own attempts — a stream that ends says
      // nothing about the network yet, and the next connect is the news (the test pins it)
      if (!r.ok) return;
      tree = applyDbEvent(null, 'put', '/', r.data);
      synced = true;
      onTree();
    }

    function tick(now) {
      if (stopped) return;
      if (mode === 'poll' && !polling && now - lastPollAt >= pollGap) poll(now);
      if (!handle && !flooded && now >= nextAt && transportMode({ fails, pollingSince, now }) === 'sse') {
        // one stream attempt per rest period; polling carries on until it actually opens
        if (pollingSince) pollingSince = now;
        connect();
      }
    }

    /**
     * The network came back (or the user asked): try now instead of waiting out the backoff.
     * ONE look, at once — the thinning of a flooded node's polls is kept: a parent tapping
     * "refresh" over a flood would otherwise buy a megabyte every five seconds again.
     */
    function kick() {
      if (stopped) return;
      nextAt = 0;
      lastPollAt = 0;
      if (pollingSince) pollingSince = mono() - STREAM_RETRY_MS;
      tick(mono());
    }

    /**
     * The node was just emptied (purgeFlood): worth ONE look at the next tick, whatever
     * the gap between polls has grown to. The gap itself is kept — if that look finds the
     * node flooded again, the polls go on thinning out from where they were.
     */
    function recheck() {
      if (stopped || mode !== 'poll') return;
      lastPollAt = 0;
    }

    function stop() {
      stopped = true;
      live = false;
      connSeq++;
      if (handle) { try { handle.close(); } catch { /* ignore */ } handle = null; }
    }

    return {
      connect, tick, kick, stop, recheck, setBaseGap,
      tree: () => tree,
      mode: () => mode,
      live: () => live,
      synced: () => synced,
      flooded: () => flooded
    };
  }

  /** Run `once` now, and again if anything arrived while it ran — never two at a time. */
  function coalesce(run, once) {
    run.dirty = true;
    if (run.running) return;
    run.running = true;
    (async () => {
      try {
        while (run.dirty) { run.dirty = false; await once(); }
      } catch { /* processing must never die for good */ } finally { run.running = false; }
    })();
  }

  /* ---------------- the clock ---------------- */

  function measureClock() {
    if (!fam) return Promise.resolve();
    if (clockBusyGen === gen) return clockGate;
    const g = gen;
    clockBusyGen = g;
    clockTriedAt = mono();
    const skew0 = nowLocal() - mono();
    const p = (async () => {
      const r = await net.serverTime(fam.paths.clk(st.deviceId));
      if (g !== gen) return;
      clockBusyGen = -1;
      const skew1 = nowLocal() - mono();
      // a measurement is only as good as the clock it was taken against: one during which
      // the wall clock was SET straddles two clocks and describes neither
      const steady = Math.abs(skew1 - skew0) < CLOCK_JUMP_MS;
      if (r.ok && steady && r.rtt >= 0 && r.rtt <= CLOCK_MAX_RTT_MS) {
        st.offset = r.offset;
        skewRef = skew1;
        clockAt = mono();
        clockOk = true;
        clockFails = 0;
        save();
        // the pass that ended on an unmeasured clock (processInbox) is run again
        if (inbox) coalesce(inboxRun, processInbox);
        // …and this device may now say that it is here (it says nothing on a guessed clock)
        if (!helloDone) hello();
        notify('state');
      } else if (r.ok) {
        // answered, but unusable (the page slept under it, or the clock moved): taken
        // again by the next tick, not in half a minute
        clockTriedAt = 0;
      } else {
        clockFails++; // no answer, or a refusal: the next try is further away (tick())
      }
      noteNet(r); // LAST: it may ask for a probe, and must find this one finished
    })().catch(() => { if (g === gen) clockBusyGen = -1; });
    clockGate = p;
    return p;
  }

  /* ---------------- controlled side ---------------- */

  async function register() {
    if (!fam) return { ok: false };
    const at = Math.max(serverNow(), lastDevStamp + 1);
    // a card stamped on a guessed clock is not written: hello() writes it once the clock is known
    if (!clockOk) return { ok: false };
    const rec = makeDeviceRecord(
      { name: displayName(), model: info.model, role: st.role, app: info.app, tv: info.tv, fcm: info.fcm },
      { at }
    );
    lastDevStamp = at;
    return putSealed(fam.paths.dev(st.deviceId), aadFor('dev', st.deviceId), rec);
  }

  /**
   * Announce this device: its registry card, then the forced "I am here" status, then the
   * housekeeping that needs a working connection. A tablet usually wakes BEFORE its Wi-Fi
   * does, so the first attempt often fails at the network — it is retried by the tick and
   * by kick() until it lands. Without that a device that came forward offline stayed
   * invisible to the parent for the whole session.
   *
   * A DEVICE WITH NO MEASURED CLOCK DOES NOT ANNOUNCE ITSELF: every stamp in its card and
   * its status would be a guess, and a parent would read "online" over a tablet that is
   * judging nothing. The gate is register()'s (the card is the first thing written, and
   * nothing follows a card that was not); the measurement that succeeds calls this.
   */
  async function hello() {
    if (helloBusy || helloDone || phase !== 'ready' || !foreground || !fam) return;
    const g = gen;
    helloBusy = true;
    helloTriedAt = mono();
    try {
      const r = await register();
      if (g !== gen || !r.ok) return;
      helloDone = true;
      await publishStatus({ force: true });
      if (g !== gen) return;
      pruneOwnAcks();
      flushOutbox();
      if (watching) writeLeases();
    } finally { if (g === gen) helloBusy = false; }
  }

  function wantMap() {
    const out = {};
    for (const n of Object.keys(WANTS)) {
      const at = Number(st.fam.wantAt[n]);
      if (Number.isFinite(at) && at > 0) out[n] = { at, st: String(st.fam.wantSt[n] || '') };
    }
    return out;
  }

  /**
   * Something a want had set ended ON THIS DEVICE, not by a newer request: the parent's
   * code released the lock here, or its timer ran out. The device's word for that want
   * changes with it — the stamp does not (it is still the newest request acted on) — so
   * the phone that asked reads "released on the device", never a stale "done".
   *
   * Only an APPLIED want can end: a request this device refused set nothing, and its
   * refusal stays the answer. → whether the word changed.
   */
  function noteWant(name, word) {
    if (phase !== 'ready' || !fam || !isWantName(name)) return false;
    if (!isWantEnding(word) || st.fam.wantSt[name] !== 'applied') return false;
    st.fam.wantSt[name] = word;
    save();
    audit({ at: serverNow(), dir: 'in', t: 'want:' + name, from: null, ok: true, code: word });
    publishStatus({ nudge: true });
    return true;
  }

  /**
   * Publish this device's status — or not. A device nobody is watching writes NOTHING
   * (remotelogic.statusPublishPlan): the status is not even built. The one exception is beat(),
   * the permanent service's heartbeat (v1.3.0), which writes on the native clock. `force` is the pair of
   * writes every session makes (came forward / went back); `nudge` is "the watcher is
   * waiting for this" (a command just ran) and skips the throttle while a lease is live.
   */
  function publishStatus(opts = {}) {
    statusWant = {
      force: !!(opts.force || (statusWant && statusWant.force)),
      nudge: !!(opts.nudge || (statusWant && statusWant.nudge))
    };
    if (!statusRun) {
      statusRun = (async () => {
        try {
          while (statusWant) {
            const next = statusWant;
            statusWant = null;
            await publishOnce(next);
          }
        } catch { /* a failed publish is retried by the next tick */ } finally { statusRun = null; }
      })();
    }
    return statusRun;
  }

  async function publishOnce({ force, nudge }) {
    if (phase !== 'ready' || !fam || st.role !== 'controlled') return;
    const g = gen;
    const leased = leaseLive(lease, serverNow());
    // a status stamped on a guessed clock is not written (see hello())
    if (!clockOk) return;
    if (!force && !leased) return;
    const seen = await bounded(
      () => appStatus({ toServer: (ms) => (Number(ms) > 0 ? Number(ms) + st.offset : 0) }),
      STATUS_TIMEOUT_MS
    );
    if (g !== gen) return;
    // v1.3.2 (review B6): the screen the tablet is on. A parent's phone reads a dark screen from it and says the tablet waits for it
    const body = { ...(isObj(seen) ? seen : {}), fg: foreground, mode: inbox ? inbox.mode() : 'sse', app: info.app, want: wantMap(), screen: screenOn };
    // never at or below the last one this process wrote: a watcher keeps the NEWEST stamp
    // it has seen for a device and treats an older envelope as a replay (processPub)
    const stamp = Math.max(serverNow(), lastStatStamp + 1);
    if (!clockOk) return;
    const status = makeStatus(body, { at: stamp });
    if (!status) return;
    // the playhead moves every second; it must not count as "the status changed"
    const forSig = { ...status, at: 0, play: status.play ? { ...status.play, pos: 0 } : null };
    const sig = canonical(forSig);
    const now = mono();
    const must = force || (nudge && leased);
    if (!must && !statusPublishPlan({ now, lastAt: lastStatusAt, lastSig: lastStatusSig, sig, leased })) return;
    lastStatusAt = now;
    lastStatusSig = sig;
    lastStatStamp = status.at;
    const r = await putSealed(fam.paths.stat(st.deviceId), aadFor('stat', st.deviceId), status);
    if (!r.ok && lastStatusSig === sig) lastStatusSig = null; // let a later pass retry
  }

  /** Whether a command's SENDER is a parent's device: its own card, read now (the rule of 27.12.2026 —
   *  under a lock only a parent's call rings, and remotelogic.commandGate decides it from this answer).
   *  The card is read with the registry's replay rule: an older card never speaks for a newer one. What
   *  cannot be read (no id, no key, no card, a refused or slow read) is NOT a parent. */
  async function senderIsParent(from) {
    try {
      const path = fam && fam.paths ? fam.paths.dev(from) : null;
      if (!path) return false;
      const r = await net.get(path, { maxBytes: POLL_MAX_BYTES });
      noteNet(r);
      if (!r.ok || !isObj(r.data)) return false;
      const plain = await openAt(aadFor('dev', from), r.data);
      const card = plain === undefined ? null : readDeviceRecord(plain);
      if (!card) return false;
      const top = hasOwn(newest.dev, from) ? newest.dev[from] : 0;
      if (card.at < top && !(top > serverNow() + MAX_FUTURE_MS)) return false; // a replay is not news
      newest.dev[from] = card.at;
      return card.role === 'parent';
    } catch {
      return false;
    }
  }

  async function execute(cmd) {
    if (cmd.t === 'ping') return { ok: true, code: 'ok' };
    if (cmd.t === 'rename') {
      st.name = cmd.x.name;
      save();
      if (!(await register()).ok) helloDone = false; // the new card is written by the next tick
      notify('state');
      return { ok: true, code: 'ok' };
    }
    // a call is judged by its SENDER: the handler is told, before it runs, whether that sender is a parent's device
    // (the sender is read INSIDE the bound, with the handler: a card that answers slowly is a slow command, never an unbounded wait — E3)
    const r = await bounded(async () => runCommand(cmd, { fromParent: cmd.t === 'call' ? await senderIsParent(cmd.from) : false }), HANDLER_TIMEOUT_MS);
    // not "it failed" — "it did not answer in time": the action may still happen, and the
    // parent is told exactly that
    if (r === LATE) return { ok: false, code: 'slow' };
    return r && r.ok === true ? { ok: true, code: 'ok' } : { ok: false, code: failureCode(r && r.code) };
  }

  /**
   * Write one receipt — and only THEN let go of its command. → 'paid' | 'offline' | 'gone'.
   *
   * The order is the whole point. The command used to be removed whether or not its
   * receipt had been written, so a network that failed under the answer — or an app that
   * went to the background while the handler ran — left a command that RAN reading "no
   * answer" on the phone that sent it. A receipt is OWED until it is in the mailbox
   * (`owed`, and on disk in `fam.res` for a command that was judged), and the command
   * node stays where it is until then.
   */
  async function settle(key) {
    const code = owed.get(key);
    const home = st.fam;
    const me = st.deviceId;
    const P = fam.paths;
    const at = serverNow();
    if (!clockOk) return 'offline'; // not stamped on a guess either: the next pass pays
    const r = await putSealed(P.ack(me, key), aadFor('ack', me, key),
      makeAck({ at, ok: code === 'ok', code, from: me }));
    if (!r.ok && r.status === 0 && r.error === 'gone') return 'gone'; // the session ended under it
    if (offlineAnswer(r)) { owedTriedAt = mono(); return 'offline'; }
    // written — or refused by the database, which is an ANSWER too (the same receipt would
    // be refused for ever): either way nothing more is owed
    owed.delete(key);
    if (st && st.fam === home && hasOwn(home.res, key)) {
      const rest = { ...home.res };
      delete rest[key];
      home.res = rest;
      save();
    }
    removeQuiet(`${P.inbox(me)}/cmd/${key}`);
    return 'paid';
  }

  /**
   * The inbox could not even be READ: more is waiting there than a family could ever
   * send. Under the shipped rules the only branch of an inbox that can grow without bound
   * is `cmd/`, so it is emptied BLIND — one request, at most once a minute. A real command
   * caught in the flood goes with it and reads "no answer" on the phone; standing
   * requests (`want/`) and the watch lease are not touched.
   */
  function purgeFlood() {
    if (phase !== 'ready' || !fam || !st) return;
    const now = mono();
    if (now - floodPurgedAt < FLOOD_PURGE_MS) return;
    floodPurgedAt = now;
    const box = inbox;
    net.remove(`${fam.paths.inbox(st.deviceId)}/cmd`).then((r) => {
      noteNet(r);
      // emptied: the tablet is deaf until it reads its inbox again, and the next poll may
      // be minutes away by now — so it looks once, at the next tick
      if (r.ok && box && inbox === box) box.recheck();
    }, () => {});
  }

  /**
   * A standing request in the inbox that this session has not finished with: one it has
   * not opened yet, or one stamped AHEAD of our clock and waiting for it (processInbox
   * consumes neither). ONE rule, asked by the pass ("open this one?") and by the tick
   * ("is another pass due?") — two copies of it once disagreed, and a request nobody was
   * going to look at again read as "waiting".
   */
  const wantUnread = (wants, name) => hasOwn(wants, name) && isObj(wants[name]) && wantNonce[name] !== wants[name].n;
  // A want left waiting for the screen is not waiting for the tick either: the screen coming on runs the pass
  // (setScreen), and the want's own life runs out in the verdict below, so nothing re-checks it on a timer (F3).
  // Only the COMMANDS that wait are re-checked on the tick (deferredKeys).
  const wantWaiting = () => {
    const wants = inbox ? (inbox.tree() || {}).want : null;
    return isObj(wants) && Object.keys(WANTS).some((name) => wantUnread(wants, name) && wantDeferred[name] !== wants[name].n);
  };

  async function processInbox() {
    const g = gen;
    const box = inbox;
    // the commands that wait for the screen are counted again by THIS pass (the tick re-runs it while any
    // waits: deferredDue). Reset BEFORE the first early return: a pass that ends at once (no family, no clock
    // measured yet) must not leave a stale key that keeps the tick running a pass that does nothing (F6).
    deferredKeys = new Set();
    if (!fam || !box) return;
    const home = st.fam;
    const role = st.role;
    // A pass ends with its session — and with the ROLE: a device that became a parent's
    // mid-pass must not go on running what was sent to a child's tablet.
    const alive = () => g === gen && inbox === box && st.role === role;
    // NOTHING IS JUDGED ON A CLOCK THIS SESSION HAS NOT MEASURED. Not "judged on the
    // offset in storage" (that describes the wall clock as it was when stored), and not
    // "after waiting for the probe that is on the wire" either: nothing is consumed and
    // nothing is answered — the pass ENDS, and the measurement that succeeds runs it again
    // (measureClock). A child who winds the tablet's clock back an hour and cuts the Wi-Fi
    // under the probe used to get every command refused as "ahead of the clock" — and
    // REMEMBERED as seen — for as long as the process lived. The same gate is why a
    // receipt still owed is not let go as "an hour old" when the clock is set FORWARD.
    const start = serverNow();
    if (!clockOk) return;
    const tree = box.tree() || {};
    const me = st.deviceId;
    const P = fam.paths;
    let nudge = false;

    // 1. is a parent screen watching? (a child's tablet is watched; a parent's phone never is)
    const w = role === 'controlled' ? tree.watch : null;
    if (!isObj(w)) { lease = null; leaseNonce = ''; } else if (w.n !== leaseNonce) {
      const plain = await openAt(aadFor('watch', me), w);
      if (!alive()) return;
      const now = serverNow();
      if (!clockOk) return;
      const wasLive = leaseLive(lease, now);
      leaseNonce = w.n;
      lease = plain === undefined ? null : readLease(plain);
      if (!wasLive && leaseLive(lease, now)) nudge = true;
    }

    // 2. desired state — applied ONCE per stamp, then the tablet's own mechanism owns it
    // (Only a child's tablet holds desired states: a parent's phone reads none.)
    const wants = role === 'controlled' && isObj(tree.want) ? tree.want : {};
    for (const name of Object.keys(WANTS)) {
      if (!wantUnread(wants, name)) continue;
      const envelope = wants[name];
      const plain = await openAt(aadFor('want', me, name), envelope);
      if (!alive()) return;
      const want = plain === undefined ? null : readWant(name, plain);
      const now = serverNow();
      if (!clockOk) return;
      const verdict = want ? wantVerdict({ want, lastAt: home.wantAt[name], serverNow: now }) : 'bad';
      // a stamp ahead of our clock is NOT consumed: it stays unread (wantWaiting), so the
      // tick runs this pass again until the clock reaches it, or a newer request takes its place
      if (verdict === 'future') continue;
      // THE SCREEN RULE FOR WANTS (v1.3.0, R11, docs/REMOTE_CONTROL.md §8.2): a lock or a containment is UI,
      // so it waits for the screen like a command does, and the app is woken once for it. The want stays
      // UNREAD (not consumed): the pass the screen coming on starts runs it, and its own life still runs out
      // in the verdict above. The volume level and the dimming are the device's own and apply at once (SILENT_VERBS).
      if (verdict === 'apply' && screenPlan({ type: name, screenOn }) === 'wait') {
        wantDeferred[name] = envelope.n;
        wakeOnce(`want:${name}:${envelope.n}`);
        continue;
      }
      wantNonce[name] = envelope.n;
      if (verdict !== 'apply') continue;
      const plan = name === 'lock' ? lockPlan(want, now)
        : name === 'contain' ? containPlan(want, now)
          : { kind: 'set', ...want.x };
      let word = 'applied';
      if (plan.kind === 'expired') word = 'expired';
      else if (plan.kind === 'bad') word = 'error';
      else {
        const stamp = want.at;
        const r = await bounded(() => applyWant(name, plan, { want, serverNow: now }), HANDLER_TIMEOUT_MS, (late) => {
          // it DID answer — after we stopped waiting. If this is still the newest request
          // acted on, its word is corrected: "slow" was never a verdict.
          if (!st || st.fam !== home || home.wantAt[name] !== stamp || home.wantSt[name] !== 'slow') return;
          home.wantSt[name] = wordOf(late);
          save();
          publishStatus({ nudge: true });
        });
        if (!alive()) return; // re-applied on the next run — applying a want twice is harmless
        word = r === LATE ? 'slow' : wordOf(r);
      }
      home.wantAt[name] = want.at;
      home.wantSt[name] = word;
      save();
      audit({ at: now, dir: 'in', t: 'want:' + name, from: want.from, ok: word === 'applied', code: word });
      nudge = true;
    }

    // 3. commands, oldest first (ids sort by time). (A branch whose keys are all small
    // integers comes off the wire as an ARRAY; remotelogic.applyDbEvent has already made
    // it the map it is.)
    const cmds = isObj(tree.cmd) ? tree.cmd : {};
    for (const id of [...handledLocal]) if (!hasOwn(cmds, id)) { handledLocal.delete(id); junkKeys.delete(id); }
    const cmdPath = (key) => `${P.inbox(me)}/cmd/${key}`;
    // receipts this device still owes from an earlier pass or an earlier SESSION (see
    // settle). One nobody can want any more — its command died long ago — is let go.
    const keep = {};
    let forgot = false;
    for (const [id, code] of Object.entries(home.res)) {
      if (Number(home.seen[id]) > start - ACK_PRUNE_AGE_MS) {
        keep[id] = code;
        if (!owed.has(id)) owed.set(id, code);
      } else {
        // …and whatever is left of the command in the inbox goes with it: this session
        // has already looked at that node, so nothing else would ever remove it
        owed.delete(id);
        forgot = true;
        removeQuiet(cmdPath(id));
      }
    }
    // (On disk with the next save. A process that ends before one lets the same receipts go
    // again when it is back: forgetting twice is forgetting once.)
    if (forgot) home.res = keep;

    let netDown = false;
    for (const key of Object.keys(cmds).sort()) {
      if (handledLocal.has(key)) continue;
      const path = cmdPath(key);
      // Noise — a key that is not an id, or a payload this family's key does not open AT THIS
      // NODE — is never a command. It is opened ONCE (remembered in handledLocal, so a
      // flooded inbox costs one decrypt per entry, not one per pass) and deleted in bounded
      // batches below; a real command sorted after it is still reached in this same pass.
      if (!isId(key)) { handledLocal.add(key); junkKeys.add(key); continue; }
      const plain = await openAt(aadFor('cmd', me, key), cmds[key]);
      if (!alive()) return;
      if (plain === undefined) { handledLocal.add(key); junkKeys.add(key); continue; }
      const now = serverNow();
      if (!clockOk) return; // the clock moved under this pass: judged by the next one
      handledLocal.add(key);
      const cmd = readCommand(plain);
      if (!cmd) {
        // THE FAMILY'S, BUT NOT A COMMAND THIS BUILD KNOWS (a newer app on the phone). It is
        // answered — ONCE. Its id is remembered exactly like a judged command's, so the same
        // envelope put back at its node is a replay, and a replay is never answered twice.
        // (The id is sealed into the envelope, so the time inside it is the sender's own.)
        const idAt = cmdIdTime(key) || now;
        if (hasOwn(home.seen, key)) { if (!owed.has(key)) removeQuiet(path); continue; }
        if (home.floor > 0 && idAt <= home.floor) { removeQuiet(path); continue; }
        const noted = noteCommand(home, { cmd: { at: idAt }, cmdId: key, serverNow: now, ran: false, future: idAt - now > MAX_FUTURE_MS });
        home.seen = noted.seen;
        home.recent = noted.recent;
        home.floor = noted.floor;
        owed.set(key, 'unsupported');
        home.res = noteResult(home.res, home.seen, key, 'unsupported');
        await save();
        if (!alive()) return;
      } else {
        const verdict = commandVerdict({
          cmd, cmdId: key, serverNow: now,
          seen: home.seen, floor: home.floor, recent: home.recent, dedup
        });
        if (verdict.reason === 'dup-id') {
          // Judged before. If its receipt is still owed it is written below. Otherwise this
          // is a REPLAY of a command that was already answered — and a replay is never
          // answered twice: an answer would let whoever holds the mailbox's address
          // overwrite a receipt, and keep this tablet writing.
          if (!owed.has(key)) removeQuiet(path);
          continue;
        }
        if (verdict.reason === 'old') {
          // older than everything this device still remembers: a replay from beyond the
          // seen list's horizon. Gone in silence — not remembered, not answered, not logged.
          removeQuiet(path);
          continue;
        }
        // A PARENT'S PHONE OBEYS A CALL AND NOTHING ELSE (docs/REMOTE_CONTROL.md §14.4). Any other command is
        // refused here: it is remembered and answered like any judged command, and nothing runs. A verdict
        // that already says "not now" (expired, a repeat, a stamp ahead of the clock) keeps its own word.
        const phoneRefuses = role !== 'controlled' && cmd.t !== 'call';
        // THE SCREEN RULE (v1.3.0, R11, docs/REMOTE_CONTROL.md §8.2). A fresh command that needs the screen
        // is not judged, remembered or answered while the app is off it: it stays in the mailbox, the app
        // is woken ONCE for it, and the pass after setScreen(true) runs it. Its life still runs out — a
        // pass that finds it expired answers it like any other. Presses that wait together meet the
        // same-press window on the way out, exactly as they would online.
        if (verdict.run && !phoneRefuses && screenPlan({ type: cmd.t, value: cmd.x, screenOn }) === 'wait') {
          handledLocal.delete(key); // not handled: the next pass decrypts and judges it again
          deferredKeys.add(key);
          const kind = callWakeKind(cmd.t, cmd.x);
          // a waiting RING names its SENDER to the wake (v1.3.2): a parent's ring passes a tablet's lock, and the native side
          // needs the flag before the app is up. Read once per command — the app is woken once for it.
          const fromParent = kind === 'call' && !wokenKeys.has(key) ? await senderIsParent(cmd.from) : false;
          wakeOnce(key, kind, fromParent);
          continue;
        }
        const noted = noteCommand(home, { cmd, cmdId: key, serverNow: now, ran: verdict.run && !phoneRefuses, future: verdict.reason === 'future' });
        home.seen = noted.seen;
        home.recent = noted.recent;
        home.floor = noted.floor;
        let result;
        if (!verdict.run || phoneRefuses) {
          const code = !verdict.run
            ? (verdict.reason === 'dup-window' ? 'dup' : verdict.reason === 'future' ? 'clock' : 'expired')
            : 'native';
          result = { ok: false, code };
          owed.set(key, result.code);
          home.res = noteResult(home.res, home.seen, key, result.code);
          await save();
          if (!alive()) return;
        } else {
          // AT MOST ONCE, AND ANSWERED EVEN IF THE PROCESS DIES UNDER THE HANDLER (v1.3.1, review item 13). The id AND the
          // receipt "slow" (it may have been done) are written BEFORE anything runs: a handler that returns replaces the
          // marker with its own answer (below); a process that ends under it pays "slow" when it is back (the start-up pass).
          if (st && st.fam === home) home.res = noteResult(home.res, home.seen, key, 'slow');
          // AT MOST ONCE (v1.3.2, decision 2026-12-28): a store that REFUSES the id does not run the command — a restart that found
          // the id missing would run it a second time. Such a command is answered as refused (the receipt below), and nothing it would do is done.
          const recorded = await save(); // the id is on disk before anything runs
          if (!alive()) return;
          if (recorded === false) result = { ok: false, code: 'error' };
          else result = await execute(cmd);
          // THE ANSWER IS KEPT UNTIL ITS RECEIPT IS WRITTEN — on disk, so a session (or a
          // process) that ends under the handler still owes it, and pays when it is back
          if (st && st.fam === home) { home.res = noteResult(home.res, home.seen, key, result.code); save(); }
          if (!alive()) {
            audit({ at: now, dir: 'in', t: cmd.t, from: cmd.from, ok: result.ok, code: result.code });
            if (g === gen && fam && st.fam === home) {
              // the SESSION goes on — the device stopped being a controlled one under the
              // handler. The command did run, so its receipt is still written.
              owed.set(key, result.code);
              await settle(key);
            }
            // (The session ENDED under the handler: the answer is on disk, and whichever
            // session is up next pays it — its first look at the inbox runs a pass, and
            // one that arrived while this pass was still running is run the moment it
            // returns: there is ONE inboxRun for the engine's whole life.)
            return;
          }
          owed.set(key, result.code);
        }
        audit({ at: now, dir: 'in', t: cmd.t, from: cmd.from, ok: result.ok, code: result.code });
      }
      if (netDown) continue; // the network just failed under a receipt: this one waits too
      const paid = await settle(key);
      if (!alive()) return;
      if (paid === 'offline') netDown = true; else nudge = true;
    }

    // receipts owed from before this pass
    if (!netDown && owed.size && mono() - owedTriedAt >= OUTBOX_RETRY_MS) {
      for (const key of [...owed.keys()].sort()) {
        const paid = await settle(key);
        if (!alive()) return;
        if (paid === 'offline') break;
        nudge = true;
      }
    }

    let swept = 0;
    for (const key of [...junkKeys]) {
      if (swept++ >= JUNK_PER_PASS) break; // the rest goes on the next tick
      junkKeys.delete(key);
      removeQuiet(cmdPath(key));
    }

    if (nudge && alive()) publishStatus({ nudge: true });
  }

  /** Receipts nobody collected (the sender went away) are swept when the device comes forward. */
  async function pruneOwnAcks() {
    const g = gen;
    if (!fam) return;
    const base = fam.paths.acks(st.deviceId);
    const r = await net.get(base, { query: { shallow: 'true' } });
    if (g !== gen || !r.ok || !isObj(r.data)) return;
    const cutoff = serverNow() - ACK_PRUNE_AGE_MS;
    let n = 0;
    for (const id of Object.keys(r.data)) {
      if (n >= JUNK_PER_PASS) break;
      if (!(cmdIdTime(id) > cutoff)) { n++; removeQuiet(`${base}/${id}`); }
    }
  }

  /* ---------------- parent side ---------------- */

  async function writeLease(id) {
    leasedAt[id] = mono();
    return putSealed(fam.paths.watch(id), aadFor('watch', id), makeLease({ at: serverNow(), from: st.deviceId }));
  }

  function leaseTargets() {
    const out = [];
    for (const [id, c] of Object.entries(view.dev)) {
      if (c.value && c.value.role === 'controlled' && id !== st.deviceId) out.push(id);
    }
    return out;
  }

  function writeLeases() {
    if (!fam || !watching) return;
    lastLeaseAt = mono();
    for (const id of leaseTargets()) writeLease(id);
  }

  async function processPub() {
    const g = gen;
    if (!fam || !pub) return;
    const tree = pub.tree() || {};
    const P = fam.paths;
    let changed = false;
    let crowded = false;

    for (const [kind, read] of [['dev', readDeviceRecord], ['stat', readStatus]]) {
      const src = isObj(tree[kind]) ? tree[kind] : {};
      const cache = view[kind];
      for (const id of Object.keys(cache)) if (!hasOwn(src, id)) { delete cache[id]; changed = true; }
      let n = 0;
      for (const id of Object.keys(src)) {
        // device ids are 'd' + 19: anything else under here is noise and is not even opened
        if (!isId(id) || id[0] !== 'd' || id.length !== 20 || !isObj(src[id])) continue;
        if (++n > MAX_DEVICES) { crowded = true; break; }
        const held = hasOwn(cache, id) ? cache[id] : null;
        if (held && (held.n === src[id].n || held.stale === src[id].n)) continue;
        const plain = await openAt(aadFor(kind, id), src[id]);
        if (g !== gen) return;
        const value = plain === undefined ? null : read(plain);
        // A DEVICE'S CARD AND STATUS ONLY EVER MOVE FORWARD IN ITS OWN STAMPS. An older
        // genuine envelope put back at the node — anyone who knows the mailbox's address
        // can do that — is not news: it showed "done ✓✓" again over a lock that had been
        // released on the tablet. What is held is kept, and the replay is remembered so
        // it is not opened again. (Unless the newest stamp claims a time that has not
        // come: then IT is the one that cannot be trusted.)
        // ⚠️ MEASURED AGAINST THE NEWEST STAMP EVER SEEN, NOT AGAINST WHAT IS HELD. What is
        // held can be taken away by the same hand: junk put over the node blanks it, a
        // delete removes it, and leaving the tab or the app empties the whole view — and
        // the old envelope put back AFTER any of those used to be read as news (review
        // finding). With nothing left to keep, the device simply says nothing until its
        // own next word; a replay is never what fills the gap.
        const top = hasOwn(newest[kind], id) ? newest[kind][id] : 0;
        if (value && value.at < top && !(top > serverNow() + MAX_FUTURE_MS)) {
          if (held) held.stale = src[id].n;
          else cache[id] = { n: src[id].n, value: null };
          continue;
        }
        if (value) newest[kind][id] = value.at;
        cache[id] = { n: src[id].n, value };
        changed = true;
      }
    }

    // More well-named cards than any family has devices: somebody who knows the address
    // filled the registry, and a real device may be among the ones not opened. The parent
    // is told so (state().flood → linkText) instead of being shown a list that looks whole.
    if (crowded !== view.crowded) { view.crowded = crowded; notify('state'); }
    // THE LIST IS WHOLE only once a pass has read the whole registry into the view (state().listed).
    // The stream says "synced" BEFORE this pass has filled the view, and a card judged in that gap
    // would see an empty list that says nothing about its device.
    if (!view.listed) { view.listed = true; notify('state'); }

    // receipts for what THIS device sent
    const acks = isObj(tree.ack) ? tree.ack : {};
    for (const s of sent) {
      if (s.state !== 'sent' && s.state !== 'noack') continue;
      const mine = hasOwn(acks, s.to) && isObj(acks[s.to]) ? acks[s.to] : null;
      const envelope = mine && hasOwn(mine, s.cmdId) ? mine[s.cmdId] : null;
      if (!isObj(envelope)) continue;
      const plain = await openAt(aadFor('ack', s.to, s.cmdId), envelope);
      if (g !== gen) return;
      const ack = plain === undefined ? null : readAck(plain);
      if (!ack) continue;
      s.state = 'done';
      s.ack = ack;
      changed = true;
      wakeAck(s.cmdId, ack);
      removeQuiet(P.ack(s.to, s.cmdId));
    }

    // a controlled device that appeared since the last lease round
    if (watching) {
      for (const id of leaseTargets()) if (!leasedAt[id]) writeLease(id);
    }
    if (changed) notify('devices');
  }

  function expireSent() {
    const now = serverNow();
    let changed = false;
    for (const s of sent) {
      if (s.state !== 'sent') continue;
      const life = (COMMANDS[s.type] ? COMMANDS[s.type].ttl : 30000) + ACK_GRACE_MS;
      if (now - s.at > life) { s.state = 'noack'; changed = true; }
    }
    if (changed) notify('sent');
  }

  /**
   * ONE WRITE AT A TIME PER WANT NODE. A queued request flushed late used to race a newer
   * request for the same node — two writes on the wire, the last to LAND wins, and the one
   * that landed last was the OLD one: the parent pressed "release", the phone said "sent",
   * and the tablet stayed locked until somebody typed the code into it. Everything that
   * writes a standing request — setWant and the flush — takes its turn here.
   */
  function inWantLane(key, job) {
    const prev = wantLanes.get(key) || Promise.resolve();
    const run = prev.then(() => job());
    const tail = run.then(() => {}, () => {});
    wantLanes.set(key, tail);
    tail.then(() => { if (wantLanes.get(key) === tail) wantLanes.delete(key); });
    return run;
  }

  /** Send what waited for the network. Never two flushes at once. */
  function flushOutbox() {
    if (flushing) return flushing;
    if (!fam || !st || !st.fam.outbox.length) return Promise.resolve();
    lastOutboxAt = mono();
    const p = flushOnce().catch(() => {}).then(() => { if (flushing === p) flushing = null; });
    flushing = p;
    return p;
  }

  async function flushOnce() {
    const g = gen;
    const home = st.fam;
    let offline = false;
    for (const item of home.outbox.slice()) {
      if (offline || g !== gen || st.fam !== home) return;
      const key = item.to + '/' + item.name;
      await inWantLane(key, async () => {
        if (g !== gen || st.fam !== home) return;
        const want = readWant(item.name, item.want);
        const mine = want && hasOwn(wantsOut, key) && wantsOut[key].at === want.at ? wantsOut[key] : null;
        const drop = (state) => {
          home.outbox = home.outbox.filter((x) => x !== item);
          save();
          if (mine) mine.state = state;
          notify('sent');
        };
        const now = serverNow();
        const dead = !want
          || (item.name === 'lock' && lockPlan(want, now).kind === 'expired')
          || (item.name === 'contain' && containPlan(want, now).kind === 'expired');
        if (dead) { drop('failed'); return; }
        // LOOK BEFORE WRITING. What is at the node may be NEWER than what waited here —
        // another parent's phone asked for something else meanwhile — and a queued
        // request never goes over a newer one.
        const path = fam.paths.want(item.to, item.name);
        const aad = aadFor('want', item.to, item.name);
        const cur = await net.get(path);
        if (g !== gen || st.fam !== home) return;
        noteNet(cur);
        if (offlineAnswer(cur)) { offline = true; return; } // still no network: keep the queue
        if (cur.ok && isObj(cur.data)) {
          const plain = await openAt(aad, cur.data);
          if (g !== gen || st.fam !== home) return;
          const there = plain === undefined ? null : readWant(item.name, plain);
          if (there && there.at > want.at) { drop('replaced'); return; }
        }
        // THIS DEVICE HAS SINCE ASKED FOR SOMETHING ELSE for the node — while that read was
        // on the wire (setWant registers a request the moment it is made, and takes its
        // turn in this lane right behind us). Sending the old one first would make the
        // tablet act on it: a lock flashing up before the release that follows. It is left
        // where it is; the newer request settles the queue when its own write answers.
        if (want && hasOwn(wantsOut, key) && wantsOut[key] !== mine && wantsOut[key].at > want.at) return;
        // re-sealed, but with its ORIGINAL stamp: a queued "lock for 20 minutes" still ends
        // when the parent meant it to
        const r = await putSealed(path, aad, item.want);
        if (g !== gen || st.fam !== home) return;
        if (offlineAnswer(r)) { offline = true; return; }
        // an HTTP refusal is an ANSWER (the rules deny, the value is too big): the item is
        // dropped and reported, never retried every ten seconds for ever
        drop(r.ok ? 'sent' : 'failed');
      });
    }
  }

  /* ---------------- lifecycle ---------------- */

  function teardown() {
    gen++;
    if (tickTimer !== null) { clearT(tickTimer); tickTimer = null; }
    if (inbox) { inbox.stop(); inbox = null; }
    if (pub) { pub.stop(); pub = null; }
    lease = null; leaseNonce = ''; wantNonce = {}; wantDeferred = {}; handledLocal = new Set(); junkKeys = new Set();
    // a command that waited for the screen is not waited for across a teardown: the tick must not keep
    // re-running a pass for a session that has ended (F6)
    deferredKeys = new Set(); deferredTriedAt = 0;
    owed = new Map(); owedTriedAt = 0;
    view = emptyView();
    leasedAt = {};
    clockBusyGen = -1;
    lastStatusSig = null;
    helloDone = false; helloBusy = false; helloTriedAt = 0;
    // (the clock is NOT forgotten here: the goodbye status that follows a teardown is still
    // stamped on this session's measurement. bringUp() starts every session unmeasured.)
  }

  function armTick() {
    if (tickTimer !== null) return;
    const g = gen;
    tickTimer = setT(() => {
      tickTimer = null;
      if (g !== gen) return;
      try { tick(); } catch { /* one bad pass must not end the loop */ }
      if (g === gen && foreground && phase === 'ready') armTick();
    }, TICK_MS);
  }

  /** The inbox of THIS device, for either role. A child's tablet obeys every command it is sent; a parent's
   *  phone obeys a CALL and nothing else (processInbox refuses the rest): its inbox is there so that a
   *  call can ring it (docs/REMOTE_CONTROL.md §14.4). */
  function startInbox() {
    if (inbox || !fam) return;
    inbox = makeSub(fam.paths.inbox(st.deviceId), () => coalesce(inboxRun, processInbox), purgeFlood);
    inbox.connect();
  }

  function startPub() {
    if (pub || !fam) return;
    pub = makeSub(fam.paths.pub, () => coalesce(pubRun, processPub));
    pub.connect();
  }

  function bringUp() {
    if (phase !== 'ready' || !fam || !foreground) return;
    lastTouchAt = mono(); // coming to the foreground is a touch: the tablet is in use for a while
    armTick();
    // EVERY SESSION STARTS UNMEASURED. The offset in storage describes the wall clock as
    // it was when it was stored; nothing is judged and nothing is announced on it. The
    // measurement that succeeds is what says hello().
    clockOk = false;
    clockFails = 0;
    measureClock();
    startInbox();
    if (watching) startPub();
  }

  async function loadKey() {
    // AN UNREADABLE KEY IS NOT "NO KEY". A read that failed used to look exactly like a
    // family that had switched the feature off: a working session was torn down, and this
    // device's traces were deleted from the mailbox. Now nothing changes, and the next
    // refresh (every settings write and backup pull asks for one) reads again.
    let key;
    try { key = String((await readFamilyKey()) || ''); } catch { return false; }
    try { dedup = readDedupConfig(await readDedup()); } catch { /* the windows it had */ }
    if (key === familyKey && phase !== 'idle') return false;
    teardown();
    // This device's own traces in the mailbox it is leaving (the key was rotated, or the
    // feature was switched off on another device): best effort, never awaited.
    if (fam && st) {
      const old = fam.paths;
      const me = st.deviceId;
      // after whatever is still on the wire has landed — a delete that overtook a write
      // would leave exactly the trace it was sent to remove
      Promise.all([...inflight]).then(() => {
        for (const p of [old.dev(me), old.stat(me), old.acks(me), old.inbox(me)]) removeQuiet(p);
      });
    }
    familyKey = key;
    fam = null;
    sent = [];
    wantsOut = {};
    if (!cryptoApi.isFamilyKey(key)) { phase = 'off'; return true; }
    const d = await cryptoApi.deriveFamily(key);
    if (!d) { phase = 'nocrypto'; return true; }
    fam = { fid: d.fid, encKey: d.encKey, paths: remotePaths(d.fid) };
    const tag = d.fid.slice(0, 16);
    // another family (the key was rotated, or this device changed accounts): nothing the
    // old one sent, acked or queued applies here
    if (st.fam.tag !== tag) st.fam = freshFam(tag);
    phase = 'ready';
    return true;
  }

  function init() {
    if (initPromise) return initPromise;
    let again = false; // this attempt could not READ what it needs: the next call asks again
    const attempt = (async () => {
      if (!net || !net.configured) { phase = 'unconfigured'; return; }
      if (!cryptoApi.cryptoAvailable() || !store) { phase = 'nocrypto'; return; }
      // A READ THAT FAILED IS NOT AN EMPTY STORE. This device's identity lives in that
      // blob: taking "could not read" for "nothing there" minted a second identity and
      // SAVED it over the first — a ghost tablet on the parent's phone for ever, and every
      // standing request addressed to the old id lost. A failed read leaves the engine
      // idle, writes nothing, and is asked again (the next call; a few timed retries).
      let raw;
      let log;
      try {
        raw = await store.get(STATE_KEY);
        log = await store.get(AUDIT_KEY);
      } catch { again = true; return; }
      let next;
      try { next = normalizeState(raw); } catch { phase = 'nocrypto'; return; }
      st = next;
      auditList = Array.isArray(log) ? log.filter(isObj).slice(0, 100) : [];
      const i = (await safe(() => deviceInfo())) || {};
      // fcm is validated by makeDeviceRecord (readDeviceRecord), the one place a card field is read
      info = { model: clipText(i.model, 60), app: clipText(i.app, 20), tv: i.tv === true, fcm: i.fcm };
      await loadKey();
      if (phase === 'idle') {
        // the family key could not be READ (which is not "there is none"): the same rule
        st = null;
        again = true;
        return;
      }
      initRetries = 0;
      save();
      // a retry that succeeded after the app had already come forward
      if (foreground) bringUp();
    })().catch(() => { if (phase === 'idle') { st = null; again = true; } })
      .then(() => { if (again && initPromise === attempt) initPromise = null; });
    initPromise = attempt;
    return attempt;
  }

  /**
   * init() left the engine idle: the store could not be read. Nothing else would ask
   * again until the app next comes forward or a setting is written — and a tablet that
   * started through one bad read must not stay out of a parent's reach for as long as the
   * child keeps it open. A few spaced retries, then it is left to those.
   */
  function armInitRetry() {
    if (initRetryTimer !== null || initRetries >= INIT_RETRIES) return;
    initRetryTimer = setT(async () => {
      initRetryTimer = null;
      if (!foreground || phase !== 'idle') return;
      initRetries++;
      await init();
      if (phase === 'idle') armInitRetry(); else notify('state');
    }, INIT_RETRY_MS);
  }

  const usable = () => phase !== 'idle' && phase !== 'unconfigured' && phase !== 'nocrypto' && !!st;

  /** The app came to the front / went to the back. Streams live only in the foreground. */
  async function setForeground(on) {
    await init();
    on = on === true;
    if (on === foreground) return;
    foreground = on;
    if (!usable()) { if (on && phase === 'idle') { initRetries = 0; armInitRetry(); } return; }
    if (on) { bringUp(); notify('state'); return; }
    // Going back: free the connections and invalidate everything in flight FIRST, then say
    // goodbye. The order matters — the goodbye awaits the app's status, and a quick return
    // to the foreground during that await starts a fresh bring-up that a LATER teardown
    // would kill.
    const goodbye = phase === 'ready' && !!fam && st.role === 'controlled';
    teardown();
    notify('state');
    if (goodbye) await publishStatus({ force: true });
  }

  /**
   * The app came to the screen, or left it (v1.3.0). The CONNECTION is setForeground's business: a
   * permanent device keeps it with the screen dark. Off the screen, a command that needs the screen
   * waits (screenPlan); on it, the waiting ones are judged at once. Nothing is sent or written here.
   */
  function setScreen(on) {
    on = on === true;
    if (on === screenOn) return;
    screenOn = on;
    wokenKeys.clear();
    notify('state');
    if (on && inbox && phase === 'ready' && foreground && fam) coalesce(inboxRun, processInbox);
  }

  /**
   * The app is woken for a command that waits for the screen — ONCE per command id. `kind` is the wake's kind
   * (v1.3.2): 'call' for a waiting RING, so the tablet rings it with the call's sound; null for everything else.
   * `parent` (v1.3.2): true when the ring's SENDER is a parent's device; it reaches the wake as the label.
   */
  function wakeOnce(key, kind = null, parent = false) {
    if (wokenKeys.has(key)) return;
    if (wokenKeys.size >= WAKE_MEMORY) wokenKeys.clear();
    wokenKeys.add(key);
    try { Promise.resolve(wakeScreen(key, kind, parent === true)).catch(() => {}); } catch { /* a wake never throws */ }
  }

  /**
   * The permanent service's heartbeat (v1.3.0): a status write on the NATIVE clock, so that the
   * watchers keep seeing this device while its screen is dark — a WebView's own timers may be
   * throttled by the system off the screen (a 2 s tick can become a minute).
   */
  function beat() {
    if (phase === 'ready' && foreground && fam) publishStatus({ force: true });
  }

  /** Re-read the family key and the dedup windows (after a Drive pull, or a settings
   *  change on this device). Restarts on a key change. → changed? Calls are serialized. */
  function refreshKey() {
    const run = async () => {
      await init();
      if (!usable()) return false;
      const changed = await loadKey();
      if (changed) {
        save();
        if (foreground) bringUp();
        notify('state');
      }
      return changed;
    };
    const p = keyChain.then(run, run);
    keyChain = p.catch(() => {});
    return p;
  }

  /** The child touched the screen or a key: the tablet is in use for IDLE_AFTER_MS more (R6). */
  let lastTouchAt = NaN;
  function touch() { lastTouchAt = mono(); }

  function tick() {
    if (phase !== 'ready' || !foreground || !fam) return;
    const now = mono();
    // The clock: checked again every ten minutes. While it is NOT measured this device is
    // deaf and mute — so it is asked for again after three seconds, then 6, 12, 24, and
    // every half minute from there (a dead network is not hammered; one lost request is
    // not half a minute of silence). Any exchange that succeeds restarts the fast pace.
    const due = clockOk
      ? now - clockAt > OFFSET_MAX_AGE_MS && now - clockTriedAt >= CLOCK_RETRY_MS
      : now - clockTriedAt >= Math.min(CLOCK_RETRY_MS, CLOCK_EVIDENCE_MS * 2 ** Math.min(clockFails, 4));
    if (due) measureClock();
    // R6 — the child's tablet samples its inbox less often while nothing uses it: the POLLING
    // fallback only (a stream is pushed). A parent's phone keeps POLL_MS: its inbox is what rings.
    if (inbox && st.role === 'controlled') {
      let idle = false;
      try {
        idle = cadenceFor({ now, lastTouchAt, inUse: !!inUse(), watched: !!leaseLive(lease, serverNow()) }) === 'idle';
      } catch { idle = false; } // a doubt is "use": the faster poll
      inbox.setBaseGap(idle ? IDLE_POLL_MS : POLL_MS);
    }
    if (inbox) inbox.tick(now);
    if (pub) pub.tick(now);
    // another look at the inbox without waiting for it to change: noise still to delete,
    // a request waiting for the clock to reach its stamp, a receipt the network refused
    const deferredDue = deferredKeys.size > 0 && now - deferredTriedAt >= DEFER_RECHECK_MS;
    if (deferredDue) deferredTriedAt = now;
    if (inbox && (junkKeys.size || wantWaiting() || deferredDue || (owed.size && now - owedTriedAt >= OUTBOX_RETRY_MS))) coalesce(inboxRun, processInbox);
    if (!helloDone && now - helloTriedAt >= HELLO_RETRY_MS) hello();
    publishStatus();
    if (watching && now - lastLeaseAt >= LEASE_REFRESH_MS) writeLeases();
    expireSent();
    if (st.fam.outbox.length && now - lastOutboxAt >= OUTBOX_RETRY_MS) flushOutbox();
  }

  /* ---------------- public: parent actions ---------------- */

  async function watch() {
    // THE LAST CALL WINS. The intent is recorded before the wait and read again after it:
    // an unwatch() that came in while init() was still on its way used to be overwritten
    // when this resumed — the tab was closed, and the phone went on holding the stream and
    // writing leases, so every tablet kept publishing for a screen nobody was looking at.
    wantWatch = true;
    await init();
    if (!wantWatch) return;
    watching = true;
    if (phase === 'ready' && foreground) { startPub(); writeLeases(); }
  }

  function unwatch() {
    wantWatch = false;
    watching = false;
    if (pub) { pub.stop(); pub = null; }
    view = emptyView();
    leasedAt = {};
  }

  function listDevices() {
    if (!usable()) return [];
    const now = serverNow();
    const out = [];
    for (const [id, c] of Object.entries(view.dev)) {
      if (!c.value) continue;
      const stat = hasOwn(view.stat, id) && view.stat[id] ? view.stat[id].value : null;
      out.push({ id, self: id === st.deviceId, rec: c.value, stat, online: c.value.role === 'controlled' && deviceOnline(stat, now) });
    }
    const rank = (d) => (d.self ? 2 : d.rec.role === 'controlled' ? 0 : 1);
    out.sort((a, b) => rank(a) - rank(b) || a.rec.name.localeCompare(b.rec.name) || (a.id < b.id ? -1 : 1));
    return out;
  }

  /**
   * ONE read of the family's registry for a device that is NOT watching (v1.3.0: the home call
   * button asks who can be called). A single GET of pub/dev, each card opened and read exactly as
   * the stream's pass reads it (the id shape, MAX_DEVICES, the card's own AAD, readDeviceRecord,
   * and the forward-only rule against the newest stamp ever seen). No stream, no lease, no write,
   * and nothing is put into the watched view. Foreground only.
   * → [{ id, self, rec }] sorted like listDevices | null when it could not be read (or is not whole).
   */
  async function readDevicesOnce() {
    if (phase !== 'ready' || !fam || !foreground) return null;
    const g = gen;
    const path = fam.paths.pub + '/dev';
    const r = await net.get(path, { maxBytes: POLL_MAX_BYTES });
    if (g !== gen) return null;
    noteNet(r);
    if (!r.ok) return null;
    const src = isObj(r.data) ? r.data : {};
    const out = [];
    let n = 0;
    for (const id of Object.keys(src)) {
      if (!isId(id) || id[0] !== 'd' || id.length !== 20 || !isObj(src[id])) continue;
      // more cards than any family has: the list is not whole, and a partial one is not offered
      if (++n > MAX_DEVICES) return null;
      const plain = await openAt(aadFor('dev', id), src[id]);
      if (g !== gen) return null;
      const value = plain === undefined ? null : readDeviceRecord(plain);
      if (!value) continue;
      const top = hasOwn(newest.dev, id) ? newest.dev[id] : 0;
      if (value.at < top && !(top > serverNow() + MAX_FUTURE_MS)) continue; // a replay is not news
      newest.dev[id] = value.at;
      out.push({ id, self: id === st.deviceId, rec: value });
    }
    const rank = (d) => (d.self ? 2 : d.rec.role === 'controlled' ? 0 : 1);
    out.sort((a, b) => rank(a) - rank(b) || a.rec.name.localeCompare(b.rec.name) || (a.id < b.id ? -1 : 1));
    return out;
  }

  /** A momentary command. Never queued: if it does not go out now, it is not sent at all. */
  async function send(to, type, value) {
    await init();
    // a clock probe on the wire is worth waiting for — the stamp decides whether the tablet
    // runs this. One that FAILED is not asked for again here: the command goes out on the
    // best clock there is, and the tablet (whose clock is always measured) judges it.
    if (!clockOk && clockBusyGen === gen) await clockGate;
    if (phase !== 'ready' || !fam) return { ok: false, error: phase };
    if (!isId(to) || to === st.deviceId) return { ok: false, error: 'bad' };
    const at = serverNow();
    // the window THIS device holds for the type rides along: the parent may have tuned it
    // a second ago, and the receiver's copy of the family's settings is only as fresh as
    // its last Drive pull
    const cmd = makeCommand(type, value, { at, from: st.deviceId, dedupSec: dedup[type] });
    if (!cmd) return { ok: false, error: 'bad' };
    const cmdId = newCmdId(at, randomBytes);
    const entry = { cmdId, to, type, value: cmd.x, at, state: 'sending', ack: null, error: null };
    sent = [entry].concat(sent).slice(0, SENT_KEEP);
    notify('sent');
    const r = await putSealed(fam.paths.cmd(to, cmdId), aadFor('cmd', to, cmdId), cmd);
    entry.state = r.ok ? 'sent' : 'failed';
    entry.error = r.ok ? null : (r.status === 401 || r.status === 403 ? 'denied' : r.error || 'http');
    audit({ at, dir: 'out', t: type, to, ok: r.ok, code: r.ok ? 'sent' : entry.error });
    notify('sent');
    return { ok: r.ok, cmdId, error: entry.error };
  }

  /**
   * A desired state. If the write cannot reach the server it is QUEUED (the only thing
   * that ever is) and retried with its original stamp; → { ok, queued, at }.
   */
  async function setWant(to, name, value) {
    await init();
    if (!clockOk && clockBusyGen === gen) await clockGate;
    if (phase !== 'ready' || !fam) return { ok: false, error: phase };
    if (!isId(to) || to === st.deviceId) return { ok: false, error: 'bad' };
    const key = to + '/' + name;
    const home = st.fam;
    // A STAMP NEWER THAN EVERYTHING THIS DEVICE KNOWS OF FOR THE NODE: its own last
    // request, one still waiting in the queue, and the one the tablet reports having acted
    // on. The tablet applies only what is NEWER than the last request it acted on, so two
    // presses in one millisecond — or a press just after this clock was corrected
    // backwards — must still be told apart.
    const queued = home.outbox.find((x) => x.to === to && x.name === name);
    const stat = hasOwn(view.stat, to) && view.stat[to] ? view.stat[to].value : null;
    const at = nextWantStamp(
      serverNow(),
      hasOwn(wantsOut, key) ? wantsOut[key].at : 0,
      queued ? queued.want.at : 0,
      stat && stat.want && stat.want[name] ? stat.want[name].at : 0
    );
    const want = makeWant(name, value, { at, from: st.deviceId });
    if (!want) return { ok: false, error: 'bad' };
    // Registered NOW, before it waits its turn: the parent sees "sending" at once, the next
    // press is stamped after this one, and a queued OLDER request about to be flushed
    // learns that it has been overtaken. (Held by reference: by the time the write
    // answers, wantsOut[key] may already be a newer request's.)
    const mine = { at: want.at, x: want.x, state: 'sending' };
    wantsOut[key] = mine;
    notify('sent');
    return inWantLane(key, async () => {
      // the family changed, or the feature went off, while this waited its turn
      if (phase !== 'ready' || !fam || !st || st.fam !== home) {
        mine.state = 'failed';
        notify('sent');
        return { ok: false, error: 'gone' };
      }
      const r = await putSealed(fam.paths.want(to, name), aadFor('want', to, name), want);
      let out;
      if (r.ok) {
        home.outbox = outboxDrop(home.outbox, to, name);
        mine.state = 'sent';
        out = { ok: true, queued: false, at: want.at };
      } else if (offlineAnswer(r)) {
        home.outbox = outboxPut(home.outbox, { to, name, want });
        mine.state = 'queued';
        out = { ok: true, queued: true, at: want.at };
      } else {
        // refused. The OLDER request still waiting for this node must not be sent in its
        // place by the next flush — the parent has just asked for something else.
        home.outbox = outboxDrop(home.outbox, to, name);
        mine.state = 'failed';
        out = { ok: false, error: r.status === 401 || r.status === 403 ? 'denied' : r.error || 'http' };
      }
      save();
      audit({ at: want.at, dir: 'out', t: 'want:' + name, to, ok: out.ok, code: out.ok ? (out.queued ? 'queued' : 'sent') : out.error });
      notify('sent');
      return out;
    });
  }

  /**
   * What this device last asked of `to` for `name`, and what the tablet says it did —
   * with whether the tablet is THERE and when it last spoke, so "sent" over a request a
   * connected tablet never acted on can be told from "sent, waiting for it to wake".
   */
  function wantInfo(to, name) {
    const key = to + '/' + name;
    const out = hasOwn(wantsOut, key) ? wantsOut[key] : null;
    const stat = hasOwn(view.stat, to) && view.stat[to] ? view.stat[to].value : null;
    const ack = stat && stat.want && stat.want[name] ? stat.want[name] : null;
    return {
      sent: out, ack, settled: !!(out && ack && ack.at >= out.at),
      online: deviceOnline(stat, serverNow()),
      statAt: stat ? stat.at : null,
      // v1.3.2 (review B6): a request the tablet holds until its screen comes on is said so (wantText), not "send again" — the same
      // screen rule the tablet applies (screenPlan; only an explicit screen-off waits, and a silent verb never does)
      screenWait: !!stat && screenPlan({ type: name, screenOn: stat.screen }) === 'wait'
    };
  }

  /** Drop a device from the registry (it reappears the next time the app opens there). */
  async function forget(id) {
    await init();
    if (phase !== 'ready' || !fam || !isId(id) || id === st.deviceId) return { ok: false };
    const P = fam.paths;
    const rs = await Promise.all([P.dev(id), P.stat(id), P.acks(id), P.inbox(id)].filter(Boolean).map((p) => net.remove(p)));
    return { ok: rs.length === 4 && rs.every((r) => r.ok) };
  }

  /**
   * Erase everything this family ever put in the mailbox (before a key rotation / switch-off).
   * A rotation names the key it REPLACES: that mailbox is emptied by its own address, whatever
   * key this engine holds by the time the write lands (the engine follows the key setting, so
   * after the new key is stored its own `fam` already points at the new family — v1.3.1, item 12).
   */
  async function wipeFamily(previousKey = null) {
    await init();
    if (phase !== 'ready' || !fam) return { ok: false };
    let root = fam.paths.root;
    if (previousKey !== null) {
      let d = null;
      try { d = await cryptoApi.deriveFamily(previousKey); } catch { return { ok: false }; }
      if (!d) return { ok: false };
      root = remotePaths(d.fid).root;
    }
    const r = await net.remove(root);
    noteNet(r);
    return { ok: r.ok };
  }

  async function setRole(role) {
    await init();
    if (!usable()) return;
    const next = role === 'parent' ? 'parent' : 'controlled';
    if (next === st.role) return;
    st.role = next;
    await save();
    // A parent's phone reads no watch lease and no desired state — both are a child's tablet's business. A
    // request whose handler was stopped UNDER was opened and never recorded: it must read as unopened if
    // this device is a child's again, or the phone that asked would read "sent" for ever. (Commands need
    // nothing here: what was run is on disk, and what is owed is read back from there.)
    if (next === 'parent') { lease = null; leaseNonce = ''; wantNonce = {}; wantDeferred = {}; }
    if (phase === 'ready' && foreground) {
      // A parent's phone KEEPS its inbox: a call can ring it (processInbox obeys nothing else there). A pass
      // in flight sees the role change and stops (processInbox: alive()) — and what it left in the inbox is
      // read again now, under the NEW role (a parent answers what it was sent with a refusal or a call; a
      // child's tablet obeys what the parent left there). Nothing arrives on the stream for an old node.
      startInbox();
      if (inbox) coalesce(inboxRun, processInbox);
      if (!(await register()).ok) helloDone = false;
      if (next === 'controlled') publishStatus({ force: true });
    }
    notify('state');
  }

  async function setName(name) {
    await init();
    if (!usable()) return;
    st.name = clipText(typeof name === 'string' ? name : '', 40);
    await save();
    if (phase === 'ready' && foreground && !(await register()).ok) helloDone = false;
    notify('state');
  }

  /**
   * Prove the database is set up the way the security model needs — from THIS device,
   * against the REAL database. → [{ id, level: 'ok'|'warn'|'fail'|'skip', detail }]
   *
   * The second half is the part no test in this repo can cover: that the rules DENY. A
   * project left in "test mode" lets anyone read and write everything; these probes write
   * nothing that survives and say so plainly when a door is open.
   */
  async function diagnose() {
    await init();
    const out = [];
    const add = (id, level, detail = '') => out.push({ id, level, detail: String(detail) });
    const why = (r) => (r.status ? 'HTTP ' + r.status : r.error || 'error');
    const isDenied = (r) => r.status === 401 || r.status === 403;
    add('config', net && net.configured ? 'ok' : 'fail');
    if (!net || !net.configured) return out;
    add('crypto', cryptoApi.cryptoAvailable() ? 'ok' : 'fail');
    if (!cryptoApi.cryptoAvailable() || !st) return out;
    add('key', fam ? 'ok' : 'fail');
    if (!fam) return out;
    const P = fam.paths;
    const me = st.deviceId;

    const t = await net.serverTime(P.clk(me));
    noteNet(t);
    add('clock', t.ok ? 'ok' : 'fail', t.ok ? `${t.rtt}ms / ${t.offset}ms` : why(t));
    // without a working write nothing below can be judged: the rules group says so in one line, and nothing below runs
    if (!t.ok) { add('rules', 'skip', 'clock'); return out; }

    const probeId = newCmdId(serverNow(), randomBytes);
    const aad = aadFor('ack', me, probeId);
    const token = randomToken(10, randomBytes);
    const w = await putSealed(P.ack(me, probeId), aad, { v: REMOTE_PROTO, probe: token });
    let roundtrip = false;
    if (w.ok) {
      const r = await net.get(P.ack(me, probeId));
      const back = r.ok ? await openAt(aad, r.data) : undefined;
      roundtrip = isObj(back) && back.probe === token;
      await net.remove(P.ack(me, probeId));
    }
    add('roundtrip', roundtrip ? 'ok' : 'fail', w.ok ? '' : why(w));

    const strayPath = 'kp-probe/' + randomToken(12, randomBytes);
    const stray = await net.put(strayPath, 1);
    if (stray.ok) { await net.remove(strayPath); add('rules-write', 'fail', 'open'); } else add('rules-write', isDenied(stray) ? 'ok' : 'warn', why(stray));

    const root = await net.get('', { query: { shallow: 'true' } });
    add('rules-read', root.ok ? 'fail' : isDenied(root) ? 'ok' : 'warn', root.ok ? 'open' : why(root));

    const shapePath = P.dev(me) + '/x';
    const shape = await net.put(shapePath, 1);
    if (shape.ok) { await net.remove(shapePath); add('rules-shape', 'warn', 'open'); } else add('rules-shape', isDenied(shape) ? 'ok' : 'warn', why(shape));

    // the rules also say what a node may be NAMED: a standing request that is not one of the names the rules list
    // (the WANTS catalog) must be refused even when its value has the right shape
    const namePath = `${P.inbox(me)}/want/zz`;
    const named = await net.put(namePath, { n: 'x'.repeat(16), c: 'x' });
    if (named.ok) { await net.remove(namePath); add('rules-keys', 'warn', 'open'); } else add('rules-keys', isDenied(named) ? 'ok' : 'warn', why(named));

    // v1.3.2: `fx` is the newest standing request. A database still running the v1.3.1 rules refuses it, and no row above
    // says so: the first effects switch would be refused and read "לא נשלח". The probe writes under a random device id of
    // its own (the rules admit any well-formed id's `want/fx`), never under this device's inbox, and removes only its own
    // node at once: a request a parent's phone writes into this inbox while the probe runs is not touched.
    const probeInbox = newDeviceId(randomBytes);
    const fxPath = `${P.inbox(probeInbox)}/want/fx`;
    const fx = await net.put(fxPath, { n: 'x'.repeat(16), c: 'x' });
    if (fx.ok) { await net.remove(fxPath); add('rules-fx', 'ok', 'accepted'); }
    else if (isDenied(fx)) add('rules-fx', 'fail', 'denied');
    else add('rules-fx', 'warn', why(fx));

    const forged = await net.put(P.clk(me), 1);
    if (forged.ok) { await net.serverTime(P.clk(me)); add('rules-clock', 'warn', 'open'); } else add('rules-clock', isDenied(forged) ? 'ok' : 'warn', why(forged));

    // (Either role holds the inbox while it is in the foreground — a parent's phone too, for a call.)
    if (inbox) add('stream', inbox.mode() === 'sse' && inbox.live() ? 'ok' : 'warn', inbox.mode());
    else add('stream', 'skip', 'idle');
    // how writes travel is information, not a check: the row is skipped (never ok), and the line names the route
    add('route', 'skip', typeof net.writeRoute === 'function' ? net.writeRoute() : 'native');
    return out;
  }

  function state() {
    return {
      phase, link, foreground, watching, screen: screenOn,
      deviceId: st ? st.deviceId : null,
      role: st ? st.role : 'controlled',
      name: st ? displayName() : '',
      customName: st ? st.name : '',
      mode: inbox ? inbox.mode() : 'idle',
      live: inbox ? inbox.live() : false,
      pubMode: pub ? pub.mode() : 'idle',
      pubSynced: pub ? pub.synced() : false,
      // the registry was read through in full by THIS subscription: an absent device has left —
      // and never while it is crowded: a registry past MAX_DEVICES was read in part only (v1.2.1 review)
      listed: !!pub && pub.synced() && view.listed === true && !view.crowded,
      leased: !!st && leaseLive(lease, serverNow()),
      offset: st ? st.offset : 0,
      // whether THIS session has measured the server's clock (until it has, nothing is
      // judged and nothing is announced)
      clock: clockOk,
      // a branch of the mailbox holds more than this device will read
      flood: !!((inbox && inbox.flooded()) || (pub && (pub.flooded() || view.crowded))),
      queued: st ? st.fam.outbox.length : 0
    };
  }

  /* ---------------- the overt peek's side channel (v1.3.0, docs/REMOTE_CONTROL.md §14.2) ----------------
   * Signalling nodes f/<fid>/sig/<session>/<k> carry ONE sealed value each (an SDP), and the
   * clip's sealing lives here too, because the family key may be named in this module and in
   * remotehost.js only. Every method refuses while the engine is not ready: nothing is sent
   * or read under a key this session has not finished loading. */

  /** Seal `value` at the signalling node `session/k` and write it. → { ok } | { ok: false, error }.
   *  opts.journal === false: the node is NOT listed for the start-up sweep. Only for a node whose REMOVAL belongs to the other
   *  side — the peek's clip mark, which the phone removes when it reads it — so this device's next start never takes it first. */
  async function sigPut(session, k, value, opts) {
    if (phase !== 'ready' || !fam) return { ok: false, error: 'unusable' };
    const path = fam.paths.sig(session, k);
    if (!path) return { ok: false, error: 'bad' };
    const env = await cryptoApi.seal(fam.encKey, aadFor('sig', session, k), value);
    if (!env) return { ok: false, error: 'seal' };
    // v1.3.1 (review item 8): listed on this device BEFORE it is written, so a write whose answer never came
    // (or a process that dies after it) is still a node this device can name when it next starts
    if (!(opts && opts.journal === false)) await sigJournalAdd(session, k);
    const r = await net.put(path, env);
    noteNet(r);
    return r.ok ? { ok: true } : { ok: false, error: r.error || 'http' };
  }

  /** Read and open the signalling node `session/k` → { ok, value } (value undefined = absent)
   *  | { ok: false, error } — 'noise' for anything that does not open under its own name. */
  async function sigGet(session, k) {
    if (phase !== 'ready' || !fam) return { ok: false, error: 'unusable' };
    const path = fam.paths.sig(session, k);
    if (!path) return { ok: false, error: 'bad' };
    const r = await net.get(path);
    noteNet(r);
    if (!r.ok) return { ok: false, error: r.error || 'http' };
    if (r.data === null || r.data === undefined) return { ok: true, value: undefined };
    const value = await openAt(aadFor('sig', session, k), r.data);
    return value === undefined ? { ok: false, error: 'noise' } : { ok: true, value };
  }

  /** Delete a signalling node once its exchange is over (best effort, like every removal). A removal the
   *  mailbox CONFIRMS is unlisted from the journal; one it does not confirm stays listed for the next start. */
  function sigRemove(session, k) {
    const path = phase === 'ready' && fam ? fam.paths.sig(session, k) : null;
    if (!path) return;
    net.remove(path).then((r) => {
      noteNet(r);
      if (r && r.ok === true) void sigJournalDrop(session, k);
    }, () => {});
  }

  /* ---- the signalling journal (v1.3.1, review item 8) ----
   * Every node this device WRITES is listed on the device, as [session, k] pairs under SIG_JOURNAL_KEY, before the
   * write, and unlisted once this device removes it. A call or a peek that ends while the other side is away leaves
   * its node in the mailbox, and so does a process that dies before its own removal. The start-up sweep
   * (sweepSignalling) removes exactly what this device listed, and never another device's node. Every change to the
   * list runs after the change before it, as one read and one write, so no update can write back a stale read. */
  const SIG_JOURNAL_KEY = 'remote:sigjournal';
  const SIG_JOURNAL_MAX = 64;
  let sigChain = Promise.resolve();

  const sigPairsOf = (raw) => (Array.isArray(raw)
    ? raw.filter((e) => Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && typeof e[1] === 'string')
    : []);

  /** Run `change(list)` on the journal after every change before it. `change` returns the new list, or null for
   *  "nothing to write". Past the cap the OLDEST entries go, and their nodes are removed with them (best effort). */
  function journalChange(change) {
    const run = sigChain.then(async () => {
      try {
        const list = sigPairsOf(await store.get(SIG_JOURNAL_KEY));
        const next = change(list);
        if (next === null) return list;
        const overflow = next.length > SIG_JOURNAL_MAX ? next.splice(0, next.length - SIG_JOURNAL_MAX) : [];
        await store.set(SIG_JOURNAL_KEY, next);
        if (phase === 'ready' && fam) for (const [s, k] of overflow) removeQuiet(fam.paths.sig(s, k));
        return next;
      } catch { return null; }   // a store that cannot be read or written never stops a write or a removal
    });
    sigChain = run.catch(() => null);
    return run;
  }

  /** List a node this device is about to write. */
  function sigJournalAdd(session, k) {
    return journalChange((list) => (list.some((e) => e[0] === session && e[1] === k) ? null : [...list, [session, k]]));
  }

  /** Unlist a node this device has removed. */
  function sigJournalDrop(session, k) {
    return journalChange((list) => {
      const next = list.filter((e) => !(e[0] === session && e[1] === k));
      return next.length === list.length ? null : next;
    });
  }

  /** The start-up sweep: remove every node this device still lists, that its last life wrote and did not remove.
   *  → true when it ran (the engine is ready under its key), false when it could not run yet. */
  async function sweepSignalling() {
    if (phase !== 'ready' || !fam) return false;
    await sigChain;   // the journal is read after every change in flight
    let entries;
    try { entries = sigPairsOf(await store.get(SIG_JOURNAL_KEY)); } catch { return false; }
    for (const [s, k] of entries) {
      const path = fam.paths.sig(s, k);
      if (!path) { await sigJournalDrop(s, k); continue; }   // a name outside the rules' shape was never a node of ours
      const r = await net.remove(path);
      noteNet(r);
      if (r && r.ok === true) await sigJournalDrop(s, k);
    }
    return true;
  }

  /** A clip's bytes sealed under its file name → the sealed Uint8Array, or null. */
  async function clipSeal(bytes, name) {
    if (phase !== 'ready' || !fam) return null;
    return cryptoApi.sealBytes(fam.encKey, String(name), bytes);
  }

  /** The inverse: sealed bytes read back under their file name → the plain bytes, or null. */
  async function clipOpen(bytes, name) {
    if (phase !== 'ready' || !fam) return null;
    return cryptoApi.openBytes(fam.encKey, String(name), bytes);
  }

  /** The receipt of a command THIS device sent, once it has arrived — or null after `ms`.
   *  A phone starts a peek only on the tablet's yes (its receipt), never on the write alone. */
  function awaitAck(cmdId, ms = 8000) {
    const hit = sent.find((e) => e && e.cmdId === cmdId);
    if (!hit) return Promise.resolve(null);
    if (hit.ack) return Promise.resolve(hit.ack);
    return new Promise((resolve) => {
      const timer = setT(() => { ackWaiters.delete(cmdId); resolve(null); }, Math.max(0, ms | 0));
      ackWaiters.set(cmdId, { resolve: (ack) => { clearT(timer); resolve(ack); } });
    });
  }

  /**
   * The receipt of a command THIS device sent, READ for it — for a device that is not watching
   * (v1.3.0: a tablet that rings another; receipts otherwise arrive only through the watched
   * stream). A bounded series of GETs of the one ack node, opened under that node's own AAD and
   * read by readAck, every ACK_POLL_STEP_MS until `ms` (at most ACK_POLL_MAX_MS) has passed on the
   * MONOTONIC clock. Each GET is cut at ACK_READ_MAX_MS or at the time left, whichever is less (the
   * last one may run one step past the deadline): a slow network cannot stretch the wait to 25 reads
   * of 6 s each (C10). `signal` (an AbortSignal) ends the wait at once — the caller has stopped asking.
   * NO watch, NO lease, NO write (the receipt is left for its writer's prune). Foreground only:
   * a device that is not on the screen makes no request and answers null at once.
   * → the receipt | null (none by the deadline, the caller stopped asking, or not in the foreground).
   */
  async function pollAck(cmdId, ms = ACK_POLL_MAX_MS, signal = null) {
    const hit = sent.find((e) => e && e.cmdId === cmdId);
    if (!hit) return null;
    if (hit.ack) return hit.ack;
    // the deadline is on the MONOTONIC clock: a wall clock set back an hour must not stretch the wait (C10)
    const deadline = mono() + Math.min(Math.max(0, Number(ms) || 0), ACK_POLL_MAX_MS);
    for (;;) {
      if (hit.ack) return hit.ack; // the stream got there first (a watching device)
      if (signal && signal.aborted) return null;
      if (phase !== 'ready' || !fam || !foreground) return null;
      const g = gen;
      const path = fam.paths.ack(hit.to, cmdId);
      if (!path) return null;
      // a read is cut at ACK_READ_MAX_MS or at the time left: no read runs on past the deadline (C10)
      const timeoutMs = Math.min(ACK_READ_MAX_MS, Math.max(ACK_POLL_STEP_MS, deadline - mono()));
      const r = await untilAborted(net.get(path, { timeoutMs }), signal);
      if (r === POLL_ABORTED || g !== gen) return null;
      noteNet(r);
      if (r.ok && isObj(r.data)) {
        const plain = await openAt(aadFor('ack', hit.to, cmdId), r.data);
        if (g !== gen) return null;
        const ack = plain === undefined ? null : readAck(plain);
        if (ack) {
          if (!hit.ack) { hit.state = 'done'; hit.ack = ack; wakeAck(cmdId, ack); notify('sent'); }
          return hit.ack;
        }
      }
      const remaining = deadline - mono();
      if (remaining <= 0) break;
      if (await sleepStep(Math.min(ACK_POLL_STEP_MS, remaining), signal) === POLL_ABORTED) return null;
    }
    return hit.ack || null;
  }

  /** The value of `promise`, or POLL_ABORTED the moment `signal` aborts (the request is left to end on its own). */
  function untilAborted(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.resolve(POLL_ABORTED);
    return new Promise((resolve, reject) => {
      const onAbort = () => resolve(POLL_ABORTED);
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
        (e) => { signal.removeEventListener('abort', onAbort); reject(e); }
      );
    });
  }

  /** One step of pollAck's wait: `true` when it is over, POLL_ABORTED when the caller stopped asking (the step's timer is cleared). */
  function sleepStep(ms, signal) {
    return new Promise((resolve) => {
      if (signal && signal.aborted) { resolve(POLL_ABORTED); return; }
      let id = null;
      const onAbort = () => { if (id !== null) clearT(id); id = null; resolve(POLL_ABORTED); };
      id = setT(() => {
        id = null;
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(true);
      }, ms);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Put a line in this device's activity log — the one a parent reads. Used for what the
   *  engine does not see on its own: a peek that ENDED on this device, and the phone's copy of it. */
  function noteAudit(entry) {
    if (!isObj(entry)) return;
    const at = Number.isFinite(entry.at) ? entry.at : serverNow();
    const row = { at, dir: entry.dir === 'out' ? 'out' : 'in', t: String(entry.t || ''), ok: entry.ok === true, code: String(entry.code || '') };
    if (row.dir === 'out') row.to = typeof entry.to === 'string' ? entry.to : null;
    else row.from = typeof entry.from === 'string' ? entry.from : null;
    audit(row);
  }

  return {
    init, setForeground, setScreen, beat, refreshKey, tick, touch,
    watch, unwatch, listDevices, readDevicesOnce, send, setWant, wantInfo, noteWant, forget, wipeFamily,
    setRole, setName, diagnose, state,
    sigPut, sigGet, sigRemove, sweepSignalling, clipSeal, clipOpen, awaitAck, pollAck, noteAudit,
    sent: () => sent.slice(),
    audit: () => auditList.slice(),
    serverNow,
    /** The app changed something a watcher should see (play/pause, a lock, the volume). */
    statusChanged: () => { if (phase === 'ready' && foreground) publishStatus(); },
    /** Come back from a network drop without waiting for the backoff. */
    kick: () => {
      if (phase !== 'ready' || !foreground) return;
      if (!clockOk) measureClock();
      hello();
      if (inbox) inbox.kick();
      if (pub) pub.kick();
      if (owed.size && inbox) { owedTriedAt = 0; coalesce(inboxRun, processInbox); }
      if (st.fam.outbox.length) flushOutbox();
    }
  };
}
