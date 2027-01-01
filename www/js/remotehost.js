// remotehost.js — the app's ONE remote-control engine (v1.2.0): where it gets its database
// address, its storage and the family key — and the only code that may change that key.
//
// LAYER: beside drive/sync2. It imports platform, settings, keys and the remote modules,
// and NOTHING from ui/ or app.js. What a command DOES on this device, and how the Drive
// backup is pulled and pushed, are app.js's business and arrive through configureRemote().
//
// ⚠️ THE FAMILY KEY IS THE WHOLE TRUST BOUNDARY. It is 256 random bits, minted on a
// device, and it travels to the family's other devices ONLY inside their own Drive backup
// (the synced setting `remoteKey`) — "the same Google account" is what makes a device a
// member. Whoever holds it can command the family's tablets; whoever does not can do
// nothing but leave junk in a mailbox (see docs/REMOTE_CONTROL.md). So:
//   - it is written in exactly three places, all here: enable, rotate, disable;
//   - it is never logged, never shown, never put in a URL, a snapshot or a links file;
//   - it is never minted over a backup that could not be read (remotelogic.enablePlan).

import { createRemote } from './remote.js';
import { createRtdb, normalizeDbUrl, typedDbUrl } from './rtdb.js';
import { newFamilyKey, isFamilyKey, cryptoAvailable, ownerBinding, keyOwnerBinding, keyTag } from './remotecrypto.js';
import { readDedupConfig, writeDedupConfig, enablePlan, ownerVerdict, familyKeyPushPlan, servicePlan, callWakeKind } from './remotelogic.js';
import { getSetting, getSettingStrict, putSetting, onSettingsWritten, ACCOUNT } from './settings.js';
import { prefGet, prefSet, deviceStatus, isTv, fcmToken,
  startRemoteService, stopRemoteService, remoteWakeApp, onRemoteBeat } from './platform.js';
import { remoteDbUrl } from './keys.js';
import { wakePlan, sendWake, wakeText, waitForOnline, WAKE_TIMEOUT_MS, WAKE_NOT_ONLINE_TEXT } from './wakeclient.js';
import { readWakeSettings, WAKE_URL_KEY, WAKE_SECRET_KEY } from './wakesettings.js';

/** The synced, ACCOUNT-scoped settings this feature owns. All three are STRINGS: the
 *  settings merge breaks an exact-timestamp tie by comparing String(value), and an object
 *  would stringify to "[object Object]" on both sides (an order-dependent merge). */
export const KEY_SETTING = 'remoteKey';     // the family key, '' = switched off
export const DEDUP_SETTING = 'remoteDedup'; // the "same press" windows, a JSON string
export const URL_SETTING = 'remoteDbUrl';   // the family's OWN database, '' = the build's
// The Google account the family key belongs to: ownerBinding() of its Drive permission id, '' =
// none. A key is used ONLY while this binding matches the account the device is signed into, and
// a key is never uploaded to another account's document (keyVerdict, filterFamilySettings).
export const OWNER_SETTING = 'remoteOwner';

let hooks = {};
let engine = null;
let engineUrl = null;   // the address the live engine was built for
// v1.3.1 (review item 8): the start-up sweep of the signalling journal runs once per PROCESS, from the first ready
// engine. A rebuild during a live call must not sweep that call's nodes.
let sigSwept = false;
let chain = Promise.resolve();
// v1.3.0 — the SCREEN and the CONNECTION are apart. `screenOn`: the app is on the screen. The
// connection stays with the screen dark while the permanent service is wanted (serviceWanted).
let screenOn = false;
let exiting = false;   // remoteQuit() ran: the process is leaving, nothing is kept across it
let serviceOn = false; // what this process last did with the permanent service (a start may be refused)
let building = false;  // an engine is being (re)built: its phase is not a verdict yet (F1, see syncService)
let serviceAsk = 0;    // the latest ask to the native service: a reply to an older ask is not believed
let beatListening = false;
let watching = false;

/**
 * app.js hands over what only it can do:
 *   appStatus(ctx) → the fields of this device's status
 *   runCommand(cmd, judged) → { ok, code }   applyWant(name, plan, ctx) → { ok, code }
 *     judged = { fromParent }: whether the SENDER of a call is a parent's device (remote.js reads it before the handler runs)
 *   onChange(kind)                         — the engine's view changed (repaint)
 *   familyKeyMaybeChanged()                — a settings write landed (a local one, or a Drive pull): the family key may
 *                                            have changed. Told with OR WITHOUT an engine; peek.js checks its approval
 *                                            against familyKeyTag() (a switch-off or a replaced key takes it away)
 *   inUse() → boolean                      — the child is using the tablet NOW (R6: the poll cadence; synchronous)
 *   pullBackup() → { on, ok }              — a FORCED Drive pull; `on` = backup enabled here
 *   pushBackup() → boolean                 — upload the settings now
 *   fcmToken() → string | {token} | null   — this device's FCM token (default: platform's)
 *   wake: { settings(), post(request), now(), sleep(ms), randomBytes(), online(id), card(id),
 *           lastWakeAt(id), noteWake(id, at), log(line, ok) }
 *                                          — the wake before a command (§14.3); every field is
 *                                            optional but post: without it no wake is sent.
 *                                            log(line, ok) is what the parent is told (app.js shows
 *                                            it on screen); sleep(ms) is the wait for a woken tablet
 */
export function configureRemote(h) {
  hooks = h && typeof h === 'object' ? h : {};
  // The permanent service's heartbeat (v1.3.0), once per process. With no engine it does nothing.
  if (!beatListening) {
    beatListening = true;
    onRemoteBeat(() => { try { if (engine) engine.beat(); } catch { /* a beat never throws */ } });
  }
}

async function callHook(name, fallback, ...args) {
  try { return typeof hooks[name] === 'function' ? await hooks[name](...args) : fallback; } catch { return fallback; }
}

/** The synchronous twin of callHook: the engine's tick asks every two seconds. A throw answers the fallback. */
function syncHook(name, fallback) {
  try { return typeof hooks[name] === 'function' ? hooks[name]() : fallback; } catch { return fallback; }
}

/**
 * JSON in Preferences. A value that cannot be PARSED is "nothing stored" — a read that
 * FAILED rejects. The engine must be able to tell an empty store from an unreadable one:
 * this is where the device's identity lives, and one is never minted over a read that
 * failed (remote.js init()). Writes never throw.
 */
const store = {
  async get(key) {
    const v = await prefGet(key);
    if (!v) return null;
    try { return JSON.parse(v); } catch { return null; }
  },
  async set(key, value) {
    try { await prefSet(key, JSON.stringify(value)); } catch { /* storage full / bridge gone */ }
  }
};

/**
 * The family key as the settings store holds it. REJECTS when the store could not be read:
 * "unknown" is not "none" — the engine keeps the key it had (remote.js loadKey()), and
 * nothing is minted (enableRemote).
 */
async function readKey() {
  const { verdict, key } = await keyVerdict();
  // an account that cannot be NAMED rejects: the engine retries, and nothing is minted or wiped meanwhile
  if (verdict === 'unknown') throw new Error('account-unknown');
  return verdict === 'mine' ? key : '';
}

/**
 * The tag of the family key on THIS device, for the peek approval (peek.js): '' when no key is stored (remote control
 * is off), else keyTag(key). It is read STRICTLY — a store that cannot be read REJECTS, so an approval is never judged
 * against "no key" — and it names no account, so it needs no network and is answered at boot as well.
 */
export async function familyKeyTag() {
  const k = await getSettingStrict(ACCOUNT, KEY_SETTING, '');
  return keyTag(typeof k === 'string' ? k : '');
}

/**
 * This device's account, judged for ONE family key (v1.3.1): { mine, legacy }. `mine` is
 * keyOwnerBinding(account, key) — the binding a key is minted and claimed under. `legacy` is
 * ownerBinding(account), the v1.3.0 binding, which ownerVerdict treats as unproven. Both are ''
 * when the account cannot be named (no sign-in, no network) — never a match.
 */
async function accountBindings(key) {
  const id = await callHook('accountId', '');
  const pid = typeof id === 'string' ? id : '';
  return { mine: await keyOwnerBinding(pid, key), legacy: await ownerBinding(pid) };
}

/**
 * The family key's verdict on THIS device (ownerVerdict), with the key it concerns. A store that
 * cannot be read REJECTS. The account is asked only when there is a key to judge.
 */
async function keyVerdict() {
  const k = await getSettingStrict(ACCOUNT, KEY_SETTING, '');
  const key = typeof k === 'string' ? k : '';
  if (key === '') return { verdict: 'none', key: '' };
  const o = await getSettingStrict(ACCOUNT, OWNER_SETTING, '');
  const { mine, legacy } = await accountBindings(key);
  const verdict = ownerVerdict({ key, bound: typeof o === 'string' ? o : '', mine, legacy });
  return { verdict, key };
}

/**
 * The push's view of the family key entries, asked BEFORE drive.js reads the account's own
 * document: true when that read must happen first (familyKeyPushPlan).
 */
export async function familyKeyNeedsRemote() {
  const { verdict, key } = await keyVerdict();
  return familyKeyPushPlan({ verdict, key }).needRemote;
}

/**
 * The settings bag a push uploads (drive.js, AFTER reading the account's document when it had
 * to). A key that is foreign or unproven is WITHHELD: its entries leave the bag, and the merge
 * keeps whatever the account's document already holds. A key the document holds exactly is
 * CLAIMED: this device writes its binding and the push carries it. `local` is never mutated.
 */
export async function filterFamilySettings(local, remote) {
  const bag = { account: { ...((local && local.account) || {}) }, profiles: (local && local.profiles) || {} };
  const text = (b, name) => (b && b[name] && typeof b[name].v === 'string' ? b[name].v : '');
  const key = text(bag.account, KEY_SETTING);
  const bound = text(bag.account, OWNER_SETTING);
  const { mine, legacy } = key === '' ? { mine: '', legacy: '' } : await accountBindings(key);
  const verdict = ownerVerdict({ key, bound, mine, legacy });
  const plan = familyKeyPushPlan({ verdict, key, documentKey: text(remote && remote.account, KEY_SETTING) });
  if (plan.claim) {
    await putSetting(ACCOUNT, OWNER_SETTING, mine); // this device's own store: the engine reads the binding from here
    bag.account[OWNER_SETTING] = { v: mine, at: Date.now() };
  }
  if (plan.withhold) { delete bag.account[KEY_SETTING]; delete bag.account[OWNER_SETTING]; }
  return bag;
}

/*
 * One push per process proves an unclaimed key (ownerVerdict): the push reads the account's own
 * document and claims the key only when that document holds the same key. Latched for the process,
 * because the push writes the settings it read, which notifies the listener below — a refresh that
 * listener starts must not start another push.
 */
let claimTried = false;
async function claimUnclaimedKey() {
  if (claimTried) return;
  let v;
  try { v = await keyVerdict(); } catch { return; }
  if (v.verdict !== 'unclaimed') return;
  claimTried = true;
  await callHook('pushBackup', false);
}

/** The family's own database when they set one, else the one this build ships with. */
export async function resolveDbUrl() {
  let own = '';
  try { own = normalizeDbUrl(await getSetting(ACCOUNT, URL_SETTING, '')); } catch { own = ''; }
  if (own) return own;
  let built = '';
  try { built = normalizeDbUrl(await remoteDbUrl()); } catch { built = ''; }
  return built;
}

/** The same — but REJECTS when the family's own address could not be read. */
async function resolveDbUrlStrict() {
  const own = normalizeDbUrl(await getSettingStrict(ACCOUNT, URL_SETTING, ''));
  if (own) return own;
  let built = '';
  try { built = normalizeDbUrl(await remoteDbUrl()); } catch { built = ''; }
  return built;
}

async function deviceInfo() {
  let model = '';
  try {
    const s = await deviceStatus();
    if (s) model = [s.manufacturer, s.model].filter((x) => typeof x === 'string' && x).join(' ');
  } catch { /* no bridge */ }
  let tv = false;
  try { tv = (await isTv()) === true; } catch { tv = false; }
  let app = '';
  try { app = (await (await import('./update.js')).currentVersion()) || ''; } catch { app = ''; }
  const out = { model: model || (tv ? 'טלוויזיה' : ''), app, tv };
  // the wake's token (§14.3) rides on the card only when there is a real one — never a
  // placeholder, never an empty string: an absent field is what "cannot be woken" looks like.
  // The wait for it is bounded (cardFcmNow): the native getToken call may stay pending in the
  // background, and the engine does not wait for it past FCM_TOKEN_WAIT_MS.
  const fcm = await cardFcmNow();
  if (fcm) out.fcm = fcm;
  return out;
}

/** What this device hands the engine for its card (model, app, tv and — with a token — fcm). */
export function remoteDeviceInfo() { return deviceInfo(); }

/** The FCM token as the device card may carry it → a string of 1–300 characters, or null. */
export function cardFcm(t) {
  const s = t && typeof t === 'object' ? t.token : t;
  return typeof s === 'string' && s.length >= 1 && s.length <= 300 ? s : null;
}

/** How long the device card waits for this device's native FCM token (§14.3). The native getToken
 *  call may stay pending in the background; the engine does NOT wait for it past this bound. A
 *  late token leaves the card without fcm (no wake is sent to this device), and is not put on the
 *  card later: the card is read once per engine build. */
export const FCM_TOKEN_WAIT_MS = 3000;
const FCM_LATE = Object.freeze({ late: true });
let fcmLateNoted = false;

/** The card's fcm → a valid token, or null: when the read fails, or is still pending after the bound. */
async function cardFcmNow() {
  const read = typeof hooks.fcmToken === 'function' ? hooks.fcmToken : fcmToken;
  let timer = null;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(FCM_LATE), FCM_TOKEN_WAIT_MS); });
  try {
    const t = await Promise.race([Promise.resolve().then(() => read()), late]);
    if (t !== FCM_LATE) return cardFcm(t);
    if (!fcmLateNoted) {
      fcmLateNoted = true; // once per process: a token that stays pending is one fact, not one per card
      try { console.warn('remote control: the FCM token did not arrive within ' + FCM_TOKEN_WAIT_MS + ' ms; the device card goes without it'); } catch { /* a log line */ }
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Build (or rebuild, when the database address changed) the engine. Serialized. */
function build() {
  chain = chain.then(async () => {
    // The address is a synced setting too, and one that could not be READ changes nothing:
    // a running engine is never rebuilt — least of all pointed at the build's own database
    // while the family uses another — because a read failed.
    let url;
    try { url = await resolveDbUrlStrict(); } catch {
      // v1.3.1 (review item 12): the family's address could not be READ, so it is UNKNOWN, never "none". A
      // running engine stays; with none, nothing is built — least of all on the database the build ships.
      return engine;
    }
    if (engine && engineUrl === url) return engine;
    const old = engine;
    // the old engine says goodbye in ITS mailbox before the new one says hello in another
    if (old) { try { await old.setForeground(false); } catch { /* best effort */ } }
    engineUrl = url;
    engine = createRemote({
      net: createRtdb({ baseUrl: url }),
      store,
      readFamilyKey: readKey,
      readDedup: () => getSettingStrict(ACCOUNT, DEDUP_SETTING, ''),
      deviceInfo,
      appStatus: (ctx) => callHook('appStatus', {}, ctx),
      inUse: () => syncHook('inUse', true),
      runCommand: (cmd, judged) => callHook('runCommand', { ok: false, code: 'unsupported' }, cmd, judged),
      // the kind of the wake a waiting command asked for: a waiting ring rings with the call's sound (v1.3.2), and it
      // names its SENDER when that is a parent's: the native side lets a parent's ring past a tablet's lock on that label
      wakeScreen: (key, kind, parent) => remoteWakeApp(kind === 'call' ? 'call' : null, parent === true),
      applyWant: (name, plan, ctx) => callHook('applyWant', { ok: false, code: 'unsupported' }, name, plan, ctx),
      onChange: (kind) => {
        try { syncService(); } catch { /* the service follows the engine, never the other way round */ }
        try { if (typeof hooks.onChange === 'function') hooks.onChange(kind); } catch { /* a repaint must not break the engine */ }
      }
    });
    // THE REBUILD IS NOT A VERDICT (F1): until init has decided this engine's phase, nothing here may stop or
    // start the service (syncService waits for `building`). The finally takes ONE decision, also when init
    // throws: a failed engine is not ready, so no service may keep running for it.
    building = true;
    try {
      engine.setScreen(screenOn);
      withWake(engine);
      await engine.init();
      if (!sigSwept) void engine.sweepSignalling().then((ran) => { if (ran === true) sigSwept = true; }, () => {});
      if (keepsConnection()) await engine.setForeground(true);
      if (watching) await engine.watch();
    } finally {
      building = false;
      syncService();
    }
    return engine;
  }).catch(() => engine);
  return chain;
}

/* ---------------- the wake before a command (§14.3) ---------------- */

const lastWakes = new Map(); // target id → when this phone last asked for its wake
const inFlight = new Map();  // target id → the command gate in progress (a Promise<boolean>)
/** The wake stamps and the in-flight gates are kept per target AND per kind (v1.3.2, review A2): the call's wake (which rings
 *  a closed tablet) and the plain wake (which only posts a notification) never share a gate or a gap. */
function wakeKey(to, kind) { return to + '|' + (kind === 'call' ? 'call' : 'plain'); }

function wakeDeps(e) {
  const w = hooks.wake && typeof hooks.wake === 'object' ? hooks.wake : {};
  const fn = (name, fallback) => (typeof w[name] === 'function' ? w[name] : fallback);
  const device = (id) => {
    try { return e.listDevices().find((d) => d.id === id) || null; } catch { return null; }
  };
  return {
    settings: fn('settings', async () => readWakeSettings({
      [WAKE_URL_KEY]: await getSetting(ACCOUNT, WAKE_URL_KEY, ''),
      [WAKE_SECRET_KEY]: await getSetting(ACCOUNT, WAKE_SECRET_KEY, '')
    })),
    post: fn('post', null),
    now: fn('now', () => Date.now()),
    sleep: fn('sleep', (ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    randomBytes: fn('randomBytes', () => globalThis.crypto.getRandomValues(new Uint8Array(16))),
    // a device this phone does not know is NOT "offline": no wake for it (null ⇒ skip)
    online: fn('online', (id) => { const d = device(id); return d ? d.online === true : null; }),
    // the device's last status (its `call` word says whether the parent switched calls off here); null when unknown
    status: fn('status', (id) => { const d = device(id); return d && d.stat ? d.stat : null; }),
    card: fn('card', (id) => { const d = device(id); return d ? d.rec : null; }),
    lastWakeAt: fn('lastWakeAt', (id) => lastWakes.get(id)),
    noteWake: fn('noteWake', (id, at) => { lastWakes.set(id, at); }),
    log: fn('log', () => {})
  };
}

/**
 * The clock a wake request is SIGNED with (§14.3): the engine's server time — the clock the relay
 * judges freshness by, and the one every engine stamp is taken from. The engine answers with this
 * device's clock plus the offset it measured, so the device's own clock is only the fallback for a
 * call that has no engine to ask. The wake's gap rule (wakePlan) keeps reading the device clock.
 */
function signClock(e, deviceNow) {
  try {
    const t = e && typeof e.serverNow === 'function' ? e.serverNow() : null;
    if (typeof t === 'number' && Number.isFinite(t)) return t;
  } catch { /* the device's own clock below */ }
  return deviceNow();
}

/**
 * Before a command goes to a tablet that is OFFLINE, ask the family's relay for ONE wake
 * (wakeclient.wakePlan decides). The wake carries no command. → { ok, code } when a wake was asked
 * for, or when an offline tablet could be woken but no relay is set up; null when none was due.
 * Never rejects. The secret goes to sendWake only: it is never part of a line the parent reads.
 */
async function wakeFirst(e, to, opts = {}) {
  try {
    const d = wakeDeps(e);
    if (typeof d.post !== 'function') return null;
    // kind 'call' (v1.3.2): the call's wake, which a PARENT's device gets too (a call is the one thing a parent's
    // phone is woken for). force: the retry of a ring a tablet refused as not-foreground — the device is online, so
    // the online check and the wake gap do not apply to it.
    // the call's kinds (v1.3.2, review B2): `intentCall` is what the caller asked for — a ring. The WIRE kind is 'call' only for a
    // PARENT's ring (a tablet rings a call wake only with the parent's label, §14.5). A child's ring goes as a plain wake: a
    // notification the parent's app opens from, never a ring
    const intentCall = opts.kind === 'call';
    const kind = intentCall && isParentSelf(e) ? 'call' : null;
    const force = opts.force === true;
    const s = await d.settings();
    const relay = readWakeSettings({ [WAKE_URL_KEY]: s && s.url, [WAKE_SECRET_KEY]: s && s.secret });
    const card = await d.card(to);
    // a parent's device is woken for a CALL only (intentCall): a child's ring reaches it as a plain wake, which opens the app there
    const token = card && (card.role !== 'parent' || intentCall) ? cardFcm(card.fcm) : null;
    // the call's SENDER (v1.3.2): this device names itself when it is a parent's, so a locked tablet can tell a parent's ring
    // from any other. sendWake sends the label only beside a call, and the relay signs it under the MAC.
    const parent = isParentSelf(e);
    // a tablet whose calls the parent switched off is never woken for a ring (its status word says 'off')
    if (intentCall) {
      const stat = await d.status(to);
      if (stat && stat.call === 'off') return null;
    }
    const now = d.now();
    // the gap is kept per WIRE kind (review A2): a plain wake never stands in for a call's, nor a call's for a plain one
    const key = wakeKey(to, kind);
    const plan = force
      ? (relay.url !== null && token !== null ? 'wake' : 'skip')
      : wakePlan({
        lastWakeAt: await d.lastWakeAt(key),
        now,
        online: await d.online(to),
        configured: relay.url !== null,
        hasToken: token !== null
      });
    if (plan !== 'wake') return null;
    // noted BEFORE the request: a second command pressed while this one waits is not a second wake
    await d.noteWake(key, now);
    const r = await sendWake({
      url: relay.url, secret: relay.secret, token, kind, parent,
      now: () => signClock(e, d.now), randomBytes: d.randomBytes, post: d.post, timeoutMs: WAKE_TIMEOUT_MS
    });
    return { ok: r.ok, code: r.code };
  } catch {
    return null;
  }
}

/** What the parent is told about a wake or a wait (the log hook; app.js shows it on screen). */
function say(d, line, ok) {
  try { d.log(line, ok === true); } catch { /* a line must not stop a command */ }
}

/**
 * The gate in front of every command to a tablet (§14.3). An ONLINE (or unknown) tablet gets its
 * command at once. An OFFLINE one is woken first; when the wake was accepted, the command waits for
 * the tablet to report online: a closed tablet needs seconds to boot and connect, a command lives
 * 20–60 s, and a stamp taken before the tablet can read it would often expire first. The wait is
 * bounded (WAKE_ONLINE_MAX_MS), and a tablet that never comes up gets no command at all. Commands
 * pressed meanwhile join the same wake and wait. A failed wake lets its command go, as before.
 * → true to send now, false to send nothing. Never rejects.
 */
async function commandMayGo(e, to, kind = null) {
  // the gate is kept per WIRE kind (review A2): a plain command's gate never answers for a call's ring
  const key = wakeKey(to, kind);
  if (inFlight.has(key)) return inFlight.get(key);
  const d = wakeDeps(e);
  const gate = (async () => {
    let r = null;
    try { r = await wakeFirst(e, to, { kind }); } catch { r = null; }
    if (r) say(d, wakeText(r.code), r.ok === true);
    if (!r || r.ok !== true) return true;
    const up = await waitForOnline({ online: async () => (await d.online(to)) === true, sleep: d.sleep });
    if (!up) say(d, WAKE_NOT_ONLINE_TEXT, false);
    return up;
  })().catch(() => true);
  inFlight.set(key, gate);
  try { return await gate; } finally { if (inFlight.get(key) === gate) inFlight.delete(key); }
}

/** Wrap the engine's outbound command: the gate first, then the send — unless the gate refuses. */
function withWake(e) {
  const send = e.send;
  e.send = async (to, type, value) => {
    // a call's CANCEL needs no wake: the ring it withdraws is over, and a wake would ring a closed tablet for nothing
    if (type === 'call' && value && typeof value === 'object' && value.action === 'cancel') return send(to, type, value);
    const kind = callWakeKind(type, value);
    // review B2 (v1.3.2): a CHILD's ring never wakes a CLOSED tablet: not as a call (only a parent's ring does, REMOTE_CONTROL.md
    // §14.5) and not as a plain wake (that would bring a closed tablet up to take a child's ring). It is written as it is: a tablet that
    // is closed never reads it, and the caller hears "no-ack" about 12 s after dialling (the receipt wait in app.js callSend).
    // The presence is no reason to refuse here: "not on the
    // screen" is not "closed" (a backgrounded app is alive and takes the ring through its own retry), and an unknown one is not closed
    const childRing = kind === 'call' && !isParentSelf(e);
    let go = true;
    try {
      if (kind === 'call' && await isParentDevice(e, to)) callWakeAtOnce(e, to);
      else if (!childRing) go = await commandMayGo(e, to, kind === 'call' ? 'call' : null);
    } catch { go = true; }
    if (!go) return { ok: false, error: 'offline' };
    return send(to, type, value);
  };
  return e;
}

/** Whether THIS device is a parent's: the sender of a call's wake names it (v1.3.2). Unknown → false. */
function isParentSelf(e) {
  try { return !!e && typeof e.state === 'function' && e.state().role === 'parent'; } catch { return false; }
}

/** Whether the device is a parent's (by its card's role). Unknown → false: the ordinary gate decides. */
async function isParentDevice(e, to) {
  try {
    const card = await wakeDeps(e).card(to);
    return !!card && card.role === 'parent';
  } catch {
    return false;
  }
}

/**
 * The call's wake for a PARENT's device, sent without waiting: a parent's phone never publishes a status, so it
 * cannot be seen online, and waiting for it would hold the ring for nothing. The ring is written at once — a phone
 * that is up takes it straight away, and one that is closed takes it when the wake brings it up (the command's
 * own life is the bound). The outcome is said to the parent like a gate's.
 */
function callWakeAtOnce(e, to) {
  const d = wakeDeps(e);
  wakeFirst(e, to, { kind: 'call' })
    .then((r) => { if (r) say(d, wakeText(r.code), r.ok === true); })
    .catch(() => {});
}

/**
 * The call's wake, asked AGAIN for a tablet that answered 'not-foreground': it is online, but its app is not on the
 * screen, so one wake brings the app up (callsession's retry, v1.3.2). Forced: the online check and the wake gap do
 * not apply. → { ok, code }; never rejects.
 */
export async function remoteWakeFor(deviceId) {
  try {
    const e = await build();
    if (!e) return { ok: false, code: 'error' };
    const r = await wakeFirst(e, deviceId, { kind: 'call', force: true });
    const out = r || { ok: false, code: 'skip' };
    say(wakeDeps(e), wakeText(out.code), out.ok === true);
    return out;
  } catch {
    return { ok: false, code: 'error' };
  }
}

/** The engine, built on first use. Never rejects; null only if construction itself failed. */
export function remote() { return build(); }

/** The engine if it already exists (for synchronous callers: status hooks, the pause edge). */
export function remoteNow() { return engine; }

/** The clock a wake is stamped with (§14.3): the server's, once this device has measured it — the same clock the phone's wake uses. */
export function remoteWakeNow() { return signClock(engine, () => Date.now()); }

/**
 * The app came to the screen / left it. The SCREEN changes at once. The CONNECTION stays while
 * the permanent service is wanted (v1.3.0, docs/REMOTE_CONTROL.md §8.2): a paired controlled
 * device keeps it with the screen dark, so the parent's silent verbs arrive. Without the service
 * a backgrounded device holds no connection (the free tier's budget of 100 is shared by every
 * family on the build), says goodbye once, and reconnects when it returns.
 * The going-away edge is synchronous on an existing engine — a pause handler cannot wait.
 */
export function remoteForeground(on) {
  screenOn = on === true;
  syncService(screenOn); // the screen came on: the service is asked for again (idempotent)
  const live = keepsConnection();
  if (engine) {
    engine.setScreen(screenOn);
    return engine.setForeground(live).catch(() => {});
  }
  return live ? build().then(() => {}) : Promise.resolve();
}

/**
 * The permanent service is wanted exactly while this device is a CONTROLLED device that is paired
 * (the one switch, docs/REMOTE_CONTROL.md §8.2). A parent's phone never runs it, and nothing runs
 * once the process has begun to leave.
 */
function serviceWanted() {
  if (exiting || !engine) return false;
  const s = engine.state();
  return s.phase === 'ready' && s.role === 'controlled';
}

/**
 * Does this device keep its connection? With the screen on, yes. With it off, only while the permanent
 * service is RUNNING: a start that was refused (serviceOn null) or never asked must not hold a connection
 * in the background with no foreground service behind it (F4). Without the service a backgrounded device
 * holds none, and reconnects when the screen comes on.
 */
function keepsConnection() {
  return screenOn || (serviceWanted() && serviceOn === true);
}

/**
 * Start or stop the native service so that it matches serviceWanted(). Android refuses a start
 * from the background (API 31+), so a start waits for the screen; a stop is always allowed. A
 * start that was refused is asked again at the next screen-on or state change.
 */
function syncService(force = false) {
  // A rebuild is not a verdict (F1): while a new engine is being built its phase is not known yet, and a stop
  // decided from it would kill a running service. Only the exit may act meanwhile; build() decides once it is done.
  if (building && !exiting) return;
  const plan = servicePlan({ wanted: serviceWanted(), screenOn, serviceOn, force });
  if (plan === 'stop') { serviceAsk++; serviceOn = false; stopRemoteService().catch(() => {}); return; }
  if (plan !== 'start') return;
  const ask = ++serviceAsk;
  serviceOn = true;
  startRemoteService().then((ok) => { if (ask === serviceAsk) serviceOn = ok === true ? true : null; },
    () => { if (ask === serviceAsk) serviceOn = null; });
}

/**
 * "The app is leaving" — the parent's remote exit, once its own goodbye is due. Nothing is kept
 * across it: the engine leaves the screen and the connection (one goodbye, in this device's own
 * mailbox) and the service is stopped. Never throws.
 */
export async function remoteQuit() {
  exiting = true;
  screenOn = false;
  syncService();
  if (!engine) return;
  try { engine.setScreen(false); await engine.setForeground(false); } catch { /* best effort: never throws by contract */ }
}

/** The parent's remote tab is open (holds the family view + the "I am watching" leases). */
export async function remoteWatch(on) {
  watching = on === true;
  const e = await build();
  if (!e) return;
  try { if (watching) await e.watch(); else e.unwatch(); } catch { /* never throws by contract */ }
}

/**
 * Re-read everything that can change under a running engine — the family key, the dedup
 * windows, the database address. Called after every backup pull, on resume, and after the
 * parent changed one of them here. → true when the key changed.
 */
export async function remoteRefresh() {
  await claimUnclaimedKey();
  const e = await build();
  if (!e) return false;
  try { return (await e.refreshKey()) === true; } catch { return false; }
}

/** A local fact changed (a video started, a lock was released with the code…). */
export function remoteStatusChanged() {
  try { if (engine) engine.statusChanged(); } catch { /* never throws by contract */ }
}

/** The child touched the screen: the tablet stays on the faster poll for a while (R6). */
export function remoteTouch() {
  try { if (engine) engine.touch(); } catch { /* a hint: it never throws */ }
}

/**
 * Something a phone had set on this device ended HERE — released with the parent code,
 * replaced by a lock set here, or its timer ran out (remotelogic.WANT_ENDINGS). The phone
 * that asked is told in the next status. With no engine, or when nothing of that kind was
 * ever asked, nothing happens. → whether anything changed.
 */
export function remoteWantEnded(name, word) {
  try { return !!(engine && engine.noteWant(name, word)); } catch { return false; }
}

/**
 * THE KEY ARRIVES WITH A PULL, AND A PULL CAN HAPPEN ANYWHERE. Every write of the settings
 * document — a local toggle, or a Drive pull applying a peer's — re-reads the three
 * settings this engine lives on. Coalesced: a pull writes the document once, a parent
 * flipping switches writes it a few times a second, and one re-read after the burst is
 * the same answer. Nothing is built here: a device where remote control never ran has no
 * engine, and a settings write is no reason to open a connection. It IS a reason to look at
 * the family key the peek approval belongs to (peek.js): the hook is told with or without an
 * engine, so a switch-off or a replaced key takes the approval away even on a device that
 * never connected.
 */
let settingsTimer = null;
onSettingsWritten(() => {
  if (settingsTimer !== null) return;
  settingsTimer = setTimeout(() => {
    settingsTimer = null;
    void callHook('familyKeyMaybeChanged');
    if (engine) remoteRefresh().catch(() => {});
  }, 50);
});

/**
 * The network came back: do not wait out a backoff that was computed while it was gone.
 * Best effort — a WebView does not always fire this event, and the engine's own tick
 * finds the network again within seconds either way.
 */
if (typeof window !== 'undefined' && window && typeof window.addEventListener === 'function') {
  window.addEventListener('online', () => {
    try { if (engine) engine.kick(); } catch { /* never throws by contract */ }
  });
}

/* ---------------- the family key ---------------- */

/**
 * "Turn remote control on." Pulls the backup FIRST: when another device already switched
 * the feature on, this one must ADOPT that key — a second key would split the family into
 * two mailboxes that never meet. → { ok, reason?, adopted?, pushed? }
 *   reason: 'nocrypto' | 'need-backup' | 'retry'
 */
export async function enableRemote() {
  if (!cryptoAvailable()) return { ok: false, reason: 'nocrypto' };
  const b = await callHook('pullBackup', { on: false, ok: false });
  // "is there a key already?" has to be ANSWERED. A store that could not be read is not a
  // family without a key, and minting over it would split the family into two mailboxes.
  let kv;
  try { kv = await keyVerdict(); } catch { return { ok: false, reason: 'retry' }; }
  // "unknown" is not "none" (pre-release review): a key IS here, and this device cannot say whose it is — the account could not be named
  // this time. Minting now would replace the family's key with one nobody else holds: the split this function exists to prevent.
  if (kv.verdict === 'unknown') return { ok: false, reason: 'retry' };
  // a key that belongs to ANOTHER account is not enabled over (v1.3.2, decision 2026-12-28): refused as switching it off is
  // (disableRemote). Minting over it would write this account's binding over a key that is not this account's.
  if (kv.verdict === 'foreign') return { ok: false, reason: 'account' };
  // An UNCLAIMED key (minted before owners existed) is adopted, never minted over: a second key beside
  // the family's own would split the family. Its claim is proven by the push that follows.
  const hasKey = (kv.verdict === 'mine' || kv.verdict === 'unclaimed') && isFamilyKey(kv.key);
  const plan = enablePlan({ hasKey, backupOn: !!b && b.on === true, pulled: !!b && b.ok === true });
  if (plan === 'need-backup' || plan === 'retry') return { ok: false, reason: plan };
  let pushed = true;
  if (plan === 'mint') {
    const key = newFamilyKey();
    if (!isFamilyKey(key)) return { ok: false, reason: 'nocrypto' };
    // a key is minted for THIS account only, and only when this account can be named: its binding is the fingerprint of THIS key
    const { mine } = await accountBindings(key);
    if (!mine) return { ok: false, reason: 'retry' };
    // the key FIRST: under someone else's binding a key is inert, but a binding written over a foreign key would make it this account's
    await putSetting(ACCOUNT, KEY_SETTING, key);
    await putSetting(ACCOUNT, OWNER_SETTING, mine);
    pushed = (await callHook('pushBackup', false)) === true;
  }
  if (plan === 'adopt' && kv.verdict === 'unclaimed') await callHook('pushBackup', false);
  // v1.3.1 (review item 12): a key that is still unproven after the push is NOT switched on. Answering ok:true
  // over an inert key told the parent it was on, while the engine kept it unused.
  let after;
  try { after = await keyVerdict(); } catch { return { ok: false, reason: 'retry' }; }
  if (after.verdict !== 'mine') return { ok: false, reason: 'unproven' };
  await remoteRefresh();
  return { ok: true, adopted: plan === 'adopt', pushed };
}

/**
 * "Reset the pairing": a NEW key for the whole family. Every device picks it up with its
 * next backup pull; one that never does (sold, lost, removed from the Google account) is
 * left holding a key to an emptied mailbox nobody listens to.
 * The backup is pulled first for the same reason as above — the mailbox that gets wiped
 * must be the one the family is actually using. → { ok, reason?, pushed? }
 */
export async function rotateRemoteKey() {
  if (!cryptoAvailable()) return { ok: false, reason: 'nocrypto' };
  const b = await callHook('pullBackup', { on: false, ok: false });
  if (!b || b.on !== true) return { ok: false, reason: 'need-backup' };
  if (b.ok !== true) return { ok: false, reason: 'retry' };
  const key = newFamilyKey();
  if (!isFamilyKey(key)) return { ok: false, reason: 'nocrypto' };
  // the new key is bound to THIS account and to its own fingerprint: the account must be nameable before anything is wiped
  const { mine } = await accountBindings(key);
  if (!mine) return { ok: false, reason: 'retry' };
  const e = await build();
  // the key being REPLACED (pre-release review): its mailbox is emptied ONLY when it is provably this account's. A key bound to ANOTHER
  // account is not ours to wipe, and one whose account cannot be named is not judged at all; an unclaimed key is proven by a push first,
  // as disableRemote does — a reset must never wipe a mailbox that a copied settings document merely names.
  let prev;
  try { prev = await keyVerdict(); } catch { return { ok: false, reason: 'retry' }; }
  if (prev.verdict === 'unclaimed') {
    await callHook('pushBackup', false);
    try { prev = await keyVerdict(); } catch { return { ok: false, reason: 'retry' }; }
  }
  if (prev.verdict === 'unknown') return { ok: false, reason: 'retry' };
  const previous = prev.verdict === 'mine' ? prev.key : '';
  // the NEW key goes in FIRST (v1.3.1, review item 12): a failure after this leaves the family on the new key
  // with the old mailbox still there, unread — never on a wiped mailbox under the old key
  await putSetting(ACCOUNT, KEY_SETTING, key); // the key FIRST (see enableRemote)
  await putSetting(ACCOUNT, OWNER_SETTING, mine);
  if (e && previous) {
    try { await e.wipeFamily(previous); } catch { /* an unreachable mailbox is left as it is */ }
  }
  const pushed = (await callHook('pushBackup', false)) === true;
  await remoteRefresh();
  return { ok: true, pushed };
}

/**
 * "Turn remote control off" — for the whole family (the setting syncs). This device
 * removes its own traces from the mailbox at once; the others do when they pull.
 * A single device opts out with its ROLE ("this is a parent's device"), not with this.
 */
export async function disableRemote() {
  let kv;
  try { kv = await keyVerdict(); } catch { return { ok: false, reason: 'retry' }; }
  // an UNCLAIMED key is proven (or not) by a push before anything is switched off for the family
  if (kv.verdict === 'unclaimed') {
    await callHook('pushBackup', false);
    try { kv = await keyVerdict(); } catch { return { ok: false, reason: 'retry' }; }
  }
  if (kv.verdict === 'unknown') return { ok: false, reason: 'retry' };
  // a key that belongs to ANOTHER account is not this family's to switch off: nothing is written to any account's document
  if (kv.verdict === 'foreign' || kv.verdict === 'unclaimed') return { ok: false, reason: 'account' };
  await putSetting(ACCOUNT, KEY_SETTING, '');
  await putSetting(ACCOUNT, OWNER_SETTING, '');
  const pushed = (await callHook('pushBackup', false)) === true;
  await remoteRefresh();
  return { ok: true, pushed };
}

/* ---------------- the other two synced settings ---------------- */

export async function readRemoteDedup() {
  let raw = '';
  try { raw = await getSetting(ACCOUNT, DEDUP_SETTING, ''); } catch { raw = ''; }
  return readDedupConfig(raw);
}

export async function writeRemoteDedup(cfg) {
  await putSetting(ACCOUNT, DEDUP_SETTING, writeDedupConfig(cfg));
  await callHook('pushBackup', false);
  await remoteRefresh();
  return readRemoteDedup();
}

/** → { own, builtin, effective } — `own` is what the family typed ('' = none). */
export async function readRemoteDbUrl() {
  // STRICT (pre-release review): an unreadable store REJECTS. getSetting answers "none" for a store it cannot read, and a form that
  // showed "none" could be saved blank — which moves the whole family to the build's database.
  const raw = await getSettingStrict(ACCOUNT, URL_SETTING, '');
  let own = '';
  try { own = normalizeDbUrl(raw); } catch { own = ''; }
  let builtin = '';
  try { builtin = normalizeDbUrl(await remoteDbUrl()); } catch { builtin = ''; }
  return { own, builtin: !!builtin, effective: own || builtin };
}

/**
 * Point the WHOLE family at its own database (a blank field = back to the one the build
 * ships with). An address that is not a usable database URL changes nothing →
 * { ok:false, reason:'bad' }. What the typed text asks for is rtdb.typedDbUrl's to say.
 */
export async function writeRemoteDbUrl(raw) {
  const want = typedDbUrl(raw);
  if (!want.ok) return { ok: false, reason: 'bad' };
  await putSetting(ACCOUNT, URL_SETTING, want.url);
  const pushed = (await callHook('pushBackup', false)) === true;
  await remoteRefresh();
  return { ok: true, pushed, url: want.url };
}
