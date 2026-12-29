// settings.js — the SYNCED settings channel (v1.0.25).
//
// Before this, exactly one setting-like value travelled between a family's devices:
// `libraryChannels.autoApprove`, and only because it rides a record that happens to carry
// a timestamp. Everything a parent can actually change — the PIN, the exit lock, "a shared
// video needs approval" — was device-local, so changing it on the phone did nothing to the
// tablet the child actually uses. There was no general mechanism; this is it.
//
// STORAGE: Preferences (platform.js), not IndexedDB. These are preferences — small, read
// at boot, and needed by pin.js before any database work happens. It also keeps the whole
// channel node-testable behind the same localStorage stub the rest of the suite uses.
//
// SHAPE: { account: { <name>: {v, at} }, profiles: { <profileId>: { <name>: {v, at} } } }
//   account  — one answer for the whole Google account (the parent PIN).
//   profiles — one answer per child (exit lock, share approval, autoplay).
//
// The `at` stamp is written HERE, never by the call sites. That is the v1.0.22 lesson from
// `putLibraryChannel`: an `updatedAt` that nobody sets makes the merge compare 0 > 0, so
// the FIRST document always wins and merge(A,B) stops equalling merge(B,A) — the
// documented commutativity invariant was provably false for that field.

import { prefGet, prefSet } from './platform.js';

const K = 'settings';

/** Scope value for a setting that belongs to the account rather than to one child. */
export const ACCOUNT = 'account';

const empty = () => ({ account: {}, profiles: {} });

/**
 * The stored document. One that is not JSON reads as EMPTY (it is gone either way, and the
 * next write replaces it) — but a store that could not be READ rejects, and only the strict
 * reader below lets that out.
 */
async function loadSettingsDoc() {
  const text = await prefGet(K);
  let raw = null;
  try { raw = JSON.parse(text || '{}'); } catch { raw = null; }
  return { account: (raw && raw.account) || {}, profiles: (raw && raw.profiles) || {} };
}

export async function getAllSettings() {
  try { return await loadSettingsDoc(); } catch { return empty(); }
}

/**
 * v1.2.0 — the whole document for a caller that ACTS on the strength of it: the Drive push
 * builds the family's backup from it, the Drive apply merges a peer's document into it, and
 * the parent gate asks it whether a code exists. REJECTS when the store could not be read —
 * an unreadable store is not an empty one. Taken for empty, a push uploaded a backup with
 * no parent code and no family key in it; a pull put a peer's OLDER answers over this
 * device's newer ones; and the gate, told "no code is set", offered whoever was holding the
 * tablet the chance to choose one.
 */
export async function getAllSettingsStrict() {
  return loadSettingsDoc();
}

/**
 * v1.2.0 — "the settings document was just written": by a toggle on this device, or by a
 * Drive pull applying another device's. The remote-control engine listens, because its
 * family key is one of these settings and a NEW key can arrive with any pull (launch,
 * resume, a home entry, the parent's refresh) — hooking each of those call sites would
 * leave the next one somebody adds silently deaf.
 *
 * A NOTIFICATION, NOT A HOOK: a listener gets no arguments and its failure is swallowed —
 * nothing a listener does may ever fail (or delay) a settings write. Returns the
 * unsubscribe function.
 */
const writeListeners = new Set();
export function onSettingsWritten(fn) {
  if (typeof fn !== 'function') return () => {};
  writeListeners.add(fn);
  return () => { writeListeners.delete(fn); };
}

/**
 * v1.3.1 — THE QUEUE. Every read-modify-write of the settings document runs here, one at a time,
 * in the order the calls were made, and the READ happens INSIDE the queue: an update always sees
 * the writes made before it. Before, `putSetting` and the Drive pull each read the store, changed
 * it and wrote it back — and the bridge answers asynchronously, so two that overlapped both read
 * the SAME document, and the second write erased the first. A PIN, a family key or a toggle could
 * vanish that way while a pull ran (review item 2).
 *
 * `mutate(doc)` receives the document read STRICTLY — a store that cannot be read rejects, and then
 * nothing is written — and returns the document to store (or nothing, to store `doc` it changed in
 * place). A mutator must NOT call updateSettings, putSetting or putAllSettings: the queue would wait
 * on itself. A failed update rejects its own caller and never blocks the updates queued behind it.
 */
let settingsQueue = Promise.resolve();
function queued(task) {
  const run = settingsQueue.then(task);
  settingsQueue = run.catch(() => {});
  return run;
}
export function updateSettings(mutate) {
  return queued(async () => {
    const doc = await loadSettingsDoc();
    const next = await mutate(doc);
    await storeSettingsDoc(next === undefined ? doc : next);
  });
}

/** THE one place the document is written. Listeners are told after the store, each in its own try. */
async function storeSettingsDoc(next) {
  await prefSet(K, JSON.stringify({
    account: (next && next.account) || {},
    profiles: (next && next.profiles) || {}
  }));
  for (const fn of [...writeListeners]) { try { fn(); } catch { /* a listener never fails a write */ } }
}

/** Whole-document write. Used by the Drive apply path, which carries real stamps already. Queued like every write. */
export function putAllSettings(next) {
  return queued(() => storeSettingsDoc(next));
}

/** @param scope ACCOUNT for an account-wide setting, otherwise a profileId. */
export async function putSetting(scope, name, value) {
  // ⚠️ THE STRICT READ (v1.2.0): this is a read-modify-WRITE of the whole document, and it runs inside
  // updateSettings. Through the forgiving reader a store that could not be READ came back as "no
  // settings", and the write that followed replaced every setting — the parent code, the family key —
  // with the one entry being written. A failed read fails the write; nothing is stored.
  await updateSettings((all) => {
    if (scope !== ACCOUNT && !all.profiles[scope]) all.profiles[scope] = {};
    const bag = scope === ACCOUNT ? all.account : all.profiles[scope];
    // ⚠️ LATER THAN THE ENTRY IT REPLACES, WHATEVER THIS DEVICE'S CLOCK SAYS (v1.2.0). The
    // merge is last-writer-wins by `at`, so an entry a peer once stamped in the future — its
    // clock was a day ahead — beat every honest write after it: the parent changed the value
    // here, saw it change, and the next backup pull put the old one back. For the remote
    // control's family key that meant a "reset pairing" that silently did not happen.
    const prev = bag[name];
    const prevAt = prev && typeof prev === 'object' && Number.isFinite(Number(prev.at)) ? Number(prev.at) : 0;
    bag[name] = { v: value, at: Math.max(Date.now(), prevAt + 1) };
    return all;
  });
}

/**
 * `fallback` comes back only when the setting was NEVER written. An explicit write of a
 * falsy value — a cleared PIN, a toggle switched off — is an ANSWER and must not be
 * replaced by the default, or turning something off would silently turn it back on.
 */
export async function getSetting(scope, name, fallback = null) {
  const all = await getAllSettings();
  const bag = scope === ACCOUNT ? all.account : (all.profiles[scope] || {});
  const entry = bag[name];
  return entry && 'v' in entry ? entry.v : fallback;
}

/**
 * v1.2.0 — the STRICT read of one setting: getSetting's answer, except that a store which
 * could not be READ rejects instead of answering `fallback`.
 *
 * getSetting cannot tell "never written" from "the read failed" — both come back as the
 * fallback — and for most settings that is the kind answer. For the remote control's
 * family key it is not: "could not read" would be taken for "switched off", and a device
 * that believes that tears its session down and removes its own mailbox, pending lock
 * included. Unknown must stay unknown; the caller keeps what it had and asks again.
 */
export async function getSettingStrict(scope, name, fallback = null) {
  const all = await loadSettingsDoc();
  const bag = scope === ACCOUNT ? all.account : (all.profiles[scope] || {});
  const entry = bag[name];
  return entry && typeof entry === 'object' && 'v' in entry ? entry.v : fallback;
}

/**
 * v1.0.55 — read SEVERAL settings of one scope with ONE storage read. Each getSetting is
 * a full Preferences round-trip plus a whole-document parse; the scheduled-lock tick asks
 * for two flags every 5 seconds while the break screen is up, which made it two of each.
 * Same never-written-⇒-fallback semantics as getSetting, per name (the entry-shape check
 * matches mergeSettingEntry's, so a junk entry reads as the fallback instead of throwing).
 */
export async function getSettings(scope, names, fallback = null) {
  const all = await getAllSettings();
  const bag = scope === ACCOUNT ? all.account : (all.profiles[scope] || {});
  const out = {};
  for (const n of names || []) {
    const entry = bag[n];
    out[n] = entry && typeof entry === 'object' && 'v' in entry ? entry.v : fallback;
  }
  return out;
}

/**
 * Tie-break table. An exact `at` collision is rare but must be DETERMINISTIC, or
 * merge(A,B) !== merge(B,A) and two devices ping-pong forever — the v1.0.22 bug on
 * libraryChannels, which shipped because the fixtures carried timestamps and so pinned
 * the fixture rather than the production path.
 *
 * Where a tie has a SAFE direction we take it: one extra locked tablet or one extra
 * approval prompt costs a parent a few taps, and the opposite costs a child's safety.
 */
const SAFE_ON_TIE = {
  exitLock: true,       // stay in kiosk mode
  lockTablet: true,     // v1.0.55: keep the whole tablet locked during the break — containment errs strict
  shareApproval: true,  // keep asking before a shared video reaches the child
  autoplay: false,      // stop at the end of the video
  resume: false,        // start from the beginning (v1.0.32 — today's behaviour)
  // v1.0.63: keep playing when the app goes to the background. FALSE on a tie, and the
  // reason is the same asymmetry the whole table follows: a tie that answers "off" costs
  // a parent one tap to turn it back on; a tie that answers "on" leaves a tablet playing
  // in a bag, at night, on a device where nobody asked for it.
  bgPlay: false,
  // v1.0.76: HOME shrinks the video into a floating PiP window. FALSE on a tie — the bgPlay
  // asymmetry again, plus one more: PiP puts the LAUNCHER under the child's finger, so a
  // tie that answers "on" quietly opens a door out of the app nobody agreed to.
  pip: false,
  // v1.0.45: hide the websites button. Note this is the TIE rule, not the default — an
  // unwritten `sitesEnabled` reads as ON (the parent asked for it on by default), while
  // two devices disagreeing at the same millisecond resolve to the narrower surface.
  sitesEnabled: false,
  // v1.0.86: a tap opens the video in FULLSCREEN — today's behaviour, and the default.
  // TRUE on a tie: there is no safety asymmetry in either direction here, so the tie keeps
  // the shipped behaviour rather than surprising a family with windowed opens nobody chose.
  // (The generic string fallback below happens to answer true for a boolean tie as well —
  // 't' > 'f' — but that is a lexicographic accident, not a decision; this entry is the
  // decision, and the invariants suite pins its presence.)
  openFullscreen: true,
  // v1.0.95: auto-play the last video on app entry. FALSE on a tie — the bgPlay asymmetry
  // verbatim: a tie that answers "off" costs a parent one tap, a tie that answers "on"
  // starts SOUND on a launch nobody asked to play, and this entry is load-bearing (the
  // string fallback's 't' > 'f' would answer true without it).
  bootResume: false,
  // v1.3.2: "לאפשר שיחות וידאו" (per profile, ON unless written). FALSE on a tie: a tie that answers "off" costs a
  // parent one tap, a tie that answers "on" lets a profile the parent switched off ring and dial. The generic string
  // fallback would answer TRUE here ('t' > 'f'), which is the permissive side.
  videoCalls: false,
  // v1.4.0: "תוספות לשיחות וידאו" (per profile, ON unless written — the videoCalls shape). FALSE on a tie: a tie that answers
  // "off" costs a parent one tap, a tie that answers "on" gives a profile the parent switched off its backgrounds and reactions.
  videoEffects: false
};

/**
 * v1.0.39 — NUMERIC settings whose safe tie-break is the LARGER value.
 *
 * `keepNewest` is the rolling window, and the two ways to be wrong are not symmetric: a
 * window that is too large keeps videos nobody wanted (a complaint), a window that is too
 * small proposes deleting videos the child watches (a betrayal — the resolveCuration rule).
 * The generic fallback below orders by STRING, which is deterministic but would prefer
 * "9" over "200" on an exact `at` collision. `Math.max` is commutative, so the merge stays
 * order-free either way.
 */
const SAFE_ON_TIE_MAX = new Set(['keepNewest']);

/** PURE: which of two writes of ONE setting survives. Commutative — tests pin that. */
export function mergeSettingEntry(name, a, b) {
  const okA = a && typeof a === 'object' && 'v' in a;
  const okB = b && typeof b === 'object' && 'v' in b;
  if (!okA) return okB ? b : null;
  if (!okB) return a;
  const ta = a.at || 0;
  const tb = b.at || 0;
  if (tb > ta) return b;
  if (ta > tb) return a;
  if (a.v === b.v) return a;
  const safe = SAFE_ON_TIE[name];
  if (safe !== undefined) return a.v === safe ? a : b;
  // v1.0.39: a numeric setting whose safe direction is "delete less" — see SAFE_ON_TIE_MAX.
  // 0 IS NOT A SMALL WINDOW, IT IS OFF, and off deletes nothing at all — so it wins before
  // the max rule. Without that, an exact `at` collision let the phone turn the feature back
  // ON for a parent who had just switched it off on the tablet.
  if (SAFE_ON_TIE_MAX.has(name) && Number.isFinite(Number(a.v)) && Number.isFinite(Number(b.v))) {
    if (Number(a.v) === 0 || Number(b.v) === 0) return Number(a.v) === 0 ? a : b;
    return Number(a.v) >= Number(b.v) ? a : b;
  }
  // No safe direction (the PIN hash is just an opaque string): order by VALUE so both
  // argument orders answer identically.
  return String(a.v) > String(b.v) ? a : b;
}

/** PURE: merge two whole settings documents, per scope, per key. */
export function mergeSettings(a, b) {
  const A = a || {};
  const B = b || {};
  const out = empty();
  for (const n of new Set([...Object.keys(A.account || {}), ...Object.keys(B.account || {})])) {
    const m = mergeSettingEntry(n, (A.account || {})[n], (B.account || {})[n]);
    if (m) out.account[n] = m;
  }
  for (const pid of new Set([...Object.keys(A.profiles || {}), ...Object.keys(B.profiles || {})])) {
    const pa = (A.profiles || {})[pid] || {};
    const pb = (B.profiles || {})[pid] || {};
    const bag = {};
    for (const n of new Set([...Object.keys(pa), ...Object.keys(pb)])) {
      const m = mergeSettingEntry(n, pa[n], pb[n]);
      if (m) bag[n] = m;
    }
    out.profiles[pid] = bag;
  }
  return out;
}
