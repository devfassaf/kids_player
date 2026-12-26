// locationsession.js — the one-shot location read (docs/REMOTE_CONTROL.md §14.3), as three
// flows over injected I/O: the tablet reads ONE point and puts it, sealed, in the family's
// Drive; the parent's phone lists the history; a launch sweep deletes old points.
//
// LAYER: orchestration only. Every decision is locationlogic.js's (pure); everything that
// touches the native bridge, the cipher or Drive is handed in through `deps`, so node runs
// this module against fakes. It imports NOTHING else: no DOM, no network, no native bridge —
// and the only source of a fix is the injected `readFix` (the native wrapper), never a browser
// API.
//
// deps = {
//   armed(), foreground(), native(), permitted()   → booleans (only `true` passes)
//   covered()                → boolean: only `false` lets a read happen (the banner must be seen)
//   readFix()                → { lat, lon, acc, at, src } or rejects with { code }
//   deviceName()             → this device's display name (optional; carried in the point as `dev`)
//   log({ ok, at })          → the tablet's activity log: a save that ended after the answer
//   rand()                   → a token string for the file name ([0-9a-z]{6,16})
//   seal(name, bytes)        → sealed Uint8Array (AAD = the file name)
//   uploadSealed({ tag, prefix, name, bytes }) → { ok: true, ... } | { ok: false, ... }
//   listSealed({ tag, prefix }) → [{ id, name, createdAt }] or THROWS
//   downloadSealed(id)       → Uint8Array (anything else = unreadable)
//   openSealed(name, bytes)  → the decrypted object, or null
//   protectedIds()           → [ids] (the backup's) or THROWS
//   deleteSealed(id)         → { ok: true } | { ok: false } (or true)
//   now()                    → the SERVER's clock in ms, or null while it is not measured (the
//                              sweep then deletes nothing: age is never counted on a device clock)
//   utcOffsetMin(), banner(kind)
//   readWaitMs(), uploadWaitMs() — optional, only ever SHORTER than the defaults (tests)
// }
//
// TOTAL: a dep that is missing, throws or answers junk gives a refusal or an error RESULT,
// never an exception out of these functions.

import {
  LOC_TAG, LOC_PREFIX, LOC_SWEEP_MAX, LOC_READ_WAIT_MS, LOC_UPLOAD_WAIT_MS, pointRecord, pointFileName,
  pointFileOk, judgeLocate, LOCATE_REFUSAL_TEXT, locateRetentionPlan, historyRows
} from './locationlogic.js';

/** The most points the phone downloads for one history: the newest 60. */
export const HISTORY_MAX = 60;
/** How many downloads run at once while the history is built. */
const HISTORY_PARALLEL = 6;
/** The codes a read may end with: exactly LOCATE_REFUSAL_TEXT's keys. */
const READ_CODES = Object.freeze(Object.keys(LOCATE_REFUSAL_TEXT));
/** The codes the native READER may name (platform.locationRead); anything else it says is 'error'. */
const FIX_CODES = Object.freeze(['no-permission', 'disabled', 'timeout']);

/** Call deps[name](...args) → { ok: true, v } | { ok: false, err }. Never throws. */
async function ask(deps, name, ...args) {
  try {
    const fn = deps && typeof deps === 'object' ? deps[name] : undefined;
    if (typeof fn !== 'function') return { ok: false, err: null };
    return { ok: true, v: await fn(...args) };
  } catch (err) {
    return { ok: false, err };
  }
}

/** A dep answered `true` — nothing else counts as yes. */
async function yes(deps, name) {
  const r = await ask(deps, name);
  return r.ok && r.v === true;
}

/** A dep answered exactly `false` — a missing, throwing or junk answer is NOT "no". */
async function no(deps, name) {
  const r = await ask(deps, name);
  return r.ok && r.v === false;
}

const LATE = Symbol('late');
/** `p`, or LATE once `ms` have passed — whichever is first. */
function within(p, ms) {
  let t = null;
  const late = new Promise((resolve) => { t = setTimeout(() => resolve(LATE), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(t));
}

/** A wait in ms: the default, or a SHORTER positive one a dep asks for. */
async function waitMs(deps, name, dflt) {
  const r = await ask(deps, name);
  return r.ok && Number.isFinite(r.v) && r.v > 0 && r.v < dflt ? r.v : dflt;
}

/** The read's failure code from a rejection of the native reader. */
function fixFailureCode(err) {
  let code;
  try { code = err && typeof err === 'object' ? err.code : undefined; } catch { code = undefined; }
  return typeof code === 'string' && FIX_CODES.includes(code) ? code : 'error';
}

const fail = (code) => ({ ok: false, code: READ_CODES.includes(code) ? code : 'error' });
const isBytes = (b) => b instanceof Uint8Array && b.length > 0;

/** One read on this device at a time — including its save, while the banner is up. */
let reading = false;

/**
 * TABLET: answer a `locate {action: 'now'}` command → { ok: true, at } | { ok: false, code },
 * code ∈ LOCATE_REFUSAL_TEXT's keys.
 * Judged first (native, not-armed, not-foreground, no-permission, covered — the permission is
 * only READ: asking would put a system dialog on the child's screen; and a read the banner cannot
 * announce does not happen). A judged read shows the banner, reads ONE fix (bounded by
 * LOC_READ_WAIT_MS: a late fix is 'timeout'), seals it under its file name and uploads ONE opaque
 * file tagged LOC_TAG. The answer waits LOC_UPLOAD_WAIT_MS for the upload: in time, it is ok (and
 * 'done' is shown); past it, the answer is 'queued' and the upload goes on — its outcome is
 * written to the tablet's own log, and the banner says 'done' or leaves. The whole answer stays
 * inside the engine's 10 s. A second press while a read or its save runs is 'busy'.
 */
export async function readLocationPoint(deps) {
  if (reading) return fail('busy');
  reading = true;
  let handedOff = false;
  try {
    const refusal = judgeLocate({
      native: await yes(deps, 'native'),
      armed: await yes(deps, 'armed'),
      foreground: await yes(deps, 'foreground'),
      permitted: await yes(deps, 'permitted'),
      covered: !(await no(deps, 'covered'))
    });
    if (refusal) return fail(refusal);

    await ask(deps, 'banner', 'read');
    const prep = await readAndSeal(deps);
    if (!prep.ok) { await ask(deps, 'banner', 'off'); return prep; }

    const up = upload(deps, prep);
    const first = await within(up, await waitMs(deps, 'uploadWaitMs', LOC_UPLOAD_WAIT_MS));
    if (first !== LATE) {
      await ask(deps, 'banner', first ? 'done' : 'off');
      return first ? { ok: true, at: prep.at } : fail('error');
    }
    // the save goes on after the answer: the read stays "running" until it ends
    handedOff = true;
    up.then(async (saved) => {
      try {
        await ask(deps, 'banner', saved ? 'done' : 'off');
        await ask(deps, 'log', { ok: saved, at: prep.at });
      } finally { reading = false; }
    });
    return fail('queued');
  } finally {
    if (!handedOff) reading = false;
  }
}

/** Read ONE fix (bounded) and seal it → { ok: true, at, name, sealed } | { ok: false, code }. */
async function readAndSeal(deps) {
  const fix = await within(ask(deps, 'readFix'), await waitMs(deps, 'readWaitMs', LOC_READ_WAIT_MS));
  if (fix === LATE) return fail('timeout');
  if (!fix.ok) return fail(fixFailureCode(fix.err));
  const dev = await ask(deps, 'deviceName');
  const fv = fix.v;
  const point = pointRecord(fv && typeof fv === 'object' && !Array.isArray(fv)
    ? { lat: fv.lat, lon: fv.lon, acc: fv.acc, at: fv.at, src: fv.src, dev: dev.ok ? dev.v : undefined }
    : null);
  if (!point) return fail('error');

  const tok = await ask(deps, 'rand');
  const name = tok.ok ? pointFileName({ at: point.at, token: tok.v }) : null;
  if (!name) return fail('error');

  let bytes;
  try { bytes = new TextEncoder().encode(JSON.stringify(point)); } catch { return fail('error'); }
  const sealed = await ask(deps, 'seal', name, bytes);
  if (!sealed.ok || !isBytes(sealed.v)) return fail('error'); // never uploads plaintext
  return { ok: true, at: point.at, name, sealed: sealed.v };
}

/** Upload the sealed point → true when Drive took it. Never rejects. */
async function upload(deps, prep) {
  const up = await ask(deps, 'uploadSealed', { tag: LOC_TAG, prefix: LOC_PREFIX, name: prep.name, bytes: prep.sealed });
  return up.ok && up.v !== null && typeof up.v === 'object' && up.v.ok === true;
}

/** The `at` a point file's name carries (pointFileOk names only), or null. */
function nameAt(name) {
  const m = /^kids-player-loc-([0-9]+)-/.exec(name);
  return m ? Number(m[1]) : null;
}

/** Listed entries that are point files, newest first (Drive's stamp, then the name's time). */
function pointEntries(list) {
  const out = [];
  for (const f of list) {
    let id, name, createdAt;
    try { id = f.id; name = f.name; createdAt = f.createdAt; } catch { continue; }
    if (typeof id !== 'string' || !id || !pointFileOk(name)) continue;
    out.push({ id, name, createdAt: Number.isFinite(createdAt) ? createdAt : null, at: nameAt(name) });
  }
  out.sort((a, b) => (b.createdAt ?? -1) - (a.createdAt ?? -1) || b.at - a.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out;
}

/** Read one listed point → its record, or null (unreadable, unopenable, or not the point its name says). */
async function openPoint(deps, entry) {
  const got = await ask(deps, 'downloadSealed', entry.id);
  if (!got.ok || !isBytes(got.v)) return null;
  const opened = await ask(deps, 'openSealed', entry.name, got.v);
  if (!opened.ok) return null;
  const rec = pointRecord(opened.v);
  // the name is the AAD, so a sealed point cannot be renamed; its own time must be the name's
  return rec && rec.at === entry.at ? rec : null;
}

/**
 * PHONE: the location history → { ok: true, rows, skipped } | { ok: false, code: 'list', rows: [] }.
 * Lists the files tagged LOC_TAG, downloads at most the newest HISTORY_MAX, opens each under its
 * own name, and builds historyRows. A file that fails to download or open is SKIPPED (counted),
 * never shown; a list that could not be read is an ERROR, never "no points".
 */
export async function listLocationHistory(deps) {
  const listed = await ask(deps, 'listSealed', { tag: LOC_TAG, prefix: LOC_PREFIX });
  if (!listed.ok || !Array.isArray(listed.v)) return { ok: false, code: 'list', rows: [] };
  const entries = pointEntries(listed.v).slice(0, HISTORY_MAX);
  const points = [];
  let skipped = 0;
  for (let i = 0; i < entries.length; i += HISTORY_PARALLEL) {
    const recs = await Promise.all(entries.slice(i, i + HISTORY_PARALLEL).map((e) => openPoint(deps, e)));
    for (const r of recs) { if (r) points.push(r); else skipped += 1; }
  }
  const off = await ask(deps, 'utcOffsetMin');
  const rows = historyRows(points, { limit: HISTORY_MAX, utcOffsetMin: off.ok ? off.v : 0 });
  return { ok: true, rows, skipped };
}

/**
 * LAUNCH (either device): delete points older than LOC_KEEP_MS by DRIVE's creation stamp →
 * { ok: true, removed } | { ok: false, code, removed: 0 }.
 * The backup's ids are read FIRST: if they cannot be read, NOTHING is removed. Only files listed
 * under LOC_TAG are considered; the plan (locateRetentionPlan) checks every condition itself; at
 * most LOC_SWEEP_MAX are deleted; a list that could not be read removes nothing.
 */
export async function sweepLocationPoints(deps) {
  const prot = await ask(deps, 'protectedIds');
  if (!prot.ok || !Array.isArray(prot.v)) return { ok: false, code: 'protected', removed: 0 };
  const protectedIds = prot.v.filter((p) => typeof p === 'string');
  if (protectedIds.length !== prot.v.length) return { ok: false, code: 'protected', removed: 0 };

  // the SERVER's clock, asked BEFORE anything is listed: unmeasured (null) ⇒ nothing is deleted
  const now = await ask(deps, 'now');
  if (!now.ok || !Number.isFinite(now.v)) return { ok: false, code: 'clock', removed: 0 };
  // OLDEST first, paged: a newest-first list of 100 would never reach the points that are due
  const listed = await ask(deps, 'listSealed', { tag: LOC_TAG, prefix: LOC_PREFIX, oldestFirst: true });
  if (!listed.ok || !Array.isArray(listed.v)) return { ok: false, code: 'list', removed: 0 };

  const files = [];
  for (const f of listed.v) {
    try { files.push({ id: f.id, name: f.name, createdAt: f.createdAt }); } catch { /* unreadable entry: kept */ }
  }
  const plan = locateRetentionPlan({ files, now: now.v, protectedIds });
  const keep = new Set(protectedIds);
  let removed = 0;
  for (const id of plan.delete.slice(0, LOC_SWEEP_MAX)) {
    if (keep.has(id)) continue; // the plan already refuses it; never left to one check
    const r = await ask(deps, 'deleteSealed', id);
    if (!r.ok) break; // a thrown delete: the rest would hear the same
    if (r.v === true || (r.v && typeof r.v === 'object' && r.v.ok === true)) removed += 1;
  }
  return { ok: true, removed };
}
