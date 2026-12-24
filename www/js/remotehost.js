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
import { newFamilyKey, isFamilyKey, cryptoAvailable } from './remotecrypto.js';
import { readDedupConfig, writeDedupConfig, enablePlan } from './remotelogic.js';
import { getSetting, getSettingStrict, putSetting, onSettingsWritten, ACCOUNT } from './settings.js';
import { prefGet, prefSet, deviceStatus, isTv } from './platform.js';
import { remoteDbUrl } from './keys.js';

/** The synced, ACCOUNT-scoped settings this feature owns. All three are STRINGS: the
 *  settings merge breaks an exact-timestamp tie by comparing String(value), and an object
 *  would stringify to "[object Object]" on both sides (an order-dependent merge). */
export const KEY_SETTING = 'remoteKey';     // the family key, '' = switched off
export const DEDUP_SETTING = 'remoteDedup'; // the "same press" windows, a JSON string
export const URL_SETTING = 'remoteDbUrl';   // the family's OWN database, '' = the build's

let hooks = {};
let engine = null;
let engineUrl = null;   // the address the live engine was built for
let chain = Promise.resolve();
let foreground = false;
let watching = false;

/**
 * app.js hands over what only it can do:
 *   appStatus(ctx) → the fields of this device's status
 *   runCommand(cmd) → { ok, code }        applyWant(name, plan, ctx) → { ok, code }
 *   onChange(kind)                         — the engine's view changed (repaint)
 *   pullBackup() → { on, ok }              — a FORCED Drive pull; `on` = backup enabled here
 *   pushBackup() → boolean                 — upload the settings now
 */
export function configureRemote(h) { hooks = h && typeof h === 'object' ? h : {}; }

async function callHook(name, fallback, ...args) {
  try { return typeof hooks[name] === 'function' ? await hooks[name](...args) : fallback; } catch { return fallback; }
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
  const k = await getSettingStrict(ACCOUNT, KEY_SETTING, '');
  return typeof k === 'string' ? k : '';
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
  return { model: model || (tv ? 'טלוויזיה' : ''), app, tv };
}

/** Build (or rebuild, when the database address changed) the engine. Serialized. */
function build() {
  chain = chain.then(async () => {
    // The address is a synced setting too, and one that could not be READ changes nothing:
    // a running engine is never rebuilt — least of all pointed at the build's own database
    // while the family uses another — because a read failed.
    let url;
    try { url = await resolveDbUrlStrict(); } catch {
      if (engine) return engine;
      url = await resolveDbUrl();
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
      runCommand: (cmd) => callHook('runCommand', { ok: false, code: 'unsupported' }, cmd),
      applyWant: (name, plan, ctx) => callHook('applyWant', { ok: false, code: 'unsupported' }, name, plan, ctx),
      onChange: (kind) => { try { if (typeof hooks.onChange === 'function') hooks.onChange(kind); } catch { /* a repaint must not break the engine */ } }
    });
    await engine.init();
    if (foreground) await engine.setForeground(true);
    if (watching) await engine.watch();
    return engine;
  }).catch(() => engine);
  return chain;
}

/** The engine, built on first use. Never rejects; null only if construction itself failed. */
export function remote() { return build(); }

/** The engine if it already exists (for synchronous callers: status hooks, the pause edge). */
export function remoteNow() { return engine; }

/**
 * The app came to the foreground / left it. Phase 1 is FOREGROUND ONLY: a backgrounded
 * device holds no connection (the free tier's connection budget is shared by every family
 * using the public build), says goodbye once, and reconnects when it returns.
 * The going-away edge is synchronous on an existing engine — a pause handler cannot wait.
 */
export function remoteForeground(on) {
  foreground = on === true;
  if (engine) return engine.setForeground(foreground).catch(() => {});
  return foreground ? build().then(() => {}) : Promise.resolve();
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
  const e = await build();
  if (!e) return false;
  try { return (await e.refreshKey()) === true; } catch { return false; }
}

/** A local fact changed (a video started, a lock was released with the code…). */
export function remoteStatusChanged() {
  try { if (engine) engine.statusChanged(); } catch { /* never throws by contract */ }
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
 * engine, and a settings write is no reason to open a connection.
 */
let settingsTimer = null;
onSettingsWritten(() => {
  if (!engine || settingsTimer !== null) return;
  settingsTimer = setTimeout(() => {
    settingsTimer = null;
    remoteRefresh().catch(() => {});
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
  let held;
  try { held = await readKey(); } catch { return { ok: false, reason: 'retry' }; }
  const plan = enablePlan({ hasKey: isFamilyKey(held), backupOn: !!b && b.on === true, pulled: !!b && b.ok === true });
  if (plan === 'need-backup' || plan === 'retry') return { ok: false, reason: plan };
  let pushed = true;
  if (plan === 'mint') {
    const key = newFamilyKey();
    if (!isFamilyKey(key)) return { ok: false, reason: 'nocrypto' };
    await putSetting(ACCOUNT, KEY_SETTING, key);
    pushed = (await callHook('pushBackup', false)) === true;
  }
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
  const e = await build();
  if (e) {
    try { await e.refreshKey(); await e.wipeFamily(); } catch { /* an unreachable mailbox is left as it is */ }
  }
  const key = newFamilyKey();
  if (!isFamilyKey(key)) return { ok: false, reason: 'nocrypto' };
  await putSetting(ACCOUNT, KEY_SETTING, key);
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
  await putSetting(ACCOUNT, KEY_SETTING, '');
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
  let own = '';
  try { own = normalizeDbUrl(await getSetting(ACCOUNT, URL_SETTING, '')); } catch { own = ''; }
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
